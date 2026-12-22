// Run against a loopback static export. The API, users, progress and books are disposable.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBook, createUser, parseUserInput } from '../../../server/src/admin.ts';
import { createApp } from '../../../server/src/app.ts';
import mockVoices from './mock-voices.json' with { type: 'json' };
import { readEpubZip, writeEpubZip } from '../../../server/src/epub-zip.ts';
import { readerEpub } from '../../../server/src/reader-epub.ts';
import { saveReadingFile } from '../../../server/src/reading-files.ts';
import { launchBrowser } from './_launch.mjs';

const shelf = new URL('/readest/', process.env.PBS_READER_ORIGIN || 'http://127.0.0.1:3001');
const sampleCount = Number(process.env.PBS_BENCH_SAMPLES ?? 20);
const fixtures = ['short', 'text-10mib', 'illustrated-epub', 'toc-2000'];
const scenarios = ['cold-context', 'reload', 'reopen-tab', 'shelf-return', 'playing-return'];
const latencyOptions = ['0', '80'];
function selection(name, choices) {
  const selected = process.env[name]?.split(',') ?? choices;
  assert.ok(new Set(selected).size === selected.length && selected.every(value => choices.includes(value)), `Invalid ${name}`);
  return selected;
}
const selectedBooks = selection('PBS_BENCH_BOOKS', fixtures);
const selectedScenarios = selection('PBS_BENCH_SCENARIOS', scenarios);
const latencies = selection('PBS_BENCH_LATENCY', latencyOptions).map(Number);
assert.ok(Number.isSafeInteger(sampleCount) && sampleCount > 0, 'PBS_BENCH_SAMPLES must be a positive integer');
assert.ok(shelf.protocol === 'http:' && shelf.hostname === '127.0.0.1' && !shelf.username && !shelf.password,
  'PBS_READER_ORIGIN must be a loopback HTTP origin on 127.0.0.1');
const contextOptions = { locale: 'en-US', viewport: { width: 950, height: 740 } };

function makeChapters(count, paragraphs) {
  return Array.from({ length: count }, (_, chapter) => ({
    title: `Chapter ${chapter + 1}`,
    text: Array.from({ length: paragraphs }, (_, paragraph) =>
      `Entry ${paragraph + 1}. The morning train crossed the valley as the first light reached the station. `
      + 'The conductor rang the bell and checked the next stop.'.repeat(2)).join('\n'),
  }));
}

async function seedFixture(db, dbPath, user, kind) {
  const [count, paragraphs] = { short: [3, 38], 'text-10mib': [128, 410],
    'illustrated-epub': [8, 42], 'toc-2000': [2000, 20] }[kind];
  const chapters = makeChapters(count, paragraphs);
  const target = Math.ceil(count / 2);
  // The long TOC uses the isolated database fixture, outside the admin editor's 500-chapter limit.
  const book = createBook(db, { title: `Benchmark ${kind}`, language: 'en', chapters }, {
    id: `book-benchmark-${kind}`, now: '2026-01-01T00:00:00.000Z', onCreate() {},
  });
  const textBytes = chapters.reduce((sum, chapter) => sum + Buffer.byteLength(chapter.text), 0);
  let file = readerEpub(book, chapters.map((chapter, index) => ({ ...chapter, ordinal: index + 1 })));
  if (kind === 'illustrated-epub') {
    const entries = readEpubZip(file);
    const opf = 'EPUB/book.opf';
    entries.set(opf, Buffer.from(entries.get(opf).toString().replace('<manifest>',
      '<manifest><item id="drawing" href="drawing.svg" media-type="image/svg+xml"/>')));
    entries.set('EPUB/drawing.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="180">'
      + '<rect width="480" height="180" fill="#c4dcea"/><path d="M0 160L110 40l100 110L330 20l150 140Z" fill="#3e627a"/></svg>'));
    for (let ordinal = 1; ordinal <= count; ordinal++) {
      const path = `EPUB/chapter-${ordinal}.xhtml`;
      entries.set(path, Buffer.from(entries.get(path).toString().replace('</p>',
        '</p><figure cfi-inert=""><img src="drawing.svg" alt="Synthetic landscape"/></figure>')));
    }
    file = writeEpubZip(entries);
    const hash = await saveReadingFile(dbPath, file);
    db.prepare(`INSERT INTO reading_files (book_id, original_hash, epub_hash, original_name, content_hash)
      VALUES (?, ?, ?, ?, ?)`).run(book.id, hash, hash, 'benchmark.epub', book.contentHash);
  }
  const resetProgress = () => db.prepare(`INSERT INTO user_progress (user_id, book_id, chapter, position, cfi, updated_at)
    VALUES (?, ?, ?, 0, NULL, ?) ON CONFLICT(user_id,book_id) DO UPDATE SET chapter=excluded.chapter, position=0, cfi=NULL`)
    .run(user.id, book.id, target, new Date().toISOString());
  return { kind, book, target, count, textBytes, epubBytes: file.length, resetProgress };
}

