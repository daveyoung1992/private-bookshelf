import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { AiProviderError, readingInputs, type AiChapterResult } from '../src/analysis/ai-provider.ts';
import { parseReading } from '../src/analysis/reading-hints.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters, withImmediateTransaction } from '../src/db.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { handleReadingAdmin } from '../src/tts/admin-reading-plan.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { getAdminChapterMedia } from '../src/tts/admin-chapter-media.ts';
import { ChapterReprocess } from '../src/tts/chapter-reprocess.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ReadingPlanDiffs } from '../src/tts/reading-plan-diff.ts';
import { PlanConflict, ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { ReadingSessions } from '../src/tts/reading-sessions.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { TtsProviderError } from '../src/tts/transport.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const quote = '“请看这张地图。\n明早从东门出发。先去河边。\n我在桥头等你。”';
const text = `草叶上有露水。\n${quote}\n风吹进窗。\n“好。”`;
const start = text.indexOf(quote), end = start + quote.length;
const single = { start: 1, end: 1, mode: 'update', force: false, confirm: true };
const voice = (id: string) => ({ id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: id });
async function until<T>(read: () => T, done: (data: T) => boolean) {
  for (let i = 0; i < 400; i++) {
    const data = read();
    if (done(data)) return data;
    await delay(15);
  }
  assert.fail(JSON.stringify(read()));
}
async function fixture(t: TestContext) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  const admin = findUserByUsername(db, 'admin')!;
  const book = createBook(db, { title: '地图', language: 'zh-CN', chapters: [1,2,3].map(i => ({ title: `清晨${i}`, text })) }).id;
  const chapters = listChapters(db, book);
  const ai = new AiJobs(db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', structured: true, modelId: 'model', connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }) });
  const services: ChapterReprocess[] = [];
  let queue: AudioJobs | undefined;
  t.after(() => {
    for (const service of services) service.close();
    queue?.close(); ai.close(); db.close();
  });
  const task = ai.start(book, admin.id);
  await until(() => ai.get(task.id), j => j?.status === 'ready');
  const revision = ai.saveRevision(task.id, { userId: admin.id, publish: true, baseRevisionId: null,
    characters: [{ id: 'lead', name: '林明', aliases: ['小林','邻居'] }, { id: 'other', name: '小方', aliases: ['邻居'] }],
    dialogue: chapters.map(ch => ({ chapterId: ch.id, start: text.lastIndexOf('“'), end: text.length, characterId: 'lead' })),
  })!;
  const settings = new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS: JSON.stringify([
    { id: 'local', label: 'Local', provider: 'qwen', local: true, base_url: 'http://localhost:1234',
      voices: [voice('reader'), voice('actor'), voice('local-actor')] },
  ]) });
  const audio = new SharedAudio(db, ':memory:', { capacityBytes: 16_777_216, minimumFreeBytes: 0 });
  const store = new ReadingPlanStore(db, audio, ai);
  const cast = new BookCast(db, ai, settings);
  cast.attachReadingPlans(store);
  cast.saveDraft(book, { content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'reader',
    assignments: [{ character_id: 'lead', voice_id: 'actor' }, { character_id: 'other', voice_id: 'actor' }],
    fallback: 'sentence' }, { publish: true });
  const token = cast.publishedToken(book)!;
  const diffs = new ReadingPlanDiffs(store, cast, settings);
  const controls = { speaker: '阿明', failAt: 0, denied: false, failAudio: false };
  const calls: number[] = [], renders: string[] = [];
  const router = new ManagedTtsRouter(db, settings, { async synthesize(_a, request) {
    renders.push(request.text);
    if (controls.failAudio) throw new TtsProviderError('invalid_input', { delivery: 'rejected', scope: 'input' });
    return { provider: request.prepared!.provider, contentType: 'audio/wav',
      audio: buildSineWav({ sampleRate: 24000, durationMs: 60, frequencyHz: 300 + renders.length }) };
  } });
  const player = new CastAudio(audio, router);
  const jobs = new AudioJobs(db, cast, { autoStart: false, storageEnabled: () => true,
    render: r => player.renderJob(r), lookupSharedAudio: key => audio.lookup(key),
    assertPlanDiffCurrent: (job, id, ch) => diffs.check(job, id, ch),
    onPlanChapterComplete: (job, id, ch) => diffs.check(job, id, ch, true),
    onPlanDiffDiscard: (job, id) => diffs.discard(job, id),
  });
  const analyzer = {
    assertReplacementAuthorized() { if (controls.denied) throw new PlanConflict('book_not_authorized'); },
    async analyzeReplacement(id: string, ordinal: number, signal: AbortSignal): Promise<AiChapterResult> {
      signal.throwIfAborted();
      assert.equal(db.isTransaction, false);
      assert.equal(id, book);
      calls.push(ordinal);
      if (controls.failAt === ordinal) throw new AiProviderError('quota');
      const chapter = chapters[ordinal - 1]!;
      return { characters: [{ name: '阿明', aliases: ['小林'], gender: 'unknown', age: null, personality: [], confidence: null, evidence: [] }],
        dialogue: [{ start, end, quote, character_name: controls.speaker },
          { start: text.lastIndexOf('“'), end: text.length, quote: '“好。”', character_name: '林明' }],
        reading: readingInputs(chapter).map(input => parseReading({ breaks: [], pronunciations: [], expressions: [] }, chapter, input)),
        usage: { calls: 1, input_tokens: 100, output_tokens: 10, total_tokens: 110 } };
    },
  };
  queue = jobs;
  const restart = () => {
    const service = new ChapterReprocess(diffs, jobs, analyzer);
    services.push(service);
    return service;
  };
  const service = restart();
  const run = (input = single, target = service) => {
    target.start(admin, book, input);
    jobs.startScheduler();
    return until(() => target.get(book)!, j => ['ready','failed'].includes(j.status));
  };
  const active = (ordinal = 1) => store.active(store.base(book, ordinal), token.cast_revision_id)!;
  const review = (ordinal = 1) => handleReadingAdmin(diffs, jobs, ai, admin, book, 'GET', [], {},
    new URLSearchParams({ chapter_ordinal: String(ordinal) })).data as {
      analysis_pending_audio: boolean; plan_revision_id: string | null; manifest_id: string | null;
      status: string; review_digest: string; parts: Array<{ start: number; end: number; character_id: string | null; source: string }>;
    };
  return { admin, ai, db, book, store, cast, token, diffs, audio, jobs, controls, service, analyzer, calls, renders, run, active, restart, review };
}

