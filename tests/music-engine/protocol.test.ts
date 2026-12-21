import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { RpcPeer } from '../../sidecar/music-engine/src/protocol.ts';
import { EngineError } from '../../sidecar/music-engine/src/errors.ts';

interface PeerHarness {
  peer: RpcPeer;
  input: PassThrough;
  output: PassThrough;
  raw(): string;
  lines(): Array<Record<string, any>>;
  events: Array<{ event: string; data: unknown }>;
  closes: string[];
  write(chunk: string | Buffer): void;
}

function createPeer(options: {
  onRequest?: (method: string, params: unknown) => unknown;
  maxLineChars?: number;
  requestTimeoutMs?: number;
} = {}): PeerHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    text += chunk;
  });
  const events: Array<{ event: string; data: unknown }> = [];
  const closes: string[] = [];
  const peer = new RpcPeer({
    input,
    output,
    onRequest:
      options.onRequest ??
      ((method, params) => ({ method, params: params === undefined ? null : params })),
    onEvent: (event, data) => events.push({ event, data }),
    onClose: (reason) => closes.push(reason),
    log: () => {},
    maxLineChars: options.maxLineChars,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  peer.start();
  return {
    peer,
    input,
    output,
    raw: () => text,
    lines: () =>
      text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, any>),
    events,
    closes,
    write: (chunk) => {
      input.write(chunk);
    },
  };
}

async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('NDJSON framing: split chunks, multiple lines per chunk, CRLF and blank lines', async () => {
  const h = createPeer();
  h.write('{"id":1,"method":"echo","params":"one"}\n{"id":2,"meth');
  await flush();
  assert.deepEqual(h.lines(), [{ id: 1, result: { method: 'echo', params: 'one' } }]);

  h.write('od":"echo","params":"two"}\r\n\r\n   \n');
  await flush();
  assert.deepEqual(h.lines(), [
    { id: 1, result: { method: 'echo', params: 'one' } },
    { id: 2, result: { method: 'echo', params: 'two' } },
  ]);
});

test('multi-byte UTF-8 split across chunks decodes correctly and a leading BOM is tolerated', async () => {
  const h = createPeer();
  const payload = Buffer.from(`${JSON.stringify({ id: 3, method: 'echo', params: { text: '周杰倫 晴天🎵' } })}\n`, 'utf8');
  const splitAt = payload.indexOf(Buffer.from('晴', 'utf8')) + 1; // inside the 3-byte character
  h.write(payload.subarray(0, splitAt));
  await flush();
  assert.equal(h.lines().length, 0);
  h.write(payload.subarray(splitAt));
  await flush();
  assert.deepEqual(h.lines(), [{ id: 3, result: { method: 'echo', params: { text: '周杰倫 晴天🎵' } } }]);

  h.write('\uFEFF{"id":9,"method":"echo","params":"bom"}\n');
  await flush();
  assert.equal(h.lines().at(-1)?.result.params, 'bom');
});

test('daemon events are dispatched without emitting a response', async () => {
  const h = createPeer();
  h.write('{"event":"voice.state","data":{"user_id":"u1","channel_id":"c1"}}\n');
  h.write('{"event":"voice.server","data":{"guild_id":"g1","endpoint":"x"}}\n');
  h.write('{"event":"voice.snapshot","data":[]}\n');
  h.write('{"event":"voice.snapshot"}\n');
  await flush();
  assert.deepEqual(h.events, [
    { event: 'voice.state', data: { user_id: 'u1', channel_id: 'c1' } },
    { event: 'voice.server', data: { guild_id: 'g1', endpoint: 'x' } },
    { event: 'voice.snapshot', data: [] },
    { event: 'voice.snapshot', data: undefined },
  ]);
  assert.equal(h.raw(), '');
});

test('invalid JSON yields a PARSE_ERROR response and the peer keeps working', async () => {
  const h = createPeer();
  h.write('not json at all\n{"id":1,"method":"echo","params":"ok"}\n');
  await flush();
  const lines = h.lines();
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.id, null);
  assert.equal(lines[0]!.error.code, 'PARSE_ERROR');
  assert.deepEqual(lines[1], { id: 1, result: { method: 'echo', params: 'ok' } });
  assert.ok(h.raw().split('\n').every((line) => line === '' || line.startsWith('{')));
});

