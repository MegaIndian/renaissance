//! The exclusive output, per platform, behind one small surface the engine uses: list the devices,
//! open one for a song's format (taking it for this app alone and setting its rate and format),
//! start, stop. macOS is CoreAudio hog mode (`coreaudio.rs`). Windows (WASAPI exclusive) is the
//! next slice: a `wasapi.rs` with the same `open`, `devices` and `ExclusiveOutput`, chosen below.
//! Other systems list no devices and refuse, so the page keeps normal output there.

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use super::format::{DeviceFormat, Refusal, SourceFormat};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// What the setting keeps: the device's name (CoreAudio has no other id that survives a
    /// restart without more native calls).
    pub id: String,
    pub name: String,
    pub default: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenError {
    /// The chosen device is not connected.
    Missing,
    /// Another app holds the device for itself.
    Busy,
    /// The device refused a step (exclusive access, rate, format, start).
    Refused,
    /// No format on the device carries the song unchanged.
    Format(Refusal),
    /// No exclusive output on this system yet.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Unsupported,
}

impl OpenError {
    pub fn code(self) -> &'static str {
        match self {
            OpenError::Missing => "device-missing",
            OpenError::Busy => "device-busy",
            OpenError::Refused => "device-refused",
            OpenError::Format(refusal) => refusal.code(),
            OpenError::Unsupported => "unsupported-platform",
        }
    }
}

/// What the engine and the device's render thread share. The render side never blocks: it reads
/// the ring through `try_lock` (held only while the engine swaps or empties the ring) and plays
/// silence when it cannot.
#[derive(Default)]
pub struct Shared {
    pub consumer: Mutex<Option<rtrb::Consumer<f32>>>,
    /// Frames played since the output was opened.
    pub played: AtomicU64,
    pub paused: AtomicBool,
    /// The page's pause, set by the command itself so it is heard at once even while the engine's
    /// thread waits on the network.
    pub hold: Arc<AtomicBool>,
    /// Set when the ring ran dry while playing.
    pub starved: AtomicBool,
    pub channels: AtomicUsize,
}

impl Shared {
    pub fn new(channels: usize) -> Arc<Self> {
        Self::held(channels, Arc::default())
    }

    pub fn held(channels: usize, hold: Arc<AtomicBool>) -> Arc<Self> {
        let shared = Self {
            hold,
            ..Self::default()
        };
        shared.channels.store(channels, Ordering::Relaxed);
        Arc::new(shared)
    }

    /// Fills the device's buffer (interleaved): the song's samples, untouched, then silence when
    /// the ring runs short or playback is paused. No volume, no mixing: the samples go out as
    /// decoded.
    pub fn render(&self, out: &mut [f32]) {
        let channels = self.channels.load(Ordering::Relaxed).max(1);
        if self.paused.load(Ordering::Relaxed) || self.hold.load(Ordering::Relaxed) {
            out.fill(0.0);
            return;
        }
        let mut written = 0;
        if let Ok(mut guard) = self.consumer.try_lock() {
            if let Some(consumer) = guard.as_mut() {
                let whole = (consumer.slots().min(out.len()) / channels) * channels;
                if whole > 0 {
                    if let Ok(chunk) = consumer.read_chunk(whole) {
                        let (a, b) = chunk.as_slices();
                        out[..a.len()].copy_from_slice(a);
                        out[a.len()..a.len() + b.len()].copy_from_slice(b);
                        chunk.commit_all();
                        written = whole;
                    }
                }
            }
        }
        out[written..].fill(0.0);
        self.played
            .fetch_add((written / channels) as u64, Ordering::Relaxed);
        if written < out.len() {
            self.starved.store(true, Ordering::Relaxed);
        }
    }

    /// Empties the ring (a seek or a new song); the render side plays silence meanwhile.
    pub fn flush(&self) {
        let mut guard = self.consumer.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(consumer) = guard.as_mut() {
            let n = consumer.slots();
            if let Ok(chunk) = consumer.read_chunk(n) {
                chunk.commit_all();
            }
        }
    }

