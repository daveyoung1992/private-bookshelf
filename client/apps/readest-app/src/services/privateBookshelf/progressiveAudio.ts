// A local object-like URL is useful only to the document that registered it. Bearer credentials
// travel over a MessagePort and the authenticated API connection, never in the URL.
export type ProgressiveAudio = {
  url: string;
  release: () => void;
  fallback: (signal: AbortSignal) => Promise<Blob>;
};

const workerPath = '/readest/reader-audio-sw.js';
const scope = '/readest/';
let registration: Promise<ServiceWorkerRegistration> | undefined;

async function bindWorker(signal: AbortSignal) {
  const workers = navigator.serviceWorker;
  const url = new URL(workerPath, location.origin).href;
  const controlled = () => workers.controller?.scriptURL === url && workers.controller.state === 'activated';
  registration ??= workers.register(workerPath, { scope, updateViaCache: 'none' }).catch(error => {
    registration = undefined;
    throw error;
  });
  await registration;
  while (!controlled()) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, 30);
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  return workers.controller!;
}

export async function openProgressiveAudio(sid: string, size: number, signal: AbortSignal,
  getAccess: (refresh: boolean) => Promise<string | undefined>, fallback: ProgressiveAudio['fallback']): Promise<ProgressiveAudio | null> {
  if (!globalThis.isSecureContext || !navigator.serviceWorker || !crypto.randomUUID ||
      !/^\/readest(?:\/(?:reader(?:\.html|\/)?|(?:index|admin)\.html)?)?$/.test(location.pathname)) return null;
  const setup = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const key = crypto.randomUUID();
  const url = `/readest/reader-media/${key}.wav`;
  const workers = navigator.serviceWorker;
  const grant = async (refresh: boolean) => ({ channel: 'reader-wav', op: 'bind', key, sid, access: await getAccess(refresh) });
  let disposed = false;
  const rebind = (event: MessageEvent) => {
    if (event.source !== workers.controller || workers.controller?.scriptURL !== new URL(workerPath, location.origin).href ||
        event.data?.channel !== 'reader-wav' || event.data.op !== 'rebind' || event.data.key !== key || !event.ports[0]) return;
    const reply = event.ports[0];
    void grant(event.data.refresh === true).then(data => reply.postMessage(disposed ? null : data), () => reply.postMessage(null));
  };
  const release = () => {
    if (disposed) return;
    disposed = true;
    workers.removeEventListener('message', rebind);
    signal.removeEventListener('abort', release);
    workers.controller?.postMessage({ channel: 'reader-wav', op: 'release', key });
  };
  try {
    const worker = await bindWorker(setup);
    const message = await grant(false);
    setup.throwIfAborted();
    if (!message.access) return null;
    workers.addEventListener('message', rebind);
    signal.addEventListener('abort', release, { once: true });
    const { port1, port2 } = new MessageChannel();
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(setup.reason);
        setup.addEventListener('abort', abort, { once: true });
        port1.onmessage = event => {
          setup.removeEventListener('abort', abort);
          if (event.data === true) resolve();
          else reject(new Error('media registration rejected'));
        };
        worker.postMessage(message, [port2]);
      });
    } finally { port1.close(); }
    const probe = await fetch(url, { headers: { Range: 'bytes=0-1' }, signal: setup, cache: 'no-store', redirect: 'error' });
    if (probe.status !== 206 || probe.headers.get('Content-Range') !== `bytes 0-1/${size}` ||
        probe.headers.get('Content-Length') !== '2' || await probe.text() !== 'RI') {
      throw new Error('media range unavailable');
    }
    setup.throwIfAborted();
    return { url, release, fallback };
  } catch {
    release();
    signal.throwIfAborted();
    return null;
  }
}
