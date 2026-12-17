import assert from "node:assert/strict";
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUser } from "../src/admin.ts";
import { readingFilePath } from "../src/reading-files.ts";
import { cleanChapters, type CleanupRule } from "../src/txt-cleanup.ts";
import { auth, jsonBody, startTestServer } from "./helpers.ts";

const ROOT = "/api/admin/imports";
const credential = randomUUID();

function upload(body: Uint8Array): RequestInit {
  return { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(body) };
}

function zipContents(bytes: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50;) {
    const size = bytes.readUInt32LE(at + 18);
    const nameEnd = at + 30 + bytes.readUInt16LE(at + 26);
    const start = nameEnd + bytes.readUInt16LE(at + 28);
    const name = bytes.toString("utf8", at + 30, nameEnd);
    entries.set(name, bytes.toString("utf8", start, start + size));
    at = start + size;
  }
  return entries;
}

test("publishes the same thousand chapters in the preview, SQLite and authorized EPUB, with durable confirm replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pbs-import-test-"));
  const env = { PBS_DB_PATH: join(directory, "test.sqlite"), PBS_ADMIN_PASSWORD: credential };
  let app = await startTestServer(env);
  try {
    const admin = await app.login("admin", credential);
    createUser(app.db, { username: "reader", password: credential, policy: "age", ageLimit: 10 });
    const member = await app.login("reader", credential);
    const titles = Array.from({ length: 1000 }, (_, index) => `第${index + 1}章 小标题${index + 1}`);
    const source = Buffer.from(`\ufeff序言正文。\r\n${titles.map((title, index) => `${title}\r\n正文 ${index + 1} 😀。`).join("\r\n")}`);
    const path = `${ROOT}?filename=${encodeURIComponent("长篇.txt")}`;
    assert.equal((await app.request(path, upload(source))).status, 401);
    assert.equal((await app.request(path, auth(member, upload(source)))).status, 403);
    const uploaded = await app.request(path, auth(admin, upload(source)));
    assert.equal(uploaded.status, 201);
    const { import: preview } = await uploaded.json();
    assert.equal(preview.detected_encoding, "utf-8");
    assert.equal(preview.sha256, createHash("sha256").update(source).digest("hex"));
    assert.equal(preview.chapter_count, 1001);
    assert.deepEqual(preview.chapters.map((chapter: { title: string }) => chapter.title), ["序言", ...titles]);
    const task = `${ROOT}/${preview.id}`;
    const response = await app.request(`${task}?chapter=1001`, auth(admin));
    assert.deepEqual((await response.json()).import.sample, {
      ordinal: 1001, title: titles[999], text: "正文 1000 😀。", truncated: false,
      original_title: titles[999], original_text: "正文 1000 😀。", original_truncated: false,
      cleanup_stats: [], cleanup_trace: [], trial: null,
    });
    assert.equal((await app.request(`${task}/confirm`, auth(admin, jsonBody({ revision: 0 })))).status, 409);
    const confirm = () => app.request(`${task}/confirm`, auth(admin, jsonBody({
      revision: preview.revision, author: '测试作者', age_min: 12,
    })));
    const results = await Promise.all([confirm(), confirm()]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 201]);
    const receipts = await Promise.all(results.map((result) => result.json()));
    assert.deepEqual(receipts[0], receipts[1]);
    const { book } = receipts[0];
    const enable = await app.request(`/api/admin/books/${book.id}`, auth(admin, jsonBody({ enabled: true }, { method: 'PUT' })));
    assert.equal(enable.status, 200);
    const enabledBook = app.db.prepare('SELECT author, age_min FROM books WHERE id = ?').get(book.id);
    assert.equal(enabledBook?.author, '测试作者');
    assert.equal(enabledBook?.age_min, 12);
    const chapterResponse = await app.request(`/api/books/${book.id}/chapters`, auth(admin));
    assert.deepEqual((await chapterResponse.json()).chapters.map(({ id: _, ...chapter }: { id: string }) => chapter), preview.chapters);
    assert.equal((await app.request(`/api/books/${book.id}/file`, auth(member))).status, 404);
    const file = await app.request(`/api/books/${book.id}/file`, auth(admin));
    assert.equal(file.status, 200);
    const epub = Buffer.from(await file.arrayBuffer());
    const entries = zipContents(epub);
    const toc = entries.get("EPUB/nav.xhtml")!;
    assert.deepEqual([...toc.matchAll(/href="chapter-(\d+)\.xhtml">([^<]+)/g)].map((link) => link[2]), ["序言", ...titles]);
    assert.match(entries.get("EPUB/chapter-1001.xhtml")!, /正文 1000 😀。/);
    const refs = app.db.prepare(`SELECT f.original_hash, f.epub_hash, f.content_hash, b.content_hash AS book_hash
      FROM reading_files f JOIN books b ON f.book_id = b.id WHERE b.id = ?`).get(book.id)!;
    assert.equal(refs.content_hash, refs.book_hash);
    assert.equal(refs.epub_hash, createHash("sha256").update(epub).digest("hex"));
    assert.deepEqual(await readFile(readingFilePath(env.PBS_DB_PATH, String(refs.original_hash))), source);
    const duplicate = await app.request(path, auth(admin, upload(source)));
    assert.deepEqual((await duplicate.json()).import.duplicate_book_ids, [book.id]);

    await app.close();
    app = await startTestServer(env);
    const afterRestart = await app.request(`${task}/confirm`, auth(await app.login("admin", credential), jsonBody({ revision: preview.revision })));
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(await afterRestart.json(), { book });

    const eligible = app.db.prepare('SELECT id FROM users WHERE username = ?').get('reader');
    app.db.prepare('UPDATE users SET age_limit = ? WHERE id = ?').run(12, eligible!.id);
    const progressPath = `/api/me/books/${book.id}/progress`;
    const progress = { chapter: 1001, position: 0.2, cfi: 'epubcfi(/6/2002!/4/4:2)', chapter_title: titles[999], book_fraction: 0.5 };
    const token = await app.login('reader', credential);
    assert.equal((await app.request(progressPath, auth(token, jsonBody(progress, { method: 'PUT' })))).status, 200);

    const snapshotDir = join(directory, 'snapshots');
    await promisify(execFile)(process.execPath, ['scripts/backup.mjs', env.PBS_DB_PATH, snapshotDir], {
      cwd: new URL('..', import.meta.url).pathname,
    });
    const snapshot = (await readdir(snapshotDir)).find((name) => name.endsWith('.db'));
    assert.ok(snapshot);
    const restoredPath = join(snapshotDir, snapshot);
    const restored = await startTestServer({ PBS_DB_PATH: restoredPath });
    try {
      const restoredToken = await restored.login('reader', credential);
      const restoredFile = await restored.request(`/api/books/${book.id}/file`, auth(restoredToken));
      assert.equal(restoredFile.status, 200);
      assert.deepEqual(Buffer.from(await restoredFile.arrayBuffer()), epub);
      assert.deepEqual(await readFile(readingFilePath(restoredPath, String(refs.original_hash))), source);
      const restoredProgress = await restored.request(progressPath, auth(restoredToken));
      assert.deepEqual(await restoredProgress.json(), { progress });
    } finally {
      await restored.close();
    }
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("can recover from a wrong encoding or rule and select paragraph or custom splits", async () => {
  const app = await startTestServer({ PBS_ADMIN_PASSWORD: credential });
  try {
    const admin = await app.login("admin", credential);
    const source = Buffer.concat([Buffer.from("Part 1\r\n"), Buffer.from("d6d0cec49439fc36", "hex"), Buffer.from("\r\n\r\nPart 2\r\nEnd")]);
    const request = auth(admin, upload(source));
    (request.headers as Headers).set("X-Upload-Filename", "book.txt");
    const { import: preview } = await (await app.request(ROOT, request)).json();
    assert.equal(preview.detected_encoding, "gb18030");
    assert.equal(preview.sample.text, "Part 1\n中文😀\n\nPart 2\nEnd");
    const path = `${ROOT}/${preview.id}`;
    const update = async (settings: object) => {
      const result = await app.request(`${path}/preview`, auth(admin, jsonBody(settings, { method: "PUT" })));
      assert.equal(result.status, 200);
      return (await result.json()).import;
    };
    const invalid = await update({ encoding: "utf-8" });
    assert.equal(invalid.status, "invalid");
    assert.equal((await app.request(`${path}/confirm`, auth(admin, jsonBody({ revision: invalid.revision })))).status, 422);
    assert.equal((await update({ encoding: "gb18030", chapter_rule: { pattern: "[" } })).status, "invalid");
    const paragraphs = await update({ chapter_rule: "paragraphs" });
    assert.equal(paragraphs.chapter_count, 2);
    const custom = await update({ chapter_rule: { pattern: "^Part [0-9]+$" } });
    assert.deepEqual(custom.chapters.map((chapter: { title: string }) => chapter.title), ["Part 1", "Part 2"]);
    assert.match(custom.sample.text, /^中文/);
    const result = await app.request(`${path}/confirm`, auth(admin, jsonBody({ revision: custom.revision })));
    assert.equal(result.status, 201);
    assert.equal((await result.json()).book.enabled, false);
  } finally {
    await app.close();
  }
});

