# musecord-daemon

Node 24 daemon：內建 `node:sqlite`（WAL）、全域 `WebSocket`、`fetch`。唯一的執行期依賴是 `pdfjs-dist`（讀取 PDF 文字），打包時連同字元對應表放進執行檔；授權見 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md)，升級 `pdfjs-dist` 或 Node 時要一起更新。
與 Tauri 殼層的介面見 [`docs/CONTRACT.md`](../../docs/CONTRACT.md)。

| 檔案 | 職責 |
| :--- | :--- |
| `src/main.ts` | 入口：`--data-dir`、stdio NDJSON IPC、優雅關閉（stdin 關閉即退出，不留孤兒行程）；`--scan-files` 只執行檔案檢查，不碰資料夾、紀錄與資料庫 |
| `src/daemon.ts` | 協調器：bootstrap / config / bot 生命週期 / 狀態事件 / 訊息處理佇列 |
| `src/gateway.ts` | Discord Gateway v10：jitter heartbeat + ACK 殭屍偵測、IDENTIFY/RESUME、Invalid Session、op 7、Fatal close code |
| `src/filter.ts` | 多伺服器白名單 `allowedGuildIds` + Trusted Sender（Default Deny）；丟棄的訊息不入庫、不送 Muse、不記內容 |
| `src/attachments.ts` | 看圖：挑出 PNG/JPG/WebP/GIF（≤ 10 MB、最多 4 張），只轉交 Discord CDN 的 https 連結，不下載、不存檔。Owner 的其他附件見「接收檔案」 |
| `src/visible-text.ts` | 去掉別人文字中的控制、文字方向與看不見的字元 |
| `src/idempotency.ts` | 回覆狀態機 `queued → sending → sent｜failed｜unknown`；write-ahead、per-source 鎖、`unknown` 不自動重送 |
| `src/db.ts` | SQLite schema（v0.3.0 新增 `memories`、`placeholder_message_id`、`blocked_privacy`；之後新增 `file_deliveries`、`file_requests`、`member_areas`、`file_fingerprints`）、崩潰復原 `sending → unknown` |
| `src/privacy.ts` | 公開頻道 PII / 自訂敏感詞 / 密鑰掃描（NFKC、零寬、空白規避）、隱私提示詞、安全進度標籤 |
| `src/memory.ts` | 受控記憶庫、Owner-only Discord 記憶指令、寫入策略與注入分級、待審核佇列 |
| `src/progress.ts` | Discord 進度佔位／節流 PATCH、App `active_tasks`、隱私硬攔截覆蓋、ack 刪除與逾時錯誤 |
| `src/music.ts` | 音樂引擎子行程的 NDJSON JSON-RPC、Watchdog（5 分鐘 4 次崩潰停止）、Gateway 語音事件橋接 |
| `src/music-commands.ts` | `!play` / `!pause` / `!resume` / `!skip` / `!stop` / `!queue` / `!volume` 及別名 |
| `src/discord-rest.ts` | REST：`nonce` + `enforce_nonce`、`allowed_mentions.parse=[]`、PATCH 編輯／DELETE、開啟私訊頻道、multipart 檔案訊息、429 等待、模糊結果一律 `unknown` |
| `src/file-delivery.ts` | 傳送檔案：從中繼下載到記憶體、核對大小與 SHA-256、檢查內容，一次一筆私訊給提問的人；`queued →（awaiting_approval → approved →）sending → sent｜failed｜unknown｜blocked｜declined`，`unknown` 不自動重送 |
| `src/file-approval.ts` | 給其他人的檔案：確認訊息（檔案、檢查結果、兩個按鈕）、提問者名稱與要求的淨化、按鈕事件解析、結果文字 |
| `src/storage.ts` | 儲存空間：每個人的資料夾名稱，以及 Owner 附件的指紋（自行向 Discord 下載，只算 SHA-256，不存檔） |
| `src/file-scan.ts` | `scanFiles`：檢查檔案內的私人資訊，只回傳各類別的數量；一次一個檔案、每個檔案一個行程，單檔最多 20 秒，出錯或逾時算「無法檢查」 |
| `src/scan-process.ts` | 啟動並監看檢查行程：只帶 Windows 啟動所需的環境變數、限制記憶體與輸出量，逾時或取消就強制結束 |
| `src/scan-worker.ts` | 檢查行程的入口（`--scan-files`）：stdin 收一個檔案，stdout 回一行 JSON 數量 |
| `src/scan-text.ts` | 純文字：UTF-8、UTF-16（BOM）、Big5 |
| `src/scan-csv.ts` | CSV：找出試算表存成數字、少了開頭 0 的手機號碼 |
| `src/scan-zip.ts`、`src/scan-xml.ts`、`src/scan-office.ts` | docx／xlsx／pptx：有解壓縮上限的 zip 讀取器、XML 文字，以及每個部分（含註解、頁首、隱藏工作表、文件資訊） |
| `src/scan-pdf.ts` | PDF（pdf.js）：內文、註解、表單、文件資訊與 XMP |
| `src/scan-layout.ts` | 依 PDF 頁面上的位置把字排回行，讓分開放置的字也比對得到 |
| `src/scan-pdf-streams.ts` | pdf.js 不提供的部分：PDF 內照片的中繼資料，以及頁面與圖片的 XMP |
| `src/scan-media.ts` | 圖片與影音的中繼資料，含 GPS 位置 |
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

