// Local-only playback experiment. Node 24, FFmpeg, system Chrome and optionally macOS WebKit.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { launchBrowser } from '../e2e/_launch.mjs';
import { buildSineWav } from '../../../server/src/tts/wav.ts';
import { indexWav, virtualWav } from '../../../server/src/tts/virtual-wav.ts';

const clips = Array.from({ length: 24 }, (_, i) => buildSineWav({
  sampleRate: 24000, durationMs: 500, frequencyHz: 300 + 20 * i, amplitude: 0.01,
}));
const parts = clips.map(indexWav);
const wav = virtualWav(parts);
const probe = await readFile(new URL('probe.js', import.meta.url));
const swift = fileURLToPath(new URL('webkit.swift', import.meta.url));
const execute = promisify(execFile);

// Support Safari's initial two-byte probe as well as open-ended and suffix reads.
function sendWav(req, res) {
  const size = wav.byteLength;
  const range = req.headers.range;
  let start = 0, end = size;
  res.setHeader('Accept-Ranges', 'bytes');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(size, Number(match[2]) + 1);
    } else start = Math.max(0, size - Number(match?.[2] || 0));
    if (start >= end) return res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    res.setHeader('Content-Range', `bytes ${start}-${end - 1}/${size}`);
  }
  res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Content-Length': end - start });
  if (req.method !== 'HEAD') {
    for (const slice of wav.slices(start, end)) {
      res.write(Buffer.isBuffer(slice) ? slice : clips[slice.index].subarray(slice.start, slice.end));
    }
  }
  res.end();
}

// Keep the initial lead configurable for the debugger interruption experiment.
const lead = Number(process.env.PBS_AUDIO_LEAD ?? 4);
assert.ok(Number.isInteger(lead) && lead >= 4 && lead <= 10);
function encode(kind, dir, state, signal) {
  const args = kind === 'mp3'
    ? ['-c:a', 'libmp3lame', '-b:a', '64k', '-flush_packets', '1', '-f', 'mp3', 'pipe:1']
    : ['-c:a', 'aac', '-b:a', '64k', '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'event',
      '-hls_flags', 'temp_file', '-hls_segment_filename', 'seg%d.ts', 'index.m3u8'];
  const child = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-probesize', '32', '-analyzeduration', '0',
    '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0', ...args], { cwd: dir, timeout: 16000 });
  const stop = () => child.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  child.stderr.pipe(process.stderr, { end: false });
  child.stdin.on('error', () => {}); // A failed encoder reports via close/error below.
  child.stdout.on('data', (data) => {
    state.chunks.push(data);
    for (const res of state.listeners) res.write(data);
  });
  const done = once(child, 'close').then(([code]) => {
    if (code !== 0) throw new Error(`FFmpeg exited ${code}`);
  }).finally(() => {
    signal.removeEventListener('abort', stop);
    state.ended = true;
    for (const res of state.listeners) res.end();
  });
  const feed = async () => {
    for (const [i, part] of parts.entries()) {
      if (i >= 2 * (kind === 'event' ? lead : 4)) await delay(420, undefined, { signal });
      if (child.stdin.destroyed) break;
      state.sent++;
      child.stdin.write(clips[i].subarray(part.offset, part.offset + part.length));
    }
    child.stdin.end();
  };
  return Promise.all([feed(), done]);
}