test('missed long dialogue uses one known alias, keeps chapter voices and old sessions, rollback restores attribution', async t => {
  const f = await fixture(t);
  const local = { narration_voice_id: 'reader', assignments: [{ character_id: 'lead', voice_id: 'local-actor' }] };
  const seed = f.diffs.preview(f.admin, f.book, { start: 1, end: 1, purpose: 'regenerate', chapterCast: local });
  const id = f.diffs.apply(f.admin, f.book, seed.diff_id, f.jobs).job_id!;
  f.jobs.startScheduler();
  await until(() => f.jobs.get(id), j => j?.status === 'ready');
  const old = f.active();
  const adjacent = f.store.ensureCurrent(f.book, 2, f.token.cast_revision_id, f.token.analysis_revision_id);
  const sessions = new ReadingSessions(f.store);
  const open = (playbackId: string) => {
    const range = { chapter_ordinal: 1, content_version: 1, source: 'text' as const, start: 0, end: text.length };
    f.cast.planReaderChapter(f.admin, f.book, range, playbackId);
    return sessions.open({ bookId: f.book, userId: f.admin.id, playbackId, ordinal: 1, mode: 'cast' }, range, {}, true,
      { id: f.token.cast_revision_id, cacheable: true, analysisId: f.token.analysis_revision_id });
  };
  const playbackId = randomUUID();
  open(playbackId);
  f.renders.length = 0;
  const job = await f.run();
  assert.equal(job.status, 'ready', JSON.stringify([job, f.jobs.list()]));
  assert.deepEqual(f.calls, [1]);
  assert.deepEqual(f.cast.publishedToken(f.book), f.token);
  assert.equal(f.active(2).id, adjacent.manifest!.id);
  assert.deepEqual(f.cast.manifestCast(f.active().id), local);
  assert.equal(f.store.manifest(old.id).state, 'retained');
  assert.equal(open(playbackId).manifest!.id, old.id);
  const next = open(randomUUID());
  const parts = next.plan.parts.filter(p => p.source === 'text' && p.start >= start && p.end <= end);
  assert.equal(parts.length, 4);
  assert.equal(f.renders.length, parts.length);
  const changes = f.service.details(f.book)!.chapters[0]!.changes;
  assert.equal(changes.added, 1);
  assert.equal(changes.reassigned, 0);
  assert.equal(changes.reuse + changes.replace + changes.missing, next.plan.parts.length);
  for (const p of parts) {
    assert.equal(p.character_id, 'lead');
    assert.equal(f.audio.lookup(f.store.key(f.active(), p))?.actual_voice_id, 'local-actor');
    const r = { ...f.token, chapter_ordinal: 1, source: p.source, start: p.start, end: p.end };
    assert.equal(f.cast.resolveReaderSegment(f.admin, f.book, r, playbackId).parts[0]!.character_id, null);
    assert.equal(f.cast.resolveSharedSegment(f.admin, f.book, r).parts[0]!.character_id, 'lead');
  }
  assert.equal(f.store.compile(f.store.base(f.book, 1)).id, next.plan.id);
  withImmediateTransaction(f.db, () => f.diffs.rollback(f.book, 1, f.store.head(next.plan)!.generation, old.plan_id, old.id));
  assert.equal(f.active().id, old.id);
  assert.equal(open(randomUUID()).plan.id, old.plan_id);
  assert.equal(f.store.head(next.plan)!.plan_id, old.plan_id);
  assert.equal(f.store.compile(f.store.base(f.book, 1)).id, next.plan.id);
  assert.equal(f.review().analysis_pending_audio, true);
});

