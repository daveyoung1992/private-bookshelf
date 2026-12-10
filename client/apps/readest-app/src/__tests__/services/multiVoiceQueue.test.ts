import { describe, it, expect, vi } from 'vitest';
import { planSegments, playSegments } from '@/services/privateBookshelf/multiVoiceQueue';
import type { AnalysisResult, CastBinding } from '@/services/privateBookshelf/types';

const chapterText = '旁白一句。\n他说：你好。\n小明问：还远吗？\n';

const analysis: AnalysisResult = {
  status: 'ready',
  analyzer_version: 'rules-1',
  error: null,
  characters: [
    { characterId: 'narrator', displayName: '旁白', aliases: [], genderHint: 'neutral', description: '' },
    { characterId: 'male', displayName: '男性角色', aliases: ['他'], genderHint: 'male', description: '' },
    { characterId: 'char-1', displayName: '小明', aliases: [], genderHint: 'unknown', description: '' },
  ],
  segments: [
    { chapterId: 'c1', ordinal: 0, startOffset: 0, endOffset: 5, characterId: 'narrator', textHash: 'a'.repeat(16), isDialogue: false },
    { chapterId: 'c1', ordinal: 1, startOffset: 6, endOffset: 12, characterId: 'male', textHash: 'b'.repeat(16), isDialogue: true },
    { chapterId: 'c1', ordinal: 2, startOffset: 13, endOffset: 21, characterId: 'char-1', textHash: 'c'.repeat(16), isDialogue: true },
    { chapterId: 'c2', ordinal: 0, startOffset: 0, endOffset: 3, characterId: 'narrator', textHash: 'd'.repeat(16), isDialogue: false },
  ],
};

const cast: CastBinding[] = [
  { characterId: 'male', voiceId: 'zh-male-1', rate: 1.2 },
  { characterId: 'char-1', voiceId: 'zh-female-1', rate: 0.9 },
];

describe('planSegments', () => {
  it('maps server offsets to text and applies only explicit cast bindings', () => {
    const plan = planSegments({
      analysis, chapterId: 'c1', chapterText, cast, defaultVoiceId: 'default-voice', defaultRate: 1,
    });
    expect(plan.map((s) => s.text)).toEqual([
      chapterText.slice(0, 5).trim(),
      chapterText.slice(6, 12).trim(),
      chapterText.slice(13, 21).trim(),
    ]);
    expect(plan[0]!.voiceId).toBe('default-voice');
    expect(plan[1]).toMatchObject({ voiceId: 'zh-male-1', rate: 1.2 });
    expect(plan[2]).toMatchObject({ voiceId: 'zh-female-1', rate: 0.9 });
  });

  it('filters other chapters and empty slices', () => {
    const plan = planSegments({
      analysis: { ...analysis, segments: [
        ...analysis.segments,
        { chapterId: 'c1', ordinal: 9, startOffset: 1, endOffset: 1, characterId: null, textHash: 'e'.repeat(16), isDialogue: false },
      ] },
      chapterId: 'c1', chapterText, cast: [], defaultVoiceId: 'v',
    });
    expect(plan).toHaveLength(3);
    expect(plan.every((s) => s.ordinal >= 0)).toBe(true);
  });

  it('falls back for unattributed dialogue', () => {
    const plan = planSegments({
      analysis: { ...analysis, segments: [
        { chapterId: 'c1', ordinal: 0, startOffset: 0, endOffset: 5, characterId: null, textHash: 'a'.repeat(16), isDialogue: true },
      ] },
      chapterId: 'c1', chapterText, cast, defaultVoiceId: 'fallback',
    });
    expect(plan[0]!.voiceId).toBe('fallback');
  });
});

describe('playSegments', () => {
  it('plays serially and picks up cast changes from the next segment onward', async () => {
    let liveCast = cast;
    const speak = vi.fn().mockResolvedValue(undefined);
    const onSegmentStart = vi.fn();
    const plan = planSegments({ analysis, chapterId: 'c1', chapterText, cast, defaultVoiceId: 'v' });
    // After the first segment, the user changes the male voice.
    speak.mockImplementationOnce(async () => {
      liveCast = [{ ...cast[0]!, voiceId: 'zh-male-NEW', rate: 1.5 }, cast[1]!];
    });
    const result = await playSegments({
      segments: plan, getCast: () => liveCast, defaultVoiceId: 'v', speak, onSegmentStart,
    });
    expect(result.played).toBe(3);
    expect(speak).toHaveBeenCalledTimes(3);
    expect(speak.mock.calls[0]![0].voiceId).toBe('v');
    expect(speak.mock.calls[1]![0]).toMatchObject({ voiceId: 'zh-male-NEW', rate: 1.5 });
    expect(onSegmentStart).toHaveBeenCalledTimes(3);
  });

  it('stops cleanly on abort', async () => {
    const controller = new AbortController();
    const speak = vi.fn().mockImplementation(async () => { controller.abort(); });
    const plan = planSegments({ analysis, chapterId: 'c1', chapterText, cast, defaultVoiceId: 'v' });
    const result = await playSegments({
      segments: plan, getCast: () => cast, defaultVoiceId: 'v', speak, signal: controller.signal,
    });
    expect(result).toEqual({ played: 1, aborted: true });
    expect(speak).toHaveBeenCalledTimes(1);
  });
});
