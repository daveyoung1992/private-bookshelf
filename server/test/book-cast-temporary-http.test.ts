import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { updateBook, updateUser } from '../src/admin.ts';
import { readerCharacterId } from '../src/analysis/reader-character-id.ts';
import { chapterId } from '../src/tts/audio-identity.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { CastPlayback } from '../src/tts/cast-playback.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { monthlyCharsUsed } from '../src/tts/personal-usage.ts';
import { auth } from './helpers.ts';
import { operationBody } from './openapi.ts';
import { completeChapters, expectStatus, firstSentence, heading, json, playbackFixture, secondSentence } from './playback-fixture.ts';

type Fixture = Awaited<ReturnType<typeof playbackFixture>>;
type CastPlan = {
  cast_revision_id: string;
  plan_revision_id: string;
  manifest_id: string;
  parts: { start: number; end: number; character_id: string | null }[];
};

async function dialogueBinding(f: Fixture, ordinal = 1) {
  const [, ...sentences] = completeChapters[ordinal - 1]!;
  const scope = { playback_id: randomUUID(), content_version: 1, chapter_ordinal: ordinal,
    source: 'text', start: 0, end: sentences.join('').length };
  const plan = await json<CastPlan>(await f.send(`${f.bookPath}/book-cast/plan`, f.reader, { ...scope, plan_protocol: 1 }));
  const part = plan.parts.find(({ character_id }) => character_id !== null);
  assert.ok(part?.character_id);
  assert.deepEqual([part.start, part.end], [0, sentences[0]!.length]);
  const rawId = f.app.bookCast.getAdmin(f.book.id).characters[0]!.id;
  const characters = await json<{ characters: { id: string }[] }>(await f.app.request(`${f.bookPath}/characters?chapter=${ordinal}`, auth(f.reader)));
  assert.equal(part.character_id, readerCharacterId(f.book.id, rawId));
  assert.equal(part.character_id, characters.characters[0]!.id);
  assert.notEqual(part.character_id, rawId);
  if (sentences.length > 1) assert.equal(plan.parts[1]!.character_id, null);
  assert.ok(!JSON.stringify(plan).includes(`"character_id":"${rawId}"`));
  const binding = { ...scope, start: part.start, end: part.end, sentence_start: part.start, rate: 1,
    cast_revision_id: plan.cast_revision_id, plan_revision_id: plan.plan_revision_id, manifest_id: plan.manifest_id };
  return { binding, rawId, temporary: { temporary_voice_id: 'narrator', temporary_character_id: part.character_id } };
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal((await json<{ code: string }>(response, status)).code, code);
}

test('CastSpeak contract accepts only a complete temporary voice and character pair', () => {
  const { validate } = operationBody('POST', '/api/books/{bookId}/book-cast/speak');
  assert.ok(validate);
  const binding = { content_version: 1, chapter_ordinal: 1, source: 'text', start: 0, end: 3,
    sentence_start: 0, rate: 1, playback_id: randomUUID(), cast_revision_id: randomUUID() };
  assert.equal(validate(binding), true);
  const temporary = { temporary_voice_id: 'voice', temporary_character_id: 'character' };
  assert.equal(validate({ ...binding, ...temporary }), true);
  for (const invalid of [
    { temporary_voice_id: 'voice' }, { temporary_character_id: 'character' },
    { ...temporary, temporary_voice_id: null }, { ...temporary, temporary_character_id: '' },
    { ...temporary, temporary_voice_id: ' voice' }, { ...temporary, temporary_character_id: 'x'.repeat(201) },
  ]) assert.equal(validate({ ...binding, ...invalid }), false);
});

