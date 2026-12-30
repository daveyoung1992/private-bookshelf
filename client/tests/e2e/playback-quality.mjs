// Run with node --experimental-transform-types tests/e2e/playback-quality.mjs against the built Reader.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { playbackFixture } from '../../../server/test/playback-fixture.ts';
import { launchBrowser } from './_launch.mjs';
import { openAdminSection, openAdminSetting } from './_admin-navigation.mjs';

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
  const readerSessionId = batches.find(b => b.events.some(event => event.kind === 'first_audio')).quality_session_id;
  const id = randomUUID();
  const stallId = randomUUID();
  // Keep the controlled stall separate from the actual Reader clock.
  const response = await f.send(f.bookPath + '/playback-quality/batches', f.reader, {
    quality_session_id: id, generation: 1, batch_seq: 1, content_version: 1, chapter_ordinal: 1,
    mode: 'chapter', state: 'playing', rate: 1, source: 'shared', played_ms: 2100, observed_ms: 2100,
    offset_ms: 4000, hits: 1, misses: 0, dropped: 0, events: [{ event_id: stallId, kind: 'stall',
      offset_ms: 2000, duration_ms: 1700, reason: 'unknown', recovered: true }],
  });
  assert.equal(response.status, 202);
  const admin = await login('admin', f.adminPassphrase, 'zh-CN');
  await admin.getByRole('link', { name: '后台管理（书籍 / 用户）' }).click();
  await openAdminSection(admin, '任务');
  await admin.getByLabel('全站运行摘要').waitFor();
  assert.equal(await admin.getByRole('region', { name: '按书统一任务' }).count(), 0);
  const logs = async () => {
    await admin.getByRole('heading', { level: 1, name: '运行记录', exact: true }).waitFor();
    assert.equal(new URL(admin.url()).hash, '#logs');
    for (const name of ['今日播放体验', '实时播放', '收听记录', '卡顿诊断', '操作审计']) {
      await admin.getByRole('main').getByRole('link', { name, exact: true }).waitFor();
    }
  };
  const day = new Date().toISOString().slice(0, 10);
  const [todayResponse] = await Promise.all([
    admin.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/admin/playback-quality/overview' &&
        url.searchParams.get('from') === day && url.searchParams.get('to') === day && response.ok();
    }),
    openAdminSetting(admin, '运行记录'),
  ]);
  await logs();
  const { totals } = await todayResponse.json();
  assert.ok(totals.played_ms > 2100);
  assert.ok(totals.first_audio_count > 0);
  assert.ok(totals.stalls >= 1 && totals.waiting_ms >= 1700);
  const today = admin.getByRole('heading', { name: '今日播放体验', exact: true }).locator('..');
  await today.getByText(`覆盖率 ${Math.round(totals.observed_ms / totals.played_ms * 100)}%`, { exact: false }).waitFor();
  const observedHours = totals.observed_ms / 3_600_000;
  const metrics = [
    ['实播', `${Math.round(totals.played_ms / 600) / 100} 分钟`],
    ['首声 P95', `${totals.first_audio_p95_ms / 1000} 秒`],
    ['卡顿', `${+(totals.stalls / observedHours).toFixed(2)} 次/小时`],
    ['等待', `${+(totals.waiting_ms / 1000 / observedHours).toFixed(2)} 秒/小时`],
  ];
  for (const [label, value] of metrics) {
    await today.getByText(label, { exact: true }).locator('..').getByText(value, { exact: true }).waitFor();
  }
  const go = async (name, heading = name) => {
    await admin.getByRole('main').getByRole('link', { name, exact: true }).click();
    await admin.getByRole('heading', { level: 1, name: heading, exact: true }).waitFor();
  };
  const backToLogs = async () => {
    await admin.getByRole('link', { name: '返回运行记录', exact: true }).click();
    await logs();
  };
  const sessionHref = sessionId => admin.locator(`a[href^="#playback-quality/sessions/${sessionId}?"], a[href="#playback-quality/sessions/${sessionId}"]`);
  await go('今日播放体验', '体验总览');
  await admin.getByText('首声 P95', { exact: true }).first().waitFor();
  await admin.getByText(/首声样本 [1-9]\d* 个/u).waitFor();
  await admin.setViewportSize({ width: 320, height: 568 });
  await admin.getByRole('button', { name: '跳至趋势' }).click();
  assert.equal(await admin.evaluate(() => document.activeElement.id), 'quality-daily');
  await admin.getByRole('button', { name: '回到筛选' }).last().click();
  assert.equal(await admin.evaluate(() => document.activeElement.id), 'quality-filters');
  await admin.setViewportSize({ width: 1150, height: 740 });
  await backToLogs();
  await go('实时播放');
  const live = admin.getByRole('region', { name: '实时播放会话' });
  const playing = live.getByRole('listitem').filter({ has: sessionHref(id) });
  await playing.getByRole('heading', { name: `${f.readerName} · ${f.book.title}`, exact: true }).waitFor();
  await playing.getByText('正在播放', { exact: true }).waitFor();
  await backToLogs();
  await admin.setViewportSize({ width: 320, height: 568 });
  await go('收听记录');
  const filters = admin.getByRole('region', { name: '筛选播放体验' });
  await filters.getByLabel('读者').selectOption({ label: f.readerName });
  await filters.getByLabel('书籍').selectOption({ label: f.book.title });
  await admin.getByText('高级筛选', { exact: true }).click();
  await filters.getByLabel('播放模式').selectOption('chapter');
  const [filteredResponse] = await Promise.all([
    admin.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/admin/playback-quality/sessions' && url.searchParams.get('book_id') === f.book.id &&
        url.searchParams.get('user_id') === f.owner.id && url.searchParams.get('mode') === 'chapter' && response.ok();
    }),
    admin.getByRole('button', { name: '应用筛选', exact: true }).click(),
  ]);
  const { sessions } = await filteredResponse.json();
  assert.ok(sessions.some(session => session.id === readerSessionId));
  assert.ok(sessions.some(session => session.id === id));
  assert.ok(sessions.every(session => session.book_id === f.book.id && session.user_id === f.owner.id && session.mode === 'chapter'));
  const records = admin.getByRole('region', { name: '收听记录表' });
  await records.getByRole('link', { name: `${f.readerName} · ${f.book.title}`, exact: true }).and(sessionHref(readerSessionId)).click();
  await admin.getByRole('heading', { name: '会话时间线', exact: true }).waitFor();
  await admin.getByRole('list', { name: '会话时间线列表' }).getByText(/ · 首声$/u).waitFor();
  await admin.getByRole('link', { name: '返回收听记录', exact: true }).click();
  await records.getByRole('link', { name: `${f.readerName} · ${f.book.title}`, exact: true }).and(sessionHref(id)).waitFor();
  assert.equal(await filters.getByLabel('书籍').inputValue(), f.book.id);
  assert.equal(await filters.getByLabel('读者').inputValue(), f.owner.id);
  await admin.waitForFunction(id => document.activeElement.getAttribute('href')?.includes('/sessions/' + id), readerSessionId);
  await admin.keyboard.press('Tab');
  assert.ok(await admin.evaluate(() => document.querySelector('main').scrollTop > 0));
  await admin.setViewportSize({ width: 1150, height: 740 });
  await backToLogs();
  await go('卡顿诊断');
  await filters.getByLabel('卡顿阶段').selectOption('stall');
  await admin.getByText('高级筛选', { exact: true }).click();
  await admin.getByLabel('最短时长（ms）', { exact: true }).fill('1700');
  await filters.getByLabel('恢复情况').selectOption('true');
  const [incidentResponse] = await Promise.all([
    admin.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/admin/playback-quality/incidents' && url.searchParams.get('kind') === 'stall' &&
        url.searchParams.get('min_ms') === '1700' && url.searchParams.get('recovered') === 'true' && response.ok();
    }),
    admin.getByRole('button', { name: '应用筛选', exact: true }).click(),
  ]);
  const { incidents } = await incidentResponse.json();
  assert.ok(incidents.some(event => event.event_id === stallId && event.session_id === id));
  assert.ok(incidents.every(event => event.kind === 'stall' && event.duration_ms >= 1700 && event.recovered));
  await admin.getByRole('region', { name: '卡顿记录表' })
    .getByRole('link', { name: `段内卡顿 · ${f.book.title}`, exact: true })
    .and(admin.locator(`a[href^="#playback-quality/incidents/${stallId}?"]`)).click();
  await admin.getByRole('heading', { name: '段内卡顿 · 1.7 秒', exact: true }).waitFor();
  await admin.getByRole('heading', { name: '请求阶段耗时' }).waitFor();
  await admin.setViewportSize({ width: 390, height: 844 });
  assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await admin.getByRole('link', { name: '查看会话', exact: true }).and(sessionHref(id)).click();
  await admin.getByRole('heading', { name: '会话时间线', exact: true }).waitFor();
  await admin.getByRole('list', { name: '会话时间线列表' }).getByText(/ · 段内卡顿$/u).waitFor();
  const [download] = await Promise.all([
    admin.waitForEvent('download'), admin.getByRole('button', { name: '导出会话摘要', exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'listening-session.json');
  const summary = JSON.parse(await readFile(await download.path(), 'utf8'));
  const expectedSession = sessions.find(session => session.id === id);
  const fields = ['id', 'book_id', 'book_title', 'user_id', 'username', 'chapter_title', 'mode', 'source', 'state', 'rate',
    'started_at', 'updated_at', 'played_ms', 'observed_ms', 'first_audio_ms', 'stalls', 'waiting_ms', 'dropped', 'reason'];
  assert.deepEqual(summary, Object.fromEntries(fields.map(field => [field, expectedSession[field]])));
  for (const path of ['overview', 'live', 'sessions', `sessions/${id}`, 'incidents', `incidents/${stallId}`]) {
    const denied = await f.app.request(`/api/admin/playback-quality/${path}`, { headers: { authorization: `Bearer ${f.reader}` } });
    assert.equal(denied.status, 403);
    assert.ok(!(await denied.text()).includes(f.book.title));
  }
  for (const hash of ['#logs', `#playback-quality/sessions/${id}`, `#playback-quality/incidents/${stallId}`]) {
    await reader.goto(new URL(`/readest/admin.html${hash}`, shelf).href);
    await reader.getByRole('button', { name: '切换账号', exact: true }).waitFor();
    assert.equal(await reader.getByRole('link', { name: '今日播放体验', exact: true }).count(), 0);
    assert.equal(await reader.getByRole('button', { name: '导出会话摘要', exact: true }).count(), 0);
  }
  assert.deepEqual(errors, []);
  assert.equal(f.calls.length, before);
});
