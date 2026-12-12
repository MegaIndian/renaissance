//! Renaissance desktop: the built web app (apps/web/dist) in one window, plus what a browser tab
//! cannot do: a tray with the player's controls, media keys, open at login, saving files to a
//! folder and bit-perfect output (ADR 0035). The web app finds `window.renaissanceDesktop`
//! (src/bridge.js) and shows the desktop extras only then. ADR 0024.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod downloads;
#[cfg(debug_assertions)]
mod smoke;
mod tray;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as _};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;

const BRIDGE: &str = include_str!("bridge.js");

/// The words the page's bridge accepts from the shell (bridge.js keeps the same list).
const COMMANDS: [&str; 5] = ["toggle", "play", "pause", "next", "previous"];

/// Sends a tray or media-key command to the page. Only the fixed words in `COMMANDS` are ever
/// written into the script.
pub fn dispatch(app: &AppHandle, command: &str) {
    let Some(word) = COMMANDS.iter().find(|c| **c == command) else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(format!(
            "window.__renaissanceDesktopDispatch && window.__renaissanceDesktopDispatch('{word}')"
        ));
    }
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    tray::Tray::window_changed(app);
}

pub fn toggle_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            tray::Tray::window_changed(app);
            return;
        }
    }
    show_window(app);
}

/// The app's own pages: the bundled build (`tauri://localhost` on macOS and Linux,
/// `http://tauri.localhost` on Windows) or, in `tauri dev`, the Vite server.
fn is_app_url(url: &url::Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http", Some("tauri.localhost")) => true,
        ("http", Some("localhost")) if cfg!(debug_assertions) => url.port() == Some(5173),
        _ => false,
    }
}

/// A link out of the app opens in the default browser; the window stays on the app.
fn open_outside(app: &AppHandle, url: &url::Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

#[tauri::command]
fn autostart_enabled(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Turns open at login on or off and answers with what the system now has.
#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let launcher = app.autolaunch();
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|_| "autostart-failed".to_string())?;
    Ok(launcher.is_enabled().unwrap_or(enabled))
}

/// Media keys where the web view does not take them from the system itself (WebView2 feeds the
/// Windows media controls; WKWebView has the page's media session). Linux: grabbed one by one after
/// start, and a key another program holds already (the desktop's own media-key daemon) is skipped,
/// never a reason to fail the start.
#[cfg(target_os = "linux")]
const MEDIA_KEYS: [(tauri_plugin_global_shortcut::Code, &str); 3] = [
    (tauri_plugin_global_shortcut::Code::MediaPlayPause, "toggle"),
    (tauri_plugin_global_shortcut::Code::MediaTrackNext, "next"),
    (
        tauri_plugin_global_shortcut::Code::MediaTrackPrevious,
        "previous",
    ),
];

#[cfg(target_os = "linux")]
fn media_keys_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_global_shortcut::ShortcutState;
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if let Some((_, command)) = MEDIA_KEYS.iter().find(|(code, _)| shortcut.key == *code) {
                dispatch(app, command);
            }
        })
        .build()
}

#[cfg(target_os = "linux")]
fn grab_media_keys(app: &AppHandle) {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
    for (code, _) in MEDIA_KEYS {
        let _ = app.global_shortcut().register(Shortcut::new(None, code));
    }
}

/// Closing the window hides it to the tray where there is one (macOS menu bar, Windows tray). Linux
/// desktops may have no tray area (GNOME without the AppIndicator extension), so there closing quits.
const CLOSE_HIDES: bool = !cfg!(target_os = "linux");

fn main() {
    let builder = tauri::Builder::default()
        // A second launch (open at login plus a click on the icon) brings the first one forward.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // Hidden to the tray is not a state to come back to.
                .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(media_keys_plugin());

    builder
        .invoke_handler(tauri::generate_handler![
            downloads::save_file,
            downloads::download_folder,
            downloads::choose_download_folder,
            downloads::delete_saved_file,
            autostart_enabled,
            set_autostart,
            tray::set_now_playing,
            tray::set_labels,
            audio::audio_settings,
            audio::set_audio_settings,
            audio::audio_connect,
            audio::audio_load,
            audio::audio_preload,
            audio::audio_play,
            audio::audio_pause,
            audio::audio_seek,
            audio::audio_stop,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            app.manage(downloads::load(&handle));
            app.manage(audio::start(&handle));

            let script = BRIDGE.replace("__PLATFORM__", std::env::consts::OS);
            let nav = handle.clone();
            let popup = handle.clone();
            let started_at_login = std::env::args().any(|a| a == "--autostart");
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Renaissance")
                    .inner_size(1200.0, 800.0)
                    .min_inner_size(380.0, 560.0)
                    .visible(false)
                    .initialization_script(script)
                    .on_navigation(move |url| {
                        if is_app_url(url) {
                            return true;
                        }
                        open_outside(&nav, url);
                        false
                    })
                    .on_new_window(move |url, _features| {
                        open_outside(&popup, &url);
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
            // Opened at login: straight to the tray, the window waits for a click.
            if !started_at_login {
                let _ = window.show();
            }

            let tray = tray::build(&handle)?;
            app.manage(tray);
            tray::Tray::window_changed(&handle);
            #[cfg(target_os = "linux")]
            grab_media_keys(&handle);
            #[cfg(debug_assertions)]
            smoke::start(&handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the music going: it hides to the tray. Quit is in the tray
            // menu (and ⌘Q on macOS).
            if let (true, WindowEvent::CloseRequested { api, .. }) = (CLOSE_HIDES, event) {
                api.prevent_close();
                let _ = window.hide();
                tray::Tray::window_changed(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("the Renaissance desktop app failed to start")
        .run(|app, event| {
            // macOS: a click on the Dock icon brings the hidden window back.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_window(app);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_app_s_own_pages_stay_in_the_window() {
        let url = |s: &str| url::Url::parse(s).unwrap();
        assert!(is_app_url(&url("tauri://localhost/settings")));
        assert!(is_app_url(&url("http://tauri.localhost/library")));
        assert!(!is_app_url(&url("https://evil.example/")));
        assert!(!is_app_url(&url("https://tauri.localhost.evil.example/")));
        assert!(!is_app_url(&url("https://tauri.localhost/")));
        assert!(!is_app_url(&url("tauri://evil/")));
        assert!(!is_app_url(&url("file:///etc/passwd")));
        assert_eq!(
            cfg!(debug_assertions),
            is_app_url(&url("http://localhost:5173/"))
        );
        assert!(!is_app_url(&url("http://localhost:8096/")));
    }

    #[test]
    fn the_bridge_accepts_the_same_words_the_shell_sends() {
        for word in COMMANDS {
            assert!(BRIDGE.contains(&format!("'{word}'")), "{word}");
        }
    }
}
