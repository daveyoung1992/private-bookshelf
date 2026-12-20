export type RoleRecordingsRequest = {
  expected_cast_revision_id: string;
  character_id: string | null;
  voice_id?: string | null;
} & ({ scope: 'chapter'; chapter_ordinal?: number } | { scope: 'all' });

export type RoleRecordingsPreview = {
  diff_id: string;
  expires_at: number;
  chapter_count: number;
  segment_count: number;
  estimated_chars: number;
  estimates: { unit: string; min: number; max: number; incomplete: boolean }[];
  unknown_estimates: number;
  same_voice_count: number;
};

export type RoleRecordingsConfirmation = {
  diff_id: string;
  confirm: true;
  confirm_same_voice?: boolean;
};

export type RoleRecordingsResult = {
  job_id: string;
  cast_revision_id: string;
  binding_saved: boolean;
};

type Request = <T>(path: string, init: RequestInit) => Promise<T>;

/** Mount with the authenticated PrivateBookshelfApi request transport. */
export function createAdminRoleRecordings(request: Request) {
  const post = <T,>(bookId: string, tail: string, body: object, signal?: AbortSignal) =>
    request<T>(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/regeneration${tail}`, {
      method: 'POST', body: JSON.stringify(body), redirect: 'error', cache: 'no-store', signal,
    });
  return {
    preview: (bookId: string, input: RoleRecordingsRequest, signal?: AbortSignal) =>
      post<RoleRecordingsPreview>(bookId, '/preview', input, signal),
    execute: (bookId: string, input: RoleRecordingsConfirmation) =>
      post<RoleRecordingsResult>(bookId, '', input),
  };
}

export type AdminRoleRecordingsApi = ReturnType<typeof createAdminRoleRecordings>;
