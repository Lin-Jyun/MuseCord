# musecord-daemon（v0.3.0）

零執行期依賴的 Node 24 daemon：內建 `node:sqlite`（WAL）、全域 `WebSocket`、`fetch`。
與 Tauri 殼層的介面見 [`docs/CONTRACT.md`](../../docs/CONTRACT.md)。

| 檔案 | 職責 |
| :--- | :--- |
| `src/main.ts` | 入口：`--data-dir`、stdio NDJSON IPC、優雅關閉（stdin 關閉即退出，不留孤兒行程） |
| `src/daemon.ts` | 協調器：bootstrap / config / bot 生命週期 / 狀態事件 / 訊息處理佇列 |
| `src/gateway.ts` | Discord Gateway v10：jitter heartbeat + ACK 殭屍偵測、IDENTIFY/RESUME、Invalid Session、op 7、Fatal close code |
| `src/filter.ts` | 多伺服器白名單 `allowedGuildIds` + Trusted Sender（Default Deny）；丟棄的訊息不入庫、不送 Muse、不記內容 |
| `src/attachments.ts` | 看圖：挑出 PNG/JPG/WebP/GIF（≤ 10 MB、最多 4 張），只轉交 Discord CDN 的 https 連結，不下載、不存檔 |
| `src/idempotency.ts` | 回覆狀態機 `queued → sending → sent｜failed｜unknown`；write-ahead、per-source 鎖、`unknown` 不自動重送 |
| `src/db.ts` | SQLite schema（v0.3.0 新增 `memories`、`placeholder_message_id`、`blocked_privacy`）、崩潰復原 `sending → unknown` |
| `src/privacy.ts` | 公開頻道 PII / 自訂敏感詞 / 密鑰掃描（NFKC、零寬、空白規避）、隱私提示詞、安全進度標籤 |
| `src/memory.ts` | 受控記憶庫、Owner-only Discord 記憶指令、寫入策略與注入分級、待審核佇列 |
| `src/progress.ts` | Discord 進度佔位／節流 PATCH、App `active_tasks`、隱私硬攔截覆蓋、ack 刪除與逾時錯誤 |
| `src/music.ts` | 音樂引擎子行程的 NDJSON JSON-RPC、Watchdog（5 分鐘 4 次崩潰停止）、Gateway 語音事件橋接 |
| `src/music-commands.ts` | `!play` / `!pause` / `!resume` / `!skip` / `!stop` / `!queue` / `!volume` 及別名 |
| `src/discord-rest.ts` | REST：`nonce` + `enforce_nonce`、`allowed_mentions.parse=[]`、PATCH 編輯／DELETE、429 等待、模糊結果一律 `unknown` |
| `src/muse-http.ts` | `mock` / `http_api`（openai_chat 或 simple）/ `http_web`；附加隱私提示、分級記憶與 `memoryPolicy`；拒絕 redirect |
| `src/api.ts` | `127.0.0.1` API：Bearer（常數時間比較）、Host 白名單、拒絕任何 `Origin`、速率限制、`/music/{action}` |
| `src/logger.ts` | 5MB×5 輪轉、Regex + 已知機密 + 敏感詞精確脫敏（只存記憶體） |

## 指令
```bash
npm install
npm run typecheck
npm test            # daemon + relay 測試（tests/daemon/、tests/relay/）
npm run build       # → dist/daemon.cjs（開發時給 MUSECORD_DAEMON_CMD 用）
npm run build:exe   # → Node SEA，複製到 src-tauri/binaries/musecord-daemon-x86_64-pc-windows-msvc.exe
```

開發時讓 Tauri debug build 使用 bundle：
```powershell
$env:MUSECORD_DAEMON_CMD = "node C:\Users\user\orca\projects\Home\musecord\sidecar\daemon\dist\daemon.cjs"
```

## Muse HTTP 請求格式
- `openai_chat`：`POST {endpoint}` `{ model?, messages:[...system(人設/訪客限制/隱私提示/已核准記憶), {role:"user",content}], user, stream:false }`（附圖時 `content` 改為 `text` + `image_url` 陣列，模型要支援看圖並能讀取網址） → 讀 `choices[0].message.content`（與 `tool_calls`、`memory_proposals`）。
- `simple` / `http_web`：`POST {endpoint}` `{ message: MuseInboundMessage }` → 讀 `text` | `reply` | `content`，可選 `toolCalls`。
- 回 `202`/`204` = 非同步模式：daemon 不自動回覆，等 Muse 之後呼叫 `POST /reply`。
- `http_web` 回 `401/403` 或 `{ "error": "captcha" | "login_required" }` → 停止重試並發系統匣通知。

## v0.3.0 重點
- **隱私硬閘門**：出站回覆先整篇掃描（不分段），命中自訂敏感詞／Email／台灣手機與市話／台灣身分證／API Key、Bearer、Discord Token、信用卡格式時，原文不寫入 SQLite 也不送出；改以佔位訊息或安全提示覆蓋，`reply_records.status = blocked_privacy`。
- **記憶**：`memories` 表只存本機受控條目；`memoryPolicy` 對非 Owner 永遠唯讀且不注入。Owner 可用 `!記憶`、`!記住 [公開] <內容>`、`!忘記 <編號或關鍵字>`、`!記憶 鎖定/解鎖`。App 透過 `memory.*` IPC 管理，雲端治理用 `memory.cloud_action`（`memory_admin` 只走中繼、結果不回 Discord）。
- **進度**：`progress.*` 設定控制 Discord 佔位 PATCH 節流與 App `active_tasks`；`/muse/progress` 可更新安全階段標籤。
- **多伺服器**：`allowed_guild_ids` 最多 20 個；`allowed_guild_id` 保留相容並自動同步；`joined_guilds` 回報名稱、ready、allowed、is_private；Gateway Intents 4737（無特權 intent）。
- **音樂**：`music.*` IPC 與本機 `/music/{action}` 轉送至獨立 `music-engine` 子行程；Discord 指令與 Muse `tool_calls` 皆走同一權限檢查。引擎崩潰只影響 `music_status`，文字 Bot 不受影響。
