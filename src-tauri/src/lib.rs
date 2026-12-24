mod autostart;
mod fsutil;
mod invite;
mod ipc;
mod music_deps;
mod privacy;
mod sidecar;
mod tray;
mod updater;
mod vault;

use serde::Serialize;
use serde_json::{json, Value};
use sidecar::DaemonManager;
use std::{path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, State, WindowEvent};
use updater::{ShellSettings, UpdateCheckResult, UpdaterManager};
use vault::VaultStatus;

const ALLOWED_DAEMON_METHODS: &[&str] = &[
    "status.get",
    "config.get",
    "config.set",
    "bot.start",
    "bot.stop",
    "bot.restart",
    "muse.test",
    "audit.list",
    "audit.resolve",
    "persona.activate",
    "persona.reset",
    "relay.test",
    "memory.list",
    "memory.create",
    "memory.update",
    "memory.delete",
    "memory.cloud_action",
    "files.clear_fingerprints",
    "music.state",
    "music.play",
    "music.pause",
    "music.resume",
    "music.skip",
    "music.stop",
    "music.volume",
    "music.remove",
    "music.clear",
];

const CLIPBOARD_CLEAR_DELAY: Duration = Duration::from_secs(30);

#[tauri::command]
async fn daemon_call(
    manager: State<'_, DaemonManager>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    if !ALLOWED_DAEMON_METHODS.contains(&method.as_str()) {
        return Err(format!("不允許呼叫未授權的 daemon 方法：{method}"));
    }
    manager.call(&method, params.unwrap_or_else(|| json!({}))).await
}

/// `uninstall.exe` sits next to the installed `musecord.exe`. Absent in dev builds / portable copies.
fn uninstaller_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join("uninstall.exe");
    candidate.is_file().then_some(candidate)
}

#[derive(Serialize)]
struct AppPaths {
    app_version: String,
    install_dir: String,
    data_dir: String,
    logs_dir: String,
    uninstaller_available: bool,
}

#[tauri::command]
fn app_paths(app: AppHandle) -> AppPaths {
    let install_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_string_lossy().to_string()))
        .unwrap_or_default();
    AppPaths {
        app_version: app.package_info().version.to_string(),
        install_dir,
        data_dir: sidecar::data_dir().to_string_lossy().to_string(),
        logs_dir: sidecar::logs_dir().to_string_lossy().to_string(),
        uninstaller_available: uninstaller_path().is_some(),
    }
}

/// Shut the daemon down completely, then launch the NSIS uninstaller and exit. Shutting down first
/// matters: the uninstaller's CheckIfAppIsRunning only watches musecord.exe, so a daemon still
/// exiting could keep musecord-daemon.exe locked and leave it behind. The uninstaller shows its own
/// confirmation page; `/DELETEAPPDATA` only pre-checks "delete my data".
#[tauri::command]
async fn uninstall_app(
    app: AppHandle,
    manager: State<'_, DaemonManager>,
    delete_data: bool,
) -> Result<(), String> {
    let uninstaller = uninstaller_path().ok_or_else(|| {
        "找不到解除安裝程式（uninstall.exe）。開發模式或可攜版無法從 App 內解除安裝，請改用 Windows「設定 → 應用程式」。"
            .to_string()
    })?;
    // Waits for the daemon process to exit (shutdown RPC, then up to 5s before a forced kill).
    manager.graceful_shutdown().await;
    let mut cmd = std::process::Command::new(&uninstaller);
    if delete_data {
        cmd.arg("/DELETEAPPDATA");
    }
    if let Err(e) = cmd.spawn() {
        // uninstall.exe existed a moment ago, so this is very unlikely; the daemon is already
        // stopped and the watchdog has exited, so ask the user to reopen MuseCord.
        return Err(format!(
            "無法啟動解除安裝程式: {e}。背景服務已停止，請重新開啟 MuseCord，或改用 Windows「設定 → 應用程式」解除安裝。"
        ));
    }
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn daemon_restart(manager: State<'_, DaemonManager>) -> Result<(), String> {
    manager.restart_daemon().await
}

#[tauri::command]
async fn vault_status() -> Result<VaultStatus, String> {
    tauri::async_runtime::spawn_blocking(vault::get_status)
        .await
        .map_err(|e| format!("讀取憑證狀態任務失敗: {e}"))?
}

#[tauri::command]
async fn vault_set_discord_token(
    manager: State<'_, DaemonManager>,
    token: String,
) -> Result<(), String> {
    let saved = tauri::async_runtime::spawn_blocking(move || vault::set_discord_bot_token(&token))
        .await
        .map_err(|e| format!("儲存憑證任務失敗: {e}"))??;
    manager
        .push_secret_update(json!({ "discord_bot_token": saved }))
        .await
}

#[tauri::command]
async fn vault_set_muse_key(
    manager: State<'_, DaemonManager>,
    key: Option<String>,
) -> Result<(), String> {
    let saved = tauri::async_runtime::spawn_blocking(move || vault::set_muse_api_key(key.as_deref()))
        .await
        .map_err(|e| format!("儲存憑證任務失敗: {e}"))??;
    manager
        .push_secret_update(json!({ "muse_api_key": saved }))
        .await
}

#[tauri::command]
async fn privacy_keywords_get() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(privacy::load_keywords)
        .await
        .map_err(|e| format!("讀取敏感詞金庫任務失敗：{e}"))?
}

