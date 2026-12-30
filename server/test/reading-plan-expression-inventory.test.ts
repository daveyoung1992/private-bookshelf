import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters, withImmediateTransaction } from '../src/db.ts';
import { handleReadingAdmin } from '../src/tts/admin-reading-plan.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import type { Expression } from '../src/tts/expression.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { prepareSpeech, type Prepared } from '../src/tts/prepare-speech.ts';
import { ReadingPlanDiffs, type Selection } from '../src/tts/reading-plan-diff.ts';
import { ReadingPlanStore, type Manifest } from '../src/tts/reading-plan-store.ts';
import { ReadingSessions } from '../src/tts/reading-sessions.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const line = '请沿着石阶慢慢走到桥边等我。';
const text = `${line}\n他停下脚步。\n再见。`;
const quiet: Expression = { volume: 'soft', speed: 'slow' };
const wav = (frequencyHz: number) => buildSineWav({ sampleRate: 24_000, durationMs: 60, frequencyHz });
const voice = (id: string) => ({ id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: id });
const range = { start: 1, end: 1 };

async function fixture(t: TestContext, { actor = 'actor', maxRequestBytes }: { actor?: string; maxRequestBytes?: number } = {}) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const admin = findUserByUsername(db, 'admin')!;
  const book = createBook(db, { title: '对白库存', language: 'zh-CN', chapters: [{ title: '桥边', text }] });
  const chapterId = listChapters(db, book.id)[0]!.id;
  const ai = new AiJobs(db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', structured: true, modelId: 'model', connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }) });
  t.after(() => { ai.close(); db.close(); });
  const analysis = ai.start(book.id, admin.id);
  for (let i = 0; i < 200 && ai.get(analysis.id)?.status !== 'ready'; i++) await delay(10);
  const revision = ai.saveRevision(analysis.id, {
    userId: admin.id, publish: true, baseRevisionId: null,
    characters: [{ id: 'lead', name: '小桥' }],
    dialogue: [line, '再见。'].map((quote) => ({ chapterId, characterId: 'lead',
      start: text.indexOf(quote), end: text.indexOf(quote) + quote.length })),
  })!;
  const settings = new ManagedTtsSettings(db, {
    TTS_FIXTURE_KEY: 'offline',
    PBS_TTS_ACCOUNTS: JSON.stringify([
      { id: 'fish', label: 'Fish', provider: 'fish', api_key_env: 'TTS_FIXTURE_KEY', local: false,
        voices: [voice('actor')], max_request_bytes: maxRequestBytes,
        speech_meters: [{ unit: 'credits', basis: 'request_bytes', multiplier: 1 }] },
      { id: 'local', label: 'Local', provider: 'qwen', local: true, base_url: 'http://localhost:1234',
        voices: [voice('reader')] },
      { id: 'plain', label: 'Plain', provider: 'mock', local: true,
        voices: [voice('plain-reader')] },
    ]),
  });
  const audio = new SharedAudio(db, ':memory:', { capacityBytes: 16_777_216, minimumFreeBytes: 0 });
  const store = new ReadingPlanStore(db, audio, ai);
  const cast = new BookCast(db, ai, settings, { onPublish: (next, scope, previous) => store.inherit(next, previous, scope) });
  cast.attachReadingPlans(store);
  const publishCast = (voice_id: string) => cast.saveDraft(book.id, {
    content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'reader',
    assignments: [{ character_id: 'lead', voice_id }], fallback: 'sentence',
  }, { publish: true });
  publishCast(actor);
  const token = cast.publishedToken(book.id)!;
  const diffs = new ReadingPlanDiffs(store, cast, settings);
  store.expressionLimits = (bookId) => diffs.constraints(bookId, cast.publishedToken(bookId)!.cast_revision_id).fits;
  const calls: Prepared[] = [];
  const router = new ManagedTtsRouter(db, settings, {
    async synthesize(_account, request) {
      calls.push(request.prepared!);
      return { provider: request.prepared!.provider, audio: wav(400 + calls.length * 20), contentType: 'audio/wav' };
    },
  });
  const player = new CastAudio(audio, router);
  const jobs = new AudioJobs(db, cast, {
    autoStart: false, storageEnabled: () => true,
    render: (request) => player.renderJob(request),
    lookupSharedAudio: (key) => audio.lookup(key),
    assertPlanDiffCurrent: (job, id, chapter) => diffs.check(job, id, chapter),
    onPlanChapterComplete: (job, id, chapter) => diffs.check(job, id, chapter, true),
    onPlanDiffDiscard: (job, id) => diffs.discard(job, id),
  });
  t.after(() => jobs.close());
  const base = store.base(book.id, 1);
  const active = () => store.active(base, cast.publishedToken(book.id)!.cast_revision_id)!;
  const initial = store.ensureCurrent(book.id, 1, token.cast_revision_id, revision.id);
  const original = initial.manifest!;
  const firstLine = initial.plan.parts.find((p) => p.character_id === 'lead')!;
  const key = (m: Manifest) => store.key(m, firstLine);
  for (const part of initial.plan.parts) {
    if (part.source === 'heading') continue; // Leave an unrelated gap in the original inventory.
    const member = settings.getRoutingVoice(part.character_id ? actor : 'reader')!;
    const prepared = prepareSpeech({ provider: member.provider, voice: member }, {
      text: text.slice(part.start, part.end), format: DEFAULT_FORMAT, rate: 1,
      reading: { start: part.start, marks: part.pronunciations, expression: part.expression },
    })!;
    assert.ok(audio.putImmediate(store.key(original, part), {
      ...prepared, actualVoiceId: member.id, accountId: member.accountId,
      roleKey: JSON.stringify(member.id === 'reader' ? null : part.character_id),
      audio: wav(300 + part.position), contentType: 'audio/wav',
    }));
  }
  const adminRequest = (method: string, path: string[], body: Record<string, unknown>) =>
    handleReadingAdmin(diffs, jobs, ai, admin, book.id, method, path, body, new URLSearchParams());
  const review = () => adminRequest('GET', [], {}).data as {
    parts: Array<{ position: number; start: number; end: number; text: string; expression?: Expression }>;
  };
  const edit = (expression?: Expression, invalid = false) => {
    const part = review().parts.find((p) => p.position === firstLine.position)!;
    const { config, draft_id, ...snapshot } = diffs.snapshot(book.id);
    const operation = { scope: 'expression', op: expression ? 'set' : 'remove', chapter_ordinal: 1, source: 'text',
      start: part.start, end: part.end, original: part.text, expression };
    if (invalid) operation.original = '过期的原文';
    return adminRequest('PUT', ['annotations'], { ...snapshot, expected_draft_id: draft_id, operations: [operation] });
  };
  const preview = (options: Partial<Selection> = {}) =>
    diffs.preview(admin, book.id, { ...range, purpose: 'migrate', ...options });
  const apply = (id: string) => diffs.apply(admin, book.id, id, jobs).job_id;
  const finish = async (id: string) => {
    jobs.startScheduler();
    for (let i = 0; i < 300; i++) {
      const job = jobs.get(id)!;
      if (['ready', 'failed', 'superseded', 'canceled'].includes(job.status)) return job;
      await delay(10);
    }
    assert.fail(JSON.stringify(jobs.get(id)));
  };
  return { db, book, store, audio, player, token, original, firstLine, key, active, calls, publishCast, diffs,
    admin, review, edit, preview, apply, finish, jobs };
}

