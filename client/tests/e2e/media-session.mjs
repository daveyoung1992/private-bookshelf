/**
 * Media Session background-playback acceptance (P4). Verifies in real Chrome
 * that own-protocol playback publishes lock-screen metadata and that no
 * ACL-gated cover URL reaches the OS media UI.
 *
 * Prerequisites: backend on :8787 with PBS_CORS_ORIGINS=http://127.0.0.1:3001
 * and static client on :3001. Run from the client directory:
 *   node tests/e2e/media-session.mjs
 */
import { launchBrowser } from './_launch.mjs';
import assert from 'node:assert/strict';

const BASE = 'http://127.0.0.1:3001/readest/';
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.getByLabel('后台地址').fill('http://127.0.0.1:8787');
await page.getByRole('button', { name: '保存' }).click();
await page.getByLabel('用户名').fill('admin');
await page.getByLabel('密码').fill('dev-admin-change-me');
await page.getByRole('button', { name: '登录' }).click();
await page.waitForTimeout(800);

const href = await page.locator('a[href*="read.html?book="]').first().getAttribute('href');
assert.ok(href);
await page.goto(new URL(href, BASE).href, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);

const supported = await page.evaluate(() => 'mediaSession' in navigator && typeof MediaMetadata !== 'undefined');
console.log('[media] MediaSession supported:', supported);
assert.equal(supported, true, 'Chrome must expose MediaSession for this check');

// Before playback there is no metadata from our own-protocol player.
const before = await page.evaluate(() => navigator.mediaSession.metadata?.title ?? null);
console.log('[media] metadata before:', before);

await page.getByRole('button', { name: '朗读本章' }).click();
await page.waitForTimeout(1200);

const state = await page.evaluate(() => ({
  title: navigator.mediaSession.metadata?.title ?? null,
  artist: navigator.mediaSession.metadata?.artist ?? null,
  album: navigator.mediaSession.metadata?.album ?? null,
  artwork: (navigator.mediaSession.metadata?.artwork ?? []).map((a) => ({ src: a.src, type: a.type })),
  playbackState: navigator.mediaSession.playbackState ?? null,
  handlers: ['play', 'pause', 'stop'].filter(
    (action) => { try { return navigator.mediaSession.setActionHandler; } catch { return false; } },
  ).length,
}));
console.log('[media]', JSON.stringify(state));
assert.ok(state.title && state.title.length > 0, 'metadata.title must be set on playback');
assert.ok(state.album && state.album.length > 0, 'metadata.album must be set');
assert.ok(state.artwork.length >= 1, 'a neutral artwork entry must be present');
assert.ok(state.artwork.every((a) => a.src.startsWith('data:image/svg+xml')),
  'artwork must be a generated data URI, never an ACL-gated cover URL');
assert.ok(!/^https?:/i.test(state.title ?? ''), 'title must not be a remote URL');

// The multi-voice path must also publish metadata (same helper).
const multi = await page.locator('input[type="checkbox"]').first();
if (await multi.count()) {
  await multi.check();
  await page.getByRole('button', { name: '按人物配音朗读' }).click();
  await page.waitForTimeout(1500);
  const multiTitle = await page.evaluate(() => navigator.mediaSession.metadata?.title ?? null);
  console.log('[media] multi-voice metadata title:', multiTitle);
  assert.ok(multiTitle && multiTitle.length > 0);
}

console.log('[media] console errors', errors.length, errors.slice(0, 2));
assert.equal(errors.length, 0);
await browser.close();
console.log('[media] PASS');