// CDP reports bytes across origins without changing CORS, cache behavior or browser requests.
async function networkMetrics(page, apiOrigin, id) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  const records = new Map();
  const entries = [];
  const bookPath = `/api/books/${id}`;
  const userPath = `/api/me/books/${id}/`;
  session.on('Network.requestWillBeSent', ({ requestId, request, timestamp, wallTime }) => {
    const { origin, pathname } = new URL(request.url);
    if (request.method !== 'GET') return;
    let kind;
    if (origin === shelf.origin && pathname.includes('/_next/static/') && pathname.endsWith('.js')) kind = 'scripts';
    if (origin === apiOrigin) {
      if (pathname === `${bookPath}/file`) kind = 'file';
      else if (pathname === bookPath) kind = 'detail';
      else if (pathname.startsWith(userPath) && /^(open|resume|progress|reader-state)$/.test(pathname.slice(userPath.length))) {
        kind = pathname.slice(userPath.length);
      }
    }
    if (!kind) return;
    const entry = { kind, timestamp, wallTime, bodyBytes: 0, wireBytes: 0, cached: false };
    records.set(requestId, entry);
    entries.push(entry);
  });
  session.on('Network.requestServedFromCache', ({ requestId }) => {
    const entry = records.get(requestId);
    if (entry) entry.cached = true;
  });
  session.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
    const entry = records.get(requestId);
    if (!entry) return;
    entry.firstByte = timestamp;
    entry.status = `${Math.floor(response.status / 100)}xx`;
    entry.cached ||= response.fromDiskCache;
    entry.bodyBytes = Number(Object.entries(response.headers)
      .find(([name]) => name.toLowerCase() === 'content-length')?.[1] ?? 0);
  });
  session.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) => {
    const entry = records.get(requestId);
    if (!entry) return;
    entry.end = timestamp;
    entry.wireBytes = encodedDataLength;
  });
  return {
    clear: () => { entries.length = 0; records.clear(); },
    detach: () => session.detach(),
    summarize: () => {
      const result = {};
      for (const kind of new Set(entries.map(entry => entry.kind))) {
        const matching = entries.filter(entry => entry.kind === kind);
        const done = matching.filter(entry => entry.end !== undefined);
        result[kind] = {
          requests: matching.length,
          completed: done.length,
          cacheHits: done.filter(entry => entry.cached || entry.wireBytes === 0).length,
          bytesOnWire: done.reduce((sum, entry) => sum + entry.wireBytes, 0),
          declaredBodyBytes: done.reduce((sum, entry) => sum + entry.bodyBytes, 0),
          status: Object.fromEntries([...new Set(matching.map(entry => entry.status ?? 'pending'))]
            .map(status => [status, matching.filter(entry => (entry.status ?? 'pending') === status).length])),
          ...(done.length > 0 && {
            firstResponseMs: Math.min(...done.map(entry => (entry.firstByte - entry.timestamp) * 1000)),
            ...(kind === 'file' && { transferMs: (done[0].end - done[0].firstByte) * 1000 }),
            spanMs: Math.max(...done.map(entry => (entry.wallTime + entry.end - entry.timestamp) * 1000))
              - Math.min(...done.map(entry => entry.wallTime * 1000)),
          }),
        };
      }
      return result;
    },
  };
}

function instrumentReadiness() {
  const timing = window.benchmarkReadiness = {};
  let observedView;
  new MutationObserver(() => {
    const view = document.querySelector('foliate-view');
    if (view && view !== observedView) timing.mountedAt = performance.now();
    observedView = view;
  }).observe(document, { childList: true, subtree: true });
  const read = File.prototype.arrayBuffer;
  File.prototype.arrayBuffer = async function () {
    const bytes = await read.call(this);
    if (this.type === 'application/epub+zip' || this.name.endsWith('.epub')) {
      timing.fileBufferAt = performance.now();
      timing.fileBufferBytes = bytes.byteLength;
      timing.webCryptoDigestMs = null;
    }
    return bytes;
  };
  const digest = SubtleCrypto.prototype.digest;
  SubtleCrypto.prototype.digest = async function (algorithm, bytes) {
    const start = performance.now();
    const result = await digest.call(this, algorithm, bytes);
    if (algorithm === 'SHA-256' && bytes.byteLength === timing.fileBufferBytes && start >= timing.fileBufferAt) {
      timing.webCryptoDigestMs = performance.now() - start;
    }
    return result;
  };
  document.addEventListener('click', () => {
    if (timing.captureClick) {
      timing.clickAt = performance.now();
      timing.captureClick = false;
    }
  }, true);
  window.addEventListener('pbs:focus-reading', () => { timing.focusAt = performance.now(); });
}

