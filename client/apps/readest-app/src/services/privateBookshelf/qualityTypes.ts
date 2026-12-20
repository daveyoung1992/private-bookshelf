export type QualityMode = 'chapter' | 'cast' | 'single' | 'pcm' | 'web_audio';
export type QualityState = 'starting' | 'playing' | 'waiting' | 'paused' | 'ended' | 'error';
export type QualitySource = 'shared' | 'live' | 'unknown';
export const playbackDiagnosticIncidentKinds = [
  'web_audio_fallback', 'system_interruption', 'clock_stall', 'media_state_desync', 'prefetch_failure',
] as const;
export const playbackDiagnosticKinds = [
  ...playbackDiagnosticIncidentKinds, 'inventory_recovery',
] as const;
export type PlaybackDiagnosticKind = typeof playbackDiagnosticKinds[number];

export type QualityEvent = {
  event_id: string;
  kind: 'start' | 'first_audio' | 'resume' | 'pause' | 'seek' | 'handover' | 'chapter_change' | 'stall' | 'interruption' | 'end' | 'gap' | 'buffer_low' | 'background' | 'foreground' | PlaybackDiagnosticKind;
  offset_ms: number;
  duration_ms: number;
  reason?: 'network' | 'decode' | 'provider' | 'capacity' | 'empty' | 'system' | 'auth' | 'unknown' | 'user' | 'completed' | 'canceled' | 'ready' | 'timeout' | 'quota' | 'slow_start';
  delivery_id?: string;
  recovered?: boolean;
  local_buffer_ms?: number;
  request_ms?: number;
  decode_ms?: number;
  planned_ms?: number;
};

// IDs are UUIDs. Generation and batch_seq start at 1. Times are non-negative integer ms.
// played_ms, observed_ms (<= played_ms), hits, misses, dropped are per-batch deltas.
// The caller subtracts planned silence from handover / chapter_change duration_ms.
export type QualityBatch = {
  quality_session_id: string;
  generation: number;
  batch_seq: number;
  content_version: number;
  chapter_ordinal: number;
  mode: QualityMode;
  state: QualityState;
  rate: number;
  source: QualitySource;
  played_ms: number;
  observed_ms: number;
  offset_ms: number;
  local_buffer_ms?: number;
  min_buffer_ms?: number;
  position_ms?: number;
  hits: number;
  misses: number;
  dropped: number;
  events: QualityEvent[];
};

export type QualitySection = 'overview' | 'live' | 'sessions' | 'incidents';
export type QualityQuery = {
  from?: string; to?: string; book_id?: string; user_id?: string; mode?: QualityMode; source?: QualitySource;
  reason?: string; kind?: string; recovered?: boolean; min_ms?: number; limit?: number; cursor?: string;
};
export type QualitySession = {
  id: string; book_id: string; book_title: string; username: string; user_id: string; chapter_ordinal: number; chapter_title: string;
  mode: QualityMode; source: QualitySource; state: QualityState | 'lost'; rate: number;
  started_at: string; updated_at: string; played_ms: number; observed_ms: number; first_audio_ms: number | null;
  stalls: number; waiting_ms: number; dropped: number; reason: string | null; position_ms: number | null;
  local_buffer_ms: number | null; server_buffer_ms: number | null; min_buffer_ms: number | null;
};
export type QualityIncident = QualityEvent & {
  session_id: string; chapter_ordinal: number; chapter_title: string;
  book_id: string; book_title: string; username: string; at: string; reviewed_at?: string | null;
  mode: QualityMode; source: QualitySource; confidence: 'observed' | 'inferred' | 'unknown';
  server_ms?: number; queue_ms?: number; synthesis_ms?: number; attempt_ids?: string[]; account_id?: string;
};
export type QualityStats = {
  played_ms: number; observed_ms: number; stalls: number; waiting_ms: number; hits: number; misses: number;
  chapter_hits?: number; chapter_misses?: number;
  first_audio_count: number; first_audio_p50_ms: number | null; first_audio_p95_ms: number | null; first_audio_max_ms: number | null;
  handover_p95_ms: number | null; chapter_change_p95_ms: number | null; interruptions: number; dropped: number;
};
export type QualityReport = {
  as_of: string | null; pending: number; next_cursor?: string | null;
  totals?: QualityStats; days?: (QualityStats & {day: string})[];
  sources?: (QualityStats & {source: QualitySource})[];
  sessions?: QualitySession[]; incidents?: QualityIncident[];
  session?: QualitySession; events?: QualityIncident[]; incident?: QualityIncident;
};
