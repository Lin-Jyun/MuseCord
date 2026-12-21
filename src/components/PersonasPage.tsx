import { useEffect, useState } from "react";
import { Check, Info, Plus, RotateCcw, Save, Sparkles, Trash2 } from "lucide-react";
import { api } from "../api";
import type { Config, Persona, StatusSnapshot } from "../types";

interface PersonasPageProps {
  config: Config | null;
  status: StatusSnapshot | null;
  onConfigUpdated: (cfg: Config) => void;
  onRefresh: () => Promise<void>;
  onToast: (level: "info" | "warn" | "error" | "ok", title: string, body: string) => void;
}

const PERSONA_ID_RE = /^[a-z0-9-]{1,32}$/;
const MAX_ID = 32;
const MAX_NAME = 32;
const MAX_EMOJI = 8;
const MAX_SUMMARY = 300;
const MAX_PROMPT = 4000;

interface DraftPersona {
  id: string;
  name: string;
  emoji: string;
  summary: string;
  prompt: string;
  builtin: boolean;
}

const EMPTY_DRAFT: DraftPersona = {
  id: "",
  name: "",
  emoji: "✨",
  summary: "",
  prompt: "",
  builtin: false,
};

export function PersonasPage({
  config,
  status,
  onConfigUpdated,
  onRefresh,
  onToast,
}: PersonasPageProps) {
  const personas = config?.personas ?? [];
  const activePersonaId =
    status?.persona?.id ?? config?.active_persona_id ?? null;

  const [selectedId, setSelectedId] = useState<string | "__new__">(
    personas[0]?.id ?? "__new__"
  );
  const [draft, setDraft] = useState<DraftPersona>(
    personas[0] ? { ...personas[0] } : { ...EMPTY_DRAFT }
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (selectedId === "__new__") return;
    const found = personas.find((p) => p.id === selectedId);
    if (found) {
      setDraft({ ...found });
    } else if (personas.length > 0) {
      setSelectedId(personas[0].id);
      setDraft({ ...personas[0] });
    } else {
      setSelectedId("__new__");
      setDraft({ ...EMPTY_DRAFT });
    }
  }, [config]);

  const isCreating = selectedId === "__new__";

  function handleSelect(persona: Persona) {
    setSelectedId(persona.id);
    setDraft({ ...persona });
  }

  function handleStartNew() {
    setSelectedId("__new__");
    setDraft({ ...EMPTY_DRAFT });
  }

  function validateDraft(): string | null {
    const id = draft.id.trim();
    const name = draft.name.trim();
    const emoji = draft.emoji.trim();
    const summary = draft.summary.trim();
    const prompt = draft.prompt.trim();

    if (!PERSONA_ID_RE.test(id)) {
      return "人設 ID 必須為 1–32 字元的小寫英數或連字號（a-z、0-9、-）。";
    }
    if (isCreating && personas.some((p) => p.id === id)) {
      return `人設 ID「${id}」已存在，請改用其他 ID。`;
    }
    if (!name || name.length > MAX_NAME) {
      return `名稱不可為空且不可超過 ${MAX_NAME} 字。`;
    }
    if (emoji.length > MAX_EMOJI) {
      return `Emoji 不可超過 ${MAX_EMOJI} 字元。`;
    }
    if (summary.length > MAX_SUMMARY) {
      return `簡介不可超過 ${MAX_SUMMARY} 字。`;
    }
    if (!prompt || prompt.length > MAX_PROMPT) {
      return `角色指示（Prompt）不可為空且不可超過 ${MAX_PROMPT} 字。`;
    }
    return null;
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const errMsg = validateDraft();
    if (errMsg) {
      onToast("warn", "人設欄位驗證未通過", errMsg);
      return;
    }

    const normalized: Persona = {
      id: draft.id.trim(),
      name: draft.name.trim(),
      emoji: draft.emoji.trim() || "✨",
      summary: draft.summary.trim(),
      prompt: draft.prompt.trim(),
      builtin: isCreating ? false : draft.builtin,
    };

    const nextPersonas = isCreating
      ? [...personas, normalized]
      : personas.map((p) => (p.id === normalized.id ? normalized : p));

    setBusy(true);
    try {
      const updated = await api.setConfig({ personas: nextPersonas });
      onConfigUpdated(updated);
      setSelectedId(normalized.id);
      setDraft({ ...normalized });
      onToast(
        "ok",
        isCreating ? "已新增自訂人設" : "已儲存人設變更",
        `${normalized.emoji} ${normalized.name} 已寫入設定。`
      );
      await onRefresh();
    } catch (err) {
      onToast("error", "儲存人設失敗", String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleActivate(id: string | null) {
    setBusy(true);
    try {
      const res = await api.activatePersona(id);
      const label = res.persona
        ? `${res.persona.emoji} ${res.persona.name}`
        : "Muse 原本的樣子（預設）";
      onToast(
        "ok",
        "已切換目前人設",
        `目前人設：${label}${res.announced ? "（已於 Discord 公告）" : ""}。`
      );
      await onRefresh();
    } catch (err) {
      onToast("error", "切換人設失敗", String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetBuiltin(id: string) {
    setBusy(true);
    try {
      const updated = await api.resetPersona(id);
      onConfigUpdated(updated);
      const restored = updated.personas.find((p) => p.id === id);
      if (restored) setDraft({ ...restored });
      onToast("ok", "已還原內建人設", "已將內容恢復為預設值。");
      await onRefresh();
    } catch (err) {
      onToast("error", "還原預設失敗", String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(persona: Persona) {
    if (persona.builtin) return;
    const nextPersonas = personas.filter((p) => p.id !== persona.id);
    setBusy(true);
    try {
      const updated = await api.setConfig({ personas: nextPersonas });
      onConfigUpdated(updated);
      if (selectedId === persona.id) {
        if (updated.personas.length > 0) {
          setSelectedId(updated.personas[0].id);
          setDraft({ ...updated.personas[0] });
        } else {
          setSelectedId("__new__");
          setDraft({ ...EMPTY_DRAFT });
        }
      }
      onToast("info", "已刪除自訂人設", `已移除 ${persona.emoji} ${persona.name}。`);
      await onRefresh();
    } catch (err) {
      onToast("error", "刪除人設失敗", String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="personas-heading">
      <div className="page-header">
        <div>
          <h1 id="personas-heading" className="page-title">
            人設管理
          </h1>
          <p className="page-subtitle">
            管理 Muse 的角色指示與內建人設，隨時在控制台或 Discord 中切換
          </p>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={busy || activePersonaId === null}
            onClick={() => handleActivate(null)}
          >
            切回 Muse 預設
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={handleStartNew}
          >
            <Plus size={16} aria-hidden="true" />
            新增自訂人設
          </button>
        </div>
      </div>

      <div className="callout callout-info" role="note">
        <Info size={18} aria-hidden="true" />
        <div className="callout-body">
          <strong>Discord 指令快速切換（不送 AI、不耗 Token）</strong>
          <div>
            受信任傳送者在 DM 或 @Bot 提及時，可直接輸入{" "}
            <span className="mono">!人設</span>（查看列表）、
            <span className="mono">!人設 &lt;名稱或 ID&gt;</span>（立即切換）或{" "}
            <span className="mono">!人設 預設</span>（回到 Muse 原本的樣子）。
          </div>
        </div>
      </div>

      <div className="persona-layout">
        <div className="card persona-list-card" aria-label="人設列表">
          <h2 className="card-title">
            <Sparkles size={18} aria-hidden="true" />
            已設定人設（{personas.length}）
          </h2>

          <ul className="persona-list">
            {personas.map((p) => {
              const isSelected = selectedId === p.id;
              const isActive = activePersonaId === p.id;
              return (
                <li key={p.id} className={`persona-item${isSelected ? " is-selected" : ""}`}>
                  <button
                    type="button"
                    className="persona-select-btn"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => handleSelect(p)}
                  >
                    <span className="persona-emoji" aria-hidden="true">
                      {p.emoji || "✨"}
                    </span>
                    <span className="persona-meta">
                      <span className="persona-name-row">
                        <strong>{p.name}</strong>
                        {isActive && <span className="badge badge-ok">套用中</span>}
                      </span>
                      <span className="persona-badges">
                        <span className="mono field-hint">{p.id}</span>
                        {p.builtin ? (
                          <span className="badge badge-info">內建・非官方同人</span>
                        ) : (
                          <span className="badge badge-neutral">自訂</span>
                        )}
                      </span>
                    </span>
                  </button>

                  {!p.builtin && (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger persona-del-btn"
                      aria-label={`刪除人設 ${p.name}`}
                      disabled={busy}
                      onClick={() => handleDelete(p)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  )}
                </li>
              );
            })}
            {personas.length === 0 && (
              <li className="field-hint">目前尚無人設，請點擊右上角「新增自訂人設」。</li>
            )}
          </ul>
        </div>

        <form className="card form-stack" onSubmit={handleSave} noValidate>
          <div className="page-header" style={{ marginBlockEnd: 0 }}>
            <h2 className="card-title" style={{ marginBlockEnd: 0 }}>
              {isCreating ? "新增自訂人設" : `編輯人設：${draft.emoji} ${draft.name || draft.id}`}
            </h2>
            {!isCreating && draft.builtin && (
              <span className="badge badge-info">內建・非官方同人</span>
            )}
          </div>

          <div className="grid-2" style={{ marginBlockEnd: 0 }}>
            <div className="field">
              <div className="field-label-row">
                <label htmlFor="persona-id">人設 ID *</label>
                <span className="char-counter mono">
                  {draft.id.length} / {MAX_ID}
                </span>
              </div>
              <input
                id="persona-id"
                name="persona_id"
                type="text"
                maxLength={MAX_ID}
                readOnly={!isCreating}
                disabled={!isCreating}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如 cozy-cat（小寫英數與 -）"
                value={draft.id}
                onChange={(e) => setDraft((d) => ({ ...d, id: e.target.value.toLowerCase() }))}
              />
              <span className="field-hint">
                {isCreating
                  ? "僅允許小寫英文字母、數字與連字號（a-z、0-9、-），建立後不可更改。"
                  : "既有 ID 為唯讀，用於 Discord 指令與設定追蹤。"}
              </span>
            </div>

            <div className="field">
              <div className="field-label-row">
                <label htmlFor="persona-emoji">代表 Emoji</label>
                <span className="char-counter mono">
                  {draft.emoji.length} / {MAX_EMOJI}
                </span>
              </div>
              <input
                id="persona-emoji"
                name="persona_emoji"
                type="text"
                maxLength={MAX_EMOJI}
                placeholder="✨"
                value={draft.emoji}
                onChange={(e) => setDraft((d) => ({ ...d, emoji: e.target.value }))}
              />
              <span className="field-hint">顯示於儀表板與切換公告前方。</span>
            </div>
          </div>

          <div className="field">
            <div className="field-label-row">
              <label htmlFor="persona-name">顯示名稱 *</label>
              <span className="char-counter mono">
                {draft.name.length} / {MAX_NAME}
              </span>
            </div>
            <input
              id="persona-name"
              name="persona_name"
              type="text"
              maxLength={MAX_NAME}
              placeholder="例如 溫柔助教"
              value={draft.name}
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            />
          </div>

          <div className="field">
            <div className="field-label-row">
              <label htmlFor="persona-summary">切換公告簡介（Summary）</label>
              <span className="char-counter mono">
                {draft.summary.length} / {MAX_SUMMARY}
              </span>
            </div>
            <textarea
              id="persona-summary"
              name="persona_summary"
              rows={3}
              maxLength={MAX_SUMMARY}
              placeholder="切換至此人設時，於 Discord 頻道公告給使用者看的一段簡介。"
              value={draft.summary}
              onChange={(e) => setDraft((d) => ({ ...d, summary: e.target.value }))}
            />
          </div>

          <div className="field">
            <div className="field-label-row">
              <label htmlFor="persona-prompt">角色指示（Prompt）*</label>
              <span className="char-counter mono">
                {draft.prompt.length} / {MAX_PROMPT}
              </span>
            </div>
            <textarea
              id="persona-prompt"
              name="persona_prompt"
              rows={9}
              maxLength={MAX_PROMPT}
              placeholder="請輸入要交給 AI 的語氣、設定與行為指示..."
              value={draft.prompt}
              onChange={(e) => setDraft((d) => ({ ...d, prompt: e.target.value }))}
            />
            <span className="field-hint">
              中繼／簡易模式會隨訊息附上此角色指示；OpenAI 格式會以 system 訊息送出。
            </span>
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              <Save size={15} aria-hidden="true" />
              {isCreating ? "建立並儲存人設" : "儲存變更"}
            </button>

            {!isCreating && (
              <button
                type="button"
                className="btn"
                disabled={busy || activePersonaId === draft.id}
                onClick={() => handleActivate(draft.id)}
              >
                <Check size={15} aria-hidden="true" />
                {activePersonaId === draft.id ? "目前已套用" : "套用此人設"}
              </button>
            )}

            {!isCreating && draft.builtin && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => handleResetBuiltin(draft.id)}
              >
                <RotateCcw size={15} aria-hidden="true" />
                還原預設
              </button>
            )}

            {!isCreating && !draft.builtin && (
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  const target = personas.find((p) => p.id === draft.id);
                  if (target) void handleDelete(target);
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
                刪除人設
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}
