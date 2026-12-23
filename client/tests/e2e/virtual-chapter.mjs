// Serve the built Reader first, then run from client/ with Node 24:
// node --experimental-transform-types tests/e2e/virtual-chapter.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { completeChapters, playbackFixture, sampleRate } from '../../../server/test/playback-fixture.ts';
import { listTtsAttemptUsage } from '../../../server/src/tts/usage.ts';
import { launchBrowser } from './_launch.mjs';
import { chooseLockScreenTitle } from './_lock-screen.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const wavHeaderBytes = 44;
const longChapter = process.env.PBS_TEST_LONG_CHAPTER === '1';

// Observe native media without replacing the element, blob, clock, or events.
function observeMedia() {
  const blobs = new Map();
  const media = [];
  let position;
  let loopedSilence = false;
  const createObjectURL = URL.createObjectURL;
  URL.createObjectURL = function (value) {
    const url = createObjectURL.call(this, value);
    if (value instanceof Blob) blobs.set(url, { type: value.type, size: value.size });
    return url;
  };
  const setPositionState = navigator.mediaSession.setPositionState;
  navigator.mediaSession.setPositionState = function (state) {
    setPositionState.call(this, state);
    position = state;
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const src = this.src;
    if (this.loop && src.startsWith('data:audio/')) loopedSilence = true;
    if (src.startsWith('blob:') && !media.some((item) => item.element === this && item.src === src)) {
      const item = { element: this, src, blob: blobs.get(src), events: [], starts: [] };
      media.push(item);
      for (const event of ['playing', 'pause', 'ended', 'error']) {
        this.addEventListener(event, (nativeEvent) => {
          if (nativeEvent.isTrusted && this.currentSrc === src) {
            item.events.push({ event, time: this.currentTime, timestamp: nativeEvent.timeStamp });
          }
        }, { capture: true });
      }
    }
    // The asynchronous playing event can arrive after the media clock has advanced.
    media.find(item => item.element === this && item.src === src)?.starts.push(this.currentTime);
    return play.call(this);
  };
  window.virtualChapter = { media, get position() { return position; }, get loopedSilence() { return loopedSilence; } };
}

function expectedTimeline(chapter, clips) {
  let textOffset = 0;
  let sample = 0;
  return chapter.map((text, index) => {
    const source = index === 0 ? 'heading' : 'text';
    const start = index === 0 ? 0 : textOffset;
    const end = start + text.length;
    if (index > 0) textOffset = end;
    const start_sample = sample;
    sample += (clips.get(text).length - wavHeaderBytes) / 2;
    return { index, source, start, end, sentence_start: start, start_sample, end_sample: sample };
  });
}

