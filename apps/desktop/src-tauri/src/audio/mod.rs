//! Bit-perfect output (F33, ADR 0035): the page's player can hand a song to a native engine that
//! plays it on the device exclusively at the song's own rate and depth. The page sends the server
//! and token once (`audio_connect`); after that it names songs by id only, and the shell builds the
//! one URL it fetches. The token stays here, in memory, and never goes back to the page.
//!
//! The bridge's commands: `audio_settings`, `set_audio_settings`, `audio_connect`,
//! `audio_load`, `audio_preload`, `audio_play`, `audio_pause`, `audio_seek`, `audio_stop`. Events go
//! to the page through `window.__renaissanceDesktopAudio` (bridge.js), as JSON the shell wrote.

// The exclusive output is macOS only until the Windows slice: elsewhere the device formats and
// refusals are compiled (and tested) but nothing opens a device.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

#[cfg(target_os = "macos")]
mod coreaudio;
pub mod decode;
pub mod engine;
pub mod format;
pub mod output;
pub mod source;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};

use engine::{Command, Controls, Engine, Event, Fetch};
use output::DeviceInfo;
use source::{Buffer, MAX_BYTES};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    #[default]
    Normal,
    BitPerfect,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub mode: Mode,
    /// A device name from `audio_devices`; `None` follows the system's output.
    #[serde(default)]
    pub device: Option<String>,
}

#[derive(Clone)]
struct Server {
    base: url::Url,
    token: String,
}

pub struct Audio {
    commands: Mutex<Sender<Command>>,
    controls: Controls,
    settings: Mutex<AudioSettings>,
    server: Arc<Mutex<Option<Server>>>,
    /// Whether this system has an exclusive output at all (macOS for now).
    pub supported: bool,
}

const SETTINGS_FILE: &str = "audio.json";

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(SETTINGS_FILE))
}

fn load_settings<R: Runtime>(app: &AppHandle<R>) -> AudioSettings {
    settings_path(app)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn store_settings<R: Runtime>(app: &AppHandle<R>, settings: &AudioSettings) {
    let Some(path) = settings_path(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(bytes) = serde_json::to_vec(settings) {
        let _ = std::fs::write(path, bytes);
    }
}

/// A Jellyfin item id: hex with or without dashes. Anything else never reaches a URL.
pub fn valid_item(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// The server the page signed in to: http or https, a host, no user name or password in it. The
/// query and fragment are dropped.
pub fn server_url(raw: &str) -> Option<url::Url> {
    let mut url = url::Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    Some(url)
}

/// A token that can go in the Authorization header as it is: printable ASCII, no quote or
/// backslash, at most 256 characters.
pub fn valid_token(token: &str) -> bool {
    (1..=256).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_graphic() && b != b'"' && b != b'\\')
}

/// The one URL the engine fetches: the song's original file (`/Audio/{id}/stream?static=true`),
/// under whatever path the server lives at.
pub fn stream_url(base: &url::Url, item: &str) -> Option<url::Url> {
    if !valid_item(item) {
        return None;
    }
    let mut url = base.clone();
    url.path_segments_mut()
        .ok()?
        .pop_if_empty()
        .extend(["Audio", item, "stream"]);
    url.set_query(Some("static=true"));
    Some(url)
}

fn authorization(token: &str) -> String {
    format!(
        "MediaBrowser Client=\"Renaissance Desktop\", Device=\"Desktop\", DeviceId=\"renaissance-desktop\", Version=\"{}\", Token=\"{token}\"",
        env!("CARGO_PKG_VERSION")
    )
}

/// Downloads songs from the connected server into a `Buffer`.
struct HttpFetch {
    server: Arc<Mutex<Option<Server>>>,
    client: reqwest::Client,
}

impl Fetch for HttpFetch {
    fn fetch(&self, item: &str, cancel: Arc<AtomicBool>) -> Arc<Buffer> {
        let server = self
            .server
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let buffer = Buffer::new(None);
        let Some(server) = server else {
            buffer.fail("not-connected");
            return buffer;
        };
        let Some(url) = stream_url(&server.base, item) else {
            buffer.fail("bad-item");
            return buffer;
        };
        let request = self
            .client
            .get(url)
            .header(reqwest::header::AUTHORIZATION, authorization(&server.token));
        let target = Arc::clone(&buffer);
        tauri::async_runtime::spawn(async move {
            let response = match request.send().await {
                Ok(response) => response,
                Err(_) => return target.fail("network"),
            };
            let status = response.status();
            if !status.is_success() {
                return target.fail(&format!("http-{}", status.as_u16()));
            }
            if response.content_length().is_some_and(|n| n > MAX_BYTES) {
                return target.fail("too-large");
            }
            target.set_total(response.content_length());
            let mut body = response.bytes_stream();
            while let Some(chunk) = body.next().await {
                if cancel.load(Ordering::Relaxed) {
                    return;
                }
                match chunk {
                    Ok(bytes) => {
                        if !target.push(&bytes) {
                            return;
                        }
                    }
                    Err(_) => return target.fail("network"),
                }
            }
            target.finish();
        });
        buffer
    }
}

/// Sends an engine event to the page. The JSON is the shell's own (numbers, fixed words, the
/// device's name and an item id that passed `valid_item`), and JSON is a JavaScript expression.
fn send_to_page<R: Runtime>(app: &AppHandle<R>, event: &Event) {
    let Ok(json) = serde_json::to_string(event) else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!(
            "window.__renaissanceDesktopAudio && window.__renaissanceDesktopAudio({json})"
        ));
    }
}

