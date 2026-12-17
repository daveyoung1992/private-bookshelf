import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { readableBook } from '../acl.ts';
import { bearerToken, type Sessions } from '../auth.ts';
import { getChapter } from '../db.ts';
import type { User } from '../types.ts';
import { BookCastError, type BookCast } from './book-cast.ts';
import { indexChapter, mergeIntervals, publicPart, type MediaPart } from './chapter-audio-index.ts';
import { serveChapterAudio } from './chapter-audio-reader.ts';
import { atomic, digest, PlanConflict, type Manifest, type ReadingPlanStore } from './reading-plan-store.ts';
import { virtualWav } from './virtual-wav.ts';
import type { InventoryEvents } from './inventory-events.ts';
import { ListeningProgress } from './listening-progress.ts';

const ACTIVE = 360_000;
const PAUSED = 300_000;
const MAX_PLAYING = 80 * 60_000;
const MIN_PLAYBACK_SAMPLES_PER_MS = 12; // 24 kHz PCM at 0.5×.
const RETAIN = 86_400_000;
const NEXT_AUDIO_MAX_BYTES = 96 * 1024 * 1024;
const generation = () => `"${randomUUID()}"`;
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v);
const invalid = () => new PlanConflict('invalid_playback', 400);
const missing = () => new PlanConflict('not_found', 404);
const expired = () => new PlanConflict('session_expired');
const enabled = (value?: string) => value === '1' || value === 'true';
type Owner = { user: User; family: string };
type Process = { id: string; family: string; book_id: string; user_id: string; generation: string; closed: number; current_key: string };
type Resource = {
  sid: string; process_id: string; book_id: string; user_id: string; family: string; request_digest: string;
  playback_id: string; chapter_ordinal: number; content_version: number; content_hash: string; cast_revision_id: string;
  manifest_id: string; plan_revision_id: string; start_sample: number; parts: string; expires: number; state: string;
  sequence: number; played_ms: number; heard: string; created: number; generation: string;
};
type Intervals = [number, number][];
type Input = Record<string, unknown>;
const empty = (reason: string) => ({ mode: 'segmented', reason });
const keyOf = (sid: string) => `media:${sid}`;
const params = (p: Process) => [p.book_id, p.user_id, p.id] as const;
const mediaRevision = (manifest: string, plan: string, parts: MediaPart[]) => digest([
  'virtual-wav-v1', manifest, plan,
  parts.map(p => [p.index, p.hash, p.offset, p.length, p.source, p.start, p.end, p.sentence_start, p.start_sample, p.end_sample]),
]);
const publicBinding = (r: Resource, parts: MediaPart[]) => ({
  mode: 'virtual', sid: r.sid, process_generation: r.generation, playback_id: r.playback_id,
  book_id: r.book_id, chapter_ordinal: r.chapter_ordinal, content_version: r.content_version,
  cast_revision_id: r.cast_revision_id, manifest_id: r.manifest_id, plan_revision_id: r.plan_revision_id,
  media_revision: mediaRevision(r.manifest_id, r.plan_revision_id, parts),
  duration_ms: parts.at(-1)!.end_sample / 24, start_position_ms: r.start_sample / 24,
  audio_path: `/api/playback-sessions/${r.sid}/audio`, seekable: true, timeline_available: true, expires_at: r.expires,
});

/** Server-only identifiers distinguish a user's login, a listening run and its individual chapter leases. */
export class PlaybackSessions {
  private readonly db: DatabaseSync;
  private readonly sessions: Sessions;
  private readonly plans: ReadingPlanStore;
  private readonly cast: BookCast;
  private readonly currentMedia: StatementSync;
  private readonly publishedMedia: StatementSync;
  private readonly nextAudioMaxBytes: number;
  readonly enabled: boolean;

  readonly progress: ListeningProgress;

