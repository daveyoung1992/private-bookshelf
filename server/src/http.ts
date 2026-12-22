import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendRequestError } from './routes/errors.ts';
import { bearerToken } from './auth.ts';
import { createPluginHost } from './plugins/host.ts';
import { LoginGuard } from './login-guard.ts';
import { ensureCommon } from './auth/common.ts';
import { ensureInvitations } from './auth/invitations.ts';
import { routeAuthentication } from './routes/authentication.ts';
import { routeAdminTasks } from './admin-tasks.ts';
import { routeAdminBookTasks } from './admin-book-tasks.ts';
import type { Ctx } from './routes/context.ts';
import { HttpError, json, readBody, decodePathSegment, PREVIEW_VOICE_LABEL_HEADER } from './routes/io.ts';
import { requireUser, authenticateRequest } from './routes/access.ts';
import { requireBook } from './routes/book-access.ts';
import {
  sendBookCover, routeBooks, routeBookDetails, routeBookFile, routeChapters, routeChapter,
} from './routes/books.ts';
import { routeReaderState } from './routes/reader-state.ts';
import { routeImport, routeAdminCover, routeCleanupProfiles } from './routes/admin-imports.ts';
import {
  routeAdminLibrary, routeAccessPreview, routeCreateBook, routeAdminBooks, routeChapterOperation,
  routeBookContent, routeBookRevision, routeDeleteBook, routeAdminBook,
} from './routes/admin-library.ts';
import { routeAdminUsers, routeCreateUser, routeUpdateUser, routeAudit } from './routes/admin-users.ts';
import { routeAiAdmin } from './routes/admin-ai.ts';
import { routeTtsAdmin } from './routes/admin-tts.ts';
import { routeProviderUsage, routeTtsUsage } from './routes/admin-usage.ts';
import { routeHealth, routeCapabilities, routeLogin, routeLogout, routeRefresh } from './routes/public.ts';
import { routeQualityReport, routeQualityBatch, routePlayback } from './routes/playback.ts';
import { routePrepareCast, routeCastStatus, routeCastActivity, routeBookCast } from './routes/book-cast.ts';
import { routeVoices, routeSpeechPlan, routeSpeak } from './routes/speech.ts';
import { routeBookCharacters } from './routes/characters.ts';

export { API_VERSION } from './routes/public.ts';
export { HttpError };

/**
 * Applies CORS only for explicitly allowed browser origins. Credentials are
 * never allowed: the client sends an Authorization header, not cookies.
 */
function applyCors(req: IncomingMessage, res: ServerResponse, allowed: string[]): void {
  const origin = req.headers.origin;
  if (!origin || !allowed.includes(origin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  const uploadPath = req.url?.split('?')[0];
  const allowHeaders = uploadPath === '/api/admin/imports' || uploadPath === '/api/admin/epub-imports'
    ? "Authorization, Content-Type, X-Upload-Filename" : "Authorization, Content-Type";
  res.setHeader("Access-Control-Allow-Headers", allowHeaders);
  const exposesPreviewVoice = uploadPath === '/api/admin/tts/preview' ||
    /^\/api\/admin\/tts\/books\/[^/]+\/cast\/preview$/.test(uploadPath ?? '');
  const exposed = 'X-PBS-Content-Version, X-PBS-File-SHA256, X-TTS-Provider, X-PBS-Audio-Rate, X-PBS-Audio-Source, X-PBS-Audio-Format, X-PBS-Delivery-Id, X-PBS-Expression, X-PBS-Expression-Reason, Retry-After';
  res.setHeader('Access-Control-Expose-Headers', exposesPreviewVoice ? `${exposed}, ${PREVIEW_VOICE_LABEL_HEADER}` : exposed);
  if (uploadPath?.startsWith('/api/playback-sessions/')) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, X-Playback-Revision, Retry-After');
  } else if (uploadPath?.startsWith('/api/admin/tts/books/') && uploadPath.includes('/clips/')) {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  } else if (uploadPath?.includes('/listening-processes/')) {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, If-Match');
  } else if (uploadPath?.endsWith('/book-cast/available-audio')) {
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-PBS-Cast-Range');
  }
  res.setHeader("Access-Control-Max-Age", "600");
}

export function createHandler(ctxBase: Omit<Ctx, "req" | "res" | "url" | "user" | "body" | "loginGuard">) {
  ensureCommon(ctxBase.db);
  ensureInvitations(ctxBase.db);
  const loginGuard = new LoginGuard();
  const plugins = createPluginHost(ctxBase.db, ctxBase.config.plugins);
  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCors(req, res, ctxBase.config.corsOrigins);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      // Logout only revokes a login family. Normal authentication would
      // delete an expired access row before that family could be identified.
      const isLogout = req.method === "POST" && url.pathname === "/api/auth/logout";
      const user = isLogout ? null : ctxBase.sessions.authenticate(bearerToken(req.headers.authorization));
      const ctx: Ctx = { ...ctxBase, req, res, url, user, body: {}, loginGuard };
      const importPath = /^\/api\/admin\/imports(?:\/([^/]+)(?:\/(preview|confirm))?)?$/.exec(url.pathname);
      if (importPath) {
        await routeImport(ctx, 'txt', importPath[1], importPath[2]);
        return;
      }
      const epubPath = /^\/api\/admin\/epub-imports(?:\/([^/]+)(?:\/(cover|preview|confirm))?)?$/.exec(url.pathname);
      if (epubPath) {
        await routeImport(ctx, 'epub', epubPath[1], epubPath[2]);
        return;
      }
      const coverPath = /^\/api\/admin\/books\/([^/]+)\/cover$/.exec(url.pathname);
      if (coverPath) {
        await routeAdminCover(ctx, decodePathSegment(coverPath[1]!));
        return;
      }
      if (req.method === "POST" || req.method === "PUT") {
        ctx.body = await readBody(req);
        if (!isLogout) ctx.user = authenticateRequest(ctx);
      }
      if (url.pathname === '/api/plugins' || url.pathname.startsWith('/api/plugins/')) {
        requireUser(ctx);
        await plugins(ctx);
        return;
      }
      await route(ctx);
    } catch (error) {
      sendRequestError(req, res, error);
    }
  };
}

