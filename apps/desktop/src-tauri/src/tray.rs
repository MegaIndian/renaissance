//! The tray (menu bar on macOS): what is playing, play or pause, next, previous, show or hide the
//! window, quit. The page sends the song and the labels in its own language; English stands in
//! until it does.

use std::sync::Mutex;

use serde::Deserialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, Wry};

use crate::{dispatch, toggle_window};

/// Labels for the tray menu, in the page's language.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Labels {
    pub play: String,
    pub pause: String,
    pub next: String,
    pub previous: String,
    pub show: String,
    pub hide: String,
    pub quit: String,
    pub nothing_playing: String,
}

impl Default for Labels {
    fn default() -> Self {
        Self {
            play: "Play".into(),
            pause: "Pause".into(),
            next: "Next".into(),
            previous: "Previous".into(),
            show: "Show Renaissance".into(),
            hide: "Hide Renaissance".into(),
            quit: "Quit Renaissance".into(),
            nothing_playing: "Nothing playing".into(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NowPlaying {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub playing: bool,
}

pub struct Tray {
    _icon: TrayIcon<Wry>,
    now: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    next: MenuItem<Wry>,
    previous: MenuItem<Wry>,
    window: MenuItem<Wry>,
    quit: MenuItem<Wry>,
    state: Mutex<(Labels, NowPlaying)>,
}

const LIMIT: usize = 60;

fn short(text: &str) -> String {
    let clean: String = text.chars().filter(|c| !c.is_control()).collect();
    // Windows reads "&" in a menu label as a keyboard shortcut mark; "&&" shows one "&".
    #[cfg(windows)]
    let clean = clean.replace('&', "&&");
    if clean.chars().count() <= LIMIT {
        return clean;
    }
    let cut: String = clean.chars().take(LIMIT - 1).collect();
    format!("{}…", cut.trim_end())
}

/// "Title — Artist", or the empty label.
pub fn now_line(labels: &Labels, now: &NowPlaying) -> String {
    match (
        now.title.as_deref().map(str::trim),
        now.artist.as_deref().map(str::trim),
    ) {
        (Some(title), Some(artist)) if !title.is_empty() && !artist.is_empty() => {
            short(&format!("{title} — {artist}"))
        }
        (Some(title), _) if !title.is_empty() => short(title),
        _ => labels.nothing_playing.clone(),
    }
}

impl Tray {
    fn refresh(&self, app: &AppHandle) {
        let Ok(state) = self.state.lock() else { return };
        let (labels, now) = &*state;
        let _ = self.now.set_text(now_line(labels, now));
        let _ = self.toggle.set_text(if now.playing {
            &labels.pause
        } else {
            &labels.play
        });
        let has_song = now.title.as_deref().is_some_and(|t| !t.trim().is_empty());
        let _ = self.toggle.set_enabled(has_song);
        let _ = self.next.set_enabled(has_song);
        let _ = self.previous.set_enabled(has_song);
        let _ = self.next.set_text(&labels.next);
        let _ = self.previous.set_text(&labels.previous);
        let visible = app
            .get_webview_window("main")
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        let _ = self
            .window
            .set_text(if visible { &labels.hide } else { &labels.show });
        let _ = self.quit.set_text(&labels.quit);
        if let Some(icon) = app.tray_by_id("main") {
            let _ = icon.set_tooltip(Some(now_line(labels, now)));
        }
    }

    /// What the menu says now, for the debug smoke run.
    #[cfg(debug_assertions)]
    pub fn describe(app: &AppHandle) -> String {
        let Some(tray) = app.try_state::<Tray>() else {
            return "no tray".into();
        };
        let text = |item: &MenuItem<Wry>| item.text().unwrap_or_default();
        format!(
            "[{}] [{}] [{}] [{}] [{}] [{}]",
            text(&tray.now),
            text(&tray.toggle),
            text(&tray.next),
            text(&tray.previous),
            text(&tray.window),
            text(&tray.quit)
        )
    }

    /// The window was shown or hidden some other way: the show or hide item follows.
    pub fn window_changed(app: &AppHandle) {
        if let Some(tray) = app.try_state::<Tray>() {
            tray.refresh(app);
        }
    }
}

pub fn build(app: &AppHandle) -> tauri::Result<Tray> {
    let labels = Labels::default();
    let now = MenuItem::with_id(app, "now", &labels.nothing_playing, false, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", &labels.play, false, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", &labels.next, false, None::<&str>)?;
    let previous = MenuItem::with_id(app, "previous", &labels.previous, false, None::<&str>)?;
    let window = MenuItem::with_id(app, "window", &labels.hide, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", &labels.quit, true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &now,
            &PredefinedMenuItem::separator(app)?,
            &toggle,
            &next,
            &previous,
            &PredefinedMenuItem::separator(app)?,
            &window,
            &quit,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip(&labels.nothing_playing)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "toggle" | "next" | "previous" => dispatch(app, event.id().as_ref()),
            "window" => toggle_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Windows and Linux: a left click brings the window; the menu is on the right button.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if !cfg!(target_os = "macos") {
                    toggle_window(tray.app_handle());
                }
            }
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_templated(tauri::include_image!("icons/tray-template.png"));
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
    }
    let icon = builder.build(app)?;
    Ok(Tray {
        _icon: icon,
        now,
        toggle,
        next,
        previous,
        window,
        quit,
        state: Mutex::new((labels, NowPlaying::default())),
    })
}

#[tauri::command]
pub fn set_now_playing(app: AppHandle, tray: State<'_, Tray>, now_playing: NowPlaying) {
    if let Ok(mut state) = tray.state.lock() {
        state.1 = now_playing;
    }
    tray.refresh(&app);
}

#[tauri::command]
pub fn set_labels(app: AppHandle, tray: State<'_, Tray>, labels: Labels) {
    if let Ok(mut state) = tray.state.lock() {
        state.0 = Labels {
            play: short(&labels.play),
            pause: short(&labels.pause),
            next: short(&labels.next),
            previous: short(&labels.previous),
            show: short(&labels.show),
            hide: short(&labels.hide),
            quit: short(&labels.quit),
            nothing_playing: short(&labels.nothing_playing),
        };
    }
    tray.refresh(&app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_now_line_names_song_and_artist() {
        let labels = Labels::default();
        let song = |title: &str, artist: &str| NowPlaying {
            title: Some(title.into()),
            artist: Some(artist.into()),
            playing: true,
        };
        assert_eq!(now_line(&labels, &song("Song", "Band")), "Song — Band");
        assert_eq!(now_line(&labels, &song("Song", " ")), "Song");
        assert_eq!(now_line(&labels, &NowPlaying::default()), "Nothing playing");
        assert_eq!(now_line(&labels, &song("Line\nbreak", "")), "Linebreak");
        let long = now_line(&labels, &song(&"x".repeat(200), "y"));
        assert_eq!(long.chars().count(), LIMIT);
        assert!(long.ends_with('…'));
    }
}
