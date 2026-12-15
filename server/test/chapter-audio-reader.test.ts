import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { serveChapterAudio } from '../src/tts/chapter-audio-reader.ts';
import { indexWav, virtualWav } from '../src/tts/virtual-wav.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const HEADER_BYTES = 44;
const CHUNK_BYTES = 64 * 1024;
const MAX_TEST_MS = 5000;

type AudioAddress = { hostname: string; port: number };
type ReadCall = [index: number, start: number, end: number];

function fixture() {
  const first = buildSineWav({ sampleRate: 24_000, durationMs: 3000, frequencyHz: 440 });
  const second = buildSineWav({ sampleRate: 24_000, durationMs: 1, frequencyHz: 660 });
  const withJunk = Buffer.concat([
    first.subarray(0, 36), Buffer.from('JUNK\x04\x00\x00\x00test'), first.subarray(36),
  ]);
  withJunk.writeUInt32LE(withJunk.length - 8, 4);
  const sources = [withJunk, second];
  const wav = virtualWav(sources.map(indexWav));
  const expected = Buffer.concat([first, second.subarray(HEADER_BYTES)]);
  expected.writeUInt32LE(expected.length - 8, 4);
  expected.writeUInt32LE(expected.length - HEADER_BYTES, 40);
  const calls: ReadCall[] = [];
  const read = async (...[index, start, end]: ReadCall) => {
    calls.push([index, start, end]);
    return sources[index]!.subarray(start, end);
  };
  return { wav, expected, firstLength: first.length, calls, read };
}

async function listen(t: TestContext, serve: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<AudioAddress> {
  const failures: unknown[] = [];
  const server = createServer({ highWaterMark: 16 * 1024 }, (req, res) => {
    void serve(req, res).catch((error) => {
      failures.push(error);
      res.destroy();
    });
  });
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    assert.deepEqual(failures, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { hostname: '127.0.0.1', port: address.port };
}

function startRequest(address: AudioAddress, method: string, range?: string | string[]) {
  const headers = { 'Accept-Encoding': 'gzip, br', ...(range === undefined ? {} : { Range: range }) };
  return request({ ...address, method, headers, agent: false });
}

async function getAudio(address: AudioAddress, method: string, range?: string | string[]) {
  const req = startRequest(address, method, range);
  const response = once(req, 'response');
  req.end();
  const [res] = await response as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
}

function assertAudioHeaders(headers: IncomingMessage['headers'], length: number) {
  assert.equal(headers['content-type'], 'audio/wav');
  assert.equal(headers['content-length'], String(length));
  assert.equal(headers['accept-ranges'], 'bytes');
  assert.equal(headers['cache-control'], 'private, no-store, no-transform');
  assert.equal(headers['content-encoding'], undefined);
  assert.equal(headers['transfer-encoding'], undefined);
}

test('HEAD ignores Range and GET serves the full WAV in bounded source reads', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav, expected, firstLength, calls, read } = fixture();
  let checks = 0;
  const address = await listen(t, (req, res) => serveChapterAudio(req, res, wav, read, () => { checks++; }));

  const head = await getAudio(address, 'HEAD', 'bytes=invalid');
  assert.equal(head.status, 200);
  assertAudioHeaders(head.headers, expected.length);
  assert.equal(head.headers['content-range'], undefined);
  assert.equal(head.body.length, 0);
  assert.deepEqual(calls, []);
  assert.equal(checks, 1);

  const full = await getAudio(address, 'GET');
  assert.equal(full.status, 200);
  assertAudioHeaders(full.headers, expected.length);
  assert.equal(full.headers['content-range'], undefined);
  assert.deepEqual(full.body, expected);
  const offset = 56;
  assert.deepEqual(calls, [
    [0, offset, offset + CHUNK_BYTES],
    [0, offset + CHUNK_BYTES, offset + 2 * CHUNK_BYTES],
    [0, offset + 2 * CHUNK_BYTES, offset + firstLength - HEADER_BYTES],
    [1, HEADER_BYTES, HEADER_BYTES + expected.length - firstLength],
  ]);
});

