import { once } from 'node:events';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiProviderError, AiRequestDeferred } from '../analysis/ai-provider.ts';
import { canStreamAi, streamAi } from '../analysis/ai-stream.ts';
import { requireCurrentUser } from '../routes/access.ts';
import { requireBook } from '../routes/book-access.ts';
import type { Ctx } from '../routes/context.ts';
import { decodePathSegment, HttpError, json, objectBody, responseSignal } from '../routes/io.ts';
import { discoverPlugins, pluginRoot, type PluginManifest } from './discovery.ts';
import { prepareStorage, scopedStorage } from './storage.ts';
import { bookText } from './text.ts';
import type { BookSdk, PluginModule } from './sdk.ts';

export const bundled = discoverPlugins();
const load = createRequire(import.meta.url);

function available(ctx: Ctx, manifest: PluginManifest) {
  return ctx.config.plugins?.includes(manifest.id) &&
    (!manifest.permissions.includes('ai.stream') || canStreamAi(ctx.aiSettings));
}

export function loadModule(manifest: PluginManifest, root: string): PluginModule {
  const module: PluginModule = manifest.routes.length
    ? load(join(root, manifest.id, 'server.ts')) : { default: {} };
  const routes = module.default;
  if (!routes || Object.keys(routes).length !== manifest.routes.length ||
      manifest.routes.some(key => !Object.hasOwn(routes, key) || typeof routes[key] !== 'function')) {
    throw new Error(`Plugin routes disagree with manifest: ${manifest.id}`);
  }
  return module;
}

export function createPluginHost(db: DatabaseSync, enabledIds: readonly string[] = [], root = pluginRoot) {
  const active = new Set<string>();
  const installed = new Map<string, { manifest: PluginManifest; module: PluginModule }>();
  for (const manifest of root === pluginRoot ? bundled : discoverPlugins(root)) {
    if (!enabledIds.includes(manifest.id)) continue;
    const module = loadModule(manifest, root);
    if (manifest.permissions.includes('storage')) prepareStorage(db, manifest.id, module.legacyRecords);
    installed.set(manifest.id, { manifest, module });
  }

  return async (ctx: Ctx): Promise<void> => {
    const { req, res, url: { pathname } } = ctx;
    if (pathname === '/api/plugins' && req.method === 'GET') {
      const plugins = [...installed.values()].filter(p => available(ctx, p.manifest)).map(p => p.manifest.id);
      return json(res, 200, { plugins });
    }
    const match = /^\/api\/plugins\/([a-z0-9-]+)\/books\/([^/]+)\/([a-z0-9-]+)$/.exec(pathname);
    if (!match) throw new HttpError(404, 'not found');
    const plugin = installed.get(match[1]!);
    const operation = `${req.method} ${match[3]}`;
    if (!plugin || !plugin.manifest.routes.includes(operation) || !available(ctx, plugin.manifest)) {
      throw new HttpError(404, 'not found');
    }
    const { manifest, module } = plugin;
    const bookId = decodePathSegment(match[2]!);
    const { user, book } = requireBook(ctx, bookId);
    const writing = req.method === 'POST';
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, responseSignal(res), AbortSignal.timeout(120_000)]);
    const check = () => {
      signal.throwIfAborted();
      ctx.user = requireCurrentUser(ctx, user);
      requireBook(ctx, bookId);
      if (!available(ctx, manifest)) throw new HttpError(404, 'not found');
    };
    const store = manifest.permissions.includes('storage')
      ? scopedStorage(db, [manifest.id, user.id, book.id], check, writing) : undefined;
    const sdk: BookSdk = {
      title: book.title, signal,
      ...(store && { storage: store.api }),
      ...(manifest.permissions.includes('book.text') && { text: () => bookText(db, bookId, signal, check) }),
      ...(writing && manifest.permissions.includes('ai.stream') && {
        ai: async (messages, onDelta) => {
          check();
          await streamAi(db, ctx.aiSettings, messages, signal, async text => {
            check();
            await onDelta(text);
          }, { pluginId: manifest.id, operation }, check);
        },
      }),
      async emit(event) {
        check();
        const line = JSON.stringify(event) + '\n';
        if (!res.headersSent) res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
        });
        if (!res.write(line)) await once(res, 'drain', { signal });
      },
    };
    if (writing) {
      if (active.has(user.id)) throw new HttpError(409, 'request in progress');
      if (active.size >= 8) throw new HttpError(429, 'too many requests');
      active.add(user.id);
    }
    try {
      const result = await module.default[operation]!(Object.freeze(sdk), objectBody(ctx));
      check();
      // Serialize first so a malformed return value cannot commit a partial write.
      const payload = JSON.stringify(result);
      if (!payload) throw new TypeError('Missing plugin response');
      store?.commit();
      if (res.headersSent) res.end(payload + '\n');
      else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' });
        res.end(payload);
      }
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.end('{"error":"stream_interrupted"}\n');
        return;
      }
      if (error instanceof HttpError) throw error;
      if (error instanceof AiRequestDeferred || (error instanceof AiProviderError &&
          (error.code === 'quota' || error.code === 'rate_limit'))) throw new HttpError(429, 'model busy');
      throw new HttpError(503, 'plugin unavailable');
    } finally {
      lifetime.abort();
      if (writing) active.delete(user.id);
    }
  };
}
