import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AiSettings } from '../src/analysis/ai-settings.ts';
import { VoiceTagCatalog, VoiceTagError } from '../src/analysis/voice-tag-catalog.ts';

const signal = new AbortController().signal;
const status = (value: number) => (error: unknown) => error instanceof VoiceTagError && error.status === value;

function configured(db: DatabaseSync, id: string) {
  const ai = new AiSettings(db, { PBS_AI_ACCOUNTS: JSON.stringify([{
    id, label: 'Private account', base_url: 'https://fixture.example.test/v1', local: false,
    models: [{ id: 'structured', label: 'Private model', structured: true }],
  }]) });
  ai.setDefault({ account_id: id, model_id: 'structured' });
  return ai;
}

function completion(output: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }],
    usage: { prompt_tokens: 13, completion_tokens: 5 } });
}

function usage(db: DatabaseSync) {
  return db.prepare('SELECT account_id,model_id,input_tokens,output_tokens,total_tokens,calls FROM ai_usage').all()
    .map(row => ({ ...row }));
}

function databasePath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-tags-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'catalog.sqlite');
}

test('builtins have stable IDs, distinct meanings, searchable aliases and immutable gender requirements', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  const ai = configured(db, 'local-lookup');
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({}));
  const tags = catalog.list();
  assert.ok(tags.length >= 40 && tags.length <= 60);
  assert.deepEqual([...new Set(tags.map(tag => tag.category))], ['性别', '年龄', '音高', '音质', '性格', '气质', '表达', '用途', '其他']);
  assert.deepEqual(tags.filter(tag => tag.required).map(tag => tag.id), ['male', 'female']);
  for (const tag of tags) {
    assert.ok(tag.builtin);
    for (const alias of [tag.name, tag.id, ...tag.aliases]) assert.deepEqual(catalog.resolve(alias), tag);
  }
  for (const [id, name, alias] of [
    ['male', '男性', '男 声'], ['female', '女性', ' ＦＥＭＡＬＥ　Voice '], ['child', '儿童', '童声'],
    ['teen', '少年', 'Teenager'], ['young', '青年', ' Young   ADULT '], ['middle', '中年', 'Middle-Aged'],
    ['senior', '老年', 'Elderly'],
  ]) {
    assert.equal(catalog.resolve(name)?.id, id);
    assert.equal((await catalog.create(alias, ai, signal)).id, id);
  }
  assert.notEqual(catalog.resolve('温柔')?.id, catalog.resolve('善良')?.id);
  assert.notEqual(catalog.resolve('低沉')?.id, catalog.resolve('磁性')?.id);
  assert.equal(catalog.resolve('陌生词'), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  for (const id of ['male', 'female']) assert.throws(() => catalog.setRequired(id, false), status(409));
  assert.equal(catalog.setRequired('young', true).required, true);
  assert.equal(new VoiceTagCatalog(db).resolve('青年')?.required, true);
  assert.equal(catalog.setRequired('young', false).required, false);
  assert.deepEqual(catalog.list(), tags);
});

test('invalid input is rejected before inference or writes, including NFKC expansion', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  const ai = configured(db, 'bad-input');
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({}));
  const before = catalog.list();
  for (const name of [null, 7, {}, '　 ', 'a\0b', 'a\nb', '\ud800', 'a\u200db', 'a\u202eb', '－', '<tag>',
    'x'.repeat(33), '㍿'.repeat(9), ' '.repeat(129) + 'x']) {
    await assert.rejects(catalog.create(name as string, ai, signal), status(400));
    assert.equal(catalog.resolve(name as string), undefined);
  }
  assert.throws(() => catalog.setRequired('unknown', true), status(400));
  assert.throws(() => catalog.setRequired('male\0', false), status(400));
  assert.throws(() => catalog.setRequired('teen', 1 as unknown as boolean), status(400));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(catalog.list(), before);
});

test('manual tags persist without a default or when the configured account is disabled', async t => {
  const path = databasePath(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({}));
  using db = new DatabaseSync(path);
  const catalog = new VoiceTagCatalog(db);
  const tag = await catalog.create('　Ｃafé   Tone ', new AiSettings(db, {}), signal);
  assert.deepEqual(tag, { id: tag.id, name: 'Café Tone', builtin: false, category: '其他', required: false, aliases: [] });
  const required = catalog.setRequired(tag.id, true);
  const ai = configured(db, 'disabled');
  ai.updateAccount('disabled', { enabled: false });
  assert.equal((await catalog.create('雾蒙蒙', ai, signal)).category, '其他');
  using reopened = new DatabaseSync(path);
  const other = new VoiceTagCatalog(reopened);
  assert.deepEqual(other.resolve('cafe\u0301 tone'), required);
  assert.deepEqual(other.list(), catalog.list());
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(usage(db), []);
});

