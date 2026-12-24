import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { friendHarness } from './friend-harness.ts';

test('all file switches off: every message to the Worker is the one v0.6.0 sent, field for field', async () => {
  // Recorded by running the released v0.6.0 source (c29b6be) on these very messages: the Owner, a friend and
  // someone in a public channel; text, images, other files, `!協作` and `!私密`; in DMs and in a server.
  const { config, messages, sent } = JSON.parse(fs.readFileSync(new URL('./fixtures/inbox-v0.6.0.json', import.meta.url), 'utf8'));
  await using s = await friendHarness({}, { config });
  assert.deepEqual(s.daemon.getConfig().relay.files, { enabled: false, allow_guests: false, guest_approval: true, guest_daily_limit: 3, receive: false, storage: false, guest_storage: false }, 'an old settings file');
  await s.until(() => s.daemon.status().relay.friend.collab === true, 'Worker features known');
  for (const d of messages) await s.send(d);
  assert.equal(s.inbox.length, sent.length);
  sent.forEach((expected: unknown, i: number) => assert.equal(JSON.stringify(s.inbox[i]), JSON.stringify(expected), `message ${i}: ${messages[i].content}`));
});
