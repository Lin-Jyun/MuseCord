import { useEffect, useRef, useState, type FormEvent } from "react";
import { Copy, Handshake, RefreshCw } from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText } from "../defaults";
import type { Config, FallbackConfig, StatusSnapshot } from "../types";

interface FriendFallbackCardProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const DEFAULTS: FallbackConfig = {
  enabled: false,
  friend_name: "朋友",
  allow_dm: false,
  collab_guests: false,
  wait_seconds: 180,
  daily_limit: 20,
};

/** 朋友的 Muse 每 15 秒來領一次，超過 2 分鐘沒來就當作離線。 */
const ONLINE_MS = 120_000;

function badgeFor(saved: FallbackConfig, status: StatusSnapshot | null): { label: string; className: string } {
  const friend = status?.relay?.friend;
  if (!saved.enabled) return { label: "未開啟", className: "badge-neutral" };
  if (friend?.supported === false || friend?.collab === false) return { label: "Worker 需要更新", className: "badge-warn" };
  if (friend?.token_set === false) return { label: "Worker 尚未設定金鑰", className: "badge-warn" };
  if (!friend?.last_seen_at) return { label: "等待朋友的 Muse 連線", className: "badge-info" };
  return Date.now() - Date.parse(friend.last_seen_at) < ONLINE_MS
    ? { label: "朋友的 Muse 在線", className: "badge-ok" }
    : { label: `朋友的 Muse 離線（最後上線 ${new Date(friend.last_seen_at).toLocaleString()}）`, className: "badge-warn" };
}

