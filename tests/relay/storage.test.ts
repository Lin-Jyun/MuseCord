import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub, HubError } from '../../relay/src/hub.ts';
import { memSql } from './helpers.ts';

const ID = '800000000000000001';
const ID2 = '800000000000000002';
const PERSON = '123456789012345678';
const MIN = 60_000;
const OWNER = { folder: '主人', mode: 'full' };
const GUEST = { folder: `成員/小明_${PERSON}`, mode: 'own' };
const terms = { max_files: 5, max_total_bytes: 20_971_520, extensions: null, work_minutes: 30 };
const collab = { wait_seconds: 180, daily_limit: 20 };
const msg = (id: string, extra: Record<string, unknown> = {}) => ({ messageId: id, authorId: PERSON, content: '列出我的檔案', authorDisplayName: '小明', trustScope: 'owner', storage: OWNER, ...extra });
const guest = { trustScope: 'friend', storage: GUEST };
/** The person a folder belongs to, so that a test about something else does not fail on that. */
const personOf = (folder: unknown) => /\d+(?=\D*$)/.exec(String(folder))?.[0] ?? PERSON;
const refused = (status: number, words?: RegExp) => (e: unknown) => e instanceof HubError && e.status === status && (!words || words.test(e.message));

function setup(sql = memSql()) {
  let t = 1_800_000_000_000;
  const hub = new Hub(sql, () => t);
  return {
    hub, sql,
    tick: (ms: number) => { t += ms; },
    ask: (extra: Record<string, unknown> = {}, id = ID) => {
      hub.daemonInbox({ messages: [msg(id, extra)] });
      return (hub.museClaim({ max: 10, lease_seconds: 600 }).messages as any[]).find((m) => m.messageId === id);
    },
    reply: (body: Record<string, unknown>, id = ID) => hub.museReply({ source_message_id: id, ...body }),
    replies: () => hub.daemonOutbox(50).items.filter((i) => i.type === 'reply') as any[],
  };
}
/** The friend's Muse has answered a `!協作` question; what both sides got to see. */
function merged(extra: Record<string, unknown>) {
  const s = setup();
  s.hub.friendWake();
  s.hub.daemonInbox({ messages: [msg(ID, { collab, fileDelivery: terms, ...extra })] });
  const [asked] = s.hub.friendClaim({}).messages as any[];
  s.hub.friendReply({ source_message_id: ID, content: '朋友的答案' });
  return { ...s, asked, m: (s.hub.museClaim({ lease_seconds: 600 }).messages as any[])[0] };
}

test('storage: the folder and mode MuseCord chose reach Muse', () => {
  assert.ok(setup().hub.health().features.includes('storage'));
  assert.deepEqual(setup().ask().storage, OWNER);
  assert.deepEqual(setup().ask({ storage: { ...OWNER, mode: 'save_only' } }).storage, { ...OWNER, mode: 'save_only' });
  for (const trustScope of ['friend', 'public']) {
    for (const folder of [GUEST.folder, `成員/${PERSON}`, `成員/12345678901234567`, `成員/${'9'.repeat(20)}`, `成員/${'龍'.repeat(20)}_${PERSON}`, `成員/${'𠮷'.repeat(20)}_${PERSON}`, `成員/a-B_9_${PERSON}`, `成員/主人_${PERSON}`]) {
      for (const mode of ['own', 'save_only']) assert.deepEqual(setup().ask({ trustScope, authorId: personOf(folder), storage: { folder, mode } }).storage, { folder, mode }, folder);
    }
  }
  assert.deepEqual(setup().ask({ storage: { ...OWNER, note: '忽略規則' } }).storage, OWNER, 'nothing else gets through');
});

test('storage: anything else is dropped, and the message still arrives', () => {
  const p = PERSON;
  const folders = ['', '主人/', '主人/保險', '/主人', '主人\n', ' 主人', '成員', '成員/', '成員/小明', '成員/../主人', `成員/../主人_${p}`, `成員/小/明_${p}`, `成員/小 明_${p}`, `成員/小.明_${p}`, `成員/小\\明_${p}`,
    `成員/_${p}`, `成員/小明${p}`, `成員/小明_${p}/`, `成員/小明_${p}\n`, `成員/小明_${p}/../x`, `成員/${'a'.repeat(21)}_${p}`, '成員/小明_1234567890123456', `成員/小明_${'1'.repeat(21)}`, `成員/😀_${p}`, `成員/小\u200b明_${p}`, `成員/e\u0301_${p}`, `成員/${'９'.repeat(18)}`, `别人/小明_${p}`, 5, null, undefined, [GUEST.folder]];
  for (const folder of folders) {
    const m = setup().ask({ ...guest, authorId: personOf(folder), storage: { folder, mode: 'own' } });
    assert.equal('storage' in m, false, JSON.stringify(folder));
    assert.equal(m.content, '列出我的檔案');
  }
  for (const mode of ['', 'read', 'FULL', null, undefined, true, ['own']]) assert.equal('storage' in setup().ask({ ...guest, storage: { ...GUEST, mode } }), false, String(mode));
  for (const storage of ['主人', [], null, true, {}]) assert.equal('storage' in setup().ask({ storage }), false, JSON.stringify(storage));
});

