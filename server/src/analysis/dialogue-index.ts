import { scanDialogue } from './dialogue-scan.ts';
import { parseDialogueTags } from './dialogue-cues.ts';
import type { ReadingInput, ReadingChunk } from './reading-hints.ts';
import type { AiDialogue } from './ai-provider.ts';
import type { Expression } from '../tts/expression.ts';

export type Target = ReturnType<typeof scanDialogue>[number];
export type Decision = { id: number; speaker: string | null; narration?: true; expression?: Expression };

// One owner per turn. Passage boundaries only constrain pronunciation and break annotations.
export function chapterTargets(text: string, inputs: ReadingInput[]) {
  const byChunk = new Map<number, Target[]>();
  let cursor = 0;
  for (const target of scanDialogue(text)) {
    // Unquoted text needs structural evidence (speaker prefix, dash or broken opening mark).
    // Ordinary narration around a quoted line is context, never a selectable role.
    if (target.kind === 'paragraph') {
      const prefix = text.slice(Math.max(0, target.start - 32), target.start);
      if (!/[:：—―–「『“«"-][^\S\r\n\u0085\u2028\u2029]*$/u.test(prefix)) continue;
    }
    while (cursor < inputs.length) {
      const current = inputs[cursor]!;
      const last = current.passages.at(-1);
      if (last && target.start < last.start + last.text.length) {
        let list = byChunk.get(current.index);
        if (!list) byChunk.set(current.index, list = []);
        list.push(target);
        break;
      }
      cursor++;
    }
  }
  return byChunk;
}

export function attachDialogueSlices(text: string, inputs: ReadingInput[], owners: Map<number, Target[]>) {
  const targets = [...owners.values()].flat();
  let cursor = 0;
  for (const input of inputs) {
    const slices: NonNullable<ReadingInput['dialogueSlices']> = [];
    for (const p of input.passages) {
      const stop = p.start + p.text.length;
      while (cursor < targets.length && targets[cursor]!.end <= p.start) cursor++;
      for (let i = cursor; i < targets.length && targets[i]!.start < stop; i++) {
        const t = targets[i]!;
        const start = Math.max(t.start, p.start), end = Math.min(t.end, stop);
        if (!text.slice(start, end).trim()) continue;
        slices.push({id: slices.length + 1, turnId: t.id, start, end, text: text.slice(start,end),
          before: text.slice(Math.max(0,start-24),start).toWellFormed(), after: text.slice(end,end+24).toWellFormed()});
      }
    }
    input.dialogueSlices = slices;
  }
}

export function describeTarget(text: string, t: Target, repair = false) {
  const radius = 220;
  const limit = repair ? 560 : 3000;
  const excerpt = t.end - t.start > limit;
  const sample = excerpt ? text.slice(t.start, t.start + limit / 2) + '…' + text.slice(t.end - limit / 2, t.end)
    : text.slice(t.start, t.end);
  const target = { id: t.id, kind: t.kind, text: sample.toWellFormed(), ...(excerpt && { excerpt }) };
  if (!repair) return target;
  return { ...target,
    before: text.slice(Math.max(0, t.start - radius), t.start).toWellFormed(),
    after: text.slice(t.end, t.end + radius).toWellFormed() };
}

export function parseDecisions(rows: unknown[], targets: Target[]) {
  const legal = new Set(targets.map(t => t.id));
  const answers = new Map<number, Decision>();
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'number' || !legal.has(row.id)) continue;
    const { id } = row;
    const narration = 'kind' in row && row.kind === 'narration';
    const name = 'speaker' in row ? row.speaker : null;
    const speaker = !narration && typeof name === 'string' && name.trim().length <= 100 ? name.trim() || null : null;
    const expression = 'tags' in row && !narration ? parseDialogueTags(row.tags) : undefined;
    const previous = answers.get(id);
    if (previous && (previous.speaker !== speaker || !!previous.narration !== narration)) {
      answers.set(id, { id, speaker: null });
    } else if (!previous) {
      answers.set(id, { id, speaker, ...(narration && { narration: true }),
        ...(expression && Object.keys(expression).length && { expression }) });
    }
  }
  return [...answers.values()];
}

// The AI never supplies offsets or text. Preserve the original whitespace and every code unit.
export function resolveTurns(text: string, targets: Target[], decisions: Map<number, Decision>, chunks: ReadingChunk[]) {
  const lines: AiDialogue[] = [];
  let cursor = 0;
  for (const { id, start, end, kind } of targets) {
    const item = decisions.get(id);
    if (item?.narration || (!item && kind === 'paragraph')) continue;
    lines.push({ start, end, quote: text.slice(start, end), character_name: item?.speaker ?? null });
    if (!item?.speaker || !item.expression) continue;
    // A logical turn may have multiple storage owners. Preserve each owner's range checks.
    while (cursor < chunks.length && chunks[cursor]!.ranges.every(r => r.source !== 'text' || r.end <= start)) cursor++;
    for (let i = cursor; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      let done = false;
      for (const r of chunk.ranges) {
        if (r.source !== 'text') continue;
        if (r.start >= end) { done = true; break; }
        const a = Math.max(start, r.start), b = Math.min(end, r.end);
        if (a < b && text.slice(a, b).trim()) (chunk.expressions ??= []).push({ start: a, end: b,
          expression: item.expression, evidence: [{ start: a, end: b }], origin: 'ai' });
      }
      if (done) break;
    }
  }
  return lines;
}
