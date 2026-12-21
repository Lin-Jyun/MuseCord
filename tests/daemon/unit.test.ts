import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateMessage } from '../../sidecar/daemon/src/filter.ts';
import { splitMessage } from '../../sidecar/daemon/src/chunk.ts';
import { FileLogger, redact, registerSecret } from '../../sidecar/daemon/src/logger.ts';
import { ConfigStore, DEFAULT_CONFIG, mergeConfig, validateEndpoint } from '../../sidecar/daemon/src/config.ts';
import { BOT_ID, CHANNEL_ID, FAKE_API_TOKEN, FAKE_BOT_TOKEN, GUILD_ID, OTHER_GUILD_ID, OWNER_ID, STRANGER_ID, message, scanDir, tmpDir } from './helpers.ts';

const ctx = { botUserId: BOT_ID, allowedGuildId: GUILD_ID, trustedSenderIds: new Set([OWNER_ID]) };

// ---------------------------------------------------------------- filter (Single-Guild + Trusted Sender)
test('filter: trusted sender @mention in target guild is accepted, mention stripped', () => {
  const d = evaluateMessage(message({ content: `<@${BOT_ID}>  幫我查天氣` }), ctx);
  assert.equal(d.accept, true);
  if (d.accept) {
    assert.equal(d.content, '幫我查天氣');
    assert.equal(d.isDM, false);
    assert.equal(d.trustScope, 'owner');
  }
});

test('filter: nickname mention form <@!id> is stripped too', () => {
  const d = evaluateMessage(message({ content: `<@!${BOT_ID}> hi` }), ctx);
  assert.ok(d.accept && d.content === 'hi');
});

test('filter: trusted DM is accepted without mention', () => {
  const d = evaluateMessage(message({ guild_id: undefined, content: '私訊內容', mentions: [] }), ctx);
  assert.ok(d.accept && d.isDM);
});

test('filter: drop rules (default deny)', () => {
  const cases: Array<[string, Record<string, any>]> = [
    ['untrusted_sender', { author: { id: STRANGER_ID } }],
    ['untrusted_sender', { guild_id: undefined, author: { id: STRANGER_ID }, mentions: [] }],
    ['self', { author: { id: BOT_ID } }],
    ['bot', { author: { id: '900000000000000009', bot: true } }],
    ['webhook', { webhook_id: '1' }],
    ['not_mentioned', { content: '沒有提及', mentions: [] }],
    ['guild_not_allowed', { guild_id: OTHER_GUILD_ID }],
    ['no_content', { content: `<@${BOT_ID}>` }],
    ['unsupported_type', { type: 7 }],
  ];
  for (const [reason, over] of cases) {
    const d = evaluateMessage(message(over), ctx);
    assert.deepEqual(d, { accept: false, reason }, `expected ${reason}`);
  }
});

test('filter: unconfigured context drops everything', () => {
  assert.deepEqual(evaluateMessage(message(), { ...ctx, trustedSenderIds: new Set() }), { accept: false, reason: 'not_configured' });
  assert.deepEqual(evaluateMessage(message(), { ...ctx, allowedGuildId: null }), { accept: false, reason: 'not_configured' });
});

// ---------------------------------------------------------------- chunking
test('chunk: short text is one chunk; blank is none', () => {
  assert.deepEqual(splitMessage('hello'), ['hello']);
  assert.deepEqual(splitMessage('   \n '), []);
});

test('chunk: >2000 chars split on paragraph boundaries, order preserved, all ≤ 2000', () => {
  const paras = Array.from({ length: 6 }, (_, i) => `第${i}段 ` + 'x'.repeat(700));
  const chunks = splitMessage(paras.join('\n\n'));
  assert.ok(chunks.length >= 3);
  for (const c of chunks) assert.ok(c.length <= 2000);
  assert.equal(chunks.join('\n\n'), paras.join('\n\n'));
});

