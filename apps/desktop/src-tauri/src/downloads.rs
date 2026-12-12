//! "Real file downloads": the web app asks for a URL to be saved, the shell picks the folder (the
//! user chooses it in a native dialog, never the page), names the file safely and writes it there.
//! The page can never name a path: it gives a file name and, for the later downloads feature, a few
//! subfolder names, and each is cleaned to one plain path segment.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncWriteExt;

/// What the page asks for. `url` must be http or https; the rest are names, not paths.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileRequest {
    pub url: String,
    pub file_name: String,
    #[serde(default)]
    pub subfolder: Vec<String>,
    /// Ask for the folder even when one is remembered.
    #[serde(default)]
    pub choose_folder: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFile {
    pub path: String,
    pub name: String,
}

/// The chosen folder (kept in the app's config folder) and the files saved this run, the only
/// paths `delete_saved_file` will remove.
#[derive(Default)]
pub struct Downloads {
    pub folder: Mutex<Option<PathBuf>>,
    pub saved: Mutex<HashSet<PathBuf>>,
}

const SETTINGS_FILE: &str = "downloads.json";
const MAX_SEGMENT: usize = 120;
const MAX_SUBFOLDERS: usize = 4;

#[derive(Serialize, Deserialize, Default)]
struct Stored {
    folder: Option<PathBuf>,
}

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(SETTINGS_FILE))
}

pub fn load<R: Runtime>(app: &AppHandle<R>) -> Downloads {
    let folder = settings_path(app)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
        .and_then(|stored| stored.folder)
        .filter(|folder| folder.is_dir());
    Downloads {
        folder: Mutex::new(folder),
        saved: Mutex::default(),
    }
}

fn store<R: Runtime>(app: &AppHandle<R>, folder: &Path) {
    let Some(path) = settings_path(app) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let stored = Stored {
        folder: Some(folder.to_path_buf()),
    };
    if let Ok(bytes) = serde_json::to_vec(&stored) {
        let _ = std::fs::write(path, bytes);
    }
}

/// One path segment from a name the page sent: no separators, no `..`, no characters Windows or
/// macOS refuse, no leading dot (hidden file), at most `MAX_SEGMENT` characters. `None` when nothing
/// usable is left.
pub fn clean_segment(name: &str) -> Option<String> {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned
        .trim()
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .trim();
    let short: String = trimmed.chars().take(MAX_SEGMENT).collect();
    let short = short.trim_end_matches(['.', ' ']).trim().to_string();
    if short.is_empty() || short.chars().all(|c| c == '_') {
        return None;
    }
    // Names Windows keeps for devices.
    let stem = short.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    Some(if reserved { format!("_{short}") } else { short })
}

/// The extension to give the file: the server's own file name first (the original's), then the
/// content type, then the one in the page's name. Letters and digits only, up to 5.
pub fn extension(
    disposition: Option<&str>,
    content_type: Option<&str>,
    requested: &str,
) -> Option<String> {
    let valid = |ext: &str| {
        let ext = ext.trim().trim_matches('"').to_ascii_lowercase();
        (!ext.is_empty() && ext.len() <= 5 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
            .then_some(ext)
    };
    let from_disposition = disposition.and_then(|value| {
        let name = value.split(';').map(str::trim).find_map(|part| {
            part.strip_prefix("filename=")
                .or_else(|| part.strip_prefix("filename*=UTF-8''"))
        })?;
        valid(name.trim_matches('"').rsplit_once('.')?.1)
    });
    let from_type = content_type.and_then(|value| {
        let mime = value.split(';').next()?.trim().to_ascii_lowercase();
        let ext = match mime.as_str() {
            "audio/flac" | "audio/x-flac" => "flac",
            "audio/mpeg" | "audio/mp3" => "mp3",
            "audio/mp4" | "audio/x-m4a" | "audio/aac" => "m4a",
            "audio/ogg" | "audio/vorbis" => "ogg",
            "audio/opus" => "opus",
            "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
            "audio/aiff" | "audio/x-aiff" => "aiff",
            "audio/webm" => "webm",
            _ => return None,
        };
        Some(ext.to_string())
    });
    let from_request = requested.rsplit_once('.').and_then(|(_, ext)| valid(ext));
    from_disposition.or(from_type).or(from_request)
}

/// `name.ext`, or `name (2).ext` and so on when that file is there already.
pub fn free_path(dir: &Path, stem: &str, ext: Option<&str>) -> PathBuf {
    let file = |suffix: String| match ext {
        Some(ext) => format!("{stem}{suffix}.{ext}"),
        None => format!("{stem}{suffix}"),
    };
    let first = dir.join(file(String::new()));
    if !first.exists() {
        return first;
    }
    (2..10_000)
        .map(|n| dir.join(file(format!(" ({n})"))))
        .find(|path| !path.exists())
        .unwrap_or(first)
}

pub fn check_url(url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(url).map_err(|_| "bad-url".to_string())?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        _ => Err("bad-url".into()),
    }
}

