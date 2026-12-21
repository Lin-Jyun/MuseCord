use crate::sidecar::DaemonManager;
use serde_json::Value;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub const TRAY_ID: &str = "musecord-tray";
const MENU_SHOW: &str = "show";
const MENU_START_BOT: &str = "start_bot";
const MENU_STOP_BOT: &str = "stop_bot";
const MENU_OPEN_LOGS: &str = "open_logs";
const MENU_QUIT: &str = "quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayLight {
    Green,  // ready
    Yellow, // connecting | reconnecting
    Red,    // stopped | fatal | daemon offline
    Purple, // Phase 2: music playing
}

impl TrayLight {
    fn rgb(self) -> (u8, u8, u8) {
        match self {
            Self::Green => (34, 197, 94),   // #22c55e
            Self::Yellow => (234, 179, 8),  // #eab308
            Self::Red => (239, 68, 68),     // #ef4444
            Self::Purple => (168, 85, 247), // #a855f7
        }
    }

    fn label_zh(self) -> &'static str {
        match self {
            Self::Green => "MuseCord — 已連線 (Ready)",
            Self::Yellow => "MuseCord — 連線中 / 重連中",
            Self::Red => "MuseCord — 已停止或發生錯誤",
            Self::Purple => "MuseCord — 播放音樂中",
        }
    }
}

/// Generates a 32x32 anti-aliased colored status dot icon (RGBA) with a dark outer border
/// so it stays crisp on both light and dark Windows taskbars.
pub fn make_dot_icon(light: TrayLight) -> Image<'static> {
    const SIZE: usize = 32;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    let (cr, cg, cb) = light.rgb();
    let center = (SIZE as f32 - 1.0) / 2.0;
    let outer_r = 13.5_f32;
    let ring_r = 11.2_f32;

    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = (y * SIZE + x) * 4;

            if dist <= outer_r {
                let alpha = if dist > outer_r - 1.2 {
                    ((outer_r - dist) / 1.2).clamp(0.0, 1.0)
                } else {
                    1.0
                };

                let (r, g, b) = if dist > ring_r {
                    // Subtle neutral border ring for contrast on any taskbar color
                    (24u8, 24u8, 27u8)
                } else {
                    // Subtle top-left specular highlight
                    let hi = ((1.0 - ((dx + 3.5).hypot(dy + 3.5) / 11.0)).clamp(0.0, 1.0)) * 0.28;
                    let r = (cr as f32 + (255.0 - cr as f32) * hi).round() as u8;
                    let g = (cg as f32 + (255.0 - cg as f32) * hi).round() as u8;
                    let b = (cb as f32 + (255.0 - cb as f32) * hi).round() as u8;
                    (r, g, b)
                };

                rgba[idx] = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
                rgba[idx + 3] = (alpha * 255.0).round() as u8;
            }
        }
    }

    Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, MENU_SHOW, "顯示主視窗", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let start_item = MenuItem::with_id(app, MENU_START_BOT, "啟動 Bot", true, None::<&str>)?;
    let stop_item = MenuItem::with_id(app, MENU_STOP_BOT, "停止 Bot", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let logs_item = MenuItem::with_id(app, MENU_OPEN_LOGS, "開啟日誌資料夾", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "結束 MuseCord", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &sep1,
            &start_item,
            &stop_item,
            &sep2,
            &logs_item,
            &quit_item,
        ],
    )?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(make_dot_icon(TrayLight::Red))
        .tooltip(TrayLight::Red.label_zh())
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id.as_ref();
            match id {
                MENU_SHOW => show_main_window(app),
                MENU_START_BOT => {
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let manager = app_handle.state::<DaemonManager>();
                        if let Err(msg) = manager.call("bot.start", serde_json::json!({})).await {
                            crate::sidecar::emit_shell_notify(
                                &app_handle,
                                "warn",
                                "無法啟動 Bot",
                                &msg,
                            );
                        }
                    });
                }
                MENU_STOP_BOT => {
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let manager = app_handle.state::<DaemonManager>();
                        if let Err(msg) = manager.call("bot.stop", serde_json::json!({})).await {
                            crate::sidecar::emit_shell_notify(
                                &app_handle,
                                "warn",
                                "無法停止 Bot",
                                &msg,
                            );
                        }
                    });
                }
                MENU_OPEN_LOGS => {
                    let _ = crate::open_logs_dir_impl();
                }
                MENU_QUIT => {
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let manager = app_handle.state::<DaemonManager>();
                        manager.graceful_shutdown().await;
                        app_handle.exit(0);
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

pub fn set_tray_light(app: &AppHandle, light: TrayLight, custom_tooltip: Option<&str>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_icon(Some(make_dot_icon(light)));
        let _ = tray.set_tooltip(Some(custom_tooltip.unwrap_or_else(|| light.label_zh())));
    }
}

/// Updates the tray icon according to CONTRACT §4:
/// - `music_status == "playing"` -> Purple (Phase 2)
/// - `bot == "ready"` -> Green
/// - `bot == "connecting" | "reconnecting"` -> Yellow
/// - `bot == "fatal" | "stopped"` or unknown -> Red
pub fn update_tray_from_status(app: &AppHandle, status: &Value) {
    let music = status
        .get("music_status")
        .and_then(Value::as_str)
        .unwrap_or("disabled");
    let bot = status
        .get("bot")
        .and_then(Value::as_str)
        .unwrap_or("stopped");

    let light = if music == "playing" {
        TrayLight::Purple
    } else {
        match bot {
            "ready" => TrayLight::Green,
            "connecting" | "reconnecting" => TrayLight::Yellow,
            _ => TrayLight::Red,
        }
    };

    let tooltip = match bot {
        "ready" => {
            if let Some(name) = status
                .get("bot_user")
                .and_then(|u| u.get("username"))
                .and_then(Value::as_str)
            {
                format!("MuseCord — 已連線 ({name})")
            } else {
                TrayLight::Green.label_zh().to_string()
            }
        }
        "connecting" => "MuseCord — 正在連線至 Discord...".to_string(),
        "reconnecting" => "MuseCord — 重新連線中...".to_string(),
        "fatal" => {
            let msg = status
                .get("fatal")
                .and_then(|f| f.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("發生嚴重錯誤");
            format!("MuseCord — 錯誤：{msg}")
        }
        _ => "MuseCord — Bot 已停止".to_string(),
    };

    set_tray_light(app, light, Some(&tooltip));
}