#[tauri::command]
async fn privacy_keywords_set(
    manager: State<'_, DaemonManager>,
    keywords: Vec<String>,
) -> Result<(), String> {
    let saved = tauri::async_runtime::spawn_blocking(move || privacy::save_keywords(&keywords))
        .await
        .map_err(|e| format!("儲存敏感詞金庫任務失敗：{e}"))??;
    // Only the in-memory daemon receives keywords; never config.json, SQLite or logs.
    manager
        .push_secret_update(json!({ "privacy_keywords": saved }))
        .await
}

#[tauri::command]
async fn open_invite_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || invite::open_invite_url(&url))
        .await
        .map_err(|e| format!("開啟邀請連結任務失敗：{e}"))?
}

#[tauri::command]
async fn music_deps_status() -> Result<music_deps::DepsStatus, String> {
    music_deps::status().await
}

#[tauri::command]
async fn music_deps_install(app: AppHandle) -> Result<music_deps::DepsStatus, String> {
    music_deps::install(app).await
}

async fn copy_secret_with_auto_clear<F>(load_secret: F, error_label: &'static str) -> Result<(), String>
where
    F: FnOnce() -> Result<String, String> + Send + 'static,
{
    let token = tauri::async_runtime::spawn_blocking(move || {
        let token = load_secret()?;
        let mut clipboard =
            arboard::Clipboard::new().map_err(|e| format!("無法開啟系統剪貼簿: {e}"))?;
        clipboard
            .set_text(token.clone())
            .map_err(|e| format!("複製{error_label}失敗: {e}"))?;
        Ok::<String, String>(token)
    })
    .await
    .map_err(|e| format!("剪貼簿任務失敗: {e}"))??;

    // Auto-clear clipboard after 30s if it still holds this token
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(CLIPBOARD_CLEAR_DELAY).await;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Ok(mut clipboard) = arboard::Clipboard::new() {
                if let Ok(current) = clipboard.get_text() {
                    if current == token {
                        let _ = clipboard.clear();
                    }
                }
            }
        })
        .await;
    });

    Ok(())
}

#[tauri::command]
async fn relay_generate_tokens(
    manager: State<'_, DaemonManager>,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let allow_overwrite = overwrite.unwrap_or(false);
    let daemon_token =
        tauri::async_runtime::spawn_blocking(move || vault::generate_relay_tokens(allow_overwrite))
            .await
            .map_err(|e| format!("產生中繼金鑰任務失敗: {e}"))??;
    // Only relay_daemon_token is sent to daemon; relay_muse_token never leaves Credential Manager.
    manager
        .push_secret_update(json!({ "relay_daemon_token": daemon_token }))
        .await
}