export function FriendFallbackCard({ config, status, onConfigUpdated, onToast }: FriendFallbackCardProps) {
  const saved = { ...DEFAULTS, ...config?.relay?.fallback };
  const [enabled, setEnabled] = useState(saved.enabled);
  const [name, setName] = useState(saved.friend_name);
  const [allowDm, setAllowDm] = useState(saved.allow_dm);
  const [collabGuests, setCollabGuests] = useState(saved.collab_guests ?? false);
  const [wait, setWait] = useState(String(saved.wait_seconds));
  const [limit, setLimit] = useState(String(saved.daily_limit));
  const [busy, setBusy] = useState(false);
  const rotateDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setEnabled(saved.enabled);
    setName(saved.friend_name);
    setAllowDm(saved.allow_dm);
    setCollabGuests(saved.collab_guests ?? false);
    setWait(String(saved.wait_seconds));
    setLimit(String(saved.daily_limit));
  }, [saved.enabled, saved.friend_name, saved.allow_dm, saved.collab_guests, saved.wait_seconds, saved.daily_limit]);

  const badge = badgeFor(saved, status);
  const relayMode = config?.muse?.kind === "relay";

  async function run(failTitle: string, action: () => Promise<void>) {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "此設定需要 MuseCord 桌面殼層。");
      return;
    }
    setBusy(true);
    try {
      await action();
    } catch (err) {
      onToast("error", failTitle, errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSave(e: FormEvent) {
    e.preventDefault();
    void run("儲存代答設定失敗", async () => {
      const updated = await api.setConfig({
        relay: {
          fallback: {
            enabled,
            friend_name: name.trim(),
            allow_dm: allowDm,
            collab_guests: collabGuests,
            wait_seconds: Number(wait),
            daily_limit: Number(limit),
          },
        },
      });
      onConfigUpdated(updated);
      onToast("ok", "已儲存代答設定", enabled ? "之後的新訊息會套用這個設定。" : "已關閉，新訊息不會再轉交。");
    });
  }

  return (
    <form className="card form-stack" aria-labelledby="friend-fallback-title" onSubmit={handleSave} noValidate>
      <h2 id="friend-fallback-title" className="card-title">
        <Handshake size={18} aria-hidden="true" />
        朋友的 Muse 代答
        <span className={`badge ${badge.className}`}>{badge.label}</span>
      </h2>
      <p className="field-hint">
        你的 Muse 太久沒回覆時（例如額度用完），把你的訊息交給朋友的 Muse 回答，並標明是誰代答。只轉交你本人的文字訊息，不含人設、記憶與前文；附圖或附檔案的訊息，以及其他人的一般訊息都不會轉交。
      </p>
      {!relayMode && (
        <div className="callout callout-info">
          <div className="callout-body">這個功能只在「Muse 中繼」模式下有作用。</div>
        </div>
      )}
      {saved.enabled && (status?.relay?.friend?.supported === false || status?.relay?.friend?.collab === false) && (
        <div className="callout callout-warn" role="status">
          <div className="callout-body">
            目前的 Worker 版本太舊，還不能使用{status.relay.friend.supported === false ? "代答與" : ""}{" "}
            <span className="mono">!協作</span>。請在 <span className="mono">relay/</span> 目錄重新執行{" "}
            <span className="mono">npx wrangler deploy</span>。
          </div>
        </div>
      )}
      <div className="callout callout-warn">
        <div className="callout-body">
          請先取得朋友同意：代答會用掉對方的額度，對方也看得到轉交的訊息。Muse 條款沒有明說是否允許這種用法，雙方帳號都要承擔風險。
        </div>
      </div>
      <label className="checkbox-option" htmlFor="fallback-enabled">
        <input
          id="fallback-enabled"
          type="checkbox"
          checked={enabled}
          disabled={busy}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <span>我的 Muse 沒回覆時，交給朋友的 Muse</span>
      </label>
      <label className="checkbox-option" htmlFor="fallback-dm">
        <input
          id="fallback-dm"
          type="checkbox"
          checked={allowDm}
          disabled={busy}
          onChange={(e) => setAllowDm(e.target.checked)}
        />
        <span>我私訊 Bot 的內容也可以轉交（朋友會看得到）</span>
      </label>
      <label className="checkbox-option" htmlFor="fallback-collab-guests">
        <input
          id="fallback-collab-guests"
          type="checkbox"
          checked={collabGuests}
          disabled={busy}
          onChange={(e) => setCollabGuests(e.target.checked)}
        />
        <span>
          其他人也能用 <span className="mono">!協作</span>（他們的問題會交給朋友的 Muse，最多用掉每日上限的一半；請先取得朋友同意）
        </span>
      </label>
      <div className="field">
        <label htmlFor="fallback-name">朋友的名稱（1–20 字，會顯示在代答訊息上）</label>
        <input
          id="fallback-name"
          type="text"
          autoComplete="off"
          maxLength={20}
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="grid-2" style={{ marginBottom: 0 }}>
        <div className="field">
          <label htmlFor="fallback-wait">等待多久才轉交（秒，60–480）</label>
          <input
            id="fallback-wait"
            type="text"
            inputMode="numeric"
            value={wait}
            disabled={busy}
            onChange={(e) => setWait(e.target.value)}
          />
          <span className="field-hint">預設 180 秒。你的 Muse 還在處理時會再等，最多 8 分鐘。</span>
        </div>
        <div className="field">
          <label htmlFor="fallback-limit">每天最多代答幾則（1–100）</label>
          <input
            id="fallback-limit"
            type="text"
            inputMode="numeric"
            value={limit}
            disabled={busy}
            onChange={(e) => setLimit(e.target.value)}
          />
          <span className="field-hint">預設 20 則，以 24 小時計算。</span>
        </div>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "處理中…" : "儲存代答設定"}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            void run("複製失敗", async () => {
              await api.copyFriendToken();
              onToast("ok", "已複製 FRIEND_TOKEN", "請貼到 Worker 的 secret，並用私人管道交給朋友；30 秒後會自動清除剪貼簿。");
            })
          }
        >
          <Copy size={15} aria-hidden="true" />
          複製 FRIEND_TOKEN（30 秒自動清除）
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => rotateDialogRef.current?.showModal()}>
          <RefreshCw size={15} aria-hidden="true" />
          換一把新金鑰
        </button>
      </div>
      <span className="field-hint">
        Discord 指令：<span className="mono">!協作 問題</span> 會先請教朋友的 Muse，再由你的 Muse 整合答案；
        <span className="mono">!私密 問題</span>（只有你能用）不會轉給朋友的 Muse，但頻道裡的人仍看得到。
      </span>
      <span className="field-hint">
        用 <span className="mono">!協作</span> 也能要檔案：朋友的 Muse 只提供文字內容，檔案由你的 Muse 製作。要先在「檔案」開啟「讓 Muse 傳送檔案」；其他人要這樣用，那裡的「也讓其他人使用」和這裡的「其他人也能用 <span className="mono">!協作</span>」都要開啟。
      </span>
      <span className="field-hint">
        設定步驟與給朋友的提示詞見 <span className="mono">docs/friend-muse-setup.md</span>。
      </span>

      <dialog
        ref={rotateDialogRef}
        className="confirm-dialog"
        aria-labelledby="friend-rotate-title"
        aria-describedby="friend-rotate-desc"
      >
        <h3 id="friend-rotate-title">要換一把新的 FRIEND_TOKEN 嗎？</h3>
        <p id="friend-rotate-desc">
          換新後，請重新設定 Worker 的 <span className="mono">FRIEND_TOKEN</span>，舊金鑰才會失效；朋友也要改用新的金鑰。
        </p>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" autoFocus onClick={() => rotateDialogRef.current?.close()}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() =>
              void run("換新金鑰失敗", async () => {
                await api.rotateFriendToken();
                rotateDialogRef.current?.close();
                onToast("ok", "已換新 FRIEND_TOKEN", "請按「複製」取得新金鑰，並更新 Worker 與朋友那邊。");
              })
            }
          >
            確認換新
          </button>
        </div>
      </dialog>
    </form>
  );
}
