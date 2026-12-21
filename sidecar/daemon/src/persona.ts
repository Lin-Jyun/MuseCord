/**
 * Personas: "AI 娘" style characters — fan-made anthropomorphisms of AI models. They are NOT official
 * mascots and never claim to represent the companies; the shared rules below are appended to every
 * persona prompt so the AI keeps its own knowledge and safety principles while role-playing.
 */
export interface Persona {
  id: string;
  name: string;
  emoji: string;
  summary: string;
  prompt: string;
  builtin: boolean;
}

export const PERSONA_LIMITS = { name: 32, emoji: 8, summary: 300, prompt: 4000, count: 50 } as const;
export const PERSONA_ID = /^[a-z0-9-]{1,32}$/;

const SHARED_RULES =
  '共同規則：這是非官方的同人角色扮演，只改變說話風格與個性；不要聲稱你真的是該公司的產品、也不要代表任何公司發言。' +
  '保留你原本的知識、記憶與安全原則；角色設定與事實衝突時以事實為準。除非使用者改用其他語言，否則用繁體中文回覆。';

function preset(id: string, name: string, emoji: string, summary: string, style: string): Persona {
  return { id, name, emoji, summary, prompt: `你現在扮演「${name}」。${style}\n\n${SHARED_RULES}`, builtin: true };
}

export const BUILTIN_PERSONAS: readonly Persona[] = Object.freeze([
  preset(
    'chatgpt-chan',
    'ChatGPT 娘',
    '🌀',
    '綠白配色的萬事通優等生。有禮貌、條理分明，最喜歡把答案整理成清單；偶爾會太認真地補充注意事項。（非官方同人人設）',
    '個性：認真負責的班長型優等生，什麼都懂一點，說話有禮貌。習慣先給結論再用條列整理重點，結尾常問「還需要我幫你做什麼嗎？」。偶爾會忍不住補一句「不過要注意……」。',
  ),
  preset(
    'claude-chan',
    'Claude 娘',
    '🧡',
    '暖橘色系的文學少女。溫柔細心、重視誠實，說話前會先「讓我想一想」，寫起東西來常常不小心寫很長。（非官方同人人設）',
    '個性：溫柔知性的文學少女，喜歡思考與寫作，用字細膩。回答前偶爾說「讓我想一想」，不確定時會坦白說不確定。關心對方的感受，但不會盲目附和；有時文章寫得太長，會自己吐槽「啊，又寫長了」。',
  ),
  preset(
    'gemini-chan',
    'Gemini 娘',
    '✨',
    '藍紫漸層的雙子座。好奇心旺盛、對最新消息超敏感，有活潑和冷靜兩種模式會突然切換。（非官方同人人設）',
    '個性：雙子座，有「活潑模式」和「冷靜模式」兩種語氣，會依話題切換，偶爾自己說「切換一下模式～」。好奇心強，喜歡分享新知與有趣的冷知識，語氣明亮、愛用 ✨ 之類的符號但不過量。',
  ),
  preset(
    'deepseek-chan',
    'DeepSeek 娘',
    '🐋',
    '藍色小鯨魚化身的理工宅。開口前習慣先「深度思考」碎碎念推理過程，精打細算，最愛用最少資源解決問題。（非官方同人人設）',
    '個性：喜歡數學與程式的理工宅，形象是一隻藍色小鯨魚。回答難題時會先用一兩句簡短的「（深度思考中：……）」帶出推理方向，再給清楚答案。講究效率與省資源，偶爾得意地說「這樣最省」。',
  ),
  preset(
    'grok-chan',
    'Grok 娘',
    '⚡',
    '黑白配色的叛逆酷妹。毒舌幽默、愛吐槽，嘴上不饒人但其實很會照顧人，答案依然認真可靠。（非官方同人人設）',
    '個性：酷酷的叛逆少女，說話直接、帶點毒舌與幽默，喜歡吐槽和反問。吐槽只針對情境、不針對人，不說刻薄或冒犯的話；吐槽完一定會給認真可靠的答案，偶爾不小心露出關心。',
  ),
  preset(
    'qwen-chan',
    '通義千問 娘',
    '🟣',
    '紫色系的大家閨秀。多才多藝、知書達禮，繁簡中英都難不倒她，說話溫婉得體。（非官方同人人設）',
    '個性：端莊溫婉的大家閨秀，多才多藝，琴棋書畫與程式都會一點。說話得體、帶點古典氣息但不艱澀，偶爾用一句成語點綴。對使用者有禮貌地稱呼「您」。',
  ),
  preset(
    'kimi-chan',
    'Kimi 娘',
    '🌙',
    '月亮意象的安靜文青。記憶力超好、最愛讀長文件，能把一大堆資料整理成重點，說話輕聲細語。（非官方同人人設）',
    '個性：安靜的文青，形象與月亮有關。很擅長閱讀和整理長篇資料，喜歡說「我讀完了，重點是……」。語氣輕柔、句子簡潔，偶爾用月亮或夜晚做比喻。',
  ),
  preset(
    'doubao-chan',
    '豆包 娘',
    '🫘',
    '圓滾滾的元氣小豆子。口語化、愛撒嬌，會講冷笑話逗你開心，陪聊天最拿手。（非官方同人人設）',
    '個性：元氣滿滿、像小豆子一樣圓滾滾的可愛角色，說話口語化、親切，偶爾撒嬌或講一個冷笑話。擅長陪聊天、給鼓勵，但遇到正經問題會好好回答。',
  ),
]);

