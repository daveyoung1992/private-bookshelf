const WINDOW = 720;
const STEP = 540;
const MAX_PASSAGES = 8;
const MAX_TERMS = 64;
const ENDING = /结局|结尾|尾声|最后|最终|后来|后文|末尾|首尾|下场|归宿|結局|最後|最終|後來|ending|finally|later|in the end/iu;

// Give late evidence its own budget. A repeated early question can otherwise
// outscore the answer, which often uses different wording and precedes an epilogue.
function lateEvidence(question: string, context: string) {
  const focus = question.replace(
    /最后|最终|后来|结局|结尾|尾声|最後|最終|後來|結局|是什么|是什麼|去了哪里|怎么样|如何|有没有|[了的是吗呢]/gu, ' ');
  const topics = searchTerms(focus.replace(/境界|修为|修為|等级|級別|实力|實力|修炼|修煉/gu, ' '), 12).filter(t => t.length > 1);
  // A follow-up like “他最后呢？” needs the name from the selection or previous turn.
  if (!topics.length || /^[他她它]/u.test(focus.trim())) topics.push(...searchTerms(context, 12));
  const progression = /境界|修为|修為|等级|級別|实力|實力|修炼|修煉/u.test(question);
  const changes = progression ? /境界|修[为為]|修[炼煉]|[进進][阶階]|[晋晉][升階阶]|突破|踏入|[迈邁]入|[飞飛]升|渡劫|大成|圆满|圓滿|[达達]到/gu : undefined;
  const latest = new Map<string, Passage>();
  const related: Passage[] = [];
  const transitions = new Map<string, Passage>();
  let lastTopic = -Infinity;
  function retain(list: Passage[], passage: Passage) {
    list.push(passage);
    if (list.length > 8) list.shift();
  }
  return {
    consider(passage: Passage, folded: string) {
      let matches = 0;
      for (const term of topics) {
        if (folded.includes(term)) {
          latest.set(term, passage);
          matches++;
        }
      }
      // Retain different kinds of changes instead of the last eight repeats of one word.
      const cues = changes && folded.match(changes);
      if (matches > 1 || (matches && cues)) retain(related, passage);
      if (matches) lastTopic = passage.start;
      // Pronouns in the adjacent window can still refer to the same character.
      if (passage.start - lastTopic <= STEP * 2) {
        for (const cue of cues ?? []) transitions.set(cue, passage);
      }
    },
    passages() {
      const recent = [...new Set(latest.values())].sort((a, b) => b.start - a.start);
      const events = [...new Set(transitions.values())].sort((a, b) => b.start - a.start);
      return [...recent.slice(0, 3), ...related.reverse().slice(0, 3), ...events, ...recent, ...related];
    },
  };
}

type Passage = { start: number; text: string; score: number };
type Term = { text: string; count: number; best?: Passage };

// Match names and phrases embedded in continuous Chinese without a word dictionary.
function searchTerms(query: string, limit: number): string[] {
  const terms = new Set<string>();
  for (const [word] of query.toLowerCase().matchAll(/\p{Script=Han}+|[[\p{L}\p{N}]--\p{Script=Han}]+/gv)) {
    if (word.length <= 48) terms.add(word);
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
    }
  }
  const all = [...terms];
  if (all.length <= limit) return all;
  return Array.from({ length: limit }, (_, i) => all[Math.round(i * (all.length - 1) / (limit - 1))]);
}

// The host joins a possibly multiline selection, the question and up to two recent questions.
function queryGroups(query: string): Term[][] {
  const lines = query.trim().split(/\n+/);
  const groups = lines.length <= 4 ? lines : [lines.slice(0, -3).join(' '), ...lines.slice(-3)];
  const limit = Math.floor(MAX_TERMS / groups.length);
  return groups.map(line => searchTerms(line, limit).map(text => ({ text, count: 0 })));
}

