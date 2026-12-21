use crate::{ipc::IpcClient, tray, vault};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::{
    fs::OpenOptions,
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStderr, Command},
    sync::{watch, Mutex, Notify},
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const WATCHDOG_WINDOW: Duration = Duration::from_secs(300); // 5 minutes
const WATCHDOG_MAX_CRASHES: usize = 4; // 4th crash within 5 min stops restarts (max 3 restarts)
const SHUTDOWN_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
const STDERR_MAX_BYTES: u64 = 5 * 1024 * 1024; // 5 MiB cap for daemon-stderr.log

/// Data directory, deliberately separate from the per-user install dir (`%LOCALAPPDATA%\MuseCord`)
/// so upgrades/uninstalls never touch config, SQLite or logs. Matches the bundle identifier, which
/// the Tauri NSIS uninstaller's optional "delete app data" checkbox removes.
pub const DATA_DIR_NAME: &str = "com.musecord.app";

pub fn data_dir() -> PathBuf {
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let mut p = PathBuf::from(local_app_data);
        p.push(DATA_DIR_NAME);
        return p;
    }
    let mut fallback = std::env::temp_dir();
    fallback.push(DATA_DIR_NAME);
    fallback
}

pub fn logs_dir() -> PathBuf {
    data_dir().join("logs")
}

pub struct DaemonManager {
    app: AppHandle,
    client: Arc<Mutex<Option<Arc<IpcClient>>>>,
    latest_status: Arc<Mutex<Option<Value>>>,
    shutting_down: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    restart_notify: Arc<Notify>,
    done_rx: Mutex<watch::Receiver<bool>>,
}

impl DaemonManager {
    pub fn start(app: AppHandle) -> Self {
        let client: Arc<Mutex<Option<Arc<IpcClient>>>> = Arc::new(Mutex::new(None));
        let latest_status: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let restart_notify = Arc::new(Notify::new());
        let (done_tx, done_rx) = watch::channel(false);

        let manager = Self {
            app: app.clone(),
            client: Arc::clone(&client),
            latest_status: Arc::clone(&latest_status),
            shutting_down: Arc::clone(&shutting_down),
            shutdown_tx,
            restart_notify: Arc::clone(&restart_notify),
            done_rx: Mutex::new(done_rx),
        };

        tauri::async_runtime::spawn(watchdog_loop(
            app,
            client,
            latest_status,
            shutting_down,
            shutdown_rx,
            restart_notify,
            done_tx,
        ));

        manager
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let ipc = {
            let guard = self.client.lock().await;
            guard.clone()
        };

        let Some(ipc) = ipc else {
            if method == "status.get" {
                let cached = self.latest_status.lock().await.clone();
                if let Some(status) = cached {
                    return Ok(status);
                }
            }
            return Err("背景服務目前未連線，請稍候重試或檢查日誌。".to_string());
        };

        let timeout = match method {
            "muse.test" => Duration::from_secs(310),
            "relay.test" => Duration::from_secs(30),
            "shutdown" => SHUTDOWN_WAIT_TIMEOUT,
            _ => Duration::from_secs(20),
        };

        ipc.call(method, params, timeout).await
    }

    pub async fn push_secret_update(&self, patch: Value) -> Result<(), String> {
        let ipc = {
            let guard = self.client.lock().await;
            guard.clone()
        };
        if let Some(ipc) = ipc {
            ipc.call(
                "secrets.update",
                json!({ "secrets": patch }),
                Duration::from_secs(15),
            )
            .await?;
        }
        Ok(())
    }

    /// Resets the watchdog crash budget and triggers a fresh daemon launch (useful after `watchdog_halted`).
    pub async fn restart_daemon(&self) -> Result<(), String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("應用程式正在關閉中，無法重啟背景服務。".to_string());
        }

        // If a daemon is still connected, request graceful shutdown first so watchdog restarts cleanly.
        let ipc = {
            let guard = self.client.lock().await;
            guard.clone()
        };
        if let Some(ipc) = ipc {
            let _ = ipc
                .call("shutdown", json!({}), Duration::from_secs(3))
                .await;
        }

        self.restart_notify.notify_one();
        Ok(())
    }

    pub async fn graceful_shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }

        // Ask daemon to shut down cleanly first
        let ipc = {
            let guard = self.client.lock().await;
            guard.clone()
        };
        if let Some(ipc) = ipc {
            let _ = ipc
                .call("shutdown", json!({}), Duration::from_secs(3))
                .await;
        }

        // Notify watchdog to wait up to 5 seconds and then force kill if needed
        let _ = self.shutdown_tx.send(true);

        let mut done_rx = self.done_rx.lock().await;
        if !*done_rx.borrow() {
            let _ = tokio::time::timeout(Duration::from_secs(7), done_rx.changed()).await;
        }
        tray::set_tray_light(&self.app, tray::TrayLight::Red, Some("MuseCord — 已停止"));
    }
}

