import type { IncomingMessage, ServerResponse } from 'node:http';
import { QualityError } from '../tts/playback-quality.ts';
import { AiSettingsNotFoundError } from '../analysis/ai-settings.ts';
import { AiJobError } from '../analysis/ai-jobs.ts';
import { ProviderUsageNotFound } from '../provider-usage/service.ts';
import { TtsProviderError } from '../tts/provider.ts';
import { TtsSettingsError } from '../tts/managed-settings.ts';
import { ManagedTtsRoutingError } from '../tts/managed-router.ts';
import { BookCastError } from '../tts/book-cast.ts';
import { AudioJobError } from '../tts/audio-jobs.ts';
import { TtsUsageError } from '../tts/usage.ts';
import { ReadingPlanError } from '../tts/reading-plan.ts';
import { ReadingDraftError } from '../tts/reading-drafts.ts';
import { PlanConflict } from '../tts/reading-plan-store.ts';
import { AiModelCatalogError } from '../analysis/ai-model-catalog.ts';
import { AdminInputError } from '../admin.ts';
import { BookDeletionError } from '../book-deletion.ts';
import { ReaderStateError } from '../reader-state.ts';
import { CleanupProfileError } from '../cleanup-profiles.ts';
import { ImportError } from '../import-staging.ts';
import { CoverError } from '../book-covers.ts';
import { LibraryNotFoundError } from '../library.ts';
import { HttpError, json } from './io.ts';

export function sendRequestError(req: IncomingMessage, res: ServerResponse, error: unknown): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    // A truncated audio stream must fail the client's read rather than end as valid audio.
    res.destroy();
    return;
  }
  res.removeHeader('X-Playback-Revision');
  if (error instanceof Error && error.message === 'audio_corrupt') {
    json(res, 409, { error: 'audio_corrupt', code: 'audio_corrupt' });
  } else if (error instanceof HttpError || error instanceof ImportError || error instanceof CoverError) {
    if (!req.readableEnded) res.setHeader("Connection", "close");
    json(res, error.status, { error: error.message, ...(error instanceof ImportError && error.code ? { code: error.code } : {}) });
  } else if (error instanceof BookDeletionError || error instanceof ReaderStateError || error instanceof TtsUsageError || error instanceof QualityError) {
    json(res, error.status, { error: error.message, code: error.code });
  } else if (error instanceof TtsSettingsError || error instanceof CleanupProfileError) {
    json(res, error.status, { error: error.message });
  } else if (error instanceof PlanConflict || error instanceof ReadingPlanError || error instanceof ReadingDraftError || error instanceof BookCastError) {
    json(res, error.status, { error: error.code === 'content_changed' ? 'book content version changed' : error.code, code: error.code });
  } else if (error instanceof ManagedTtsRoutingError || error instanceof TtsProviderError) {
    const code = error.code;
    const status = code === 'speech_too_long' || code === 'pronunciation_unsupported' ? 422
      : code === 'voice_not_found' || code === 'unsupported_format' ? 400
      : code === 'rate_limit' || code === 'quota' ? 429 : 503;
    if (error.retryAt) {
      const remaining = Date.parse(error.retryAt) - Date.now();
      if (Number.isFinite(remaining)) res.setHeader('Retry-After', Math.max(0, Math.ceil(remaining / 1000)));
    }
    json(res, status, { error: 'speech unavailable', code });
  } else if (error instanceof AudioJobError || error instanceof AiJobError) {
    json(res, error.status, { error: error.code, code: error.code });
  } else if (error instanceof AiModelCatalogError) {
    json(res, 502, { error: 'AI model catalog unavailable', code: error.code });
  } else if (error instanceof AdminInputError || error instanceof LibraryNotFoundError || error instanceof AiSettingsNotFoundError || error instanceof ProviderUsageNotFound) {
    json(res, error instanceof AdminInputError ? 400 : 404, { error: error.message });
  } else {
    // Never leak upstream error text (may contain provider diagnostics).
    console.error('[private-bookshelf] unhandled request failure');
    json(res, 500, { error: "internal error" });
  }
}