test('only the manual term and optional tag candidates reach the default model, a strict synonym persists locally', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  const ai = configured(db, 'private-account');
  catalog.setRequired('teen', true);
  const before = catalog.list();
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({
    category: '音质', synonym_id: 'clear', confidence: 0.99, required: true, aliases: ['未提交的别名'],
  }));
  const tag = await catalog.create('澄澈', ai, signal);
  assert.equal(tag.id, 'clear');
  assert.equal(tag.required, false);
  assert.ok(tag.aliases.includes('澄澈'));
  assert.equal(catalog.resolve('未提交的别名'), undefined);
  const reopened = new VoiceTagCatalog(db);
  assert.deepEqual(await reopened.create('澄澈', ai, signal), tag);
  assert.equal(reopened.list().length, before.length);
  assert.equal(fetch.mock.callCount(), 1);
  const body = JSON.parse(String(fetch.mock.calls[0].arguments[1]?.body));
  assert.equal(body.model, 'structured');
  assert.equal(body.messages.length, 2);
  const payload = JSON.parse(body.messages[1].content);
  assert.deepEqual(Object.keys(payload).sort(), ['candidates', 'format', 'name']);
  assert.equal(payload.name, '澄澈');
  assert.deepEqual(payload.candidates, before.filter(tag => !tag.required).reverse().map(({ id, name, category }) => ({ id, name, category })));
  assert.doesNotMatch(JSON.stringify(body.messages), /private-account|Private model|Private account|fixture\.example|passages|book_id|voice_id/);
  assert.deepEqual(usage(db), [{ account_id: 'private-account', model_id: 'structured', input_tokens: 13, output_tokens: 5, total_tokens: 18, calls: 1 }]);
});

test('classification cannot set hard conditions, forge candidates or merge uncertain synonyms', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  catalog.setRequired('young', true);
  const cases = [
    ['性别', 'male', 1, '其他'], ['伪造分类', 'clear', 1, '其他'], ['年龄', 'young', 1, '年龄'],
    ['音质', 'male', 1, '音质'], ['音质', 'missing', 1, '音质'], ['音质', 'teen', 1, '音质'],
    ['音质', 'clear', 0.97, '音质'], ['音质', 'clear', '1', '音质'], ['音质', 'clear', 1.1, '音质'],
  ];
  let output: unknown;
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion(output));
  for (const [i, [category, synonym_id, confidence, expected]] of cases.entries()) {
    const ai = configured(db, `guard-${i}`);
    output = { category, synonym_id, confidence, id: 'male', name: '伪造', builtin: true, required: true };
    const name = `自定义${i}`;
    const tag = await catalog.create(name, ai, signal);
    assert.deepEqual(tag, { id: tag.id, name, category: expected, required: false, builtin: false, aliases: [] });
    assert.notEqual(tag.id, synonym_id);
  }
  assert.equal(fetch.mock.callCount(), cases.length);
});

test('invalid output, provider failure and network failure fall back and account for each attempt once', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  const responses = [completion('bad'), Response.json({ usage: { total_tokens: 9 } }, { status: 503 })];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const next = responses.shift();
    if (!next) throw new Error('unreachable');
    return next;
  });
  for (const [i, total] of [18, 9, 0].entries()) {
    const ai = configured(db, `failure-${i}`);
    const tag = await catalog.create(`独立标签${i}`, ai, signal);
    assert.equal(tag.category, '其他');
    assert.equal(tag.required, false);
    const bill = usage(db).find(row => row.account_id === `failure-${i}`);
    assert.equal(bill?.calls, 1);
    assert.equal(bill?.total_tokens, total);
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test('concurrent submissions share one call across connections and recheck required flags before saving', async t => {
  const path = databasePath(t);
  using db = new DatabaseSync(path);
  using second = new DatabaseSync(path);
  const catalog = new VoiceTagCatalog(db);
  const other = new VoiceTagCatalog(second);
  const ai = configured(db, 'concurrent');
  const response = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', () => response.promise);
  const before = catalog.list().length;
  const first = catalog.create('Silver Tone', ai, signal);
  const next = other.create('ＳＩＬＶＥＲ　tone', ai, signal);
  const waiter = new AbortController();
  const cancelled = other.create('silver tone', ai, waiter.signal);
  waiter.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(db.isTransaction, false);
  other.setRequired('clear', true);
  response.resolve(completion({ category: '音质', synonym_id: 'clear', confidence: 1 }));
  const [one, two] = await Promise.all([first, next]);
  assert.deepEqual(one, two);
  assert.equal(one.required, false);
  assert.notEqual(one.id, 'clear');
  assert.equal(other.list().length, before + 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(usage(db)[0].calls, 1);
});

test('cancellation stops creation, bills only dispatched requests and allows a later retry', async t => {
  using db = new DatabaseSync(':memory:');
  const catalog = new VoiceTagCatalog(db);
  const ai = configured(db, 'cancel');
  const fetch = t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  }));
  await assert.rejects(catalog.create('取消标签', ai, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 0);
  const controller = new AbortController();
  const job = catalog.create('取消标签', ai, controller.signal);
  const retry = catalog.create('取消标签', ai, signal);
  ai.setDefault(null);
  controller.abort(new Error('disconnected'));
  await assert.rejects(job, /disconnected/);
  assert.equal(usage(db)[0].calls, 1);
  assert.equal((await retry).category, '其他');
  assert.equal(fetch.mock.callCount(), 1);
});
