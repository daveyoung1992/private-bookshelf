type DialogueSpan = { id: number; start: number; end: number; kind: 'quote' | 'paragraph' };

const pairs: Record<string, string> = {
  '“': '”', '‘': '’', '「': '」', '『': '』', '«': '»', '‹': '›',
  '"': '"', "'": "'", '＂': '＂', '＇': '＇', '﹁': '﹂', '﹃': '﹄', '〝': '〞',
};
const newline = /[\r\n\u0085\u2028\u2029]/u;
const latin = /[\p{Script=Latin}\p{M}\d]/u;
const content = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
const leadingSeparator = /[\s，,。！？!?；;：:“”‘’「」『』«»‹›"'＂＇]/u;

type Opening = { at: number; close: string; paragraph: number; completed: number; previous: number };

// Keep completed children until their parent actually closes. An unfinished parent
// at EOF then costs no rescan and cannot hide a later, well-formed quotation.
function outerQuotes(text: string) {
  const stack: Opening[] = [];
  const pending = new Map<string, number>();
  const quotes: Array<{ open: number; close: number }> = [];
  let paragraph = 0;
  let lineStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (newline.test(ch)) {
      lineStart = true;
      continue;
    }
    if (lineStart && /\s/u.test(ch)) continue;
    const first = lineStart;
    if (first) paragraph++;
    lineStart = false;

    const close = pairs[ch];
    const depth = pending.get(ch) ?? 0;
    if (!close && !depth) continue;
    const before = text[i - 1] ?? '';
    const after = text[i + 1] ?? '';
    // Contractions, names and possessives such as don't, O’Neil and James' coat.
    if (/[’'＇]/u.test(ch) && latin.test(before) && (latin.test(after) || !depth)) continue;

    const top = stack.at(-1);
    const startsText = after && !/[\s.,!?，。！？]/u.test(after);
    // Consecutive paragraphs may repeat the opening mark without closing it.
    // A straight mark alone on the next line can still close the quotation.
    if (first && top && top.close === close && top.paragraph + 1 === paragraph
      && (ch !== close || startsText)) {
      top.paragraph = paragraph;
      continue;
    }
    if (ch === close && !depth && !startsText && content.test(before)) continue;
    if (depth && !(ch === close && first && startsText)) {
      // A stray closer never searches the stack. A matching ancestor can
      // discard broken inner pairs. Each opening is popped at most once.
      const opening = stack[depth - 1]!;
      while (stack.length >= depth) {
        const item = stack.pop()!;
        pending.set(item.close, item.previous);
      }
      quotes.length = opening.completed;
      quotes.push({ open: opening.at, close: i });
    } else if (close) {
      stack.push({ at: i, close, paragraph, completed: quotes.length, previous: pending.get(close) ?? 0 });
      pending.set(close, stack.length);
    }
  }
  return quotes;
}

// Only split a short, initial label. Keep clocks, URL schemes and colons
// inside a dash-led turn intact, regardless of language.
const speaker = /^(?![—―–-])[^，,。！？!?；;：:]{1,32}[:：](?!\/\/|(?<=\d[:：])\d)/u;
const dash = /(?:[—―–]+|--+|-(?=\s))/gu;

/** Chapter-relative UTF-16 offsets, end exclusive. Quotes preserve everything
 * between the outer marks, including indentation and repeated opening marks. */
export function scanDialogue(text: string): DialogueSpan[] {
  const spans: DialogueSpan[] = [];
  function emit(start: number, end: number, kind: DialogueSpan['kind']) {
    if (content.test(text.slice(start, end))) spans.push({ id: spans.length + 1, start, end, kind });
  }
  function part(start: number, end: number) {
    while (start < end && leadingSeparator.test(text[start]!)) start++;
    while (end > start && /\s/u.test(text[end - 1]!)) end--;
    emit(start, end, 'paragraph');
  }
  function paragraphs(from: number, to: number) {
    for (const line of text.slice(from, to).matchAll(/[^\r\n\u0085\u2028\u2029]+/gu)) {
      const body = line[0].trimStart();
      const base = from + line.index + line[0].length - body.length;
      const label = speaker.exec(body)?.[0];
      let start = label && content.test(body.slice(label.length)) ? label.length : 0;
      // Keep hesitations (我——我) and unspaced parenthetical dashes inside a turn.
      for (const mark of body.matchAll(dash)) {
        const at = mark.index;
        if (at < start || (at > start && !/[\s。！？!?…]/u.test(body[at - 1]!))) continue;
        part(base + start, base + at);
        start = at + mark[0].length;
      }
      part(base + start, base + body.length);
    }
  }

  let cursor = 0;
  for (const { open, close } of outerQuotes(text)) {
    paragraphs(cursor, open);
    emit(open + 1, close, 'quote');
    cursor = close + 1;
  }
  paragraphs(cursor, text.length);
  return spans;
}
