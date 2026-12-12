//! Debug builds only: `RENAISSANCE_DESKTOP_SMOKE=1` runs the bridge inside the real web view once
//! the page has loaded, prints what came back (and what the tray now shows) and quits. It checks
//! the page, the capability and the CSP together where no screen is available (a locked Mac, CI).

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

pub fn start(app: &AppHandle) {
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
