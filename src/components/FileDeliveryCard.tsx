import { useEffect, useState, type FormEvent } from "react";
import { FileUp } from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText } from "../defaults";
import type { Config, StatusSnapshot } from "../types";

interface FileDeliveryCardProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

function badgeFor(saved: boolean, relayMode: boolean, supported: boolean | null | undefined): { label: string; className: string } {
  if (!saved) return { label: "未開啟", className: "badge-neutral" };
  if (!relayMode) return { label: "只在 Muse 中繼模式有作用", className: "badge-warn" };
  if (supported === false) return { label: "Worker 需要更新", className: "badge-warn" };
  if (supported !== true) return { label: "等待確認 Worker 版本", className: "badge-info" };
  return { label: "已開啟", className: "badge-ok" };
}

export function FileDeliveryCard({ config, status, onConfigUpdated, onToast }: FileDeliveryCardProps) {
  const saved = config?.relay?.files?.enabled ?? false;
  const supported = status?.relay?.files?.supported;
  const [enabled, setEnabled] = useState(saved);
  const [busy, setBusy] = useState(false);

  useEffect(() => setEnabled(saved), [saved]);

  const badge = badgeFor(saved, config?.muse?.kind === "relay", supported);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "此設定需要 MuseCord 桌面殼層。");
      return;
    }
    setBusy(true);
    try {
      onConfigUpdated(await api.setConfig({ relay: { files: { enabled } } }));
      onToast("ok", "已儲存傳送檔案設定", enabled ? "之後的新訊息會套用這個設定。" : "已關閉，還沒送出的檔案不會送出。");
    } catch (err) {
      onToast("error", "儲存傳送檔案設定失敗", errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form-stack" aria-labelledby="file-delivery-title" onSubmit={handleSave} noValidate>
      <h2 id="file-delivery-title" className="card-title">
        <FileUp size={18} aria-hidden="true" />
        傳送檔案
        <span className={`badge ${badge.className}`}>{badge.label}</span>
      </h2>
      <p className="field-hint">
        Muse 做好檔案後，由 Bot 私訊給你。只有你本人能用；一次最多 5 個檔案，合計 20 MB。檔案送出後由 Discord 保存，要自行刪除訊息。
      </p>
      {saved && (
        <div className={`callout ${supported === false ? "callout-warn" : "callout-info"}`} role="status">
          <div className="callout-body">
            第一次開啟後要做兩件事：在 <span className="mono">relay/</span> 目錄重新執行{" "}
            <span className="mono">npx wrangler deploy</span>，再把{" "}
            <span className="mono">docs/muse-relay-setup.md</span> 的提示詞重新貼給 Muse。
          </div>
        </div>
      )}
      <label className="checkbox-option" htmlFor="file-delivery-enabled">
        <input
          id="file-delivery-enabled"
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <span>讓 Muse 傳送檔案</span>
      </label>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "處理中…" : "儲存傳送檔案設定"}
        </button>
      </div>
    </form>
  );
}
