import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devices, webkit } from 'playwright';
import { firstSentence, heading, playbackFixture, secondSentence } from '../../../server/test/playback-fixture.ts';
import { launchBrowser } from './_launch.mjs';
import { chooseLockScreenTitle } from './_lock-screen.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
test('cached heading and live dialogue and narration share one scheduled output', { timeout: 45_000 }, async t => {
  const late = process.env.PBS_TEST_CAST_RECOVERY === 'late';
  const limited = process.env.PBS_TEST_CAST_RECOVERY === '429';
  const recovery = late || limited || process.env.PBS_TEST_CAST_RECOVERY === '1';
  const coldStart = process.env.PBS_TEST_COLD_START === '1';
  const f = await playbackFixture(t, { origin: shelf.origin, browser: true, headingOnly: !coldStart, coldStart, parallelRefill: !late });
  const phone = process.env.PBS_E2E_CHANNEL === 'webkit';
  const browser = phone ? await webkit.launch() : await launchBrowser();
  console.log('[continuous-cast] browser:', browser.browserType().name());
  if (process.env.PBS_E2E_CHANNEL === 'webkit') assert.equal(browser.browserType().name(), 'webkit');
  t.after(() => browser.close());
  const page = await browser.newPage({ ...(phone ? devices['iPhone 15'] : { viewport: { width: 900, height: 740 } }), locale: 'en-US' });
  page.setDefaultTimeout(15_000);
  const sources = [];
  const errors = [];
  const reads = [];
  const events = [];
  const quality = [];
  let background;
  const drained = Promise.withResolvers();
  let rejected = 0;
  // Keep automatic refill paused so this test deterministically exercises live handoff and gated recovery.
  f.app.db.prepare('INSERT OR REPLACE INTO audio_job_inventory_intents(book_id,paused) VALUES(?,1)').run(f.book.id);
  if (recovery) {
    // The reader receives a cooldown response while a separate inventory job
    // is about to publish the missing narration. No new reader POST is safe.
    await page.route('**/book-cast/speak', async route => {
      const request = route.request();
      if (request.method() !== 'POST') return route.continue();
      const part = request.postDataJSON();
      if (part.source !== 'text' || part.start !== firstSentence.length) return route.continue();
      rejected++;
      await route.fulfill({ status: limited ? 429 : 503, headers: { 'access-control-allow-origin': shelf.origin,
        'access-control-expose-headers': 'Retry-After', 'retry-after': '4' }, json: { code: limited ? 'rate_limit' : 'no_candidate' } });
      background ??= (async () => {
        // Drive the late case from the actual empty-buffer transition. Wall time
        // alone can publish too early when the browser starts its audio clock late.
        if (late) await drained.promise;
        else await new Promise(resolve => setTimeout(resolve, limited ? 389 : 3900));
        const response = await f.send('/api/admin/tts/audio-jobs', f.admin, {
          book_id: f.book.id, selection: { kind: 'range', start: 1, end: 1 },
        });
        return response.status;
      })();
    });
  }
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.url().endsWith('/playback-quality/batches') && response.request().method() === 'POST' && response.ok()) {
      const batch = response.request().postDataJSON();
      quality.push(batch);
      events.push(...batch.events.map(event => event.kind));
    }
    if (response.request().method() === 'GET' && response.url().endsWith('/book-cast/available-audio')) {
      reads.push(response.status());
    }
    if (response.request().method() === 'POST' && response.url().endsWith('/book-cast/speak')) {
      sources.push(response.headers()['x-pbs-audio-source'] ?? response.status());
    }
  });
  await page.addInitScript(() => {
    window.castNodes = [];
    window.nativePlayers = new Set();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this.src.startsWith('blob:')) window.nativePlayers.add(this);
      return play.call(this);
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (at, ...args) {
      const result = start.call(this, at, ...args);
      if (this.buffer?.duration >= 1) window.castNodes.push({ node: this, at, now: this.context.currentTime,
        end: at + this.buffer.duration / this.playbackRate.value });
      return result;
    };
  });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(shelf.href);
  await page.getByLabel('后台地址').fill(f.app.base);
  await button('保存').click();
  await page.getByLabel('用户名', { exact: true }).fill(f.readerName);
  await page.getByLabel('密码', { exact: true }).fill(f.passphrase);
  await button('登录').click();
  await chooseLockScreenTitle(page, '逐句');
  await page.getByRole('link', { name: f.book.title, exact: true }).click();
  await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
  if (phone) {
    const toolbar = page.locator('[data-pbs-mobile-toolbar]');
    if (await toolbar.evaluate(el => el.inert)) await page.keyboard.press('Enter');
    await button('Speak').tap();
  } else {
    await page.mouse.move(450, 732);
    await button('Speak').click();
  }
  try {
    // Keep the player visible through Retry-After without changing playback.
    if (recovery) await page.getByTestId('global-player').getByRole('button', { name: /^展开播放器/ }).focus();
    if (phone) {
      await page.waitForFunction(() => [...window.nativePlayers].some(audio => !audio.paused && audio.currentTime > 0.08));
      if (coldStart) {
        const firstBlock = await page.evaluate(() => [...window.nativePlayers][0].duration);
        assert.ok(firstBlock >= 8.5, 'the heading and the first ready dialogue must play in one native WAV');
      }
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(text => navigator.mediaSession.metadata?.title === text, secondSentence);
      assert.equal(await page.evaluate(() => window.nativePlayers.size), 1);
      assert.equal(await page.evaluate(() => navigator.mediaSession.playbackState), 'playing');
    } else {
      if (late) {
        await page.waitForFunction(() => window.castNodes.length === 2 &&
          window.castNodes[1].node.context.currentTime > window.castNodes[1].end + 0.2 &&
          // The private media bridge preserves play intent during buffering.
          navigator.mediaSession.playbackState === 'playing' && document.querySelector('button[aria-busy="true"]'));
        drained.resolve();
      }
      await page.waitForFunction(() => window.castNodes.length >= 3);
      const clock = await page.evaluate(recovery => {
        const [a, b, c] = window.castNodes;
        return { same: a.node.context === b.node.context && a.node.context === c.node.context,
          advance: (recovery ? b.end : a.end) - c.now, gap: c.at - b.end };
      }, recovery);
      assert.ok(clock.same);
      if (late) assert.ok(clock.advance < 0, 'with one provider slot the request must survive an empty buffer');
      else {
        assert.ok(clock.advance > 0, JSON.stringify(clock));
        assert.ok(Math.abs(clock.gap) < 0.01, 'dialogue and narration must join without an extra pause');
      }
    }
    const headingSource = coldStart ? 'live' : 'shared';
    if (recovery) {
      assert.equal(await background, 202);
      assert.equal(rejected, 1);
      assert.deepEqual(sources.slice(0, 3), [headingSource, 'live', limited ? 429 : 503]);
      if (!limited) assert.ok(reads.includes(204));
      assert.equal(reads.at(-1), 200);
    } else assert.deepEqual(sources.slice(0, 3), [headingSource, 'live', 'live']);
    assert.deepEqual(f.calls.slice(0, 3), [heading, firstSentence, secondSentence]);
    assert.equal(f.speakers.get(firstSentence), 'fixture-character');
    assert.equal(f.speakers.get(secondSentence), 'fixture');
    if (!phone) await page.waitForFunction(text => navigator.mediaSession.metadata?.title === text, secondSentence);
    assert.equal(f.calls.filter(text => text === secondSentence).length, 1, 'recovery must only read the published audio');
    if (recovery) {
      // Buffer recovery can outlast the desktop toolbar's five-second idle timer.
      // Reveal the controls as a reader would, without issuing any playback command.
      if (!phone) {
        await page.mouse.move(450, 370);
        await page.mouse.move(450, 732);
      }
      await page.getByTestId('global-player').getByText(/即时合成/).waitFor({ state: 'visible', timeout: 4000 });
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      // Diagnostics can arrive in an earlier batch than the final audible clip.
      for (let n = 0; n < 40 && quality.reduce((sum, b) => sum + b.hits + b.misses, 0) < 3; n++) {
        await page.waitForTimeout(100);
      }
      assert.equal(events.filter(kind => kind === 'prefetch_failure').length, 1);
      assert.equal(events.filter(kind => kind === 'inventory_recovery').length, 1);
      assert.equal(quality.reduce((sum, batch) => sum + batch.hits, 0), coldStart ? 0 : 1,
        'only the pre-existing heading can count as an inventory hit');
      assert.equal(quality.reduce((sum, batch) => sum + batch.misses, 0), coldStart ? 3 : 2,
        'the live dialogue and recovered narration both waited for synthesis');
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error('Cast handoff diagnostics', sources, reads, errors, events, f.calls);
    throw error;
  }
});
