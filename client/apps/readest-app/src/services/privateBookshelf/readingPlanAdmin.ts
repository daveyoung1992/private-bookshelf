import { z } from 'zod';
import type { PrivateBookshelfApi } from './api';

type ReadingPlanBase = {
  content_version: number;
  content_hash: string;
  analysis_revision_id: string | null;
  cast_revision_id: string | null;
  dictionary_revision_id: string | null;
};

type ReadingPlanRevision = { plan_revision_id: string; manifest_id: string | null };

type ReadingPlanRange = { start: number; end: number };
type ReadingPlanExcerpt = ReadingPlanRange & { original: string };

const expressionSchema = z.strictObject({
  volume: z.enum(['soft', 'normal', 'loud']).optional(),
  delivery: z.enum(['normal', 'whisper', 'shout', 'restrained']).optional(),
  speed: z.enum(['slow', 'normal', 'fast']).optional(),
  emotion: z.enum(['neutral', 'calm', 'happy', 'sad', 'angry', 'fearful', 'excited', 'anxious']).optional(),
});

const expressionReasonSchema = z.enum(['quiet_priority', 'basic_only', 'voice_style', 'unsupported', 'delivery_priority']);

export type Expression = z.infer<typeof expressionSchema>;
export type ExpressionReason = z.infer<typeof expressionReasonSchema>;
export type ReadingPlanAudition = { audio: Blob; expression?: Expression; reasons: ExpressionReason[] };

