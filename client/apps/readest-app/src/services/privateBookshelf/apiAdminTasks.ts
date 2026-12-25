import type { AudioSelectionPreview, AudioStorageDetails, AudioWatermarks } from './audioStorageAdmin';
import type { ActiveTaskPage, AdminBookTaskPage, AdminBookTaskQuery, AdminTaskPage, AdminTaskQuery } from './adminTasks';
import type { Request } from './apiRequest';
import type { AudioCleanupResult, AudioInventoryItem, AudioJob, AudioJobAction, AudioJobScope, AudioStorage, TtsManagedUsage } from './types';

export type ChapterReprocessStatus = {
  chapters?: { ordinal: number; changes: { added?: number; reassigned?: number; unresolved?: number;
    reuse?: number; replace?: number; missing?: number } | null }[];
  id: string; status: string; start: number; end: number; mode: string; force?: boolean; completed: number; error: string | null;
};

export function createAdminTasksApi(request: Request) {
  return {
    async adminAudioJobs(bookId?: string): Promise<AudioJob[]> {
      return (await request<{ jobs: AudioJob[] }>('/api/admin/tts/audio-jobs', { cache: 'no-store' },
        true, false, { book_id: bookId })).jobs;
    },

    async adminAudioJob(id: string): Promise<AudioJob> {
      return (await request<{ job: AudioJob }>(`/api/admin/tts/audio-jobs/${encodeURIComponent(id)}`, { cache: 'no-store' })).job;
    },

    async adminAudioInventory(): Promise<AudioInventoryItem[]> {
      return (await request<{ inventory: AudioInventoryItem[] }>('/api/admin/tts/inventory', { cache: 'no-store' })).inventory;
    },

    async adminAudioInventoryAction(bookId: string, action: 'pause' | 'resume'): Promise<AudioInventoryItem[]> {
      return (await request<{ inventory: AudioInventoryItem[] }>(`/api/admin/tts/inventory/${encodeURIComponent(bookId)}/${action}`, {
        method: 'POST', redirect: 'error',
      })).inventory;
    },

    async adminStartAudioJob(bookId: string, scope: AudioJobScope): Promise<AudioJob> {
      const selection = { kind: 'range', start: scope.start, end: scope.end };
      return (await request<{ job: AudioJob }>('/api/admin/tts/audio-jobs', {
        method: 'POST', body: JSON.stringify({ book_id: bookId, selection }),
      })).job;
    },

    async adminAudioJobAction(id: string, action: AudioJobAction): Promise<AudioJob> {
      return (await request<{ job: AudioJob }>(`/api/admin/tts/audio-jobs/${encodeURIComponent(id)}/action`, {
        method: 'POST', body: JSON.stringify({ action }),
      })).job;
    },

    adminAudioStorage(options: { selection?: boolean; signal?: AbortSignal } = {}):
      Promise<AudioStorageDetails & AudioStorage> {
      const path = '/api/admin/tts/audio-storage';
      return request(path, { cache: 'no-store', signal: options.signal }, true, false, {
        mode: options.selection ? 'selection' : undefined,
      });
    },

    adminSaveAudioWatermarks(policy: AudioWatermarks): Promise<AudioStorageDetails & AudioStorage> {
      return request('/api/admin/tts/audio-storage/policy', {
        method: 'PUT', body: JSON.stringify(policy), redirect: 'error',
      });
    },

    adminPreviewAudioCleanup(recordingIds: string[]): Promise<AudioSelectionPreview> {
      return request('/api/admin/tts/audio-storage/cleanup/preview', {
        method: 'POST', body: JSON.stringify({ recording_ids: recordingIds }), redirect: 'error',
      });
    },

    adminAudioCleanup(previewId?: string): Promise<AudioCleanupResult> {
      return request('/api/admin/tts/audio-storage/cleanup', {
        method: 'POST', body: previewId === undefined ? undefined : JSON.stringify({ preview_id: previewId }), redirect: 'error',
      });
    },

    adminTasks<T extends AdminTaskQuery>(query?: T): Promise<T extends { view: 'active' } ? ActiveTaskPage : AdminTaskPage> {
      const { view, book_id, blocked_by, category, status, limit, offset } = query ?? {};
      return request('/api/admin/tasks', { cache: 'no-store', redirect: 'error' }, true, false, {
        view, book_id, category, status,
        ...(view === 'active' ? { blocked_by } : { limit: limit?.toString(), offset: offset?.toString() }),
      });
    },

    getAnalysisInventory(bookId: string): Promise<{ active: boolean; current: number[]; audio: number[]; analysis: number[]; ready: number[] }> {
      return request(`/api/admin/books/${encodeURIComponent(bookId)}/analysis-inventory`, { cache: 'no-store' });
    },

    getChapterReprocess(bookId: string): Promise<ChapterReprocessStatus | null> {
      return request(`/api/admin/books/${encodeURIComponent(bookId)}/reprocess`, { cache: 'no-store' });
    },

    previewChapterReprocess(bookId: string, input: {
      start: number; end: number; mode: 'update' | 'analysis' | 'audio'; force: boolean;
    }): Promise<{ chapters: { ordinal: number; ai_chars: number; conflict: boolean; chars?: number }[]; missing: number[]; unknown_usage: boolean; expires_at?: number }> {
      return request(`/api/admin/books/${encodeURIComponent(bookId)}/reprocess`, {
        method: 'POST', body: JSON.stringify({ ...input, confirm: false }), redirect: 'error',
      });
    },

    startChapterReprocess(bookId: string, input: {
      start: number; end: number; mode: 'update' | 'analysis' | 'audio'; force: boolean; confirm: true;
    }): Promise<ChapterReprocessStatus> {
      return request(`/api/admin/books/${encodeURIComponent(bookId)}/reprocess`, {
        method: 'POST', body: JSON.stringify(input), redirect: 'error',
      });
    },

    cancelChapterReprocess(bookId: string, jobId?: string): Promise<ChapterReprocessStatus> {
      return request(`/api/admin/books/${encodeURIComponent(bookId)}/reprocess`, {
        method: 'POST', body: JSON.stringify({ action: 'cancel', ...(jobId ? { job_id: jobId } : {}) }), redirect: 'error',
      });
    },

    adminTaskBooks({ book_id, limit, offset }: AdminBookTaskQuery = {}): Promise<AdminBookTaskPage> {
      return request('/api/admin/tasks/books', { cache: 'no-store', redirect: 'error' }, true, false, {
        book_id, limit: limit === undefined ? undefined : String(limit), offset: offset === undefined ? undefined : String(offset),
      });
    },

    adminTtsUsage(filters = new URLSearchParams()): Promise<TtsManagedUsage> {
      return request('/api/admin/tts/usage', { cache: 'no-store' }, true, false, Object.fromEntries(filters));
    },
  };
}

export type AdminTasksApi = ReturnType<typeof createAdminTasksApi>;
