use crate::fsutil;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};
use tokio::{io::AsyncWriteExt, sync::Mutex as AsyncMutex};

pub const YTDLP_EXE_NAME: &str = "yt-dlp.exe";
pub const FFMPEG_EXE_NAME: &str = "ffmpeg.exe";
pub const DENO_EXE_NAME: &str = "deno.exe";
pub const MANIFEST_NAME: &str = "deps-manifest.json";

pub const ALLOWED_DOWNLOAD_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

pub const YTDLP_LATEST_URL: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest";
pub const YTDLP_EXE_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
pub const YTDLP_SUMS_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS";

/// Fixed FFmpeg Windows build from BtbN/FFmpeg-Builds (`win64-lgpl` variant), verified against
/// `checksums.sha256` from the same release before extraction (SPEC v3.2 §6.2).
pub const FFMPEG_VARIANT: &str = "win64-lgpl";
pub const FFMPEG_ZIP_NAME: &str = "ffmpeg-master-latest-win64-lgpl.zip";
pub const FFMPEG_ZIP_URL: &str =
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip";
pub const FFMPEG_SUMS_URL: &str =
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256";

/// Deno external JavaScript runtime required by yt-dlp for YouTube extraction (SPEC v3.2 §6.2).
pub const DENO_LATEST_URL: &str = "https://github.com/denoland/deno/releases/latest";
pub const DENO_ZIP_NAME: &str = "deno-x86_64-pc-windows-msvc.zip";
pub const DENO_ZIP_URL: &str =
    "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip";
pub const DENO_SUMS_URL: &str =
    "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip.sha256sum";

const MAX_CHECKSUM_BYTES: usize = 1024 * 1024;
const MAX_EXE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ZIP_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

static INSTALL_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
pub struct DepsStatus {
    pub yt_dlp: bool,
    pub ffmpeg: bool,
    pub deno: bool,
    pub ready: bool,
    pub manifest: Option<Value>,
    pub bin_dir: String,
}

/// `%LOCALAPPDATA%\com.musecord.app\bin` (aligned with `sidecar::data_dir()`, never taken from
/// frontend or daemon input).
pub fn bin_dir() -> PathBuf {
    crate::sidecar::data_dir().join("bin")
}

fn read_status_from(dir: &Path) -> DepsStatus {
    let yt_dlp = dir.join(YTDLP_EXE_NAME).is_file();
    let ffmpeg = dir.join(FFMPEG_EXE_NAME).is_file();
    let deno = dir.join(DENO_EXE_NAME).is_file();
    let manifest = std::fs::read(dir.join(MANIFEST_NAME))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    DepsStatus {
        yt_dlp,
        ffmpeg,
        deno,
        ready: yt_dlp && ffmpeg && deno,
        manifest,
        bin_dir: dir.to_string_lossy().to_string(),
    }
}

pub async fn status() -> Result<DepsStatus, String> {
    tauri::async_runtime::spawn_blocking(|| read_status_from(&bin_dir()))
        .await
        .map_err(|e| format!("讀取音樂元件狀態任務失敗：{e}"))
}

fn emit_progress(app: &AppHandle, phase: &str, item: &str, progress: f64, message: Option<&str>) {
    let mut payload = json!({
        "phase": phase,
        "item": item,
        "progress": progress.clamp(0.0, 1.0),
    });
    if let Some(message) = message {
        payload["message"] = Value::String(message.to_string());
    }
    let _ = app.emit("music://deps-progress", payload);
}

struct ProgressThrottle {
    item: &'static str,
    phase: &'static str,
    last_emit: Instant,
    last_percent: i32,
}

impl ProgressThrottle {
    fn new(item: &'static str, phase: &'static str) -> Self {
        Self {
            item,
            phase,
            last_emit: Instant::now(),
            last_percent: -1,
        }
    }

    fn maybe_emit(&mut self, app: &AppHandle, progress: f64, message: Option<&str>, force: bool) {
        let progress = progress.clamp(0.0, 1.0);
        let percent = (progress * 100.0).floor() as i32;
        let now = Instant::now();
        let changed = percent != self.last_percent;
        let elapsed = now.saturating_duration_since(self.last_emit);
        if force || (changed && elapsed >= PROGRESS_INTERVAL) {
            emit_progress(app, self.phase, self.item, progress, message);
            self.last_emit = now;
            self.last_percent = percent;
        }
    }
}

#[allow(deprecated)] // rustls 0.23.48 deprecates ring's provider (no post-quantum KEX); ring is
                     // the crypto provider already compiled into the shell via tauri-plugin-updater.
fn install_ring_provider_if_needed() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

/// Only HTTPS URLs on the exact official GitHub release hosts (standard port 443, no credentials)
/// are permitted — checked both before requests and on every redirect hop / final URL.
pub fn is_allowed_download_url(url: &reqwest::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    ALLOWED_DOWNLOAD_HOSTS.contains(&lower.as_str())
}

fn validate_download_url_str(url_str: &str, label: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(url_str)
        .map_err(|_| format!("{label} 下載網址格式無效。"))?;
    if !is_allowed_download_url(&url) {
        return Err(format!("{label} 下載網址不在允許的官方 HTTPS 網域內。"));
    }
    Ok(url)
}

