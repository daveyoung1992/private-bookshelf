import type { DatabaseSync } from 'node:sqlite';
import { createBook } from '../src/admin.ts';
import { getBook, listChapters } from '../src/db.ts';

/** For isolated tests and screenshots. The reader uses the normal HTTP API and book ACL. */
export function seedCharacterBook(db: DatabaseSync, revised = false) {
  const names = ['林小满', '周屿', '陈伯', '阿婆', '许镇长'];
  const aliases = ['小满', '小屿', '老陈', '林阿婆', '许叔'];
  const scenes: [number, string][][] = [
    [[0, '潮退了，去码头看看吧。'], [1, '等我把船系好。'], [2, '当心石阶滑。'], [0, '陈伯，我带了灯。']],
    [[0, '那家书店还开着吗？'], [3, '钥匙在窗边。'], [4, '明早我来帮忙。'], [0, '好，我们一起去。']],
    [[0, '你听见汽笛了吗？'], [1, '是第一班船来了。']],
  ];
  const titles = ['第一章 潮落', '第二章 旧书店', '第三章 晨雾'];
  const input = { title: '海边小镇', author: '测试书库', ageMin: 0, chapters: scenes.map((lines, i) => ({
    title: titles[i]!, text: lines.map(([who, text]) => `${names[who]}说：“${text}”`).join('\n'),
  })) };
  const created = createBook(db, input);
  // Seed the published version before the analysis and cast snapshots are attached.
  if (revised) db.prepare('UPDATE books SET content_version=2 WHERE id=?').run(created.id);
  const book = getBook(db, created.id)!;
  const job = `fixture-${book.id}`;
  db.prepare(`INSERT INTO ai_analysis_jobs (id, book_id, content_hash, content_version, account_id, model_id,
    config_id, status, requested_by, created_at, updated_at, chapter_count)
    SELECT ?, id, content_hash, content_version, '', '', '', 'ready', 'fixture', created_at, updated_at, ?
    FROM books WHERE id = ?`).run(job, scenes.length, book.id);
  const insert = db.prepare(`INSERT INTO ai_analysis_chapters (job_id, chapter_id, ordinal, content_hash,
    completed_sequence, candidate_json) SELECT ?, id, ordinal, content_hash, ordinal, ? FROM chapters WHERE id = ?`);
  for (const chapter of listChapters(db, book.id)) {
    const scene = scenes[chapter.ordinal - 1]!;
    const span = (quote: string, paragraphIndex: number) => {
      const start = chapter.text.indexOf(quote);
      return { chapterId: chapter.id, paragraphIndex, endParagraphIndex: paragraphIndex, quote, start, end: start + quote.length };
    };
    const characters = [...new Set(scene.map(([who]) => who))].map(who => ({
      name: names[who], aliases: [aliases[who]], gender: who === 0 || who === 3 ? 'female' : 'male',
      age: null, personality: [], confidence: null,
      evidence: [span(names[who]!, scene.findIndex(([id]) => id === who))],
    }));
    const dialogue = scene.map(([who, quote], index) => ({ ...span(quote, index), speaker: names[who] }));
    insert.run(job, JSON.stringify({ characters, dialogue }), chapter.id);
  }
  const assignments = ['zh-female-1', 'zh-male-1', 'qwen-male-1', 'zh-female-2'].map((voice_id, i) => ({
    character_id: `${job}:${i + 1}`, voice_id,
  }));
  db.prepare(`INSERT INTO book_cast_revisions (book_id, state, id, content_hash, content_version,
    analysis_revision_id, narration_voice_id, assignments_json, fallback, updated_at)
    SELECT id, 'published', ?, content_hash, content_version, ?, 'zh-male-1', ?, 'sentence', updated_at
    FROM books WHERE id = ?`).run(`cast-${book.id}`, `progressive:${job}`, JSON.stringify(assignments), book.id);
  return book;
}