test('temporary cast speech only uses public voices and bypasses shared audio and role affinity', { timeout: 15_000 }, async t => {
  let fail = false;
  const f = await playbackFixture(t, { browser: true, coldStart: true, failSpeech: () => fail ? 503 : undefined });
  const { binding, temporary, rawId } = await dialogueBinding(f);
  const path = `${f.bookPath}/book-cast/speak`;
  const speak = (extra: Record<string, unknown> = {}, token = f.reader) => f.send(path, token, { ...binding, ...extra });
  const available = (extra: Record<string, unknown> = {}) => f.app.request(`${f.bookPath}/book-cast/available-audio`, auth(f.reader, {
    headers: { 'X-PBS-Cast-Range': encodeURIComponent(JSON.stringify({ ...binding, ...extra })) },
  }));
  const { db } = f.app;
  const snapshot = () => ['book_cast_revisions', 'tts_reading_plans', 'tts_reading_parts', 'tts_audio_manifests', 'tts_manifest_cast',
    'tts_manifest_entries', 'tts_manifest_pins', 'shared_audio_chapters', 'shared_audio_objects', 'shared_audio_segments',
    'shared_audio_chapter_voices', 'shared_audio_playback_snapshots', 'audio_jobs', 'tts_plan_work']
    .map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const reads = [t.mock.method(SharedAudio.prototype, 'get'), t.mock.method(SharedAudio.prototype, 'playbackChapter'),
    t.mock.method(SharedAudio.prototype, 'chapterVoice'), t.mock.method(CastPlayback.prototype, 'get'),
    t.mock.method(CastPlayback.prototype, 'put')];
  const readCounts = () => reads.map(spy => spy.mock.callCount());
  const hear = async (response: Response, source: 'shared' | 'live') => {
    await expectStatus(response, 200);
    assert.equal(response.headers.get('x-pbs-audio-source'), source);
    assert.equal(response.headers.get('x-pbs-audio-rate'), 'client');
    assert.equal(response.headers.get('x-pbs-preview-voice-label'), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.clips.get(firstSentence));
  };
  const temporaryCall = async (override = temporary) => {
    const before = snapshot();
    const counts = readCounts();
    const usage = monthlyCharsUsed(db, f.owner.id);
    const calls = f.calls.length;
    await hear(await speak(override), 'live');
    assert.equal(f.calls.length, calls + 1);
    assert.equal(f.speakers.get(firstSentence), 'fixture');
    assert.equal(monthlyCharsUsed(db, f.owner.id), usage + firstSentence.length);
    assert.deepEqual(snapshot(), before, 'temporary synthesis must not publish or stock any recording');
    assert.deepEqual(readCounts(), counts, 'temporary synthesis must bypass cache and playback affinity');
  };

  assert.equal((await available()).status, 204);
  await temporaryCall();
  assert.equal((await available()).status, 204, 'a temporary synthesis cannot fill a missing shared clip');
  await hear(await speak(), 'live');
  assert.equal(f.speakers.get(firstSentence), 'fixture-character');
  await temporaryCall();
  await temporaryCall();
  const callsAfterOverrides = f.calls.length;
  await hear(await speak(), 'shared');
  await hear(await available(), 'shared');
  assert.equal(f.calls.length, callsAfterOverrides, 'the original shared recording remains available');

  const { group } = await json<{ group: { id: string } }>(await f.send('/api/admin/tts/groups', f.admin, {
    label: 'Temporary public group', language: 'zh-CN', gender: 'neutral', enabled: true, listed: true,
    routing: 'order', members: [{ voice_id: 'narrator' }],
  }), 201);
  await temporaryCall({ ...temporary, temporary_voice_id: group.id });
  await expectStatus(await f.send(`/api/admin/tts/groups/${group.id}`, f.admin, { listed: false }, 'PUT'), 200);
  await expectError(await speak({ ...temporary, temporary_voice_id: group.id }), 400, 'invalid_voice');
  await expectStatus(await f.send(`/api/admin/tts/groups/${group.id}`, f.admin, { listed: true, enabled: false }, 'PUT'), 200);
  await expectError(await speak({ ...temporary, temporary_voice_id: group.id }), 400, 'invalid_voice');
  for (const visibility of ['group', 'off']) {
    await expectStatus(await f.send('/api/admin/tts/voices/narrator', f.admin, { visibility }, 'PUT'), 200);
    await expectError(await speak(temporary), 400, 'invalid_voice');
  }
  await expectStatus(await f.send('/api/admin/tts/voices/narrator', f.admin, { visibility: 'public' }, 'PUT'), 200);

  const callsBeforeRejection = f.calls.length;
  const sharedBeforeRejection = snapshot();
  for (const invalid of [
    { temporary_voice_id: 'narrator' }, { temporary_character_id: temporary.temporary_character_id },
    { ...temporary, temporary_voice_id: null }, { ...temporary, temporary_character_id: 42 },
    { ...temporary, temporary_voice_id: '' }, { ...temporary, temporary_character_id: ' ' },
    { ...temporary, temporary_voice_id: ' narrator' }, { ...temporary, temporary_character_id: 'x'.repeat(201) },
    { ...temporary, temporary_character_id: randomUUID() },
    { ...temporary, temporary_character_id: rawId },
    { ...temporary, temporary_character_id: readerCharacterId('other-book', rawId) },
    { ...temporary, source: 'heading', start: 0, end: heading.length },
    { ...temporary, start: firstSentence.length, end: firstSentence.length + secondSentence.length, sentence_start: firstSentence.length },
  ]) await expectError(await speak(invalid), 400, 'invalid_anchor');
  await expectError(await speak({ ...temporary, temporary_voice_id: 'missing' }), 400, 'invalid_voice');
  await expectError(await available(temporary), 400, 'invalid_anchor');
  await expectError(await f.send(`${f.bookPath}/book-cast/plan`, f.reader, {
    ...binding, rate: undefined, sentence_start: undefined, plan_protocol: 1, ...temporary,
  }), 400, 'invalid_anchor');
  await expectError(await speak({ ...temporary, content_version: 2 }), 409, 'content_changed');
  await expectError(await speak({ ...temporary, cast_revision_id: randomUUID() }), 409, 'cast_changed');
  await expectError(await speak({ ...temporary, manifest_id: randomUUID() }), 409, 'plan_changed');
  await expectError(await speak({ ...temporary, plan_revision_id: randomUUID() }), 409, 'plan_changed');
  await expectError(await speak(temporary, f.other), 409, 'plan_changed');
  await expectError(await speak({ ...temporary, playback_id: randomUUID(), plan_revision_id: undefined, manifest_id: undefined }), 409, 'plan_changed');
  assert.equal(f.calls.length, callsBeforeRejection);
  assert.deepEqual(snapshot(), sharedBeforeRejection);

  const denySend = t.mock.method(ManagedTtsSettings.prototype, 'canSendBook', () => false);
  await expectError(await speak(temporary), 503, 'no_candidate');
  denySend.mock.restore();
  f.app.config.ttsMonthlyCharLimit = monthlyCharsUsed(db, f.owner.id);
  await expectError(await speak(temporary), 429, 'quota');
  f.app.config.ttsMonthlyCharLimit = 0;
  assert.equal(f.calls.length, callsBeforeRejection);

  const attempts = db.prepare(`SELECT voice_id, source, budget, work_key FROM managed_tts_attempts WHERE status='succeeded' ORDER BY rowid`).all();
  assert.deepEqual(attempts.filter(({ voice_id }) => voice_id === 'narrator').map(row => ({ ...row })), Array.from({ length: 4 }, () => ({
    voice_id: 'narrator', source: 'immediate', budget: 'personal', work_key: null,
  })));
  const audits = db.prepare(`SELECT detail FROM audit_log WHERE actor_id=? AND action='tts.speak' AND outcome='success' AND target=?`)
    .all(f.owner.id, f.book.id);
  assert.equal(audits.filter(({ detail }) => String(detail).includes('temporary_voice=true')).length, 4);
  assert.ok(audits.every(({ detail }) => !String(detail).includes(firstSentence)));

  fail = true;
  await expectStatus(await speak(temporary), 503);
  assert.equal(f.calls.length, callsBeforeRejection + 1, 'supplier failure must not fall back to default or cached audio');
  assert.deepEqual(snapshot(), sharedBeforeRejection);
  await hear(await speak(), 'shared');
});

