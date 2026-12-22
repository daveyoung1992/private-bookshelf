import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { publicUser, revokeUserSessions } from "./auth.ts";
import { cleanLegacyBookData, findUserById, getAdminBook, legacyAccessScope, legacyAgeLimit, withImmediateTransaction } from "./db.ts";
import { assertAdminAccess, atomic, newMember, passwordHash, requireMethod, username as normalizeUsername } from './auth/common.ts';
import { HttpError } from './routes/io.ts';
import type { AccessScope, Book, Policy, Role, User } from "./types.ts";

/** Admin-side mutations. All callers must pass `requireAdmin` first. */

export class AdminInputError extends Error {}

export class DuplicateUsernameError extends AdminInputError {
  readonly code = 'username_exists';

  constructor() {
    super('username already exists');
  }
}

export class LastAdminError extends Error {
  readonly code = "last_admin";

  constructor() {
    super("at least one enabled administrator is required");
  }
}

export type BookInput = {
  title: string;
  author?: string;
  summary?: string;
  language?: string;
  tags?: string[];
  ageMin?: number | null;
  categoryId?: string | null;
  chapterRule?: string | null;
  enabled?: boolean;
  chapters?: Array<{ title: string; text: string }>;
};

export type UserInput = {
  username: string;
  password?: string;
  displayName?: string;
  role?: Role;
  disabled?: boolean;
  policy?: Policy;
  accessScope?: AccessScope;
  ageLimit?: number | null;
  includeUnknown?: boolean;
  allowedBookIds?: string[];
  allowedGroupIds?: string[];
};

const POLICIES: Policy[] = ["all", "age", "allowlist"];
const ROLES: Role[] = ["admin", "member"];

export function str(value: unknown, name: string, max = 2000, required = false): string {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return "";
    throw new AdminInputError(`${name} must be a string`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new AdminInputError(`${name} is required`);
  if ([...trimmed].length > max) throw new AdminInputError(`${name} is too long`);
  return trimmed;
}

export function parseIdList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > 500) {
    throw new AdminInputError(`${field} must be an array of at most 500 items`);
  }
  return [...new Set(value.map((id, i) => str(id, `${field}[${i}]`, 100, true)))];
}

export function requireExistingIds(
  db: DatabaseSync, table: "books" | "book_categories" | "book_groups", ids: string[], field: string,
): void {
  const select = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`);
  if (ids.some((id) => !select.get(id))) throw new AdminInputError(`${field} references an unknown id`);
}

function intOrNull(value: unknown, name: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new AdminInputError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseChapters(value: unknown): Array<{ title: string; text: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 500) {
    throw new AdminInputError("chapters must contain 1 to 500 items");
  }
  return value.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) throw new AdminInputError("invalid chapter");
    const item = entry as Record<string, unknown>;
    const title = str(item.title, `chapters[${index}].title`, 300) || `第 ${index + 1} 章`;
    const text = str(item.text, `chapters[${index}].text`, 100_000, true);
    return { title, text };
  });
}

export function parseBookInput(body: Record<string, unknown>, creating: boolean): BookInput {
  const input: BookInput = {
    title: str(body.title, "title", 300, creating),
    author: body.author === undefined ? undefined : str(body.author, 'author', 300),
    summary: body.summary === undefined ? undefined : str(body.summary, 'summary', 5000),
    language: body.language === undefined ? undefined : str(body.language, 'language', 40) || 'zh-CN',
    ageMin: body.age_min === undefined ? undefined : intOrNull(body.age_min, 'age_min', 0, 120),
    categoryId: body.category_id == null ? body.category_id as null | undefined
      : str(body.category_id, 'category_id', 100, true),
    chapterRule: body.chapter_rule == null ? body.chapter_rule as null | undefined
      : str(body.chapter_rule, 'chapter_rule', 2000),
  };
  if (Array.isArray(body.tags)) {
    if (body.tags.length > 50) throw new AdminInputError("too many tags");
    input.tags = body.tags.map((tag, i) => str(tag, `tags[${i}]`, 100, true));
  } else if (body.tags !== undefined) {
    throw new AdminInputError("tags must be an array of strings");
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new AdminInputError("enabled must be a boolean");
    input.enabled = body.enabled;
  }
  const chapters = parseChapters(body.chapters);
  if (chapters) input.chapters = chapters;
  if (creating && (!input.chapters || input.chapters.length === 0)) {
    throw new AdminInputError("chapters is required with at least one chapter");
  }
  return input;
}

/** Content hash covers metadata that affects rendering + chapter text. */
export function bookContentHash(input: {
  title: string; author: string; summary: string; language: string;
  tags: string[]; ageMin: number | null; chapterRule: string | null;
  chapters: Array<{ title: string; text: string }>;
}, publication?: { bookId: string; version: number }): string {
  const { title, author, summary, language, tags, ageMin, chapterRule, chapters } = input;
  return createHash('sha256').update(JSON.stringify({
    title, author, summary, language, tags, ageMin, chapterRule, chapters, publication,
  })).digest('hex').slice(0, 32);
}

export function createBook(db: DatabaseSync, input: BookInput, publication?: {
  id: string;
  now: string;
  onCreate: (book: Book) => void;
}): Book {
  const merged = {
    title: input.title,
    author: input.author ?? "",
    summary: input.summary ?? "",
    language: input.language ?? "zh-CN",
    tags: input.tags ?? [],
    ageMin: input.ageMin ?? null,
    categoryId: input.categoryId ?? null,
    chapterRule: input.chapterRule ?? null,
    chapters: input.chapters ?? [],
    enabled: input.enabled ?? true,
  };
  const id = publication?.id ?? `book-${randomUUID().slice(0, 8)}`;
  const now = publication?.now ?? new Date().toISOString();
  const hash = bookContentHash(merged);
  return withImmediateTransaction(db, () => {
    if (merged.categoryId !== null) requireExistingIds(db, "book_categories", [merged.categoryId], "category_id");
    db.prepare(`INSERT INTO books
      (id,title,author,summary,language,tags,age_min,category_id,cover_ref,chapter_rule,source_type,content_hash,enabled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, merged.title, merged.author, merged.summary, merged.language,
        JSON.stringify(merged.tags), merged.ageMin, merged.categoryId, null, merged.chapterRule,
        "local", hash, merged.enabled ? 1 : 0, now, now);
    writeChapters(db, id, merged.chapters);
    const book = getAdminBook(db, id)!;
    publication?.onCreate(book);
    return book;
  });
}