    /// Puts a new ring in place (a new song format); answers its writing end.
    pub fn replace_ring(&self, samples: usize, channels: usize) -> rtrb::Producer<f32> {
        let (producer, consumer) = rtrb::RingBuffer::new(samples.max(channels));
        let mut guard = self.consumer.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(consumer);
        self.channels.store(channels, Ordering::Relaxed);
        producer
    }
}

/// An open exclusive device. Dropping it stops the sound and gives the device back to the system.
pub trait ExclusiveOutput {
    fn format(&self) -> DeviceFormat;
    fn device_name(&self) -> &str;
    /// The device format `source` would get on this device, to tell whether the next song can
    /// follow without reopening it.
    fn negotiate(&self, source: &SourceFormat) -> Result<DeviceFormat, Refusal>;
    fn start(&mut self) -> Result<(), OpenError>;
    fn stop(&mut self);
}

#[cfg(target_os = "macos")]
pub use super::coreaudio::{devices, open};

#[cfg(not(target_os = "macos"))]
pub fn devices() -> Vec<DeviceInfo> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
pub fn open(
    _device: Option<&str>,
    _source: &SourceFormat,
    _shared: Arc<Shared>,
) -> Result<Box<dyn ExclusiveOutput>, OpenError> {
    Err(OpenError::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filled(shared: &Shared, samples: &[f32]) -> rtrb::Producer<f32> {
        let mut producer = shared.replace_ring(64, 2);
        for s in samples {
            producer.push(*s).unwrap();
        }
        producer
    }

    #[test]
    fn renders_the_samples_unchanged_then_silence() {
        let shared = Shared::new(2);
        let _producer = filled(&shared, &[0.1, -0.1, 0.2, -0.2, 0.3]);
        let mut out = [9.0f32; 8];
        shared.render(&mut out);
        // Whole frames only: the odd fifth sample waits for its partner.
        assert_eq!(out, [0.1, -0.1, 0.2, -0.2, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(shared.played.load(Ordering::Relaxed), 2);
        assert!(shared.starved.load(Ordering::Relaxed));
    }

    #[test]
    fn paused_plays_silence_and_keeps_the_place() {
        let shared = Shared::new(2);
        let _producer = filled(&shared, &[0.5, 0.5]);
        shared.paused.store(true, Ordering::Relaxed);
        let mut out = [1.0f32; 2];
        shared.render(&mut out);
        assert_eq!(out, [0.0, 0.0]);
        assert_eq!(shared.played.load(Ordering::Relaxed), 0);
        shared.paused.store(false, Ordering::Relaxed);
        shared.render(&mut out);
        assert_eq!(out, [0.5, 0.5]);
    }

    #[test]
    fn the_page_s_pause_is_heard_at_once() {
        let hold = Arc::new(AtomicBool::new(false));
        let shared = Shared::held(2, Arc::clone(&hold));
        let _producer = filled(&shared, &[0.5, 0.5, 0.25, 0.25]);
        hold.store(true, Ordering::Relaxed);
        let mut out = [1.0f32; 2];
        shared.render(&mut out);
        assert_eq!(out, [0.0, 0.0]);
        hold.store(false, Ordering::Relaxed);
        shared.render(&mut out);
        assert_eq!(out, [0.5, 0.5]);
    }

    #[test]
    fn a_flush_empties_the_ring() {
        let shared = Shared::new(2);
        let _producer = filled(&shared, &[0.5, 0.5, 0.25, 0.25]);
        shared.flush();
        let mut out = [1.0f32; 2];
        shared.render(&mut out);
        assert_eq!(out, [0.0, 0.0]);
    }

    #[test]
    fn a_held_ring_means_silence_not_a_wait() {
        let shared = Shared::new(2);
        let _producer = filled(&shared, &[0.5, 0.5]);
        let guard = shared.consumer.lock().unwrap();
        let mut out = [1.0f32; 2];
        shared.render(&mut out);
        assert_eq!(out, [0.0, 0.0]);
        drop(guard);
    }

    #[test]
    fn open_error_codes() {
        assert_eq!(OpenError::Busy.code(), "device-busy");
        assert_eq!(OpenError::Format(Refusal::Bits).code(), "bits-unsupported");
        assert_eq!(OpenError::Unsupported.code(), "unsupported-platform");
    }
}
