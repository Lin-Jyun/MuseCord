use url::Url;

const ALLOWED_PERMISSIONS: [&str; 2] = ["68608", "3214336"];

/// Validates a Discord OAuth2 bot invite URL and returns its canonical string form.
/// Only `https://discord.com/oauth2/authorize` with exactly the four expected query parameters
/// is accepted: `client_id` (digits only), `permissions` (68608 or 3214336), `integration_type=0`
/// and `scope=bot`.
pub fn validate_invite_url(raw: &str) -> Result<String, String> {
    let candidate = raw.trim();
    if candidate.is_empty() {
        return Err("邀請連結不可為空白。".to_string());
    }
    if candidate
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("邀請連結格式無效。".to_string());
    }

    let url = Url::parse(candidate).map_err(|_| "邀請連結格式無效。".to_string())?;
    if url.scheme() != "https" {
        return Err("邀請連結必須使用 https://。".to_string());
    }
    if url.host_str() != Some("discord.com") {
        return Err("邀請連結網域必須是 discord.com。".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("邀請連結不可包含帳號或密碼資訊。".to_string());
    }
    if url.port().is_some() {
        return Err("邀請連結不可指定連接埠。".to_string());
    }
    if url.path() != "/oauth2/authorize" {
        return Err("邀請連結路徑必須是 /oauth2/authorize。".to_string());
    }
    if url.fragment().is_some() {
        return Err("邀請連結不可包含片段資訊。".to_string());
    }

    let mut client_id: Option<String> = None;
    let mut permissions: Option<String> = None;
    let mut integration_type: Option<String> = None;
    let mut scope: Option<String> = None;

    for (key, value) in url.query_pairs() {
        let slot = match key.as_ref() {
            "client_id" => &mut client_id,
            "permissions" => &mut permissions,
            "integration_type" => &mut integration_type,
            "scope" => &mut scope,
            _ => return Err(format!("邀請連結包含未允許的參數：{key}。")),
        };
        if slot.is_some() {
            return Err(format!("邀請連結參數重複：{key}。"));
        }
        *slot = Some(value.into_owned());
    }

    let client_id = client_id.ok_or_else(|| "邀請連結缺少 client_id。".to_string())?;
    if client_id.is_empty() || !client_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("client_id 必須是純數字。".to_string());
    }

    let permissions = permissions.ok_or_else(|| "邀請連結缺少 permissions。".to_string())?;
    if !ALLOWED_PERMISSIONS.contains(&permissions.as_str()) {
        return Err("permissions 僅允許 68608 或 3214336。".to_string());
    }

    let integration_type =
        integration_type.ok_or_else(|| "邀請連結缺少 integration_type。".to_string())?;
    if integration_type != "0" {
        return Err("integration_type 必須是 0。".to_string());
    }

    let scope = scope.ok_or_else(|| "邀請連結缺少 scope。".to_string())?;
    if scope != "bot" {
        return Err("scope 必須是 bot。".to_string());
    }

    Ok(url.to_string())
}

/// Opens a validated Discord invite URL in the default browser without invoking a shell.
pub fn open_invite_url(raw: &str) -> Result<(), String> {
    let url = validate_invite_url(raw)?;

    #[cfg(windows)]
    {
        let rundll32 = std::env::var_os("SystemRoot")
            .filter(|v| !v.is_empty())
            .map(|root| {
                std::path::PathBuf::from(root)
                    .join("System32")
                    .join("rundll32.exe")
            })
            .filter(|p| p.is_file())
            .unwrap_or_else(|| std::path::PathBuf::from("rundll32.exe"));
        std::process::Command::new(rundll32)
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("無法在預設瀏覽器開啟邀請連結：{e}"))?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        let _ = url;
        Err("僅支援在 Windows 上開啟邀請連結。".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_both_permission_sets_with_any_parameter_order() {
        let text = "https://discord.com/oauth2/authorize?client_id=123456789012345678&permissions=68608&integration_type=0&scope=bot";
        assert_eq!(validate_invite_url(text).unwrap(), text);

        let voice = "https://discord.com/oauth2/authorize?scope=bot&integration_type=0&permissions=3214336&client_id=987654321";
        assert_eq!(validate_invite_url(voice).unwrap(), voice);

        let padded = format!("  {text}\n");
        assert_eq!(validate_invite_url(&padded).unwrap(), text);
    }

    #[test]
    fn rejects_untrusted_or_malformed_urls() {
        let bad = [
            "",
            "http://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://evil.example/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com.evil.example/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://user:pass@discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com:8443/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com/oauth2/authorize/extra?client_id=123&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=abc123&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=&permissions=68608&integration_type=0&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=8&integration_type=0&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=1&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot+applications.commands",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot&scope=bot",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot&redirect_uri=https%3A%2F%2Fevil.example",
            "https://discord.com/oauth2/authorize?client_id=123&permissions=68608&integration_type=0&scope=bot#frag",
            "not a url",
        ];
        for url in bad {
            assert!(validate_invite_url(url).is_err(), "should reject: {url}");
        }
    }
}
