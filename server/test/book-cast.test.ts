import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook, updateBook } from '../src/admin.ts';
import { AiJobError, AiJobs, type AiJobOptions } from '../src/analysis/ai-jobs.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, findUserByUsername, listChapters } from '../src/db.ts';
import { BookCast, type BookCastBindingInput, type BookCastDraftInput, type BookCastOptions, type BookCastRange, type BookCastSegmentRequest } from '../src/tts/book-cast.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { previewAdminTtsImpact } from '../src/tts/admin-impact.ts';

const narrator = 'narrator';
const member = 'group-member';
const external = 'cloud-voice';
const author = 'admin';
const title = '第一章 🪶';
const body = '序🦉\n「你好」和声。\n「再会」尾。';
const voice = (id: string) => ({ id, label: id, language: 'zh-CN', gender: 'neutral', provider_voice_id: `raw-${id}` });
const env = {
  PBS_TTS_ACCOUNTS: JSON.stringify([
    { id: 'mock', label: 'Mock', provider: 'mock', local: true, voices: [voice(narrator)] },
    { id: 'qwen', label: 'Qwen', provider: 'qwen', local: true, base_url: 'http://localhost:1234',
      voices: [{ ...voice(member), visibility: 'group' }] },
    { id: 'cloud', label: 'Cloud', provider: 'azure', local: false, region: 'eastus', api_key_env: 'BOOK_CAST_TEST_KEY',
      voices: [voice(external)] },
  ]),
  BOOK_CAST_TEST_KEY: 'test-credential',
};

function open(dbPath: string, now?: () => number, options: Partial<AiJobOptions> = {}) {
  const db = createDatabase(loadConfig({ PBS_DB_PATH: dbPath, PBS_DEMO_MODE: '1' }));
  const settings = new ManagedTtsSettings(db, env);
  const jobs = new AiJobs(db, {
    getDefault: () => ({ account_id: 'account', model_id: 'model' }),
    resolveModel: () => ({ baseUrl: 'https://example.invalid', modelId: 'model', structured: true, connectionKey: 'fixture' }),
  }, { analyzeChapter: async () => ({ characters: [], dialogue: [] }), ...options });
  return { db, settings, jobs, cast: new BookCast(db, jobs, settings, { now }), close() { jobs.close(); db.close(); } };
}

function fixture(t: TestContext, text = body) {
  const f = open(':memory:');
  t.after(f.close);
  return makeBook(f, text);
}

function makeBook(f: ReturnType<typeof open>, text: string) {
  const book = createBook(f.db, { title: '配音测试', ageMin: 0,
    chapters: [{ title, text }, { title: '第二章', text: '另一章的正文。' }] });
  const reader = findUserByUsername(f.db, 'teen')!;
  const guest = findUserByUsername(f.db, 'guest')!;
  const group = f.settings.createGroup({ label: '分角色', language: 'zh-CN', gender: 'neutral', listed: false,
    members: [{ voice_id: member }, { voice_id: external }] });
  const chapterId = listChapters(f.db, book.id)[0].id;
  const startJob = async () => {
    const job = f.jobs.start(book.id, author);
    for (let i = 0; i < 250 && f.jobs.get(job.id)?.status !== 'ready'; i++) await delay(5);
    assert.equal(f.jobs.get(job.id)?.status, 'ready');
    return job.id;
  };
  const publishAnalysis = (jobId: string, baseRevisionId: string | null = null,
    dialogue: Array<{ start: number; end: number; characterId: string | null }> = [], publish = true) =>
    f.jobs.saveRevision(jobId, { userId: author, baseRevisionId, publish,
      characters: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }],
      dialogue: dialogue.map((span) => ({ ...span, chapterId })),
    })!;
  const input = (analysisId: string): BookCastDraftInput => ({
    content_version: 1, analysis_revision_id: analysisId, narration_voice_id: narrator, fallback: 'sentence',
    assignments: [{ character_id: 'a', voice_id: group.id }],
  });
  const range = { content_version: 1, chapter_ordinal: 1, start: 0, end: text.length } satisfies BookCastRange;
  return { ...f, book, reader, guest, group, startJob, publishAnalysis, input, range };
}

function error(code: string, status = 409) {
  return { name: 'Error', message: code, code, status };
}

