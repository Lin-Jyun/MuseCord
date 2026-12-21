use std::{fs::OpenOptions, io::Write, path::Path};

/// Writes `data` to `temp` and flushes it to disk. Callers must only pass a temp path inside
/// the same directory as the eventual target so `atomic_replace` stays atomic.
pub fn write_temp_synced(temp: &Path, data: &[u8]) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(temp)
        .map_err(|e| format!("無法建立暫存檔（{}）：{e}", temp.display()))?;
    file.write_all(data)
        .map_err(|e| format!("寫入暫存檔失敗（{}）：{e}", temp.display()))?;
    file.sync_all()
        .map_err(|e| format!("同步暫存檔失敗（{}）：{e}", temp.display()))?;
    Ok(())
}

/// Replaces `target` with `temp` atomically on the same volume. On Windows this uses
/// `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` so an existing target is
/// replaced without a delete-then-rename gap.
pub fn atomic_replace(temp: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };

        let from: Vec<u16> = temp
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let to: Vec<u16> = target
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(format!(
                "原子替換檔案失敗（{}）：{}",
                target.display(),
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    #[cfg(not(windows))]
    {
        std::fs::rename(temp, target)
            .map_err(|e| format!("原子替換檔案失敗（{}）：{e}", target.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "musecord-fsutil-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn atomic_replace_creates_and_replaces_existing_file() {
        let dir = temp_dir("replace");
        let target = dir.join("target.bin");
        let temp = dir.join("target.tmp");

        write_temp_synced(&temp, b"first").unwrap();
        atomic_replace(&temp, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first");
        assert!(!temp.exists());

        write_temp_synced(&temp, b"second").unwrap();
        atomic_replace(&temp, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"second");
        assert!(!temp.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
