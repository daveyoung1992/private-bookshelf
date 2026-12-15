import type { DatabaseSync } from 'node:sqlite';

/** Local usage accounting, adapted from TTS core `usage.ts` / `reports.py` (ISC). */
export function recordUsage(
  db: DatabaseSync,
  userId: string,
  provider: string,
  chars: number,
  now = new Date(),
): void {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  db.prepare(`INSERT INTO tts_usage (user_id, provider, month, chars, requests)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(user_id, provider, month) DO UPDATE SET
      chars = chars + excluded.chars,
      requests = requests + 1`)
    .run(userId, provider, month, chars);
}

export function monthlyCharsUsed(db: DatabaseSync, userId: string, now = new Date()): number {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const row = db.prepare("SELECT COALESCE(SUM(chars),0) AS chars FROM tts_usage WHERE user_id = ? AND month = ?")
    .get(userId, month) as { chars: number } | undefined;
  return row?.chars ?? 0;
}

/** One reservation per actual send, using the attempt's existing lease and lifecycle. */
export function reservePersonalUsage(db: DatabaseSync, id: string, limit: number, now: number): boolean {
  if (!db.isTransaction) throw new Error('personal TTS reservation requires dispatch transaction');
  const date = new Date(now);
  const month = date.toISOString().slice(0, 7);
  const attempt = db.prepare(`SELECT user_id,requested_chars FROM managed_tts_attempts
    WHERE id=? AND status='pending' AND dispatched_at IS NOT NULL AND personal_month IS NULL`).get(id);
  if (!attempt) throw new Error('invalid TTS reservation');
  const userId = String(attempt.user_id);
  if (limit > 0) {
    const pending = db.prepare(`SELECT COALESCE(SUM(requested_chars),0) AS chars FROM managed_tts_attempts
      WHERE user_id=? AND personal_month=? AND status='pending' AND lease_until>?`).get(userId, month, now);
    if (monthlyCharsUsed(db, userId, date) + Number(pending?.chars) + Number(attempt.requested_chars) > limit) return false;
  }
  db.prepare('UPDATE managed_tts_attempts SET personal_month=? WHERE id=?').run(month, id);
  return true;
}
