use crate::tray;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::{oneshot, Mutex},
};

/// CONTRACT §3: Maximum NDJSON line size is 1 MiB.
const MAX_LINE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct IpcErrorPayload {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize)]
struct IpcRequest<'a> {
    id: u64,
    method: &'a str,
    params: Value,
}

#[derive(Debug, Deserialize)]
struct NotifyPayload {
    #[serde(default)]
    #[allow(dead_code)]
    level: String,
    title: String,
    body: String,
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

pub struct IpcClient {
    stdin: Mutex<ChildStdin>,
    pending: PendingMap,
    next_id: AtomicU64,
}

impl IpcClient {
    pub fn new(
        stdin: ChildStdin,
        stdout: ChildStdout,
        app: AppHandle,
        latest_status: Arc<Mutex<Option<Value>>>,
    ) -> Arc<Self> {
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let client = Arc::new(Self {
            stdin: Mutex::new(stdin),
            pending: Arc::clone(&pending),
            next_id: AtomicU64::new(1),
        });

        tauri::async_runtime::spawn(read_loop(stdout, pending, app, latest_status));
        client
    }

    pub async fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let req = IpcRequest { id, method, params };
        let mut line = serde_json::to_string(&req)
            .map_err(|e| format!("序列化 IPC 請求失敗: {e}"))?;
        if line.len() + 1 > MAX_LINE_BYTES {
            return Err("IPC 請求超過 1 MiB 上限。".to_string());
        }
        line.push('\n');

        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().await;
            map.insert(id, tx);
        }

        let write_res = {
            let mut stdin = self.stdin.lock().await;
            match stdin.write_all(line.as_bytes()).await {
                Ok(()) => stdin.flush().await,
                Err(e) => Err(e),
            }
        };

        if let Err(e) = write_res {
            let mut map = self.pending.lock().await;
            map.remove(&id);
            return Err(format!("傳送指令至背景服務失敗: {e}"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("背景服務在回應前中斷連線。".to_string()),
            Err(_) => {
                let mut map = self.pending.lock().await;
                map.remove(&id);
                Err(format!("等待背景服務回應「{method}」逾時。"))
            }
        }
    }
}

enum BoundedLine {
    Eof,
    Line(String),
    TooLong,
}

async fn read_bounded_line(reader: &mut BufReader<ChildStdout>) -> std::io::Result<BoundedLine> {
    let mut buf = Vec::new();
    let mut overflowed = false;

    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() && !overflowed {
                return Ok(BoundedLine::Eof);
            }
            break;
        }

        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if !overflowed && buf.len() + pos <= MAX_LINE_BYTES {
                buf.extend_from_slice(&available[..pos]);
            } else {
                overflowed = true;
            }
            reader.consume(pos + 1);
            break;
        } else {
            let len = available.len();
            if !overflowed && buf.len() + len <= MAX_LINE_BYTES {
                buf.extend_from_slice(available);
            } else {
                overflowed = true;
                buf.clear();
            }
            reader.consume(len);
        }
    }

    if overflowed {
        return Ok(BoundedLine::TooLong);
    }

    if buf.last() == Some(&b'\r') {
        buf.pop();
    }

    match String::from_utf8(buf) {
        Ok(s) => Ok(BoundedLine::Line(s)),
        Err(_) => Ok(BoundedLine::TooLong),
    }
}

async fn read_loop(
    stdout: ChildStdout,
    pending: PendingMap,
    app: AppHandle,
    latest_status: Arc<Mutex<Option<Value>>>,
) {
    let mut reader = BufReader::new(stdout);
    loop {
        match read_bounded_line(&mut reader).await {
            Ok(BoundedLine::Eof) => break,
            Ok(BoundedLine::TooLong) => continue,
            Ok(BoundedLine::Line(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                // Response frame (has numeric id)
                if let Some(id) = value.get("id").and_then(Value::as_u64) {
                    let tx = {
                        let mut map = pending.lock().await;
                        map.remove(&id)
                    };
                    if let Some(tx) = tx {
                        if let Some(err_val) = value.get("error") {
                            let msg = match serde_json::from_value::<IpcErrorPayload>(
                                err_val.clone(),
                            ) {
                                Ok(e) => format!("[{}] {}", e.code, e.message),
                                Err(_) => format!("背景服務回傳錯誤: {err_val}"),
                            };
                            let _ = tx.send(Err(msg));
                        } else {
                            let result = value.get("result").cloned().unwrap_or_else(|| json!({}));
                            let _ = tx.send(Ok(result));
                        }
                    }
                    continue;
                }

                // Event frame (no id, has event name)
                if let Some(event_name) = value.get("event").and_then(Value::as_str) {
                    let data = value.get("data").cloned().unwrap_or_else(|| json!({}));
                    match event_name {
                        "status" => {
                            {
                                let mut slot = latest_status.lock().await;
                                *slot = Some(data.clone());
                            }
                            tray::update_tray_from_status(&app, &data);
                            let _ = app.emit("daemon://status", data);
                        }
                        "notify" => {
                            let _ = app.emit("daemon://notify", &data);
                            if let Ok(payload) = serde_json::from_value::<NotifyPayload>(data) {
                                let _ = app
                                    .notification()
                                    .builder()
                                    .title(payload.title)
                                    .body(payload.body)
                                    .show();
                            }
                        }
                        "memory_admin_result" => {
                            let _ = app.emit("daemon://memory_admin_result", data);
                        }
                        "music_state" => {
                            let _ = app.emit("daemon://music_state", data);
                        }
                        _ => {}
                    }
                }
            }
            Err(_) => break,
        }
    }

    // Fail any in-flight requests when stdout closes
    let mut map = pending.lock().await;
    for (_, tx) in map.drain() {
        let _ = tx.send(Err("背景服務已關閉或中斷連線。".to_string()));
    }
}
