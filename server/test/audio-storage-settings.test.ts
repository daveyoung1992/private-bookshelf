import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { SharedAudio, type SharedAudioKey } from '../src/tts/shared-audio.ts';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-test-audio-settings-'));
  const dbPath = join(directory, 'index.sqlite');
  const db = new DatabaseSync(dbPath);
  const time = { now: Date.UTC(2026, 3, 12) };
  const options = {
    capacityBytes: 10_000, minimumFreeBytes: 0, now: () => time.now,
    diskSpace: () => ({ capacityBytes: 20_000, freeBytes: 20_000 }),
  };
  const store = new SharedAudio(db, dbPath, options);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { db, dbPath, options, store, time };
}

function key(book: string, ordinal: number): SharedAudioKey {
  return { book_id: book, content_version: 1, cast_revision_id: 'cast', chapter_ordinal: ordinal,
    source: 'text', start: 0, end: 4 };
}

function audio(value: string) {
  return { audio: Buffer.from(value), contentType: 'audio/x-wav' };
}

test('storage watermarks persist in SQLite and affect new write decisions after reopen', (t) => {
  const { db, dbPath, options, store } = setup(t);
  store.saveStorageWatermarks({ high_watermark: 0.9, low_watermark: 0.6 });
  assert.deepEqual(store.usage().high_watermark_bytes, 9000);
  assert.deepEqual(store.usage().low_watermark_bytes, 6000);
  const reopened = new SharedAudio(db, dbPath, { ...options, highWatermark: 0.5, lowWatermark: 0.2 });
  assert.deepEqual(reopened.usage().high_watermark_bytes, 9000);
  assert.deepEqual(reopened.usage().low_watermark_bytes, 6000);
});

test('selected cleanup works below high water, rechecks active playback, and records a reclaim fact once', (t) => {
  const { db, store } = setup(t);
  const active = key('active', 1);
  const selected = key('selected', 1);
  assert.ok(store.put(active, audio('active-recording')));
  assert.ok(store.put(selected, audio('selected-recording')));
  store.touch(active.book_id, 'reader', 'playback', active.chapter_ordinal,
    { content_version: active.content_version, cast_revision_id: active.cast_revision_id });

  const report = store.storageReport(true);
  const activeCandidate = report.candidates.find((row) => row.book_id === active.book_id);
  const selectedCandidate = report.candidates.find((row) => row.book_id === selected.book_id);
  assert.equal(activeCandidate, undefined);
  assert.ok(selectedCandidate);
  const preview = store.previewSelectedCleanup('admin', { recording_ids: [selectedCandidate.recording_id] });
  assert.ok(preview);
  const result = store.cleanupSelected('admin', preview!.preview_id);
  assert.ok(result);
  assert.equal(result!.reclaimed.length, 1);
  assert.equal(store.lookup(selected), null);
  assert.equal(store.isReclaimed(selected), true);

  const secondPreview = store.previewSelectedCleanup('admin', { recording_ids: [selectedCandidate.recording_id] });
  assert.equal(secondPreview, null);
  assert.equal(db.prepare('SELECT count(*) AS count FROM shared_audio_reclaims').get()?.count, 1);
});

test('selected cleanup rejects an expired preview without touching the recording', (t) => {
  const { store, time } = setup(t);
  const chapter = key('expired', 1);
  assert.ok(store.put(chapter, audio('expired-recording')));
  const candidate = store.storageReport(true).candidates[0]!;
  const preview = store.previewSelectedCleanup('admin', { recording_ids: [candidate.recording_id] });
  assert.ok(preview);
  time.now += 5 * 60_000;
  assert.equal(store.cleanupSelected('admin', preview!.preview_id), null);
  assert.notEqual(store.lookup(chapter), null);
});

test('selected cleanup rejects a stale preview after the chapter becomes protected', (t) => {
  const { store } = setup(t);
  const chapter = key('stale', 1);
  assert.ok(store.put(chapter, audio('stale-recording')));
  const candidate = store.storageReport(true).candidates[0]!;
  const preview = store.previewSelectedCleanup('admin', { recording_ids: [candidate.recording_id] });
  assert.ok(preview);
  store.touch(chapter.book_id, 'reader', 'playback', chapter.chapter_ordinal,
    { content_version: chapter.content_version, cast_revision_id: chapter.cast_revision_id });
  assert.equal(store.cleanupSelected('admin', preview!.preview_id), null);
  assert.notEqual(store.lookup(chapter), null);
});
