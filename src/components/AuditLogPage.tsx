import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, RefreshCw, RotateCcw, ShieldCheck } from "lucide-react";
import { api } from "../api";
import { deliveryErrorLabel } from "../deliveryErrors";
import type { AuditRecord, FileDeliveryRecord, FileDeliveryStatus, ReplyStatus } from "../types";

interface AuditLogPageProps {
  initialFilter?: ReplyStatus | "all";
  onStatusRefresh: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

function statusBadge(status: ReplyStatus): { label: string; className: string } {
  switch (status) {
    case "queued":
      return { label: "排隊中", className: "badge-info" };
    case "sending":
      return { label: "傳送中", className: "badge-info" };
    case "sent":
      return { label: "已送出", className: "badge-ok" };
    case "unknown":
      return { label: "狀態不明", className: "badge-warn" };
    case "failed":
      return { label: "已失敗", className: "badge-err" };
    case "blocked_privacy":
      return { label: "已因隱私攔截", className: "badge-warn" };
  }
}

const DELIVERY_STATUS: Record<FileDeliveryStatus, { label: string; className: string }> = {
  queued: { label: "等待傳送", className: "badge-info" },
  awaiting_approval: { label: "等你確認", className: "badge-warn" },
  approved: { label: "已確認，準備傳送", className: "badge-info" },
  sending: { label: "傳送中", className: "badge-info" },
  sent: { label: "已送出", className: "badge-ok" },
  failed: { label: "已失敗", className: "badge-err" },
  unknown: { label: "狀態不明", className: "badge-warn" },
  blocked: { label: "已因隱私攔截", className: "badge-warn" },
  declined: { label: "已取消", className: "badge-neutral" },
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-TW", {
      hour12: false,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function AuditLogPage({
  initialFilter = "all",
  onStatusRefresh,
  onToast,
}: AuditLogPageProps) {
  const [statusFilter, setStatusFilter] = useState<ReplyStatus | "all">(initialFilter);
  const [limit, setLimit] = useState<number>(100);
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [deliveries, setDeliveries] = useState<FileDeliveryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [retryTarget, setRetryTarget] = useState<AuditRecord | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setStatusFilter(initialFilter);
  }, [initialFilter]);

