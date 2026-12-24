# musecord-relay（Cloudflare Worker）

MuseCord（你的電腦）與 Muse（雲端代理）之間的中繼。雙方都只**主動連出**到這個 Worker，電腦不開任何對外埠。
狀態存在一個 SQLite Durable Object（免費方案可用）。

## 端點

所有請求都要 `Authorization: Bearer <token>`，daemon 端用 `DAEMON_TOKEN`，Muse 端用 `MUSE_TOKEN`，朋友的 Muse 用選填的 `FRIEND_TOKEN`（三把必須不同）。回應一律 `Cache-Control: no-store`。

| 端點 | 誰用 | Body / Query | 回應 |
| :--- | :--- | :--- | :--- |
| `POST /daemon/inbox` | MuseCord | `{ messages: MuseInboundMessage[] }`（1–50 則，每則 ≤ 32KB） | `{ accepted: string[], duplicates: string[], rejected: string[] }` |
| `GET /daemon/outbox?limit=20` | MuseCord | — | `{ items: OutboxItem[] }`（見下方形狀） |
| `POST /daemon/outbox/ack` | MuseCord | `{ ids: number[] }` | `{ acked }` |
| `GET /daemon/file?id=<file_id>` | MuseCord | — | 檔案本體（`application/octet-stream`，附 `Content-Length`）；不存在或已刪除 `404` |
| `POST /daemon/files/done` | MuseCord | `{ source_message_id }`（傳送結束，不論結果） | `{ ok, deleted }`；刪除這則訊息的所有檔案，可重複呼叫 |
| `GET /daemon/health` | MuseCord | — | `{ ok, protocol_version: 3, features: string[], inbox_pending, inbox_claimed, admin_pending, outbox, muse_last_seen_at, friend_last_seen_at, friend_token_set }`（v0.3.0 daemon 用 `protocol_version` 偵測舊 Worker） |
| `POST /daemon/admin` | MuseCord | `{ request_id: "adm_<uuid>", action: "list"\|"forget"\|"sync_policy", target?: string (forget 必填, ≤500), policy?: object }` | `{ ok, request_id, duplicate }`；**獨立的 `admin_queue`，不進聊天 inbox** |
| `POST /muse/claim` | Muse | `{ max?: 1–10 (5), lease_seconds?: 15–600 (120) }` | `{ messages: [MuseInboundMessage & { claim: { attempt, lease_until } }] }`；每則自動寫入 `progress`（`stage: "claimed"`） |
| `POST /muse/reply` | Muse | `{ source_message_id, content?, tool_calls?: Array<{ name, args }>, memory_proposals?: Array<{ content, scope_hint? }>, files?: file_id[] }` | `{ ok }`；**同一則只接受第一次，之後 409** |
| `POST /muse/files?id=<messageId>&name=<檔名>` | Muse | 檔案原始內容；檔名要 percent-encode | `{ ok, file_id, size }`；規則見下方「傳送檔案」 |
| `POST /muse/typing` | Muse | `{ source_message_id }` | `{ ok }` |
| `POST /muse/progress` | Muse | `{ source_message_id, stage: "thinking"\|"searching"\|"drafting"\|"making_file", label?: string }` | `{ ok }`；同來源只保留最新一筆未拉取 `progress`；已 `done`／`expired` 靜默回 `{ ok }`。`making_file` 另回 `lease_until`，錯誤碼與上傳檔案相同 |
| `POST /muse/admin/claim` | Muse | `{ max?: 1–10 (5) }` | `{ tasks: [{ kind: "memory_admin", request_id, action, target?, policy, claim }] }`；租約 120 秒、最多 3 次，10 分鐘未領取自動回報 `not_supported` |
| `POST /muse/admin/result` | Muse | `{ request_id, ok: boolean, detail?: string (≤4000), data?: unknown }` | `{ ok }`；只接受 `admin_queue` 中的任務，完成後標記 `done` 且永不送往 Discord |
| `GET /muse/image?id=<messageId>&n=<0–3>` | Muse | — | 圖片本體；規則見下方「看圖」 |
| `POST /muse/ack` | Muse | `{ source_message_id }`（決定不回覆） | `{ ok }`；寫入一筆 `ack` outbox；若該訊息已有回覆紀錄則不再寫 `ack` |
| `GET /muse/health` | Muse | — | 同 daemon health，但沒有 `friend_token_set`，另有 `wake_path` |
| `GET /muse/wake/<key>` | Muse 的 hook 腳本 | 不需要金鑰；完整路徑由 `/muse/health` 的 `wake_path` 提供 | 沒有事情 `204`；有訊息或管理任務在等 `{ signal }`，不含任何內容。沒被領取時每 5 分鐘換一次 `signal`（最多 5 次），租約到期重新排隊時也會換 |
| `POST /friend/claim` | 朋友的 Muse | `{ max?: 1–5 (1), lease_seconds?: 15–600 (120) }` | `{ messages: [{ messageId, authorDisplayName, content, claim: { lease_until } }] }` |
| `POST /friend/reply` | 朋友的 Muse | `{ source_message_id, content }`（≤ 20000 字，只收文字） | `{ ok }`；已有人回覆 `409`，逾時 `410` |
| `POST /friend/ack` | 朋友的 Muse | `{ source_message_id }`（不代答） | `{ ok }`；原本的 Muse 仍可回覆 |
| `GET /friend/health` | 朋友的 Muse | — | `{ ok, wake_path }` |
| `GET /friend/wake/<key>` | 朋友的 Muse 的 hook 腳本 | 不需要金鑰；完整路徑由 `/friend/health` 的 `wake_path` 提供 | 沒有訊息 `204`；有訊息 `{ signal }`，不含任何內容 |

