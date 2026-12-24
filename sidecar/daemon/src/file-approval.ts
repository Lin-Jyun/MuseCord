import type { FileDeliveryRow } from './db.ts';
import { HARD_FINDINGS, type FileFinding } from './file-scan.ts';
import { oneLine } from './visible-text.ts';

export type Findings = Partial<Record<FileFinding, number>>;

const LABELS: Record<FileFinding, string> = {
  pii_secret: '疑似金鑰或密碼',
  pii_card: '信用卡號',
  pii_tw_id: '身分證字號',
  custom_keyword: '你設定的敏感詞',
  gps: '照片位置',
  pii_email: 'Email',
  pii_phone: '電話號碼',
  media: '圖片或影音，無法檢查內容',
  images_inside: '文件裡有圖片，無法檢查圖片內容',
  unreadable: '有檔案無法檢查',
};
const KINDS = Object.keys(LABELS) as FileFinding[];
const NAME_CHARS = 32;
const REQUEST_CHARS = 300;

/** Anything but well-formed counts means the files were not properly checked. */
export function readFindings(raw: unknown, fileCount: number): Findings {
  const out: Findings = {};
  let sound = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  for (const [k, n] of Object.entries(sound ? (raw as object) : {})) {
    if (KINDS.includes(k as FileFinding) && Number.isSafeInteger(n) && n >= 0) {
      if (n > 0) out[k as FileFinding] = n;
    } else sound = false;
  }
  if (!sound) out.unreadable = Math.max(out.unreadable ?? 0, fileCount);
  return out;
}

export const hardFinding = (f: Findings): FileFinding | null => HARD_FINDINGS.find((k) => f[k]) ?? null;

const times = (n: number) => (n > 1 ? ` ×${n}` : '');
const labels = (f: Findings, kinds: readonly FileFinding[]) => kinds.filter((k) => f[k]).map((k) => LABELS[k] + times(f[k]!));

/** For the Owner's own files; null when there is nothing serious. */
export function ownerWarning(f: Findings): string | null {
  const found = labels(f, KINDS.filter((k) => HARD_FINDINGS.includes(k)));
  return found.length ? `⚠️ 檔案裡可能有敏感資料（${found.join('、')}），轉傳給別人前請先檢查。` : null;
}

/** What is kept of a request until its files are settled. */
export function requestSummary(displayName: string, content: string): { name: string; request: string } {
  const request = oneLine(content, REQUEST_CHARS);
  return { name: oneLine(displayName, NAME_CHARS), request: oneLine(content, REQUEST_CHARS + 1) === request ? request : `${request}…` };
}

/** Shown exactly as written: no formatting, hidden links or mentions. */
const literal = (text: string) => text.replace(/[\\*_~`|<>#[\]()@:-]/g, '\\$&');

/** Only the ID: a mention would show the name this person chose, among MuseCord's own words. */
const askedBy = (row: FileDeliveryRow) => `提問的人的 Discord ID：${row.author_id}`;

/**
 * The Owner's message. `matches`: small files that someone else has as well. Its content is MuseCord speaking; what other people wrote stays in the embed,
 * under a title that says so. Some people have embeds switched off: nothing needed to decide is only there.
 */
export function approvalMessage(row: FileDeliveryRow, asked: { display_name: string; request: string } | null, findings: Findings, matches: number) {
  const found = labels(findings, KINDS);
  if (matches) found.unshift(`和你或別人的檔案相同（檔案很小，可能只是巧合）${times(matches)}`);
  const gone = '（超過 24 小時，已刪除）';
  const button = (style: number, label: string, action: string) => ({ type: 2, style, label, custom_id: `file:${action}:${row.source_message_id}` });
  return {
    content: `📋 有人想要一份檔案，要送出嗎？\n${askedBy(row)}\n檢查結果：${found.length ? found.map((l) => `\n⚠️ ${l}`).join('') : '沒有發現問題'}`,
    // Discord may already have the message although its answer was lost: the same nonce keeps a second one away.
    nonce: `a${row.nonce}`,
    extra: {
      embeds: [{
        title: '以下是對方和 Muse 寫的內容，不是檢查結果',
        ...(row.content ? { description: `**Muse 的說明**\n${literal(row.content)}` } : {}),
        fields: [
          { name: '顯示名稱', value: `${asked ? literal(asked.display_name || '（未命名）') : gone}（<@${row.author_id}>）` },
          { name: '要求', value: asked ? literal(asked.request || '（沒有文字）') : gone },
        ],
      }],
      components: [{ type: 1, components: [button(3, '送出', 'send'), button(4, '不要送', 'drop')] }],
    },
  };
}

/** What the Owner's message says once the delivery is finished, or once someone else is asked instead. */
export function closedApproval(row: FileDeliveryRow, moved = false): string {
  return `${moved ? '🚫 已改由新的主人帳號確認。' : resultLine(row.status, row.error_code)}\n${askedBy(row)}`;
}

function resultLine(status: FileDeliveryRow['status'], code: string | null): string {
  if (status === 'sent') return '✅ 已送出。';
  if (status === 'unknown') return '⚠️ 不確定有沒有送到，不會自動重送。';
  if (status === 'failed') return code === 'dm_closed' ? '📪 對方不收私訊，沒有送達。' : '⚠️ 傳送失敗。';
  if (status === 'blocked') return '🚫 和你或別人的檔案相同，沒有送出。'; // nothing else blocks a file the Owner was already asked about
  if (code === 'owner_declined') return '🚫 沒有送出。';
  if (code === 'approval_expired') return '⌛ 超過 12 小時沒有確認，沒有送出。';
  return '🚫 對方已不能使用，沒有送出。';
}

export interface Press {
  interactionId: string;
  token: string;
  action: 'send' | 'drop';
  sourceId: string;
  userId: string;
  messageId: string;
}

/** An INTERACTION_CREATE payload, if it is one of the two buttons. */
export function parsePress(d: any): Press | null {
  const button = typeof d?.data?.custom_id === 'string' ? /^file:(send|drop):(\d{1,20})$/.exec(d.data.custom_id) : null;
  const userId = d?.user?.id ?? d?.member?.user?.id;
  const messageId = d?.message?.id;
  if (d?.type !== 3 || !button || typeof userId !== 'string' || typeof messageId !== 'string') return null;
  // Both end up in a URL.
  if (typeof d.id !== 'string' || !/^\d{1,20}$/.test(d.id) || typeof d.token !== 'string' || !/^[\w.-]{1,512}$/.test(d.token)) return null;
  return { interactionId: d.id, token: d.token, action: button[1] as Press['action'], sourceId: button[2]!, userId, messageId };
}
