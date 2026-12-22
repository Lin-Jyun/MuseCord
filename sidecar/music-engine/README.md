# musecord-music-engine（v0.3.0 獨立音樂播放子行程）

MuseCord v0.3.0（SPEC §6）的 YouTube 音樂播放引擎：**獨立的 Node 24 子行程**，以 `stdin`/`stdout` 行分隔 JSON（NDJSON）與 daemon 雙向通訊。任何語音、轉碼或解析異常都只會影響這個子行程，不會影響 daemon 的文字 Bot。

- **Node.js ≥ 24**（直接執行 TypeScript 原始碼，使用原生 type stripping）。
- **不開第二條 Discord Gateway、不呼叫 Discord REST**：主 Gateway 仍由 daemon 持有；本引擎只透過自訂 adapter 將 `op 4` 語音狀態更新橋接給 daemon，並由 daemon 回餵 `VOICE_STATE_UPDATE` / `VOICE_SERVER_UPDATE`。
- **不保存 `bot_token`**：`configure` 會收到 `bot_token` 以相容 daemon 的既有設定流程，但引擎讀到後**立即丟棄**，不存放、不寫檔、不記錄、不回傳。`@discordjs/voice` 只需要 adapter bridge，不需要 token。
- `stdout` 僅供協定使用；所有日誌走 `stderr`（`[music-engine <ISO 時間>] <LEVEL> <訊息>`）。

---

## 1. 檔案結構

```text
sidecar/music-engine/
├─ package.json / package-lock.json   # 相依鎖定（node_modules、dist 不進版控）
├─ tsconfig.json                      # tsc --noEmit（含 ../../tests/music-engine）
├─ src/
│  ├─ main.ts          # 入口：組裝 RpcPeer + DiscordVoiceBackend + MusicEngine；訊號/關閉處理、console→stderr
│  ├─ protocol.ts      # NDJSON 框架（RpcPeer）：分幀、請求/回應/事件、engine→daemon 請求、EPIPE/逾時
│  ├─ engine.ts        # MusicEngine：狀態機、佇列、權限/上限、閒置計時、流程協調（全部協作者可注入）
│  ├─ voice-backend.ts # VoiceBackend / PlaybackHandle 介面（測試以 Fake 實作）
│  ├─ voice-impl.ts    # DiscordVoiceBackend：@discordjs/voice 0.19.x + DAVE + AudioPlayer（延遲載入原生模組）
│  ├─ adapter.ts       # VoiceAdapterBridge：@discordjs/voice adapter ↔ gateway.voice_state / 語音事件過濾
│  ├─ url-policy.ts    # !play 輸入安全政策（純函式）：URL 白名單、路徑/參數注入拒絕、ytsearch1 關鍵字
│  ├─ policy.ts        # 權限矩陣、佇列/每人/時長上限、音量、長度格式（純函式）
│  ├─ commands.ts      # yt-dlp / ffmpeg 參數建構、工具檔驗證、標題/縮圖/錯誤字串清理（純函式）
│  ├─ process.ts       # ProcessRunner：唯一 spawn 包裝（shell:false、windowsHide:true）與 Windows 程序樹強殺
│  ├─ resolver.ts      # TrackResolver：執行 yt-dlp、逾時/取消、解析 metadata 與直接音訊 URL
│  ├─ config.ts        # MusicConfig 預設值與防禦性正規化（clamp）
│  ├─ errors.ts        # EngineError 與錯誤序列化
│  └─ types.ts         # 協定、MusicState、EngineCommand/Result 型別
├─ dist/music-engine.mjs  # npm run build 產物（gitignored；外部套件仍由 node_modules 解析）
└─ README.md
tests/music-engine/     # node:test；helpers.ts + 9 個 *.test.ts（共 96 個測試，不需網路/Discord/真實執行檔）
```

---

## 2. 相依套件與安裝

已安裝並鎖定（`package-lock.json` 已提交，`node_modules/` 由根 `.gitignore` 忽略）：

| 套件 | 版本 | 用途 |
| :--- | :--- | :--- |
| `@discordjs/voice` | `0.19.2`（精確） | 語音連線、UDP/RTP、Opus 編碼、AudioPlayer、DAVE 整合 |
| `@snazzah/davey` | `0.1.12`（精確） | **真正的** DAVE E2EE 實作（`@discordjs/voice` 的相依；Windows x64 原生二進位由 optional 套件 `@snazzah/davey-win32-x64-msvc` 提供） |
| `@discordjs/opus` | `^0.11.0` | Opus 編碼器（原生模組，Win x64 Node 24 使用官方 prebuilt `opus.node`） |
| `typescript` / `esbuild` / `@types/node` | dev | 型別檢查與單檔打包 |

> **關於 `davey` 套件名稱**：npm 上的 `davey@0.6.x` 是無關的 UI 框架，**不是** Discord DAVE。`@discordjs/voice@0.19.2` 實際依賴的是 **`@snazzah/davey`**（0.1.x），本套件直接釘選它。請勿安裝 `davey`。

原生模組說明：

- `@snazzah/davey` 的 Windows 二進位隨 optional dependency 一併安裝，無需編譯。
- `@discordjs/opus` 的 `install` 腳本會執行 `node-pre-gyp install --fallback-to-build`，下載 `v0.11.0` 的 prebuilt（Node 24 = `node-v137-napi-v3-win32-x64`）；若環境無法執行 install script，可手動執行：
  ```powershell
  cd sidecar/music-engine/node_modules/@discordjs/opus
  node ../../@discordjs/node-pre-gyp/bin/node-pre-gyp install --fallback-to-build
  ```
  本工作樹即以手動執行 node-pre-gyp 完成安裝（沙箱阻擋 npm lifecycle 子行程），`node -e "import('@discordjs/voice').then(m=>console.log(m.generateDependencyReport()))"` 已確認：`@discordjs/voice 0.19.2`、`prism-media 1.3.5`、`@discordjs/opus 0.11.0`、`@snazzah/davey 0.1.12`、native aes-256-gcm available。
- 以上原生生態僅在程序首次需要語音時才動態載入（`import('@discordjs/voice')`）；即使原生模組缺失，引擎仍可啟動並回應 `configure`/`music.state`/`ping`，`music.play` 會得到 `VOICE_ERROR`。

指令（在 `sidecar/music-engine/` 下）：