export function updateBook(db: DatabaseSync, id: string, input: BookInput): Book {
  return withImmediateTransaction(db, () => {
    const current = getAdminBook(db, id);
    if (!current) throw new AdminInputError("book not found");
    if (input.categoryId != null) requireExistingIds(db, "book_categories", [input.categoryId], "category_id");
    const merged = {
      title: input.title || current.title,
      author: input.author ?? current.author,
      summary: input.summary ?? current.summary,
      language: input.language || current.language,
      tags: input.tags ?? current.tags,
      ageMin: input.ageMin === undefined ? current.ageMin : input.ageMin,
      categoryId: input.categoryId === undefined ? current.categoryId ?? null : input.categoryId,
      chapterRule: input.chapterRule === undefined ? current.chapterRule : input.chapterRule,
      enabled: input.enabled ?? current.enabled,
    };
    const chapters = input.chapters;
    const changed = chapters !== undefined && !sameChapterText(chapters, readChapterText(db, id));
    if (changed) {
      const source = db.prepare('SELECT original_name FROM reading_files WHERE book_id = ?').get(id);
      if (source) throw new AdminInputError(/\.txt$/iu.test(String(source.original_name))
        ? "revise the TXT import to change this book's chapters"
        : 'EPUB chapters must stay aligned with the imported reading file');
    }
    const hash = changed ? bookContentHash({ ...merged, chapters }) : current.contentHash;
    db.prepare(`UPDATE books SET title=?, author=?, summary=?, language=?, tags=?, age_min=?,
      category_id=?, chapter_rule=?, content_hash=?, enabled=?, updated_at=? WHERE id=?`)
      .run(merged.title, merged.author, merged.summary, merged.language,
        JSON.stringify(merged.tags), merged.ageMin, merged.categoryId, merged.chapterRule,
        hash, merged.enabled ? 1 : 0, new Date().toISOString(), id);
    if (changed) replaceBookChapters(db, id, chapters);
    return getAdminBook(db, id)!;
  });
}

/** Unpublish the book and retain its grants and reading state. */
export function disableBook(db: DatabaseSync, id: string): void {
  db.prepare("UPDATE books SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1")
    .run(new Date().toISOString(), id);
}

export function replaceBookChapters(db: DatabaseSync, bookId: string, chapters: Array<{ title: string; text: string }>): void {
  writeChapters(db, bookId, chapters);
  cleanLegacyBookData(db, bookId, 'replace-chapters');
}

