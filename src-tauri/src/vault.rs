use keyring::{Entry, Error as KeyringError};
use serde::Serialize;
use std::fmt;

const SERVICE_NAME: &str = "MuseCord";
pub const KEY_DISCORD_BOT_TOKEN: &str = "discord_bot_token";
pub const KEY_LOCAL_API_TOKEN: &str = "local_api_token";
pub const KEY_MUSE_API_KEY: &str = "muse_api_key";
pub const KEY_RELAY_DAEMON_TOKEN: &str = "relay_daemon_token";
pub const KEY_RELAY_MUSE_TOKEN: &str = "relay_muse_token";
pub const KEY_THEATER_TOKEN: &str = "theater_token";
pub const KEY_RELAY_FRIEND_TOKEN: &str = "relay_friend_token";

/// Secrets passed to daemon on `bootstrap`.
/// Note: `relay_muse_token` and `relay_friend_token` are intentionally excluded and never sent to the daemon.
#[derive(Clone, Serialize)]
pub struct Secrets {
    pub discord_bot_token: Option<String>,
    pub local_api_token: String,
    pub muse_api_key: Option<String>,
    pub relay_daemon_token: Option<String>,
    pub theater_token: Option<String>,
    pub privacy_keywords: Vec<String>,
}

impl fmt::Debug for Secrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Secrets")
            .field(
                "discord_bot_token",
                &self.discord_bot_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("local_api_token", &"[REDACTED]")
            .field(
                "muse_api_key",
                &self.muse_api_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "relay_daemon_token",
                &self.relay_daemon_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "theater_token",
                &self.theater_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("privacy_keywords", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultStatus {
    pub has_discord_bot_token: bool,
    pub has_muse_api_key: bool,
    pub has_relay_tokens: bool,
}

fn entry(key: &str) -> Result<Entry, String> {
    Entry::new(SERVICE_NAME, key).map_err(|e| format!("無法建立憑證管理員項目 ({key}): {e}"))
}

fn get_optional(key: &str) -> Result<Option<String>, String> {
    match entry(key)?.get_password() {
        Ok(value) => {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed))
            }
        }
        Err(KeyringError::NoEntry) => Ok(None),
        Err(e) => Err(format!("讀取憑證失敗 ({key}): {e}")),
    }
}

fn set_value(key: &str, value: &str) -> Result<(), String> {
    entry(key)?
        .set_password(value)
        .map_err(|e| format!("寫入憑證失敗 ({key}): {e}"))
}

fn delete_value(key: &str) -> Result<(), String> {
    match entry(key)?.delete_credential() {
        Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
        Err(e) => Err(format!("清除憑證失敗 ({key}): {e}")),
    }
}

fn generate_hex_token_32bytes() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("產生安全隨機金鑰失敗: {e}"))?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Ensures `local_api_token` exists in Windows Credential Manager (generates 32-byte hex on first run).
pub fn ensure_local_api_token() -> Result<String, String> {
    if let Some(existing) = get_optional(KEY_LOCAL_API_TOKEN)? {
        return Ok(existing);
    }
    let token = generate_hex_token_32bytes()?;
    set_value(KEY_LOCAL_API_TOKEN, &token)?;
    Ok(token)
}

/// Ensures `theater_token` (shared with the optional theater Worker) exists; generated on first run.
pub fn ensure_theater_token() -> Result<String, String> {
    if let Some(existing) = get_optional(KEY_THEATER_TOKEN)? {
        return Ok(existing);
    }
    let token = generate_hex_token_32bytes()?;
    set_value(KEY_THEATER_TOKEN, &token)?;
    Ok(token)
}

/// Ensures `relay_friend_token` (a friend's Muse ↔ Worker) exists; generated the first time it is copied.
pub fn ensure_friend_token() -> Result<String, String> {
    if let Some(existing) = get_optional(KEY_RELAY_FRIEND_TOKEN)? {
        return Ok(existing);
    }
    let token = generate_hex_token_32bytes()?;
    set_value(KEY_RELAY_FRIEND_TOKEN, &token)?;
    Ok(token)
}

/// Replaces `relay_friend_token`; the old one stays valid until the Worker secret is updated too.
pub fn rotate_friend_token() -> Result<(), String> {
    set_value(KEY_RELAY_FRIEND_TOKEN, &generate_hex_token_32bytes()?)
}