test('malformed message shapes receive INVALID_REQUEST instead of crashing', async () => {
  const h = createPeer();
  h.write('[1,2]\n');
  h.write('"just a string"\n');
  h.write('42\n');
  h.write('{}\n');
  h.write('{"id":7}\n');
  h.write('{"id":8,"method":123}\n');
  h.write('{"id":9,"method":"echo","params":"still alive"}\n');
  await flush();
  const lines = h.lines();
  assert.equal(lines.length, 7);
  assert.deepEqual(
    lines.slice(0, 4).map((line) => [line.id, line.error.code]),
    [
      [null, 'INVALID_REQUEST'],
      [null, 'INVALID_REQUEST'],
      [null, 'INVALID_REQUEST'],
      [null, 'INVALID_REQUEST'],
    ],
  );
  assert.equal(lines[4]!.id, 7);
  assert.equal(lines[4]!.error.code, 'INVALID_REQUEST');
  assert.equal(lines[5]!.id, 8);
  assert.equal(lines[5]!.error.code, 'INVALID_REQUEST');
  assert.deepEqual(lines[6], { id: 9, result: { method: 'echo', params: 'still alive' } });
});

test('handler errors map to error responses; plain errors do not leak details', async () => {
  const h = createPeer({
    onRequest: (method) => {
      if (method === 'denied') throw new EngineError('FORBIDDEN', '不可點歌');
      if (method === 'asyncfail') return Promise.reject(new EngineError('VOICE_ERROR', '連線失敗'));
      if (method === 'plain') throw new Error('secret internal path C:\\Windows\\private');
      if (method === 'asyncplain') return Promise.reject(new Error('internal leakage'));
      if (method === 'undef') return undefined;
      if (method === 'null') return null;
      throw new EngineError('METHOD_NOT_FOUND', `未知的方法：${method}`);
    },
  });
  h.write('{"id":1,"method":"denied","params":{}}\n');
  h.write('{"id":2,"method":"asyncfail"}\n');
  h.write('{"id":3,"method":"plain"}\n');
  h.write('{"id":4,"method":"asyncplain"}\n');
  h.write('{"id":5,"method":"undef"}\n');
  h.write('{"id":6,"method":"null"}\n');
  h.write('{"id":7,"method":"mystery"}\n');
  await flush();
  const byId = new Map(h.lines().map((line) => [line.id, line]));
  assert.equal(byId.size, 7);
  assert.deepEqual(byId.get(1), { id: 1, error: { code: 'FORBIDDEN', message: '不可點歌' } });
  assert.deepEqual(byId.get(2), { id: 2, error: { code: 'VOICE_ERROR', message: '連線失敗' } });
  const plain = byId.get(3)!;
  assert.equal(plain.error.code, 'INTERNAL');
  assert.ok(!JSON.stringify(plain).includes('secret internal path'));
  const asyncPlain = byId.get(4)!;
  assert.equal(asyncPlain.error.code, 'INTERNAL');
  assert.ok(!JSON.stringify(asyncPlain).includes('internal leakage'));
  assert.deepEqual(byId.get(5), { id: 5, result: null });
  assert.deepEqual(byId.get(6), { id: 6, result: null });
  assert.equal(byId.get(7)!.error.code, 'METHOD_NOT_FOUND');
  assert.match(byId.get(7)!.error.message, /mystery/);
});

test('requests without an id are notifications: executed, never answered, failures ignored', async () => {
  const calls: string[] = [];
  const h = createPeer({
    onRequest: (method) => {
      calls.push(method);
      if (method === 'boom') throw new Error('nope');
      return { ok: true };
    },
  });
  h.write('{"method":"note","params":{"n":1}}\n');
  h.write('{"method":"boom"}\n');
  h.write('{"id":1,"method":"echo"}\n');
  await flush();
  assert.deepEqual(calls, ['note', 'boom', 'echo']);
  assert.deepEqual(h.lines(), [{ id: 1, result: { ok: true } }]);
});

test('engine -> daemon requests use engine:<n> ids and resolve matched responses', async () => {
  const h = createPeer();
  const params = { guild_id: 'g1', channel_id: 'c1', self_mute: false, self_deaf: true };
  const first = h.peer.request('gateway.voice_state', params, 500);
  await flush();
  assert.deepEqual(h.lines(), [{ id: 'engine:1', method: 'gateway.voice_state', params }]);
  h.write('{"id":"engine:1","result":{"ok":true}}\n');
  assert.deepEqual(await first, { ok: true });

  const second = h.peer.request('gateway.voice_state', { ...params, channel_id: null }, 500);
  await flush();
  assert.equal(h.lines()[1]!.id, 'engine:2');
  h.write('{"id":"engine:2","error":{"code":"GATEWAY_DOWN","message":"Gateway 未連線"}}\n');
  await assert.rejects(
    () => second,
    (err: unknown) => err instanceof EngineError && err.code === 'GATEWAY_DOWN' && err.message === 'Gateway 未連線',
  );

  // Unknown response ids are ignored; daemon requests and engine requests share the stream safely.
  h.write('{"id":"engine:999","result":true}\n');
  h.write('{"id":50,"method":"configure","params":{"x":1}}\n');
  const third = h.peer.request('gateway.voice_state', null, 500);
  await flush();
  const lines = h.lines();
  assert.ok(lines.some((line) => line.id === 50 && line.result.method === 'configure'));
  const thirdLine = lines.find((line) => line.id === 'engine:3');
  assert.ok(thirdLine);
  assert.equal(thirdLine!.params, null);
  h.write('{"id":"engine:3","result":true}\n');
  assert.equal(await third, true);
});