async function readable(page, target, playingReturn = false) {
  const signal = await page.waitForFunction(({ target, playingReturn }) => {
    const timing = window.benchmarkReadiness;
    if (!timing || (playingReturn && !(timing.focusAt >= timing.clickAt))) return;
    const view = document.querySelector('foliate-view');
    if (!view?.lastLocation?.cfi || view.closest('[inert]') || !view.checkVisibility({ visibilityProperty: true })) return;
    if (view.resolveCFI(view.lastLocation.cfi).index !== target - 1) return;
    const content = view.renderer.getContents().find(({ index }) => index === target - 1);
    if (!content?.doc) return;
    const { doc } = content;
    const frame = doc.defaultView.frameElement.getBoundingClientRect();
    const range = doc.createRange();
    if (![...doc.querySelectorAll('p')].some(paragraph => {
      range.selectNodeContents(paragraph);
      return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0
        && rect.right + frame.left > 0 && rect.left + frame.left < innerWidth
        && rect.bottom + frame.top > 0 && rect.top + frame.top < innerHeight);
    })) return;
    if ([...doc.images].some(image => !image.complete || !image.naturalWidth)) return;
    const now = performance.now();
    return {
      readableMs: now - (timing.clickAt ?? 0),
      layoutMs: timing.mountedAt !== undefined && !playingReturn ? now - timing.mountedAt : null,
      webCryptoDigestMs: playingReturn ? null : timing.webCryptoDigestMs ?? null,
      bufferToMountMs: timing.fileBufferAt !== undefined && timing.mountedAt >= timing.fileBufferAt && !playingReturn
        ? timing.mountedAt - timing.fileBufferAt : null,
    };
  }, { target, playingReturn }, { timeout: 15_000 });
  try { return await signal.jsonValue(); } finally { await signal.dispose(); }
}

async function canTurnPage(page) {
  const before = await page.locator('foliate-view').evaluate(view => view.lastLocation.cfi);
  await page.keyboard.press('ArrowRight');
  const changed = await page.waitForFunction(cfi => {
    const next = document.querySelector('foliate-view')?.lastLocation?.cfi;
    return Boolean(next && next !== cfi);
  }, before, { timeout: 4_000 });
  await changed.dispose();
}

function stats(values) {
  const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const half = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
  return { n: sorted.length, median: Number(median.toFixed(2)), p95: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)) };
}

