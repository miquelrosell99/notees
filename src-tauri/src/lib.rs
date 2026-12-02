// Minimal Tauri v2 shell: a single window hosting the Notees web client.
// The web app's own boot flow handles server URL + login; the store rides
// sql.js/OPFS in the webview and degrades gracefully where OPFS is
// unavailable. Native surface is deliberately thin: opener (external
// links), dialog (native update prompts), process (relaunch after an
// update), updater (signed self-update from GitHub releases — the web
// client drives the check, see apps/web's desktop-updates module).

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .run(tauri::generate_context!())
        .expect("error while running the Notees desktop shell");
}
