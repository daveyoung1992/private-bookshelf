import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { listTtsAttemptUsage } from '../src/tts/usage.ts';
import { buildSineWav } from '../src/tts/wav.ts';
import { auth } from './helpers.ts';
import { expectStatus, firstSentence, heading, json, origin, playbackFixture, sampleRate, secondSentence } from './playback-fixture.ts';

const headerBytes = 44;

type TimelinePart = {
  index: number; source: 'heading' | 'text'; start: number; end: number; sentence_start: number;
  start_sample: number; end_sample: number;
};

function sessionPath(sid: string) {
  return `/api/playback-sessions/${encodeURIComponent(sid)}`;
}

const activity = { sequence: 1, state: 'playing', position_sample: 100, played_ms: 4, intervals: [[0, 100]] };

function headerList(response: Response, name: string) {
  return response.headers.get(name)?.toLowerCase().split(',').map((item) => item.trim()) ?? [];
}

test('playback sessions serve generated chapters through the authenticated virtual audio protocol', { timeout: 20_000 }, async (t) => {
  const { app, admin, reader, other, owner, loginReaderAgain, calls, clips, book, bookPath, send, createBody, open, openVirtual } =
    await playbackFixture(t);
  const providerCalls = calls.slice();
  const usageBeforePlayback = listTtsAttemptUsage(app.db).summary.requests;
  assert.equal(usageBeforePlayback, clips.size);

  await t.test('resume inside the second spoken clip keeps the whole WAV and starts at the containing clip', async () => {
    const session = await openVirtual({ ...createBody(), offset: firstSentence.length + 1 });
    assert.equal(session.duration_ms, 240);
    assert.equal(session.start_position_ms, 140);
    const response = await app.request(session.audio_path, auth(reader, { headers: { range: 'bytes=0-1' } }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 0-1/11564');
    await response.arrayBuffer();
    await expectStatus(await app.request(sessionPath(session.sid), auth(reader, { method: 'DELETE' })), 200);
  });

  await t.test('idempotent creation, timeline, exact WAV bytes, Range and HEAD', async () => {
    const request = createBody();
    const [session, repeated] = await Promise.all([openVirtual(request), openVirtual(request)]);
    assert.ok(session.sid);
    assert.equal(repeated.sid, session.sid);
    assert.equal(repeated.process_generation, session.process_generation);
    assert.equal(repeated.manifest_id, session.manifest_id);
    assert.match(session.process_generation, /^"[^"\r\n]+"$/);
    assert.equal(session.playback_id, request.playback_id);
    assert.equal(session.book_id, book.id);
    assert.equal(session.chapter_ordinal, 1);
    assert.equal(session.content_version, request.content_version);
    assert.equal(session.cast_revision_id, request.cast_revision_id);
    assert.ok(session.plan_revision_id);
    assert.ok(session.manifest_id);
    assert.equal(session.seekable, true);
    assert.equal(session.timeline_available, true);
    assert.equal(session.duration_ms, 240);
    assert.equal(session.start_position_ms, 60, 'text offset zero follows the heading in the media clock');

    const path = sessionPath(session.sid);
    assert.equal(session.audio_path, `${path}/audio`);
    await expectStatus(await app.request(path, auth(reader)), 200);
    const parts: TimelinePart[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const query = cursor === null ? '' : `?${new URLSearchParams({ cursor })}`;
      const page: { parts: TimelinePart[]; next_cursor: string | null } = await json(
        await app.request(`${path}/timeline${query}`, auth(reader)));
      assert.ok(page.parts.length > 0);
      parts.push(...page.parts);
      cursor = page.next_cursor;
      if (cursor !== null) {
        assert.equal(typeof cursor, 'string');
        assert.ok(cursor && !seen.has(cursor), 'timeline cursors must make progress');
        seen.add(cursor);
      }
      assert.ok(parts.length <= 3);
    } while (cursor !== null);
    assert.deepEqual(parts.map(({ index, source, start, end, sentence_start, start_sample, end_sample }) =>
      [index, source, start, end, sentence_start, start_sample, end_sample]), [
      [0, 'heading', 0, heading.length, 0, 0, 1440],
      [1, 'text', 0, firstSentence.length, 0, 1440, 3360],
      [2, 'text', firstSentence.length, firstSentence.length + secondSentence.length, firstSentence.length, 3360, 5760],
    ]);

    const expected = Buffer.concat([
      buildSineWav({ sampleRate, durationMs: 240, frequencyHz: 250 }).subarray(0, headerBytes),
      ...[heading, firstSentence, secondSentence].map((text) => clips.get(text)!.subarray(headerBytes)),
    ]);
    const audio = await expectStatus(await app.request(session.audio_path, auth(reader, { headers: { origin } })), 200);
    assert.equal(audio.headers.get('content-type'), 'audio/wav');
    assert.equal(audio.headers.get('accept-ranges'), 'bytes');
    assert.equal(audio.headers.get('content-length'), String(expected.length));
    assert.equal(audio.headers.get('access-control-allow-origin'), origin);
    assert.ok(headerList(audio, 'cache-control').includes('private'));
    assert.ok(headerList(audio, 'cache-control').includes('no-store'));
    assert.deepEqual(Buffer.from(await audio.arrayBuffer()), expected);
    const head = await expectStatus(await app.request(session.audio_path, auth(reader, {
      method: 'HEAD', headers: { range: 'bytes=0-1' },
    })), 200);
    assert.equal(head.headers.get('content-length'), String(expected.length));
    assert.equal(head.headers.get('content-type'), 'audio/wav');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal(head.headers.get('content-range'), null);
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const last = expected.length - 1;
    const boundary = headerBytes + 1440 * 2;
    const ranges: [string, number, number][] = [
      ['bytes=0-1', 0, 1], ['bytes=42-47', 42, 47],
      [`bytes=${boundary - 3}-${boundary + 4}`, boundary - 3, boundary + 4],
      [`bytes=${last - 5}-`, last - 5, last], ['bytes=-5', last - 4, last],
      [`bytes=${last}-${last + 100}`, last, last],
    ];
    for (const [range, start, end] of ranges) {
      const response = await expectStatus(await app.request(session.audio_path, auth(reader, { headers: { range } })), 206);
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${expected.length}`);
      assert.equal(response.headers.get('content-length'), String(end - start + 1));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected.subarray(start, end + 1), range);
    }
    for (const range of [`bytes=${expected.length}-`, 'bytes=-0']) {
      const response = await expectStatus(await app.request(session.audio_path, auth(reader, { headers: { range } })), 416);
      assert.equal(response.headers.get('content-range'), `bytes */${expected.length}`);
    }
    for (const range of ['bytes=abc', 'bytes=0-1,4-5', 'bytes=9007199254740993-']) {
      await expectStatus(await app.request(session.audio_path, auth(reader, { headers: { range } })), 400);
    }
    const preflight = await expectStatus(await app.request(session.audio_path, { method: 'OPTIONS', headers: {
      origin, 'access-control-request-method': 'HEAD', 'access-control-request-headers': 'authorization,range',
    } }), 204);
    assert.ok(headerList(preflight, 'access-control-allow-methods').includes('head'));
    assert.ok(headerList(preflight, 'access-control-allow-headers').includes('authorization'));
    assert.ok(headerList(preflight, 'access-control-allow-headers').includes('range'));
    assert.ok(headerList(audio, 'access-control-expose-headers').includes('content-range'));
    await expectStatus(await send(`${path}/activity`, reader, activity), 200);
  });

  await t.test('an incomplete chapter falls back and request IDs reject changed inputs', async () => {
    const request = { ...createBody(), chapter_ordinal: 3 };
    const fallback = await json<{ mode: string; reason: string; sid?: string; audio_path?: string }>(await open(request));
    assert.equal(fallback.mode, 'segmented');
    assert.ok(typeof fallback.reason === 'string' && fallback.reason.length > 0);
    assert.equal(fallback.sid, undefined);
    assert.equal(fallback.audio_path, undefined);
    assert.deepEqual(await (await expectStatus(await open(request), 200)).json(), fallback);

    const fresh = createBody();
    await expectStatus(await open({ ...fresh, reader_version: `v${fresh.content_version}:${'0'.repeat(64)}` }), 409);
    const opened = await openVirtual(fresh);
    await expectStatus(await open({ ...fresh, offset: firstSentence.length }), 409);
    assert.equal((await openVirtual(fresh)).sid, opened.sid);
  });

  await t.test('session operations are hidden across login families and users', async () => {
    const request = createBody();
    const session = await openVirtual(request);
    const path = sessionPath(session.sid);
    const processPath = `${bookPath}/listening-processes/${request.playback_id}`;
    const freshLogin = await loginReaderAgain();
    for (const token of [freshLogin, other]) {
      await expectStatus(await app.request(path, auth(token)), 404);
      await expectStatus(await app.request(`${path}/timeline`, auth(token)), 404);
      for (const method of ['GET', 'HEAD']) {
        const denied = await expectStatus(await app.request(session.audio_path, auth(token, {
          method, headers: { range: 'bytes=0-1' },
        })), 404);
        assert.equal(denied.headers.get('content-range'), null);
      }
      await expectStatus(await send(`${path}/activity`, token, activity), 404);
      await expectStatus(await app.request(path, auth(token, { method: 'DELETE' })), 404);
      await expectStatus(await app.request(processPath, auth(token, {
        method: 'DELETE', headers: { 'if-match': session.process_generation },
      })), 404);
    }
    await expectStatus(await app.request(session.audio_path, { headers: { range: 'bytes=0-1' } }), 401);
    await expectStatus(await app.request(session.audio_path, auth(reader, { method: 'HEAD' })), 200);

    const otherRequest = createBody();
    const otherSession = await openVirtual(otherRequest, other);
    assert.notEqual(otherSession.sid, session.sid);
    assert.notEqual(otherSession.playback_id, request.playback_id);
    assert.notEqual(otherSession.process_generation, session.process_generation);
    await expectStatus(await app.request(otherSession.audio_path, auth(other, { method: 'HEAD' })), 200);
    const otherPath = sessionPath(otherSession.sid);
    const otherProcessPath = `${bookPath}/listening-processes/${otherRequest.playback_id}`;
    for (const token of [freshLogin, reader]) {
      await expectStatus(await app.request(otherPath, auth(token)), 404);
      await expectStatus(await app.request(`${otherPath}/timeline`, auth(token)), 404);
      for (const method of ['GET', 'HEAD']) {
        const denied = await expectStatus(await app.request(otherSession.audio_path, auth(token, {
          method, headers: { range: 'bytes=0-1' },
        })), 404);
        assert.equal(denied.headers.get('content-range'), null);
      }
      await expectStatus(await send(`${otherPath}/activity`, token, activity), 404);
      await expectStatus(await app.request(otherPath, auth(token, { method: 'DELETE' })), 404);
      await expectStatus(await app.request(otherProcessPath, auth(token, {
        method: 'DELETE', headers: { 'if-match': otherSession.process_generation },
      })), 404);
    }
  });

  await t.test('late completion after activation is a 409 on the old lease and a 404 for another login', async () => {
    const firstRequest = createBody();
    const first = await openVirtual(firstRequest);
    const next = await openVirtual({ ...firstRequest, request_id: randomUUID(), chapter_ordinal: 2 });
    const path = `${sessionPath(first.sid)}/activity`;
    const finish = { sequence: 1, state: 'completed', position_sample: 5760, played_ms: 240, intervals: [[0, 5760]] };
    const late = await app.request(path, auth(reader, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(finish),
    }));
    assert.equal(late.status, 409);
    assert.equal((await late.json() as { code: string }).code, 'session_expired');
    const foreign = await send(path, await loginReaderAgain(), finish);
    assert.equal(foreign.status, 404);
    assert.equal((await foreign.json() as { code: string }).code, 'not_found');
    assert.equal(app.db.prepare('SELECT sequence FROM media_chapters WHERE sid=?').get(first.sid)?.sequence, 0);
    await expectStatus(await send(`${sessionPath(next.sid)}/activity`, reader, activity), 200);
    assert.equal(late.headers.get('X-Playback-Error'), 'session_expired');
    const exposed = headerList(late, 'access-control-expose-headers');
    assert.ok(exposed.includes('x-playback-error') && exposed.includes('retry-after'));
    assert.equal(foreign.headers.has('X-Playback-Error'), false);
  });

  await t.test('process close requires the current generation and prevents reopening', async () => {
    const firstRequest = createBody();
    const first = await openVirtual(firstRequest);
    const nextRequest = { ...firstRequest, request_id: randomUUID(), chapter_ordinal: 2 };
    const next = await openVirtual(nextRequest);
    assert.notEqual(first.sid, next.sid);
    assert.notEqual(first.process_generation, next.process_generation);
    const path = `${bookPath}/listening-processes/${firstRequest.playback_id}`;
    const close = (headers?: HeadersInit) => app.request(path, auth(reader, { method: 'DELETE', headers }));

    await expectStatus(await close(), 428);
    await expectStatus(await close({ 'if-match': first.process_generation }), 412);
    const current = await json<{ process_generation: string }>(await app.request(path, auth(reader)));
    assert.equal(current.process_generation, next.process_generation);
    await expectStatus(await app.request(next.audio_path, auth(reader, { method: 'HEAD' })), 200);

    const condition = { 'if-match': next.process_generation };
    await expectStatus(await close(condition), 200);
    await expectStatus(await close(condition), 200);
    for (const session of [first, next]) {
      const closed = await app.request(session.audio_path, auth(reader, { method: 'HEAD' }));
      assert.ok([404, 409].includes(closed.status), `closed media returned ${closed.status}`);
    }
    await expectStatus(await open(nextRequest), 409);
    await expectStatus(await open({ ...nextRequest, request_id: randomUUID() }), 409);
  });

  await t.test('a failed clip handoff does not consume a chapter lease, and old generations cannot take over', async () => {
    const request = createBody();
    const session = await openVirtual(request);
    const transition = { content_version: request.content_version, chapter_ordinal: 3, source: 'text', start: 0, end: 2,
      plan_protocol: 1, listening_process_id: request.playback_id, playback_id: randomUUID() };
    const path = bookPath + '/book-cast/plan';
    await expectStatus(await send(path, reader, { ...transition, content_version: request.content_version + 1 }), 409);
    await expectStatus(await app.request(session.audio_path, auth(reader, { method: 'HEAD' })), 200);
    const plan = await json<{process_generation: string}>(await send(path, reader, transition));
    assert.notEqual(plan.process_generation, session.process_generation);
    await expectStatus(await app.request(session.audio_path, auth(reader)), 409);
    await expectStatus(await send(path, await loginReaderAgain(), transition), 404);
    const next = await openVirtual({ ...request, request_id: randomUUID(), chapter_ordinal: 2 });
    await expectStatus(await send(path, reader, transition), 404);
    await expectStatus(await app.request(next.audio_path, auth(reader, { method: 'HEAD' })), 200);
    await expectStatus(await send(path, reader, { ...transition, playback_id: randomUUID() }), 200);
  });

  await t.test('lost acknowledgments, stale sequences and overlapping coverage never double count', async () => {
    const { sid } = await openVirtual();
    const post = (body: object) => send(sessionPath(sid) + '/activity', reader, body);
    const ranges = Array.from({ length: 256 }, (_, i) => [i * 2, i * 2 + 1]);
    const first = { ...activity, position_sample: 512, played_ms: 20, intervals: ranges };
    await expectStatus(await post({ ...first, intervals: [...ranges, [512, 513]] }), 400);
    const usage = () => app.db.prepare('SELECT SUM(plays) AS n, SUM(duration_ms) AS duration FROM shared_audio_playback_usage').get()!;
    const before = usage();
    await expectStatus(await post(first), 200); // Lose the response after the commit.
    const next = { ...first, sequence: 3, state: 'paused', position_sample: 720, played_ms: 30, intervals: [[0, 720]] };
    const ack = await json<{ sequence: number; expires_at: number }>(await post(next));
    assert.equal(ack.sequence, 3);
    assert.ok(ack.expires_at > Date.now());
    assert.equal(ack.expires_at, app.db.prepare('SELECT expires FROM media_chapters WHERE sid=?').get(sid)?.expires);
    assert.deepEqual(await json(await post({ ...first, sequence: 2 })), ack);
    assert.deepEqual(await json(await post(next)), ack);
    const after = usage();
    assert.equal(Number(after.n) - Number(before.n), 1);
    assert.equal(Number(after.duration) - Number(before.duration), 30);
    const finish = { ...next, sequence: 4, state: 'completed', position_sample: 5760, intervals: [] };
    assert.deepEqual(await json(await post(finish)), { ok: true, sequence: 4, completed: false });
    await expectStatus(await post(finish), 409);
    assert.deepEqual(usage(), after);
  });

  await t.test('completion needs confirmed coverage, including across a resumed chapter', async () => {
    const request = createBody();
    const session = await openVirtual(request);
    const report = (sid: string, body: object) => send(sessionPath(sid) + '/activity', reader, body);
    await expectStatus(await report(session.sid, { ...activity, intervals: [[0, 999999]] }), 400);
    const partial = { state: 'completed', position_sample: 5760, sequence: 1, played_ms: 100, intervals: [[3360,5760]] };
    assert.equal((await json<{ completed: boolean }>(await report(session.sid, partial))).completed, false);
    const reopened = await openVirtual({ ...request, request_id: randomUUID() });
    const prefix = { state: 'playing', position_sample: 3360, sequence: 1, played_ms: 80, intervals: [[1440,3360]] };
    await expectStatus(await report(reopened.sid, prefix), 200);
    const before = app.db.prepare('SELECT SUM(plays) AS n, SUM(duration_ms) AS duration FROM shared_audio_playback_usage').get();
    await expectStatus(await report(reopened.sid, prefix), 200);
    assert.deepEqual(app.db.prepare('SELECT SUM(plays) AS n, SUM(duration_ms) AS duration FROM shared_audio_playback_usage').get(), before);
    assert.equal((await json<{ completed: boolean }>(await report(reopened.sid, { ...partial, sequence: 2, played_ms: 180 }))).completed, true);
  });

  await t.test('an untracked login must sign in again and cannot fall back to per-clip synthesis', async () => {
    const token = await loginReaderAgain();
    const isolated = await openVirtual(createBody(), token);
    const lost = app.db.prepare('DELETE FROM session_families WHERE family=(SELECT family FROM media_chapters WHERE sid=?)')
      .run(isolated.sid);
    assert.equal(lost.changes, 1);
    await expectStatus(await app.request('/api/books', auth(token)), 401);
    await expectStatus(await open(createBody(), token), 401);
    await expectStatus(await app.request(isolated.audio_path, auth(token)), 401);
    await expectStatus(await send(bookPath + '/book-cast/plan', token, {}), 401);
    const fresh = await openVirtual(createBody(), await loginReaderAgain());
    assert.equal(fresh.mode, 'virtual');
    await expectStatus(await app.request(fresh.audio_path, auth(reader)), 404);
  });

  await t.test('logout closes even a previously buffered chapter session', async () => {
    const token = await loginReaderAgain();
    const session = await json<{sid: string}>(await open(createBody(), token));
    await expectStatus(await send('/api/auth/logout', token, {}), 200);
    assert.equal(app.db.prepare('SELECT expires FROM media_chapters WHERE sid=?').get(session.sid)?.expires, 0);
    await expectStatus(await app.request(sessionPath(session.sid), auth(token)), 401);
  });

  await t.test('book ACL is rechecked for an existing session', async () => {
    const session = await openVirtual();
    await expectStatus(await send(`/api/admin/users/${owner.id}`, admin, {
      access_scope: 'selected', allowed_book_ids: [],
    }, 'PUT'), 200);
    await expectStatus(await app.request(`${sessionPath(session.sid)}/timeline`, auth(reader)), 404);
    await expectStatus(await send(`${sessionPath(session.sid)}/activity`, reader, activity), 404);
    await expectStatus(await app.request(session.audio_path, auth(reader, { headers: { range: 'bytes=0-1' } })), 404);
    await expectStatus(await open(createBody()), 404);
  });

  assert.deepEqual(calls, providerCalls, 'creating, retrying, reading and closing sessions must use existing audio');
  assert.equal(listTtsAttemptUsage(app.db).summary.requests, usageBeforePlayback);
});