```powershell
npm install            # 或 npm ci（依賴已鎖定；dist/、node_modules/ 不進版控）
npm run typecheck      # tsc --noEmit
npm test               # node --test --test-isolation=none … ../../tests/music-engine/*.test.ts
npm run build          # → dist/music-engine.mjs（esbuild，--packages=external）
npm start              # 開發：node src/main.ts（Node 24 直接跑 TS）
npm run start:dist     # node dist/music-engine.mjs
```

`npm test` 使用 `--test-isolation=none`，測試檔在同一程序內執行（不需為每個檔案再 spawn 子行程；在受限沙箱亦可跑）。合計 **96 tests / 0 fail**。

`dist/music-engine.mjs` 只打包本套件原始碼，`@discordjs/voice`、`@discordjs/opus`、`@snazzah/davey` 等仍是外部相依，執行時需能從 `sidecar/music-engine/node_modules` 解析（散佈打包時請一併帶上 `node_modules` 或對應的執行檔目錄，見 §3）。

---

## 3. Daemon 啟動期望

daemon 的 `MusicManager.resolveEngineCommand()` 已對應以下路徑：

1. 優先：`<repo>/sidecar/music-engine/dist/music-engine.mjs`（先 `npm run build`）。
2. 否則：`<repo>/sidecar/music-engine/src/main.ts`（Node 24）。
3. 開發覆寫：daemon 環境變數 `MUSECORD_MUSIC_ENGINE_CMD`（空白分隔命令），例如：
   ```powershell
   $env:MUSECORD_MUSIC_ENGINE_CMD = "node C:\...\musecord\sidecar\music-engine\dist\music-engine.mjs"
   ```

建議啟動方式（與 daemon 現行實作一致）：

```text
executable : process.execPath（Node.js ≥ 24，或 daemon 設定之 MUSECORD_NODE_EXE）
args       : ["<abs>/sidecar/music-engine/dist/music-engine.mjs"]
cwd        : <abs>/sidecar/music-engine（非必要，但建議）
stdio      : ["pipe", "pipe", "pipe"]
shell      : false
windowsHide: true
```

- `stdin`：daemon → engine 的 NDJSON。**關閉 stdin 即代表關閉引擎**：引擎會停止播放、殺掉 yt-dlp/ffmpeg、嘗試送回 op 4 離場、清除計時器，約 120ms 內以 exit code 0 結束。
- `stdout`：engine → daemon 的 NDJSON（**只放協定**；daemon 用逐行 `readline` 解析，忽略非 JSON 行）。
- `stderr`：日誌。daemon 可將每行寫入自己的 log；引擎日誌不含 `bot_token`、不含 voice server payload、錯誤細節已去除 URL/ANSI。daemon 的 `logger.debug` 擷取前 300 字元即可。
- 若 stdout 管線斷裂（EPIPE）或寫入失敗，peer 立即關閉、拒絕所有待回覆請求，`main` 進入關閉流程並離開。
- **Watchdog 重啟後**：引擎不持久化任何設定；daemon 必須重新送 `configure`（含 `bot_token`、`bot_user_id`、目前 config、工具路徑）並送一份完整 `voice.snapshot`。引擎啟動後會先送 `{event:'engine.ready'}`，daemon 現行 `sendConfigure()` 即會重送設定與 snapshot。
- `music.play` 的 RPC 可能耗時（yt-dlp 解析 + 語音握手，最長約 25s + 15s）；daemon 端呼叫逾時建議 ≥ 30s（daemon 現行為 30s）。
- 權限錯誤／白名單／邀請連結：由 daemon 負責把錯誤訊息呈現給使用者；引擎只回傳 zh-TW 的明確錯誤訊息。
- `guild_name`、`voice_channel_name`：引擎永遠回 `null`（引擎不接觸 Guild/REST），由 daemon 依 `guild_id` 補齊。

### Daemon 必須實作的橋接

| 方向 | 訊息 | daemon 動作 |
| :--- | :--- | :--- |
| engine → daemon 請求 | `{id:"engine:<n>", method:"gateway.voice_state", params:{guild_id, channel_id\|null, self_mute, self_deaf}}` | 以 Bot 身分送 Gateway `{op:4, d:{guild_id, channel_id, self_mute, self_deaf}}`。成功回 `{id, result:{ok:true}}`（或 `result:true`）；Gateway 未連線/送出失敗回 `{id, result:{ok:false, message}}` 或 `{id, error:{code,message}}`。**必須原樣帶回字串 id**。 |
| daemon → engine 事件 | `{event:"voice.state", data:<Gateway VOICE_STATE_UPDATE 的 d>}` | 每個 `VOICE_STATE_UPDATE`（所有已追蹤的白名單伺服器）。引擎用 `user_id` 判斷是否 Bot 自己（需 `bot_user_id`）才轉給 adapter；同時以所有成員狀態計算目前語音頻道的其他人數（自動離場）。 |
| daemon → engine 事件 | `{event:"voice.server", data:<Gateway VOICE_SERVER_UPDATE 的 d>}` | 轉送（含 `token`、`endpoint`、`guild_id`）。引擎只把符合目前語音連線 guild 的封包交給 adapter；**不可寫入日誌**。 |
| daemon → engine 事件 | `{event:"voice.snapshot", data:[<voice state 陣列>]}` | 完整快照（`guild_id`、`channel_id`、`user_id`、`session_id`、`self_mute`、`self_deaf`…）。引擎以此**取代**佔用者表；請在每次 `configure` 後（daemon 現行 `sendConfigure` 已做）及 Watchdog 重啟後傳送。沒有快照時引擎會視頻道為「只有 Bot」而啟動空房計時。 |
| engine → daemon 事件 | `{event:"music.state", data:MusicState}` | 每次有意義的狀態/佇列/音量/時間計時變更時推送（以完整 JSON 去重；不逐秒推送）。daemon 可另外輪詢 `music.state` 取得最新 `position_seconds` 與 `idle_remaining_seconds`。 |
| engine → daemon 事件 | `{event:"engine.ready", data:{pid, node}}` | 啟動完成；daemon 可據此送 `configure` + `voice.snapshot`。未知事件應忽略。 |

