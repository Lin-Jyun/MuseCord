// Storage: one area per person, fingerprints against other people's files, and lists that stay private.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../sidecar/daemon/src/db.ts';
import {
  ACCESS, BLOCKED, closedWith, DECLINED, DELIVERED, dmOf, FOOTER, GUEST, GUEST2, HOUR, ID, ID2, later, lost, type Opts, OWNER_DM, pause, RELAY, result, type S, setup,
} from './guest-harness.ts';
import { BOT_ID, CHANNEL_ID, GUILD_ID, json, OWNER_ID, scanDir, tmpDir } from './helpers.ts';

const FEATURES = ['progress', 'file_delivery', 'file_guests', 'file_receive', 'friend_fallback', 'friend_collab', 'file_collab', 'storage'];
const on = (files: Record<string, unknown> = {}, over: Opts = {}): Opts => ({ features: FEATURES, ...over, files: { storage: true, guest_storage: true, ...files } });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const AREA = `成員/小明_${GUEST}`;
const ALLOWED = /^(主人|成員\/(?:[\p{L}\p{N}_-]{1,20}_)?\d{17,20})$/u;
const OWNER = { id: OWNER_ID, username: 'owner' };
const HUA = { id: GUEST2, username: 'hua', global_name: '小華' };
const TOLD = '📬 已私訊給你。';
const NO_DM = '📪 我沒辦法私訊你。請開啟「允許來自伺服器成員的私人訊息」後再說一次。';
const TEXT_FAILED = '⚠️ 訊息傳送失敗，請再說一次。';
const KEPT = '（這份檔案會保存在主人的 Muse，主人看得到；想刪除可以跟我說。）';
const prints = (s: { store: Store }) => (s.store.db.prepare('SELECT sha256, person FROM file_fingerprints ORDER BY created_at, person').all() as any[]).map((r) => [r.sha256, r.person]);
/** Fingerprint, person, and whether it reached them; sorted. */
const marks = (s: { store: Store }) => (s.store.db.prepare('SELECT sha256, person, sent FROM file_fingerprints').all() as any[]).map((r) => [r.sha256, r.person, r.sent] as [string, string, number]).sort();
const areas = (s: { store: Store }) => (s.store.db.prepare('SELECT author_id, folder FROM member_areas ORDER BY author_id').all() as any[]).map((r) => [r.author_id, r.folder]);
let next = 0;
const newId = () => String(777000000000000000n + BigInt(next++));
/** Someone asks, Muse answers with these files, and this becomes of it. */
const deliver = async (s: S, author: Record<string, unknown> | undefined, files: Array<[string, Uint8Array]>, status: string, press?: 'send' | 'drop') => {
  const id = newId();
  await s.ask({ id, ...(author ? { author } : {}) });
  s.files(files, { source_message_id: id });
  if (press) { await s.waiting(id); s.press(press, { source: id }); }
  await s.status(status, id);
  return id;
};