async function transitionAnalysis(t: TestContext, actor: string, beforeUpgrade = false) {
  const f = await fixture(t);
  if (beforeUpgrade) f.store.reusePreviousAnalysis = undefined;
  // The partial analysis has the same text ranges as the final publication.
  f.db.prepare(`UPDATE tts_reading_plans SET analysis_revision_id='progressive:prior',input_digest='prior' WHERE id=?`)
    .run(f.original.plan_id);
  f.db.prepare(`UPDATE book_cast_revisions SET analysis_revision_id='progressive:prior' WHERE id=?`)
    .run(f.token.cast_revision_id);
  const next = f.publishCast(actor).published!;
  const current = f.store.ensureCurrent(f.book.id, 1, next.id, f.token.analysis_revision_id);
  return { ...f, current, target: current.manifest! };
}

test('analysis publication reuses matching recordings and leaves changed voices missing', async t => {
  const f = await transitionAnalysis(t, 'reader');
  for (const part of f.current.plan.parts) {
    const clip = f.audio.lookup(f.store.key(f.target, part));
    if (part.source === 'heading' || part.character_id) assert.equal(clip, null);
    else assert.equal(clip?.actual_voice_id, 'reader');
  }
  assert.equal(f.calls.length, 0);
});

test('startup fills only compatible analysis gaps once, preserving existing audio and mismatched renders', async t => {
  const f = await transitionAnalysis(t, 'actor', true);
  const parts = f.current.plan.parts.filter(p => p.source === 'text');
  const [first, other, last] = parts;
  assert.ok(first && other && last);
  assert.equal(f.audio.lookup(f.key(f.target)), null);
  assert.ok(f.audio.putImmediate(f.store.key(f.target, first), {
    actualVoiceId: 'actor', accountId: 'fish', provider: 'fish', roleKey: JSON.stringify('lead'),
    audio: wav(900), contentType: 'audio/wav',
  }));
  const saved = f.audio.lookup(f.store.key(f.target, first));
  f.db.prepare(`UPDATE tts_manifest_entries SET render_digest='changed' WHERE manifest_id=? AND position=?`)
    .run(f.original.id, last.position);
  f.diffs.recoverAnalysisInventory();
  assert.deepEqual(f.audio.lookup(f.store.key(f.target, first)), saved);
  assert.ok(f.audio.lookup(f.store.key(f.target, other)));
  assert.equal(f.audio.lookup(f.store.key(f.target, last)), null);
  f.diffs.recoverAnalysisInventory();
  assert.equal(f.calls.length, 0);
});