  constructor(env: NodeJS.ProcessEnv, sessions: Sessions, plans: ReadingPlanStore, cast: BookCast, events: Pick<InventoryEvents, 'publish'>) {
    this.db = plans.db;
    this.progress = new ListeningProgress(this.db, events);
    this.sessions = sessions;
    this.plans = plans;
    this.cast = cast;
    this.enabled = enabled(env.PBS_CONTINUOUS_PLAYBACK_ENABLED) && enabled(env.PBS_VIRTUAL_AUDIO_ENABLED);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS media_processes (
        id TEXT PRIMARY KEY, family TEXT NOT NULL, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, playback_id TEXT NOT NULL,
        generation TEXT NOT NULL, current_key TEXT NOT NULL, touched INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0,
        UNIQUE(family,book_id,user_id,playback_id)
      );
      CREATE TABLE IF NOT EXISTS media_chapters (
        sid TEXT PRIMARY KEY, process_id TEXT NOT NULL REFERENCES media_processes(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL, request_digest TEXT NOT NULL, family TEXT NOT NULL, chapter_ordinal INTEGER NOT NULL,
        content_version INTEGER NOT NULL, content_hash TEXT NOT NULL, cast_revision_id TEXT NOT NULL,
        plan_revision_id TEXT NOT NULL, manifest_id TEXT NOT NULL, start_sample INTEGER NOT NULL, parts TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'ready',
        sequence INTEGER NOT NULL DEFAULT 0, played_ms INTEGER NOT NULL DEFAULT 0, heard TEXT NOT NULL DEFAULT '[]',
        UNIQUE(family,request_id)
      );
      CREATE INDEX IF NOT EXISTS media_current ON media_chapters(process_id,expires);
      CREATE TABLE IF NOT EXISTS media_coverage (
        process_id TEXT NOT NULL REFERENCES media_processes(id) ON DELETE CASCADE,
        manifest_id TEXT NOT NULL, identity TEXT NOT NULL, heard TEXT NOT NULL, PRIMARY KEY(process_id,manifest_id)
      );
      CREATE TABLE IF NOT EXISTS media_compat (
        process_id TEXT NOT NULL REFERENCES media_processes(id) ON DELETE CASCADE,
        book_id TEXT NOT NULL, user_id TEXT NOT NULL, lease TEXT NOT NULL, ordinal INTEGER NOT NULL,
        PRIMARY KEY(book_id,user_id,lease)
      );
    `);
    const limit = Number(env.PBS_NEXT_AUDIO_MAX_BYTES);
    this.nextAudioMaxBytes = Number.isSafeInteger(limit) && limit > 0 ? limit : NEXT_AUDIO_MAX_BYTES;
    // Reuse the statement, but read live authorization state on every check.
    this.currentMedia = this.db.prepare(`SELECT m.* FROM media_chapters c
      JOIN media_processes p ON p.id=c.process_id
      JOIN tts_plan_sessions l ON l.book_id=p.book_id AND l.user_id=p.user_id AND l.playback_id=p.current_key
        AND l.mode='cast' AND l.plan_id=c.plan_revision_id AND l.manifest_id=c.manifest_id
      JOIN tts_audio_manifests m ON m.id=c.manifest_id AND m.plan_id=c.plan_revision_id
        AND m.content_hash=c.content_hash AND m.cast_revision_id=c.cast_revision_id AND m.state<>'retired'
      WHERE c.sid=? AND p.current_key=? AND p.closed=0 AND c.expires>? AND l.expires>?`);
    this.publishedMedia = this.db.prepare(`SELECT COUNT(*) AS count FROM tts_audio_manifests m
      JOIN book_cast_revisions r ON r.book_id=m.book_id AND r.id=m.cast_revision_id AND r.state='published'
        AND r.content_version=m.content_version AND r.content_hash=m.content_hash
      JOIN tts_plan_heads h ON h.book_id=m.book_id AND h.content_version=m.content_version
        AND h.content_hash=m.content_hash AND h.chapter_ordinal=m.chapter_ordinal AND h.plan_id=m.plan_id
      WHERE m.id IN (?,?) AND m.state='active'`);
    sessions.onFamilyRevoked = family => {
      for (const p of this.db.prepare('SELECT * FROM media_processes WHERE family=? AND closed=0').all(family)) this.close(p as Process);
    };
  }

  private owner(req: IncomingMessage, bookId?: string): Owner {
    const owner = this.sessions.authenticateSession(bearerToken(req.headers.authorization));
    if (!owner) throw new PlanConflict('authentication_required', 401);
    if (bookId && !readableBook(this.db, owner.user, bookId)) throw missing();
    return owner;
  }

  private process(owner: Owner, book: string, id: string) {
    return this.db.prepare('SELECT * FROM media_processes WHERE family=? AND book_id=? AND user_id=? AND playback_id=?')
      .get(owner.family, book, owner.user.id, id) as Process | undefined;
  }

  private release(p: Pick<Process, 'book_id' | 'user_id'>, lease: string) {
    const args = [p.book_id, p.user_id, lease] as const;
    this.db.prepare("DELETE FROM tts_plan_sessions WHERE book_id=? AND user_id=? AND playback_id=? AND mode='cast'").run(...args);
    this.db.prepare('DELETE FROM book_cast_reader_leases WHERE book_id=? AND user_id=? AND playback_id=?').run(...args);
    this.db.prepare('DELETE FROM shared_audio_sessions WHERE book_id=? AND user_id=? AND playback_id=?').run(...args);
    if (lease.startsWith('media:')) this.db.prepare("UPDATE media_chapters SET expires=0,parts='[]',heard='[]' WHERE sid=?").run(lease.slice(6));
  }

  private close(p: Process) {
    this.progress.stop(...params(p));
    this.release(p, p.current_key);
    this.db.prepare('DELETE FROM shared_audio_sessions WHERE book_id=? AND user_id=? AND playback_id=?').run(...params(p));
    this.db.prepare('DELETE FROM media_coverage WHERE process_id=?').run(p.id);
    this.db.prepare('UPDATE media_processes SET closed=1,touched=? WHERE id=?').run(Date.now(), p.id);
  }

  prune() {
    const now = Date.now();
    atomic(this.db, () => {
      this.db.prepare("UPDATE media_chapters SET parts='[]',heard='[]' WHERE expires<=? AND parts!='[]'").run(now);
      this.db.prepare('DELETE FROM media_processes WHERE touched<?').run(now - RETAIN);
      this.progress.prune(now - RETAIN);
      this.sessions.prune(now);
    });
  }

  control(req: IncomingMessage, book: string, id: string) {
    return atomic(this.db, () => {
      const p = this.process(this.owner(req, book), book, id);
      if (!p) throw missing();
      if (req.method === 'DELETE') {
        if (!req.headers['if-match']) throw new PlanConflict('generation_required', 428);
        if (req.headers['if-match'] !== p.generation) throw new PlanConflict('generation_changed', 412);
        if (!p.closed) this.close(p);
      }
      return { state: p.closed || req.method === 'DELETE' ? 'closed' : 'open', process_generation: p.generation };
    });
  }

  private activate(owner: Owner, book: string, id: string, lease: string, replace = false) {
    const p = this.process(owner, book, id);
    if (p?.closed) throw expired();
    if (p && p.current_key === lease && !replace) return p;
    if (p && p.current_key !== lease) this.release(p, p.current_key);
    const now = Date.now();
    if (p) {
      this.db.prepare('UPDATE media_processes SET generation=?,current_key=?,touched=? WHERE id=?')
        .run(generation(), lease, now, p.id);
    } else {
      this.db.prepare(`INSERT INTO media_processes(id,family,book_id,user_id,playback_id,generation,current_key,touched)
        VALUES(?,?,?,?,?,?,?,?)`).run(`run:${randomUUID()}`, owner.family, book, owner.user.id, id, generation(), lease, now);
    }
    return this.process(owner, book, id)!;
  }

  // A public clip UUID never grants access to the independent media lease or to another login's run.
  compat(req: IncomingMessage, book: string, user: User, lease: string, ordinal: number, processId?: unknown) {
    if (!lease) return;
    const old = this.db.prepare(`SELECT p.*,c.ordinal FROM media_compat c JOIN media_processes p ON p.id=c.process_id
      WHERE c.book_id=? AND c.user_id=? AND c.lease=?`).get(book, user.id, lease.toLowerCase()) as (Process & { ordinal: number }) | undefined;
    if (!old && processId === undefined) return;
    const owner = this.owner(req, book);
    if (old && (old.family !== owner.family || old.closed || old.current_key !== lease.toLowerCase())) throw missing();
    if (processId === undefined) {
      if (old && old.ordinal !== ordinal) throw expired();
      if (old) this.db.prepare('UPDATE media_processes SET touched=? WHERE id=?').run(Date.now(), old.id);
      return old;
    }
    if (!uuid(processId) || !uuid(lease)) throw invalid();
    if (!this.enabled) throw new PlanConflict('mode_disabled');
    return atomic(this.db, () => {
      const target = this.process(owner, book, processId);
      if (old && target?.id !== old.id) throw expired();
      if (!old && this.db.prepare('SELECT 1 FROM book_cast_reader_leases WHERE book_id=? AND user_id=? AND playback_id=?')
        .get(book, user.id, lease.toLowerCase())) throw expired();
      const p = this.activate(owner, book, processId, lease.toLowerCase(), old?.ordinal !== ordinal);
      this.db.prepare(`INSERT INTO media_compat VALUES(?,?,?,?,?) ON CONFLICT(book_id,user_id,lease) DO UPDATE SET ordinal=excluded.ordinal`)
        .run(p.id, book, user.id, lease.toLowerCase(), ordinal);
      return p;
    });
  }

  private find(sid: string, owner: Owner) {
    return this.db.prepare(`SELECT c.*,p.user_id,p.book_id,p.generation,p.playback_id FROM media_chapters c
      JOIN media_processes p ON p.id=c.process_id WHERE c.sid=? AND p.user_id=? AND p.family=?`)
      .get(sid, owner.user.id, owner.family) as Resource | undefined;
  }

  private check(req: IncomingMessage, r: Resource) {
    const owner = this.owner(req, r.book_id);
    if (owner.family !== r.family || owner.user.id !== r.user_id) throw missing();
    if (!this.enabled) throw new PlanConflict('mode_disabled');
    const now = Date.now();
    const manifest = this.currentMedia.get(r.sid, keyOf(r.sid), now, now) as Manifest | undefined;
    if (!manifest) throw expired();
    this.cast.checkMediaLease(owner.user, r.book_id, r, keyOf(r.sid), r.chapter_ordinal);
    return manifest;
  }

  async open(req: IncomingMessage, book: string, body: Input, signal: AbortSignal) {
    const owner = this.owner(req, book);
    if (!this.enabled) return empty('mode_disabled');
    const { request_id, playback_id, chapter_ordinal: ordinal, content_version, reader_version, cast_revision_id: castId,
      plan_revision_id, manifest_id, source, offset } = body;
    const fields = ['request_id','playback_id','chapter_ordinal','content_version','reader_version','cast_revision_id','plan_revision_id','manifest_id','source','offset'];
    if (Object.keys(body).some(k => !fields.includes(k)) || !uuid(request_id) || !uuid(playback_id) || typeof ordinal !== 'number' ||
        !Number.isSafeInteger(ordinal) || ordinal < 1 || !uuid(castId) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        (source !== 'text' && source !== 'heading') || (plan_revision_id === undefined) !== (manifest_id === undefined)) throw invalid();
    const fingerprint = digest([book, ...fields.map(k => body[k])]);
    const existing = () => {
      const prior = this.db.prepare('SELECT sid FROM media_chapters WHERE family=? AND request_id=?').get(owner.family, request_id);
      if (!prior) return;
      const row = this.find(String(prior.sid), owner);
      if (!row || row.request_digest !== fingerprint) throw new PlanConflict('request_conflict');
      this.check(req, row);
      return publicBinding(row, JSON.parse(row.parts));
    };
    const previous = existing();
    if (previous) return previous;
    const expected = this.process(owner, book, playback_id);
    if (expected?.closed) throw expired();
    const base = this.plans.base(book, ordinal);
    if (content_version !== base.content_version || reader_version !== `v${base.content_version}:${base.content_hash}`) throw new PlanConflict('content_changed');
    const token = this.cast.getSharedPlayback(owner.user, book);
    if (castId !== token.cast_revision_id) throw new PlanConflict('cast_changed');
    const manifest = this.plans.active(base, castId);
    if (manifest_id !== undefined && (manifest?.id !== manifest_id || manifest.plan_id !== plan_revision_id)) throw new PlanConflict();
    if (!manifest || this.plans.load(manifest.plan_id).analysis_revision_id !== token.analysis_revision_id) return empty('no_manifest');
    const verify = () => {
      signal.throwIfAborted();
      const live = this.owner(req, book);
      if (live.family !== owner.family || live.user.id !== owner.user.id) throw missing();
      this.cast.assertSharedCurrent(live.user, book, { ...token, chapter_ordinal: ordinal });
      if (this.plans.active(base, castId)?.id !== manifest.id) throw new PlanConflict();
    };
    const index = await indexChapter(this.plans, manifest, source, offset, verify);
    verify();
    if (!index) return empty('incomplete_audio');
    return atomic(this.db, () => {
      signal.throwIfAborted();
      const prior = existing();
      if (prior) return prior;
      if (this.process(owner, book, playback_id)?.generation !== expected?.generation) throw new PlanConflict('generation_changed');
      verify();
      if (index.parts.some(p => !this.plans.audio.mediaCurrent(this.plans.key(manifest, p), p.hash))) throw new PlanConflict('audio_changed');
      const sid = randomUUID();
      const lease = keyOf(sid);
      const p = this.activate(owner, book, playback_id, lease);
      const now = Date.now();
      const expires = now + ACTIVE;
      const args = [book, owner.user.id, lease, ordinal] as const;
      this.db.prepare(`INSERT INTO book_cast_reader_leases(book_id,user_id,playback_id,chapter_ordinal,cast_revision_id,
        content_hash,content_version,analysis_revision_id,expires_at,state) VALUES(?,?,?,?,?,?,?,?,?,'playing')`)
        .run(...args, castId, base.content_hash, content_version, token.analysis_revision_id, expires);
      this.db.prepare(`INSERT INTO tts_plan_sessions(book_id,user_id,playback_id,chapter_ordinal,mode,protocol,content_version,
        plan_id,manifest_id,cast_revision_id,expires) VALUES(?,?,?,?,'cast',1,?,?,?,?,?)`)
        .run(...args, content_version, manifest.plan_id, manifest.id, castId, expires);
      this.db.prepare(`INSERT INTO media_chapters(sid,process_id,family,request_id,request_digest,chapter_ordinal,content_version,
        content_hash,cast_revision_id,plan_revision_id,manifest_id,start_sample,parts,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(sid, p.id, owner.family, request_id, fingerprint, ordinal, content_version, base.content_hash, castId,
          manifest.plan_id, manifest.id, index.start, JSON.stringify(index.parts), now, expires);
      this.plans.audio.touch(book, owner.user.id, p.id, ordinal, token);
      return publicBinding(this.find(sid, owner)!, index.parts);
    });
  }