async function route(ctx: Ctx): Promise<void> {
  const path = ctx.url.pathname;
  const method = ctx.req.method ?? 'GET';

  // Playback has its own method, origin and session checks before the general session gate.
  const report = /^\/api\/admin\/playback-quality\/(overview|live|sessions|incidents)(?:\/([^/]+))?$/.exec(path);
  if (report) return routeQualityReport(ctx, method, report[1]!, report[2]);
  const batch = /^\/api\/books\/([^/]+)\/playback-quality\/batches$/.exec(path);
  if (batch) return routeQualityBatch(ctx, method, batch[1]!);
  const create = /^\/api\/books\/([^/]+)\/playback-sessions$/.exec(path);
  if (create) return routePlayback(ctx, method, { kind: 'create', bookId: create[1]! });
  const processPath = /^\/api\/books\/([^/]+)\/listening-processes\/([^/]+)$/.exec(path);
  if (processPath) return routePlayback(ctx, method, { kind: 'process', bookId: processPath[1]!, id: processPath[2]! });
  const media = /^\/api\/playback-sessions\/([^/]+)(?:\/(timeline|audio|next-audio|activity))?$/.exec(path);
  if (media) return routePlayback(ctx, method, { kind: 'media', id: media[1]!, resource: media[2] ?? '' });

  if (path === '/api/admin/tasks/books' && method === 'GET') return routeAdminBookTasks(ctx, json);
  if (path === '/api/admin/tasks' && method === 'GET') return routeAdminTasks(ctx, json);
  const usage = /^\/api\/admin\/usage\/(ai|tts)\/([^/]+)(?:\/(config|refresh))?$/.exec(path);
  if (usage) return routeProviderUsage(ctx, method, usage[1] === 'ai' ? 'ai' : 'tts', decodePathSegment(usage[2]!), usage[3]);
  if (path.startsWith('/api/admin/tts/')) return routeTtsAdmin(ctx, method, path.slice('/api/admin/tts/'.length));
  if (path.startsWith('/api/admin/ai/')) return routeAiAdmin(ctx, method, path.slice('/api/admin/ai/'.length));

  if (path === "/api/health" && method === "GET") return routeHealth(ctx);
  if (path === "/api/capabilities" && method === "GET") return routeCapabilities(ctx);
  if (path === "/api/auth/login" && method === "POST") return routeLogin(ctx);
  if (path === "/api/auth/logout" && method === "POST") return routeLogout(ctx);
  if (path === "/api/auth/refresh" && method === "POST") return routeRefresh(ctx);

  if (path.startsWith('/api/auth/') || path.startsWith('/api/account/') || path.startsWith('/api/admin/auth/') ||
      path === '/api/admin/invitations' || path.startsWith('/api/admin/invitations/')) return routeAuthentication(ctx);

  const user = requireUser(ctx);
  if (path === "/api/books" && method === "GET") return routeBooks(ctx, user);
  const bookMatch = /^\/api\/books\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (bookMatch) return routeBook(ctx, method, decodePathSegment(bookMatch[1]!), bookMatch[2] ?? '');

  if (path === "/api/voices" && method === "GET") return routeVoices(ctx);
  if ((path === '/api/tts/speak' || path === '/api/tts/stream') && method === 'POST') return routeSpeak(ctx, path === '/api/tts/stream');
  if (path === "/api/tts/usage" && method === "GET") return routeTtsUsage(ctx);

  const cleanupMatch = /^\/api\/admin\/cleanup-profiles(?:\/([^/]+))?$/.exec(path);
  if (cleanupMatch) {
    return routeCleanupProfiles(ctx, method, cleanupMatch[1] === undefined ? undefined : decodePathSegment(cleanupMatch[1]));
  }
  const libraryMatch = /^\/api\/admin\/(categories|book-groups)(?:\/([^/]+))?$/.exec(path);
  if (libraryMatch) return routeAdminLibrary(ctx, method, libraryMatch[1] === 'categories', libraryMatch[2]);
  if (path === "/api/admin/access-preview" && method === "POST") return routeAccessPreview(ctx);

  if (path === "/api/admin/books" && method === "POST") return routeCreateBook(ctx);
  if (path === "/api/admin/books" && method === "GET") return routeAdminBooks(ctx);
  const chapterOperation = /^\/api\/admin\/books\/([^/]+)\/(analysis-inventory|reprocess)$/.exec(path);
  if (chapterOperation) return routeChapterOperation(ctx, method, chapterOperation[1]!, chapterOperation[2]!);
  const bookContent = /^\/api\/admin\/books\/([^/]+)\/content(\/file)?$/.exec(path);
  if (bookContent && method === 'GET') return routeBookContent(ctx, bookContent[1]!, !!bookContent[2]);
  const txtRevision = /^\/api\/admin\/books\/([^/]+)\/txt-revision$/.exec(path);
  if (txtRevision && method === 'POST') return routeBookRevision(ctx, txtRevision[1]!, 'txt');
  const epubRevision = /^\/api\/admin\/books\/([^/]+)\/epub-revision$/.exec(path);
  if (epubRevision && method === 'POST') return routeBookRevision(ctx, epubRevision[1]!, 'epub');
  const deleteBookPath = /^\/api\/admin\/books\/([^/]+)\/delete-permanently$/.exec(path);
  if (deleteBookPath && method === 'POST') return routeDeleteBook(ctx, deleteBookPath[1]!);
  const adminBookMatch = /^\/api\/admin\/books\/([^/]+)$/.exec(path);
  if (adminBookMatch) return routeAdminBook(ctx, method, adminBookMatch[1]!);

  if (path === "/api/admin/users" && method === "GET") return routeAdminUsers(ctx);
  if (path === "/api/admin/users" && method === "POST") return routeCreateUser(ctx);
  const adminUserMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(path);
  if (adminUserMatch && method === "PUT") return routeUpdateUser(ctx, adminUserMatch[1]!);
  if (path === "/api/admin/audit" && method === "GET") return routeAudit(ctx);

  const meMatch = /^\/api\/me\/books\/([^/]+)\/(progress|reader-state|open|resume)$/.exec(path);
  if (meMatch) return routeReaderState(ctx, method, decodePathSegment(meMatch[1]!), meMatch[2]!);
  throw new HttpError(404, "not found");
}

