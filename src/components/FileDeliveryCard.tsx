import { useEffect, useRef, useState, type FormEvent } from "react";
import { Files } from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText } from "../defaults";
import type { AccessConfig, Config, FilesConfig, StatusSnapshot } from "../types";

interface FileDeliveryCardProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const DEFAULTS: Required<FilesConfig> = {
  enabled: false,
  allow_guests: false,
  guest_approval: true,
  guest_daily_limit: 3,
  receive: false,
  storage: false,
  guest_storage: false,
};

const guestsOn = (f: Required<FilesConfig>) => f.enabled && f.allow_guests;

/** Worker 支援目前開啟的每一項功能嗎？null 表示還不知道。 */
function workerSupport(saved: Required<FilesConfig>, status: StatusSnapshot | null): boolean | null {
  const files = status?.relay?.files;
  const needed = [
    ...(saved.enabled ? [files?.supported] : []),
    ...(guestsOn(saved) ? [files?.guests] : []),
    ...(saved.receive ? [files?.receive] : []),
    ...(saved.storage ? [files?.storage] : []),
    // 還不知道支不支援 !協作 時，不影響其他功能的標籤。
    ...(saved.enabled && files?.collab === false ? [false] : []),
  ];
  if (needed.includes(false)) return false;
  return needed.every((v) => v === true) ? true : null;
}

function badgeFor(saved: boolean, relayMode: boolean, supported: boolean | null): { label: string; className: string } {
  if (!saved) return { label: "未開啟", className: "badge-neutral" };
  if (!relayMode) return { label: "只在 Muse 中繼模式有作用", className: "badge-warn" };
  if (supported === false) return { label: "Worker 需要更新", className: "badge-warn" };
  if (supported !== true) return { label: "等待確認 Worker 版本", className: "badge-info" };
  return { label: "已開啟", className: "badge-ok" };
}

function includedText(access: AccessConfig | undefined): string {
  const friends = access?.friends.enabled ? access.friends.user_ids.length : 0;
  const channels = access?.public_channels.enabled ? access.public_channels.channel_ids.length : 0;
  return friends + channels > 0
    ? `目前包含：朋友白名單 ${friends} 人、公開頻道 ${channels} 個`
    : "目前沒有開放任何人，請先到『讓其他人使用』設定。";
}

