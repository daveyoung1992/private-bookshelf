import type { DatabaseSync } from 'node:sqlite';
import { canRead } from '../acl.ts';
import { findUserById, getAdminBook } from '../db.ts';
import type { Book } from '../types.ts';
import type { BookCastPublication } from './book-cast.ts';
import { activeAudioChapterId, audioTableExists, chapterId } from './audio-identity.ts';
import { atomic } from './reading-plan-store.ts';
import { readAdminChapterAudio, type AdminChapterAudio } from './admin-book-audio.ts';
import type { AudioChapterScope, SharedAudio, SharedAudioChapterUsage } from './shared-audio.ts';

const MINUTE = 60_000;
const HALF_LIFE = 24 * 60 * MINUTE;
const PLAY_GRACE = 6 * MINUTE;
const PAUSE_GRACE = 5 * MINUTE;
const WARNING_INTERVAL = 5 * MINUTE;
const CHECK_INTERVAL = 15_000;
const MAX_WINDOW = 6;
const ANALYSIS_LEAD = 3;
// Standard 24 kHz mono PCM16, with a conservative estimate for unseen text.
const BYTES_PER_MS = 48;
const MS_PER_WORD = 300;
const DEFAULT_CHAPTER_MS = 3 * MINUTE;
const LOOKAHEAD_MS = 24_000;
const MIN_CLIP_MS = 400;

type Revision = { book_id: string; content_version: number; cast_revision_id: string };
type Target = Revision & { requested_by: string; chapter_end: number };
type Clip = { source: 'heading' | 'text'; start: number; end: number };
export type InventoryClipTarget = { manifest_id: string; position: number };
type Candidate = { ordinal: number; clip?: InventoryClipTarget; urgent?: boolean };
type Claim = Revision & { requested_by: string } & Candidate;
type Activity = Revision & {
  user_id: string;
  session_id: string;
  ordinal: number;
  sequence: number;
  state: 'playing' | 'paused' | 'completed' | 'stopped';
  rate: number;
  remaining_ms?: number;
  played_ms: number;
  clip?: Clip;
};
type Demand = Target & {
  priority: number; turn_seq: number; played: number; warnings: number; heat_at: number;
  paused: number; registered_hidden: number; allocated_json: string; desired_json: string; evaluate_at: number;
  runnable: number | null;
};
type Position = Omit<Activity, keyof Revision | 'remaining_ms' | 'clip'> & {
  clip_json: string | null; remaining_ms: number | null; seen_at: number; moved_at: number; active_until: number;
  since_warning: number; checked_at: number | null; warned: number; warned_risk: number;
  move_seq: number; served_seq: number; superseded: number;
};
type Chapter = { ordinal: number; words: number };
type Job = Revision & { ordinal: number; status: string; error: string | null; retry_at: number | null; owner: string | null;
  automatic: number | null; inventory_clip_json: string | null; worker_ordinal: number | null };
type ClipPart = Clip & { position: number; indexed?: number };
type Lookahead = { ordinal: number; manifest_id: string; position: number; paused: boolean; reserved: number[];
  parts: Array<ClipPart & { duration: number }> };
type RefillRange = { start: number; reserved: number[] };
type InventoryRow = {
  book_id: string; priority: number; positions: number[]; continuous_ready: number;
  continuous_end: number | null; focus_ordinal: number | null;
  target: number; allocated: number; playable_ms: number | null; next_ordinal: number | null;
  paused: boolean; reason: string | null;
};
type Footprint = { bytes: number; objects?: Map<string, number> };
type Supply = Footprint & {
  complete: boolean; empty: boolean; segments: number; expected: number | null; duration: number | null; manifest: string | null;
};
type WindowTarget = {
  kind: 'active' | 'dormant' | 'first'; position?: Position; chapters: Chapter[];
  future: Chapter[]; lead: number | null; refill?: Chapter;
};
type Window = WindowTarget & { continuous: number; playable: number | null; risk: boolean };
type AnalysisWindow = { active: boolean; current: number[]; audio: number[]; analysis: number[] };
type Plan = {
  book: Demand; heat: number; windows: Window[]; current: Set<number>; jobs: Job[];
  lookahead: Lookahead[]; refills: Map<number, Chapter>; focus: Position | undefined;
  failed: Set<number>; allocated: Set<number>; desired: Set<number>; evaluateAt: number; blocked?: Job;
  candidate: Candidate | null;
  supply: (ordinal: number) => Supply;
};

