import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { indexWav } from '../src/tts/virtual-wav.ts';
import { auth } from './helpers.ts';
import { completeChapters, expectStatus, json, origin, playbackFixture } from './playback-fixture.ts';

const pathOf = (sid: string) => `/api/playback-sessions/${sid}`;
const nextOf = (sid: string) => `${pathOf(sid)}/next-audio`;

test('next-audio reads a complete successor without switching or renewing playback', async t => {
  const { app, reader, other, admin, owner, loginReaderAgain, clips, calls, send, createBody, openVirtual } = await playbackFixture(t);
  const request = createBody();
  const current = await openVirtual(request);
  const path = nextOf(current.sid);
  const providerCalls = [...calls];
  const snapshot = () => ['media_processes', 'media_chapters', 'media_coverage', 'tts_plan_sessions',
    'book_cast_reader_leases', 'shared_audio_sessions', 'shared_audio_playback_usage', 'shared_audio_leases']
    .map(table => app.db.prepare(`SELECT * FROM ${table}`).all());
  const before = snapshot();

  await expectStatus(await app.request(`${path}?token=${reader}`), 401);
  await expectStatus(await app.request(path, auth(other)), 404);
  await expectStatus(await app.request(path, auth(await loginReaderAgain())), 404);
  await expectStatus(await app.request(path, auth(reader, { method: 'HEAD' })), 404);
  await expectStatus(await app.request(path, auth(reader, { headers: { origin: 'https://other.example' } })), 403);
  const response = await expectStatus(await app.request(path, auth(reader, { headers: { origin } })), 200);
  const revision = response.headers.get('x-playback-revision');
  assert.match(revision ?? '', /^[0-9a-f]{64}$/);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('access-control-expose-headers'), 'Content-Range, Accept-Ranges, Content-Length, X-Playback-Revision, Retry-After');
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const prefetched = Buffer.from(await response.arrayBuffer());
  const pcm = (wav: Buffer) => {
    const { offset, length } = indexWav(wav);
    return wav.subarray(offset, offset + length);
  };
  assert.deepEqual(pcm(prefetched), Buffer.concat(completeChapters[1]!.map(text => pcm(clips.get(text)!))));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(calls, providerCalls);

  const next = await openVirtual({ ...request, request_id: randomUUID(), chapter_ordinal: 2, source: 'heading' });
  assert.equal((next as typeof next & { media_revision: string }).media_revision, revision);
  assert.equal((await json<{ media_revision: string }>(await app.request(pathOf(next.sid), auth(reader)))).media_revision, revision);
  const formal = await expectStatus(await app.request(next.audio_path, auth(reader)), 200);
  assert.equal(formal.headers.get('x-playback-revision'), revision);
  assert.deepEqual(Buffer.from(await formal.arrayBuffer()), prefetched);
  const partial = await expectStatus(await app.request(next.audio_path, auth(reader, { headers: { range: 'bytes=0-1' } })), 206);
  assert.equal(partial.headers.get('x-playback-revision'), null);
  await partial.arrayBuffer();
  await expectStatus(await app.request(path, auth(reader)), 409);
  const incomplete = await expectStatus(await app.request(nextOf(next.sid), auth(reader)), 204);
  assert.match(incomplete.headers.get('cache-control') ?? '', /\bno-store\b/);
  assert.equal(incomplete.headers.get('x-playback-revision'), null);
  await expectStatus(await send(`/api/admin/users/${owner.id}`, admin, { access_scope: 'selected', allowed_book_ids: [] }, 'PUT'), 200);
  await expectStatus(await app.request(nextOf(next.sid), auth(reader)), 404);
  assert.deepEqual(calls, providerCalls);
});