  private renew(r: Resource, state: 'playing' | 'paused', samples: number) {
    const now = Date.now();
    const expires = state === 'paused' ? Math.min(r.expires, now + PAUSED)
      : now + Math.min(MAX_PLAYING, Math.ceil(samples / MIN_PLAYBACK_SAMPLES_PER_MS) + ACTIVE);
    const args = [r.book_id, r.user_id, keyOf(r.sid)] as const;
    this.db.prepare('UPDATE media_chapters SET state=?, expires=? WHERE sid=?').run(state, expires, r.sid);
    this.db.prepare('UPDATE media_processes SET touched=? WHERE id=?').run(now, r.process_id);
    this.db.prepare(`UPDATE tts_plan_sessions SET expires=? WHERE book_id=? AND user_id=? AND playback_id=? AND mode='cast'`).run(expires, ...args);
    this.db.prepare('UPDATE book_cast_reader_leases SET expires_at=?,state=? WHERE book_id=? AND user_id=? AND playback_id=?').run(expires, state, ...args);
    this.plans.audio.touch(r.book_id, r.user_id, r.process_id, r.chapter_ordinal,
      { content_version: r.content_version, cast_revision_id: r.cast_revision_id }, state === 'paused');
    return expires;
  }

  private activity(r: Resource, parts: MediaPart[], body: Input) {
    const { sequence, state, position_sample, played_ms, intervals } = body;
    const size = parts.at(-1)!.end_sample;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1 ||
        typeof played_ms !== 'number' || !Number.isSafeInteger(played_ms) || played_ms < 0 ||
        typeof position_sample !== 'number' || !Number.isSafeInteger(position_sample) || position_sample < 0 || position_sample > size ||
        !Array.isArray(intervals) || intervals.length > 256 || intervals.some(i => !Array.isArray(i) || i.length !== 2 ||
          !i.every(Number.isSafeInteger) || i[0] < 0 || i[0] >= i[1] || i[1] > size) ||
        (state !== 'paused' && state !== 'playing' && state !== 'ended' && state !== 'completed')) throw invalid();
    if (sequence <= r.sequence) return { ok: true, sequence: r.sequence, expires_at: r.expires };
    const heard = mergeIntervals(JSON.parse(r.heard), intervals as Intervals);
    const elapsed = Date.now() - r.created;
    if (heard.length > 4096 || played_ms < r.played_ms || played_ms > elapsed + 1500 ||
        heard.reduce((n, i) => n + i[1] - i[0], 0) > (played_ms + 100) * 48) throw invalid();
    const mediaId = digest(parts.map(p => [p.hash,p.length]));
    const prior = this.db.prepare('SELECT * FROM media_coverage WHERE process_id=? AND manifest_id=?').get(r.process_id, r.manifest_id);
    const all = mergeIntervals(prior?.identity === mediaId ? JSON.parse(String(prior.heard)) : [], heard);
    this.db.prepare('INSERT OR REPLACE INTO media_coverage VALUES(?,?,?,?)').run(r.process_id, r.manifest_id, mediaId, JSON.stringify(all));
    const hitCount = (ranges: Intervals) => parts.filter(p => ranges.some(([a,b]) => a < p.end_sample && b > p.start_sample)).length;
    const hits = hitCount(heard) - hitCount(JSON.parse(r.heard));
    if (hits || played_ms > r.played_ms) this.db.prepare(`INSERT INTO shared_audio_playback_usage VALUES(?,?,?,1,?,?)
      ON CONFLICT(book_id,user_id,day,cache_hit) DO UPDATE SET plays=plays+excluded.plays,duration_ms=duration_ms+excluded.duration_ms`)
      .run(r.book_id, r.user_id, new Date().toISOString().slice(0,10), hits, played_ms-r.played_ms);
    this.db.prepare('UPDATE media_chapters SET sequence=?,played_ms=?,heard=? WHERE sid=?').run(sequence, played_ms, JSON.stringify(heard), r.sid);
    const complete = state === 'completed' && position_sample === size && parts.every(p => p.source !== 'text' ||
      all.some(([a,b]) => a <= p.start_sample && b >= p.end_sample));
    this.progress.report({ book_id: r.book_id, user_id: r.user_id, session_id: r.process_id, ordinal: r.chapter_ordinal,
      content_version: r.content_version, cast_revision_id: r.cast_revision_id }, keyOf(r.sid),
      state === 'completed' && !complete ? 'ended' : state, { sequence, rate: body.rate,
        remaining_ms: Math.ceil((size - position_sample) / 24), played_ms: played_ms - r.played_ms });
    if (state === 'playing' || state === 'paused') {
      return { ok: true, sequence, expires_at: this.renew(r, state, size) };
    }
    if (complete) this.db.prepare('INSERT OR IGNORE INTO tts_plan_finished VALUES(?,?,?,?)').run(r.book_id,r.user_id,r.process_id,r.manifest_id);
    this.release(r, keyOf(r.sid));
    return { ok: true, sequence, completed: complete };
  }

  private async nextAudio(req: IncomingMessage, res: ServerResponse, owner: Owner, r: Resource, current: Manifest) {
    const unavailable = () => { res.writeHead(204).end(); };
    const verifyPublished = (nextId = current.id) => {
      const count = this.publishedMedia.get(current.id, nextId)?.count;
      if (count !== (nextId === current.id ? 1 : 2)) throw new PlanConflict('revision_changed');
    };
    verifyPublished();
    const ordinal = r.chapter_ordinal + 1;
    const next = this.plans.active({ ...current, chapter_ordinal: ordinal }, r.cast_revision_id);
    if (!next) return unavailable();
    const chapter = getChapter(this.db, r.book_id, ordinal);
    if (!chapter) return unavailable();
    const analysis = this.plans.load(next.plan_id).analysis_revision_id;
    if (!analysis) return unavailable();
    this.cast.assertSharedCurrent(owner.user, r.book_id, {
      content_version: r.content_version, cast_revision_id: r.cast_revision_id,
      analysis_revision_id: analysis, chapter_ordinal: ordinal,
    });
    const verify = () => {
      if (res.destroyed) throw new Error('audio transfer closed');
      this.check(req, r);
      verifyPublished(next.id);
    };
    let index: Awaited<ReturnType<typeof indexChapter>>;
    try {
      const source = /[\p{L}\p{N}\p{S}]/u.test(chapter.text) ? 'text' : 'heading';
      if (source === 'heading' && !chapter.title) return unavailable();
      index = await indexChapter(this.plans, next, source, 0, verify);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'audio_corrupt') throw error;
      verify();
      return unavailable();
    }
    verify();
    if (!index) return unavailable();
    const { parts } = index;
    const wav = virtualWav(parts);
    if (wav.byteLength > this.nextAudioMaxBytes) return unavailable();
    const keys = parts.map(part => this.plans.key(next, part));
    if (parts.some((part, i) => !this.plans.audio.mediaCurrent(keys[i]!, part.hash))) return unavailable();
    if (req.headers.range === undefined) res.setHeader('X-Playback-Revision', mediaRevision(next.id, next.plan_id, parts));
    await this.plans.audio.withMediaReader(keys, parts, read => serveChapterAudio(req, res, wav, read, verify));
  }

  async resource(req: IncomingMessage, res: ServerResponse, sid: string, action: string, url: URL, body: Input) {
    const owner = this.owner(req);
    if (req.method === 'POST' && action === 'activity') return atomic(this.db, () => {
      // Read the acknowledged sequence and cumulative counters under the same write lock.
      const current = this.find(sid, owner);
      if (!current) throw missing();
      try {
        this.check(req, current);
      } catch (error) {
        // The player must be able to classify a lease conflict from headers
        // even when the error body is delayed past its reporting deadline.
        if ((error instanceof PlanConflict || error instanceof BookCastError) && error.status === 409) {
          res.setHeader('X-Playback-Error', error.code);
          if (res.hasHeader('Access-Control-Allow-Origin')) {
            res.appendHeader('Access-Control-Expose-Headers', 'X-Playback-Error');
          }
        }
        throw error;
      }
      return this.activity(current, JSON.parse(current.parts), body);
    });
    const r = this.find(sid, owner);
    if (!r) throw missing();
    if (!readableBook(this.db, owner.user, r.book_id)) throw missing();
    if (req.method === 'DELETE' && !action) {
      atomic(this.db, () => this.release(this.process(owner, r.book_id, r.playback_id)!, keyOf(sid)));
      return { ok: true };
    }
    const manifest = this.check(req, r);
    if (req.method === 'GET' && action === 'next-audio') return this.nextAudio(req, res, owner, r, manifest);
    const parts: MediaPart[] = JSON.parse(r.parts);
    if (req.method === 'GET' && !action) return publicBinding(r, parts);
    if (req.method === 'GET' && action === 'timeline') {
      const cursor = url.searchParams.get('cursor') ?? '0';
      if (!/^\d+$/.test(cursor) || Number(cursor) >= parts.length) throw invalid();
      const end = Number(cursor) + 128;
      return { parts: parts.slice(Number(cursor), end).map(publicPart), next_cursor: end < parts.length ? end : null };
    }
    if (action !== 'audio' || (req.method !== 'GET' && req.method !== 'HEAD')) throw missing();
    let renewAt = Date.now() + 30_000;
    const keys = parts.map(part => this.plans.key(manifest, part));
    if (req.method === 'GET' && req.headers.range === undefined) {
      res.setHeader('X-Playback-Revision', mediaRevision(manifest.id, manifest.plan_id, parts));
    }
    const verify = () => {
      this.check(req, r);
      if (Date.now() >= renewAt) {
        const active = this.find(sid, owner)!;
        if (active.state === 'playing') atomic(this.db, () => this.renew(active, 'playing', parts.at(-1)!.end_sample));
        renewAt = Date.now() + 30_000;
      }
    };
    const wav = virtualWav(parts);
    // Keep tiny probes cheap, but batch object leases on long explicit and open-ended ranges.
    const range = /^bytes=([0-9]+)-([0-9]*)$/i.exec(req.headers.range ?? '');
    const count = range ? Math.min(wav.byteLength, range[2] ? Number(range[2]) + 1 : wav.byteLength) - Number(range[1]) : 0;
    if (req.method === 'HEAD' || (req.headers.range !== undefined && !(count > 512 * 1024))) {
      await serveChapterAudio(req, res, wav, (i, start, end) => this.plans.audio.readMedia(keys[i]!, parts[i]!.hash, start, end), verify);
    } else {
      await this.plans.audio.withMediaReader(keys, parts, read => serveChapterAudio(req, res, wav, read, verify));
    }
  }
}
