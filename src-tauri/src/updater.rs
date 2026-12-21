use crate::sidecar::{self, DaemonManager};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error as UpdaterError, Update, UpdaterExt};
use tokio::sync::{Mutex, Notify};

const SETTINGS_FILE_NAME: &str = "shell-settings.json";
const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(30);
const SCHEDULED_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const BUSY_POLL_INTERVAL: Duration = Duration::from_secs(10);
const CONSECUTIVE_IDLE_REQUIRED: u8 = 2;
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

fn default_auto_update() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShellSettings {
    #[serde(default = "default_auto_update")]
    pub auto_update: bool,
    #[serde(default)]
    pub last_check_at: Option<String>,
}

impl Default for ShellSettings {
    fn default() -> Self {
        Self {
            auto_update: true,
            last_check_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpdateStateEvent {
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl UpdateStateEvent {
    fn idle(message: Option<String>) -> Self {
        Self {
            phase: "idle".to_string(),
            progress: None,
            version: None,
            message,
        }
    }

    fn checking() -> Self {
        Self {
            phase: "checking".to_string(),
            progress: None,
            version: None,
            message: Some("正在檢查新版本...".to_string()),
        }
    }

    fn downloading(version: String, progress: f64) -> Self {
        Self {
            phase: "downloading".to_string(),
            progress: Some(progress.clamp(0.0, 1.0)),
            version: Some(version),
            message: None,
        }
    }

    fn ready(version: String, message: String) -> Self {
        Self {
            phase: "ready".to_string(),
            progress: None,
            version: Some(version),
            message: Some(message),
        }
    }

    fn waiting_idle(version: String, message: String) -> Self {
        Self {
            phase: "waiting_idle".to_string(),
            progress: None,
            version: Some(version),
            message: Some(message),
        }
    }

    fn installing(version: String) -> Self {
        Self {
            phase: "installing".to_string(),
            progress: None,
            version: Some(version),
            message: Some("正在關閉背景服務並啟動安裝程式...".to_string()),
        }
    }

    fn error(version: Option<String>, message: String) -> Self {
        Self {
            phase: "error".to_string(),
            progress: None,
            version,
            message: Some(message),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateCheckResult {
    pub current: String,
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
}

struct CachedUpdate {
    update: Update,
    bytes: Option<Vec<u8>>,
}

struct BusyGuard {
    flag: Arc<AtomicBool>,
}

impl BusyGuard {
    fn try_acquire(flag: &Arc<AtomicBool>) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self {
                flag: Arc::clone(flag),
            })
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

pub fn settings_path() -> PathBuf {
    sidecar::data_dir().join(SETTINGS_FILE_NAME)
}

pub fn load_settings_from(path: &Path) -> ShellSettings {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return ShellSettings::default();
    };
    serde_json::from_str::<ShellSettings>(&raw).unwrap_or_default()
}

/// Atomically persists `shell-settings.json` via temporary file + rename.
pub fn save_settings_to(path: &Path, settings: &ShellSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("無法建立設定檔目錄: {e}"))?;
    }
    let json_bytes = serde_json::to_vec_pretty(settings)
        .map_err(|e| format!("序列化更新設定失敗: {e}"))?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(
        "{SETTINGS_FILE_NAME}.tmp.{}.{nanos}",
        std::process::id()
    );
    let tmp_path = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

    {
        use std::io::Write;
        let mut file = std::fs::File::create(&tmp_path)
            .map_err(|e| format!("無法建立暫存設定檔: {e}"))?;
        if let Err(e) = file.write_all(&json_bytes).and_then(|_| file.sync_all()) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("寫入暫存設定檔失敗: {e}"));
        }
    }

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("更新設定檔置換失敗: {e}"));
    }
    Ok(())
}

/// Pure-Rust UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ`) without external time crates.
pub fn format_unix_secs_iso8601(secs: u64) -> String {
    let days_since_epoch = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;

    // Howard Hinnant's civil_from_days algorithm (days since 1970-01-01)
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn now_iso8601_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_iso8601(secs)
}

fn extract_update_date(update: &Update) -> Option<String> {
    if let Some(s) = update.raw_json.get("pub_date").and_then(Value::as_str) {
        if !s.trim().is_empty() {
            return Some(s.to_string());
        }
    }
    update.date.map(|d| d.to_string())
}