`configure` 的 `bot_user_id` 對真實語音是**必要**的：`@discordjs/voice` 的 voice Identify 需要 Bot 的 `user_id` 與 `session_id`（兩者都來自 Bot 自己的 `VOICE_STATE_UPDATE`）。若 `bot_user_id` 為 `null`，`music.play` 會在解析前以 `VOICE_ERROR`（「尚未取得 Bot 的使用者 ID…」）拒絕。

---

## 4. NDJSON 協定

- UTF-8、每行一個 JSON 物件、以 `\n` 結尾（容忍 `\r\n`、空白行、首行 BOM）。
- 單行上限 8 MiB；過長行回 `{id:null, error:{code:"PARSE_ERROR"}}` 並在下一換行後恢復。
- 無效 JSON：回 `{id:null, error:{code:"PARSE_ERROR", message:"無法解析 JSON 訊息。"}}`，**不崩潰**、不中斷後續訊息。
- 請求 id：daemon 可用 number 或 string；引擎回傳**相同型別與值**的 id。引擎 → daemon 請求固定使用字串 `"engine:<遞增序號>"`（保留命名空間；daemon 不可使用 `engine:` 開頭作為自己的請求 id）。daemon 對 engine 請求的回應與 daemon 自己的請求可交錯，靠 id 對應。
- 若 daemon 送來沒有 `id` 的 `{method, params}`，視為通知：執行但不回覆。
- 所有處理器錯誤都轉成 `{id, error:{code, message}}`；未預期的內部錯誤一律回 `code:"INTERNAL", message:"音樂引擎發生未預期的錯誤。"`（細節只進 stderr），不外洩路徑/權杖。

### 4.1 Daemon → Engine 請求

| method | params | result |
| :--- | :--- | :--- |
| `configure` | `{config: MusicConfig(完整或部分), bot_token: string, bot_user_id: string\|null, yt_dlp_path: string\|null, ffmpeg_path: string\|null}`（皆可省略以保留現值；`config` 部分欄位與現值合併） | `{ok:true, state:MusicState}` |
| `music.state` | 無（`{}` 可） | `MusicState` |
| `music.play` | `{query, guild_id, channel_id:string\|null, requested_by, requester_name?:string\|null, trust_scope:'owner'\|'friend'\|'public'}` | `{ok:true, action:'playing'\|'queued', switched:boolean, message:string, title:string, queue_index:number\|null, state:MusicState}` |
| `music.pause` | 無 | `{ok:true, message, state}` |
| `music.resume` | 無 | `{ok:true, message, state}` |
| `music.skip` | 無 | `{ok:true, message, state}` |
| `music.stop` | 無 | `{ok:true, message, state}` |
| `music.volume` | `{volume:number}`（有限數字，四捨五入並 clamp 0–100） | `{ok:true, message, state}` |
| `music.remove` | `{index:number}`（整數；**0-based，對應 `state.queue[i].index`，只移除待播佇列，不含正在播放的曲目**） | `{ok:true, message, state, removed:{title, requested_by}\|null, removed_index:number\|null}` |
| `music.clear` | 無 | `{ok:true, message, state, removed_count:number}` |
| `theater.now` | 無 | `{track:null}` 或 `{track:{id,title,duration_seconds,thumbnail_url,formats}, position_ms, paused}`；`position_ms` 為實際送出的音訊位置 |
| `theater.source` | `{track_id, format:"mp4"\|"webm"}` | `{url, user_agent}`；只給目前曲目，簽章網址不進 `MusicState` 與日誌 |
| `ping` | 無 | `{ok:true, pong:true}` |

`configure` 欄位驗證：`config` 非物件、`bot_token` 非字串、`bot_user_id` 非字串/null、工具路徑非字串/null → `INVALID_PARAMS`，且**整次呼叫原子性不生效**。

`bot_token`：型別檢查後即丟棄；日誌只記 `bot_token=received-and-discarded` 或 `absent`。

### 4.2 Engine → Daemon 請求

| method | params | 期待回應（`result`） |
| :--- | :--- | :--- |
| `gateway.voice_state` | `{guild_id:string, channel_id:string\|null, self_mute:boolean, self_deaf:boolean}` | `true` 或 `{ok:true}` = 已送出；`false`、`{ok:false}`、任何 `error` = 失敗（引擎會讓連線快速失敗）。等待逾時（預設 8s，`MUSECORD_MUSIC_ENGINE_REQUEST_TIMEOUT_MS`）視為失敗。 |

引擎 → daemon 事件：`{event:"music.state", data:MusicState}`、`{event:"engine.ready", data:{pid,node}}`。

> 注意：daemon 現行 `handleLine` 只辨識 `method` 為字串的引擎請求；引擎請求 id 是字串（`engine:<n>`）並由 daemon 原樣回帶，雙方可正確配對。daemon 自身請求使用數字 id，不衝突。

### 4.3 錯誤碼

| code | 情境 |
| :--- | :--- |
| `PARSE_ERROR` / `INVALID_REQUEST` / `INVALID_PARAMS` | 框架或參數錯誤（id 可能是 `null`） |
| `METHOD_NOT_FOUND` | 未知 method |
| `INTERNAL` / `CHANNEL_CLOSED` / `TIMEOUT` / `CANCELLED` | 內部錯誤 / 通道關閉 / 請求逾時 / 被 `stop`、`shutdown` 或閒置逾時取消 |
| `EMPTY_QUERY` / `INVALID_QUERY` / `INVALID_URL` / `UNSUPPORTED_URL` | `!play` 輸入政策拒絕（見 §6） |
| `DISABLED` / `DEPENDENCY_MISSING` | 設定停用 / yt-dlp 或 ffmpeg 路徑無效或不存在 |
| `FORBIDDEN` | 朋友/公開點歌未開放、未知 trust_scope |
| `QUEUE_FULL` / `USER_LIMIT` / `DURATION_LIMIT` | 佇列（播放中＋待播）已滿 / 非 Owner 待播上限 / 曲目太長 |
| `NO_VOICE_CHANNEL` | `channel_id` 為 `null`/空：請先加入語音頻道 |
| `NO_ACTIVE_TRACK` / `INVALID_INDEX` | 沒有可暫停/恢復/跳過的曲目 / 移除索引無效 |
| `VOICE_ERROR` / `PLAYBACK_ERROR` / `RESOLVE_FAILED` | 語音連線失敗 / 播放器或 ffmpeg 啟動失敗 / yt-dlp 解析失敗 |