// ---------------------------------------------------------------- the field
test('storage: who gets which folder and mode', async () => {
  const fallback = { enabled: true, collab_guests: true, friend_name: '小華' };
  await using s = await setup({ features: FEATURES, config: { relay: { url: RELAY, poll_interval_ms: 1000, fallback, files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
  const field = async (over: Record<string, any>) => (await s.ask({ id: newId(), ...over })).storage;
  const collab = { content: `<@${BOT_ID}> !協作 做一份 PDF` };
  assert.deepEqual(await field({ author: OWNER }), { folder: '主人', mode: 'full' });
  assert.deepEqual(await field({ author: OWNER, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '我有哪些檔案' }), { folder: '主人', mode: 'full' });
  assert.deepEqual(await field({ author: OWNER, content: `<@${BOT_ID}> !私密 存起來` }), { folder: '主人', mode: 'full' });
  assert.deepEqual(await field({ author: OWNER, ...collab }), { folder: '主人', mode: 'save_only' });
  assert.deepEqual(areas(s), [], 'the Owner needs no entry');
  assert.deepEqual(await field({}), { folder: AREA, mode: 'own' });
  assert.deepEqual(await field(collab), { folder: AREA, mode: 'save_only' });
  assert.deepEqual(areas(s), [[GUEST, AREA]]);
  assert.equal(s.daemon.status().relay.files.storage, true);
});

test('storage: every trusted account shares the Owner’s folder; sending files is not needed for it', async () => {
  const other = '200000000000000022';
  await using s = await setup(on({ enabled: false }, { config: { trusted_sender_ids: [OWNER_ID, other], relay: { url: RELAY, poll_interval_ms: 1000, files: { storage: true } } } }));
  for (const id of [OWNER_ID, other]) {
    const got = await s.ask({ id: newId(), author: { id, username: 'o' } });
    assert.deepEqual(got.storage, { folder: '主人', mode: 'full' });
    assert.ok(!('fileDelivery' in got));
  }
});

test('storage: not offered when a switch is off, the Worker is old, or the person may have no files', async () => {
  const none = async (opts: Opts, over: Record<string, any> = {}) => {
    await using s = await setup(opts);
    const got = await s.ask(over);
    assert.ok(!('storage' in got), JSON.stringify(opts.files));
    assert.deepEqual(areas(s), []);
    return got;
  };
  await none(on({ storage: false }));
  await none(on({ storage: false }), { author: OWNER });
  await none(on({ guest_storage: false }));
  await none(on({ allow_guests: false }));
  await none(on({ enabled: false }));
  const old = on({}, { features: FEATURES.filter((f) => f !== 'storage') });
  assert.ok((await none(old)).fileDelivery, 'files work as before');
  await none(old, { author: OWNER });
  // Typed while the friend's Muse is off: only chatting, no files and so no folder.
  await none(on(), { content: `<@${BOT_ID}> !協作 做一份 PDF` });
  await using s = await setup(on({ guest_daily_limit: 1, guest_approval: false }));
  await deliver(s, HUA, [['a.pdf', randomBytes(9)]], 'sent');
  const got = await s.ask({ author: HUA });
  assert.deepEqual([got.fileDelivery, 'storage' in got], [{ denied: 'daily_limit' }, false]);
});

test('areas: the folder comes from the ID; names are only a label, set once', async () => {
  const names: Array<[string, string]> = [
    ['小明', '小明_'], ['主人', '主人_'], ['../主人', '主人_'], ['..\\..\\x', 'x_'], ['/', ''], ['🗾👨‍👩‍👧', ''], ['\u200b\u202e', ''], ['a b.c:d*e', 'abcde_'],
    ['長'.repeat(200), `${'長'.repeat(20)}_`], ['𠮷'.repeat(30), `${'𠮷'.repeat(20)}_`], ['e\u0301\u0301x_-1', 'éx_-1_'], ['成員/主人', '成員主人_'],
  ];
  const ids = names.map((_n, i) => String(310000000000000000n + BigInt(i)));
  const first = await setup(on({}, { config: { access: { ...ACCESS, friends: { enabled: true, user_ids: ids } } } }));
  await first.daemon.setConfig({ config: { relay: { files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
  const folder = async (s: S, i: number, name: string) => (await s.ask({ id: newId(), author: { id: ids[i], username: 'u', global_name: name } })).storage.folder as string;
  for (const [i, [name, label]] of names.entries()) {
    const got = await folder(first, i, name);
    assert.equal(got, `成員/${label}${ids[i]}`, name);
    assert.match(got, ALLOWED);
  }
  assert.equal(new Set(areas(first).map(([, f]) => f)).size, names.length);
  assert.equal(await folder(first, 0, '主人'), `成員/小明_${ids[0]}`, 'a new name changes nothing');
  await first.daemon.shutdown();
  first.store.prune(0);
  await using s = await setup({ from: first, features: FEATURES });
  assert.equal(await folder(s, 0, '換了名字'), `成員/小明_${ids[0]}`, 'nor does a restart or the clean-up');
});

test('areas: two people with the same name have two folders', async () => {
  await using s = await setup(on());
  const a = (await s.ask()).storage.folder;
  const b = (await s.ask({ id: ID2, author: { id: GUEST2, username: 'x', global_name: '小明' } })).storage.folder;
  assert.deepEqual([a, b], [AREA, `成員/小明_${GUEST2}`]);
});

test('areas: always the folder of whoever wrote the message: first messages at once, two servers, names made of other IDs', async () => {
  const second = '500000000000000005';
  await using s = await setup(on({}, { config: { allowed_guild_ids: [GUILD_ID, second] } }));
  await s.daemon.setConfig({ config: { relay: { files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
  await s.ready();
  // Everything arrives before MuseCord has answered anything.
  const said: Array<[string, string, string]> = [
    [GUEST, '小明', GUILD_ID], [GUEST2, '小明', GUILD_ID], [GUEST, '改名了', second], [GUEST2, GUEST, second], [GUEST, `小華_${GUEST2}`, GUILD_ID], [GUEST2, `x_${GUEST}`, GUILD_ID],
  ];
  const ids = said.map(([id, name, guild_id]) => {
    const message_id = newId();
    s.say({ id: message_id, guild_id, author: { id, username: 'u', global_name: name }, member: { nick: name } });
    return message_id;
  });
  await s.until(() => ids.every((id) => s.inbox.some((m) => m.messageId === id)), 'all pushed');
  for (const [i, id] of ids.entries()) {
    const got = s.inbox.find((m) => m.messageId === id);
    assert.deepEqual([got.authorId, got.storage], [said[i]![0], { folder: `成員/小明_${said[i]![0]}`, mode: 'own' }]);
  }
  assert.equal(areas(s).length, 2);
});

test('areas: a first name that is somebody else’s ID or folder', async () => {
  await using s = await setup(on());
  const folder = async (id: string, name: string) => (await s.ask({ id: newId(), author: { id, username: 'u', global_name: name } })).storage.folder;
  assert.equal(await folder(GUEST2, GUEST), `成員/${GUEST2}`, 'a name like an ID could be taken for one');
  assert.equal(await folder(GUEST, '🗾'), `成員/${GUEST}`);
  for (const [id, f] of areas(s)) assert.ok(f.endsWith(id) && ALLOWED.test(f));
});

test('areas: no label holds anything as long as an ID', async () => {
  const cases: Array<[string, string]> = [
    [`小明${GUEST2}`, '小明_'], ['3000 0000 0000 0000 13', ''], ['1'.repeat(17), ''], ['1'.repeat(16), `${'1'.repeat(16)}_`], [`a${'2'.repeat(40)}b`, 'ab_'],
    ['３'.repeat(18), ''], ['\u3164\u3164', ''], ['小\u3164明', '小明_'], [`${'9'.repeat(30)}小明`, '小明_'],
  ];
  const ids = cases.map((_c, i) => String(330000000000000000n + BigInt(i)));
  await using s = await setup(on({}, { config: { access: { ...ACCESS, friends: { enabled: true, user_ids: ids } } } }));
  await s.daemon.setConfig({ config: { relay: { files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
  for (const [i, [name, label]] of cases.entries()) {
    assert.equal((await s.ask({ id: newId(), author: { id: ids[i], username: 'u', global_name: name } })).storage.folder, `成員/${label}${ids[i]}`, name);
  }
});

test('areas: someone who stops being, or becomes, a trusted account gets the folder of what they are now', async () => {
  await using s = await setup(on());
  const storage = async (id: string) => (await s.ask({ id: newId(), author: { id, username: 'u', global_name: '小明' } })).storage;
  assert.deepEqual(await storage(GUEST), { folder: AREA, mode: 'own' });
  await s.daemon.setConfig({ config: { trusted_sender_ids: [OWNER_ID, GUEST] } });
  assert.deepEqual(await storage(GUEST), { folder: '主人', mode: 'full' });
  await s.daemon.setConfig({ config: { trusted_sender_ids: [OWNER_ID] } });
  assert.deepEqual(await storage(GUEST), { folder: AREA, mode: 'own' });
});

// ---------------------------------------------------------------- fingerprints
/** Too large to be the same by chance. */
const big = () => randomBytes(4097);

test('fingerprints: taken as soon as Muse hands a file over, for whom it was made, marked once it was sent', async () => {
  const [a, b, c, d] = [big(), big(), big(), randomBytes(9)];
  {
    await using s = await setup(on({ guest_storage: false }));
    await s.ask();
    s.files([['a.pdf', a], ['d.pdf', d]]);
    await s.waiting();
    assert.deepEqual(marks(s), [[sha(a), GUEST, 0], [sha(d), GUEST, 0]].sort());
    s.press('send');
    await s.status('sent');
    await deliver(s, OWNER, [['c.zip', c]], 'sent');
    await deliver(s, undefined, [['x.pdf', b]], 'declined', 'drop');
    assert.deepEqual(marks(s), [[sha(a), GUEST, 1], [sha(d), GUEST, 1], [sha(b), GUEST, 0], [sha(c), 'owner', 1]].sort());
    const columns = (s.store.db.prepare('PRAGMA table_info(file_fingerprints)').all() as any[]).map((r) => r.name);
    assert.deepEqual(columns, ['sha256', 'person', 'created_at', 'sent']);
    s.store.prune(0);
    assert.equal(prints(s).length, 4, 'kept');
  }
  const ends: Array<[string, Opts, Record<string, unknown>, 'send' | undefined]> = [
    ['unknown', { onForm: (ch) => (ch === dmOf(GUEST) ? lost() : undefined) }, {}, 'send'], ['failed', { onForm: (ch) => (ch === dmOf(GUEST) ? json(400, {}) : undefined) }, {}, 'send'],
    ['blocked', { scan: async () => ({ findings: { pii_card: 1 } }) }, {}, undefined], ['blocked', {}, { content: '請洽 someone@example.com' }, undefined],
  ];
  for (const [status, opts, over, press] of ends) {
    await using s = await setup(on({}, opts));
    await s.ask();
    s.files([['a.pdf', a]], over);
    if (press) { await s.waiting(); s.press(press); }
    await s.status(status);
    assert.deepEqual(marks(s), [[sha(a), GUEST, 0]], status);
  }
  {
    await using s = await setup(on());
    await s.ask();
    s.push({ type: 'reply', content: 'x', files: [{ id: 'nonsense', name: 'a.pdf', size: 1, sha256: 'zz' }] });
    await s.status('failed');
    assert.deepEqual(prints(s), [], 'nothing from a malformed list');
  }
  await using s = await setup(on({ storage: false }));
  await deliver(s, undefined, [['a.pdf', a]], 'sent', 'send');
  assert.deepEqual(prints(s), []);
});

test('fingerprints: a guest never gets the Owner’s or another person’s file, whatever it is called', async () => {
  for (const guest_approval of [true, false]) {
    await using s = await setup(on({ guest_approval }));
    const [mine, theirs] = [big(), big()];
    await deliver(s, OWNER, [['保單.pdf', mine]], 'sent');
    await deliver(s, HUA, [['b.pdf', theirs]], 'sent', guest_approval ? 'send' : undefined);
    const before = s.forms.length;
    for (const files of [[['行程.pdf', mine]], [['ok.pdf', randomBytes(9)], ['y.pdf', theirs]]] as Array<Array<[string, Uint8Array]>>) {
      const id = await deliver(s, undefined, files, 'blocked');
      assert.equal(s.row(id).error_code, 'other_person_file');
      assert.equal(s.channel().at(-1), BLOCKED);
      assert.ok(s.done.includes(id));
    }
    assert.equal(s.forms.length, before, 'nobody is shown it, and nobody can let it pass');
    assert.equal(s.scans.length, 2, 'not even checked');
    // The Owner may have anything, also another person's file.
    await deliver(s, OWNER, [['b.pdf', theirs]], 'sent');
  }
  await using s = await setup(on({ guest_approval: false }));
  const mine = big();
  await deliver(s, OWNER, [['a.pdf', mine]], 'sent');
  // Storage off records nothing new, but what is known still protects, until the Owner clears it.
  await s.set({ storage: false });
  await deliver(s, undefined, [['a.pdf', mine]], 'blocked');
  const n = marks(s).length;
  const fresh = big();
  await deliver(s, HUA, [['b.pdf', fresh]], 'sent');
  assert.equal(marks(s).length, n);
  s.daemon.clearFingerprints();
  await deliver(s, undefined, [['a.pdf', mine]], 'sent');
});

test('fingerprints: a file that never reached a guest does not outrank the Owner', async () => {
  const mine = big();
  const refusals: Array<[string, Opts, Record<string, unknown>, string, 'drop' | undefined]> = [
    ['refused', {}, {}, 'declined', 'drop'], ['blocked for its text', {}, { content: '請洽 someone@example.com' }, 'blocked', undefined],
    ['never arrived', { onForm: (ch) => (ch === dmOf(GUEST) ? json(400, {}) : undefined) }, {}, 'failed', undefined],
  ];
  for (const [what, opts, over, status, press] of refusals) {
    await using s = await setup(on({ receive: true, guest_approval: press === 'drop' }, { ...opts, onCdn: () => new Response(mine as BodyInit) }));
    await s.ask();
    s.files([['a.pdf', mine]], over);
    if (press) { await s.waiting(); s.press(press); }
    await s.status(status);
    await pause(5);
    await s.ask({ id: ID2, author: OWNER, attachments: [attached(1, mine)] });
    await s.until(() => marks(s).some(([, person]) => person === 'owner'), `${what}: the Owner’s now`);
    await s.set({ guest_approval: false });
    assert.equal(s.row(await deliver(s, undefined, [['a.pdf', mine]], 'blocked')).error_code, 'other_person_file', what);
    assert.equal(s.sentTo(GUEST).length, what === 'never arrived' ? 1 : 0);
  }
  // The same when the Owner has it sent instead of uploading it.
  await using s = await setup(on());
  await deliver(s, undefined, [['a.pdf', mine]], 'declined', 'drop');
  await deliver(s, OWNER, [['a.pdf', mine]], 'sent');
  await deliver(s, undefined, [['a.pdf', mine]], 'blocked');
});

test('fingerprints: between two guests, one that was sent counts more than one that was not', async () => {
  const note = Buffer.from('2026-12-24');
  await using s = await setup(on({ guest_daily_limit: 20 }));
  await deliver(s, undefined, [['a.txt', note]], 'declined', 'drop');
  assert.deepEqual(marks(s), [[sha(note), GUEST, 0]]);
  await deliver(s, HUA, [['a.txt', note]], 'sent', 'send');
  assert.deepEqual(marks(s), [[sha(note), GUEST2, 1]], 'the one that never arrived gives way');
  const asked = s.approvals().length;
  await deliver(s, HUA, [['a.txt', note]], 'sent');
  assert.equal(s.approvals().length, asked);
  // The Owner's attachments were never "sent" to anyone, and still never give way.
  const mine = Buffer.from('主人的小筆記');
  s.store.claimFingerprints([sha(mine)], 'owner');
  await deliver(s, HUA, [['b.txt', mine]], 'sent', 'send');
  assert.deepEqual(marks(s).filter(([h]) => h === sha(mine)), [[sha(mine), GUEST2, 1], [sha(mine), 'owner', 0]]);
});

test('fingerprints: a large file that turns out to be the Owner’s does not come back, even if it was sent once', async () => {
  const mine = big();
  await using s = await setup(on({ guest_approval: false }));
  await deliver(s, undefined, [['a.pdf', mine]], 'sent');
  s.store.claimFingerprints([sha(mine)], 'owner', new Date(Date.now() - HOUR).toISOString()); // attached before, read only now
  await deliver(s, undefined, [['a.pdf', mine]], 'blocked');
});

test('fingerprints: a file that was made but never arrived is still not for anyone else', async () => {
  const theirs = big();
  await using s = await setup(on({ guest_approval: false }, { scan: async (files) => ({ findings: (files[0]!.name === 'ask.pdf' ? { media: 1 } : {}) as Record<string, number> }) }));
  await deliver(s, HUA, [['ask.pdf', theirs]], 'declined', 'drop');
  assert.equal(s.row(await deliver(s, undefined, [['a.pdf', theirs]], 'blocked')).error_code, 'other_person_file');
  assert.deepEqual(s.sentTo(GUEST), []);
});

test('fingerprints: nobody can take another person’s file away by asking for it', async () => {
  const theirs = big();
  await using s = await setup(on({ guest_daily_limit: 20 }));
  await deliver(s, HUA, [['b.pdf', theirs]], 'sent', 'send');
  await deliver(s, undefined, [['b.pdf', theirs]], 'blocked');
  await deliver(s, OWNER, [['b.pdf', theirs]], 'sent'); // the Owner looks at it
  assert.deepEqual(marks(s), [[sha(theirs), GUEST2, 1]]);
  await deliver(s, HUA, [['b.pdf', theirs]], 'sent');
  assert.equal(s.approvals().length, 1, 'still theirs, and still without a second press');

  // The same the other way round: the Owner's stays the Owner's.
  const mine = big();
  await deliver(s, OWNER, [['a.pdf', mine]], 'sent');
  await deliver(s, HUA, [['a.pdf', mine]], 'blocked');
  assert.deepEqual(marks(s).filter(([h]) => h === sha(mine)), [[sha(mine), 'owner', 1]]);
});

test('fingerprints: a match that turns up while the files wait still stops them', async () => {
  const data = big();
  { // The Owner attached it first, but MuseCord has not finished reading it.
    const hold = later();
    await using s = await setup(on({ receive: true }, { onCdn: async () => { await hold.wait; return new Response(data as BodyInit); } }));
    await s.ask({ id: ID2, author: OWNER, attachments: [attached(1, data)] });
    await pause(5);
    await s.ask();
    s.files([['a.pdf', data]]);
    await s.waiting();
    hold.go();
    await s.until(() => marks(s).some(([, person]) => person === 'owner'), 'the earlier claim counts');
    s.press('send');
    await s.status('blocked');
    assert.equal(s.row().error_code, 'other_person_file');
    assert.deepEqual(s.sentTo(GUEST), []);
    await closedWith(s, '🚫 和你或別人的檔案相同，沒有送出。');
    assert.equal(s.channel().at(-1), BLOCKED);
  }
  const before = new Date(Date.now() - HOUR).toISOString();
  { // while the DM is being opened
    const hold = later();
    await using s = await setup(on({ guest_approval: false }, { onOpenDm: async (u) => { if (u === GUEST) await hold.wait; return undefined; } }));
    await s.ask();
    s.files([['a.pdf', data]]);
    await s.until(() => s.calls.some((c) => c.body?.recipient_id === GUEST), 'opening the DM');
    s.store.claimFingerprints([sha(data)], 'owner', before);
    hold.go();
    await s.status('blocked');
    assert.deepEqual(s.sentTo(GUEST), []);
  }
  // while Discord makes us wait
  let posts = 0;
  await using s = await setup(on({ guest_approval: false }, { onForm: (ch) => (ch === dmOf(GUEST) && ++posts === 1 ? json(429, { retry_after: 0.15 }) : undefined) }));
  await s.ask();
  s.files([['a.pdf', data]]);
  await s.until(() => posts === 1, 'rate limited');
  s.store.claimFingerprints([sha(data)], GUEST2, before);
  await s.status('blocked');
  assert.equal(s.row().error_code, 'other_person_file');
  assert.equal(posts, 1);
});

test('fingerprints: an attachment of the Owner that is already someone’s file stays theirs', async () => {
  const theirs = big();
  await using s = await setup(on({ receive: true, guest_daily_limit: 20 }, { onCdn: () => new Response(theirs as BodyInit) }));
  await deliver(s, undefined, [['a.pdf', theirs]], 'sent', 'send');
  await pause(5);
  await s.ask({ author: OWNER, attachments: [attached(1, theirs)] });
  await s.until(() => s.calls.some((c) => c.url.includes('cdn.discordapp.com')), 'read');
  await pause(60);
  assert.deepEqual(marks(s), [[sha(theirs), GUEST, 1]]);
  await deliver(s, undefined, [['a.pdf', theirs]], 'sent');
  assert.equal(s.approvals().length, 1);
});

test('small files: a match may be chance, so the Owner decides, with approval on and off', async () => {
  const LABEL = '和你或別人的檔案相同（檔案很小，可能只是巧合）';
  const date = Buffer.from('2026-12-24');
  for (const guest_approval of [true, false]) {
    let findings: Record<string, number> = {};
    await using s = await setup(on({ guest_approval, guest_daily_limit: 20 }, { scan: async () => ({ findings }) }));
    const first = guest_approval ? 'send' as const : undefined;
    await deliver(s, undefined, [['日期.txt', date]], 'sent', first);
    const n = s.approvals().length;
    await deliver(s, HUA, [['日期.txt', date]], 'declined', 'drop');
    assert.equal(result(s.approvals()[n]!), `⚠️ ${LABEL}`);
    assert.deepEqual(marks(s), [[sha(date), GUEST, 1]], 'a refusal gives nothing');
    assert.deepEqual(s.sentTo(GUEST2), []);

    findings = { pii_phone: 1 };
    const edge = randomBytes(4096);
    await deliver(s, undefined, [['e.txt', edge]], 'sent', 'send');
    await deliver(s, HUA, [['日期.txt', date], ['e.txt', edge], ['新.txt', randomBytes(20)]], 'sent', 'send');
    assert.equal(result(s.approvals().at(-1)!), `⚠️ ${LABEL} ×2\n⚠️ 電話號碼`);
    findings = {};
    const both = marks(s).filter(([h]) => h === sha(date));
    assert.deepEqual(both, [[sha(date), GUEST, 1], [sha(date), GUEST2, 1]], 'approved: both have it now');
    // Both have received it, so it may come back to either of them; to a third person it is a match again.
    const asked = s.approvals().length;
    await deliver(s, undefined, [['日期.txt', date]], 'sent');
    await deliver(s, HUA, [['e.txt', edge], ['日期.txt', date]], 'sent');
    assert.equal(s.approvals().length, asked);
    // Without areas nothing "comes back": the switch for approval decides, and what the check finds.
    await s.set({ guest_storage: false });
    await deliver(s, HUA, [['日期.txt', date]], 'sent', first);
    await s.set({ guest_storage: true });

    // Next to one of these, someone's larger file is still blocked; so is a serious finding.
    const theirs = big();
    await deliver(s, undefined, [['t.pdf', theirs]], 'sent', first);
    await deliver(s, HUA, [['日期.txt', date], ['t.pdf', theirs]], 'blocked');
    findings = { pii_card: 1 };
    assert.equal(s.row(await deliver(s, HUA, [['日期.txt', date]], 'blocked')).error_code, 'pii_card');
  }
});

test('small files: the Owner’s own count too, and a match found at the last moment asks first', async () => {
  const note = Buffer.from('密碼提示');
  await using s = await setup(on({ guest_approval: false }));
  await deliver(s, OWNER, [['a.txt', note]], 'sent');
  await deliver(s, undefined, [['a.txt', note]], 'declined', 'drop');
  assert.deepEqual(s.sentTo(GUEST), []);

  const hold = later();
  await using t = await setup(on({ guest_approval: false }, { onOpenDm: async (u) => { if (u === GUEST) await hold.wait; return undefined; } }));
  await t.ask();
  t.files([['a.txt', note]]);
  await t.until(() => t.calls.some((c) => c.body?.recipient_id === GUEST), 'opening the DM');
  t.store.claimFingerprints([sha(note)], 'owner', new Date(Date.now() - HOUR).toISOString());
  hold.go();
  await t.waiting();
  assert.deepEqual(t.sentTo(GUEST), []);
});

test('own files again: no second press, but only for the very same files sent to the very same person', async () => {
  const [a, b] = [randomBytes(99), randomBytes(99)];
  let findings: Record<string, number> = {};
  await using s = await setup(on({ guest_daily_limit: 20 }, { scan: async () => ({ findings }) }));
  await deliver(s, undefined, [['行程.pdf', a]], 'sent', 'send');
  assert.equal(s.approvals().length, 1);
  await deliver(s, undefined, [['另一個名字.pdf', a]], 'sent');
  findings = { pii_phone: 1, unreadable: 1 };
  await deliver(s, undefined, [['行程.pdf', a]], 'sent');
  assert.equal(s.approvals().length, 1, 'not asked again');
  assert.deepEqual([s.sentTo(GUEST).length, s.scans.length], [3, 3], 'but checked every time');
  assert.equal(s.store.countGuestDeliveries('2000', GUEST), 3, 'and counted');

  findings = { pii_card: 1 };
  assert.equal(s.row(await deliver(s, undefined, [['行程.pdf', a]], 'blocked')).error_code, 'pii_card');
  findings = {};
  await deliver(s, undefined, [['行程.pdf', a], ['新的.pdf', b]], 'sent', 'send'); // one new file: the whole delivery asks
  assert.equal(s.approvals().length, 2);
  await deliver(s, undefined, [['b.pdf', b], ['a.pdf', a]], 'sent');
  assert.equal(s.approvals().length, 2);

  await s.set({ guest_storage: false });
  await deliver(s, undefined, [['a.pdf', a]], 'sent', 'send');
  await s.set({ guest_storage: true });
  assert.deepEqual(await s.daemon.clearFingerprints(), { ok: true, deleted: 2 });
  assert.deepEqual(prints(s), []);
  await deliver(s, undefined, [['a.pdf', a]], 'sent', 'send');
  assert.equal(s.approvals().length, 4, 'asked again once the fingerprints are gone');
});

test('own files again: refused or uncertain ones do not count as sent', async () => {
  const a = randomBytes(99);
  await using s = await setup(on({}, { onForm: (ch) => (ch === dmOf(GUEST) && s.sentTo(GUEST).length === 1 ? lost() : undefined) }));
  await deliver(s, undefined, [['a.pdf', a]], 'declined', 'drop');
  await deliver(s, undefined, [['a.pdf', a]], 'unknown', 'send');
  await deliver(s, undefined, [['a.pdf', a]], 'sent', 'send');
  assert.equal(s.approvals().length, 3);
});

// ---------------------------------------------------------------- the Owner's attachments
const link = (n: number) => `https://cdn.discordapp.com/attachments/1/${n}/x?ex=SIGNEDLINK`;
const attached = (n: number, data: Buffer, over: Record<string, unknown> = {}) => ({ id: `92000000000000000${n}`, filename: `保單${n}.pdf`, content_type: 'application/pdf', size: data.length, url: link(n), ...over });

test('attachments: the Owner’s files and images are fingerprinted, by MuseCord itself and without its token', async () => {
  const [pdf, png] = [randomBytes(300_000), randomBytes(500)];
  const asked: Array<[string, RequestInit]> = [];
  await using s = await setup(on({ receive: true }, { onCdn: (url, init) => { asked.push([url, init]); return new Response((url === link(1) ? pdf : png) as BodyInit); } }));
  await s.ask({ author: OWNER, attachments: [attached(1, pdf), attached(2, png, { filename: 'a.png', content_type: 'image/png' })] });
  await s.until(() => prints(s).length === 2, 'fingerprints');
  assert.deepEqual(prints(s).sort(), [[sha(pdf), 'owner'], [sha(png), 'owner']].sort());
  for (const [, init] of asked) {
    assert.equal(init.redirect, 'error');
    assert.ok(!/authorization|Bot /i.test(JSON.stringify(init.headers ?? {})));
  }
  assert.equal(s.row(await deliver(s, undefined, [['行程.pdf', pdf]], 'blocked')).error_code, 'other_person_file');
  assert.ok(!/SIGNEDLINK|保單/.test(scanDir(path.join(s.dir, 'logs'))));
  assert.ok(!/SIGNEDLINK|保單/.test(JSON.stringify(s.store.db.prepare('SELECT * FROM file_fingerprints').all())));
});

test('attachments: not without storage, not for other people, and not what was never handed over', async () => {
  const data = randomBytes(50);
  let asked = 0;
  const onCdn = () => { asked++; return new Response(data as BodyInit); };
  {
    await using s = await setup(on({ receive: true, storage: false }, { onCdn }));
    await s.ask({ author: OWNER, attachments: [attached(1, data)] });
    await pause();
  }
  {
    await using s = await setup(on({ receive: true }, { onCdn }));
    await s.ask({ attachments: [attached(1, data, { filename: 'a.png', content_type: 'image/png' })] });
    await s.ask({ id: ID2, author: OWNER, attachments: [attached(2, data, { size: 22_020_096 }), attached(3, data, { url: 'https://evil.example/attachments/x' })] });
    await pause();
    assert.deepEqual(prints(s), []);
  }
  assert.equal(asked, 0);
});

test('attachments: a failed download is tried three more times and logged without the link', async () => {
  const data = randomBytes(50);
  const answers: Array<[string, () => Response]> = [
    ['network', () => { throw new TypeError(`fetch failed for ${link(1)}`); }], ['server error', () => json(500, {})], ['too short', () => new Response(data.subarray(1) as BodyInit)],
    ['too long', () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(100)) }))],
  ];
  for (const [what, answer] of answers) {
    let tries = 0;
    await using s = await setup(on({ receive: true }, { onCdn: () => { tries++; return answer(); } }));
    await s.ask({ author: OWNER, attachments: [attached(1, data)] });
    await s.until(() => tries === 4, what);
    await pause();
    assert.equal(tries, 4, what);
    assert.deepEqual(prints(s), []);
    const logs = scanDir(path.join(s.dir, 'logs'));
    assert.ok(/計算附件指紋失敗/.test(logs) && !/SIGNEDLINK|discordapp/.test(logs), what);
    assert.equal(pending(s).length, what.startsWith('too') ? 0 : 1, `${what}: worth another try later?`);
    assert.equal(s.daemon.status().busy, false);
  }
  let tries = 0;
  await using s = await setup(on({ receive: true }, { onCdn: () => (++tries < 4 ? lost() : new Response(data as BodyInit)) }));
  await s.ask({ author: OWNER, attachments: [attached(1, data)] });
  await s.until(() => prints(s).length === 1, 'the last try counts');
});

const pending = (s: { store: Store }) => s.store.db.prepare('SELECT * FROM pending_fingerprints ORDER BY id').all() as any[];

test('attachments: closing MuseCord loses none: the next start goes on, with the time they were sent', async () => {
  const [a, b] = [big(), big()];
  const hold = later();
  let tries = 0;
  const first = await setup(on({ receive: true }, { onCdn: async () => { tries++; await hold.wait; return new Response(a as BodyInit); } }));
  await first.ask({ author: OWNER, attachments: [attached(1, a), attached(2, b)] });
  await first.until(() => tries === 1, 'reading the first');
  const rows = pending(first);
  assert.equal(rows.length, 2);
  await first.daemon.shutdown();
  hold.go();
  assert.deepEqual(pending(first), rows);
  await using s = await setup({ from: first, features: FEATURES, onCdn: (url) => new Response((url === link(1) ? a : b) as BodyInit) });
  await s.until(() => prints(s).length === 2, 'both');
  assert.deepEqual(prints(s).sort(), [[sha(a), 'owner'], [sha(b), 'owner']].sort());
  assert.equal((s.store.db.prepare('SELECT MIN(created_at) AS t FROM file_fingerprints').get() as any).t, rows[0].since);
  assert.deepEqual(pending(s), [], 'the links go once they are used');
  assert.ok(!/SIGNEDLINK/.test(scanDir(path.join(s.dir, 'logs'))));
});

test('attachments: kept while Discord cannot be reached, dropped when the link is dead, after 24 hours, and with storage off', async () => {
  const data = big();
  {
    let down = true;
    const first = await setup(on({ receive: true }, { onCdn: () => (down ? lost() : new Response(data as BodyInit)) }));
    await first.ask({ author: OWNER, attachments: [attached(1, data)] });
    await first.until(() => (scanDir(path.join(first.dir, 'logs')).match(/計算附件指紋失敗/g) ?? []).length === 4, 'four tries');
    assert.equal(pending(first).length, 1);
    down = false;
    first.daemon.hourly(); // MuseCord runs for weeks: it does not wait for a restart
    await first.until(() => prints(first).length === 1, 'the next hour');
    assert.deepEqual(pending(first), []);
    await first.daemon.shutdown();
  }
  for (const status of [403, 404, 410]) {
    let tries = 0;
    await using s = await setup(on({ receive: true }, { onCdn: () => { tries++; return json(status, {}); } }));
    await s.ask({ author: OWNER, attachments: [attached(1, data)] });
    await s.until(() => tries > 0 && pending(s).length === 0, String(status));
    await pause();
    assert.equal(tries, 1, 'a dead link stays dead');
  }
  const leave = async () => {
    const first = await setup(on({ receive: true }, { onCdn: () => new Promise<Response>(() => undefined) }));
    await first.ask({ author: OWNER, attachments: [attached(1, data)] });
    await first.until(() => pending(first).length === 1, 'kept');
    await first.daemon.shutdown();
    return first;
  };
  {
    const first = await leave();
    first.store.db.prepare('UPDATE pending_fingerprints SET since = ?').run(new Date(Date.now() - 24 * HOUR - 1000).toISOString());
    let asked = 0;
    await using s = await setup({ from: first, features: FEATURES, onCdn: () => { asked++; return new Response(data as BodyInit); } });
    await pause();
    assert.deepEqual([asked, pending(s).length, prints(s).length], [0, 0, 0]);
  }
  const first = await leave();
  first.config.set({ relay: { files: { storage: false } } });
  let asked = 0;
  await using s = await setup({ from: first, features: FEATURES, onCdn: () => { asked++; return new Response(data as BodyInit); } });
  await pause();
  assert.deepEqual([asked, pending(s).length, prints(s).length], [0, 0, 0]);
});

test('attachments: closing MuseCord or clearing the fingerprints ends a download under way', async () => {
  const data = randomBytes(50);
  const hold = later();
  const opts = on({ receive: true }, { onCdn: async () => { await hold.wait; return new Response(data as BodyInit); } });
  const first = await setup(opts);
  await first.ask({ author: OWNER, attachments: [attached(1, data)] });
  const t = Date.now();
  await first.daemon.shutdown();
  assert.ok(Date.now() - t < 1500);
  await using s = await setup(opts);
  await s.ask({ author: OWNER, attachments: [attached(1, data)] });
  await s.daemon.clearFingerprints();
  hold.go();
  await pause();
  assert.deepEqual([prints(s), pending(s)], [[], []]);
});

// ---------------------------------------------------------------- private text
const LIST = '你有兩個檔案：\n1. 祕密清單.pdf\n2. 行程.docx';
const list = (s: S, over: Record<string, unknown> = {}) => s.push({ type: 'reply', content: LIST, private: true, ...over });
/** Nothing of the list in the channel, the log, the events or, once it is over, the database. */
const secret = (s: S) => {
  const leak = /祕密清單|行程\.docx/;
  assert.ok(!s.channel().some((t) => leak.test(t)), 'channel');
  assert.ok(!leak.test(scanDir(path.join(s.dir, 'logs'))), 'log');
  assert.ok(!leak.test(JSON.stringify(s.events)), 'events');
  for (const t of ['file_deliveries', 'reply_records', 'file_requests']) assert.ok(!leak.test(JSON.stringify(s.store.db.prepare(`SELECT * FROM ${t}`).all())), t);
};

test('private text: goes to the DM of the person who asked, the channel only says so', async () => {
  for (const [author, user] of [[undefined, GUEST], [OWNER, OWNER_ID]] as const) {
    await using s = await setup(on());
    await s.ask(author ? { author } : {});
    list(s, { recipient_id: GUEST2, channel_id: '1' });
    await s.until(() => s.channel().at(-1) === TOLD, 'told');
    assert.deepEqual(s.posts(dmOf(user)).map((b) => [b.content, b.allowed_mentions.parse, 'message_reference' in b]), [[LIST, [], false]]);
    assert.deepEqual(s.calls.filter((c) => c.url.endsWith('/users/@me/channels')).map((c) => c.body), [{ recipient_id: user }]);
    await s.until(() => !s.daemon.status().busy, 'idle');
    secret(s);
    assert.equal(s.request(), undefined);
    const [rec, ...more] = s.daemon.auditList({}).file_deliveries;
    assert.deepEqual([rec!.kind, rec!.guest, rec!.status, rec!.file_count, rec!.total_bytes, more.length], ['text', user === GUEST, 'sent', 0, 0, 0], 'on the log page, without content');
    assert.equal(s.store.countGuestDeliveries('2000'), 0, 'and not counted as one');
  }
});

test('private text: the Owner’s arrives with sending files switched off; without storage or trust it does not', async () => {
  const other = '200000000000000022';
  for (const [change, arrives] of [[{}, true], [{ relay: { files: { storage: false } } }, false], [{ trusted_sender_ids: [other] }, false]] as const) {
    await using s = await setup(on({ enabled: false, allow_guests: false, guest_storage: false }));
    await s.ask({ author: OWNER });
    await s.daemon.setConfig({ config: change });
    list(s);
    await s.until(() => s.channel().at(-1) === (arrives ? TOLD : TEXT_FAILED), JSON.stringify(change));
    assert.equal(s.posts(OWNER_DM).length, arrives ? 1 : 0);
    secret(s);
  }
  // A guest's still needs everything a guest's file needs.
  await using s = await setup(on());
  await s.ask();
  await s.set({ enabled: false });
  list(s);
  await s.until(() => s.channel().at(-1) === TEXT_FAILED, 'guest');
  // And the Owner's files need the switch for files.
  await using t = await setup(on());
  await t.ask({ author: OWNER });
  await t.set({ enabled: false });
  t.files();
  await t.status('declined');
});

test('private text: in the Owner’s DM it is an ordinary reply', async () => {
  await using s = await setup(on());
  await s.ask({ author: OWNER, guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '我有哪些檔案' });
  list(s);
  await s.until(() => s.calls.some((c) => c.url.includes(`/channels/${OWNER_DM}/messages`) && c.body?.content === LIST), 'reply');
  assert.ok(!s.calls.some((c) => c.url.endsWith('/users/@me/channels')));
  assert.equal(s.daemon.auditList({}).records.length, 1);
});

test('private text: closed DMs, refusals and unclear results only show fixed texts, and nothing is sent twice', async () => {
  const cases: Array<[string, Opts, string, number]> = [
    ['cannot open', { onOpenDm: () => json(403, {}) }, NO_DM, 0],
    ['cannot write', { onPost: (ch) => (ch === dmOf(GUEST) ? json(403, { code: 50007 }) : undefined) }, NO_DM, 1],
    ['refused', { onPost: (ch) => (ch === dmOf(GUEST) ? json(400, { code: 50035 }) : undefined) }, TEXT_FAILED, 1],
    ['unclear', { onPost: (ch) => (ch === dmOf(GUEST) ? json(502, {}) : undefined) }, TEXT_FAILED, 1],
    ['lost', { onPost: (ch) => (ch === dmOf(GUEST) ? lost() : undefined) }, TEXT_FAILED, 1],
  ];
  for (const [what, opts, text, tries] of cases) {
    await using s = await setup(on({}, opts));
    await s.ask();
    list(s);
    await s.until(() => s.channel().at(-1) === text, what);
    await pause();
    assert.equal(s.posts(dmOf(GUEST)).length, tries, what);
    secret(s);
  }
  let opens = 0;
  await using s = await setup(on({}, { onOpenDm: () => (++opens < 3 ? json(500, {}) : undefined) }));
  await s.ask();
  list(s);
  await s.until(() => s.channel().at(-1) === TOLD, 'nothing was sent before the DM was open, so it is tried again');
});

test('private text: survives a restart, but not in the middle of sending', async () => {
  {
    const first = await setup(on({}, { onOpenDm: lost }));
    await first.ask();
    await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
    list(first);
    await first.until(() => first.row()?.status === 'queued', 'stored');
    assert.equal(first.daemon.status().busy, true);
    await first.daemon.shutdown();
    await using s = await setup({ from: first, features: FEATURES });
    await s.until(() => s.channel().at(-1) === TOLD, 'sent');
    assert.equal(s.posts(dmOf(GUEST)).length, 1);
    secret(s);
  }
  const hang = later();
  const first = await setup(on({}, { onPost: async (ch) => { if (ch === dmOf(GUEST)) await hang.wait; return undefined; } }));
  await first.ask();
  await first.until(() => !!first.store.getPlaceholder(ID), 'placeholder');
  list(first);
  await first.until(() => first.posts(dmOf(GUEST)).length === 1, 'sending');
  {
    await using s = await setup({ from: first, features: FEATURES });
    await s.until(() => s.channel().at(-1) === TEXT_FAILED, 'reported');
    assert.equal(s.posts(dmOf(GUEST)).length, 0);
    secret(s);
  }
  hang.go();
  await first.daemon.shutdown();
});

test('private text: a guest’s is cleaned and checked by the protected rules, the Owner’s by those of a DM', async () => {
  const opts = on({}, { keywords: ['機密代號'], config: { privacy: { builtin_pii_block: false, blocked_placeholder_text: '已攔截。' } } });
  for (const content of ['檔案：機密 代號.pdf', '檔案：some\u200bone@example.com.pdf']) {
    await using s = await setup({ ...opts });
    await s.daemon.setConfig({ config: { relay: { url: RELAY, files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
    await s.ask();
    list(s, { content });
    await s.until(() => s.channel().at(-1) === '⚠️ 這則回覆可能含有私人資訊，已自動攔下，沒有送出。', 'blocked, without the advice to ask by DM');
    assert.equal(s.posts(dmOf(GUEST)).length, 0);
    assert.equal(s.daemon.status().counters.privacy_blocked, 1);
  }
  await using s = await setup({ ...opts });
  await s.ask({ id: newId(), author: OWNER });
  s.push({ source_message_id: s.inbox.at(-1).messageId, type: 'reply', content: '檔案：機密代號.pdf', private: true });
  await s.until(() => s.channel().at(-1) === TOLD, 'the Owner’s own DM');
  await s.ask({ id: ID2 });
  list(s, { source_message_id: ID2, content: '一\u200b\u202e.pdf\r\n二' });
  await s.until(() => s.posts(dmOf(GUEST)).length === 1, 'sent');
  assert.equal(s.posts(dmOf(GUEST))[0].content, '一.pdf\n二');
});

test('private text: memories suggested along with it are ignored, for they could hold stored names', async () => {
  for (const over of [{ guild_id: undefined, channel_id: OWNER_DM, mentions: [], content: '我有哪些檔案' }, {}]) {
    await using s = await setup(on());
    await s.ask({ author: OWNER, ...over });
    list(s, { memory_proposals: [{ content: '主人有祕密清單.pdf', scope_hint: 'owner_private' }] });
    await s.until(() => s.calls.some((c) => c.body?.content === LIST), 'sent');
    await s.until(() => !s.daemon.status().busy, 'idle');
    assert.equal(s.daemon.status().memory.pending_count, 0);
    assert.equal(s.store.listMemories().length, 0);
  }
});

test('private text: without storage, malformed, or from the friend’s Muse: sent nowhere', async () => {
  {
    await using s = await setup(on({ guest_storage: false }));
    await s.ask();
    list(s);
    await s.until(() => s.outbox.length === 0 && s.calls.some((c) => c.init.method === 'DELETE'), 'progress message removed');
    await pause();
    assert.equal(s.posts(dmOf(GUEST)).length, 0);
    secret(s);
  }
  for (const over of [{ content: '' }, { content: undefined }, { content: `祕密清單${'x'.repeat(2000)}` }, { via: 'friend' }, { private: 'yes', content: '' }]) {
    await using s = await setup(on());
    await s.ask();
    list(s, over);
    await s.until(() => s.channel().at(-1) === TEXT_FAILED, JSON.stringify(over).slice(0, 40));
    assert.equal(s.posts(dmOf(GUEST)).length, 0);
    secret(s);
  }
});

test('private text: a merged `!協作` answer keeps its label', async () => {
  const fallback = { enabled: true, collab_guests: true, friend_name: '小華' };
  await using s = await setup({ features: FEATURES, config: { relay: { url: RELAY, poll_interval_ms: 1000, fallback, files: { enabled: true, allow_guests: true, storage: true, guest_storage: true } } } });
  await s.ask({ content: `<@${BOT_ID}> !協作 整理一下` });
  list(s, { via: 'collab' });
  await s.until(() => s.channel().at(-1) === TOLD, 'told');
  assert.equal(s.posts(dmOf(GUEST))[0].content, `（和小華的 Muse 一起回答）\n${LIST}`);
});

test('switched off or no longer allowed while a request is under way: no list, no file from an area', async () => {
  const changes: Array<[string, Record<string, unknown>]> = [
    ['storage', { relay: { files: { storage: false } } }], ['guest storage', { relay: { files: { guest_storage: false } } }], ['guests', { relay: { files: { allow_guests: false } } }],
    ['friend removed', { access: { friends: { user_ids: [GUEST2] } } }],
  ];
  await Promise.all(changes.map(async ([what, config]) => {
    {
      await using s = await setup(on());
      await s.ask();
      await s.daemon.setConfig({ config });
      list(s);
      await s.until(() => s.channel().at(-1) === TEXT_FAILED, what);
      assert.equal(s.posts(dmOf(GUEST)).length, 0, what);
      secret(s);
    }
    {
      const hold = later();
      await using s = await setup(on({}, { onOpenDm: async () => { await hold.wait; return undefined; } }));
      await s.ask();
      list(s);
      await s.until(() => s.calls.some((c) => c.url.endsWith('/users/@me/channels')), 'opening the DM');
      await s.daemon.setConfig({ config });
      hold.go();
      await s.until(() => s.channel().at(-1) === TEXT_FAILED, what);
      assert.equal(s.posts(dmOf(GUEST)).length, 0, what);
    }
    await using s = await setup(on());
    await s.ask();
    s.files();
    await s.waiting();
    await s.daemon.setConfig({ config });
    s.press('send');
    await s.status('declined');
    assert.equal(s.channel().at(-1), DECLINED);
    assert.deepEqual(s.sentTo(GUEST), [], what);
  }));
  // The Owner's list stops too; the Owner's own new file does not depend on storage.
  await using s = await setup(on());
  await s.ask({ author: OWNER });
  await s.ask({ id: ID2, author: OWNER });
  await s.set({ storage: false });
  list(s);
  await s.until(() => s.channel().includes(TEXT_FAILED), 'no list');
  s.files(undefined, { source_message_id: ID2 });
  await s.status('sent', ID2);
});

test('private text: Discord asks to wait, and access ends meanwhile', async () => {
  let posts = 0;
  await using s = await setup(on({}, { onPost: (ch) => (ch === dmOf(GUEST) && ++posts === 1 ? json(429, { retry_after: 0.15 }) : undefined) }));
  await s.ask();
  list(s);
  await s.until(() => posts === 1, 'rate limited');
  await s.set({ guest_storage: false });
  await s.until(() => s.channel().at(-1) === TEXT_FAILED, 'not sent');
  assert.equal(posts, 1);
});

// ---------------------------------------------------------------- the first delivery
test('first delivery: says once per person that the file is kept and who can see it', async () => {
  const text = (s: S, user: string) => s.sentTo(user).map((f) => f.payload.content);
  let refuse = true;
  await using s = await setup(on({ guest_daily_limit: 20 }, { onForm: (ch) => (refuse && ch === dmOf(GUEST) ? json(400, {}) : undefined) }));
  await deliver(s, undefined, [['a.pdf', randomBytes(9)]], 'failed', 'send');
  refuse = false;
  await deliver(s, undefined, [['a.pdf', randomBytes(9)]], 'sent', 'send');
  await deliver(s, undefined, [['a.pdf', randomBytes(9)]], 'sent', 'send');
  await deliver(s, HUA, [['a.pdf', randomBytes(9)]], 'sent', 'send');
  await deliver(s, OWNER, [['a.pdf', randomBytes(9)]], 'sent');
  const [plain, kept] = [`共 5 天\n\n${FOOTER}`, `共 5 天\n\n${KEPT}\n${FOOTER}`];
  assert.deepEqual(text(s, GUEST), [kept, kept, plain], 'the first one never arrived');
  assert.deepEqual(text(s, GUEST2), [kept]);
  assert.deepEqual(text(s, OWNER_ID), ['共 5 天']);
  await s.set({ guest_storage: false });
  await using off = await setup(on({ guest_storage: false }));
  await deliver(off, undefined, [['a.pdf', randomBytes(9)]], 'sent', 'send');
  assert.deepEqual(text(off, GUEST), [plain]);
});

test('first delivery: the longest text still fits', async () => {
  await using s = await setup(on());
  await s.ask();
  s.files(undefined, { content: 'x'.repeat(1800) });
  await s.waiting();
  s.press('send');
  await s.status('sent');
  assert.ok(s.sentTo(GUEST)[0]!.payload.content.length <= 2000);
  assert.equal(s.channel().at(-1), DELIVERED);
});

// ---------------------------------------------------------------- status and upgrade
test('status: storage and collab are named, and asked for when only storage is on', async () => {
  const files = async (features: string[], cfg: Record<string, unknown>) => {
    await using s = await setup({ features, config: { relay: { url: RELAY, poll_interval_ms: 1000, files: cfg } } });
    await s.ready();
    return s.daemon.status().relay.files;
  };
  assert.deepEqual(await files(FEATURES, { storage: true }), { supported: true, guests: true, receive: true, storage: true, collab: true });
  assert.deepEqual(await files(['file_delivery'], { enabled: true }), { supported: true, guests: false, receive: false, storage: false, collab: false });
  await using s = await setup({ files: { enabled: false, allow_guests: false } });
  assert.deepEqual(s.daemon.status().relay.files, { supported: null, guests: null, receive: null, storage: null, collab: null });
});

test('upgrade: a v0.6.0 database, and one from an earlier build of this version, gain what is missing', () => {
  const base = `source_message_id TEXT PRIMARY KEY, author_id TEXT NOT NULL, status TEXT NOT NULL, nonce TEXT NOT NULL, content TEXT, files TEXT, file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL, placeholder_message_id TEXT, error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`;
  const extra = ', guest INTEGER NOT NULL DEFAULT 0, findings TEXT, approval_user_id TEXT, approval_channel_id TEXT, approval_message_id TEXT, approval_open INTEGER NOT NULL DEFAULT 0';
  const now = new Date(Date.now() - HOUR).toISOString();
  for (const columns of [base, base + extra]) {
    const file = path.join(tmpDir(), 'musecord.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE inbound_messages (source_message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, guild_id TEXT, author_id TEXT NOT NULL, is_dm INTEGER NOT NULL, trust_scope TEXT NOT NULL, received_at TEXT NOT NULL, placeholder_message_id TEXT);
      CREATE TABLE file_deliveries (${columns});`);
    old.prepare('INSERT INTO inbound_messages VALUES (?, ?, ?, ?, 0, ?, ?, NULL)').run('1', CHANNEL_ID, GUILD_ID, OWNER_ID, 'owner', now);
    old.prepare(`INSERT INTO file_deliveries (source_message_id, author_id, status, nonce, content, files, file_count, total_bytes, created_at, updated_at) VALUES ('1', ?, 'queued', 'n', 'x', '[]', 1, 1, ?, ?)`).run(OWNER_ID, now, now);
    if (columns !== base) old.exec(`CREATE TABLE file_fingerprints (sha256 TEXT NOT NULL, person TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (sha256, person)); INSERT INTO file_fingerprints VALUES ('ab', 'owner', '${now}')`);
    old.close();
    for (let n = 0; n < 2; n++) {
      const store = new Store(file);
      assert.deepEqual(store.listFileDeliveries(5).map((r) => [r.source_message_id, r.status, r.guest]), [['1', 'queued', false]]);
      assert.equal(store.getInbound('1')?.storage_mode, null);
      assert.deepEqual(marks({ store }), columns === base ? [] : [['ab', 'owner', 0]]);
      store.close();
    }
  }
});