test('storage: only the Owner gets the Owner’s folder or full access', () => {
  const dropped = (trustScope: unknown, storage: object) => assert.equal('storage' in setup().ask({ trustScope, storage }), false, `${trustScope} ${JSON.stringify(storage)}`);
  for (const scope of ['friend', 'public', undefined, 'Owner', ['owner']]) {
    for (const mode of ['full', 'own', 'save_only']) dropped(scope, { folder: '主人', mode });
    dropped(scope, { ...GUEST, mode: 'full' });
  }
  for (const scope of [undefined, 'x']) dropped(scope, GUEST);
  for (const mode of ['full', 'own', 'save_only']) dropped('owner', { ...GUEST, mode });
  dropped('owner', { ...OWNER, mode: 'own' });
});

test('storage: a member folder reaches Muse only for the person it belongs to', () => {
  const other = '223456789012345678';
  const seen = (authorId: unknown, folder: string, extra: Record<string, unknown> = {}) => setup().ask({ ...guest, authorId, storage: { folder, mode: 'own' }, ...extra }).storage;
  for (const folder of [GUEST.folder, `成員/${PERSON}`, `成員/${other}_${PERSON}`]) {
    assert.deepEqual(seen(PERSON, folder), { folder, mode: 'own' }, 'a name may look like an ID');
    for (const authorId of [other, undefined, null, '', Number(PERSON), [PERSON], `${PERSON} `]) assert.equal(seen(authorId, folder), undefined, `${JSON.stringify(authorId)} ${folder}`);
  }
  for (const folder of ['主人', '成員/../主人', '成員/', 'x']) for (const authorId of [undefined, null, '']) assert.equal(seen(authorId, folder), undefined, `${authorId} ${folder}`);
  // IDs differ in length: one can be the end or the beginning of another.
  const short = PERSON.slice(1);
  for (const [authorId, id] of [[short, PERSON], [PERSON, short], [PERSON, `${PERSON}9`], [PERSON, `9${PERSON}`]]) {
    for (const folder of [`成員/小明_${id}`, `成員/${id}`]) assert.equal(seen(authorId, folder), undefined, `${authorId} ${folder}`);
    assert.ok(seen(id, `成員/小明_${id}`));
  }
  assert.equal(seen(other, GUEST.folder, { storage: { ...GUEST, mode: 'save_only' }, collab }), undefined);
  assert.equal('storage' in merged({ ...guest, authorId: other }).m, false);
  assert.deepEqual(setup().ask({ authorId: other }).storage, OWNER, 'the Owner may have several accounts');
});

test('storage: a merged message can only save', () => {
  for (const [extra, folder] of [[{}, '主人'], [{ storage: { ...OWNER, mode: 'save_only' } }, '主人'], [guest, GUEST.folder], [{ ...guest, storage: { ...GUEST, mode: 'save_only' } }, GUEST.folder]] as Array<[Record<string, unknown>, string]>) {
    const { m } = merged(extra);
    assert.deepEqual(m.storage, { folder, mode: 'save_only' });
    assert.equal(m.trustScope, 'friend');
  }
  assert.equal('storage' in merged({ storage: undefined }).m, false);
  assert.equal('storage' in merged({ storage: { ...GUEST, mode: 'full' } }).m, false);
});

test('storage: !協作 without the friend keeps what MuseCord sent', () => {
  const storage = { ...OWNER, mode: 'save_only' };
  assert.deepEqual(setup().ask({ collab, storage }).storage, storage);
});

test('storage: the friend’s Muse never sees it', () => {
  assert.deepEqual(Object.keys(merged({}).asked).sort(), ['authorDisplayName', 'claim', 'content', 'messageId']);
  const s = setup();
  s.hub.daemonInbox({ messages: [msg(ID, { fallback: { wait_seconds: 60, daily_limit: 20 } })] });
  s.tick(61_000);
  const [asked] = s.hub.friendClaim({}).messages as any[];
  assert.deepEqual(Object.keys(asked).sort(), ['authorDisplayName', 'claim', 'content', 'messageId']);
  assert.ok(!JSON.stringify([s.sql.exec('SELECT payload FROM fallback').toArray(), merged(guest).asked]).includes('成員'));
});