test('drafts require the current analysis source and publish atomically with a stable revision ID', async (t) => {
  const f = fixture(t);
  const { cast, book, reader, group, jobs } = f;
  assert.equal(cast.getAdmin(book.id).reason, 'analysis_not_published');
  const jobId = await f.startJob();
  const unconfirmed = f.publishAnalysis(jobId, null, [], false);
  assert.equal(jobs.getPublishedRevision(book.id), null);
  assert.equal(cast.getAdmin(book.id).analysis_revision_id, `progressive:${jobId}`);
  assert.throws(() => cast.saveDraft(book.id, f.input(unconfirmed.id)), error('analysis_changed'));
  const analysis = f.publishAnalysis(jobId, unconfirmed.id);
  assert.equal(jobs.getPublishedRevision(book.id)?.read().id, analysis.id);
  const input = f.input(analysis.id);
  const first = cast.saveDraft(book.id, input);
  assert.equal(first.ready, false);
  assert.equal(first.reason, 'cast_not_published');
  assert.deepEqual(first.characters.map(({ id, name }) => ({ id, name })), [
    { id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' },
  ]);
  assert.deepEqual(first.voice_options, [
    { id: narrator, label: narrator, kind: 'voice', language: 'zh-CN', gender: 'neutral', provider: 'mock' },
    { id: external, label: external, kind: 'voice', language: 'zh-CN', gender: 'neutral', provider: 'azure' },
    { id: group.id, label: group.label, kind: 'group', language: 'zh-CN', gender: 'neutral', provider: 'group' },
  ]);
  assert.doesNotMatch(JSON.stringify(first), /provider_voice_id|raw-|test-credential|content_hash/);
  assert.throws(() => cast.saveDraft(book.id, { ...input, narration_voice_id: member }), error('invalid_voice', 400));
  assert.throws(() => cast.saveDraft(book.id, { ...input, assignments: [{ character_id: 'missing', voice_id: null }] }),
    error('invalid_character', 400));
  assert.throws(() => cast.saveDraft(book.id, { ...input, assignments: [...input.assignments!, ...input.assignments!] }),
    error('invalid_cast', 400));
  const second = cast.saveDraft(book.id, { ...input, fallback: 'hold' });
  assert.throws(() => cast.publish(book.id, first.draft!.id), error('draft_changed'));
  const done = cast.publish(book.id, second.draft!.id);
  assert.equal(done.draft, undefined);
  assert.equal(done.published?.id, second.draft!.id);
  assert.deepEqual(cast.publish(book.id, done.published!.id), done);
  assert.deepEqual(cast.getPlayback(reader, book.id), { book_id: book.id, content_version: 1,
    analysis_revision_id: analysis.id, cast_revision_id: done.published!.id, ready: true, reason: null });

  const staged = cast.saveDraft(book.id, input);
  assert.equal(cast.getPlayback(reader, book.id).cast_revision_id, done.published?.id);
  cast.publish(book.id, staged.draft!.id);
  assert.throws(() => cast.assertCurrent(reader, book.id, { content_version: 1, cast_revision_id: done.published!.id }),
    error('cast_changed'));
});

test('binding saves start with a narrator, fence concurrent revisions, and disregard stale revisions', async (t) => {
  const { cast, book, group, startJob, publishAnalysis } = fixture(t);
  const job = await startJob();
  const analysis = publishAnalysis(job);
  const initial = { content_version: 1, analysis_revision_id: analysis.id, expected_revision_id: null,
    character_id: null, voice_id: narrator } satisfies BookCastBindingInput;
  assert.throws(() => cast.saveBinding(book.id, { ...initial, character_id: 'a' }), error('narrator_required'));
  assert.throws(() => cast.saveBinding(book.id, { ...initial, voice_id: null }), error('invalid_cast', 400));
  assert.throws(() => cast.saveBinding(book.id, { ...initial, voice_id: member }), error('invalid_voice', 400));
  const first = cast.saveBinding(book.id, initial);
  assert.equal(first.published, undefined);
  assert.equal(first.draft?.narration_voice_id, narrator);
  assert.equal(first.draft?.fallback, 'sentence');
  assert.throws(() => cast.saveBinding(book.id, initial), error('draft_changed'));
  const next = { ...initial, expected_revision_id: first.draft!.id, character_id: 'a', voice_id: group.id };
  assert.throws(() => cast.saveBinding(book.id, { ...next, character_id: 'missing' }), error('invalid_character', 400));
  assert.throws(() => cast.saveBinding(book.id, { ...next, content_version: 2 }), error('content_changed'));
  const draft = cast.saveBinding(book.id, next).draft!;
  assert.deepEqual(draft.assignments, [{ character_id: 'a', voice_id: group.id }]);
  assert.throws(() => cast.publish(book.id, first.draft!.id), error('draft_changed'));
  cast.publish(book.id, draft.id);

  const currentAnalysis = publishAnalysis(job, analysis.id);
  assert.throws(() => cast.saveBinding(book.id, next), error('analysis_changed'));
  const renewed = cast.saveBinding(book.id, { ...initial, analysis_revision_id: currentAnalysis.id });
  assert.equal(renewed.published?.id, draft.id);
  assert.equal(renewed.published?.stale_reason, 'analysis_changed');
  assert.deepEqual(renewed.draft?.assignments, []);
});

test('published binding edits inherit the previous publication and rebase only that line of a legacy draft', async (t) => {
  const { db, book, jobs, settings, reader, group, range, input, startJob, publishAnalysis } = fixture(t);
  const analysis = publishAnalysis(await startJob(), null, [{ start: 0, end: 1, characterId: 'b' }]);
  const inherited: Parameters<NonNullable<BookCastOptions['onPublish']>>[] = [];
  let fail = false;
  const cast = new BookCast(db, jobs, settings, { onPublish: (next, scope, previous) => {
    assert.equal(db.isTransaction, true);
    assert.deepEqual(cast.publishedToken(book.id), next);
    if (fail) throw new Error('inheritance failed');
    inherited.push([next, scope, previous]);
  } });
  const published = cast.saveDraft(book.id, input(analysis.id), { publish: true }).published!;
  const previous = cast.publishedToken(book.id);
  const legacy = cast.saveDraft(book.id, { ...input(analysis.id), fallback: 'hold', narration_voice_id: group.id,
    assignments: [{ character_id: 'a', voice_id: null }] }).draft!;
  const playback = randomUUID();
  cast.planReaderChapter(reader, book.id, range, playback);
  const change = { content_version: 1, analysis_revision_id: analysis.id, expected_revision_id: published.id,
    character_id: 'b', voice_id: group.id } satisfies BookCastBindingInput;
  fail = true;
  assert.throws(() => cast.saveBinding(book.id, change), /inheritance failed/);
  assert.deepEqual(cast.getAdmin(book.id).draft, legacy);
  assert.deepEqual(cast.publishedToken(book.id), previous);
  assert.deepEqual(archivedRevisions(db), []);
  fail = false;
  const result = cast.saveBinding(book.id, change);
  assert.deepEqual(inherited[1], [cast.publishedToken(book.id), undefined, previous]);
  assert.deepEqual(archivedRevisions(db), [published.id]);
  const changedRow = { character_id: 'b', voice_id: group.id };
  assert.deepEqual(result.published?.assignments, [...published.assignments, changedRow]);
  assert.equal(result.published?.fallback, 'sentence');
  assert.equal(result.published?.narration_voice_id, narrator);
  assert.deepEqual(result.draft?.assignments, [...legacy.assignments, changedRow]);
  assert.equal(result.draft?.fallback, 'hold');
  assert.equal(result.draft?.narration_voice_id, group.id);
  assert.throws(() => cast.publish(book.id, legacy.id), error('draft_changed'));
  assert.throws(() => cast.saveBinding(book.id, change), error('cast_changed'));
  assert.equal(cast.resolveReaderSegment(reader, book.id, { ...range, cast_revision_id: published.id }, playback)
    .parts[0].voice_id, narrator);
  assert.equal(cast.resolveSegment(reader, book.id, { ...range, cast_revision_id: result.published!.id })
    .parts[0].voice_id, group.id);
  const reset = cast.saveBinding(book.id, { ...change, expected_revision_id: result.published!.id, voice_id: null });
  assert.equal(cast.resolveSegment(reader, book.id, { ...range, cast_revision_id: reset.published!.id })
    .parts[0].voice_id, narrator);
});

test('preview samples use the newest chapter and the last sourced line for each character', async (t) => {
  const { db, book, cast, jobs, startJob } = fixture(t);
  const [first, latest] = listChapters(db, book.id);
  jobs.saveRevision(await startJob(), { userId: author, baseRevisionId: null, publish: true,
    characters: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '丙' }],
    dialogue: [
      { chapterId: latest.id, start: 3, end: 5, characterId: 'a' },
      { chapterId: latest.id, start: 0, end: 3, characterId: 'a' },
      { chapterId: first.id, start: 0, end: 3, characterId: 'b' },
      { chapterId: first.id, start: 4, end: 8, characterId: 'a' },
    ],
  });
  assert.deepEqual(cast.previewSample(book.id), { text: latest.text, source: 'narration' });
  assert.deepEqual(cast.previewSample(book.id, 'a'), { text: '的正', source: 'dialogue' });
  assert.deepEqual(cast.previewSample(book.id, 'b'), { text: '序🦉', source: 'dialogue' });
  assert.equal(cast.previewSample(book.id, 'c').source, 'fallback');
});

