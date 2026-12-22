import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { HttpError } from '../routes/io.ts';

const READ_BYTES = 256 * 1024;

// SQLite offsets into TEXT count characters. Read bytes instead and carry incomplete
// UTF-8 sequences across reads. Never leave a cursor open while yielding to other requests.
function* readText(db: DatabaseSync, bookId: string) {
  const read = db.prepare(`SELECT ordinal, octet_length(text) AS size,
    substr(CAST(text AS BLOB), ?, ?) AS chunk FROM chapters
    WHERE book_id = ? AND ordinal >= ? ORDER BY ordinal LIMIT 1`);
  let ordinal = 0;
  let offset = 0;
  const decoder = new TextDecoder();
  for (;;) {
    const row = read.get(offset + 1, READ_BYTES, bookId, ordinal) as
      { ordinal: number; size: number; chunk: Uint8Array | null } | undefined;
    if (!row) return;
    // Decode smaller strings so a retained substring cannot pin a whole read buffer.
    const bytes = row.chunk ?? new Uint8Array();
    for (let i = 0; i < bytes.length; i += 16_384) {
      yield decoder.decode(bytes.subarray(i, i + 16_384), { stream: true });
    }
    offset += READ_BYTES;
    const more = offset < row.size;
    if (!more) yield decoder.decode() + '\n\n';
    ordinal = more ? row.ordinal : row.ordinal + 1;
    if (!more) offset = 0;
  }
}

export async function* bookText(db: DatabaseSync, bookId: string, signal: AbortSignal, check: () => void) {
  signal.throwIfAborted();
  check();
  const edition = db.prepare('SELECT content_version, content_hash FROM books WHERE id = ? AND enabled = 1');
  const original = edition.get(bookId);
  if (!original) return;
  let deadline = performance.now() + 5;
  let scanned = 0;
  const recheck = () => {
    signal.throwIfAborted();
    check();
    const now = edition.get(bookId);
    if (!now || now.content_version !== original.content_version || now.content_hash !== original.content_hash) {
      throw new HttpError(409, 'book content changed');
    }
  };
  for (const chunk of readText(db, bookId)) {
    if (scanned >= 32768 || performance.now() >= deadline) {
      await setImmediate();
      recheck();
      deadline = performance.now() + 5;
      scanned = 0;
    }
    scanned += chunk.length;
    signal.throwIfAborted();
    yield chunk;
  }
  recheck();
}
