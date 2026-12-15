// Run in the actual HTML media pipeline. No timer advances the playhead.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const output = {};
const params = new URLSearchParams(location.search);
const root = `/${params.get('engine')}/`;

async function exercise(kind, file) {
  const player = new Audio();
  document.body.append(player);
  player.volume = 0.001;
  const result = output[kind] = { loads: 0, stalls: 0, backwards: 0 };
  if (kind === 'event' && !player.canPlayType('application/vnd.apple.mpegurl')) {
    result.unsupported = true;
    return;
  }
  let previous = 0;
  let started = false;
  const start = performance.now();
  player.onloadstart = () => result.loads++;
  let waiting;
  player.onwaiting = () => {
    if (started) {
      result.stalls++;
      waiting = performance.now();
    }
  };
  player.onplaying = () => {
    if (waiting) result.maxWaitMs = Math.max(result.maxWaitMs ?? 0, Math.round(performance.now() - waiting));
    waiting = undefined;
  };
  player.ontimeupdate = () => {
    if (player.currentTime < previous - 0.05) result.backwards++;
    previous = player.currentTime;
  };
  const until = async (predicate) => {
    while (!predicate()) {
      if (result.rejection) throw new Error(result.rejection);
      if (player.error) throw new Error(`media error ${player.error.code} ${player.error.message}`);
      if (performance.now() - start > 18000) throw new Error(`timeout at ${player.currentTime}`);
      await wait(40);
    }
  };
  try {
    player.src = root + file;
    const play = () => { player.play().catch((e) => { result.rejection = e.name; }); };
    play();
    await until(() => player.currentTime > 0.12 && !player.paused && player.readyState >= 2);
    started = true;
    result.firstMs = Math.round(performance.now() - start);
    result.firstTime = player.currentTime;
    result.initialDuration = String(player.duration);
    await fetch(root + kind + '/started');
    if (kind === 'wav' && params.has('pauseWav')) {
      window.wavPlaying = true;
      await until(() => window.wavProbeDone);
    }
    await until(() => player.currentTime > result.firstTime + 0.65);
    player.pause();
    const paused = player.currentTime;
    await wait(300);
    result.pauseDrift = Math.abs(player.currentTime - paused);
    if (kind === 'wav') {
      // Measure the seek while paused so WebKit's background timer delay cannot inflate it.
      player.currentTime = 10;
      await until(() => !player.seeking && player.currentTime > 9.9);
      result.seek = player.currentTime;
    }
    const resumeAt = player.currentTime;
    play();
    await until(() => player.currentTime > resumeAt + 0.4);
    result.resumed = true;
    if (kind === 'event') window.eventPlaying = true;
    await until(() => player.ended);
    result.end = player.currentTime;
    result.duration = String(player.duration);
  } catch (error) {
    result.error = error.message;
  } finally {
    player.pause();
    player.ontimeupdate = player.onplaying = player.onwaiting = player.onloadstart = null;
    player.removeAttribute('src');
    player.load();
    player.remove();
  }
}

if (params.get('engine') === 'chrome') await new Promise((resolve) => document.addEventListener('click', resolve, { once: true }));
await exercise('wav', 'book.wav');
await exercise('mp3', 'radio.mp3');
await exercise('event', 'index.m3u8');
window.labResult = output;