test('TTS impact compares the whole account and logical candidates against current cast bindings', async (t) => {
  const f = fixture(t);
  const { db, cast, settings, book, group } = f;
  const context = { db, ttsSettings: settings, aiJobs: f.jobs };
  const analysis = f.publishAnalysis(await f.startJob());
  const second = settings.createVoice('cloud', voice('same-account'));
  const missing = settings.createVoice('cloud', voice('already-off'));
  const groupInput = { label: '同账号组', language: 'zh-CN', gender: 'neutral',
    members: [{ voice_id: external }, { voice_id: second.id }, { voice_id: missing.id }] };
  const same = settings.createGroup(groupInput);
  const manual = settings.createGroup({ ...groupInput, label: '手动组', routing: 'manual', manual_voice_id: second.id,
    members: [...groupInput.members, { voice_id: member }] });
  settings.createGroup({ ...groupInput, label: '已停用组', enabled: false });
  settings.createGroup({ ...groupInput, label: '手动路由其他账号', routing: 'manual', manual_voice_id: member,
    members: [...groupInput.members, { voice_id: member }] });
  cast.saveDraft(book.id, { ...f.input(analysis.id), narration_voice_id: external,
    assignments: [{ character_id: 'a', voice_id: same.id }, { character_id: 'b', voice_id: group.id },
      { character_id: 'c', voice_id: missing.id }] }, { publish: true });
  cast.saveDraft(book.id, { ...f.input(analysis.id), narration_voice_id: manual.id,
    assignments: [{ character_id: 'a', voice_id: second.id }, { character_id: 'b', voice_id: null }] });
  settings.setVoiceVisibility(missing.id, { visibility: 'off' });

  const account = previewAdminTtsImpact(context, { kind: 'account', id: 'cloud', enabled: false });
  assert.equal(account.reader_targets_hidden, 2);
  assert.equal(account.book_count, 1);
  assert.equal(account.group_count, 3);
  assert.deepEqual(account.binding_counts, { draft: 2, published: 4 });
  const groups = new Map(account.groups.map((item) => [item.id, item]));
  assert.deepEqual([same.id, manual.id, group.id].map((id) => {
    const { candidates_before, candidates_after, effect } = groups.get(id)!;
    return [candidates_before, candidates_after, effect];
  }), [[2, 0, 'unavailable'], [1, 0, 'unavailable'], [2, 1, 'routing_changed']]);
  assert.deepEqual(account.bindings.map(({ state, character_name, voice_id, effect }) => [state, character_name, voice_id, effect]), [
    ['published', null, external, 'unavailable'], ['published', '甲', same.id, 'unavailable'],
    ['published', '乙', group.id, 'routing_changed'], ['published', '丙', missing.id, 'already_unavailable'],
    ['draft', null, manual.id, 'unavailable'], ['draft', '甲', second.id, 'unavailable'],
  ]);
  assert.doesNotMatch(JSON.stringify(account), /provider_voice_id|providerVoiceId|raw-|base_url|credential|eastus|analysis_revision_id/);
  assert.equal(settings.resolveTarget(external)?.candidates.length, 1);

  const hidden = previewAdminTtsImpact(context, { kind: 'voice', id: external, visibility: 'group' });
  assert.equal(hidden.reader_targets_hidden, 1);
  assert.equal(hidden.group_count, 0);
  assert.deepEqual(hidden.bindings.map(({ voice_id }) => voice_id), [external]);
  const off = previewAdminTtsImpact(context, { kind: 'voice', id: external, visibility: 'off' });
  assert.deepEqual(off.groups.map(({ candidates_before, candidates_after }) => [candidates_before, candidates_after]), [[2, 1], [2, 1]]);

  const groupHidden = previewAdminTtsImpact(context, { kind: 'group', id: same.id, listed: false });
  assert.equal(groupHidden.reader_targets_hidden, 1);
  assert.deepEqual(groupHidden.bindings.map(({ effect }) => effect), ['routing_unchanged']);
  assert.equal(settings.listGroups().find(({ id }) => id === same.id)?.listed, true);
  const groupDisabled = previewAdminTtsImpact(context, { kind: 'group', id: same.id, enabled: false });
  assert.deepEqual(groupDisabled.bindings.map(({ effect }) => effect), ['unavailable']);
  settings.updateAccount('cloud', { enabled: false });
  const deletion = previewAdminTtsImpact(context, { kind: 'group', id: same.id, delete: true });
  assert.deepEqual(deletion.bindings.map(({ voice_id, effect }) => [voice_id, effect]), [[same.id, 'already_unavailable']]);
  assert.equal(settings.publicVoices().find(({ id }) => id === same.id)?.enabled, false);
  assert.throws(() => previewAdminTtsImpact(context, { kind: 'group', id: same.id, delete: true, enabled: false }), { status: 400 });
  assert.throws(() => previewAdminTtsImpact(context, { kind: 'group', id: 'missing', delete: true }), { status: 404 });
  settings.deleteGroup(same.id);
  assert.equal(cast.getAdmin(book.id).published?.assignments[0].voice_id, same.id);
});

test('TTS impact previews same-voice changes on published and draft bindings without saving settings', async (t) => {
  const f = fixture(t);
  const { db, cast, settings, book, group, jobs } = f;
  const analysis = f.publishAnalysis(await f.startJob());
  const draft = f.input(analysis.id);
  cast.saveDraft(book.id, draft, { publish: true });
  cast.saveDraft(book.id, draft);
  const preview = (same_voice: unknown) => previewAdminTtsImpact({ db, ttsSettings: settings, aiJobs: jobs },
    { kind: 'group', id: group.id, same_voice });

  for (const sameVoice of [true, false]) {
    const impact = preview(sameVoice);
    assert.equal(impact.reader_targets_hidden, 0);
    assert.equal(impact.group_count, 1);
    assert.deepEqual(impact.groups, [{ id: group.id, label: group.label, effect: 'routing_changed',
      candidates_before: 2, candidates_after: 2, reader_visible_before: false, reader_visible_after: false }]);
    assert.equal(impact.book_count, 1);
    assert.deepEqual(impact.binding_counts, { published: 1, draft: 1 });
    assert.deepEqual(impact.bindings.map(({ state, voice_id, effect }) => [state, voice_id, effect]), [
      ['published', group.id, 'routing_changed'], ['draft', group.id, 'routing_changed'],
    ]);
    assert.equal(settings.listGroups().find(({ id }) => id === group.id)?.same_voice, !sameVoice);
    settings.updateGroup(group.id, { same_voice: sameVoice });
    assert.equal(preview(sameVoice).group_count, 0);
  }
  assert.throws(() => preview('true'), { status: 400 });
});

