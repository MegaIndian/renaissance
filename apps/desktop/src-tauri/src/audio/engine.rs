//! The bit-perfect engine (ADR 0035): one thread that decodes the song, keeps the device's ring
//! filled and tells the page where playback is. The page's player stays in charge of the queue; the
//! engine plays what it is told to load, and the song it was told to preload follows without a gap
//! when the device format stays the same. A song at another rate ends first; the page then loads
//! it and the device re-locks to the new rate (a short gap).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::decode::{frames_to_ms, ms_to_frames, widen, Codec, DecodeError, Decoder};
use super::format::{continues, DeviceFormat, SourceFormat};
use super::output::{ExclusiveOutput, OpenError, Shared};
use super::source::Buffer;

/// Seconds of samples the ring holds.
const RING_SECONDS: usize = 2;
/// How full the ring must be before playback is said to be under way again after running dry.
const READY_MS: u64 = 250;
const TIME_EVERY: Duration = Duration::from_millis(250);
/// An open device with nothing loaded is given back to the system after this long.
const IDLE_RELEASE: Duration = Duration::from_secs(10);

pub enum Command {
    Load { item: String, position_ms: u64 },
    Preload(Option<String>),
    Play,
    Pause,
    Seek(u64),
    Stop,
    Device(Option<String>),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    /// `playing`, `paused`, `waiting` (the ring ran dry) or `idle`.
    State { state: &'static str },
    #[serde(rename_all = "camelCase")]
    Time {
        position_ms: u64,
        duration_ms: Option<u64>,
    },
    /// What the device was set to for this song.
    #[serde(rename_all = "camelCase")]
    Format {
        item: String,
        codec: Codec,
        source: SourceFormat,
        device: DeviceFormat,
        device_name: String,
    },
    /// The song ended. `next` is the preloaded song that is already playing on (gapless), or
    /// `None` when nothing follows without a new load.
    Ended { next: Option<String> },
    /// `item` could not play: `code` says why. The page plays it through normal output when the
    /// device or the format is the reason.
    Error { item: Option<String>, code: String },
}

/// Starts a song's download; `cancel` stops it and any read waiting on it.
pub trait Fetch: Send {
    fn fetch(&self, item: &str, cancel: Arc<AtomicBool>) -> Arc<Buffer>;
}

pub type Opener = Box<
    dyn Fn(Option<&str>, &SourceFormat, Arc<Shared>) -> Result<Box<dyn ExclusiveOutput>, OpenError>
        + Send,
>;

struct Song {
    item: String,
    cancel: Arc<AtomicBool>,
    buffer: Arc<Buffer>,
    decoder: Option<Decoder>,
}

impl Song {
    fn cancel(&self) {
        self.cancel.store(true, Ordering::Relaxed);
    }

    /// Opens the decoder (once). Waits for the first bytes of the song.
    fn open(&mut self) -> Result<&mut Decoder, DecodeError> {
        if self.decoder.is_none() {
            let reader = self.buffer.reader(Arc::clone(&self.cancel));
            self.decoder = Some(Decoder::open(Box::new(reader), None)?);
        }
        Ok(self.decoder.as_mut().expect("opened above"))
    }
}

impl Drop for Song {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// Where a song is on the played-frames clock: its frame `base` plays at clock frame `start`.
#[derive(Clone, Debug)]
struct Timing {
    item: String,
    start: u64,
    base: u64,
    rate: u32,
    duration_ms: Option<u64>,
    codec: Codec,
    source: SourceFormat,
}

pub struct Engine {
    events: Box<dyn Fn(Event) + Send>,
    fetch: Box<dyn Fetch>,
    open: Opener,
    device: Option<String>,
    shared: Arc<Shared>,
    output: Option<Box<dyn ExclusiveOutput>>,
    producer: Option<rtrb::Producer<f32>>,
    /// The song being decoded into the ring.
    decoding: Option<Song>,
    /// The audible song's decoder after it finished decoding and the next one took over (gapless),
    /// kept until its last frame plays so a seek back into it still works.
    tail: Option<Song>,
    next: Option<Song>,
    audible: Option<Timing>,
    upcoming: Option<Timing>,
    /// Frames written into the ring on the played-frames clock.
    written: u64,
    pending: Vec<f32>,
    widened: Vec<f32>,
    playing: bool,
    draining: bool,
    waiting: bool,
    last_time: Option<Instant>,
    idle_since: Option<Instant>,
}

impl Engine {
    pub fn new(events: Box<dyn Fn(Event) + Send>, fetch: Box<dyn Fetch>, open: Opener) -> Self {
        Self {
            events,
            fetch,
            open,
            device: None,
            shared: Shared::new(2),
            output: None,
            producer: None,
            decoding: None,
            tail: None,
            next: None,
            audible: None,
            upcoming: None,
            written: 0,
            pending: Vec::new(),
            widened: Vec::new(),
            playing: false,
            draining: false,
            waiting: false,
            last_time: None,
            idle_since: None,
        }
    }