test('analysis-only results are immediately reviewable without audio or a diff and ambiguous aliases remain unassigned', async t => {
  const f = await fixture(t);
  f.controls.speaker = '邻居';
  const job = await f.run({ ...single, mode: 'analysis' });
  assert.equal(job.status, 'ready', JSON.stringify(job));
  assert.equal(f.active(), undefined);
  assert.equal(f.store.head(f.store.base(f.book, 1)), undefined);
  assert.equal(f.renders.length, 0);
  assert.equal(f.service.details(f.book)!.chapters[0]!.diff_id, null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM tts_plan_diffs').get()!.n, 0);
  const review = f.review();
  assert.equal(review.status, 'ready');
  assert.equal(review.analysis_pending_audio, true);
  assert.equal(review.plan_revision_id, null);
  assert.ok(review.parts.some(p => p.start === text.lastIndexOf('“') && p.character_id === 'lead'));
  assert.deepEqual(f.calls, [1]);
  const audio = { ...single, mode: 'audio' };
  assert.equal(f.service.preview(f.admin, f.book, audio).chapters[0]!.ai_chars, 0);
  assert.equal((await f.run(audio)).status, 'ready');
  assert.equal(f.store.revisionDialogue(f.active().plan_id, f.token.analysis_revision_id)![0]!.characterId, null);
  assert.equal(f.review().analysis_pending_audio, false);
  assert.deepEqual(f.calls, [1]);
});

test('analysis then audio delta only records changed parts, persists across restart and keeps the old session playable', async t => {
  const f = await fixture(t);
  const local = { narration_voice_id: 'reader', assignments: [{ character_id: 'lead', voice_id: 'local-actor' }] };
  const seed = f.diffs.preview(f.admin, f.book, { start: 1, end: 1, purpose: 'regenerate', chapterCast: local });
  const seedId = f.diffs.apply(f.admin, f.book, seed.diff_id, f.jobs).job_id!;
  f.jobs.startScheduler();
  await until(() => f.jobs.get(seedId), job => job?.status === 'ready');
  const audioOnly = { ...single, mode: 'audio' };
  assert.equal((await f.run({ ...audioOnly, start: 2, end: 2 })).status, 'ready');
  const old = f.active();
  const adjacent = f.active(2);
  const oldObjects = f.store.readySnapshot(old);
  const adjacentObjects = f.store.readySnapshot(adjacent);
  const sessions = new ReadingSessions(f.store);
  const open = (playbackId: string) => {
    const range = { chapter_ordinal: 1, content_version: 1, source: 'text' as const, start: 0, end: text.length };
    f.cast.planReaderChapter(f.admin, f.book, range, playbackId);
    return sessions.open({ bookId: f.book, userId: f.admin.id, playbackId, ordinal: 1, mode: 'cast' }, range, {}, true,
      { id: f.token.cast_revision_id, cacheable: true, analysisId: f.token.analysis_revision_id });
  };
  const playbackId = randomUUID();
  assert.equal(open(playbackId).manifest!.id, old.id);
  f.renders.length = 0;
  // A preview of the old analysis must expire logically even when the playback head is unchanged.
  f.service.preview(f.admin, f.book, audioOnly);
  const analyzed = await f.run({ ...single, mode: 'analysis' });
  assert.equal(analyzed.status, 'ready');
  assert.equal(f.service.details(f.book)!.chapters[0]!.changes.added, 1);
  assert.deepEqual(f.calls, [1]);
  assert.equal(f.renders.length, 0);
  assert.equal(f.active().id, old.id);
  assert.deepEqual(f.store.readySnapshot(old), oldObjects);
  const view = f.review();
  assert.equal(view.manifest_id, old.id);
  assert.equal(view.plan_revision_id, old.plan_id);
  assert.equal(view.analysis_pending_audio, true);
  const lines = view.parts.filter(p => p.source === 'text' && p.start >= start && p.end <= end);
  assert.equal(lines.length, 4);
  assert.ok(lines.every(p => p.character_id === 'lead'));
  assert.throws(() => f.service.start(f.admin, f.book, audioOnly, true), { code: 'diff_stale' });

  f.service.close();
  const recovered = f.restart();
  const estimate = recovered.preview(f.admin, f.book, audioOnly).chapters[0]!;
  assert.equal(estimate.ai_chars, 0);
  assert.equal(estimate.replace! + estimate.missing!, lines.length);
  assert.equal(estimate.reuse, view.parts.length - lines.length);
  assert.equal(f.renders.length, 0);
  recovered.start(f.admin, f.book, audioOnly, true);
  const done = await until(() => recovered.get(f.book)!, job => ['ready','failed'].includes(job.status));
  assert.equal(done.status, 'ready', JSON.stringify(done));
  assert.deepEqual(f.calls, [1]);
  assert.equal(f.renders.length, lines.length);
  const next = f.active();
  assert.deepEqual(f.cast.manifestCast(next.id), local);
  for (const line of lines) {
    const key = f.store.key(next, { ...line, source: 'text' });
    assert.equal(f.audio.lookup(key)?.actual_voice_id, 'local-actor');
  }
  for (const part of f.store.load(next.plan_id).parts) {
    if (part.source === 'text' && part.start >= start && part.end <= end) continue;
    const previous = oldObjects.find(p => p.source === part.source && p.start === part.start && p.end === part.end);
    assert.ok(previous);
    assert.equal(f.store.objectHash(next, part), previous.hash);
  }
  assert.equal(f.review().analysis_pending_audio, false);
  assert.equal(f.review().review_digest, view.review_digest);
  assert.equal(f.active(2).id, adjacent.id);
  assert.deepEqual(f.store.readySnapshot(adjacent), adjacentObjects);
  assert.equal(f.store.manifest(old.id).state, 'retained');
  assert.equal(open(playbackId).manifest!.id, old.id);
  assert.deepEqual(f.store.readySnapshot(old), oldObjects);
  assert.equal(open(randomUUID()).manifest!.id, next.id);
});

test('full audio regeneration consumes the latest analysis, rejects expired estimates and leaves analysis readable on failure or cancellation', async t => {
  const f = await fixture(t);
  const audioOnly = { ...single, mode: 'audio' };
  const local = { narration_voice_id: 'reader', assignments: [{ character_id: 'lead', voice_id: 'local-actor' }] };
  const seed = f.diffs.preview(f.admin, f.book, { start: 1, end: 1, purpose: 'regenerate', chapterCast: local });
  const seedId = f.diffs.apply(f.admin, f.book, seed.diff_id, f.jobs).job_id!;
  f.jobs.startScheduler();
  await until(() => f.jobs.get(seedId), job => job?.status === 'ready');
  const old = f.active();
  const prior = f.store.readySnapshot(old);
  assert.equal((await f.run({ ...single, mode: 'analysis' })).status, 'ready');
  const first = f.review().review_digest;
  f.controls.speaker = '小方';
  assert.equal((await f.run({ ...single, mode: 'analysis' })).status, 'ready');
  const latest = f.review();
  assert.notEqual(latest.review_digest, first);
  const corrected = latest.parts.filter(p => p.source === 'text' && p.start >= start && p.end <= end);
  assert.equal(corrected.length, 4);
  assert.ok(corrected.every(p => p.character_id === 'other'));
  const full = { ...audioOnly, force: true };
  const estimate = f.service.preview(f.admin, f.book, full).chapters[0]!;
  assert.equal(estimate.ai_chars, 0);
  assert.equal(estimate.reuse, 0);
  assert.equal(estimate.replace! + estimate.missing!, latest.parts.length);
  f.db.prepare('UPDATE tts_reprocess_previews SET expires=0 WHERE book_id=?').run(f.book);
  assert.throws(() => f.service.start(f.admin, f.book, full, true), { code: 'diff_stale' });
  f.controls.failAudio = true;
  f.service.preview(f.admin, f.book, full);
  const failed = await f.run(full);
  assert.equal(failed.status, 'failed');
  assert.equal(f.active().id, old.id);
  assert.deepEqual(f.store.readySnapshot(old), prior);
  assert.equal(f.review().review_digest, latest.review_digest);
  assert.equal(f.review().analysis_pending_audio, true);
  const failedAudioId = String(f.service.details(f.book)!.chapters[0]!.audio_job_id);
  assert.equal(f.jobs.action(failedAudioId, 'cancel').status, 'canceled');
  assert.equal(f.active().id, old.id);
  assert.deepEqual(f.store.readySnapshot(old), prior);
  assert.equal(f.review().review_digest, latest.review_digest);
  f.controls.failAudio = false;
  f.renders.length = 0;
  f.service.preview(f.admin, f.book, full);
  const ready = await f.run(full);
  assert.equal(ready.status, 'ready', JSON.stringify(ready));
  assert.equal(ready.id, failed.id);
  assert.equal(f.renders.length, latest.parts.length);
  assert.deepEqual(f.calls, [1,1]);
  assert.equal(f.review().analysis_pending_audio, false);
  assert.deepEqual(f.cast.manifestCast(f.active().id), {
    ...local, assignments: [...local.assignments, { character_id: 'other', voice_id: 'actor' }],
  });
  for (const line of corrected) {
    assert.equal(f.audio.lookup(f.store.key(f.active(), { ...line, source: 'text' }))?.actual_voice_id, 'actor');
  }
});

test('opening a chapter while a real range analysis is running does not parse the task digest as JSON', async t => {
  const f = await fixture(t);
  const range = { ...single, end: 2 };
  const original = f.analyzer.analyzeReplacement.bind(f.analyzer);
  const checked: number[] = [];
  f.analyzer.analyzeReplacement = async (book, ordinal, signal) => {
    const current = getAdminChapterMedia(f.diffs, book, ordinal);
    assert.equal(current.can_delete, false);
    if (ordinal === 2) {
      const done = getAdminChapterMedia(f.diffs, book, 1);
      assert.equal(done.analysis.ready, true);
      assert.equal(done.status, 'complete');
    }
    checked.push(ordinal);
    return original(book, ordinal, signal);
  };
  const result = await f.run(range);
  assert.deepEqual(checked, [1, 2]);
  assert.equal(result.status, 'ready');
  assert.deepEqual(f.calls, [1, 2]);
});

test('inclusive range retries only unfinished chapters, audio-only fills missing clips or forces full regeneration', async t => {
  const f = await fixture(t);
  f.controls.failAt = 2;
  const range = { ...single, end: 3 };
  assert.equal(f.service.get(f.book), null);
  assert.throws(() => f.service.start(f.admin, f.book, { ...single, confirm: false }), { code: 'invalid_selection' });
  assert.throws(() => f.service.start(f.admin, f.book, { ...single, end: 4 }), { code: 'invalid_selection' });
  const first = await f.run(range);
  assert.equal(first.error, 'quota', JSON.stringify(first));
  assert.equal(first.completed, 1);
  const old = f.active().id;
  f.controls.failAt = 0;
  const done = await f.run(range);
  assert.equal(done.id, first.id);
  assert.equal(done.completed, 3);
  assert.equal(f.active().id, old);
  assert.deepEqual(f.calls, [1,2,2,3]);
  f.renders.length = 0;
  const audio = { ...single, mode: 'audio' };
  assert.equal(f.service.preview(f.admin, f.book, audio).chapters[0]!.chars, 0);
  assert.equal((await f.run(audio)).status, 'ready');
  assert.equal(f.renders.length, 0);
  assert.equal((await f.run({ ...audio, force: true })).status, 'ready');
  assert.equal(f.renders.length, f.store.load(f.active().plan_id).parts.length);
  assert.deepEqual(f.calls, [1,2,2,3]);
});

test('restart follows the durable audio job, rejects overlapping work and fences revoked authorization', async t => {
  const f = await fixture(t);
  const old = f.store.ensureCurrent(f.book, 1, f.token.cast_revision_id, f.token.analysis_revision_id).manifest!;
  f.service.start(f.admin, f.book, single);
  assert.throws(() => f.service.start(f.admin, f.book, single), { code: 'regeneration_overlap' });
  await until(() => f.jobs.list(), list => list.length === 1);
  f.service.close();
  f.controls.denied = true;
  const recovered = f.restart();
  recovered.recover();
  f.jobs.startScheduler();
  await until(() => recovered.get(f.book), job => job?.status === 'failed');
  assert.equal(f.active().id, old.id);
  assert.equal(f.renders.length, 0);
  assert.deepEqual(f.calls, [1]);
});

test('AiJobs replacement uses the numbered dialogue parser and bills the mocked response once', async t => {
  const f = await fixture(t);
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const prompt = JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content);
    const output = { characters: [{ name: '小林', evidence: [{ passage: prompt.passages[0].id, quote: '露水' }] }],
      dialogue: prompt.dialogueTargets.map(({ id }: { id: number }) => ({ id, speaker: '小林', tags: ['轻声'] })),
      reading: { breaks: [], pronunciations: [], expressions: [] } };
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } });
  });
  f.analyzer.analyzeReplacement = f.ai.analyzeReplacement.bind(f.ai);
  const preview = f.service.preview(f.admin, f.book, { ...single, confirm: false });
  assert.equal(preview.chapters.length, 1);
  assert.equal(request.mock.callCount(), 0);
  assert.equal(f.store.head(f.store.base(f.book, 1)), undefined);
  const job = await f.run();
  assert.equal(job.status, 'ready', JSON.stringify(job));
  assert.equal(request.mock.callCount(), 1);
  assert.equal(f.db.prepare('SELECT sum(total_tokens) n FROM ai_analysis_usage').get()!.n, 230);
  const parts = f.store.load(f.active().plan_id).parts.filter(p => p.source === 'text' && p.start >= start && p.end <= end);
  assert.equal(parts.length, 4);
  assert.ok(parts.every(p => p.character_id === 'lead' && p.expression?.volume === 'soft'));
});