test('TTS impact resolves character names only for bindings on the current content and analysis', async t => {
  const f = fixture(t);
  const { db, cast, settings, book, group, jobs } = f;
  const analysis = f.publishAnalysis(await f.startJob());
  const draft = { ...f.input(analysis.id), assignments: [{ character_id: 'a', voice_id: group.id }] };
  cast.saveDraft(book.id, draft, { publish: true });
  cast.saveDraft(book.id, draft);
  const read = () => previewAdminTtsImpact({ db, ttsSettings: settings, aiJobs: jobs },
    { kind: 'group', id: group.id, delete: true }).bindings.filter(row => row.character_id === 'a');
  assert.deepEqual(read().map(row => row.character_name), ['甲', '甲']);
  db.prepare("UPDATE book_cast_revisions SET analysis_revision_id='historical' WHERE book_id=? AND state='draft'").run(book.id);
  assert.deepEqual(read().map(row => row.character_name), ['甲', null]);
  db.prepare("UPDATE books SET content_hash='edited' WHERE id=?").run(book.id);
  const lookup = t.mock.method(jobs, 'getCastAnalysis');
  assert.deepEqual(read().map(row => row.character_name), [null, null]);
  assert.equal(lookup.mock.callCount(), 0);
});

test('TTS impact caps preview details while retaining totals across published and draft bindings', async (t) => {
  const f = fixture(t);
  const { db, cast, settings, book, group, jobs } = f;
  const jobId = await f.startJob();
  const characters = Array.from({ length: 54 }, (_, index) => ({ id: `c${index}`, name: `角色 ${index}` }));
  const analysis = jobs.saveRevision(jobId, { userId: author, baseRevisionId: null, publish: true, characters, dialogue: [] })!;
  const input = { ...f.input(analysis.id), narration_voice_id: group.id,
    assignments: characters.map(({ id }) => ({ character_id: id, voice_id: group.id })) };
  cast.saveDraft(book.id, input, { publish: true });
  cast.saveDraft(book.id, input);
  const impact = previewAdminTtsImpact({ db, ttsSettings: settings, aiJobs: jobs }, { kind: 'group', id: group.id, delete: true });
  assert.equal(impact.book_count, 1);
  assert.deepEqual(impact.binding_counts, { draft: 55, published: 55 });
  assert.equal(impact.bindings.length, 50);
  assert.equal(impact.bindings[0].character_id, null);
  assert.ok(impact.bindings.every(({ state }) => state === 'published'));
});

test('publishing and scoped regeneration run the callback in the same transaction and keep active reader leases', async (t) => {
  const f = fixture(t);
  const { db, book, reader, jobs, settings } = f;
  const jobId = await f.startJob();
  const analysis = f.publishAnalysis(jobId, null, [
    { start: 0, end: 3, characterId: 'a' }, { start: 4, end: 8, characterId: 'b' },
  ]);
  const calls: Parameters<NonNullable<BookCastOptions['onPublish']>>[] = [];
  let rollback = false;
  const cast = new BookCast(db, jobs, settings, { onPublish: (publication, scope, previous) => {
    assert.equal(db.isTransaction, true);
    assert.deepEqual(cast.publishedToken(book.id), publication);
    if (scope) {
      const anchor = { ...publication, chapter_ordinal: 1, source: 'text' as const, start: 4, end: 8 };
      assert.equal(cast.matchesRegeneration(anchor, 'b'), true);
      assert.equal(cast.matchesRegeneration(anchor, null), true);
      assert.equal(cast.matchesRegeneration({ ...anchor, start: 0, end: 3 }, null), false);
      assert.equal(cast.matchesRegeneration({ ...anchor, source: 'heading' }, 'b'), false);
      assert.equal(cast.matchesRegeneration({ ...anchor, source: 'heading' }, null), true);
    }
    if (rollback) throw new Error('inheritance failed');
    calls.push([publication, scope, previous]);
  } });
  assert.equal(cast.publishedToken(book.id), null);
  const published = cast.saveDraft(book.id, f.input(analysis.id), { publish: true }).published!;
  const original = cast.publishedToken(book.id)!;
  const matchRoles = cast.regenerationMatcher(original);
  assert.deepEqual(matchRoles({ chapter_ordinal: 1, start: 0, end: 3 }), ['a']);
  assert.deepEqual(matchRoles({ chapter_ordinal: 1, start: 4, end: 8 }), ['b', null]);
  assert.deepEqual(matchRoles({ chapter_ordinal: 1, source: 'heading', start: 0, end: 1 }), [null]);
  assert.throws(() => matchRoles({ chapter_ordinal: 3, start: 0, end: 1 }), error('chapter_not_found', 404));
  assert.deepEqual(calls, [[original, undefined, undefined]]);
  cast.publish(book.id, published.id);
  assert.equal(calls.length, 1);
  const draft = cast.saveDraft(book.id, { ...f.input(analysis.id), fallback: 'hold' }).draft;
  const playbackId = randomUUID();
  cast.planReaderChapter(reader, book.id, f.range, playbackId);
  const scope = { start: 1, end: 2, character_id: 'b' };
  assert.throws(() => cast.regenerate(book.id, { ...scope, end: 3 }), error('invalid_cast', 400));
  assert.throws(() => cast.regenerate(book.id, { ...scope, character_id: 'missing' }), error('invalid_character', 400));
  rollback = true;
  assert.throws(() => cast.regenerate(book.id, scope), /inheritance failed/);
  assert.deepEqual(cast.publishedToken(book.id), original);
  rollback = false;
  const regenerated = cast.regenerate(book.id, scope);
  const current = cast.publishedToken(book.id)!;
  assert.notEqual(current.cast_revision_id, original.cast_revision_id);
  assert.throws(() => cast.regenerationMatcher(original), error('cast_changed'));
  assert.deepEqual(calls[1], [current, scope, original]);
  assert.deepEqual(regenerated.draft, draft);
  assert.deepEqual(regenerated.published, { ...published, id: current.cast_revision_id, updated_at: regenerated.published?.updated_at });
  cast.assertReaderCurrent(reader, book.id, original, playbackId, 1);
  const newAnalysis = f.publishAnalysis(jobId, analysis.id);
  const newDraft = cast.saveDraft(book.id, f.input(newAnalysis.id)).draft!;
  cast.publish(book.id, newDraft.id);
  assert.deepEqual(calls[2], [cast.publishedToken(book.id), undefined, undefined]);
});