訊息皆為 zh-TW 使用者可讀文字（daemon 可直接回覆 Discord）。範例：

```json
{"id":7,"method":"music.play","params":{"query":"lofi beats","guild_id":"123","channel_id":"456","requested_by":"789","requester_name":"Alice","trust_scope":"friend"}}
→ {"id":7,"result":{"ok":true,"action":"playing","switched":false,"message":"開始播放「lofi beats」","title":"lofi beats","queue_index":null,"state":{…}}}
→ （engine）{"event":"music.state","data":{…}}
→ （engine）{"id":"engine:1","method":"gateway.voice_state","params":{"guild_id":"123","channel_id":"456","self_mute":false,"self_deaf":true}}
← （daemon）{"id":"engine:1","result":{"ok":true}}
```

---

## 5. `MusicState`

```ts
type MusicState = {
  status: 'idle'|'resolving'|'connecting_voice'|'buffering'|'playing'|'paused'|'ended'|'error'|'deps_missing'|'disabled';
  music_status: 'disabled'|'deps_missing'|'idle'|'playing'|'paused'|'error';
  current: { title: string; thumbnail_url: string|null; duration_seconds: number|null;
             position_seconds: number; requested_by: string; requester_name: string|null } | null;
  guild_id: string|null; guild_name: null;          // guild_name 由 daemon 補
  channel_id: string|null; voice_channel_name: null; // 頻道名由 daemon 補
  volume: number;                                    // 0–100
  queue: Array<{ index: number; title: string; duration_seconds: number|null;
                 requested_by: string; requester_name: string|null }>;  // index 0-based、只有待播
  error: string|null;
  deps: { yt_dlp: boolean; ffmpeg: boolean };
  idle_remaining_seconds: number|null;               // 無計時器 = null
};
```

`status → music_status` 對照：`playing→playing`、`paused→paused`、`error→error`、`deps_missing→deps_missing`、`disabled→disabled`，其餘（`idle/resolving/connecting_voice/buffering/ended`）→ `idle`。

狀態機（SPEC §6.3）：`IDLE → RESOLVING → CONNECTING_VOICE → BUFFERING → PLAYING ⇄ PAUSED → ENDED | ERROR`。`ended` 表示「已連線但佇列播完、正在等閒置計時」；`resolving` 只在目前沒有曲目時出現（播放中排隊新歌不會打斷 `playing` 狀態）。

`position_seconds`：由 `onPlaying` 時刻起算，扣除暫停時間，夾在 `[0, duration_seconds]`（未知長度則不夾）；暫停時凍結。`duration_seconds` 來自 yt-dlp（四捨五入；live/未知 = `null`）。`thumbnail_url` 僅接受 `https://`，否則 `null`。`requester_name` 去除控制字元、壓縮空白、截斷 80 字元。

---

## 6. 播放流程與安全政策

### 6.1 `!play` 輸入（`src/url-policy.ts`，純函式）

1. 非字串/空白 → `EMPTY_QUERY`。
2. **首字元 `-` → `INVALID_QUERY`**（`-evil`、`--exec`、`-f bestaudio`…全拒，防止參數注入）；控制字元（除 tab/LF/CR）→ `INVALID_QUERY`；長度 > 1024 → `INVALID_QUERY`。
3. 看起來像 URL/主機/路徑（含 `://`、`www.`、`scheme:` 緊接非空白、`/`、`./`、`../`、`~`、`\\`、第一個 token 像網域/IP/localhost、或後續 token 含 `scheme:`/`www.`/`youtu.be/`）→ 當作 URL 嚴格解析：
   - 不容許空白/控制字元；`new URL()` 失敗 → `INVALID_URL`。
   - **只接受 `https:`**（`http:` 明確拒絕、`file:`/`javascript:`/`data:`/`ftp:`/`ws:` 等全拒）；不接受帳號密碼（`user:pass@`）、不接受非標準埠。
   - hostname **完全等於**：`youtube.com`、`www.youtube.com`、`m.youtube.com`、`music.youtube.com`、`youtu.be`；其餘（`evil.com`、`youtube.com.evil.com`、`notyoutube.com`、`www.youtu.be`…）→ `UNSUPPORTED_URL`。
   - 路徑不得為空（`https://www.youtube.com/`、`https://youtu.be/` 拒絕）；`/redirect`、`/attribution_link` 等轉址端點一律拒絕。
   - 通過後以 `URL.toString()` 正規化，作為 yt-dlp 唯一目標。
4. 其他視為關鍵字：空白壓縮後成為 `ytsearch1:<keyword>`。
5. 範例：`https://youtu.be/abc` ✅；`http://youtube.com/…` ❌；`https://evil.com/…` ❌；`www.evil.com` ❌；`file:///C:/Windows/win.ini` ❌；`127.0.0.1:8080/x` ❌；`song:test` ❌（scheme-like）；`Taylor: Swift` ✅（冒號後有空白 → 關鍵字）；`Mr. Brightside` ✅。
6. 拒絕都發生在 spawn 任何行程之前（`music.play` 回錯誤；不改狀態）。

### 6.2 外部工具（`src/commands.ts`、`process.ts`、`resolver.ts`）

- 路徑**只用 `configure` 傳入的絕對路徑**；`path.isAbsolute` 且 `statSync().isFile()`，否則 `deps.yt_dlp/ffmpeg = false`、狀態 `deps_missing`。裸檔名/相對路徑一律拒絕，**永不透過 PATH 解析**。
- 一律 `spawn(exe, argsArray, {shell:false, windowsHide:true, windowsVerbatimArguments:false, stdio:[...]})`。
- **yt-dlp 解析參數**（`buildYtDlpResolveArgs(target)`，`target` 永遠放在 `--` 之後）：
  ```text
  --ignore-config --no-playlist --no-warnings --no-progress --skip-download --dump-single-json
  --socket-timeout 15 --retries 2 -f bestaudio/best -- <target>
  ```
  `--ignore-config` 防止使用者 yt-dlp 設定注入（如 `--exec`）；`--` 結束選項解析（即使 target 以 `-` 開頭也安全；正常情況已被 URL 政策擋掉）。
  metadata 解析（`parseYtDlpOutput`）：容忍 JSON 前後雜訊；解開 `entries[0]`（`ytsearch1:` 會回 playlist 容器）；title（清理/截斷 300，缺失 = `未知曲目`）；duration（非負有限數字四捨五入，`is_live` 或缺失 = `null`）；thumbnail（`thumbnail` 或 `thumbnails` 清單中最後一個 `https://`）；音訊 URL 取 `url` 或 `requested_downloads[0].url`，必須是 `http(s)://` 無空白、≤ 8192 字元，否則 `RESOLVE_FAILED`。
