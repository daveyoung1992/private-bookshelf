import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';

export const READING_RECLAIM = 'system.reading_file_reclaim';
export const AUDIO_RECLAIM = 'system.audio_reclaim';

export function recordReclaim(db: DatabaseSync, action: typeof READING_RECLAIM | typeof AUDIO_RECLAIM,
  detail: string | null, failed: boolean, at?: string): void {
  try {
    // Standalone storage instances may not have the application's audit schema.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'audit_log'").get()) return;
    recordAudit(db, { action, outcome: failed ? 'failure' : 'success', detail, at });
  } catch {
    // Collection may already have changed the filesystem. Preserve its result even if auditing fails.
    console.warn('[private-bookshelf] could not record file reclamation');
  }
}
