use crate::fsutil;
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use zeroize::Zeroizing;

pub const MAX_KEYWORDS: usize = 200;
pub const MIN_KEYWORD_CHARS: usize = 2;
pub const MAX_KEYWORD_CHARS: usize = 100;
const VAULT_FILENAME: &str = "privacy-keywords.dpapi";

static WRITE_LOCK: Mutex<()> = Mutex::new(());

pub fn vault_path() -> PathBuf {
    crate::sidecar::data_dir().join(VAULT_FILENAME)
}

/// Trims keywords, rejects empty/too short/too long entries and duplicates, and enforces the
/// 200-entry limit. Error messages never echo keyword contents.
pub fn validate_keywords(keywords: &[String]) -> Result<Vec<String>, String> {
    if keywords.len() > MAX_KEYWORDS {
        return Err(format!("敏感詞最多 {MAX_KEYWORDS} 筆。"));
    }

    let mut normalized = Vec::with_capacity(keywords.len());
    let mut seen = HashSet::new();
    for (index, raw) in keywords.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(format!("第 {} 個敏感詞不可為空白。", index + 1));
        }
        let chars = trimmed.chars().count();
        if chars < MIN_KEYWORD_CHARS {
            return Err(format!(
                "第 {} 個敏感詞至少需 {MIN_KEYWORD_CHARS} 個字元。",
                index + 1
            ));
        }
        if chars > MAX_KEYWORD_CHARS {
            return Err(format!(
                "第 {} 個敏感詞不可超過 {MAX_KEYWORD_CHARS} 個字元。",
                index + 1
            ));
        }
        if !seen.insert(trimmed.to_string()) {
            return Err(format!("敏感詞清單中有重複項目（第 {} 筆）。", index + 1));
        }
        normalized.push(trimmed.to_string());
    }
    Ok(normalized)
}

fn serialize_keywords(keywords: &[String]) -> Result<Zeroizing<Vec<u8>>, String> {
    serde_json::to_vec(keywords)
        .map(Zeroizing::new)
        .map_err(|_| "無法序列化敏感詞清單。".to_string())
}

fn deserialize_keywords(plaintext: &[u8]) -> Result<Vec<String>, String> {
    let list: Vec<String> = serde_json::from_slice(plaintext)
        .map_err(|_| "敏感詞金庫內容格式無效或已損毀。".to_string())?;
    validate_keywords(&list).map_err(|e| format!("敏感詞金庫內容無效：{e}"))
}

#[cfg(windows)]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input_len =
        u32::try_from(plaintext.len()).map_err(|_| "敏感詞清單過大，無法加密。".to_string())?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: input_len,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(format!(
            "Windows DPAPI 加密敏感詞金庫失敗（{}）。",
            std::io::Error::last_os_error()
        ));
    }

    let result = if output.pbData.is_null() || output.cbData == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
    };
    if !output.pbData.is_null() {
        unsafe {
            LocalFree(output.pbData as *mut core::ffi::c_void);
        }
    }
    if result.is_empty() {
        return Err("Windows DPAPI 加密結果為空。".to_string());
    }
    Ok(result)
}

#[cfg(windows)]
fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input_len =
        u32::try_from(ciphertext.len()).map_err(|_| "敏感詞金庫檔案過大。".to_string())?;
    let input = CRYPT_INTEGER_BLOB {
        cbData: input_len,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(format!(
            "Windows DPAPI 解密敏感詞金庫失敗（{}）。",
            std::io::Error::last_os_error()
        ));
    }

    let result = if output.pbData.is_null() || output.cbData == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
    };
    if !output.pbData.is_null() {
        unsafe {
            LocalFree(output.pbData as *mut core::ffi::c_void);
        }
    }
    Ok(result)
}

#[cfg(not(windows))]
fn dpapi_protect(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
    Err("敏感詞金庫加密僅支援 Windows DPAPI（目前非 Windows 平台）。".to_string())
}

#[cfg(not(windows))]
fn dpapi_unprotect(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
    Err("敏感詞金庫解密僅支援 Windows DPAPI（目前非 Windows 平台）。".to_string())
}

fn load_keywords_from(path: &Path) -> Result<Vec<String>, String> {
    let ciphertext = match fs::read(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("無法讀取敏感詞金庫：{e}")),
    };
    if ciphertext.is_empty() {
        return Err("敏感詞金庫檔案為空或已損毀。".to_string());
    }
    let plaintext = Zeroizing::new(dpapi_unprotect(&ciphertext).map_err(|_| {
        "無法解密敏感詞金庫（可能已損毀，或不是由目前 Windows 使用者建立）。".to_string()
    })?);
    deserialize_keywords(&plaintext)
}

