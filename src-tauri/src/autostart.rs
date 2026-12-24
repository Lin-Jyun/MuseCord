//! "Start with Windows": one value under HKCU\...\Run, off unless the user turns it on.
//! The registry is the only source of truth, so Task Manager and the App never disagree.

/// Passed on the registered command line: start in the tray without opening the window.
pub const AUTOSTART_ARG: &str = "--autostart";

#[cfg(windows)]
mod registry {
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS},
        System::Registry::{
            RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
            RRF_RT_REG_BINARY, RRF_RT_REG_SZ,
        },
    };

    const VALUE: &str = "MuseCord";

    /// Registry locations; tests point these at a scratch key.
    pub struct Keys {
        pub run: String,
        /// Where Windows records that the user switched an entry off in Task Manager or Settings.
        pub approved: String,
    }

    impl Default for Keys {
        fn default() -> Self {
            Self {
                run: r"Software\Microsoft\Windows\CurrentVersion\Run".into(),
                approved: r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run".into(),
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    fn check(code: u32, what: &str) -> Result<(), String> {
        match code {
            ERROR_SUCCESS => Ok(()),
            _ => Err(format!("{what}失敗：{}", std::io::Error::from_raw_os_error(code as i32))),
        }
    }

    fn delete(key: &str) -> Result<(), String> {
        // SAFETY: both strings are NUL-terminated and outlive the call.
        let code = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, wide(key).as_ptr(), wide(VALUE).as_ptr()) };
        if code == ERROR_FILE_NOT_FOUND {
            return Ok(());
        }
        check(code, "移除開機自動啟動")
    }

    fn registered(keys: &Keys) -> Result<bool, String> {
        // SAFETY: only asks whether a string value exists; no output buffers are passed.
        let code = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, wide(&keys.run).as_ptr(), wide(VALUE).as_ptr(), RRF_RT_REG_SZ, null_mut(), null_mut(), null_mut())
        };
        if code == ERROR_FILE_NOT_FOUND {
            return Ok(false);
        }
        check(code, "讀取開機自動啟動").map(|()| true)
    }

    /// An odd first byte means the user disabled the entry outside MuseCord.
    fn blocked(keys: &Keys) -> bool {
        let mut data = [0u8; 12];
        let mut len = data.len() as u32;
        // SAFETY: `len` is the size of `data`, which outlives the call.
        let code = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                wide(&keys.approved).as_ptr(),
                wide(VALUE).as_ptr(),
                RRF_RT_REG_BINARY,
                null_mut(),
                data.as_mut_ptr().cast(),
                &mut len,
            )
        };
        (code == ERROR_SUCCESS || code == ERROR_MORE_DATA) && data[0] & 1 == 1
    }

    pub fn is_enabled(keys: &Keys) -> Result<bool, String> {
        Ok(registered(keys)? && !blocked(keys))
    }

    pub fn enable(keys: &Keys, command: &str) -> Result<(), String> {
        let data = wide(command);
        // SAFETY: the byte length matches `data`, including its terminator.
        let code = unsafe {
            RegSetKeyValueW(HKEY_CURRENT_USER, wide(&keys.run).as_ptr(), wide(VALUE).as_ptr(), REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32)
        };
        check(code, "設定開機自動啟動")?;
        delete(&keys.approved)
    }

    pub fn disable(keys: &Keys) -> Result<(), String> {
        delete(&keys.run)?;
        delete(&keys.approved)
    }
}

#[cfg(windows)]
fn command_line(exe: &std::path::Path) -> String {
    format!("\"{}\" {AUTOSTART_ARG}", exe.display())
}

/// True when Windows launched MuseCord at sign-in.
pub fn launched_at_login() -> bool {
    std::env::args().any(|a| a == AUTOSTART_ARG)
}

#[cfg(windows)]
pub fn is_enabled() -> Result<bool, String> {
    registry::is_enabled(&registry::Keys::default())
}

#[cfg(windows)]
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    let keys = registry::Keys::default();
    if enabled {
        let exe = std::env::current_exe().map_err(|e| format!("找不到程式位置: {e}"))?;
        registry::enable(&keys, &command_line(&exe))?;
    } else {
        registry::disable(&keys)?;
    }
    registry::is_enabled(&keys)
}

#[cfg(not(windows))]
pub fn is_enabled() -> Result<bool, String> {
    Ok(false)
}

#[cfg(not(windows))]
pub fn set_enabled(_enabled: bool) -> Result<bool, String> {
    Err("開機自動啟動僅支援 Windows。".to_string())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use windows_sys::Win32::System::Registry::{RegDeleteTreeW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_BINARY};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    #[test]
    fn command_line_quotes_the_path() {
        let cmd = command_line(std::path::Path::new(r"C:\Program Files\MuseCord\musecord.exe"));
        assert_eq!(cmd, r#""C:\Program Files\MuseCord\musecord.exe" --autostart"#);
    }

    #[test]
    fn off_by_default_then_on_off_and_respects_task_manager() {
        let root = format!(r"Software\MuseCordTest-{}", std::process::id());
        let keys = registry::Keys { run: format!(r"{root}\Run"), approved: format!(r"{root}\Approved") };
        assert!(!registry::is_enabled(&keys).unwrap(), "missing key means off");
        registry::disable(&keys).unwrap();

        registry::enable(&keys, "\"x\" --autostart").unwrap();
        assert!(registry::is_enabled(&keys).unwrap());

        // What Task Manager writes when the user disables the entry there.
        let off = [3u8, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8];
        let code = unsafe {
            RegSetKeyValueW(HKEY_CURRENT_USER, wide(&keys.approved).as_ptr(), wide("MuseCord").as_ptr(), REG_BINARY, off.as_ptr().cast(), 12)
        };
        assert_eq!(code, 0);
        assert!(!registry::is_enabled(&keys).unwrap(), "disabled in Task Manager");

        registry::enable(&keys, "\"x\" --autostart").unwrap();
        assert!(registry::is_enabled(&keys).unwrap(), "turning it on again clears that");
        registry::disable(&keys).unwrap();
        assert!(!registry::is_enabled(&keys).unwrap());
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(&root).as_ptr()) };
    }
}