`MuseInboundMessage` 欄位：`messageId, channelId, guildId, authorId, authorDisplayName, isDM, trustScope ("owner"|"friend"|"public"), conversationKey, content, timestamp, persona ({ id, name, emoji, prompt } | null)`；v0.3.0 另可帶 `visibility`、`privacyContext`、`memoryPolicy`；附圖時另帶 `attachments`（`[{ id, filename, contentType, size, width, height, url }]`，最多 4 張，只有 Discord CDN 連結、不含圖片本體）；`/muse/claim` 會拿掉 `url`，改給 `imagePath`。`/daemon/inbox` 會以 400 拒絕 `kind: "memory_admin"`（管理任務只走 `/daemon/admin`，舊 watcher 的 `/muse/claim` 永遠看不到）。

### 朋友的 Muse 代答（`/friend/*`，選填）

MuseCord 在訊息附上 `fallback: { wait_seconds: 60–480, daily_limit: 1–100 }` 時，原本的 Muse 沒回覆就開放給朋友的 Muse 領取。沒有這個欄位就絕不轉交。設定步驟見 [docs/friend-muse-setup.md](../docs/friend-muse-setup.md)。

- **轉交什麼**：只有 `messageId`、`authorDisplayName`、`content`。Owner 以外的訊息即使帶了 `fallback` 也不轉交（`collab` 可以，由 MuseCord 的開關決定）；附圖的訊息一律不轉交。
- **何時轉交**：送達後 `wait_seconds`。原本的 Muse 回報 `searching`／`drafting`（或第一次領取時的 `thinking`）會重新計時，最多到送達後 8 分鐘；它用完 5 次領取則立即轉交。原本的 Muse 超過 5 分鐘沒有連線（例如雲端休眠）、這則不在租約內、也沒有回報過上述進度時，不等 `wait_seconds`，直接轉交；協作時則直接送出朋友的答案。
- **只有一個回覆**：先到的算數，另一方得到 `409`，轉交內容立即清除。
- **逾時**：朋友領取後 10 分鐘沒回覆就作廢；雙方都不會再處理時才送出 `expired`。
- **每日上限**：以 24 小時內領取的訊息數計算，訊息編號保留 2 天，內容最多 24 小時。
- **協作**：訊息帶 `collab: { wait_seconds, daily_limit }` 時，先保留給朋友的 Muse（`progress` 的 `stage` 為 `consulting`）。朋友回覆後，把問題和答案合成一則交給原本的 Muse，並降為 `trustScope: "friend"`、不帶記憶，因為內容含外部文字。朋友離線（2 分鐘沒來）、額滿、略過、`wait_seconds` 內沒領取或領取後 5 分鐘沒回覆，就以原訊息交給原本的 Muse；原本的 Muse 之後沒回覆，則直接送出朋友的答案。
- **停用**：`npx wrangler secret delete FRIEND_TOKEN` 後，`/friend/*` 一律回 `401`。