/// Starts the engine's thread and answers the state the commands use.
pub fn start<R: Runtime>(app: &AppHandle<R>) -> Audio {
    let settings = load_settings(app);
    let server = Arc::new(Mutex::new(None));
    let client = reqwest::Client::builder()
        // The song is on the server the page signed in to; a redirect elsewhere is not followed.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_default();
    let fetch = HttpFetch {
        server: Arc::clone(&server),
        client,
    };
    let (sender, receiver) = channel();
    let events = app.clone();
    let controls = Controls::default();
    let engine_controls = controls.clone();
    // A device chosen earlier that is not connected now: the system's output until it is back.
    let settings = checked(settings, &output::devices());
    let _ = sender.send(Command::Device(settings.device.clone()));
    // Built on its own thread: the device it opens stays there.
    let _ = std::thread::Builder::new()
        .name("renaissance-audio".into())
        .spawn(move || {
            Engine::new(
                Box::new(move |event| send_to_page(&events, &event)),
                Box::new(fetch),
                Box::new(output::open),
                engine_controls,
            )
            .run(receiver)
        });
    Audio {
        commands: Mutex::new(sender),
        controls,
        settings: Mutex::new(settings),
        server,
        supported: cfg!(target_os = "macos"),
    }
}

impl Audio {
    fn send(&self, command: Command) {
        match command {
            // These replace or move the song: a read the engine waits on gives way to them.
            Command::Load { .. } | Command::Seek(_) | Command::Stop | Command::Device(_) => {
                self.controls.interrupt.store(true, Ordering::Relaxed);
            }
            Command::Pause => self.controls.hold.store(true, Ordering::Relaxed),
            Command::Play => self.controls.hold.store(false, Ordering::Relaxed),
            Command::Preload(_) => {}
        }
        let _ = self
            .commands
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(command);
    }

    fn bit_perfect(&self) -> bool {
        self.supported
            && self.settings.lock().unwrap_or_else(|e| e.into_inner()).mode == Mode::BitPerfect
    }
}