/// Extracts a GitHub release tag from `/releases/tag/<tag>` or `/releases/download/<tag>/...`.
pub fn extract_release_tag_from_url(url: &reqwest::Url) -> Option<String> {
    let segments: Vec<&str> = url.path_segments()?.collect();
    for window in segments.windows(3) {
        if window[0] == "releases" && (window[1] == "tag" || window[1] == "download") {
            let tag = window[2].trim();
            if !tag.is_empty()
                && !tag.contains("..")
                && tag
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+'))
            {
                return Some(tag.to_string());
            }
        }
    }
    None
}

fn build_http_client() -> Result<reqwest::Client, String> {
    install_ring_provider_if_needed();
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("redirect limit exceeded")
        } else if !is_allowed_download_url(attempt.url()) {
            attempt.error("redirect to disallowed host or non-https URL blocked")
        } else {
            attempt.follow()
        }
    });
    reqwest::Client::builder()
        .user_agent(concat!(
            "MuseCord/",
            env!("CARGO_PKG_VERSION"),
            " (music-deps)"
        ))
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(120))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| format!("建立音樂元件下載連線失敗：{e}"))
}

fn build_no_redirect_client() -> Result<reqwest::Client, String> {
    install_ring_provider_if_needed();
    reqwest::Client::builder()
        .user_agent(concat!(
            "MuseCord/",
            env!("CARGO_PKG_VERSION"),
            " (music-deps)"
        ))
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("建立版本查詢連線失敗：{e}"))
}

/// Resolves `/releases/latest` into its concrete release tag so both the checksum file and the
/// release asset come from the exact same tag (preventing TOCTOU drift) and the tag is recorded in
/// `deps-manifest.json`. Falls back to `None` if GitHub does not redirect as expected.
async fn resolve_latest_release_tag(latest_url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(latest_url).ok()?;
    if !is_allowed_download_url(&parsed) {
        return None;
    }
    let client = build_no_redirect_client().ok()?;
    let resp = client.head(parsed).send().await.ok()?;
    if !resp.status().is_redirection() {
        return None;
    }
    let location = resp.headers().get(reqwest::header::LOCATION)?.to_str().ok()?;
    let target = reqwest::Url::parse(location).ok()?;
    if !is_allowed_download_url(&target) {
        return None;
    }
    extract_release_tag_from_url(&target)
}

/// Parses a SHA-256 checksum file (GNU `sha256sum` format) and returns the entry for the exact
/// `filename`, lowercased. Supports optional binary-mode `*` prefix and `./` path prefix.
pub fn find_sha256_for_file(checksum_text: &str, filename: &str) -> Option<String> {
    for raw_line in checksum_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Some(name) = parts.last() else {
            continue;
        };
        let name = name.trim_start_matches('*');
        let name = name.strip_prefix("./").unwrap_or(name);
        if name == filename {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Parses PowerShell `Get-FileHash | Format-List` output, which is what denoland/deno publishes
/// as `<asset>.sha256sum` for Windows builds:
///
/// ```text
/// Algorithm : SHA256
/// Hash      : EFDEB5D7...
/// Path      : C:\a\deno\deno\target\release\deno-x86_64-pc-windows-msvc.zip
/// ```
///
/// Only accepted when the algorithm is SHA256 and the file name of `Path` equals `filename`.
fn find_sha256_in_powershell_list(checksum_text: &str, filename: &str) -> Option<String> {
    let mut algorithm: Option<&str> = None;
    let mut hash: Option<&str> = None;
    let mut path: Option<&str> = None;
    for raw_line in checksum_text.lines() {
        let Some((key, value)) = raw_line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            "algorithm" => algorithm = Some(value),
            "hash" => hash = Some(value),
            "path" => path = Some(value),
            _ => {}
        }
    }
    if !algorithm?.eq_ignore_ascii_case("SHA256") {
        return None;
    }
    let hash = hash?;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let name = path?.rsplit(['\\', '/']).next()?;
    (name == filename).then(|| hash.to_ascii_lowercase())
}

/// Parses a single-asset `.sha256sum` file (such as `deno-x86_64-pc-windows-msvc.zip.sha256sum`),
/// accepting `<hash>  [*][./]<filename>`, PowerShell `Get-FileHash` list output, or a single
/// non-comment line containing only a 64-character hex digest.
pub fn find_sha256_for_single_file(checksum_text: &str, filename: &str) -> Option<String> {
    if let Some(matched) = find_sha256_for_file(checksum_text, filename) {
        return Some(matched);
    }
    if let Some(matched) = find_sha256_in_powershell_list(checksum_text, filename) {
        return Some(matched);
    }
    let mut bare_hashes = Vec::new();
    for raw_line in checksum_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() == 1
            && parts[0].len() == 64
            && parts[0].bytes().all(|b| b.is_ascii_hexdigit())
        {
            bare_hashes.push(parts[0].to_ascii_lowercase());
        } else {
            return None;
        }
    }
    if bare_hashes.len() == 1 {
        bare_hashes.into_iter().next()
    } else {
        None
    }
}

pub fn checksums_match(actual_hex: &str, expected_hex: &str) -> bool {
    actual_hex.len() == 64
        && expected_hex.len() == 64
        && actual_hex.eq_ignore_ascii_case(expected_hex)
}

