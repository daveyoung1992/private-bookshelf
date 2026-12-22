import type { Request } from './apiRequest';
import { ApiError } from './apiTransport';
import type { ReaderPlugin } from './readerPlugin';

type Options = { signal?: AbortSignal; body?: unknown };
type OnEvent = (event: unknown) => void | false;

// The panel only receives these methods. Operations use the manifest's exact 'METHOD resource' form.
export type PluginApi = {
  json<T = unknown>(operation: string, options?: Options): Promise<T>;
  stream(operation: string, onEvent: OnEvent, options?: Options): Promise<void>;
};

const policy = { cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' } as const;

async function readEvents(response: Response, signal: AbortSignal, onEvent: OnEvent) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/x-ndjson' || !response.body) throw new Error('Invalid plugin stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  let pending = '';
  try {
    signal.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      const lines = (pending + decoder.decode(value, { stream: !done })).split('\n');
      pending = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (line.trim() && onEvent(JSON.parse(line)) === false) return;
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export function createReaderPluginsApi(request: Request, bookId: string, currentLogin: () => string | undefined) {
  const login = currentLogin();
  function check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!login || currentLogin() !== login) throw new ApiError(401, '请重新登录');
  }

  return {
    async list(signal: AbortSignal) {
      check(signal);
      const { plugins } = await request<{ plugins: string[] }>('/api/plugins', { ...policy, signal });
      check(signal);
      return Array.isArray(plugins) ? plugins : [];
    },
    bind({ id, routes }: Pick<ReaderPlugin, 'id' | 'routes'>, lifetime: AbortSignal): PluginApi {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(id) || !bookId || bookId === '.' || bookId === '..') {
        throw new Error('Invalid plugin context');
      }
      const base = `/api/plugins/${id}/books/${encodeURIComponent(bookId)}/`;
      const allowed = new Set(routes);
      async function send<T>(operation: string, options: Options = {}, onEvent?: OnEvent): Promise<T> {
        const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
        check(signal);
        const match = /^(GET|POST) ([a-z][a-z0-9-]{0,63})$/.exec(operation);
        if (!match || !allowed.has(operation) || (match[1] === 'GET' && options.body !== undefined)) {
          throw new Error('Invalid plugin operation');
        }
        const result = await request<T>(base + match[2], {
          ...policy, signal, method: match[1], body: JSON.stringify(options.body),
          headers: { Accept: onEvent ? 'application/x-ndjson' : 'application/json' },
        }, true, false, {}, async response => {
          if (!onEvent) return response.json();
          return readEvents(response, signal, event => {
            check(signal);
            return onEvent(event);
          });
        });
        check(signal);
        return result;
      }
      return {
        json: <T>(operation: string, options?: Options) => send<T>(operation, options),
        stream: (operation, onEvent, options) => send<void>(operation, options, onEvent),
      };
    },
  };
}

export type ReaderPluginsApi = ReturnType<typeof createReaderPluginsApi>;
