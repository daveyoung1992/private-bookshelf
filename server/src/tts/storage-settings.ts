import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const MAX_SELECTED_RECORDINGS = 100;
const PREVIEW_LIFETIME_MS = 5 * 60_000;

export type AudioWatermarks = { high_watermark: number; low_watermark: number };
export type SelectedCleanupPreview = { preview_id: string; expires_at: number; reclaimable_bytes: number };
type SavedPreview = { expires_at: number; recording_ids: string; fingerprint: string };

export function createAudioStorageSettings(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS shared_audio_watermarks (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    high_watermark REAL NOT NULL, low_watermark REAL NOT NULL,
    CHECK (0 <= low_watermark AND low_watermark < high_watermark AND high_watermark <= 1)
  );
  CREATE TABLE IF NOT EXISTS shared_audio_cleanup_previews (
    id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    recording_ids TEXT NOT NULL, fingerprint TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS shared_audio_cleanup_preview_expiry ON shared_audio_cleanup_previews(expires_at);`);
}

export function getAudioWatermarks(db: DatabaseSync, defaults: AudioWatermarks): AudioWatermarks {
  return db.prepare('SELECT high_watermark, low_watermark FROM shared_audio_watermarks WHERE id = 1').get() as
    AudioWatermarks | undefined ?? defaults;
}

export function parseAudioWatermarks(input: Record<string, unknown>): AudioWatermarks | null {
  const { high_watermark, low_watermark } = input;
  if (Object.keys(input).length !== 2 || typeof high_watermark !== 'number' || typeof low_watermark !== 'number' ||
      !(0 <= low_watermark && low_watermark < high_watermark && high_watermark <= 1)) return null;
  return { high_watermark, low_watermark };
}

export function saveAudioWatermarks(db: DatabaseSync, policy: AudioWatermarks): void {
  db.prepare(`INSERT INTO shared_audio_watermarks VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET
    high_watermark = excluded.high_watermark, low_watermark = excluded.low_watermark`)
    .run(policy.high_watermark, policy.low_watermark);
}

export function parseRecordingIds(input: Record<string, unknown>): string[] | null {
  const ids: unknown = input.recording_ids;
  if (Object.keys(input).length !== 1 || !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_SELECTED_RECORDINGS ||
      !ids.every((id): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/u.test(id)) ||
      new Set(ids).size !== ids.length) return null;
  return ids.sort();
}

export function saveCleanupPreview(db: DatabaseSync, actor: string, now: number, ids: string[], fingerprint: string,
  reclaimableBytes: number): SelectedCleanupPreview {
  db.prepare('DELETE FROM shared_audio_cleanup_previews WHERE expires_at <= ?').run(now);
  const preview_id = randomUUID();
  const expires_at = now + PREVIEW_LIFETIME_MS;
  db.prepare('INSERT INTO shared_audio_cleanup_previews VALUES (?, ?, ?, ?, ?)')
    .run(preview_id, actor, expires_at, JSON.stringify(ids), fingerprint);
  return { preview_id, expires_at, reclaimable_bytes: reclaimableBytes };
}

export function getCleanupPreview(db: DatabaseSync, actor: string, id: string, now: number) {
  const row = db.prepare(`SELECT expires_at, recording_ids, fingerprint FROM shared_audio_cleanup_previews
    WHERE id = ? AND actor_id = ? AND expires_at > ?`).get(id, actor, now) as SavedPreview | undefined;
  return row && { ids: JSON.parse(row.recording_ids) as string[], fingerprint: row.fingerprint };
}

export function consumeCleanupPreview(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM shared_audio_cleanup_previews WHERE id = ?').run(id);
}
