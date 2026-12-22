import type { DatabaseSync } from "node:sqlite";
import { findUserById, getBook, legacyAccessScope, legacyAgeLimit, listBooks } from "./db.ts";
import type { Book, User } from "./types.ts";

/**
 * The single ACL layer. Every book, chapter, cover, analysis, cast and
 * synthesis path MUST go through these functions. Never rely on client-side
 * filtering: "hidden but delivered" is a leak.
 */
export function visibleBooks(user: User, books: Book[] = []): Book[] {
  return books.filter((book) => canRead(user, book));
}

type AccessSubject = Pick<User, "role" | "disabled" | "pending" | "accessScope" | "policy" | "ageLimit" |
  "includeUnknown" | "allowedBookIds" | "allowedGroupIds">;

type AccessDeniedReason = "account_disabled" | "unpublished" | "not_granted" | "age_unknown" | "age_limit";

export function evaluateBookAccess(user: AccessSubject, book: Book) {
  const scope = user.accessScope ?? legacyAccessScope(user.policy);
  const sources: string[] = [];
  if (user.role === "admin") {
    sources.push("admin");
  } else if (scope === "all") {
    sources.push("all");
  } else if (scope === "selected") {
    if (user.allowedBookIds.includes(book.id)) sources.push("direct");
    for (const id of book.groupIds ?? []) {
      if (user.allowedGroupIds?.includes(id)) sources.push(`group:${id}`);
    }
  }

  const ageLimit = user.accessScope === undefined ? legacyAgeLimit(user.policy, user.ageLimit) : user.ageLimit;
  let reason: AccessDeniedReason | null = null;
  if (user.disabled || user.pending) reason = "account_disabled";
  else if (!book.enabled) reason = "unpublished";
  else if (sources.length === 0) reason = "not_granted";
  else if (user.role !== "admin" && ageLimit !== null) {
    if (book.ageMin === null && !user.includeUnknown) reason = "age_unknown";
    if (book.ageMin !== null && book.ageMin > ageLimit) reason = "age_limit";
  }
  return { readable: reason === null, sources, reason };
}

export function canRead(user: User, book: Book): boolean {
  return evaluateBookAccess(user, book).readable;
}

/** Database-backed helpers used by route handlers. */
export function listVisibleBooks(db: DatabaseSync, user: User): Book[] {
  const current = findUserById(db, user.id);
  return current ? visibleBooks(current, listBooks(db)) : [];
}

export function readableBook(db: DatabaseSync, user: User, bookId: string): Book | null {
  const current = findUserById(db, user.id);
  const book = current && getBook(db, bookId);
  return current && book && canRead(current, book) ? book : null;
}
