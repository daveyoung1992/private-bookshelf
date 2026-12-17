import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildSineWav } from '../src/tts/wav.ts';
import { monthlyCharsUsed, recordUsage, trackUnmanagedTtsAttempt } from '../src/tts/usage.ts';
import { TtsQuota, finishTtsAttempt, recoverExpiredTtsReservations } from '../src/tts/tts-quota.ts';
import { TtsProviderError } from '../src/tts/provider.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const preview = '这是私有书架的语音试听。';

test('monthly totals sum providers, isolate users and preserve the UTC dispatch month across reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-personal-'));
  const file = join(dir, 'state.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE tts_usage(user_id TEXT, provider TEXT, month TEXT, chars INTEGER, requests INTEGER,
    PRIMARY KEY(user_id,provider,month))`);
  new TtsQuota(db);
  const december = new Date('2025-12-31T23:59:59Z');
  recordUsage(db, 'a', 'fish', 600, december);
  recordUsage(db, 'a', 'azure', 500, december);
  recordUsage(db, 'b', 'fish', 999, december);
  assert.equal(monthlyCharsUsed(db, 'a', december), 1100);
  assert.equal(monthlyCharsUsed(db, 'a', new Date('2026-01-01T00:00:00Z')), 0);
  const ticket = { userId: 'reader', voiceId: 'v', bookId: null, provider: 'mock', chars: 80, personalLimit: 100 };
  const release = Promise.withResolvers<void>();
  const pending = trackUnmanagedTtsAttempt(db, ticket, () => release.promise);
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  new TtsQuota(other);
  const id = String(other.prepare('SELECT id FROM managed_tts_attempts').get()?.id);
  await assert.rejects(trackUnmanagedTtsAttempt(other, ticket, async () => assert.fail('duplicate dispatch')), { status: 429 });
  other.prepare("UPDATE managed_tts_attempts SET personal_month='2025-12' WHERE id=?").run(id);
  release.resolve();
  await pending;
  finishTtsAttempt(other, id, 'succeeded', null, Date.now());
  assert.equal(monthlyCharsUsed(other, 'reader', december), 80);
  other.prepare('DELETE FROM tts_usage').run();
  const lost = Promise.withResolvers<void>();
  const interrupted = trackUnmanagedTtsAttempt(db, ticket, () => lost.promise);
  other.prepare("UPDATE managed_tts_attempts SET lease_until=1 WHERE status='pending'").run();
  recoverExpiredTtsReservations(other, Date.now());
  assert.equal(monthlyCharsUsed(other, 'reader'), 80,
    'an expired dispatched attempt settles as uncertain and is charged to personal usage');
  await assert.rejects(trackUnmanagedTtsAttempt(other, ticket, async () => assert.fail('uncertain usage must block dispatch')),
    { status: 429 });
  lost.reject(new Error('disconnected'));
  await assert.rejects(interrupted, /disconnected/);
  assert.equal(monthlyCharsUsed(db, 'reader'), 80, 'a late failure after uncertain settlement does not charge twice');
});

for (const mode of ['concurrent', 'logout', 'demote'] as const) {
  test(`fixed speech preview checks ${mode} while the provider is in flight`, { timeout: 8000 }, async t => {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let sends = 0;
    const upstream = createServer(async (req, res) => {
      req.resume(); sends++; started.resolve(); await resume.promise;
      res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(buildSineWav({ sampleRate: 24000, durationMs: 50, frequencyHz: 300 }));
    });
    upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
    const secret = randomUUID();
    const app = await startTestServer({ PBS_ADMIN_PASSWORD: secret, PBS_TTS_ACCOUNTS: JSON.stringify([{
      id: 'local', label: 'local', provider: 'qwen', local: true, max_parallel: 2,
      base_url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      voices: [{ id: 'test-voice', label: 'test', language: 'zh-CN', gender: 'female', provider_voice_id: 'test', visibility: 'public' }],
    }]) });
    t.after(async () => { resume.resolve(); upstream.close(); await app.close(); });
    const token = await app.login('admin', secret);
    const id = String(app.db.prepare("SELECT id FROM users WHERE username='admin'").get()?.id);
    app.config.ttsMonthlyCharLimit = preview.length;
    const speak = (admin: boolean) => app.request(admin ? '/api/admin/tts/preview' : '/api/tts/speak',
      auth(token, jsonBody({ voice_id: 'test-voice', ...(!admin && { text: preview }) })));
    const pending = speak(mode === 'demote');
    await started.promise;
    if (mode === 'concurrent') {
      assert.equal((await speak(false)).status, 429);
    } else if (mode === 'logout') {
      await app.request('/api/auth/logout', auth(token, { method: 'POST' }));
    } else app.db.prepare("UPDATE users SET role='reader' WHERE id=?").run(id);
    resume.resolve();
    const response = await pending;
    assert.equal(response.status, mode === 'concurrent' ? 200 : mode === 'logout' ? 401 : 403);
    assert.equal(response.headers.get('content-type')?.includes('audio/'), mode === 'concurrent');
    assert.equal(sends, 1);
    const attempt = app.db.prepare('SELECT source,budget FROM managed_tts_attempts WHERE dispatched_at IS NOT NULL').get();
    assert.equal(attempt?.source, 'preview');
    assert.equal(attempt?.budget, mode === 'demote' ? 'admin' : 'personal');
    assert.equal(monthlyCharsUsed(app.db, id), mode === 'demote' ? 0 : preview.length);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM managed_tts_attempts WHERE status='pending'").get()?.n, 0);
  });
}

test('uncertain unmanaged attempts charge personal usage while definite rejections do not', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE tts_usage(user_id TEXT, provider TEXT, month TEXT, chars INTEGER, requests INTEGER,
    PRIMARY KEY(user_id,provider,month))`);
  new TtsQuota(db);
  const ticket = { userId: 'reader', voiceId: 'v', bookId: null, provider: 'mock', chars: 40, personalLimit: 100 };
  await assert.rejects(trackUnmanagedTtsAttempt(db, ticket, async () => {
    throw new TtsProviderError('timeout', { uncertain: true });
  }), { code: 'timeout' });
  assert.equal(monthlyCharsUsed(db, 'reader'), 40);
  assert.equal(db.prepare('SELECT status FROM managed_tts_attempts').get()?.status, 'uncertain');
  await assert.rejects(trackUnmanagedTtsAttempt(db, ticket, async () => {
    throw new TtsProviderError('auth');
  }), { code: 'auth' });
  assert.equal(monthlyCharsUsed(db, 'reader'), 40, 'a definite rejection was not charged and stays uncharged');
  await assert.rejects(trackUnmanagedTtsAttempt(db, { ...ticket, chars: 61 },
    async () => assert.fail('uncertain usage must count toward the monthly limit')), { status: 429 });
});