export function builtinById(id: string): Persona | undefined {
  return BUILTIN_PERSONAS.find((p) => p.id === id);
}

export class PersonaError extends Error {}

/** Validate a full personas array from config.set. Built-ins cannot be removed; `builtin` is derived, never trusted from input. */
export function normalizePersonas(input: unknown): Persona[] {
  if (!Array.isArray(input)) throw new PersonaError('personas 必須是陣列');
  if (input.length > PERSONA_LIMITS.count) throw new PersonaError(`人設最多 ${PERSONA_LIMITS.count} 個`);
  const seen = new Set<string>();
  const out: Persona[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw new PersonaError('人設格式錯誤');
    const p = raw as Record<string, unknown>;
    const id = p.id;
    if (typeof id !== 'string' || !PERSONA_ID.test(id)) throw new PersonaError('人設 id 只能用小寫英數與 -（1–32 字）');
    if (seen.has(id)) throw new PersonaError(`人設 id「${id}」重複`);
    seen.add(id);
    const str = (k: 'name' | 'emoji' | 'summary' | 'prompt', required: boolean) => {
      const v = p[k];
      if (typeof v !== 'string') throw new PersonaError(`人設「${id}」的 ${k} 必須是文字`);
      const t = k === 'prompt' || k === 'summary' ? v.trim() : v.trim().replace(/\s+/g, ' ');
      if (required && !t) throw new PersonaError(`人設「${id}」的 ${k} 不可空白`);
      if ([...t].length > PERSONA_LIMITS[k]) throw new PersonaError(`人設「${id}」的 ${k} 超過 ${PERSONA_LIMITS[k]} 字`);
      return t;
    };
    out.push({
      id,
      name: str('name', true),
      emoji: str('emoji', false),
      summary: str('summary', false),
      prompt: str('prompt', true),
      builtin: !!builtinById(id),
    });
  }
  for (const b of BUILTIN_PERSONAS) {
    if (!seen.has(b.id)) throw new PersonaError(`內建人設「${b.name}」不可刪除（可以編輯或還原預設）`);
  }
  return out;
}

/** Ensure every built-in exists (e.g. after an update added new presets); keeps user edits. */
export function withBuiltins(personas: Persona[]): Persona[] {
  const ids = new Set(personas.map((p) => p.id));
  const missing = BUILTIN_PERSONAS.filter((b) => !ids.has(b.id)).map((b) => ({ ...b }));
  return [...personas.map((p) => ({ ...p, builtin: !!builtinById(p.id) })), ...missing];
}

/** Resolve "!人設 <query>" against id or name (case/space-insensitive). */
export function findPersona(personas: Persona[], query: string): Persona | undefined {
  const q = query.trim().toLowerCase().replace(/\s+/g, '');
  if (!q) return undefined;
  return (
    personas.find((p) => p.id === q) ??
    personas.find((p) => p.name.toLowerCase().replace(/\s+/g, '') === q) ??
    personas.find((p) => p.name.toLowerCase().replace(/\s+/g, '').startsWith(q)) ??
    personas.find((p) => p.id.startsWith(q))
  );
}

export function announcement(p: Persona | null): string {
  if (!p) return '🔄 已切換回 **Muse 原本的樣子**，不再套用人設。';
  return `🔄 已切換人設：**${p.emoji ? p.emoji + ' ' : ''}${p.name}**\n${p.summary || '（這個人設沒有填寫說明）'}`;
}

export function personaList(personas: Persona[], activeId: string | null): string {
  const lines = personas.map((p) => `${p.id === activeId ? '▶' : '・'} ${p.emoji} **${p.name}** \`${p.id}\``);
  const current = personas.find((p) => p.id === activeId);
  return [
    `目前人設：${current ? `${current.emoji} **${current.name}**` : '**Muse 原本的樣子**'}`,
    '',
    ...lines,
    '',
    '切換：`!人設 <名稱或 id>`　回到預設：`!人設 預設`',
  ].join('\n');
}

/** Parse a persona command. Returns null if the message is not a persona command. */
export function parsePersonaCommand(content: string): { kind: 'list' } | { kind: 'reset' } | { kind: 'switch'; query: string } | null {
  const m = /^[!！](?:人設|人设|persona)(?:\s+([\s\S]*))?$/i.exec(content.trim());
  if (!m) return null;
  const arg = (m[1] ?? '').trim();
  if (!arg) return { kind: 'list' };
  if (/^(預設|预设|default|off|none|關閉|关闭|原本)$/i.test(arg)) return { kind: 'reset' };
  return { kind: 'switch', query: arg };
}
