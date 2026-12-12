//! Debug builds only: `RENAISSANCE_DESKTOP_SMOKE=1` runs the bridge inside the real web view once
//! the page has loaded, prints what came back (and what the tray now shows) and quits. It checks
//! the page, the capability and the CSP together where no screen is available (a locked Mac, CI).
//!
//! `RENAISSANCE_DESKTOP_AUDIO_SMOKE=1` does the same for bit-perfect output (ADR 0035) with real
//! songs: `..._SERVER`, `..._TOKEN` (never printed) and `..._ITEMS` (three ids: two at one rate,
//! then one at another). It plays the first, seeks near its end so the second follows without a
//! gap, seeks near the second's end so it ends (the third is at another rate), loads the third
//! (the device re-locks), and prints the engine's events and who holds the device.

use std::time::Duration;

use tauri::{AppHandle, Manager};

const SCRIPT: &str = r#"
window.__smoke = 'running';
(async () => {
  const b = window.renaissanceDesktop;
  const out = {
    origin: location.origin,
    bridge: !!b && b.version === 1,
    platform: b && b.platform,
    rendered: document.getElementById('root')?.children.length ?? 0,
    title: document.title,
    mediaSession: 'mediaSession' in navigator,
  };
  try {
    out.folder = await b.downloadFolder();
    const before = await b.getAutostart();
    out.autostartOn = await b.setAutostart(!before);
    out.autostartBack = await b.setAutostart(before);
    await b.setLabels({ play: 'Play', pause: 'Pause', next: 'Next', previous: 'Previous',
      show: 'Show', hide: 'Hide', quit: 'Quit', nothingPlaying: 'Nothing playing' });
    await b.setNowPlaying({ title: 'Smoke song', artist: 'Smoke band', playing: true });
    try { await b.deleteSavedFile('/etc/hosts'); out.deleteOther = 'allowed'; }
    catch (e) { out.deleteOther = String(e); }
    try { await b.saveFile({ url: 'file:///etc/hosts', fileName: 'x' }); out.fileUrl = 'allowed'; }
    catch (e) { out.fileUrl = String(e); }
    const url = __SAVE_URL__;
    if (url) {
      const saved = await b.saveFile({ url, fileName: 'Smoke - Song.mp3' });
      out.saved = saved && saved.name;
      out.savedInFolder = !!saved && saved.path.startsWith(out.folder);
      await b.deleteSavedFile(saved.path);
      out.deletedAgain = true;
    }
    try { await window.__TAURI_INTERNALS__.invoke('plugin:dialog|open', {}); out.pluginCommand = 'allowed'; }
    catch (e) { out.pluginCommand = String(e).slice(0, 80); }
  } catch (e) { out.error = String(e); }
  window.__smoke = out;
})();
"#;

const AUDIO_SCRIPT: &str = r#"
window.__audioSmoke = 'running';
(async () => {
  const a = window.renaissanceDesktop && window.renaissanceDesktop.audio;
  const out = { bridge: !!a };
  const log = [];
  const t0 = performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let duration = null;
  let times = 0;
  try {
    const options = await a.settings();
    out.supported = options.supported;
    out.devices = options.devices.map((d) => d.name + (d.default ? ' (default)' : ''));
    const before = options.settings;
    a.onEvent((e) => {
      if (e.type === 'time') {
        duration = e.durationMs;
        if (times++ % 12 !== 0) return;
      }
      log.push(Object.assign({ at: Math.round(performance.now() - t0) }, e));
    });
    try { await a.load('0123', 0); out.loadWhileOff = 'allowed'; } catch (e) { out.loadWhileOff = String(e); }
    await a.setSettings({ mode: 'bitPerfect', device: null });
    try { await a.load('../../etc/passwd', 0); out.badItem = 'allowed'; } catch (e) { out.badItem = String(e); }
    try { await a.connect('file:///etc/passwd', 'x'); out.badServer = 'allowed'; } catch (e) { out.badServer = String(e); }
    await a.connect(__SERVER__, __TOKEN__);
    const [first, second, third] = __ITEMS__;
    await a.load(first, 0);
    await a.preload(second);
    await a.play();
    await sleep(3000);
    if (duration) await a.seek(duration - 2000);
    await sleep(4500);
    await a.preload(third);
    await sleep(500);
    if (duration) await a.seek(duration - 2000);
    await sleep(4500);
    await a.load(third, 0);
    await a.play();
    await sleep(3500);
    await a.pause();
    await sleep(600);
    await a.stop();
    await a.connect('', '');
    await a.setSettings(before);
  } catch (e) { out.error = String(e); }
  out.events = log;
  window.__audioSmoke = out;
})();
"#;