/// Loads all secrets required for daemon `bootstrap` (`relay_muse_token` is never included).
pub fn load_secrets() -> Result<Secrets, String> {
    let local_api_token = ensure_local_api_token()?;
    let discord_bot_token = get_optional(KEY_DISCORD_BOT_TOKEN)?;
    let muse_api_key = get_optional(KEY_MUSE_API_KEY)?;
    let relay_daemon_token = get_optional(KEY_RELAY_DAEMON_TOKEN)?;
    // Optional feature: a failure here must never block bootstrap.
    let theater_token = ensure_theater_token().ok();
    // A corrupt or unreadable vault must never block bootstrap; fall back to an empty list.
    let privacy_keywords = crate::privacy::load_keywords().unwrap_or_default();
    Ok(Secrets {
        discord_bot_token,
        local_api_token,
        muse_api_key,
        relay_daemon_token,
        theater_token,
        privacy_keywords,
    })
}

/// Returns boolean presence flags only — never exposes secret plaintext to the UI.
pub fn get_status() -> Result<VaultStatus, String> {
    let has_relay_daemon = get_optional(KEY_RELAY_DAEMON_TOKEN)?.is_some();
    let has_relay_muse = get_optional(KEY_RELAY_MUSE_TOKEN)?.is_some();
    Ok(VaultStatus {
        has_discord_bot_token: get_optional(KEY_DISCORD_BOT_TOKEN)?.is_some(),
        has_muse_api_key: get_optional(KEY_MUSE_API_KEY)?.is_some(),
        has_relay_tokens: has_relay_daemon && has_relay_muse,
    })
}

pub fn set_discord_bot_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Discord Bot Token 不可為空白。".to_string());
    }
    set_value(KEY_DISCORD_BOT_TOKEN, trimmed)?;
    Ok(trimmed.to_string())
}

pub fn set_muse_api_key(key: Option<&str>) -> Result<Option<String>, String> {
    match key.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => {
            set_value(KEY_MUSE_API_KEY, value)?;
            Ok(Some(value.to_string()))
        }
        None => {
            delete_value(KEY_MUSE_API_KEY)?;
            Ok(None)
        }
    }
}

/// Generates two independent 32-byte hex tokens for Cloudflare Worker relay (`relay_daemon_token`
/// and `relay_muse_token`). If either already exists, `overwrite` must be `true`.
/// Returns ONLY `relay_daemon_token` for forwarding to the daemon (`relay_muse_token` stays in vault).
pub fn generate_relay_tokens(overwrite: bool) -> Result<String, String> {
    let existing_daemon = get_optional(KEY_RELAY_DAEMON_TOKEN)?.is_some();
    let existing_muse = get_optional(KEY_RELAY_MUSE_TOKEN)?.is_some();
    if (existing_daemon || existing_muse) && !overwrite {
        return Err(
            "中繼金鑰已存在。覆寫會使舊的 Cloudflare Worker 與 Muse 設定失效，請確認後再覆寫。"
                .to_string(),
        );
    }

    let daemon_token = generate_hex_token_32bytes()?;
    let muse_token = generate_hex_token_32bytes()?;
    set_value(KEY_RELAY_DAEMON_TOKEN, &daemon_token)?;
    set_value(KEY_RELAY_MUSE_TOKEN, &muse_token)?;
    Ok(daemon_token)
}

pub fn get_relay_token(which: &str) -> Result<String, String> {
    let key = match which {
        "daemon" => KEY_RELAY_DAEMON_TOKEN,
        "muse" => KEY_RELAY_MUSE_TOKEN,
        _ => return Err(format!("無效的中繼金鑰類型：{which}（僅接受 daemon 或 muse）")),
    };
    get_optional(key)?
        .ok_or_else(|| "尚未產生中繼金鑰，請先在設定頁點擊「產生中繼金鑰」。".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn secrets_debug_never_reveals_privacy_keywords() {
        let secrets = Secrets {
            discord_bot_token: Some("bot-token".to_string()),
            local_api_token: "local-token".to_string(),
            muse_api_key: Some("muse-key".to_string()),
            relay_daemon_token: Some("relay-token".to_string()),
            theater_token: Some("theater-secret".to_string()),
            privacy_keywords: vec!["私密關鍵字".to_string()],
        };
        let debug = format!("{secrets:?}");
        assert!(debug.contains("privacy_keywords: \"[REDACTED]\""));
        for secret in [
            "私密關鍵字",
            "bot-token",
            "local-token",
            "muse-key",
            "relay-token",
            "theater-secret",
        ] {
            assert!(!debug.contains(secret), "Debug leaked a secret");
        }

        let serialized = serde_json::to_value(&secrets).unwrap();
        assert_eq!(serialized["privacy_keywords"], json!(["私密關鍵字"]));
    }
}
