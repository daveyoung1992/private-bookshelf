import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { AiRequestDeferred, analyzeChapter, analyzeReadingChunk, readingInputs, completeAiJson, getChapterResponseTimeoutMs, testAiConnection, type AiChunkCandidate } from '../src/analysis/ai-provider.ts';

const usage = { prompt_tokens: 132, completion_tokens: 41, total_tokens: 173 };
function writeCompletion(response: ServerResponse, output: unknown) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }], usage }));
}

async function withProvider(callback: (model: { baseUrl: string; modelId: string }) => Promise<void>,
  reply: (body: Record<string, unknown>, response: ServerResponse) => void) {
  const server = createServer(async (request, response) => {
    const data = [];
    for await (const chunk of request) data.push(chunk as Buffer);
    reply(JSON.parse(Buffer.concat(data).toString('utf8')), response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, modelId: 'story-test' }); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

test('chapter response time grows with scheduled retries and caps at 180 seconds', () => {
  assert.deepEqual(Array.from({ length: 11 }, (_, retryCount) => getChapterResponseTimeoutMs(retryCount)), [
    90_000, 113_000, 141_000, 176_000, 180_000, 180_000, 180_000, 180_000, 180_000, 180_000, 180_000,
  ]);
});

test('the selected chapter response deadline also cancels a stalled response body', async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const cancel = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull() { deadline.abort(); },
    cancel,
  }, { highWaterMark: 0 })));

  await assert.rejects(analyzeChapter({ model: { baseUrl: 'https://example.invalid/v1', modelId: 'story-test' },
    chapter: { id: 'c1', ordinal: 1, title: '站台', text: '站长敲门。' },
    signal: new AbortController().signal, getRetryCount: () => 2 }), { code: 'timeout' });
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[141_000]]);
  assert.equal(cancel.mock.callCount(), 1);
});

