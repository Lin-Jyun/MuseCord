import { useCallback, useEffect, useRef, useState } from "react";
import {
  Brain,
  Copy,
  FileClock,
  FolderOpen,
  LayoutDashboard,
  Music,
  ShieldCheck,
  Sliders,
  Smile,
  Wand2,
} from "lucide-react";
import { api, isTauriRuntime } from "./api";
import { AuditLogPage } from "./components/AuditLogPage";
import { DashboardPage } from "./components/DashboardPage";
import { MemoryPage } from "./components/MemoryPage";
import { MusicPage } from "./components/MusicPage";
import { PersonasPage } from "./components/PersonasPage";
import { PrivacyPage } from "./components/PrivacyPage";
import { SettingsPage } from "./components/SettingsPage";
import { SetupWizardPage } from "./components/SetupWizardPage";
import type {
  Config,
  NavTab,
  ReplyStatus,
  StatusSnapshot,
  UpdateCheckResult,
  UpdateSettings,
  UpdateStateEvent,
  VaultStatus,
} from "./types";

interface ToastItem {
  id: number;
  level: "info" | "warn" | "error" | "ok";
  title: string;
  body: string;
}

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("dashboard");
  const [auditInitialFilter, setAuditInitialFilter] = useState<ReplyStatus | "all">("all");
  const [status, setStatus] = useState<StatusSnapshot | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [appVersion, setAppVersion] = useState<string>("0.1.0");
  const [updateState, setUpdateState] = useState<UpdateStateEvent | null>(null);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckResult | null>(null);
  const [updateSettings, setUpdateSettings] = useState<UpdateSettings | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);
  const didAutoRouteRef = useRef(false);

  const pushToast = useCallback(
    (level: "info" | "warn" | "error" | "ok", title: string, body: string) => {
      const id = toastIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, level, title, body }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5200);
    },
    []
  );

  const refreshVault = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const v = await api.getVaultStatus();
      setVaultStatus(v);
    } catch (err) {
      pushToast("error", "讀取憑證狀態失敗", String(err));
    }
  }, [pushToast]);

  const refreshAll = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const [st, cfg, v, updSettings, paths] = await Promise.all([
        api.getStatus().catch(() => null),
        api.getConfig().catch(() => null),
        api.getVaultStatus().catch(() => null),
        api.getUpdateSettings().catch(() => null),
        api.getAppPaths().catch(() => null),
      ]);
      if (st) {
        setStatus(st);
        if (
          !didAutoRouteRef.current &&
          !st.configured.has_token &&
          !st.configured.has_guild &&
          !st.configured.has_trusted_sender &&
          st.daemon_version !== "offline"
        ) {
          didAutoRouteRef.current = true;
          setActiveTab("wizard");
        }
      }
      if (cfg) setConfig(cfg);
      if (v) setVaultStatus(v);
      if (updSettings) setUpdateSettings(updSettings);
      if (paths?.app_version) setAppVersion(paths.app_version);
    } catch (err) {
      pushToast("error", "同步狀態失敗", String(err));
    }
  }, [pushToast]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void refreshAll();

    let unlistenStatus: (() => void) | undefined;
    let unlistenNotify: (() => void) | undefined;
    let unlistenUpdate: (() => void) | undefined;

    void api.onStatus((nextStatus) => {
      setStatus(nextStatus);
    }).then((fn) => {
      unlistenStatus = fn;
    });

    void api.onNotify((evt) => {
      pushToast(evt.level, evt.title, evt.body);
    }).then((fn) => {
      unlistenNotify = fn;
    });

    void api.onUpdateState((evt) => {
      setUpdateState(evt);
      if (evt.phase !== "checking") {
        void api
          .getUpdateSettings()
          .then((s) => setUpdateSettings(s))
          .catch(() => undefined);
      }
    }).then((fn) => {
      unlistenUpdate = fn;
    });

    // Retry initial fetch once after short delay in case daemon was still bootstrapping
    const timer = window.setTimeout(() => {
      void refreshAll();
    }, 1200);

    return () => {
      window.clearTimeout(timer);
      unlistenStatus?.();
      unlistenNotify?.();
      unlistenUpdate?.();
    };
  }, [refreshAll, pushToast]);

  const statusDot =
    status?.bot === "ready"
      ? "dot-green"
      : status?.bot === "connecting" || status?.bot === "reconnecting"
      ? "dot-yellow"
      : "dot-red";

  const statusText =
    status?.bot === "ready"
      ? "Bot 已連線"
      : status?.bot === "connecting"
      ? "連線中..."
      : status?.bot === "reconnecting"
      ? "重新連線中..."
      : status?.bot === "fatal"
      ? "發生錯誤"
      : "Bot 已停止";

  function handleNavigate(tab: NavTab, auditFilter?: "unknown") {
    if (tab === "audit") {
      setAuditInitialFilter(auditFilter ?? "all");
    }
    setActiveTab(tab);
  }

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="主導覽列">
        <div className="brand-header">
          <div className="brand-logo" aria-hidden="true">
            M
          </div>
          <div>
            <p className="brand-title">MuseCord</p>
            <p className="brand-sub">Discord × Muse 控制台</p>
          </div>
        </div>

        <div className="status-pill" role="status" aria-live="polite">
          <span className={`dot ${statusDot}`} aria-hidden="true" />
          <span>{statusText}</span>
        </div>

        <nav aria-label="功能分頁">
          <ul className="nav-list">
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "dashboard" ? "page" : undefined}
                onClick={() => handleNavigate("dashboard")}
              >
                <LayoutDashboard size={17} aria-hidden="true" />
                <span>總覽儀表板</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "personas" ? "page" : undefined}
                onClick={() => handleNavigate("personas")}
              >
                <Smile size={17} aria-hidden="true" />
                <span>人設</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "memory" ? "page" : undefined}
                onClick={() => handleNavigate("memory")}
              >
                <Brain size={17} aria-hidden="true" />
                <span>記憶管理</span>
                {(status?.memory?.pending_count ?? 0) > 0 && (
                  <span
                    className="nav-badge"
                    aria-label={`${status?.memory?.pending_count} 筆待審核記憶`}
                  >
                    {status?.memory?.pending_count}
                  </span>
                )}
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "privacy" ? "page" : undefined}
                onClick={() => handleNavigate("privacy")}
              >
                <ShieldCheck size={17} aria-hidden="true" />
                <span>隱私防護</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "music" ? "page" : undefined}
                onClick={() => handleNavigate("music")}
              >
                <Music size={17} aria-hidden="true" />
                <span>音樂</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "wizard" ? "page" : undefined}
                onClick={() => handleNavigate("wizard")}
              >
                <Wand2 size={17} aria-hidden="true" />
                <span>首次設定精靈</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "settings" ? "page" : undefined}
                onClick={() => handleNavigate("settings")}
              >
                <Sliders size={17} aria-hidden="true" />
                <span>權限與連線設定</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="nav-btn"
                aria-current={activeTab === "audit" ? "page" : undefined}
                onClick={() => handleNavigate("audit")}
              >
                <FileClock size={17} aria-hidden="true" />
                <span>紀錄與監控</span>
                {status && status.counters.unknown_pending > 0 && (
                  <span className="nav-badge" aria-label={`${status.counters.unknown_pending} 筆待處理`}>
                    {status.counters.unknown_pending}
                  </span>
                )}
              </button>
            </li>
          </ul>
        </nav>

        <div className="sidebar-footer">
          <button
            type="button"
            className="btn btn-sm"
            onClick={async () => {
              try {
                await api.copyLocalApiToken();
                pushToast(
                  "ok",
                  "已複製本機 API Token",
                  "已寫入系統剪貼簿（30 秒後自動清除）。"
                );
              } catch (err) {
                pushToast("error", "複製失敗", String(err));
              }
            }}
          >
            <Copy size={14} aria-hidden="true" />
            複製 API Token
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={async () => {
              try {
                await api.openLogsDir();
              } catch (err) {
                pushToast("error", "無法開啟日誌資料夾", String(err));
              }
            }}
          >
            <FolderOpen size={14} aria-hidden="true" />
            開啟日誌資料夾
          </button>
          <div className="sidebar-meta">
            {status?.api.port ? `API 127.0.0.1:${status.api.port}` : "API 待命中"} · v
            {status?.daemon_version ?? "0.1.0"}
          </div>
        </div>
      </aside>

      <main className="main-area">
        {!isTauriRuntime() && (
          <div className="callout callout-warn" role="status">
            <div className="callout-body">
              <strong>目前在一般瀏覽器預覽模式</strong>
              <div>Tauri 桌面殼層與 Windows 憑證管理員僅於桌面應用程式執行時啟用。</div>
            </div>
          </div>
        )}

        {activeTab === "dashboard" && (
          <DashboardPage
            status={status}
            config={config}
            updateState={updateState}
            updateCheck={updateCheck}
            onConfigUpdated={setConfig}
            onRefresh={refreshAll}
            onNavigate={handleNavigate}
            onToast={pushToast}
          />
        )}

        {activeTab === "personas" && (
          <PersonasPage
            config={config}
            status={status}
            onConfigUpdated={setConfig}
            onRefresh={refreshAll}
            onToast={pushToast}
          />
        )}

        {activeTab === "memory" && (
          <MemoryPage
            config={config}
            status={status}
            onConfigUpdated={setConfig}
            onRefresh={refreshAll}
            onToast={pushToast}
          />
        )}

        {activeTab === "privacy" && (
          <PrivacyPage
            config={config}
            status={status}
            onConfigUpdated={setConfig}
            onToast={pushToast}
          />
        )}

        {activeTab === "music" && (
          <MusicPage
            config={config}
            status={status}
            onNavigate={handleNavigate}
            onRefresh={refreshAll}
            onToast={pushToast}
          />
        )}

        {activeTab === "wizard" && (
          <SetupWizardPage
            config={config}
            vaultStatus={vaultStatus}
            onConfigUpdated={setConfig}
            onVaultUpdated={refreshVault}
            onNavigate={handleNavigate}
            onToast={pushToast}
          />
        )}

        {activeTab === "settings" && (
          <SettingsPage
            config={config}
            status={status}
            vaultStatus={vaultStatus}
            appVersion={appVersion}
            updateState={updateState}
            updateCheck={updateCheck}
            updateSettings={updateSettings}
            onUpdateCheckResult={setUpdateCheck}
            onUpdateSettingsChanged={setUpdateSettings}
            onConfigUpdated={setConfig}
            onVaultUpdated={refreshVault}
            onToast={pushToast}
          />
        )}

        {activeTab === "audit" && (
          <AuditLogPage
            initialFilter={auditInitialFilter}
            onStatusRefresh={refreshAll}
            onToast={pushToast}
          />
        )}
      </main>

      <div className="toast-stack" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.level}`} role="status">
            <div className="toast-title">{t.title}</div>
            <div>{t.body}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
export default App;