test('chapter recast rerenders every part, keeps the book binding and follows the active manifest only', async t => {
  const f = await fixture(t);
  const chapterCast = { narration_voice_id: 'actor', assignments: [{ character_id: 'lead', voice_id: 'reader' }] };
  assert.throws(() => f.preview({chapterCast}), {code: 'invalid_selection'});
  const diff = f.preview({purpose:'regenerate', chapterCast});
  assert.equal(diff.chapters[0].reuse, 0);
  const id = f.apply(diff.diff_id)!;
  assert.equal(f.active().id, f.original.id);
  const done = await f.finish(id);
  assert.equal(done.status,'ready',JSON.stringify(done));
  const active = f.active();
  const plan = f.store.load(active.plan_id);
  assert.equal(f.calls.length, plan.parts.length);
  for (const p of plan.parts) {
    assert.equal(f.audio.lookup(f.store.key(active,p))?.actual_voice_id,p.character_id ? 'reader' : 'actor');
  }
  assert.equal(f.diffs.cast.getAdmin(f.book.id).published!.narration_voice_id,'reader');
  assert.equal(f.diffs.cast.manifestCast(f.original.id),undefined);
  assert.deepEqual(f.diffs.cast.manifestCast(active.id),chapterCast);
  assert.equal(f.preview().chapters[0].reuse, plan.parts.length);
});