/// Maps `tauri_plugin_updater::Error` into friendly Traditional Chinese user messages.
pub fn format_updater_error(err: &UpdaterError) -> String {
    match err {
        UpdaterError::ReleaseNotFound => {
            "找不到更新資訊（尚未發布正式版本或更新伺服器暫時無法提供資訊）。".to_string()
        }
        UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_) => {
            "找不到適用於目前系統平台的更新檔案。".to_string()
        }
        UpdaterError::Minisign(_)
        | UpdaterError::Base64(_)
        | UpdaterError::SignatureUtf8(_)
        | UpdaterError::SignedVersionMismatch { .. }
        | UpdaterError::MissingSignedVersion => {
            "更新檔簽章驗證失敗，已中止安裝以確保安全。".to_string()
        }
        UpdaterError::Reqwest(req_err) => {
            if req_err.is_timeout() {
                "連線至更新伺服器逾時，請稍後再試。".to_string()
            } else if req_err.is_connect() {
                "無法連線至更新伺服器，請檢查網路連線狀態。".to_string()
            } else if let Some(status) = req_err.status() {
                if status.as_u16() == 404 {
                    "找不到更新資訊（更新來源回傳 404）。".to_string()
                } else {
                    format!("更新伺服器回應異常（HTTP {}），請稍後再試。", status.as_u16())
                }
            } else {
                format!("檢查或下載更新時發生網路錯誤：{req_err}")
            }
        }
        UpdaterError::Network(detail) => {
            if detail.contains("404") {
                "找不到更新檔案（伺服器回傳 404）。".to_string()
            } else {
                format!("下載更新檔失敗：{detail}")
            }
        }
        UpdaterError::EmptyEndpoints => "尚未設定更新來源位址。".to_string(),
        UpdaterError::InsecureTransportProtocol => {
            "更新來源必須使用安全的 HTTPS 連線。".to_string()
        }
        _ => format!("更新作業失敗：{err}"),
    }
}

/// Evaluates whether a `StatusSnapshot` JSON indicates the daemon is busy.
/// Offline/missing `busy` is treated as not busy (`false`) so an idle or stopped daemon won't block updates.
pub fn is_status_busy(status: &Value) -> bool {
    status.get("busy").and_then(Value::as_bool).unwrap_or(false)
}

#[derive(Clone)]
pub struct UpdaterManager {
    app: AppHandle,
    settings: Arc<Mutex<ShellSettings>>,
    cached: Arc<Mutex<Option<CachedUpdate>>>,
    op_busy: Arc<AtomicBool>,
    force_install: Arc<AtomicBool>,
    force_notify: Arc<Notify>,
}

impl UpdaterManager {
    pub fn start(app: AppHandle) -> Self {
        let initial = load_settings_from(&settings_path());
        let manager = Self {
            app: app.clone(),
            settings: Arc::new(Mutex::new(initial)),
            cached: Arc::new(Mutex::new(None)),
            op_busy: Arc::new(AtomicBool::new(false)),
            force_install: Arc::new(AtomicBool::new(false)),
            force_notify: Arc::new(Notify::new()),
        };

        let bg = manager.clone();
        tauri::async_runtime::spawn(async move {
            bg.scheduler_loop().await;
        });

        manager
    }

    fn emit_state(&self, state: UpdateStateEvent) {
        let _ = self.app.emit("update://state", &state);
    }

    pub async fn get_settings(&self) -> ShellSettings {
        self.settings.lock().await.clone()
    }

    pub async fn set_auto_update(&self, auto_update: bool) -> Result<ShellSettings, String> {
        let updated = {
            let mut guard = self.settings.lock().await;
            guard.auto_update = auto_update;
            guard.clone()
        };
        let to_save = updated.clone();
        tauri::async_runtime::spawn_blocking(move || save_settings_to(&settings_path(), &to_save))
            .await
            .map_err(|e| format!("儲存更新設定任務失敗: {e}"))??;
        Ok(updated)
    }

    async fn record_last_check_now(&self) {
        let updated = {
            let mut guard = self.settings.lock().await;
            guard.last_check_at = Some(now_iso8601_utc());
            guard.clone()
        };
        let _ = tauri::async_runtime::spawn_blocking(move || {
            save_settings_to(&settings_path(), &updated)
        })
        .await;
    }

    async fn fetch_remote_check(&self) -> Result<Option<Update>, String> {
        let updater = self
            .app
            .updater_builder()
            .timeout(CHECK_TIMEOUT)
            .build()
            .map_err(|e| format_updater_error(&e))?;

        let result = updater.check().await.map_err(|e| format_updater_error(&e));
        self.record_last_check_now().await;
        result
    }

