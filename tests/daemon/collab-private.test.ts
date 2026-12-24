import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFriendCommand } from '../../sidecar/daemon/src/friend-commands.ts';
import { friendHarness } from './friend-harness.ts';
import { BOT_ID, CHANNEL_ID, message, STRANGER_ID } from './helpers.ts';

const ID = '775000000000000001';
const ON = { enabled: true, friend_name: '小明' };
const say = (text: string, over: Record<string, unknown> = {}) => message({ id: ID, content: `<@${BOT_ID}> ${text}`, ...over });

test('commands: zh-TW / zh-CN / English, full-width !, with or without a space', () => {
  assert.deepEqual(parseFriendCommand('!協作 怎麼備份'), { kind: 'collab', text: '怎麼備份' });
  assert.deepEqual(parseFriendCommand('！协作怎麼備份\n第二行'), { kind: 'collab', text: '怎麼備份\n第二行' });
  assert.deepEqual(parseFriendCommand('!collab how'), { kind: 'collab', text: 'how' });
  assert.deepEqual(parseFriendCommand('!私密 這個別轉'), { kind: 'private', text: '這個別轉' });
  assert.deepEqual(parseFriendCommand('！私密'), { kind: 'private', text: '' });
  assert.deepEqual(parseFriendCommand('!private x'), { kind: 'private', text: 'x' });
  for (const t of ['協作 x', '!collaborate x', '!privateer', '請用 !協作 看看', '!play x']) assert.equal(parseFriendCommand(t), null, t);
});

test('!私密: reaches the Owner’s Muse without the prefix and is never handed over', async () => {
  await using s = await friendHarness(ON);
  await s.send(say('!私密 我的行程'));
  assert.equal(s.inbox[0].content, '我的行程');
  assert.equal(s.inbox[0].fallback, undefined);
  assert.equal(s.inbox[0].collab, undefined);
  s.tick(9 * 60_000);
  assert.equal(s.hub.friendClaim({ max: 5 }).messages.length, 0);
});

test('!私密 still works when the friend’s Muse is off; empty text gets a hint', async () => {
  await using s = await friendHarness({ ...ON, enabled: false });
  await s.send(say('!私密 我的行程'));
  assert.equal(s.inbox[0].content, '我的行程');
  await s.say(say('!私密', { id: '775000000000000002' }));
  await s.until(() => s.said().some((c) => c.includes('!私密 <')), 'usage hint');
  assert.equal(s.inbox.length, 1);
});

test('!協作 e2e: ask the friend, merge, post once with both named; tool calls from a merged reply are ignored', async () => {
  await using s = await friendHarness(ON, { placeholder: true });
  s.hub.friendWake();
  await s.send(say('!協作 怎麼備份'));
  assert.equal(s.inbox[0].content, '怎麼備份');
  assert.deepEqual(s.inbox[0].collab, { wait_seconds: 180, daily_limit: 20 });
  assert.equal(s.inbox[0].fallback, undefined);
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('正在請教小明的 Muse')), 'consulting shown');
  s.hub.friendClaim({});
  s.hub.friendReply({ source_message_id: ID, content: '3-2-1' });
  let ran = 0;
  (s.daemon as any).executeMusicTools = async () => { ran++; return { details: [], notices: [] }; };
  s.hub.museClaim({});
  s.hub.museReply({ source_message_id: ID, content: '備份三份', tool_calls: [{ name: 'music.stop', args: {} }], memory_proposals: [{ content: '記住我' }] });
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('備份三份')), 'merged answer');
  assert.deepEqual(s.said().filter((c) => c.includes('備份三份')), ['（和小明的 Muse 一起回答）\n備份三份']);
  assert.equal(ran, 0);
  assert.equal(s.daemon.status().memory.pending_count, 0);
});

