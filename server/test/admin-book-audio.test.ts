import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBook, createUser, parseUserInput } from '../src/admin.ts';
import { getBookContentIdentity } from '../src/db.ts';
import { listAdminBookAudio } from '../src/tts/admin-book-audio.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { chapterId } from '../src/tts/audio-identity.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { initReadingPlanSchema } from '../src/tts/reading-plan-schema.ts';
import { SharedAudio, type SharedAudioKey } from '../src/tts/shared-audio.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const adminPassphrase = ['local', 'audio', 'inventory'].join('-');

test('inventory counts only the active manifest and uses its whole roster for the expected count', async (t) => {
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: adminPassphrase });
  t.after(() => app.close());
  const db = app.db;
  initReadingPlanSchema(db);
  const book = createBook(db, { title: '远岸', chapters: [{ title: '书名', text: '渡船穿过水面。' }] });
  const { content_version, content_hash } = getBookContentIdentity(db, book.id)!;
  const token = { book_id: book.id, content_version, cast_revision_id: 'cast', analysis_revision_id: 'analysis' };
  const cast = { publishedToken: () => token };
  const base = { ...token, chapter_ordinal: 1, source: 'text' as const, start: 0, end: 2 };
  const store = new SharedAudio(db, ':memory:');
  const wave = (text: string) => buildSineWav({ sampleRate: 24000, durationMs: 50, frequencyHz: 200 + text.charCodeAt(0) });
  const save = (key: SharedAudioKey, text: string) => {
    const lease = store.reserve(key)!;
    assert.ok(store.put(key, { audio: wave(text), contentType: 'audio/wav' }, lease));
    lease.release();
  };
  save(base, 'legacy');
  assert.equal(store.markComplete(base, [base]), true);
  for (const [manifest_id, state] of [['active', 'active'], ['retained', 'retained'], ['staging', 'staging']] as const) {
    const plan_revision_id = `plan-${manifest_id}`;
    const segment = { ...base, plan_revision_id, manifest_id, format: DEFAULT_FORMAT };
    db.prepare(`INSERT INTO tts_reading_plans (id, book_id, content_version, content_hash, chapter_ordinal, chapter_hash,
      rules_version, input_digest, origin, diagnostics_json, created_at) VALUES (?, ?, ?, ?, 1, 'chapter', 'rules', ?, 'rules', '[]', 0)`)
      .run(plan_revision_id, book.id, content_version, content_hash, plan_revision_id);
    db.prepare(`INSERT INTO tts_reading_parts (plan_id, position, source, start, end, sentence_start, text_hash, pronunciations_json, part_digest)
      VALUES (?, 0, 'text', 0, 2, 0, 'text', '[]', 'first'), (?, 1, 'text', 2, 4, 0, 'text', '[]', 'second')`)
      .run(plan_revision_id, plan_revision_id);
    db.prepare(`INSERT INTO tts_audio_manifests (id, book_id, content_version, content_hash, chapter_ordinal, plan_id,
      cast_revision_id, format, storage_chapter_id, state, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0)`)
      .run(manifest_id, book.id, content_version, content_hash, plan_revision_id, token.cast_revision_id, DEFAULT_FORMAT,
        chapterId(segment), state === 'retained' ? 'staging' : state);
    db.prepare(`INSERT INTO tts_manifest_entries (manifest_id, position, source, start, end, part_digest)
      SELECT ?, position, source, start, end, part_digest FROM tts_reading_parts WHERE plan_id = ?`)
      .run(manifest_id, plan_revision_id);
    save(segment, manifest_id);
    if (state === 'retained') {
      const second = { ...segment, start: 2, end: 4 };
      save(second, 'more audio');
      assert.equal(store.markComplete(segment, [segment, second]), true);
      db.prepare("UPDATE tts_audio_manifests SET state = 'retained' WHERE id = ?").run(manifest_id);
    }
  }
  const inventory = listAdminBookAudio(db, cast, book.id, new URLSearchParams());
  assert.deepEqual(inventory.chapters.map((row) => ({ ...row })), [{ chapter_ordinal: 1, title: '书名', status: 'partial',
    segments: 1, expected_segments: 2, bytes: wave('active').length }]);
  assert.equal(listAdminBookAudio(db, cast, book.id, new URLSearchParams({ status: 'complete' })).filtered_total, 0);
});

