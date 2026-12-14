export type AdminTaskCategory = 'import' | 'cleanup' | 'ai' | 'audio' | 'reclaim';
export type AdminTaskStatus = 'queued' | 'running' | 'awaiting_confirmation' | 'paused' | 'waiting'
  | 'ready' | 'failed' | 'partial' | 'canceled' | 'superseded';

export type AdminTaskQuery = {
  category?: AdminTaskCategory;
  status?: AdminTaskStatus;
  limit?: number;
  offset?: number;
};

export type AdminTask = {
  id: string;
  category: AdminTaskCategory;
  operation: 'previewing' | 'publishing' | 'invalid_preview' | 'awaiting_confirmation' | 'imported' | 'revision'
    | 'restore' | 'analysis' | 'reading_analysis' | 'audio' | 'reading_reclaim' | 'audio_reclaim';
  format: 'txt' | 'epub' | null;
  status: AdminTaskStatus;
  book_id: string | null;
  book_title: string | null;
  content_version: number | null;
  updated_at: string;
  job_id: string | null;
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
