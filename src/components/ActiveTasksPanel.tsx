import { useEffect, useState } from "react";
import { Activity, Clock } from "lucide-react";
import type { ActiveTask } from "../types";

interface ActiveTasksPanelProps {
  tasks: ActiveTask[];
  slowThresholdSeconds?: number;
}

interface StageMeta {
  label: string;
  detail: string;
  percent: number;
}

function stageMeta(stage: string | undefined, scope: string | undefined): StageMeta {
  switch (stage) {
    case "queued":
      return { label: "已排隊", detail: "已收到訊息，正在排隊送往 AI／中繼", percent: 12 };
    case "relayed":
      return { label: "已送達中繼", detail: "已送達中繼，等待 Muse 領取", percent: 30 };
    case "claimed":
      return { label: "Muse 已領取", detail: "Muse 已領取，開始處理", percent: 46 };
    case "thinking":
      return { label: "思考中", detail: "Muse 正在思考中", percent: 60 };
    case "searching":
      return { label: "查資料中", detail: "Muse 正在查資料", percent: 72 };
    case "drafting":
      return { label: "撰寫回覆中", detail: "Muse 正在整理回覆", percent: 84 };
    case "consulting":
      return { label: "請教朋友的 Muse", detail: "正在請教朋友的 Muse，之後由你的 Muse 整合答案", percent: 40 };
    case "handover":
      return { label: "朋友的 Muse 代答中", detail: "你的 Muse 還沒回覆，已交給朋友的 Muse", percent: 60 };
    case "making_file":
      return { label: "製作檔案中", detail: "Muse 正在製作檔案，可能需要幾分鐘", percent: 70 };
    case "scanning_file":
      return { label: "檢查檔案中", detail: "檔案做好了，正在檢查有沒有私人資訊", percent: 84 };
    case "awaiting_approval":
      return { label: "等你確認", detail: "請到 Discord 的 MuseCord 私訊按「送出」或「不要送」", percent: 90 };
    case "sending_file":
      return { label: "私訊檔案中", detail: `正在把檔案私訊給${scope === "owner" ? "你" : "對方"}`, percent: 94 };
    case "sending":
      return { label: "送出回覆中", detail: "正在送出正式回覆", percent: 94 };
    default:
      return { label: stage || "處理中", detail: "處理中", percent: 20 };
  }
}

function trustScopeMeta(scope: string | undefined): { label: string; className: string } {
  switch (scope) {
    case "owner":
      return { label: "Owner", className: "badge-info" };
    case "friend":
      return { label: "朋友", className: "badge-warn" };
    case "public":
      return { label: "公開訪客", className: "badge-neutral" };
    default:
      return { label: "未知身分", className: "badge-neutral" };
  }
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * 儀表板「即時思考進度」卡片。
 * 只使用後端提供的階段、來源與安全標籤，絕不顯示任何入站／出站訊息原文。
 */
export function ActiveTasksPanel({
  tasks,
  slowThresholdSeconds = 60,
}: ActiveTasksPanelProps) {
  const [now, setNow] = useState<number>(() => Date.now());
  const hasTasks = tasks.length > 0;

  useEffect(() => {
    if (!hasTasks) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTasks]);

  if (!hasTasks) {
    return (
      <div className="card tasks-idle-card" role="status" aria-live="polite">
        <Activity size={16} aria-hidden="true" />
        <span>
          <strong>即時思考進度</strong>：目前待命中
        </span>
      </div>
    );
  }

  return (
    <article className="card active-tasks-card" aria-labelledby="active-tasks-title">
      <div className="card-head-row">
        <h2 id="active-tasks-title" className="card-title">
          <Activity size={18} aria-hidden="true" />
          即時思考進度
          <span className="badge badge-info">{tasks.length} 項進行中</span>
        </h2>
        <span className="field-hint">僅顯示處理階段與安全標籤，不含任何訊息原文</span>
      </div>

      <ul className="task-list">
        {tasks.map((task) => {
          const meta = stageMeta(task.stage, task.trust_scope);
          const scope = trustScopeMeta(task.trust_scope);
          const visibility =
            task.visibility ?? (task.guild_name ? "guild_channel" : "dm");
          const isDm = visibility === "dm";
          const sourceLabel = isDm ? "私訊 DM" : task.guild_name?.trim() || "未知伺服器";
          const personaName = task.persona_name?.trim() || "Muse 原本的樣子";
          const personaEmoji = task.persona_emoji?.trim() || "🤖";
          const startMs = Date.parse(task.started_at);
          const elapsedMs = Number.isFinite(startMs) ? Math.max(0, now - startMs) : null;
          // 製作檔案、等你確認本來就比較久，不算處理較久。
          const fileStage = ["making_file", "scanning_file", "awaiting_approval", "sending_file"].includes(task.stage);
          const slow =
            !fileStage && elapsedMs !== null && elapsedMs >= slowThresholdSeconds * 1000;

          return (
            <li key={task.source_message_id} className="task-item">
              <div className="task-item-head">
                <div className="task-persona">
                  <span className="task-persona-emoji" aria-hidden="true">
                    {personaEmoji}
                  </span>
                  <div className="task-persona-text">
                    <strong>{personaName}</strong>
                    <div className="task-badges">
                      <span className="badge badge-neutral">{sourceLabel}</span>
                      <span className={`badge ${scope.className}`}>{scope.label}</span>
                    </div>
                  </div>
                </div>
                <div
                  className={`task-elapsed${slow ? " is-slow" : ""}`}
                  aria-label={`已耗時 ${elapsedMs === null ? "未知" : formatElapsed(elapsedMs)}`}
                >
                  <Clock size={14} aria-hidden="true" />
                  <span className="mono">
                    {elapsedMs === null ? "—" : formatElapsed(elapsedMs)}
                  </span>
                </div>
              </div>

              <div className="task-stage-row">
                <span className="task-stage-label">{meta.label}</span>
                <span className="task-stage-detail">{meta.detail}</span>
                {slow && <span className="badge badge-warn">處理較久，仍在等待中</span>}
              </div>

              <div
                className="task-progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={meta.percent}
                aria-label={`${personaName} 的處理進度：${meta.label}`}
              >
                <div className="task-progress-fill" style={{ width: `${meta.percent}%` }} />
              </div>

              <div className="task-item-foot">
                <span className="field-hint">
                  可見範圍：{isDm ? "私訊 DM（僅 Owner）" : "伺服器頻道"}
                </span>
                {task.label && (
                  <span className="task-safe-label" title="後端提供的安全進度標籤">
                    目前動作：{task.label}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </article>
  );
}