test('engine -> daemon requests time out and reject with TIMEOUT', async () => {
  const h = createPeer();
  const started = Date.now();
  await assert.rejects(
    () => h.peer.request('gateway.voice_state', {}, 25),
    (err: unknown) => err instanceof EngineError && err.code === 'TIMEOUT',
  );
  assert.ok(Date.now() - started < 2000);
  // A late response for the expired id is ignored.
  h.write('{"id":"engine:1","result":true}\n');
  await flush();
  assert.equal(h.raw(), '{"id":"engine:1","method":"gateway.voice_state","params":{}}\n');
});

test('stdin end rejects pending requests and fires onClose exactly once', async () => {
  const h = createPeer();
  const pending = h.peer.request('gateway.voice_state', {}, 5000);
  const rejected = assert.rejects(
    pending,
    (err: unknown) => err instanceof EngineError && err.code === 'CHANNEL_CLOSED',
  );
  assert.equal(h.peer.writable, true);
  h.input.end();
  h.input.destroy();
  await flush();
  await rejected;
  assert.deepEqual(h.closes, ['input_end']);
  assert.equal(h.peer.writable, false);
  await assert.rejects(
    () => h.peer.request('x'),
    (err: unknown) => err instanceof EngineError && err.code === 'CHANNEL_CLOSED',
  );
  const before = h.raw();
  assert.equal(h.peer.notify('music.state', { status: 'idle' }), false);
  h.write('{"id":1,"method":"echo"}\n');
  await flush();
  assert.equal(h.raw(), before);
});

test('stdout error (EPIPE) closes the peer without throwing', async () => {
  const h = createPeer();
  const pending = h.peer.request('gateway.voice_state', {}, 5000);
  const rejected = assert.rejects(
    pending,
    (err: unknown) => err instanceof EngineError && err.code === 'CHANNEL_CLOSED',
  );
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  h.output.emit('error', epipe);
  await flush();
  await rejected;
  assert.deepEqual(h.closes, ['output_error']);
  assert.equal(h.peer.writable, false);
  assert.equal(h.peer.notify('music.state', null), false);
});

test('line-size guard rejects overlong messages and recovers at the next newline', async () => {
  const h = createPeer({ maxLineChars: 64 });
  h.write(`${'x'.repeat(80)}\n{"id":1,"method":"echo","params":"ok"}\n`);
  await flush();
  let lines = h.lines();
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.id, null);
  assert.equal(lines[0]!.error.code, 'PARSE_ERROR');
  assert.equal(lines[1]!.result.params, 'ok');

  // Oversized partial line with no newline yet: rejected once, then skipped through its newline.
  h.write('y'.repeat(100));
  await flush();
  h.write('still-the-oversized-line\n{"id":2,"method":"echo","params":"after"}\n');
  await flush();
  lines = h.lines();
  assert.equal(lines.length, 4);
  assert.equal(lines[2]!.error.code, 'PARSE_ERROR');
  assert.equal(lines[3]!.result.params, 'after');
});

test('close() stops the peer locally without firing onClose', async () => {
  const h = createPeer();
  const pending = h.peer.request('gateway.voice_state', {}, 5000);
  const rejected = assert.rejects(
    pending,
    (err: unknown) => err instanceof EngineError && err.code === 'CHANNEL_CLOSED',
  );
  h.peer.close();
  await rejected;
  assert.deepEqual(h.closes, []);
  assert.equal(h.peer.writable, false);
  h.write('{"id":1,"method":"echo"}\n');
  await flush();
  assert.equal(h.raw(), '{"id":"engine:1","method":"gateway.voice_state","params":{}}\n');
});

test('onRequest exceptions from onEvent listeners do not crash the peer', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on('data', (chunk) => {
    lines.push(chunk.toString('utf8'));
  });
  const closes: string[] = [];
  const peer = new RpcPeer({
    input,
    output,
    onRequest: () => null,
    onEvent: () => {
      throw new Error('listener failed');
    },
    onClose: (reason) => closes.push(reason),
    log: () => {},
  });
  peer.start();
  input.write('{"event":"voice.state","data":{}}\n{"id":1,"method":"echo"}\n');
  await flush();
  assert.equal(closes.length, 0);
  const parsed = lines.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { id: number; result: unknown });
  assert.deepEqual(parsed, [{ id: 1, result: null }]);
});