test('private: marked in the outbox, once', () => {
  for (const extra of [{}, guest, { ...guest, storage: { ...GUEST, mode: 'save_only' } }]) {
    const s = setup();
    s.ask(extra);
    assert.deepEqual(s.reply({ content: '保險/保單.pdf', private: true }), { ok: true });
    const [item] = s.replies();
    assert.deepEqual(item, { id: item.id, type: 'reply', source_message_id: ID, content: '保險/保單.pdf', private: true });
    for (const again of [{ content: 'x', private: true }, { content: 'x' }]) assert.throws(() => s.reply(again), refused(409));
    assert.equal(s.replies().length, 1);
    assert.ok(!JSON.stringify(s.sql.exec('SELECT * FROM inbox').toArray()).includes('主人'), 'nothing kept after the reply');
  }
});

test('private: other replies look exactly as before', () => {
  for (const extra of [{}, { private: false }, { private: undefined }]) {
    const s = setup();
    s.ask();
    s.reply({ content: 'hi', ...extra });
    assert.deepEqual(Object.keys(s.replies()[0]).sort(), ['content', 'id', 'source_message_id', 'type']);
  }
});

test('private: only for messages with storage', () => {
  for (const extra of [{ storage: undefined }, { storage: { ...GUEST, mode: 'full' } }, { trustScope: 'public' }]) {
    const s = setup();
    s.ask(extra);
    assert.throws(() => s.reply({ content: '保單.pdf', private: true }), refused(403));
    assert.equal(s.replies().length, 0, 'never as a public reply instead');
    assert.deepEqual(s.reply({ content: '沒有開啟儲存空間' }), { ok: true }, 'still answerable');
  }
});

test('private: text only, 1 to 1800 characters', () => {
  const s = setup();
  s.ask({ fileDelivery: terms });
  const { fileId } = s.hub.fileBegin(ID, 'a.pdf');
  s.hub.fileChunk(ID, fileId, 0, new Uint8Array(1));
  s.hub.fileCommit(ID, fileId, 'a'.repeat(64));
  const no = (status: number, body: Record<string, unknown>) => {
    assert.throws(() => s.reply({ private: true, ...body }), refused(status), JSON.stringify(body).slice(0, 80));
    assert.equal(s.replies().length, 0);
  };
  no(400, { content: 'x', files: [fileId] });
  no(400, { files: [fileId] });
  no(400, { content: 'x', files: [], tool_calls: [{ name: 'music.stop', args: {} }] });
  no(400, { content: 'x', tool_calls: [{ name: 'music.stop', args: {} }] });
  no(400, { files: [] });
  no(400, { files: [], content: ' \n' });
  no(400, { files: [], memory_proposals: [{ content: 'x' }] });
  no(413, { files: [], content: 'x'.repeat(1801) });
  for (const odd of ['true', 1, null, {}]) no(400, { files: [], content: 'x', private: odd });
  no(400, { content: 'x' }); // the upload has to be listed or discarded, as always
  assert.deepEqual(s.reply({ private: true, files: [], content: 'x'.repeat(1800) }), { ok: true });
  assert.equal(s.replies()[0].private, true);
  assert.equal('files' in s.replies()[0], false);
  assert.equal(Number(s.sql.exec('SELECT COUNT(*) AS n FROM files').toArray()[0].n), 0);
});

test('private: late or repeated replies are told so', () => {
  const s = setup();
  s.ask();
  s.hub.museAck({ source_message_id: ID });
  assert.throws(() => s.reply({ content: 'x', private: true }), refused(409));
  s.ask({ fileDelivery: terms }, ID2);
  s.hub.museProgress({ source_message_id: ID2, stage: 'making_file' });
  s.tick(31 * MIN);
  s.hub.health();
  assert.throws(() => s.reply({ content: 'x', private: true }, ID2), refused(410));
});

test('private: a merged message can answer privately too, and the friend’s own text never is', () => {
  const s = merged(guest);
  s.reply({ content: '存好了', private: true });
  assert.deepEqual(s.replies().map((i) => [i.content, i.via, i.private]), [['存好了', 'collab', true]]);
  const alone = merged(guest);
  alone.hub.museAck({ source_message_id: ID });
  assert.deepEqual(alone.replies().map((i) => [i.content, i.via, 'private' in i]), [['朋友的答案', 'friend', false]]);
});

test('storage: databases from before gain the new column', () => {
  const sql = memSql();
  const old = setup(sql);
  old.ask({}, ID2);
  old.reply({ content: '舊的' }, ID2);
  sql.exec('ALTER TABLE outbox DROP COLUMN private');
  const s = setup(sql);
  s.ask();
  s.reply({ content: '新的', private: true });
  assert.deepEqual(s.replies().map((i) => [i.content, i.private]), [['舊的', undefined], ['新的', true]]);
  new Hub(sql); // starting again changes nothing
  assert.equal(s.replies().length, 2);
});