### 看圖（`GET /muse/image`）

Muse 只需要連到這個 Worker，圖片由 Worker 當場向 Discord 抓取並轉交，不儲存。

- **看不到原始連結**：Discord 簽章連結只留在 Worker，不會出現在 `claim` 回應或錯誤訊息裡。
- **不能指定網址**：呼叫者只能給訊息編號和第幾張；Worker 只抓 MuseCord 附在該訊息上的 Discord 附件（https、固定主機、`/attachments/` 路徑），不跟隨重新導向，也不轉送任何 header。
- **有時效**：只有該訊息已領取、租約有效時可用（否則 `409`）；回覆或 ack 後立即失效（`410`）。
- **檢查內容**：以檔案開頭的位元組判斷是否為 PNG／JPG／GIF／WebP（否則 `415`），上限 10 MB（`413`）。
- **限量**：同一張最多 5 次，全部合計每 10 分鐘 60 次（`429`）。
- 抓不到圖一律回 `502`，不附原因細節。

### 傳送檔案（`/muse/files`、`/daemon/file`）

MuseCord 在訊息附上 `fileDelivery: { max_files, max_total_bytes, extensions: null, work_minutes }` 時，Muse 可以上傳檔案，再用 `/muse/reply` 的 `files` 指定要送的檔案和順序。沒有這個欄位（或格式錯誤、訊息帶 `collab`）就一律 `403`。

- **製作時間**：第一次回報 `making_file` 或上傳檔案時開始計時，同時取消朋友的 Muse 代答。每次都把租約延長到 10 分鐘後，但不超過 `work_minutes`（5–30 分鐘）；超過就作廢並送出 `expired`，不再重新排隊。租約提早到期則照常重新排隊，並刪除先前上傳的檔案，計時不重來。
- **限制**：一次回覆最多 5 個檔案、合計 20 MiB（20,971,520 bytes），超過 `413`；空檔案 `400`；中繼暫存合計上限 200 MB，超過 `507`。接收途中就會檢查，`Content-Length` 超過上限則不讀取內容。
- **何時能上傳**：已領取、租約有效時可用（否則 `409`）；已處理或逾時 `410`。
- **同名取代**：同一則訊息再次上傳同名檔案（不分大小寫）會取代前一個，逾時後可以放心重傳；較早開始的上傳若較晚完成，會得到 `409`。傳到一半中斷的內容立即清除，不影響舊檔。
- **檔名**：去掉路徑、控制字元、文字方向控制字元和看不見的字元，最多 100 字並保留副檔名；空白時用 `file`。
- **回覆**：有 `files` 時 `content` 可省略，最多 1800 字（超過 `413`），不能同時帶 `tool_calls`。已上傳檔案卻沒有 `files`、`file_id` 重複或不屬於這則訊息，都回 `400` 且不寫入任何東西，修正後可以再送。租約過期、上傳的檔案已刪除時回 `409`，訊息留在佇列等重新領取；這時明確帶 `files: []` 的文字回覆仍會接受。`files: []` 代表放棄檔案，`content` 必填。
- **刪除**：MuseCord 呼叫 `/daemon/files/done`、回覆未列入、ack 或作廢時立即刪除，最長保留 24 小時；沒傳完的內容最多 15 分鐘。到期清理在有請求進來時才執行，沒有任何連線時會留到下一次請求。Cloudflare 另外保留 30 天的時間點復原資料，只有這個 Cloudflare 帳號的擁有者能還原，刪除的訊息和檔案在這段期間仍可能復原。
- **串流**：Worker 只驗證金鑰，內容以串流交給 Durable Object，切成 1 MB 區塊並計算 SHA-256，不在 Worker 內整份讀取。

### 回覆 `tool_calls`（v0.3.0，選填）

