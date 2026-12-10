import { after, test } from "node:test";
import assert from "node:assert/strict";
import { findUserByUsername, listBooks } from "../src/db.ts";
import { canRead, visibleBooks } from "../src/acl.ts";
import { createDatabase } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import type { Book, User } from "../src/types.ts";

const config = loadConfig({ PBS_DB_PATH: ":memory:", PBS_TTS_PROVIDER: "mock" });
const db = createDatabase(config);
const books = listBooks(db);
const byTitle = (needle: string): Book => {
  const book = books.find((entry) => entry.title.includes(needle));
  assert.ok(book, `seed book containing ${needle} must exist`);
  return book;
};
const user = (username: string): User => {
  const found = findUserByUsername(db, username);
  assert.ok(found, `seed user ${username} must exist`);
  return found;
};

function unitUser(overrides: Partial<User> = {}): User {
  return {
    id: "u", username: "u", passwordHash: "x", displayName: "u", role: "member",
    disabled: false, policy: "all", ageLimit: null, includeUnknown: false,
    allowedBookIds: [], createdAt: "2026-01-01T00:00:00Z", ...overrides,
  };
}

const book = (id: string, ageMin: number | null): Book => ({
  id, title: id, author: "a", summary: "", language: "zh-CN", tags: [], ageMin,
  coverRef: null, chapterRule: null, sourceType: "local", contentHash: "h",
  enabled: true, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
});

test("policy=all sees every enabled book; admin bypasses restrictions", () => {
  const all = [book("a", null), book("b", 6), book("c", 18)];
  assert.deepEqual(visibleBooks(unitUser({ policy: "all" }), all).map((b) => b.id), ["a", "b", "c"]);
  assert.deepEqual(visibleBooks(unitUser({ role: "admin", policy: "allowlist" }), all).map((b) => b.id), ["a", "b", "c"]);
});

test("policy=age hides books above age_limit; unknown-age books hidden by default", () => {
  const all = [book("unknown", null), book("child", 6), book("teen", 16), book("adult", 18)];
  const kid = unitUser({ policy: "age", ageLimit: 10, includeUnknown: false });
  assert.deepEqual(visibleBooks(kid, all).map((b) => b.id), ["child"]);
  const teen = unitUser({ policy: "age", ageLimit: 16, includeUnknown: true });
  assert.deepEqual(visibleBooks(teen, all).map((b) => b.id), ["unknown", "child", "teen"]);
  assert.equal(canRead(kid, book("adult", 18)), false);
  assert.equal(canRead(kid, book("child", 6)), true);
});

test("policy=allowlist only exposes explicitly listed book ids", () => {
  const all = [book("a", null), book("b", 6), book("c", 18)];
  const guest = unitUser({ policy: "allowlist", allowedBookIds: ["b"] });
  assert.deepEqual(visibleBooks(guest, all).map((b) => b.id), ["b"]);
  assert.equal(canRead(guest, book("a", null)), false);
  assert.equal(canRead(guest, book("b", 6)), true);
});

after(() => db.close());

test("seeded users demonstrate the three policies against real books", () => {
  const childBook = byTitle("儿童短篇");
  const adultBook = byTitle("成人随笔");
  const unknownBook = byTitle("小王子风格");

  const admin = user("admin");
  assert.equal(visibleBooks(admin, books).length, 3, "admin sees all books");

  const kid = user("kid");
  assert.ok(visibleBooks(kid, books).some((b) => b.id === childBook.id));
  assert.ok(!visibleBooks(kid, books).some((b) => b.id === adultBook.id));
  assert.ok(!visibleBooks(kid, books).some((b) => b.id === unknownBook.id));

  const teen = user("teen");
  assert.ok(visibleBooks(teen, books).some((b) => b.id === adultBook.id), "age 16 sees 16+ book");
  assert.ok(visibleBooks(teen, books).some((b) => b.id === unknownBook.id), "include_unknown=1");

  const guest = user("guest");
  assert.deepEqual(visibleBooks(guest, books).map((b) => b.id), [childBook.id]);
  assert.equal(canRead(guest, adultBook), false);
});

test("invalid policy fails closed", () => {
  const rogue = unitUser({ policy: "nope" as User["policy"] });
  assert.deepEqual(visibleBooks(rogue, [book("a", null)]), []);
});