test('newly analyzed roles use the narrator while existing live reader leases keep their original plan', async (t) => {
  let allowSecondChapter = false;
  const f = open(':memory:', undefined, {
    retryBaseDelayMs: 0,
    analyzeChapter: async ({ chapter }) => {
      if (chapter.ordinal === 2 && !allowSecondChapter) throw new AiJobError('timeout');
      return {
        characters: [{ name: '甲', aliases: ['阿甲'], evidence: [{ start: 0, end: 3, quote: chapter.text.slice(0, 3) }] },
          ...(chapter.ordinal === 2 ? [{ name: '乙', aliases: ['阿甲'], evidence: [{ start: 3, end: 5, quote: chapter.text.slice(3, 5) }] }] : [])],
        dialogue: [{ start: 0, end: 3, character_name: chapter.ordinal === 1 ? '阿甲' : '甲' },
          ...(chapter.ordinal === 2 ? [{ start: 3, end: 5, character_name: '乙' }] : [])],
      };
    },
  });
  t.after(f.close);
  const { db, jobs, cast } = f;
  const { book, reader, group, input, range } = makeBook(f, body);
  const job = jobs.start(book.id, author);
  for (let i = 0; i < 250 && jobs.get(job.id)?.status !== 'failed'; i++) await delay(5);
  assert.equal(jobs.get(job.id)?.error, 'timeout');
  assert.equal(jobs.get(job.id)?.status, 'failed');
  const review = cast.getAdmin(book.id);
  const analysisId = `progressive:${job.id}`;
  assert.equal(review.analysis_revision_id, analysisId);
  assert.deepEqual(review.analyzed_chapters, [1]);
  assert.deepEqual(review.chapter_results, [
    { chapter_ordinal: 1, analysis_ready: true, ready: false, reason: 'cast_not_published' },
    { chapter_ordinal: 2, analysis_ready: false, ready: false, reason: 'chapter_analysis_pending' },
  ]);
  const [firstChapter, secondChapter] = listChapters(db, book.id);
  const [character] = review.characters;
  assert.deepEqual(character.evidence.map(({ chapterId, quote }) => [chapterId, quote]), [[firstChapter.id, '序🦉']]);
  const draft = { ...input(analysisId), assignments: [{ character_id: character.id, voice_id: group.id }] };
  const preview = cast.suggest(book.id, review);
  assert.equal(preview.suggested?.narration_voice_id, 'narrator');
  assert.equal(preview.match_notes[0].character_id, character.id);
  assert.equal(cast.getAdmin(book.id).published, undefined);
  const invalid = { ...draft, assignments: [{ character_id: 'missing', voice_id: group.id }] };
  assert.throws(() => cast.saveDraft(book.id, invalid), error('invalid_character', 400));
  const confirmed = cast.saveDraft(book.id, draft, { publish: true });
  assert.equal(confirmed.chapter_results[0].ready, true);
  assert.equal(confirmed.chapter_results[1].reason, 'chapter_analysis_pending');
  const token = cast.getSharedPlayback(reader, book.id);
  const analyzed = { ...range, ...token, end: 3 };
  const pending = { ...analyzed, chapter_ordinal: 2, end: 5 };
  const firstResolution = cast.resolveSharedSegment(reader, book.id, analyzed);
  assert.equal(firstResolution.cacheable, true);
  assert.equal(firstResolution.parts[0].voice_id, group.id);
  assert.deepEqual(cast.previewSample(book.id, character.id), { text: '序🦉', source: 'dialogue' });
  assert.equal(cast.previewSample(book.id).source, 'narration');
  assert.throws(() => cast.previewSample(book.id, 'missing'), error('invalid_character', 404));
  assert.throws(() => cast.resolveSharedSegment(reader, book.id, pending), error('chapter_analysis_pending'));
  assert.throws(() => cast.planSharedChapter(reader, book.id, { ...pending, source: 'heading', end: 1 }),
    error('chapter_analysis_pending'));
  assert.throws(() => cast.assertSharedCurrent(reader, book.id, pending), error('chapter_analysis_pending'));
  const playbackId = randomUUID();
  const { cast_revision_id: _castRevision, ...initialRange } = pending;
  assert.equal(cast.planReaderChapter(reader, book.id, initialRange, playbackId).cacheable, false);
  const live = cast.resolveReaderSegment(reader, book.id, pending, playbackId);
  assert.equal(live.cacheable, false);
  assert.deepEqual(live.parts.map(({ voice_id, character_id }) => [voice_id, character_id]), [[narrator, null]]);

  allowSecondChapter = true;
  jobs.action(job.id, 'retry');
  for (let i = 0; i < 250 && jobs.get(job.id)?.status !== 'ready'; i++) await delay(5);
  assert.equal(jobs.get(job.id)?.status, 'ready');
  const complete = cast.getAdmin(book.id);
  assert.deepEqual(complete.analyzed_chapters, [1, 2]);
  assert.equal(complete.chapter_results[0].ready, true);
  assert.equal(complete.chapter_results[1].ready, true);
  assert.equal(complete.cast_revision_id, token.cast_revision_id);
  assert.equal(complete.analysis_revision_id, token.analysis_revision_id);
  assert.deepEqual(complete.published?.assignments, draft.assignments);
  assert.deepEqual(complete.characters.find(({ id }) => id === character.id)?.evidence.map(({ chapterId }) => chapterId),
    [firstChapter.id, secondChapter.id]);
  assert.deepEqual(cast.resolveSharedSegment(reader, book.id, analyzed), firstResolution);
  assert.deepEqual(cast.resolveReaderSegment(reader, book.id, pending, playbackId), live);
  assert.deepEqual(cast.resolveSharedSegment(reader, book.id, pending).parts.map(({ voice_id }) => voice_id), [group.id, narrator]);
  assert.equal(cast.planReaderChapter(reader, book.id, initialRange, randomUUID()).cacheable, true);

  const secondCharacter = complete.characters.find(({ name }) => name === '乙')!;
  const updated = { ...draft, assignments: [...draft.assignments, { character_id: secondCharacter.id, voice_id: null }] };
  assert.equal(cast.getAdmin(book.id).published?.id, token.cast_revision_id);
  const rowSaved = cast.saveBinding(book.id, { content_version: 1, analysis_revision_id: analysisId,
    expected_revision_id: token.cast_revision_id, character_id: secondCharacter.id, voice_id: null });
  assert.deepEqual(rowSaved.published?.assignments, updated.assignments);
  assert.equal(cast.planReaderChapter(reader, book.id, initialRange, randomUUID()).cacheable, true);
  const currentToken = cast.getSharedPlayback(reader, book.id);
  const newlyAnalyzed = cast.resolveSharedSegment(reader, book.id, { ...pending, ...currentToken });
  assert.deepEqual(newlyAnalyzed.parts.map(({ voice_id }) => voice_id), [group.id, narrator]);
  assert.deepEqual(cast.resolveReaderSegment(reader, book.id, pending, playbackId), live);
});