fn audio_smoke(app: &AppHandle) -> bool {
    if std::env::var_os("RENAISSANCE_DESKTOP_AUDIO_SMOKE").is_none() {
        return false;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(6));
        let Some(window) = app.get_webview_window("main") else {
            println!("audio smoke: no window");
            app.exit(1);
            return;
        };
        let env = |name: &str| std::env::var(name).unwrap_or_default();
        let json = |value: &str| serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into());
        let items: Vec<String> = env("RENAISSANCE_DESKTOP_AUDIO_SMOKE_ITEMS")
            .split(',')
            .map(str::to_string)
            .collect();
        let script = AUDIO_SCRIPT
            .replace(
                "__SERVER__",
                &json(&env("RENAISSANCE_DESKTOP_AUDIO_SMOKE_SERVER")),
            )
            .replace(
                "__TOKEN__",
                &json(&env("RENAISSANCE_DESKTOP_AUDIO_SMOKE_TOKEN")),
            )
            .replace(
                "__ITEMS__",
                &serde_json::to_string(&items).unwrap_or_default(),
            );
        let _ = window.eval(script);
        // Who holds the device while the first song plays.
        std::thread::sleep(Duration::from_secs(4));
        #[cfg(target_os = "macos")]
        {
            use coreaudio::audio_unit::macos_helpers::{get_default_device_id, get_hogging_pid};
            if let Some(id) = get_default_device_id(false) {
                println!(
                    "audio smoke: while playing, device {id} hog pid {:?} (this app {})",
                    get_hogging_pid(id),
                    std::process::id(),
                );
            }
        }
        for _ in 0..40 {
            std::thread::sleep(Duration::from_secs(1));
            let (tx, rx) = std::sync::mpsc::channel();
            let _ = window.eval_with_callback("JSON.stringify(window.__audioSmoke)", move |r| {
                let _ = tx.send(r);
            });
            if let Ok(result) = rx.recv_timeout(Duration::from_secs(2)) {
                if !result.contains("running") {
                    println!("audio smoke page: {result}");
                    #[cfg(target_os = "macos")]
                    {
                        use coreaudio::audio_unit::macos_helpers::{
                            get_default_device_id, get_hogging_pid,
                        };
                        if let Some(id) = get_default_device_id(false) {
                            println!(
                                "audio smoke: after stop, device {id} hog pid {:?}",
                                get_hogging_pid(id)
                            );
                        }
                    }
                    app.exit(0);
                    return;
                }
            }
        }
        println!("audio smoke: timed out");
        app.exit(1);
    });
    true
}

pub fn start(app: &AppHandle) {
    if audio_smoke(app) {
        return;
    }
    if std::env::var_os("RENAISSANCE_DESKTOP_SMOKE").is_none() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(6));
        let Some(window) = app.get_webview_window("main") else {
            println!("smoke: no window");
            app.exit(1);
            return;
        };
        // An optional real download (a URL with its token; never printed).
        let url = std::env::var("RENAISSANCE_DESKTOP_SMOKE_URL").unwrap_or_default();
        let url = serde_json::to_string(&url).unwrap_or_else(|_| "\"\"".into());
        let _ = window.eval(SCRIPT.replace("__SAVE_URL__", &url));
        std::thread::sleep(Duration::from_secs(4));
        let done = app.clone();
        let _ = window.eval_with_callback("JSON.stringify(window.__smoke)", move |result| {
            println!("smoke page: {result}");
            println!("smoke tray: {}", crate::tray::Tray::describe(&done));
            done.exit(0);
        });
    });
}
