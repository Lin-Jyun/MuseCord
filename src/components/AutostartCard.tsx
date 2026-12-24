import { useEffect, useState } from "react";
import { Power } from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText } from "../defaults";

interface AutostartCardProps {
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

export function AutostartCard({ onToast }: AutostartCardProps) {
  /** null = 尚未讀到 Windows 的設定 */
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    api
      .getAutostart()
      .then(setEnabled)
      .catch((err) => onToast("error", "讀取開機自動啟動設定失敗", errorText(err)));
    // 只在開啟設定頁時讀一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleChange(next: boolean) {
    setBusy(true);
    try {
      const saved = await api.setAutostart(next);
      setEnabled(saved);
      onToast(
        "ok",
        "已更新開機自動啟動",
        saved ? "下次登入 Windows 時，MuseCord 會在系統匣自動啟動。" : "MuseCord 不會再隨 Windows 啟動。"
      );
    } catch (err) {
      onToast("error", "儲存開機自動啟動失敗", errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card form-stack" role="group" aria-labelledby="autostart-title">
      <h2 id="autostart-title" className="card-title">
        <Power size={18} aria-hidden="true" />
        開機自動啟動
      </h2>
      <label className="checkbox-option" htmlFor="autostart-enabled">
        <input
          id="autostart-enabled"
          type="checkbox"
          checked={enabled ?? false}
          disabled={busy || enabled === null}
          onChange={(e) => void handleChange(e.target.checked)}
        />
        <span>
          <strong>登入 Windows 時自動啟動 MuseCord</strong>
          <br />
          <span className="field-hint">
            預設關閉。啟動後只會出現在系統匣，不會跳出視窗；要讓 Bot 一起上線，請同時開啟「啟動 MuseCord 時自動連線 Bot」。
          </span>
        </span>
      </label>
    </div>
  );
}