/// The settings with the device checked against what is connected now; a device that is gone
/// falls back to the system's output.
pub fn checked(settings: AudioSettings, devices: &[DeviceInfo]) -> AudioSettings {
    let device = settings
        .device
        .filter(|name| devices.iter().any(|d| &d.id == name));
    AudioSettings { device, ..settings }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOptions {
    supported: bool,
    settings: AudioSettings,
    devices: Vec<DeviceInfo>,
}

/// What Settings shows: whether this system can, the chosen mode and device, and the devices.
#[tauri::command]
pub fn audio_settings(audio: State<'_, Audio>) -> AudioOptions {
    let devices = if audio.supported {
        output::devices()
    } else {
        Vec::new()
    };
    let stored = audio
        .settings
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let settings = checked(stored, &devices);
    AudioOptions {
        supported: audio.supported,
        settings,
        devices,
    }
}

/// Changes the mode or device; answers what was kept. Back to normal stops the engine and gives
/// the device back at once.
#[tauri::command]
pub fn set_audio_settings(
    app: AppHandle,
    audio: State<'_, Audio>,
    settings: AudioSettings,
) -> Result<AudioSettings, String> {
    if !audio.supported && settings.mode == Mode::BitPerfect {
        return Err("unsupported-platform".into());
    }
    let settings = checked(settings, &output::devices());
    *audio.settings.lock().unwrap_or_else(|e| e.into_inner()) = settings.clone();
    store_settings(&app, &settings);
    audio.send(Command::Device(settings.device.clone()));
    if settings.mode == Mode::Normal {
        audio.send(Command::Stop);
    }
    Ok(settings)
}

/// The server and token the engine fetches songs with, kept in memory only. An empty server
/// forgets them (sign-out).
#[tauri::command]
pub fn audio_connect(audio: State<'_, Audio>, server: String, token: String) -> Result<(), String> {
    let mut slot = audio.server.lock().unwrap_or_else(|e| e.into_inner());
    if server.is_empty() {
        *slot = None;
        drop(slot);
        audio.send(Command::Stop);
        return Ok(());
    }
    let base = server_url(&server).ok_or("bad-server")?;
    if !valid_token(&token) {
        return Err("bad-token".into());
    }
    *slot = Some(Server { base, token });
    Ok(())
}

#[tauri::command]
pub fn audio_load(
    audio: State<'_, Audio>,
    item_id: String,
    position_ms: u64,
) -> Result<(), String> {
    if !audio.bit_perfect() {
        return Err("off".into());
    }
    if !valid_item(&item_id) {
        return Err("bad-item".into());
    }
    if audio
        .server
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_none()
    {
        return Err("not-connected".into());
    }
    audio.send(Command::Load {
        item: item_id,
        position_ms,
    });
    Ok(())
}

#[tauri::command]
pub fn audio_preload(audio: State<'_, Audio>, item_id: Option<String>) -> Result<(), String> {
    if !audio.bit_perfect() {
        return Err("off".into());
    }
    if item_id.as_deref().is_some_and(|id| !valid_item(id)) {
        return Err("bad-item".into());
    }
    audio.send(Command::Preload(item_id));
    Ok(())
}

#[tauri::command]
pub fn audio_play(audio: State<'_, Audio>) {
    audio.send(Command::Play);
}

#[tauri::command]
pub fn audio_pause(audio: State<'_, Audio>) {
    audio.send(Command::Pause);
}

#[tauri::command]
pub fn audio_seek(audio: State<'_, Audio>, position_ms: u64) {
    audio.send(Command::Seek(position_ms));
}

#[tauri::command]
pub fn audio_stop(audio: State<'_, Audio>) {
    audio.send(Command::Stop);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_calls_every_audio_command_and_passes_every_event() {
        let bridge = include_str!("../bridge.js");
        for command in [
            "audio_settings",
            "set_audio_settings",
            "audio_connect",
            "audio_load",
            "audio_preload",
            "audio_play",
            "audio_pause",
            "audio_seek",
            "audio_stop",
        ] {
            assert!(bridge.contains(&format!("invoke('{command}'")), "{command}");
        }
        for event in ["state", "time", "format", "ended", "error"] {
            assert!(bridge.contains(&format!("'{event}'")), "{event}");
        }
    }

    #[test]
    fn only_jellyfin_ids_name_a_song() {
        assert!(valid_item("0123456789abcdef0123456789abcdef"));
        assert!(valid_item("01234567-89ab-cdef-0123-456789abcdef"));
        assert!(!valid_item(""));
        assert!(!valid_item("../../Users/Me"));
        assert!(!valid_item("abc/def"));
        assert!(!valid_item("abc?x=1"));
        assert!(!valid_item(&"a".repeat(65)));
    }

    #[test]
    fn the_server_is_plain_http_or_https() {
        assert_eq!(
            server_url("https://music.example/jellyfin?x=1#y")
                .unwrap()
                .as_str(),
            "https://music.example/jellyfin"
        );
        assert!(server_url("http://192.168.1.5:8096").is_some());
        assert!(server_url("file:///etc/passwd").is_none());
        assert!(server_url("tauri://localhost").is_none());
        assert!(server_url("https://user:pw@music.example").is_none());
        assert!(server_url("not a url").is_none());
    }

    #[test]
    fn a_token_cannot_break_out_of_the_header() {
        assert!(valid_token("0123456789abcdef0123456789abcdef"));
        assert!(!valid_token(""));
        assert!(!valid_token("abc\"def"));
        assert!(!valid_token("abc\r\nX-Evil: 1"));
        assert!(!valid_token("abc def"));
        assert!(!valid_token(&"a".repeat(257)));
        assert!(authorization("tok").ends_with("Token=\"tok\""));
    }

    #[test]
    fn the_stream_url_keeps_the_server_s_path_and_asks_for_the_original() {
        let base = server_url("https://music.example/jellyfin/").unwrap();
        assert_eq!(
            stream_url(&base, "abc123").unwrap().as_str(),
            "https://music.example/jellyfin/Audio/abc123/stream?static=true"
        );
        let base = server_url("http://10.0.0.2:8096").unwrap();
        assert_eq!(
            stream_url(&base, "abc123").unwrap().as_str(),
            "http://10.0.0.2:8096/Audio/abc123/stream?static=true"
        );
        assert!(stream_url(&base, "../x").is_none());
    }

    #[test]
    fn a_device_that_is_gone_falls_back_to_the_system_output() {
        let devices = vec![DeviceInfo {
            id: "DAC".into(),
            name: "DAC".into(),
            default: false,
        }];
        let kept = checked(
            AudioSettings {
                mode: Mode::BitPerfect,
                device: Some("DAC".into()),
            },
            &devices,
        );
        assert_eq!(kept.device.as_deref(), Some("DAC"));
        let gone = checked(
            AudioSettings {
                mode: Mode::BitPerfect,
                device: Some("Old DAC".into()),
            },
            &devices,
        );
        assert_eq!(gone.device, None);
        assert_eq!(gone.mode, Mode::BitPerfect);
    }

    #[test]
    fn settings_read_back_as_written() {
        let json = serde_json::to_string(&AudioSettings {
            mode: Mode::BitPerfect,
            device: None,
        })
        .unwrap();
        assert_eq!(json, r#"{"mode":"bitPerfect","device":null}"#);
        let back: AudioSettings = serde_json::from_str(r#"{"mode":"normal"}"#).unwrap();
        assert_eq!(back, AudioSettings::default());
        assert!(serde_json::from_str::<AudioSettings>(r#"{"mode":"loud"}"#).is_err());
    }
}
