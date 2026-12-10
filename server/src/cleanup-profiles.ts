import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CleanupInputError, readCleanupRules, type CleanupRule } from "./txt-cleanup.ts";

const MAX_RULES_JSON_BYTES = 64 * 1024;
const PROFILE_FIELDS = ["name", "description", "enabled", "rules"];

export type CleanupProfile = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  rules: CleanupRule[];
  revision: number;
  created_at: string;
  updated_at: string;
};

type ProfileRow = Omit<CleanupProfile, "enabled" | "rules"> & {
  enabled: number;
  rules_json: string;
};

export class CleanupProfileError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readBody(body: unknown, fields: string[]): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).some((key) => !fields.includes(key))) {
    throw new CleanupProfileError(400, "invalid cleanup profile fields");
  }
  return body as Record<string, unknown>;
}

function readName(value: unknown): string {
  if (typeof value !== "string" || value.length > 100 || !value.trim() || !value.isWellFormed()
    || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new CleanupProfileError(400, "name must be a nonempty string of at most 100 characters without control characters");
  }
  return value.trim();
}

function readDescription(value: unknown): string {
  if (typeof value !== "string" || value.length > 1000 || !value.isWellFormed() || value.includes("\0")) {
    throw new CleanupProfileError(400, "description must be a string of at most 1000 characters without NUL");
  }
  return value;
}

function readEnabled(value: unknown): number {
  if (typeof value !== "boolean") throw new CleanupProfileError(400, "enabled must be a boolean");
  return Number(value);
}

function readRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new CleanupProfileError(400, "revision must be a positive safe integer");
  }
  return value;
}

function readRulesJson(value: unknown): string {
  let rules: CleanupRule[];
  try {
    rules = readCleanupRules(value);
  } catch (error) {
    if (error instanceof CleanupInputError) throw new CleanupProfileError(400, error.message);
    throw error;
  }
  if (rules.length === 0) throw new CleanupProfileError(400, 'cleanup profiles require at least one rule');
  const entries = value as Record<string, unknown>[];
  for (const [index, rule] of rules.entries()) {
    if (!rule || Object.keys(entries[index]).some((key) => !Object.hasOwn(rule, key))) {
      throw new CleanupProfileError(400, `invalid cleanup profile rule ${index + 1} fields`);
    }
    if (rule.chapter_ordinal !== null) {
      throw new CleanupProfileError(400, `cleanup profile rule ${index + 1} must have chapter_ordinal set to null`);
    }
    if (rule.regex) {
      // Match the worker's flags. The worker is responsible for running the pattern.
      const flags = `gu${rule.multiline ? "m" : ""}${rule.crossline ? "s" : ""}`;
      try {
        new RegExp(rule.find, flags);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new CleanupProfileError(400, `invalid regex in cleanup rule ${index + 1}`);
      }
    }
  }
  const json = JSON.stringify(rules);
  if (Buffer.byteLength(json) > MAX_RULES_JSON_BYTES) {
    throw new CleanupProfileError(400, `rules JSON exceeds ${MAX_RULES_JSON_BYTES} bytes`);
  }
  return json;
}

function toProfile({ enabled, rules_json, ...row }: ProfileRow): CleanupProfile {
  return { ...row, enabled: enabled === 1, rules: JSON.parse(rules_json) as CleanupRule[] };
}

export class CleanupProfiles {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS cleanup_profiles (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      rules_json TEXT NOT NULL CHECK (length(CAST(rules_json AS BLOB)) <= ${MAX_RULES_JSON_BYTES}
        AND json_valid(rules_json) AND json_type(rules_json) = 'array'),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
  }

  list(): CleanupProfile[] {
    const rows = this.#db.prepare("SELECT * FROM cleanup_profiles ORDER BY created_at, id").all() as ProfileRow[];
    return rows.map(toProfile);
  }

  get(id: string): CleanupProfile {
    const row = this.#db.prepare("SELECT * FROM cleanup_profiles WHERE id = ?").get(id) as ProfileRow | undefined;
    if (!row) throw new CleanupProfileError(404, "cleanup profile not found");
    return toProfile(row);
  }

  create(body: unknown): CleanupProfile {
    const input = readBody(body, PROFILE_FIELDS);
    const name = readName(input.name);
    const description = input.description === undefined ? "" : readDescription(input.description);
    const enabled = input.enabled === undefined ? 1 : readEnabled(input.enabled);
    const rulesJson = readRulesJson(input.rules);
    const now = new Date().toISOString();
    const row = this.#db.prepare(`INSERT INTO cleanup_profiles
      (id, name, description, enabled, rules_json, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?) RETURNING *`)
      .get(randomUUID(), name, description, enabled, rulesJson, now, now) as ProfileRow;
    return toProfile(row);
  }

  update(id: string, body: unknown): CleanupProfile {
    const input = readBody(body, [...PROFILE_FIELDS, "revision"]);
    const revision = readRevision(input.revision);
    const name = input.name === undefined ? null : readName(input.name);
    const description = input.description === undefined ? null : readDescription(input.description);
    const enabled = input.enabled === undefined ? null : readEnabled(input.enabled);
    const rulesJson = input.rules === undefined ? null : readRulesJson(input.rules);
    const row = this.#db.prepare(`UPDATE cleanup_profiles SET
      name = COALESCE(?, name), description = COALESCE(?, description),
      enabled = COALESCE(?, enabled), rules_json = COALESCE(?, rules_json),
      revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? RETURNING *`)
      .get(name, description, enabled, rulesJson, new Date().toISOString(), id, revision) as ProfileRow | undefined;
    if (!row) this.#writeConflict(id);
    return toProfile(row);
  }

  remove(id: string, revision: unknown): void {
    const result = this.#db.prepare("DELETE FROM cleanup_profiles WHERE id = ? AND revision = ?")
      .run(id, readRevision(revision));
    if (!result.changes) this.#writeConflict(id);
  }

  #writeConflict(id: string): never {
    if (!this.#db.prepare("SELECT 1 FROM cleanup_profiles WHERE id = ?").get(id)) {
      throw new CleanupProfileError(404, "cleanup profile not found");
    }
    throw new CleanupProfileError(409, "cleanup profile revision changed");
  }
}