- **ffmpeg 參數**（`buildFfmpegArgs(audioUrl)`，精確陣列）：
  ```text
  -hide_banner -loglevel error -i <yt-dlp 回報的 http(s) 音訊 URL> -vn -f s16le -ar 48000 -ac 2 pipe:1
  ```
  ffmpeg 的輸入**只來自 yt-dlp metadata**，使用者字串永遠不會成為 ffmpeg 輸入（不提供任意輸入介面）。
- 逾時/取消/停止/切換：`TrackResolver` 追蹤進行中的 yt-dlp；`AbortSignal`、逾時（預設 25s，`MUSECORD_MUSIC_ENGINE_RESOLVE_TIMEOUT_MS`）、`stop`、`shutdown`、閒置逾時都會殺掉子行程。stdout 上限 16 MiB、stderr 保留尾端 8 KiB。
- **程序樹強殺**（`ProcessRunner.killTree`）：Windows 先 `spawn('taskkill', ['/PID', '<pid>', '/T', '/F'], {shell:false, windowsHide:true})` 再 `child.kill('SIGKILL')`；非 Windows 直接 `SIGKILL`。同一個 child 只處理一次；已結束（`exitCode !== null`）不重複殺。ffmpeg 在軌道結束、播放器錯誤、skip、stop、移除/清空、自動離場、shutdown 時都會被回收。
- stderr 清理（`sanitizeToolError`）：去 ANSI、取最後非空行、把 URL 換成 `<url>`、去 `ERROR:` 前綴、壓縮空白、截斷（預設 180 字元）；狀態/錯誤字串不帶簽章媒體 URL。

### 6.3 權限與上限（`src/policy.ts`，純函式；`trust_scope` 由 daemon 判定）

- **權限**：`owner` 永遠允許；`friend` 需 `allow_friends`；`public` 需 `allow_public`；其他值拒絕（`FORBIDDEN`/`INVALID_PARAMS`）。
- **`max_queue_size`**：`目前曲目(0|1) + 待播佇列 + 解析中的保留名額 ≥ 上限` → `QUEUE_FULL`（預設 50；clamp 1–100）。在 spawn yt-dlp 前檢查。
- **`max_per_user`**：僅非 Owner（`trust_scope !== 'owner'`）、僅**待播**（不含正在播放；含解析中的保留名額）且以 `requested_by` 計數；≥ 上限 → `USER_LIMIT`（預設 10；clamp 1–50）。
- **`max_duration_minutes`**：解析後、連線前檢查；已知時長 **嚴格大於** `上限×60` 才拒絕（`DURATION_LIMIT`）；等於上限或 `null` 允許（預設 180；clamp 1–360）。播放中排隊的新歌被時長拒絕不影響目前播放。
- 多個 `music.play` 同時到達時以 promise 鏈**依序序列化**（佇列/上限計數不會競態）；`stop`/停用/config 降級會增加 epoch，讓等待中的點歌以 `CANCELLED` 結束。
- 設定正規化（`normalizeMusicConfig`）：`default_volume` 0–100 整數（預設 50）；`max_queue_size` 1–100（50）；`max_per_user` 1–50（10）；`max_duration_minutes` 1–360（180）；`idle_disconnect_seconds` 0.05–1800（300；SPEC UI 範圍 30–1800 由 daemon/UI 把關，引擎放寬下限以利測試）；布林欄位預設 `enabled:true, allow_friends:true, allow_public:false`。
- **音量**：`configure` 的 `default_volume` 只在「尚未被 `music.volume` 明確設定過」時套用；`music.volume` 之後成為明確音量，重新 `configure` 不會覆蓋（但會重新套用到目前播放 handle）。`@discordjs/voice` 以 `inlineVolume` 套用 0–100 → 0.0–1.0。

### 6.4 單一活躍語音／切換

- 引擎同時只維持一個語音連線。若已在其他 guild 或頻道，收到新 `music.play` 時：
  1. 停止目前播放、殺 ffmpeg、清空待播佇列（原點歌的 `requested_by` 全部丟棄）、送出離場 op 4 並 destroy 連線（舊 `voiceTarget`）。
  2. 設定新 `voiceTarget`、`status='connecting_voice'`、`join({guildId, channelId, selfMute:false, selfDeaf:true, daveEncryption:true})`。
  3. 連線 Ready 後直接播放新曲目。回傳 `switched:true`，`message` 會說明：
     - 有舊播放/佇列被清空：`已離開原本的語音頻道並切換至新頻道（原播放與待播佇列已清空），開始播放「<title>」。`
     - 沒有：`已切換至新的語音頻道，開始播放「<title>」。`
- 已在目標頻道：有目前曲目 → 加入待播（`action:'queued'`，`queue_index` 0-based、`message:"已將「…」加入待播佇列（第 N 首）。"`）；沒有目前曲目（`ended`/`error`/閒置）→ 直接開始播放。
- 尚無語音會話 → 連線並播放，`switched:false`，`message:"開始播放「…」。"`。
- 加入語音失敗：`status='error'`、`error=友善中文訊息`（`VOICE_ERROR`），清除 `guild_id/channel_id`，呼叫 `backend.leave()` 清理，`music.play` 以 `VOICE_ERROR` 拒絕。之後任何新的 `music.play` 或 `music.stop` 會清除 error 並重試。
- `join` 使用 `@discordjs/voice` 的 `joinVoiceChannel({guildId, channelId, adapterCreator, selfDeaf:true, selfMute:false, daveEncryption:true, debug:false})`；等待 `VoiceConnectionStatus.Ready` 最多 15s（`MUSECORD_MUSIC_ENGINE_JOIN_TIMEOUT_MS`）。adapter 送出 `gateway.voice_state` 失敗（daemon 回 error/false 或逾時）會立刻以 `VOICE_ERROR` 結束等待。

### 6.5 指令語意