/// Synthesizes an offline `StatusSnapshot` per CONTRACT §5, preserving the last known
/// `configured`, `muse`, and `counters` values so the UI never flashes misleading setup prompts.
async fn synthetic_offline_status(
    previous: Option<&Value>,
    code: &str,
    message: &str,
) -> Value {
    let configured = if let Some(prev_cfg) = previous.and_then(|v| v.get("configured")) {
        prev_cfg.clone()
    } else {
        let vault_st = tauri::async_runtime::spawn_blocking(vault::get_status)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(vault::VaultStatus {
                has_discord_bot_token: false,
                has_muse_api_key: false,
                has_relay_tokens: false,
            });
        json!({
            "has_token": vault_st.has_discord_bot_token,
            "has_guild": false,
            "has_trusted_sender": false
        })
    };

    let muse = previous
        .and_then(|v| v.get("muse"))
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "kind": "mock",
                "ok": null,
                "detail": null
            })
        });

    let mut counters = previous
        .and_then(|v| v.get("counters"))
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "accepted": 0,
                "dropped": 0,
                "replies_sent": 0,
                "unknown_pending": 0,
                "failed": 0,
                "rate_limited": 0,
                "accepted_by_scope": {
                    "owner": 0,
                    "friend": 0,
                    "public": 0
                },
                "privacy_blocked": 0
            })
        });
    if let Some(obj) = counters.as_object_mut() {
        obj.entry("privacy_blocked")
            .or_insert_with(|| json!(0));
    } else {
        counters = json!({
            "accepted": 0,
            "dropped": 0,
            "replies_sent": 0,
            "unknown_pending": 0,
            "failed": 0,
            "rate_limited": 0,
            "accepted_by_scope": {
                "owner": 0,
                "friend": 0,
                "public": 0
            },
            "privacy_blocked": 0
        });
    }

    let persona = previous
        .and_then(|v| v.get("persona"))
        .cloned()
        .unwrap_or(Value::Null);

    let relay = previous
        .and_then(|v| v.get("relay"))
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "configured": false,
                "ok": null,
                "detail": null,
                "last_poll_at": null,
                "pending_inbox": 0
            })
        });

    let joined_guilds = previous
        .and_then(|v| v.get("joined_guilds"))
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!([]));

    let active_tasks = previous
        .and_then(|v| v.get("active_tasks"))
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!([]));

    let memory = previous
        .and_then(|v| v.get("memory"))
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| {
            json!({
                "write_policy": "owner_dm_only",
                "approved_count": 0,
                "pending_count": 0
            })
        });

    let music_status = previous
        .and_then(|v| v.get("music_status"))
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or_else(|| json!("disabled"));

    json!({
        "daemon_version": "offline",
        "bot": "fatal",
        "fatal": {
            "code": code,
            "message": message
        },
        "latency_ms": null,
        "guild_count": 0,
        "target_guild_ready": false,
        "bot_user": null,
        "configured": configured,
        "muse": muse,
        "api": {
            "port": null
        },
        "counters": counters,
        "music_status": music_status,
        "persona": persona,
        "relay": relay,
        "busy": false,
        "joined_guilds": joined_guilds,
        "active_tasks": active_tasks,
        "memory": memory
    })
}

async fn emit_offline_status(
    app: &AppHandle,
    latest_status: &Arc<Mutex<Option<Value>>>,
    code: &str,
    message: &str,
) {
    let previous = { latest_status.lock().await.clone() };
    let status = synthetic_offline_status(previous.as_ref(), code, message).await;
    {
        let mut slot = latest_status.lock().await;
        *slot = Some(status.clone());
    }
    tray::update_tray_from_status(app, &status);
    let _ = app.emit("daemon://status", status);
}

