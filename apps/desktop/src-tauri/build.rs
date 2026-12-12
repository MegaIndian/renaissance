fn main() {
    // Declaring the app's commands makes each one need a permission (permissions/bridge.toml),
    // granted to the main window's own pages in capabilities/main.json; an undeclared command is
    // refused.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "save_file",
            "download_folder",
            "choose_download_folder",
            "delete_saved_file",
            "autostart_enabled",
            "set_autostart",
            "set_now_playing",
            "set_labels",
            "audio_settings",
            "set_audio_settings",
            "audio_connect",
            "audio_load",
            "audio_preload",
            "audio_play",
            "audio_pause",
            "audio_seek",
            "audio_stop",
        ]),
    ))
    .expect("tauri build step");
}