test('legacy stored plans also expose only public character IDs with and without a cached dialogue clip', { timeout: 15_000 }, async t => {
  const f = await playbackFixture(t, { browser: true, coldStart: true });
  const { db, config, bookCast } = f.app;
  const cast = bookCast.getAdmin(f.book.id).published!;
  const chapter = { book_id: f.book.id, content_version: 1, cast_revision_id: cast.id, chapter_ordinal: 1 };
  const insert = db.prepare(`INSERT INTO shared_audio_chapters (id, book_id, content_version, cast_revision_id, chapter_ordinal, expected, reclaimed)
    VALUES (?, ?, ?, ?, ?, NULL, 0)`);
  for (const ordinal of [1, 2]) insert.run(chapterId({ ...chapter, chapter_ordinal: ordinal }), f.book.id, 1, cast.id, ordinal);
  const storage = new SharedAudio(db, config.dbPath, { minimumFreeBytes: 0 });
  const key = { ...chapter, source: 'text' as const, start: 0, end: firstSentence.length };
  const rawId = bookCast.getAdmin(f.book.id).characters[0]!.id;
  assert.ok(storage.putImmediate(key, { audio: f.clips.get(firstSentence)!, contentType: 'audio/wav',
    actualVoiceId: 'character', provider: 'qwen', roleKey: JSON.stringify(rawId) }));
  new ReadingPlanStore(db, storage, { getCastAnalysis: () => null });
  const cold = await dialogueBinding(f, 2);
  const warm = await dialogueBinding(f);
  for (const item of [cold, warm]) assert.equal(db.prepare('SELECT origin FROM tts_reading_plans WHERE id=?')
    .get(item.binding.plan_revision_id)?.origin, 'legacy');
  assert.deepEqual(storage.cachedRanges(key), [{ start: 0, end: firstSentence.length }]);
  assert.deepEqual(warm.temporary, cold.temporary);
  const speak = (characterId: string) => f.send(`${f.bookPath}/book-cast/speak`, f.reader, {
    ...warm.binding, ...warm.temporary, temporary_character_id: characterId,
  });
  await expectError(await speak(warm.rawId), 400, 'invalid_anchor');
  const audio = await expectStatus(await speak(warm.temporary.temporary_character_id), 200);
  assert.equal(audio.headers.get('x-pbs-audio-source'), 'live');
  await audio.arrayBuffer();
  assert.equal(f.speakers.get(firstSentence), 'fixture');
  assert.equal(f.calls.length, 1);
});

