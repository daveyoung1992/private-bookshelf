import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBook } from '../src/admin.ts';
import { loadConfig } from '../src/config.ts';
import { createDatabase, getChapter, withImmediateTransaction } from '../src/db.ts';
import { chapterId, segmentId } from '../src/tts/audio-identity.ts';
import { AudioJobs } from '../src/tts/audio-jobs.ts';
import { BookCast } from '../src/tts/book-cast.ts';
import { indexChapter } from '../src/tts/chapter-audio-index.ts';
import { DEFAULT_FORMAT } from '../src/tts/formats.ts';
import { ManagedTtsSettings } from '../src/tts/managed-settings.ts';
import { ReadingPlanStore } from '../src/tts/reading-plan-store.ts';
import { SharedAudio } from '../src/tts/shared-audio.ts';
import { indexWav, virtualWav } from '../src/tts/virtual-wav.ts';
import { buildSineWav } from '../src/tts/wav.ts';

const title = '雨夜';
const text = '甲。 \n乙🦉！\n丙。';
const speakerStart = text.indexOf('乙');
const fallbackStart = text.indexOf('丙');
const ranges = [
  { source: 'heading', start: 0, end: title.length, character: null, role: null },
  { source: 'text', start: 0, end: '甲。'.length, character: null, role: null },
  { source: 'text', start: speakerStart, end: text.indexOf('\n', speakerStart), character: 'speaker', role: 'speaker' },
  { source: 'text', start: fallbackStart, end: text.length, character: 'unvoiced', role: null },
] as const;
type Clip = { source: 'heading' | 'text'; start: number; end: number; character: string | null; role: string | null };

function fixture(t: TestContext, clips: readonly Clip[] = ranges, chapterText = text, recordings?: Buffer[]) {
  const directory = mkdtempSync(join(tmpdir(), 'pbs-legacy-chapter-'));
  const db = createDatabase(loadConfig({ PBS_DB_PATH: ':memory:' }));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const audio = new SharedAudio(db, ':memory:', { directory });
  const ai = { getCastAnalysis: () => assert.fail('legacy indexing must use the recorded analysis revision') };
  const cast = new BookCast(db, ai, new ManagedTtsSettings(db, {}));
  const jobs = new AudioJobs(db, cast, { autoStart: false, storageEnabled: () => true,
    render: async () => assert.fail('legacy indexing must not synthesize') });
  t.after(() => jobs.close());
  const book = createBook(db, { title: 'Legacy recording fixture', language: 'zh-CN',
    chapters: [{ title, text: chapterText }, { title: '后记', text: '另一章。' }] });
  const chapter = getChapter(db, book.id, 1)!;
  const chapterKey = { book_id: book.id, content_version: book.contentVersion ?? 1, cast_revision_id: 'cast', chapter_ordinal: 1 };
  const storage = chapterId(chapterKey);
  db.prepare(`INSERT INTO book_cast_revisions (book_id, state, id, content_hash, content_version,
    analysis_revision_id, narration_voice_id, assignments_json, fallback, updated_at)
    VALUES (?, 'published', ?, ?, ?, 'analysis', 'narrator', ?, 'sentence', '2026-01-01')`)
    .run(book.id, chapterKey.cast_revision_id, book.contentHash, chapterKey.content_version, JSON.stringify([
      { character_id: 'speaker', voice_id: 'speaker-group' }, { character_id: 'unvoiced', voice_id: 'narrator' },
    ]));

  const keys = clips.map(({ source, start, end }) => ({ ...chapterKey, source, start, end }));
  for (const [position, key] of keys.entries()) {
    const { role } = clips[position]!;
    assert.ok(audio.put(key, { audio: recordings?.[position] ?? buildSineWav({ sampleRate: 24000, durationMs: 10 + position, frequencyHz: 300 }),
      contentType: 'audio/wav', actualVoiceId: role ? 'speaker-member' : 'narrator', provider: 'mock', roleKey: JSON.stringify(role) }));
  }
  assert.ok(audio.markComplete(chapterKey, keys));
  const ids = keys.map(key => segmentId(key));
  const addJob = (id: string) => {
    db.prepare(`INSERT INTO audio_jobs (id, book_id, content_hash, content_version, cast_revision_id, analysis_revision_id,
      language, format, selection_json, chapter_start, chapter_end, requested_by, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'cast', 'analysis', 'zh-CN', ?, '{}', 1, 2, 'fixture', 'running', '2026-01-01', '2026-01-01')`)
      .run(id, book.id, book.contentHash, chapterKey.content_version, DEFAULT_FORMAT);
    db.prepare(`INSERT INTO audio_job_chapters (job_id, ordinal, content_hash, planned, completed) VALUES (?, 1, ?, 1, 1), (?, 2, ?, 0, 0)`)
      .run(id, chapter.contentHash, id, getChapter(db, book.id, 2)!.contentHash);
    const insert = db.prepare(`INSERT INTO audio_job_segments (job_id, ordinal, position, source, start, end, character_id, completed)
      VALUES (?, 1, ?, ?, ?, ?, ?, 1)`);
    for (const [position, { source, start, end, character }] of clips.entries()) insert.run(id, position, source, start, end, character);
  };
  addJob('original');
  const store = new ReadingPlanStore(db, audio, ai);
  const manifest = store.active(store.base(book.id, 1), chapterKey.cast_revision_id)!;
  assert.equal(manifest.storage_chapter_id, storage);
  assert.equal(store.load(manifest.plan_id).origin, 'legacy');
  return { db, audio, store, manifest, ids, keys, addJob,
    open: (source: Clip['source'] = 'text', offset = 0, check = () => {}) => indexChapter(store, manifest, source, offset, check) };
}