| 指令 | 行為 |
| :--- | :--- |
| `music.pause` | 僅 `status==='playing'` 且目前曲目存在；呼叫 player pause、記錄暫停時刻、`status='paused'`。已暫停 → 成功 no-op（「音樂已經暫停（…）」）。其他狀態（含 `buffering`）→ `NO_ACTIVE_TRACK`。 |
| `music.resume` | 僅 `status==='paused'`；player unpause、累計暫停時間、`status='playing'`。已播放中 → 成功 no-op。其他 → `NO_ACTIVE_TRACK`。 |
| `music.skip` | 有目前曲目：停止 handle、殺 ffmpeg、`settled` 防止回呼；有下一首 → 立即開始（`status='buffering'`，reset idle 計時並重新評估佔用）；沒有 → `status='ended'` 並啟動/維持 `ended` 閒置計時（已連線時）。沒有目前曲目但佇列非空（`error` 狀態保留的佇列）→ 開始佇列下一首。兩者皆無 → `NO_ACTIVE_TRACK`。 |
| `music.stop` | 一律成功。取消進行中的解析（`CANCELLED` 給等待中的 play）、epoch+1（取消已排隊的 play）、殺 yt-dlp/ffmpeg、停 handle、清空目前與佇列、取消閒置計時、`backend.leave()`、`status = disabled/deps_missing/idle`、清除 `error`。訊息：有會話時「已停止播放、清空佇列並離開語音頻道。」/無會話但有工作時「已停止播放並清空佇列。」/沒事時「目前沒有播放中的音樂。」 |
| `music.clear` | 只清待播佇列，保留目前播放與語音連線；回 `removed_count`；訊息「已清空待播佇列（共 N 首）。」或「待播佇列已經是空的。」 |
| `music.remove({index})` | 只移除 `state.queue[index]`（0-based）；越界/負數 → `INVALID_INDEX`；非整數/缺欄位 → `INVALID_PARAMS`；不改目前播放；回 `removed:{title, requested_by}` 與 `removed_index`。 |
| `music.volume({volume})` | 有限數字 → 四捨五入 clamp 0–100；套用到目前 handle（含暫停中）；其他型別 → `INVALID_PARAMS`。 |
| `configure` | 重新套用設定/工具路徑/Bot 使用者 id；`enabled:false` → 若正在播放/連線/解析則停止、離開、清空並 `disabled`；工具缺失且沒有目前播放 → 停止/離開/清空並 `deps_missing`（有目前播放時不中斷當前音樂，只更新 `deps` 與後續阻擋）；工具恢復且無工作時回到 `idle`。 |

### 6.6 播放器事件與錯誤

- `@discordjs/voice` 的 `AudioPlayer` 使用 `NoSubscriberBehavior.Pause`、`maxMissedFrames:50`、`debug:false`；`createAudioResource(ffmpeg.stdout, {inputType: StreamType.Raw, inlineVolume:true, silencePaddingFrames:5})`。
- `AudioPlayerStatus.Playing` → `onPlaying()`：首次設定 `startedAt`，`buffering → playing`，emit `music.state`。
- 播放器 `Idle`（資源播完或串流關閉）→ `onEnded()`：清理 handle/ffmpeg（強殺）；**佇列非空 → 立即 `startTrack(next)`**（`status='buffering'`，不取消已啟動的空房計時）；佇列空 → `status='ended'`、`error=null`、啟動/維持 `ended` 閒置計時。
- ffmpeg 在播放器尚未回報 `Playing` 前以非零碼結束（或 spawn `error` 事件 / `spawn` 同步拋錯 / `backend.play` 拋錯）→ 此曲失敗：`status='error'`、`current=null`、`error=友善訊息`（含清理後的 ffmpeg stderr 摘要）、殺 handle/ffmpeg、啟動/維持閒置計時（已連線時）；**不自動跳下一首**（佇列保留；`skip` 可續播；新的 `play` 可直接再播）。若 ffmpeg 已開始播放後才非零結束，會等播放器排空並當作正常結束推進佇列。
- 播放器 `error` 事件 → `onError()`：立刻視為此曲失敗（同上）。
- `startTrack` 若同步失敗（spawn 拋錯、無 stdout、`backend.play` 拋錯），`music.play` 會以 `PLAYBACK_ERROR` 拒絕（錯誤狀態已反映在 `state`）。
- yt-dlp 失敗：`RESOLVE_FAILED`，訊息含 `sanitizeToolError` 摘要（例如「無法解析這首歌：Video unavailable」）；若目前有曲目在播，狀態不受影響；若沒有，狀態由 `resolving` 回到 `idle`/`ended`（已連線時）並清 `error`。

### 6.7 閒置與自動離場

計時器只有一個（`idle_disconnect_seconds`），附帶原因集合 `empty_channel`（空房）與 `ended`（佇列播完）：

- **啟動**：
  - 佇列播完/最後一首被 skip（仍有語音連線）→ `scheduleIdle('ended')`；`status='ended'` 直到計時到期或新點歌。
  - 加入語音成功後，若目前頻道沒有其他真人（排除 `bot_user_id` 自己；其他頻道/其他 guild 的人不算）→ `scheduleIdle('empty_channel')`。**播放中空房也照樣計時**（SPEC：「頻道內無其他成員…達 5 分鐘自動離場」）；到期會停止播放、清空佇列並離場。
  - 播放中，`voice.state` / `voice.snapshot` 讓活躍頻道的其他人數變為 0 → `scheduleIdle('empty_channel')`。