    /// The engine's thread: commands first, then decoding while the ring has room, then the clock.
    pub fn run(mut self, commands: Receiver<Command>) {
        loop {
            let wait = if self.has_work() {
                Duration::ZERO
            } else {
                Duration::from_millis(15)
            };
            match commands.recv_timeout(wait) {
                Ok(command) => {
                    self.handle(command);
                    // Take every waiting command before decoding more.
                    while let Ok(command) = commands.try_recv() {
                        self.handle(command);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            self.pump();
            self.tick(Instant::now());
        }
        self.stop();
    }

    fn emit(&self, event: Event) {
        (self.events)(event);
    }

    fn played(&self) -> u64 {
        self.shared.played.load(Ordering::Relaxed)
    }

    fn has_work(&self) -> bool {
        let room = self.producer.as_ref().is_some_and(|p| p.slots() > 0);
        room && (!self.pending.is_empty()
            || self
                .decoding
                .as_ref()
                .and_then(|s| s.decoder.as_ref())
                .is_some_and(|d| !d.ended()))
    }

    pub fn handle(&mut self, command: Command) {
        match command {
            Command::Load { item, position_ms } => self.load(item, position_ms),
            Command::Preload(item) => self.preload(item),
            Command::Play => self.play(),
            Command::Pause => {
                self.playing = false;
                self.shared.paused.store(true, Ordering::Relaxed);
                if let Some(output) = self.output.as_mut() {
                    output.stop();
                }
                if self.audible.is_some() {
                    self.emit(Event::State { state: "paused" });
                }
            }
            Command::Seek(ms) => self.seek(ms),
            Command::Stop => {
                let busy = self.audible.is_some() || self.output.is_some();
                self.stop();
                if busy {
                    self.emit(Event::State { state: "idle" });
                }
            }
            Command::Device(device) => {
                if device != self.device {
                    self.device = device;
                    // The next load opens the new device.
                    let was_playing = self.audible.is_some();
                    self.stop();
                    if was_playing {
                        self.emit(Event::State { state: "idle" });
                    }
                }
            }
        }
    }

    /// Back to nothing: downloads cancelled, the ring emptied and the device given back.
    fn stop(&mut self) {
        self.clear_songs();
        self.next = None;
        self.playing = false;
        self.shared.paused.store(true, Ordering::Relaxed);
        self.close_output();
    }

    fn close_output(&mut self) {
        self.output = None;
        self.producer = None;
        self.idle_since = None;
    }

    fn clear_songs(&mut self) {
        self.decoding = None;
        self.tail = None;
        self.audible = None;
        self.upcoming = None;
        self.pending.clear();
        self.draining = false;
        self.waiting = false;
        self.shared.flush();
        self.written = self.played();
    }

    fn song(&self, item: String) -> Song {
        let cancel = Arc::new(AtomicBool::new(false));
        let buffer = self.fetch.fetch(&item, Arc::clone(&cancel));
        Song {
            item,
            cancel,
            buffer,
            decoder: None,
        }
    }

    fn fail(&mut self, item: Option<String>, code: String) {
        self.emit(Event::Error { item, code });
    }

    fn load(&mut self, item: String, position_ms: u64) {
        self.clear_songs();
        self.playing = false;
        self.shared.paused.store(true, Ordering::Relaxed);
        let mut song = match self.next.take() {
            Some(next) if next.item == item => next,
            _ => self.song(item.clone()),
        };
        let (source, codec) = match song.open() {
            Ok(decoder) => (decoder.format, decoder.codec),
            Err(error) => {
                // The probe reports a failed download as an unknown format; the download's own
                // code says what happened.
                let code = song.buffer.failure().unwrap_or_else(|| error.code());
                return self.fail(Some(item), code);
            }
        };

        // Keep the device when the format stays; otherwise reopen it at the new one.
        let kept = self
            .output
            .as_ref()
            .and_then(|o| o.negotiate(&source).ok().map(|f| (o.format(), f)))
            .is_some_and(|(now, wanted)| continues(&now, &wanted));
        if !kept {
            self.close_output();
            // The render callback reads whichever ring is in place; this one is sized once the
            // device format is known.
            let shared = Shared::new(2);
            match (self.open)(self.device.as_deref(), &source, Arc::clone(&shared)) {
                Ok(output) => {
                    let format = output.format();
                    let channels = usize::from(format.channels);
                    self.producer = Some(
                        shared
                            .replace_ring(format.rate as usize * channels * RING_SECONDS, channels),
                    );
                    shared.paused.store(true, Ordering::Relaxed);
                    self.shared = shared;
                    self.output = Some(output);
                    self.written = 0;
                }
                Err(error) => return self.fail(Some(item), error.code().to_string()),
            }
        }
        let Some(output) = self.output.as_ref() else {
            return;
        };
        let device = output.format();
        self.emit(Event::Format {
            item: item.clone(),
            codec,
            source,
            device,
            device_name: output.device_name().to_string(),
        });

        let decoder = song.decoder.as_mut().expect("opened above");
        let base = if position_ms > 0 {
            match decoder.seek_ms(position_ms) {
                Ok(frame) => frame,
                Err(error) => return self.fail(Some(item), error.code()),
            }
        } else {
            0
        };
        self.audible = Some(Timing {
            item,
            start: self.written,
            base,
            rate: source.rate,
            duration_ms: decoder.duration_ms(),
            codec,
            source,
        });
        self.decoding = Some(song);
        self.idle_since = None;
        self.last_time = None;
    }

    fn preload(&mut self, item: Option<String>) {
        match item {
            Some(item) => {
                let already = self.next.as_ref().is_some_and(|n| n.item == item)
                    || self.upcoming.as_ref().is_some_and(|u| u.item == item);
                if !already {
                    self.next = Some(self.song(item));
                }
            }
            None => self.next = None,
        }
    }

    fn play(&mut self) {
        if self.audible.is_none() {
            return;
        }
        self.playing = true;
        self.shared.paused.store(false, Ordering::Relaxed);
        if let Some(output) = self.output.as_mut() {
            if let Err(error) = output.start() {
                let item = self.audible.as_ref().map(|a| a.item.clone());
                self.stop();
                return self.fail(item, error.code().to_string());
            }
        }
        self.waiting = !self.ready();
        self.emit(Event::State {
            state: if self.waiting { "waiting" } else { "playing" },
        });
    }

    /// Enough in the ring to play on, or nothing more coming.
    fn ready(&self) -> bool {
        let Some(audible) = &self.audible else {
            return false;
        };
        let buffered = self.written.saturating_sub(self.played());
        self.draining || buffered >= ms_to_frames(READY_MS, audible.rate)
    }

    fn seek(&mut self, ms: u64) {
        let Some(mut audible) = self.audible.take() else {
            return;
        };
        // A gapless hand-over that has not played yet is undone: the audible song decodes again
        // and the next one waits.
        if let Some(tail) = self.tail.take() {
            if let Some(mut next) = self.decoding.take() {
                if let Some(decoder) = next.decoder.as_mut() {
                    if decoder.rewind().is_ok() {
                        self.next = Some(next);
                    }
                }
            }
            self.decoding = Some(tail);
            self.upcoming = None;
        }
        let item = audible.item.clone();
        let Some(decoder) = self.decoding.as_mut().and_then(|s| s.decoder.as_mut()) else {
            return;
        };
        let base = match decoder.seek_ms(ms) {
            Ok(frame) => frame,
            Err(error) => return self.fail(Some(item), error.code()),
        };
        self.pending.clear();
        self.draining = false;
        self.shared.flush();
        self.written = self.played();
        audible.start = self.written;
        audible.base = base;
        self.audible = Some(audible);
        self.last_time = None;
        if self.playing {
            self.waiting = true;
        }
    }

    /// Decodes while the ring has room.
    pub fn pump(&mut self) {
        for _ in 0..64 {
            if !self.flush_pending() {
                return;
            }
            let out_channels = self
                .output
                .as_ref()
                .map(|o| usize::from(o.format().channels))
                .unwrap_or(2);
            let Some(song) = self.decoding.as_mut() else {
                return;
            };
            let Some(decoder) = song.decoder.as_mut() else {
                return;
            };
            if decoder.ended() {
                return;
            }
            let channels = usize::from(decoder.format.channels);
            match decoder.next_block() {
                Ok(Some(block)) => {
                    if channels == 1 && out_channels > 1 {
                        widen(block, out_channels, &mut self.widened);
                        std::mem::swap(&mut self.pending, &mut self.widened);
                    } else {
                        self.pending.clear();
                        self.pending.extend_from_slice(block);
                    }
                }
                Ok(None) => return self.decoded_to_the_end(),
                Err(DecodeError::Io(code)) if code == "cancelled" => return,
                Err(error) => {
                    let item = song.item.clone();
                    self.decoding = None;
                    // What is in the ring still plays; then the song ends with the error.
                    self.draining = true;
                    return self.fail(Some(item), error.code());
                }
            }
        }
    }

    /// Writes decoded samples into the ring; `false` while some are still waiting for room.
    fn flush_pending(&mut self) -> bool {
        if self.pending.is_empty() {
            return true;
        }
        let Some(producer) = self.producer.as_mut() else {
            self.pending.clear();
            return true;
        };
        let channels = self.shared.channels.load(Ordering::Relaxed).max(1);
        let room = (producer.slots().min(self.pending.len()) / channels) * channels;
        if room == 0 {
            return false;
        }
        if let Ok(mut chunk) = producer.write_chunk(room) {
            let (a, b) = chunk.as_mut_slices();
            let split = a.len();
            a.copy_from_slice(&self.pending[..split]);
            b.copy_from_slice(&self.pending[split..room]);
            chunk.commit_all();
        }
        self.pending.drain(..room);
        self.written += (room / channels) as u64;
        self.pending.is_empty()
    }

    /// The decoder reached the end of the song: the preloaded song carries on in the same ring when
    /// the device format stays the same; otherwise the ring plays out and the song ends.
    fn decoded_to_the_end(&mut self) {
        let Some(mut next) = self.next.take() else {
            self.draining = true;
            return;
        };
        let same = match (next.open(), self.output.as_ref()) {
            (Ok(decoder), Some(output)) => {
                let source = decoder.format;
                output
                    .negotiate(&source)
                    .is_ok_and(|wanted| continues(&output.format(), &wanted))
                    .then_some((source, decoder.codec, decoder.duration_ms()))
            }
            _ => None,
        };
        match same {
            Some((source, codec, duration_ms)) => {
                self.upcoming = Some(Timing {
                    item: next.item.clone(),
                    start: self.written,
                    base: 0,
                    rate: source.rate,
                    duration_ms,
                    codec,
                    source,
                });
                self.tail = self.decoding.replace(next);
            }
            None => {
                self.next = Some(next);
                self.draining = true;
            }
        }
    }

    /// The clock: hand-overs, the end of the song, running dry and the position for the page.
    pub fn tick(&mut self, now: Instant) {
        let played = self.played();
        if let Some(upcoming) = self.upcoming.take() {
            if played >= upcoming.start {
                self.tail = None;
                let item = upcoming.item.clone();
                self.audible = Some(upcoming.clone());
                self.last_time = None;
                self.emit(Event::Ended {
                    next: Some(item.clone()),
                });
                if let Some(output) = self.output.as_ref() {
                    self.emit(Event::Format {
                        item,
                        codec: upcoming.codec,
                        source: upcoming.source,
                        device: output.format(),
                        device_name: output.device_name().to_string(),
                    });
                }
            } else {
                self.upcoming = Some(upcoming);
            }
        }

        if self.draining && self.upcoming.is_none() && played >= self.written {
            if let Some(audible) = self.audible.take() {
                self.emit(Event::Time {
                    position_ms: audible
                        .duration_ms
                        .unwrap_or_else(|| self.position_of(&audible, played)),
                    duration_ms: audible.duration_ms,
                });
                self.decoding = None;
                self.draining = false;
                self.playing = false;
                self.shared.paused.store(true, Ordering::Relaxed);
                self.emit(Event::Ended { next: None });
                self.idle_since = Some(now);
            }
        }

        if self.audible.is_none() {
            if let Some(since) = self.idle_since {
                if self.output.is_some() && now.duration_since(since) >= IDLE_RELEASE {
                    self.close_output();
                }
            }
            return;
        }

        if self.playing {
            let starved = self.shared.starved.swap(false, Ordering::Relaxed);
            if !self.waiting && starved && !self.draining && played >= self.written {
                self.waiting = true;
                self.emit(Event::State { state: "waiting" });
            } else if self.waiting && self.ready() {
                self.waiting = false;
                self.emit(Event::State { state: "playing" });
            }
        }

        let due = self
            .last_time
            .is_none_or(|last| now.duration_since(last) >= TIME_EVERY);
        if due {
            if let Some(audible) = &self.audible {
                let position_ms = self.position_of(audible, played);
                let duration_ms = audible.duration_ms;
                self.last_time = Some(now);
                self.emit(Event::Time {
                    position_ms,
                    duration_ms,
                });
            }
        }
    }

    fn position_of(&self, timing: &Timing, played: u64) -> u64 {
        let frames = timing.base + played.saturating_sub(timing.start);
        let ms = frames_to_ms(frames, timing.rate);
        timing.duration_ms.map_or(ms, |d| ms.min(d))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::decode::tests::wav;
    use crate::audio::format::{negotiate, PhysicalFormat, Refusal};
    use std::collections::HashMap;
    use std::sync::Mutex;

    /// Songs from memory instead of the server.
    struct Songs(HashMap<String, Vec<u8>>);

    impl Fetch for Songs {
        fn fetch(&self, item: &str, _cancel: Arc<AtomicBool>) -> Arc<Buffer> {
            let buffer = Buffer::new(None);
            match self.0.get(item) {
                Some(bytes) => {
                    buffer.push(bytes);
                    buffer.finish();
                }
                None => buffer.fail("http-404"),
            }
            buffer
        }
    }

    /// A device that plays when the test says so (by calling `render`).
    struct FakeOutput {
        formats: Vec<PhysicalFormat>,
        chosen: DeviceFormat,
    }

    impl ExclusiveOutput for FakeOutput {
        fn format(&self) -> DeviceFormat {
            self.chosen
        }
        fn device_name(&self) -> &str {
            "Fake DAC"
        }
        fn negotiate(&self, source: &SourceFormat) -> Result<DeviceFormat, Refusal> {
            negotiate(source, &self.formats)
        }
        fn start(&mut self) -> Result<(), OpenError> {
            Ok(())
        }
        fn stop(&mut self) {}
    }

    fn dac() -> Vec<PhysicalFormat> {
        [44_100.0, 48_000.0, 96_000.0]
            .into_iter()
            .flat_map(|rate| {
                [16, 24].map(|bits| PhysicalFormat {
                    min_rate: rate,
                    max_rate: rate,
                    bits,
                    float: false,
                    channels: 2,
                })
            })
            .collect()
    }

    struct Rig {
        engine: Engine,
        events: Arc<Mutex<Vec<Event>>>,
        opens: Arc<Mutex<u32>>,
        clock: Instant,
    }

    fn rig(songs: &[(&str, Vec<u8>)]) -> Rig {
        let events = Arc::new(Mutex::new(Vec::new()));
        let opens = Arc::new(Mutex::new(0));
        let sink = Arc::clone(&events);
        let counter = Arc::clone(&opens);
        let engine = Engine::new(
            Box::new(move |e| sink.lock().unwrap().push(e)),
            Box::new(Songs(
                songs
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.clone()))
                    .collect(),
            )),
            Box::new(move |_device, source, _shared| {
                *counter.lock().unwrap() += 1;
                let formats = dac();
                let chosen = negotiate(source, &formats).map_err(OpenError::Format)?;
                Ok(Box::new(FakeOutput { formats, chosen }) as Box<dyn ExclusiveOutput>)
            }),
        );
        Rig {
            engine,
            events,
            opens,
            clock: Instant::now(),
        }
    }

    impl Rig {
        fn take(&self) -> Vec<Event> {
            std::mem::take(&mut *self.events.lock().unwrap())
        }

        /// Plays `frames` frames through the fake device, decoding as the engine would; answers
        /// the samples the device got.
        fn play_frames(&mut self, frames: usize) -> Vec<f32> {
            let mut got = Vec::new();
            let mut left = frames;
            while left > 0 {
                self.engine.pump();
                let n = left.min(512);
                let mut out = vec![0.0f32; n * 2];
                self.engine.shared.render(&mut out);
                got.extend_from_slice(&out);
                left -= n;
                self.clock += Duration::from_millis(300);
                self.engine.tick(self.clock);
            }
            got
        }
    }

    fn sample(v: f32) -> i32 {
        (v * 32_768.0).round() as i32
    }

    #[test]
    fn a_song_loads_plays_and_ends() {
        let mut rig = rig(&[("a", wav(44_100, 16, 2, 4_410))]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Play);
        let events = rig.take();
        assert!(matches!(
            &events[0],
            Event::Format { item, codec, source, device, device_name }
                if item == "a" && *codec == Codec::Pcm && source.rate == 44_100 && device.bits == 16 && !device.float
                    && device_name == "Fake DAC"
        ));
        assert!(events.contains(&Event::State { state: "waiting" }));
        let got = rig.play_frames(6_000);
        assert_eq!(sample(got[2 * 7]), 7);
        let events = rig.take();
        assert!(events.contains(&Event::State { state: "playing" }));
        assert!(events.contains(&Event::Ended { next: None }));
        assert!(events.contains(&Event::Time {
            position_ms: 100,
            duration_ms: Some(100)
        }));
    }

    #[test]
    fn the_next_song_at_the_same_format_follows_without_a_gap() {
        let mut rig = rig(&[
            ("a", wav(44_100, 16, 2, 1_000)),
            ("b", wav(44_100, 16, 2, 1_000)),
        ]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Preload(Some("b".into())));
        rig.engine.handle(Command::Play);
        let got = rig.play_frames(2_048);
        // Frame 999 of a, then frame 0 of b, with no silence between.
        assert_eq!(sample(got[2 * 999]), 999);
        assert_eq!(sample(got[2 * 1_000]), 0);
        assert_eq!(sample(got[2 * 1_001]), 1);
        assert_eq!(sample(got[2 * 1_999]), 999);
        let events = rig.take();
        assert!(events.contains(&Event::Ended {
            next: Some("b".into())
        }));
        assert!(events.contains(&Event::Ended { next: None }));
        assert_eq!(*rig.opens.lock().unwrap(), 1);
    }

    #[test]
    fn a_rate_change_ends_the_song_and_the_next_load_re_locks_the_device() {
        let mut rig = rig(&[
            ("a", wav(44_100, 16, 2, 1_000)),
            ("b", wav(96_000, 24, 2, 1_000)),
        ]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Preload(Some("b".into())));
        rig.engine.handle(Command::Play);
        rig.play_frames(1_500);
        let events = rig.take();
        assert!(events.contains(&Event::Ended { next: None }));
        assert!(!events.contains(&Event::Ended {
            next: Some("b".into())
        }));
        rig.engine.handle(Command::Load {
            item: "b".into(),
            position_ms: 0,
        });
        let events = rig.take();
        assert!(matches!(
            &events[0],
            Event::Format { item, device, .. } if item == "b" && device.rate == 96_000 && device.bits == 24
        ));
        assert_eq!(*rig.opens.lock().unwrap(), 2);
    }

    #[test]
    fn a_format_the_device_cannot_take_is_refused_with_a_code() {
        let mut rig = rig(&[("hi", wav(192_000, 24, 2, 100))]);
        rig.engine.handle(Command::Load {
            item: "hi".into(),
            position_ms: 0,
        });
        assert_eq!(
            rig.take(),
            vec![Event::Error {
                item: Some("hi".into()),
                code: "rate-unsupported".into()
            }]
        );
    }

    #[test]
    fn a_song_the_server_refuses_is_an_error() {
        let mut rig = rig(&[]);
        rig.engine.handle(Command::Load {
            item: "gone".into(),
            position_ms: 0,
        });
        assert_eq!(
            rig.take(),
            vec![Event::Error {
                item: Some("gone".into()),
                code: "http-404".into()
            }]
        );
    }

    #[test]
    fn a_seek_moves_the_clock_and_the_samples() {
        let mut rig = rig(&[("a", wav(48_000, 16, 2, 48_000))]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Play);
        rig.play_frames(1_000);
        rig.take();
        rig.engine.handle(Command::Seek(500));
        let got = rig.play_frames(512);
        // Frame 24,000 counts as 0 (values run modulo 1000), 24,001 as 1.
        assert_eq!(sample(got[0]), 0);
        assert_eq!(sample(got[2]), 1);
        let events = rig.take();
        assert!(events.iter().any(|e| matches!(
            e,
            Event::Time { position_ms, .. } if (500..520).contains(position_ms)
        )));
    }

    #[test]
    fn loading_at_a_position_starts_there() {
        let mut rig = rig(&[("a", wav(48_000, 16, 2, 48_000))]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 250,
        });
        rig.engine.handle(Command::Play);
        let got = rig.play_frames(4);
        assert_eq!(sample(got[0]), 0);
        assert_eq!(sample(got[2]), 1);
        assert!(rig.take().iter().any(|e| matches!(
            e,
            Event::Time { position_ms, .. } if *position_ms == 250
        )));
    }

    #[test]
    fn pause_stops_the_clock() {
        let mut rig = rig(&[("a", wav(48_000, 16, 2, 48_000))]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Play);
        rig.play_frames(4_800);
        rig.engine.handle(Command::Pause);
        rig.take();
        rig.play_frames(4_800);
        let times: Vec<u64> = rig
            .take()
            .into_iter()
            .filter_map(|e| match e {
                Event::Time { position_ms, .. } => Some(position_ms),
                _ => None,
            })
            .collect();
        assert!(times.iter().all(|t| *t == times[0]), "{times:?}");
        assert!((100..=110).contains(&times[0]), "{times:?}");
    }

    #[test]
    fn a_seek_before_a_gapless_hand_over_plays_the_first_song_again() {
        let mut rig = rig(&[
            ("a", wav(48_000, 16, 2, 4_800)),
            ("b", wav(48_000, 16, 2, 4_800)),
        ]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        rig.engine.handle(Command::Preload(Some("b".into())));
        rig.engine.handle(Command::Play);
        // The whole of a fits in the ring, so b is already being decoded after a few blocks.
        rig.play_frames(512);
        assert!(rig.engine.upcoming.is_some());
        rig.take();
        rig.engine.handle(Command::Seek(0));
        assert!(rig.engine.upcoming.is_none());
        let got = rig.play_frames(10_000);
        assert_eq!(sample(got[0]), 0);
        let events = rig.take();
        assert!(events.contains(&Event::Ended {
            next: Some("b".into())
        }));
    }

    #[test]
    fn stop_gives_the_device_back() {
        let mut rig = rig(&[("a", wav(48_000, 16, 2, 4_800))]);
        rig.engine.handle(Command::Load {
            item: "a".into(),
            position_ms: 0,
        });
        assert!(rig.engine.output.is_some());
        rig.engine.handle(Command::Stop);
        assert!(rig.engine.output.is_none());
        assert_eq!(rig.take().last(), Some(&Event::State { state: "idle" }));
    }

    #[test]
    fn events_are_json_the_page_reads() {
        let json = serde_json::to_string(&Event::Ended {
            next: Some("b".into()),
        })
        .unwrap();
        assert_eq!(json, r#"{"type":"ended","next":"b"}"#);
        let json = serde_json::to_string(&Event::Time {
            position_ms: 5,
            duration_ms: None,
        })
        .unwrap();
        assert_eq!(json, r#"{"type":"time","positionMs":5,"durationMs":null}"#);
    }
}