test('single ranges return exact bytes across the WAV header and source boundaries', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav, expected, firstLength, calls, read } = fixture();
  const address = await listen(t, (req, res) => serveChapterAudio(req, res, wav, read, () => {}));
  const length = expected.length;
  const cases = [
    ['bytes=0-1', 0, 2],
    ['bytes=43-46', 43, 47],
    ['bytes=10000-', 10000, length],
    ['bytes=-1024', length - 1024, length],
    [`bytes=${firstLength - 1}-${firstLength + 1}`, firstLength - 1, firstLength + 2],
    [`bytes=${length - 1}-`, length - 1, length],
    [`Bytes=${length - 3}-${Number.MAX_SAFE_INTEGER}`, length - 3, length],
    [`bytes=-${Number.MAX_SAFE_INTEGER}`, 0, length],
  ] as const;
  for (const [range, start, end] of cases) {
    const result = await getAudio(address, 'GET', range);
    assert.equal(result.status, 206, range);
    assertAudioHeaders(result.headers, end - start);
    assert.equal(result.headers['content-range'], `bytes ${start}-${end - 1}/${length}`);
    assert.deepEqual(result.body, expected.subarray(start, end), range);
    if (start === 0 && end === 2) assert.deepEqual(calls, []);
  }
});

test('rejects malformed and unsatisfiable ranges without reading or skipping authorization', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav, calls, read } = fixture();
  let checks = 0;
  const address = await listen(t, (req, res) => serveChapterAudio(req, res, wav, read, () => { checks++; }));
  const malformed = ['', 'bytes=-', 'items=0-1', 'bytes=0-1,4-5', ['bytes=0-1', 'bytes=4-5'],
    'bytes=2-1', 'bytes=1.5-5', 'bytes=+1-5', 'bytes=9007199254740992-', 'bytes=0-9007199254740992',
    'bytes=-9007199254740992'];
  for (const range of malformed) {
    const result = await getAudio(address, 'GET', range);
    assert.equal(result.status, 400, String(range));
    assertAudioHeaders(result.headers, 0);
    assert.equal(result.headers['content-range'], undefined);
    assert.equal(result.body.length, 0);
  }
  const unsatisfiable = ['bytes=-0', `bytes=${wav.byteLength}-`, `bytes=${wav.byteLength}-${wav.byteLength + 5}`];
  for (const range of unsatisfiable) {
    const result = await getAudio(address, 'GET', range);
    assert.equal(result.status, 416, range);
    assertAudioHeaders(result.headers, 0);
    assert.equal(result.headers['content-range'], `bytes */${wav.byteLength}`);
    assert.equal(result.body.length, 0);
  }
  const unsupported = await getAudio(address, 'POST');
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.allow, 'GET, HEAD');
  assert.equal(unsupported.body.length, 0);
  assert.equal(checks, malformed.length + unsatisfiable.length + 1);
  assert.deepEqual(calls, []);
});

test('initial denial, denial after the first read, and read failures propagate before headers', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav, read } = fixture();
  const denied = new Error('permission revoked');
  const failed = new Error('read failed');
  for (const mode of ['initial', 'after read', 'failed', 'short'] as const) {
    let authorized = mode !== 'initial';
    let reads = 0;
    const address = await listen(t, async (req, res) => {
      const serving = serveChapterAudio(req, res, wav, async (...args) => {
        reads++;
        if (mode === 'failed') throw failed;
        const bytes = await read(...args);
        authorized = false;
        return mode === 'short' ? bytes.subarray(1) : bytes;
      }, () => {
        if (!authorized && mode !== 'short') throw denied;
      });
      const reason = mode === 'short' ? /invalid chapter audio read length/ : mode === 'failed' ? failed : denied;
      await assert.rejects(serving, (error) => reason instanceof Error ? error === reason : reason.test(String(error)));
      assert.equal(res.headersSent, false);
      assert.equal(res.hasHeader('content-range'), false);
      assert.equal(res.listenerCount('timeout'), 0);
      res.writeHead(403, { 'Content-Length': 0 }).end();
    });
    const result = await getAudio(address, 'GET', 'bytes=44-48');
    assert.equal(result.status, 403);
    assert.equal(reads, mode === 'initial' ? 0 : 1);
  }
});

