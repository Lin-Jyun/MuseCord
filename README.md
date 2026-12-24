# MuseCord

[繁體中文](#繁體中文) | [English](#english)

> **Download / 下載安裝檔**：[GitHub Releases](https://github.com/Lin-Jyun/MuseCord/releases/latest) (`MuseCord_*_x64-setup.exe`, Windows 10 / 11 x64)

---

## 繁體中文

**Windows 桌面版 Discord × Muse AI 控制台**（Tauri v2 ＋ React ＋ Cloudflare Worker 中繼 ＋ 獨立音樂引擎）。  
透過圖形介面完成 Discord Bot 設定、Windows 憑證金庫保管、AI 娘人設切換、多伺服器白名單、雙層隱私防護、受控記憶管理、即時思考進度、YouTube 音樂播放、朋友白名單／公開頻道控管、Cloudflare Worker 中繼對接與簽章自動更新。

### 核心特色

- **多元 AI 串接模式**
  - **Muse 中繼模式**：透過免費 Cloudflare Worker 雙向中繼（SQLite Durable Object），讓雲端 Muse 代理主動領取訊息與回覆（本機不開對外連接埠）。
  - **OpenAI 相容 API / 本機 Ollama**：支援任意 OpenAI Chat Completions 介面（如 `http://127.0.0.1:11434/v1/chat/completions` 或雲端 API）。
  - **Mock 測試模式**：不接 AI 先驗證 Discord Bot 連線與回覆流程。
- **看圖**：@Bot 或私訊時附上圖片（PNG／JPG／WebP／GIF，最多 4 張、每張 10 MB），AI 就能查看並分析。圖片要和 @Bot 在同一則訊息；中繼模式需重新部署 Worker，並重新貼上[最新提示詞](docs/muse-relay-setup.md)，API 模式的模型要支援看圖並能讀取圖片網址。
- **朋友的 Muse 代答（預設關閉）**：你的 Muse 太久沒回覆時（例如額度用完），把你的文字訊息交給朋友的 Muse 回答，並標明是誰代答。需朋友同意並重新部署 Worker，見[設定說明](docs/friend-muse-setup.md)。
- **傳送檔案（預設關閉）**：請 Muse 做 PDF、簡報、試算表等檔案，做好後由 Bot 私訊給提問的人，一次最多 5 個檔案，合計 20 MB。預設只有 Owner 能用，也可以另外開放給朋友白名單與公開頻道；給其他人的檔案會先在你的電腦上檢查，發現金鑰、卡號等資料就攔下，其他的預設要你按「送出」才會傳給對方。可以改成沒有發現問題的檔案直接送出，有疑慮的仍會先問你。用 `!協作` 也能做檔案，朋友的 Muse 只提供文字內容。僅限中繼模式，需重新部署 Worker，並重新貼上[最新提示詞](docs/muse-relay-setup.md)。
- **讀取你傳的檔案（預設關閉）**：在 Discord 附上 PDF、Word、試算表、程式碼等檔案，Muse 就能讀取並回答。只限 Owner，每個最大 20 MB，和圖片合計最多 4 個。在伺服器頻道傳的檔案，頻道裡的人都看得到，私人文件請用私訊傳。僅限中繼模式，需重新部署 Worker，並重新貼上[最新提示詞](docs/muse-relay-setup.md)。
- **儲存空間（預設關閉）**：請 Muse 把檔案保存在它的雲端電腦，之後再列出、取回或刪除。你有自己的區塊；也可以讓其他人各有一個區塊，只放 Muse 替他們做的檔案。這不是備份，分區也不是上鎖：Muse 本身讀得到全部，MuseCord 另外會擋下和你或別人完全相同的檔案，並預設在送給其他人之前先問你。開放給其他人前，請先用另一個帳號測試。僅限中繼模式，需重新部署 Worker，並重新貼上[最新提示詞](docs/muse-relay-setup.md)。
- **AI 娘人設切換**：內建 8 種同人人設（ChatGPT、Claude、Gemini、DeepSeek、Grok、通義千問、Kimi、豆包），支援編輯、自訂與 `!人設` 指令切換。
- **安全預設與權限最小化（Default Deny）**
  - 預設鎖定多伺服器白名單（最多 20 個）＋僅 Owner 可用；不申請特權 Intent。
  - 金鑰（Discord Bot Token、API Key、中繼金鑰）皆存放於 **Windows 憑證管理員（Credential Manager）**；自訂敏感詞清單以 **Windows DPAPI（CurrentUser）** 加密保存。
- **雙層隱私防護與受控記憶**
  - 公開頻道提示詞收緊＋本機出站硬攔截（PII、自訂敏感詞、密鑰格式）。
  - 支援 `owner_dm_only`／`owner_only`／`readonly` 寫入策略、一鍵鎖定與 AI 記憶提議審核佇列。
- **獨立 YouTube 音樂引擎**：`music-engine` 子行程（`@discordjs/voice` + DAVE E2EE + Opus + `yt-dlp` + `ffmpeg` + `deno`），引擎崩潰不影響文字 Bot。
- **一起看畫面（實驗功能，預設關閉）**：點歌時附上連結，在語音通話裡看與歌聲同步的影片。需自行部署獨立的 Worker，見 [theater/README.md](theater/README.md)。
- **系統匣常駐與簽章自動更新**：關閉主視窗自動縮小至系統匣，可選擇開機自動啟動（預設關閉），並定時檢查 GitHub Releases 簽章更新。

### 系統架構（Muse 中繼模式）

```mermaid
flowchart LR
    DC["Discord 伺服器 / Owner 私訊"] <-->|"Gateway WSS + REST"| MC["MuseCord (Windows 桌面端)<br/>權限過濾 · 人設 · 金庫 · 冪等紀錄"]
    MC -->|"主動連出 (DAEMON_TOKEN)"| CF["Cloudflare Worker Relay<br/>SQLite Durable Object"]
    MUSE["Muse 雲端代理"] -->|"主動連出 (MUSE_TOKEN)"| CF
```

### 原始碼結構

| 路徑 | 說明 |
| :--- | :--- |
| `src/` | React + TypeScript 桌面控制台前端 |
| `src-tauri/` | Tauri v2 (Rust) 原生外殼（憑證金庫、隱私、系統匣、更新器、側載管理） |
| `sidecar/daemon/` | 核心 Discord Daemon（Gateway、權限過濾、人設、冪等、隱私攔截、記憶管理、中繼用戶端） |
| `sidecar/music-engine/` | 獨立 YouTube 音樂播放引擎（`@discordjs/voice` + DAVE） |
| `relay/` | Cloudflare Worker 雙向中繼（含 Durable Object SQLite 與 [部署說明](relay/README.md)） |
| `theater/` | 「一起看畫面」的 Discord Activity 與獨立 Cloudflare Worker（[設定說明](theater/README.md)） |
| `docs/muse-relay-setup.md` | Cloudflare Worker 中繼設定教學 |
| `assets/brand/` | MuseCord Logo 與 Banner 品牌圖示 |
| `tests/` | `daemon`、`music-engine` 與 `relay` 的單元與整合測試 |

> **說明**：預先編譯的大型二進位檔（如 `musecord-daemon-*.exe`、`node.exe`）與編譯快取（`src-tauri/target/`）不包含於 Git 倉庫中。一般使用者請直接從 [GitHub Releases](https://github.com/Lin-Jyun/MuseCord/releases/latest) 下載安裝檔。

### 快速開始（部署 Cloudflare Worker 中繼）

```powershell
cd relay
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put DAEMON_TOKEN
npx wrangler secret put MUSE_TOKEN
```

詳細端點與協定說明請參閱 [relay/README.md](relay/README.md)。

### 常見指令

- **人設**：`!人設`
- **記憶**：`!記憶`、`!記住 <內容>`、`!忘記 <關鍵字>`
- **朋友的 Muse**：`!協作 <問題>`（先請教朋友的 Muse，再由你的 Muse 整合答案）、`!私密 <問題>`（這則不轉給朋友的 Muse）
- **音樂**：`!play <關鍵字或網址>`（`!p` / `!點歌`）、`!pause`、`!resume`、`!skip`、`!stop`、`!queue`、`!volume <0-100>`

### 感謝

- **柏廷**（[@oihowlks](https://github.com/oihowlks)）：協助測試「朋友的 Muse 代答」，並用自己的 Muse 參與實測。

### 授權條款

本專案採用 [MIT License](LICENSE) 開源授權。背景程式包含的第三方軟體與授權條款見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## English

**Windows Desktop Discord × Muse AI Control Panel** (Tauri v2 + React + Cloudflare Worker Relay + Standalone Music Engine).  
A desktop GUI to configure your Discord Bot, securely store credentials in Windows Credential Manager, switch AI personas, manage multi-guild allowlists, enforce dual-layer privacy protection, govern AI memory, stream real-time thinking progress, play YouTube music in voice channels, connect to a Cloudflare Worker relay, and receive signed auto-updates.

### Key Features

- **Flexible AI Backends**
  - **Muse Relay Mode**: Outbound-only bidirectional relay via a free Cloudflare Worker (SQLite Durable Object) — no open ports required on your PC.
  - **OpenAI-Compatible API / Local Ollama**: Works with any OpenAI Chat Completions endpoint (e.g., `http://127.0.0.1:11434/v1/chat/completions`).
  - **Mock Mode**: Test Discord connectivity and reply flows before connecting an AI backend.
- **Friend's Muse as Backup (off by default)**: When your Muse stays silent for too long (for example, out of quota), your text message goes to a friend's Muse instead, and the reply says who answered. Needs your friend's consent and an updated relay Worker; see the [setup guide](docs/friend-muse-setup.md) (Chinese).
- **File Delivery (off by default)**: Ask Muse for a PDF, slides, a spreadsheet or another file, and the bot sends it by DM to the person who asked, up to 5 files and 20 MB in total per reply. Owner only by default; you can also open it to your friend allowlist and public channels. Files for other people are checked on your PC first: anything with keys, card numbers or similar data is blocked, and by default the rest is sent only after you press the Send button (「送出」). You can let files with no findings go out directly; questionable ones still ask you. `!協作` (ask a friend's Muse first) can end in a file too; the friend's Muse only supplies text. Relay mode only; needs an updated relay Worker and the [latest prompt](docs/muse-relay-setup.md) (Chinese) pasted into Muse again.
- **Reading Your Files (off by default)**: Attach a PDF, Word document, spreadsheet, source code or another file in Discord and Muse can read it and answer. Owner only, up to 20 MB each and 4 attachments per message including images. Files posted in a server channel are visible to everyone there, so send private documents by DM. Relay mode only; needs an updated relay Worker and the [latest prompt](docs/muse-relay-setup.md) (Chinese) pasted into Muse again.
- **Storage (off by default)**: Ask Muse to keep files on its cloud computer and list, fetch or delete them later. You have your own area; other people can each get one too, holding only the files Muse made for them. It is not a backup, and areas are not locks: Muse itself can read all of them. MuseCord also blocks files identical to yours or another person's, and by default asks you before anything goes to someone else. Test with a second account before opening it to others. Relay mode only; needs an updated relay Worker and the [latest prompt](docs/muse-relay-setup.md) (Chinese) pasted into Muse again.
- **Persona Switching**: 8 built-in fan-made AI personas (ChatGPT, Claude, Gemini, DeepSeek, Grok, Qwen, Kimi, Doubao), fully editable with custom personas and `!人設` switching.
- **Security by Default (Default Deny)**
  - Multi-guild allowlist (up to 20 guilds) locked to the Owner by default; no privileged intents required.
  - Secrets (Discord Bot Token, API Key, relay tokens) live in **Windows Credential Manager**, while custom sensitive keywords are encrypted with **Windows DPAPI (CurrentUser)**.
- **Dual-Layer Privacy Guard & Controlled Memory**
  - Stricter public-channel prompts plus a local outbound hard blocker (PII, custom sensitive terms, API keys/tokens).
  - Memory write policies (`owner_dm_only` / `owner_only` / `readonly`), one-click lock, and an approval queue for AI-proposed memories.
- **Standalone YouTube Music Engine**: Isolated `music-engine` sidecar (`@discordjs/voice` + DAVE E2EE + Opus + `yt-dlp` + `ffmpeg` + `deno`) so engine crashes never affect the text bot.
- **Watch Along (experimental, off by default)**: Song requests come with a link that opens the video inside the voice call, in sync with the bot's audio. Needs your own separate Worker; see [theater/README.md](theater/README.md) (Chinese).
- **System Tray & Signed Auto-Updates**: Minimizes to the system tray on close, can start with Windows (off by default), and checks GitHub Releases for signed updates.

### Architecture (Muse Relay Mode)

```mermaid
flowchart LR
    DC["Discord Guilds / Owner DM"] <-->|"Gateway WSS + REST"| MC["MuseCord (Windows Desktop)<br/>Access Control · Personas · Vault · Idempotency"]
    MC -->|"Outbound (DAEMON_TOKEN)"| CF["Cloudflare Worker Relay<br/>SQLite Durable Object"]
    MUSE["Muse Cloud Agent"] -->|"Outbound (MUSE_TOKEN)"| CF
```

### Repository Structure

| Path | Description |
| :--- | :--- |
| `src/` | React + TypeScript desktop UI |
| `src-tauri/` | Tauri v2 (Rust) native shell (credential vault, privacy, tray, updater, sidecar manager) |
| `sidecar/daemon/` | Core Discord daemon (Gateway, access control, personas, idempotency, privacy guard, memory, relay client) |
| `sidecar/music-engine/` | Standalone YouTube music playback engine (`@discordjs/voice` + DAVE) |
| `relay/` | Cloudflare Worker relay with SQLite Durable Object (see [relay/README.md](relay/README.md)) |
| `theater/` | Discord Activity and separate Cloudflare Worker for Watch Along ([setup](theater/README.md)) |
| `docs/muse-relay-setup.md` | Cloudflare Worker relay setup guide |
| `assets/brand/` | MuseCord logo and banner brand assets |
| `tests/` | Unit & integration tests for `daemon`, `music-engine`, and `relay` |

> **Note**: Large prebuilt binaries (e.g., `musecord-daemon-*.exe`, `node.exe`) and build caches (`src-tauri/target/`) are excluded from Git. End users should download the installer from [GitHub Releases](https://github.com/Lin-Jyun/MuseCord/releases/latest).

### Quick Start (Deploy Cloudflare Worker Relay)

```powershell
cd relay
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put DAEMON_TOKEN
npx wrangler secret put MUSE_TOKEN
```

See [relay/README.md](relay/README.md) for full endpoint and protocol documentation.

### Forking Note

If you fork this repository and publish your own builds, update `plugins.updater.endpoints` and `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.

### Acknowledgements

- **柏廷** ([@oihowlks](https://github.com/oihowlks)): helped test the friend's Muse backup, live, with their own Muse.

### License

Licensed under the [MIT License](LICENSE). Third-party software in the background program and its licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