test('registered legacy audio follows the completed chapter order of a running job', async (t) => {
  const f = fixture(t);
  f.addJob('same-recorded-order');
  const before = f.store.load(f.manifest.plan_id);
  const counts = () => f.db.prepare(`SELECT total_changes() AS changes,
    (SELECT count(*) FROM tts_manifest_entries) AS entries`).get();
  const snapshot = counts();
  f.db.exec('PRAGMA query_only = ON');
  const result = await f.open('text', '甲。'.length);
  assert.ok(result);
  assert.deepEqual(result.parts.map(p => [p.source, p.start, p.end, p.sentence_start, p.start_sample, p.end_sample]), [
    ['heading', 0, title.length, 0, 0, 240], ['text', 0, 2, 0, 240, 504],
    ['text', speakerStart, ranges[2].end, speakerStart, 504, 792], ['text', fallbackStart, text.length, fallbackStart, 792, 1104],
  ]);
  assert.equal(result.start, 504);
  assert.equal((await f.open('heading'))?.start, 0);
  assert.equal((await f.open('text', 1))?.start, 240, 'a position within a clip resumes at its first sample');
  assert.equal((await f.open('text', speakerStart + 1))?.start, 504, 'resume never advances past the containing clip');
  await assert.rejects(f.open('text', speakerStart + 2), { code: 'invalid_anchor' });
  await assert.rejects(f.open('text', 0, () => { throw new Error('authorization revoked'); }), /authorization revoked/);
  assert.deepEqual(f.store.load(f.manifest.plan_id), before);
  assert.deepEqual(before.parts, []);
  assert.deepEqual(counts(), snapshot);
});

test('legacy audio with cold metadata uses indexMedia and keeps the plan empty', async (t) => {
  const f = fixture(t);
  f.db.exec('DELETE FROM shared_audio_media_metadata');
  assert.ok(await f.open());
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM shared_audio_media_metadata').get()?.n, ranges.length);
  assert.deepEqual(f.store.load(f.manifest.plan_id).parts, []);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM tts_manifest_entries').get()?.n, 0);
});

const bytesPerMs = 48;