test('next-audio rejects stale bindings and rechecks during indexing and transfer', async t => {
  const { app, reader, book, openVirtual } = await playbackFixture(t, { browser: true });
  const current = await openVirtual();
  const path = nextOf(current.sid);
  const fetchNext = () => app.request(path, auth(reader));
  const setManifest = app.db.prepare('UPDATE tts_audio_manifests SET state=? WHERE id=?');

  await t.test('a retained current manifest cannot grant next-audio', async () => {
    setManifest.run('retained', current.manifest_id);
    try { await expectStatus(await fetchNext(), 409); }
    finally { setManifest.run('active', current.manifest_id); }
  });

  await t.test('a changed plan head fences prefetch even while the current audio can play', async () => {
    const nextPlan = app.db.prepare('SELECT plan_id FROM tts_plan_heads WHERE book_id=? AND chapter_ordinal=2').get(book.id)!.plan_id;
    const setPlan = app.db.prepare('UPDATE tts_plan_heads SET plan_id=? WHERE book_id=? AND chapter_ordinal=1');
    setPlan.run(nextPlan!, book.id);
    try {
      await expectStatus(await app.request(current.audio_path, auth(reader, { method: 'HEAD' })), 200);
      await expectStatus(await fetchNext(), 409);
    } finally { setPlan.run(current.plan_revision_id, book.id); }
  });

  await t.test('the current cast must still be published', async () => {
    const change = app.db.prepare('UPDATE book_cast_revisions SET id=? WHERE book_id=? AND state=\'published\'');
    change.run(randomUUID(), book.id);
    try { await expectStatus(await fetchNext(), 409); }
    finally { change.run(current.cast_revision_id, book.id); }
  });

  await t.test('an over-limit WAV is rejected before any transfer', async sub => {
    const original = SharedAudio.prototype.indexMedia;
    sub.mock.method(SharedAudio.prototype, 'indexMedia', async function (this: SharedAudio, ...args: Parameters<typeof original>) {
      const media = await original.apply(this, args);
      return media && { ...media, length: 96 * 1024 * 1024 };
    });
    const response = await expectStatus(await fetchNext(), 204);
    assert.equal(response.headers.get('x-playback-revision'), null);
  });

  await t.test('a target that changes during indexing cannot be sent', async sub => {
    const original = SharedAudio.prototype.indexMedia;
    const target = String(app.db.prepare('SELECT id FROM tts_audio_manifests WHERE book_id=? AND chapter_ordinal=2 AND state=\'active\'').get(book.id)!.id);
    sub.mock.method(SharedAudio.prototype, 'indexMedia', async function (this: SharedAudio, ...args: Parameters<typeof original>) {
      const media = await original.apply(this, args);
      setManifest.run('retained', target);
      return media;
    });
    try { await expectStatus(await fetchNext(), 409); }
    finally { setManifest.run('active', target); }
  });

  await t.test('a final chapter has no successor', async () => {
    const last = await openVirtual({ request_id: randomUUID(), playback_id: randomUUID(), chapter_ordinal: 2,
      content_version: current.content_version, reader_version: `v${current.content_version}:${book.contentHash}`,
      cast_revision_id: current.cast_revision_id, source: 'text', offset: 0 });
    await expectStatus(await app.request(nextOf(last.sid), auth(reader)), 204);
  });

  await t.test('ACL revocation after an audio read blocks the chunk', async sub => {
    const original = SharedAudio.prototype.readMedia;
    const changed = Promise.withResolvers<void>();
    const transfer = Promise.withResolvers<void>();
    let reads = 0;
    sub.mock.method(SharedAudio.prototype, 'readMedia', async function (this: SharedAudio, ...args: Parameters<typeof original>) {
      reads++;
      const bytes = await original.apply(this, args);
      await transfer.promise;
      app.db.prepare('UPDATE books SET enabled=0 WHERE id=?').run(book.id);
      changed.resolve();
      return bytes;
    });
    const response = await expectStatus(await fetchNext(), 200);
    transfer.resolve();
    await changed.promise;
    await assert.rejects(response.arrayBuffer());
    assert.equal(reads, 1);
  });
});

test('playing activity renews chapter resources through slow playback and leaves login expiry alone', async t => {
  const { app, reader, send, createBody, openVirtual } = await playbackFixture(t, { longChapter: true });
  const request = createBody();
  const session = await openVirtual(request);
  const path = pathOf(session.sid);
  const lease = `media:${session.sid}`;
  const ttl = () => [app.db.prepare('SELECT expires FROM media_chapters WHERE sid=?').get(session.sid)?.expires,
    app.db.prepare('SELECT expires FROM tts_plan_sessions WHERE playback_id=?').get(lease)?.expires,
    app.db.prepare('SELECT expires_at FROM book_cast_reader_leases WHERE playback_id=?').get(lease)?.expires_at];
  const activity = (sequence: number, state: 'playing' | 'paused') =>
    send(`${path}/activity`, reader, { sequence, state, position_sample: 0, played_ms: 0, intervals: [] });
  const logins = () => app.db.prepare('SELECT token_hash, expires_at FROM sessions ORDER BY token_hash').all();
  const before = logins();
  const start = Date.now();
  const duration = 2 * session.duration_ms + 360_000;
  await expectStatus(await activity(1, 'playing'), 200);
  const [expires, planExpiry, castExpiry] = ttl();
  assert.ok(Number(expires) >= start + duration && Number(expires) <= Date.now() + duration);
  assert.equal(planExpiry, expires);
  assert.equal(castExpiry, expires);
  assert.deepEqual(logins(), before);
  const clock = t.mock.method(Date, 'now', () => start + 390_000);
  await expectStatus(await app.request(nextOf(session.sid), auth(reader)), 200).then(response => response.arrayBuffer());
  assert.deepEqual(ttl(), [expires, expires, expires]);
  await expectStatus(await activity(2, 'paused'), 200);
  assert.deepEqual(ttl(), Array(3).fill(Date.now() + 300_000).map(value => Math.min(value, Number(expires))));

  const row = app.db.prepare('SELECT parts FROM media_chapters WHERE sid=?').get(session.sid)!;
  const parts = JSON.parse(String(row.parts));
  parts.at(-1).end_sample = 24_000 * 60 * 60;
  app.db.prepare('UPDATE media_chapters SET parts=? WHERE sid=?').run(JSON.stringify(parts), session.sid);
  await expectStatus(await activity(3, 'playing'), 200);
  assert.deepEqual(ttl(), Array(3).fill(Date.now() + 80 * 60_000));
  assert.deepEqual(logins(), before);
  await openVirtual({ ...request, request_id: randomUUID(), chapter_ordinal: 2 });
  clock.mock.restore();
});