test('a changed chapter head invalidates a confirmed preview without sending book text', async t => {
  const f = await fixture(t);
  f.service.preview(f.admin, f.book, single);
  f.store.ensureCurrent(f.book, 1, f.token.cast_revision_id, f.token.analysis_revision_id);
  assert.throws(() => f.service.start(f.admin, f.book, single), { code: 'diff_stale' });
  assert.equal(f.service.get(f.book), null);
  assert.deepEqual(f.calls, []);
});

test('failed synthesis retains the old audio and an explicit retry continues the same revision', async t => {
  const f = await fixture(t);
  assert.equal((await f.run({ ...single, mode: 'audio' })).status, 'ready');
  const old = f.active();
  f.controls.failAudio = true;
  const failed = await f.run();
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(f.active().id, old.id);
  for (const part of f.store.load(old.plan_id).parts) assert.ok(f.audio.lookup(f.store.key(old, part)));
  assert.doesNotMatch(JSON.stringify(f.service.details(f.book)), /never expose|地图/);
  f.controls.failAudio = false;
  assert.equal(f.service.preview(f.admin, f.book, single).chapters[0]!.conflict, false);
  const retried = await f.run();
  assert.equal(retried.status, 'ready', JSON.stringify(retried));
  assert.equal(retried.id, failed.id);
  assert.notEqual(f.active().id, old.id);
  assert.deepEqual(f.calls, [1]);
});

