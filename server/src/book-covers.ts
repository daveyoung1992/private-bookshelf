import type { DatabaseSync } from "node:sqlite";
import { crc32 } from "node:zlib";

export const MAX_COVER_BYTES = 2 * 1024 * 1024;

type CoverType = "image/png" | "image/jpeg" | "image/webp";
type BookCover = { bytes: Buffer; contentType: CoverType };

export class CoverError extends Error {
  readonly status: 404 | 413 | 415;

  constructor(status: 404 | 413 | 415, message: string) {
    super(message);
    this.status = status;
  }
}

export function initBookCovers(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS book_covers (
    book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    bytes BLOB NOT NULL CHECK (typeof(bytes) = 'blob' AND length(bytes) BETWEEN 1 AND ${MAX_COVER_BYTES})
  )`);
}

export function bookCoverType(bytes: Uint8Array): CoverType | null {
  if (bytes.byteLength > MAX_COVER_BYTES) return null;
  return detectCoverType(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}

/** Call only after the route has authorized access to the book. */
export function getBookCover(db: DatabaseSync, id: string): BookCover | null {
  const row = db.prepare("SELECT bytes, content_type FROM book_covers WHERE book_id = ?")
    .get(id) as { bytes: Uint8Array; content_type: CoverType } | undefined;
  if (!row) return null;
  const bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
  return { bytes, contentType: row.content_type };
}

export function setBookCover(db: DatabaseSync, id: string, bytes: Uint8Array): { contentType: CoverType } {
  if (bytes.byteLength > MAX_COVER_BYTES) {
    throw new CoverError(413, "book cover exceeds 2 MiB");
  }
  const image = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const contentType = bookCoverType(image);
  if (!contentType) throw new CoverError(415, "expected a valid PNG, JPEG or WebP cover");

  return updateCover(db, () => {
    const { changes } = db.prepare("UPDATE books SET cover_ref = '1' WHERE id = ?").run(id);
    if (!changes) throw new CoverError(404, "book not found");
    db.prepare(`INSERT INTO book_covers (book_id, content_type, bytes) VALUES (?, ?, ?)
      ON CONFLICT (book_id) DO UPDATE SET content_type = excluded.content_type, bytes = excluded.bytes`)
      .run(id, contentType, image);
    return { contentType };
  });
}

export function deleteBookCover(db: DatabaseSync, id: string): boolean {
  return updateCover(db, () => {
    const { changes } = db.prepare("DELETE FROM book_covers WHERE book_id = ?").run(id);
    db.prepare("UPDATE books SET cover_ref = NULL WHERE id = ? AND cover_ref IS NOT NULL").run(id);
    return Boolean(changes);
  });
}

// The route may already be in a transaction for its audit entry.
function updateCover<T>(db: DatabaseSync, update: () => T): T {
  db.exec("SAVEPOINT update_book_cover");
  try {
    const result = update();
    db.exec("RELEASE update_book_cover");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO update_book_cover; RELEASE update_book_cover");
    throw error;
  }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DEPTHS: Readonly<Record<number, number[]>> = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
};

function detectCoverType(bytes: Buffer): CoverType | null {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE) && isPng(bytes)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && isJpeg(bytes)) return "image/jpeg";
  if (bytes.length >= 20 && bytes.toString("latin1", 0, 4) === "RIFF" &&
      bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP" &&
      isWebp(bytes)) return "image/webp";
  return null;
}

function isPng(bytes: Buffer): boolean {
  let hasData = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const name = bytes.toString("latin1", offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + size;
    if (end + 4 > bytes.length || !/^[A-Za-z]{4}$/.test(name)) return false;
    if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;

    if (offset === 8) {
      if (name !== "IHDR" || size !== 13) return false;
      const width = bytes.readInt32BE(start);
      const height = bytes.readInt32BE(start + 4);
      if (width < 1 || height < 1 || !PNG_DEPTHS[bytes[start + 9]]?.includes(bytes[start + 8]) ||
          bytes[start + 10] !== 0 || bytes[start + 11] !== 0 || bytes[start + 12] > 1) return false;
    } else if (name === "IHDR") {
      return false;
    }
    if (name === "IDAT" && size > 0) hasData = true;
    if (name === "IEND") return size === 0 && hasData && end + 4 === bytes.length;
    offset = end + 4;
  }
  return false;
}

function isJpeg(bytes: Buffer): boolean {
  let hasFrame = false;
  let hasScan = false;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9) return hasScan && offset === bytes.length;
    if (marker === 0x01) continue;
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || offset + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(offset);
    const end = offset + size;
    if (size < 2 || end > bytes.length) return false;
    // SOF markers describe the frame. C4, C8 and CC are not frames.
    if (marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size < 11 || size !== 8 + 3 * bytes[offset + 7] ||
          !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false;
      hasFrame = true;
    }
    if (marker === 0xda) {
      if (!hasFrame || size < 8 || size !== 6 + 2 * bytes[offset + 2]) return false;
      // Find the next marker, skipping byte stuffing and restart markers.
      offset = end;
      while (offset < bytes.length) {
        const next = bytes.indexOf(0xff, offset);
        if (next === -1) return false;
        offset = next + 1;
        while (bytes[offset] === 0xff) offset++;
        const code = bytes[offset];
        if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) {
          if (next === end) return false;
          offset = next;
          hasScan = true;
          break;
        }
        offset++;
      }
    } else {
      offset = end;
    }
  }
  return false;
}

function isWebp(bytes: Buffer): boolean {
  const first = bytes.toString("latin1", 12, 16);
  if (first === "VP8X") {
    if (bytes.length < 30 || bytes.readUInt32LE(16) !== 10 || (bytes[20] & 0xc1) !== 0 ||
        bytes.readUIntBE(21, 3) !== 0) return false;
    return hasWebpImage(bytes, 30, bytes.length, (bytes[20] & 2) !== 0);
  }
  return (first === "VP8 " || first === "VP8L") && hasWebpImage(bytes, 12, bytes.length);
}

function hasWebpImage(bytes: Buffer, offset: number, end: number, animated = false): boolean {
  let hasImage = false;
  let hasAnimationHeader = false;
  while (offset + 8 <= end) {
    const name = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const next = start + size + (size % 2);
    if (next > end || (size % 2 !== 0 && bytes[next - 1] !== 0)) return false;
    switch (name) {
      case "VP8 ":
        if (animated || hasImage || size <= 10 || (bytes[start] & 1) !== 0 ||
            bytes.readUIntBE(start + 3, 3) !== 0x9d012a ||
            (bytes.readUInt16LE(start + 6) & 0x3fff) === 0 ||
            (bytes.readUInt16LE(start + 8) & 0x3fff) === 0) return false;
        hasImage = true;
        break;
      case "VP8L":
        if (animated || hasImage || size <= 5 || bytes[start] !== 0x2f || (bytes[start + 4] & 0xe0) !== 0) return false;
        hasImage = true;
        break;
      case "ANIM":
        if (!animated || hasAnimationHeader || size !== 6) return false;
        hasAnimationHeader = true;
        break;
      case "ANMF":
        if (!hasAnimationHeader || size <= 16 || !hasWebpImage(bytes, start + 16, start + size)) return false;
        hasImage = true;
        break;
      case "VP8X":
        return false;
    }
    offset = next;
  }
  return hasImage && offset === end;
}