test('chunk: hard cut never splits a surrogate pair', () => {
  const s = 'a' + '😀'.repeat(1500); // 3001 UTF-16 units, no spaces
  const chunks = splitMessage(s);
  for (const c of chunks) {
    assert.ok(c.length <= 2000);
    assert.doesNotMatch(c, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  }
  assert.equal(chunks.join(''), s);
});

// ---------------------------------------------------------------- logger redaction
test('logger: redacts discord tokens, bearer, api keys, hex tokens, registered secrets', () => {
  registerSecret('my-custom-secret-value');
  const line = redact(
    `token=${FAKE_BOT_TOKEN} Authorization: Bearer ${FAKE_API_TOKEN} key sk-abcdefghijklmnopqrstu hex ${FAKE_API_TOKEN} my-custom-secret-value {"api_key":"zzz"}`,
  );
  assert.ok(!line.includes(FAKE_BOT_TOKEN));
  assert.ok(!line.includes(FAKE_API_TOKEN));
  assert.ok(!line.includes('sk-abcdefghijklmnopqrstu'));
  assert.ok(!line.includes('my-custom-secret-value'));
  assert.ok(!line.includes('zzz'));
});

test('logger: rotates at max size, keeps at most maxFiles, file contents redacted', () => {
  const dir = tmpDir();
  const log = new FileLogger({ dir, maxBytes: 2000, maxFiles: 5 });
  for (let i = 0; i < 200; i++) log.info(`line ${i} Bot ${FAKE_BOT_TOKEN}`);
  const files = fs.readdirSync(dir).sort();
  assert.ok(files.length <= 5, `files=${files}`);
  assert.ok(files.includes('daemon.log.1'));
  for (const f of files) assert.ok(fs.statSync(path.join(dir, f)).size <= 2000);
  assert.ok(!scanDir(dir).includes(FAKE_BOT_TOKEN));
});

// ---------------------------------------------------------------- config
test('config: defaults are mock + empty trust lists', () => {
  assert.equal(DEFAULT_CONFIG.muse.kind, 'mock');
  assert.deepEqual(DEFAULT_CONFIG.trusted_sender_ids, []);
});

test('config: validation rejects bad snowflakes, ports, endpoints', () => {
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { allowed_guild_id: 'abc' }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { trusted_sender_ids: ['12'] }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { api: { port: 80 } }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { muse: { kind: 'http_api', endpoint: null } }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { muse: { timeout_ms: 10 } }));
  const ok = mergeConfig(DEFAULT_CONFIG, { allowed_guild_id: GUILD_ID, muse: { kind: 'http_api', endpoint: 'https://muse.example.com/v1/chat' } });
  assert.equal(ok.muse.timeout_ms, 30000, 'nested merge keeps other muse defaults');
});

test('config: SSRF guard — only https or local http', () => {
  assert.ok(validateEndpoint('https://api.example.com/x'));
  assert.ok(validateEndpoint('http://127.0.0.1:8080/x'));
  assert.ok(validateEndpoint('http://localhost:3000'));
  for (const bad of ['http://example.com', 'http://192.168.1.10/x', 'file:///c:/x', 'ftp://x', 'https://u:p@x.com', 'not a url']) {
    assert.throws(() => validateEndpoint(bad), bad);
  }
});

test('config: store persists atomically and survives a corrupt file', () => {
  const dir = tmpDir();
  const s = new ConfigStore(dir);
  s.set({ allowed_guild_id: GUILD_ID, trusted_sender_ids: [OWNER_ID] });
  assert.equal(new ConfigStore(dir).get().allowed_guild_id, GUILD_ID);
  fs.writeFileSync(path.join(dir, 'config.json'), '{broken');
  assert.equal(new ConfigStore(dir).get().allowed_guild_id, null);
  assert.ok(fs.existsSync(path.join(dir, 'config.json.invalid')));
  void CHANNEL_ID;
});

test('regression #6: config.set never persists unknown/secret keys; non-object api/muse rejected', () => {
  const dir = tmpDir();
  const st = new ConfigStore(dir);
  st.set({ discord_bot_token: FAKE_BOT_TOKEN, allowed_guild_id: GUILD_ID, muse: { api_key: 'sk-should-not-persist-123456', timeout_ms: 5000 } });
  const raw = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  assert.ok(!raw.includes(FAKE_BOT_TOKEN));
  assert.ok(!raw.includes('sk-should-not-persist'));
  assert.equal(st.get().muse.timeout_ms, 5000);
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { api: 'bad' }));
  assert.throws(() => mergeConfig(DEFAULT_CONFIG, { muse: ['x'] }));
});