test('temporary cast speech rechecks ACL, content and plan authorization through live delivery', { timeout: 15_000 }, async t => {
  let duringSpeech: (() => void) | undefined;
  const f = await playbackFixture(t, { browser: true, coldStart: true, failSpeech: () => { duringSpeech?.(); return undefined; } });
  const { binding, temporary } = await dialogueBinding(f);
  const speak = () => f.send(`${f.bookPath}/book-cast/speak`, f.reader, { ...binding, ...temporary });
  const { db } = f.app;
  const revoke = () => updateUser(db, f.owner.id, { accessScope: 'selected', allowedBookIds: [] });
  revoke();
  assert.equal((await speak()).status, 404);
  assert.equal(f.calls.length, 0);
  updateUser(db, f.owner.id, { accessScope: 'all' });
  duringSpeech = revoke;
  assert.equal((await speak()).status, 404, 'revocation while synthesizing must prevent audio delivery');
  assert.equal(f.calls.length, 1);
  updateUser(db, f.owner.id, { accessScope: 'all' });
  duringSpeech = () => db.prepare('DELETE FROM tts_plan_sessions WHERE playback_id=?').run(binding.playback_id);
  await expectError(await speak(), 409, 'plan_changed');
  assert.equal(f.calls.length, 2);
  const next = await dialogueBinding(f);
  duringSpeech = () => updateBook(db, f.book.id, { title: f.book.title, chapters: [{ title: heading, text: '新版本。' }] });
  await expectError(await f.send(`${f.bookPath}/book-cast/speak`, f.reader, { ...next.binding, ...next.temporary }), 409, 'content_changed');
  assert.equal(f.calls.length, 3);
});
