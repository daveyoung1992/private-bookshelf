import { createServer, type Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { RulesAnalyzer } from "./analysis/analyzer.ts";
import { AnalysisWorker } from "./analysis/worker.ts";
import { Sessions } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { createDatabase, findUserById, withImmediateTransaction } from "./db.ts";
import { PlaybackQuality } from './tts/playback-quality.ts';
import { QualityDeliveries } from './tts/quality-deliveries.ts';
import { PlaybackSessions } from './tts/playback-sessions.ts';
import { createHandler } from "./http.ts";
import { TxtImports } from "./txt-imports.ts";
import { EpubImports } from './epub-imports.ts';
import { AiSettings } from './analysis/ai-settings.ts';
import { AiJobs } from './analysis/ai-jobs.ts';
import { analyzeChapter } from './analysis/ai-provider.ts';
import { initAiUsage } from './analysis/ai-usage.ts';
import { ProviderConfigStore } from './provider-config-store.ts';
import { CleanupProfiles } from './cleanup-profiles.ts';
import { ReadingFileGc } from './reading-file-gc.ts';
import { ReaderState } from './reader-state.ts';
import { ProviderUsage } from './provider-usage/service.ts';
import { CastSuggestions } from './analysis/cast-suggestions.ts';
import { initBookCovers } from "./book-covers.ts";
import { ManagedTtsSettings } from './tts/managed-settings.ts';
import { ManagedTtsRouter } from './tts/managed-router.ts';
import { providerForAccount, synthesizeStreamForAccount } from './tts/provider.ts';
import { BookCast } from './tts/book-cast.ts';
import { DefaultBookCast } from './tts/default-book-cast.ts';
import { CastPlayback } from './tts/cast-playback.ts';
import { AudioJobs, AudioJobError } from './tts/audio-jobs.ts';
import { AudioInventory } from './tts/audio-inventory.ts';
import { InventoryEvents } from './tts/inventory-events.ts';
import { CastAudio, sharedAudioOptions } from './tts/cast-audio.ts';
import { CastAudioLineage } from './tts/cast-audio-lineage.ts';
import { SharedAudio } from './tts/shared-audio.ts';
import { ReadingPlanStore } from './tts/reading-plan-store.ts';
import { ReadingSessions } from './tts/reading-sessions.ts';
import { ReadingPlanDiffs } from './tts/reading-plan-diff.ts';
import { recoverTtsPlanWork } from './tts/plan-work.ts';
import { pruneAudit } from './audit.ts';
import type { Analyzer } from "./analysis/analyzer.ts";

export function createApp(env: NodeJS.ProcessEnv = process.env, analyzer?: Analyzer): {
  server: Server;
  db: DatabaseSync;
  config: ReturnType<typeof loadConfig>;
  bookCast: BookCast;
} {
  const config = loadConfig(env);
  const db = createDatabase(config);
  initBookCovers(db);
  const sessions = new Sessions(db);
  // Rule analyzer is the default baseline; an LLM/other Analyzer can be
  // injected here later. Its version participates in the per-book cache key.
  const worker = new AnalysisWorker(db, analyzer ?? new RulesAnalyzer(config.analyzerVersion));
  const cleanupProfiles = new CleanupProfiles(db);
  const readingFileGc = new ReadingFileGc(db, config.dbPath);
  const readerState = new ReaderState(db);
  const providerConfigs = new ProviderConfigStore(db, config.dbPath);
  const aiSettings = new AiSettings(db, env, providerConfigs);
  initAiUsage(db);
  const castSuggestions = new CastSuggestions(db, aiSettings);
  const aiJobs = new AiJobs(db, aiSettings, { analyzeChapter, autoStart: false,
    onChapterAnalyzed: bookId => defaultCast.reconcile(bookId),
  });
  const ttsSettings = new ManagedTtsSettings(db, env, providerConfigs);
  const providerUsage = new ProviderUsage(db, config.dbPath, aiSettings, ttsSettings);
  const ttsRouter = new ManagedTtsRouter(db, ttsSettings, {
    officialQuota: (id) => providerUsage.quota(id),
    synthesize: (account, request, signal) => providerForAccount(account.connection).synthesize(request, signal),
    synthesizeStream: (account, request, signal) => synthesizeStreamForAccount(account.connection, request, signal),
  });
  const sharedAudio = new SharedAudio(db, config.dbPath, sharedAudioOptions(env));
  const lineage = new CastAudioLineage(db, sharedAudio);
  const bookCast: BookCast = new BookCast(db, aiJobs, ttsSettings, {
    onPublish: (publication, scope, previous) => {
      const characterId = scope?.character_id;
      plans.inherit(publication,previous,scope);
      lineage.publish(publication, previous, scope && {
        chapter_start: scope.start, chapter_end: scope.end,
        ...(characterId !== undefined && { exclude: (key) => bookCast.matchesRegeneration({ ...publication, ...key }, characterId) }),
      });
    },
  });
  const plans = new ReadingPlanStore(db,sharedAudio,aiJobs);
  bookCast.attachReadingPlans(plans);
  const reading = new ReadingSessions(plans);
  const diffs = new ReadingPlanDiffs(plans,bookCast,ttsSettings);
  const castPlayback = new CastPlayback();
  const castAudio = new CastAudio(sharedAudio, ttsRouter);
  const inventory = new AudioInventory(db, sharedAudio);
  const audioJobs = new AudioJobs(db, bookCast, {
    inventory,
    storageEnabled: () => ttsSettings.managed && ttsSettings.listRoutingAccounts().some((account) => account.enabled && account.allowStorage),
    render: (request) => castAudio.renderJob(request),
    regeneration: sharedAudio,
    assertPlanDiffCurrent: (jobId,id,chapter) => diffs.check(jobId,id,chapter),
    onPlanChapterComplete: (jobId,id,chapter) => diffs.check(jobId,id,chapter,true),
    onPlanDiffDiscard: (jobId,id) => diffs.discard(jobId,id),
    onPlanReplacementStart: input => diffs.startReplacement(input),
    onPlanReplacementComplete: input => diffs.completeReplacement(input),
    onPlanReplacementDiscard: (_id,target) => {
      plans.discardStage(target.manifest_id);
    },
    lookupSharedAudio: (anchor) => sharedAudio.lookup(anchor),
    onChapterComplete: (chapter, anchors) => sharedAudio.markComplete(chapter, anchors),
    getPublishedChapterVoice: (chapter, _format, role) => sharedAudio.chapterVoice(chapter, JSON.stringify(role))?.actual_voice_id ?? null,
    onReplacementStart: ({ id, chapter, role, previousVoiceId, anchors }) => {
      const roleKey = JSON.stringify(role);
      const current = sharedAudio.chapterVoice(chapter, roleKey);
      if (current && current.actual_voice_id !== previousVoiceId) return false;
      return sharedAudio.beginReplacement(id, chapter, roleKey, current, anchors) === 'staging';
    },
    onReplacementComplete: ({ id, chapter, role }, user) => {
      if (!sharedAudio.renewReplacement(id)) throw new AudioJobError('voice_replacement_expired');
      const legacy = sharedAudio.listLegacyByChapter(chapter).filter((range) => {
        if (sharedAudio.lookup(range)?.inherited) return false;
        const resolved = bookCast.resolveSharedSegment(user, chapter.book_id, range);
        return resolved.next_offset === null && resolved.parts.length === 1 && resolved.parts.some((part) =>
          (part.voice_id === resolved.narration_voice_id ? null : part.character_id) === role);
      });
      return sharedAudio.commitReplacement(id, legacy);
    },
    onReplacementDiscard: (id) => sharedAudio.discardReplacement(id),
    autoStart: false,
  });
  const defaultCast = new DefaultBookCast(db, bookCast, ttsSettings, audioJobs, aiJobs);
  DefaultBookCast.migrateInProgress(db);
  const trackImport = (bookId: string, adminId: string) => defaultCast.trackImport(bookId, adminId);
  const imports = new TxtImports(db, config.dbPath, trackImport);
  const epubImports = new EpubImports(db, config.dbPath, trackImport);
  const events = new InventoryEvents(db, event => inventory.activity(event));
  const playback = new PlaybackSessions(env, sessions, plans, bookCast, events);
  let quality: PlaybackQuality | undefined;
  let deliveries: QualityDeliveries | undefined;
  if (env.PBS_PLAYBACK_QUALITY_ENABLED !== 'false') {
    try {
      deliveries = new QualityDeliveries(db);
      quality = new PlaybackQuality(db);
      quality.start();
    } catch {
      quality?.close();
      deliveries?.close();
      quality = deliveries = undefined;
      console.warn('[private-bookshelf] playback quality reporting unavailable');
    }
  }
  const server = createServer(createHandler({
    playback, inventory, quality, deliveries,
    db, config, sessions, worker, imports, epubImports, aiSettings, aiJobs, ttsSettings, bookCast, castPlayback,
    sharedAudio, audioJobs, castSuggestions, providerUsage, cleanupProfiles, readingFileGc, readerState, plans, reading, diffs,
    get ttsRouter() { return ttsSettings.managed ? ttsRouter : null; },
    get castAudio() { return ttsSettings.managed ? castAudio : null; },
  }));
  let audioCleanup: ReturnType<typeof setInterval> | undefined;
  server.once('listening', () => {
    // Bound the audit trail at startup too, not only via recordAudit's
    // periodic prune, so an oversized table from before is trimmed.
    try { pruneAudit(db); } catch { console.warn('[private-bookshelf] audit prune could not complete'); }
    recoverTtsPlanWork(db);
    aiJobs.recoverFailedTimeouts();
    aiJobs.startScheduler();
    providerUsage.start();
    readingFileGc.start();
    if (ttsSettings.managed) {
      lineage.recover();
      migratePublishedInventory(db, audioJobs, playback);
    }
    defaultCast.reconcile();
    events.drain();
    audioJobs.startScheduler();
    audioCleanup = setInterval(() => {
      try {
        pruneAudit(db);
        deliveries?.prune();
        playback.prune();
        db.prepare('DELETE FROM tts_plan_sessions WHERE expires<=?').run(Date.now());
        defaultCast.reconcile();
        if (!ttsSettings.managed) return;
        bookCast.pruneReaderLeases();
        const preview = sharedAudio.previewCleanup();
        if (preview.usage.needs_cleanup) sharedAudio.cleanup(preview);
      } catch { console.warn('[private-bookshelf] shared audio cleanup could not complete'); }
    }, 60_000).unref();
  });
  server.once('close', () => {
    clearInterval(audioCleanup);
    readingFileGc.close();
    events.close();
    quality?.close();
    deliveries?.close();
    audioJobs.close();
    aiJobs.close();
    castSuggestions.close();
    providerUsage.close();
    void Promise.all([imports.close(), epubImports.close()]);
  });
  return { server, db, config, bookCast };
}

// Only migrate actual whole-book requests. The old production cursor is not a listening position.
function migratePublishedInventory(db: DatabaseSync, jobs: AudioJobs, playback: PlaybackSessions) {
  const publications = db.prepare(`SELECT j.book_id,j.requested_by,j.cast_revision_id,j.content_version
    FROM book_cast_revisions r JOIN audio_jobs j ON j.rowid=(
      SELECT max(a.rowid) FROM audio_jobs a WHERE a.book_id=r.book_id AND a.cast_revision_id=r.id
        AND a.content_version=r.content_version AND a.regeneration_json IS NULL AND a.diff_id IS NULL
        AND json_extract(a.selection_json,'$.kind')='all')
    WHERE r.state='published' AND NOT EXISTS (SELECT 1 FROM audio_inventory_books i WHERE i.book_id=r.book_id
      AND i.cast_revision_id=r.id AND i.content_version=r.content_version)`).all();
  for (const row of publications) {
    const admin = findUserById(db, String(row.requested_by));
    if (!admin || admin.disabled || admin.role !== 'admin') continue;
    try {
      withImmediateTransaction(db, () => {
        const book = String(row.book_id);
        jobs.ensureAutomatic(admin, book);
        const active = db.prepare(`SELECT p.id,p.user_id,c.chapter_ordinal,c.sid,c.sequence,c.state FROM media_processes p
          JOIN media_chapters c ON c.process_id=p.id AND p.current_key='media:'||c.sid
          WHERE p.book_id=? AND p.closed=0 AND c.content_version=? AND c.cast_revision_id=?
            AND c.expires>? AND c.state='playing' AND c.played_ms>0 ORDER BY p.touched`)
          .all(book, row.content_version, row.cast_revision_id, Date.now());
        for (const session of active) {
          playback.progress.report({ book_id: book, user_id: String(session.user_id), session_id: String(session.id),
            ordinal: Number(session.chapter_ordinal), content_version: Number(row.content_version),
            cast_revision_id: String(row.cast_revision_id) }, `media:${session.sid}`, 'playing',
          { sequence: session.sequence, played_ms: 0 });
        }
      });
    } catch {
      console.warn('[private-bookshelf] could not register a prior publication for audio inventory');
    }
  }
}

export { loadConfig };
