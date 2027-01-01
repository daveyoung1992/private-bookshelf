// Serve the updated Reader first, then run from client/ with Node 24:
// node --experimental-transform-types tests/e2e/progressive-chapter.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { setBookCover } from '../../../server/src/book-covers.ts';
import { completeChapters, playbackFixture, sampleRate } from '../../../server/test/playback-fixture.ts';
import { listTtsAttemptUsage } from '../../../server/src/tts/usage.ts';
import { launchBrowser } from './_launch.mjs';
import { chooseLockScreenTitle } from './_lock-screen.mjs';

const chapterDuration = 33;
const prefixSeconds = 7;
const wavBytes = (seconds) => 44 + seconds * sampleRate * 2;
const prefixBytes = wavBytes(prefixSeconds);
const audioPath = /^\/api\/playback-sessions\/[^/]+\/(?:audio|next-audio)$/;
const mediaPath = /^\/readest\/reader-media\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.wav$/i;

function localReaderOrigin() {
  let url;
  try {
    url = new URL(process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
  } catch {
    throw new Error('PBS_READER_ORIGIN must be a valid loopback HTTP(S) origin');
  }
  assert.ok(['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && !url.username && !url.password, 'PBS_READER_ORIGIN must be a loopback HTTP(S) origin without credentials');
  return new URL(url.origin);
}

async function* gateBody(body, transfer, release, signal) {
  let offset = transfer.start;
  for await (const chunk of body) {
    if (release.aborted) {
      yield chunk;
    } else {
      // The limit is an absolute WAV offset, including for suffix and open-ended ranges.
      // Preserve the upstream status, Content-Range and Content-Length while withholding bytes.
      const allowed = Math.max(0, Math.min(chunk.length, prefixBytes - offset));
      if (allowed) {
        transfer.prefixEnd = offset + allowed;
        yield chunk.subarray(0, allowed);
      }
      if (allowed < chunk.length) {
        transfer.held = true;
        if (!release.aborted) await once(release, 'abort', { signal });
        yield chunk.subarray(allowed);
      }
    }
    offset += chunk.length;
  }
}

async function startProxy(t, readerOrigin) {
  const gate = new AbortController();
  const audio = [];
  const posts = [];
  let apiOrigin;
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url.split('?', 1)[0];
    const origin = path.startsWith('/api/') ? apiOrigin : path.startsWith('/readest/') ? readerOrigin : null;
    if (!origin) {
      outgoing.writeHead(404).end();
      return;
    }
    if (origin === apiOrigin && incoming.method === 'POST') posts.push(path);
    const headers = { ...incoming.headers, host: origin.host, connection: 'close' };
    const closed = new AbortController();
    const request = origin.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = request(origin, { method: incoming.method, path: incoming.url, headers }, (body) => {
      const { statusCode: status, headers: responseHeaders } = body;
      const replyHeaders = { ...responseHeaders };
      delete replyHeaders.connection;
      delete replyHeaders['keep-alive'];
      delete replyHeaders['transfer-encoding'];
      let source = body;
      if (audioPath.test(path) && incoming.method === 'GET') {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(responseHeaders['content-range'] || '');
        const transfer = {
          path, status, range: incoming.headers.range,
          authorized: /^Bearer \S+$/i.test(incoming.headers.authorization || ''),
          start: status === 200 ? 0 : Number(range?.[1]),
          end: status === 200 ? Number(responseHeaders['content-length']) - 1 : Number(range?.[2]),
          total: status === 200 ? Number(responseHeaders['content-length']) : Number(range?.[3]),
          prefixEnd: 0, held: false,
        };
        audio.push(transfer);
        if (status === 200 || status === 206) {
          if (!Number.isSafeInteger(transfer.start)) {
            body.destroy();
            outgoing.writeHead(502).end();
            return;
          }
          source = gateBody(body, transfer, gate.signal, closed.signal);
        }
      }
      outgoing.writeHead(status, replyHeaders).flushHeaders();
      void pipeline(source, outgoing).catch(() => outgoing.destroy());
    });
    outgoing.once('close', () => {
      closed.abort();
      upstream.destroy();
    });
    incoming.once('error', () => outgoing.destroy());
    upstream.once('error', () => {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    });
    incoming.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => {
    gate.abort();
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { origin, audio, posts, setApi: (base) => { apiOrigin = new URL(base); }, release: () => gate.abort() };
}

// Observe genuine media events even if the player is detached from the document.
function observeAudio() {
  const items = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const src = this.src;
    if (this instanceof HTMLAudioElement && src && !items.some((item) => item.element === this && item.src === src)) {
      const item = { src, element: this, events: [] };
      items.push(item);
      for (const type of ['playing', 'seeked', 'ended']) {
        this.addEventListener(type, (event) => {
          if (event.isTrusted && this.currentSrc === src) {
            item.events.push({ type, time: this.currentTime, duration: this.duration });
          }
        }, { capture: true });
      }
    }
    return play.call(this);
  };
  window.progressiveAudio = { items };
}

async function dragScrubber(page, slider, fraction) {
  // Wait for the sheet's entrance animation before using screen coordinates.
  await slider.hover({ timeout: 3000 });
  const box = await slider.boundingBox();
  assert.ok(box && box.width > 12, 'chapter scrubber must be visible');
  const current = await slider.evaluate((input) => Number(input.value) / Number(input.max));
  // The Chromium range input's thumb is 12 CSS pixels wide.
  const x = (position) => box.x + 6 + (box.width - 12) * position;
  const y = box.y + box.height / 2;
  await page.mouse.move(x(current), y);
  await page.mouse.down();
  await page.mouse.move(x(fraction), y, { steps: 8 });
  await page.mouse.up();
}

test('Reader plays a partial native WAV, seeks, and advances without synthesis', { timeout: 75_000 }, async (t) => {
  const proxy = await startProxy(t, localReaderOrigin());
  const { app, book, bookPath, calls, readerName, passphrase } = await playbackFixture(t, {
    origin: proxy.origin, browser: true, longChapter: true,
  }).catch(() => { throw new Error('Could not prepare the local playback fixture'); });
  proxy.setApi(app.base);
  const usageBefore = listTtsAttemptUsage(app.db).summary.requests;
  const callsBefore = calls.length;
  const playbackPath = `${bookPath}/playback-sessions`;
  const shelf = new URL('/readest/', proxy.origin);
  const browser = await launchBrowser();
  let stage = 'opening the local shelf';
  try {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 900, height: 740 } });
    await context.route((url) => ['http:', 'https:'].includes(url.protocol) && url.origin !== proxy.origin,
      (route) => route.abort());
    const page = await context.newPage();
    // A solid colour lets us distinguish authenticated book artwork from a generic icon.
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 48;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#bd3044';
      ctx.fillRect(0, 0, 32, 48);
      return canvas.toDataURL().split(',')[1];
    });
    setBookCover(app.db, book.id, Buffer.from(png, 'base64'));
    const checkCard = async (chapter, part) => {
      const expected = { title: completeChapters[chapter][part], artist: [book.title, book.author].join(' · '),
        album: completeChapters[chapter][0] };
      await page.waitForFunction(({ title, artist, album }) => {
        const meta = navigator.mediaSession.metadata;
        return meta?.title === title && meta.artist === artist && meta.album === album &&
          meta.artwork[0]?.type === 'image/jpeg' && meta.artwork[0].src.startsWith('data:image/jpeg;base64,');
      }, expected, { timeout: 4500 });
    };
    page.setDefaultTimeout(12_000);
    await page.addInitScript(observeAudio);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const landing = await page.goto(shelf.href);
    assert.equal(landing?.status(), 200, 'serve the built Reader on the local static origin first');

    stage = 'configuring the same-origin API and signing in';
    await page.getByLabel('后台地址').fill(proxy.origin);
    await button('保存').click();
    await page.getByLabel('用户名', { exact: true }).fill(readerName);
    await page.getByLabel('密码', { exact: true }).fill(passphrase);
    await button('登录').click();
    await chooseLockScreenTitle(page, '逐句');
    await page.getByRole('link', { name: book.title, exact: true }).click();
    await page.waitForURL(new URL(`reader.html?book=${book.id}`, shelf).href);
    await page.waitForFunction(() => document.querySelector('foliate-view')?.lastLocation?.cfi);

    stage = 'starting chapter 1 virtual playback';
    await page.mouse.move(450, 732);
    const [created] = await Promise.all([
      page.waitForResponse((response) => response.url() === proxy.origin + playbackPath && response.request().method() === 'POST'),
      button('Speak').click(),
    ]);
    assert.equal(created.status(), 200);
    const session = await created.json();
    assert.ok(session.mode === 'virtual' && session.chapter_ordinal === 1
      && session.duration_ms === chapterDuration * 1000 && session.start_position_ms === 0,
      'chapter 1 must open a 33-second virtual session at its start');
    const chapterRequests = () => proxy.audio.filter(({ path }) => path === `/api/playback-sessions/${session.sid}/audio`);

    stage = 'waiting for the native clock while only seven seconds are available';
    const first = await (await page.waitForFunction(({ mediaPath, chapterDuration }) => {
      const { items } = window.progressiveAudio;
      const index = items.findIndex(({ src, element, events }) => {
        const url = new URL(src);
        return url.origin === location.origin && new RegExp(mediaPath, 'i').test(url.pathname)
          && element.currentSrc === src && element.duration === chapterDuration
          && !element.paused && !element.seeking && element.currentTime > 0.35
          && events.some(({ type, time }) => type === 'playing' && time < 0.35);
      });
      if (index >= 0) return { index, time: items[index].element.currentTime };
      return false;
    }, { mediaPath: mediaPath.source, chapterDuration }, { timeout: 16_000 })).jsonValue();
    await page.waitForFunction(({ index, time, prefixSeconds }) => {
      const { element, src } = window.progressiveAudio.items[index];
      return element.currentSrc === src && !element.paused && !element.seeking
        && element.currentTime > time + 0.6 && element.currentTime < prefixSeconds;
    }, { ...first, prefixSeconds });
    stage = 'checking the opening Media Session title, byline and authenticated artwork';
    await checkCard(0, 0);
    assert.ok(await page.evaluate(async () => {
      const image = new Image();
      image.src = navigator.mediaSession.metadata.artwork[0].src;
      await image.decode();
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(image, 0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return image.width === 512 && image.height === 512 && r > g + 50 && r > b + 40;
    }), 'the artwork must contain the actual fixture cover');
    const requests = chapterRequests();
    assert.ok(requests[0]?.range === 'bytes=0-1' && requests[0].status === 206 && requests[0].authorized
      && requests[0].start === 0 && requests[0].end === 1 && requests[0].total === wavBytes(chapterDuration),
      'the initial authenticated bytes=0-1 probe must return a valid 206 for the full WAV');
    assert.ok(requests.slice(1).some(({ range, status, authorized, prefixEnd }) =>
      range && status === 206 && authorized && prefixEnd > 2), 'the media request must forward Authorization and Range');
    assert.ok(requests.some(({ held }) => held), 'a chapter response must still have withheld bytes while playing');
    assert.ok(requests.every(({ prefixEnd }) => prefixEnd <= prefixBytes), 'only prefix bytes may be forwarded before release');
    const mediaUrl = await page.evaluate(i => window.progressiveAudio.items[i].src, first.index);
    const other = await context.newPage();
    await other.goto(new URL('reader.html', shelf).href);
    const copied = await other.evaluate(async url => (await fetch(url, { headers: { Range: 'bytes=0-1' } })).status, mediaUrl);
    assert.ok([403, 404].includes(copied), 'another document cannot use the registered media URL');
    await other.close();
    await page.bringToFront();
    const controller = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL);
    assert.ok(controller === new URL('reader-audio-sw.js', shelf).href, 'the same-origin audio worker must control the Reader');
    proxy.release();

    stage = 'dragging the scrubber beyond the seven-second prefix';
    await page.goBack();
    const dock = page.getByTestId('global-player');
    await dock.waitFor();
    const probeStatus = await page.evaluate(async url => (await fetch(url, { headers: { Range: 'bytes=0-1' } })).status, mediaUrl);
    assert.equal(probeStatus, 206, 'the original document retains its media grant on the shelf');
    const desktop = page.viewportSize();
    const device = await context.newCDPSession(page);
    await page.setViewportSize({ width: 402, height: 874 });
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 62, bottom: 34 } });
    await dock.getByRole('button', { name: /展开播放器/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Read Aloud' });
    await sheet.getByText('整章播放', { exact: true }).waitFor();
    stage = 'checking the mobile player with a notch and a 2:3 cover';
    await sheet.locator('.pbs-sheet-cover img').evaluate(img => img.decode());
    await page.waitForFunction(() => {
      const main = document.querySelector('.pbs-player-main');
      const picture = main.querySelector('.pbs-sheet-cover img');
      const frame = picture.parentElement.getBoundingClientRect();
      const bounds = main.getBoundingClientRect();
      const panel = main.closest('.pbs-tts-surface').getBoundingClientRect();
      const voice = main.querySelector('[data-pbs-voice]').getBoundingClientRect();
      return Math.abs(panel.top - 62) < 1 && bounds.top - panel.top < 85 && main.scrollTop === 0
        && frame.top >= bounds.top && frame.height > 100 && voice.bottom <= bounds.bottom + 1
        && Math.abs(frame.width - frame.height * picture.naturalWidth / picture.naturalHeight) < 1;
    }, null, { timeout: 3000 });
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
    await device.detach();
    await page.setViewportSize(desktop);
    const slider = sheet.getByRole('slider', { name: 'Chapter progress' });
    await page.waitForFunction((duration) => {
      const input = document.querySelector('input.tts-scrubber');
      return input && !input.disabled && Number(input.max) === duration;
    }, chapterDuration);
    stage = 'finding the chapter slider';
    await dragScrubber(page, slider, 0.6);
    stage = 'waiting for seeked at 60%';
    if (process.env.PBS_READER_DEBUG) console.log(await page.evaluate(() => ({
      values: [...document.querySelectorAll('input.tts-scrubber')].map(el => [el.value, el.max]),
      events: window.progressiveAudio.items.map(i => i.events.map(e => [e.type, e.time])),
    })));
    await page.waitForFunction((index) => {
      const { element, src, events } = window.progressiveAudio.items[index];
      const seek = events.find(({ type, time }) => type === 'seeked' && time > 18 && time < 22);
      return seek && element.currentSrc === src && !element.paused && !element.seeking
        && element.currentTime > seek.time + 0.25;
    }, first.index);

    stage = 'checking the media text after a seek';
    await checkCard(0, 1);
    stage = 'playing through the end of chapter 1 into chapter 2';
    await dragScrubber(page, slider, 0.96);
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    await sheet.getByRole('button', { name: 'Close', exact: true }).click();
    await dock.waitFor();
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin);
    await page.waitForFunction(({ index, chapterDuration }) => {
      const { items } = window.progressiveAudio;
      return items[index].events.some(({ type, time }) => type === 'ended' && Math.abs(time - chapterDuration) < 0.05)
        && items.slice(index + 1).some(({ element, src, events }) => element.currentSrc === src
          && !element.paused && element.duration === 11.5 && element.currentTime > 0.35
          && events.some(({ type, duration }) => type === 'playing' && duration === 11.5))
        && document.querySelector('foliate-view')?.renderer.primaryIndex === 1;
    }, { index: first.index, chapterDuration }, { timeout: 20_000 });

    stage = 'checking the new audio chapter independently of the displayed page';
    await checkCard(1, 0);
    // A validated, prefetched chapter may legitimately play from a Blob.
    assert.ok(await dock.isVisible());
    assert.ok(proxy.audio.every(request => request.authorized), 'including any prefetched chapter');
    stage = 'checking synthesis requests and provider usage';
    assert.ok(!proxy.posts.some((path) => path === '/api/tts/speak' || path === '/api/tts/stream'
      || path === `${bookPath}/book-cast/speak`), 'playback must not request per-segment synthesis');
    assert.equal(calls.length, callsBefore, 'playback must not call the synthesis provider');
    assert.equal(listTtsAttemptUsage(app.db).summary.requests, usageBefore, 'playback must not add synthesis usage');
    console.log('[progressive-chapter] Native 33s WAV played before release, then sought and advanced without synthesis');
  } catch (error) {
    // Playwright errors can include filled values or text from the page. Print only safe diagnostics.
    if (error instanceof assert.AssertionError) throw error;
    if (process.env.PBS_READER_DEBUG) console.log(error.name);
    const audioSummary = proxy.audio.map(({ status, range, authorized, prefixEnd, held }) => ({
      status, range: range === 'bytes=0-1' ? 'probe' : range ? 'media' : 'none', authorized, prefixEnd, held,
    }));
    throw new Error(`Failed while ${stage}. Audio responses: ${JSON.stringify(audioSummary)}`);
  } finally {
    proxy.release();
    await browser.close();
  }
});
