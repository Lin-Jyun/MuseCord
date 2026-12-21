import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, Play, Sparkles } from "lucide-react";
import { api } from "../api";
import { copyTextToClipboard } from "../clipboard";
import { resolveAllowedGuildIds } from "../defaults";
import {
  buildInviteUrl,
  INVITE_PERMISSIONS_TEXT,
  INVITE_PERMISSIONS_TEXT_VOICE,
} from "../invite";
import type {
  Config,
  MuseAuthScheme,
  MuseKind,
  MuseRequestFormat,
  MuseTestResult,
  NavTab,
  VaultStatus,
} from "../types";

interface SetupWizardPageProps {
  config: Config | null;
  vaultStatus: VaultStatus | null;
  onConfigUpdated: (cfg: Config) => void;
  onVaultUpdated: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

export function SetupWizardPage({
  config,
  vaultStatus,
  onConfigUpdated,
  onVaultUpdated,
  onNavigate,
  onToast,
}: SetupWizardPageProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Step 1
  const [clientId, setClientId] = useState("");
  const [guildId, setGuildId] = useState(
    resolveAllowedGuildIds(config)[0] ?? config?.allowed_guild_id ?? ""
  );
  const [guildError, setGuildError] = useState<string | null>(null);

  // Step 2
  const [ownerId, setOwnerId] = useState(config?.trusted_sender_ids[0] ?? "");
  const [ownerError, setOwnerError] = useState<string | null>(null);

  // Step 3 (strict password input, cleared immediately after submission)
  const [botToken, setBotToken] = useState("");

  // Step 4
  const [museKind, setMuseKind] = useState<MuseKind>(config?.muse.kind ?? "mock");
  const [museEndpoint, setMuseEndpoint] = useState(config?.muse.endpoint ?? "");
  const [museModel, setMuseModel] = useState(config?.muse.model ?? "");
  const [museFormat, setMuseFormat] = useState<MuseRequestFormat>(
    config?.muse.request_format ?? "openai_chat"
  );
  const [museAuthScheme, setMuseAuthScheme] = useState<MuseAuthScheme>(
    config?.muse.auth_scheme ?? "bearer"
  );
  const [museAuthHeader, setMuseAuthHeader] = useState(
    config?.muse.auth_header_name ?? "Authorization"
  );
  const [museApiKey, setMuseApiKey] = useState("");
  const [showMuseKey, setShowMuseKey] = useState(false);
  const [testResult, setTestResult] = useState<MuseTestResult | null>(null);

  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (config) {
      setGuildId(resolveAllowedGuildIds(config)[0] ?? config.allowed_guild_id ?? "");
      if (config.trusted_sender_ids.length > 0 && !ownerId) {
        setOwnerId(config.trusted_sender_ids[0]);
      }
      setMuseKind(config.muse.kind);
      setMuseEndpoint(config.muse.endpoint ?? "");
      setMuseModel(config.muse.model ?? "");
      setMuseFormat(config.muse.request_format);
      setMuseAuthScheme(config.muse.auth_scheme);
      setMuseAuthHeader(config.muse.auth_header_name);
    }
  }, [config]);

  function goToStep(next: 1 | 2 | 3 | 4) {
    setStep(next);
    requestAnimationFrame(() => headingRef.current?.focus());
  }

  const trimmedClientId = clientId.trim();
  const validClientId = SNOWFLAKE_RE.test(trimmedClientId);
  const textInviteUrl = validClientId
    ? buildInviteUrl(trimmedClientId, INVITE_PERMISSIONS_TEXT)
    : null;
  const voiceInviteUrl = validClientId
    ? buildInviteUrl(trimmedClientId, INVITE_PERMISSIONS_TEXT_VOICE)
    : null;

  async function copyText(text: string, label: string) {
    const copied = await copyTextToClipboard(text);
    if (copied) {
      onToast("ok", `已複製${label}`, "請貼上至瀏覽器開啟並邀請 Bot 加入目標伺服器。");
    } else {
      onToast(
        "warn",
        "無法自動複製",
        "請直接手動選取上方連結並複製，或至「權限與連線設定」使用邀請連結工具。"
      );
    }
  }

  async function handleSaveStep1(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = guildId.trim();
    if (!SNOWFLAKE_RE.test(cleaned)) {
      setGuildError("請輸入有效的 Discord 伺服器 ID（17–20 位純數字）。");
      return;
    }
    setGuildError(null);
    setSaving(true);
    try {
      const updated = await api.setConfig({
        allowed_guild_ids: [cleaned],
        allowed_guild_id: cleaned,
      });
      onConfigUpdated(updated);
      onToast(
        "ok",
        "已儲存伺服器白名單",
        `已將 ${cleaned} 設為白名單伺服器；之後可至「權限與連線設定」再加入其他伺服器。`
      );
      goToStep(2);
    } catch (err) {
      onToast("error", "儲存失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveStep2(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = ownerId.trim();
    if (!SNOWFLAKE_RE.test(cleaned)) {
      setOwnerError("請輸入有效的 Discord 使用者 ID（17–20 位純數字）。");
      return;
    }
    setOwnerError(null);
    setSaving(true);
    try {
      const existing = config?.trusted_sender_ids ?? [];
      const merged = Array.from(new Set([cleaned, ...existing]));
      const updated = await api.setConfig({ trusted_sender_ids: merged });
      onConfigUpdated(updated);
      onToast("ok", "已儲存受信任傳送者", `已將 Owner ID (${cleaned}) 加入白名單。`);
      goToStep(3);
    } catch (err) {
      onToast("error", "儲存失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSaveStep3(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = botToken.trim();
    if (!trimmed) {
      if (vaultStatus?.has_discord_bot_token) {
        goToStep(4);
        return;
      }
      onToast("warn", "請輸入 Bot Token", "請貼上從 Discord Developer Portal 產生的 Bot Token。");
      return;
    }
    setSaving(true);
    try {
      await api.setDiscordToken(trimmed);
      // Clear immediately after storing in Windows Credential Manager (never echo back)
      setBotToken("");
      await onVaultUpdated();
      onToast(
        "ok",
        "已安全寫入 Windows 憑證管理員",
        "Bot Token 已安全儲存並清除輸入欄位，不會以明文寫入檔案或回顯。"
      );
      goToStep(4);
    } catch (err) {
      onToast("error", "寫入憑證失敗", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveMuseStepConfig(): Promise<boolean> {
    setSaving(true);
    try {
      const updated = await api.setConfig({
        muse: {
          kind: museKind,
          endpoint:
            museKind === "mock" || museKind === "relay" ? null : museEndpoint.trim() || null,
          model: museModel.trim() || null,
          request_format: museFormat,
          auth_scheme: museAuthScheme,
          auth_header_name: museAuthHeader.trim() || "Authorization",
        },
      });
      onConfigUpdated(updated);

      if (museApiKey.trim()) {
        await api.setMuseKey(museApiKey.trim());
        setMuseApiKey("");
        setShowMuseKey(false);
        await onVaultUpdated();
      }
      return true;
    } catch (err) {
      onToast("error", "儲存 Muse 設定失敗", String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleTestMuse() {
    const ok = await saveMuseStepConfig();
    if (!ok) return;
    setSaving(true);
    try {
      const res = await api.testMuse();
      setTestResult(res);
      onToast(
        res.ok ? "ok" : "warn",
        res.ok ? "Muse 測試成功" : "Muse 測試未通過",
        `${res.detail}（${res.latency_ms} ms）`
      );
    } catch (err) {
      onToast("error", "Muse 測試錯誤", String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleFinishAndStart(e: React.FormEvent) {
    e.preventDefault();
    const ok = await saveMuseStepConfig();
    if (!ok) return;
    setSaving(true);
    try {
      await api.startBot();
      onToast("ok", "設定完成並已啟動 Bot", "正前往總覽儀表板檢視連線狀態。");
      onNavigate("dashboard");
    } catch (err) {
      onToast("warn", "設定已儲存，但啟動 Bot 時發生問題", String(err));
      onNavigate("dashboard");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-labelledby="wizard-heading">
      <div className="page-header">
        <div>
          <h1 id="wizard-heading" className="page-title">
            首次設定精靈
          </h1>
          <p className="page-subtitle">
            四個步驟完成 Discord 伺服器白名單、安全憑證寫入與 Muse 連線驗證
          </p>
        </div>
      </div>

      <nav aria-label="設定精靈步驟">
        <ol className="wizard-steps">
          {[
            { num: 1 as const, label: "建立 Bot 與邀請" },
            { num: 2 as const, label: "受信任傳送者" },
            { num: 3 as const, label: "儲存 Bot Token" },
            { num: 4 as const, label: "Muse 連線測試" },
          ].map((item) => (
            <li key={item.num}>
              <button
                type="button"
                className="wizard-step-btn"
                aria-current={step === item.num ? "step" : undefined}
                onClick={() => goToStep(item.num)}
              >
                <span className="wizard-step-num" aria-hidden="true">
                  {item.num}
                </span>
                <span>{item.label}</span>
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {step === 1 && (
        <form className="card form-stack" onSubmit={handleSaveStep1} noValidate>
          <h2 ref={headingRef} tabIndex={-1} className="card-title">
            步驟 1：建立 Discord Bot 並邀請進你的伺服器
          </h2>

          <ol className="checklist">
            <li>
              前往 Discord Developer Portal（<span className="mono">discord.com/developers/applications</span>）建立新的 Application 與 Bot。
            </li>
            <li>
              <strong>不需要開啟 Message Content Intent</strong>：MuseCord Phase 1 僅處理「@Bot 提及」與「私訊 DM」，Discord 原生就會附帶這類訊息內容，採最小權限設計並可避免 4014 權限錯誤。
            </li>
            <li>
              在 Bot 頁面<strong>關閉 Public Bot</strong>，防止陌生人將你的 Bot 邀請至其他伺服器。
            </li>
            <li>
              在 Installation 頁面選擇 <strong>Guild Install</strong>，並使用下方基本文字權限連結（權限整數 <span className="mono">68608</span>）邀請進你的單一伺服器。
              完成精靈後，可至「權限與連線設定」勾選其他已加入的伺服器，管理多伺服器白名單與邀請連結。
            </li>
          </ol>

          <div className="field">
            <label htmlFor="wiz-client-id">Application (Client) ID（選填，用於產生邀請連結）</label>
            <input
              id="wiz-client-id"
              name="client_id"
              type="text"
              inputMode="numeric"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="例如 123456789012345678"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
            <span className="field-hint">填入後會自動組合 OAuth2 邀請網址。</span>
          </div>

          {textInviteUrl && (
            <div className="form-stack" style={{ gap: "0.65rem" }}>
              <div>
                <div className="field-hint" style={{ marginBottom: "0.25rem" }}>
                  純文字權限（<span className="mono">68608</span>：檢視頻道 + 傳送訊息 + 讀取訊息歷史）
                </div>
                <div className="code-box mono">{textInviteUrl}</div>
                <div className="btn-row" style={{ marginTop: "0.4rem" }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => copyText(textInviteUrl, "文字權限邀請連結")}
                  >
                    <Copy size={14} aria-hidden="true" />
                    複製純文字邀請連結
                  </button>
                  {voiceInviteUrl && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => copyText(voiceInviteUrl, "含語音權限邀請連結")}
                    >
                      <Copy size={14} aria-hidden="true" />
                      複製文字＋語音音樂邀請連結（3214336）
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="field">
            <label htmlFor="wiz-guild-id">
              伺服器 ID（加入白名單）<span aria-hidden="true"> *</span>
            </label>
            <input
              id="wiz-guild-id"
              name="allowed_guild_id"
              type="text"
              inputMode="numeric"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              aria-invalid={guildError ? "true" : undefined}
              aria-describedby="wiz-guild-hint wiz-guild-err"
              placeholder="在 Discord 對伺服器圖示按右鍵 → 複製伺服器 ID"
              value={guildId}
              onChange={(e) => {
                setGuildId(e.target.value);
                if (guildError) setGuildError(null);
              }}
            />
            <span id="wiz-guild-hint" className="field-hint">
              需先在 Discord「使用者設定 → 進階」開啟「開發者模式」。此步驟會把白名單設為僅此伺服器；非白名單伺服器的所有訊息皆會在背景層直接丟棄。
            </span>
            {guildError && (
              <span id="wiz-guild-err" className="field-error" role="alert">
                {guildError}
              </span>
            )}
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={saving}>
              儲存並前往步驟 2
            </button>
          </div>
        </form>
      )}

      {step === 2 && (
        <form className="card form-stack" onSubmit={handleSaveStep2} noValidate>
          <h2 ref={headingRef} tabIndex={-1} className="card-title">
            步驟 2：輸入你的 Discord 使用者 ID（受信任傳送者）
          </h2>
          <p className="page-subtitle">
            MuseCord 預設採 Default-Deny（預設拒絕）：只有在白名單內的使用者 @Bot 或私訊才會觸發 Muse，其餘人士訊息不會進入 AI 上下文或消耗 Token。
          </p>

          <div className="field">
            <label htmlFor="wiz-owner-id">
              Owner Discord User ID <span aria-hidden="true">*</span>
            </label>
            <input
              id="wiz-owner-id"
              name="owner_id"
              type="text"
              inputMode="numeric"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              aria-invalid={ownerError ? "true" : undefined}
              aria-describedby="wiz-owner-hint wiz-owner-err"
              placeholder="對自己的頭像按右鍵 → 複製使用者 ID"
              value={ownerId}
              onChange={(e) => {
                setOwnerId(e.target.value);
                if (ownerError) setOwnerError(null);
              }}
            />
            <span id="wiz-owner-hint" className="field-hint">
              17–20 位純數字 Snowflake ID。完成精靈後可於「權限與連線設定」增減白名單。
            </span>
            {ownerError && (
              <span id="wiz-owner-err" className="field-error" role="alert">
                {ownerError}
              </span>
            )}
          </div>

          <div className="btn-row">
            <button type="button" className="btn" onClick={() => goToStep(1)}>
              上一步
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              儲存並前往步驟 3
            </button>
          </div>
        </form>
      )}

      {step === 3 && (
        <form className="card form-stack" onSubmit={handleSaveStep3} noValidate>
          <h2 ref={headingRef} tabIndex={-1} className="card-title">
            <KeyRound size={18} aria-hidden="true" />
            步驟 3：安全儲存 Discord Bot Token
          </h2>

          <div className={vaultStatus?.has_discord_bot_token ? "callout callout-ok" : "callout callout-info"}>
            <div className="callout-body">
              <strong>
                目前金庫狀態：
                {vaultStatus?.has_discord_bot_token
                  ? "已安全儲存於 Windows 憑證管理員"
                  : "尚未設定 Bot Token"}
              </strong>
              <div>
                Token 僅透過本機殼層直接寫入 Windows Credential Manager（<span className="mono">MuseCord / discord_bot_token</span>），送出後立即清空輸入框，絕不明文寫檔或回顯。
              </div>
            </div>
          </div>

          <div className="field">
            <label htmlFor="wiz-bot-token">
              Discord Bot Token {vaultStatus?.has_discord_bot_token ? "（留空則沿用既有憑證）" : "*"}
            </label>
            <input
              id="wiz-bot-token"
              name="discord_bot_token"
              type="password"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="貼上 Bot Token（固定遮罩，送出後自動清空）"
              aria-describedby="wiz-token-hint"
              value={botToken}
              onChange={(e) => setBotToken(e.target.value)}
            />
            <span id="wiz-token-hint" className="field-hint">
              若更換電腦需重新於此輸入憑證。請勿使用個人帳號 User Token（嚴禁 Self-bot）。
            </span>
          </div>

          <div className="btn-row">
            <button type="button" className="btn" onClick={() => goToStep(2)}>
              上一步
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {botToken.trim() ? "寫入憑證管理員並下一步" : "沿用既有憑證並下一步"}
            </button>
          </div>
        </form>
      )}

      {step === 4 && (
        <form className="card form-stack" onSubmit={handleFinishAndStart} noValidate>
          <h2 ref={headingRef} tabIndex={-1} className="card-title">
            <Sparkles size={18} aria-hidden="true" />
            步驟 4：選擇並測試 Muse Adapter
          </h2>

          <fieldset>
            <legend>Muse 對接模式</legend>
            <div className="radio-group">
              <label className="radio-option">
                <input
                  type="radio"
                  name="muse_kind"
                  value="relay"
                  checked={museKind === "relay"}
                  onChange={() => setMuseKind("relay")}
                />
                <span>
                  <strong>Muse 中繼（推薦）</strong>
                  <br />
                  <span className="field-hint">
                    透過自架 Cloudflare Worker 與 Muse 主聊天共用記憶；設定完成後請至「權限與連線設定 → Muse 中繼」填入 Worker 網址並產生金鑰。
                  </span>
                </span>
              </label>

              <label className="radio-option">
                <input
                  type="radio"
                  name="muse_kind"
                  value="mock"
                  checked={museKind === "mock"}
                  onChange={() => setMuseKind("mock")}
                />
                <span>
                  <strong>Mock 模擬模式（首次驗證推薦）</strong>
                  <br />
                  <span className="field-hint">
                    不依賴外部網路，立即回傳測試文字，用來驗證 Discord 連線與權限過濾。
                  </span>
                </span>
              </label>

              <label className="radio-option">
                <input
                  type="radio"
                  name="muse_kind"
                  value="http_api"
                  checked={museKind === "http_api"}
                  onChange={() => setMuseKind("http_api")}
                />
                <span>
                  <strong>HTTP API（OpenAI-compatible / REST Webhook）</strong>
                  <br />
                  <span className="field-hint">
                    透過 HTTPS 或本機 127.0.0.1 / localhost 端點呼叫你的 Muse 服務。
                  </span>
                </span>
              </label>

              <label className="radio-option">
                <input
                  type="radio"
                  name="muse_kind"
                  value="http_web"
                  checked={museKind === "http_web"}
                  onChange={() => setMuseKind("http_web")}
                />
                <span>
                  <strong>HTTP Web Bridge（授權網頁轉接橋）</strong>
                  <br />
                  <span className="field-hint">
                    透過自架或授權的本機 HTTP 橋接端點與網頁版 Muse 溝通。
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          {(museKind === "http_api" || museKind === "http_web") && (
            <>
              <div className="field">
                <label htmlFor="wiz-muse-endpoint">Muse Endpoint URL</label>
                <input
                  id="wiz-muse-endpoint"
                  name="muse_endpoint"
                  type="url"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="https://... 或 http://127.0.0.1:8080/chat"
                  value={museEndpoint}
                  onChange={(e) => setMuseEndpoint(e.target.value)}
                />
                <span className="field-hint">
                  基於防 SSRF 原則，僅允許 <span className="mono">https://</span> 或本機 <span className="mono">http://127.0.0.1</span> / <span className="mono">localhost</span>。
                </span>
              </div>

              <div className="field">
                <label htmlFor="wiz-muse-model">Model 名稱（選填）</label>
                <input
                  id="wiz-muse-model"
                  name="muse_model"
                  type="text"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="例如 muse-default"
                  value={museModel}
                  onChange={(e) => setMuseModel(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="wiz-muse-format">請求格式</label>
                <select
                  id="wiz-muse-format"
                  name="request_format"
                  value={museFormat}
                  onChange={(e) => setMuseFormat(e.target.value as MuseRequestFormat)}
                >
                  <option value="openai_chat">OpenAI Chat Completions (openai_chat)</option>
                  <option value="simple">精簡 JSON (simple)</option>
                </select>
              </div>

              <div className="field">
                <label htmlFor="wiz-muse-auth">驗證方式</label>
                <select
                  id="wiz-muse-auth"
                  name="auth_scheme"
                  value={museAuthScheme}
                  onChange={(e) => setMuseAuthScheme(e.target.value as MuseAuthScheme)}
                >
                  <option value="bearer">Bearer Token</option>
                  <option value="header">自訂 HTTP Header</option>
                  <option value="none">無需驗證（本機免認證橋接）</option>
                </select>
              </div>

              {museAuthScheme === "header" && (
                <div className="field">
                  <label htmlFor="wiz-muse-header">自訂驗證 Header 名稱</label>
                  <input
                    id="wiz-muse-header"
                    name="auth_header_name"
                    type="text"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={museAuthHeader}
                    onChange={(e) => setMuseAuthHeader(e.target.value)}
                  />
                </div>
              )}

              {museAuthScheme !== "none" && (
                <div className="field">
                  <label htmlFor="wiz-muse-key">
                    Muse API Key（{vaultStatus?.has_muse_api_key ? "已設定，留空不變" : "選填"}）
                  </label>
                  <div className="password-row">
                    <input
                      id="wiz-muse-key"
                      name="muse_api_key"
                      type={showMuseKey ? "text" : "password"}
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="將安全存入 Windows 憑證管理員"
                      value={museApiKey}
                      onChange={(e) => setMuseApiKey(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn"
                      aria-pressed={showMuseKey}
                      aria-label={showMuseKey ? "隱藏 API Key" : "顯示 API Key"}
                      onClick={() => setShowMuseKey((v) => !v)}
                    >
                      {showMuseKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {testResult && (
            <div className={`callout ${testResult.ok ? "callout-ok" : "callout-warn"}`} role="status">
              <div className="callout-body">
                <strong>
                  {testResult.ok ? "測試成功" : "測試失敗"}（{testResult.latency_ms} ms）
                </strong>
                <div>{testResult.detail}</div>
              </div>
            </div>
          )}

          <div className="btn-row">
            <button type="button" className="btn" onClick={() => goToStep(3)}>
              上一步
            </button>
            <button type="button" className="btn" disabled={saving} onClick={handleTestMuse}>
              <Check size={16} aria-hidden="true" />
              儲存並測試 Muse 連線
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              <Play size={16} aria-hidden="true" />
              完成設定並啟動 Bot
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