async function run(engine) {
  const dir = await mkdtemp(join(tmpdir(), 'pbs-audio-lab-'));
  const controller = new AbortController();
  const stats = { playlists: [], segments: new Set() };
  const jobs = new Map();
  function getStream(kind) {
    if (!jobs.has(kind)) {
      const state = { sent: 0, ended: false, chunks: [], listeners: new Set() };
      jobs.set(kind, state);
      state.done = encode(kind, dir, state, controller.signal).catch((e) => { state.error = e; });
    }
    return jobs.get(kind);
  }
  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (process.env.PBS_READER_DEBUG) console.log(engine, req.method, path, req.headers.range ?? '');
    if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html' })
      .end('<!doctype html><body><script type="module" src="/probe.js"></script>');
    if (path === '/probe.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(probe);
    const file = path.slice(1 + engine.length + 1);
    if (!path.startsWith(`/${engine}/`)) return res.writeHead(404).end();
    if (file === 'book.wav') return sendWav(req, res);
    if (file.endsWith('/started')) {
      const state = jobs.get(file.split('/')[0]);
      if (state) state.sentAtStart = state.sent;
      return res.writeHead(204).end();
    }
    if (file === 'radio.mp3') {
      const state = getStream('mp3');
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'none' });
      if (req.method === 'HEAD') return res.end();
      for (const data of state.chunks) res.write(data);
      if (state.ended) return res.end();
      state.listeners.add(res);
      res.on('close', () => state.listeners.delete(res));
      return;
    }
    if (file === 'index.m3u8' || /^seg\d+\.ts$/.test(file)) {
      const state = getStream('event');
      const playlist = file === 'index.m3u8';
      let data;
      for (let i = 0; i < 120; i++) {
        if (state.error) throw state.error;
        try { data = await readFile(join(dir, file)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (!playlist || (data?.toString().match(/#EXTINF/g)?.length ?? 0) >= 3) break;
        await delay(25);
      }
      assert.ok(data);
      if (playlist) {
        data = Buffer.from(data.toString().replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'));
        stats.playlists.push({ count: data.toString().match(/#EXTINF/g).length, final: data.includes('#EXT-X-ENDLIST') });
      } else stats.segments.add(file);
      return res.writeHead(200, { 'Content-Type': playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Content-Length': data.length }).end(data);
    }
    res.writeHead(404).end();
  }
  const server = createServer((req, res) => serve(req, res).catch((e) => {
    console.error(e);
    res.destroy();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/?engine=${engine}`;
  let browser;
  try {
    // Read across a sentence boundary, without involving browser cache or read-ahead.
    const wavURL = `${base}/${engine}/book.wav`;
    const read = (range) => fetch(wavURL, { headers: { range }, signal: AbortSignal.timeout(3000) });
    const split = 44 + parts[0].length;
    const response = await read(`bytes=${split - 3}-${split + 4}`);
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([clips[0].subarray(-3), clips[1].subarray(44, 49)]));
    assert.equal((await read(`bytes=${wav.byteLength}-`)).status, 416);
    let result;
    if (engine === 'webkit') {
      const { stdout } = await execute('swift', [swift, url], { timeout: 68000, killSignal: 'SIGKILL' });
      result = JSON.parse(stdout);
    } else {
      browser = await launchBrowser();
      const page = await browser.newPage();
      const stress = process.env.PBS_AUDIO_PAUSE_JS === '1';
      await page.goto(stress ? url + '&pauseWav' : url);
      await page.mouse.click(10, 10);
      // Stop page JS while the server is still publishing. This isolates dependency on
      // per-sentence JS callbacks from OS-level audio focus and device suspension.
      async function pauseScript(kind) {
        const session = await page.context().newCDPSession(page);
        await session.send('Debugger.enable');
        const paused = once(session, 'Debugger.paused', { signal: AbortSignal.timeout(3000) });
        const pausedClock = page.evaluate(async () => {
          const audio = document.querySelector('audio');
          const before = audio.currentTime;
          debugger;
          // currentTime can be stable within a single JS turn.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return audio.currentTime - before;
        });
        await paused;
        const count = stats.segments.size;
        await delay(3000);
        if (kind === 'event') stats.segmentsWhilePaused = stats.segments.size - count;
        await session.send('Debugger.resume');
        stats[kind + 'ClockAdvance'] = await pausedClock;
        await session.detach();
      }
      if (stress) {
        await page.waitForFunction(() => window.wavPlaying, null, { timeout: 10000 });
        await pauseScript('wav');
        await page.evaluate(() => { window.wavProbeDone = true; });
        await page.waitForFunction(() => window.eventPlaying || window.labResult, null, { timeout: 58000 });
        if (await page.evaluate(() => window.eventPlaying)) await pauseScript('event');
      }
      result = await (await page.waitForFunction(() => window.labResult, null, { timeout: 58000 })).jsonValue();
    }
    for (const [kind, state] of jobs) {
      await state.done;
      if (state.error) throw state.error;
      result[kind].sentAtStart = state.sentAtStart;
    }
    // Validate the stream separately from the browser clock, including the final clip.
    const decoded = spawnSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', 'pipe:1'], {
      input: Buffer.concat(jobs.get('mp3').chunks), timeout: 5000,
    });
    assert.equal(decoded.status, 0, decoded.stderr?.toString());
    result.mp3.decodedSeconds = decoded.stdout.length / 48000;
    assert.ok(Math.abs(result.mp3.decodedSeconds - 12) < 0.1);
    for (let i = 0; i < clips.length; i++) {
      // Count positive crossings in the middle 250 ms, away from codec delay and clip edges.
      let crossings = 0;
      for (let j = i * 12000 + 3000; j < i * 12000 + 9000; j++) {
        if (decoded.stdout.readInt16LE(j * 2) < 0 && decoded.stdout.readInt16LE(j * 2 + 2) >= 0) crossings++;
      }
      assert.ok(Math.abs(crossings * 4 - (300 + 20 * i)) <= 4, 'unexpected MP3 clip ' + i);
    }
    console.log(engine, JSON.stringify({ ...result, ...stats, segments: [...stats.segments] }));
    for (const [kind, r] of Object.entries(result)) {
      if (kind === 'event' && r.unsupported && engine !== 'webkit') continue;
      assert.ok(r.firstTime < 1, engine + ' skipped the opening on ' + kind);
      assert.ok(!r.error && !r.rejection && r.resumed, `${engine} ${kind} playback failed`);
      assert.ok(r.loads === 1 && r.backwards === 0 && r.pauseDrift < 0.08, `${kind} clock`);
      if (kind === 'mp3' && Math.abs(r.end - 12) >= 0.3) {
        // Raw MP3 is a diagnostic control. A drifting clock rules it out for sentence tracking.
        assert.ok(Math.abs(r.end - 12) < 0.75, 'MP3 did not play through');
        console.warn(engine, 'MP3 unsuitable for sentence tracking, end clock error (s)', r.end - 12);
      } else assert.ok(Math.abs(r.end - 12) < 0.3, `${kind} end ${r.end}`);
      if (kind === 'wav') assert.ok(Math.abs(r.seek - 10) < 0.2 && Number(r.duration) === 12);
      else assert.ok(r.sentAtStart < clips.length, `${kind} waited for the last clip`);
    }
    if (jobs.has('event')) {
      assert.ok(!stats.playlists[0].final && stats.playlists.at(-1).final);
      assert.equal(stats.segments.size, stats.playlists.at(-1).count, 'HLS dropped a segment');
    }
  } finally {
    controller.abort();
    server.closeAllConnections();
    server.close();
    await browser?.close();
    await Promise.all([...jobs.values()].map((state) => state.done));
    await rm(dir, { recursive: true, force: true });
  }
}

const engines = process.argv.slice(2);
if (!engines.length) engines.push('chrome', ...(process.platform === 'darwin' ? ['webkit'] : []));
assert.ok(engines.every((engine) => ['chrome', 'webkit'].includes(engine)));
const reports = await Promise.allSettled(engines.map(run));
for (const report of reports) if (report.status === 'rejected') {
  console.error(report.reason);
  process.exitCode = 1;
}