function pcmClip(...sections: Array<[ms: number, amplitude: number]>) {
  const length = sections.reduce((bytes, [ms]) => bytes + ms * bytesPerMs, 0);
  const wav = virtualWav([{ offset: 0, length }]);
  const [header] = wav.slices(0, 44);
  assert.ok(Buffer.isBuffer(header));
  const pcm = Buffer.alloc(length);
  let offset = 0;
  for (const [ms, amplitude] of sections) {
    for (let byte = 0; byte < ms * bytesPerMs; byte += 2) {
      pcm.writeInt16LE(byte % 4 ? -amplitude : amplitude, offset + byte);
    }
    offset += ms * bytesPerMs;
  }
  return Buffer.concat([header, pcm]);
}

function spliceFixture(t: TestContext, left: string, right: string, leftWav: Buffer, rightWav: Buffer,
  { gap = '', rightCharacter = 'speaker', rightRole = 'speaker' }: { gap?: string; rightCharacter?: string | null; rightRole?: string | null } = {}) {
  const rightStart = left.length + gap.length;
  const body = left + gap + right;
  const clips = [ranges[0],
    { source: 'text', start: 0, end: left.length, character: 'speaker', role: 'speaker' },
    { source: 'text', start: rightStart, end: body.length, character: rightCharacter, role: rightRole },
  ] as const;
  const recordings = [pcmClip([80, 700], [130, 0]), leftWav, rightWav];
  return { ...fixture(t, clips, body, recordings), recordings, rightStart };
}

test('legacy same-role seam uses the original sentence and trims only edge padding in the virtual WAV', async (t) => {
  const left = pcmClip([90, 0], [230, 900], [9, 5], [190, 2]);
  const right = pcmClip([150, 0], [6, 6], [220, 1300], [100, 0]);
  const f = spliceFixture(t, '山风吹过', '空谷。', left, right, { gap: '　' });
  const readMedia = f.audio.readMedia.bind(f.audio);
  const probes = t.mock.method(f.audio, 'readMedia', readMedia);
  const indexed = await f.open('text', f.rightStart);
  assert.ok(indexed);
  const [heading, first, second] = indexed.parts;
  assert.ok(heading && first && second);
  assert.deepEqual(probes.mock.calls.map(({ arguments: [key, , start, end] }) => [key.start, start, end]), [
    [0, 44, left.length], [f.rightStart, 44, right.length],
  ]);
  const leftEnd = left.length - 150 * bytesPerMs;
  const rightFrom = 44 + 110 * bytesPerMs;
  assert.deepEqual(indexed.parts.map((p) => [p.offset, p.length]), [
    [44, f.recordings[0]!.length - 44], [44, leftEnd - 44], [rightFrom, right.length - rightFrom],
  ]);
  assert.deepEqual([first.sentence_start, second.sentence_start], [0, 0]);
  assert.deepEqual([first.start, first.end, second.start, second.end], [0, '山风吹过'.length, f.rightStart, f.rightStart + '空谷。'.length]);
  assert.deepEqual(indexed.parts.map((p) => [p.start_sample, p.end_sample]), [[0, 5040], [5040, 13896], [13896, 22680]]);
  assert.equal(indexed.start, second.start_sample);

  const wav = virtualWav(indexed.parts);
  assert.equal(wav.durationMs, 945);
  const readVirtual = async (start: number, end: number) => Buffer.concat(await Promise.all(
    [...wav.slices(start, end)].map((slice) => Buffer.isBuffer(slice) ? slice :
      readMedia(f.keys[slice.index]!, indexed.parts[slice.index]!.hash, slice.start, slice.end)),
  ));
  const played = await readVirtual(0, wav.byteLength);
  const expected = Buffer.concat([f.recordings[0]!.subarray(44), left.subarray(44, leftEnd), right.subarray(rightFrom)]);
  assert.deepEqual(indexWav(played), { offset: 44, length: expected.length });
  assert.deepEqual(played.subarray(44), expected);
  const splice = 44 + second.start_sample * 2;
  assert.deepEqual(await readVirtual(splice - 3, splice + 3),
    Buffer.concat([left.subarray(leftEnd - 3, leftEnd), right.subarray(rightFrom, rightFrom + 3)]));
  for (const [i, part] of indexed.parts.entries()) {
    const original = f.recordings[i]!;
    assert.deepEqual(await readMedia(f.keys[i]!, part.hash, 0, original.length), original);
  }
});