async fn fetch_checksum_text(
    client: &reqwest::Client,
    url: &str,
    label: &str,
) -> Result<String, String> {
    let parsed = validate_download_url_str(url, label)?;
    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("無法取得 {label} 官方校驗檔：{e}"))?;
    if !is_allowed_download_url(response.url()) {
        return Err(format!("{label} 官方校驗檔重導向至未授權網域，已中止。"));
    }
    if !response.status().is_success() {
        return Err(format!(
            "無法取得 {label} 官方校驗檔（HTTP {}）。",
            response.status().as_u16()
        ));
    }
    if let Some(length) = response.content_length() {
        if length > MAX_CHECKSUM_BYTES as u64 {
            return Err(format!("{label} 官方校驗檔大小異常。"));
        }
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("讀取 {label} 官方校驗檔失敗：{e}"))?;
    if bytes.len() > MAX_CHECKSUM_BYTES {
        return Err(format!("{label} 官方校驗檔大小異常。"));
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|_| format!("{label} 官方校驗檔不是有效的 UTF-8 文字。"))
}

struct DownloadSpec<'a> {
    url: &'a str,
    dest: &'a Path,
    item: &'static str,
    label: &'a str,
    max_bytes: u64,
    message: &'a str,
}

async fn download_and_hash(
    client: &reqwest::Client,
    app: &AppHandle,
    spec: &DownloadSpec<'_>,
) -> Result<(String, u64), String> {
    emit_progress(app, "downloading", spec.item, 0.0, Some(spec.message));
    let result = download_and_hash_inner(client, app, spec).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(spec.dest).await;
    }
    result
}

async fn download_and_hash_inner(
    client: &reqwest::Client,
    app: &AppHandle,
    spec: &DownloadSpec<'_>,
) -> Result<(String, u64), String> {
    let parsed = validate_download_url_str(spec.url, spec.label)?;
    let mut response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("下載 {} 失敗：{e}", spec.label))?;
    if !is_allowed_download_url(response.url()) {
        return Err(format!("下載 {} 時重導向至未授權網域，已中止。", spec.label));
    }
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "下載 {} 失敗（HTTP {}）。",
            spec.label,
            status.as_u16()
        ));
    }
    let total = response.content_length().filter(|length| *length > 0);
    if let Some(total) = total {
        if total > spec.max_bytes {
            return Err(format!("{} 檔案大小超過上限，已取消下載。", spec.label));
        }
    }

    let mut file = tokio::fs::File::create(spec.dest)
        .await
        .map_err(|e| format!("無法建立 {} 暫存檔：{e}", spec.label))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut throttle = ProgressThrottle::new(spec.item, "downloading");
    throttle.last_percent = 0;

    loop {
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("下載 {} 時連線中斷：{e}", spec.label))?
        else {
            break;
        };
        if chunk.is_empty() {
            continue;
        }
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > spec.max_bytes {
            return Err(format!("{} 檔案大小超過上限，已取消下載。", spec.label));
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("寫入 {} 暫存檔失敗：{e}", spec.label))?;
        if let Some(total) = total {
            throttle.maybe_emit(
                app,
                downloaded as f64 / total as f64,
                Some(spec.message),
                false,
            );
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("寫入 {} 暫存檔失敗：{e}", spec.label))?;
    file.sync_all()
        .await
        .map_err(|e| format!("同步 {} 暫存檔失敗：{e}", spec.label))?;
    drop(file);

    if let Some(total) = total {
        if downloaded != total {
            return Err(format!("下載 {} 未完成（檔案長度不符）。", spec.label));
        }
    }
    if downloaded == 0 {
        return Err(format!("下載 {} 得到空檔案。", spec.label));
    }

    throttle.maybe_emit(app, 1.0, Some(spec.message), true);
    Ok((hex::encode(hasher.finalize()), downloaded))
}

fn unique_temp(dir: &Path, stem: &str, suffix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(
        ".{stem}-{}-{nanos}-{seq}{suffix}",
        std::process::id()
    ))
}

/// True only for archive entries shaped like `*/bin/ffmpeg.exe` (after normalizing `\` to `/`
/// and dropping `.` components). Paths containing `..` are always rejected.
pub fn is_ffmpeg_entry_path(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.contains(&"..") {
        return false;
    }
    parts.len() >= 3
        && parts
            .last()
            .is_some_and(|part| part.eq_ignore_ascii_case(FFMPEG_EXE_NAME))
        && parts
            .get(parts.len() - 2)
            .is_some_and(|part| part.eq_ignore_ascii_case("bin"))
}

/// True only for safe archive entries pointing to `deno.exe` (either at archive root `deno.exe`
/// or inside a single directory `*/deno.exe`). Paths containing `..` are always rejected.
pub fn is_deno_entry_path(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.is_empty() || parts.contains(&"..") || parts.len() > 2 {
        return false;
    }
    parts
        .last()
        .is_some_and(|part| part.eq_ignore_ascii_case(DENO_EXE_NAME))
}

