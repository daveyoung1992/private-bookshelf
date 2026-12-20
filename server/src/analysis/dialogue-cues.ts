import { normalizeExpression, type Expression } from '../tts/expression.ts';
import type { ReadingInput } from './reading-hints.ts';

const labels: Record<string, Expression> = {
  轻声: { volume: 'soft' }, 响亮: { volume: 'loud' }, 耳语: { delivery: 'whisper' },
  呼喊: { delivery: 'shout' }, 克制: { delivery: 'restrained' }, 慢速: { speed: 'slow' }, 快速: { speed: 'fast' },
  平静: { emotion: 'calm' }, 高兴: { emotion: 'happy' }, 悲伤: { emotion: 'sad' },
  愤怒: { emotion: 'angry' }, 恐惧: { emotion: 'fearful' }, 激动: { emotion: 'excited' }, 焦急: { emotion: 'anxious' },
};
export const dialogueLabels = ['自然', ...Object.keys(labels)];

export function parseDialogueTags(tags: unknown): Expression | undefined {
  if (!Array.isArray(tags) || !tags.length || tags.length > 4) return;
  if (tags.length === 1 && tags[0] === '自然') return {};
  const selected: Expression = {};
  for (const tag of tags) {
    if (typeof tag !== 'string' || !Object.hasOwn(labels, tag)) return;
    const item = labels[tag]!;
    if (Object.keys(item).some(key => Object.hasOwn(selected, key))) return;
    Object.assign(selected, item);
  }
  return normalizeExpression(selected);
}

// Supplemental analysis only changes expression. Its IDs address owned slices of a
// whole-chapter quote, even when neither delimiter appears in this request.
export type DialogueSlice = { id: number; turnId: number; start: number; end: number; text: string; before: string; after: string };
export function dialogueTargets(input: ReadingInput): DialogueSlice[] {
  return input.dialogueSlices ?? [];
}
