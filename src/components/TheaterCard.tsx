import { useEffect, useState, type FormEvent } from "react";
import { Copy, MonitorPlay } from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText } from "../defaults";
import type { Config, StatusSnapshot } from "../types";

interface TheaterCardProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onRefresh: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

export function TheaterCard({ config, status, onRefresh, onToast }: TheaterCardProps) {
  const saved = config?.theater;
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [url, setUrl] = useState(saved?.url ?? "");
  const [appId, setAppId] = useState(saved?.app_id ?? "");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setEnabled(saved?.enabled ?? false);
    setUrl(saved?.url ?? "");
    setAppId(saved?.app_id ?? "");
  }, [saved?.enabled, saved?.url, saved?.app_id]);

  const live = status?.theater;
  const badge = !saved?.enabled
    ? { label: "未開啟", className: "badge-neutral" }
    : live?.error
    ? { label: "連線失敗", className: "badge-err" }
    : live?.connected
    ? { label: `已連線 · ${live.viewers} 人觀看`, className: "badge-ok" }
    : { label: "點歌時自動連線", className: "badge-info" };

  async function run(title: string, action: () => Promise<void>) {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "此設定需要 MuseCord 桌面殼層。");
      return;
    }
    setBusy(true);
    try {
      await action();
    } catch (err) {
      onToast("error", title, errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSave(e: FormEvent) {
    e.preventDefault();
    void run("儲存影片畫面設定失敗", async () => {
      await api.setConfig({
        theater: { enabled, url: url.trim() || null, app_id: appId.trim() || null },
      });
      await onRefresh();
      onToast("ok", "已儲存影片畫面設定", enabled ? "下次點歌時，Bot 會附上「一起看畫面」連結。" : "影片畫面已關閉。");
    });
  }

  return (
    <form className="card form-stack" aria-labelledby="theater-title" onSubmit={handleSave} noValidate>
      <h2 id="theater-title" className="card-title">
        <MonitorPlay size={18} aria-hidden="true" />
        一起看畫面（實驗功能）
        <span className={`badge ${badge.className}`}>{badge.label}</span>
      </h2>
      <p className="field-hint">
        點歌後 Bot 會附上連結，按一下就能在語音通話裡看同步的影片（影片靜音，聲音來自 Bot）。影片由你的電腦上傳，會使用網路頻寬；轉送影片可能違反
        YouTube 服務條款，建議只和朋友自用。
      </p>
      {live?.error && saved?.enabled && (
        <div className="callout callout-warn" role="status">
          <div className="callout-body">{live.error}</div>
        </div>
      )}
      <label className="checkbox-option" htmlFor="theater-enabled">
        <input
          id="theater-enabled"
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <span>點歌時提供影片畫面</span>
      </label>
      <div className="field">
        <label htmlFor="theater-url">影片 Worker 網址（僅允許 https://）</label>
        <input
          id="theater-url"
          type="url"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://musecord-theater.<your-subdomain>.workers.dev"
          value={url}
          disabled={busy}
          onChange={(e) => setUrl(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="theater-app-id">Discord Application ID</label>
        <input
          id="theater-app-id"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          maxLength={20}
          value={appId}
          disabled={busy}
          onChange={(e) => setAppId(e.target.value)}
        />
        <span className="field-hint">
          開啟 Activities 的 app。設定步驟請見 <span className="mono">theater/README.md</span>。
        </span>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "處理中…" : "儲存"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            void run("複製失敗", async () => {
              await api.copyTheaterToken();
              onToast("ok", "已複製 THEATER_TOKEN", "請貼到 Worker 的 secret；30 秒後會自動清除剪貼簿。");
            })
          }
        >
          <Copy size={15} aria-hidden="true" />
          複製 Worker 用 THEATER_TOKEN
        </button>
      </div>
    </form>
  );
}
