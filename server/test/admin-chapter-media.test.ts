import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withAudioStorageTitles } from '../src/tts/storage-titles.ts';
import { createBook, parseBookInput, updateBook } from '../src/admin.ts';
import { AiJobs } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters } from '../src/db.ts';
import { listAdminBookAudio } from '../src/tts/admin-book-audio.ts';
import { deleteAdminChapterMedia, getAdminChapterMedia, readAdminChapterClip } from '../src/tts/admin-chapter-media.ts';
import { AudioInventory } from '../src/tts/audio-inventory.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ReadingPlanDiffs } from '../src/tts/reading-plan-diff.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const text = '风吹过树林。\n“早上好。”\n小鸟叫了。\n“我们走吧。”';
const voice = (id: string) => ({ id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: id });
const wave = (frequencyHz = 440) => buildSineWav({ sampleRate: 24000, durationMs: 50, frequencyHz });

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-admin-media-'));
  const path = join(directory, 'test.sqlite');
  const config = loadConfig({ PBS_DB_PATH: path, PBS_DEMO_MODE: '1' });
  let db = createDatabase(config);
  let now = Date.now();
  let analysisCalls = 0, synthesisCalls = 0;
  const book = createBook(db, { title: '树林', language: 'zh-CN', chapters: [1, 2].map(i => ({ title: `第 ${i} 章`, text })) }).id;
  const admin = findUserByUsername(db, 'admin')!;
  const settingsEnv = { PBS_TTS_ACCOUNTS: JSON.stringify([
    { id: 'local', label: 'Local', provider: 'qwen', local: true, base_url: 'http://localhost:1234',
      voices: [voice('reader'), voice('actor')] },
  ]) };
  const open = () => {
    const ai = new AiJobs(db, {
      getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
      resolveModel: () => ({ baseUrl: 'https://example.invalid', structured: true, modelId: 'model', connectionKey: 'fixture' }),
    }, { analyzeChapter: async () => { analysisCalls++; return { characters: [], dialogue: [] }; } });
    const settings = new ManagedTtsSettings(db, settingsEnv);
    const audio = new SharedAudio(db, path, { capacityBytes: 32_000_000, minimumFreeBytes: 0, now: () => now });
    const store = new ReadingPlanStore(db, audio, ai);
    const cast = new BookCast(db, ai, settings, { now: () => now });
    cast.attachReadingPlans(store);
    const diffs = new ReadingPlanDiffs(store, cast, settings);
    const inventory = new AudioInventory(db, audio, () => now);
    const jobs = new AudioJobs(db, cast, { autoStart: false, storageEnabled: () => true, inventory,
      render: async () => { synthesisCalls++; throw new Error('unexpected synthesis'); } });
    return { ai, audio, store, cast, diffs, inventory, jobs };
  };
  let services = open();
  const close = () => { services.jobs.close(); services.ai.close(); db.close(); };
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  const task = services.ai.start(book, admin.id);
  for (let i = 0; i < 300 && services.ai.get(task.id)?.status !== 'ready'; i++) await delay(10);
  assert.equal(services.ai.get(task.id)?.status, 'ready');
  const revision = services.ai.saveRevision(task.id, { userId: admin.id, publish: true, baseRevisionId: null,
    characters: [{ id: 'lead', name: '小林', aliases: [] }],
    dialogue: listChapters(db, book).flatMap(ch => ['“早上好。”', '“我们走吧。”'].map(line => ({
      chapterId: ch.id, start: text.indexOf(line), end: text.indexOf(line) + line.length, characterId: 'lead',
    }))),
  })!;
  const { cast } = services;
  cast.saveDraft(book, { content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'reader',
    assignments: [{ character_id: 'lead', voice_id: 'actor' }], fallback: 'sentence' }, { publish: true });
  const token = cast.publishedToken(book)!;
  services.inventory.register({ ...token, requested_by: admin.id, chapter_end: 2 });
  const target = (ordinal: number) => services.store.ensureCurrent(book, ordinal, token.cast_revision_id, token.analysis_revision_id);
  const save = (ordinal: number, position: number, audio = wave()) => {
    const { manifest, plan } = target(ordinal);
    const part = plan.parts[position]!;
    const key = services.store.key(manifest!, part);
    const lease = services.audio.reserve(key)!;
    assert.ok(lease);
    try {
      assert.ok(services.audio.put(key, { audio, contentType: 'audio/wav', provider: 'qwen',
        actualVoiceId: part.character_id ? 'actor' : 'reader', characterId: part.character_id, roleKey: JSON.stringify(part.character_id) }, lease));
    } finally { lease.release(); }
    return key;
  };
  const detail = (ordinal = 1) => getAdminChapterMedia(services.diffs, book, ordinal);
  const remove = (media_revision: string, ordinal = 1) => deleteAdminChapterMedia(services.diffs, services.inventory,
    book, ordinal, { media_revision, confirm: true });
  return {
    book, admin, token, path, target, save, detail, remove,
    get db() { return db; }, get services() { return services; },
    calls: () => ({ analysisCalls, synthesisCalls }),
    advance: (ms: number) => { now += ms; },
    restart: () => { close(); db = createDatabase(config); services = open(); },
  };
}