`POST /muse/reply` 可帶 `tool_calls`（最多 10 個）：
```json
{
  "source_message_id": "800000000000000001",
  "content": "幫你點歌囉",
  "tool_calls": [
    { "name": "music.play", "args": { "query": "周杰倫 晴天" } },
    { "name": "music.volume", "args": { "volume": 60 } }
  ]
}
```
- `name` 只允許：`music.play`、`music.pause`、`music.resume`、`music.skip`、`music.stop`、`music.volume`。
- `args` 必須是 JSON-serializable 的 plain object；整包 `tool_calls` 必須是陣列且 ≤ 10 項，格式錯誤一律 `400`。
- `content` ≤ 20000 字；只有當 `tool_calls` 非空時，`content` 才可為空或省略（否則 `400`，維持舊版必填行為）。

### Outbox item 形狀（`GET /daemon/outbox`）

| `type` | 欄位 | 說明 |
| :--- | :--- | :--- |
| `reply` | `{ id, type, source_message_id, content, tool_calls?, memory_proposals?, via?, files? }` | `content` 為回覆文字；有工具呼叫時附 `tool_calls`，有記憶提議時附 `memory_proposals`（daemon 只在該訊息 `allowWrite` 時收錄），朋友的 Muse 有參與時附 `via`：`friend`（代答）、`collab`（整合兩邊答案）、`solo`（問過但沒回應），其餘情況省略；有檔案時附 `files: [{ id, name, size, sha256 }]`（依 Muse 指定的順序，`sha256` 為小寫十六進位）。 |
| `typing` | `{ id, type, source_message_id }` | 舊行為不變。 |
| `progress` | `{ id, type, source_message_id, stage, label? }` | `stage` 為 `claimed`（claim 自動寫入）／`thinking`／`searching`／`drafting`／`making_file`，以及 `handover`（朋友的 Muse 已接手）／`handback`（朋友不代答，改等原本的 Muse）；`label` 選填 ≤ 60 字（前後空白去除、控制字元移除）。同一來源最多保留最新一筆未拉取進度（刪舊插新）。 |
| `admin_result` | `{ id, type, source_message_id (= request_id), ok, detail?, data? }` | 只由 `admin_queue` 任務產生（含逾時／`not_supported` 自動回報）；`detail` ≤ 4000 字、`data` 為 JSON 值。結果僅供 App 讀取，絕不進 Discord。 |
| `ack` | `{ id, type, source_message_id }` | Muse 決定不回覆；daemon 據此刪除進度佔位訊息。同一訊息只會有一筆。 |
| `expired` | `{ id, type, source_message_id }` | 訊息領取達 5 次仍未處理，或超過檔案製作時間而過期時發出一次（同一來源去重）；daemon 據此把佔位訊息改為逾時提示。 |

- `progress` 與 `admin_result` 的結構化欄位序列化存於既有 `outbox.content` 欄；`reply.tool_calls`／`reply.memory_proposals`／`reply.files` 存於可為空的 `outbox.tool_calls`／`outbox.memory_proposals`／`outbox.files` 欄（Worker 啟動時以安全 `ALTER TABLE` 自動遷移舊 Durable Object，無需手動重建）。
- **向後相容**：舊版 Muse watcher 仍可照常 `claim`／`reply`／`ack`；舊版 daemon 會忽略不認識的 outbox item 類型與新增欄位並照常 ack。`museClaim` 自動產生的 `progress` 讓未更新 watcher 也能立即顯示已領取。既有 `reply`／`typing` 行為不變。
- 被 claim 的訊息在租約到期前不會再交給 Muse；租約到期會重新排隊，第 5 次仍未處理就作廢。回覆、ack 或 admin_result 之後，訊息內容立即從 Worker 刪除；任何 inbox／outbox 資料和檔案最多保留 24 小時（清理時機與復原資料見「傳送檔案」的「刪除」）。

## 部署（一次性）
```powershell
cd relay
npm install
npx wrangler login          # 瀏覽器登入 Cloudflare（免費帳號即可）
npx wrangler deploy         # 印出網址：https://musecord-relay.<你的子網域>.workers.dev
npx wrangler secret put DAEMON_TOKEN   # 貼上 MuseCord「複製 Worker 用 DAEMON_TOKEN」
npx wrangler secret put MUSE_TOKEN     # 貼上 MuseCord「複製 Worker 用 MUSE_TOKEN」
```
