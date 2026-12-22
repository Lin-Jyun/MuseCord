# musecord-theater（一起看畫面，實驗功能）

點歌時，Bot 會附上一個連結；在語音通話裡按一下，就能看到與 Bot 歌聲同步的影片。

Discord 不允許 Bot 帳號開直播，也不允許一般 app 內嵌 YouTube 播放器，所以這裡用的是 Discord Activity：影片片段由你的電腦取得，經過這個 Worker 送進 Activity。它與 `musecord-relay`（聊天、看圖）完全分開，出錯不影響其他功能。

> **使用前請注意**
> - 不經 YouTube 播放器轉送影片，可能違反 YouTube 服務條款。功能預設關閉，建議只和朋友自用。
> - 影片由你的電腦上傳（480p，一般 MV 約 0.5–1 Mbps）。多人同時看會共用同一份。
> - 未驗證的 app 只有擁有者、開發團隊與受邀的測試員能開啟（最多 50 位測試員，伺服器須少於 25 人）。

## 設定

1. **部署 Worker**
   ```powershell
   cd theater
   npm install
   npx wrangler login
   npx wrangler deploy                      # 記下印出的 https://musecord-theater.<子網域>.workers.dev
   npx wrangler secret put THEATER_TOKEN    # 貼上 MuseCord「音樂」分頁的「複製 Worker 用 THEATER_TOKEN」
   ```
2. **建立 Discord app**（[開發者後台](https://discord.com/developers/applications)）
   - **OAuth2 → Redirects**：填 `https://127.0.0.1` 並儲存（Discord 要求的占位網址）。
   - **Activities → URL Mappings**：`/` 指向 `musecord-theater.<子網域>.workers.dev`（不含 `https://`）。
   - **Activities → Settings**：開啟 **Enable Activities**。
   - **App Testers**：輸入朋友的 Discord 使用者名稱邀請，對方接受後才看得到畫面。
   - 在 **General Information** 複製 **Application ID**。不需要 Bot Token 或 Client Secret。
3. **MuseCord「音樂」分頁 → 一起看畫面**：填入 Worker 網址與 Application ID，勾選後儲存。

## 運作方式

| 路徑 | 誰用 | 說明 |
| :--- | :--- | :--- |
| `GET /daemon`（WebSocket） | MuseCord | 需要 `Authorization: Bearer THEATER_TOKEN`；只在音樂進入語音頻道時由電腦主動連出 |
| `GET /ws`（WebSocket） | 觀眾 | 歌名、進度、待播清單 |
| `GET /video/<曲目>.mp4`、`.webm` | 觀眾 | H.264 與 VP9（Discord 桌面版可能無法解碼 H.264）；只接受 Range，每次最多 1 MiB；Worker 記憶體暫存 32 MiB，不落地保存 |
| `GET /thumb/<曲目>` | 觀眾 | 封面，只會向 `i*.ytimg.com` 取得 |

- **誰看得到**：連結帶有隨機鑰匙，每個語音頻道不同，MuseCord 重新啟動後更換。用連結開啟的 Activity，同一場的其他人可直接加入。
- **不會送出**：點歌者的名稱與 ID、YouTube 簽章網址、任何 Discord 金鑰。
- **同步**：以實際送進 Discord 的音訊位置為準；小誤差微調影片速度，超過 1 秒才跳轉。
- 影片無法播放時改為顯示封面，音樂不受影響。