test('one effective expression rebuilds only its line and pinned sessions keep their own shared audio', async (t) => {
  const f = await fixture(t);
  const sessions = new ReadingSessions(f.store);
  const open = (playbackId: string) => sessions.open({ bookId: f.book.id, userId: f.admin.id, playbackId,
    ordinal: 1, mode: 'cast' }, f.firstLine, {}, true,
    { id: f.token.cast_revision_id, cacheable: true, analysisId: f.token.analysis_revision_id });
  const oldId = randomUUID();
  assert.equal(open(oldId).manifest!.id, f.original.id);
  assert.throws(() => f.edit(quiet, true), { code: 'invalid_anchor' });
  assert.equal(f.store.drafts.heads(f.book.id).draft_id, null);
  f.edit(quiet);
  assert.deepEqual(f.review().parts.find((p) => p.text === line)?.expression, quiet);
  assert.throws(() => f.preview({ character_id: null }), { code: 'range_dependency' });
  const diff = f.preview({ character_id: 'lead' });
  const [chapter] = diff.chapters;
  assert.deepEqual([chapter.reuse, chapter.replace, chapter.missing, chapter.retire, chapter.chars], [2, 1, 0, 0, line.length]);
  assert.equal(f.calls.length, 0);
  assert.equal(f.jobs.list().length, 0);
  assert.equal(f.active().id, f.original.id);
  const job = await f.finish(f.apply(diff.diff_id)!);
  assert.equal(job.status, 'ready', JSON.stringify(job));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]!.appliedExpression, quiet);
  assert.equal(chapter.estimates.find((e) => e.unit === 'credits')?.min, f.calls[0]!.requestBytes);
  const next = f.active();
  assert.notEqual(next.plan_id, f.original.plan_id);
  const updated = f.store.load(next.plan_id).parts[f.firstLine.position]!;
  assert.deepEqual(updated.expression, quiet);
  assert.equal(updated.expressionOrigin, 'manual');
  assert.equal(updated.part_digest, f.firstLine.part_digest);
  assert.equal(f.audio.lookup(f.key(next))!.rate, 1);
  assert.equal(f.preview().estimated_chars, 0);
  const hear = async (id: string) => {
    const { manifest, parts } = open(id);
    const clip = await f.player.generateShared(f.key(manifest!), 'lead', {
      bookId: f.book.id, userId: f.admin.id, voiceId: 'actor', text: line, rate: 1, format: DEFAULT_FORMAT,
      reading: { start: 0, marks: [], expression: parts[0]!.expression },
      signal: new AbortController().signal, beforeAttempt: () => {},
    }, () => assert.fail('cache hit must not dispatch'));
    assert.ok(clip.cacheHit);
    return clip.audio.audio;
  };
  assert.deepEqual(await hear(oldId), wav(300 + f.firstLine.position));
  assert.deepEqual(await hear(randomUUID()), wav(420));
  assert.equal(f.calls.length, 1);
  f.edit();
  assert.equal(f.preview().chapters[0]!.replace, 1, 'removing a control restores the calm default');
});

test('a dropped expression changes the plan but reuses identical audio without a job', async (t) => {
  const f = await fixture(t, { actor: 'plain-reader' });
  const expected = { emotion: 'sad' } as const;
  f.edit(expected);
  const diff = f.preview();
  assert.equal(diff.chapters[0]!.reuse, 3);
  assert.equal(diff.estimated_chars, 0);
  assert.equal(f.apply(diff.diff_id), null);
  const next = f.active();
  assert.notEqual(next.plan_id, f.original.plan_id);
  assert.deepEqual(f.store.load(next.plan_id).parts[f.firstLine.position]!.expression, expected);
  assert.equal(f.store.objectHash(next, f.firstLine), f.store.objectHash(f.original, f.firstLine));
  assert.equal(f.calls.length, 0);
  assert.equal(f.jobs.list().length, 0);
  assert.equal(f.preview({ character_id: 'lead', purpose: 'regenerate' }).chapters[0]!.replace, 2);
});

test('changing evidence and origin alone preserves the applied expression and audio', async (t) => {
  const f = await fixture(t);
  f.edit(quiet);
  const job = await f.finish(f.apply(f.preview().diff_id)!);
  assert.equal(job.status, 'ready');
  const before = f.active();
  const evidence = [{ start: line.length + 1, end: line.length + 6 }];
  const input = f.store.drafts.input.bind(f.store.drafts);
  t.mock.method(f.store.drafts, 'input', (...args: Parameters<typeof input>) => ({
    ...input(...args), expressions: [{ start: 0, end: line.length, expression: quiet, origin: 'ai', evidence }],
  }));
  const diff = f.preview();
  assert.equal(diff.estimated_chars, 0);
  assert.equal(f.apply(diff.diff_id), null);
  const after = f.active();
  assert.notEqual(after.plan_id, before.plan_id);
  const part = f.store.load(after.plan_id).parts[f.firstLine.position]!;
  assert.deepEqual(part.expressionEvidence, evidence);
  assert.equal(part.expressionOrigin, 'ai');
  assert.equal(f.store.objectHash(after, part), f.store.objectHash(before, part));
  assert.equal(f.calls.length, 1);
});