test('!協作: friend offline → the Owner’s Muse answers alone and says so', async () => {
  await using s = await friendHarness(ON);
  await s.send(say('!協作 怎麼備份'));
  s.hub.museClaim({});
  s.hub.museReply({ source_message_id: ID, content: '自己答' });
  s.kick();
  await s.until(() => s.said().some((c) => c.includes('自己答')), 'solo answer');
  assert.deepEqual(s.said().slice(-1), ['（小明的 Muse 沒有回應，以下是單獨回答）\n自己答']);
});

test('!協作: an explicit command also works in a DM; usage and setup problems are explained, nothing is sent', async () => {
  {
    await using s = await friendHarness(ON);
    await s.send(message({ id: ID, guild_id: undefined, mentions: [], content: '!協作 私訊問題' }));
    assert.ok(s.inbox[0].collab);
  }
  const refused = async (fallback: Record<string, unknown>, text: string, hint: RegExp, opts = {}, over = {}) => {
    await using s = await friendHarness(fallback, opts);
    if ((opts as any).oldWorker) await s.until(() => s.daemon.status().relay.friend.supported === false, 'old Worker');
    await s.say(say(text, over));
    await s.until(() => s.said().some((c) => hint.test(c)), String(hint));
    assert.equal(s.inbox.length, 0);
  };
  await refused(ON, '!協作', /!協作 </);
  await refused({ ...ON, enabled: false }, '!協作 x', /尚未啟用/);
  await refused(ON, '!協作 x', /重新部署/, { oldWorker: true });
  await refused(ON, '!協作 x', /只支援文字/, {}, {
    attachments: [{ id: '910000000000000001', filename: 'a.png', content_type: 'image/png', size: 1000, width: 8, height: 8, url: 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=a&is=b&hm=c' }],
  });
});

const PUBLIC = { config: { access: { public_channels: { enabled: true, channel_ids: [CHANNEL_ID] }, user_cooldown_seconds: 0, channel_cooldown_seconds: 0 } } };
const guest = { author: { id: STRANGER_ID, username: 'x' } };

test('guests: !協作 is closed by default and says so, without using anyone’s quota', async () => {
  await using s = await friendHarness(ON, PUBLIC);
  await s.say(say('!協作 x', guest));
  await s.until(() => s.said().some((c) => /只開放給/.test(c)), 'closed');
  assert.equal(s.inbox.length, 0);
});

test('guests: once opened, !協作 works end to end but may use only half of the daily limit; plain messages still stay home', async () => {
  await using s = await friendHarness({ ...ON, collab_guests: true, daily_limit: 5 }, PUBLIC);
  s.hub.friendWake();
  await s.send(say('!協作 怎麼備份', guest));
  assert.deepEqual(s.inbox[0].collab, { wait_seconds: 180, daily_limit: 2 });
  assert.equal(s.inbox[0].trustScope, 'public');
  s.hub.friendClaim({});
  s.hub.friendReply({ source_message_id: ID, content: '3-2-1' });
  s.hub.museClaim({});
  s.hub.museReply({ source_message_id: ID, content: '備份三份' });
  s.kick();
  await s.until(() => s.said().includes('（和小明的 Muse 一起回答）\n備份三份'), 'merged');
  await s.send(say('一般問題', { ...guest, id: '775000000000000003' }));
  assert.equal(s.inbox[1].fallback, undefined);
  assert.equal(s.inbox[1].collab, undefined);
  await s.send(say('!協作 主人的問題', { id: '775000000000000004' }));
  assert.equal(s.inbox[2].collab.daily_limit, 5, 'the Owner keeps the full limit');
});

test('guests: !私密 is the Owner’s; from others, and !協作 while the feature is off, it is ordinary text', async () => {
  {
    await using s = await friendHarness(ON, PUBLIC);
    await s.send(say('!私密 x', guest));
    assert.equal(s.inbox[0].content, '!私密 x');
  }
  await using s = await friendHarness({ ...ON, enabled: false }, PUBLIC);
  await s.send(say('!協作 x', guest));
  assert.equal(s.inbox[0].content, '!協作 x');
});