pub(crate) fn emit_shell_notify(app: &AppHandle, level: &str, title: &str, body: &str) {
    let payload = json!({
        "level": level,
        "title": title,
        "body": body
    });
    let _ = app.emit("daemon://notify", &payload);
    let _ = app.notification().builder().title(title).body(body).show();
}

/// Splits a command string respecting quoted segments (for `MUSECORD_DAEMON_CMD` in debug builds).
#[cfg(any(debug_assertions, test))]
fn parse_command_line(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes: Option<char> = None;

    for ch in input.chars() {
        match in_quotes {
            Some(q) if ch == q => {
                in_quotes = None;
            }
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                in_quotes = Some(ch);
            }
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

fn resolve_daemon_command(data_dir_path: &Path) -> Result<(String, Vec<String>), String> {
    // CONTRACT §1: Debug build honors MUSECORD_DAEMON_CMD if present
    #[cfg(debug_assertions)]
    if let Ok(cmd_str) = std::env::var("MUSECORD_DAEMON_CMD") {
        let trimmed = cmd_str.trim();
        if !trimmed.is_empty() {
            let parts = parse_command_line(trimmed);
            if let Some((program, rest)) = parts.split_first() {
                let mut args = rest.to_vec();
                args.push("--data-dir".to_string());
                args.push(data_dir_path.to_string_lossy().to_string());
                return Ok((program.clone(), args));
            }
        }
    }

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("musecord-daemon.exe"));
            candidates.push(dir.join("musecord-daemon-x86_64-pc-windows-msvc.exe"));
        }
    }

    #[cfg(debug_assertions)]
    {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        candidates.push(
            manifest_dir
                .join("binaries")
                .join("musecord-daemon-x86_64-pc-windows-msvc.exe"),
        );
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok((
                candidate.to_string_lossy().to_string(),
                vec![
                    "--data-dir".to_string(),
                    data_dir_path.to_string_lossy().to_string(),
                ],
            ));
        }
    }

    Err(
        "找不到背景服務執行檔（musecord-daemon.exe）。開發環境可設定 MUSECORD_DAEMON_CMD 指向測試用 daemon。"
            .to_string(),
    )
}

async fn pump_stderr_to_log(stderr: ChildStderr, log_path: PathBuf) {
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    while let Ok(n) = reader.read_line(&mut line).await {
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if !trimmed.is_empty() {
            if let Ok(meta) = tokio::fs::metadata(&log_path).await {
                if meta.len() >= STDERR_MAX_BYTES {
                    let backup = log_path.with_extension("log.1");
                    let _ = tokio::fs::rename(&log_path, backup).await;
                }
            }
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
                .await
            {
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let _ = file
                    .write_all(format!("[{ts}] {trimmed}\n").as_bytes())
                    .await;
            }
        }
        line.clear();
    }
}

enum WaitEvent {
    ChildExited(std::io::Result<std::process::ExitStatus>),
    Shutdown,
    ManualRestart,
}

async fn wait_for_restart_or_shutdown(
    shutdown_rx: &mut watch::Receiver<bool>,
    restart_notify: &Notify,
) -> bool {
    tokio::select! {
        _ = shutdown_rx.changed() => false,
        _ = restart_notify.notified() => true,
    }
}