test('preview includes control bytes when splitting, estimating and retiring the old range', async (t) => {
  const target = { provider: 'fish', voice: { language: 'zh-CN', providerVoiceId: 'actor' } };
  const input = { text: line, rate: 1, format: DEFAULT_FORMAT };
  const maxRequestBytes = prepareSpeech(target, { ...input, reading: { start: 0, marks: [], expression: { emotion: 'calm' } } })!.requestBytes;
  const f = await fixture(t, { maxRequestBytes });
  const { fits } = f.diffs.constraints(f.book.id, f.token.cast_revision_id);
  assert.equal(fits(f.firstLine, line), true);
  assert.equal(fits({ ...f.firstLine, expression: quiet }, line), false);
  f.edit(quiet);
  const pieces = f.review().parts.filter((p) => p.expression?.volume === 'soft');
  const draft = f.store.drafts.heads(f.book.id).draft_id;
  const compiled = f.store.compile(f.store.base(f.book.id, 1), draft);
  assert.deepEqual(compiled.parts.filter((p) => p.expression?.volume === 'soft').map((p) => [p.start, p.end]),
    pieces.map((p) => [p.start, p.end]), 'the lazy provider limits agree with the explicit preview constraints');
  assert.ok(pieces.length > 1);
  assert.equal(pieces.map((part) => part.text).join(''), line);
  const bytes = pieces.map((part) => prepareSpeech(target, { ...input, text: part.text,
    reading: { start: part.start, marks: [], expression: quiet } })!.requestBytes);
  assert.ok(bytes.every((n) => n <= maxRequestBytes));
  const [chapter] = f.preview().chapters;
  assert.deepEqual([chapter.reuse, chapter.replace, chapter.missing, chapter.retire], [2, 0, pieces.length, 1]);
  assert.equal(chapter.estimates.find((e) => e.unit === 'credits')?.max, bytes.reduce((sum, n) => sum + n, 0));
  assert.equal(f.calls.length, 0);
});

test('a new cast cannot inherit a different plan by matching text and part digest alone', async (t) => {
  const f = await fixture(t);
  f.edit(quiet);
  const draft = f.store.drafts.heads(f.book.id).draft_id;
  const changed = f.store.compile(f.original, draft);
  assert.equal(changed.parts[f.firstLine.position]!.part_digest, f.firstLine.part_digest);
  f.store.advance(changed);
  const next = f.publishCast('reader');
  const preview = f.preview({ publishedOnly: true, purpose: 'regenerate', character_id: 'lead' });
  const target = f.db.prepare("SELECT json_extract(operations_json, '$[0].planId') AS plan FROM tts_plan_diffs WHERE id=?")
    .get(preview.diff_id);
  assert.equal(target?.plan, changed.id, 'before the first manifest, regeneration follows the published head');
  const current = f.store.ensureCurrent(f.book.id, 1, next.cast_revision_id!, f.token.analysis_revision_id);
  assert.equal(current.plan.id, changed.id);
  assert.equal(f.audio.lookup(f.key(current.manifest!)), null);
  assert.ok(f.audio.lookup(f.key(f.original)));
});