test("publishes from the selected preview chapter and preserves the original TXT and saved progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pbs-import-range-"));
  const dbPath = join(directory, "test.sqlite");
  const app = await startTestServer({ PBS_DB_PATH: dbPath, PBS_ADMIN_PASSWORD: credential });
  try {
    const admin = await app.login("admin", credential);
    const source = Buffer.from("『测试长篇/作者:示例作者』\r\n序言内容\r\n第1章 开始\r\n起始正文\r\n第2章 继续\r\n后续正文");
    const uploaded = await app.request(`${ROOT}?filename=sample.txt`, auth(admin, upload(source)));
    assert.equal(uploaded.status, 201);
    const { import: preview } = await uploaded.json();
    assert.equal(preview.suggested_author, "示例作者");
    const task = `${ROOT}/${preview.id}`;
    const confirm = (start: unknown) => app.request(`${task}/confirm`, auth(admin, jsonBody({
      revision: preview.revision, start_ordinal: start, author: "手动编辑的作者", enabled: true,
    })));
    for (const invalid of [0, 4, 1.5, "2", null]) assert.equal((await confirm(invalid)).status, 400);
    const sample = await app.request(`${task}?chapter=2`, auth(admin));
    assert.equal((await sample.json()).import.sample.ordinal, 2);
    const response = await confirm(2);
    assert.equal(response.status, 201);
    const { book } = await response.json();
    assert.equal(book.start_ordinal, 2);
    const replay = await confirm(3);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { book });

    const chapters = await app.request(`/api/books/${book.id}/chapters`, auth(admin));
    assert.deepEqual((await chapters.json()).chapters.map(({ id: _, ...chapter }: { id: string }) => chapter),
      preview.chapters.slice(1).map((chapter: { ordinal: number }) => ({ ...chapter, ordinal: chapter.ordinal - 1 })));
    const file = await app.request(`/api/books/${book.id}/file`, auth(admin));
    assert.equal(file.status, 200);
    const entries = zipContents(Buffer.from(await file.arrayBuffer()));
    assert.match(entries.get("EPUB/book.opf")!, /<dc:creator>手动编辑的作者<\/dc:creator>/);
    assert.match(entries.get("EPUB/chapter-1.xhtml")!, /起始正文/);
    assert.match(entries.get("EPUB/chapter-2.xhtml")!, /后续正文/);
    assert.doesNotMatch(entries.get("EPUB/nav.xhtml")!, /序言/);
    assert.equal(entries.has("EPUB/chapter-3.xhtml"), false);
    assert.deepEqual(await readFile(readingFilePath(dbPath, preview.sha256)), source);

    const progress = { chapter: 2, position: 0.3, cfi: 'epubcfi(/6/4!/4/2:1)', chapter_title: '第2章 继续', book_fraction: 0.8 };
    const readerPath = `/api/me/books/${book.id}`;
    const saved = await app.request(`${readerPath}/progress`, auth(admin, jsonBody(progress, { method: 'PUT' })));
    assert.deepEqual(await saved.json(), { ok: true });
    const rows = app.db.prepare('SELECT * FROM user_progress WHERE book_id = ?');
    const before = rows.all(book.id);
    const revision = await app.request(`/api/admin/books/${book.id}/txt-revision`, auth(admin, jsonBody({})));
    assert.equal(revision.status, 201);
    const { import: draft } = await revision.json();
    const published = await app.request(`${ROOT}/${draft.id}/confirm`, auth(admin, jsonBody({ revision: draft.revision, start_ordinal: 3 })));
    assert.equal(published.status, 200);
    assert.deepEqual(rows.all(book.id), before);
    const resume = await app.request(`${readerPath}/resume`, auth(admin));
    assert.deepEqual(await resume.json(), { chapter_count: 1, chapter: 1, title: '第2章 继续' });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function cleanupRule(name: string, find: string, replacement = "", options: Partial<CleanupRule> = {}): CleanupRule {
  return { name, find, replacement, regex: false, multiline: false, crossline: false,
    enabled: true, target: "text", chapter_ordinal: null, ...options };
}

