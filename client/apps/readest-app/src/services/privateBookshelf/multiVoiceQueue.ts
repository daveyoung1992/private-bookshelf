/**
 * Multi-voice playback planning — NEW CODE, not upstream.
 *
 * All analysis (character detection, dialogue attribution, segmentation) is
 * done by the server. This module only maps the server's `segments[]` plus the
 * current user's `cast[]` onto a playable sequence: it never guesses a speaker
 * and never contains prompts, models or analysis SDKs.
 */
import type { AnalysisResult, CastBinding } from './types';

export type PlannedSegment = {
  ordinal: number;
  text: string;
  voiceId: string;
  rate: number;
  characterId: string | null;
  isDialogue: boolean;
};

export type SpeakSegment = (options: {
  text: string;
  voiceId: string;
  rate: number;
  signal?: AbortSignal;
}) => Promise<void>;

/**
 * Builds the playable queue for one chapter.
 *
 * - `segments[]` offsets refer to the chapter text returned by the server;
 * - a character with a cast binding uses its voice_id/rate;
 * - unbound, unattributed and unknown characters fall back to `defaultVoiceId`;
 * - empty slices are dropped.
 */
export function planSegments(options: {
  analysis: AnalysisResult;
  chapterId: string;
  chapterText: string;
  cast: CastBinding[];
  defaultVoiceId: string;
  defaultRate?: number;
}): PlannedSegment[] {
  const { analysis, chapterId, chapterText, cast, defaultVoiceId, defaultRate = 1 } = options;
  const bindings = new Map(cast.map((entry) => [entry.characterId, entry]));
  return analysis.segments
    .filter((segment) => segment.chapterId === chapterId)
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((segment) => {
      const text = chapterText.slice(segment.startOffset, segment.endOffset).trim();
      const binding = segment.characterId ? bindings.get(segment.characterId) : undefined;
      return {
        ordinal: segment.ordinal,
        text,
        voiceId: binding?.voiceId ?? defaultVoiceId,
        rate: binding?.rate ?? defaultRate,
        characterId: segment.characterId,
        isDialogue: segment.isDialogue,
      };
    })
    .filter((segment) => segment.text.length > 0);
}

/**
 * Serial playback with a live cast snapshot.
 *
 * `getCast` is called before EVERY segment, so a voice change made while the
 * queue is running takes effect from the next segment onward (the current
 * utterance keeps its voice). AbortSignal stops the queue cleanly.
 */
export async function playSegments(options: {
  segments: PlannedSegment[];
  getCast: () => CastBinding[];
  defaultVoiceId: string;
  defaultRate?: number;
  speak: SpeakSegment;
  signal?: AbortSignal;
  onSegmentStart?: (segment: PlannedSegment) => void;
}): Promise<{ played: number; aborted: boolean }> {
  const { segments, getCast, defaultVoiceId, defaultRate = 1, speak, signal, onSegmentStart } = options;
  let played = 0;
  for (const segment of segments) {
    if (signal?.aborted) return { played, aborted: true };
    const cast = getCast();
    const binding = segment.characterId
      ? cast.find((entry) => entry.characterId === segment.characterId)
      : undefined;
    const current: PlannedSegment = {
      ...segment,
      voiceId: binding?.voiceId ?? defaultVoiceId,
      rate: binding?.rate ?? defaultRate,
    };
    onSegmentStart?.(current);
    await speak({ text: current.text, voiceId: current.voiceId, rate: current.rate, signal });
    played++;
  }
  return { played, aborted: false };
}
