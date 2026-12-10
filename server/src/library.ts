import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { evaluateBookAccess } from "./acl.ts";
import { parseIdList, parseUserInput, requireExistingIds, resolveAccess, str } from "./admin.ts";
import { findUserById, listAdminBooks, withImmediateTransaction } from "./db.ts";

/** Admin-side catalogue management. Route handlers must require an administrator. */
export class LibraryNotFoundError extends Error {}

type Category = { id: string; name: string };
type BookGroup = { id: string; name: string; book_ids: string[] };
type CategoryInput = { name?: string };
type BookGroupInput = CategoryInput & { bookIds?: string[] };

export function parseCategoryInput(body: Record<string, unknown>, creating: boolean): CategoryInput {
  const name = creating || body.name !== undefined ? str(body.name, "name", 100, true) : undefined;
  return { name };
}

export function parseBookGroupInput(body: Record<string, unknown>, creating: boolean): BookGroupInput {
  return {
    ...parseCategoryInput(body, creating),
    bookIds: body.book_ids === undefined ? undefined : parseIdList(body.book_ids, "book_ids"),
  };
}

export function listCategories(db: DatabaseSync): Category[] {
  return db.prepare("SELECT id, name FROM book_categories ORDER BY name, id").all() as Category[];
}

export function createCategory(db: DatabaseSync, input: CategoryInput): Category {
  const id = `category-${randomUUID()}`;
  const name = str(input.name, "name", 100, true);
  db.prepare("INSERT INTO book_categories (id, name) VALUES (?, ?)").run(id, name);
  return { id, name };
}

export function updateCategory(db: DatabaseSync, id: string, input: CategoryInput): Category {
  const row = db.prepare("UPDATE book_categories SET name = COALESCE(?, name) WHERE id = ? RETURNING id, name")
    .get(input.name ?? null, id) as Category | undefined;
  if (!row) throw new LibraryNotFoundError("category not found");
  return row;
}

export function deleteCategory(db: DatabaseSync, id: string): void {
  const result = db.prepare("DELETE FROM book_categories WHERE id = ?").run(id);
  if (!result.changes) throw new LibraryNotFoundError("category not found");
}

type BookGroupRow = Category & { book_ids: string };
const groupSelect = `SELECT id, name, (SELECT json_group_array(book_id ORDER BY book_id)
  FROM book_group_memberships WHERE group_id = book_groups.id) AS book_ids FROM book_groups`;

function mapGroup(row: BookGroupRow): BookGroup {
  return { id: row.id, name: row.name, book_ids: JSON.parse(row.book_ids) as string[] };
}

export function listBookGroups(db: DatabaseSync): BookGroup[] {
  return (db.prepare(`${groupSelect} ORDER BY name, id`).all() as BookGroupRow[]).map(mapGroup);
}

export function createBookGroup(db: DatabaseSync, input: BookGroupInput): BookGroup {
  const id = `group-${randomUUID()}`;
  const name = str(input.name, "name", 100, true);
  return withImmediateTransaction(db, () => {
    db.prepare("INSERT INTO book_groups (id, name) VALUES (?, ?)").run(id, name);
    if (input.bookIds !== undefined) setGroupBooks(db, id, input.bookIds);
    return mapGroup(db.prepare(`${groupSelect} WHERE id = ?`).get(id) as BookGroupRow);
  });
}

export function updateBookGroup(db: DatabaseSync, id: string, input: BookGroupInput): BookGroup {
  return withImmediateTransaction(db, () => {
    const result = db.prepare("UPDATE book_groups SET name = COALESCE(?, name) WHERE id = ?")
      .run(input.name ?? null, id);
    if (!result.changes) throw new LibraryNotFoundError("book group not found");
    if (input.bookIds !== undefined) setGroupBooks(db, id, input.bookIds);
    return mapGroup(db.prepare(`${groupSelect} WHERE id = ?`).get(id) as BookGroupRow);
  });
}

export function deleteBookGroup(db: DatabaseSync, id: string): void {
  const result = db.prepare("DELETE FROM book_groups WHERE id = ?").run(id);
  if (!result.changes) throw new LibraryNotFoundError("book group not found");
}

export function previewBookAccess(db: DatabaseSync, body: Record<string, unknown>) {
  let current;
  if (body.user_id !== undefined) {
    current = findUserById(db, str(body.user_id, "user_id", 100, true));
    if (!current) throw new LibraryNotFoundError("user not found");
  }
  const input = parseUserInput({
    access_scope: body.access_scope,
    age_limit: body.age_limit,
    include_unknown: body.include_unknown,
    allowed_book_ids: body.allowed_book_ids,
    allowed_group_ids: body.allowed_group_ids,
  }, false);
  if (input.allowedBookIds !== undefined) requireExistingIds(db, "books", input.allowedBookIds, "allowed_book_ids");
  if (input.allowedGroupIds !== undefined) requireExistingIds(db, "book_groups", input.allowedGroupIds, "allowed_group_ids");
  const subject = {
    ...resolveAccess(input, current),
    role: current?.role ?? "member" as const,
    disabled: current?.disabled ?? false,
    allowedBookIds: input.allowedBookIds ?? current?.allowedBookIds ?? [],
    allowedGroupIds: input.allowedGroupIds ?? current?.allowedGroupIds ?? [],
  };
  return {
    books: listAdminBooks(db).map((book) => ({ book_id: book.id, ...evaluateBookAccess(subject, book) })),
  };
}

function setGroupBooks(db: DatabaseSync, id: string, bookIds: string[]): void {
  requireExistingIds(db, "books", bookIds, "book_ids");
  db.prepare("DELETE FROM book_group_memberships WHERE group_id = ?").run(id);
  const insert = db.prepare("INSERT OR IGNORE INTO book_group_memberships (group_id, book_id) VALUES (?, ?)");
  for (const bookId of bookIds) insert.run(id, bookId);
}
