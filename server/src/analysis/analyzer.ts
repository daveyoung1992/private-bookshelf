import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getChapter, getBook, listChapters } from "../db.ts";
import type { AnalysisStatus, CastBinding } from "../types.ts";

/**
 * Server-side analyzer boundary (P3 full implementation).
 *
 * Clients only call ensure/status/get; they never contain prompts, models,
 * dictionaries or analysis SDKs. `analyzerVersion` is part of the cache key so
 * changing the analyzer invalidates per-book results.
 */
export interface Analyzer {
  readonly version: string;
  analyze(input: { bookId: string; contentHash: string; chapters: Array<{ id: string; text: string }> }): Promise<AnalysisOutput>;
}

export type AnalysisOutput = {
  characters: Array<{
    characterId: string;
    displayName: string;
    aliases: string[];
    genderHint: "male" | "female" | "neutral" | "unknown";
    description: string;
  }>;
  segments: Array<{
    chapterId: string;
    ordinal: number;
    startOffset: number;
    endOffset: number;
    characterId: string | null;
    textHash: string;
    isDialogue: boolean;
  }>;
};

export class UnsupportedAnalyzer implements Analyzer {
  readonly version = "unsupported-0";
  async analyze(): Promise<AnalysisOutput> {
    throw new Error("no analyzer configured for this PoC (P3)");
  }
}

/**
 * Rule/dictionary character analyzer (P3 baseline).
 *
 * Deterministic, server-side only: no prompts, models or analysis SDKs. It
 * recognizes speaker hints like `他说：` / `小明道：`, normalizes pronouns to a
 * small cast, marks dialogue spans and slices chapters into segments with
 * stable offsets and text hashes. An LLM-based Analyzer can replace it later
 * without changing the client contract (bump `version` to invalidate caches).
 */

