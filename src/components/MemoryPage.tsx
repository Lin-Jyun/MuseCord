import { useCallback, useEffect, useRef, useState } from "react";
import {
  Cloud,
  Database,
  Hourglass,
  Info,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText, resolveMemoryConfig } from "../defaults";
import type {
  Config,
  MemoryAdminResult,
  MemoryCloudAction,
  MemoryConfig,
  MemoryEntry,
  MemoryScope,
  MemorySource,
  MemoryStatus,
  MemoryWritePolicy,
  StatusSnapshot,
} from "../types";

interface MemoryPageProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onRefresh: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const MAX_CONTENT = 500;
const MAX_ENTRIES_LIMIT = 300;

const WRITE_POLICY_META: Record<
  MemoryWritePolicy,
  { label: string; description: string }
> = {
  owner_dm_only: {
    label: "僅 Owner 私訊可寫",
    description:
      "最安全（預設）：只允許 Owner 在私訊中寫入記憶；所有伺服器頻道（包含 Owner 在公開頻道說的話）一律不可寫入。",
  },
  owner_only: {
    label: "Owner 私訊與白名單伺服器可寫",
    description:
      "Owner 在私訊與白名單伺服器皆可寫入；朋友與公開訪客仍永遠禁止讀寫記憶。",
  },
  readonly: {
    label: "AI 不自動寫入（readonly）",
    description:
      "任何對話都不會觸發 AI 自動寫入或提議記憶；Owner 的 !記住／!忘記 與本頁管理仍可使用（要連人工指令都凍結請用一鍵鎖定）。",
  },
};

const SCOPE_LABEL: Record<MemoryScope, string> = {
  owner_private: "僅 Owner 私訊",
  guild_safe: "公開可用",
};

const SOURCE_LABEL: Record<MemorySource, string> = {
  manual: "手動新增",
  discord_cmd: "Discord 指令",
  proposed: "AI 提議",
};

const STATUS_LABEL: Record<MemoryStatus, string> = {
  approved: "已啟用",
  pending: "待審核",
  disabled: "已停用",
};

const STATUS_BADGE: Record<MemoryStatus, string> = {
  approved: "badge-ok",
  pending: "badge-warn",
  disabled: "badge-neutral",
};

const STATUS_TABS: Array<{ value: MemoryStatus | "all"; label: string }> = [
  { value: "approved", label: "已啟用" },
  { value: "pending", label: "待審核" },
  { value: "disabled", label: "停用" },
  { value: "all", label: "全部" },
];

const ADMIN_ACTION_LABEL: Record<MemoryCloudAction, string> = {
  list: "查詢雲端記憶",
  forget: "遺忘指定記憶",
  sync_policy: "同步寫入策略",
};

const WRITE_POLICY_VALUES: MemoryWritePolicy[] = [
  "owner_dm_only",
  "owner_only",
  "readonly",
];

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("zh-TW", {
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

/** 嘗試把 Muse 回傳的雲端記憶資料整理成易讀清單；無法辨識時回傳 null（改用 JSON 預覽）。 */
function extractReadableItems(data: unknown): string[] | null {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) {
    if (data.length === 0) return [];
    const out: string[] = [];
    for (const item of data) {
      if (typeof item === "string") {
        out.push(item);
        continue;
      }
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const text =
          rec.content ?? rec.text ?? rec.memory ?? rec.summary ?? rec.value ?? rec.title;
        if (typeof text === "string") {
          out.push(text);
          continue;
        }
      }
      return null;
    }
    return out;
  }
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    for (const key of ["entries", "memories", "items", "results", "data"]) {
      if (key in rec) {
        const nested = extractReadableItems(rec[key]);
        if (nested !== null) return nested;
      }
    }
  }
  return null;
}

function AdminDataView({ data }: { data: unknown }) {
  const items = extractReadableItems(data);
  if (items && items.length === 0) {
    return <p className="field-hint">Muse 回報目前沒有雲端記憶條目。</p>;
  }
  if (items) {
    return (
      <ul className="cloud-data-list">
        {items.map((text, index) => (
          <li key={index}>{text}</li>
        ))}
      </ul>
    );
  }
  return (
    <pre className="code-box mono cloud-result-json">
      {JSON.stringify(data, null, 2)}
    </pre>
  );
}