#[tauri::command]
async fn copy_relay_token(which: String) -> Result<(), String> {
    let label = match which.as_str() {
        "daemon" => "Worker 用 DAEMON_TOKEN",
        "muse" => "Muse 用 MUSE_TOKEN",
        _ => return Err(format!("無效的中繼金鑰類型：{which}")),
    };
    copy_secret_with_auto_clear(move || vault::get_relay_token(&which), label).await
}

#[tauri::command]
async fn copy_local_api_token() -> Result<(), String> {
    copy_secret_with_auto_clear(vault::ensure_local_api_token, "本機 API Token").await
}

#[tauri::command]
async fn copy_theater_token() -> Result<(), String> {
    copy_secret_with_auto_clear(vault::ensure_theater_token, "影片 Worker 用 THEATER_TOKEN").await
}

#[tauri::command]
async fn copy_friend_token() -> Result<(), String> {
    copy_secret_with_auto_clear(vault::ensure_friend_token, "朋友的 Muse 用 FRIEND_TOKEN").await
}

#[tauri::command]
async fn rotate_friend_token() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(vault::rotate_friend_token)
        .await
        .map_err(|e| format!("換新金鑰任務失敗: {e}"))?
}

pub(crate) fn open_logs_dir_impl() -> Result<(), String> {
    let dir = sidecar::logs_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("無法建立日誌資料夾: {e}"))?;

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("無法開啟日誌資料夾: {e}"))?;
    }

    #[cfg(not(windows))]
    {
        let _ = dir;
    }

    Ok(())
}

#[tauri::command]
fn open_logs_dir() -> Result<(), String> {
    open_logs_dir_impl()
}

#[tauri::command]
async fn update_check(updater: State<'_, UpdaterManager>) -> Result<UpdateCheckResult, String> {
    updater.check_now().await
}

#[tauri::command(rename_all = "snake_case")]
async fn update_install(
    updater: State<'_, UpdaterManager>,
    force: Option<bool>,
) -> Result<(), String> {
    updater.request_install(force.unwrap_or(false)).await
}

#[tauri::command]
async fn update_settings_get(updater: State<'_, UpdaterManager>) -> Result<ShellSettings, String> {
    Ok(updater.get_settings().await)
}

#[tauri::command(rename_all = "snake_case")]
async fn update_settings_set(
    updater: State<'_, UpdaterManager>,
    auto_update: bool,
) -> Result<ShellSettings, String> {
    updater.set_auto_update(auto_update).await
}

#[tauri::command]
fn autostart_get() -> Result<bool, String> {
    autostart::is_enabled()
}

#[tauri::command]
fn autostart_set(enabled: bool) -> Result<bool, String> {
    autostart::set_enabled(enabled)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // Ensure local_api_token is provisioned on first run
            let _ = vault::ensure_local_api_token();

            tray::setup_tray(app.handle())?;
            // The window starts hidden (tauri.conf.json) so signing in to Windows never flashes it.
            if !autostart::launched_at_login() {
                tray::show_main_window(app.handle());
            }

            let manager = DaemonManager::start(app.handle().clone());
            app.manage(manager);

            let updater = UpdaterManager::start(app.handle().clone());
            app.manage(updater);

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing main window hides to system tray instead of exiting
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            daemon_call,
            daemon_restart,
            app_paths,
            uninstall_app,
            vault_status,
            vault_set_discord_token,
            vault_set_muse_key,
            privacy_keywords_get,
            privacy_keywords_set,
            open_invite_url,
            music_deps_status,
            music_deps_install,
            relay_generate_tokens,
            copy_relay_token,
            copy_local_api_token,
            copy_theater_token,
            copy_friend_token,
            rotate_friend_token,
            open_logs_dir,
            update_check,
            update_install,
            update_settings_get,
            update_settings_set,
            autostart_get,
            autostart_set,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MuseCord application");
}

#[cfg(test)]
mod tests {
    use super::ALLOWED_DAEMON_METHODS;

    #[test]
    fn ui_may_clear_fingerprints_but_not_reach_internal_methods() {
        assert!(ALLOWED_DAEMON_METHODS.contains(&"files.clear_fingerprints"));
        for internal in ["bootstrap", "secrets.update", "shutdown"] {
            assert!(!ALLOWED_DAEMON_METHODS.contains(&internal), "{internal}");
        }
    }
}