test('revocation or a read failure after headers truncates the response before the pending chunk', { timeout: MAX_TEST_MS }, async (t) => {
  for (const mode of ['revoked', 'failed'] as const) {
    const { wav, expected, calls, read } = fixture();
    const resume = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let authorized = true;
    const address = await listen(t, async (req, res) => {
      await serveChapterAudio(req, res, wav, async (...args) => {
        const bytes = await read(...args);
        await resume.promise;
        if (mode === 'failed') throw new Error('read failed');
        return bytes;
      }, () => { if (!authorized) throw new Error('permission revoked'); });
      assert.ok(res.destroyed);
      assert.equal(res.listenerCount('timeout'), 0);
      complete.resolve();
    });
    const client = startRequest(address, 'GET');
    const response = once(client, 'response');
    client.end();
    const [res] = await response as [IncomingMessage];
    const delivery = assert.rejects(finished(res, { cleanup: true }));
    const [first] = await once(res, 'data');
    assert.deepEqual(first, expected.subarray(0, HEADER_BYTES));
    const extra: Buffer[] = [];
    res.on('data', (chunk) => extra.push(chunk));
    authorized = false;
    resume.resolve();
    await delivery;
    await complete.promise;
    assert.equal(res.complete, false);
    assert.deepEqual(extra, []);
    assert.equal(calls.length, 1);
  }
});

test('backpressure stops source reads and rechecks permission on drain', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav, calls, read } = fixture();
  for (const mode of ['drain', 'final drain', 'disconnect'] as const) {
    calls.length = 0;
    const blocked = Promise.withResolvers<ServerResponse>();
    const complete = Promise.withResolvers<void>();
    let authorized = true;
    const address = await listen(t, async (req, res) => {
      res.cork();
      const write = res.write.bind(res);
      t.mock.method(res, 'write', (chunk: Buffer) => {
        const ready = write(chunk);
        assert.equal(ready, false);
        blocked.resolve(res);
        return ready;
      });
      const listeners = res.listenerCount('close');
      await serveChapterAudio(req, res, wav, read, () => { if (!authorized) throw new Error('permission revoked'); });
      assert.ok(res.destroyed);
      assert.equal(res.listenerCount('close'), listeners);
      assert.equal(res.listenerCount('drain'), 0);
      assert.equal(res.listenerCount('timeout'), 0);
      complete.resolve();
    });
    const range = mode === 'final drain' ? `bytes=44-${HEADER_BYTES + CHUNK_BYTES - 1}` : 'bytes=44-';
    const client = startRequest(address, 'GET', range);
    client.on('error', () => {});
    client.on('response', (res) => { res.on('error', () => {}); res.resume(); });
    client.end();
    const res = await blocked.promise;
    assert.equal(res.listenerCount('drain'), 1);
    assert.deepEqual(calls, [[0, 56, 56 + CHUNK_BYTES]]);
    if (mode === 'disconnect') {
      client.destroy();
    } else {
      authorized = false;
      res.uncork();
    }
    await complete.promise;
    assert.equal(calls.length, 1);
  }
});

test('disconnect or timeout stops waiting on an in-flight read and cleans up listeners', { timeout: MAX_TEST_MS }, async (t) => {
  const { wav } = fixture();
  for (const mode of ['disconnect', 'timeout'] as const) {
    const started = Promise.withResolvers<ServerResponse>();
    const complete = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Buffer>();
    let checks = 0;
    const address = await listen(t, async (req, res) => {
      const listeners = res.listenerCount('close');
      await serveChapterAudio(req, res, wav, () => {
        started.resolve(res);
        return pending.promise;
      }, () => { checks++; });
      assert.ok(res.destroyed);
      assert.equal(res.headersSent, false);
      assert.equal(res.listenerCount('close'), listeners);
      assert.equal(res.listenerCount('timeout'), 0);
      complete.resolve();
    });
    const client = startRequest(address, 'GET', 'bytes=44-');
    client.on('error', () => {});
    client.end();
    const res = await started.promise;
    if (mode === 'disconnect') client.destroy();
    else res.emit('timeout');
    await complete.promise;
    pending.reject(new Error('late I/O failure'));
    assert.equal(checks, 2);
  }
});
