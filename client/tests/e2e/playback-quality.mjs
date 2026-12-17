// Run with node --experimental-transform-types tests/e2e/playback-quality.mjs against the built Reader.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { playbackFixture } from '../../../server/test/playback-fixture.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
test('real Reader clocks reach the admin reports and an isolated stall opens in the timeline', { timeout: 75000 }, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const f = await playbackFixture(t, { origin: shelf.origin, browser: true });
  const errors = [];
  const batches = [];
  const login = async (username, passphrase, locale) => {
    const page = await browser.newPage({ locale, viewport: { width: 1150, height: 740 } });
    page.setDefaultTimeout(12000);
    page.on('pageerror', error => errors.push(error.name));
    page.on('response', response => {
      if (!response.url().includes('/playback-quality/') || response.request().method() === 'OPTIONS') return;
      if (!response.ok()) errors.push([response.request().method(), response.status(), new URL(response.url()).pathname.split('/').at(-1)]);
      if (response.request().method() === 'POST') batches.push(response.request().postDataJSON());
    });
    await page.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function() {
        if (!this.loop && this.src.startsWith('blob:')) window.currentChapter = this;
        return play.call(this);
      };
    });
    await page.goto(shelf.href);
    await page.getByLabel('后台地址').fill(f.app.base);
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(passphrase);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    return page;
  };
  t.after(() => { if (errors.length) console.error('quality request failures', errors); });
  const before = f.calls.length;
  const reader = await login(f.readerName, f.passphrase, 'en-US');
  await reader.getByRole('link', { name: f.book.title, exact: true }).click();
  await reader.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  await reader.mouse.move(450, 732);
  await reader.getByRole('button', { name: 'Speak', exact: true }).click();
  await reader.waitForFunction(() => window.currentChapter?.currentTime > 1.8);
  await reader.evaluate(() => window.currentChapter.pause());
  for (let i=0; i<80 && !batches.some(b => b.state === 'paused'); i++) await delay(100);
  assert.deepEqual(errors, []);
  const first = batches.flatMap(b => b.events).filter(event => event.kind === 'first_audio');
  assert.equal(first.length, 1, JSON.stringify(batches));
  assert.ok(first[0].delivery_id);
  assert.ok(batches.some(b => b.played_ms > 0 && b.mode === 'chapter'));
  assert.ok(batches.some(b => b.state === 'paused'));
  const id = randomUUID();
  // Keep the controlled stall separate from the actual Reader clock.
  const response = await f.send(f.bookPath + '/playback-quality/batches', f.reader, {
    quality_session_id: id, generation: 1, batch_seq: 1, content_version: 1, chapter_ordinal: 1,
    mode: 'chapter', state: 'playing', rate: 1, source: 'shared', played_ms: 2100, observed_ms: 2100,
    offset_ms: 4000, hits: 1, misses: 0, dropped: 0, events: [{ event_id: randomUUID(), kind: 'stall',
      offset_ms: 2000, duration_ms: 1700, reason: 'unknown', recovered: true }],
  });
  assert.equal(response.status, 202);
  const admin = await login('admin', f.adminPassphrase, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  const navigation = admin.getByRole('navigation', { name: '后台导航' });
  for (const name of ['任务中心', '音频库存']) {
    await navigation.getByRole('link', { name, exact: true }).click();
    // Both routes render the same board. Do not match the previous route's row
    // while the destination is still loading its own task data.
    await admin.getByRole('heading', { level: 1, name, exact: true }).waitFor();
    const board = admin.getByRole('region', { name: '按书统一任务' });
    const row = board.getByRole('row').filter({ has: admin.getByRole('link', { name: f.book.title, exact: true }) });
    await row.getByText('正在播放', { exact: true }).waitFor();
    for (const field of ['分析', '配音', '后台合成', '补货', '即时合成', '实时播放']) {
      await board.getByRole('columnheader', { name: field, exact: true }).waitFor();
    }
    await admin.setViewportSize({ width: 390, height: 844 });
    assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await admin.setViewportSize({ width: 1150, height: 740 });
  }
  await navigation.getByRole('link', { name: '播放体验' }).click();
  const go = name => admin.getByRole('navigation', { name: '播放体验导航' }).getByRole('link', { name }).click();
  await admin.getByText('首声 P95', { exact: true }).first().waitFor();
  await go('实时播放');
  await admin.getByRole('region', { name: '实时播放会话' }).getByText(f.book.title, { exact: true }).first().waitFor();
  await go('收听记录');
  await admin.getByRole('region', { name: '收听记录表' }).getByRole('link', { name: f.book.title }).first().click();
  await admin.getByRole('heading', { name: '会话详情' }).first().waitFor();
  await go('卡顿分析');
  await admin.getByRole('region', { name: '卡顿记录表' }).getByRole('link', { name: f.book.title }).first().click();
  await admin.getByRole('heading', { name: '请求阶段耗时' }).waitFor();
  await admin.setViewportSize({ width: 390, height: 844 });
  await admin.getByRole('link', { name: '查看会话' }).click();
  await admin.getByRole('heading', { name: '会话详情' }).first().waitFor();
  assert.deepEqual(errors, []);
  assert.equal(f.calls.length, before);
});
