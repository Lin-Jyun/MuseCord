import { useCallback, useEffect, useState } from "react";
import {
  Info,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { api, isTauriRuntime } from "../api";
import { errorText, resolvePrivacyConfig } from "../defaults";
import type { Config, PrivacyConfig, StatusSnapshot } from "../types";

interface PrivacyPageProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;
const MAX_PLACEHOLDER = 200;
const MAX_KEYWORDS = 200;
const MIN_KEYWORD_LEN = 2;
const MAX_KEYWORD_LEN = 200;
const MAX_PRIVATE_GUILDS = 20;

export function PrivacyPage({
  config,
  status,
  onConfigUpdated,
  onToast,
}: PrivacyPageProps) {
  const tauri = isTauriRuntime();
  const initialPrivacy = resolvePrivacyConfig(config?.privacy);

  const [builtinPiiBlock, setBuiltinPiiBlock] = useState(initialPrivacy.builtin_pii_block);
  const [notifyTrayOnBlock, setNotifyTrayOnBlock] = useState(
    initialPrivacy.notify_tray_on_block
  );
  const [placeholderText, setPlaceholderText] = useState(
    initialPrivacy.blocked_placeholder_text
  );
  const [privateGuildIds, setPrivateGuildIds] = useState<string[]>(
    initialPrivacy.private_guild_ids
  );
  const [manualGuildId, setManualGuildId] = useState("");
  const [savingPrivacy, setSavingPrivacy] = useState(false);

  const [keywords, setKeywords] = useState<string[]>([]);
  const [savedKeywords, setSavedKeywords] = useState<string[]>([]);
  const [keywordsLoaded, setKeywordsLoaded] = useState(false);
  const [keywordsLoading, setKeywordsLoading] = useState(false);
  const [keywordsSaving, setKeywordsSaving] = useState(false);
  const [keywordsError, setKeywordsError] = useState<string | null>(null);
  const [newKeyword, setNewKeyword] = useState("");

  useEffect(() => {
    if (!config) return;
    const p = resolvePrivacyConfig(config.privacy);
    setBuiltinPiiBlock(p.builtin_pii_block);
    setNotifyTrayOnBlock(p.notify_tray_on_block);
    setPlaceholderText(p.blocked_placeholder_text);
    setPrivateGuildIds(p.private_guild_ids);
  }, [config]);

  const loadKeywords = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setKeywordsLoading(true);
    setKeywordsError(null);
    try {
      const list = await api.getPrivacyKeywords();
      const normalized = Array.isArray(list) ? list : [];
      setKeywords(normalized);
      setSavedKeywords(normalized);
      setKeywordsLoaded(true);
    } catch (err) {
      const msg = errorText(err);
      setKeywordsError(msg);
      onToast("error", "讀取敏感詞金庫失敗", msg);
    } finally {
      setKeywordsLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void loadKeywords();
  }, [loadKeywords]);

  const joinedGuilds = status?.joined_guilds ?? [];
  const joinedIds = new Set(joinedGuilds.map((g) => g.id));
  const manualPrivateIds = privateGuildIds.filter((id) => !joinedIds.has(id));
  const keywordsDirty =
    keywordsLoaded &&
    (keywords.length !== savedKeywords.length ||
      keywords.some((kw, index) => kw !== savedKeywords[index]));

  function handleAddKeyword() {
    const trimmed = newKeyword.trim();
    if (trimmed.length < MIN_KEYWORD_LEN) {
      onToast("warn", "敏感詞太短", `每個敏感詞至少需 ${MIN_KEYWORD_LEN} 個字元。`);
      return;
    }
    if (trimmed.length > MAX_KEYWORD_LEN) {
      onToast("warn", "敏感詞太長", `每個敏感詞不可超過 ${MAX_KEYWORD_LEN} 個字元。`);
      return;
    }
    if (keywords.includes(trimmed)) {
      onToast("info", "敏感詞已存在", `「${trimmed}」已經在清單中，不需重複加入。`);
      return;
    }
    if (keywords.length >= MAX_KEYWORDS) {
      onToast("warn", "敏感詞已達上限", `敏感詞清單最多 ${MAX_KEYWORDS} 筆。`);
      return;
    }
    setKeywords((prev) => [...prev, trimmed]);
    setNewKeyword("");
  }

  function handleRemoveKeyword(keyword: string) {
    setKeywords((prev) => prev.filter((kw) => kw !== keyword));
  }

  async function handleSaveKeywords() {
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "敏感詞金庫僅能於 MuseCord 桌面應用程式讀取與儲存。");
      return;
    }
    if (keywords.length > MAX_KEYWORDS) {
      onToast("warn", "敏感詞清單超限", `敏感詞清單最多 ${MAX_KEYWORDS} 筆。`);
      return;
    }
    const invalid = keywords.find(
      (kw) => kw.trim().length < MIN_KEYWORD_LEN || kw.trim().length > MAX_KEYWORD_LEN
    );
    if (invalid !== undefined) {
      onToast(
        "warn",
        "敏感詞長度無效",
        "每個敏感詞須為 2–200 個字元。請先移除或修正不合規定的項目。"
      );
      return;
    }
    const cleaned = Array.from(new Set(keywords.map((kw) => kw.trim())));
    setKeywordsSaving(true);
    try {
      await api.setPrivacyKeywords(cleaned);
      setKeywords(cleaned);
      setSavedKeywords(cleaned);
      setKeywordsLoaded(true);
      setKeywordsError(null);
      onToast(
        "ok",
        "已儲存敏感詞清單",
        `已使用 Windows DPAPI 加密寫入本機金庫並同步至背景服務，共 ${cleaned.length} 個敏感詞。`
      );
    } catch (err) {
      onToast("error", "儲存敏感詞清單失敗", errorText(err));
    } finally {
      setKeywordsSaving(false);
    }
  }

  function togglePrivateGuild(id: string, checked: boolean) {
    if (checked) {
      if (privateGuildIds.includes(id)) return;
      if (privateGuildIds.length >= MAX_PRIVATE_GUILDS) {
        onToast("warn", "私人伺服器已達上限", `最多可設定 ${MAX_PRIVATE_GUILDS} 個私人伺服器 ID。`);
        return;
      }
      setPrivateGuildIds((prev) => [...prev, id]);
      const members = joinedGuilds.find((g) => g.id === id)?.member_count ?? null;
      if (members !== null && members > 1) {
        onToast(
          "warn",
          "這個伺服器還有其他成員",
          `此伺服器目前有 ${members} 位成員。設為私人伺服器後，你（Owner）在這裡的發言將不再套用自訂敏感詞與個資攔截，其他成員會看得到。請確認這真的是只有你使用的伺服器。`
        );
      }
    } else {
      setPrivateGuildIds((prev) => prev.filter((item) => item !== id));
    }
  }

  function handleAddPrivateGuild() {
    const trimmed = manualGuildId.trim();
    if (!SNOWFLAKE_RE.test(trimmed)) {
      onToast("warn", "伺服器 ID 格式錯誤", "請輸入 17–20 位純數字的 Discord 伺服器 ID。");
      return;
    }
    if (privateGuildIds.includes(trimmed)) {
      onToast("info", "已在私人伺服器清單中", `伺服器 ${trimmed} 已經存在。`);
      return;
    }
    if (privateGuildIds.length >= MAX_PRIVATE_GUILDS) {
      onToast("warn", "私人伺服器已達上限", `最多可設定 ${MAX_PRIVATE_GUILDS} 個私人伺服器 ID。`);
      return;
    }
    setPrivateGuildIds((prev) => [...prev, trimmed]);
    setManualGuildId("");
  }

  async function handleSavePrivacy(e: React.FormEvent) {
    e.preventDefault();
    if (!isTauriRuntime()) {
      onToast("info", "僅限桌面應用程式", "隱私設定需要 MuseCord 桌面殼層與背景服務。");
      return;
    }
    const text = placeholderText.trim();
    if (!text) {
      onToast("warn", "安全提示文字不可為空", "被攔截時必須有可顯示的安全提示文字。");
      return;
    }
    if (text.length > MAX_PLACEHOLDER) {
      onToast("warn", "安全提示文字過長", `安全提示文字不可超過 ${MAX_PLACEHOLDER} 字。`);
      return;
    }
    const nextPrivacy: PrivacyConfig = {
      private_guild_ids: Array.from(new Set(privateGuildIds)),
      builtin_pii_block: builtinPiiBlock,
      blocked_placeholder_text: text,
      notify_tray_on_block: notifyTrayOnBlock,
    };
    setSavingPrivacy(true);
    try {
      const updated = await api.setConfig({ privacy: nextPrivacy });
      onConfigUpdated(updated);
      setPlaceholderText(text);
      onToast(
        "ok",
        "已儲存隱私防護設定",
        "背景服務已即時套用新的頻道防護、PII 規則與私人伺服器例外。"
      );
    } catch (err) {
      onToast("error", "儲存隱私設定失敗", errorText(err));
    } finally {
      setSavingPrivacy(false);
    }
  }

  return (
    <section aria-labelledby="privacy-heading">
      <div className="page-header">
        <div>
          <h1 id="privacy-heading" className="page-title">
            隱私防護
          </h1>
          <p className="page-subtitle">
            雙層隱私防護：場景感知提示詞收緊 ＋ 本機出站硬攔截，確保公開頻道不洩露私人資訊
          </p>
        </div>

        <div className="memory-summary" aria-label="隱私防護摘要">
          <div className="summary-chip">
            <span className="summary-label">頻道防護</span>
            <strong className="summary-value summary-value-sm">強制啟用</strong>
          </div>
          <div className="summary-chip">
            <span className="summary-label">自訂敏感詞</span>
            <strong className="summary-value mono">{keywords.length}</strong>
          </div>
          <div className="summary-chip">
            <span className="summary-label">私人伺服器</span>
            <strong className="summary-value mono">{privateGuildIds.length}</strong>
          </div>
        </div>
      </div>

      {!tauri && (
        <div className="callout callout-warn" role="status">
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>一般瀏覽器預覽模式</strong>
            <div>
              敏感詞金庫與背景服務僅於 MuseCord
              桌面應用程式啟用；預覽模式不會讀取或儲存任何敏感詞與設定。
            </div>
          </div>
        </div>
      )}

      <article className="card" aria-labelledby="privacy-layers-title">
        <h2 id="privacy-layers-title" className="card-title">
          <ShieldCheck size={18} aria-hidden="true" />
          雙層防護如何運作
        </h2>
        <div className="info-tile-grid">
          <div className="info-tile">
            <span className="info-step">第一層</span>
            <h3>場景感知與提示詞收緊</h3>
            <p>
              伺服器頻道且該伺服器不是「私人伺服器」時，即使發話者是 Owner，送往 AI
              的內容也會附上隱私保護指示：不得透露真實姓名、其他社群帳號、私密排程、私人對話或本機檔案路徑。
              若 Owner 在公開頻道詢問私人記憶，AI 會改為請你私訊。
            </p>
          </div>
          <div className="info-tile">
            <span className="info-step">第二層</span>
            <h3>本機出站隱私硬攔截</h3>
            <p>
              任何回覆在送往 Discord（含新增與編輯）前，都會先以正規化全文掃描自訂敏感詞與內建 PII
              規則（Email、手機／市話、身分證、API Key／Token、信用卡卡號）。一旦命中，
              <strong>整則回覆都不送出、也不打碼偷發</strong>，改為顯示下方的安全提示文字，並標記為
              blocked_privacy、不保存原文。
            </p>
          </div>
        </div>
        <div className="callout callout-info" role="note" style={{ marginBlockEnd: 0 }}>
          <Info size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>Owner 私訊與私人伺服器例外</strong>
            <div>
              <strong>Owner 私訊</strong>不受自訂敏感詞與頻道防護限制，可正常使用完整私人記憶（Bot
              Token／API Key 等既有機密仍會強制脫敏）。列為
              <strong>私人伺服器</strong>的白名單伺服器，只有 <strong>Owner 本人</strong>的發言可豁免頻道隱私攔截（朋友／訪客仍受保護）；其他伺服器頻道一律套用第二層硬攔截。
            </div>
          </div>
        </div>
      </article>

      <form
        className="card form-stack"
        aria-labelledby="privacy-settings-title"
        onSubmit={handleSavePrivacy}
        noValidate
      >
        <h2 id="privacy-settings-title" className="card-title">
          <ShieldCheck size={18} aria-hidden="true" />
          頻道隱私防護設定
        </h2>

        <p className="field-hint">
          伺服器頻道的提示詞收緊與出站硬攔截為<strong>強制啟用</strong>，不提供關閉開關。唯一例外是
          Owner 本人在下方「私人伺服器」中的發言；朋友或訪客在私人伺服器發言時仍會受到完整防護。
        </p>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="builtin_pii_block"
            checked={builtinPiiBlock}
            disabled={savingPrivacy}
            onChange={(e) => setBuiltinPiiBlock(e.target.checked)}
          />
          <span>
            <strong>啟用內建 PII 規則</strong>
            <br />
            <span className="field-hint">
              <span className="mono">builtin_pii_block</span>
              ：掃描 Email、台灣手機／市話、身分證字號（含檢核碼）、API Key／Bearer
              Token／Discord Bot Token 與信用卡卡號（預設開啟）。
            </span>
          </span>
        </label>

        <label className="checkbox-option">
          <input
            type="checkbox"
            name="notify_tray_on_block"
            checked={notifyTrayOnBlock}
            disabled={savingPrivacy}
            onChange={(e) => setNotifyTrayOnBlock(e.target.checked)}
          />
          <span>
            <strong>攔截時發送系統匣通知</strong>
            <br />
            <span className="field-hint">
              <span className="mono">notify_tray_on_block</span>
              ：只會提示「已攔截一則含受保護資訊的公開回覆」，通知與日誌都不會顯示原文或敏感詞（預設開啟）。
            </span>
          </span>
        </label>

        <div className="field">
          <div className="field-label-row">
            <label htmlFor="privacy-placeholder-text">攔截後顯示的安全提示文字</label>
            <span className="char-counter mono">
              {placeholderText.length} / {MAX_PLACEHOLDER}
            </span>
          </div>
          <textarea
            id="privacy-placeholder-text"
            name="blocked_placeholder_text"
            rows={2}
            maxLength={MAX_PLACEHOLDER}
            value={placeholderText}
            disabled={savingPrivacy}
            onChange={(e) => setPlaceholderText(e.target.value)}
          />
          <span className="field-hint">
            回覆被攔截時，Discord 上只會顯示這段文字（最多 {MAX_PLACEHOLDER} 字），不會露出原回覆的任何片段。
          </span>
        </div>

        <fieldset className="form-stack" style={{ gap: "0.75rem" }}>
          <legend>私人伺服器例外（private_guild_ids）</legend>
          <span className="field-hint">
            勾選「僅限本人私人伺服器」後，Owner 本人在該白名單伺服器的發言會豁免頻道隱私攔截；朋友或訪客的發言仍受完整防護，私訊專用記憶也不會在伺服器頻道使用。只有已加入且在伺服器白名單內的伺服器可以勾選；其餘請先至「權限與連線設定」加入白名單。
          </span>

          {joinedGuilds.length === 0 ? (
            <p className="field-hint">
              尚未取得 Bot 已加入的伺服器清單。請先啟動 Bot
              並完成連線，或直接於下方手動輸入伺服器 ID。
            </p>
          ) : (
            <ul className="guild-check-list" aria-label="Bot 已加入的伺服器">
              {joinedGuilds.map((g) => {
                const checked = privateGuildIds.includes(g.id);
                return (
                  <li key={g.id} className="guild-check-item">
                    <label className="checkbox-option">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!g.allowed || savingPrivacy}
                        aria-label={`將 ${g.name} 設為僅限本人私人伺服器（免頻道隱私攔截）`}
                        onChange={(e) => togglePrivateGuild(g.id, e.target.checked)}
                      />
                      <span>
                        <span className="guild-check-name">
                          <strong>{g.name}</strong>
                          {!g.allowed && <span className="badge badge-neutral">未在白名單</span>}
                          {g.allowed && (
                            <span className="badge badge-ok">
                              {g.ready ? "已就緒" : "已允許・連線中"}
                            </span>
                          )}
                          {checked && <span className="badge badge-info">私人伺服器</span>}
                          {typeof g.member_count === "number" && g.member_count > 1 && (
                            <span className="badge badge-warn">{g.member_count} 位成員</span>
                          )}
                        </span>
                        <span className="field-hint mono guild-check-id">{g.id}</span>
                        <span className="field-hint">
                          {g.allowed
                            ? "設為僅限本人私人伺服器（免頻道隱私攔截）"
                            : "需先於「權限與連線設定」加入伺服器白名單才能設為私人伺服器。"}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="field">
            <label htmlFor="privacy-manual-guild">手動輸入私人伺服器 ID</label>
            <div className="password-row">
              <input
                id="privacy-manual-guild"
                name="private_guild_id"
                type="text"
                inputMode="numeric"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="17–20 位 Discord 伺服器 ID"
                value={manualGuildId}
                disabled={savingPrivacy}
                onChange={(e) => setManualGuildId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddPrivateGuild();
                  }
                }}
              />
              <button
                type="button"
                className="btn"
                disabled={savingPrivacy}
                onClick={handleAddPrivateGuild}
              >
                <Plus size={16} aria-hidden="true" />
                新增
              </button>
            </div>
            <span className="field-hint">
              手動輸入的 ID 也必須同時在伺服器白名單中才會生效；最多 {MAX_PRIVATE_GUILDS} 個。
            </span>
          </div>

          <div className="chip-list" aria-label="手動加入的私人伺服器 ID">
            {manualPrivateIds.length === 0 ? (
              <span className="field-hint">尚未手動加入其他私人伺服器 ID。</span>
            ) : (
              manualPrivateIds.map((id) => (
                <span key={id} className="chip mono">
                  {id}
                  <button
                    type="button"
                    aria-label={`移除私人伺服器 ${id}`}
                    onClick={() => togglePrivateGuild(id, false)}
                  >
                    ×
                  </button>
                </span>
              ))
            )}
          </div>
        </fieldset>

        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={savingPrivacy || !tauri}>
            <Save size={15} aria-hidden="true" />
            {savingPrivacy ? "儲存中…" : "儲存隱私設定"}
          </button>
          <span className="field-hint">僅儲存 privacy 設定，不會更動敏感詞金庫或其他設定。</span>
        </div>
      </form>

      <article className="card form-stack" aria-labelledby="privacy-keywords-title">
        <div className="card-head-row">
          <h2 id="privacy-keywords-title" className="card-title">
            <Lock size={18} aria-hidden="true" />
            自訂敏感詞金庫（DPAPI 加密）
          </h2>
          <span className="badge badge-neutral mono">
            {keywords.length} / {MAX_KEYWORDS}
          </span>
        </div>

        <div className="callout callout-info" role="note" style={{ marginBlockEnd: 0 }}>
          <Lock size={18} aria-hidden="true" />
          <div className="callout-body">
            <strong>敏感詞只在本機加密保存，永不進入設定檔、資料庫或日誌</strong>
            <div>
              清單以 Windows DPAPI（CurrentUser）加密存於{" "}
              <span className="mono">%LOCALAPPDATA%\com.musecord.app\privacy-keywords.dpapi</span>
              ，只透過本機 Shell ⇄ Daemon 的 stdin IPC 同步到背景服務記憶體；<strong>不會</strong>
              寫入 <span className="mono">config.json</span>、SQLite 或日誌。日誌僅記錄命中類別，不記錄敏感詞或回覆原文。
            </div>
          </div>
        </div>

        <p className="field-hint">
          建議加入真實姓名、親友姓名、學校／公司名、帳號名稱等不想在公開頻道出現的字詞。每個敏感詞
          2–200 字元，最多 {MAX_KEYWORDS} 筆；比對時會統一行半形、移除零寬字元、忽略大小寫與單字間空白。
        </p>

        {!tauri ? (
          <p className="field-hint">一般瀏覽器預覽模式：敏感詞金庫僅能於桌面應用程式讀取與儲存。</p>
        ) : keywordsError ? (
          <div className="callout callout-warn" role="status" style={{ marginBlockEnd: 0 }}>
            <div className="callout-body">
              <strong>無法讀取敏感詞金庫</strong>
              <div>{keywordsError}</div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={keywordsLoading}
              onClick={() => void loadKeywords()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              重試
            </button>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="privacy-new-keyword">新增敏感詞</label>
          <div className="password-row">
            <input
              id="privacy-new-keyword"
              name="privacy_new_keyword"
              type="text"
              maxLength={MAX_KEYWORD_LEN}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="例如：真實姓名或公司名稱（至少 2 字）"
              value={newKeyword}
              disabled={!tauri || keywordsSaving || keywordsLoading}
              onChange={(e) => setNewKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddKeyword();
                }
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={
                !tauri || keywordsSaving || keywordsLoading || newKeyword.trim().length === 0
              }
              onClick={handleAddKeyword}
            >
              <Plus size={16} aria-hidden="true" />
              加入清單
            </button>
          </div>
          <span className="field-hint">
            按下「加入清單」只會暫存在這個畫面，需再按下方「儲存敏感詞清單」才會加密落盤。
          </span>
        </div>

        <div className="keyword-chips" aria-label="敏感詞清單">
          {!tauri ? (
            <span className="field-hint">預覽模式不會顯示敏感詞。</span>
          ) : keywordsLoading && !keywordsLoaded ? (
            <span className="field-hint">正在讀取敏感詞金庫…</span>
          ) : keywords.length === 0 ? (
            <span className="field-hint">目前尚未加入任何敏感詞。</span>
          ) : (
            keywords.map((keyword) => (
              <span key={keyword} className="chip keyword-chip">
                <span>{keyword}</span>
                <button
                  type="button"
                  aria-label={`移除敏感詞 ${keyword}`}
                  disabled={keywordsSaving}
                  onClick={() => handleRemoveKeyword(keyword)}
                >
                  ×
                </button>
              </span>
            ))
          )}
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!tauri || keywordsLoading || keywordsSaving}
            onClick={() => void handleSaveKeywords()}
          >
            <Save size={15} aria-hidden="true" />
            {keywordsSaving ? "加密儲存中…" : "儲存敏感詞清單"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!tauri || keywordsLoading || keywordsSaving}
            onClick={() => void loadKeywords()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            重新載入金庫
          </button>
          {keywordsDirty && <span className="badge badge-warn">有未儲存的變更</span>}
        </div>
        <span className="field-hint">
          儲存時會先以 Windows DPAPI 加密並原子替換金庫檔案，再同步背景服務記憶體與日誌脫敏表。
        </span>
      </article>
    </section>
  );
}
