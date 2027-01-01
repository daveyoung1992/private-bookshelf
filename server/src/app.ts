import { createServer, type Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Sessions } from "./auth.ts";
import { loadOidcSettings } from './auth/oidc-settings.ts';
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
import { CharacterBriefs } from './analysis/character-briefs.ts';
import { analyzeChapter } from './analysis/ai-provider.ts';
import { initAiUsage } from './analysis/ai-usage.ts';
import { ProviderConfigStore } from './provider-config-store.ts';
import { CleanupProfiles } from './cleanup-profiles.ts';
import { ReadingFileGc } from './reading-file-gc.ts';
import { ReaderState } from './reader-state.ts';
import { ProviderUsage } from './provider-usage/service.ts';
import { initBookCovers } from "./book-covers.ts";
import { ManagedTtsSettings } from './tts/managed-settings.ts';
import { ManagedTtsRouter } from './tts/managed-router.ts';
import { providerForAccount, synthesizeStreamForAccount } from './tts/provider.ts';
import { BookCast, type BookCastPublication } from './tts/book-cast.ts';
import { DefaultBookCast } from './tts/default-book-cast.ts';
import { CastPlayback } from './tts/cast-playback.ts';
import { ChapterReprocess } from './tts/chapter-reprocess.ts';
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

export function createApp(env: NodeJS.ProcessEnv = process.env): {
  server: Server;
  db: DatabaseSync;
  config: ReturnType<typeof loadConfig>;
  bookCast: BookCast;
} {
  const config = loadConfig(env);
  const db = createDatabase(config);
  loadOidcSettings(db, config);
  // Retire only the old AI cast suggestion cache; saved casts and usage are separate tables.
  db.exec('DROP TABLE IF EXISTS ai_cast_suggestions');
  initBookCovers(db);
  const sessions = new Sessions(db);
  const cleanupProfiles = new CleanupProfiles(db);
  const readingFileGc = new ReadingFileGc(db, config.dbPath);
  const readerState = new ReaderState(db);
  const providerConfigs = new ProviderConfigStore(db, config.dbPath);
  const aiSettings = new AiSettings(db, env, providerConfigs);
  initAiUsage(db);
  const aiJobs = new AiJobs(db, aiSettings, { analyzeChapter, autoStart: false,
    analysisWindow: bookId => inventory.analysisWindow(bookId),
    beforeChapterVisible: (bookId, jobId, chapterId) => defaultCast.extend(bookId, jobId, chapterId),
    onChapterAnalyzed: bookId => defaultCast.reconcile(bookId),
    onAnalysisComplete: bookId => characterBriefs.schedule(bookId),
  });
  const characterBriefs = new CharacterBriefs(db, aiJobs, aiSettings);
  const ttsSettings = new ManagedTtsSettings(db, env, providerConfigs);
  const providerUsage = new ProviderUsage(db, config.dbPath, aiSettings, ttsSettings);
  const ttsRouter = new ManagedTtsRouter(db, ttsSettings, {
    memberFilter: (publicationId, characterId, targetId) => bookCast.tags.memberFilter(publicationId, characterId, targetId),
    officialQuota: (id) => providerUsage.quota(id),
    synthesize: (account, request, signal) => providerForAccount(account.connection).synthesize(request, signal),
    synthesizeStream: (account, request, signal) => synthesizeStreamForAccount(account.connection, request, signal),
    retryUncertain: env.PBS_TTS_RETRY_UNCERTAIN !== 'false',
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
      // Bind inherited unversioned recordings in this same publication transaction.
      // Otherwise the next startup can change a running diff's previous manifest.
      if (previous) {
        plans.registerLegacy(publication);
        inventory.inherit(publication, previous);
      }
    },
  });
  const plans = new ReadingPlanStore(db,sharedAudio,aiJobs);
  bookCast.attachReadingPlans(plans);
  const reading = new ReadingSessions(plans);
  const diffs = new ReadingPlanDiffs(plans,bookCast,ttsSettings);
  plans.expressionLimits = (bookId) => {
    const cast = bookCast.publishedToken(bookId);
    return cast ? diffs.constraints(bookId, cast.cast_revision_id).fits : undefined;
  };
  const castPlayback = new CastPlayback();
  const castAudio = new CastAudio(sharedAudio, ttsRouter);
  const inventory = new AudioInventory(db, sharedAudio);
  const audioJobs = new AudioJobs(db, bookCast, {
    inventory,
    isSameVoiceGroup: id => ttsRouter.isSameVoiceGroup(id),
    workerLimit: () => ttsSettings.listRoutingAccounts().filter(a => a.enabled)
      .reduce((n, a) => n + a.maxConcurrency, 0),
    storageEnabled: () => ttsSettings.managed && ttsSettings.listRoutingAccounts().some((account) => account.enabled),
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
    // Default on: an unstable upstream must not stop a whole job. Set PBS_TTS_RETRY_UNCERTAIN=false to keep the charge-safe stop.
    retryUncertain: env.PBS_TTS_RETRY_UNCERTAIN !== 'false',
  });
  audioJobs.rebasePlanRecordings = (jobId, admin) => diffs.rebaseRecordingsJob(admin, jobId, audioJobs);
  const reprocess = new ChapterReprocess(diffs,audioJobs,aiJobs);
  const defaultCast = new DefaultBookCast(db, bookCast, ttsSettings, audioJobs, aiJobs);
  DefaultBookCast.migrateInProgress(db);
  const trackImport = (bookId: string, adminId: string) => defaultCast.trackImport(bookId, adminId);
  const imports = new TxtImports(db, config.dbPath, trackImport);
  const epubImports = new EpubImports(db, config.dbPath, trackImport);
  const events = new InventoryEvents(db, (event, recoveredAt) => {
    inventory.activity(event, () => {
      if (!ttsSettings.managed) return;
      const current = bookCast.publishedToken(event.book_id);
      if (!current || current.content_version !== event.content_version || current.cast_revision_id !== event.cast_revision_id) return;
      // Playback supplies a position, never the identity under which the server can commission audio.
      const admin = inventoryAdmin(db, current, aiJobs.getCastAnalysis(event.book_id)?.roleSource?.jobId);
      if (admin) audioJobs.ensureAutomatic(admin, event.book_id);
    }, recoveredAt);
    aiJobs.refreshDemand(event.book_id);
  });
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
    playback, inventory, quality, deliveries, reprocess,
    db, config, sessions, imports, epubImports, aiSettings, aiJobs, characterBriefs, ttsSettings, bookCast, castPlayback,
    sharedAudio, audioJobs, providerUsage, cleanupProfiles, readingFileGc, readerState, plans, reading, diffs,
    get ttsRouter() { return ttsSettings.managed ? ttsRouter : null; },
    get castAudio() { return ttsSettings.managed ? castAudio : null; },
  }));
  let audioCleanup: ReturnType<typeof setInterval> | undefined;
  server.once('listening', () => {
    recoverTtsPlanWork(db);
    aiJobs.recoverFailedTimeouts();
    aiJobs.startScheduler();
    characterBriefs.recover();
    providerUsage.start();
    readingFileGc.start();
    if (ttsSettings.managed) {
      lineage.recover();
      diffs.recoverAnalysisInventory();
      events.recoverPlayback();
      migratePublishedInventory(db, audioJobs);
    }
    defaultCast.reconcile();
    events.drain();
    for (const {book_id} of db.prepare('SELECT book_id FROM audio_inventory_books').all()) {
      aiJobs.refreshDemand(String(book_id));
    }
    audioJobs.startScheduler();
    reprocess.recover();
    audioCleanup = setInterval(() => {
      try {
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
    reprocess.close();
    audioJobs.close();
    characterBriefs.close();
    aiJobs.close();
    providerUsage.close();
    void Promise.all([imports.close(), epubImports.close()]);
  });
  return { server, db, config, bookCast };
}

// Only reuse administrators already associated with this publication or its source material.
function inventoryAdmin(db: DatabaseSync, publication: BookCastPublication, analysisJob?: string) {
  const row = db.prepare(`WITH candidates(id,priority) AS (
    SELECT requested_by,1 FROM automatic_cast_progress WHERE book_id=?1 AND publication_id=?2
    UNION ALL SELECT requested_by,2 FROM audio_jobs WHERE book_id=?1 AND content_version=?3 AND cast_revision_id=?2
    UNION ALL SELECT r.user_id,3 FROM ai_analysis_publications p JOIN ai_analysis_revisions r ON r.id=p.revision_id
      WHERE p.book_id=?1 AND p.content_version=?3 AND r.job_id=?4
    UNION ALL SELECT requested_by,4 FROM ai_analysis_jobs WHERE book_id=?1 AND content_version=?3 AND id=?4
      AND targeted=0 AND automatic=1
  ) SELECT u.id FROM candidates c JOIN users u ON u.id=c.id WHERE u.role='admin' AND u.disabled=0 AND u.pending=0
    ORDER BY c.priority,u.id LIMIT 1`).get({ '?1': publication.book_id, '?2': publication.cast_revision_id,
      '?3': publication.content_version, '?4': analysisJob ?? null });
  return row && findUserById(db, String(row.id));
}

// Only migrate actual whole-book requests. The old production cursor is not a listening position.
function migratePublishedInventory(db: DatabaseSync, jobs: AudioJobs) {
  const publications = db.prepare(`SELECT j.book_id,j.requested_by,j.cast_revision_id,j.content_version
    FROM book_cast_revisions r JOIN audio_jobs j ON j.rowid=(
      SELECT max(a.rowid) FROM audio_jobs a WHERE a.book_id=r.book_id AND a.cast_revision_id=r.id
        AND a.content_version=r.content_version AND a.regeneration_json IS NULL AND a.diff_id IS NULL
        AND json_extract(a.selection_json,'$.kind')='all')
    WHERE r.state='published' AND NOT EXISTS (SELECT 1 FROM audio_inventory_books i WHERE i.book_id=r.book_id
      AND i.cast_revision_id=r.id AND i.content_version=r.content_version)`).all();
  for (const row of publications) {
    const admin = findUserById(db, String(row.requested_by));
    if (!admin || admin.disabled || admin.pending || admin.role !== 'admin') continue;
    try {
      withImmediateTransaction(db, () => jobs.ensureAutomatic(admin, String(row.book_id)));
    } catch {
      console.warn('[private-bookshelf] could not register a prior publication for audio inventory');
    }
  }
}

export { loadConfig };