const validNumber = (value: number, minimum = 0) => Number.isFinite(value) && value >= minimum;
const validInteger = (value: number, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const sameVersion = (a: Revision, b: Revision) => a.content_version === b.content_version && a.cast_revision_id === b.cast_revision_id;
const heatAt = (book: Demand, now: number) => {
  const factor = 2 ** (-Math.max(0, now - book.heat_at) / HALF_LIFE);
  return { played: book.played * factor, warnings: book.warnings * factor };
};
const heatOf = ({ played, warnings }: { played: number; warnings: number }) => played / (30 * MINUTE) + warnings / 2;
const isActive = (p: Position, now: number) => p.active_until > now && p.state !== 'stopped';
const retentionRank = { active: 0, dormant: 1, first: 2 };
const clipKey = ({ manifest_id, position }: InventoryClipTarget) => JSON.stringify({ manifest_id, position });
const reservedCount = (state: Position['state']) => state === 'paused' ? 1 : 2;
const refillRange = (anchors: Array<{ position: number; paused: boolean }>): RefillRange | undefined => anchors.length ? {
  start: Math.min(...anchors.map(({ position, paused }) => position + (paused ? 1 : 2))),
  reserved: [...new Set(anchors.flatMap(({ position, paused }) => paused ? [] : [position, position + 1]))],
} : undefined;

/** Demand and allocation only. The queue creates and owns execution leases. */
export class AudioInventory {
  readonly #db: DatabaseSync;
  readonly #store: SharedAudio;
  readonly #now: () => number;
  #idle?: { until: number; budget: number; dataVersion: number; jobs: string };
  readonly #checkedWindows = new Map<string, { fingerprint: string; until: number; ordinals: Set<number> }>();

  constructor(db: DatabaseSync, store: SharedAudio, now = Date.now) {
    this.#db = db;
    this.#store = store;
    this.#now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS audio_inventory_clock (id INTEGER PRIMARY KEY CHECK (id = 1), sequence INTEGER NOT NULL);
      INSERT OR IGNORE INTO audio_inventory_clock VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS audio_inventory_books (
        book_id TEXT PRIMARY KEY, content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL,
        requested_by TEXT NOT NULL, chapter_end INTEGER NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
        turn_seq INTEGER NOT NULL, played REAL NOT NULL DEFAULT 0, warnings REAL NOT NULL DEFAULT 0,
        heat_at INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, registered_hidden INTEGER NOT NULL DEFAULT 0,
        allocated_json TEXT NOT NULL DEFAULT '[]', desired_json TEXT NOT NULL DEFAULT '[]', evaluate_at INTEGER NOT NULL DEFAULT 0,
        runnable INTEGER
      );
      CREATE TABLE IF NOT EXISTS audio_inventory_positions (
        book_id TEXT NOT NULL REFERENCES audio_inventory_books(book_id) ON DELETE CASCADE,
        user_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, sequence INTEGER NOT NULL,
        state TEXT NOT NULL, rate REAL NOT NULL, remaining_ms REAL, played_ms REAL NOT NULL,
        seen_at INTEGER NOT NULL, moved_at INTEGER NOT NULL, active_until INTEGER NOT NULL,
        since_warning REAL NOT NULL, checked_at INTEGER, warned INTEGER NOT NULL, warned_risk INTEGER NOT NULL,
        move_seq INTEGER NOT NULL, served_seq INTEGER NOT NULL, superseded INTEGER NOT NULL,
        PRIMARY KEY (book_id,user_id,session_id)
      );
      CREATE INDEX IF NOT EXISTS audio_inventory_live_positions ON audio_inventory_positions(book_id,move_seq DESC) WHERE superseded=0;
      CREATE TABLE IF NOT EXISTS audio_inventory_failures (
        book_id TEXT NOT NULL REFERENCES audio_inventory_books(book_id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, manifest TEXT, PRIMARY KEY (book_id,ordinal)
      );
      CREATE TABLE IF NOT EXISTS audio_inventory_protected (
        book_id TEXT NOT NULL, content_version INTEGER NOT NULL, cast_revision_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL, PRIMARY KEY (book_id,content_version,cast_revision_id,ordinal)
      );
      CREATE TRIGGER IF NOT EXISTS audio_inventory_remove_book_state AFTER DELETE ON audio_inventory_books BEGIN
        DELETE FROM audio_inventory_positions WHERE book_id=OLD.book_id;
        DELETE FROM audio_inventory_failures WHERE book_id=OLD.book_id;
        DELETE FROM audio_inventory_protected WHERE book_id=OLD.book_id;
      END;
    `);
    atomic(db, () => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('audio_inventory_positions') WHERE name='clip_json'").get()) {
        db.exec('ALTER TABLE audio_inventory_positions ADD COLUMN clip_json TEXT');
      }
    });
    if (audioTableExists(db, 'books')) db.exec(`
      CREATE TRIGGER IF NOT EXISTS audio_inventory_deleted_book AFTER DELETE ON books BEGIN
        DELETE FROM audio_inventory_books WHERE book_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS audio_inventory_updated_book AFTER UPDATE OF enabled,content_version ON books BEGIN
        DELETE FROM audio_inventory_books WHERE book_id=NEW.id AND
          (content_version<>NEW.content_version OR (OLD.enabled=1 AND NEW.enabled=0));
        UPDATE audio_inventory_books SET registered_hidden=0 WHERE book_id=NEW.id AND NEW.enabled=1 AND registered_hidden=1;
      END;
    `);
    if (audioTableExists(db, 'users')) db.exec(`
      CREATE TRIGGER IF NOT EXISTS audio_inventory_deleted_user AFTER DELETE ON users BEGIN
        DELETE FROM audio_inventory_books WHERE requested_by=OLD.id;
        DELETE FROM audio_inventory_positions WHERE user_id=OLD.id;
        UPDATE audio_inventory_books SET evaluate_at=0;
      END;
    `);
  }

  register(target: Target): void {
    if (!target.book_id || !target.cast_revision_id || !target.requested_by ||
        !validInteger(target.content_version, 1) || !validInteger(target.chapter_end, 1)) return;
    atomic(this.#db, () => {
      const previous = this.#book(target.book_id);
      if (previous && sameVersion(previous, target)) {
        if (previous.requested_by !== target.requested_by || previous.chapter_end !== target.chapter_end) {
          this.#db.prepare('UPDATE audio_inventory_books SET requested_by=?,chapter_end=?,evaluate_at=0 WHERE book_id=?')
            .run(target.requested_by, target.chapter_end, target.book_id);
          this.#idle = undefined;
        }
        return;
      }
      if (previous) this.#deleteBook(target.book_id);
      // An administrator can explicitly seed an unlisted book before making it available to readers.
      const hidden = audioTableExists(this.#db, 'books') && this.#db.prepare('SELECT enabled FROM books WHERE id=?')
        .get(target.book_id)?.enabled === 0;
      this.#db.prepare(`INSERT INTO audio_inventory_books
        (book_id,content_version,cast_revision_id,requested_by,chapter_end,turn_seq,heat_at,paused,registered_hidden)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(target.book_id, target.content_version, target.cast_revision_id, target.requested_by,
          target.chapter_end, this.#sequence(), this.#now(), previous?.paused ?? 0, Number(hidden));
      this.#idle = undefined;
    });
  }

  /** Called after manifest inheritance, inside the publication transaction. */
  inherit(next: BookCastPublication, previous: BookCastPublication): void {
    if (previous.book_id !== next.book_id || previous.content_version !== next.content_version ||
        previous.analysis_revision_id !== next.analysis_revision_id || previous.cast_revision_id === next.cast_revision_id) return;
    const db = this.#db;
    atomic(db, () => {
      const book = this.#book(next.book_id);
      if (!book || !sameVersion(book, previous) || !this.#current({ ...book, ...next })) return;
      db.prepare(`UPDATE audio_inventory_books SET cast_revision_id=?, allocated_json='[]', desired_json='[]', runnable=NULL
        WHERE book_id=?`).run(next.cast_revision_id, next.book_id);
      db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=?').run(next.book_id);
      db.prepare(`UPDATE audio_inventory_protected SET cast_revision_id=? WHERE book_id=? AND content_version=? AND cast_revision_id=?`)
        .run(next.cast_revision_id, next.book_id, previous.content_version, previous.cast_revision_id);
      // A segment number is portable only if the new publication inherited the very same plan.
      if (audioTableExists(db, 'tts_audio_manifests')) db.prepare(`UPDATE audio_inventory_positions AS p SET clip_json=(
        SELECT json_object('manifest_id',m.id,'position',json_extract(p.clip_json,'$.position'))
        FROM tts_audio_manifests old JOIN tts_audio_manifests m ON m.plan_id=old.plan_id AND m.format=old.format
        WHERE old.id=json_extract(p.clip_json,'$.manifest_id') AND old.cast_revision_id=?
          AND m.book_id=p.book_id AND m.chapter_ordinal=p.ordinal AND m.cast_revision_id=? AND m.state='active')
        WHERE book_id=? AND clip_json IS NOT NULL`).run(previous.cast_revision_id, next.cast_revision_id, next.book_id);
      this.#invalidate(next.book_id);
    });
  }

  activity(input: Activity, repair?: () => void, recoveredAt?: number): void {
    if (!input.user_id || !input.session_id || !validInteger(input.ordinal, 1) || !validInteger(input.sequence) ||
        !validNumber(input.rate, 0.25) || input.rate > 5 || !validNumber(input.played_ms) ||
        (input.remaining_ms !== undefined && !validNumber(input.remaining_ms))) return;
    atomic(this.#db, () => {
      const db = this.#db;
      if (audioTableExists(db, 'chapters') && !db.prepare('SELECT 1 FROM chapters WHERE book_id=? AND ordinal=?')
        .get(input.book_id, input.ordinal)) return;
      if (audioTableExists(db, 'books')) {
        const catalogBook = getAdminBook(db, input.book_id);
        if (!catalogBook || !this.#canRead(catalogBook, input.user_id)) return;
      }
      const dormant = input.state === 'paused' && recoveredAt !== undefined;
      if (dormant && db.prepare(`SELECT 1 FROM audio_inventory_positions WHERE book_id=? AND superseded=0 AND seen_at>=?`)
        .get(input.book_id, recoveredAt)) return;
      let book = this.#book(input.book_id);
      if (!book || !sameVersion(book, input) || !this.#current(book)) {
        if (!repair || (input.state !== 'playing' && !dormant)) return;
        repair();
        book = this.#book(input.book_id);
        if (!book || !sameVersion(book, input) || !this.#current(book)) return;
      }
      if (input.ordinal > book.chapter_end) return;
      const key = [input.book_id, input.user_id, input.session_id] as const;
      const previous = db.prepare('SELECT * FROM audio_inventory_positions WHERE book_id=? AND user_id=? AND session_id=?')
        .get(...key) as Position | undefined;
      if (previous && (previous.superseded || input.sequence <= previous.sequence)) return;
      if (dormant) {
        db.prepare(`UPDATE audio_inventory_positions SET superseded=1 WHERE book_id=? AND user_id=? AND session_id<>? AND superseded=0`)
          .run(...key);
        this.#savePosition(input.book_id, { ...input, clip_json: null, remaining_ms: null, played_ms: 0,
          seen_at: recoveredAt, moved_at: recoveredAt, active_until: recoveredAt, since_warning: 0,
          checked_at: null, warned: 0, warned_risk: 0, move_seq: this.#sequence(), served_seq: 0, superseded: 0 });
        this.#invalidate(input.book_id);
        return;
      }
      if (!previous && input.state !== 'playing') return;
      const now = this.#now();
      const played = previous?.state === 'playing' && previous.active_until > now
        ? Math.min(input.played_ms, Math.max(0, now - previous.seen_at)) : 0;
      const entered = input.state === 'playing' && (!previous || previous.state !== 'playing' || previous.ordinal !== input.ordinal ||
        (previous.active_until <= now && input.played_ms > 0));
      const seek = input.state === 'playing' && input.played_ms === 0 && previous?.ordinal === input.ordinal &&
        previous.remaining_ms != null && input.remaining_ms !== undefined && Math.abs(previous.remaining_ms - input.remaining_ms) >= 1_000;
      const clip = input.state === 'playing' && input.clip !== undefined ? this.#bindClip(book, input.ordinal, input.clip) : null;
      const clipChanged = clip !== null && (clip !== previous?.clip_json || previous.active_until <= now);
      const moved = entered || seek || played > 0 || clipChanged;
      const newWindow = !previous || previous.active_until <= now || previous.ordinal !== input.ordinal || seek;
      const ordinal = moved || input.state === 'playing' ? input.ordinal : previous?.ordinal ?? input.ordinal;
      // Retain the last audible segment through a short pause and clip-less heartbeats.
      const clip_json = input.state === 'playing' && input.clip !== undefined ? clip
        : ((input.state === 'paused' && input.ordinal === previous?.ordinal) ||
          (input.state === 'playing' && !entered && !newWindow)) ? previous?.clip_json ?? null : null;
      const priorRemaining = ordinal === previous?.ordinal && previous.remaining_ms != null
        ? Math.max(0, previous.remaining_ms - played * previous.rate) : null;
      const session = {
        ...input, ordinal, clip_json, remaining_ms: moved || priorRemaining === null ? input.remaining_ms ?? priorRemaining : priorRemaining,
        played_ms: (previous?.played_ms ?? 0) + played, since_warning: (previous?.since_warning ?? 0) + played,
        moved_at: moved ? now : previous?.moved_at ?? now, seen_at: now,
        move_seq: moved ? this.#sequence() : previous?.move_seq ?? 0, served_seq: previous?.served_seq ?? 0,
        active_until: input.state === 'stopped' || (input.state === 'completed' && ordinal === book.chapter_end) ? now
          : input.state === 'playing' ? moved ? now + PLAY_GRACE : previous?.active_until ?? now
          : previous?.active_until && previous.active_until > now && previous.state !== input.state ? now + PAUSE_GRACE
          : previous?.active_until ?? now,
        checked_at: previous?.checked_at ?? null, warned: previous?.warned ?? 0, warned_risk: previous?.warned_risk ?? 0,
        superseded: 0,
      } satisfies Position;
      if (!previous) db.prepare(`UPDATE audio_inventory_positions SET superseded=1
        WHERE book_id=? AND user_id=? AND superseded=0`).run(input.book_id, input.user_id);
      const heat = heatAt(book, now);
      const oldLevel = this.#heatTarget(heatOf(heat));
      heat.played += played;
      const check = input.state === 'playing' && (entered || seek || (clipChanged && !book.priority) ||
        (played > 0 && now - (session.checked_at ?? -Infinity) >= CHECK_INTERVAL));
      let warning = false;
      if (check) {
        const supply = this.#supplies(book);
        const future = this.#chapters(book, session.ordinal, MAX_WINDOW);
        const window = this.#window(this.#activeTarget(session, future, heatOf(heat), supply, this.#leadTime(book)), supply);
        const current = supply(ordinal);
        const lookahead = !current.complete ? this.#lookahead(book, [session], now) : [];
        const nearGap = lookahead.some(window => this.#firstClipGap(book, lookahead, window));
        const low = nearGap || (ordinal < book.chapter_end && (current.empty || window.continuous < window.chapters.length || window.risk));
        warning = low && (newWindow || !session.warned || session.since_warning >= WARNING_INTERVAL ||
          (nearGap && clipChanged && !book.priority) || (window.risk && !session.warned_risk));
        session.checked_at = now;
        if (newWindow || !low) {
          session.warned = 0;
          session.warned_risk = 0;
        }
        if (warning) {
          session.warned = 1;
          session.warned_risk ||= Number(window.risk);
          session.since_warning = 0;
          heat.warnings += 1;
        }
      }
      const newRound = !!book.priority && (entered || seek) && !db.prepare(`SELECT 1 FROM audio_inventory_positions
        WHERE book_id=? AND superseded=0 AND active_until>? LIMIT 1`).get(input.book_id, now);
      this.#savePosition(input.book_id, session);
      if (played || warning || newRound) db.prepare(`UPDATE audio_inventory_books SET played=?,warnings=?,heat_at=?,
        priority=?,turn_seq=? WHERE book_id=?`).run(heat.played, heat.warnings, now,
        (newRound ? 0 : book.priority) + Number(warning), (warning || newRound) ? this.#sequence() : book.turn_seq, input.book_id);
      if (entered || seek || warning || oldLevel !== this.#heatTarget(heatOf(heat)) ||
          clip_json !== (previous?.clip_json ?? null) || clipChanged || input.state !== previous?.state || input.rate !== previous?.rate) {
        if (isActive(session, now)) db.prepare('INSERT OR IGNORE INTO audio_inventory_protected VALUES(?,?,?,?)')
          .run(book.book_id, book.content_version, book.cast_revision_id, ordinal);
        this.#invalidate(book.book_id);
      }
    });
  }

  next(): Claim | null {
    return atomic(this.#db, () => {
      const now = this.#now();
      const budget = this.#store.inventoryBudget();
      const dataVersion = Number(this.#db.prepare('PRAGMA data_version').get()?.data_version);
      const jobs = this.#jobs();
      const jobState = JSON.stringify(jobs);
      if (this.#idle && this.#idle.until > now && this.#idle.budget === budget && this.#idle.dataVersion === dataVersion &&
          this.#idle.jobs === jobState) return null;
      const plans = this.#plans(now, budget, jobs, true);
      const candidates = plans.flatMap(({ book, candidate }) => candidate === null ? [] : [{ book, ...candidate }]);
      candidates.sort((a, b) => Number(!!b.urgent) - Number(!!a.urgent) ||
        b.book.priority - a.book.priority || a.book.turn_seq - b.book.turn_seq ||
        a.book.book_id.localeCompare(b.book.book_id));
      const candidate = candidates[0];
      if (!candidate) {
        this.#idle = { budget, dataVersion, jobs: jobState,
          until: plans.reduce((time, p) => Math.min(time, p.evaluateAt), now + CHECK_INTERVAL) };
        return null;
      }
      this.#idle = undefined;
      const { book_id, content_version, cast_revision_id, requested_by } = candidate.book;
      const { ordinal, clip, urgent } = candidate;
      return { book_id, content_version, cast_revision_id, requested_by, ordinal, ...(clip && { clip }), ...(urgent && { urgent }) };
    });
  }

  /** Read just this book's targets, independent of allocations, queue state and completed analysis. */
  analysisWindow(bookId: string): AnalysisWindow | null {
    return this.#readOnly(() => {
      const book = this.#book(bookId);
      if (!book || !this.#current(book)) return null;
      if (book.paused) return { active: false, current: [], audio: [], analysis: [] };
      const targets = this.#targets(book, this.#positions(book).valid, this.#now(), this.#supplies(book), ANALYSIS_LEAD);
      const current = new Set<number>();
      const audio = new Set<number>();
      const analysis = new Set<number>();
      for (const { kind, position, chapters, future } of targets) {
        for (const chapter of chapters) audio.add(chapter.ordinal);
        if (kind === 'dormant') continue;
        if (position) {
          current.add(position.ordinal);
          analysis.add(position.ordinal);
        }
        // Reclaiming a first chapter does not change the initial analysis horizon.
        const count = kind === 'first' ? 1 : chapters.length;
        for (const chapter of future.slice(0, count + ANALYSIS_LEAD)) analysis.add(chapter.ordinal);
      }
      for (const ordinal of current) audio.delete(ordinal);
      const sorted = (values: Set<number>) => [...values].sort((a, b) => a - b);
      return { active: current.size > 0, current: sorted(current), audio: sorted(audio), analysis: sorted(analysis) };
    });
  }

  wanted(bookId: string, ordinal: number): boolean {
    return atomic(this.#db, () => {
      const now = this.#now();
      const book = this.#book(bookId);
      if (!book || book.paused || !this.#current(book) || this.#db.prepare('SELECT 1 FROM audio_inventory_failures WHERE book_id=? AND ordinal=?')
        .get(bookId, ordinal)) return false;
      // Temporary capacity loss does not obsolete a queued or waiting job. Only a fresh claim needs an allocation.
      const { valid, invalid } = this.#positions(book);
      const manifest = valid.some(p => p.ordinal === ordinal && p.clip_json && isActive(p, now))
        ? this.#store.currentChapter({ ...book, chapter_ordinal: ordinal })?.manifest_id : undefined;
      if (manifest && this.#refillRange(valid, ordinal, manifest, now)) return true;
      // Cleanup can run after allocation, even while a cached check is still fresh.
      const stillWanted = () => valid.some(p => isActive(p, now)) || !this.#store.isReclaimed({ ...book, chapter_ordinal: ordinal });
      if (book.evaluate_at > now && invalid.length === 0) {
        if ((JSON.parse(book.desired_json) as number[]).includes(ordinal)) return stillWanted();
        // The final write can satisfy a dormant refill before its worker releases the lease.
        if (valid[0]?.state !== 'paused' || valid[0].ordinal !== ordinal || valid.some(p => isActive(p, now))) return false;
      }
      const fingerprint = JSON.stringify([book.content_version, book.cast_revision_id, book.chapter_end, book.priority,
        valid.map(p => [p.user_id, p.session_id, p.ordinal, p.rate, p.state, isActive(p, now)])]);
      const cached = this.#checkedWindows.get(bookId);
      if (cached && cached.until > now && cached.fingerprint === fingerprint) return cached.ordinals.has(ordinal) && stillWanted();
      // Several segment boundaries can pass before the scheduler refreshes a changed book.
      const windows = this.#targets(book, valid, now, this.#supplies(book));
      const ordinals = new Set(windows.flatMap(({ chapters, refill }) =>
        refill ? [refill.ordinal, ...chapters.map(ch => ch.ordinal)] : chapters.map(ch => ch.ordinal)));
      if (this.#checkedWindows.size >= 16) this.#checkedWindows.clear();
      this.#checkedWindows.set(bookId, { fingerprint, until: now + CHECK_INTERVAL, ordinals });
      return ordinals.has(ordinal) && stillWanted();
    });
  }

  clearFailure(bookId: string, ordinal?: number): void {
    atomic(this.#db, () => {
      if (ordinal === undefined) {
        this.#db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=?').run(bookId);
      } else {
        this.#db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=? AND ordinal=?').run(bookId, ordinal);
      }
      this.#invalidate(bookId);
    });
  }

  /** Explicit deletion has already persisted its reclaim marker in SharedAudio.
   * Drop stale allocation/failure state so a cold book stays dormant across polls and restarts. */
  chapterReclaimed(chapter: AudioChapterScope): void {
    atomic(this.#db, () => {
      const book = this.#book(chapter.book_id);
      if (!book || book.content_version !== chapter.content_version) return;
      this.#db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=? AND ordinal=?')
        .run(chapter.book_id, chapter.chapter_ordinal);
      this.#db.prepare('DELETE FROM audio_inventory_protected WHERE book_id=? AND content_version=? AND ordinal=?')
        .run(chapter.book_id, chapter.content_version, chapter.chapter_ordinal);
      this.#invalidate(chapter.book_id);
    });
  }

  playingClip(bookId: string): { ordinal: number; clip_json: string } | undefined {
    return this.#db.prepare(`SELECT ordinal,clip_json FROM audio_inventory_positions WHERE book_id=?
      AND superseded=0 AND state='playing' AND active_until>? AND clip_json IS NOT NULL ORDER BY move_seq DESC LIMIT 1`)
      .get(bookId, this.#now()) as { ordinal: number; clip_json: string } | undefined;
  }

  forwardRange(bookId: string, ordinal: number, manifestId: string): RefillRange | undefined {
    const book = this.#book(bookId);
    return book && this.#refillRange(this.#positions(book).valid, ordinal, manifestId, this.#now());
  }

  #refillRange(positions: Position[], ordinal: number, manifestId: string, now: number): RefillRange | undefined {
    const active = positions.filter(p => isActive(p, now));
    const selected = active.length ? active : positions.slice(0, 1).filter(p => p.state === 'paused');
    return refillRange(selected.flatMap(p => {
      if (p.ordinal !== ordinal || !p.clip_json || (p.state !== 'playing' && p.state !== 'paused')) return [];
      const { position, manifest_id } = JSON.parse(p.clip_json) as InventoryClipTarget;
      return manifest_id === manifestId ? [{ position, paused: p.state === 'paused' }] : [];
    }));
  }

  hasClipGap(bookId: string): boolean {
    return atomic(this.#db, () => {
      const book = this.#book(bookId);
      if (!book || book.paused || !this.#current(book)) return false;
      const windows = this.#lookahead(book, this.#positions(book).valid, this.#now());
      const manual = this.#manualWorker(this.#jobs(bookId));
      return windows.some(window => window.ordinal !== manual?.worker_ordinal && this.#firstClipGap(book, windows, window));
    });
  }

  wantedClip(bookId: string, ordinal: number, target: InventoryClipTarget, inFlight = false): boolean {
    return atomic(this.#db, () => {
      const book = this.#book(bookId);
      if (!book || book.paused || !this.#current(book)) return false;
      const windows = this.#lookahead(book, this.#positions(book).valid.filter(p => p.ordinal === ordinal), this.#now());
      const matches = windows.filter(window => window.manifest_id === target.manifest_id);
      if (matches.some(window => window.reserved.includes(target.position))) return inFlight;
      return matches.some(window => window.parts.some(part => part.position === target.position));
    });
  }

  finish(bookId: string, ordinal: number, outcome: 'ready' | 'failed' | 'obsolete', clip?: InventoryClipTarget): void {
    atomic(this.#db, () => {
      const book = this.#book(bookId);
      if (!book || !this.#current(book) || !validInteger(ordinal, 1) || ordinal > book.chapter_end) return;
      const db = this.#db;
      const supply = this.#supplies(book);
      if (!clip && outcome === 'failed') db.prepare(`INSERT INTO audio_inventory_failures VALUES(?,?,?)
        ON CONFLICT(book_id,ordinal) DO UPDATE SET manifest=excluded.manifest`).run(bookId, ordinal, supply(ordinal).manifest);
      if (!clip && outcome === 'ready') db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=? AND ordinal=?').run(bookId, ordinal);
      this.#invalidate(bookId);
      const sequence = this.#sequence();
      db.prepare('UPDATE audio_inventory_books SET turn_seq=? WHERE book_id=?').run(sequence, bookId);
      for (const { position, chapters } of this.#targets(book, this.#positions(book).valid, this.#now(), supply)) {
        if (position && (position.ordinal === ordinal || (!clip && chapters.some(chapter => chapter.ordinal === ordinal)))) db.prepare(`UPDATE audio_inventory_positions
          SET served_seq=? WHERE book_id=? AND user_id=? AND session_id=?`).run(sequence, bookId, position.user_id, position.session_id);
      }
    });
  }

  setPaused(bookId: string, paused: boolean): void {
    atomic(this.#db, () => {
      const book = this.#book(bookId);
      if (!book || Boolean(book.paused) === paused) return;
      this.#db.prepare('UPDATE audio_inventory_books SET paused=?,turn_seq=? WHERE book_id=?')
        .run(Number(paused), this.#sequence(), bookId);
      this.#invalidate(bookId);
    });
  }

  #readOnly<T>(read: () => T): T {
    // Checking durations or availability can repair stale storage metadata.
    this.#db.exec('SAVEPOINT read_audio_inventory');
    try {
      return read();
    } finally {
      this.#db.exec('ROLLBACK TO read_audio_inventory; RELEASE read_audio_inventory');
    }
  }

  list(): InventoryRow[] {
    return this.#readOnly(() => this.#plans(this.#now(), this.#store.inventoryBudget(), this.#jobs(), false)
      .map(plan => this.#snapshot(plan)));
  }

  /** Estimate this book alone. Reuse the board's index without verifying or repairing media files. */
  book(bookId: string, chapters?: readonly AdminChapterAudio[]): InventoryRow | null {
    return this.#readOnly(() => {
      const book = this.#book(bookId);
      if (!book) return null;
      const index = chapters ?? readAdminChapterAudio(this.#db, bookId, book.content_version, book.cast_revision_id);
      const [plan] = this.#plans(this.#now(), this.#store.inventoryBudget(), this.#jobs(bookId), false, { book, index });
      return plan ? this.#snapshot(plan) : null;
    });
  }

  #snapshot(plan: Plan): InventoryRow {
    const { book, windows, blocked, candidate, focus } = plan;
    const playable = windows.flatMap(window => window.playable ?? []);
    const missing = [...plan.desired].filter(n => !plan.supply(n).complete);
    const reason = book.paused ? 'paused' : blocked ? (blocked.automatic ? blocked.error ?? blocked.status : 'regeneration_overlap')
      : candidate !== null || !missing.length ? null : missing.some(n => !plan.failed.has(n)) ? 'capacity' : 'failed';
    return {
      book_id: book.book_id, priority: book.priority,
      positions: [...new Set(windows.flatMap(window => window.position?.ordinal ?? []))].sort((a, b) => a - b),
      continuous_ready: Math.min(...windows.map(window => window.continuous)),
      continuous_end: this.#continuousEnd(book, focus, plan.supply), focus_ordinal: focus?.ordinal ?? null,
      target: plan.desired.size, allocated: plan.allocated.size,
      playable_ms: playable.length ? Math.min(...playable) : null,
      next_ordinal: candidate?.ordinal ?? null, paused: Boolean(book.paused), reason,
    };
  }

  #invalidate(bookId: string) {
    this.#db.prepare('UPDATE audio_inventory_books SET evaluate_at=0 WHERE book_id=? AND evaluate_at<>0').run(bookId);
    this.#checkedWindows.delete(bookId);
    this.#idle = undefined;
  }

  #book(bookId: string): Demand | undefined {
    return this.#db.prepare('SELECT * FROM audio_inventory_books WHERE book_id=?').get(bookId) as Demand | undefined;
  }

  #sequence(): number {
    return Number(this.#db.prepare('UPDATE audio_inventory_clock SET sequence=sequence+1 WHERE id=1 RETURNING sequence').get()?.sequence);
  }

  #deleteBook(bookId: string) {
    this.#db.prepare('DELETE FROM audio_inventory_books WHERE book_id=?').run(bookId);
    this.#checkedWindows.delete(bookId);
  }

  #current(book: Demand) {
    const db = this.#db;
    if (audioTableExists(db, 'books') && !db.prepare('SELECT 1 FROM books WHERE id=? AND content_version=? AND (enabled=1 OR ?=1)')
      .get(book.book_id, book.content_version, book.registered_hidden)) return false;
    if (audioTableExists(db, 'book_cast_revisions') && !db.prepare(`SELECT 1 FROM book_cast_revisions
      WHERE book_id=? AND id=? AND content_version=? AND state='published'`).get(book.book_id, book.cast_revision_id, book.content_version)) return false;
    if (audioTableExists(db, 'users') && !db.prepare("SELECT 1 FROM users WHERE id=? AND disabled=0 AND pending=0 AND role='admin'")
      .get(book.requested_by)) return false;
    return true;
  }

  #canRead(book: Book, userId: string) {
    if (!audioTableExists(this.#db, 'users')) return true;
    const user = findUserById(this.#db, userId);
    return !!user && !user.disabled && canRead(user, book);
  }

  #positions(book: Demand) {
    const rows = this.#db.prepare(`SELECT * FROM audio_inventory_positions
      WHERE book_id=? AND superseded=0 ORDER BY move_seq DESC`).all(book.book_id) as unknown as Position[];
    const catalogBook = rows.length && audioTableExists(this.#db, 'books') ? getAdminBook(this.#db, book.book_id) : null;
    const valid: Position[] = [];
    const invalid: Position[] = [];
    for (const row of rows) {
      const accepted = row.ordinal <= book.chapter_end && (!catalogBook || this.#canRead(catalogBook, row.user_id));
      (accepted ? valid : invalid).push(row);
    }
    return { valid, invalid };
  }

  #savePosition(bookId: string, p: Position) {
    this.#db.prepare(`INSERT INTO audio_inventory_positions
      (book_id,user_id,session_id,ordinal,sequence,state,rate,remaining_ms,played_ms,seen_at,moved_at,active_until,
        since_warning,checked_at,warned,warned_risk,move_seq,served_seq,superseded,clip_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(book_id,user_id,session_id) DO UPDATE SET ordinal=excluded.ordinal,sequence=excluded.sequence,
      state=excluded.state,rate=excluded.rate,remaining_ms=excluded.remaining_ms,played_ms=excluded.played_ms,
      seen_at=excluded.seen_at,moved_at=excluded.moved_at,active_until=excluded.active_until,since_warning=excluded.since_warning,
      checked_at=excluded.checked_at,warned=excluded.warned,warned_risk=excluded.warned_risk,move_seq=excluded.move_seq,clip_json=excluded.clip_json`)
      .run(bookId, p.user_id, p.session_id, p.ordinal, p.sequence, p.state, p.rate, p.remaining_ms, p.played_ms,
        p.seen_at, p.moved_at, p.active_until, p.since_warning, p.checked_at, p.warned, p.warned_risk, p.move_seq, p.served_seq,
        p.superseded, p.clip_json);
  }

  #chapters(book: Demand, after: number, limit: number): Chapter[] {
    if (audioTableExists(this.#db, 'chapters')) return this.#db.prepare(`SELECT ordinal, word_count AS words FROM chapters
      WHERE book_id=? AND ordinal>? AND ordinal<=? ORDER BY ordinal LIMIT ?`)
      .all(book.book_id, after, book.chapter_end, limit) as unknown as Chapter[];
    return Array.from({ length: Math.min(limit, book.chapter_end - after) }, (_, index) => ({ ordinal: after + index + 1, words: 0 }));
  }

  #continuousEnd(book: Demand, focus: Position | undefined, supply: Plan['supply']): number | null {
    let end: number | null = null;
    const nearby = this.#chapters(book, focus?.ordinal ?? 0, MAX_WINDOW);
    for (const { ordinal } of nearby) {
      if (!supply(ordinal).complete) return end;
      end = ordinal;
    }
    const db = this.#db;
    if (end === null || end >= book.chapter_end || nearby.length < MAX_WINDOW ||
        !audioTableExists(db, 'chapters') || !audioTableExists(db, 'shared_audio_files')) return end;
    // Bound physical verification during admin polling. The distant suffix uses the storage index and stops at the first gap.
    const active = activeAudioChapterId(db, '?1', '?2', '?3', 'ch.ordinal');
    const manifests = audioTableExists(db, 'tts_manifest_entries');
    const indexed = `f.name=s.hash AND f.bytes=s.bytes AND coalesce(media.status,'')<>'corrupt'`;
    const legacy = `(c.expected IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM json_each(c.expected) e
      LEFT JOIN shared_audio_segments s ON s.id=e.value AND s.chapter_id=c.id
      LEFT JOIN shared_audio_files f ON f.name=s.hash
      LEFT JOIN shared_audio_media_metadata media ON media.hash=s.hash
      WHERE f.name IS NULL OR NOT (${indexed})
    ))`;
    const versioned = `(EXISTS (SELECT 1 FROM tts_manifest_entries e WHERE e.manifest_id=m.id) AND NOT EXISTS (
      SELECT 1 FROM tts_manifest_entries e
      LEFT JOIN shared_audio_segments s ON s.id=json_array(m.storage_chapter_id,e.source,e.start,e.end,1) AND s.hash=e.object_hash
      LEFT JOIN shared_audio_files f ON f.name=s.hash
      LEFT JOIN shared_audio_media_metadata media ON media.hash=s.hash
      WHERE e.manifest_id=m.id AND (e.state<>'ready' OR f.name IS NULL OR NOT (${indexed}))
    ))`;
    const row = db.prepare(`WITH gap AS (
      SELECT ch.ordinal FROM chapters ch
      LEFT JOIN shared_audio_chapters c ON c.id=${active}
      ${manifests ? "LEFT JOIN tts_audio_manifests m ON m.storage_chapter_id=c.id AND json_extract(c.id,'$[0]')='rp2'" : ''}
      WHERE ch.book_id=?1 AND ch.ordinal>?4 AND ch.ordinal<=?5
        AND NOT (${manifests ? `CASE WHEN m.id IS NOT NULL THEN ${versioned} ELSE ${legacy} END` : legacy})
      ORDER BY ch.ordinal LIMIT 1
    ) SELECT max(ordinal) AS ordinal FROM chapters WHERE book_id=?1 AND ordinal>?4 AND ordinal<=?5
      AND ordinal<coalesce((SELECT ordinal FROM gap), ?5+1)`)
      .get({ '?1': book.book_id, '?2': book.content_version, '?3': book.cast_revision_id, '?4': end, '?5': book.chapter_end });
    return typeof row?.ordinal === 'number' ? row.ordinal : end;
  }

  #bindClip(book: Demand, ordinal: number, clip: Clip): string | null {
    if (!clip || (clip.source !== 'heading' && clip.source !== 'text') ||
        !validInteger(clip.start) || !validInteger(clip.end, clip.start + 1) ||
        !audioTableExists(this.#db, 'tts_manifest_entries')) return null;
    const chapter = this.#store.currentChapter({ ...book, chapter_ordinal: ordinal });
    if (!chapter?.manifest_id) return null;
    // An actual start can be a clipped seek within one canonical plan part.
    const row = this.#db.prepare(`SELECT position FROM tts_manifest_entries
      WHERE manifest_id=? AND source=? AND start<=? AND end>=? ORDER BY start DESC LIMIT 1`)
      .get(chapter.manifest_id, clip.source, clip.start, clip.end);
    return row ? clipKey({ manifest_id: chapter.manifest_id, position: Number(row.position) }) : null;
  }

  #lookahead(book: Demand, positions: Position[], now: number, indexed = false): Lookahead[] {
    const playing = positions.filter(p => (p.state === 'playing' || p.state === 'paused') && p.clip_json && isActive(p, now));
    if (!playing.length) return [];
    const db = this.#db;
    const language = audioTableExists(db, 'books') ? String(db.prepare('SELECT language FROM books WHERE id=?').get(book.book_id)?.language) : '';
    const msPerCharacter = /^(zh|ja|ko)(-|$)/i.test(language) ? 240 : 85;
    return playing.flatMap(p => {
      const { manifest_id, position } = JSON.parse(p.clip_json!) as InventoryClipTarget;
      const chapter = this.#store.currentChapter({ ...book, chapter_ordinal: p.ordinal });
      if (chapter?.manifest_id !== manifest_id) return [];
      const goal = LOOKAHEAD_MS * p.rate;
      const reservedParts = reservedCount(p.state);
      // With only clip-sized capacity during a pause, prepare the first line needed on resume.
      const lookaheadParts = p.state === 'paused' ? 1 : Math.ceil(goal / MIN_CLIP_MS);
      const rows = db.prepare(`SELECT position,source,start,end ${indexed ? `, (e.state='ready' AND EXISTS (
        SELECT 1 FROM shared_audio_segments s JOIN tts_audio_manifests m ON m.storage_chapter_id=s.chapter_id
        WHERE m.id=e.manifest_id AND s.source=e.source AND s.start=e.start AND s.end=e.end AND s.hash=e.object_hash
      )) AS indexed` : ''} FROM tts_manifest_entries e
        WHERE manifest_id=? AND position>=? ORDER BY position LIMIT ?`)
        .all(manifest_id, position, reservedParts + lookaheadParts) as ClipPart[];
      if (rows[0]?.position !== position) return [];
      const reserved = Array.from({ length: reservedParts }, (_, i) => position + i);
      const parts: Lookahead['parts'] = [];
      let duration = 0;
      for (const part of rows.slice(reservedParts)) {
        const estimate = Math.max(MIN_CLIP_MS, (part.end - part.start) * msPerCharacter);
        parts.push({ ...part, duration: estimate });
        duration += estimate;
        if (duration >= goal) break;
      }
      return [{ ordinal: p.ordinal, manifest_id, position, paused: p.state === 'paused', reserved, parts }];
    });
  }

  #supplies(book: Demand, index?: readonly AdminChapterAudio[]) {
    const byOrdinal = index && new Map(index.map(row => [row.chapter_ordinal, row]));
    const cache = new Map<number, Supply>();
    return (ordinal: number): Supply => {
      const cached = cache.get(ordinal);
      if (cached) return cached;
      const usage = byOrdinal ? byOrdinal.get(ordinal) : this.#store.chapterUsage({ book_id: book.book_id,
        content_version: book.content_version, cast_revision_id: book.cast_revision_id, chapter_ordinal: ordinal });
      const supply = {
        complete: usage?.status === 'complete', empty: !usage || usage.status === 'empty' || usage.status === 'reclaimed' ||
          (usage.status === 'failed' && !usage.segments),
        segments: usage?.segments ?? 0, expected: usage?.expected_segments ?? null, manifest: usage?.manifest_id ?? null,
        ...this.#footprint(usage),
      };
      cache.set(ordinal, supply);
      return supply;
    };
  }

  #footprint(usage: SharedAudioChapterUsage | AdminChapterAudio | undefined): Footprint & { duration: number | null } {
    const db = this.#db;
    const base = { bytes: usage && 'bytes' in usage ? usage.bytes : 0, duration: null };
    if (!usage?.segments || !audioTableExists(db, 'shared_audio_media_metadata')) return base;
    // Only use durations when the segment set matches the snapshot.
    const rows = db.prepare(`SELECT s.hash,s.bytes,m.data_length FROM shared_audio_segments s
      LEFT JOIN shared_audio_media_metadata m ON s.hash=m.hash AND m.status='ready' WHERE s.chapter_id=?`)
      .all('target_id' in usage ? usage.target_id : chapterId(usage));
    const objects = new Map(rows.map(row => [String(row.hash), Number(row.bytes)]));
    const bytes = [...objects.values()].reduce((sum, size) => sum + size, 0);
    if (rows.length !== usage.segments || ('bytes' in usage && bytes !== usage.bytes)) return base;
    const duration = usage.status === 'complete' && rows.every(row => typeof row.data_length === 'number')
      ? rows.reduce((sum, row) => sum + Number(row.data_length), 0) / BYTES_PER_MS : null;
    return { bytes, objects, duration };
  }

  #heatTarget(heat: number) {
    return Math.min(MAX_WINDOW, 1 + Math.floor(Math.log2(1 + heat)));
  }

  #leadTime(book: Demand): number | null {
    if (!audioTableExists(this.#db, 'audio_jobs')) return null;
    const clipColumn = this.#db.prepare("SELECT 1 FROM pragma_table_info('audio_jobs') WHERE name='inventory_clip_json'").get();
    const samples = this.#db.prepare(`SELECT created_at,finished_at FROM audio_jobs WHERE book_id=? AND automatic=1
      ${clipColumn ? 'AND inventory_clip_json IS NULL' : ''}
      AND chapter_start=chapter_end AND status='ready' AND finished_at IS NOT NULL AND wait_count=0
      ORDER BY finished_at DESC LIMIT 20`).all(book.book_id)
      .map(row => Date.parse(String(row.finished_at)) - Date.parse(String(row.created_at)))
      .filter(ms => Number.isFinite(ms) && ms >= 0).map(ms => Math.min(ms, 30 * MINUTE)).sort((a, b) => a - b);
    // The queue timestamps provide end-to-end refill samples, including queue time.
    return samples.length >= 3 ? samples[Math.ceil(samples.length * 0.9) - 1]! + 30_000 : null;
  }

  #activeTarget(position: Position, future: Chapter[], heat: number, supply: Plan['supply'], lead: number | null): WindowTarget {
    let count = this.#heatTarget(heat);
    if (lead !== null && position.remaining_ms !== null) {
      let estimate = Math.min(position.remaining_ms, supply(position.ordinal).duration ?? Infinity);
      let needed = 0;
      for (const chapter of future) {
        if (needed >= MAX_WINDOW || estimate / position.rate >= lead) break;
        estimate += supply(chapter.ordinal).duration ?? (chapter.words ? chapter.words * MS_PER_WORD : DEFAULT_CHAPTER_MS);
        needed++;
      }
      count = Math.max(count, needed);
    }
    return { kind: 'active', position, chapters: future.slice(0, count), future, lead };
  }

  #window(target: WindowTarget, supply: Plan['supply']): Window {
    const { kind, position, future, lead } = target;
    let continuous = 0;
    for (const chapter of future) {
      if (!supply(chapter.ordinal).complete) break;
      continuous++;
    }
    let playable: number | null = position?.state === 'completed' && !future.length ? 0 : null;
    if (position && kind === 'active') {
      const current = supply(position.ordinal);
      const remaining = position.remaining_ms === null ? null : Math.min(position.remaining_ms, current.duration ?? Infinity);
      let verified = current.complete ? remaining : current.empty ? 0 : null;
      if (current.complete && verified !== null) {
        for (const chapter of future.slice(0, continuous)) {
          const duration = supply(chapter.ordinal).duration;
          if (duration === null) break;
          verified += duration;
        }
      }
      playable = verified === null ? null : verified / position.rate;
    }
    return { ...target, continuous, playable,
      risk: lead !== null && playable !== null && playable <= lead && continuous < future.length };
  }

  #jobs(bookId?: string): Job[] {
    if (!audioTableExists(this.#db, 'audio_jobs')) return [];
    const columns = new Set(this.#db.prepare("SELECT name FROM pragma_table_info('audio_jobs')").all().map(row => row.name));
    const clipColumn = columns.has('inventory_clip_json');
    return this.#db.prepare(`SELECT book_id,content_version,cast_revision_id,chapter_start AS ordinal,status,error,retry_at,owner,automatic,
      ${columns.has('worker_ordinal') ? 'worker_ordinal' : 'NULL AS worker_ordinal'},
      ${clipColumn ? 'inventory_clip_json' : 'NULL AS inventory_clip_json'}
      FROM audio_jobs WHERE ${bookId === undefined ? '' : 'book_id=? AND '}(owner IS NOT NULL OR status='running' OR (automatic=1 AND chapter_start=chapter_end AND
        (status IN ('queued','waiting') ${clipColumn ? "OR (status='failed' AND inventory_clip_json IS NOT NULL)" : ''})))
      ORDER BY rowid`)
      .all(...(bookId === undefined ? [] : [bookId])) as unknown as Job[];
  }

  #targets(book: Demand, positions: Position[], now: number, supply: Plan['supply'], ahead = 0): WindowTarget[] {
    const active = positions.filter(position => isActive(position, now));
    if (!active.length) {
      const position = positions[0];
      const future = this.#chapters(book, position?.ordinal ?? 0, position ? 1 : 1 + ahead);
      const first = future[0];
      const chapters = first && !this.#store.isReclaimed({ ...book, chapter_ordinal: first.ordinal }) ? [first] : [];
      const paused = position?.state === 'paused' ? { ...book, chapter_ordinal: position.ordinal } : null;
      const bound = paused && position?.clip_json &&
        this.#store.currentChapter(paused)?.manifest_id === (JSON.parse(position.clip_json) as InventoryClipTarget).manifest_id;
      const refill = paused && !this.#store.isReclaimed(paused) && (bound || supply(position.ordinal).segments > 0)
        ? this.#chapters(book, position.ordinal - 1, 1)[0] : undefined;
      return [{ kind: position ? 'dormant' : 'first', position, chapters, future, lead: null, refill }];
    }
    const heat = heatOf(heatAt(book, now));
    const lead = ahead && active.every(p => p.remaining_ms === null) ? null : this.#leadTime(book);
    const catalog = new Map<number, Chapter[]>();
    return active.map(position => {
      let future = catalog.get(position.ordinal);
      if (!future) {
        future = this.#chapters(book, position.ordinal, MAX_WINDOW + ahead);
        catalog.set(position.ordinal, future);
      }
      return this.#activeTarget(position, future, heat, supply, lead);
    });
  }

  #plans(now: number, budget: number, jobRows: Job[], commit: boolean,
    scope?: { book: Demand; index: readonly AdminChapterAudio[] }): Plan[] {
    const db = this.#db;
    const jobs = Map.groupBy(jobRows, job => job.book_id);
    const plans: Plan[] = [];
    const books = scope ? [scope.book] : db.prepare('SELECT * FROM audio_inventory_books ORDER BY book_id').all() as unknown as Demand[];
    for (const book of books) {
      if (!this.#current(book)) {
        if (commit) this.#deleteBook(book.book_id);
        continue;
      }
      const { valid, invalid } = this.#positions(book);
      if (commit && invalid.length) {
        const retire = db.prepare(`UPDATE audio_inventory_positions SET superseded=1
          WHERE book_id=? AND user_id=? AND session_id=?`);
        for (const row of invalid) retire.run(book.book_id, row.user_id, row.session_id);
      }
      const active = valid.filter(position => isActive(position, now));
      const supply = this.#supplies(book, scope?.index);
      const heat = heatOf(heatAt(book, now));
      const windows = this.#targets(book, valid, now, supply).map(target => this.#window(target, supply));
      const desired = new Set(windows.flatMap(window => window.chapters.map(chapter => chapter.ordinal)));
      const lookahead = this.#lookahead(book, active.filter(p => p.clip_json && !supply(p.ordinal).complete), now, !!scope);
      const refills = new Map<number, Chapter>();
      for (const { refill } of windows) if (refill && !supply(refill.ordinal).complete) refills.set(refill.ordinal, refill);
      for (const [ordinal, sessions] of Map.groupBy(lookahead, window => window.ordinal)) {
        const { manifest_id } = sessions[0]!;
        const range = refillRange(sessions)!;
        if (range.reserved.length && !this.#hasForwardGap(book, ordinal, manifest_id, range, !!scope)) continue;
        const chapter = this.#chapters(book, ordinal - 1, 1)[0];
        if (chapter?.ordinal === ordinal) refills.set(ordinal, chapter);
      }
      for (const ordinal of refills.keys()) desired.add(ordinal);
      const failed = new Set<number>();
      for (const row of db.prepare('SELECT ordinal,manifest FROM audio_inventory_failures WHERE book_id=?').all(book.book_id)) {
        const ordinal = Number(row.ordinal);
        if (desired.has(ordinal) && (supply(ordinal).complete || supply(ordinal).manifest !== row.manifest)) {
          if (commit) db.prepare('DELETE FROM audio_inventory_failures WHERE book_id=? AND ordinal=?').run(book.book_id, ordinal);
        } else failed.add(ordinal);
      }
      plans.push({ book, heat, windows, supply, desired, failed, candidate: null, allocated: new Set(), focus: valid[0],
        lookahead, refills,
        jobs: jobs.get(book.book_id) ?? [],
        current: new Set(active.map(p => p.ordinal)),
        evaluateAt: active.reduce((time, p) => Math.min(time, p.active_until), now + MINUTE) });
    }
    const spare = this.#allocate(plans, budget);
    for (const plan of plans) {
      const { book, windows, lookahead, refills, allocated, supply } = plan;
      const complete = windows.every(window => window.chapters.every(chapter => supply(chapter.ordinal).complete)) &&
        ![...refills.keys()].some(ordinal => allocated.has(ordinal)) &&
        !lookahead.some(window => this.#firstClipGap(book, lookahead, window));
      if ((!plan.current.size || complete) && book.priority) {
        book.priority = 0;
        if (commit) {
          book.turn_seq = this.#sequence();
          db.prepare('UPDATE audio_inventory_books SET priority=0,turn_seq=? WHERE book_id=?').run(book.turn_seq, book.book_id);
        }
      }
      const waits = plan.jobs.filter(job => job.automatic && sameVersion(plan.book, job) &&
        job.status === 'waiting' && (job.retry_at ?? Infinity) > now);
      for (const wait of waits) if (wait.retry_at !== null) plan.evaluateAt = Math.min(plan.evaluateAt, wait.retry_at);
      const running = plan.jobs.find(job => job.automatic && (job.owner || job.status === 'running'));
      const wholeWait = waits.find(job => !job.inventory_clip_json);
      const manual = this.#manualWorker(plan.jobs);
      const held = manual?.worker_ordinal;
      if (!running && !plan.book.paused) {
        const current = [...plan.refills.keys()].find(ordinal => ordinal !== held && plan.allocated.has(ordinal) &&
          !waits.some(wait => wait.ordinal === ordinal));
        plan.candidate = current !== undefined ? { ordinal: current, urgent: plan.current.has(current) }
          : this.#clipCandidate(plan, spare, waits, held) ?? (wholeWait ? null : this.#candidate(plan, held));
      }
      const conflict = held != null && (plan.desired.has(held) || plan.lookahead.some(w => w.ordinal === held)) && !plan.supply(held).complete;
      plan.blocked = running ?? (plan.candidate === null ? wholeWait ?? waits[0] ?? (conflict ? manual : undefined) : undefined);
      if (commit) this.#publishAllocation(plan);
    }
    return plans;
  }

  #allocate(plans: Plan[], budget: number) {
    const chargedObjects = new Set<string>();
    const chargedChapters = new Set<string>();
    const key = (plan: Plan, ordinal: number) => JSON.stringify([plan.book.book_id, ordinal]);
    const cost = (supply: Supply) => supply.objects
      ? [...supply.objects].reduce((bytes, [hash, size]) => bytes + (chargedObjects.has(hash) ? 0 : size), 0) : supply.bytes;
    const charge = (plan: Plan, ordinal: number, bytes: number, supply: Supply) => {
      budget -= bytes;
      chargedChapters.add(key(plan, ordinal));
      for (const hash of supply.objects?.keys() ?? []) chargedObjects.add(hash);
    };
    for (const plan of plans) {
      const protection = new Set([...plan.current, ...this.#running(plan).map(job => job.ordinal)]);
      for (const ordinal of protection) {
        const supply = plan.supply(ordinal);
        charge(plan, ordinal, cost(supply), supply);
      }
      const previous = JSON.parse(plan.book.allocated_json) as number[];
      for (const job of this.#running(plan)) {
        if (!job.inventory_clip_json && previous.includes(job.ordinal) && plan.desired.has(job.ordinal) && !plan.failed.has(job.ordinal)) {
          plan.allocated.add(job.ordinal);
        }
      }
    }
    // Reserve current-chapter growth first. The future window retains all of its layers.
    for (let layer = -1; layer < MAX_WINDOW; layer++) {
      const requests = plans.flatMap(plan => plan.windows.flatMap(window => {
        const chapter = layer === -1 ? plan.refills.get(window.position?.ordinal ?? 0) : window.chapters[layer];
        if (!chapter || plan.allocated.has(chapter.ordinal) || plan.failed.has(chapter.ordinal)) return [];
        if (layer > 0 && window.chapters.slice(0, layer).some(prior =>
          !plan.allocated.has(prior.ordinal) && !plan.failed.has(prior.ordinal))) return [];
        const supply = plan.supply(chapter.ordinal);
        if (plan.book.paused && !supply.complete) return [];
        const average = supply.expected && supply.segments ? supply.bytes * supply.expected / supply.segments : null;
        const estimate = supply.complete ? 0 : Math.max(1, Math.ceil((average ??
          (chapter.words ? chapter.words * MS_PER_WORD : DEFAULT_CHAPTER_MS) * BYTES_PER_MS) - supply.bytes));
        return [{ plan, window, chapter, supply, estimate }];
      }));
      requests.sort((a, b) => retentionRank[a.window.kind] - retentionRank[b.window.kind] || b.plan.heat - a.plan.heat ||
        (b.window.position?.moved_at ?? 0) - (a.window.position?.moved_at ?? 0) || a.estimate - b.estimate ||
        a.plan.book.book_id.localeCompare(b.plan.book.book_id) || a.chapter.ordinal - b.chapter.ordinal);
      for (const { plan, chapter, supply, estimate } of requests) {
        if (plan.allocated.has(chapter.ordinal)) continue;
        const bytes = (chargedChapters.has(key(plan, chapter.ordinal)) ? 0 : cost(supply)) + estimate;
        if (bytes > Math.max(0, budget)) continue;
        charge(plan, chapter.ordinal, bytes, supply);
        plan.allocated.add(chapter.ordinal);
      }
    }
    return budget;
  }

  #publishAllocation(plan: Plan) {
    const db = this.#db;
    const { book, allocated, current } = plan;
    const allocation = JSON.stringify([...allocated].sort((a, b) => a - b));
    const desired = JSON.stringify([...plan.desired].sort((a, b) => a - b));
    const runnable = Number(!book.paused && !plan.blocked && plan.candidate !== null);
    if (runnable && book.runnable === 0) book.turn_seq = this.#sequence();
    if (runnable !== book.runnable || allocation !== book.allocated_json || desired !== book.desired_json ||
        book.evaluate_at <= this.#now() || plan.evaluateAt < book.evaluate_at) {
      db.prepare('UPDATE audio_inventory_books SET allocated_json=?,desired_json=?,evaluate_at=?,runnable=?,turn_seq=? WHERE book_id=?')
        .run(allocation, desired, plan.evaluateAt, runnable, book.turn_seq, book.book_id);
    }
    const protectedOrdinals = new Set([...current, ...allocated, ...this.#running(plan).map(job => job.ordinal)]);
    const revision = [book.book_id, book.content_version, book.cast_revision_id] as const;
    const existing = db.prepare(`SELECT ordinal FROM audio_inventory_protected
      WHERE book_id=? AND content_version=? AND cast_revision_id=?`).all(...revision);
    const remove = db.prepare('DELETE FROM audio_inventory_protected WHERE book_id=? AND content_version=? AND cast_revision_id=? AND ordinal=?');
    for (const row of existing) if (!protectedOrdinals.delete(Number(row.ordinal))) remove.run(...revision, row.ordinal!);
    const insert = db.prepare('INSERT INTO audio_inventory_protected VALUES(?,?,?,?)');
    for (const ordinal of protectedOrdinals) insert.run(...revision, ordinal);
  }

  #manualWorker(jobs: Job[]) {
    return jobs.find(job => !job.automatic && job.owner !== null && job.worker_ordinal !== null);
  }

  #running(plan: Plan): Job[] {
    return plan.jobs.filter(job => job.automatic && sameVersion(plan.book, job) && job.status === 'running');
  }

  #firstClipGap(book: Demand, lookahead: Lookahead[], window: Lookahead, excluded?: ReadonlySet<string | null>) {
    const { ordinal, manifest_id } = window;
    const chapter = this.#store.currentChapter({ ...book, chapter_ordinal: ordinal });
    if (chapter?.manifest_id !== manifest_id) return;
    const reserved = new Set(lookahead.filter(item => item.ordinal === ordinal).flatMap(item => item.reserved));
    return window.parts.find(part => !reserved.has(part.position) &&
      !excluded?.has(clipKey({ manifest_id, position: part.position })) &&
      !(part.indexed ?? this.#store.lookup({ ...chapter, ...part })));
  }

  #hasForwardGap(book: Demand, ordinal: number, manifestId: string, range: RefillRange, indexed: boolean): boolean {
    const chapter = this.#store.currentChapter({ ...book, chapter_ordinal: ordinal });
    if (chapter?.manifest_id !== manifestId) return false;
    const parts = this.#db.prepare(`SELECT position,source,start,end,state FROM tts_manifest_entries
      WHERE manifest_id=? AND position>=? AND position NOT IN (SELECT value FROM json_each(?)) ORDER BY position`)
      .all(manifestId, range.start, JSON.stringify(range.reserved)) as Array<ClipPart & { state: string }>;
    return parts.some(part => part.state !== 'ready' || (!indexed && !this.#store.lookup({ ...chapter, ...part })));
  }

  #clipCandidate(plan: Plan, budget: number, waits: Job[], manual?: number | null): Candidate | null {
    if (budget <= 0) return null;
    const waiting = new Set(waits.map(job => job.inventory_clip_json));
    const failed = new Set(plan.jobs.filter(job => job.status === 'failed').map(job => job.inventory_clip_json));
    for (const window of plan.lookahead) {
      const { ordinal, manifest_id } = window;
      if (ordinal === manual || waits.some(wait => wait.ordinal === ordinal && !wait.inventory_clip_json)) continue;
      const part = this.#firstClipGap(plan.book, plan.lookahead, window, failed);
      if (!part || part.duration * BYTES_PER_MS + 44 > budget) continue;
      const clip = { manifest_id, position: part.position };
      if (!waiting.has(clipKey(clip))) return { ordinal, clip, urgent: true };
    }
    return null;
  }

  #candidate(plan: Plan, manual?: number | null): Candidate | null {
    const playing = new Set(plan.lookahead.map(window => window.ordinal));
    const choices = plan.windows.flatMap(window => {
      const distance = window.chapters.findIndex(chapter => chapter.ordinal !== manual && !playing.has(chapter.ordinal) &&
        plan.allocated.has(chapter.ordinal) && !plan.supply(chapter.ordinal).complete);
      return distance < 0 ? [] : [{ window, distance, ordinal: window.chapters[distance]!.ordinal,
        urgent: window.kind === 'active' && distance === 0 }];
    });
    choices.sort((a, b) => Number(b.urgent) - Number(a.urgent) ||
      Number(b.window.continuous === 0) - Number(a.window.continuous === 0) || a.distance - b.distance ||
      (a.window.position?.served_seq ?? 0) - (b.window.position?.served_seq ?? 0) ||
      (a.window.position?.move_seq ?? 0) - (b.window.position?.move_seq ?? 0) || a.ordinal - b.ordinal);
    return choices[0] ? { ordinal: choices[0].ordinal, urgent: choices[0].urgent } : null;
  }
}