test('a hard split within a sentence trims half-second padding between multi-sentence clips', async (t) => {
  const left = pcmClip([180, 900], [500, 0]);
  const right = pcmClip([90, 0], [210, 900]);
  const f = spliceFixture(t, '山雨初停。忽然吹起一阵', '风。天又暗了。', left, right);
  const indexed = await f.open('heading');
  assert.ok(indexed);
  assert.equal(indexed.parts[1]!.length, 220 * bytesPerMs);
  assert.equal(indexed.parts[2]!.offset, 44 + 50 * bytesPerMs);
});

test('a legacy join can shorten one padded edge while preserving the other clip byte for byte', async (t) => {
  const left = pcmClip([240, 900]);
  const right = pcmClip([180, 1], [200, 1300]);
  const f = spliceFixture(t, '山风吹过', '空谷。', left, right);
  const indexed = await f.open();
  assert.ok(indexed);
  const [, first, second] = indexed.parts;
  assert.ok(first && second);
  assert.deepEqual({ offset: first.offset, length: first.length }, indexWav(left));
  assert.equal(second.offset, 44 + 140 * bytesPerMs);
  assert.equal(second.length, 240 * bytesPerMs);
  assert.equal(second.start_sample, first.end_sample);
});

test('a versioned manifest keeps its published sentence markers and full PCM ranges', async (t) => {
  const left = pcmClip([150, 700], [180, 0]);
  const right = pcmClip([180, 0], [150, 900]);
  const f = spliceFixture(t, '山风吹过', '空谷。', left, right);
  const store = new ReadingPlanStore(f.db, f.audio, { getCastAnalysis: () => null });
  const plan = store.compile(store.base(f.manifest.book_id, 1), null, false, (_part, value) => value.length <= 4);
  assert.deepEqual(plan.parts.map(({ source, start, end, sentence_start }) => [source, start, end, sentence_start]),
    [['heading', 0, title.length, 0], ['text', 0, 4, 0], ['text', 4, 7, 0]]);
  const manifest = store.createManifest(plan, f.manifest.cast_revision_id, 'staging', f.manifest.id);
  const { recordings } = f;
  for (const [i, part] of plan.parts.entries()) {
    const key = store.key(manifest, part);
    const lease = f.audio.reserve(key);
    assert.ok(lease);
    try {
      assert.ok(f.audio.put(key, { audio: recordings[i]!, contentType: 'audio/wav', actualVoiceId: 'narrator', provider: 'mock' }, lease));
    } finally {
      lease.release();
    }
  }
  withImmediateTransaction(f.db, () => store.activate(manifest, f.manifest));
  const readMedia = t.mock.method(f.audio, 'readMedia', () => assert.fail('versioned indexing must not probe clip edges'));
  const indexed = await indexChapter(store, store.manifest(manifest.id), 'text', 4, () => {});
  assert.ok(indexed);
  assert.equal(readMedia.mock.callCount(), 0);
  assert.deepEqual(indexed.parts.map((p) => ({ offset: p.offset, length: p.length })), recordings.map(indexWav));
  assert.deepEqual(indexed.parts.map((p) => p.sentence_start), plan.parts.map((p) => p.sentence_start));
  assert.equal(indexed.start, (recordings[0]!.length + left.length - 88) / 2);
});

