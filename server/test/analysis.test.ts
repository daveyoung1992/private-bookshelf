import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.ts";
import { RulesAnalyzer, analysisResult, cachedJob, latestJob, type Analyzer, type AnalysisOutput } from "../src/analysis/analyzer.ts";
import { AnalysisWorker } from "../src/analysis/worker.ts";
import { createDatabase } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { listBooks } from "../src/db.ts";

test("RulesAnalyzer recognizes speakers, dialogue and stable offsets", async () => {
  const analyzer = new RulesAnalyzer("rules-1");
  const text = "清晨，旅人出发了。\n他说：今天要走到灯塔。\n小明问：还远吗？\n她说：不远了。\n风吹过河岸。";
  const output = await analyzer.analyze({
    bookId: "b1", contentHash: "h1",
    chapters: [{ id: "c1", text }],
  });
  assert.equal(analyzer.version, "rules-1");

  const narrator = output.characters.find((c) => c.characterId === "narrator");
  assert.ok(narrator);
  assert.ok(output.characters.some((c) => c.characterId === "male"));
  assert.ok(output.characters.some((c) => c.characterId === "female"));
  assert.ok(output.characters.some((c) => c.displayName === "小明"));

  assert.equal(output.segments.length, 5);
  for (const segment of output.segments) {
    assert.equal(
      text.slice(segment.startOffset, segment.endOffset).trim(),
      text.split("\n")[segment.ordinal]!.trim(),
      "offsets must reproduce the original line",
    );
    assert.match(segment.textHash, /^[a-f0-9]{16}$/);
  }
  assert.equal(output.segments[1].characterId, "male");
  assert.equal(output.segments[1].isDialogue, true);
  assert.equal(output.segments[2].characterId.startsWith("char-"), true);
  assert.equal(output.segments[4].isDialogue, false);
  assert.equal(output.segments[4].characterId, "narrator");
});

test("quoted dialogue without a speaker hint stays unattributed", async () => {
  const output = await new RulesAnalyzer().analyze({
    bookId: "b", contentHash: "h",
    chapters: [{ id: "c", text: "「你好。」\n旁白继续。\n" }],
  });
  assert.equal(output.segments[0].isDialogue, true);
  assert.equal(output.segments[0].characterId, null);
  assert.equal(output.segments[1].characterId, "narrator");
});

test("worker caches per book and invalidates when analyzer_version changes", async () => {
  const app = createApp({ PBS_DB_PATH: ":memory:", PBS_ANALYZER_VERSION: "v1" });
  try {
    const book = listBooks(app.db)[0]!;
    const worker = new AnalysisWorker(app.db, new VersionedAnalyzer("v1"));
    const first = await worker.ensure(book.id, "user-1");
    assert.equal(first.status, "ready");
    const second = await worker.ensure(book.id, "user-2");
    assert.equal(second.id, first.id, "second user does not re-analyze");
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE book_id = ?").get(book.id)?.n, 1);

    const newer = new AnalysisWorker(app.db, new VersionedAnalyzer("v2"));
    const third = await newer.ensure(book.id, "user-3");
    assert.notEqual(third.id, first.id, "version bump invalidates cache");
    assert.equal(third.analyzerVersion, "v2");
    assert.ok(cachedJob(app.db, book.id, "v2"));
    assert.ok(!cachedJob(app.db, book.id, "v3"));
    assert.equal(latestJob(app.db, book.id, 'v2')?.id, third.id);
  } finally {
    app.db.close();
  }
});

test("failed jobs keep a bounded reason and retry produces a single ready result", async () => {
  const app = createApp({ PBS_DB_PATH: ":memory:" });
  try {
    const book = listBooks(app.db)[0]!;
    class FailingAnalyzer implements Analyzer {
      readonly version = "fail-1";
      async analyze(): Promise<AnalysisOutput> { throw new Error("provider exploded with internals"); }
    }
    const failing = new AnalysisWorker(app.db, new FailingAnalyzer());
    const failed = await failing.ensure(book.id, "user-1");
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "provider exploded with internals");

    const worker = new AnalysisWorker(app.db, new VersionedAnalyzer("fail-1"));
    const retried = await worker.retry(book.id, "user-1");
    assert.equal(retried.status, "ready");
    assert.equal(
      app.db.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE book_id = ? AND status = 'ready'").get(book.id)?.n,
      1,
    );
  } finally {
    app.db.close();
  }
});

test("content_hash drift invalidates cached results", () => {
  const config = loadConfig({ PBS_DB_PATH: ":memory:" });
  const db = createDatabase(config);
  try {
    const book = listBooks(db)[0]!;
    const worker = new AnalysisWorker(db, new VersionedAnalyzer("rules-x"));
    db.prepare("UPDATE books SET content_hash = ? WHERE id = ?").run("new-hash", book.id);
    // cachedJob checks the book's current hash, so a stale ready row is ignored.
    db.prepare(`INSERT INTO analysis_jobs (id, book_id, content_hash, analyzer_version, status, requested_by, created_at)
      VALUES ('stale', ?, 'old-hash', 'rules-x', 'ready', 'u', ?)`)
      .run(book.id, new Date().toISOString());
    assert.equal(cachedJob(db, book.id, "rules-x"), null);
    assert.equal(latestJob(db, book.id, "rules-x"), null);
  } finally {
    db.close();
  }
});

test('a late analyzer result cannot replace the current version result', async () => {
  const { db } = createApp({ PBS_DB_PATH: ':memory:' });
  const book = listBooks(db)[0]!;
  const pending = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const analyzer = new VersionedAnalyzer('rules-version-check');
  const worker = new AnalysisWorker(db, {
    version: analyzer.version,
    async analyze(input) {
      if (input.contentHash === book.contentHash) {
        entered.resolve();
        await pending.promise;
      }
      const output = await analyzer.analyze(input);
      output.characters[0].displayName = input.contentHash;
      return output;
    },
  });
  const old = worker.ensure(book.id, 'reader');
  try {
    await entered.promise;
    db.prepare('UPDATE books SET content_hash = ? WHERE id = ?').run('new-version', book.id);
    assert.equal(latestJob(db, book.id, analyzer.version), null);
    const current = await worker.ensure(book.id, 'reader');
    pending.resolve();
    assert.equal((await old).status, 'failed');
    assert.equal(current.status, 'ready');
    assert.equal(analysisResult(db, book.id).characters[0].displayName, 'new-version');
  } finally {
    pending.resolve();
    await old;
    db.close();
  }
});

class VersionedAnalyzer implements Analyzer {
  readonly version: string;
  constructor(version: string) { this.version = version; }
  async analyze(input: Parameters<Analyzer["analyze"]>[0]): Promise<AnalysisOutput> {
    return {
      characters: [{ characterId: "narrator", displayName: "旁白", aliases: [], genderHint: "neutral", description: "" }],
      segments: input.chapters.map((chapter, index) => ({
        chapterId: chapter.id, ordinal: index, startOffset: 0, endOffset: chapter.text.length,
        characterId: "narrator", textHash: "a".repeat(16), isDialogue: false,
      })),
    };
  }
}

after(() => undefined);
