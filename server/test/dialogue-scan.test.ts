import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanDialogue } from '../src/analysis/dialogue-scan.ts';

function check(text: string, expected: Array<['quote' | 'paragraph', string]>) {
  let cursor = 0;
  const spans = scanDialogue(text);
  assert.deepEqual(spans.map(({ id, start, end, kind }, index) => {
    assert.equal(id, index + 1);
    assert.ok(cursor <= start && start < end && end <= text.length);
    cursor = end;
    return [kind, text.slice(start, end)];
  }), expected);
}

test('chapter offsets count UTF-16 code units and distinguish identical speech', () => {
  assert.deepEqual(scanDialogue('😀前“好！”\r\n「好！」后'), [
    { id: 1, start: 0, end: 3, kind: 'paragraph' },
    { id: 2, start: 4, end: 6, kind: 'quote' },
    { id: 3, start: 10, end: 12, kind: 'quote' },
    { id: 4, start: 13, end: 14, kind: 'paragraph' },
  ]);
});

test('only outer quotes are emitted, preserving nested marks and interior spaces', () => {
  check('“甲‘乙’“丙”丁”「彼は『はい』と」«\u202fUn ‹mot› !\u202f»', [
    ['quote', '甲‘乙’“丙”丁'], ['quote', '彼は『はい』と'], ['quote', '\u202fUn ‹mot› !\u202f'],
  ]);
  check('『外「内」』 ＂全角＂ ‘Hello’ "yes" \'好\'', [
    ['quote', '外「内」'], ['quote', '全角'], ['quote', 'Hello'], ['quote', 'yes'], ['quote', '好'],
  ]);
});

test('English apostrophes do not open quotes or close them mid-word', () => {
  check(`James' coat isn't here. 'It's O'Neil’s.' “Don’t!” ‘I’m fine.’`, [
    ['paragraph', `James' coat isn't here.`], ['quote', `It's O'Neil’s.`],
    ['quote', 'Don’t!'], ['quote', 'I’m fine.'],
  ]);
});

test('paragraph breaks, indentation and repeated openers remain inside a single quote', () => {
  check('前“第一\r\n\r\n　“第二\n “第三”后\n"One\n  "Two"\n「甲\n乙\n丙」', [
    ['paragraph', '前'], ['quote', '第一\r\n\r\n　“第二\n “第三'], ['paragraph', '后'],
    ['quote', 'One\n  "Two'], ['quote', '甲\n乙\n丙'],
  ]);
});

test('stray closers, unfinished parents and mismatched inner pairs allow recovery', () => {
  check('”前文\n“未闭合\n旁白\n“完整”「外『漏了」』\n«尾声', [
    ['paragraph', '前文'], ['paragraph', '未闭合'], ['paragraph', '旁白'],
    ['quote', '完整'], ['quote', '外『漏了'], ['paragraph', '尾声'],
  ]);
  check('"unfinished\ninterlude\n"hello"', [
    ['paragraph', 'unfinished'], ['paragraph', 'interlude'], ['quote', 'hello'],
  ]);
});

test('gaps split at natural lines without emitting whitespace or punctuation fragments', () => {
  check('  早晨。\r\n  甲：“走！” ，「好」……\r路上\u2028　再见\u2029末尾  ', [
    ['paragraph', '早晨。'], ['paragraph', '甲：'], ['quote', '走！'], ['quote', '好'],
    ['paragraph', '路上'], ['paragraph', '再见'], ['paragraph', '末尾'],
  ]);
  for (const text of ['', ' \r\n　', '……“ ”，！「」——\n；：']) check(text, []);
});

test('colon and dash boundaries use structure across languages', () => {
  check('【甲】 ：  快走！\nUnit 7: Wait: please.\n乙：——我——我不知道。——真的？\n— Bonjour ! — Salut !\n- Hi', [
    ['paragraph', '快走！'], ['paragraph', 'Wait: please.'], ['paragraph', '我——我不知道。'],
    ['paragraph', '真的？'], ['paragraph', 'Bonjour !'], ['paragraph', 'Salut !'], ['paragraph', 'Hi'],
  ]);
  check('时间 12:30。\nhttps://example.org\n— Note: 10:00\n雨停了，天色渐亮。', [
    ['paragraph', '时间 12:30。'], ['paragraph', 'https://example.org'],
    ['paragraph', 'Note: 10:00'], ['paragraph', '雨停了，天色渐亮。'],
  ]);
});

test('deep nesting and repeated stray closers require no recursion or stack searches', () => {
  const inside = '「'.repeat(20_000) + '»'.repeat(20_000) + '好' + '」'.repeat(20_000);
  check(`「${inside}」`, [['quote', inside]]);
});