test('manual routing accepts an enabled external voice and stops when its account is disabled', async (t) => {
  const f = fixture(t);
  const { cast, book, reader, settings, group } = f;
  const analysis = f.publishAnalysis(await f.startJob());
  const input = f.input(analysis.id);
  settings.updateGroup(group.id, { routing: 'manual', manual_voice_id: external });
  assert.equal(cast.getAdmin(book.id).voice_options.some(({ id }) => id === group.id), true);
  const published = cast.saveDraft(book.id, input, { publish: true });
  assert.equal(published.ready, true);
  const token = { content_version: 1, cast_revision_id: published.cast_revision_id! };
  cast.assertCurrent(reader, book.id, token);
  const draft = cast.saveDraft(book.id, input).draft!;
  settings.updateAccount('cloud', { enabled: false });
  assert.equal(cast.getAdmin(book.id).voice_options.some(({ id }) => id === group.id), false);
  assert.equal(cast.getPlayback(reader, book.id).reason, 'voice_unavailable');
  assert.throws(() => cast.assertCurrent(reader, book.id, token), error('voice_unavailable'));
  assert.throws(() => cast.publish(book.id, draft.id), error('voice_unavailable'));
  assert.throws(() => cast.saveDraft(book.id, { ...input, fallback: 'hold' }, { publish: true }), error('voice_unavailable'));
  assert.deepEqual(cast.getAdmin(book.id).draft, draft);
  settings.updateGroup(group.id, { routing: 'order' });
  assert.equal(cast.getPlayback(reader, book.id).ready, true);
  settings.setVoiceVisibility(narrator, { visibility: 'group' });
  assert.throws(() => cast.assertCurrent(reader, book.id, token), error('voice_unavailable'));
});

test('server resolves exact UTF-16 body and heading ranges with ambiguous dialogue read by the narrator', async (t) => {
  const f = fixture(t);
  const { cast, book, reader, guest, range, group } = f;
  const dialogueStart = body.indexOf('「');
  const quoteEnd = body.indexOf('」') + 1;
  const secondStart = body.lastIndexOf('「');
  const analysis = f.publishAnalysis(await f.startJob(), null, [
    { start: dialogueStart, end: quoteEnd, characterId: 'a' },
    { start: dialogueStart, end: dialogueStart + 2, characterId: 'a' },
    { start: dialogueStart + 2, end: quoteEnd + 1, characterId: 'b' },
    { start: secondStart, end: body.lastIndexOf('」') + 1, characterId: 'c' },
  ]);
  const published = cast.saveDraft(book.id, f.input(analysis.id), { publish: true });
  const request: BookCastSegmentRequest = { ...range, start: 1, cast_revision_id: published.cast_revision_id! };
  const plan = cast.planChapter(reader, book.id, request);
  const result = cast.resolveSegment(reader, book.id, { ...request, voice_id: external, text: '任意文字' } as BookCastSegmentRequest);
  assert.deepEqual(result.parts.map(({ text, voice_id, character_id }) => [text, voice_id, character_id]), [
    ['🦉\n', narrator, null], ['「你', group.id, 'a'], ['好」', narrator, null], ['和', narrator, 'b'],
    ['声。\n', narrator, null], ['「再会」', narrator, 'c'], ['尾。', narrator, null],
  ]);
  assert.deepEqual(plan.parts, result.parts.map(({ start, end, character_id }) => ({ start, end, character_id })));
  assert.doesNotMatch(JSON.stringify(plan), /voice_id|narrator|你好/);
  assert.equal(plan.source, 'text');
  assert.equal(result.next_offset, null);
  const heading = { ...request, source: 'heading' as const, start: 0, end: title.length };
  assert.deepEqual(cast.planChapter(reader, book.id, heading).parts, [{ start: 0, end: title.length, character_id: null }]);
  assert.deepEqual(cast.resolveSegment(reader, book.id, heading).parts, [
    { start: 0, end: title.length, character_id: null, voice_id: narrator, text: title },
  ]);
  assert.equal(cast.resolveSegment(reader, book.id, { ...request, chapter_ordinal: 2, start: 0, end: 3 }).parts[0].text, '另一章');
  assert.throws(() => cast.planChapter(reader, book.id, { ...request, chapter_ordinal: 3 }), error('chapter_not_found', 404));
  assert.throws(() => cast.resolveSegment(reader, book.id, { ...request, start: 2 }), error('invalid_anchor', 400));
  assert.throws(() => cast.resolveSegment(reader, book.id, { ...heading, end: title.length - 1 }), error('invalid_anchor', 400));
  assert.throws(() => cast.getPlayback(guest, book.id), error('book_not_found', 404));
  assert.throws(() => cast.resolveSegment(guest, book.id, request), error('book_not_found', 404));
  f.db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(reader.id);
  assert.throws(() => cast.assertCurrent(reader, book.id, request), error('book_not_found', 404));
});

test('pagination and UTF-16 ranges stay aligned with the smallest authorized candidate limit', async (t) => {
  const text = '🦉'.repeat(245) + '甲白'.repeat(80);
  const f = fixture(t, text);
  const { cast, book, reader, range } = f;
  const offset = 490;
  const dialogue: Array<{ start: number; end: number; characterId: string }> = [{ start: 0, end: offset, characterId: 'a' }];
  for (let start = offset; start < text.length; start += 2) dialogue.push({ start, end: start + 1, characterId: 'a' });
  const analysis = f.publishAnalysis(await f.startJob(), null, dialogue);
  const published = cast.saveDraft(book.id, f.input(analysis.id), { publish: true });
  const request = { ...range, cast_revision_id: published.cast_revision_id! };
  let start = 0;
  let reconstructed = '';
  let pages = 0;
  while (start < text.length) {
    const page = cast.planChapter(reader, book.id, { ...request, start });
    pages++;
    assert.ok(page.parts.length > 0 && page.parts.length <= 64);
    if (start === 0) assert.deepEqual(page.parts[0], { start: 0, end: 480, character_id: 'a' });
    for (const part of page.parts) {
      assert.equal(part.start, start);
      const { parts, next_offset } = cast.resolveSegment(reader, book.id, { ...request, start, end: part.end });
      assert.equal(parts.length, 1);
      assert.equal(next_offset, null);
      assert.ok([...parts[0].text].length <= 240);
      reconstructed += parts[0].text;
      start = part.end;
    }
    assert.equal(page.next_offset, start < text.length ? start : null);
  }
  assert.equal(pages, 3);
  assert.equal(reconstructed, text);
});