async function routeBook(ctx: Ctx, method: string, bookId: string, tail: string): Promise<void> {
  const { user, book } = requireBook(ctx, bookId);
  if (method === "GET" && tail === "") return routeBookDetails(ctx, book);
  if (method === 'POST' && tail === 'speech-plan') return routeSpeechPlan(ctx, bookId, user, book);
  if ((method === 'GET' || method === 'POST') && tail === 'cast/prepare') return routePrepareCast(ctx, method, bookId, user);
  if (method === 'GET' && tail === 'book-cast') return routeCastStatus(ctx, bookId, user);
  if (method === 'POST' && tail === 'book-cast/activity') return routeCastActivity(ctx, bookId, user);
  if (method === 'POST' && (tail === 'book-cast/plan' || tail === 'book-cast/speak')) {
    return routeBookCast(ctx, bookId, user, tail === 'book-cast/speak' ? 'speak' : 'plan');
  }
  if (method === 'GET' && tail === 'book-cast/available-audio') return routeBookCast(ctx, bookId, user, 'available-audio');

  if (method === 'GET' && tail === 'file') return routeBookFile(ctx, bookId, user, book);
  if (method === "GET" && tail === "characters") return routeBookCharacters(ctx, bookId, book);
  if (method === "GET" && tail === "chapters") return routeChapters(ctx, bookId);
  const chapterMatch = /^chapters\/(\d+)$/.exec(tail);
  if (method === "GET" && chapterMatch) return routeChapter(ctx, bookId, book, Number(chapterMatch[1]));
  if (method === "GET" && tail === "cover") return sendBookCover(ctx, bookId);
  throw new HttpError(404, "not found");
}