export function sameChapterText(a: ReadonlyArray<{ title: string; text: string }>, b: typeof a): boolean {
  return a.length === b.length && a.every(({ title, text }, index) => title === b[index].title && text === b[index].text);
}

function writeChapters(db: DatabaseSync, bookId: string, chapters: Array<{ title: string; text: string }>): void {
  db.prepare("DELETE FROM chapters WHERE book_id = ?").run(bookId);
  const insert = db.prepare(`INSERT INTO chapters
    (id,book_id,ordinal,title,content_ref,content_hash,word_count,text)
    VALUES (?,?,?,?,?,?,?,?)`);
  chapters.forEach((chapter, index) => {
    const chapterId = `ch-${randomUUID().slice(0, 10)}`;
    let count = 0;
    for (let offset = 0; offset < chapter.text.length; count++) {
      offset += chapter.text.codePointAt(offset)! > 0xffff ? 2 : 1;
    }
    insert.run(chapterId, bookId, index + 1, chapter.title,
      `local:${bookId}:${index + 1}`,
      createHash("sha256").update(chapter.text).digest("hex").slice(0, 24),
      count, chapter.text);
  });
}

export function readChapterText(db: DatabaseSync, bookId: string): Array<{ title: string; text: string }> {
  return (db.prepare("SELECT title, text FROM chapters WHERE book_id = ? ORDER BY ordinal")
    .all(bookId) as Array<{ title: string; text: string }>).map((row) => ({ title: row.title, text: row.text }));
}

export function parseUserInput(body: Record<string, unknown>, creating: boolean): UserInput {
  const input: UserInput = {
    username: creating || body.username !== undefined ? normalizeUsername(body.username) : '',
  };
  if (creating || body.password !== undefined) {
    const password = str(body.password, 'password', 200, true);
    if ([...password].length < 8) throw new AdminInputError('password must be at least 8 characters');
    input.password = password;
  }
  if (body.pending !== undefined) throw new AdminInputError('use the approval endpoint to approve members');
  if (body.display_name !== undefined) input.displayName = str(body.display_name, "display_name", 100);
  if (body.role !== undefined) {
    if (!ROLES.includes(body.role as Role)) throw new AdminInputError("invalid role");
    input.role = body.role as Role;
  }
  if (body.policy !== undefined) {
    if (!POLICIES.includes(body.policy as Policy)) throw new AdminInputError("invalid policy");
    input.policy = body.policy as Policy;
  }
  if (body.access_scope !== undefined) {
    if (body.access_scope !== "all" && body.access_scope !== "selected") {
      throw new AdminInputError("invalid access_scope");
    }
    input.accessScope = body.access_scope;
  }
  if (body.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw new AdminInputError("disabled must be a boolean");
    input.disabled = body.disabled;
  }
  if (body.include_unknown !== undefined) {
    if (typeof body.include_unknown !== "boolean") throw new AdminInputError("include_unknown must be a boolean");
    input.includeUnknown = body.include_unknown;
  }
  if (body.age_limit !== undefined) input.ageLimit = intOrNull(body.age_limit, "age_limit", 0, 120);
  if (body.allowed_book_ids !== undefined) input.allowedBookIds = parseIdList(body.allowed_book_ids, "allowed_book_ids");
  if (body.allowed_group_ids !== undefined) input.allowedGroupIds = parseIdList(body.allowed_group_ids, "allowed_group_ids");
  return input;
}

export function resolveAccess(input: UserInput, current?: User) {
  const legacyPolicy = input.accessScope === undefined ? input.policy : undefined;
  const requestedAge = input.ageLimit === undefined ? current?.ageLimit ?? null : input.ageLimit;
  const accessScope = legacyPolicy === undefined
    ? input.accessScope ?? current?.accessScope ?? (current ? legacyAccessScope(current.policy) : input.role === 'admin' ? 'all' : 'selected')
    : legacyAccessScope(legacyPolicy);
  const ageLimit = legacyPolicy === undefined ? requestedAge : legacyAgeLimit(legacyPolicy, requestedAge);
  const includeUnknown = input.includeUnknown ?? current?.includeUnknown ?? false;
  const policy: Policy = accessScope === "selected" ? "allowlist" : ageLimit === null ? "all" : "age";
  if (!accessScope) throw new AdminInputError("access_scope is required to replace an invalid policy");
  return { accessScope, ageLimit, includeUnknown, policy };
}