fn extract_exe_from_zip<F>(
    zip_path: &Path,
    dest_exe: &Path,
    label: &str,
    expected_desc: &str,
    matches_entry: F,
) -> Result<(String, u64), String>
where
    F: Fn(&str) -> bool,
{
    let file = File::open(zip_path).map_err(|e| format!("無法開啟 {label} 壓縮檔：{e}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("{label} 壓縮檔格式無效：{e}"))?;

    let mut found: Option<(usize, u64)> = None;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|e| format!("讀取 {label} 壓縮檔目錄失敗：{e}"))?;
        if !entry.is_file() {
            continue;
        }
        let Ok(name) = entry.name() else {
            continue;
        };
        if matches_entry(name.as_ref()) {
            found = Some((index, entry.size()));
            break;
        }
    }
    let (index, expected_size) =
        found.ok_or_else(|| format!("{label} 壓縮檔中找不到 {expected_desc}。"))?;
    if expected_size == 0 {
        return Err(format!("{label} 壓縮檔中的 {label}.exe 是空檔案。"));
    }
    if expected_size > MAX_EXE_BYTES {
        return Err(format!("{label}.exe 大小超過上限，已拒絕解壓縮。"));
    }

    let mut entry = archive
        .by_index(index)
        .map_err(|e| format!("無法讀取 {label}.exe 壓縮項目：{e}"))?;
    let out = File::create(dest_exe).map_err(|e| format!("無法建立 {label} 暫存檔：{e}"))?;
    let mut writer = BufWriter::new(out);
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut total: u64 = 0;

    loop {
        let read = entry
            .read(&mut buffer)
            .map_err(|e| format!("解壓縮 {label}.exe 失敗：{e}"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > expected_size || total > MAX_EXE_BYTES {
            return Err(format!("解壓縮後的 {label}.exe 大小異常，已中止。"));
        }
        hasher.update(&buffer[..read]);
        writer
            .write_all(&buffer[..read])
            .map_err(|e| format!("寫入 {label} 暫存檔失敗：{e}"))?;
    }
    writer
        .flush()
        .map_err(|e| format!("寫入 {label} 暫存檔失敗：{e}"))?;
    writer
        .get_ref()
        .sync_all()
        .map_err(|e| format!("同步 {label} 暫存檔失敗：{e}"))?;

    if total != expected_size || total == 0 {
        return Err(format!("解壓縮後的 {label}.exe 長度不符，已捨棄。"));
    }
    Ok((hex::encode(hasher.finalize()), total))
}

fn extract_ffmpeg_from_zip(zip_path: &Path, dest_exe: &Path) -> Result<(String, u64), String> {
    extract_exe_from_zip(zip_path, dest_exe, "ffmpeg", "*/bin/ffmpeg.exe", is_ffmpeg_entry_path)
}

fn extract_deno_from_zip(zip_path: &Path, dest_exe: &Path) -> Result<(String, u64), String> {
    extract_exe_from_zip(zip_path, dest_exe, "deno", "deno.exe", is_deno_entry_path)
}

struct InstallTemps {
    yt_dlp: PathBuf,
    ffmpeg_zip: PathBuf,
    ffmpeg_exe: PathBuf,
    deno_zip: PathBuf,
    deno_exe: PathBuf,
}

impl InstallTemps {
    fn new(dir: &Path) -> Self {
        Self {
            yt_dlp: unique_temp(dir, "yt-dlp", ".exe.part"),
            ffmpeg_zip: unique_temp(dir, "ffmpeg", ".zip.part"),
            ffmpeg_exe: unique_temp(dir, "ffmpeg", ".exe.part"),
            deno_zip: unique_temp(dir, "deno", ".zip.part"),
            deno_exe: unique_temp(dir, "deno", ".exe.part"),
        }
    }

    fn cleanup(&self) {
        let _ = std::fs::remove_file(&self.yt_dlp);
        let _ = std::fs::remove_file(&self.ffmpeg_zip);
        let _ = std::fs::remove_file(&self.ffmpeg_exe);
        let _ = std::fs::remove_file(&self.deno_zip);
        let _ = std::fs::remove_file(&self.deno_exe);
    }
}

struct StagedDeps {
    yt_dlp_version: String,
    yt_dlp_source_url: String,
    yt_dlp_checksum_url: String,
    yt_dlp_sha256: String,
    ffmpeg_version: String,
    ffmpeg_zip_sha256: String,
    ffmpeg_exe_sha256: String,
    deno_version: String,
    deno_source_url: String,
    deno_checksum_url: String,
    deno_zip_sha256: String,
    deno_exe_sha256: String,
}

async fn stage_downloads(
    app: &AppHandle,
    client: &reqwest::Client,
    temps: &InstallTemps,
) -> Result<StagedDeps, String> {
    let (yt_version, yt_exe_url, yt_sums_url) = match resolve_latest_release_tag(YTDLP_LATEST_URL).await {
        Some(tag) => (
            tag.clone(),
            format!("https://github.com/yt-dlp/yt-dlp/releases/download/{tag}/{YTDLP_EXE_NAME}"),
            format!("https://github.com/yt-dlp/yt-dlp/releases/download/{tag}/SHA2-256SUMS"),
        ),
        None => (
            "latest".to_string(),
            YTDLP_EXE_URL.to_string(),
            YTDLP_SUMS_URL.to_string(),
        ),
    };

    let yt_sums = fetch_checksum_text(client, &yt_sums_url, "yt-dlp").await?;
    let yt_expected = find_sha256_for_file(&yt_sums, YTDLP_EXE_NAME)
        .ok_or_else(|| "yt-dlp 官方校驗檔中找不到 yt-dlp.exe 的 SHA-256。".to_string())?;

    let yt_actual = download_and_hash(
        client,
        app,
        &DownloadSpec {
            url: &yt_exe_url,
            dest: &temps.yt_dlp,
            item: "yt-dlp",
            label: "yt-dlp",
            max_bytes: MAX_EXE_BYTES,
            message: "正在下載 yt-dlp…",
        },
    )
    .await?
    .0;
    emit_progress(
        app,
        "verifying",
        "yt-dlp",
        0.0,
        Some("正在校驗 yt-dlp SHA-256…"),
    );
    if !checksums_match(&yt_actual, &yt_expected) {
        return Err("yt-dlp.exe 的 SHA-256 校驗失敗，已捨棄下載檔案，未變更現有元件。".to_string());
    }
    emit_progress(
        app,
        "verifying",
        "yt-dlp",
        1.0,
        Some("yt-dlp SHA-256 校驗通過。"),
    );

    let ff_sums = fetch_checksum_text(client, FFMPEG_SUMS_URL, "FFmpeg").await?;
    let ff_expected_archive = find_sha256_for_file(&ff_sums, FFMPEG_ZIP_NAME)
        .ok_or_else(|| format!("FFmpeg 官方校驗檔中找不到 {FFMPEG_ZIP_NAME} 的 SHA-256。"))?;

    let ff_zip_actual = download_and_hash(
        client,
        app,
        &DownloadSpec {
            url: FFMPEG_ZIP_URL,
            dest: &temps.ffmpeg_zip,
            item: "ffmpeg",
            label: "ffmpeg 壓縮檔",
            max_bytes: MAX_ZIP_BYTES,
            message: "正在下載 ffmpeg（win64-lgpl）…",
        },
    )
    .await?
    .0;
    emit_progress(
        app,
        "verifying",
        "ffmpeg",
        0.0,
        Some("正在校驗 ffmpeg SHA-256…"),
    );
    if !checksums_match(&ff_zip_actual, &ff_expected_archive) {
        return Err(
            "ffmpeg 壓縮檔的 SHA-256 校驗失敗，已捨棄下載檔案，未變更現有元件。".to_string(),
        );
    }
    emit_progress(
        app,
        "verifying",
        "ffmpeg",
        1.0,
        Some("ffmpeg 壓縮檔 SHA-256 校驗通過。"),
    );

    emit_progress(
        app,
        "extracting",
        "ffmpeg",
        0.0,
        Some("正在從壓縮檔解出 ffmpeg.exe…"),
    );
    let zip_path = temps.ffmpeg_zip.clone();
    let exe_path = temps.ffmpeg_exe.clone();
    let (ffmpeg_exe_sha256, _size) =
        tauri::async_runtime::spawn_blocking(move || extract_ffmpeg_from_zip(&zip_path, &exe_path))
            .await
            .map_err(|e| format!("解壓縮 ffmpeg 任務失敗：{e}"))??;
    emit_progress(
        app,
        "extracting",
        "ffmpeg",
        1.0,
        Some("已解出 ffmpeg.exe。"),
    );

    // Deno JS runtime
    let (deno_version, deno_zip_url, deno_sums_url) = match resolve_latest_release_tag(DENO_LATEST_URL).await {
        Some(tag) => (
            tag.clone(),
            format!("https://github.com/denoland/deno/releases/download/{tag}/{DENO_ZIP_NAME}"),
            format!("https://github.com/denoland/deno/releases/download/{tag}/{DENO_ZIP_NAME}.sha256sum"),
        ),
        None => (
            "latest".to_string(),
            DENO_ZIP_URL.to_string(),
            DENO_SUMS_URL.to_string(),
        ),
    };

    let deno_sums = fetch_checksum_text(client, &deno_sums_url, "deno").await?;
    let deno_expected_archive = find_sha256_for_single_file(&deno_sums, DENO_ZIP_NAME)
        .ok_or_else(|| format!("deno 官方校驗檔中找不到 {DENO_ZIP_NAME} 的 SHA-256。"))?;

    let deno_zip_actual = download_and_hash(
        client,
        app,
        &DownloadSpec {
            url: &deno_zip_url,
            dest: &temps.deno_zip,
            item: "deno",
            label: "deno 壓縮檔",
            max_bytes: MAX_ZIP_BYTES,
            message: "正在下載 deno…",
        },
    )
    .await?
    .0;
    emit_progress(
        app,
        "verifying",
        "deno",
        0.0,
        Some("正在校驗 deno SHA-256…"),
    );
    if !checksums_match(&deno_zip_actual, &deno_expected_archive) {
        return Err(
            "deno 壓縮檔的 SHA-256 校驗失敗，已捨棄下載檔案，未變更現有元件。".to_string(),
        );
    }
    emit_progress(
        app,
        "verifying",
        "deno",
        1.0,
        Some("deno 壓縮檔 SHA-256 校驗通過。"),
    );

    emit_progress(
        app,
        "extracting",
        "deno",
        0.0,
        Some("正在從壓縮檔解出 deno.exe…"),
    );
    let deno_zip_path = temps.deno_zip.clone();
    let deno_exe_path = temps.deno_exe.clone();
    let (deno_exe_sha256, _size) =
        tauri::async_runtime::spawn_blocking(move || extract_deno_from_zip(&deno_zip_path, &deno_exe_path))
            .await
            .map_err(|e| format!("解壓縮 deno 任務失敗：{e}"))??;
    emit_progress(
        app,
        "extracting",
        "deno",
        1.0,
        Some("已解出 deno.exe。"),
    );

    Ok(StagedDeps {
        yt_dlp_version: yt_version,
        yt_dlp_source_url: yt_exe_url,
        yt_dlp_checksum_url: yt_sums_url,
        yt_dlp_sha256: yt_actual,
        ffmpeg_version: "latest".to_string(),
        ffmpeg_zip_sha256: ff_zip_actual,
        ffmpeg_exe_sha256,
        deno_version,
        deno_source_url: deno_zip_url,
        deno_checksum_url: deno_sums_url,
        deno_zip_sha256: deno_zip_actual,
        deno_exe_sha256,
    })
}

fn now_iso8601() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

fn install_staged(dir: &Path, temps: &InstallTemps, staged: &StagedDeps) -> Result<(), String> {
    fsutil::atomic_replace(&temps.yt_dlp, &dir.join(YTDLP_EXE_NAME))?;
    fsutil::atomic_replace(&temps.ffmpeg_exe, &dir.join(FFMPEG_EXE_NAME))?;
    fsutil::atomic_replace(&temps.deno_exe, &dir.join(DENO_EXE_NAME))?;

    let installed_at = now_iso8601();
    let manifest = json!({
        "schema": 2,
        "installed_at": installed_at,
        "updated_at": installed_at,
        "yt_dlp": {
            "version": staged.yt_dlp_version,
            "path": YTDLP_EXE_NAME,
            "sha256": staged.yt_dlp_sha256,
            "source_url": staged.yt_dlp_source_url,
            "checksum_url": staged.yt_dlp_checksum_url,
            "installed_at": installed_at,
        },
        "ffmpeg": {
            "version": staged.ffmpeg_version,
            "variant": FFMPEG_VARIANT,
            "path": FFMPEG_EXE_NAME,
            "sha256": staged.ffmpeg_exe_sha256,
            "archive_name": FFMPEG_ZIP_NAME,
            "archive_sha256": staged.ffmpeg_zip_sha256,
            "source_url": FFMPEG_ZIP_URL,
            "checksum_url": FFMPEG_SUMS_URL,
            "installed_at": installed_at,
        },
        "deno": {
            "version": staged.deno_version,
            "path": DENO_EXE_NAME,
            "sha256": staged.deno_exe_sha256,
            "archive_name": DENO_ZIP_NAME,
            "archive_sha256": staged.deno_zip_sha256,
            "source_url": staged.deno_source_url,
            "checksum_url": staged.deno_checksum_url,
            "installed_at": installed_at,
        }
    });
    let manifest_bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|e| format!("無法產生音樂元件清單：{e}"))?;
    let manifest_temp = unique_temp(dir, "deps-manifest", ".json.tmp");
    if let Err(e) = fsutil::write_temp_synced(&manifest_temp, &manifest_bytes) {
        let _ = std::fs::remove_file(&manifest_temp);
        return Err(e);
    }
    if let Err(e) = fsutil::atomic_replace(&manifest_temp, &dir.join(MANIFEST_NAME)) {
        let _ = std::fs::remove_file(&manifest_temp);
        return Err(e);
    }
    Ok(())
}

async fn install_impl(app: &AppHandle) -> Result<DepsStatus, String> {
    let dir = bin_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("無法建立音樂元件資料夾（{}）：{e}", dir.display()))?;
    let client = build_http_client()?;
    let temps = InstallTemps::new(&dir);

    let staged = match stage_downloads(app, &client, &temps).await {
        Ok(staged) => staged,
        Err(e) => {
            temps.cleanup();
            return Err(e);
        }
    };

    emit_progress(
        app,
        "verifying",
        "all",
        1.0,
        Some("雜湊校驗通過，正在安裝音樂元件…"),
    );
    if let Err(e) = install_staged(&dir, &temps, &staged) {
        temps.cleanup();
        return Err(e);
    }
    temps.cleanup();
    Ok(read_status_from(&dir))
}

