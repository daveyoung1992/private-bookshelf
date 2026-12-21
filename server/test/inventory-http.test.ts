import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { InventoryEvents } from '../src/tts/inventory-events.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { auth, startTestServer } from './helpers.ts';
import { playbackFixture, completeChapters, expectStatus, json } from './playback-fixture.ts';

const inventory = '/api/admin/tts/inventory';

test('upgrade retires the old whole-book producer and restores real listening position without using the production cursor', async t => {
  const { app, reader, openVirtual, send } = await playbackFixture(t);
  const chapter = await openVirtual();
  await expectStatus(await send(`/api/playback-sessions/${chapter.sid}/activity`, reader, {
    sequence: 1, state: 'playing', position_sample: 100, played_ms: 4, intervals: [[0, 100]],
  }), 200);
  const dir = mkdtempSync(join(tmpdir(), 'pbs-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'upgrade.db');
  // Snapshot synchronously so pending playback callbacks cannot reuse the connection mid-copy.
  app.db.prepare('VACUUM INTO ?').run(file);
  const previous = new DatabaseSync(file);
  previous.exec(`DELETE FROM listening_progress;
    DELETE FROM audio_inventory_books;
    UPDATE audio_jobs SET automatic=1, selection_json='{"kind":"all"}', chapter_end=3, status='running',
      owner='previous-worker',lease_until=0,finished_at=NULL;`);
  previous.close();
  const upgraded = await startTestServer({ PBS_DB_PATH: file,
    PBS_TTS_ACCOUNTS: JSON.stringify([{ id: 'tts', provider: 'mock', label: 'Fixture', local: true,
      allow_storage: false, voices: [{ id: 'narrator', provider_voice_id: 'fixture', label: 'Narrator', gender: 'neutral', language: 'zh-CN' }] }]),
  });
  t.after(() => upgraded.close());
  const { db } = upgraded;
  assert.equal(db.prepare('SELECT status FROM audio_jobs').get()?.status, 'superseded');
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_inventory_books').get()?.n, 1);
  assert.equal(db.prepare('SELECT ordinal FROM audio_inventory_positions').get()?.ordinal, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_job_chapters WHERE completed=1').get()?.n, 2);
});
type Stock = { book_id: string; positions: number[]; priority: number; paused: boolean; continuous_ready: number; target: number };

test('inventory event delivery is deferred, deduplicated, and atomic across consumer restart', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books(id TEXT PRIMARY KEY); INSERT INTO books VALUES('a'),('b');
    CREATE TABLE users(id TEXT PRIMARY KEY); INSERT INTO users VALUES('u');
    CREATE TABLE consumed(book TEXT,seq INTEGER)`);
  const event = { book_id: 'a', user_id: 'u', ordinal: 2, content_version: 1, cast_revision_id: 'v',
    session_id: 'run', sequence: 1, state: 'playing' as const, rate: 1, played_ms: 0 };
  const record = (e: { book_id: string; sequence: number }) => db.prepare('INSERT INTO consumed VALUES(?,?)').run(e.book_id, e.sequence);
  const events = new InventoryEvents(db, e => {
    record(e);
    if (e.book_id === 'a') throw new Error('fixture failure');
  });
  events.publish(event);
  events.publish(event);
  events.publish({ ...event, sequence: 2 });
  events.publish({ ...event, book_id: 'b' });
  assert.equal(db.prepare('SELECT count(*) AS n FROM consumed').get()?.n, 0);
  events.drain();
  events.close();
  assert.equal(db.prepare('SELECT group_concat(book) AS books FROM consumed').get()?.books, 'b');
  const recovered = new InventoryEvents(db, record);
  recovered.drain();
  recovered.drain();
  assert.equal(db.prepare(`SELECT group_concat(seq) AS seen FROM consumed WHERE book='a'`).get()?.seen, '1,2');
  assert.equal(db.prepare('SELECT count(*) AS n FROM audio_inventory_events').get()?.n, 0);
  recovered.close();
  db.close();
});

test('new publications stock only chapter one, media activity raises demand once and resume supplies chapter two', async t => {
  const { app, admin, reader, book, send, openVirtual, calls } = await playbackFixture(t, { inventory: true });
  const stock = async () => (await json<{ inventory: Stock[] }>(await app.request(inventory, auth(admin)))).inventory[0]!;
  const pause = `${inventory}/${book.id}/pause`;
  await expectStatus(await app.request(inventory, auth(reader)), 403);
  await expectStatus(await send(pause, reader, {}), 403);
  await expectStatus(await send('/api/admin/tts/audio-jobs', admin, { book_id: book.id, selection: { kind: 'all' } }), 400);
  const first = await stock();
  assert.equal(first.book_id, book.id);
  assert.equal(first.continuous_ready, 1);
  assert.equal(first.target, 1);
  await expectStatus(await send(pause, admin, {}), 200);
  assert.equal((await stock()).paused, true);
  const chapter = await openVirtual();
  const media = `/api/playback-sessions/${chapter.sid}`;
  await expectStatus(await app.request(`${media}/next-audio`, auth(reader)), 204);
  assert.deepEqual((await stock()).positions, [], 'opening media and probing the next chapter do not signal real playback');
  const event = { sequence: 1, rate: 2, state: 'playing', position_sample: 100, played_ms: 4, intervals: [[0,100]] };
  for (let i = 0; i < 2; i++) await expectStatus(await send(`${media}/activity`, reader, event), 200);
  for (let i = 0; i < 50 && !(await stock()).positions.length; i++) await delay(10);
  const active = await stock();
  assert.deepEqual(active.positions, [1]);
  assert.equal(active.priority, 1);
  assert.equal(calls.length, completeChapters[0]!.length);
  await expectStatus(await send(`${inventory}/${book.id}/resume`, admin, {}), 200);
  for (let i = 0; i < 150 && !(await stock()).continuous_ready; i++) await delay(40);
  assert.ok((await stock()).continuous_ready >= 1);
  for (const text of completeChapters[1]!) assert.equal(calls.filter(item => item === text).length, 1);
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'admin.tts.inventory.%'").get()?.n, 2);
});

test('segmented playback reports actual clips once, stale reports and discarded prefetch do not advance stock', async t => {
  const { app, admin, reader, send, bookPath, createBody, book } = await playbackFixture(t, { inventory: true });
  await expectStatus(await send(`${inventory}/${book.id}/pause`, admin, {}), 200);
  const binding = { playback_id: randomUUID(), chapter_ordinal: 1, content_version: 1 };
  const scope = { ...binding, source: 'text', start: 0, end: completeChapters[0]![1]!.length };
  const path = `${bookPath}/book-cast`;
  const { plan_revision_id, manifest_id } = await json<{ plan_revision_id: string; manifest_id: string }>(
    await send(`${path}/plan`, reader, { ...scope, plan_protocol: 1 }));
  const claim = { cast_revision_id: createBody().cast_revision_id, plan_revision_id, manifest_id };
  const clip = await expectStatus(await send(`${path}/speak`, reader, { ...scope, ...claim, rate: 1, sentence_start: 0 }), 200);
  await clip.arrayBuffer();
  const total = () => app.db.prepare('SELECT coalesce(sum(plays),0) AS n FROM shared_audio_playback_usage').get()?.n;
  assert.equal(total(), 0);
  const report = { ...binding, ...claim, state: 'playing', sequence: 1, rate: 1, played_ms: 0, cache_hit: true,
    clip: { source: 'text', start: 0, end: scope.end } };
  const activity = (input: object) => send(`${path}/activity`, reader, input);
  await expectStatus(await activity(report), 200);
  await expectStatus(await activity({ ...report, sequence: 2, state: 'paused' }), 200);
  await expectStatus(await activity(report), 200);
  assert.equal(total(), 1);
  assert.equal(app.db.prepare('SELECT state FROM listening_progress').get()?.state, 'paused');
  await expectStatus(await activity({ ...report, sequence: 3, state: 'completed' }), 200);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tts_plan_finished').get()?.n, 0, 'one clip cannot complete a chapter');
});
