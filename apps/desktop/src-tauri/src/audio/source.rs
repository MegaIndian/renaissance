//! A song's bytes as they arrive: the download fills a buffer, the decoder reads and seeks in it and
//! waits for bytes that have not come yet. A stop, seek or new song cancels a waiting read, so the
//! engine never hangs on a slow network.

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use symphonia::core::io::MediaSource;

/// Larger songs are refused: an hour of 24-bit / 192 kHz stereo FLAC is about 2.5 GB uncompressed
/// and well under this compressed, and the whole song is held in memory.
pub const MAX_BYTES: u64 = 1536 * 1024 * 1024;

fn fits(have: u64, adding: u64) -> bool {
    have.checked_add(adding).is_some_and(|n| n <= MAX_BYTES)
}

#[derive(Default)]
struct State {
    data: Vec<u8>,
    /// From Content-Length, when the server sent one.
    total: Option<u64>,
    done: bool,
    failed: Option<String>,
}

/// One song's bytes, shared by the download (writer) and the decoder (readers).
#[derive(Default)]
pub struct Buffer {
    state: Mutex<State>,
    arrived: Condvar,
}

impl Buffer {
    pub fn new(total: Option<u64>) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                total,
                ..State::default()
            }),
            arrived: Condvar::new(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Adds bytes; `false` once the song is over `MAX_BYTES` (the download stops and fails).
    pub fn push(&self, bytes: &[u8]) -> bool {
        let mut state = self.lock();
        if !fits(state.data.len() as u64, bytes.len() as u64) {
            state.failed = Some("too-large".into());
            self.arrived.notify_all();
            return false;
        }
        state.data.extend_from_slice(bytes);
        self.arrived.notify_all();
        true
    }

    /// The length from Content-Length, before the bytes come.
    pub fn set_total(&self, total: Option<u64>) {
        let mut state = self.lock();
        state.total = total;
    }

    pub fn finish(&self) {
        let mut state = self.lock();
        state.done = true;
        let len = state.data.len() as u64;
        state.total = Some(len);
        self.arrived.notify_all();
    }

    pub fn fail(&self, code: &str) {
        let mut state = self.lock();
        state.failed = Some(code.to_string());
        self.arrived.notify_all();
    }

    pub fn failure(&self) -> Option<String> {
        self.lock().failed.clone()
    }

    pub fn total(&self) -> Option<u64> {
        self.lock().total
    }

    /// A reader for the decoder. `cancel` (this song is dropped) or `interrupt` (a command is
    /// waiting for the engine) makes a waiting read give up.
    pub fn reader(self: &Arc<Self>, cancel: Arc<AtomicBool>, interrupt: Arc<AtomicBool>) -> Reader {
        Reader {
            buffer: Arc::clone(self),
            pos: 0,
            cancel,
            interrupt,
        }
    }
}

pub struct Reader {
    buffer: Arc<Buffer>,
    pos: u64,
    cancel: Arc<AtomicBool>,
    interrupt: Arc<AtomicBool>,
}

const WAIT_SLICE: Duration = Duration::from_millis(50);

impl Reader {
    fn stopped(&self) -> bool {
        self.cancel.load(Ordering::Relaxed) || self.interrupt.load(Ordering::Relaxed)
    }

    fn cancelled() -> io::Error {
        // Not `Interrupted`: `read_exact` retries that one.
        io::Error::other("cancelled")
    }
}

impl Read for Reader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        let mut state = self.buffer.lock();
        loop {
            if self.stopped() {
                return Err(Self::cancelled());
            }
            let len = state.data.len() as u64;
            if self.pos < len {
                let start = self.pos as usize;
                let n = out.len().min(state.data.len() - start);
                out[..n].copy_from_slice(&state.data[start..start + n]);
                self.pos += n as u64;
                return Ok(n);
            }
            if let Some(code) = &state.failed {
                return Err(io::Error::other(code.clone()));
            }
            if state.done {
                return Ok(0);
            }
            state = self
                .buffer
                .arrived
                .wait_timeout(state, WAIT_SLICE)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

impl Seek for Reader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let target = match to {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => {
                // The end is known from Content-Length, or once the download is done.
                let mut state = self.buffer.lock();
                loop {
                    if self.stopped() {
                        return Err(Self::cancelled());
                    }
                    if let Some(total) = state.total {
                        break total.checked_add_signed(d);
                    }
                    if let Some(code) = &state.failed {
                        return Err(io::Error::other(code.clone()));
                    }
                    state = self
                        .buffer
                        .arrived
                        .wait_timeout(state, WAIT_SLICE)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
            }
        };
        let target =
            target.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "before start"))?;
        self.pos = target;
        Ok(target)
    }
}

impl MediaSource for Reader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        self.buffer.total()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_has_arrived_and_waits_for_the_rest() {
        let buffer = Buffer::new(Some(6));
        buffer.push(b"abc");
        let mut reader = buffer.reader(Arc::default(), Arc::default());
        let mut out = [0u8; 8];
        assert_eq!(reader.read(&mut out).unwrap(), 3);
        let writer = Arc::clone(&buffer);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            writer.push(b"def");
            writer.finish();
        });
        assert_eq!(reader.read(&mut out).unwrap(), 3);
        assert_eq!(&out[..3], b"def");
        assert_eq!(reader.read(&mut out).unwrap(), 0);
        handle.join().unwrap();
    }

    #[test]
    fn seeks_from_the_start_the_current_place_and_the_end() {
        let buffer = Buffer::new(None);
        buffer.push(b"0123456789");
        buffer.finish();
        let mut reader = buffer.reader(Arc::default(), Arc::default());
        assert_eq!(reader.seek(SeekFrom::End(-3)).unwrap(), 7);
        let mut out = [0u8; 3];
        reader.read_exact(&mut out).unwrap();
        assert_eq!(&out, b"789");
        assert_eq!(reader.seek(SeekFrom::Start(2)).unwrap(), 2);
        assert_eq!(reader.seek(SeekFrom::Current(1)).unwrap(), 3);
        assert!(reader.seek(SeekFrom::Current(-9)).is_err());
        assert_eq!(reader.byte_len(), Some(10));
    }

    #[test]
    fn an_interrupted_read_gives_up_instead_of_waiting() {
        let buffer = Buffer::new(Some(100));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut reader = buffer.reader(Arc::default(), Arc::clone(&cancel));
        let flag = Arc::clone(&cancel);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            flag.store(true, Ordering::Relaxed);
        });
        let err = reader.read(&mut [0u8; 4]).unwrap_err();
        assert_eq!(err.to_string(), "cancelled");
        handle.join().unwrap();
    }

    #[test]
    fn a_failed_download_fails_the_read() {
        let buffer = Buffer::new(None);
        buffer.fail("network");
        let mut reader = buffer.reader(Arc::default(), Arc::default());
        assert_eq!(
            reader.read(&mut [0u8; 4]).unwrap_err().to_string(),
            "network"
        );
    }

    #[test]
    fn refuses_more_than_the_limit() {
        assert!(fits(0, MAX_BYTES));
        assert!(!fits(MAX_BYTES, 1));
        assert!(!fits(u64::MAX, 1));
        let buffer = Buffer::new(None);
        assert!(buffer.push(b"ok"));
        assert!(buffer.failure().is_none());
    }
}
