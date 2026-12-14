import type { PrivateBookshelfApi } from './api';

type ReadingPlanBase = {
  content_version: number;
  content_hash: string;
  analysis_revision_id: string | null;
  cast_revision_id: string | null;
  dictionary_revision_id: string | null;
};

type ReadingPlanRevision = { plan_revision_id: string; manifest_id: string | null };

type ReadingPlanExcerpt = { start: number; end: number; original: string };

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
};

export type ReadingPlanPage = ReadingPlanBase & {
  draft_id: string | null;
  generation: number;
  chapter_ordinal: number;
  chapter_count: number;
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
  op: 'set' | 'remove';
  scope: 'occurrence' | 'book';
  chapter_ordinal: number;
  source: ReadingPlanPart['source'];
};

export type ReadingPlanAnalysisAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type ReadingPlanAnalysisJob = {
  id: string;
  status: string;
  completed: number;
  total: number;
  error: string | null;
  actions: ReadingPlanAnalysisAction[];
};

type ChapterRange = { start: number; end: number };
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
    annotations: (page: ReadingPlanPage, operations: ReadingPlanAnnotation[]) =>
      write<{ draft_id: string; affected_chapters: number[] }>('/annotations', {
        ...readingPlanBase(page), expected_draft_id: page.draft_id, operations,
      }, 'PUT'),
    analyze: (page: ReadingPlanPage, range: ChapterRange, requestId: string) =>
      write<{ job_id: string }>('/analyze', { ...readingPlanBase(page), ...range, request_id: requestId }),
    job: (id: string) => api.readingPlanAdmin<ReadingPlanAnalysisJob>(bookId, `/jobs/${encodeURIComponent(id)}`, { cache: 'no-store' }),
    jobAction: (id: string, action: ReadingPlanAnalysisAction) =>
      write<ReadingPlanAnalysisJob>(`/jobs/${encodeURIComponent(id)}/action`, { action }),
    audition: (page: ReadingPlanPage, position: number, voiceId: string, signal?: AbortSignal) =>
      api.readingPlanAudition(bookId, {
        ...readingPlanBase(page), draft_id: page.draft_id, chapter_ordinal: page.chapter_ordinal, position,
        ...(voiceId ? { voice_id: voiceId } : {}),
      }, signal),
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
    redispatch: (attemptId: string, requestId: string) => write<{ job_id: string }>('/redispatch', {
      attempt_id: attemptId, request_id: requestId, confirm: true,
    }),
  };
}