test('revoked administrator and obsolete response cannot publish or enqueue audio', async t => {
  const f = await fixture(t);
  const initial = f.store.ensureCurrent(f.book, 1, f.token.cast_revision_id, f.token.analysis_revision_id);
  const response = f.analyzer.analyzeReplacement;
  f.analyzer.analyzeReplacement = async (...args) => {
    const result = await response(...args);
    f.db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(f.admin.id);
    return result;
  };
  const failed = await f.run();
  assert.equal(failed.error, 'admin_required');
  assert.equal(f.jobs.list().length, 0);
  assert.equal(f.active().id, initial.manifest!.id);
  assert.throws(() => f.service.start(f.admin, f.book, single), { code: 'admin_required' });
});

test('recovering staged work after a restart does not request AI again or advance the next chapter early', async t => {
  const f = await fixture(t);
  f.service.start(f.admin, f.book, { ...single, end: 2 });
  await until(() => f.jobs.list(), list => list.length === 1);
  assert.deepEqual(f.calls, [1]);
  assert.equal(f.active(), undefined);
  f.service.close();
  const service = f.restart();
  service.recover();
  f.jobs.startScheduler();
  const result = await until(() => service.get(f.book)!, job => job.status === 'ready' || job.status === 'failed');
  assert.equal(result.completed, 2, JSON.stringify(result));
  assert.deepEqual(f.calls, [1,2]);
  assert.equal(f.active(3), undefined);
});