/** Speaker hint followed by a colon, e.g. `他说：`, `小明道：`. */
const SPEAKER_HINT = /([^\s，。！？；：:]{1,10}?)(说|问|答|道|喊|叫|应|回|笑道|说道)[：:]/u;
/** Quoted dialogue without an explicit speaker hint. */
const QUOTED = /[「“”"']/u;

const PRONOUN_CAST: Record<string, { id: string; displayName: string; genderHint: AnalysisOutput["characters"][number]["genderHint"] }> = {
  "他": { id: "male", displayName: "男性角色", genderHint: "male" },
  "她": { id: "female", displayName: "女性角色", genderHint: "female" },
  "它": { id: "neutral", displayName: "其他角色", genderHint: "neutral" },
};

type CharacterAccumulator = AnalysisOutput["characters"][number] & { seen: Set<string> };

export class RulesAnalyzer implements Analyzer {
  readonly version: string;

  constructor(version = "rules-1") {
    this.version = version;
  }

  async analyze(input: Parameters<Analyzer["analyze"]>[0]): Promise<AnalysisOutput> {
    const characters = new Map<string, CharacterAccumulator>();
    const narrator: CharacterAccumulator = {
      characterId: "narrator",
      displayName: "旁白",
      aliases: [],
      genderHint: "neutral",
      description: "叙述性文字的默认角色。",
      seen: new Set(),
    };
    characters.set("narrator", narrator);

    const segments: AnalysisOutput["segments"] = [];
    let ordinal = 0;

    for (const chapter of input.chapters) {
      let cursor = 0;
      for (const rawLine of chapter.text.split("\n")) {
        const foundAt = chapter.text.indexOf(rawLine, cursor);
        const lineStart = foundAt >= 0 ? foundAt : cursor;
        cursor = lineStart + rawLine.length + 1;
        const line = rawLine.trim();
        if (!line) continue;

        // Offsets must point into the ORIGINAL chapter text, not the trimmed
        // line, so client-side slicing with the same indices reproduces text.
        const startOffset = lineStart + rawLine.indexOf(line);
        const endOffset = startOffset + line.length;
        const hint = SPEAKER_HINT.exec(line);
        const isDialogue = !!hint || QUOTED.test(line);
        let characterId: string | null = "narrator";

        if (hint) {
          characterId = this.resolveSpeaker(hint[1]!, characters);
        } else if (isDialogue) {
          characterId = null; // dialogue with no attributable speaker
        }

        segments.push({
          chapterId: chapter.id,
          ordinal: ordinal++,
          startOffset,
          endOffset,
          characterId,
          textHash: createHash("sha256").update(line).digest("hex").slice(0, 16),
          isDialogue,
        });
      }
    }

    return {
      characters: [...characters.values()].map(({ seen: _seen, ...entry }) => entry),
      segments,
    };
  }

  /** Normalize a speaker hint into a stable character id with aliases. */
  private resolveSpeaker(raw: string, characters: Map<string, CharacterAccumulator>): string {
    const name = raw.trim().replace(/^(?:又|也|便|就|才|却|连忙|忽然)+/u, "");
    const pronoun = PRONOUN_CAST[name];
    const id = pronoun?.id ?? `char-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
    const displayName = pronoun?.displayName ?? name;
    const genderHint = pronoun?.genderHint ?? "unknown";
    const existing = characters.get(id);
    if (existing) {
      if (!existing.aliases.includes(name) && name !== displayName) existing.aliases.push(name);
      existing.seen.add(name);
      return id;
    }
    characters.set(id, {
      characterId: id,
      displayName,
      aliases: [],
      genderHint,
      description: `规则识别出的说话人「${name}」。`,
      seen: new Set([name]),
    });
    return id;
  }
}

export type AnalysisJob = {
  id: string;
  bookId: string;
  contentHash: string;
  analyzerVersion: string;
  status: AnalysisStatus;
  error: string | null;
};

/**
 * Idempotent per-book cache lookup. Ready results are shared across users,
 * but all reads still go through `canRead(user, book)` in the route layer.
 */
export function cachedJob(db: DatabaseSync, bookId: string, analyzerVersion: string): AnalysisJob | null {
  const book = getBook(db, bookId);
  if (!book) return null;
  const row = db.prepare(`SELECT * FROM analysis_jobs
    WHERE book_id = ? AND content_hash = ? AND analyzer_version = ? AND status = 'ready'
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(bookId, book.contentHash, analyzerVersion) as Record<string, unknown> | undefined;
  return row ? mapJob(row) : null;
}

export function latestJob(db: DatabaseSync, bookId: string, analyzerVersion: string): AnalysisJob | null {
  // Timestamps can collide. rowid is the stable insertion-order tiebreaker.
  const row = db.prepare(`SELECT jobs.* FROM analysis_jobs AS jobs JOIN books ON books.id = jobs.book_id
    WHERE jobs.book_id = ? AND jobs.content_hash = books.content_hash AND jobs.analyzer_version = ?
    ORDER BY jobs.created_at DESC, jobs.rowid DESC LIMIT 1`)
    .get(bookId, analyzerVersion) as Record<string, unknown> | undefined;
  return row ? mapJob(row) : null;
}

export function analysisJobById(db: DatabaseSync, id: string): AnalysisJob | null {
  const row = db.prepare('SELECT * FROM analysis_jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapJob(row) : null;
}

function mapJob(row: Record<string, unknown>): AnalysisJob {
  return {
    id: String(row.id),
    bookId: String(row.book_id),
    contentHash: String(row.content_hash),
    analyzerVersion: String(row.analyzer_version),
    status: String(row.status) as AnalysisStatus,
    error: row.error === null ? null : String(row.error),
  };
}

/** Queue a placeholder job. P3 wires this to a real worker + analyzer. */
export function ensureAnalysisJob(db: DatabaseSync, bookId: string, userId: string, analyzerVersion: string): AnalysisJob {
  const cached = cachedJob(db, bookId, analyzerVersion);
  if (cached) return cached;
  const pending = latestJob(db, bookId, analyzerVersion);
  if (pending && (pending.status === "queued" || pending.status === "running")) return pending;
  const book = getBook(db, bookId);
  if (!book) throw new Error("book not found");
  const id = `job-${randomUUID().slice(0, 10)}`;
  db.prepare(`INSERT INTO analysis_jobs
    (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
    VALUES (?, ?, ?, ?, 'queued', ?, ?)`)
    .run(id, bookId, book.contentHash, analyzerVersion, userId, new Date().toISOString());
  return analysisJobById(db, id)!;
}

export function analysisResult(db: DatabaseSync, bookId: string): {
  characters: AnalysisOutput["characters"];
  segments: AnalysisOutput["segments"];
} {
  const characters = (db.prepare("SELECT * FROM analysis_characters WHERE book_id = ?")
    .all(bookId) as Array<Record<string, unknown>>).map((row) => ({
      characterId: String(row.character_id),
      displayName: String(row.display_name),
      aliases: JSON.parse(String(row.aliases)) as string[],
      genderHint: String(row.gender_hint) as AnalysisOutput["characters"][number]["genderHint"],
      description: String(row.description),
    }));
  const segments = (db.prepare("SELECT * FROM analysis_segments WHERE book_id = ? ORDER BY chapter_id, ordinal")
    .all(bookId) as Array<Record<string, unknown>>).map((row) => ({
      chapterId: String(row.chapter_id),
      ordinal: Number(row.ordinal),
      startOffset: Number(row.start_offset),
      endOffset: Number(row.end_offset),
      characterId: row.character_id === null ? null : String(row.character_id),
      textHash: String(row.text_hash),
      isDialogue: Number(row.is_dialogue) === 1,
    }));
  return { characters, segments };
}

export function chapterById(db: DatabaseSync, bookId: string, chapterId: string) {
  return listChapters(db, bookId).find((chapter) => chapter.id === chapterId) ?? null;
}

export function chapterText(db: DatabaseSync, bookId: string, ordinal: number): string | null {
  return getChapter(db, bookId, ordinal)?.text ?? null;
}

export function castFor(db: DatabaseSync, userId: string, bookId: string): CastBinding[] {
  const rows = db.prepare("SELECT character_id, voice_id, rate FROM user_cast WHERE user_id = ? AND book_id = ?")
    .all(userId, bookId) as Array<{ character_id: string; voice_id: string; rate: number }>;
  return rows.map((row) => ({ characterId: row.character_id, voiceId: row.voice_id, rate: row.rate }));
}
