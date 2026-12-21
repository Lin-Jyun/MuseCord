import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceAdapterBridge } from '../../sidecar/music-engine/src/adapter.ts';
import type { GatewayVoiceStateParams } from '../../sidecar/music-engine/src/types.ts';

interface RecordedMethods {
  states: unknown[];
  servers: unknown[];
  onVoiceStateUpdate(data: unknown): void;
  onVoiceServerUpdate(data: unknown): void;
  destroy(): void;
}

function setup() {
  const sent: GatewayVoiceStateParams[] = [];
  const logs: string[] = [];
  let canSend = true;
  let respond: (params: GatewayVoiceStateParams) => Promise<boolean> = async () => true;
  const bridge = new VoiceAdapterBridge({
    sendVoiceState: (params) => {
      sent.push(params);
      return respond(params);
    },
    canSend: () => canSend,
    log: (_level, message) => {
      logs.push(message);
    },
  });
  return {
    bridge,
    sent,
    logs,
    setCanSend: (value: boolean) => {
      canSend = value;
    },
    setRespond: (fn: (params: GatewayVoiceStateParams) => Promise<boolean>) => {
      respond = fn;
    },
  };
}

function fakeMethods(): RecordedMethods {
  const methods: RecordedMethods = {
    states: [],
    servers: [],
    onVoiceStateUpdate(data: unknown) {
      methods.states.push(data);
    },
    onVoiceServerUpdate(data: unknown) {
      methods.servers.push(data);
    },
    destroy() {},
  };
  return methods;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('sendPayload forwards only Gateway op 4 as gateway.voice_state params', async () => {
  const { bridge, sent } = setup();
  const creator = bridge.createAdapter('guild-1');
  const impl = creator(fakeMethods() as never);
  assert.equal(bridge.activeGuildId, 'guild-1');
  assert.equal(bridge.hasAdapter, true);

  const ok = impl.sendPayload({
    op: 4,
    d: { guild_id: 'guild-1', channel_id: 'chan-1', self_mute: false, self_deaf: true },
  });
  assert.equal(ok, true);
  assert.equal(impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: null, self_mute: true, self_deaf: false } }), true);
  assert.equal(impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: 'chan-2' } }), true);
  await flush();
  assert.deepEqual(sent, [
    { guild_id: 'guild-1', channel_id: 'chan-1', self_mute: false, self_deaf: true },
    { guild_id: 'guild-1', channel_id: null, self_mute: true, self_deaf: false },
    { guild_id: 'guild-1', channel_id: 'chan-2', self_mute: false, self_deaf: false },
  ]);

  // Anything that is not op 4 (or has no usable guild id) is refused without sending.
  const before = sent.length;
  assert.equal(impl.sendPayload({ op: 2, d: { guild_id: 'guild-1' } }), false);
  assert.equal(impl.sendPayload({ op: 4, d: null }), false);
  assert.equal(impl.sendPayload({ op: 4, d: { guild_id: '' } }), false);
  assert.equal(impl.sendPayload({ op: 4, d: { channel_id: 'x' } }), false);
  assert.equal(impl.sendPayload(null), false);
  assert.equal(impl.sendPayload('op4'), false);
  assert.equal(sent.length, before);
});

test('sendPayload returns false when the NDJSON transport is not writable', async () => {
  const { bridge, sent, setCanSend } = setup();
  const impl = bridge.createAdapter('guild-1')(fakeMethods() as never);
  setCanSend(false);
  assert.equal(impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: 'c', self_mute: false, self_deaf: true } }), false);
  await flush();
  assert.equal(sent.length, 0);
});

test('daemon rejection or transport error surfaces through onSendFailure', async () => {
  const { bridge, setRespond } = setup();
  const failures: Array<{ guildId: string; reason: string }> = [];
  bridge.onSendFailure((failure) => failures.push(failure));
  const impl = bridge.createAdapter('guild-1')(fakeMethods() as never);

  setRespond(async () => true);
  impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: 'c', self_mute: false, self_deaf: true } });
  await flush();
  assert.equal(failures.length, 0);

  setRespond(async () => false);
  impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: 'c', self_mute: false, self_deaf: true } });
  await flush();
  assert.deepEqual(failures.at(-1), { guildId: 'guild-1', reason: 'gateway_rejected' });

  setRespond(async () => {
    throw new Error('channel closed');
  });
  impl.sendPayload({ op: 4, d: { guild_id: 'guild-1', channel_id: null, self_mute: false, self_deaf: true } });
  await flush();
  assert.deepEqual(failures.at(-1), { guildId: 'guild-1', reason: 'gateway_unavailable' });
  assert.equal(failures.length, 2);
});