    async fn cache_update(&self, update: Update) -> UpdateCheckResult {
        let current = update.current_version.clone();
        let version = update.version.clone();
        let notes = update.body.clone();
        let date = extract_update_date(&update);

        let mut slot = self.cached.lock().await;
        let existing_bytes = slot
            .as_ref()
            .filter(|c| c.update.version == version)
            .and_then(|c| c.bytes.clone());
        *slot = Some(CachedUpdate {
            update,
            bytes: existing_bytes,
        });

        UpdateCheckResult {
            current,
            available: true,
            version: Some(version),
            notes,
            date,
        }
    }

    /// Manual check command (`update_check`).
    pub async fn check_now(&self) -> Result<UpdateCheckResult, String> {
        let Some(_guard) = BusyGuard::try_acquire(&self.op_busy) else {
            return Err("目前已有更新作業正在進行中，請稍候。".to_string());
        };

        self.emit_state(UpdateStateEvent::checking());

        match self.fetch_remote_check().await {
            Ok(Some(update)) => {
                let res = self.cache_update(update).await;
                if let Some(ver) = res.version.clone() {
                    self.emit_state(UpdateStateEvent::ready(
                        ver.clone(),
                        format!("發現新版本 v{ver}"),
                    ));
                }
                Ok(res)
            }
            Ok(None) => {
                *self.cached.lock().await = None;
                self.emit_state(UpdateStateEvent::idle(Some("目前已是最新版本".to_string())));
                Ok(UpdateCheckResult {
                    current: self.app.package_info().version.to_string(),
                    available: false,
                    version: None,
                    notes: None,
                    date: None,
                })
            }
            Err(friendly) => {
                self.emit_state(UpdateStateEvent::error(None, friendly.clone()));
                sidecar::emit_shell_notify(&self.app, "warn", "檢查更新失敗", &friendly);
                Err(friendly)
            }
        }
    }