test('Reader plays two pre-generated cast chapters as real virtual WAVs', { timeout: 75_000 }, async (t) => {
  const { app, book, bookPath, calls, clips, owner, passphrase, readerName } =
    await playbackFixture(t, { origin: shelf.origin, browser: true, longChapter });
  const timelines = completeChapters.map((chapter) => expectedTimeline(chapter, clips));
  const durations = timelines.map((timeline) => timeline.at(-1).end_sample / sampleRate);
  assert.deepEqual(durations, longChapter ? [33, 11.5] : [13.5, 11.5]);
  const providerCalls = calls.slice();
  const usageBefore = listTtsAttemptUsage(app.db).summary.requests;
  const playbackPath = `${bookPath}/playback-sessions`;
  const progress = () => app.db.prepare('SELECT chapter, cfi FROM user_progress WHERE user_id = ? AND book_id = ?')
    .get(owner.id, book.id);

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 900, height: 740 } });
    page.setDefaultTimeout(12_000);
    const responses = [];
    const speechRequests = [];
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (process.env.PBS_READER_DEBUG) {
      page.on('console', msg => { if (msg.type() === 'error' || msg.text().startsWith('[TTS]')) console.log(msg.text().slice(0,140)); });
      page.on('response', response => {
        const path = new URL(response.url()).pathname;
        if (path.includes('/playback-sessions') || !response.ok()) console.log(response.status(), path.split('/').at(-1));
      });
    }
    page.on('response', (response) => {
      const { origin, pathname } = new URL(response.url());
      if (origin === app.base && (pathname === playbackPath || pathname.startsWith('/api/playback-sessions/'))) {
        if (response.request().method() !== 'OPTIONS') responses.push({ response, pathname });
      }
    });
    page.on('request', (request) => {
      const { origin, pathname } = new URL(request.url());
      if (origin === app.base && request.method() === 'POST' &&
          (pathname === '/api/tts/speak' || pathname === '/api/tts/stream' || pathname === `${bookPath}/book-cast/speak`)) {
        speechRequests.push(pathname);
      }
    });
    await page.addInitScript(observeMedia);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const landing = await page.goto(shelf.href);
    assert.equal(landing?.status(), 200, `Serve the built Reader at ${shelf.href}`);
    await page.getByLabel('后台地址').fill(app.base);
    await button('保存').click();
    await page.getByLabel('用户名', { exact: true }).fill(readerName);
    await page.getByLabel('密码', { exact: true }).fill(passphrase);
    await button('登录').click();
    await chooseLockScreenTitle(page, '逐句');
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForURL(new URL(`reader.html?book=${book.id}`, shelf).href);
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);
    assert.equal(await page.evaluate(() => !!navigator.locks?.request), true, 'virtual playback needs Web Locks');
    assert.equal(responses.length, 0, 'opening the Reader should wait for a playback gesture');

    await page.mouse.move(450, 732);
    const [firstResponse] = await Promise.all([
      page.waitForResponse((response) => response.url() === `${app.base}${playbackPath}` &&
        response.request().method() === 'POST'),
      button('Speak').click(),
    ]).catch((error) => {
      if (speechRequests.length) throw new Error(`Reader used segmented speech: ${speechRequests.join(', ')}`, { cause: error });
      throw error;
    });
    assert.equal(firstResponse.status(), 200);
    const firstSession = await firstResponse.json();
    assert.equal(firstSession.mode, 'virtual', firstSession.reason);
    assert.equal(firstSession.chapter_ordinal, 1, 'an ellipsis at the first mark must not force the whole chapter into clip mode');
    assert.equal(await page.evaluate(() => window.virtualChapter.loopedSilence), false, 'no looping silence in Now Playing');
    assert.equal(firstSession.start_position_ms, 0, 'start at the chapter heading');

    if (longChapter) {
      await page.waitForFunction(() => {
        const { media, position } = window.virtualChapter;
        return media[0]?.element.currentTime > 0.5 && position?.duration === 33;
      });
      assert.ok(await page.evaluate(() => {
        const [{ element, blob }] = window.virtualChapter.media;
        return element.duration === 33 && blob.size === 44 + 33 * 48000 && !element.loop;
      }), 'the native audio itself must contain all 33s, including the previous 22s cut');
      await page.evaluate(() => {
        // Hold the visual page turn until the tab is restored. Audio must advance without it.
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => window.virtualChapter.media[0].element.currentTime > 23,
        null, { timeout: 34_000 });
      assert.equal(await page.evaluate(() => window.virtualChapter.media.length), 1);
      await page.waitForFunction(() => window.virtualChapter.media[1]?.element.currentTime > 0.35,
        null, { timeout: 22_000 });
      assert.ok(await page.evaluate(() => {
        const [first, second] = window.virtualChapter.media;
        return first.element === second.element && first.events.some(e => e.event === 'ended' && Math.abs(e.time - 33) < 0.03)
          && second.element.duration === 11.5 && !second.element.paused;
      }), 'reuse the unlocked native player and complete the preceding chapter once');
      await page.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => document.querySelector('foliate-view')?.renderer.primaryIndex === 1);
      for (let i = 0; i < 50 && progress()?.chapter !== 2; i++) await delay(60);
      assert.equal(progress()?.chapter, 2);
      const audio = responses.filter(({ pathname }) => pathname.endsWith('/audio'));
      assert.deepEqual(audio.map(item => item.response.status()), [200]);
      assert.ok(responses.some(({ pathname, response }) => pathname.endsWith('/next-audio') && response.status() === 200));
      assert.deepEqual(speechRequests, []);
      assert.deepEqual(calls, providerCalls);
      assert.equal(listTtsAttemptUsage(app.db).summary.requests, usageBefore);
      assert.deepEqual(errors, []);
      console.log('[virtual-chapter] One 33s native WAV, same element handed to the preloaded next chapter while hidden');
      return;
    }
    function waitForClock(index, after = 0.35) {
      return page.waitForFunction(({ index, duration, after }) => {
        const { media, position } = window.virtualChapter;
        const current = media[index]?.element;
        return current && !current.paused && current.currentTime > after &&
          Math.abs(current.duration - duration) < 0.05 && navigator.mediaSession.playbackState === 'playing' &&
          position && Math.abs(position.duration - duration) < 0.05 && position.playbackRate === current.playbackRate && current.playbackRate > 0;
      }, { index, duration: durations[index], after }, { timeout: 25_000 });
    }

    if (process.env.PBS_READER_DEBUG) {
      await delay(1300);
      console.log(await page.evaluate(() => ({
        players: window.virtualChapter.media.map(({element}) => [element.paused, element.currentTime, element.duration]),
        info: window.virtualChapter.position, state: navigator.mediaSession.playbackState,
        buttons: [...document.querySelectorAll('button')].map(el => el.getAttribute('aria-label')).filter(Boolean).slice(-14),
        status: [...document.querySelectorAll('[role="status"],[role="alert"]')].map(el => el.textContent?.slice(-100)),
      })), errors);
    }
    await waitForClock(0);
    const expectedArtist = [book.title, book.author].join(' · ');
    await page.waitForFunction(({ artist, title }) => {
      const card = navigator.mediaSession.metadata;
      return card?.title === title && card.album === title && card.artist === artist && card.artwork[0]?.src.startsWith('data:image/jpeg;');
    }, { artist: expectedArtist, title: completeChapters[0][0] });
    const artwork = await page.evaluate(async () => {
      const image = new Image();
      image.src = navigator.mediaSession.metadata.artwork[0].src;
      await image.decode();
      return [image.width, image.height];
    });
    assert.deepEqual(artwork, [512, 512], 'a book without cover gets its own title page');
    await page.getByRole('button', { name: /^展开播放器 ·/ }).click();
    const player = page.getByRole('dialog', { name: 'Read Aloud' });
    await player.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.waitForFunction(() => {
      const [first] = window.virtualChapter.media;
      return first?.element.paused && first.events.some(({ event }) => event === 'pause') &&
        navigator.mediaSession.playbackState === 'paused';
    });
    const pausedAt = await page.evaluate(() => window.virtualChapter.media[0].element.currentTime);
    assert.ok(pausedAt > 0.35 && pausedAt < durations[0]);
    await delay(350);
    const pausedClock = await page.evaluate(() => ({
      element: window.virtualChapter.media[0].element.currentTime,
      mediaSession: window.virtualChapter.position,
    }));
    assert.ok(Math.abs(pausedClock.element - pausedAt) < 0.05, 'the native media clock must stay paused');
    assert.ok(Math.abs(pausedClock.mediaSession?.position - pausedAt) < 0.25, 'Media Session must keep the paused offset');
    const callsBeforeResume = await page.evaluate(() => window.virtualChapter.media[0].starts.length);
    await player.getByRole('button', { name: 'Play', exact: true }).click();
    await waitForClock(0, pausedAt + 0.25);
    const resumedAt = await page.evaluate(index => window.virtualChapter.media[0].starts[index], callsBeforeResume);
    assert.ok(Math.abs(resumedAt - pausedAt) < 0.05, 'resume must use the existing element and paused offset');
    await page.waitForFunction(() => {
      const [{ events }] = window.virtualChapter.media;
      const paused = events.findIndex(({ event }) => event === 'pause');
      return events.slice(paused + 1).some(({ event }) => event === 'playing');
    });
    assert.equal(await page.evaluate(() => window.virtualChapter.media.length), 1, 'pause/resume must not reload the chapter');

    // A browser-originated pause has no preceding Media Session command. Resume from one UI action.
    await page.evaluate(() => window.virtualChapter.media[0].element.pause());
    await page.waitForFunction(() => navigator.mediaSession.playbackState === 'paused');
    const interruptedAt = await page.evaluate(() => window.virtualChapter.media[0].element.currentTime);
    await player.getByRole('button', { name: 'Play', exact: true }).click();
    await waitForClock(0, interruptedAt + 0.25);
    assert.equal(await page.evaluate(() => window.virtualChapter.media.length), 1);
    for (const sentence of completeChapters[0].slice(1)) {
      await page.waitForFunction(text => navigator.mediaSession.metadata?.title === text, sentence);
      assert.equal(await page.evaluate(() => window.virtualChapter.media.length), 1);
    }
    await waitForClock(1);
    assert.deepEqual(await page.evaluate(() => {
      const { title, artist, album } = navigator.mediaSession.metadata;
      return [title, artist, album];
    }), [completeChapters[1][0], expectedArtist, completeChapters[1][0]]);
    await page.waitForFunction(() => document.querySelector('foliate-view')?.renderer.primaryIndex === 1);
    await page.waitForFunction(() => window.virtualChapter.media[1]?.events.some(({ event }) => event === 'ended'),
      undefined, { timeout: 20_000 });
    await page.waitForFunction(() => navigator.mediaSession.playbackState !== 'playing');

    const media = await page.evaluate(() => window.virtualChapter.media.map(({ element, src, blob, events }) => ({
      audioElement: element instanceof HTMLAudioElement,
      src, blob, events,
    })));
    assert.equal(media.length, 2, 'each chapter must play exactly one Blob on one media element');
    assert.equal(new Set(media.map(({ src }) => src)).size, 2, 'the chapter handover must load a new Blob');
    for (const [index, item] of media.entries()) {
      const samples = timelines[index].at(-1).end_sample;
      assert.equal(item.audioElement, true);
      assert.equal(item.blob?.type, 'audio/wav');
      assert.equal(item.blob.size, wavHeaderBytes + 2 * samples);
      assert.equal(item.events[0]?.event, 'playing');
      assert.ok(item.events[0].time < 0.25, `chapter ${index + 1} must play from its start`);
      assert.equal(item.events.some(({ event }) => event === 'error'), false);
      const endings = item.events.filter(({ event }) => event === 'ended');
      assert.equal(endings.length, 1);
      assert.ok(Math.abs(endings[0].time - durations[index]) < 0.05, `chapter ${index + 1} must finish naturally`);
    }
    assert.ok(media[0].events.find(({ event }) => event === 'ended').timestamp <= media[1].events[0].timestamp,
      'chapter 2 must begin after chapter 1 ends');

    const creations = responses.filter(({ pathname }) => pathname === playbackPath);
    assert.equal(creations.length, 2, 'the Reader must create exactly one session per chapter');
    const sessions = [];
    for (const [index, { response }] of creations.entries()) {
      assert.equal(response.request().method(), 'POST');
      assert.equal(response.status(), 200);
      const request = response.request().postDataJSON();
      const session = await response.json();
      sessions.push(session);
      assert.equal(request.chapter_ordinal, index + 1);
      assert.equal(session.book_id, book.id);
      assert.equal(session.chapter_ordinal, index + 1);
      assert.equal(session.mode, 'virtual');
      assert.equal(session.duration_ms, durations[index] * 1000);
      assert.equal(session.start_position_ms, 0);
      assert.equal(session.timeline_available, true);
      assert.equal(session.seekable, true);
      const timelineResponses = responses.filter(({ pathname }) => pathname === `/api/playback-sessions/${session.sid}/timeline`);
      const timeline = [];
      for (const { response: result } of timelineResponses) {
        assert.equal(result.status(), 200);
        const { parts } = await result.json();
        timeline.push(...parts);
      }
      assert.deepEqual(timeline.map(({ index, source, start, end, sentence_start, start_sample, end_sample }) =>
        ({ index, source, start, end, sentence_start, start_sample, end_sample })), timelines[index]);
      const audioResponses = responses.filter(({ pathname }) => pathname === (index === 0
        ? session.audio_path : '/api/playback-sessions/' + sessions[0].sid + '/next-audio'));
      assert.equal(audioResponses.length, 1);
      assert.equal(audioResponses[0].response.request().method(), 'GET');
      assert.equal(audioResponses[0].response.status(), 200);
      assert.equal(audioResponses[0].response.headers()['content-type'], 'audio/wav');
    }
    assert.equal(sessions[0].playback_id, sessions[1].playback_id, 'crossing chapters must keep the listening process');
    assert.notEqual(sessions[0].sid, sessions[1].sid);

    assert.equal(await page.evaluate(() => window.virtualChapter.media[0].element === window.virtualChapter.media[1].element), true);
    assert.equal(responses.filter(({ pathname }) => pathname === sessions[1].audio_path).length, 0);
    const saved = progress();
    assert.equal(saved?.chapter, 2);
    assert.match(saved.cfi, /^epubcfi\(/);
    const anchor = await page.locator('foliate-view').evaluate((view, cfi) => {
      const { index, anchor } = view.resolveCFI(cfi);
      const { doc } = view.renderer.getContents().find((item) => item.index === index);
      return anchor(doc).toString();
    }, saved.cfi);
    assert.equal(anchor, completeChapters[1].at(-1), 'the server must store the final audible sentence CFI');
    assert.deepEqual(speechRequests, [], 'virtual playback must never request per-segment speech');
    assert.deepEqual(calls, providerCalls, 'browser playback must not call the synthesis provider');
    assert.equal(listTtsAttemptUsage(app.db).summary.requests, usageBefore);
    assert.deepEqual(errors.filter((message) => !message.startsWith('Transition was aborted')), []);
    console.log('[virtual-chapter] Two complete virtual WAVs, real pause/resume, chapter handover and saved CFI');
  } finally {
    await browser.close();
  }
});
