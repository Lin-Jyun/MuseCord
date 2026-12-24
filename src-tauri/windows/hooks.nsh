; MuseCord NSIS hooks (wired via bundle.windows.nsis.installerHooks).
;
; Tauri's uninstaller removes %LOCALAPPDATA%\com.musecord.app when "delete app data" is checked,
; but it knows nothing about Windows Credential Manager. When the user chose to delete their data
; (and this is not an update), also remove the secrets MuseCord stored there
; (keyring crate, service "MuseCord" → generic credential target "<key>.MuseCord").

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "MuseCord"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "MuseCord"
  ${EndIf}
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:discord_bot_token.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:local_api_token.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:muse_api_key.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:relay_daemon_token.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:relay_muse_token.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:theater_token.MuseCord'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmdkey.exe" /delete:relay_friend_token.MuseCord'
    Pop $0
    Delete "$LOCALAPPDATA\com.musecord.app\privacy-keywords.dpapi"
    RMDir /r "$LOCALAPPDATA\com.musecord.app\bin"
  ${EndIf}
!macroend