test('single chapter detail and audio reads use the existing ordered roster and never dispatch providers', async t => {
  const f = await fixture(t);
  const calls = f.calls();
  const before = f.detail();
  assert.equal(before.status, 'empty');
  assert.equal(before.last_generated_at, null);
  assert.deepEqual(before.roles.map(r => r.character_id), ['lead']);
  assert.ok(before.analysis.lines.filter(line => line.character_id === 'lead').length >= 2);
  assert.equal(before.analysis.ready, true);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM tts_audio_manifests').get()?.n, 0, 'detail must not create a plan');
  const { plan } = f.target(1);
  const lead = plan.parts.find(p => p.character_id === 'lead')!;
  f.save(1, lead.position);
  const detail = f.detail();
  assert.equal(detail.status, 'partial');
  assert.equal(detail.expected_segments, plan.parts.length);
  assert.equal(detail.segments, 1);
  assert.equal(detail.clips.filter(clip => clip.ready).length, 1);
  assert.ok(detail.clips.filter(clip => !clip.ready).every(clip => clip.audio_path === null));
  assert.deepEqual(detail.roles, [{ character_id: 'lead', name: '小林', voice_id: 'actor', actual_voice_ids: ['actor'] }]);
  const clip = detail.clips.find(clip => clip.ready)!;
  assert.equal(clip.text, text.slice(lead.start, lead.end));
  assert.equal(clip.duration_ms, 50);
  assert.ok(detail.last_generated_at && Number.isFinite(Date.parse(detail.last_generated_at)));
  const cached = readAdminChapterClip(f.services.diffs, f.book, 1, clip.id);
  assert.deepEqual(cached.audio, wave());
  assert.equal(cached.contentType, 'audio/wav');
  assert.equal(f.detail().can_delete, false);
  assert.throws(() => f.remove(detail.media_revision), { code: 'chapter_audio_conflict', status: 409 });
  assert.throws(() => readAdminChapterClip(f.services.diffs, f.book, 2, clip.id), { code: 'audio_not_found', status: 404 });
  cached.release();
  assert.equal(f.detail().last_generated_at, detail.last_generated_at);
  f.db.exec('UPDATE shared_audio_segments SET generated_at = NULL');
  assert.equal(f.detail().last_generated_at, null, 'do not infer timestamps for historical recordings');
  assert.equal(f.detail().can_delete, true);
  assert.throws(() => readAdminChapterClip(f.services.diffs, f.book, 1, detail.clips.find(clip => !clip.ready)!.id),
    { code: 'audio_not_found', status: 404 });
  assert.equal(f.db.prepare('SELECT count(*) n FROM audio_inventory_positions').get()?.n, 0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM shared_audio_sessions').get()?.n, 0);
  assert.deepEqual(f.calls(), calls);
});

test('confirmation fences changes and active work; deleting a chapter preserves other chapters and suppresses cold rebuild across restart', async t => {
  const f = await fixture(t);
  const calls = f.calls();
  const first = f.save(1, 0);
  const second = f.save(2, 0);
  const current = f.target(1);
  const retained = f.services.store.createManifest(current.plan, f.token.cast_revision_id, 'staging', current.manifest!.id);
  const retainedKey = f.services.store.key(retained, current.plan.parts[0]!);
  assert.ok(f.services.audio.copyPart(first, retainedKey));
  f.db.prepare("UPDATE tts_audio_manifests SET state='retained',protect_until=? WHERE id=?").run(Date.now() + 86_400_000, retained.id);
  const before = f.detail();
  const unique = wave(620);
  f.save(1, 1, unique);
  assert.throws(() => f.remove(before.media_revision), { code: 'media_changed', status: 409 });
  const media = f.detail();
  f.services.audio.touch(f.book, f.admin.id, 'reading', 1, first);
  assert.throws(() => f.remove(media.media_revision), { code: 'chapter_audio_conflict', status: 409 });
  f.advance(7 * 60_000);
  const lease = f.services.audio.pin(retainedKey);
  assert.throws(() => f.remove(media.media_revision), { code: 'chapter_audio_conflict', status: 409 });
  lease.release();
  const job = f.services.jobs.create(f.admin, { book_id: f.book, selection: { kind: 'range', start: 1, end: 1 } });
  assert.throws(() => f.remove(media.media_revision), { code: 'chapter_audio_conflict', status: 409 });
  f.services.jobs.action(job.id, 'cancel');
  f.services.inventory.next(); // stale allocation must be invalidated, even in the same process
  const deleted = f.remove(media.media_revision);
  assert.deepEqual(deleted, { chapter_ordinal: 1, status: 'reclaimed', removed_segments: 3, reclaimed_bytes: unique.length });
  assert.equal(f.services.audio.lookup(first), null);
  assert.equal(f.services.audio.lookup(retainedKey), null, 'retained references cannot restore explicitly deleted audio');
  assert.ok(f.services.audio.lookup(second), 'the other chapter retains the shared object');
  assert.equal(f.detail().status, 'reclaimed');
  assert.equal(f.detail().analysis.ready, true);
  assert.equal(f.detail().clips.filter(clip => clip.ready).length, 0);
  assert.throws(() => readAdminChapterClip(f.services.diffs, f.book, 1, media.clips.find(clip => clip.ready)!.id), { code: 'audio_not_found' });
  assert.equal(f.services.inventory.wanted(f.book, 1), false);
  assert.equal(f.services.inventory.next(), null);
  f.restart();
  assert.equal(f.detail().status, 'reclaimed');
  assert.equal(f.services.inventory.next(), null);
  assert.equal(f.services.inventory.wanted(f.book, 1), false);
  const list = listAdminBookAudio(f.db, f.services.cast, f.book, new URLSearchParams({ status: 'reclaimed' }));
  assert.deepEqual(list.chapters.map(row => row.chapter_ordinal), [1]);
  assert.ok(f.services.audio.lookup(second));
  const { plan, manifest } = f.target(1);
  const [anchor, , lookahead] = plan.parts;
  assert.ok(anchor && lookahead && manifest);
  f.services.inventory.activity({ ...f.token, user_id: f.admin.id, session_id: 'new-reader', ordinal: 1,
    sequence: 1, state: 'playing', rate: 1, played_ms: 0, clip: anchor });
  assert.equal(f.services.inventory.wantedClip(f.book, 1, { manifest_id: manifest.id, position: lookahead.position }), true);
  assert.equal(f.services.inventory.next()?.ordinal, 1, 'real listening may schedule missing lookahead again');
  f.save(1, 0);
  assert.equal(f.services.audio.isReclaimed(first), false, 'a subsequent actual write restores inventory demand');
  assert.equal(f.detail().status, 'partial');
  assert.deepEqual(f.calls(), calls);
});

test('manual replacement can change the title and text without changing the chapter deletion scope', async t => {
  const f = await fixture(t);
  const shared = f.save(1, 0);
  const other = f.save(2, 0);
  const unique = wave(610);
  f.save(1, 1, unique);
  const refs = () => f.db.prepare(`SELECT c.content_version, c.chapter_ordinal, s.id, s.hash
    FROM shared_audio_segments s JOIN shared_audio_chapters c ON s.chapter_id=c.id
    WHERE c.book_id=? ORDER BY c.chapter_ordinal,s.id`).all(f.book);
  const before = refs();
  const old = f.detail();
  const originalHash = f.services.store.base(f.book, 1).content_hash;
  const replace = (chapters: { title: string; text: string }[]) => updateBook(f.db, f.book, parseBookInput({ chapters }, false));
  const changed = replace([{ title: '改名', text }, { title: '第 2 章', text }]);
  assert.notEqual(changed.contentHash, originalHash);
  const renamed = f.detail();
  assert.equal(renamed.title, '改名');
  assert.equal(renamed.content_version, old.content_version);
  assert.deepEqual(refs(), before);
  replace([{ title: '新插入', text: '另一段。' }, { title: '改名', text }, { title: '第 2 章', text }]);
  assert.equal(f.detail(2).title, '改名');
  assert.deepEqual(refs(), before);
  replace([{ title: '新插入', text: '另一段。' }, { title: '第 2 章', text }]);
  const fresh = f.detail();
  assert.equal(fresh.title, '新插入');
  assert.equal(fresh.analysis.ready, false);
  assert.equal(fresh.segments, 0);
  assert.equal(fresh.can_delete, true);
  assert.deepEqual(refs(), before);
  assert.notEqual(renamed.media_revision, old.media_revision);
  assert.notEqual(fresh.media_revision, old.media_revision);
  assert.equal(fresh.deletion_references, 2);
  for (const stale of [old, renamed]) assert.throws(() => f.remove(stale.media_revision), { code: 'media_changed', status: 409 });
  assert.deepEqual(refs(), before);
  const remaining = before.filter(r => r.chapter_ordinal === 2);
  const uniqueHash = before.find(r => r.hash !== remaining[0]!.hash)!.hash;
  const file = (hash: unknown) => existsSync(join(`${f.path}.audio`, String(hash)));
  assert.ok(file(uniqueHash));
  assert.deepEqual(f.remove(fresh.media_revision), { chapter_ordinal: 1, status: 'reclaimed', removed_segments: 2, reclaimed_bytes: unique.length });
  assert.deepEqual(refs(), remaining);
  assert.equal(file(uniqueHash), false);
  assert.ok(file(remaining[0]!.hash));
  f.restart();
  assert.deepEqual(refs(), remaining);
  assert.equal(f.detail().status, 'reclaimed');
  assert.equal(f.services.audio.lookup(shared), null);
  const read = f.services.audio.get(other)!;
  try { assert.deepEqual(read.audio, wave()); } finally { read.release(); }
});

test('a playable legacy clip without a manifest can still belong to the former text at the same position', async t => {
  const f = await fixture(t);
  const key = { book_id: f.book, content_version: 1, cast_revision_id: f.token.cast_revision_id,
    chapter_ordinal: 1, source: 'text' as const, start: 0, end: 2 };
  assert.ok(f.services.audio.put(key, { audio: wave(), contentType: 'audio/wav' }));
  const before = f.detail();
  assert.equal(before.manifest_id, null);
  assert.equal(before.segments, 1);
  assert.equal(before.can_delete, true);
  updateBook(f.db, f.book, parseBookInput({ chapters: [{ title: '改名', text: '另一个开头。' }] }, false));
  const after = f.detail();
  assert.equal(after.title, '改名');
  assert.equal(after.manifest_id, null);
  assert.equal(after.segments, 1);
  assert.equal(after.can_delete, true);
  assert.notEqual(after.media_revision, before.media_revision);
  assert.throws(() => f.remove(before.media_revision), { code: 'media_changed', status: 409 });
  assert.equal(after.clips[0]!.id, before.clips[0]!.id);
  assert.notEqual(after.clips[0]!.text, before.clips[0]!.text);
  const read = readAdminChapterClip(f.services.diffs, f.book, 1, after.clips[0]!.id);
  try { assert.deepEqual(read.audio, wave()); } finally { read.release(); }
  f.restart();
  assert.equal(f.detail().manifest_id, null);
  assert.equal(f.detail().media_revision, after.media_revision);
});

test('retained-only references are deletable on the server even when there are no playable clips', async t => {
  const f = await fixture(t);
  f.save(1, 0);
  const before = f.detail();
  f.db.prepare("UPDATE tts_audio_manifests SET state='retained' WHERE id=?").run(before.manifest_id);
  const media = f.detail();
  assert.equal(media.segments, 0);
  assert.equal(media.bytes, 0);
  assert.equal(media.deletion_references, 1);
  assert.equal(media.can_delete, true);
  assert.equal(media.manifest_id, null);
  assert.deepEqual(f.remove(media.media_revision), { chapter_ordinal: 1, status: 'reclaimed', removed_segments: 1, reclaimed_bytes: wave().length });
});

test('a distinct content version fences confirmation and keeps the previous recording at the same ordinal', async t => {
  const f = await fixture(t);
  const old = f.save(1, 0);
  const prior = f.detail();
  // Model the version increment used by file publication independently of importer setup.
  f.db.prepare('UPDATE books SET content_version=2 WHERE id=?').run(f.book);
  const current = { book_id: f.book, content_version: 2, chapter_ordinal: 1, cast_revision_id: 'next', source: 'text' as const, start: 0, end: 1 };
  const nextAudio = wave(520);
  assert.ok(f.services.audio.put(current, { audio: nextAudio, contentType: 'audio/wav' }));
  assert.throws(() => f.remove(prior.media_revision), { code: 'media_changed', status: 409 });
  const next = f.detail();
  assert.equal(next.content_version, 2);
  assert.deepEqual(f.remove(next.media_revision), { chapter_ordinal: 1, status: 'reclaimed', removed_segments: 1, reclaimed_bytes: nextAudio.length });
  f.restart();
  assert.ok(f.services.audio.lookup(old));
  assert.equal(f.services.audio.lookup(current), null);
});

test('latest analysis-only changes are visible while the previously published recording stays playable', async t => {
  const f = await fixture(t);
  const calls = f.calls();
  const { plan } = f.target(1);
  const narrated = plan.parts.find(p => p.source === 'text' && p.character_id === null)!;
  f.save(1, narrated.position);
  const old = f.detail();
  const oldClip = old.clips.find(p => p.ready)!;
  const base = f.services.store.base(f.book, 1);
  const chapter = listChapters(f.db, f.book)[0]!;
  const original = f.services.store.ai.getCastAnalysis(f.book)!.read().dialogue.filter(line => line.chapterId === chapter.id);
  f.services.store.saveRevision(base, f.token.analysis_revision_id, [...original, {
    chapterId: chapter.id, start: narrated.start, end: narrated.end, characterId: 'lead',
    quote: text.slice(narrated.start, narrated.end),
    paragraphIndex: text.slice(0, narrated.start).split('\n').length - 1,
    endParagraphIndex: text.slice(0, narrated.end - 1).split('\n').length - 1,
  }], []);
  const latest = f.detail();
  assert.equal(latest.manifest_id, old.manifest_id);
  assert.equal(latest.analysis_pending_audio, true);
  assert.equal(latest.analysis_changed, true);
  assert.ok(latest.analysis.lines.some(p => p.start === narrated.start && p.character_id === 'lead'));
  assert.equal(latest.clips.find(p => p.ready)?.character_id, null);
  assert.equal(latest.clips.find(p => p.ready)?.id, oldClip.id);
  const clip = readAdminChapterClip(f.services.diffs, f.book, 1, oldClip.id);
  try { assert.deepEqual(clip.audio, wave()); } finally { clip.release(); }
  assert.deepEqual(f.calls(), calls);
});

test('unavailable files remain missing in the chapter review without changing recorded references', async t => {
  const f = await fixture(t);
  const first = f.save(1, 0);
  const clip = f.detail().clips.find(clip => clip.ready)!;
  const hash = String(f.db.prepare('SELECT hash FROM shared_audio_segments').get()?.hash);
  unlinkSync(join(`${f.path}.audio`, hash));
  const detail = f.detail();
  assert.equal(detail.segments, 0);
  assert.equal(detail.can_delete, true);
  assert.ok(detail.manifest_id);
  assert.equal(detail.clips.find(p => p.position === clip.position)?.audio_path, null);
  assert.equal(f.db.prepare('SELECT count(*) n FROM shared_audio_segments').get()?.n, 1);
  assert.throws(() => readAdminChapterClip(f.services.diffs, f.book, 1, clip.id), { code: 'audio_not_found' });
  assert.equal(f.services.audio.isReclaimed(first), false);
  assert.equal(f.calls().synthesisCalls, 0);
});

test('HTTP chapter DELETE rejects a live reference and stale confirmation, then deletes only the requested chapter', async t => {
  const passphrase = ['local', 'chapter', 'media'].join('-');
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: passphrase,
    PBS_AUDIO_MAX_BYTES: '32000000', PBS_AUDIO_MIN_FREE_BYTES: '0',
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'local', label: 'Local', provider: 'qwen', local: true,
      base_url: 'http://localhost:1234', voices: [voice('reader')] }]),
  });
  const { db, bookCast } = app;
  const ai = new AiJobs(db, {
    getDefault: () => ({ account_id: 'fixture', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', structured: true, modelId: 'model', connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }) });
  t.after(async () => { ai.close(); await app.close(); });
  const admin = findUserByUsername(db, 'admin')!;
  const book = createBook(db, { title: '树林', language: 'zh-CN', chapters: [1, 2].map(i => ({ title: `第 ${i} 章`, text })) }).id;
  const job = ai.start(book, admin.id);
  for (let i = 0; i < 300 && ai.get(job.id)?.status !== 'ready'; i++) await delay(10);
  assert.equal(ai.get(job.id)?.status, 'ready');
  const revision = ai.saveRevision(job.id, { userId: admin.id, publish: true, baseRevisionId: null, characters: [], dialogue: [] })!;
  bookCast.saveDraft(book, { content_version: 1, analysis_revision_id: revision.id, narration_voice_id: 'reader', fallback: 'sentence' }, { publish: true });
  const cast = bookCast.publishedToken(book)!;
  const audio = new SharedAudio(db, ':memory:', { capacityBytes: 32_000_000, minimumFreeBytes: 0 });
  const store = new ReadingPlanStore(db, audio, ai);
  const save = (ordinal: number, position: number) => {
    const { plan, manifest } = store.ensureCurrent(book, ordinal, cast.cast_revision_id, cast.analysis_revision_id);
    const key = store.key(manifest!, plan.parts[position]!);
    const lease = audio.reserve(key)!;
    try { assert.ok(audio.put(key, { audio: wave(), contentType: 'audio/wav' }, lease)); }
    finally { lease.release(); }
    return key;
  };
  const key = save(1, 0);
  const other = save(2, 0);
  const token = await app.login('admin', passphrase);
  const endpoint = `/api/admin/tts/books/${book}/audio/1`;
  const detail = async () => {
    const response = await app.request(endpoint, auth(token));
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<ReturnType<typeof getAdminChapterMedia>>;
  };
  const remove = (media_revision: string) => app.request(endpoint, auth(token, jsonBody({ confirm: true, media_revision }, { method: 'DELETE' })));
  const before = await detail();
  const historical = withAudioStorageTitles(db, { reclaimed: [
    { book_id: book, chapter_ordinal: 1, content_version: 0, chapter_title: '错误的旧记录' },
  ] });
  assert.equal(historical.reclaimed[0]!.chapter_title, '');
  const storage = await app.request('/api/admin/tts/audio-storage', auth(token));
  assert.equal(storage.status, 200);
  const report = await storage.json() as { usage: { chapters: { book_id: string; chapter_title: string }[] } };
  assert.deepEqual(report.usage.chapters.filter(row => row.book_id === book).map(row => row.chapter_title).sort(),
    ['第 1 章', '第 2 章']);
  // A multi-chapter reprocess stores a digest (not JSON) and leaves completed chapters readable.
  const batch = 'media-batch';
  db.prepare(`INSERT INTO tts_reprocess_jobs(id,book_id,actor,base,start,end,mode,force,status,completed)
    VALUES(?,?,?,?,1,2,'update',0,'running',1)`).run(batch, book, admin.id, 'a'.repeat(64));
  for (const ordinal of [1, 2]) {
    db.prepare(`INSERT INTO tts_reprocess_chapters(job_id,ordinal,chapter_hash,generation,status)
      VALUES(?,?,?,0,?)`).run(batch, ordinal, 'fixture', ordinal === 1 ? 'ready' : 'pending');
  }
  assert.equal((await detail()).can_delete, true);
  const otherPath = `/api/admin/tts/books/${book}/audio/2`;
  for (const status of ['running', 'waiting']) {
    db.prepare('UPDATE tts_reprocess_jobs SET status=? WHERE id=?').run(status, batch);
    const response = await app.request(otherPath, auth(token));
    assert.equal(response.status, 200);
    const pending = await response.json();
    assert.equal(pending.can_delete, false);
    const conflict = await app.request(otherPath, auth(token, jsonBody({ confirm: true,
      media_revision: pending.media_revision }, { method: 'DELETE' })));
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'chapter_audio_conflict');
    assert.ok(audio.lookup(other));
  }
  db.prepare("UPDATE tts_reprocess_jobs SET status='ready' WHERE id=?").run(batch);
  assert.equal((await (await app.request(otherPath, auth(token))).json()).can_delete, true);
  const lease = audio.get(key)!;
  const blocked = await remove(before.media_revision);
  assert.equal(blocked.status, 409, await blocked.clone().text());
  assert.equal((await blocked.json()).code, 'chapter_audio_conflict');
  assert.ok(audio.lookup(key));
  lease.release();
  save(1, 1);
  const stale = await remove(before.media_revision);
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal((await stale.json()).code, 'media_changed');
  const fresh = await detail();
  const deleted = await remove(fresh.media_revision);
  assert.equal(deleted.status, 200, await deleted.clone().text());
  assert.deepEqual(await deleted.json(), { chapter_ordinal: 1, status: 'reclaimed', removed_segments: 2, reclaimed_bytes: 0 });
  assert.equal((await detail()).status, 'reclaimed');
  assert.equal(audio.lookup(key), null);
  assert.ok(audio.lookup(other));
  assert.equal(db.prepare('SELECT count(*) n FROM managed_tts_attempts').get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action='admin.tts.audio.delete'").get()?.n, 1);
});