- **不重置**：計時器已在跑時再次 `scheduleIdle` 只加入原因，**不延長**截止時間；自動接續下一首（`onEnded → startTrack`）或 `onPlaying` **不會取消**空房計時。
- **取消**：`voice.state`/`voice.snapshot` 顯示有人進入活躍頻道（人數 > 0）→ 取消（含 `ended` 計時）；使用者明確的新 `play` 成功開始播放（`startTrack` 帶 `resetIdle`）或 `skip` 開始下一首 → 先取消，再 `evaluateOccupancy()`：若頻道當下仍無人（依最後已知的成員狀態），會重新啟動一個**全新的** `empty_channel` 計時；若有人則保持無計時。`stop`、切換頻道、離場、`shutdown` 一律清除。
- **到期**（`onIdleExpired`）：epoch+1、`stopInternal()`（取消解析、殺 yt-dlp/ffmpeg、清目前與佇列、取消計時、`backend.leave()`）、`status` 回到 `idle`/`deps_missing`/`disabled`、清除 `error`、emit `music.state`（`guild_id/channel_id=null`、`idle_remaining_seconds=null`）。
- `idle_remaining_seconds` 即時計算（`ceil((deadline-now)/1000)`；無計時器 = `null`）。`music.state` 輪詢時取得最新值；計時器啟動/取消/到期時會 emit 狀態事件。
- 空房判定完全依賴 daemon 提供的 `voice.snapshot` / `voice.state`：**daemon 必須在 configure 後送完整快照**，否則剛加入的頻道會被視為空房並於 `idle_disconnect_seconds` 後離場（若使用預設 300s，且有持續的 voice.state 更新通常仍可即時修正）。Bot 自己的狀態更新不算「其他人」。

---

## 7. 語音／DAVE 架構與**未實機驗證**事項

### 架構

- `DiscordVoiceBackend` 首次需要時才 `import('@discordjs/voice')`；`join` 以自訂 `adapterCreator`（`VoiceAdapterBridge`）呼叫 `joinVoiceChannel`，`daveEncryption:true` 啟用 DAVE E2EE。
- `VoiceAdapterBridge.createAdapter(guildId)` 回傳的 implementer：
  - `sendPayload(payload)`：只接受 `op===4` 且 `d.guild_id` 非空；同步回傳 stdout 是否可寫；非同步透過 `transport.sendVoiceState` 送 `gateway.voice_state` 請求。daemon 回 `false`/error 或逾時 → 觸發 `onSendFailure`，正在等待的 `join` 立即以 `VOICE_ERROR` 失敗。其他 opcode 或不合法 payload → 回 `false`，不送出。
  - `destroy()`：身分比對後清除目前 adapter slot（較新的連線不被舊 destroy 清除）。
- `feedVoiceState(data)`：**只有** `guild_id === 目前 adapter guild` 且 `user_id === bot_user_id` 的 `VOICE_STATE_UPDATE` 會傳給 `@discordjs/voice`（voice 連線需要 Bot 自己的 `session_id`/`channel_id`）；其他成員狀態只供引擎計算佔用。`bot_user_id` 未設定時不轉送。
- `feedVoiceServer(data)`：只轉送 `guild_id` 符合目前 adapter guild、且 `endpoint` 為字串或 `null` 的封包。voice server payload（含 `token`）**絕不寫入日誌、狀態或事件**。
- 日誌：`debug:false`（避免 @discordjs/voice 把封包內容印出）；`main.ts` 把 `console.*` 全部導向 stderr；voice 連線失敗只記清理過的原因（`sanitizeToolError` 截 200 字元）。
- `tsconfig` 以 `skipLibCheck:true` 處理 `@discordjs/voice` 的型別；`tsc --noEmit` 0 錯誤。

### 已在本環境驗證

- 相依安裝：`@discordjs/voice@0.19.2`、`@discordjs/opus@0.11.0`（prebuilt `opus.node`）、`@snazzah/davey@0.1.12` + `@snazzah/davey-win32-x64-msvc`（`davey.win32-x64-msvc.node`）。
- 原生模組可載入：`import('@discordjs/voice')` 成功，`generateDependencyReport()` 顯示 Opus/DAVE/OpenSSL AES-GCM 就緒；`@discordjs/opus` 可編碼 48kHz 立體聲 frame；`@snazzah/davey` 匯出 `DAVESession`。
- 純邏輯與協定：96 個單元/整合（注入 fake）測試全數通過；`dist/music-engine.mjs` 與 `src/main.ts` 皆可用 NDJSON 管線啟動、回應 `configure`/`music.state`/`music.ping`/錯誤請求、關閉 stdin 後正常退出。
- 真實子行程/網路/Discord 在此環境**無法**執行（沙箱禁止 spawn 外部程式且無 Bot/語音頻道）。

### **尚未實機驗證（上線前必做，SPEC M4 驗收）**

1. **真實語音頻道播放**：打包後在 Windows 以真實 Bot 加入語音頻道，確認 `@discordjs/voice` 完成 IP discovery、UDP、Opus 封包送出，DISCORD 端確實有聲音（yt-dlp → ffmpeg → AudioPlayer → voice UDP）。
2. **DAVE E2EE 握手**：`daveEncryption:true` 時與真實語音伺服器協商 DAVE 協定、金鑰交換與加密封包；需確認 `@snazzah/davey` 原生模組在散佈包內可被 `@discordjs/voice` 找到（optional 平台套件必須一起打包/保留）。
3. **真實 yt-dlp / ffmpeg**：`%LOCALAPPDATA%\MuseCord\bin\yt-dlp.exe`、`ffmpeg.exe` 由 Rust Shell 下載與 SHA-256 校驗；本引擎未實際執行過真實 yt-dlp 解析（YouTube 可能回傳 bot-check/需要 cookies/PO token/格式變動）或真實 ffmpeg 解碼 googlevideo 串流。請在實機安裝元件後以 `!play` 驗證；若 yt-dlp 回傳 `url` 缺失或 ffmpeg 不支援格式，會以 `RESOLVE_FAILED`/`PLAYBACK_ERROR` 呈現。
4. **Gateway op 4 橋接**：需與 daemon 的 `gateway.voice_state` 實作一起在真實 Gateway 上驗證（Bot 需有 `Connect`、`Speak`、`Use Voice Activity` 權限；`GUILD_VOICE_STATES` intent 4737）。權限不足/頻道不存在時引擎會回 `VOICE_ERROR` 並進 error 狀態；語音邀請連結由 daemon/UI 提供。
5. **程序樹回收**：`taskkill /PID <pid> /T /F` 在真實 Windows 上回收 ffmpeg/yt-dlp 子孫程序（含串流中途 skip/stop/自動離場）；單元測試只驗證了呼叫參數與 child.kill。
6. **散佈打包路徑**：daemon 在 Node 模式下找 `<repo>/sidecar/music-engine/dist/music-engine.mjs`（外部相依自 `sidecar/music-engine/node_modules` 解析）。若 daemon 以 SEA exe 執行，需依 daemon `resolveEngineCommand()` 的 bundledDirs 佈署 `node.exe` + `music-engine.mjs` + `node_modules`（或另做 `musecord-music-engine.exe`）。本套件未產生 exe；`dist/` 不進版控，發佈流程請先執行 `npm run build`。

