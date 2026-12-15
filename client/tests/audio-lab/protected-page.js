const audio = document.querySelector('audio');
const workerUrl = '/readest/protected-sw.js';
const blobLimit = 96 * 1024;
let grant;
let revision = 0;
let blobUrl;
let pending;
let wantsPlayback = false;
let recoveryUsed = false;
let lastAction;

function mediaUrl(sid) {
  return `/readest/protected-media/${sid}`;
}

function message(data, controller = navigator.serviceWorker.controller) {
  if (!controller) return Promise.resolve(409);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (result) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(503), 2500);
    channel.port1.onmessage = (event) => finish(event.data);
    controller.postMessage(data, [channel.port2]);
  });
}

function stopOutput() {
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = undefined;
}

async function select(next) {
  pending?.abort();
  stopOutput();
  wantsPlayback = false;
  recoveryUsed = false;
  grant = next;
  return message({ op: 'clear', revision: ++revision });
}

async function register() {
  const controller = navigator.serviceWorker.controller;
  const selected = grant;
  const hello = await message({ op: 'hello' }, controller);
  if (hello?.protocol !== 1 || !selected || selected !== grant ||
      controller !== navigator.serviceWorker.controller) return 409;
  const result = await message({ op: 'register', revision: ++revision, grant: selected }, controller);
  return controller === navigator.serviceWorker.controller && selected === grant ? result : 409;
}

function authorized(selected, endpoint, signal) {
  return fetch(`${selected.origin}/api/protected/${selected.sid}/${endpoint}`, {
    headers: {
      Authorization: `Bearer ${selected.token}`,
      'X-Lab-Generation': selected.generation,
    },
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
  });
}

async function checkWav(blob) {
  const header = await blob.slice(0, 44).arrayBuffer();
  if (header.byteLength !== 44) return false;
  const view = new DataView(header);
  return view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57415645 &&
    view.getUint32(12) === 0x666d7420 && view.getUint32(16, true) === 16 &&
    view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 &&
    view.getUint32(24, true) === 16000 && view.getUint32(28, true) === 32000 &&
    view.getUint16(32, true) === 2 && view.getUint16(34, true) === 16 &&
    view.getUint32(36) === 0x64617461 && view.getUint32(40, true) === blob.size - 44 &&
    view.getUint32(4, true) === blob.size - 8 && blob.size % 2 === 0;
}

async function startBlob() {
  const selected = grant;
  const position = blobUrl ? audio.currentTime : 0;
  pending?.abort();
  stopOutput();
  wantsPlayback = false;
  if (!selected) return 401;
  const operation = new AbortController();
  pending = operation;
  try {
    const status = await authorized(selected, 'status', operation.signal);
    if (!status.ok) return status.status;
    const { size } = await status.json();
    if (!Number.isSafeInteger(size) || size <= 44 || size > blobLimit) return 413;
    const response = await authorized(selected, 'audio', operation.signal);
    if (response.status !== 200) return response.status;
    if (response.headers.get('Content-Length') !== String(size) ||
        response.headers.get('Content-Type') !== 'audio/wav') return 422;
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > size) {
        await reader.cancel();
        return 413;
      }
      chunks.push(value);
    }
    if (length !== size) return 422;
    const blob = new Blob(chunks, { type: 'audio/wav' });
    if (!await checkWav(blob)) return 422;
    if (operation.signal.aborted || selected !== grant) return 409;
    blobUrl = URL.createObjectURL(blob);
    audio.src = blobUrl;
    audio.currentTime = position;
    wantsPlayback = true;
    await audio.play();
    return 200;
  } catch {
    if (operation.signal.aborted) return 409;
    stopOutput();
    wantsPlayback = false;
    return 503;
  } finally {
    if (pending === operation) pending = undefined;
  }
}

async function startWorker() {
  if (!grant || !navigator.serviceWorker.controller) return 409;
  pending?.abort();
  stopOutput();
  const operation = new AbortController();
  pending = operation;
  wantsPlayback = true;
  audio.src = mediaUrl(grant.sid);
  try {
    await audio.play();
    return operation.signal.aborted ? 409 : 200;
  } catch {
    if (operation.signal.aborted) return 409;
    wantsPlayback = false;
    return 503;
  } finally {
    if (pending === operation) pending = undefined;
  }
}

async function recover(start, expected) {
  const selected = grant;
  if (!selected || recoveryUsed) return 409;
  recoveryUsed = true;
  const position = audio.currentTime;
  const resume = wantsPlayback;
  const operation = new AbortController();
  pending?.abort();
  pending = operation;
  stopOutput();
  try {
    const status = await authorized(selected, 'status', operation.signal);
    if (!status.ok) return status.status;
    const result = await register();
    if (result !== 200) return result;
    const end = start + expected.length - 1;
    const { size } = await status.json();
    const response = await fetch(mediaUrl(selected.sid), {
      signal: operation.signal, cache: 'no-store',
      headers: { Range: `bytes=${start}-${end}` },
    });
    if (response.status !== 206 || response.headers.get('Content-Range') !==
        `bytes ${start}-${end}/${size}`) return 422;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== expected.length || bytes.some((value, i) => value !== expected[i])) return 422;
    if (operation.signal.aborted || selected !== grant) return 409;
    audio.src = mediaUrl(selected.sid);
    audio.currentTime = position;
    if (resume) await audio.play();
    return 200;
  } catch {
    return operation.signal.aborted ? 409 : 503;
  } finally {
    if (pending === operation) pending = undefined;
  }
}

audio.addEventListener('ended', () => {
  if (!audio.ended) return;
  wantsPlayback = false;
  if (blobUrl) stopOutput();
});
for (const [name, action] of [['blob', startBlob], ['worker', startWorker]]) {
  document.getElementById(name).addEventListener('click', () => { lastAction = action(); });
}

window.lab = {
  mediaUrl, message, select, register, recover,
  install: () => navigator.serviceWorker.register(workerUrl, { scope: '/readest/', updateViaCache: 'none' }),
  status: async () => (await authorized(grant, 'status')).status,
  pause: () => { wantsPlayback = false; audio.pause(); },
  action: () => lastAction,
  snapshot: () => ({
    src: audio.getAttribute('src'), time: audio.currentTime, duration: audio.duration,
    paused: audio.paused, ended: audio.ended, controller: !!navigator.serviceWorker.controller,
  }),
};