## 傳送檔案
- 設定 `relay.files.enabled`（預設 `false`）。只在中繼模式、Worker 的 `features` 確認有 `file_delivery` 時，才在訊息附上 `fileDelivery`；開關關閉時送出的內容與先前版本相同。其他人另見下一節。
- `!協作` 也能產生檔案（Worker 的 `features` 要有 `file_collab`，否則照舊只有文字）：回覆帶 `via: "collab"` 或 `"solo"`，說明文字第一行會標明是一起製作或單獨製作。`collab` 含有朋友的內容，所以連 Owner 也只收其他人可用的檔案類型；`via: "friend"` 帶檔案一律拒收（`invalid_files`）。其他人要同時開放 `fallback.collab_guests` 與 `files.allow_guests`。
- 收件人只取自本機 `inbound_messages.author_id`；下載前與送出前各檢查一次開關和 Trusted Sender，不符就是 `declined`。說明文字與檔名先經過隱私檢查（Owner 用私訊的規則）。
- Owner 自己的檔案下載後檢查最多 30 秒；發現金鑰、卡號、身分證字號、敏感詞或照片位置時，只在說明文字後加一行提醒。檢查失敗或逾時照常傳送。
- `file_deliveries` 以 `source_message_id` 為主鍵；說明文字與檔名在傳送結束後清為 NULL，檔案內容從不寫入硬碟。中繼連不上時每 30 秒重試，最長 24 小時（`failed` / `expired`）；已結束的紀錄保留 30 天。
- 結果顯示在提問的那則進度訊息。Discord 連不上時每 30 秒再編輯一次（重開程式後也會繼續），傳送結束滿 24 小時後放棄；檔案不會重送，結果不明的新訊息也不會再發一次。重試期間不算 `busy`。
- 等待 Discord 429 期間關閉開關或移除帳號，等待結束後就不送，改為 `declined`。
- 狀態 `relay.files.supported`（`null` = 還不知道）；`audit.list` 另外回傳 `file_deliveries`（只有對象 `guest`、數量、大小、狀態與錯誤碼）；`active_tasks[].stage` 新增 `making_file`、`scanning_file`、`awaiting_approval`、`sending_file`。

### 接收檔案
- 設定 `relay.files.receive`（預設 `false`），和 `enabled` 各自獨立。只在中繼模式、Worker 的 `features` 確認有 `file_receive`（狀態 `relay.files.receive`）、發話者是 Owner 時，把圖片以外的附件放進 `fileAttachments`（`id`、`filename`、`contentType`、`size`、`url`）；連結由 Worker 換成自己的路徑後才交給 Muse。
- 每個檔案 1 byte 到 20 MB，和圖片合計最多 4 個，依傳送順序選取。圖片的規則不變；不支援的圖片格式（SVG、HEIC 等）當作檔案，超過 10 MB 的圖片仍然略過。略過的原因會附在訊息裡。
- MuseCord 不下載附件。連結不寫入紀錄，送到 Worker 後就隨 `relay_queue` 從資料庫刪除。有附件的訊息不會轉給朋友的 Muse，`!協作` 仍然只收文字。

### 儲存空間
- 設定 `relay.files.storage` 與 `guest_storage`（預設都是 `false`）。只在中繼模式且 Worker 的 `features` 有 `storage` 時，在訊息附上 `storage: { folder, mode }`：

| 誰 | `folder` | `mode` |
| :--- | :--- | :--- |
| Owner（所有 Trusted Sender 共用） | `主人` | `full` |
| 其他人（另需 `guest_storage`、`allow_guests`，且今天還能要檔案） | `成員/<名稱>_<Discord ID>` | `own` |
| 任何人的 `!協作` | 同上 | `save_only` |