test('chapter audio inventory includes never-generated chapters and paginates the current book', async (t) => {
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: adminPassphrase });
  t.after(() => app.close());
  const book = createBook(app.db, { title: '远岸', chapters: Array.from({ length: 1_000 }, (_, index) => ({
    title: `第 ${index + 1} 章`, text: '渡船穿过水面。',
  })) });
  const admin = await app.login('admin', adminPassphrase);
  const memberPassphrase = ['local', 'member', 'inventory'].join('-');
  createUser(app.db, parseUserInput({ username: 'audio-member', [['pass', 'word'].join('')]: memberPassphrase }, true));
  const member = await app.login('audio-member', memberPassphrase);
  const endpoint = `/api/admin/tts/books/${book.id}/audio`;
  assert.equal((await app.request(endpoint)).status, 401);
  assert.equal((await app.request(endpoint, auth(member))).status, 403);
  assert.equal((await app.request(`${endpoint}?page=0`, auth(admin))).status, 400);
  assert.equal((await app.request(`${endpoint}?status=unknown`, auth(admin))).status, 400);
  const response = await app.request(`${endpoint}?page=20&status=empty`, auth(admin));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.total_chapters, 1000);
  assert.equal(result.filtered_total, 1000);
  assert.equal(result.cast_revision_id, null);
  assert.equal(result.chapters.length, result.per_page);
  assert.deepEqual(result.chapters.at(-1), {
    chapter_ordinal: 1000, title: '第 1000 章', status: 'empty', segments: 0, expected_segments: null, bytes: 0,
  });
  const searched = await app.request(`${endpoint}?${new URLSearchParams({ q: '第１４７ 章', status: 'empty', per_page: '1' })}`, auth(admin));
  assert.equal(searched.status, 200);
  const found = await searched.json();
  assert.equal(found.total_chapters, 1000);
  assert.equal(found.filtered_total, 1);
  assert.equal(found.per_page, 1);
  assert.deepEqual(found.chapters.map((row: { chapter_ordinal: number }) => row.chapter_ordinal), [147]);
  const digits = await (await app.request(`${endpoint}?q=147`, auth(admin))).json();
  assert.deepEqual(digits.chapters, found.chapters);
  const next = await (await app.request(`${endpoint}?q=14&per_page=2&page=2`, auth(admin))).json();
  assert.equal(next.filtered_total, 20);
  assert.deepEqual(next.chapters.map((row: { chapter_ordinal: number }) => row.chapter_ordinal), [140, 141]);
  assert.equal((await app.request(`${endpoint}?per_page=101`, auth(admin))).status, 400);
  app.db.prepare('UPDATE chapters SET title=? WHERE book_id=? AND ordinal=?').run('　 ', book.id, 147);
  const legacyTitle = await (await app.request(`${endpoint}?q=第147章`, auth(admin))).json();
  assert.equal(legacyTitle.chapters[0].title, '第 147 章');
  const regeneration = `/api/admin/tts/books/${book.id}/cast/regeneration`;
  const regenerationInput = { start: 1, end: 1000, expected_cast_revision_id: 'missing' };
  assert.equal((await app.request(regeneration, auth(member, jsonBody({ ...regenerationInput, confirm: true })))).status, 403);
  assert.equal((await app.request(regeneration, auth(admin, jsonBody(regenerationInput)))).status, 400);
  for (const field of ['binding', 'fallback']) {
    assert.equal((await app.request(`/api/admin/tts/books/${book.id}/cast/${field}`,
      auth(member, jsonBody({}, { method: 'PUT' })))).status, 403);
  }
});
