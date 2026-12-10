import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import {
  CoverError, MAX_COVER_BYTES, deleteBookCover, getBookCover, initBookCovers, setBookCover,
} from "../src/book-covers.ts";

function png(gray: number): Buffer {
  function chunk(name: string, data: Buffer): Buffer {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(name, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.from([0, gray]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const coverStatus = (status: number) => (error: unknown) => error instanceof CoverError && error.status === status;

test("cover storage validates bytes and changes the BLOB and book flag together", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE books (id TEXT PRIMARY KEY, cover_ref TEXT);
    INSERT INTO books (id) VALUES ('book');`);
  initBookCovers(db);
  initBookCovers(db);
  const flag = () => db.prepare("SELECT cover_ref FROM books WHERE id = 'book'").get()?.cover_ref;
  const first = png(0);
  const replacement = png(255);

  assert.equal(getBookCover(db, "book"), null);
  assert.throws(() => setBookCover(db, "missing", first), coverStatus(404));
  assert.throws(() => setBookCover(db, "book", Buffer.alloc(MAX_COVER_BYTES + 1)), coverStatus(413));
  assert.throws(() => setBookCover(db, "book", Buffer.from("<svg/>")), coverStatus(415));
  assert.throws(() => setBookCover(db, "book", first.subarray(0, -1)), coverStatus(415));

  db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON book_covers
    BEGIN SELECT RAISE(ABORT, 'test insert failure'); END`);
  assert.throws(() => setBookCover(db, "book", first), /test insert failure/);
  assert.equal(flag(), null);
  db.exec("DROP TRIGGER fail_insert");

  assert.deepEqual(setBookCover(db, "book", first), { contentType: "image/png" });
  assert.equal(flag(), "1");
  assert.deepEqual(getBookCover(db, "book"), { contentType: "image/png", bytes: first });
  db.exec("BEGIN");
  setBookCover(db, "book", replacement);
  assert.deepEqual(getBookCover(db, "book")?.bytes, replacement);
  db.exec("ROLLBACK");
  assert.deepEqual(getBookCover(db, "book")?.bytes, first);

  assert.equal(deleteBookCover(db, "book"), true);
  assert.equal(deleteBookCover(db, "book"), false);
  assert.equal(getBookCover(db, "book"), null);
  assert.equal(flag(), null);
  setBookCover(db, "book", replacement);
  db.exec("DELETE FROM books WHERE id = 'book'");
  assert.equal(getBookCover(db, "book"), null);
});