const directory = await mkdtemp(join(tmpdir(), 'pbs-reader-open-'));
const dbPath = join(directory, 'benchmark.db');
const { server, db } = createApp({ PBS_TTS_ACCOUNTS: JSON.stringify(mockVoices), PBS_DB_PATH: dbPath, PBS_CORS_ORIGINS: shelf.origin, PBS_DEMO_MODE: '1' });
let apiDelay = 0;
const [handle] = server.listeners('request');
server.removeListener('request', handle);
server.on('request', async (request, response) => {
  if (apiDelay && request.method !== 'OPTIONS' && request.url.startsWith('/api/')) await delay(apiDelay);
  if (!response.destroyed) handle(request, response);
});
let browser;
try {
  const passphrase = randomUUID();
  const user = createUser(db, parseUserInput({ username: 'benchmark-reader', access_scope: 'all', [['pass', 'word'].join('')]: passphrase }, true));
  const books = [];
  for (const kind of selectedBooks) books.push(await seedFixture(db, dbPath, user, kind));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();
  const login = await browser.newContext(contextOptions);
  const loginPage = await login.newPage();
  await loginPage.goto(shelf.href);
  await loginPage.getByLabel('后台地址').fill(api);
  await loginPage.getByRole('button', { name: '保存', exact: true }).click();
  await loginPage.getByLabel('用户名').fill(user.username);
  await loginPage.getByLabel('密码').fill(passphrase);
  await loginPage.getByRole('button', { name: '登录', exact: true }).click();
  await loginPage.locator('a[href*="reader.html?book="]').first().waitFor();
  const storageState = await login.storageState();
  await login.close();
  console.log(JSON.stringify({ node: process.version, browser: browser.version(), ...contextOptions, sampleCount }));

  for (const apiDelayMs of latencies) {
    apiDelay = apiDelayMs;
    for (const fixture of books) {
      const { kind, book, target, count, textBytes, epubBytes, resetProgress } = fixture;
      const readerUrl = new URL(`reader.html?book=${book.id}`, shelf).href;
      for (const scenario of selectedScenarios) {
        const samples = [];
        for (let sample = 0; sample < sampleCount; sample++) {
          resetProgress();
          const context = await browser.newContext({ ...contextOptions, storageState });
          let stage = 'setup';
          try {
            await context.addInitScript(instrumentReadiness);
            let page = await context.newPage();
            page.setDefaultTimeout(12_000);
            const playingReturn = scenario === 'playing-return';
            const shelfReturn = scenario === 'shelf-return';
            if (scenario !== 'cold-context') {
              await page.goto(readerUrl);
              await readable(page, target);
              if (scenario === 'reopen-tab') {
                // Keep the context and HTTP cache alive while closing the reader tab.
                const next = await context.newPage();
                await page.close();
                page = next;
              } else if (playingReturn || shelfReturn) {
                if (playingReturn) {
                  stage = 'start playback';
                  await page.mouse.move(475, 732);
                  await page.getByRole('button', { name: 'Speak', exact: true }).click();
                  await page.waitForFunction(() => navigator.mediaSession.playbackState === 'playing');
                }
                stage = 'return to shelf';
                await page.evaluate(() => window.dispatchEvent(new Event('pbs:shelf')));
                await page.waitForURL(shelf.href);
                await page.getByRole('link', { name: book.title, exact: true }).waitFor();
              }
            }
            stage = 'open reader';
            const net = await networkMetrics(page, api, book.id);
            net.clear();
            if (playingReturn || shelfReturn) {
              const trigger = playingReturn ? page.getByRole('button', { name: '回到正在朗读的位置', exact: true })
                : page.getByRole('link', { name: book.title, exact: true });
              await page.evaluate(() => { window.benchmarkReadiness.captureClick = true; });
              await trigger.click();
            } else if (scenario === 'reload') {
              await page.reload({ waitUntil: 'commit' });
            } else {
              await page.goto(readerUrl, { waitUntil: 'commit' });
            }
            await page.waitForURL(readerUrl);
            stage = 'wait for visible text';
            const timing = await readable(page, target, playingReturn);
            const network = net.summarize();
            await net.detach();
            if (shelfReturn && !network.file?.requests) {
              assert.equal(network.open?.completed, 1, 'reusing the in-memory file requires a fresh authorized open');
            } else if (!playingReturn) {
              assert.equal(network.file?.completed, 1, 'EPUB download must complete');
              assert.equal(network.file.declaredBodyBytes, epubBytes, 'EPUB size must match the fixture');
              assert.ok(network.file.bytesOnWire >= epubBytes, 'CDP must observe the uncompressed EPUB transfer');
            }
            stage = 'turn page';
            await canTurnPage(page);
            samples.push({ ...timing, network });
          } catch (error) {
            const detail = error instanceof assert.AssertionError ? error.message : error.name;
            throw new Error(`Benchmark failed for ${kind}/${scenario}/${apiDelayMs}ms at sample ${sample + 1} during ${stage} (${detail})`);
          } finally {
            await context.close();
          }
        }
        const metrics = Object.fromEntries(['readableMs', 'layoutMs', 'bufferToMountMs', 'webCryptoDigestMs']
          .map(key => [key, stats(samples.map(sample => sample[key]))]));
        const network = {};
        for (const key of new Set(samples.flatMap(sample => Object.keys(sample.network)))) {
          const entries = samples.map(sample => sample.network[key] ?? {});
          network[key] = Object.fromEntries(['requests', 'completed', 'cacheHits', 'bytesOnWire', 'declaredBodyBytes', 'firstResponseMs', 'transferMs', 'spanMs']
            .map(field => [field, stats(entries.map(entry => entry[field] ?? (field.endsWith('Ms') ? null : 0)))]));
          network[key].status = {};
          for (const entry of entries) {
            for (const [category, count] of Object.entries(entry.status ?? {})) {
              network[key].status[category] = (network[key].status[category] ?? 0) + count;
            }
          }
        }
        console.log(JSON.stringify({ fixture: kind, scenario, apiDelayMs, chapterCount: count, textBytes, epubBytes,
          samples: samples.length, ...metrics, network }));
      }
    }
  }
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  db.close();
  await rm(directory, { recursive: true, force: true });
}