function appliedExpression(header: string | null): Expression | undefined {
  if (header === null) return undefined;
  try {
    const result = expressionSchema.safeParse(JSON.parse(header));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function appliedExpressionReasons(header: string | null): ExpressionReason[] {
  const reasons = (header ?? '').split(',').flatMap((value) => {
    const result = expressionReasonSchema.safeParse(value.trim());
    return result.success ? [result.data] : [];
  });
  return [...new Set(reasons)];
}

export type ReadingPlanPronunciation = ReadingPlanExcerpt & {
  pinyin: string[];
  replacement: string | null;
  origin: string;
};

export type ReadingPlanPart = {
  position: number;
  source: 'heading' | 'text';
  start: number;
  end: number;
  text: string;
  character_id: string | null;
  pronunciations: ReadingPlanPronunciation[];
  unresolved_count: number;
  pause_after_ms?: 200 | 600;
  pauses?: Array<{ start: number; end: number; original: string; pause_after_ms: 0 | 200 | 600 | null; apply_to: 'book' | 'occurrence' }>;
  expression?: Expression;
  expressionEvidence?: ReadingPlanRange[];
  expressionBoundaryConflict?: boolean;
  expressionEvidenceText?: string[];
  expressionOrigin?: 'manual' | 'ai' | 'default';
};

export type ReadingPlanPage = ReadingPlanBase & {
  draft_id: string | null;
  generation: number;
  review_digest?: string;
  chapter_ordinal: number;
  chapter_count: number;
  /** Latest analysis is available but has not been applied to the effective audio manifest. */
  analysis_pending_audio?: boolean;
  plan_revision_id: string | null;
  manifest_id: string | null;
  rollback: ReadingPlanRevision | null;
  status: string;
  parts: ReadingPlanPart[];
  offset: number;
  limit: number;
  total: number;
};

export type ReadingPlanAnnotation = Omit<ReadingPlanPronunciation, 'origin'> & {
  pause_after_ms?: 0 | 200 | 600 | null;
  op: 'set' | 'remove';
  scope: 'occurrence' | 'book';
  chapter_ordinal: number;
  source: ReadingPlanPart['source'];
};

export type ReadingPlanExpressionAnnotation = ReadingPlanExcerpt & {
  scope: 'expression';
  source: 'text';
  chapter_ordinal: number;
} & ({ op: 'set'; expression: Expression } | { op: 'remove' });

export type ReadingPlanPauseAnnotation = {
  op: 'set' | 'remove'; scope: 'pause'; apply_to: 'book' | 'occurrence'; chapter_ordinal: number;
  source: ReadingPlanPart['source']; start: number; end: number; original: string; pause_after_ms?: 0 | 200 | 600;
};

export type ReadingPlanAnalysisAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type ReadingPlanAnalysisJob = {
  id: string;
  status: string;
  completed: number;
  total: number;
  error: string | null;
  retry_count: number;
  model_id: string | null;
  retry_at: string | null;
  actions: ReadingPlanAnalysisAction[];
};

type ChapterRange = { start: number; end: number };
export type ChapterReprocessPreview = Omit<Awaited<ReturnType<PrivateBookshelfApi['previewChapterReprocess']>>, 'chapters'> & {
  expires_at?: number;
  chapters: Array<{
    ordinal: number;
    ai_chars: number;
    conflict: boolean;
    chars?: number;
    reuse?: number;
    replace?: number;
    missing?: number;
    retire?: number;
    estimates?: { unit: string; min: number; max: number; incomplete: boolean }[];
    unknown_estimates?: number;
  }>;
};

export type ReadingPlanDiffInput = ChapterRange & {
  purpose: 'migrate' | 'regenerate';
  character_id?: string | null;
};

export type ReadingPlanDiff = {
  diff_id: string;
  expires_at: number;
  chapters: Array<{
    chapter_ordinal: number;
    reuse: number;
    missing: number;
    replace: number;
    retire: number;
    chars: number;
    estimates?: {unit: string; min: number; max: number; incomplete: boolean}[];
    unknown_estimates?: number;
  }>;
  estimated_chars: number;
  unresolved_count: number;
};

export function readingPlanBase({ content_version, content_hash, analysis_revision_id, cast_revision_id,
  dictionary_revision_id }: ReadingPlanPage): ReadingPlanBase {
  return { content_version, content_hash, analysis_revision_id, cast_revision_id, dictionary_revision_id };
}

export function readingPlanAdmin(api: PrivateBookshelfApi, bookId: string) {
  const write = <T,>(tail: string, body: Record<string, unknown>, method = 'POST') =>
    api.readingPlanAdmin<T>(bookId, tail, { method, body: JSON.stringify(body) });

  return {
    chapter: (chapter: number, offset: number, signal?: AbortSignal) => api.readingPlanAdmin<ReadingPlanPage>(
      bookId, '', { cache: 'no-store', signal },
      { chapter_ordinal: String(chapter), offset: String(offset), limit: '50' },
    ),
    annotations: (page: ReadingPlanPage, operations: (ReadingPlanAnnotation | ReadingPlanExpressionAnnotation | ReadingPlanPauseAnnotation)[]) =>
      write<{ draft_id: string; affected_chapters: number[] }>('/annotations', {
        ...readingPlanBase(page), expected_draft_id: page.draft_id, operations,
      }, 'PUT'),
    analyze: (page: ReadingPlanPage, range: ChapterRange, requestId: string) =>
      write<{ job_id: string }>('/analyze', { ...readingPlanBase(page), ...range, request_id: requestId }),
    job: (id: string) => api.readingPlanAdmin<ReadingPlanAnalysisJob>(bookId, `/jobs/${encodeURIComponent(id)}`, { cache: 'no-store' }),
    jobAction: (id: string, action: ReadingPlanAnalysisAction) =>
      write<ReadingPlanAnalysisJob>(`/jobs/${encodeURIComponent(id)}/action`, { action }),
    audition: async (page: ReadingPlanPage, position: number, voiceId: string, signal?: AbortSignal,
      natural = false): Promise<ReadingPlanAudition> => {
      const { audio, expressionHeader, expressionReasonHeader } = await api.readingPlanAudition(bookId, {
        ...readingPlanBase(page), draft_id: page.draft_id, chapter_ordinal: page.chapter_ordinal, position,
        ...(voiceId ? { voice_id: voiceId } : {}),
        ...(page.review_digest && { review_digest: page.review_digest }),
        ...(natural ? { natural: true } : {}),
      }, signal);
      return { audio, expression: appliedExpression(expressionHeader), reasons: appliedExpressionReasons(expressionReasonHeader) };
    },
    diff: (page: ReadingPlanPage, input: ReadingPlanDiffInput) => write<ReadingPlanDiff>('/diff', {
      ...readingPlanBase(page), draft_id: page.draft_id, ...input,
    }),
    apply: (diffId: string, requestId: string) => write<{ job_id: string | null }>('/apply', {
      diff_id: diffId, request_id: requestId, confirm: true,
    }),
    rollback: (page: ReadingPlanPage, target: ReadingPlanRevision, requestId: string) => write('/rollback', {
      ...readingPlanBase(page), chapter_ordinal: page.chapter_ordinal, expected_generation: page.generation,
      ...target, request_id: requestId, confirm: true,
    }),
  };
}
