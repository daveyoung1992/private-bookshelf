import type { Expression } from './readingPlanAdmin';
import type { BookAudioChapter, BookAudioPage } from './types';

type Request = <T>(path: string, init?: RequestInit, authenticated?: boolean, retried?: boolean,
  query?: Record<string, string | undefined>, decode?: (response: Response) => Promise<T>) => Promise<T>;

export type ChapterQuery = {
  q?: string;
  status?: BookAudioChapter['status'] | '';
  page?: number;
  per_page?: number;
  signal?: AbortSignal;
};

type Passage = {
  position: number;
  source: 'heading' | 'text';
  start: number;
  end: number;
  text: string;
  character_id: string | null;
};

export type ChapterClip = Passage & {
  id: string;
  actual_voice_id: string | null;
  ready: boolean;
  bytes: number;
  duration_ms: number | null;
  audio_path: string | null;
};

export type ChapterMedia = BookAudioChapter & {
  book_id: string;
  content_version: number;
  cast_revision_id: string | null;
  manifest_id: string | null;
  media_revision: string;
  last_generated_at?: string | null;
  can_delete: boolean;
  clips: ChapterClip[];
  analysis: { ready: boolean; lines: (Passage & { expression: Expression | null })[] };
  roles: { character_id: string; name: string; voice_id: string | null; actual_voice_ids: string[] }[];
  analysis_pending_audio: boolean;
  analysis_changed: boolean;
};

type Removal = { chapter_ordinal: number; status: 'reclaimed'; removed_segments: number; reclaimed_bytes: number };

function path(bookId: string, ordinal?: number) {
  const root = `/api/admin/tts/books/${encodeURIComponent(bookId)}/audio`;
  if (ordinal === undefined) return root;
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw new RangeError('invalid chapter');
  return `${root}/${ordinal}`;
}

export type AdminChapterMediaApi = ReturnType<typeof createAdminChapterMedia>;

export function createAdminChapterMedia(request: Request) {
  const read = (signal?: AbortSignal): RequestInit => ({ cache: 'no-store', redirect: 'error', signal });
  return {
    list(bookId: string, { q, status, page = 1, per_page = 32, signal }: ChapterQuery = {}) {
      return request<BookAudioPage>(path(bookId), read(signal), true, false, {
        q, status, page: String(page), per_page: String(per_page),
      });
    },
    async detail(bookId: string, ordinal: number, signal?: AbortSignal) {
      const media = await request<ChapterMedia>(path(bookId, ordinal), read(signal));
      if (media.book_id !== bookId || media.chapter_ordinal !== ordinal) throw new Error('unexpected chapter');
      return media;
    },
    async clip(bookId: string, ordinal: number, clip: ChapterClip, signal?: AbortSignal) {
      // Only fetch a ready clip from this chapter. Never pass an arbitrary server-supplied URL to the authenticated client.
      const expected = `${path(bookId, ordinal)}/clips/${encodeURIComponent(clip.id)}`;
      if (!clip.ready || !clip.id || clip.id === '.' || clip.id === '..' || clip.audio_path !== expected) {
        throw new Error('unavailable chapter clip');
      }
      return request<Blob>(expected, read(signal), true, false, {}, async (response) => {
        const audio = await response.blob();
        if (!audio.size || !audio.type.startsWith('audio/')) throw new Error('invalid chapter clip');
        return audio;
      });
    },
    remove(bookId: string, ordinal: number, mediaRevision: string) {
      return request<Removal>(path(bookId, ordinal), {
        method: 'DELETE', redirect: 'error', body: JSON.stringify({ confirm: true, media_revision: mediaRevision }),
      });
    },
  };
}