test('published-only regeneration ignores drafts but requires proof for untouched dialogue', async (t) => {
  const f = await fixture(t);
  f.edit(quiet);
  const regenerate = () => f.preview({ purpose: 'regenerate', publishedOnly: true, character_id: null });
  const diff = regenerate();
  assert.equal(diff.chapters[0]!.reuse, 2);
  const job = await f.finish(f.apply(diff.diff_id)!);
  assert.equal(job.status, 'ready', JSON.stringify(job));
  assert.equal(f.active().plan_id, f.original.plan_id);
  assert.equal(f.store.drafts.input(f.book.id, 1, f.token.analysis_revision_id).expressions?.length ?? 0, 0);
  assert.equal(f.preview().chapters[0]!.replace, 1);
  for (const column of ['render_digest', 'applied_digest', 'model_key']) {
    f.db.exec('SAVEPOINT missing_proof');
    f.db.prepare(`UPDATE tts_manifest_entries SET ${column}=NULL WHERE manifest_id=? AND position=?`)
      .run(f.active().id, f.firstLine.position);
    assert.throws(regenerate, { code: 'range_dependency' });
    f.db.exec('ROLLBACK TO missing_proof; RELEASE missing_proof');
  }
});

test('cross-plan migration verifies the inherited actual voice and freezes its render evidence', async (t) => {
  const f = await fixture(t);
  f.publishCast('reader');
  const inherited = f.active();
  assert.ok(f.audio.lookup(f.key(inherited))?.inherited);
  f.edit(quiet);
  const diff = f.preview();
  assert.equal(diff.chapters[0]!.replace, 1, 'the inherited Fish member would apply the expression');
  f.db.prepare('UPDATE tts_manifest_entries SET applied_digest=NULL WHERE manifest_id=? AND position<>?')
    .run(inherited.id, f.firstLine.position);
  assert.throws(() => f.apply(diff.diff_id), { code: 'diff_stale' });
  assert.equal(f.active().id, inherited.id);
  assert.equal(f.calls.length, 0);
});

test('voice replacement must remap the expression for the actual fallback before publication', async (t) => {
  const f = await fixture(t, { actor: 'plain-reader' });
  f.edit(quiet);
  assert.equal(f.apply(f.preview().diff_id), null);
  const before = f.active();
  const plan = f.store.load(before.plan_id);
  const chapter = { ...f.token, chapter_ordinal: 1, plan_revision_id: plan.id, manifest_id: before.id, format: DEFAULT_FORMAT };
  const anchors = plan.parts.map(({ source, start, end, character_id }) => ({ ...chapter, source, start, end, character_id }));
  const input = { chapter, anchors, role: null, id: randomUUID(), jobId: randomUUID(), previousVoiceId: 'plain-reader' };
  const target = withImmediateTransaction(f.db, () => f.diffs.startReplacement(input));
  for (const anchor of anchors) {
    const source = anchor.source === 'text' ? text : '桥边';
    const natural = prepareSpeech({ provider: 'fish', voice: { language: 'zh-CN', providerVoiceId: 'actor' } },
      { text: source.slice(anchor.start, anchor.end), format: DEFAULT_FORMAT, rate: 1 })!;
    const key = { ...anchor, ...target };
    const lease = f.audio.reserve(key)!;
    assert.ok(lease);
    try {
      assert.ok(f.audio.put(key, { ...natural, actualVoiceId: 'actor', accountId: 'fish',
        roleKey: 'null', audio: wav(600), contentType: 'audio/wav' }, lease));
    } finally {
      lease.release();
    }
  }
  assert.throws(() => withImmediateTransaction(f.db, () =>
    f.diffs.completeReplacement({ ...input, target, actualVoiceId: 'actor' })), { code: 'diff_stale' });
  assert.equal(f.active().id, before.id);
});

test('staging cannot publish a cached calm request for a soft line', async (t) => {
  const f = await fixture(t);
  f.edit(quiet);
  const jobId = f.apply(f.preview().diff_id)!;
  const staged = f.db.prepare('SELECT target_manifest_id FROM audio_job_chapters WHERE job_id=?').get(jobId)!;
  const target = f.store.manifest(String(staged.target_manifest_id));
  assert.equal(f.audio.lookup(f.key(target)), null);
  assert.ok(f.audio.copyPart(f.key(f.original), f.key(target), false));
  const job = await f.finish(jobId);
  assert.equal(job.status, 'failed', JSON.stringify(job));
  assert.equal(job.error, 'diff_stale');
  assert.equal(f.active().id, f.original.id);
  assert.equal(f.calls.length, 0);
});
