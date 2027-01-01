import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook } from '../src/admin.ts';
import { initReadingHints } from '../src/analysis/reading-hints.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters } from '../src/db.ts';
import { executeRoleRecordings, previewRoleRecordings } from '../src/tts/admin-role-recordings.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { CastAudio } from '../src/tts/cast-audio.ts';
import { ListeningProgress } from '../src/tts/listening-progress.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ReadingPlanDiffs } from '../src/tts/reading-plan-diff.ts';
import { ReadingPlanStore, type Manifest, type PlanPart } from '../src/tts/reading-plan-store.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { TtsProviderError } from '../src/tts/transport.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const lines = ['天亮了。', '请进来。', '请坐。', '谢谢你。'];
const text = lines.join('\n');
const wav = (frequencyHz: number) => buildSineWav({ sampleRate: 24000, durationMs: 60, frequencyHz });
function fixture(t: TestContext) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:', PBS_DEMO_MODE: '1' }));
  initReadingHints(db);
  const admin = findUserByUsername(db, 'admin')!, reader = findUserByUsername(db, 'teen')!;
  const book = createBook(db, { title: '访客', language: 'zh-CN',
    chapters: Array.from({ length: 100 }, (_, i) => ({ title: `客厅${i + 1}`, text })) }).id;
  const chapters = listChapters(db, book);
  const analysis = { id: 'published-analysis', completedChapterIds: chapters.map(ch => ch.id), read: () => ({
    characters: ['lead', 'other'].map(id => ({ id, name: id, aliases: [], gender: null, age: null, personality: [], confidence: null, evidence: [] })),
    dialogue: chapters.flatMap(ch => lines.slice(1).map((quote, i) => ({ chapterId: ch.id, paragraphIndex: i + 1,
      endParagraphIndex: i + 1, quote, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length, characterId: i === 2 ? 'other' : 'lead' }))),
  }) };
  const ai = { getCastAnalysis: () => analysis };
  const settings = new ManagedTtsSettings(db, { PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'local', label: 'Local',
    provider: 'qwen', local: true, base_url: 'http://localhost:1234',
    voices: ['reader', 'actor', 'new', 'guest'].map(id => ({ id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: id })),
  }]) });
  const directory = mkdtempSync(join(tmpdir(), 'pbs-role-audio-'));
  const audio = new SharedAudio(db, ':memory:', { directory, capacityBytes: 16_777_216, minimumFreeBytes: 0 });
  const store = new ReadingPlanStore(db, audio, ai);
  const cast = new BookCast(db, ai, settings, { onPublish: (next, scope, prev) => store.inherit(next, prev, scope) });
  cast.attachReadingPlans(store);
  cast.saveDraft(book, { content_version: 1, analysis_revision_id: analysis.id, narration_voice_id: 'reader', fallback: 'sentence',
    assignments: [{ character_id: 'lead', voice_id: 'actor' }, { character_id: 'other', voice_id: 'guest' }] }, { publish: true });
  const diffs = new ReadingPlanDiffs(store, cast, settings);
  const calls: string[] = [];
  const controls = { fail: 0 };
  const router = new ManagedTtsRouter(db, settings, { async synthesize(_account, request) {
    calls.push(request.text);
    if (calls.length === controls.fail) throw new TtsProviderError('invalid_input', { delivery: 'rejected', scope: 'input' });
    return { provider: request.prepared!.provider, audio: wav(450 + calls.length), contentType: 'audio/wav' };
  } });
  const player = new CastAudio(audio, router);
  const jobs = new AudioJobs(db, cast, { autoStart: false, storageEnabled: () => true,
    render: r => player.renderJob(r), lookupSharedAudio: key => audio.lookup(key),
    assertPlanDiffCurrent: (job, id, chapter) => diffs.check(job, id, chapter),
    onPlanChapterComplete: (job, id, chapter) => diffs.check(job, id, chapter, true),
    onPlanDiffDiscard: (job, id) => diffs.discard(job, id),
  });
  jobs.rebasePlanRecordings = (jobId, admin) => diffs.rebaseRecordingsJob(admin, jobId, jobs);
  t.after(() => { jobs.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
  const token = () => cast.publishedToken(book)!.cast_revision_id;
  const active = (ordinal: number) => store.active(store.base(book, ordinal), token())!;
  const put = (m: Manifest, p: PlanPart) => {
    const voice = p.character_id === 'lead' ? 'actor' : p.character_id ? 'guest' : 'reader';
    // Originals predate render digests. Other roles must remain usable without re-rendering them.
    assert.ok(audio.putImmediate(store.key(m, p), { actualVoiceId: voice, provider: 'qwen', accountId: 'local',
      roleKey: JSON.stringify(p.character_id), audio: wav(300 + p.position), contentType: 'audio/wav' }));
  };
  const seed = (ordinal: number, count = 1) => {
    const { manifest: m, plan } = store.ensureCurrent(book, ordinal, token(), analysis.id);
    for (const p of plan.parts) if (p.source === 'text' && (p.character_id !== 'lead' || count-- > 0)) put(m!, p);
    return m!;
  };
  const snapshot = (m: Manifest) => store.load(m.plan_id).parts.filter(p => p.source === 'text')
    .map(p => audio.verifiedObjectHash(store.key(m, p)));
  const preview = (options: Record<string, unknown> = {}) => previewRoleRecordings(diffs, admin, book,
    { scope: 'all', expected_cast_revision_id: token(), character_id: 'lead', ...options });
  const execute = (diff_id: string, confirm_same_voice = false) => executeRoleRecordings(diffs, jobs, admin, book,
    { diff_id, confirm: true, confirm_same_voice });
  const finish = async (jobId: string) => {
    jobs.startScheduler();
    for (let i = 0; i < 300; i++) {
      const job = jobs.get(jobId)!;
      if (['ready', 'failed', 'superseded', 'canceled'].includes(job.status)) return job;
      await delay(10);
    }
    assert.fail(JSON.stringify(jobs.get(jobId)));
  };
  const listening = new ListeningProgress(db, { publish() {} });
  const listen = (ordinal: number, user = admin) => listening.report({ book_id: book, user_id: user.id, ordinal,
    session_id: 'session', content_version: 1, cast_revision_id: token() }, `lease-${ordinal}`, 'paused', { sequence: 1 });
  return { db, admin, reader, book, cast, settings, store, jobs, diffs, token, calls, controls, seed, active, snapshot, preview, execute, finish, listen, directory };
}

test('all recordings uses only verified role clips in chapters 1 and 100, preserving gaps, chapter cast and pinned originals', async t => {
  const f = fixture(t);
  const first = f.seed(1), last = f.seed(100, 2), otherOnly = f.seed(45, 0);
  const before = [first, last, otherOnly].map(f.snapshot);
  assert.equal(before[0]![2], null);
  f.db.prepare('INSERT INTO tts_manifest_cast VALUES(?,?,?)').run(first.id, 'reader', JSON.stringify([
    { character_id: 'lead', voice_id: 'actor' }, { character_id: 'other', voice_id: 'reader' },
  ]));
  const original = f.token();
  const preview = f.preview({ voice_id: 'new' });
  assert.equal(preview.chapter_count, 2);
  assert.equal(preview.segment_count, 3);
  assert.equal(preview.estimated_chars, lines[1]!.length * 2 + lines[2]!.length);
  assert.equal(preview.same_voice_count, 0);
  assert.equal(f.token(), original);
  assert.deepEqual(f.calls, []);
  assert.equal(f.jobs.list().length, 0);
  assert.throws(() => f.diffs.apply(f.admin, f.book, preview.diff_id, f.jobs), { code: 'diff_stale' });
  const result = f.execute(preview.diff_id);
  assert.deepEqual(f.execute(preview.diff_id), result);
  assert.equal(result.binding_saved, true);
  assert.notEqual(result.cast_revision_id, original);
  assert.deepEqual([1, 100, 45].map(i => f.snapshot(f.active(i))), before);
  const job = f.jobs.get(result.job_id)!;
  assert.deepEqual(job.selection, { kind: 'recordings', count: 2 });
  // A queued plan-diff re-recording still names its role; line targets are frozen per chapter once the worker plans it.
  assert.deepEqual(job.regeneration, { character_id: 'lead', character_name: 'lead' });
  assert.equal(job.current, undefined);
  assert.ok(!('chapter_start' in job) && !('chapter_end' in job));
  assert.deepEqual(f.db.prepare('SELECT ordinal FROM audio_job_chapters WHERE job_id=? ORDER BY ordinal').all(job.id).map(r => r.ordinal), [1, 100]);
  const done = await f.finish(job.id);
  assert.equal(done.status, 'ready', JSON.stringify(done));
  assert.equal(done.progress.segments_completed, 3);
  assert.deepEqual(f.calls, [lines[1], lines[1], lines[2]]);
  assert.equal(f.active(50), undefined);
  assert.deepEqual(f.snapshot(f.active(45)), before[2]);
  for (const [i, ordinal] of [1, 100].entries()) {
    const after = f.snapshot(f.active(ordinal));
    assert.equal(after[0], before[i]![0]);
    assert.notEqual(after[1], before[i]![1]);
    if (i === 0) assert.equal(after[2], null);
    else assert.notEqual(after[2], before[i]![2]);
    assert.equal(after[3], before[i]![3]);
  }
  assert.deepEqual(f.cast.manifestCast(f.active(1).id)?.assignments,
    [{ character_id: 'lead', voice_id: 'new' }, { character_id: 'other', voice_id: 'reader' }]);
  assert.deepEqual([first, last, otherOnly].map(f.snapshot), before);
  assert.deepEqual(f.execute(preview.diff_id), result);
});

test('chapter entry uses its ordinal, book entry uses this admin’s listening position and checks it again', async t => {
  const f = fixture(t);
  f.seed(1); f.seed(100, 2);
  f.listen(1, f.reader);
  const empty = f.preview({ scope: 'chapter' });
  assert.equal(empty.chapter_count, 0);
  assert.throws(() => f.execute(empty.diff_id), { code: 'no_recordings' });
  f.listen(100);
  const listening = f.preview({ scope: 'chapter' });
  assert.equal(listening.segment_count, 0);
  const opened = f.preview({ scope: 'chapter', chapter_ordinal: 1 });
  assert.equal(opened.same_voice_count, 0);
  assert.equal(opened.segment_count, 0);
  assert.throws(() => f.execute(opened.diff_id), { code: 'no_recordings' });
  assert.deepEqual(f.calls, []);
});

test('invalid, reclaimed, deleted and expired targets cannot trigger a binding change or a charge', t => {
  const f = fixture(t);
  const first = f.seed(1), original = f.token();
  const request = { voice_id: 'new' };
  const before = f.preview(request);
  const last = f.seed(100);
  assert.throws(() => f.execute(before.diff_id), { code: 'diff_stale' });
  const both = f.preview(request);
  f.db.prepare('UPDATE shared_audio_chapters SET reclaimed=1 WHERE id=?').run(last.storage_chapter_id);
  assert.throws(() => f.execute(both.diff_id), { code: 'diff_stale' });
  const one = f.preview(request);
  assert.equal(one.chapter_count, 1);
  f.db.prepare("DELETE FROM shared_audio_segments WHERE chapter_id=? AND actual_voice_id='actor'").run(first.storage_chapter_id);
  assert.throws(() => f.execute(one.diff_id), { code: 'diff_stale' });
  assert.equal(f.preview().segment_count, 0);
  const narration = f.preview({ character_id: null });
  assert.equal(narration.segment_count, 0);
  f.db.prepare('UPDATE tts_plan_diffs SET expires_at=0 WHERE id=?').run(narration.diff_id);
  assert.throws(() => f.execute(narration.diff_id, true), { code: 'diff_stale' });
  for (const bad of [{ scope: 'range' }, { chapter_ordinal: 1 }, { character_id: undefined }, { start: 1, end: 100 }])
    assert.throws(() => f.preview(bad), { code: 'invalid_selection' });
  assert.throws(() => previewRoleRecordings(f.diffs, f.reader, f.book, {}), { code: 'admin_required' });
  assert.equal(f.token(), original);
  assert.equal(f.jobs.list().length, 0);
  assert.deepEqual(f.calls, []);
});

test('group members already rendered by the target group require no paid regeneration', t => {
  const f = fixture(t);
  f.seed(1, 2);
  const group = f.settings.createGroup({ label: '替补', language: 'zh-CN', gender: 'neutral', listed: false,
    members: [{ voice_id: 'new' }, { voice_id: 'actor' }] });
  const preview = f.preview({ voice_id: group.id });
  assert.equal(preview.same_voice_count, 0);
  assert.equal(preview.segment_count, 0);
  assert.throws(() => f.execute(preview.diff_id), { code: 'no_recordings' });
  assert.deepEqual(f.calls, []);
});

test('a missing file, a corrupt object and an explicitly deleted chapter are excluded from the selection', t => {
  const f = fixture(t);
  const m = f.seed(1, 2);
  const before = f.snapshot(m);
  const all = f.preview();
  unlinkSync(join(f.directory, before[2]!));
  assert.throws(() => f.execute(all.diff_id, true), { code: 'no_recordings' });
  assert.equal(f.preview().segment_count, 0);
  writeFileSync(join(f.directory, before[1]!), 'broken');
  assert.equal(f.preview().segment_count, 0);
  const scope = { book_id: f.book, content_version: 1, chapter_ordinal: 1 };
  const media = f.store.audio.chapterReclaimState(scope);
  f.store.audio.removeChapterReferences(scope, media.revision);
  assert.equal(f.store.audio.chapterReclaimState(scope).reclaimed, true);
  assert.equal(f.preview({ character_id: null }).segment_count, 0);
  assert.deepEqual(f.calls, []);
});

test('retry after a later cast change rebases the frozen recording task onto the current voice', async t => {
  const f = fixture(t);
  f.seed(1); f.seed(100, 2);
  const preview = f.preview({ voice_id: 'new' });
  const result = f.execute(preview.diff_id);
  const current = f.cast.getSharedPlayback(f.admin, f.book);
  f.cast.saveBinding(f.book, { content_version: current.content_version,
    analysis_revision_id: current.analysis_revision_id, expected_revision_id: current.cast_revision_id,
    character_id: 'lead', voice_id: 'guest' });
  f.db.prepare("UPDATE audio_jobs SET status='failed', error='cast_changed' WHERE id=?").run(result.job_id);
  f.db.prepare("UPDATE tts_plan_diffs SET status='canceled' WHERE id=?").run(preview.diff_id);
  const retried = f.jobs.action(result.job_id, 'retry');
  assert.equal(retried.id, result.job_id);
  assert.equal(retried.status, 'queued');
  assert.ok(retried.diff_id && retried.diff_id !== preview.diff_id);
  const done = await f.finish(result.job_id);
  assert.equal(done.status, 'ready', JSON.stringify(done));
  assert.ok(f.calls.length > 2);
});

test('a concurrent binding cannot supersede pending replacements, retry resumes just the missing work', async t => {
  const f = fixture(t);
  const before = [f.seed(1), f.seed(100, 2)].map(f.snapshot);
  const result = f.execute(f.preview({ voice_id: 'new' }).diff_id, true);
  f.controls.fail = 3;
  const failed = await f.finish(result.job_id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.progress.chapters_completed, 1);
  assert.notDeepEqual(f.snapshot(f.active(1)), before[0]);
  assert.deepEqual(f.snapshot(f.active(100)), before[1]);
  f.jobs.action(result.job_id, 'retry');
  const done = await f.finish(result.job_id);
  assert.equal(done.status, 'ready', JSON.stringify(done));
  assert.deepEqual(f.calls, [lines[1], lines[1], lines[2], lines[2]]);
  assert.notDeepEqual(f.snapshot(f.active(100)), before[1]);
});

test('a character borrowing narration remains distinct from the narrator even when the actual voice matches', async t => {
  const f = fixture(t);
  const original = f.snapshot(f.seed(1));
  const before = f.preview({ voice_id: 'new' });
  const result = f.execute(f.preview({ voice_id: null }).diff_id);
  assert.throws(() => f.execute(before.diff_id), { code: 'diff_stale' });
  assert.equal((await f.finish(result.job_id)).status, 'ready');
  const borrowed = f.snapshot(f.active(1));
  assert.equal(borrowed[0], original[0]);
  assert.notEqual(borrowed[1], original[1]);
  assert.equal(f.preview().same_voice_count, 0);
  const narration = f.preview({ character_id: null, voice_id: 'new' });
  assert.equal(narration.segment_count, 1);
  const narrator = f.execute(narration.diff_id);
  assert.equal((await f.finish(narrator.job_id)).status, 'ready');
  assert.deepEqual(f.calls, [lines[1], lines[0]]);
  assert.deepEqual(f.snapshot(f.active(1)).slice(1), borrowed.slice(1));
});

test('admin HTTP binding and sparse regeneration use one billed request and no new analysis', async t => {
  const pass = randomUUID(), aiHost = 'http://127.0.0.1:55149/v1';
  const original = globalThis.fetch;
  let analyses = 0, syntheses = 0;
  const quote = '「下午好。」';
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options: RequestInit) => {
    if (String(url) === `${aiHost}/chat/completions`) {
      const prompt = JSON.parse(JSON.parse(String(options.body)).messages.at(-1).content);
      if (!Array.isArray(prompt.passages)) {
        return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
      }
      analyses++;
      const passage = prompt.passages[0].id;
      const output = { characters: [{ name: '阿青', aliases: [], evidence: [{ passage, quote }] }],
        dialogue: [{ passage, quote, character_name: '阿青' }] };
      return Response.json({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] });
    }
    if (String(url) === 'https://api.fish.audio/v1/tts') {
      return new Response(Uint8Array.from(wav(400 + ++syntheses)), { headers: { 'Content-Type': 'audio/wav' } });
    }
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return original(url, options);
  });
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: pass,
    PBS_AUDIO_MIN_FREE_BYTES: '0', PBS_AUDIO_MAX_BYTES: '16777216',
    PBS_AI_ACCOUNTS: JSON.stringify([{ id: 'ai', label: 'Fixture', local: true, base_url: aiHost,
      models: [{ id: 'model', label: 'Mock', structured: true }] }]),
    TTS_FIXTURE_KEY: randomUUID(), PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'fish', label: 'Fish', provider: 'fish',
      local: false, api_key_env: 'TTS_FIXTURE_KEY', voices: ['reader', 'actor', 'new'].map(id => ({
        id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: id })) }]),
  });
  t.after(() => app.close());
  const token = await app.login('admin', pass);
  const book = createBook(app.db, { title: '问候', language: 'zh-CN', chapters: [{ title: '午后', text: `阿青笑道。\n${quote}` }] });
  const call = async (path: string, body?: object, method = 'POST') => {
    const response = await app.request(path, auth(token, body ? jsonBody(body, { method }) : {}));
    const data = await response.json() as Record<string, any>;
    assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(data)}`);
    return data;
  };
  const ready = async (path: string) => {
    for (let i = 0; i < 300; i++) {
      const { job } = await call(path);
      if (job.status === 'ready') return job;
      assert.notEqual(job.status, 'failed', JSON.stringify(job));
      await delay(15);
    }
    assert.fail('job did not finish');
  };
  await call('/api/admin/ai/settings', { account_id: 'ai', model_id: 'model' }, 'PUT');
  const { job } = await call('/api/admin/ai/jobs', { book_id: book.id });
  const analysisPath = `/api/admin/ai/jobs/${job.id}`;
  await ready(analysisPath);
  const { revision } = await call(`${analysisPath}/result`, { publish: true, patch: {} }, 'PUT');
  const character_id = app.bookCast.getAdmin(book.id).characters[0]!.id;
  const cast = app.bookCast.saveDraft(book.id, { analysis_revision_id: revision.id, content_version: 1,
    narration_voice_id: 'reader', fallback: 'sentence', assignments: [{ character_id, voice_id: 'actor' }] }, { publish: true });
  const jobsPath = '/api/admin/tts/audio-jobs';
  const seed = await call(jobsPath, { book_id: book.id, selection: { kind: 'range', start: 1, end: 1 } });
  await ready(`${jobsPath}/${seed.job.id}`);
  const baseline = [analyses, syntheses];
  const path = `/api/admin/tts/books/${book.id}/cast/regeneration`;
  const preview = await call(`${path}/preview`, { scope: 'all', character_id, voice_id: 'new', expected_cast_revision_id: cast.cast_revision_id });
  assert.equal(preview.segment_count, 1);
  assert.deepEqual([analyses, syntheses], baseline);
  const body = { diff_id: preview.diff_id, confirm: true };
  const result = await call(path, body);
  assert.equal(result.binding_saved, true);
  assert.deepEqual(await call(path, body), result);
  const done = await ready(`${jobsPath}/${result.job_id}`);
  assert.deepEqual(done.selection, { kind: 'recordings', count: 1 });
  assert.equal(analyses, baseline[0]);
  assert.equal(syntheses, baseline[1]! + 1);
  const media = await call(`/api/admin/tts/books/${book.id}/audio/1`);
  assert.deepEqual(media.roles.find((r: {character_id: string}) => r.character_id === character_id).actual_voice_ids, ['new']);
});
