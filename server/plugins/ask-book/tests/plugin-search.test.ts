import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { searchBook as retrieve } from '../retrieval.ts';
import { bookText } from '../../../src/plugins/text.ts';

function searchBook(db: DatabaseSync, id: string, query: string, signal: AbortSignal, question?: string) {
  return retrieve(bookText(db, id, signal, () => {}), query, question);
}

// Deliberately no analysis, progress, or index tables.
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY, content_version INTEGER, content_hash TEXT, enabled INTEGER);
    CREATE TABLE chapters (book_id TEXT, ordinal INTEGER, title TEXT, text TEXT, UNIQUE (book_id, ordinal));
    INSERT INTO books VALUES ('a', 1, 'same', 1), ('b', 1, 'same', 1);
    INSERT INTO chapters VALUES ('b', 1, '另一册', '铜钥匙在另一册的井里。');`);
  return db;
}

function chapter(db: DatabaseSync, ordinal: number, text: string) {
  db.prepare("INSERT INTO chapters VALUES ('a', ?, '不能拿标题充当正文', ?)").run(ordinal, text);
}

function search(db: DatabaseSync, query: string, bookId = 'a') {
  return searchBook(db, bookId, query, new AbortController().signal);
}

test('only current, enabled book text contributes, including after a hash-only revision', async () => {
  using db = fixture();
  assert.equal(await search(db, '铜钥匙', 'missing'), '');
  assert.equal(await search(db, '铜钥匙'), '');
  chapter(db, 1, ' \n\t…\u200b\uFFFC');
  assert.equal(await search(db, '总结'), '');
  db.exec("UPDATE chapters SET text = '铜钥匙在旧城。' WHERE book_id = 'a'");
  assert.equal(await search(db, '铜钥匙'), '铜钥匙在旧城。');
  db.exec(`UPDATE books SET content_hash = 'new' WHERE id = 'a';
    UPDATE chapters SET text = '铜钥匙在新桥。' WHERE book_id = 'a'`);
  assert.equal(await search(db, '铜钥匙'), '铜钥匙在新桥。');
  assert.equal(await search(db, '铜钥匙', 'b'), '铜钥匙在另一册的井里。');
  db.exec("UPDATE books SET enabled = 0 WHERE id = 'a'");
  assert.equal(await search(db, '铜钥匙'), '');
});

test('a long Chinese question finds a late clue across UTF-8 read and passage boundaries', async () => {
  using db = fixture();
  const clue = '雾隐村的青铜鹤衔着一张渡船票。';
  // The first byte of 鹤 falls at the last byte of a read. A separate clue crosses a window cut.
  const pad = '山'.repeat(262143 / 3 - '雾隐村的青铜'.length);
  chapter(db, 1, pad + clue + '水'.repeat(200_000));
  chapter(db, 2, '石'.repeat(80_000));
  const second = '陈木匠把白玉印交给了船娘。';
  const length = pad.length + clue.length + 280_000 + 4;
  chapter(db, 50, '沙'.repeat((540 - length % 540) % 540 + 718) + second + '草'.repeat(90_000));
  db.exec('PRAGMA query_only = ON');
  const result = await search(db, '多年以后那位旅人在雾隐村再次见到青铜鹤时为什么突然想起陈木匠把白玉印交给别人的那场大雨以及两件事情之间的联系是什么呢');
  assert.ok(result.includes(clue));
  assert.ok(result.includes(second));
  assert.ok(result.isWellFormed() && !result.includes('\uFFFD'));
  assert.ok(result.length <= 6000);
});

test('overlapping excerpts are merged without duplicating text or splitting surrogate pairs', async () => {
  using db = fixture();
  const text = 'a'.repeat(539) + '🌊' + '渡'.repeat(178) + '🌊' + 'b'.repeat(800);
  chapter(db, 1, text);
  assert.equal(await search(db, '总结'), text);
  assert.equal(await search(db, '开头 aaaaa'), text.slice(0, 719));
});

test('frequent selection matches leave room for the question and a recent follow-up', async () => {
  using db = fixture();
  chapter(db, 1, '雨'.repeat(2000) + '铜钥匙藏在竹篮。' + '风'.repeat(3000));
  chapter(db, 2, 'Aurora 是船的名字。' + '云'.repeat(9000));
  chapter(db, 3, '雾港旧钟是在下午响的。'.repeat(2000));
  const result = await search(db, '雾港旧钟\n后来铜钥匙藏在哪里\naurora 指什么，旧钟为何会在下午响');
  assert.match(result, /铜钥匙藏在竹篮/);
  assert.match(result, /Aurora 是船的名字/);
  assert.match(result, /雾港旧钟/);
  assert.ok(result.length <= 6000);
});

test('a maximum-length selection does not displace the current and recent questions', async () => {
  using db = fixture();
  const selection = Array.from({ length: 4000 }, (_, i) => String.fromCodePoint(0x7000 + i)).join('');
  chapter(db, 1, selection + '墙'.repeat(3456) + '青铜鹤落在沙洲。' + '冰'.repeat(17_000));
  chapter(db, 2, '三桅船离港。' + '苍'.repeat(15_000) + '雾笛声响了三遍。');
  const query = [selection, '青铜鹤在哪里'.padEnd(2000, '呢'), '三桅船何时离港'.padEnd(180, '呢'),
    '雾笛声响了几遍'.padEnd(180, '呢')].join('\n');
  const result = await search(db, query);
  assert.match(result, /青铜鹤落在沙洲/);
  assert.match(result, /三桅船离港/);
  assert.match(result, /雾笛声响了三遍/);
  assert.ok(result.length <= 6000);
});

test('opening, ending and overview include actual text in reading order with bounded context', async () => {
  using db = fixture();
  chapter(db, 99, '海'.repeat(30_000) + '终船靠岸。');
  chapter(db, 1, '幼时启航。' + '河'.repeat(30_000));
  chapter(db, 15, '穿越荒漠。'.repeat(12_000));
  for (const query of ['请总结全书', '开头与结尾如何呼应', '故事的结局是什么']) {
    const result = await search(db, query);
    assert.ok(result.endsWith('终船靠岸。'));
    if (!query.includes('结局')) assert.ok(result.startsWith('幼时启航。'));
    if (query.includes('总结')) assert.match(result, /穿越荒漠/);
    assert.ok(result.length <= 6000);
  }
});

test('late facts outrank repeated early questions even when a long epilogue follows', async () => {
  using db = fixture();
  for (let i = 1; i <= 90; i++) {
    chapter(db, i, `弟子第${i}次问林舟最后的境界是什么，林舟没有回答。` + '山'.repeat(1150));
  }
  chapter(db, 91, '海'.repeat(2700) + '自此林舟的修为已达清虚境。' + '风'.repeat(8500)
    + '林舟走下山。' + '霜'.repeat(800) + '此后他渡劫成功，踏入太初境。' + '雪'.repeat(3200));
  chapter(db, 92, '多年以后，故人们仍在等待。另一位弟子突破至天云境。' + '雨'.repeat(3800));
  const question = '林舟最后的境界是什么';
  const result = await searchBook(db, 'a', `前文选段\n${question}\n开头发生了什么？`, new AbortController().signal, question);
  assert.match(result, /自此林舟的修为已达清虚境/);
  assert.match(result, /渡劫成功，踏入太初境/);
  assert.doesNotMatch(result, /另一位弟子突破/);
  assert.ok(result.length <= 12_000);
});

test('last mentions of a secondary character survive an unrelated ending', async () => {
  using db = fixture();
  chapter(db, 1, Array.from({ length: 40 }, (_, i) => `第${i}次问小满最后去了哪里？` + '风'.repeat(800)).join(''));
  chapter(db, 2, '小满从此定居雾港。' + '雨'.repeat(50_000));
  chapter(db, 3, '他最后去了哪里，谁也说不准。'.repeat(1000));
  assert.match(await search(db, '小满最后去了哪里？'), /小满从此定居雾港/);
  const followUp = await searchBook(db, 'a', '她最后呢？\n小满', new AbortController().signal, '她最后呢？');
  assert.match(followUp, /小满从此定居雾港/);
});

test('a large chapter yields and honors cancellation before and during the scan', async () => {
  using db = fixture();
  chapter(db, 1, '渡口'.repeat(150_000));
  const controller = new AbortController();
  setImmediate(() => controller.abort());
  await assert.rejects(searchBook(db, 'a', '渡口', controller.signal), { name: 'AbortError' });
  await assert.rejects(searchBook(db, 'a', '渡口', controller.signal), { name: 'AbortError' });
});

test('discard in-flight results on replacement, version change, or withdrawal', async () => {
  using db = fixture();
  chapter(db, 1, '旧版渡口'.repeat(100_000));
  for (const change of ["content_hash = 'revised'", 'content_version = 2', 'enabled = 0']) {
    const pending = search(db, '旧版渡口');
    assert.equal(db.isTransaction, false);
    db.exec(`UPDATE books SET ${change} WHERE id = 'a'`);
    await assert.rejects(pending, { status: 409 });
  }
});