test('feedVoiceState forwards only the bot own state for the active guild', () => {
  const { bridge } = setup();
  const methods = fakeMethods();
  bridge.setBotUserId('bot-1');
  // No adapter installed yet.
  assert.equal(bridge.feedVoiceState({ guild_id: 'guild-1', user_id: 'bot-1', channel_id: 'chan-1' }), false);

  bridge.createAdapter('guild-1')(methods as never);
  assert.equal(bridge.feedVoiceState({ guild_id: 'guild-1', user_id: 'someone-else', channel_id: 'chan-1' }), false);
  assert.equal(bridge.feedVoiceState({ guild_id: 'guild-2', user_id: 'bot-1', channel_id: 'chan-1' }), false);
  const own = { guild_id: 'guild-1', user_id: 'bot-1', channel_id: 'chan-1', session_id: 'sess-1', self_deaf: true, self_mute: false };
  assert.equal(bridge.feedVoiceState(own), true);
  assert.equal(methods.states.length, 1);
  assert.equal(methods.states[0], own);
  assert.equal(bridge.feedVoiceState(null), false);
  assert.equal(bridge.feedVoiceState('garbage'), false);

  // Without bot_user_id nothing is forwarded.
  bridge.setBotUserId(null);
  assert.equal(bridge.feedVoiceState(own), false);
  assert.equal(methods.states.length, 1);
});

test('feedVoiceServer forwards only updates for the active guild and never logs payloads', () => {
  const { bridge, logs } = setup();
  const methods = fakeMethods();
  bridge.createAdapter('guild-1')(methods as never);
  const server = { guild_id: 'guild-1', token: 'VOICE.SECRET.TOKEN', endpoint: 'c-ams.discord.media:443' };
  assert.equal(bridge.feedVoiceServer({ ...server, guild_id: 'guild-2' }), false);
  assert.equal(bridge.feedVoiceServer({ guild_id: 'guild-1', endpoint: 'x' }), true);
  assert.equal(bridge.feedVoiceServer(server), true);
  assert.equal(bridge.feedVoiceServer({ guild_id: 'guild-1', endpoint: null }), true);
  assert.equal(bridge.feedVoiceServer({ guild_id: 'guild-1' }), false); // endpoint missing
  assert.equal(bridge.feedVoiceServer({ guild_id: 'guild-1', endpoint: 42 }), false);
  assert.equal(methods.servers.length, 3);
  assert.equal(methods.servers[1], server);
  assert.ok(logs.every((line) => !line.includes('VOICE.SECRET.TOKEN')));
});

test('a new adapter replaces the previous slot; old destroy does not clear the new slot', () => {
  const { bridge } = setup();
  const oldMethods = fakeMethods();
  const newMethods = fakeMethods();
  const oldImpl = bridge.createAdapter('guild-1')(oldMethods as never);
  const newImpl = bridge.createAdapter('guild-2')(newMethods as never);
  assert.equal(bridge.activeGuildId, 'guild-2');
  oldImpl.destroy();
  assert.equal(bridge.hasAdapter, true);
  assert.equal(bridge.activeGuildId, 'guild-2');
  assert.equal(bridge.feedVoiceState({ guild_id: 'guild-1', user_id: 'bot-1' }), false);
  newImpl.destroy();
  assert.equal(bridge.hasAdapter, false);
  assert.equal(bridge.feedVoiceServer({ guild_id: 'guild-2', endpoint: 'x' }), false);
  const clearedMethods = fakeMethods();
  bridge.createAdapter('guild-2')(clearedMethods as never);
  bridge.clear();
  assert.equal(bridge.hasAdapter, false);
});