export function MemoryPage({
  config,
  status,
  onConfigUpdated,
  onRefresh,
  onToast,
}: MemoryPageProps) {
  const savedMemory = resolveMemoryConfig(config?.memory);
  const savedPolicy = savedMemory.write_policy;

  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<MemoryStatus | "all">("approved");
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | "all">("all");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // 寫入權限與審核策略
  const [writePolicy, setWritePolicy] = useState<MemoryWritePolicy>(savedMemory.write_policy);
  const [requireApproval, setRequireApproval] = useState(
    savedMemory.require_approval_for_proposed
  );
  const [maxEntries, setMaxEntries] = useState(String(savedMemory.max_entries));
  const [injectInGuild, setInjectInGuild] = useState(savedMemory.inject_in_guild_channels);
  const [policyBusy, setPolicyBusy] = useState<"save" | "lock" | null>(null);

  // 手動新增
  const [newScope, setNewScope] = useState<MemoryScope>("owner_private");
  const [newContent, setNewContent] = useState("");
  const [creating, setCreating] = useState(false);

  // 行內編輯
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editScope, setEditScope] = useState<MemoryScope>("owner_private");

  // 刪除確認
  const [deleteTarget, setDeleteTarget] = useState<MemoryEntry | null>(null);
  const deleteDialogRef = useRef<HTMLDialogElement>(null);

  // 雲端記憶治理
  const [forgetTarget, setForgetTarget] = useState("");
  const [busyAdmin, setBusyAdmin] = useState<MemoryCloudAction | null>(null);
  const [cloudRequestId, setCloudRequestId] = useState<string | null>(null);
  const [pendingAdminAction, setPendingAdminAction] = useState<MemoryCloudAction | null>(null);
  const [adminResult, setAdminResult] = useState<MemoryAdminResult | null>(null);

  useEffect(() => {
    if (!config) return;
    const m = resolveMemoryConfig(config.memory);
    setWritePolicy(m.write_policy);
    setRequireApproval(m.require_approval_for_proposed);
    setMaxEntries(String(m.max_entries));
    setInjectInGuild(m.inject_in_guild_channels);
  }, [config]);

  const loadEntries = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!isTauriRuntime()) return;
      setLoading(true);
      try {
        const res = await api.listMemories();
        setEntries(Array.isArray(res?.entries) ? res.entries : []);
        setHasLoaded(true);
        setLoadError(null);
      } catch (err) {
        const msg = errorText(err);
        setLoadError(msg);
        if (!opts?.silent) {
          onToast("error", "讀取記憶庫失敗", msg);
        }
      } finally {
        setLoading(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  useEffect(() => {
    const dialog = deleteDialogRef.current;
    if (!dialog) return;
    if (deleteTarget && !dialog.open) {
      dialog.showModal();
    } else if (!deleteTarget && dialog.open) {
      dialog.close();
    }
  }, [deleteTarget]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void api
      .onMemoryAdminResult((res) => {
        if (cancelled) return;
        setAdminResult(res);
        if (res.ok) {
          onToast(
            "ok",
            "雲端記憶治理完成",
            res.detail || `已收到 Muse 回報（請求 ${res.request_id}），結果僅顯示於本面板。`
          );
        } else {
          onToast(
            "warn",
            "雲端記憶治理未完成",
            res.detail || `Muse 回報失敗（請求 ${res.request_id}）。`
          );
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [onToast]);

  const approvedCount = hasLoaded
    ? entries.filter((e) => e.status === "approved").length
    : status?.memory?.approved_count ?? 0;
  const pendingCount = hasLoaded
    ? entries.filter((e) => e.status === "pending").length
    : status?.memory?.pending_count ?? 0;
  // 鎖定是獨立的持久化欄位（memory.locked），不會改動 write_policy，重啟後解鎖一定能還原原策略。
  const memoryLocked = savedMemory.locked;
  const policyIsReadonly = memoryLocked || savedPolicy === "readonly";

  const pendingEntries = entries.filter((e) => e.status === "pending");
  const counts: Record<MemoryStatus | "all", number> = {
    all: entries.length,
    approved: entries.filter((e) => e.status === "approved").length,
    pending: pendingEntries.length,
    disabled: entries.filter((e) => e.status === "disabled").length,
  };
  const visibleEntries = entries.filter((entry) => {
    if (tab !== "all" && entry.status !== tab) return false;
    if (scopeFilter !== "all" && entry.scope !== scopeFilter) return false;
    return true;
  });

  function isBusy(key: string): boolean {
    return busyKey === key;
  }

  async function saveMemorySettings(
    next: MemoryConfig,
    title: string,
    body: string,
    mode: "save" | "lock"
  ): Promise<boolean> {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "記憶設定需要 MuseCord 桌面殼層與背景服務。");
      return false;
    }
    setPolicyBusy(mode);
    try {
      const updated = await api.setConfig({ memory: next });
      onConfigUpdated(updated);
      onToast("ok", title, body);
      await onRefresh();
      return true;
    } catch (err) {
      onToast("error", "儲存記憶設定失敗", errorText(err));
      return false;
    } finally {
      setPolicyBusy(null);
    }
  }

  async function handleSavePolicy(e: React.FormEvent) {
    e.preventDefault();
    const parsedMax = Number(maxEntries);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > MAX_ENTRIES_LIMIT) {
      onToast(
        "warn",
        "記憶條目上限無效",
        `上限須為 1 至 ${MAX_ENTRIES_LIMIT} 之間的整數（預設 100）。`
      );
      return;
    }
    const next: MemoryConfig = {
      write_policy: writePolicy,
      locked: savedMemory.locked,
      require_approval_for_proposed: requireApproval,
      max_entries: parsedMax,
      inject_in_guild_channels: injectInGuild,
    };
    await saveMemorySettings(
      next,
      "已儲存記憶設定",
      "新的寫入權限與審核策略已套用；可於下方「同步寫入策略」立即通知 Muse。",
      "save"
    );
  }

  async function handleToggleLock() {
    if (policyBusy !== null) return;
    const current = resolveMemoryConfig(config?.memory);
    if (current.locked) {
      await saveMemorySettings(
        { ...current, locked: false },
        "已解除記憶鎖定",
        `寫入策略維持「${WRITE_POLICY_META[current.write_policy].label}」。`,
        "lock"
      );
    } else {
      await saveMemorySettings(
        { ...current, locked: true },
        "已鎖定記憶庫",
        "AI 不會自動寫入，Discord 的 !記住／!忘記 也暫停使用，記憶庫維持零異動。",
        "lock"
      );
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const content = newContent.trim();
    if (!content) {
      onToast("warn", "請輸入記憶內容", "手動新增的記憶不可為空白。");
      return;
    }
    if (content.length > MAX_CONTENT) {
      onToast("warn", "記憶內容過長", `記憶內容不可超過 ${MAX_CONTENT} 字。`);
      return;
    }
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "新增記憶需要 MuseCord 桌面殼層與背景服務。");
      return;
    }
    setCreating(true);
    try {
      await api.createMemory({ scope: newScope, content });
      setNewContent("");
      setTab("approved");
      setScopeFilter("all");
      onToast(
        "ok",
        "已新增記憶",
        newScope === "guild_safe"
          ? "已存為「公開可用」：在伺服器頻道可被注入，請勿放入私人資訊。"
          : "已存為「僅 Owner 私訊」：不會注入任何伺服器頻道。"
      );
      await loadEntries({ silent: true });
      await onRefresh();
    } catch (err) {
      onToast("error", "新增記憶失敗", errorText(err));
    } finally {
      setCreating(false);
    }
  }

  function startEdit(entry: MemoryEntry) {
    setEditingId(entry.id);
    setEditContent(entry.content);
    setEditScope(entry.scope);
  }

  function cancelEdit() {
    setEditingId(null);
    setEditContent("");
  }

  async function handleSaveEdit(entry: MemoryEntry) {
    const content = editContent.trim();
    if (!content) {
      onToast("warn", "記憶內容不可為空", "請輸入要儲存的記憶內容。");
      return;
    }
    if (content.length > MAX_CONTENT) {
      onToast("warn", "記憶內容過長", `記憶內容不可超過 ${MAX_CONTENT} 字。`);
      return;
    }
    const key = `edit:${entry.id}`;
    setBusyKey(key);
    try {
      await api.updateMemory({ id: entry.id, content, scope: editScope });
      setEditingId(null);
      setEditContent("");
      onToast("ok", "已儲存記憶變更", "內容與使用範圍已更新。");
      await loadEntries({ silent: true });
      await onRefresh();
    } catch (err) {
      onToast("error", "儲存記憶變更失敗", errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSetStatus(entry: MemoryEntry, nextStatus: MemoryStatus) {
    const key = `${nextStatus}:${entry.id}`;
    setBusyKey(key);
    try {
      await api.updateMemory({ id: entry.id, status: nextStatus });
      onToast(
        "ok",
        nextStatus === "approved" ? "已啟用記憶" : "已停用記憶",
        nextStatus === "approved"
          ? "此記憶會依使用範圍重新注入對話。"
          : "此記憶已停用，不會再被注入任何對話。"
      );
      await loadEntries({ silent: true });
      await onRefresh();
    } catch (err) {
      onToast("error", "更新記憶狀態失敗", errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApprove(entry: MemoryEntry, scope: MemoryScope) {
    const key = `approve:${entry.id}`;
    setBusyKey(key);
    try {
      await api.updateMemory({ id: entry.id, status: "approved", scope });
      onToast(
        "ok",
        scope === "owner_private" ? "已核准（私訊專用）" : "已核准（公開可用）",
        scope === "owner_private"
          ? "已啟用，且只會注入 Owner 私訊，不會出現在伺服器頻道。"
          : "已啟用，且可在白名單伺服器頻道注入；請確認內容不含私人資訊。"
      );
      await loadEntries({ silent: true });
      await onRefresh();
    } catch (err) {
      onToast("error", "核准記憶失敗", errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmDelete() {
    const target = deleteTarget;
    if (!target) return;
    const key = `delete:${target.id}`;
    setBusyKey(key);
    try {
      await api.deleteMemory(target.id);
      if (editingId === target.id) cancelEdit();
      setDeleteTarget(null);
      onToast(
        "info",
        target.status === "pending" ? "已拒絕並刪除待審核記憶" : "已刪除記憶",
        target.status === "pending"
          ? "AI 提議的這則記憶已被拒絕，不會生效或再進入審核佇列。"
          : "此記憶已從本機受控記憶庫永久移除。"
      );
      await loadEntries({ silent: true });
      await onRefresh();
    } catch (err) {
      onToast("error", "刪除記憶失敗", errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCloudAction(action: MemoryCloudAction) {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "雲端記憶治理需要 MuseCord 桌面殼層與 Muse 中繼。");
      return;
    }
    let target: string | undefined;
    if (action === "forget") {
      const t = forgetTarget.trim();
      if (!t) {
        onToast(
          "warn",
          "請輸入要遺忘的目標",
          "請描述想從 Muse 雲端長期記憶移除的內容、主題或關鍵字。"
        );
        return;
      }
      target = t;
    }
    setBusyAdmin(action);
    try {
      const res = await api.memoryCloudAction(target ? { action, target } : { action });
      setCloudRequestId(res.request_id);
      setPendingAdminAction(action);
      setAdminResult(null);
      if (action === "forget") setForgetTarget("");
      onToast(
        "info",
        "已送出雲端治理指令",
        `請求編號 ${res.request_id}。Muse 回報結果只會顯示在本面板，不會發送到 Discord。`
      );
    } catch (err) {
      const msg = errorText(err);
      const notConfigured = /not_configured|尚未設定|未設定|not configured/i.test(msg);
      onToast(
        notConfigured ? "warn" : "error",
        notConfigured ? "尚未設定 Muse 中繼，無法送出雲端指令" : "送出雲端治理指令失敗",
        notConfigured
          ? `${msg} 請先至「權限與連線設定 → Muse 中繼」完成 Worker 設定。`
          : msg
      );
    } finally {
      setBusyAdmin(null);
    }
  }

  return (
    <section aria-labelledby="memory-heading">
      <div className="page-header">
        <div>
          <h1 id="memory-heading" className="page-title">
            記憶管理
          </h1>
          <p className="page-subtitle">
            管理本機受控記憶庫、審核 AI 提議，並透過 Muse 中繼治理雲端記憶
          </p>
        </div>

        <div className="memory-summary" aria-label="記憶庫摘要">
          <div className="summary-chip">
            <span className="summary-label">已核准</span>
            <strong className="summary-value mono">{approvedCount}</strong>
          </div>
          <div className={`summary-chip${pendingCount > 0 ? " is-warn" : ""}`}>
            <span className="summary-label">待審核</span>
            <strong className="summary-value mono">{pendingCount}</strong>
          </div>
          <div className={`summary-chip${policyIsReadonly ? " is-locked" : ""}`}>
            <span className="summary-label">寫入狀態</span>
            <strong className="summary-value summary-value-sm">
              {policyIsReadonly ? "唯讀" : "可寫"}
            </strong>
          </div>
        </div>
      </div>

      {!isTauriRuntime() && (
        <div className="callout callout-warn" role="status">
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>一般瀏覽器預覽模式</strong>
            <div>
              記憶庫、敏感詞金庫與音樂引擎需要 MuseCord 桌面殼層；預覽模式不會載入或修改任何本機資料。
            </div>
          </div>
        </div>
      )}

      <div className="callout callout-info" role="note">
        <Info size={18} aria-hidden="true" />
        <div className="callout-body">
          <strong>非 Owner 永遠不可讀寫記憶；伺服器頻道只會注入「公開可用」的記憶</strong>
          <div>
            本機受控記憶庫採「寫入權限硬鎖定 ＋ 人工審核 ＋
            分級注入」。AI 提議的內容不會自動生效，Owner
            手動新增或 Discord <span className="mono">!記住</span> 才會直接啟用。所有變更僅儲存在本機資料庫。
          </div>
        </div>
      </div>

      <form
        className="card form-stack"
        aria-labelledby="memory-policy-title"
        onSubmit={handleSavePolicy}
        noValidate
      >
        <h2 id="memory-policy-title" className="card-title">
          <ShieldCheck size={18} aria-hidden="true" />
          寫入權限與審核策略
        </h2>

        <div className={`lock-banner${policyIsReadonly ? " is-locked" : ""}`}>
          <div className="lock-banner-text">
            <strong>
              {memoryLocked
                ? `記憶庫目前已鎖定（解除後恢復：${WRITE_POLICY_META[savedPolicy].label}）`
                : `目前寫入策略：${WRITE_POLICY_META[savedPolicy].label}`}
            </strong>
            <p className="field-hint">
              一鍵鎖定會設定 <span className="mono">memory.locked</span>：AI 不自動寫入、
              <span className="mono">!記住</span>／<span className="mono">!忘記</span> 也暫停；寫入策略本身不變，解除鎖定（包含重新啟動後）一定會回到原本的策略。
            </p>
          </div>
          <button
            type="button"
            className={`btn${memoryLocked ? "" : " btn-primary"}`}
            disabled={policyBusy !== null || !config}
            onClick={() => void handleToggleLock()}
          >
            {memoryLocked ? (
              <LockOpen size={16} aria-hidden="true" />
            ) : (
              <Lock size={16} aria-hidden="true" />
            )}
            {policyBusy === "lock"
              ? "套用中…"
              : memoryLocked
              ? "解除鎖定"
              : "一鍵鎖定"}
          </button>
        </div>

        <div className="field">
          <label htmlFor="memory-write-policy">記憶寫入策略（write_policy）</label>
          <select
            id="memory-write-policy"
            name="memory_write_policy"
            value={writePolicy}
            disabled={policyBusy !== null}
            onChange={(e) => setWritePolicy(e.target.value as MemoryWritePolicy)}
          >
            {WRITE_POLICY_VALUES.map((value) => (
              <option key={value} value={value}>
                {value} — {value === "owner_dm_only" ? "預設：" : ""}
                {WRITE_POLICY_META[value].label}
              </option>
            ))}
          </select>
          <span className="field-hint">{WRITE_POLICY_META[writePolicy].description}</span>
        </div>

        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={requireApproval}
            disabled={policyBusy !== null}
            onChange={(e) => setRequireApproval(e.target.checked)}
          />
          <span>
            <strong>AI 提議的記憶一律先進入待審核佇列</strong>
            <br />
            <span className="field-hint">
              <span className="mono">require_approval_for_proposed</span>
              ：關閉後 AI 提議仍會標記為 proposed，但可依後端規則直接生效；建議保持開啟。
            </span>
          </span>
        </label>

        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={injectInGuild}
            disabled={policyBusy !== null}
            onChange={(e) => setInjectInGuild(e.target.checked)}
          />
          <span>
            <strong>在白名單伺服器頻道注入「公開可用」記憶</strong>
            <br />
            <span className="field-hint">
              <span className="mono">inject_in_guild_channels</span>
              ：僅影響 <span className="mono">guild_safe</span> 條目；「僅 Owner
              私訊」的記憶永不注入伺服器頻道。
            </span>
          </span>
        </label>

        <div className="field">
          <label htmlFor="memory-max-entries">記憶條目上限（1–{MAX_ENTRIES_LIMIT}）</label>
          <input
            id="memory-max-entries"
            name="memory_max_entries"
            type="text"
            inputMode="numeric"
            value={maxEntries}
            disabled={policyBusy !== null}
            onChange={(e) => setMaxEntries(e.target.value)}
          />
          <span className="field-hint">預設 100，上限 300；達到上限後背景服務會拒絕新增記憶。</span>
        </div>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={policyBusy !== null}>
            <Save size={15} aria-hidden="true" />
            {policyBusy === "save" ? "儲存中…" : "儲存記憶設定"}
          </button>
          <span className="field-hint">
            儲存後可於下方「雲端記憶治理」按「同步寫入策略」，立即把最新策略通知 Muse。
          </span>
        </div>
      </form>

      {pendingEntries.length > 0 && (
        <article className="card pending-card" aria-labelledby="pending-queue-title">
          <h2 id="pending-queue-title" className="card-title">
            <Hourglass size={18} aria-hidden="true" />
            待審核佇列
            <span className="badge badge-warn">{pendingEntries.length} 則待處理</span>
          </h2>
          <p className="field-hint pending-hint">
            AI 提議的記憶尚未生效。請確認內容後選擇「僅限私訊」、「公開可用」，或拒絕刪除。
            核准為「公開可用」前，請務必確認不含真實姓名、帳號或私人資訊。
          </p>
          <ul className="pending-list">
            {pendingEntries.map((entry) => (
              <li key={entry.id} className="pending-item">
                <div className="memory-item-head">
                  <div className="memory-badges">
                    <span className="badge badge-neutral">
                      {SOURCE_LABEL[entry.source] ?? entry.source}
                    </span>
                    <span className="badge badge-warn">待審核</span>
                  </div>
                  <span className="field-hint mono">
                    建立於 {formatDateTime(entry.created_at)}
                  </span>
                </div>
                <p className="memory-content">{entry.content}</p>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busyKey !== null}
                    onClick={() => void handleApprove(entry, "owner_private")}
                  >
                    核准（私訊專用）
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyKey !== null}
                    onClick={() => void handleApprove(entry, "guild_safe")}
                  >
                    核准（公開可用）
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busyKey !== null}
                    onClick={() => setDeleteTarget(entry)}
                  >
                    拒絕刪除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </article>
      )}

      <form
        className="card form-stack"
        aria-labelledby="memory-add-title"
        onSubmit={handleCreate}
        noValidate
      >
        <h2 id="memory-add-title" className="card-title">
          <Plus size={18} aria-hidden="true" />
          手動新增記憶
        </h2>
        <div className="form-grid-2">
          <div className="field">
            <label htmlFor="memory-new-scope">使用範圍</label>
            <select
              id="memory-new-scope"
              name="memory_new_scope"
              value={newScope}
              onChange={(e) => setNewScope(e.target.value as MemoryScope)}
            >
              <option value="owner_private">owner_private — 僅 Owner 私訊可用</option>
              <option value="guild_safe">guild_safe — 公開頻道也可安全使用</option>
            </select>
            <span className="field-hint">
              {newScope === "owner_private"
                ? "僅注入 Owner 私訊，不會出現在任何伺服器頻道。"
                : "可注入白名單伺服器頻道；請勿放入私人資訊。手動新增的記憶會直接啟用。"}
            </span>
          </div>

          <div className="field">
            <div className="field-label-row">
              <label htmlFor="memory-new-content">記憶內容 *</label>
              <span className="char-counter mono">
                {newContent.length} / {MAX_CONTENT}
              </span>
            </div>
            <textarea
              id="memory-new-content"
              name="memory_new_content"
              rows={3}
              maxLength={MAX_CONTENT}
              placeholder="例如：Owner 喜歡喝無糖綠茶。"
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
            />
          </div>
        </div>
        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={creating}>
            <Plus size={15} aria-hidden="true" />
            {creating ? "新增中…" : "新增記憶"}
          </button>
          <span className="field-hint">內容上限 {MAX_CONTENT} 字；送出後立即寫入本機受控記憶庫。</span>
        </div>
      </form>

      <article className="card" aria-labelledby="memory-list-title">
        <div className="card-head-row">
          <h2 id="memory-list-title" className="card-title">
            <Database size={18} aria-hidden="true" />
            本機記憶條目
          </h2>
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading}
            onClick={() => void loadEntries()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {loading ? "讀取中…" : "重新整理"}
          </button>
        </div>

        <div className="memory-toolbar">
          <div className="segmented" role="group" aria-label="依狀態篩選記憶">
            {STATUS_TABS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`segmented-btn${tab === item.value ? " is-active" : ""}`}
                aria-pressed={tab === item.value}
                onClick={() => setTab(item.value)}
              >
                {item.label}
                <span className="segmented-count mono">{counts[item.value]}</span>
              </button>
            ))}
          </div>

          <div className="field field-inline">
            <label htmlFor="memory-scope-filter">範圍篩選</label>
            <select
              id="memory-scope-filter"
              value={scopeFilter}
              onChange={(e) => setScopeFilter(e.target.value as MemoryScope | "all")}
            >
              <option value="all">全部範圍</option>
              <option value="owner_private">僅 Owner 私訊</option>
              <option value="guild_safe">公開可用</option>
            </select>
          </div>
        </div>

        {loadError && (
          <div className="callout callout-warn" role="status">
            <div className="callout-body">
              <strong>無法讀取記憶庫</strong>
              <div>{loadError}</div>
            </div>
          </div>
        )}

        {loading && !hasLoaded ? (
          <p className="field-hint">正在讀取本機記憶庫…</p>
        ) : visibleEntries.length === 0 ? (
          <div className="empty-state">
            <p>
              {tab === "pending"
                ? "目前沒有待審核的記憶。"
                : tab === "disabled"
                ? "目前沒有停用的記憶。"
                : scopeFilter !== "all"
                ? "目前沒有符合篩選條件的記憶。"
                : "目前尚無記憶，請從上方手動新增，或在 Discord 使用 !記住 指令。"}
            </p>
          </div>
        ) : (
          <ul className="memory-list">
            {visibleEntries.map((entry) => {
              const editing = editingId === entry.id;
              return (
                <li
                  key={entry.id}
                  className={`memory-item${editing ? " is-editing" : ""}${
                    entry.status === "disabled" ? " is-disabled" : ""
                  }`}
                >
                  <div className="memory-item-head">
                    <div className="memory-badges">
                      <span
                        className={`badge ${
                          entry.scope === "owner_private" ? "badge-info" : "badge-warn"
                        }`}
                      >
                        {SCOPE_LABEL[entry.scope] ?? entry.scope}
                      </span>
                      <span
                        className={`badge ${STATUS_BADGE[entry.status] ?? "badge-neutral"}`}
                      >
                        {STATUS_LABEL[entry.status] ?? entry.status}
                      </span>
                      <span className="badge badge-neutral">
                        {SOURCE_LABEL[entry.source] ?? entry.source}
                      </span>
                    </div>
                    <span className="field-hint mono">
                      更新於 {formatDateTime(entry.updated_at)}
                    </span>
                  </div>

                  {editing ? (
                    <div className="memory-edit form-stack">
                      <div className="field">
                        <div className="field-label-row">
                          <label htmlFor={`memory-edit-content-${entry.id}`}>記憶內容</label>
                          <span className="char-counter mono">
                            {editContent.length} / {MAX_CONTENT}
                          </span>
                        </div>
                        <textarea
                          id={`memory-edit-content-${entry.id}`}
                          rows={3}
                          maxLength={MAX_CONTENT}
                          value={editContent}
                          onChange={(e) => setEditContent(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor={`memory-edit-scope-${entry.id}`}>使用範圍</label>
                        <select
                          id={`memory-edit-scope-${entry.id}`}
                          value={editScope}
                          onChange={(e) => setEditScope(e.target.value as MemoryScope)}
                        >
                          <option value="owner_private">
                            僅 Owner 私訊（不會注入伺服器頻道）
                          </option>
                          <option value="guild_safe">
                            公開可用（可注入伺服器頻道，請勿放私人資訊）
                          </option>
                        </select>
                      </div>
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busyKey !== null}
                          onClick={() => void handleSaveEdit(entry)}
                        >
                          <Save size={14} aria-hidden="true" />
                          {isBusy(`edit:${entry.id}`) ? "儲存中…" : "儲存變更"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyKey !== null}
                          onClick={cancelEdit}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <p className="memory-content">{entry.content}</p>
                      <div className="memory-item-foot">
                        <span className="field-hint">
                          建立於 {formatDateTime(entry.created_at)}
                          <span className="mono"> · #{entry.id}</span>
                        </span>
                        <div className="btn-row">
                          {entry.status === "approved" && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => startEdit(entry)}
                              >
                                編輯
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleSetStatus(entry, "disabled")}
                              >
                                {isBusy(`disabled:${entry.id}`) ? "停用中…" : "停用"}
                              </button>
                            </>
                          )}
                          {entry.status === "disabled" && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => startEdit(entry)}
                              >
                                編輯
                              </button>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleSetStatus(entry, "approved")}
                              >
                                {isBusy(`approved:${entry.id}`) ? "啟用中…" : "啟用"}
                              </button>
                            </>
                          )}
                          {entry.status === "pending" && (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleApprove(entry, "owner_private")}
                              >
                                核准（私訊專用）
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleApprove(entry, "guild_safe")}
                              >
                                核准（公開可用）
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busyKey !== null}
                            onClick={() => setDeleteTarget(entry)}
                          >
                            {entry.status === "pending" ? "拒絕刪除" : "刪除"}
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </article>

      <article className="card form-stack" aria-labelledby="memory-cloud-title">
        <h2 id="memory-cloud-title" className="card-title">
          <Cloud size={18} aria-hidden="true" />
          雲端記憶治理（Muse 中繼）
        </h2>

        <div className="callout callout-info" role="note" style={{ marginBlockEnd: 0 }}>
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>治理結果只會回到這個 App，絕不會發送到任何 Discord 頻道</strong>
            <div>
              Meta Muse 沒有官方記憶 CRUD API，MuseCord
              改以中繼管理任務請 Muse watcher 查詢或遺忘雲端記憶。此功能需要已設定的 Muse
              中繼與支援 <span className="mono">memory_admin</span> 的新版 watcher；未設定時會顯示錯誤提示。
            </div>
          </div>
        </div>

        {status && !status.relay?.configured && (
          <div className="callout callout-warn" role="status" style={{ marginBlockEnd: 0 }}>
            <div className="callout-body">
              <strong>尚未設定 Muse 中繼</strong>
              <div>
                請先至「權限與連線設定 → Muse 中繼」填入 Worker
                網址並產生金鑰，否則雲端治理指令無法送出。
              </div>
            </div>
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={busyAdmin !== null}
            onClick={() => void handleCloudAction("list")}
          >
            {busyAdmin === "list" ? "送出中…" : "查詢雲端記憶"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busyAdmin !== null}
            onClick={() => void handleCloudAction("sync_policy")}
          >
            {busyAdmin === "sync_policy" ? "送出中…" : "同步寫入策略"}
          </button>
        </div>

        <div className="field">
          <label htmlFor="memory-forget-target">要遺忘的雲端記憶（主題、關鍵字或描述）</label>
          <div className="password-row">
            <input
              id="memory-forget-target"
              name="memory_forget_target"
              type="text"
              autoCorrect="off"
              autoCapitalize="none"
              placeholder="例如：我住在哪裡 / 某次聊到的私人行程"
              value={forgetTarget}
              disabled={busyAdmin !== null}
              onChange={(e) => setForgetTarget(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleCloudAction("forget");
                }
              }}
            />
            <button
              type="button"
              className="btn btn-danger"
              disabled={busyAdmin !== null}
              onClick={() => void handleCloudAction("forget")}
            >
              {busyAdmin === "forget" ? "送出中…" : "遺忘"}
            </button>
          </div>
          <span className="field-hint">
            這是給 Muse 的移除指令，實際能否清除取決於雲端 watcher
            的支援程度；請以 Muse 回報的結果為準。
          </span>
        </div>

        <div className="cloud-result" role="status" aria-live="polite">
          <div className="cloud-result-head">
            <strong>最近一次治理請求</strong>
            {cloudRequestId && (
              <span className="badge badge-neutral mono">{cloudRequestId}</span>
            )}
          </div>

          {pendingAdminAction && !adminResult && (
            <p className="field-hint">
              已送出「{ADMIN_ACTION_LABEL[pendingAdminAction]}」，等待 Muse 經由中繼回報結果…
            </p>
          )}

          {adminResult ? (
            <>
              <dl className="kv-list">
                <dt>請求編號</dt>
                <dd className="mono">{adminResult.request_id}</dd>
                <dt>動作</dt>
                <dd>
                  {adminResult.action
                    ? ADMIN_ACTION_LABEL[adminResult.action] ?? adminResult.action
                    : "未知動作（可能是先前的請求）"}
                </dd>
                <dt>結果</dt>
                <dd>
                  <span className={`badge ${adminResult.ok ? "badge-ok" : "badge-err"}`}>
                    {adminResult.ok ? "成功" : "失敗"}
                  </span>
                </dd>
                <dt>回報時間</dt>
                <dd className="mono">{formatDateTime(adminResult.at)}</dd>
                {adminResult.detail && (
                  <>
                    <dt>說明</dt>
                    <dd>{adminResult.detail}</dd>
                  </>
                )}
              </dl>
              {adminResult.data !== undefined && adminResult.data !== null && (
                <div className="cloud-result-data">
                  <div className="field-hint">Muse 回傳資料</div>
                  <AdminDataView data={adminResult.data} />
                </div>
              )}
            </>
          ) : (
            !pendingAdminAction && (
              <p className="field-hint">
                尚未送出任何雲端治理指令。查詢結果、同步結果與遺忘回報都會顯示在這裡，不會發送到
                Discord。
              </p>
            )
          )}
        </div>
      </article>

      <dialog
        ref={deleteDialogRef}
        className="confirm-dialog"
        aria-labelledby="memory-delete-title"
        aria-describedby="memory-delete-desc"
        onCancel={(e) => {
          if (busyKey !== null) e.preventDefault();
          else setDeleteTarget(null);
        }}
      >
        <h3 id="memory-delete-title">
          {deleteTarget?.status === "pending" ? "拒絕並刪除這則待審核記憶？" : "確定要刪除這則記憶？"}
        </h3>
        <p id="memory-delete-desc">
          此操作會從本機受控記憶庫永久移除這則內容，之後不會再被注入任何對話，且無法復原。
        </p>
        {deleteTarget && <p className="memory-content">{deleteTarget.content}</p>}
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn"
            autoFocus
            disabled={busyKey !== null}
            onClick={() => setDeleteTarget(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busyKey !== null}
            onClick={() => void handleConfirmDelete()}
          >
            {deleteTarget && isBusy(`delete:${deleteTarget.id}`)
              ? "刪除中…"
              : deleteTarget?.status === "pending"
              ? "拒絕並刪除"
              : "確認刪除"}
          </button>
        </div>
      </dialog>
    </section>
  );
}