async fn watchdog_loop(
    app: AppHandle,
    client_slot: Arc<Mutex<Option<Arc<IpcClient>>>>,
    latest_status: Arc<Mutex<Option<Value>>>,
    shutting_down: Arc<AtomicBool>,
    mut shutdown_rx: watch::Receiver<bool>,
    restart_notify: Arc<Notify>,
    done_tx: watch::Sender<bool>,
) {
    let data_path = data_dir();
    let logs_path = logs_dir();
    let _ = std::fs::create_dir_all(&logs_path);
    let stderr_log = logs_path.join("daemon-stderr.log");

    let mut crash_timestamps: VecDeque<Instant> = VecDeque::new();

    loop {
        if shutting_down.load(Ordering::SeqCst) || *shutdown_rx.borrow() {
            break;
        }

        let (program, args) = match resolve_daemon_command(&data_path) {
            Ok(resolved) => resolved,
            Err(msg) => {
                emit_offline_status(&app, &latest_status, "daemon_missing", &msg).await;
                emit_shell_notify(&app, "error", "找不到背景服務", &msg);
                if wait_for_restart_or_shutdown(&mut shutdown_rx, &restart_notify).await {
                    crash_timestamps.clear();
                    continue;
                }
                break;
            }
        };

        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("啟動背景服務失敗: {e}");
                emit_offline_status(&app, &latest_status, "daemon_spawn_failed", &msg).await;
                if record_crash_and_should_stop(&mut crash_timestamps, &app) {
                    if wait_for_restart_or_shutdown(&mut shutdown_rx, &restart_notify).await {
                        crash_timestamps.clear();
                        continue;
                    }
                    break;
                }
                if sleep_or_shutdown(Duration::from_secs(2), &mut shutdown_rx).await {
                    break;
                }
                continue;
            }
        };

        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill().await;
            break;
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill().await;
            break;
        };
        if let Some(stderr) = child.stderr.take() {
            tauri::async_runtime::spawn(pump_stderr_to_log(stderr, stderr_log.clone()));
        }

        let ipc = IpcClient::new(stdin, stdout, app.clone(), Arc::clone(&latest_status));
        {
            let mut guard = client_slot.lock().await;
            *guard = Some(Arc::clone(&ipc));
        }

        // Send mandatory first request: `bootstrap` (load secrets off the async runtime thread)
        let secrets_res = tauri::async_runtime::spawn_blocking(vault::load_secrets)
            .await
            .map_err(|e| format!("讀取憑證任務失敗: {e}"))
            .and_then(|r| r);

        let bootstrap_res = match secrets_res {
            Ok(secrets) => {
                ipc.call(
                    "bootstrap",
                    json!({ "secrets": secrets }),
                    Duration::from_secs(15),
                )
                .await
            }
            Err(e) => Err(e),
        };

        match bootstrap_res {
            Ok(_) => {
                // Immediately fetch initial status snapshot
                if let Ok(status) = ipc
                    .call("status.get", json!({}), Duration::from_secs(10))
                    .await
                {
                    {
                        let mut slot = latest_status.lock().await;
                        *slot = Some(status.clone());
                    }
                    tray::update_tray_from_status(&app, &status);
                    let _ = app.emit("daemon://status", status);
                }
            }
            Err(err_msg) => {
                emit_offline_status(
                    &app,
                    &latest_status,
                    "bootstrap_failed",
                    &format!("背景服務初始化失敗：{err_msg}"),
                )
                .await;
                let _ = child.kill().await;
            }
        }

        // Wait for child exit, graceful shutdown, or manual restart request
        let wait_event = tokio::select! {
            res = child.wait() => WaitEvent::ChildExited(res),
            _ = shutdown_rx.changed() => WaitEvent::Shutdown,
            _ = restart_notify.notified() => WaitEvent::ManualRestart,
        };

        // Clear active IPC handle
        {
            let mut guard = client_slot.lock().await;
            *guard = None;
        }

        match wait_event {
            WaitEvent::Shutdown => {
                match tokio::time::timeout(SHUTDOWN_WAIT_TIMEOUT, child.wait()).await {
                    Ok(_) => {}
                    Err(_) => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                    }
                }
                break;
            }
            WaitEvent::ManualRestart => {
                match tokio::time::timeout(SHUTDOWN_WAIT_TIMEOUT, child.wait()).await {
                    Ok(_) => {}
                    Err(_) => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                    }
                }
                crash_timestamps.clear();
                emit_offline_status(
                    &app,
                    &latest_status,
                    "daemon_restarting",
                    "正在重新啟動背景服務...",
                )
                .await;
                continue;
            }
            WaitEvent::ChildExited(exit_status) => {
                if shutting_down.load(Ordering::SeqCst) || *shutdown_rx.borrow() {
                    break;
                }

                let exited_cleanly = matches!(&exit_status, Ok(st) if st.success());
                if exited_cleanly {
                    emit_offline_status(
                        &app,
                        &latest_status,
                        "daemon_stopped",
                        "背景服務已正常結束。",
                    )
                    .await;
                    if wait_for_restart_or_shutdown(&mut shutdown_rx, &restart_notify).await {
                        crash_timestamps.clear();
                        continue;
                    }
                    break;
                }

                // Non-zero exit -> Watchdog restart policy (CONTRACT §5)
                let code_info = match exit_status {
                    Ok(st) => st
                        .code()
                        .map(|c| format!("exit code {c}"))
                        .unwrap_or_else(|| "異常終止".to_string()),
                    Err(e) => format!("監控錯誤: {e}"),
                };

                if record_crash_and_should_stop(&mut crash_timestamps, &app) {
                    emit_offline_status(
                        &app,
                        &latest_status,
                        "watchdog_halted",
                        &format!(
                            "背景服務在 5 分鐘內崩潰已達 4 次（最近一次：{code_info}），已停止自動重啟。請檢視日誌資料夾或點擊「重新啟動背景服務」。"
                        ),
                    )
                    .await;
                    if wait_for_restart_or_shutdown(&mut shutdown_rx, &restart_notify).await {
                        crash_timestamps.clear();
                        continue;
                    }
                    break;
                }

                let attempt = crash_timestamps.len();
                emit_offline_status(
                    &app,
                    &latest_status,
                    "daemon_restarting",
                    &format!("背景服務異常結束（{code_info}），正在自動重啟（第 {attempt}/3 次）..."),
                )
                .await;

                let backoff = Duration::from_secs(attempt as u64);
                if sleep_or_shutdown(backoff, &mut shutdown_rx).await {
                    break;
                }
            }
        }
    }

    let _ = done_tx.send(true);
}