function validateAdminRole(role: Role, accessScope: AccessScope, ageLimit: number | null): void {
  if (role === "admin" && (accessScope !== "all" || ageLimit !== null)) {
    throw new AdminInputError("admin accounts must have unrestricted access");
  }
}

export function createUser(db: DatabaseSync, input: UserInput): User {
  const role = input.role ?? 'member';
  const access = resolveAccess(input);
  validateAdminRole(role, access.accessScope, access.ageLimit);
  return atomic(db, () => {
    requireMethod(db, 'password');
    const id = newMember(db, normalizeUsername(input.username), input.displayName ?? '', passwordHash(input.password), false);
    db.prepare(`UPDATE users SET role=?, disabled=?, policy=?, access_scope=?, age_limit=?, include_unknown=? WHERE id=?`)
      .run(role, input.disabled ? 1 : 0, access.policy, access.accessScope, access.ageLimit, access.includeUnknown ? 1 : 0, id);
    setUserGrants(db, id, input);
    return findUserById(db, id)!;
  });
}

export function updateUser(db: DatabaseSync, id: string, input: UserInput, config?: import('./config.ts').Config): User {
  return atomic(db, () => {
    const current = findUserById(db, id);
    if (!current) throw new AdminInputError("user not found");
    const resetting = input.password !== undefined;
    let hash = current.passwordHash;
    if (resetting) {
      requireMethod(db, 'password');
      if (!hash) throw new AdminInputError('use account activation to register a new credential');
      hash = passwordHash(input.password);
    }
    const username = input.username ? normalizeUsername(input.username) : current.username;
    if (username !== current.username && db.prepare("SELECT 1 FROM users WHERE username = ? AND id <> ?").get(username, id)) {
      throw new DuplicateUsernameError();
    }
    const role = input.role ?? current.role;
    const disabled = input.disabled ?? current.disabled;
    if (role === 'admin' && current.pending) throw new AdminInputError('approve the member before assigning an administrator role');
    const access = resolveAccess(input, current);
    // Preserve existing administrator policies while checking new restrictions and promotions.
    if (role !== current.role || access.accessScope !== current.accessScope || access.ageLimit !== current.ageLimit) {
      validateAdminRole(role, access.accessScope, access.ageLimit);
    }
    const renamed = username !== current.username;
    db.prepare(`UPDATE users SET username=?, display_name=?, role=?, disabled=?, password_hash=?,
      password_verified_at=CASE WHEN ? THEN NULL ELSE password_verified_at END,
      policy=?, access_scope=?, age_limit=?, include_unknown=? WHERE id=?`)
      .run(username, input.displayName === undefined ? current.displayName : input.displayName || username,
        role, disabled ? 1 : 0, hash, Number(renamed || resetting),
        access.policy, access.accessScope, access.ageLimit, access.includeUnknown ? 1 : 0, id);
    setUserGrants(db, id, input);
    if (current.role === 'admin' || role === 'admin') {
      try { assertAdminAccess(db, config); }
      catch (error) {
        if (error instanceof HttpError && error.status === 409) throw new LastAdminError();
        throw error;
      }
    }
    if (disabled || role !== current.role || renamed || resetting) revokeUserSessions(db, id);
    return findUserById(db, id)!;
  });
}

function setUserGrants(db: DatabaseSync, userId: string, input: UserInput): void {
  if (input.allowedBookIds !== undefined) {
    requireExistingIds(db, "books", input.allowedBookIds, "allowed_book_ids");
    db.prepare("DELETE FROM allowed_books WHERE user_id = ?").run(userId);
    const insert = db.prepare("INSERT OR IGNORE INTO allowed_books (user_id, book_id) VALUES (?,?)");
    for (const id of input.allowedBookIds) insert.run(userId, id);
  }
  if (input.allowedGroupIds !== undefined) {
    requireExistingIds(db, "book_groups", input.allowedGroupIds, "allowed_group_ids");
    db.prepare("DELETE FROM user_group_grants WHERE user_id = ?").run(userId);
    const insert = db.prepare("INSERT OR IGNORE INTO user_group_grants (user_id, group_id) VALUES (?,?)");
    for (const id of input.allowedGroupIds) insert.run(userId, id);
  }
}

export function publicAdminUser(user: User) {
  return {
    ...publicUser(user),
    disabled: user.disabled,
    pending: user.pending ?? false,
    allowed_book_ids: user.allowedBookIds,
    allowed_group_ids: user.allowedGroupIds ?? [],
  };
}
