import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Cloud,
  Copy,
  Download,
  FolderOpen,
  Play,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  Smile,
  Sparkles,
  Square,
  Wrench,
} from "lucide-react";
import { api } from "../api";
import { resolveAllowedGuildIds } from "../defaults";
import type {
  BotState,
  Config,
  MuseTestResult,
  NavTab,
  RelayTestResult,
  StatusSnapshot,
  UpdateCheckResult,
  UpdateStateEvent,
} from "../types";
import { ActiveTasksPanel } from "./ActiveTasksPanel";

interface DashboardPageProps {
  status: StatusSnapshot | null;
  config: Config | null;
  updateState: UpdateStateEvent | null;
  updateCheck: UpdateCheckResult | null;
  onConfigUpdated: (cfg: Config) => void;
  onRefresh: () => Promise<void>;
  onNavigate: (tab: NavTab, auditFilter?: "unknown") => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

function botStateMeta(bot: BotState | undefined): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (bot) {
    case "ready":
      return { label: "已連線 (Ready)", badgeClass: "badge-ok", dotClass: "dot-green" };
    case "connecting":
      return { label: "連線中...", badgeClass: "badge-warn", dotClass: "dot-yellow" };
    case "reconnecting":
      return { label: "重新連線中...", badgeClass: "badge-warn", dotClass: "dot-yellow" };
    case "fatal":
      return { label: "發生嚴重錯誤", badgeClass: "badge-err", dotClass: "dot-red" };
    default:
      return { label: "已停止", badgeClass: "badge-neutral", dotClass: "dot-red" };
  }
}