test('cost growth pauses before synthesis and confirming the revised estimate reuses the AI result', async t => {
  const f = await fixture(t);
  const initial = f.store.ensureCurrent(f.book, 1, f.token.cast_revision_id, f.token.analysis_revision_id);
  const preview = f.service.preview(f.admin, f.book, single);
  const before = preview.chapters[0]!;
  const replacement = f.analyzer.analyzeReplacement;
  f.analyzer.analyzeReplacement = async (...args) => {
    const result = await replacement(...args);
    result.dialogue[0] = { start: 1, end: 4, quote: text.slice(1,4), character_name: '小方' };
    return result;
  };
  const first = await f.run();
  assert.equal(first.error, 'confirmation_required', JSON.stringify(first));
  assert.equal(f.active().id, initial.manifest!.id);
  assert.equal(f.renders.length, 0);
  const estimate = f.service.preview(f.admin, f.book, single).chapters[0]!;
  assert.equal(estimate.ai_chars, 0);
  assert.ok(estimate.estimates!.find(e => e.unit === 'requests')!.max > before.estimates!.find(e => e.unit === 'requests')!.max);
  const result = await f.run();
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.deepEqual(f.calls, [1]);
});

test('admin HTTP preview, confirm and polling use the same staged operation and existing AI usage ledger', async t => {
  const pass = randomUUID();
  const aiHost = 'http://127.0.0.1:55147/v1';
  const fetch = globalThis.fetch;
  let analyses = 0, recordings = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    if (String(url) === `${aiHost}/chat/completions`) {
      const prompt = JSON.parse(JSON.parse(String(options.body)).messages.at(-1).content);
      if (prompt.characters?.[0]?.character_id) {
        const characters = [{ character_id: prompt.characters[0].character_id, tier: 'main', identity: '主角' }];
        return Response.json({ choices: [{ message: { content: JSON.stringify({ characters, relations: [] }) } }],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 } });
      }
      analyses++;
      const output = { characters: [{ name: '小鱼', evidence: [{ passage: prompt.passages[0].id, quote: '小鱼' }] }],
        dialogue: analyses === 1 ? [] : prompt.dialogueTargets.map(({ id }: { id: number }) => ({ id, speaker: '小鱼', tags: ['轻声'] })),
        ...(analyses > 1 && { reading: { breaks: [], pronunciations: [], expressions: [] } }) };
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 } });
    }
    if (String(url) === 'https://api.fish.audio/v1/tts') {
      recordings++;
      return new Response(Uint8Array.from(buildSineWav({ sampleRate: 24000, durationMs: 100, frequencyHz: 440 })),
        { headers: { 'Content-Type': 'audio/wav' } });
    }
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return fetch(url, options);
  });
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: pass,
    PBS_AUDIO_MIN_FREE_BYTES: '0', PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'local', label: 'Fixture', local: true, base_url: aiHost,
      models: [{ id: 'model', label: 'Local', structured: true }] }]),
    TTS_FIXTURE_KEY: randomUUID(), PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'fish', label: 'Fish', provider: 'fish',
      local: false, api_key_env: 'TTS_FIXTURE_KEY', voices: [voice('reader'), voice('actor')] }]),
  });
  t.after(() => app.close());
  const token = await app.login('admin', pass);
  const book = createBook(app.db, { title: '水边', language: 'zh-CN', chapters: [{ title: '清晨', text: '小鱼说：“早安！”' }] });
  const call = async (path: string, body?: object, method = 'POST') => {
    const res = await app.request(path, auth(token, body ? jsonBody(body, { method }) : {}));
    const data = await res.json() as Record<string, any>;
    assert.ok(res.ok, `${path} ${res.status} ${JSON.stringify(data)}`);
    return data;
  };
  await call('/api/admin/ai/settings', { account_id: 'local', model_id: 'model' }, 'PUT');
  const { job } = await call('/api/admin/ai/jobs', { book_id: book.id });
  const path = `/api/admin/ai/jobs/${job.id}`;
  for (let i = 0; i < 200 && (await call(path)).job.status !== 'ready'; i++) await delay(15);
  const { revision } = await call(`${path}/result`, { publish: true, patch: {} }, 'PUT');
  const charactersPath = '/api/books/' + book.id + '/characters';
  for (let i = 0; i < 250 && (await call(charactersPath)).brief_status === 'pending'; i++) await delay(20);
  const people = await call(charactersPath);
  assert.equal(people.brief_status, 'ready');
  assert.equal(people.characters[0].identity, '主角');
  assert.equal(app.db.prepare("SELECT total_tokens FROM ai_usage_calls WHERE source='character_brief' AND status='succeeded'").get()!.total_tokens, 11);
  const character_id = app.bookCast.getAdmin(book.id).characters[0]!.id;
  app.bookCast.saveDraft(book.id, { analysis_revision_id: revision.id, content_version: 1, narration_voice_id: 'reader',
    fallback: 'sentence', assignments: [{ character_id, voice_id: 'actor' }] }, { publish: true });
  const api = `/api/admin/books/${book.id}/reprocess`;
  assert.equal(await call(api), null);
  const preview = await call(api, { ...single, confirm: false });
  assert.equal(preview.chapters[0].conflict, false);
  assert.equal(analyses, 1);
  const submit = async (input = single) => {
    const started = await call(api, input);
    assert.equal(started.status, 'running');
    let result = await call(api);
    for (let i = 0; i < 350 && ['running','waiting'].includes(result.status); i++) {
      await delay(20);
      result = await call(api);
    }
    assert.equal(result.id, started.id);
    return result;
  };
  const pending = await submit();
  // The original single narration request splits into a speaker prefix and a reply.
  assert.equal(pending.error, 'confirmation_required', JSON.stringify(pending));
  assert.equal(recordings, 0);
  const updated = await call(api, { ...single, confirm: false });
  assert.equal(updated.chapters[0].ai_chars, 0);
  const result = await submit();
  assert.equal(result.id, pending.id);
  assert.equal(result.status, 'ready', JSON.stringify(result));
  assert.equal(result.chapters[0].changes.added, 1);
  assert.equal(analyses, 2);
  assert.ok(recordings > 0);
  assert.equal(app.db.prepare('SELECT sum(total_tokens) n FROM ai_analysis_usage').get()!.n, 100);
  const reviewPath = `/api/admin/tts/books/${book.id}/reading-plan`;
  const review = await call(reviewPath);
  assert.ok(review.parts.some((p: { character_id: string }) => p.character_id === character_id));
  assert.equal(review.analysis_revision_id, revision.id);
  assert.equal(review.analysis_pending_audio, false);
  const beforeRecordings = recordings;
  const analysisOnly = { ...single, mode: 'analysis' };
  await call(api, { ...analysisOnly, confirm: false });
  assert.equal((await submit(analysisOnly)).status, 'ready');
  assert.equal(analyses, 3);
  assert.equal(recordings, beforeRecordings);
  const latest = await call(reviewPath);
  assert.equal(latest.analysis_pending_audio, true);
  assert.equal(latest.manifest_id, review.manifest_id);
  assert.notEqual(latest.review_digest, review.review_digest);
  const audioOnly = { ...single, mode: 'audio' };
  const estimate = await call(api, { ...audioOnly, confirm: false });
  assert.equal(estimate.chapters[0].ai_chars, 0);
  assert.equal(estimate.chapters[0].chars, 0);
  assert.equal((await submit(audioOnly)).status, 'ready');
  assert.equal(analyses, 3);
  assert.equal(recordings, beforeRecordings);
  assert.equal((await call(reviewPath)).analysis_pending_audio, false);
  assert.equal(app.db.prepare('SELECT sum(total_tokens) n FROM ai_analysis_usage').get()!.n, 150);
});
