import { withImmediateTransaction, withReadTransaction } from '../db.ts';
import { DEFAULT_FORMAT } from '../tts/formats.ts';
import { AudioJobError } from '../tts/audio-jobs.ts';
import { listTtsAttemptUsage } from '../tts/usage.ts';
import { recordAudit } from '../audit.ts';
import { atomic } from '../tts/reading-plan-store.ts';
import { VoiceTagError } from '../analysis/voice-tag-catalog.ts';
import { tagBindings, TagBindingError } from '../tts/admin-voice-tags.ts';
import { withAudioStorageTitles } from '../tts/storage-titles.ts';
import { previewAdminTtsImpact } from '../tts/admin-impact.ts';
import type { Ctx } from './context.ts';
import { HttpError, json, objectBody, decodePathSegment, replyAudio, responseSignal } from './io.ts';
import { requireAdmin, assertCurrentAdmin } from './access.ts';
import { routeAdminTtsBook } from './admin-tts-books.ts';

const TTS_PREVIEW = '这是私有书架的语音试听。';

export async function routeTtsAdmin(ctx: Ctx, method: string, path: string) {
  const admin = requireAdmin(ctx);
  const { db, res, ttsSettings, ttsRouter } = ctx;
  const parts = path.split('/').map((part) => decodePathSegment(part));
  const [section, id, action] = parts;
  if (section === 'impact' && parts.length === 1 && method === 'POST') {
    json(res, 200, previewAdminTtsImpact(ctx, objectBody(ctx)));
    return;
  }
  const audit = (operation: string, target?: string) => recordAudit(db, {
    actor_id: admin.id, actor_username: admin.username, action: `admin.tts.${operation}`, target, outcome: 'success',
  });
  if (section === 'tags') {
    res.setHeader('Cache-Control','no-store');
    const catalog = ctx.bookCast.tags.catalog;
    try {
      if (parts.length === 1 && method === 'GET') {
        const target = Object.fromEntries(ctx.url.searchParams);
        json(res, 200, withReadTransaction(db, () => tagBindings(ctx.bookCast, ttsSettings, target)));
        return;
      }
      if (parts.length === 1 && method === 'POST') {
        const body = objectBody(ctx);
        if (typeof body.name !== 'string' || Object.keys(body).length !== 1) throw new TagBindingError();
        const tag = await catalog.create(body.name, ctx.aiSettings, responseSignal(res));
        audit('tag.resolve', tag.id);
        assertCurrentAdmin(ctx, admin);
        json(res, 200, tag);
        return;
      }
      if (parts.length === 1 && method === 'PUT') {
        const body = objectBody(ctx);
        if (typeof body.id !== 'string' || typeof body.required !== 'boolean' || Object.keys(body).length !== 2) throw new TagBindingError();
        const tag = catalog.setRequired(body.id, body.required);
        audit('tag.required', tag.id);
        json(res, 200, tag);
        return;
      }
      if (parts.length === 2 && id === 'bindings' && method === 'PUT') {
        const body = objectBody(ctx);
        json(res, 200, withImmediateTransaction(db, () => {
          const result = tagBindings(ctx.bookCast, ttsSettings, body.target, body);
          audit('tag.bindings');
          return result;
        }));
        return;
      }
    } catch (error) {
      if (error instanceof TagBindingError || error instanceof VoiceTagError) throw new HttpError(error.status, 'invalid or stale voice tag');
      throw error;
    }
    throw new HttpError(404, 'not found');
  }

  if (section === 'books') return routeAdminTtsBook(ctx, admin, method, parts, audit);

  if (section === 'accounts' && !id && method === 'GET') {
    json(res, 200, { managed: ttsSettings.managed, accounts: ttsSettings.accounts() });
    return;
  }
  if (section === 'accounts' && !id && parts.length === 1 && method === 'POST') {
    const config = ttsSettings.createAccount(objectBody(ctx));
    audit('account.create', config.id);
    json(res, 201, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'config' && parts.length === 3 && (method === 'GET' || method === 'PUT')) {
    const config = method === 'GET' ? ttsSettings.accountConfig(id) : ttsSettings.saveAccountConfig(id, objectBody(ctx));
    if (method === 'PUT') audit('account.config', id);
    json(res, 200, { config });
    return;
  }
  if (section === 'accounts' && id && action === 'voices' && parts.length === 3 && method === 'POST') {
    const voice = ttsSettings.createVoice(id, objectBody(ctx));
    audit('voice.create', voice.id);
    json(res, 201, { voice });
    return;
  }
  if (section === 'accounts' && id && action === 'voices' && parts.length === 5 && parts[3] && parts[4] === 'config' && method === 'PUT') {
    const voice = ttsSettings.saveVoiceConfig(id, parts[3], objectBody(ctx));
    audit('voice.config', voice.id);
    json(res, 200, { voice });
    return;
  }
  if (section === 'groups' && !id && method === 'GET') {
    json(res, 200, { groups: ttsSettings.managed ? ttsSettings.listGroups() : [] });
    return;
  }
  if (section === 'usage' && !id && method === 'GET') {
    const usage = ttsRouter?.listUsage(ctx.url.searchParams) ?? { accounts: [], ...listTtsAttemptUsage(db, ctx.url.searchParams) };
    json(res, 200, { ...usage, accounts: usage.accounts.map((account) => ({
      ...account, official: ctx.providerUsage.snapshot('tts', account.account_id),
    })) });
    return;
  }
  if (section === 'inventory') {
    const list = () => {
      const titles = db.prepare('SELECT ordinal,title FROM chapters WHERE book_id=? AND ordinal IN (SELECT value FROM json_each(?))');
      return ctx.inventory.list().map(row => {
        const ordinals = [...row.positions, row.continuous_end, row.next_ordinal].filter(n => n != null);
        const chapter_titles = Object.fromEntries(titles.all(row.book_id, JSON.stringify(ordinals))
          .map(({ordinal, title}) => [String(ordinal), String(title)]));
        return { ...row, chapter_titles };
      });
    };
    res.setHeader('Cache-Control', 'no-store');
    if (parts.length === 1 && method === 'GET') {
      json(res, 200, { inventory: list() });
      return;
    }
    if (parts.length === 3 && id && method === 'POST' && (action === 'pause' || action === 'resume')) {
      if (!ctx.inventory.list().some(row => row.book_id === id)) throw new HttpError(404, 'inventory not found');
      atomic(db, () => {
        ctx.audioJobs.setInventoryPaused(id, action === 'pause');
        audit(`inventory.${action}`, id);
      });
      json(res, 200, { inventory: list() });
      return;
    }
    throw new HttpError(404, 'not found');
  }
  if (section === 'audio-jobs' && !id && method === 'GET') {
    json(res, 200, { jobs: ctx.audioJobs.list({ book_id: ctx.url.searchParams.get('book_id') ?? undefined }) });
    return;
  }
  if (section === 'audio-jobs' && !id && method === 'POST') {
    const body = objectBody(ctx);
    if ((body.selection as { kind?: unknown } | undefined)?.kind !== 'range') throw new AudioJobError('invalid_selection', 400);
    const job = ctx.audioJobs.create(admin, body);
    audit('audio_job.create', job.id);
    json(res, 202, { job });
    return;
  }
  if (section === 'audio-jobs' && id && parts.length === 2 && method === 'GET') {
    const job = ctx.audioJobs.get(id);
    if (!job) throw new AudioJobError('audio_job_not_found', 404);
    json(res, 200, { job });
    return;
  }
  if (section === 'audio-jobs' && id && action === 'action' && parts.length === 3 && method === 'POST') {
    const requested = objectBody(ctx).action;
    if (requested !== 'pause' && requested !== 'resume' && requested !== 'cancel' && requested !== 'retry') {
      throw new AudioJobError('invalid_audio_job_action', 400);
    }
    const job = ctx.audioJobs.action(id, requested);
    audit(`audio_job.${requested}`, id);
    json(res, 200, { job });
    return;
  }
  if (section === 'audio-storage') {
    res.setHeader('Cache-Control', 'no-store');
    if (parts.length === 1 && method === 'GET') {
      const manual = ctx.url.searchParams.get('mode') === 'selection';
      json(res, 200, withAudioStorageTitles(db, ctx.sharedAudio.storageReport(manual)));
      return;
    }
    if (parts.length === 2 && id === 'policy' && method === 'PUT') {
      const report = ctx.sharedAudio.saveStorageWatermarks(objectBody(ctx));
      if (!report) throw new HttpError(400, 'invalid_audio_watermarks');
      audit('audio_storage.policy');
      json(res, 200, withAudioStorageTitles(db, report));
      return;
    }
    if (parts.length === 3 && id === 'cleanup' && action === 'preview' && method === 'POST') {
      const preview = ctx.sharedAudio.previewSelectedCleanup(admin.id, objectBody(ctx));
      if (preview === undefined) throw new HttpError(400, 'invalid_audio_recordings');
      if (!preview) throw new HttpError(409, 'audio_recordings_changed');
      json(res, 200, preview);
      return;
    }
    if (parts.length === 2 && id === 'cleanup' && method === 'POST') {
      const body = objectBody(ctx);
      const keys = Object.keys(body);
      if (keys.length && (keys.length !== 1 || typeof body.preview_id !== 'string' || body.preview_id.length !== 36)) {
        throw new HttpError(400, 'invalid_audio_cleanup_preview');
      }
      const result = typeof body.preview_id === 'string'
        ? ctx.sharedAudio.cleanupSelected(admin.id, body.preview_id)
        : ctx.sharedAudio.cleanup();
      if (!result) throw new HttpError(409, 'audio_cleanup_preview_stale');
      audit('audio_storage.cleanup');
      json(res, 200, withAudioStorageTitles(db, result));
      return;
    }
    throw new HttpError(404, 'not found');
  }

  if (!ttsRouter) throw new HttpError(503, 'managed TTS is not configured');
  if (section === 'accounts' && id && !action && method === 'PUT') {
    const account = ttsSettings.updateAccount(id, objectBody(ctx));
    audit('account.update', id);
    json(res, 200, { account });
    return;
  }
  if (section === 'voices' && id && !action && method === 'PUT') {
    const voice = ttsSettings.setVoiceVisibility(id, objectBody(ctx));
    audit('voice.update', id);
    json(res, 200, { voice });
    return;
  }
  if (section === 'groups' && !id && method === 'POST') {
    const group = ttsSettings.createGroup(objectBody(ctx));
    audit('group.create', group.id);
    json(res, 201, { group });
    return;
  }
  if (section === 'groups' && id && !action && method === 'PUT') {
    const group = ttsSettings.updateGroup(id, objectBody(ctx));
    audit('group.update', id);
    json(res, 200, { group });
    return;
  }
  if (section === 'groups' && id && !action && method === 'DELETE') {
    ttsSettings.deleteGroup(id);
    audit('group.delete', id);
    json(res, 200, { ok: true });
    return;
  }
  if (section === 'preview' && !id && method === 'POST') {
    const { voice_id } = objectBody(ctx);
    if (typeof voice_id !== 'string' || !voice_id || voice_id.length > 160) throw new HttpError(400, 'invalid voice_id');
    const result = await ttsRouter.speak({ voiceId: voice_id, bookId: null, userId: admin.id, text: TTS_PREVIEW,
      rate: 1, format: DEFAULT_FORMAT, signal: responseSignal(res), admin: true, preview: true,
      beforeAttempt: () => assertCurrentAdmin(ctx, admin) });
    assertCurrentAdmin(ctx, admin);
    audit('voice.preview', voice_id);
    replyAudio(res, result, result.actualVoiceLabel);
    return;
  }
  throw new HttpError(404, 'not found');
}