fn stem_of(file_name: &str) -> String {
    let base = clean_segment(file_name).unwrap_or_else(|| "song".into());
    match base.rsplit_once('.') {
        Some((stem, ext))
            if !stem.is_empty()
                && ext.len() <= 5
                && ext.chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            stem.to_string()
        }
        _ => base,
    }
}

async fn ask_folder<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_can_create_directories(true);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_folder(move |picked| {
        let _ = tx.send(picked.and_then(|p| p.into_path().ok()));
    });
    rx.await.ok().flatten()
}

async fn folder_for<R: Runtime>(
    app: &AppHandle<R>,
    state: &Downloads,
    choose: bool,
) -> Option<PathBuf> {
    let remembered = state
        .folder
        .lock()
        .ok()
        .and_then(|f| f.clone())
        .filter(|f| f.is_dir());
    if let (Some(folder), false) = (&remembered, choose) {
        return Some(folder.clone());
    }
    let picked = ask_folder(app).await?;
    if let Ok(mut folder) = state.folder.lock() {
        *folder = Some(picked.clone());
    }
    store(app, &picked);
    Some(picked)
}

/// Saves `url` into the chosen folder. `Ok(None)`: the user closed the folder dialog.
#[tauri::command]
pub async fn save_file<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Downloads>,
    request: SaveFileRequest,
) -> Result<Option<SavedFile>, String> {
    let url = check_url(&request.url)?;
    if request.subfolder.len() > MAX_SUBFOLDERS {
        return Err("bad-subfolder".into());
    }
    let Some(base) = folder_for(&app, &state, request.choose_folder).await else {
        return Ok(None);
    };
    let mut dir = base;
    for segment in &request.subfolder {
        dir.push(clean_segment(segment).ok_or("bad-subfolder")?);
    }
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|_| "write-failed".to_string())?;

    let response = reqwest::Client::builder()
        .user_agent(concat!("Renaissance-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "network".to_string())?
        .get(url)
        .send()
        .await
        .map_err(|_| "network".to_string())?;
    if !response.status().is_success() {
        return Err(format!("http-{}", response.status().as_u16()));
    }
    let header = |name: reqwest::header::HeaderName| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let ext = extension(
        header(reqwest::header::CONTENT_DISPOSITION).as_deref(),
        header(reqwest::header::CONTENT_TYPE).as_deref(),
        &request.file_name,
    );
    let target = free_path(&dir, &stem_of(&request.file_name), ext.as_deref());
    let mut partial_name = target.file_name().unwrap_or_default().to_os_string();
    partial_name.push(".part");
    let partial = target.with_file_name(partial_name);

    let result = async {
        let mut file = tokio::fs::File::create(&partial).await?;
        let mut body = response.bytes_stream();
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(std::io::Error::other)?;
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        drop(file);
        tokio::fs::rename(&partial, &target).await
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&partial).await;
        return Err("write-failed".into());
    }
    if let Ok(mut saved) = state.saved.lock() {
        saved.insert(target.clone());
    }
    Ok(Some(SavedFile {
        name: target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        path: target.to_string_lossy().into_owned(),
    }))
}