---

## 8. 測試（`tests/music-engine/`）

`npm test`（在 `sidecar/music-engine`）→ 目前 **96 tests / 0 fail**。無需網路、Discord、真實 yt-dlp/ffmpeg 或子行程：

| 檔案 | 覆蓋 |
| :--- | :--- |
| `url-policy.test.ts` | URL 白名單/拒絕表（http、file、javascript、data、ftp、憑證、埠、EVIL 子網域、路徑、IP、localhost、轉址）、`-evil` 注入、控制字元、關鍵字 `ytsearch1:`、yt-dlp/ffmpeg 參數精確陣列、清理函式 |
| `policy.test.ts` | 權限矩陣、`max_queue_size`（播放中＋待播）、`max_per_user`（僅非 Owner 待播）、時長上限（等於上限/未知允許）、音量 clamp、格式化、config 正規化與 clamp |
| `tools.test.ts` | 工具路徑必須為絕對路徑且為存在的檔案（相對路徑/裸檔名/目錄/NUL 拒絕；暫存檔清理） |
| `resolver.test.ts` | yt-dlp spawn 參數與 shell:false/windowsHide、JSON 解析（直接、`entries`、`requested_downloads`、縮圖清單、live/未知時長）、壞 JSON/缺 URL、非零退出 stderr 清理（不洩漏 URL）、spawn throw/error、abort/timeout/killActive 程序樹強殺、stdout 過大保護 |
| `adapter.test.ts` | op 4 → `gateway.voice_state` 參數轉換、非 op4/不可寫拒絕、daemon 拒絕/錯誤 → onSendFailure、`feedVoiceState` 只轉 Bot 自己且目前 guild、`feedVoiceServer` 僅目前 guild 且不記錄 token、新舊 adapter slot 取代 |
| `protocol.test.ts` | NDJSON 分幀（跨 chunk、多行、CRLF、BOM、多位元 UTF-8 跨 chunk）、事件分派、無效 JSON/畸形訊息、handler 同步/非同步錯誤、plain error 不洩漏細節、通知、`engine:<n>` 請求/回應/錯誤/逾時、未知 id 忽略、stdin 結束與 onClose、EPIPE、過長行保護、close()、onEvent 例外 |
| `engine-basic.test.ts` | MusicState 形狀、configure 狀態轉換與原子性、token 不外洩（狀態/事件/日誌/結果）、關鍵字與 URL 播放完整流程與事件序列、精確 spawn 參數、惡意輸入零 spawn、停用/缺工具/動態缺檔、權限矩陣、`max_queue_size`、`max_per_user`（Owner 豁免）、時長上限、缺 `bot_user_id` |
| `engine-playback.test.ts` | pause/resume/volume/position 計算（含凍結、夾上限）、播放佇列自然結束→立即下一首→ended→閒置計時→離場、skip（含暫停中、最後一首、error 狀態續播）、remove/clear 不動目前播放與索引驗證、stop 各狀態與冪等、跨 guild/頻道切換（清空、通知、switched）、並行 play 序列化、yt-dlp 失敗不影響播放中/閒置恢復、shutdown |
| `engine-failures.test.ts` | 語音 join 失敗（error 狀態、友善訊息、後續恢復、非 EngineError 不洩漏）、解析中 stop（強殺 yt-dlp、取消排隊 play）、join 中 stop（CANCELLED、無殘留）、ffmpeg 提前失敗（含 stderr 清理）/spawn 同步失敗/async error 事件、error 保留佇列並可 skip 續播、空房計時（加入即計時、到期停止播放並離場）、自動接續不重置計時、到期前新點歌取消並在空房時重新計時、`voice.snapshot`/`voice.state` 佔用計算、voice server 轉送且不洩漏 token |

`helpers.ts` 提供 `FakeTimers`（手動時鐘）、`FakeProcesses`/`FakeChild`（可注入行為的 spawn 假物件）、`FakeVoiceBackend`/`FakePlaybackHandle`（觸發 `Playing`/`Ended`/`Error`、延遲/拒絕 join）與 `createHarness()`；引擎的所有副作用（backend、process runner、timer、now、fileAvailable、emit、log）都可注入，因此測試不碰真實系統資源。

---

## 9. 整合備註（給 daemon／Shell 開發者）

- daemon 的 `normalizeMusicState`（`sidecar/daemon/src/music.ts`）目前未保留 `idle_remaining_seconds`（也未列入其 `MusicState` 型別）；若 App 音樂頁要顯示「N 秒後自動離場」倒數，請把此欄位加入 daemon 正規化與型別。其他欄位名稱/型別皆已對齊。
- `music.remove` 的 `index` 是 **0-based**（`state.queue[i].index`）；App/daemon 若 UI 顯示 1-based 編號，請在呼叫前轉換。
- `music.state` 請求目前忽略 `params`；daemon 可送 `{}`。
- 引擎的 `music.play` 在 `deps_missing`/`disabled` 時**不會 spawn**；daemon 現行會在呼叫前先以 `refreshDeps()` 擋掉，兩層防護一致。
- daemon `MusicManager` 的逾時：`music.play` 30s、`music.state` 5s、其他動作 15s；引擎內部解析 25s＋join 15s，最長可到 40s，若 daemon 的 play 逾時早於引擎完成，daemon 會回報失敗但引擎仍可能稍後完成播放並以 `music.state` 事件更新——建議 daemon 將 play 逾時維持 ≥ 30s 並以事件為準（目前 30s 可接受）。
- `engine.ready` 觸發的第二次 `configure` 是冪等的：不會重置目前播放/佇列/音量（明確音量會被保留）；若當時正在等待 `resolving`/`connecting_voice`，設定更新不會改動狀態。
- daemon 若想降低 `voice.state` 流量，仍須至少：轉送 Bot 自己的 `VOICE_STATE_UPDATE` 與目前 guild 的 `VOICE_SERVER_UPDATE`，以及所有影響「活躍頻道人數」的狀態（可只在 configure 後送一次完整 snapshot，之後僅在成員進出時送事件；但引擎的 snapshot 會整體取代佔用者表，請確保 snapshot 完整包含所有追蹤中的 guild）。