test('legacy seams without sufficient textual or audio evidence preserve the original PCM ranges', async (t) => {
  const paddedLeft = pcmClip([150, 700], [180, 0]);
  const paddedRight = pcmClip([180, 0], [150, 900]);
  type Case = {
    name: string; left?: string; right?: string; gap?: string; leftWav?: Buffer; rightWav?: Buffer;
    differentRole?: boolean; differentVoice?: boolean; fails?: boolean; shortRead?: boolean;
    separate?: boolean; reads: number;
  };
  const cases: Case[] = [
    { name: 'no added padding', leftWav: pcmClip([240, 700]), rightWav: pcmClip([240, 900]), reads: 2 },
    { name: 'short pause', leftWav: pcmClip([150, 700], [65, 0]), rightWav: pcmClip([65, 0], [150, 900]), reads: 2 },
    { name: 'soft audible edges', leftWav: pcmClip([150, 700], [180, 5]), rightWav: pcmClip([180, 5], [150, 900]), reads: 2 },
    { name: 'signal outside the probe', leftWav: pcmClip([150, 700], [970, 0]), reads: 2 },
    { name: 'clip containing only silence', leftWav: pcmClip([330, 0]), reads: 2 },
    { name: 'different roles sharing a voice', differentRole: true, reads: 0 },
    { name: 'same role with different recorded voices', differentVoice: true, reads: 0 },
    { name: 'sentence boundary', left: '他走了。', separate: true, reads: 0 },
    { name: 'sentence boundary with opening quote', left: '他说。', gap: '「', separate: true, reads: 0 },
    { name: 'newline in the left recording', left: '他走了\n', separate: true, reads: 0 },
    { name: 'paragraph break in the gap', gap: '\r\n', separate: true, reads: 0 },
    { name: 'comma at the left edge', left: '他走了，', reads: 0 },
    { name: 'comma at the right edge', right: '，回头看', reads: 0 },
    { name: 'ellipsis between recorded ranges', gap: '……', reads: 0 },
    { name: 'read failure', fails: true, reads: 2 },
    { name: 'short read', shortRead: true, reads: 2 },
  ];
  for (const c of cases) await t.test(c.name, async (t) => {
    const f = spliceFixture(t, c.left ?? '他走了', c.right ?? '几步。', c.leftWav ?? paddedLeft, c.rightWav ?? paddedRight,
      { gap: c.gap, ...(c.differentRole ? { rightCharacter: 'unvoiced', rightRole: null } : {}) });
    const setVoice = f.db.prepare('UPDATE shared_audio_segments SET actual_voice_id = ? WHERE id = ?');
    if (c.differentRole) setVoice.run('speaker-member', f.ids[2]!);
    if (c.differentVoice) setVoice.run('another-speaker-member', f.ids[2]!);
    const readMedia = f.audio.readMedia.bind(f.audio);
    const reads = t.mock.method(f.audio, 'readMedia', async (...args: Parameters<SharedAudio['readMedia']>) => {
      if (c.fails && args[0].start === f.rightStart) throw new Error('probe unavailable');
      const bytes = await readMedia(...args);
      return c.shortRead ? bytes.subarray(0, -2) : bytes;
    });
    const result = await f.open();
    assert.ok(result);
    assert.equal(reads.mock.callCount(), c.reads);
    assert.deepEqual(result.parts.map((p) => ({ offset: p.offset, length: p.length })), f.recordings.map(indexWav));
    assert.equal(result.parts.at(-1)!.end_sample, f.recordings.reduce((samples, wav) => samples + (wav.length - 44) / 2, 0));
    assert.equal(result.parts[2]!.sentence_start, c.separate ? f.rightStart - (c.gap === '「' ? 1 : 0) : 0);
  });
});