#[tauri::command]
pub fn download_folder(state: State<'_, Downloads>) -> Option<String> {
    state
        .folder
        .lock()
        .ok()
        .and_then(|f| f.clone())
        .map(|f| f.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn choose_download_folder<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, Downloads>,
) -> Result<Option<String>, String> {
    Ok(folder_for(&app, &state, true)
        .await
        .map(|f| f.to_string_lossy().into_owned()))
}

/// Deletes a file this run saved (the undo on the "Saved" toast); any other path is refused.
#[tauri::command]
pub async fn delete_saved_file(state: State<'_, Downloads>, path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    let known = state
        .saved
        .lock()
        .map(|mut s| s.remove(&path))
        .unwrap_or(false);
    if !known {
        return Err("unknown-file".into());
    }
    tokio::fs::remove_file(&path)
        .await
        .map_err(|_| "delete-failed".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_cannot_leave_the_folder() {
        assert_eq!(
            clean_segment("../../etc/passwd").as_deref(),
            Some("_.._etc_passwd")
        );
        assert_eq!(clean_segment("..").as_deref(), None);
        assert_eq!(clean_segment("/").as_deref(), None);
        assert_eq!(clean_segment("a\\b:c").as_deref(), Some("a_b_c"));
        assert_eq!(clean_segment(".hidden").as_deref(), Some("hidden"));
        assert_eq!(clean_segment("  Song. ").as_deref(), Some("Song"));
        assert_eq!(clean_segment("CON").as_deref(), Some("_CON"));
        assert_eq!(clean_segment("com1.mp3").as_deref(), Some("_com1.mp3"));
        assert_eq!(clean_segment("Comet.mp3").as_deref(), Some("Comet.mp3"));
        assert_eq!(
            clean_segment("ગીત — Artist").as_deref(),
            Some("ગીત — Artist")
        );
        assert_eq!(
            clean_segment(&"a".repeat(300)).map(|s| s.len()),
            Some(MAX_SEGMENT)
        );
    }

    #[test]
    fn extension_prefers_the_original_name() {
        assert_eq!(
            extension(
                Some("attachment; filename=\"01 Song.flac\""),
                Some("audio/mpeg"),
                "x.mp3"
            )
            .as_deref(),
            Some("flac")
        );
        assert_eq!(
            extension(None, Some("audio/flac"), "x").as_deref(),
            Some("flac")
        );
        assert_eq!(
            extension(None, Some("text/html"), "x.ogg").as_deref(),
            Some("ogg")
        );
        assert_eq!(
            extension(Some("attachment; filename=\"a.exe/../b\""), None, "x").as_deref(),
            None
        );
        assert_eq!(extension(None, None, "no extension").as_deref(), None);
    }

    #[test]
    fn urls_are_http_only() {
        assert!(check_url("https://music.example/Items/1/Download?ApiKey=x").is_ok());
        assert!(check_url("http://192.168.1.5:8096/a").is_ok());
        assert!(check_url("file:///etc/passwd").is_err());
        assert!(check_url("tauri://localhost/x").is_err());
        assert!(check_url("not a url").is_err());
    }

    #[test]
    fn a_taken_name_gets_a_number() {
        let dir =
            std::env::temp_dir().join(format!("renaissance-free-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = free_path(&dir, "Song", Some("flac"));
        assert_eq!(first, dir.join("Song.flac"));
        std::fs::write(&first, b"x").unwrap();
        assert_eq!(
            free_path(&dir, "Song", Some("flac")),
            dir.join("Song (2).flac")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_stem_drops_a_short_extension_only() {
        assert_eq!(stem_of("Artist - Song.mp3"), "Artist - Song");
        assert_eq!(stem_of("Mr. Blue Sky"), "Mr. Blue Sky");
        assert_eq!(stem_of("../x"), "_x");
        assert_eq!(stem_of(""), "song");
    }
}