- 資料夾由 Discord ID 決定，名稱只是標籤（文字、數字、`-`、`_`，最多 20 字，去掉連續 17 位以上的數字，以免像是 ID），第一次使用時寫入 `member_areas`，之後不再改變，也不清理。第一次成功送檔給有區塊的人時，私訊會註明檔案會保存、主人看得到。
- 指紋 `file_fingerprints` 只有 SHA-256、對象（Discord ID 或 `owner`）、時間，以及是否已送達（`sent`）：`storage` 開啟時，Muse 一交出檔案就記在提問者名下，不論最後有沒有送出；交給 Muse 的 Owner 附件也會記錄，時間以傳來的當下為準。沒送達的紀錄不能擋住 Owner，也會讓給後來成功送達的人。已經屬於別人的指紋不會另外記給後來的人，除非 Owner 確認後成功送出，所以誰都不能藉由索取，讓別人拿不回自己的檔案。附件由 MuseCord 在背景向 Discord 下載計算，紀錄不含連結；還沒算完的存在 `pending_fingerprints`（含連結），重開後與每小時都會繼續，連結失效、算完或滿 24 小時就刪除。不自動清理；IPC `files.clear_fingerprints` 全部清除，回 `{ ok, deleted }`。
- 要給其他人的檔案若和 Owner 或別人的完全相同 → `blocked` / `other_person_file`，不能放行；下載前、詢問前與送出前都會比對。4096 bytes 以下的檔案可能只是巧合相同，改為**一律詢問 Owner**（`guest_approval` 關閉時也是），沒有按「送出」就不會送。關閉 `storage` 後不再記錄，但已有的指紋仍會比對，直到清除為止。若每一份都曾成功送給**同一個人**（較大的檔案還要沒有別人擁有），重新檢查後直接送出，不再詢問，仍計入每日次數。
- 帶 `private: true` 的回覆（檔案清單等）私訊給提問的人，頻道只顯示固定文字；Owner 在私訊提問時就是一般回覆。其他人的內容先淨化並套用公開頻道的規則，被攔下時顯示固定文字，不用設定裡的那一則（它可能建議改用私訊）。和檔案共用同一套流程（重開後繼續、結果不明不重送），但不計入次數；`audit.list` 的 `file_deliveries` 以 `kind: "text"` 標示（檔案為 `"files"`），不含內容；附帶的記憶提議一律忽略。沒有 `storage` 的訊息收到這種回覆時，不會送到任何地方。
- 處理途中關閉 `storage` 或 `guest_storage` 時，帶有區塊的其他人要求一律取消（`declined`）；Owner 自己新做的檔案不受影響。
- 狀態另有 `relay.files.storage` 與 `relay.files.collab`（Worker 是否支援 `!協作` 的檔案）。

### 給其他人的檔案
- 設定 `relay.files.allow_guests`（預設 `false`）、`guest_approval`（預設 `true`）、`guest_daily_limit`（預設 3，1–20）。對象只有已開放的朋友白名單與公開頻道，且 Worker 的 `features` 要有 `file_guests`（狀態 `relay.files.guests`）。
- 每人每 24 小時 `guest_daily_limit` 次、全部人合計 20 次，以 `file_deliveries` 的紀錄計算（不論結果，重開程式不歸零）；用完時改附 `{ "denied": "daily_limit" }`。
- 說明文字與檔名一律用公開頻道的規則檢查，不受 `builtin_pii_block` 影響；檔案內容由 `scanFiles` 在獨立行程檢查，最多 60 秒，出錯或逾時算「無法檢查」。

| 檢查結果 | `guest_approval` 開 | 關 |
| :--- | :--- | :--- |
| 金鑰、卡號、身分證字號、敏感詞、照片位置 | 攔下 | 攔下 |
| Email、電話、圖片或影音、文件裡有圖片、無法檢查 | 問 Owner | 問 Owner |
| 沒有發現問題 | 問 Owner | 直接送出 |

- 確認訊息的**文字**只有 MuseCord 自己的話：提問者的 Discord ID 與檢查結果；對方的名稱（含標註）、要求和 Muse 的說明都放在**嵌入內容**，標題註明那不是檢查結果。Owner 關閉嵌入顯示時仍看得到判斷所需的資訊。
- 給其他人的說明文字會先去掉控制、文字方向與看不見的字元（保留換行與表情符號），Owner 看到的和對方收到的相同；疊加符號最多連續 2 個。
- 確認訊息只送給 `trusted_sender_ids` 的第一個帳號，也只接受那個帳號在**那一則訊息**上按的按鈕（`INTERACTION_CREATE`，`custom_id` 為 `file:send:<id>`／`file:drop:<id>`）。Discord 應用程式若設定了 Interactions Endpoint URL 就收不到。互動的 token 不寫入紀錄。等待期間換了第一個帳號時，舊訊息會移除按鈕，並改向新的帳號詢問（12 小時不重新計算）。
- Owner 不收私訊（403）→ `declined` / `owner_dm_closed`；Discord 明確拒收（其他 4xx，例如檔案太大）→ `failed`，附 Discord 的錯誤碼；連不上、5xx、429、401（Bot Token 失效），或私訊頻道失效（404）則每 30 秒重試，nonce 不變。送給提問者時遇到 401 也會等換好 Token 再送，因為什麼都還沒送出。12 小時內沒有確認 → `declined` / `approval_expired`。等待期間不算 `busy`，也不佔用記憶體；按下「送出」後重新下載，SHA-256 必須與檢查過的相同。
- 檢查前、按下按鈕時與送出前都會重新確認開關和對方的資格；不符就是 `declined`，等待中的也會立即結束。關閉 `guest_approval` 不影響已在等待的要求。
- `file_requests` 暫存對方名稱（32 字）與要求（300 字），只給確認訊息用；結束、改用文字回覆、略過或逾時就刪除，最長 24 小時（每小時清理，逾時的不再使用）。
