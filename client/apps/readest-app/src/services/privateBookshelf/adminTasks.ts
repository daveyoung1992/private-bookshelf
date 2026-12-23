import type { components } from '@/contract-types/generatedApiTypes';
import type { AudioJobAction } from './types';

export type AdminTaskCategory = 'import' | 'cleanup' | 'ai' | 'audio' | 'reclaim';
export type AdminTaskStatus = 'queued' | 'running' | 'awaiting_confirmation' | 'paused' | 'waiting'
  | 'ready' | 'failed' | 'partial' | 'canceled' | 'superseded';

export type AdminTaskQuery = {
  view?: 'active' | 'history';
  book_id?: string;
  blocked_by?: string;
  category?: AdminTaskCategory;
  status?: AdminTaskStatus;
  limit?: number;
  offset?: number;
};

export type AdminTask = {
  id: string;
  category: AdminTaskCategory;
  operation: 'previewing' | 'publishing' | 'invalid_preview' | 'awaiting_confirmation' | 'imported' | 'revision'
    | 'restore' | 'analysis' | 'reading_analysis' | 'audio' | 'chapter_reprocess' | 'reading_reclaim' | 'audio_reclaim';
  format: 'txt' | 'epub' | null;
  status: AdminTaskStatus;
  book_id: string | null;
  book_title: string | null;
  content_version: number | null;
  updated_at: string;
  job_id: string | null;
  actions?: AudioJobAction[];
  wait_reason?: components['schemas']['TaskReason'];
  blocked_by_ids?: string[];
  progress?: { completed: number; total: number };
  analysis_revision_id?: string;
  cast_revision_id?: string;
  retry_at?: string | null;
  reason?: string;
  reclaim?: { removed: number; referenced: number; retrying: number }
    | { bytes: number; remaining_bytes: number; chapters: number };
};

export type AdminTaskPage = {
  tasks: AdminTask[];
  next_offset: number | null;
  reading_file_queue: { pending: number; due: number; next_eligible_at: string | null } | null;
};

export type ChapterGridCell = components['schemas']['ChapterGridCell'];
export type ActiveTaskSummary = components['schemas']['ActiveTaskSummary'];

export type AdminTaskSummary = components['schemas']['TaskSummary'];
export type ActiveTaskPage = {
  tasks: AdminTask[];
  next_offset: null;
  reading_file_queue: null;
  summary: AdminTaskSummary;
};

export type AdminBookTaskAnalysisState = 'none' | 'waiting' | 'running' | 'paused'
  | 'ready' | 'failed' | 'canceled' | 'stale';
export type AdminBookAnalysisTask = {
  state: AdminBookTaskAnalysisState;
  job_id: string | null;
  progress: { completed: number; total: number } | null;
  reason?: string;
  retry_at: string | null;
  updated_at: string | null;
  stale: boolean;
};
export type AdminBookAnalysis = AdminBookAnalysisTask & { reading: AdminBookAnalysisTask | null };
export type AdminBookCast = {
  state: 'waiting' | 'draft' | 'ready' | 'outdated';
  waiting_for?: 'analysis' | 'voice';
  revision_id: string | null;
  reason?: 'content_changed' | 'analysis_changed';
  updated_at: string | null;
};
export type AdminBookSynthesis = {
  state: 'idle' | 'queued' | 'running' | 'waiting' | 'paused' | 'failed' | 'stale';
  job_id: string | null;
  kind: 'replenishment' | 'targeted' | 'regeneration' | 'plan_diff' | null;
  automatic: boolean;
  progress: {
    chapters_completed: number; chapters_total: number;
    segments_completed: number; segments_total: number;
    current_chapter_ordinal: number | null;
  } | null;
  reason?: string;
  retry_at: string | null;
  updated_at: string | null;
  stale: boolean;
};
export type AdminBookReplenishment = {
  state: 'none' | 'paused' | 'running' | 'waiting' | 'failed' | 'pending' | 'satisfied';
  paused: boolean | null;
  target: number | null;
  allocated: number | null;
  continuous_ready: number | null;
  continuous_end: number | null;
  focus_ordinal?: number | null;
  priority: number | null;
  next_ordinal: number | null;
  playable_ms: number | null;
  reason?: string;
};
export type AdminBookImmediate = {
  state: 'idle' | 'reserved' | 'running' | 'committing' | 'stale';
  active: number;
  stale: number;
  updated_at: string | null;
};
export type AdminBookPlayback = {
  state: 'idle' | 'playing' | 'waiting' | 'starting' | 'paused' | 'stale';
  report: 'none' | 'reported' | 'unreported' | 'stale';
  quality_sessions: number;
  stale_quality_sessions: number;
  activity_sessions: number;
  activity_stale_sessions: number;
  stale_sessions: number;
  sources: { shared: number; live: number; unknown: number };
  chapters: number[];
  reported_at: string | null;
  activity_at: string | null;
};
export type AdminBookTask = {
  book_id: string;
  book_title: string;
  content_version: number;
  enabled: boolean;
  analysis: AdminBookAnalysis;
  cast: AdminBookCast;
  synthesis: AdminBookSynthesis;
  replenishment: AdminBookReplenishment;
  immediate: AdminBookImmediate;
  playback: AdminBookPlayback;
  active_tasks?: ActiveTaskSummary[];
  chapters?: ChapterGridCell[];
};
export type AdminBookTaskPage = {
  books: AdminBookTask[];
  next_offset: number | null;
  checked_at: string;
};
export type AdminBookTaskQuery = { book_id?: string; limit?: number; offset?: number };