fn record_crash_and_should_stop(
    crash_timestamps: &mut VecDeque<Instant>,
    app: &AppHandle,
) -> bool {
    let now = Instant::now();
    while let Some(&front) = crash_timestamps.front() {
        if now.duration_since(front) > WATCHDOG_WINDOW {
            crash_timestamps.pop_front();
        } else {
            break;
        }
    }
    crash_timestamps.push_back(now);

    if crash_timestamps.len() >= WATCHDOG_MAX_CRASHES {
        tray::set_tray_light(
            app,
            tray::TrayLight::Red,
            Some("MuseCord — 背景服務多次崩潰，已停止重啟"),
        );
        emit_shell_notify(
            app,
            "error",
            "背景服務已停止自動重啟",
            "MuseCord 背景服務在 5 分鐘內崩潰超過 3 次，請開啟日誌資料夾檢查原因。",
        );
        true
    } else {
        false
    }
}

async fn sleep_or_shutdown(duration: Duration, shutdown_rx: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(duration) => false,
        _ = shutdown_rx.changed() => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_command_line_handles_quotes() {
        let parts = parse_command_line(
            r#""C:\Program Files\nodejs\node.exe" C:\path\daemon.cjs"#,
        );
        assert_eq!(
            parts,
            vec![r"C:\Program Files\nodejs\node.exe", r"C:\path\daemon.cjs"]
        );
    }

    #[tokio::test]
    async fn offline_status_preserves_last_real_fields() {
        let prev = json!({
            "daemon_version": "0.1.0",
            "bot": "ready",
            "configured": { "has_token": true, "has_guild": true, "has_trusted_sender": true },
            "muse": { "kind": "http_api", "ok": true, "detail": "ok" },
            "counters": { "accepted": 7, "dropped": 3, "replies_sent": 6, "unknown_pending": 1, "failed": 0 }
        });
        let offline =
            synthetic_offline_status(Some(&prev), "daemon_restarting", "重啟中").await;
        assert_eq!(offline["daemon_version"], "offline");
        assert_eq!(offline["bot"], "fatal");
        assert_eq!(offline["fatal"]["code"], "daemon_restarting");
        assert_eq!(offline["configured"], prev["configured"]);
        assert_eq!(offline["muse"], prev["muse"]);
        assert_eq!(offline["counters"]["accepted"], prev["counters"]["accepted"]);
        assert_eq!(
            offline["counters"]["dropped"],
            prev["counters"]["dropped"]
        );
        assert_eq!(
            offline["counters"]["replies_sent"],
            prev["counters"]["replies_sent"]
        );
        assert_eq!(offline["counters"]["privacy_blocked"], 0);
        assert_eq!(offline["joined_guilds"], json!([]));
        assert_eq!(offline["active_tasks"], json!([]));
        assert_eq!(offline["memory"]["write_policy"], "owner_dm_only");
        assert_eq!(offline["memory"]["approved_count"], 0);
        assert_eq!(offline["memory"]["pending_count"], 0);
        assert_eq!(offline["music_status"], "disabled");
    }

    #[tokio::test]
    async fn offline_status_preserves_new_v030_fields() {
        let prev = json!({
            "daemon_version": "0.3.0",
            "bot": "ready",
            "configured": { "has_token": true, "has_guild": true, "has_trusted_sender": true },
            "muse": { "kind": "relay", "ok": true, "detail": "ok" },
            "counters": {
                "accepted": 1, "dropped": 0, "replies_sent": 1, "unknown_pending": 0,
                "failed": 0, "rate_limited": 0, "privacy_blocked": 4
            },
            "joined_guilds": [{ "id": "1", "name": "G", "ready": true, "allowed": true, "is_private": false }],
            "active_tasks": [{ "source_message_id": "m1", "stage": "thinking" }],
            "memory": { "write_policy": "owner_only", "approved_count": 3, "pending_count": 2 },
            "music_status": "playing"
        });
        let offline =
            synthetic_offline_status(Some(&prev), "daemon_restarting", "重啟中").await;
        assert_eq!(offline["counters"]["privacy_blocked"], 4);
        assert_eq!(offline["counters"]["accepted"], 1);
        assert_eq!(offline["joined_guilds"], prev["joined_guilds"]);
        assert_eq!(offline["active_tasks"], prev["active_tasks"]);
        assert_eq!(offline["memory"], prev["memory"]);
        assert_eq!(offline["music_status"], "playing");
    }

    #[tokio::test]
    async fn real_daemon_unconfigured_bot_start_yields_notify_error() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let daemon_cjs = manifest_dir
            .parent()
            .unwrap()
            .join("sidecar")
            .join("daemon")
            .join("dist")
            .join("daemon.cjs");
        if !daemon_cjs.is_file() {
            return;
        }

        let tmp_dir = std::env::temp_dir().join(format!(
            "musecord-rust-int-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&tmp_dir);

        let cmd_str = format!("node \"{}\"", daemon_cjs.display());
        let parts = parse_command_line(&cmd_str);
        let (program, rest) = parts.split_first().unwrap();
        let mut args = rest.to_vec();
        args.push("--data-dir".to_string());
        args.push(tmp_dir.to_string_lossy().to_string());

        let mut cmd = Command::new(program);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().expect("spawn real daemon.cjs");
        let mut stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);

        let reqs = [
            json!({
                "id": 1,
                "method": "bootstrap",
                "params": { "secrets": { "discord_bot_token": null, "local_api_token": "a".repeat(64), "muse_api_key": null } }
            }),
            json!({ "id": 2, "method": "bot.start", "params": {} }),
            json!({ "id": 3, "method": "shutdown", "params": {} }),
        ];
        for r in &reqs {
            let line = format!("{}\n", serde_json::to_string(r).unwrap());
            stdin.write_all(line.as_bytes()).await.unwrap();
        }
        stdin.flush().await.unwrap();

        let mut bot_start_err: Option<String> = None;
        let mut line = String::new();
        while let Ok(n) = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
            .await
            .unwrap_or(Ok(0))
        {
            if n == 0 {
                break;
            }
            if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                if v.get("id").and_then(Value::as_u64) == Some(2) {
                    if let Some(e) = v.get("error") {
                        let code = e.get("code").and_then(Value::as_str).unwrap_or("");
                        let msg = e.get("message").and_then(Value::as_str).unwrap_or("");
                        bot_start_err = Some(format!("[{code}] {msg}"));
                    }
                }
                if v.get("id").and_then(Value::as_u64) == Some(3) {
                    break;
                }
            }
            line.clear();
        }

        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("daemon shutdown within 5s")
            .expect("wait daemon");
        let _ = std::fs::remove_dir_all(&tmp_dir);

        assert!(status.success(), "daemon should exit 0 on shutdown");
        let err = bot_start_err.expect("unconfigured bot.start must return error");
        assert!(
            err.starts_with("[not_configured]") && err.contains("尚未完成設定"),
            "unexpected bot.start error: {err}"
        );
    }
}