test("runs the selected rules in order and publishes the protected dialogue in both SQLite and EPUB", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pbs-import-cleanup-"));
  const dbPath = join(directory, "test.sqlite");
  const app = await startTestServer({ PBS_DB_PATH: dbPath, PBS_ADMIN_PASSWORD: credential });
  try {
    const admin = await app.login("admin", credential);
    const tail = "😀".repeat(2100);
    const chapter = `甲说：「好的。」\n好的。\n广告开始\n加入群聊\n广告结束\n${tail}`;
    const source = Buffer.from(`第1章 开头\r\n开头正文。\r\n第2章 对话 [旧题]\r\n${chapter.replaceAll("\n", "\r\n")}`);
    const { import: initial } = await (await app.request(`${ROOT}?filename=sample.txt`, auth(admin, upload(source)))).json();
    const task = `${ROOT}/${initial.id}`;
    const protect = cleanupRule("保护对话", "「好的。」", "〈保留对话〉");
    const remove = cleanupRule("删除重复话术", "好的。");
    const restore = cleanupRule("还原对话", "〈保留对话〉", "「好的。」");
    const rules = [protect, remove, restore,
      cleanupRule("去掉跨行广告", "^广告开始.*?^广告结束\\n", "", { regex: true, multiline: true, crossline: true }),
      cleanupRule("修整标题", " [旧题]", "", { target: "title", chapter_ordinal: 2 }),
      cleanupRule("已停用", "甲说", "某人说", { enabled: false }),
      cleanupRule("仅第一章", "正文", "开场", { chapter_ordinal: 1 }),
    ];
    const update = (settings: object) => app.request(`${task}/preview`, auth(admin, jsonBody(settings, { method: "PUT" })));
    const wrongOrder = await update({ cleanup_rules: [remove, protect, restore], chapter: 2 });
    assert.equal(wrongOrder.status, 200);
    assert.match((await wrongOrder.json()).import.sample.text, /^甲说：「」/);
    const updated = await update({ cleanup_rules: rules, chapter: 2 });
    assert.equal(updated.status, 200);
    const { import: preview } = await updated.json();
    assert.equal(preview.status, "ready");
    assert.equal(preview.parse_error, null);
    assert.equal(preview.cleanup_error, null);
    assert.equal(preview.chapter_count, 2);
    assert.deepEqual(preview.cleanup_rules, rules);
    assert.deepEqual(preview.cleanup_stats.map((stat: { matches: number }) => stat.matches), [1, 1, 1, 1, 1, 0, 1]);
    assert.deepEqual(preview.cleanup_stats[0], { rule_index: 1, matches: 1, changed: 1, chapters_changed: 1 });
    assert.equal(preview.sample.ordinal, 2);
    assert.equal(preview.sample.title, "第2章 对话");
    assert.equal(preview.sample.original_title, "第2章 对话 [旧题]");
    assert.ok(preview.sample.original_text.startsWith(chapter.slice(0, 40)));
    assert.equal(preview.sample.original_truncated, true);
    assert.equal(preview.sample.truncated, true);
    assert.equal([...preview.sample.text].length, 2000);
    assert.match(preview.sample.text, /^甲说：「好的。」\n\n😀+$/u);
    assert.equal(preview.sample.cleanup_stats[6].matches, 0);
    assert.equal(preview.sample.cleanup_trace[0].before_truncated, true);
    assert.equal([...preview.sample.cleanup_trace[0].before].length, 500);
    assert.match(preview.sample.cleanup_trace[1].before, /^甲说：〈保留对话〉\n好的。/);
    assert.match(preview.sample.cleanup_trace[1].after, /^甲说：〈保留对话〉\n\n/);
    const { import: trial } = await (await app.request(`${task}?chapter=2&rule=2`, auth(admin))).json();
    assert.equal(trial.revision, preview.revision);
    assert.equal(trial.sample.text, preview.sample.text);
    assert.equal(trial.sample.cleanup_trace.length, 2);
    assert.match(trial.sample.trial.sample.text, /^甲说：〈保留对话〉\n\n广告开始/);
    assert.equal(trial.sample.trial.sample.title, "第2章 对话 [旧题]");
    assert.equal((await app.request(`${task}?chapter=2&rule=8`, auth(admin))).status, 400);
    const { import: first } = await (await app.request(`${task}?chapter=1`, auth(admin))).json();
    assert.equal(first.sample.text, "开头开场。\n");
    assert.equal(first.sample.cleanup_trace[6].matches, 1);
    assert.equal((await update({ chapter_rule: "none" })).status, 400);
    const confirm = (revision: number) => app.request(`${task}/confirm`, auth(admin, jsonBody({ revision, enabled: true, start_ordinal: 2 })));
    assert.equal((await confirm(initial.revision)).status, 409);
    const response = await confirm(preview.revision);
    assert.equal(response.status, 201);
    assert.equal((await confirm(initial.revision)).status, 409);
    const { book } = await response.json();
    const stored = app.db.prepare("SELECT ordinal, title, text, word_count FROM chapters WHERE book_id = ?").get(book.id)!;
    assert.deepEqual({ ...stored }, { ordinal: 1, title: "第2章 对话", text: `甲说：「好的。」\n\n${tail}`, word_count: [...`甲说：「好的。」\n\n${tail}`].length });
    const file = await app.request(`/api/books/${book.id}/file`, auth(admin));
    const entries = zipContents(Buffer.from(await file.arrayBuffer()));
    assert.match(entries.get("EPUB/nav.xhtml")!, />第2章 对话<\/a>/);
    assert.match(entries.get("EPUB/chapter-1.xhtml")!, /<h1>第2章 对话<\/h1><p>甲说：「好的。」<\/p>/);
    assert.doesNotMatch(entries.get("EPUB/chapter-1.xhtml")!, /广告|保留对话/);
    assert.deepEqual(await readFile(readingFilePath(dbPath, preview.sha256)), source);
    const snapshot = app.db.prepare(`SELECT preview_revision, source_hash, chapter_rule_json, cleanup_rules_json, start_ordinal
      FROM txt_import_rule_sets WHERE book_id = ? AND version = 1`).get(book.id)!;
    assert.deepEqual({ ...snapshot }, { preview_revision: preview.revision, source_hash: preview.sha256,
      chapter_rule_json: '"auto"', cleanup_rules_json: JSON.stringify(rules), start_ordinal: 2 });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps parser and cleanup errors independent and requires scope review on reparse", async () => {
  const app = await startTestServer({ PBS_ADMIN_PASSWORD: credential });
  try {
    const admin = await app.login("admin", credential);
    const input = Buffer.from("第1章 题目\n正文\n第2章 下章\n后续");
    const { import: initial } = await (await app.request(`${ROOT}?filename=sample.txt`, auth(admin, upload(input)))).json();
    const task = `${ROOT}/${initial.id}`;
    const update = (settings: object) => app.request(`${task}/preview`, auth(admin, jsonBody(settings, { method: "PUT" })));
    const invalidRegex = cleanupRule("错规则", "[正文", "", { regex: true });
    const invalid = await update({ cleanup_rules: [invalidRegex] });
    assert.equal(invalid.status, 200);
    const { import: broken } = await invalid.json();
    assert.equal(broken.parse_error, null);
    assert.equal(broken.cleanup_error, "invalid regex in cleanup rule 1");
    assert.equal(broken.sample.text, broken.sample.original_text);
    const rule = cleanupRule("删正文", "正文", "", { chapter_ordinal: 1 });
    const { import: empty } = await (await update({ cleanup_rules: [rule] })).json();
    assert.equal(empty.cleanup_error, "cleanup would empty chapter 1 text");
    assert.equal((await app.request(`${task}/confirm`, auth(admin, jsonBody({ revision: empty.revision })))).status, 422);
    const { import: emptyTitle } = await (await update({ cleanup_rules: [cleanupRule("删标题", "第1章 题目", "", { target: "title" })] })).json();
    assert.match(emptyTitle.cleanup_error, /invalid title/);
    const { import: missing } = await (await update({ cleanup_rules: [{ ...rule, chapter_ordinal: 3 }] })).json();
    assert.match(missing.cleanup_error, /missing chapter/);
    assert.equal((await update({ chapter_rule: "none" })).status, 400);
    const { import: badParse } = await (await update({ chapter_rule: { pattern: "[" }, cleanup_rules: [] })).json();
    assert.equal(badParse.parse_error, "invalid chapter heading pattern");
    assert.equal(badParse.cleanup_error, null);
    const { import: recovered } = await (await update({ chapter_rule: "none", chapter: 2 })).json();
    assert.equal(recovered.status, "ready");
    assert.equal(recovered.sample.ordinal, 1);
    assert.deepEqual(recovered.cleanup_rules, []);
    for (const cleanup_rules of [null, Array(21).fill(rule), [{ ...rule, replacement: "x".repeat(1001) }], [{ ...rule, target: "toc_title" }]]) {
      assert.equal((await update({ cleanup_rules })).status, 400);
    }
  } finally {
    await app.close();
  }
});

