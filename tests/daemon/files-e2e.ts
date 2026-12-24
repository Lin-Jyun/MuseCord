// Shared by the end-to-end tests about files: Muse played over HTTP, and what Discord received.
import assert from 'node:assert/strict';
import { DM_CHANNEL, type friendHarness } from './friend-harness.ts';
import { CHANNEL_ID, OWNER_ID } from './helpers.ts';

export type Harness = Awaited<ReturnType<typeof friendHarness>>;
/** The message most tests are about. */
export const ID = '776000000000000001';
export const WAITING = '📬 檔案做好了，等 Bot 的主人確認後私訊給你。';
export const DELIVERED = '📬 檔案已私訊給你。';
export const DECLINED = '這份檔案沒有送出。';
export const BLOCKED = '⚠️ 這份檔案可能含有私人資訊，已自動攔下，沒有送出。';
export const FOOTER = '（這裡的訊息我看不到，要修改請回頻道 @我）';
/** Everything a server channel may show about files. */
export const FIXED = /^(⏳ 已收到訊息，正在排隊送往 Muse…|📡 已送達中繼，等待 Muse 領取…（\d+ 秒）|🧠 Muse（Muse）已領取訊息，準備思考中…（\d+ 秒）|📄 Muse（Muse）正在製作檔案…（\d+ 秒）|🔎 檔案做好了，正在檢查…（\d+ 秒）|📤 正在私訊檔案…（\d+ 秒）|📬 檔案已私訊給你。|📬 檔案做好了，等 Bot 的主人確認後私訊給你。|這份檔案沒有送出。|⚠️ 這份檔案可能含有私人資訊，已自動攔下，沒有送出。)$/u;

export const post = async (s: Harness, path: string, body: unknown) => {
  const r = await s.muse('POST', path, JSON.stringify(body));
  return { status: r.status, body: (await r.json()) as any };
};
export const claim = async (s: Harness, max = 1) => (await post(s, '/muse/claim', { max, lease_seconds: 300 })).body.messages as any[];
export const upload = async (s: Harness, name: string, data: Uint8Array, id = ID) => {
  const r = await s.muse('POST', `/muse/files?id=${id}&name=${encodeURIComponent(name)}`, data);
  return { status: r.status, body: (await r.json()) as any };
};
/** Muse makes these files and answers with them. */
export const make = async (s: Harness, files: Array<[string, Uint8Array]>, id = ID, content = '做好了，祝旅途愉快') => {
  assert.equal((await post(s, '/muse/progress', { source_message_id: id, stage: 'making_file' })).status, 200);
  const ids: string[] = [];
  for (const [name, data] of files) {
    const r = await upload(s, name, data, id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    ids.push(r.body.file_id);
  }
  const r = await post(s, '/muse/reply', { source_message_id: id, content, files: ids });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  s.kick();
};
export const row = (s: Harness, id = ID) => s.store.getFileDelivery(id);
export const settled = async (s: Harness, status: string, id = ID) => {
  await s.until(() => row(s, id)?.status === status && !s.daemon.status().busy, `delivery ${id} ${status}`);
};
export const waiting = (s: Harness, id = ID) => s.until(() => !!row(s, id)?.approval_message_id && row(s, id)!.status === 'awaiting_approval' && !s.daemon.status().busy, `approval of ${id}`);
let press = 0;
export const button = (s: Harness, action: 'send' | 'drop', id = ID, user = OWNER_ID) => s.dispatch('INTERACTION_CREATE', {
  id: String(990000000000000000n + BigInt(press++)), token: 'tok_en-1', type: 3, channel_id: DM_CHANNEL,
  data: { component_type: 2, custom_id: `file:${action}:${id}` }, user: { id: user }, message: { id: row(s, id)!.approval_message_id },
});
/** File messages Discord received, by channel. */
export const received = async (s: Harness, channel: string) => (await Promise.all(s.calls.filter((c) => c.init.body instanceof FormData).map(async (c) => {
  const form = c.init.body as FormData;
  const files: Array<[string, Buffer]> = [];
  for (let n = 0; form.has(`files[${n}]`); n++) {
    const f = form.get(`files[${n}]`) as File;
    files.push([f.name, Buffer.from(await f.arrayBuffer())]);
  }
  return { channel: /channels\/(\d+)\//.exec(c.url)![1], payload: JSON.parse(String(form.get('payload_json'))), files };
}))).filter((m) => m.channel === channel);
export const findings = (m: { payload: any }) => String(m.payload.content).split('檢查結果：')[1]!.trim();
export const channelTexts = (s: Harness) => s.calls.filter((c) => c.url.includes(`/channels/${CHANNEL_ID}/messages`) && c.body?.content).map((c) => String(c.body.content));
export const onlyFixed = (s: Harness, last: string) => {
  assert.equal(channelTexts(s).at(-1), last);
  for (const t of channelTexts(s)) assert.match(t, FIXED);
};
export const relayEmpty = (s: Harness, id = ID) => {
  assert.equal(s.hub.daemonFilesDone({ source_message_id: id }).deleted, 0, 'the relay has deleted the files');
  assert.deepEqual(s.hub.daemonOutbox(20).items, []);
};
export const same = (got: Array<[string, Buffer]>, sent: Array<[string, Uint8Array]>) => {
  assert.deepEqual(got.map(([n]) => n), sent.map(([n]) => n));
  got.forEach(([n, data], i) => assert.ok(data.equals(sent[i]![1]), `${n} byte for byte`));
};