fn save_keywords_to(path: &Path, keywords: &[String]) -> Result<Vec<String>, String> {
    let normalized = validate_keywords(keywords)?;
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let parent = path
        .parent()
        .ok_or_else(|| "敏感詞金庫路徑無效。".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("無法建立敏感詞金庫資料夾：{e}"))?;

    let plaintext = serialize_keywords(&normalized)?;
    let ciphertext = Zeroizing::new(dpapi_protect(&plaintext)?);

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(VAULT_FILENAME);
    let temp = path.with_file_name(format!(".{file_name}.tmp"));

    if let Err(e) = fsutil::write_temp_synced(&temp, &ciphertext) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    if let Err(e) = fsutil::atomic_replace(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    Ok(normalized)
}

/// Loads and decrypts the DPAPI-protected keyword list. A missing vault means an empty list;
/// a corrupt vault returns a clear Chinese error without exposing file contents.
pub fn load_keywords() -> Result<Vec<String>, String> {
    load_keywords_from(&vault_path())
}

/// Validates, DPAPI-encrypts and atomically persists the keyword list, returning trimmed values.
pub fn save_keywords(keywords: &[String]) -> Result<Vec<String>, String> {
    save_keywords_to(&vault_path(), keywords)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn validates_trims_and_rejects_duplicates_or_bad_lengths() {
        let normalized =
            validate_keywords(&["  我的秘密  ".to_string(), "Another Secret".to_string()]).unwrap();
        assert_eq!(normalized, vec!["我的秘密", "Another Secret"]);

        assert!(validate_keywords(&["  ".to_string()]).is_err());
        assert!(validate_keywords(&["a".to_string()]).is_err());
        assert!(validate_keywords(&["x".repeat(100)]).is_ok());
        assert!(validate_keywords(&["x".repeat(101)]).is_err());

        let dup_err = validate_keywords(&["秘密".to_string(), " 秘密 ".to_string()]).unwrap_err();
        assert!(dup_err.contains("重複"));
        assert!(!dup_err.contains("秘密"));

        let over_limit: Vec<String> = (0..=MAX_KEYWORDS).map(|i| format!("word{i}")).collect();
        assert!(validate_keywords(&over_limit).is_err());
        let at_limit: Vec<String> = (0..MAX_KEYWORDS).map(|i| format!("word{i}")).collect();
        assert_eq!(validate_keywords(&at_limit).unwrap().len(), MAX_KEYWORDS);
    }

    #[cfg(windows)]
    fn temp_vault(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "musecord-privacy-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir.join(VAULT_FILENAME)
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_atomic_overwrite() {
        let path = temp_vault("roundtrip");
        // Missing file means an empty list.
        assert!(load_keywords_from(&path).unwrap().is_empty());

        let saved =
            save_keywords_to(&path, &["  我的秘密 ".to_string(), "Second".to_string()]).unwrap();
        assert_eq!(saved, vec!["我的秘密", "Second"]);
        let raw = fs::read(&path).unwrap();
        assert!(!raw
            .windows("我的秘密".len())
            .any(|w| w == "我的秘密".as_bytes()));
        assert_eq!(load_keywords_from(&path).unwrap(), saved);

        let cleared = save_keywords_to(&path, &[]).unwrap();
        assert!(cleared.is_empty());
        assert!(load_keywords_from(&path).unwrap().is_empty());
        assert!(!path
            .with_file_name(format!(".{VAULT_FILENAME}.tmp"))
            .exists());

        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn corrupt_or_empty_vault_returns_error() {
        let path = temp_vault("corrupt");
        fs::write(&path, b"not-a-dpapi-blob").unwrap();
        let err = load_keywords_from(&path).unwrap_err();
        assert!(err.contains("無法解密") || err.contains("損毀"));

        fs::write(&path, b"").unwrap();
        assert!(load_keywords_from(&path).unwrap_err().contains("損毀"));
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn invalid_keywords_are_rejected_before_touching_vault() {
        let path = temp_vault("invalid");
        assert!(save_keywords_to(&path, &["x".to_string()]).is_err());
        assert!(!path.exists());
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }
}