test('stale analysis and content are fenced, and draft and publication survive reopening', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pbs-book-cast-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'books.sqlite');
  const first = makeBook(open(dbPath), body);
  const job = await first.startJob();
  const revision = first.publishAnalysis(job);
  const published = first.cast.saveDraft(first.book.id, first.input(revision.id), { publish: true });
  const staged = first.cast.saveDraft(first.book.id, { ...first.input(revision.id), fallback: 'hold' });
  // Reopen a database with the original draft/published table and neither reader table.
  first.db.exec('DROP TABLE book_cast_reader_leases; DROP TABLE book_cast_archive');
  first.close();
  const f = open(dbPath);
  t.after(f.close);
  const { cast, db, jobs } = f;
  const { book, reader, range } = first;
  const request = { ...range, cast_revision_id: published.cast_revision_id! };
  assert.deepEqual(cast.getAdmin(book.id), staged);
  assert.equal(cast.resolveSegment(reader, book.id, request).fallback, 'sentence');
  const savedOnly = jobs.saveRevision(job, { userId: author, baseRevisionId: revision.id, patch: {} })!;
  assert.equal(cast.getPlayback(reader, book.id).ready, true);
  const nextAi = jobs.saveRevision(job, { userId: author, baseRevisionId: savedOnly.id, patch: {}, publish: true })!;
  assert.equal(cast.getPlayback(reader, book.id).reason, 'analysis_changed');
  assert.equal(cast.getAdmin(book.id).draft?.stale_reason, 'analysis_changed');
  assert.throws(() => cast.publish(book.id, staged.draft!.id), error('analysis_changed'));
  assert.throws(() => cast.resolveSegment(reader, book.id, request), error('analysis_changed'));
  const updated = cast.saveDraft(book.id, first.input(nextAi.id), { publish: true });
  const updatedRequest = { ...request, cast_revision_id: updated.cast_revision_id! };
  updateBook(db, book.id, { title: '新标题' });
  assert.equal(cast.getPlayback(reader, book.id).ready, true);
  updateBook(db, book.id, { title: '新标题', chapters: [{ title, text: '章内容已更换。' }] });
  assert.equal(cast.getPlayback(reader, book.id).reason, 'content_changed');
  assert.equal(jobs.getPublishedRevision(book.id), null);
  assert.throws(() => cast.assertCurrent(reader, book.id, updatedRequest), error('content_changed'));
  assert.throws(() => cast.planChapter(reader, book.id, updatedRequest), error('content_changed'));
  db.prepare('UPDATE books SET content_version = content_version + 1 WHERE id = ?').run(book.id);
  assert.throws(() => cast.resolveSegment(reader, book.id, updatedRequest), error('content_changed'));
});

test('cast-only updates preserve bound chapters, while new devices, chapter switches and jobs use the new cast', async (t) => {
  const { cast, db, book, reader, group, range, startJob, publishAnalysis, input } = fixture(t);
  const admin = findUserByUsername(db, 'admin')!;
  const [left, right, fresh] = [randomUUID(), randomUUID(), randomUUID()];
  const second = { ...range, chapter_ordinal: 2, end: 3 };
  const revision = publishAnalysis(await startJob(), null, [{ start: 0, end: 1, characterId: 'a' }]);
  const draft = input(revision.id);
  const old = cast.saveDraft(book.id, draft, { publish: true }).cast_revision_id!;
  const oldRequest = { ...range, cast_revision_id: old };
  assert.equal(cast.planReaderChapter(reader, book.id, range, left).cast_revision_id, old);
  assert.equal(cast.planReaderChapter(reader, book.id, range, right).cast_revision_id, old);
  const next = cast.saveDraft(book.id, { ...draft, assignments: [], fallback: 'hold' }, { publish: true }).cast_revision_id!;
  const nextRequest = { ...range, cast_revision_id: next };
  assert.notEqual(next, old);
  assert.deepEqual(archivedRevisions(db), [old]);

  assert.equal(cast.planReaderChapter(reader, book.id, oldRequest, left.toUpperCase()).cast_revision_id, old);
  assert.equal(cast.planReaderChapter(reader, book.id, range, left).cast_revision_id, old);
  assert.equal(cast.resolveReaderSegment(reader, book.id, oldRequest, left).parts[0].voice_id, group.id);
  assert.equal(cast.resolveReaderSegment(reader, book.id, oldRequest, left).fallback, 'sentence');
  assert.doesNotThrow(() => cast.assertReaderCurrent(reader, book.id, oldRequest, left, 1));
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, nextRequest, left), error('cast_changed'));
  assert.throws(() => cast.resolveReaderSegment(admin, book.id, oldRequest, left), error('cast_changed'));
  assert.throws(() => cast.planReaderChapter(reader, book.id, oldRequest, fresh), error('cast_changed'));
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, oldRequest, fresh), error('cast_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, oldRequest, fresh, 1, 'playing'), error('cast_changed'));
  assert.throws(() => cast.planReaderChapter(reader, book.id, { ...second, cast_revision_id: old }, left), error('cast_changed'));
  assert.throws(() => cast.planReaderChapter(reader, book.id, { ...second, end: 999 }, left), error('invalid_anchor', 400));
  assert.doesNotThrow(() => cast.assertReaderCurrent(reader, book.id, oldRequest, left, 1));
  assert.equal(cast.planReaderChapter(reader, book.id, range, fresh).cast_revision_id, next);
  assert.equal(cast.resolveReaderSegment(reader, book.id, nextRequest, fresh).parts[0].voice_id, narrator);

  assert.equal(cast.getSharedPlayback(reader, book.id).cast_revision_id, next);
  assert.equal(cast.planChapter(reader, book.id, range).cast_revision_id, next);
  assert.throws(() => cast.planSharedChapter(reader, book.id, oldRequest), error('cast_changed'));
  assert.throws(() => cast.resolveSharedSegment(reader, book.id, oldRequest), error('cast_changed'));
  assert.throws(() => cast.resolveSegment(reader, book.id, oldRequest), error('cast_changed'));
  assert.throws(() => cast.assertSharedCurrent(reader, book.id, oldRequest), error('cast_changed'));

  assert.equal(cast.planReaderChapter(reader, book.id, second, left).cast_revision_id, next);
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, oldRequest, left, 1), error('cast_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, oldRequest, left, 1, 'ended'), error('cast_changed'));
  assert.doesNotThrow(() => cast.assertReaderCurrent(reader, book.id, oldRequest, right, 1));
  cast.readerActivity(reader, book.id, oldRequest, right, 1, 'ended');
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, oldRequest, right), error('cast_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, oldRequest, right, 1, 'playing'), error('cast_changed'));
  assert.deepEqual(archivedRevisions(db), []);
  assert.equal(cast.planReaderChapter(reader, book.id, second, right).cast_revision_id, next);
  cast.readerActivity(reader, book.id, nextRequest, right, 2, 'completed');
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, nextRequest, right, 2), error('cast_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, nextRequest, right, 2, 'ended'), error('cast_changed'));
  assert.throws(() => cast.planReaderChapter(reader, book.id, second, right), error('cast_changed'));
  const count = db.prepare('SELECT COUNT(*) AS n FROM book_cast_reader_leases').get()!.n;
  assert.equal(count, 3);
  assert.equal(cast.planReaderChapter(reader, book.id, second, randomUUID()).cast_revision_id, next);
});

