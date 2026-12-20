import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { auth, jsonBody, startTestServer } from './helpers.ts';
import { playbackFixture, completeChapters } from './playback-fixture.ts';

const adminPath = '/api/admin/playback-quality/';
const sample = () => ({
  quality_session_id: randomUUID(), generation: 1, batch_seq: 1, chapter_ordinal: 1, content_version: 1,
  mode: 'chapter', state: 'playing', source: 'shared', rate: 1, offset_ms: 9700, played_ms: 8000, observed_ms: 8000,
  hits: 1, misses: 0, dropped: 0, local_buffer_ms: 1000, min_buffer_ms: 500, position_ms: 8000,
  events: [{ event_id: randomUUID(), kind: 'first_audio', offset_ms: 500, duration_ms: 500 },
    { event_id: randomUUID(), kind: 'stall', offset_ms: 8400, duration_ms: 1200, recovered: true, reason: 'unknown' }],
});

test('quality opt-out leaves playback API usable without creating quality tables', async t => {
  const app = await startTestServer({ PBS_PLAYBACK_QUALITY_ENABLED: 'false' });
  t.after(() => app.close());
  assert.equal((await app.request('/api/health')).status, 200);
  assert.equal((await (await app.request('/api/capabilities')).json()).capabilities.playback_quality_v1, undefined);
  assert.equal(app.db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'playback_quality_%'").get(), undefined);
});

test('quality reports require ACL and admin, handle real delivery IDs, and never mutate stock or dispatch speech', async t => {
  const { app, reader, admin, other, open, bookPath, calls, send, owner } = await playbackFixture(t, { inventory: true });
  const endpoint = bookPath + '/playback-quality/batches';
  const batch = sample();
  assert.equal((await (await app.request('/api/capabilities')).json()).capabilities.playback_quality_v1, true);
  const opened = await open();
  const { delivery_id, sid } = await opened.json();
  assert.ok(delivery_id && delivery_id !== sid);
  assert.equal(delivery_id, opened.headers.get('x-pbs-delivery-id'));
  const inputs = { ...batch, events: batch.events.map(e => ({ ...e, delivery_id })) };
  const stock = () => app.db.prepare('SELECT priority,played,warnings,turn_seq FROM audio_inventory_books').all();
  const previous = stock();
  const dispatched = calls.length;
  assert.equal((await app.request(endpoint, jsonBody(batch))).status, 401);
  assert.equal((await send(endpoint, reader, { ...batch, content_version: 2 })).status, 409);
  assert.equal((await send(endpoint, reader, { ...batch, chapter_ordinal: 999 })).status, 400);
  assert.equal((await send(endpoint, reader, { ...batch, text: 'not permitted' })).status, 400);
  assert.equal((await send(endpoint, reader, { ...batch, text: 'x'.repeat(17000) })).status, 413);
  for (let i=0; i<2; i++) {
    const response = await send(endpoint, reader, inputs);
    assert.equal(response.status, 202, await response.text());
  }
  assert.equal((await send(endpoint, other, inputs)).status, 404);
  for (let i=0; i<100; i++) {
    if (app.db.prepare('SELECT 1 FROM playback_quality_events WHERE delivery_id=?').get(delivery_id) &&
      app.db.prepare('SELECT 1 FROM playback_quality_deliveries WHERE id=?').get(delivery_id)) break;
    await delay(50);
  }
  const get = async (path: string) => {
    const response = await app.request(adminPath + path, auth(admin));
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.text();
    assert.ok(!body.includes(sid) && !body.includes(completeChapters[0]![1]!) && !body.includes(reader));
    return JSON.parse(body);
  };
  for (const path of ['overview','live','sessions','sessions/' + batch.quality_session_id,'incidents','incidents/' + batch.events[1]!.event_id]) {
    assert.equal((await app.request(adminPath + path, auth(reader))).status, 403);
    assert.equal((await app.request(adminPath + path)).status, 401);
  }
  const { totals } = await get('overview');
  assert.equal(totals.played_ms, 8000);
  assert.equal(totals.stalls, 1);
  assert.equal(totals.waiting_ms, 1200);
  assert.equal((await get('live')).sessions[0].id, batch.quality_session_id);
  const { sessions } = await get('sessions');
  assert.equal(sessions.length, 1);
  assert.equal((await get('sessions/' + sessions[0].id)).events.length, 2);
  const { incidents } = await get('incidents');
  assert.equal(incidents.length, 1);
  const { incident } = await get('incidents/' + incidents[0].event_id);
  assert.equal(incident.duration_ms, 1200);
  assert.equal(typeof incident.server_ms, 'number');
  assert.equal(incident.reviewed_at, null);
  const reviewed = await app.request(`/api/admin/playback-quality/incidents/${encodeURIComponent(incident.event_id)}`,
    auth(admin, jsonBody({ reviewed: true }, { method: 'PUT' })));
  assert.equal(reviewed.status, 200);
  const reviewedBody = await reviewed.json() as { reviewed_at: string };
  assert.ok(reviewedBody.reviewed_at);
  const repeated = await app.request(`/api/admin/playback-quality/incidents/${encodeURIComponent(incident.event_id)}`,
    auth(admin, jsonBody({ reviewed: true }, { method: 'PUT' })));
  assert.deepEqual(await repeated.json(), reviewedBody);
  assert.equal((await app.request(`/api/admin/playback-quality/incidents/${encodeURIComponent(incident.event_id)}`,
    auth(reader, jsonBody({ reviewed: true }, { method: 'PUT' })))).status, 403);
  assert.equal((await app.request(`/api/admin/playback-quality/incidents/${encodeURIComponent(incident.event_id)}`,
    auth(admin, jsonBody({ reviewed: false }, { method: 'PUT' })))).status, 400);
  assert.equal((await get('incidents/' + incident.event_id)).incident.reviewed_at, reviewedBody.reviewed_at);
  assert.deepEqual(stock(), previous);
  assert.equal(calls.length, dispatched);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM listening_progress').get()?.n, 0);
  assert.equal((await app.request(`/api/admin/users/${owner.id}`, auth(admin, jsonBody({ access_scope: 'selected', allowed_book_ids: [] }, {method:'PUT'})))).status, 200);
  assert.equal((await send(endpoint, reader, { ...batch, batch_seq: 2 })).status, 404);
});