pub async fn install(app: AppHandle) -> Result<DepsStatus, String> {
    let _guard = match INSTALL_LOCK.try_lock() {
        Ok(guard) => guard,
        Err(_) => return Err("音樂元件正在安裝中，請稍候，勿重複點擊。".to_string()),
    };
    match install_impl(&app).await {
        Ok(status) => {
            emit_progress(&app, "done", "all", 1.0, Some("音樂元件已安裝完成。"));
            Ok(status)
        }
        Err(e) => {
            emit_progress(&app, "error", "all", 0.0, Some(&e));
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "musecord-music-deps-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn checksum_parser_matches_exact_file_and_ignores_other_lines() {
        let hash_ab = "ab".repeat(32);
        let hash_cd = "CD".repeat(32);
        let text = format!(
            "# comment\n-----\nnot a hash line\n{hash_cd}  other.zip\n{hash_ab} *yt-dlp.exe\n{hash_cd}  ./{FFMPEG_ZIP_NAME}\n{hash_ab}  yt-dlp.exe.sig\n"
        );
        assert_eq!(
            find_sha256_for_file(&text, "yt-dlp.exe"),
            Some(hash_ab.clone())
        );
        assert_eq!(
            find_sha256_for_file(&text, FFMPEG_ZIP_NAME),
            Some(hash_cd.to_ascii_lowercase())
        );
        assert_eq!(find_sha256_for_file(&text, "missing.exe"), None);
        assert_eq!(find_sha256_for_file("", "yt-dlp.exe"), None);
    }

    #[test]
    fn checksum_comparison_requires_full_length_and_ignores_case() {
        let hash = "0123456789abcdef".repeat(4);
        assert!(checksums_match(&hash, &hash.to_ascii_uppercase()));
        assert!(!checksums_match(&hash, &"0".repeat(64)));
        assert!(!checksums_match(&hash[..63], &hash));
        assert!(!checksums_match(&hash, &hash[..63]));
    }

    #[test]
    fn ffmpeg_entry_path_validation() {
        assert!(is_ffmpeg_entry_path(
            "ffmpeg-master-latest-win64-gpl/bin/ffmpeg.exe"
        ));
        assert!(is_ffmpeg_entry_path(
            "ffmpeg-master-latest-win64-gpl\\bin\\FFMPEG.EXE"
        ));
        assert!(is_ffmpeg_entry_path("./root/bin/ffmpeg.exe"));

        assert!(!is_ffmpeg_entry_path("bin/ffmpeg.exe"));
        assert!(!is_ffmpeg_entry_path(
            "ffmpeg-master-latest-win64-gpl/bin/ffprobe.exe"
        ));
        assert!(!is_ffmpeg_entry_path(
            "ffmpeg-master-latest-win64-gpl/ffmpeg.exe"
        ));
        assert!(!is_ffmpeg_entry_path("../root/bin/ffmpeg.exe"));
        assert!(!is_ffmpeg_entry_path("root/bin/ffmpeg.exe.exe"));
    }

    fn make_test_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            for (name, content) in entries {
                let options = zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Stored);
                writer.start_file(*name, options).unwrap();
                writer.write_all(content).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn zip_extraction_finds_ffmpeg_exe_and_hashes_it() {
        let dir = temp_dir("extract");
        let zip_path = dir.join("ffmpeg.zip");
        let exe_path = dir.join("ffmpeg.exe");
        let zip_bytes = make_test_zip(&[
            ("ffmpeg-master-latest-win64-gpl/README.txt", b"readme"),
            (
                "ffmpeg-master-latest-win64-gpl/bin/ffprobe.exe",
                b"not-ffmpeg",
            ),
            (
                "ffmpeg-master-latest-win64-gpl/bin/ffmpeg.exe",
                b"fake-ffmpeg-binary",
            ),
        ]);
        std::fs::write(&zip_path, zip_bytes).unwrap();

        let (sha, size) = extract_ffmpeg_from_zip(&zip_path, &exe_path).unwrap();
        assert_eq!(std::fs::read(&exe_path).unwrap(), b"fake-ffmpeg-binary");
        assert_eq!(size, b"fake-ffmpeg-binary".len() as u64);
        let expected = hex::encode(Sha256::digest(b"fake-ffmpeg-binary"));
        assert_eq!(sha, expected);

        let missing_zip = dir.join("missing.zip");
        let missing_exe = dir.join("missing.exe");
        std::fs::write(
            &missing_zip,
            make_test_zip(&[("root/bin/ffprobe.exe", b"nope")]),
        )
        .unwrap();
        assert!(extract_ffmpeg_from_zip(&missing_zip, &missing_exe).is_err());
        assert!(!missing_exe.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_reports_missing_then_present_files_and_manifest() {
        let dir = temp_dir("status");
        let status = read_status_from(&dir);
        assert!(!status.yt_dlp && !status.ffmpeg && !status.deno && !status.ready);
        assert!(status.manifest.is_none());

        std::fs::write(dir.join(YTDLP_EXE_NAME), b"x").unwrap();
        std::fs::write(dir.join(FFMPEG_EXE_NAME), b"y").unwrap();
        // Missing deno.exe must still report ready=false.
        let partial = read_status_from(&dir);
        assert!(partial.yt_dlp && partial.ffmpeg && !partial.deno && !partial.ready);

        std::fs::write(dir.join(DENO_EXE_NAME), b"z").unwrap();
        std::fs::write(dir.join(MANIFEST_NAME), br#"{"schema":2}"#).unwrap();
        let status = read_status_from(&dir);
        assert!(status.yt_dlp && status.ffmpeg && status.deno && status.ready);
        assert_eq!(status.manifest, Some(json!({"schema": 2})));
        assert_eq!(status.bin_dir, dir.to_string_lossy());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bin_dir_uses_com_musecord_app_data_dir() {
        let dir = bin_dir();
        let s = dir.to_string_lossy().replace('\\', "/");
        assert!(s.ends_with("/com.musecord.app/bin"), "unexpected bin_dir: {s}");
        assert!(!s.contains("/MuseCord/bin"), "must not use install dir: {s}");
    }

    #[test]
    fn download_url_allowlist_checks_https_and_exact_github_hosts() {
        for ok in [
            YTDLP_EXE_URL,
            YTDLP_SUMS_URL,
            FFMPEG_ZIP_URL,
            FFMPEG_SUMS_URL,
            DENO_ZIP_URL,
            DENO_SUMS_URL,
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            "https://release-assets.githubusercontent.com/github-production-release-asset/456",
        ] {
            let parsed = reqwest::Url::parse(ok).unwrap();
            assert!(is_allowed_download_url(&parsed), "expected allowed: {ok}");
        }
        assert!(FFMPEG_ZIP_URL.contains("BtbN/FFmpeg-Builds"));
        assert!(FFMPEG_ZIP_URL.contains("win64-lgpl"));
        assert!(FFMPEG_SUMS_URL.contains("BtbN/FFmpeg-Builds"));

        for bad in [
            "http://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
            "https://evilgithub.com/file.exe",
            "https://github.com.evil.com/file.exe",
            "https://raw.githubusercontent.com/org/repo/main/file",
            "https://example.com/file.zip",
            "https://github.com:8443/file.exe",
            "https://user:pass@github.com/file.exe",
        ] {
            let parsed = reqwest::Url::parse(bad).unwrap();
            assert!(!is_allowed_download_url(&parsed), "expected rejected: {bad}");
        }
    }

    #[test]
    fn single_file_checksum_parser_supports_named_and_bare_deno_sha256sum() {
        let hash = "ef".repeat(32);
        assert_eq!(
            find_sha256_for_single_file(&format!("{hash}  {DENO_ZIP_NAME}\n"), DENO_ZIP_NAME),
            Some(hash.clone())
        );
        assert_eq!(
            find_sha256_for_single_file(&format!("{}\n", hash.to_ascii_uppercase()), DENO_ZIP_NAME),
            Some(hash.clone())
        );
        assert_eq!(
            find_sha256_for_single_file(&format!("{hash}  other.zip\n"), DENO_ZIP_NAME),
            None
        );
    }

    /// The real denoland/deno `.sha256sum` asset is PowerShell `Get-FileHash | Format-List` output
    /// (CRLF, upper-case digest, CI build path), not the coreutils `<hash>  <name>` format.
    #[test]
    fn single_file_checksum_parser_supports_deno_powershell_get_filehash_format() {
        let real = "\r\nAlgorithm : SHA256\r\nHash      : EFDEB5D780FABA02B4AF2DDDAAAE6B360C188F97F0E43774DF56E0240B7AEADE\r\nPath      : C:\\a\\deno\\deno\\target\\release\\deno-x86_64-pc-windows-msvc.zip\r\n\r\n";
        assert_eq!(
            find_sha256_for_single_file(real, DENO_ZIP_NAME),
            Some("efdeb5d780faba02b4af2dddaaae6b360c188f97f0e43774df56e0240b7aeade".to_string())
        );
        // Different asset name in Path, or a non-SHA256 algorithm, must not match.
        let other = real.replace("deno-x86_64-pc-windows-msvc.zip", "deno-aarch64-apple-darwin.zip");
        assert_eq!(find_sha256_for_single_file(&other, DENO_ZIP_NAME), None);
        let md5 = real.replace("SHA256", "MD5");
        assert_eq!(find_sha256_for_single_file(&md5, DENO_ZIP_NAME), None);
        let bad_hash = real.replace("EFDEB5D7", "ZZZZZZZZ");
        assert_eq!(find_sha256_for_single_file(&bad_hash, DENO_ZIP_NAME), None);
    }

    #[test]
    fn deno_zip_extraction_and_path_validation() {
        assert!(is_deno_entry_path("deno.exe"));
        assert!(is_deno_entry_path("DENO.EXE"));
        assert!(is_deno_entry_path("deno/deno.exe"));
        assert!(!is_deno_entry_path("../deno.exe"));
        assert!(!is_deno_entry_path("a/b/deno.exe"));
        assert!(!is_deno_entry_path("not-deno.exe"));

        let dir = temp_dir("deno-extract");
        let zip_path = dir.join("deno.zip");
        let exe_path = dir.join("deno.exe");
        std::fs::write(&zip_path, make_test_zip(&[("deno.exe", b"fake-deno-binary")])).unwrap();
        let (sha, size) = extract_deno_from_zip(&zip_path, &exe_path).unwrap();
        assert_eq!(std::fs::read(&exe_path).unwrap(), b"fake-deno-binary");
        assert_eq!(size, b"fake-deno-binary".len() as u64);
        assert_eq!(sha, hex::encode(Sha256::digest(b"fake-deno-binary")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extract_release_tag_parses_github_release_urls() {
        let u1 = reqwest::Url::parse("https://github.com/yt-dlp/yt-dlp/releases/tag/2026.02.21").unwrap();
        assert_eq!(extract_release_tag_from_url(&u1).as_deref(), Some("2026.02.21"));
        let u2 = reqwest::Url::parse("https://github.com/denoland/deno/releases/download/v2.2.3/deno.zip").unwrap();
        assert_eq!(extract_release_tag_from_url(&u2).as_deref(), Some("v2.2.3"));
    }

    #[test]
    fn install_staged_atomically_replaces_all_three_and_writes_manifest() {
        let dir = temp_dir("staged");
        let temps = InstallTemps::new(&dir);
        std::fs::write(&temps.yt_dlp, b"yt-bin").unwrap();
        std::fs::write(&temps.ffmpeg_exe, b"ff-bin").unwrap();
        std::fs::write(&temps.deno_exe, b"deno-bin").unwrap();
        let staged = StagedDeps {
            yt_dlp_version: "2026.02.21".to_string(),
            yt_dlp_source_url: YTDLP_EXE_URL.to_string(),
            yt_dlp_checksum_url: YTDLP_SUMS_URL.to_string(),
            yt_dlp_sha256: "11".repeat(32),
            ffmpeg_version: "latest".to_string(),
            ffmpeg_zip_sha256: "22".repeat(32),
            ffmpeg_exe_sha256: "33".repeat(32),
            deno_version: "v2.2.3".to_string(),
            deno_source_url: DENO_ZIP_URL.to_string(),
            deno_checksum_url: DENO_SUMS_URL.to_string(),
            deno_zip_sha256: "44".repeat(32),
            deno_exe_sha256: "55".repeat(32),
        };
        install_staged(&dir, &temps, &staged).unwrap();
        let st = read_status_from(&dir);
        assert!(st.ready && st.yt_dlp && st.ffmpeg && st.deno);
        let manifest = st.manifest.unwrap();
        assert_eq!(manifest["yt_dlp"]["version"], "2026.02.21");
        assert_eq!(manifest["ffmpeg"]["variant"], "win64-lgpl");
        assert_eq!(manifest["ffmpeg"]["source_url"], FFMPEG_ZIP_URL);
        assert_eq!(manifest["deno"]["version"], "v2.2.3");
        assert_eq!(manifest["deno"]["sha256"], "55".repeat(32));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn http_client_builds_with_bundled_rustls_provider() {
        assert!(build_http_client().is_ok());
    }
}