test('an abort after the chapter request starts reports its call once', async (t) => {
  const controller = new AbortController();
  const onUsage = t.mock.fn();
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  await assert.rejects(analyzeChapter({ model: { baseUrl: 'https://example.invalid/v1', modelId: 'story-test' },
    chapter: { id: 'c1', ordinal: 1, title: '站台', text: '站长敲门。' }, signal: controller.signal, onUsage }), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(onUsage.mock.calls.map(({ arguments: args }) => args), [[{
    input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 1,
  }]]);
});

test('AI character analysis keeps only exact evidence grounded in the chapter text', async () => {
  const text = '夜里，站长送到一封信。\n「请明早来。」「好。」「好。」「得等一会。」';
  await withProvider(async (model) => {
    const result = await analyzeChapter({ model, chapter: { id: 'c1', ordinal: 1, title: '站台', text }, signal: new AbortController().signal });
    assert.equal(result.characters.length, 1);
    assert.equal(result.characters[0].name, '站长');
    const subject = result.characters[0].evidence[0];
    assert.equal(text.slice(subject.start, subject.end), '站长送到一封信');
    assert.deepEqual(result.dialogue.map(({ quote, character_name }) => [quote, character_name]), [
      ['请明早来。', '站长'], ['得等一会。', null],
    ]);
    assert.deepEqual(result.characters[0].aliases, ['老站长']);
    assert.deepEqual(result.characters[0].personality, []);
    assert.equal(result.characters[0].gender, 'unknown');
    assert.equal(result.characters[0].confidence, null);
    assert.deepEqual(result.usage, { input_tokens: 132, output_tokens: 41, total_tokens: 173, calls: 1 });
  }, (body, response) => {
    assert.equal(body.model, 'story-test');
    writeCompletion(response, {
      characters: [
        null,
        { name: '站长', aliases: [null, '老站长', 1], personality: {}, gender: 0, confidence: '1', evidence: [
          null, '伪造引文', { passage: '1', quote: '站长送到一封信' }, { passage: 1, quote: '站长送到一封信' },
        ] },
        { name: '虚构人物', evidence: [{ passage: 1, quote: '不存在的证据' }] },
      ],
      dialogue: [
        false,
        { passage: 1, quote: '请明早来。', character_name: '站长' },
        { passage: 1, quote: '好。', character_name: '站长' },
        { passage: 99, quote: '得等一会。', character_name: '站长' },
        { passage: 1, quote: '得等一会。', character_name: { name: '站长' } },
        { passage: 1, quote: '不存在的对白' },
      ],
    });
  });
});

test('partial JSON objects retain grounded results while unrecognized and wholly invalid output fails', async () => {
  const character = { name: '站长', evidence: [{ passage: 1, quote: '站长敲门' }] };
  const line = { passage: 1, quote: '有人吗？', character_name: '站长' };
  const outputs: unknown[] = [
    { characters: [character] },
    { characters: '站长', dialogue: [line] },
    { characters: [], dialogue: [] },
    { characters: [], dialogue: [{ ...line, quote: '原文没有这句' }] },
    { characters: [] },
    { other: [] },
    [],
  ];
  await withProvider(async (model) => {
    const run = () => analyzeChapter({ model, chapter: { id: 'c1', ordinal: 1, title: '站台', text: '站长敲门：「有人吗？」' },
      signal: new AbortController().signal });
    assert.deepEqual((await run()).characters.map(({ name }) => name), ['站长']);
    assert.deepEqual((await run()).dialogue.map(({ quote }) => quote), ['有人吗？']);
    const empty = await run();
    assert.deepEqual([empty.characters, empty.dialogue], [[], []]);
    for (let i = 0; i < 4; i++) await assert.rejects(run, { code: 'invalid_output', usage: { ...empty.usage } });
  }, (_body, response) => writeCompletion(response, outputs.shift()));
});

test('reading checkpoint keys preserve the default analyzer version and honor trimmed overrides', () => {
  const previous = process.env.PBS_ANALYZER_VERSION;
  const input = () => readingInputs({ id: 'c1', ordinal: 1, title: '站台', text: '站长敲门。' })[0];
  try {
    delete process.env.PBS_ANALYZER_VERSION;
    const original = input();
    process.env.PBS_ANALYZER_VERSION = ' rules-1 ';
    assert.equal(input().digest, original.digest);
    process.env.PBS_ANALYZER_VERSION = '  ';
    assert.equal(input().digest, original.digest);
    process.env.PBS_ANALYZER_VERSION = 'new-version';
    assert.notEqual(input().digest, original.digest);
    assert.equal(input().sourceDigest, original.sourceDigest);
  } finally {
    if (previous === undefined) delete process.env.PBS_ANALYZER_VERSION;
    else process.env.PBS_ANALYZER_VERSION = previous;
  }
});

test('short chunks preserve legacy and short checkpoint coverage and keep the chapter output budget', async () => {
  const text = '甲'.repeat(6_127);
  const empty: AiChunkCandidate = { characters: [], dialogue: [] };
  const legacy: AiChunkCandidate = { characters: [], dialogue: [{ start: 0, end: 1, quote: '甲', character_name: null }] };
  const saved = new Map([[0, legacy], [-9, empty]]);
  const requestPassages: number[][] = [];
  await withProvider(async (model) => {
    const result = await analyzeChapter({ model, chapter: { id: 'c1', ordinal: 1, title: '站台', text },
      signal: new AbortController().signal, checkpoint: {
        get: (index) => saved.get(index), save: (index, candidate) => { saved.set(index, candidate); },
      } });
    assert.deepEqual(result.dialogue, legacy.dialogue);
    assert.deepEqual(requestPassages, [[11, 12], [13]]);
    assert.deepEqual([...saved.keys()], [0, -9, -11, -13]);
    assert.equal(result.usage.calls, 2);
  }, (body, response) => {
    const messages = body.messages as { content: string }[];
    const passages = JSON.parse(messages[1].content).passages as { id: number; text: string }[];
    assert.ok(passages.reduce((total, { text }) => total + text.length, 0) <= 1_000);
    assert.equal('max_tokens' in body, false);
    assert.equal('max_completion_tokens' in body, false);
    assert.equal('reasoning_effort' in body, false);
    assert.match(messages[1].content, /\bJSON\b/i);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    requestPassages.push(passages.map(({ id }) => id));
    writeCompletion(response, { characters: [], dialogue: [] });
  });
});

test('supplement puts JSON in user input and delegates the output budget, even after a reasoning-only response', async (t) => {
  const chapter = { id: 'c', ordinal: 1, title: '站台', text: '灯灭了！' };
  const input = readingInputs(chapter)[0]!;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.match(body.messages[1].content, /\bJSON\b/);
    assert.equal('max_tokens' in body || 'max_completion_tokens' in body, false);
    assert.equal(body.reasoning_effort, 'low');
    calls++;
    if (calls === 1) return Response.json({ error: { message: 'empty reply: the whole output spent on reasoning' } }, { status: 502 });
    if (calls === 2) return Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      reading: { breaks: [], pronunciations: [], expressions: [] },
    }) } }], usage: { completion_tokens: 9200 } });
  });
  const run = () => analyzeReadingChunk({ model: { modelId: 'fixture', baseUrl: 'https://test.invalid/v1', lowEffort: true },
    chapter, signal: new AbortController().signal }, input);
  await assert.rejects(run, { code: 'output_limit' });
  await assert.rejects(run, { code: 'output_limit' });
  const response = await run();
  assert.equal(response.result.status, 'ready');
  assert.equal(response.usage.output_tokens, 9200);
  assert.equal(calls, 3);
});