  const loadRecords = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listAudit({
        limit,
        status: statusFilter === "all" ? undefined : statusFilter,
      });
      setRecords(res.records);
      setDeliveries(res.file_deliveries ?? []);
    } catch (err) {
      onToast("error", "讀取紀錄失敗", String(err));
    } finally {
      setLoading(false);
    }
  }, [limit, statusFilter, onToast]);

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (retryTarget && !dialog.open) {
      dialog.showModal();
    } else if (!retryTarget && dialog.open) {
      dialog.close();
    }
  }, [retryTarget]);

  async function handleResolve(
    rec: AuditRecord,
    action: "mark_handled" | "retry"
  ) {
    const key = `${rec.source_message_id}:${rec.chunk_index}`;
    setBusyKey(key);
    try {
      await api.resolveAudit(rec.source_message_id, rec.chunk_index, action);
      onToast(
        "ok",
        action === "mark_handled" ? "已標記為人工處理" : "已排入重試送出",
        action === "mark_handled"
          ? "此紀錄已改為 manually_resolved，同來源後續排隊分段亦已安全取消。"
          : "背景服務將沿用原 nonce 依序送出此分段與後續分段。"
      );
      await Promise.all([loadRecords(), onStatusRefresh()]);
    } catch (err) {
      onToast("error", "操作失敗", String(err));
    } finally {
      setBusyKey(null);
      setRetryTarget(null);
    }
  }

  return (
    <section aria-labelledby="audit-heading">
      <div className="page-header">
        <div>
          <h1 id="audit-heading" className="page-title">
            紀錄與防刷頻監控
          </h1>
          <p className="page-subtitle">
            檢視出站回覆 Idempotency 狀態機紀錄，並人工處置狀態不明（unknown）項目
          </p>
        </div>
      </div>

      <div className="callout callout-info">
        <ShieldCheck size={20} aria-hidden="true" />
        <div className="callout-body">
          <strong>隱私保護與防重複原則</strong>
          <div>
            此頁僅顯示 metadata（訊息 ID、頻道 ID、狀態、耗時與錯誤碼），不含 Token 與未受信任者訊息原文。狀態為 <span className="mono">unknown</span> 的回覆絕不自動重送，請先至 Discord 頻道確認是否已送達。
          </div>
        </div>
      </div>

      <search>
        <form
          className="filter-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void loadRecords();
          }}
        >
          <div className="field">
            <label htmlFor="audit-status-filter">狀態篩選</label>
            <select
              id="audit-status-filter"
              name="status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as ReplyStatus | "all")}
            >
              <option value="all">全部狀態</option>
              <option value="unknown">狀態不明 (unknown)</option>
              <option value="failed">已失敗 (failed)</option>
              <option value="blocked_privacy">已因隱私攔截 (blocked_privacy)</option>
              <option value="queued">排隊中 (queued)</option>
              <option value="sending">傳送中 (sending)</option>
              <option value="sent">已送出 (sent)</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="audit-limit">顯示筆數上限</label>
            <select
              id="audit-limit"
              name="limit"
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
            >
              <option value={50}>50 筆</option>
              <option value={100}>100 筆</option>
              <option value={250}>250 筆</option>
              <option value={500}>500 筆</option>
            </select>
          </div>

          <button type="submit" className="btn" disabled={loading}>
            <RefreshCw size={15} aria-hidden="true" />
            {loading ? "讀取中..." : "重新整理"}
          </button>
        </form>
      </search>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="audit-table-caption"
        className="table-wrapper"
      >
        <table className="audit-table">
          <caption id="audit-table-caption">
            出站回覆審計紀錄（共 {records.length} 筆）
          </caption>
          <thead>
            <tr>
              <th scope="col">來源訊息 ID</th>
              <th scope="col">分段</th>
              <th scope="col">頻道 ID</th>
              <th scope="col">狀態</th>
              <th scope="col">回覆訊息 ID</th>
              <th scope="col">HTTP / 錯誤碼</th>
              <th scope="col">耗時</th>
              <th scope="col">更新時間</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {records.length === 0 ? (
              <tr>
                <td colSpan={9} style={{ textAlign: "center", padding: "2rem" }}>
                  目前沒有符合條件的回覆紀錄。
                </td>
              </tr>
            ) : (
              records.map((rec) => {
                const key = `${rec.source_message_id}:${rec.chunk_index}`;
                const badge = statusBadge(rec.status);
                const canResolve = rec.status === "unknown" || rec.status === "failed";
                const isBusy = busyKey === key;

                return (
                  <tr key={key}>
                    <th scope="row" className="mono">
                      {rec.source_message_id}
                    </th>
                    <td className="mono">#{rec.chunk_index}</td>
                    <td className="mono">{rec.channel_id}</td>
                    <td>
                      <span className={`badge ${badge.className}`}>{badge.label}</span>
                    </td>
                    <td className="mono">{rec.reply_message_id ?? "—"}</td>
                    <td className="mono">
                      {[
                        rec.http_status !== null ? `HTTP ${rec.http_status}` : null,
                        rec.error_code,
                      ]
                        .filter(Boolean)
                        .join(" / ") || "—"}
                    </td>
                    <td className="mono">
                      {rec.duration_ms !== null ? `${rec.duration_ms} ms` : "—"}
                    </td>
                    <td className="mono">{formatTime(rec.updated_at)}</td>
                    <td>
                      {canResolve ? (
                        <div className="btn-row">
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy}
                            onClick={() => handleResolve(rec, "mark_handled")}
                          >
                            <CheckCircle2 size={14} aria-hidden="true" />
                            標記已處理
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isBusy}
                            onClick={() => setRetryTarget(rec)}
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                            確認未送出後重試
                          </button>
                        </div>
                      ) : (
                        <span className="field-hint">—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {deliveries.length > 0 && (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="delivery-table-caption"
          className="table-wrapper delivery-wrapper"
        >
          <table className="audit-table delivery-table">
            <caption id="delivery-table-caption">
              檔案傳送紀錄（共 {deliveries.length} 筆，不受上方狀態篩選影響）
            </caption>
            <thead>
              <tr>
                <th scope="col">時間</th>
                <th scope="col">對象</th>
                <th scope="col">狀態</th>
                <th scope="col">檔案數</th>
                <th scope="col">大小</th>
                <th scope="col">錯誤碼</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((d) => {
                const badge = DELIVERY_STATUS[d.status] ?? { label: d.status, className: "badge-neutral" };
                const isText = d.kind === "text";
                const reason = d.error_code ? deliveryErrorLabel(d.error_code, d.guest) : null;
                return (
                  <tr key={d.source_message_id}>
                    <th scope="row" className="mono">
                      {formatTime(d.updated_at)}
                    </th>
                    <td>{d.guest ? "其他人" : "你"}</td>
                    <td>
                      <span className={`badge ${badge.className}`}>{badge.label}</span>
                    </td>
                    <td className={isText ? undefined : "mono"}>{isText ? "私訊文字" : d.file_count}</td>
                    <td className="mono">{isText ? "—" : formatSize(d.total_bytes)}</td>
                    <td>
                      {d.error_code ? (
                        <span>
                          {reason && `${reason} `}
                          <span className="mono">{reason ? `(${d.error_code})` : d.error_code}</span>
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <dialog
        ref={dialogRef}
        className="confirm-dialog"
        aria-labelledby="retry-dialog-title"
        onCancel={(e) => {
          e.preventDefault();
          setRetryTarget(null);
        }}
      >
        <h3 id="retry-dialog-title">確認未送出後再重試？</h3>
        <p>
          請先在 Discord 頻道（<span className="mono">{retryTarget?.channel_id}</span>）確認針對來源訊息{" "}
          <span className="mono">{retryTarget?.source_message_id}</span>（分段 #{retryTarget?.chunk_index}）的回覆<strong>尚未出現在聊天室中</strong>。
        </p>
        <p>
          按下確認後，daemon 會沿用原始 <span className="mono">nonce</span> 將此分段改回排隊並依序續送後續分段。
        </p>
        <div className="btn-row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={() => setRetryTarget(null)}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busyKey !== null || !retryTarget}
            onClick={() => {
              if (retryTarget) {
                void handleResolve(retryTarget, "retry");
              }
            }}
          >
            已確認未送出，立即重試
          </button>
        </div>
      </dialog>
    </section>
  );
}