test('legacy index rejects missing and contradictory recording evidence', async (t) => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['absent expected list', ({ db }) => db.exec('UPDATE shared_audio_chapters SET expected = NULL')],
    ['malformed expected list', ({ db }) => db.exec("UPDATE shared_audio_chapters SET expected = '{'")],
    ['reordered expected list', ({ db, ids }) => db.prepare('UPDATE shared_audio_chapters SET expected = ?').run(JSON.stringify([...ids].reverse()))],
    ['incomplete chapter', ({ db }) => db.exec('UPDATE audio_job_chapters SET completed = 0')],
    ['incomplete segment', ({ db }) => db.exec('UPDATE audio_job_segments SET completed = 0 WHERE position = 1')],
    ['missing position', ({ db }) => db.exec('UPDATE audio_job_segments SET position = 4 WHERE position = 3')],
    ['chapter hash mismatch', ({ db }) => db.exec("UPDATE audio_job_chapters SET content_hash = 'different'")],
    ['book hash mismatch', ({ db }) => db.exec("UPDATE audio_jobs SET content_hash = 'different'")],
    ['content version mismatch', ({ db }) => db.exec('UPDATE audio_jobs SET content_version = content_version + 1')],
    ['cast mismatch', ({ db }) => db.exec("UPDATE audio_jobs SET cast_revision_id = 'other-cast'")],
    ['analysis mismatch', ({ db }) => db.exec("UPDATE audio_jobs SET analysis_revision_id = 'other-analysis'")],
    ['format mismatch', ({ db }) => db.exec("UPDATE audio_jobs SET format = 'other-format'")],
    ['versioned job', ({ db }) => db.exec("UPDATE audio_job_chapters SET key_version = 2, manifest_id = 'versioned'")],
    ['unknown actual role', ({ db }) => db.exec("UPDATE shared_audio_segments SET role_key = NULL WHERE role_key <> 'null'")],
    ['wrong actual role', ({ db }) => db.exec("UPDATE shared_audio_segments SET role_key = 'null'")],
    ['wrong stored source', ({ db }) => db.exec("UPDATE shared_audio_segments SET source = 'text' WHERE source = 'heading'")],
    ['missing stored segment', ({ db }) => db.exec("DELETE FROM shared_audio_segments WHERE source = 'heading'")],
    ['conflicting successful jobs', ({ db, addJob }) => {
      addJob('conflict');
      db.exec("UPDATE audio_job_segments SET character_id = NULL WHERE job_id = 'conflict' AND position = 3");
    }],
  ];
  for (const [name, mutate] of cases) await t.test(name, async (t) => {
    const f = fixture(t);
    mutate(f);
    assert.equal(await f.open(), null);
    assert.deepEqual(f.store.load(f.manifest.plan_id).parts, []);
  });
});

test('legacy index requires ordered non-overlapping audible coverage of both sources', async (t) => {
  const cases: Array<[string, readonly Clip[]]> = [
    ['missing heading', ranges.slice(1)],
    ['heading follows the body', [...ranges.slice(1), ranges[0]]],
    ['missing audible body tail', ranges.slice(0, -1)],
    ['missing audible body interior', [ranges[0], ranges[1], ranges[3]]],
    ['overlap', [ranges[0], { ...ranges[1], end: speakerStart + 1 }, ...ranges.slice(2)]],
    ['split surrogate', [ranges[0], ranges[1], { ...ranges[2], end: speakerStart + 2 }, ranges[3]]],
  ];
  for (const [name, clips] of cases) await t.test(name, async (t) => {
    const f = fixture(t, clips);
    assert.equal(await f.open(), null);
  });
});

test('legacy index rejects stored evidence changed during media indexing', async (t) => {
  const f = fixture(t);
  const indexMedia = f.audio.indexMedia.bind(f.audio);
  t.mock.method(f.audio, 'indexMedia', async (key: Parameters<SharedAudio['indexMedia']>[0]) => {
    const media = await indexMedia(key);
    if (key.source === 'text' && key.start === fallbackStart) {
      f.db.prepare('UPDATE shared_audio_segments SET role_key = NULL WHERE id = ?').run(f.ids[0]!);
    }
    return media;
  });
  assert.equal(await f.open(), null);
});