test('a pre-request check can stop further chunks and a probe uses only fixed text', async () => {
  let sent = 0;
  await withProvider(async (model) => {
    let checked = 0;
    await assert.rejects(() => analyzeChapter({ model, chapter: { id: 'c1', ordinal: 1, title: '站台', text: '假设书籍内容。'.repeat(1000) },
      signal: new AbortController().signal, beforeRequest: () => { if (++checked > 1) throw new Error('policy changed'); } }), /policy changed/);
    assert.equal(sent, 1);
    assert.equal((await testAiConnection(model)).usage.calls, 1);
    assert.equal(sent, 2);
  }, (body, response) => {
    sent++;
    if (sent === 1) writeCompletion(response, { characters: [], dialogue: [] });
    else {
      assert.doesNotMatch(JSON.stringify(body), /假设书籍内容|站台/);
      assert.equal('max_tokens' in body, false);
      writeCompletion(response, { ok: true });
    }
  });
});

test('chapter analysis and general JSON completion share the start interval per account', async () => {
  let calls = 0;
  await withProvider(async (model) => {
    const connection = { ...model, accountId: 'shared-start-interval' };
    const signal = new AbortController().signal;
    await analyzeChapter({ model: connection, chapter: { id: 'c1', ordinal: 1, title: '站台', text: '正文' },
      signal, minStartIntervalMs: 1_000 });
    await assert.rejects(() => completeAiJson({ ...connection, modelId: 'another-model' }, [], signal,
      { deferIfThrottled: true }), (error: unknown) => error instanceof AiRequestDeferred && error.retryAt > Date.now());
    await completeAiJson({ ...connection, accountId: 'different-account' }, [], signal, { deferIfThrottled: true });
    assert.equal(calls, 2);
  }, (_body, response) => {
    calls++;
    writeCompletion(response, { characters: [], dialogue: [] });
  });
});

test('AI HTTP errors distinguish permanent request failures from retryable statuses', async () => {
  let status = 400;
  await withProvider(async (model) => {
    for (const [code, reason] of [[400, 'invalid_request'], [404, 'invalid_request'], [401, 'auth'],
      [402, 'quota'], [408, 'timeout'], [504, 'timeout'], [503, 'unavailable']] as const) {
      status = code;
      await assert.rejects(() => testAiConnection(model), { code: reason,
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, calls: 1 } });
    }
  }, (_body, response) => {
    response.statusCode = status;
    response.end('private provider diagnostics');
  });
});

test('an AI rate limit shares its reset hint and keeps only reported usage from the error body', async () => {
  await withProvider(async (model) => {
    const connection = { ...model, accountId: 'retry-after-account' };
    let retryAt = 0;
    await assert.rejects(() => testAiConnection(connection), (error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || !('retryAt' in error)) return false;
      retryAt = Date.parse(String(error.retryAt));
      assert.deepEqual('usage' in error && error.usage, { input_tokens: 3, output_tokens: 0, total_tokens: 3, calls: 1 });
      return error.code === 'rate_limit' && error.message === 'rate_limit' && retryAt > Date.now();
    });
    await assert.rejects(() => completeAiJson(connection, [], new AbortController().signal, { deferIfThrottled: true }),
      (error: unknown) => error instanceof AiRequestDeferred && error.retryAt === retryAt);
  }, (_body, response) => {
    response.statusCode = 429;
    response.setHeader('Retry-After', '12');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ error: { message: 'private provider diagnostics' }, usage: { prompt_tokens: 3 } }));
  });
});
