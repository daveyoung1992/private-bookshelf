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
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsRouter } from '../src/tts/managed-router.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { monthlyCharsUsed, recordUsage } from '../src/tts/usage.ts';
import { TTS_RESERVATION_MS } from '../src/tts/tts-quota.ts';
import { auth, jsonBody, startTestServer } from './helpers.ts';

const preview = '这是私有书架的语音试听。';

test('monthly totals sum providers, isolate users and preserve the UTC dispatch month across reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pbs-personal-'));
  const file = join(dir, 'state.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  using db = new DatabaseSync(file);
  db.exec(`CREATE TABLE tts_usage(user_id TEXT, provider TEXT, month TEXT, chars INTEGER, requests INTEGER,
    PRIMARY KEY(user_id,provider,month))`);
  const december = new Date('2025-12-31T23:59:59Z');
  const january = new Date('2026-01-01T00:00:00Z');
  recordUsage(db, 'a', 'fish', 600, december);
  recordUsage(db, 'a', 'azure', 500, december);
  recordUsage(db, 'b', 'fish', 999, december);
  assert.equal(monthlyCharsUsed(db, 'a', december), 1100);
  assert.equal(monthlyCharsUsed(db, 'a', january), 0);

  const env = { PBS_TTS_ACCOUNTS: JSON.stringify([{
    id: 'local', label: 'Local', provider: 'mock', local: true, max_parallel: 2,
    voices: [{ id: 'voice', label: 'Voice', language: 'zh-CN', gender: 'neutral', provider_voice_id: 'mock' }],
  }]) };
  const ticket = { userId: 'reader', voiceId: 'voice', bookId: null, text: '甲'.repeat(80),
    format: DEFAULT_FORMAT, rate: 1, personalLimit: 100 };
  let now = december.getTime();
  let sends = 0;
  const makeRouter = (connection: DatabaseSync, wait?: Promise<void>) =>
    new ManagedTtsRouter(connection, new ManagedTtsSettings(connection, env), {
      now: () => now,
      async synthesize() {
        sends++;
        await wait;
        return { audio: Buffer.from('audio'), contentType: 'audio/x-wav', provider: 'mock' };
      },
    });
  const release = Promise.withResolvers<void>();
  const pending = makeRouter(db, release.promise).speak(ticket);
  using other = new DatabaseSync(file);
  const router = makeRouter(other);
  await assert.rejects(router.speak(ticket), { code: 'quota' });
  assert.equal(sends, 1);
  assert.equal(router.listUsage().summary.requests, 1);
  release.resolve();
  const { attemptId } = await pending;
  assert.ok(attemptId);
  now = january.getTime();
  assert.equal(monthlyCharsUsed(other, 'reader', december), 80);
  assert.equal(monthlyCharsUsed(other, 'reader', january), 0);

  const lost = Promise.withResolvers<void>();
  const interrupted = makeRouter(db, lost.promise).speak(ticket);
  now += TTS_RESERVATION_MS;
  await router.speak(ticket);
  assert.equal(router.listUsage().summary.by_status.uncertain.requests, 1);
  lost.reject(new Error('disconnected'));
  await assert.rejects(interrupted, { code: 'unavailable' });
  assert.equal(monthlyCharsUsed(db, 'reader', january), 80);
  assert.equal(monthlyCharsUsed(db, 'reader', december), 80);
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