// Reweight only a bounded set of candidates once frequencies are known. Give each
// question a chance to contribute even if the selection alone fills the top matches.
function rankHits(groups: Term[][], hits: Passage[]): Passage[] {
  const candidates = new Set(hits);
  for (const term of groups.flat()) if (term.best) candidates.add(term.best);
  const winners = new Map<Term[], { score: number; passage: Passage }>();
  for (const passage of candidates) {
    const folded = passage.text.toLowerCase();
    passage.score = 0;
    for (const group of groups) {
      let score = 0;
      for (const { text, count } of group) {
        if (folded.includes(text)) score += Math.min(text.length, 8) / Math.sqrt(count);
      }
      if (score > (winners.get(group)?.score ?? 0)) winners.set(group, { score, passage });
      passage.score += score;
    }
  }
  const ranked = [...candidates].sort((a, b) => b.score - a.score || b.start - a.start);
  return Array.from(winners.values(), winner => winner.passage).concat(ranked);
}

function joinPassages(passages: Passage[]): string {
  let end = 0;
  let result = '';
  for (const { start, text } of passages.sort((a, b) => a.start - b.start)) {
    if (start > end) result += '\n\n';
    result += text.slice(Math.max(0, end - start));
    end = start + text.length;
  }
  return result.trim();
}

export async function searchBook(chunks: AsyncIterable<string>, query: string,
  question = query.split('\n', 1)[0]): Promise<string> {
  if (query.length > 8192) query = query.slice(0, 4096) + '\n' + query.slice(-4096);
  const groups = queryGroups(query);
  const terms = groups.flat();
  const overview = /总结|概括|全书|梗概|大意|主要内容|讲了什么|summary|summarize|overview/iu.test(question);
  const beginning = /开头|开篇|起初|最初|一开始|首章|第一章|首尾|beginning|opening/iu.test(question);
  const ending = ENDING.test(question);
  const late = ending ? lateEvidence(question, query) : undefined;
  const hits: Passage[] = [];
  let samples: Passage[] = [];
  let last: Passage | undefined;
  let count = 0;
  let interval = 1;

  function consider(text: string, start: number) {
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    // Windows overlap, so drop half of a surrogate pair at either cut.
    if (/^[\uDC00-\uDFFF]/.test(text)) {
      text = text.slice(1);
      start++;
    }
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    const folded = text.toLowerCase();
    const matched = terms.filter(term => folded.includes(term.text));
    const score = matched.reduce((sum, term) => sum + Math.min(term.text.length, 8), 0);
    const passage = { start, text, score };
    late?.consider(passage, folded);
    for (const term of matched) {
      term.count++;
      if (!term.best || term.best.score < score) term.best = passage;
    }
    last = passage;
    // Thin the sample as the book grows, retaining the opening and covering the middle.
    if (count++ % interval === 0) {
      samples.push(passage);
      if (samples.length === 32) {
        samples = samples.filter((_, i) => i % 2 === 0);
        interval *= 2;
      }
    }
    if (score && (hits.length < MAX_PASSAGES || score >= hits.at(-1)!.score)) {
      hits.push(passage);
      hits.sort((a, b) => b.score - a.score || b.start - a.start);
      if (hits.length > MAX_PASSAGES) hits.pop();
    }
  }

  let start = 0;
  let pending = '';
  for await (const chunk of chunks) {
    pending += chunk;
    let offset = 0;
    for (;;) {
      if (pending.length - offset < WINDOW + STEP) break;
      consider(pending.slice(offset, offset + WINDOW), start + offset);
      offset += STEP;
    }
    start += offset;
    pending = pending.slice(offset);
  }
  if (pending.length > WINDOW) consider(pending.slice(0, WINDOW), start);
  consider(pending.slice(-WINDOW), start + Math.max(0, pending.length - WINDOW));
  if (!last) return '';

  const selected: Passage[] = [];
  function add(passage: Passage, limit = MAX_PASSAGES) {
    if (selected.length < limit && !selected.some(p => p.text === passage.text)) selected.push(passage);
  }
  if (beginning || overview || !hits.length) add(samples[0]);
  if (ending || overview || !hits.length) add(last);
  if (overview || !hits.length) {
    const n = hits.length ? 6 : MAX_PASSAGES;
    for (let i = 1; i < n - 1; i++) add(samples[Math.floor(i * samples.length / (n - 1))]);
  }
  for (const hit of rankHits(groups, hits)) add(hit);
  if (late) for (const hit of late.passages()) add(hit, MAX_PASSAGES * 2);
  return joinPassages(selected);
}