test('reader leases and archive survive reopen, but heartbeat and one pause grace expire independently', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pbs-book-cast-leases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'books.sqlite');
  const minute = 60_000;
  let now = 0;
  const first = makeBook(open(dbPath, () => now), body);
  const { book, reader, range } = first;
  const playing = randomUUID();
  const paused = randomUUID();
  const idle = randomUUID();
  const draft = first.input(first.publishAnalysis(await first.startJob()).id);
  const old = first.cast.saveDraft(book.id, draft, { publish: true }).cast_revision_id!;
  const oldRequest = { ...range, cast_revision_id: old };
  for (const id of [playing, paused, idle]) first.cast.planReaderChapter(reader, book.id, range, id);
  now = 2 * minute;
  first.cast.readerActivity(reader, book.id, oldRequest, paused, 1, 'paused');
  const next = first.cast.saveDraft(book.id, { ...draft, fallback: 'hold' }, { publish: true }).cast_revision_id!;
  assert.deepEqual(archivedRevisions(first.db), [old]);
  first.close();

  const f = open(dbPath, () => now);
  t.after(f.close);
  const { cast, db } = f;
  now = 5 * minute;
  assert.equal(cast.planReaderChapter(reader, book.id, oldRequest, paused).cast_revision_id, old);
  cast.readerActivity(reader, book.id, oldRequest, paused, 1, 'paused');
  cast.readerActivity(reader, book.id, oldRequest, playing, 1, 'playing');
  now = 6 * minute;
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, oldRequest, idle), error('cast_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, oldRequest, idle, 1, 'playing'), error('cast_changed'));
  assert.equal(cast.resolveReaderSegment(reader, book.id, oldRequest, paused).cast_revision_id, old);
  now = 7 * minute;
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, oldRequest, paused, 1), error('cast_changed'));
  cast.pruneReaderLeases();
  assert.deepEqual(archivedRevisions(db), [old]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM book_cast_reader_leases').get()!.n, 1);
  assert.equal(cast.resolveReaderSegment(reader, book.id, oldRequest, playing).cast_revision_id, old);
  now = 11 * minute;
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, oldRequest, playing, 1), error('cast_changed'));
  cast.pruneReaderLeases();
  assert.deepEqual(archivedRevisions(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM book_cast_reader_leases').get()!.n, 0);
  assert.throws(() => cast.planReaderChapter(reader, book.id, oldRequest, playing), error('cast_changed'));
  assert.equal(cast.planReaderChapter(reader, book.id, range, playing).cast_revision_id, next);
});

test('archive fences recheck live ACL, confirmed analysis and book content, even after a fresh publication', async (t) => {
  const { cast, db, book, reader, range, startJob, publishAnalysis, input } = fixture(t);
  const playback = randomUUID();
  const job = await startJob();
  const firstAnalysis = publishAnalysis(job);
  const draft = input(firstAnalysis.id);
  const firstCast = cast.saveDraft(book.id, draft, { publish: true }).cast_revision_id!;
  const old = { ...range, cast_revision_id: firstCast };
  cast.planReaderChapter(reader, book.id, range, playback);
  cast.saveDraft(book.id, { ...draft, fallback: 'hold' }, { publish: true });
  assert.equal(cast.resolveReaderSegment(reader, book.id, old, playback).cast_revision_id, firstCast);
  db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(reader.id);
  assert.throws(() => cast.planReaderChapter(reader, book.id, old, playback), error('book_not_found', 404));
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, old, playback, 1), error('book_not_found', 404));
  assert.throws(() => cast.readerActivity(reader, book.id, old, playback, 1, 'playing'), error('book_not_found', 404));
  db.prepare('UPDATE users SET disabled = 0 WHERE id = ?').run(reader.id);
  const savedOnly = publishAnalysis(job, firstAnalysis.id, [], false);
  assert.doesNotThrow(() => cast.assertReaderCurrent(reader, book.id, old, playback, 1));
  const confirmed = publishAnalysis(job, savedOnly.id);
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, old, playback, 1), error('analysis_changed'));
  const current = cast.saveDraft(book.id, input(confirmed.id), { publish: true }).cast_revision_id!;
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, old, playback), error('analysis_changed'));
  const request = { ...range, cast_revision_id: current };
  assert.equal(cast.planReaderChapter(reader, book.id, range, playback).cast_revision_id, current);
  cast.saveDraft(book.id, { ...input(confirmed.id), fallback: 'hold' }, { publish: true });
  assert.doesNotThrow(() => cast.assertReaderCurrent(reader, book.id, request, playback, 1));
  db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run('edited-hash', book.id);
  assert.throws(() => cast.planReaderChapter(reader, book.id, request, playback), error('content_changed'));
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, request, playback), error('content_changed'));
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, request, playback, 1), error('content_changed'));
  assert.throws(() => cast.readerActivity(reader, book.id, request, playback, 1, 'playing'), error('content_changed'));
  updateBook(db, book.id, { title: book.title, chapters: [{ title, text: '重新校订的正文。' }] });
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, request, playback), error('content_changed'));
  assert.throws(() => cast.assertReaderCurrent(reader, book.id, { ...request, content_version: 2 }, playback, 1),
    error('content_changed'));
});

test('legacy current requests stay compatible without ever creating a lease', async (t) => {
  const { cast, db, book, reader, range, startJob, publishAnalysis, input } = fixture(t);
  const playback = randomUUID();
  const draft = input(publishAnalysis(await startJob()).id);
  const current = cast.saveDraft(book.id, draft, { publish: true }).cast_revision_id!;
  const request = { ...range, cast_revision_id: current };
  assert.equal(cast.planReaderChapter(reader, book.id, range).cast_revision_id, current);
  assert.equal(cast.planReaderChapter(reader, book.id, request).cast_revision_id, current);
  assert.equal(cast.planReaderChapter(reader, book.id, request, playback).cast_revision_id, current);
  assert.equal(cast.resolveReaderSegment(reader, book.id, request, playback).cast_revision_id, current);
  cast.readerActivity(reader, book.id, request, playback, 1, 'playing');
  cast.readerActivity(reader, book.id, request, playback, 1, 'completed');
  assert.throws(() => cast.planReaderChapter(reader, book.id, range, 'not-a-uuid'), error('invalid_anchor', 400));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM book_cast_reader_leases').get()!.n, 0);
  cast.saveDraft(book.id, { ...draft, fallback: 'hold' }, { publish: true });
  assert.deepEqual(archivedRevisions(db), []);
  assert.throws(() => cast.planReaderChapter(reader, book.id, request), error('cast_changed'));
  assert.throws(() => cast.resolveReaderSegment(reader, book.id, request, playback), error('cast_changed'));
});

function archivedRevisions(db: ReturnType<typeof createDatabase>) {
  return db.prepare('SELECT id FROM book_cast_archive ORDER BY id').all().map(({ id }) => id);
}
