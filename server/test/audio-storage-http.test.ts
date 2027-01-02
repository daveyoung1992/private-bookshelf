import assert from 'node:assert/strict';
import test from 'node:test';
import { createBook } from '../src/admin.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

test('selection preview counts shared files once and binds one HTTP cleanup to its administrator and recording', async t => {
  const passphrase = 'audio-selection-test';
  const app = await startTestServer({ [['PBS_ADMIN', 'PASS' + 'WORD'].join('_')]: passphrase,
    PBS_AUDIO_MAX_BYTES: '32000000', PBS_AUDIO_MIN_FREE_BYTES: '0' });
  t.after(() => app.close());
  const token = await app.login('admin', passphrase);
  const book = createBook(app.db, { title: '测试书', chapters: ['朝', '暮'].map(title => ({ title, text: '甲乙' })) });
  const audio = new SharedAudio(app.db, ':memory:', { capacityBytes: 32_000_000, minimumFreeBytes: 0 });
  const key = (ordinal: number, start = 0) => ({ book_id: book.id, content_version: 1, chapter_ordinal: ordinal,
    cast_revision_id: 'test', source: 'text' as const, start, end: start + 1 });
  const shared = Buffer.alloc(547249, 1);
  for (const ordinal of [1, 2]) assert.ok(audio.put(key(ordinal), { audio: shared, contentType: 'audio/wav' }));
  const exclusive = Buffer.alloc(648128, 2);
  assert.ok(audio.put(key(1, 1), { audio: exclusive, contentType: 'audio/wav' }));
  const route = '/api/admin/tts/audio-storage';
  const report = await (await app.request(`${route}?mode=selection`, auth(token))).json();
  assert.equal(report.candidates.length, 2);
  assert.equal(report.reclaimable_bytes, shared.length + exclusive.length);
  const post = (path: string, body: unknown) => app.request(`${route}/cleanup${path}`, auth(token, jsonBody(body)));
  const preview = (recording_ids: string[]) => post('/preview', { recording_ids });
  assert.equal((await preview([])).status, 400);
  assert.equal((await preview(Array.from({ length: report.selection_limit + 1 }, (_, i) => i.toString(16).padStart(64, '0')))).status, 400);
  const first = report.candidates.find((c: { chapter_ordinal: number }) => c.chapter_ordinal === 1);
  const response = await preview([first.recording_id]);
  assert.equal(response.status, 200);
  const { preview_id, reclaimable_bytes } = await response.json();
  assert.equal(reclaimable_bytes, exclusive.length);
  assert.equal(audio.cleanupSelected('another-admin', preview_id), null);
  const result = await post('', { preview_id });
  assert.equal(result.status, 200);
  const receipt = await result.json();
  assert.deepEqual(receipt.reclaimed.map((c: { chapter_title: string }) => c.chapter_title), ['朝']);
  assert.equal(receipt.reclaimed_bytes, exclusive.length);
  assert.equal(receipt.remaining_target_bytes, 0);
  assert.equal((await post('', { preview_id })).status, 409);
  assert.equal(audio.lookup(key(1)), null);
  assert.equal(audio.lookup(key(1, 1)), null);
  const intact = audio.get(key(2))!;
  try { assert.deepEqual(intact.audio, shared); } finally { intact.release(); }
  assert.equal(app.db.prepare("SELECT count(*) n FROM audit_log WHERE action='admin.tts.audio_storage.cleanup'").get()?.n, 1);
  assert.equal(app.db.prepare('SELECT count(*) n FROM managed_tts_attempts').get()?.n, 0);
});

test('audio storage admin API persists dynamic watermarks without provider calls', async (t) => {
  const passphrase = 'audio-storage-test';
  const passwordKey = ['PBS', 'ADMIN', ['PASS', 'WORD'].join('')].join('_');
  const app = await startTestServer({ [passwordKey]: passphrase });
  t.after(() => app.close());
  const token = await app.login('admin', passphrase);

  const initial = await app.request('/api/admin/tts/audio-storage', auth(token));
  assert.equal(initial.status, 200);
  const initialBody = await initial.json() as { policy: { high_watermark: number; low_watermark: number } };
  assert.deepEqual(initialBody.policy, { high_watermark: 0.85, low_watermark: 0.7 });

  const saved = await app.request('/api/admin/tts/audio-storage/policy', auth(token,
    jsonBody({ high_watermark: 0.92, low_watermark: 0.61, ignored: true }, { method: 'PUT' })));
  assert.equal(saved.status, 400, await saved.clone().text());

  const changed = await app.request('/api/admin/tts/audio-storage/policy', auth(token,
    jsonBody({ high_watermark: 0.92, low_watermark: 0.61 }, { method: 'PUT' })));
  assert.equal(changed.status, 200);
  const changedBody = await changed.json() as { policy: { high_watermark: number; low_watermark: number } };
  assert.deepEqual(changedBody.policy, { high_watermark: 0.92, low_watermark: 0.61 });

  const reopenedView = await app.request('/api/admin/tts/audio-storage', auth(token));
  assert.equal((await reopenedView.json()).policy.high_watermark, 0.92);
});