function formatPollTime(iso: string | null | undefined): string {
  if (!iso) return "尚未輪詢";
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

function museKindLabel(kind: string | undefined): string {
  switch (kind) {
    case "relay":
      return "Muse 中繼 (relay)";
    case "http_api":
      return "HTTP API (http_api)";
    case "http_web":
      return "HTTP Web Bridge (http_web)";
    case "mock":
      return "Mock 模擬模式 (mock)";
    default:
      return kind ?? "—";
  }
}

function musicStatusLabel(status: string | undefined): {
  label: string;
  className: string;
} {
  switch (status) {
    case "playing":
      return { label: "播放中", className: "badge-ok" };
    case "paused":
      return { label: "已暫停", className: "badge-warn" };
    case "idle":
      return { label: "待命中", className: "badge-neutral" };
    case "deps_missing":
      return { label: "尚未下載音樂元件", className: "badge-warn" };
    case "error":
      return { label: "發生錯誤", className: "badge-err" };
    case "disabled":
    default:
      return { label: "已停用", className: "badge-neutral" };
  }
}

export function DashboardPage({
  status,
  config,
  updateState,
  updateCheck,
  onConfigUpdated,
  onRefresh,
  onNavigate,
  onToast,
}: DashboardPageProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [museTest, setMuseTest] = useState<MuseTestResult | null>(null);
  const [relayTest, setRelayTest] = useState<RelayTestResult | null>(null);
  const [announceOnSwitch, setAnnounceOnSwitch] = useState<boolean>(
    config?.announce_on_switch ?? true
  );

  useEffect(() => {
    if (config) {
      setAnnounceOnSwitch(config.announce_on_switch);
    }
  }, [config]);

  const botMeta = botStateMeta(status?.bot);
  const isDaemonOffline = status?.daemon_version === "offline";
  const isRunning =
    status?.bot === "ready" ||
    status?.bot === "connecting" ||
    status?.bot === "reconnecting";

  const needsSetup =
    status !== null &&
    !isDaemonOffline &&
    (!status.configured.has_token ||
      !status.configured.has_guild ||
      !status.configured.has_trusted_sender);

  const personas = config?.personas ?? [];
  const activePersonaId = status?.persona?.id ?? config?.active_persona_id ?? null;
  const activePersonaFull =
    activePersonaId !== null
      ? personas.find((p) => p.id === activePersonaId) ?? null
      : null;

  async function runBotAction(action: "start" | "stop" | "restart") {
    setBusyAction(action);
    try {
      if (action === "start") {
        await api.startBot();
        onToast("ok", "已送出啟動指令", "Bot 正在連線至 Discord Gateway。");
      } else if (action === "stop") {
        await api.stopBot();
        onToast("info", "已停止 Bot", "背景服務仍維持待命，您可隨時重新啟動。");
      } else {
        await api.restartBot();
        onToast("info", "已重新啟動 Bot", "正在重新建立 Gateway 連線。");
      }
      await onRefresh();
    } catch (err) {
      onToast("error", "操作失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQuickMuseTest() {
    setBusyAction("muse_test");
    try {
      const res = await api.testMuse();
      setMuseTest(res);
      onToast(
        res.ok ? "ok" : "warn",
        res.ok ? "Muse 連線測試成功" : "Muse 連線測試失敗",
        `${res.detail}（${res.latency_ms} ms）`
      );
      await onRefresh();
    } catch (err) {
      onToast("error", "Muse 測試失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQuickRelayTest() {
    setBusyAction("relay_test");
    try {
      const res = await api.testRelay();
      setRelayTest(res);
      onToast(
        res.ok ? "ok" : "warn",
        res.ok ? "中繼連線測試成功" : "中繼連線測試失敗",
        `${res.detail}（${res.latency_ms} ms）`
      );
      await onRefresh();
    } catch (err) {
      onToast("error", "中繼測試失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSwitchPersona(rawId: string) {
    const nextId = rawId === "" ? null : rawId;
    setBusyAction("persona_switch");
    try {
      const res = await api.activatePersona(nextId, announceOnSwitch);
      const label = res.persona
        ? `${res.persona.emoji} ${res.persona.name}`
        : "Muse 原本的樣子（預設）";
      onToast(
        "ok",
        "已切換人設",
        `目前人設：${label}${res.announced ? "（已在 Discord 公告）" : ""}。`
      );
      await onRefresh();
    } catch (err) {
      onToast("error", "切換人設失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleAnnounce(checked: boolean) {
    setAnnounceOnSwitch(checked);
    try {
      const updated = await api.setConfig({ announce_on_switch: checked });
      onConfigUpdated(updated);
    } catch (err) {
      onToast("error", "更新公告設定失敗", String(err));
    }
  }

  async function handleCopyToken() {
    try {
      await api.copyLocalApiToken();
      onToast(
        "ok",
        "已複製本機 API Token",
        "已寫入系統剪貼簿（30 秒後若未變更將自動清除）。"
      );
    } catch (err) {
      onToast("error", "複製失敗", String(err));
    }
  }

  async function handleRestartDaemon() {
    setBusyAction("daemon_restart");
    try {
      await api.restartDaemon();
      onToast("info", "已要求重啟背景服務", "正在重置 Watchdog 並重新啟動 daemon。");
      window.setTimeout(() => {
        void onRefresh();
      }, 900);
    } catch (err) {
      onToast("error", "重啟背景服務失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleOpenLogs() {
    try {
      await api.openLogsDir();
    } catch (err) {
      onToast("error", "無法開啟日誌資料夾", String(err));
    }
  }

  const byScope = status?.counters.accepted_by_scope;
  const musicMeta = musicStatusLabel(status?.music_status);
  const allowedGuildCount = status?.joined_guilds
    ? status.joined_guilds.filter((g) => g.allowed).length
    : resolveAllowedGuildIds(config).length;
  const updateVersion = updateState?.version ?? updateCheck?.version ?? null;
  const showUpdateBanner =
    updateState?.phase === "ready" ||
    updateState?.phase === "downloading" ||
    updateState?.phase === "waiting_idle" ||
    updateState?.phase === "installing" ||
    Boolean(updateCheck?.available && updateState?.phase !== "error");

  async function handleBannerInstall(force = false) {
    setBusyAction("update_install");
    try {
      await api.installUpdate(force);
    } catch (err) {
      onToast("error", "啟動更新失敗", String(err));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <section aria-labelledby="dashboard-heading">
      <div className="page-header">
        <div>
          <h1 id="dashboard-heading" className="page-title">
            總覽儀表板
          </h1>
          <p className="page-subtitle">
            即時監控 Discord Gateway、目前人設、Muse 中繼與本機服務狀態
          </p>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busyAction !== null || isRunning || isDaemonOffline}
            onClick={() => runBotAction("start")}
          >
            <Play size={16} aria-hidden="true" />
            啟動 Bot
          </button>
          <button
            type="button"
            className="btn"
            disabled={busyAction !== null || !isRunning || isDaemonOffline}
            onClick={() => runBotAction("stop")}
          >
            <Square size={16} aria-hidden="true" />
            停止 Bot
          </button>
          <button
            type="button"
            className="btn"
            disabled={busyAction !== null || isDaemonOffline}
            onClick={() => runBotAction("restart")}
          >
            <RefreshCw size={16} aria-hidden="true" />
            重新啟動
          </button>
        </div>
      </div>

      {showUpdateBanner && (
        <div className="callout callout-info" role="status">
          <Download size={20} aria-hidden="true" />
          <div className="callout-body">
            <strong>
              {updateState?.phase === "downloading"
                ? `正在下載 MuseCord 新版本${updateVersion ? ` v${updateVersion}` : ""}`
                : updateState?.phase === "waiting_idle"
                ? `新版本${updateVersion ? ` v${updateVersion}` : ""} 已下載完成，等待空閒安裝`
                : updateState?.phase === "installing"
                ? `正在安裝 MuseCord${updateVersion ? ` v${updateVersion}` : ""}...`
                : `發現 MuseCord 新版本${updateVersion ? ` v${updateVersion}` : ""}`}
            </strong>
            <div>
              {updateState?.phase === "downloading"
                ? `下載進度 ${Math.round((updateState.progress ?? 0) * 100)}%，完成後將於 Bot 空閒時自動安裝。`
                : updateState?.phase === "waiting_idle"
                ? "系統將在 Bot 連續兩次偵測空閒後關閉背景服務並安裝更新，您也可選擇現在立即更新。"
                : updateState?.phase === "installing"
                ? "正在停止背景服務並啟動安裝程式，應用程式將於安裝完成後重新啟動。"
                : "您可直接點擊「立即更新」，或前往設定頁檢視完整更新說明。"}
            </div>
          </div>
          <div className="btn-row">
            {updateState?.phase === "waiting_idle" && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() => void handleBannerInstall(true)}
              >
                現在就更新
              </button>
            )}
            {(updateState?.phase === "ready" ||
              (!updateState && updateCheck?.available)) && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() => void handleBannerInstall(false)}
              >
                立即更新
              </button>
            )}
            {updateState?.phase !== "installing" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onNavigate("settings")}
              >
                前往更新設定
              </button>
            )}
          </div>
        </div>
      )}

      {status?.bot === "fatal" && status.fatal && (
        <div className="callout callout-error" role="alert">
          <ShieldAlert size={20} aria-hidden="true" />
          <div className="callout-body">
            <strong>
              嚴重錯誤（代碼：<span className="mono">{String(status.fatal.code)}</span>）
            </strong>
            <div>{status.fatal.message}</div>
          </div>
          <div className="btn-row">
            {isDaemonOffline && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={handleRestartDaemon}
              >
                <RefreshCw size={14} aria-hidden="true" />
                重新啟動背景服務
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={handleOpenLogs}>
              <FolderOpen size={14} aria-hidden="true" />
              檢視日誌
            </button>
          </div>
        </div>
      )}

      {needsSetup && (
        <div className="callout callout-info" role="status">
          <Wrench size={20} aria-hidden="true" />
          <div className="callout-body">
            <strong>尚未完成初始設定</strong>
            <div>
              缺少項目：
              {[
                !status.configured.has_guild && "允許的伺服器 ID",
                !status.configured.has_trusted_sender && "受信任傳送者 ID",
                !status.configured.has_token && "Discord Bot Token",
              ]
                .filter(Boolean)
                .join("、")}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onNavigate("wizard")}
          >
            前往設定精靈
          </button>
        </div>
      )}

      {status && status.counters.unknown_pending > 0 && (
        <div className="callout callout-warn" role="status">
          <AlertTriangle size={20} aria-hidden="true" />
          <div className="callout-body">
            <strong>有 {status.counters.unknown_pending} 筆回覆狀態不明（unknown）</strong>
            <div>為避免重複發訊，系統不會自動重送，請至紀錄頁人工確認後決定標記或重試。</div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onNavigate("audit", "unknown")}
          >
            立即處理
          </button>
        </div>
      )}

      <ActiveTasksPanel
        tasks={status?.active_tasks ?? []}
        slowThresholdSeconds={config?.progress?.slow_threshold_seconds ?? 60}
      />

      <div className="grid-2">
        <article className="card">
          <h2 className="card-title">
            <Smile size={18} aria-hidden="true" />
            目前人設
          </h2>
          <div className="persona-summary-box">
            <div className="persona-active-title">
              <span className="persona-emoji-lg" aria-hidden="true">
                {activePersonaFull?.emoji ?? status?.persona?.emoji ?? "🤖"}
              </span>
              <div>
                <strong>
                  {activePersonaFull?.name ?? status?.persona?.name ?? "Muse 原本的樣子（預設）"}
                </strong>
                {activePersonaFull?.builtin && (
                  <span className="badge badge-info" style={{ marginInlineStart: "0.45rem" }}>
                    內建・非官方同人
                  </span>
                )}
              </div>
            </div>
            <p className="field-hint" style={{ margin: "0.35rem 0 0" }}>
              {activePersonaFull?.summary ||
                (activePersonaId
                  ? "已套用此人設，回覆將依照角色指示生成。"
                  : "不附帶額外角色指示，以 Muse 原本的語氣回覆。")}
            </p>
          </div>

          <div className="field" style={{ marginTop: "0.75rem" }}>
            <label htmlFor="dash-persona-select">即時切換人設</label>
            <select
              id="dash-persona-select"
              value={activePersonaId ?? ""}
              disabled={busyAction !== null || isDaemonOffline}
              onChange={(e) => void handleSwitchPersona(e.target.value)}
            >
              <option value="">🤖 Muse 原本的樣子（預設）</option>
              {personas.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.emoji} {p.name}
                </option>
              ))}
            </select>
          </div>

          <label className="checkbox-option" style={{ marginTop: "0.6rem" }}>
            <input
              type="checkbox"
              checked={announceOnSwitch}
              disabled={busyAction !== null || isDaemonOffline}
              onChange={(e) => void handleToggleAnnounce(e.target.checked)}
            />
            <span className="field-hint" style={{ color: "var(--text)" }}>
              切換時在 Discord 公告（送到最近一次互動頻道）
            </span>
          </label>

          <div className="btn-row" style={{ marginTop: "0.75rem" }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onNavigate("personas")}
            >
              編輯與管理人設
            </button>
          </div>
        </article>

        <article className="card">
          <h2 className="card-title">
            <Cloud size={18} aria-hidden="true" />
            Muse 中繼（Cloudflare Worker）
          </h2>
          <dl className="kv-list">
            <dt>設定狀態</dt>
            <dd>
              {status?.relay?.configured ? (
                <span className="badge badge-ok">已設定</span>
              ) : (
                <span className="badge badge-neutral">尚未設定</span>
              )}
            </dd>
            <dt>中繼健康</dt>
            <dd>
              {status?.relay?.ok === true ? (
                <span className="badge badge-ok">正常</span>
              ) : status?.relay?.ok === false ? (
                <span className="badge badge-err">異常</span>
              ) : (
                <span className="badge badge-neutral">尚未測試</span>
              )}
            </dd>
            <dt>最後輪詢</dt>
            <dd className="mono">{formatPollTime(status?.relay?.last_poll_at)}</dd>
            <dt>待處理佇列</dt>
            <dd className="mono">{status?.relay?.pending_inbox ?? 0}</dd>
            <dt>狀態說明</dt>
            <dd>
              {relayTest
                ? `${relayTest.detail}（${relayTest.latency_ms} ms）`
                : status?.relay?.detail || "可於設定頁配置 Worker 網址與金鑰"}
            </dd>
          </dl>
          <div className="btn-row" style={{ marginTop: "0.85rem" }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busyAction !== null || isDaemonOffline}
              onClick={handleQuickRelayTest}
            >
              測試中繼
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onNavigate("settings")}
            >
              中繼設定
            </button>
          </div>
        </article>

        <article className="card">
          <h2 className="card-title">
            <Radio size={18} aria-hidden="true" />
            Discord Gateway
          </h2>
          <dl className="kv-list">
            <dt>連線狀態</dt>
            <dd>
              <span className={`badge ${botMeta.badgeClass}`}>
                <span className={`dot ${botMeta.dotClass}`} aria-hidden="true" />
                {botMeta.label}
              </span>
            </dd>
            <dt>Bot 帳號</dt>
            <dd>
              {status?.bot_user ? (
                <>
                  {status.bot_user.username}{" "}
                  <span className="mono">({status.bot_user.id})</span>
                </>
              ) : (
                "尚未連線"
              )}
            </dd>
            <dt>心跳延遲</dt>
            <dd className="mono">
              {status?.latency_ms !== null && status?.latency_ms !== undefined
                ? `${status.latency_ms} ms`
                : "—"}
            </dd>
            <dt>Daemon 版本</dt>
            <dd className="mono">{status?.daemon_version ?? "連線中..."}</dd>
          </dl>
        </article>

        <article className="card">
          <h2 className="card-title">
            <Server size={18} aria-hidden="true" />
            伺服器與信任邊界
          </h2>
          <dl className="kv-list">
            <dt>目標伺服器就緒</dt>
            <dd>
              {status?.target_guild_ready ? (
                <span className="badge badge-ok">已鎖定就緒</span>
              ) : (
                <span className="badge badge-neutral">尚未就緒</span>
              )}
            </dd>
            <dt>Bot 已加入伺服器數</dt>
            <dd className="mono">{status?.guild_count ?? 0}</dd>
            <dt>白名單伺服器數</dt>
            <dd className="mono">{allowedGuildCount}</dd>
            <dt>安全設定檢查</dt>
            <dd>
              Token {status?.configured.has_token ? "✓" : "✗"} ／ Guild{" "}
              {status?.configured.has_guild ? "✓" : "✗"} ／ Trusted{" "}
              {status?.configured.has_trusted_sender ? "✓" : "✗"}
            </dd>
            <dt>音樂引擎</dt>
            <dd>
              <span className={`badge ${musicMeta.className}`}>
                {musicMeta.label}
              </span>
            </dd>
          </dl>
        </article>

        <article className="card">
          <h2 className="card-title">
            <Sparkles size={18} aria-hidden="true" />
            Muse Adapter
          </h2>
          <dl className="kv-list">
            <dt>對接模式</dt>
            <dd>{museKindLabel(status?.muse.kind)}</dd>
            <dt>健康狀態</dt>
            <dd>
              {status?.muse.ok === true ? (
                <span className="badge badge-ok">正常</span>
              ) : status?.muse.ok === false ? (
                <span className="badge badge-err">異常</span>
              ) : (
                <span className="badge badge-neutral">尚未測試</span>
              )}
            </dd>
            <dt>詳細說明</dt>
            <dd>
              {museTest
                ? `${museTest.detail}（${museTest.latency_ms} ms）`
                : status?.muse.detail || "可點擊下方按鈕執行即時測試"}
            </dd>
          </dl>
          <div className="btn-row" style={{ marginTop: "0.85rem" }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busyAction !== null || isDaemonOffline}
              onClick={handleQuickMuseTest}
            >
              測試 Muse 連線
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onNavigate("settings")}
            >
              修改設定
            </button>
          </div>
        </article>

        <article className="card">
          <h2 className="card-title">
            <Activity size={18} aria-hidden="true" />
            本機 HTTP API（127.0.0.1）
          </h2>
          <dl className="kv-list">
            <dt>監聽位址</dt>
            <dd className="mono">
              {status?.api.port ? `http://127.0.0.1:${status.api.port}` : "尚未啟動"}
            </dd>
            <dt>驗證方式</dt>
            <dd>Authorization: Bearer（Windows 憑證管理員）</dd>
            <dt>端點</dt>
            <dd className="mono">/health, /reply, /typing</dd>
          </dl>
          <div className="btn-row" style={{ marginTop: "0.85rem" }}>
            <button type="button" className="btn btn-sm" onClick={handleCopyToken}>
              <Copy size={14} aria-hidden="true" />
              複製 API Token（30 秒自動清除）
            </button>
            <button type="button" className="btn btn-sm" onClick={handleOpenLogs}>
              <FolderOpen size={14} aria-hidden="true" />
              開啟日誌資料夾
            </button>
          </div>
        </article>
      </div>

      <article className="card">
        <h2 className="card-title">防刷頻與處理計數</h2>
        <div className="counters-grid">
          <div className="counter-tile">
            <div className="counter-label">已接受（總計）</div>
            <div className="counter-value">{status?.counters.accepted ?? 0}</div>
            {byScope && (
              <div className="field-hint mono" style={{ marginTop: "0.2rem" }}>
                Owner {byScope.owner} · 朋友 {byScope.friend} · 公開 {byScope.public}
              </div>
            )}
          </div>
          <div className="counter-tile">
            <div className="counter-label">已丟棄（未授權/未提及）</div>
            <div className="counter-value">{status?.counters.dropped ?? 0}</div>
          </div>
          <div className="counter-tile">
            <div className="counter-label">冷卻／超限攔截</div>
            <div className="counter-value">{status?.counters.rate_limited ?? 0}</div>
          </div>
          <div className="counter-tile">
            <div className="counter-label">隱私攔截（未送出）</div>
            <div className="counter-value">{status?.counters.privacy_blocked ?? 0}</div>
          </div>
          <div className="counter-tile">
            <div className="counter-label">已送出回覆</div>
            <div className="counter-value">{status?.counters.replies_sent ?? 0}</div>
          </div>
          <div className="counter-tile">
            <div className="counter-label">狀態不明（待人工確認）</div>
            <div className="counter-value">{status?.counters.unknown_pending ?? 0}</div>
          </div>
          <div className="counter-tile">
            <div className="counter-label">失敗 / 已手動處理</div>
            <div className="counter-value">{status?.counters.failed ?? 0}</div>
          </div>
        </div>
      </article>
    </section>
  );
}