export function FileDeliveryCard({ config, status, onConfigUpdated, onToast }: FileDeliveryCardProps) {
  const saved: Required<FilesConfig> = { ...DEFAULTS, ...config?.relay?.files };
  const [enabled, setEnabled] = useState(saved.enabled);
  const [allowGuests, setAllowGuests] = useState(saved.allow_guests);
  const [approval, setApproval] = useState(saved.guest_approval);
  const [limit, setLimit] = useState(String(saved.guest_daily_limit));
  const [receive, setReceive] = useState(saved.receive);
  const [storage, setStorage] = useState(saved.storage);
  const [guestStorage, setGuestStorage] = useState(saved.guest_storage);
  const [busy, setBusy] = useState(false);
  const approvalDialogRef = useRef<HTMLDialogElement>(null);
  const fingerprintDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setEnabled(saved.enabled);
    setAllowGuests(saved.allow_guests);
    setApproval(saved.guest_approval);
    setLimit(String(saved.guest_daily_limit));
    setReceive(saved.receive);
    setStorage(saved.storage);
    setGuestStorage(saved.guest_storage);
  }, [
    saved.enabled,
    saved.allow_guests,
    saved.guest_approval,
    saved.guest_daily_limit,
    saved.receive,
    saved.storage,
    saved.guest_storage,
  ]);

  const anySaved = saved.enabled || saved.receive || saved.storage;
  const supported = workerSupport(saved, status);
  const badge = badgeFor(anySaved, config?.muse?.kind === "relay", supported);
  const guests = enabled && allowGuests;
  const limitNumber = Number(limit);
  const limitValid = Number.isInteger(limitNumber) && limitNumber >= 1 && limitNumber <= 20;
  const draft: Required<FilesConfig> = {
    enabled,
    allow_guests: allowGuests,
    guest_approval: approval,
    // 停用中的欄位改不了，不能因為它擋住儲存。
    guest_daily_limit: limitValid ? limitNumber : saved.guest_daily_limit,
    receive,
    storage,
    guest_storage: guestStorage,
  };

  async function save() {
    setBusy(true);
    try {
      onConfigUpdated(await api.setConfig({ relay: { files: draft } }));
      setLimit(String(draft.guest_daily_limit));
      onToast(
        "ok",
        "已儲存檔案設定",
        saved.enabled && !enabled
          ? "已關閉傳送，還沒送出的檔案不會送出。"
          : guestsOn(saved) && !guests
          ? "已停止開放給其他人，他們還沒送出的檔案不會送出。"
          : "之後的新訊息會套用這個設定。"
      );
    } catch (err) {
      onToast("error", "儲存檔案設定失敗", errorText(err));
    } finally {
      setBusy(false);
      approvalDialogRef.current?.close();
    }
  }

  async function clearFingerprints() {
    setBusy(true);
    try {
      const { deleted } = await api.clearFileFingerprints();
      onToast("ok", "已清除檔案指紋", `已清除 ${deleted} 筆。`);
    } catch (err) {
      onToast("error", "清除檔案指紋失敗", errorText(err));
    } finally {
      setBusy(false);
      fingerprintDialogRef.current?.close();
    }
  }

  function requireDesktop(): boolean {
    if (isTauriRuntime()) return true;
    onToast("info", "僅限桌面應用程式", "此設定需要 MuseCord 桌面殼層。");
    return false;
  }

  function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!requireDesktop()) return;
    if (guests && !limitValid) {
      onToast("warn", "每人每天次數無效", "請輸入 1 至 20 之間的整數。");
      return;
    }
    // 關閉確認時要問；之前就已關閉、現在才開放給其他人或開啟儲存空間時也要問。
    if (!approval && (saved.guest_approval || (guests && !guestsOn(saved)) || (storage && !saved.storage))) {
      approvalDialogRef.current?.showModal();
      return;
    }
    void save();
  }

  return (
    <form className="card form-stack" aria-labelledby="file-delivery-title" onSubmit={handleSave} noValidate>
      <h2 id="file-delivery-title" className="card-title">
        <Files size={18} aria-hidden="true" />
        檔案
        <span className={`badge ${badge.className}`}>{badge.label}</span>
      </h2>
      <p className="field-hint">傳送、接收和儲存空間可以分開開啟。</p>
      {anySaved && (
        <div className={`callout ${supported === false ? "callout-warn" : "callout-info"}`} role="status">
          <div className="callout-body">
            第一次開啟任何一項後，都要做兩件事：在{" "}
            <span className="mono">relay/</span> 目錄重新執行 <span className="mono">npx wrangler deploy</span>，再把{" "}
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
      <div className="option-children">
        <span className="field-hint">
          {guestsOn(saved)
            ? "Muse 做好檔案後，由 Bot 私訊給提問的人。"
            : "Muse 做好檔案後，由 Bot 私訊給你。只有你本人能用；"}
          一次最多 5 個檔案，合計 20 MB。檔案送出後由 Discord 保存，要自行刪除訊息。
        </span>
        <label className={`checkbox-option${enabled ? "" : " is-disabled"}`} htmlFor="file-delivery-guests">
          <input
            id="file-delivery-guests"
            type="checkbox"
            checked={allowGuests}
            disabled={busy || !enabled}
            onChange={(e) => setAllowGuests(e.target.checked)}
          />
          <span>也讓其他人使用</span>
        </label>
        {guests && (
          <>
            <span className="field-hint">{includedText(config?.access)}</span>
            <div className="callout callout-warn">
              <div className="callout-body">
                Muse 會在存有你資料的雲端電腦上替他們做檔案。MuseCord 會檢查檔案，但圖片內容和改寫過的私人資訊檢查不出來。請先用另一個帳號測試，並只開放給信任的人。
              </div>
            </div>
          </>
        )}
        <div className="option-children">
          <label className={`checkbox-option${guests ? "" : " is-disabled"}`} htmlFor="file-delivery-approval">
            <input
              id="file-delivery-approval"
              type="checkbox"
              checked={approval}
              disabled={busy || !guests}
              aria-describedby="file-delivery-approval-hint"
              onChange={(e) => setApproval(e.target.checked)}
            />
            <span>每次送出前都先讓我確認（建議保持開啟）</span>
          </label>
          <span id="file-delivery-approval-hint" className="field-hint">
            關閉後，沒有發現問題的檔案會直接送給對方；圖片、影音、讀不懂的檔案，或含有電話、Email 的檔案，仍會先問你。
          </span>
          {guests && (
            <span className="field-hint">
              Bot 會私訊你「送出」和「不要送」按鈕。Bot 連線中按鈕才有作用；Discord 應用程式如果設定了 Interactions Endpoint URL，按鈕也不會有作用。
            </span>
          )}
          <div className="field">
            <label htmlFor="file-delivery-limit">每人每天最多幾次（1–20）</label>
            <input
              id="file-delivery-limit"
              type="text"
              inputMode="numeric"
              value={limit}
              disabled={busy || !guests}
              aria-invalid={guests && !limitValid}
              aria-describedby="file-delivery-limit-hint"
              onChange={(e) => setLimit(e.target.value)}
            />
            <span id="file-delivery-limit-hint" className="field-hint">
              預設 3 次，以 24 小時計算；其他人合計最多 20 次。
            </span>
          </div>
        </div>
        <span className="field-hint">
          用 <span className="mono">!協作</span> 也能要檔案：朋友的 Muse 只提供文字內容，檔案由你的 Muse 製作。其他人要這樣用，這裡的「也讓其他人使用」和「朋友的 Muse 代答」的「其他人也能用 <span className="mono">!協作</span>」都要開啟。
        </span>
      </div>
      <label className="checkbox-option" htmlFor="file-receive">
        <input
          id="file-receive"
          type="checkbox"
          checked={receive}
          disabled={busy}
          aria-describedby="file-receive-hint"
          onChange={(e) => setReceive(e.target.checked)}
        />
        <span>接收我傳的檔案（PDF、Word、試算表、程式碼等，每個最大 20 MB，只限你本人）</span>
      </label>
      <div className="option-children">
        <span id="file-receive-hint" className="field-hint">
          在伺服器頻道傳的檔案，頻道裡的人都看得到；私人文件請用私訊傳。
        </span>
      </div>
      <label className="checkbox-option" htmlFor="file-storage">
        <input
          id="file-storage"
          type="checkbox"
          checked={storage}
          disabled={busy}
          aria-describedby="file-storage-hint"
          onChange={(e) => setStorage(e.target.checked)}
        />
        <span>儲存空間：讓 Muse 保存檔案</span>
      </label>
      <div className="option-children">
        <span id="file-storage-hint" className="field-hint">
          檔案存在 Muse 的雲端電腦，不是備份，重要文件請另外留一份。關閉後不會刪除已保存的檔案。
        </span>
        {storage && !receive && (
          <span className="field-hint">要存你自己傳的檔案，請一併開啟「接收我傳的檔案」。</span>
        )}
        <label className={`checkbox-option${storage && guests ? "" : " is-disabled"}`} htmlFor="file-guest-storage">
          <input
            id="file-guest-storage"
            type="checkbox"
            checked={guestStorage}
            disabled={busy || !storage || !guests}
            onChange={(e) => setGuestStorage(e.target.checked)}
          />
          <span>其他人也有自己的區塊（只放替他們做的檔案）</span>
        </label>
        {storage && guests && (
          <div className="callout callout-warn">
            <div className="callout-body">
              分區不是上鎖，Muse 本身讀得到全部區塊。開啟後，請先只開放你的另一個帳號，確認套不出別人的檔案，再開放給其他人。
            </div>
          </div>
        )}
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => requireDesktop() && fingerprintDialogRef.current?.showModal()}
          >
            清除檔案指紋
          </button>
        </div>
      </div>
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "處理中…" : "儲存檔案設定"}
        </button>
      </div>

      <dialog
        ref={approvalDialogRef}
        className="confirm-dialog"
        aria-labelledby="file-approval-title"
        aria-describedby="file-approval-desc"
        onCancel={() => setApproval(true)}
      >
        <h3 id="file-approval-title">不再每次確認？</h3>
        <p id="file-approval-desc">
          {storage ? "儲存空間會存放你的私人文件。關閉確認後" : "關閉後"}
          ，檢查沒有發現問題的檔案會直接送給對方，你不會先看到。改寫過的私人資訊檢查不出來。確定要關閉嗎？
        </p>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={busy}
            onClick={() => {
              setApproval(true);
              approvalDialogRef.current?.close();
            }}
          >
            取消
          </button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void save()}>
            確定關閉
          </button>
        </div>
      </dialog>

      <dialog
        ref={fingerprintDialogRef}
        className="confirm-dialog"
        aria-labelledby="file-fingerprint-title"
        aria-describedby="file-fingerprint-desc"
      >
        <h3 id="file-fingerprint-title">清除檔案指紋？</h3>
        <p id="file-fingerprint-desc">
          MuseCord 用指紋擋下和你或別人相同的檔案。清除後，先前的檔案不再受這項保護，取回時也要重新確認。確定要清除嗎？
        </p>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={busy}
            onClick={() => fingerprintDialogRef.current?.close()}
          >
            取消
          </button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void clearFingerprints()}>
            確定清除
          </button>
        </div>
      </dialog>
    </form>
  );
}