test("bounds replacement expansion and keeps regex and literal replacement semantics distinct", () => {
  const chapters = [{ ordinal: 1, title: "正文", text: "a".repeat(30_000), word_count: 30_000 }];
  const oversized = cleanChapters(chapters, [cleanupRule("放大", "a", "b".repeat(1000))], 1, 1, true);
  assert.match(oversized.error!, /size limit/);
  const text = "［好］\n甲乙\n甲丙";
  const full = cleanChapters([{ ...chapters[0], text, word_count: [...text].length }], [
    cleanupRule("逐行不能跨行", "乙\\n甲", "丢弃", { regex: true }),
    cleanupRule("字面量", "［好］", "$&"),
    cleanupRule("分组替换", "^(?<word>甲)(乙|丙)", "$2$<word>$$$1", { regex: true, multiline: true, crossline: true }),
  ], 1, 1, true);
  assert.equal(full.error, null);
  assert.equal(full.chapters?.[0].text, "$&\n乙甲$甲\n丙甲$甲");
  assert.deepEqual(full.stats.map(({ matches, changed }) => [matches, changed]), [[0, 0], [1, 1], [2, 2]]);
});

test("rejects uploads exceeding the byte limit with and without Content-Length", async () => {
  const app = await startTestServer({ PBS_ADMIN_PASSWORD: credential });
  try {
    const token = await app.login("admin", credential);
    const path = `${ROOT}?filename=large.txt`;
    const bytes = Buffer.alloc(20 * 1024 * 1024 + 1, 0x61);
    const declaredSizeStatus = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${app.base}${path}`, {
        method: "POST", headers: {
          authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": bytes.length,
        },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    assert.equal(declaredSizeStatus, 413);
    const init: RequestInit & { duplex: "half" } = {
      ...upload(Buffer.alloc(0)), duplex: "half",
      body: new Blob([new Uint8Array(bytes)]).stream(),
    };
    const result = await app.request(path, auth(token, init));
    assert.equal(result.status, 413);
    assert.match((await result.json()).error, /20 MiB/);
  } finally {
    await app.close();
  }
});