    /// Manual install command (`update_install`).
    /// When `force` is true（「現在就更新」）, skips or immediately breaks out of `waiting_idle`.
    pub async fn request_install(&self, force: bool) -> Result<(), String> {
        if force {
            self.force_install.store(true, Ordering::SeqCst);
            self.force_notify.notify_waiters();
        }

        let Some(guard) = BusyGuard::try_acquire(&self.op_busy) else {
            // An operation is already running (e.g. downloading or waiting_idle).
            // If `force` was set, the wake-up above already signaled it to proceed immediately.
            return Ok(());
        };

        self.force_install.store(force, Ordering::SeqCst);
        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            mgr.run_install_pipeline(false).await;
        });

        Ok(())
    }

    async fn scheduler_loop(self) {
        tokio::time::sleep(INITIAL_CHECK_DELAY).await;
        loop {
            self.run_scheduled_tick().await;
            tokio::time::sleep(SCHEDULED_CHECK_INTERVAL).await;
        }
    }

    async fn run_scheduled_tick(&self) {
        let Some(_guard) = BusyGuard::try_acquire(&self.op_busy) else {
            return;
        };

        let auto_update = self.settings.lock().await.auto_update;
        self.force_install.store(false, Ordering::SeqCst);
        self.emit_state(UpdateStateEvent::checking());

        match self.fetch_remote_check().await {
            Ok(Some(update)) => {
                let res = self.cache_update(update).await;
                let ver = res.version.clone().unwrap_or_default();
                if auto_update {
                    self.run_install_pipeline(true).await;
                } else {
                    self.emit_state(UpdateStateEvent::ready(
                        ver.clone(),
                        format!("發現新版本 v{ver}"),
                    ));
                    sidecar::emit_shell_notify(
                        &self.app,
                        "info",
                        &format!("發現 MuseCord 新版本 v{ver}"),
                        "請前往「設定 → 更新」點擊「立即更新」進行安裝。",
                    );
                }
            }
            Ok(None) => {
                *self.cached.lock().await = None;
                self.emit_state(UpdateStateEvent::idle(None));
            }
            Err(friendly) => {
                // Do NOT retry-spam; wait until the next 6-hour scheduled tick.
                self.emit_state(UpdateStateEvent::error(None, friendly.clone()));
                sidecar::emit_shell_notify(&self.app, "warn", "自動檢查更新失敗", &friendly);
            }
        }
    }

    /// Downloads (if not already cached), optionally waits for daemon idle, shuts down daemon, and installs.
    /// Caller must already hold `BusyGuard`.
    async fn run_install_pipeline(&self, from_auto_schedule: bool) {
        // 1. Ensure we have an `Update` descriptor
        let mut cached_entry = {
            let guard = self.cached.lock().await;
            guard
                .as_ref()
                .map(|c| (c.update.clone(), c.bytes.clone()))
        };

        if cached_entry.is_none() {
            self.emit_state(UpdateStateEvent::checking());
            match self.fetch_remote_check().await {
                Ok(Some(update)) => {
                    let _ = self.cache_update(update.clone()).await;
                    cached_entry = Some((update, None));
                }
                Ok(None) => {
                    self.emit_state(UpdateStateEvent::idle(Some("目前已是最新版本".to_string())));
                    return;
                }
                Err(friendly) => {
                    self.emit_state(UpdateStateEvent::error(None, friendly.clone()));
                    sidecar::emit_shell_notify(&self.app, "warn", "檢查更新失敗", &friendly);
                    return;
                }
            }
        }

        let Some((mut update, maybe_bytes)) = cached_entry else {
            return;
        };
        let version = update.version.clone();

        // 2. Download & verify bytes if not yet cached
        let bytes = match maybe_bytes {
            Some(existing) => existing,
            None => {
                update.timeout = Some(DOWNLOAD_TIMEOUT);
                self.emit_state(UpdateStateEvent::downloading(version.clone(), 0.0));

                let app_for_progress = self.app.clone();
                let ver_for_progress = version.clone();
                let mut downloaded: u64 = 0;
                let mut last_emit = Instant::now() - Duration::from_secs(1);
                let mut last_ratio: f64 = -1.0;

                let download_res = update
                    .download(
                        |chunk_len, total| {
                            downloaded = downloaded.saturating_add(chunk_len as u64);
                            let ratio = total
                                .filter(|&t| t > 0)
                                .map(|t| (downloaded as f64 / t as f64).clamp(0.0, 1.0))
                                .unwrap_or(0.0);
                            if ratio - last_ratio >= 0.01
                                || last_emit.elapsed() >= Duration::from_millis(150)
                            {
                                last_ratio = ratio;
                                last_emit = Instant::now();
                                let _ = app_for_progress.emit(
                                    "update://state",
                                    UpdateStateEvent::downloading(ver_for_progress.clone(), ratio),
                                );
                            }
                        },
                        || {
                            let _ = app_for_progress.emit(
                                "update://state",
                                UpdateStateEvent::downloading(ver_for_progress.clone(), 1.0),
                            );
                        },
                    )
                    .await;

                match download_res {
                    Ok(buf) => {
                        let mut slot = self.cached.lock().await;
                        if let Some(c) = slot.as_mut() {
                            if c.update.version == version {
                                c.bytes = Some(buf.clone());
                            }
                        }
                        if from_auto_schedule {
                            sidecar::emit_shell_notify(
                                &self.app,
                                "info",
                                "更新已下載完成",
                                &format!("新版 {version} 已下載，將在空檔時安裝"),
                            );
                        }
                        buf
                    }
                    Err(err) => {
                        let friendly = format_updater_error(&err);
                        self.emit_state(UpdateStateEvent::error(
                            Some(version),
                            friendly.clone(),
                        ));
                        sidecar::emit_shell_notify(&self.app, "error", "下載更新失敗", &friendly);
                        return;
                    }
                }
            }
        };

        // 3. Wait until daemon reports `busy == false` 2 consecutive times (unless forced)
        if !self.force_install.load(Ordering::SeqCst) {
            self.emit_state(UpdateStateEvent::waiting_idle(
                version.clone(),
                format!("新版 v{version} 已下載，正在等待 Bot 空閒後安裝..."),
            ));
            self.wait_for_daemon_idle().await;
        }

        // 4. Re-verify signature before stopping daemon so a corrupted cache never kills a healthy bot
        if let Err(err) = update.verify(&bytes) {
            // Clear bad cache entry
            *self.cached.lock().await = None;
            let friendly = format_updater_error(&err);
            self.emit_state(UpdateStateEvent::error(Some(version), friendly.clone()));
            sidecar::emit_shell_notify(&self.app, "error", "更新簽章驗證失敗", &friendly);
            return;
        }

        // 5. Gracefully shut down daemon before launching installer
        self.emit_state(UpdateStateEvent::installing(version.clone()));
        let daemon_manager = self.app.state::<DaemonManager>();
        daemon_manager.graceful_shutdown().await;

        // 6. Launch NSIS passive installer (exits app on Windows) and restart as fallback
        let install_res = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|e| format!("啟動安裝程式任務失敗: {e}"))
            .and_then(|r| r.map_err(|e| format_updater_error(&e)));

        match install_res {
            Ok(()) => {
                // On Windows, `update.install` exits the process after launching the NSIS updater.
                // On other platforms (or if it ever returns Ok), request a clean Tauri restart.
                self.app.restart();
            }
            Err(friendly) => {
                self.emit_state(UpdateStateEvent::error(Some(version), friendly.clone()));
                sidecar::emit_shell_notify(&self.app, "error", "安裝更新失敗", &friendly);
            }
        }
    }

    async fn wait_for_daemon_idle(&self) {
        let mut consecutive_idle: u8 = 0;

        loop {
            if self.force_install.load(Ordering::SeqCst) {
                return;
            }

            let daemon_manager = self.app.state::<DaemonManager>();
            let busy = match daemon_manager.call("status.get", json!({})).await {
                Ok(status) => is_status_busy(&status),
                Err(_) => false, // Offline daemon is not busy
            };

            if !busy {
                consecutive_idle = consecutive_idle.saturating_add(1);
                if consecutive_idle >= CONSECUTIVE_IDLE_REQUIRED {
                    return;
                }
            } else {
                consecutive_idle = 0;
            }

            tokio::select! {
                _ = tokio::time::sleep(BUSY_POLL_INTERVAL) => {}
                _ = self.force_notify.notified() => {
                    if self.force_install.load(Ordering::SeqCst) {
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_atomic_save_and_load_roundtrip() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "musecord-updater-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = tmp_dir.join(SETTINGS_FILE_NAME);

        // Missing file returns defaults (auto_update: true, last_check_at: None)
        let def = load_settings_from(&path);
        assert_eq!(
            def,
            ShellSettings {
                auto_update: true,
                last_check_at: None
            }
        );

        // Save custom settings and reload
        let saved = ShellSettings {
            auto_update: false,
            last_check_at: Some("2026-04-20T12:34:56Z".to_string()),
        };
        save_settings_to(&path, &saved).expect("atomic save should succeed");
        assert_eq!(load_settings_from(&path), saved);

        // Overwrite cleanly and confirm no stray .tmp files remain
        let updated = ShellSettings {
            auto_update: true,
            last_check_at: Some("2026-04-20T18:00:00Z".to_string()),
        };
        save_settings_to(&path, &updated).expect("second save should overwrite atomically");
        assert_eq!(load_settings_from(&path), updated);

        let entries: Vec<String> = std::fs::read_dir(&tmp_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(entries, vec![SETTINGS_FILE_NAME.to_string()]);

        // Corrupted JSON gracefully falls back to default
        std::fs::write(&path, "{ invalid json").unwrap();
        assert_eq!(load_settings_from(&path), ShellSettings::default());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn unix_secs_formats_iso8601_utc_correctly() {
        assert_eq!(format_unix_secs_iso8601(0), "1970-01-01T00:00:00Z");
        // 2026-04-20T00:00:00Z
        assert_eq!(
            format_unix_secs_iso8601(1_776_643_200),
            "2026-04-20T00:00:00Z"
        );
        // Leap day: 2024-02-29T23:59:59Z
        assert_eq!(
            format_unix_secs_iso8601(1_709_251_199),
            "2024-02-29T23:59:59Z"
        );
    }

    #[test]
    fn updater_error_messages_are_friendly() {
        let not_found = format_updater_error(&UpdaterError::ReleaseNotFound);
        assert!(
            not_found.contains("找不到更新資訊"),
            "unexpected 404 message: {not_found}"
        );

        let sig_err = format_updater_error(&UpdaterError::MissingSignedVersion);
        assert!(
            sig_err.contains("簽章驗證失敗"),
            "unexpected signature message: {sig_err}"
        );

        let net_404 = format_updater_error(&UpdaterError::Network("404 Not Found".to_string()));
        assert!(
            net_404.contains("找不到更新檔案"),
            "unexpected network 404 message: {net_404}"
        );
    }

    #[test]
    fn status_busy_helper_defaults_to_false() {
        assert!(is_status_busy(&json!({ "busy": true })));
        assert!(!is_status_busy(&json!({ "busy": false })));
        assert!(!is_status_busy(&json!({ "bot": "stopped" })));
    }
}
