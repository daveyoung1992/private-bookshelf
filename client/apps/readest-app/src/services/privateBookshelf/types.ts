/**
 * Own-protocol types — NEW CODE, not upstream.
 *
 * These mirror the server's public response shapes ONLY. Provider endpoints,
 * credentials, internal model paths and raw provider voice names are never
 * part of the client contract.
 */

export type Policy = 'all' | 'age' | 'allowlist';

export type TxtCleanupRule = {
  name: string;
  find: string;
  replacement: string;
  target: 'text' | 'title';
  chapter_ordinal: number | null;
  enabled: boolean;
  regex: boolean;
  multiline: boolean;
  crossline: boolean;
};

export type CleanupProfileInput = { name: string; description: string; enabled: boolean; rules: TxtCleanupRule[] };
export type CleanupProfile = CleanupProfileInput & {
  id: string;
  revision: number;
  created_at: string;
  updated_at: string;
};

export type TxtPreviewSettings = {
  encoding: 'auto' | 'utf-8' | 'gb18030';
  chapter_rule: 'auto' | 'paragraphs' | 'none' | { pattern: string };
  cleanup_rules?: TxtCleanupRule[];
};

export type TxtCleanupStat = { rule_index: number; matches: number; changed: number; chapters_changed: number };
export type TxtCleanupTrace = Omit<TxtCleanupStat, 'chapters_changed'> & {
  before: string;
  after: string;
  before_truncated: boolean;
  after_truncated: boolean;
};

export type TxtImportPreview = TxtPreviewSettings & {
  id: string;
  filename: string;
  duplicate_book_ids: string[];
  status: 'invalid' | 'ready';
  revision: number;
  detected_encoding: 'utf-8' | 'gb18030' | null;
  suggested_author?: string | null;
  chapter_count: number;
  chapters: { ordinal: number; title: string; word_count: number }[];
  sample: {
    ordinal: number;
    text: string;
    truncated: boolean;
    title?: string;
    original_title?: string;
    original_text?: string;
    original_truncated?: boolean;
    cleanup_trace?: TxtCleanupTrace[];
  } | null;
  parse_error?: string | null;
  cleanup_error?: string | null;
  cleanup_stats?: TxtCleanupStat[];
  book_id?: string;
  base_version?: number;
  start_ordinal?: number;
  error: string | null;
};

export type ImportedBook = { id: string; title: string; enabled: boolean; start_ordinal?: number; version?: number };

export type EpubImportPreview = {
  id: string;
  filename: string;
  sha256: string;
  size_bytes: number;
  suggested_title: string;
  suggested_author: string;
  language: string;
  summary: string;
  warnings?: string[];
  status?: 'ready' | 'invalid';
  duplicate_book_ids: string[];
  chapter_count: number;
  chapters: { ordinal: number; title: string; word_count: number }[];
  sample: {
    ordinal: number;
    text: string;
    truncated: boolean;
    title?: string;
    original_text?: string;
    original_title?: string;
    original_truncated?: boolean;
    cleanup_trace?: TxtCleanupTrace[];
  };
  has_cover: boolean;
  book_id?: string;
  base_version?: number;
  revision?: number;
  cleanup_rules?: TxtCleanupRule[];
  cleanup_stats?: TxtCleanupStat[];
  cleanup_error?: string | null;
};

export type AdminBookContent = {
  content_version: number;
  chapter_count: number;
  can_download: boolean;
  can_revise_txt: boolean;
  can_revise_epub: boolean;
};

export type PublicUser = {
  id: string;
  username: string;
  display_name: string;
  role: 'admin' | 'member';
  policy: Policy;
  age_limit: number | null;
  include_unknown: boolean;
  access_scope?: 'all' | 'selected';
};

type ShelfPosition = { chapter: number; title: string; updated_at: string };

export type Book = {
  progress?: {
    chapter_count: number;
    reading: ShelfPosition & { fraction: number | null };
  };
  id: string;
  title: string;
  author: string;
  summary: string;
  language: string;
  tags: string[];
  age_min: number | null;
  has_cover: boolean;
  category_id?: string | null;
  category_name?: string | null;
  created_at: string;
  updated_at: string;
};

export type AdminBook = Book & {
  enabled: boolean;
  chapter_count?: number;
  format?: import('./bookImports').BookFormat | null;
  content_version?: number;
  content_hash?: string;
};

export type BookDeletionInput = { title: string; expected_current_version: number; expected_content_hash: string };

export type ReaderPreferences = Partial<{
  defaultFontSize: number; lineHeight: number; paragraphMargin: number; textIndent: number;
  marginTopPx: number; marginBottomPx: number; marginLeftPx: number; marginRightPx: number;
  compactMarginTopPx: number; compactMarginBottomPx: number; compactMarginLeftPx: number; compactMarginRightPx: number;
  scrolled: boolean; overrideFont: boolean; overrideLayout: boolean; theme: string;
  ttsRate: number; ttsSentenceGap: number; ttsParagraphGap: number;
}>;
export type ReaderBookmark = {
  id: string; cfi: string | null; chapter: number; title: string; text: string; created_at: number;
  status: 'exact' | 'chapter' | 'stale';
};
export type ReaderStateSnapshot = {
  preferences: ReaderPreferences; voice_id: string | null; bookmarks: ReaderBookmark[];
};
export type ReaderStatePatch = {
  preferences?: ReaderPreferences;
  voice_id?: string | null;
  bookmarks?: { upsert: { id: string; cfi: string; chapter: number; text?: string; created_at?: number }[]; remove: string[] };
};

export type AdminUser = PublicUser & {
  disabled: boolean; allowed_book_ids: string[]; allowed_group_ids: string[];
  active_session_count?: number;
};

export type AuditCategory = 'account' | 'books' | 'ai' | 'tts' | 'system';
export type AuditOutcome = 'success' | 'denied' | 'failure';
export type AuditEntry = {
  id: string;
  at: string;
  actor_id: string | null;
  actor_username: string | null;
  action: string;
  target: string | null;
  outcome: AuditOutcome;
  detail: string | null;
};
export type AuditPage = { entries: AuditEntry[]; next_cursor: string | null };
export type AuditFilters = {
  cursor?: string;
  category?: AuditCategory;
  outcome?: AuditOutcome;
  query?: string;
  from?: string;
  to?: string;
  limit?: number;
};

export type BookCategory = { id: string; name: string };
export type BookGroup = { id: string; name: string; book_ids: string[] };

export type AccessSettings = {
  access_scope: 'all' | 'selected';
  age_limit: number | null;
  include_unknown: boolean;
  allowed_book_ids: string[];
  allowed_group_ids: string[];
};

export type AccessPreview = {
  book_id: string;
  readable: boolean;
  sources: string[];
  reason: string | null;
};

export type ChapterRef = {
  id: string;
  ordinal: number;
  title: string;
  word_count: number;
};

export type Chapter = ChapterRef & { text: string; content_version?: string };

export const PCM_STREAM_FORMAT = 'pcm_s16le_24000_mono';

/** Sanitized voice catalog entry: exactly the fields the server exposes. */
export type Voice = {
  id: string;
  label: string;
  language: string;
  gender: 'male' | 'female' | 'neutral' | 'unknown';
  provider: string;
  formats: string[];
  enabled: boolean;
  max_text_codepoints?: number;
  kind?: 'voice' | 'group';
  stream_format?: typeof PCM_STREAM_FORMAT;
};

export type TtsVisibility = 'public' | 'group' | 'off';
export type TtsRouting = 'smart' | 'order' | 'rotate' | 'usage' | 'pace' | 'weight' | 'fast' | 'manual' | 'free';
export type TtsBilling = 'auto' | 'plan' | 'payg';
export type TtsAccount = {
  id: string; label: string; provider: 'qwen' | 'azure' | 'mock' | 'fish' | 'speechify'; local: boolean;
  enabled: boolean; max_parallel: number; free: boolean; billing?: TtsBilling; model_label?: string;
  voices: (Voice & { visibility: TtsVisibility })[];
};
export type TtsAccountConfigInput = {
  label: string;
  provider: TtsAccount['provider'];
  local: boolean;
  base_url?: string;
  region?: string;
  model?: string;
  model_label?: string;
  max_parallel?: number;
  billing?: TtsBilling;
  free?: boolean;
  background_reserve_chars?: number;
  api_key?: string;
};
export type TtsAccountConfig = Omit<TtsAccountConfigInput, 'api_key' | 'base_url'> & { id: string; credential_configured: boolean };
export type TtsVoiceConfigInput = Pick<Voice, 'label' | 'language' | 'gender'> & {
  visibility?: TtsVisibility;
  provider_voice_id?: string;
};
export type TtsVoiceCreate = TtsVoiceConfigInput & { id: string; provider_voice_id: string };
export type TtsVoiceGroupDraft = {
  label: string; language: string; gender: Voice['gender']; enabled: boolean; listed: boolean;
  routing: TtsRouting; members: { voice_id: string; weight: number }[]; manual_voice_id: string | null;
  same_voice: boolean;
};
export type TtsVoiceGroup = Omit<TtsVoiceGroupDraft, 'same_voice'> & { id: string; same_voice?: boolean };

export type TtsTag = {
  id: string;
  name: string;
  category: string;
  required: boolean;
  aliases: string[];
  builtin: boolean;
};
export type TtsTagTarget = {
  kind: 'account' | 'voice' | 'group' | 'character';
  id: string;
  book_id?: string;
  analysis_revision_id?: string;
};
export type TtsTagBindings = {
  tags: TtsTag[];
  effective: string[];
  inherited: string[];
  official?: string[];
  added: string[];
  removed: string[];
  revision: string;
};
export type TtsTagBindingsInput = Pick<TtsTagBindings, 'added' | 'removed' | 'revision'> & {
  target: TtsTagTarget;
};
export type BookCastAvailability = {
  book_id: string; content_version: number; analysis_revision_id: string | null; cast_revision_id: string | null;
  ready: boolean; reason: 'content_changed' | 'analysis_changed' | 'analysis_not_published' | 'chapter_analysis_pending'
    | 'chapter_cast_pending' | 'cast_not_published' | 'voice_unavailable' | null;
};
export type BookCastDraftInput = {
  content_version: number; analysis_revision_id: string; narration_voice_id: string;
  assignments: { character_id: string; voice_id: string | null }[]; fallback: 'sentence' | 'hold';
};
export type BookCastRevision = BookCastDraftInput & { id: string; updated_at: string; stale_reason: 'content_changed' | 'analysis_changed' | null };
export type BookCastAdmin = BookCastAvailability & {
  characters: Omit<AiCharacter, 'evidence'>[];
  voice_options: (Pick<Voice, 'id' | 'label' | 'language' | 'kind'> & Partial<Pick<Voice, 'provider' | 'gender'>>)[];
  outdated_voice_roles?: (string | null)[];
  analyzed_chapters?: number[];
  chapter_results?: { chapter_ordinal: number; analysis_ready: boolean; ready: boolean; reason: BookCastAvailability['reason'] }[];
  suggested?: BookCastDraftInput | null;
  match_notes?: { character_id: string; reasons: string[] }[];
  published?: BookCastRevision; draft?: BookCastRevision;
};
export type BookCastPlanRevision = { plan_revision_id: string; manifest_id: string | null };
type BookCastRevisionFields = Partial<BookCastPlanRevision>;
export type BookCastRangeInput = SpeechRange & BookCastRevisionFields & {
  content_version: number; cast_revision_id?: string;
};
export type BookCastPlanInput = BookCastRangeInput & {
  plan_protocol?: 1; playback_id?: string; listening_process_id?: string;
};
export type BookCastPlaybackBinding = BookCastRevisionFields & {
  content_version: number; cast_revision_id: string; chapter_ordinal: number; playback_id: string;
};
export type BookCastActivity = BookCastPlaybackBinding & {
  state: 'playing' | 'paused' | 'completed' | 'ended';
  sequence?: number; rate?: number; remaining_ms?: number; played_ms?: number; cache_hit?: boolean;
  clip?: { source: 'heading' | 'text'; start: number; end: number };
};
export type BookCastPlan = {
  book_id: string; chapter_ordinal: number; source: 'heading' | 'text'; fallback: 'sentence' | 'hold';
  content_version: number; cast_revision_id: string; parts: { start: number; end: number; character_id: string | null; pause_after_ms?: number }[];
  next_offset: number | null;
  cacheable?: boolean; process_generation?: string;
} & (
  | { plan_protocol?: never; plan_revision_id?: never; manifest_id?: never }
  | (BookCastPlanRevision & { plan_protocol: 1; cacheable: boolean })
);
export type BookCastBindingInput = {
  content_version: number;
  analysis_revision_id: string;
  expected_revision_id: string | null;
  character_id: string | null;
  voice_id: string | null;
};
export type BookAudioChapter = {
  chapter_ordinal: number; title: string; status: 'empty' | 'partial' | 'complete' | 'reclaimed' | 'failed';
  segments: number; expected_segments: number | null; bytes: number;
};
export type BookAudioPage = {
  total_chapters: number; chapters: BookAudioChapter[]; page: number; per_page: number;
  filtered_total: number; content_version: number; analysis_base?: string; cast_revision_id: string | null;
};
export type AudioJobScope = { start: number; end: number };
export type AudioInventoryItem = {
  book_id: string; priority: number; positions: number[];
  focus_ordinal: number | null;
  continuous_ready: number; continuous_end: number | null;
  target: number; allocated: number; playable_ms: number | null;
  next_ordinal: number | null; paused: boolean; reason: string | null;
  chapter_titles: Record<string, string>;
};
export type AudioJobAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type AudioJob = {
  id: string; book_id: string; content_version: number; cast_revision_id: string; analysis_revision_id: string;
  format: string; selection: { kind: 'recordings'; count: number } | { kind: 'first'; count: number } | { kind: 'range'; start: number; end: number } | { kind: 'all' };
  chapter_start?: number; chapter_end?: number;
  status: 'queued' | 'running' | 'paused' | 'waiting' | 'ready' | 'failed' | 'canceled' | 'superseded';
  error: string | null; retry_at: string | null; created_at: string; updated_at: string; finished_at: string | null;
  actions: AudioJobAction[];
  retry_count?: number;
  max_retries?: number;
  dispatch_count?: number;
  max_dispatches_per_segment?: number;
  regeneration?: { character_id?: string | null; character_name?: string | null };
  /** Present while running, waiting or queued: the role, chapter and next line being synthesized. */
  current?: { character_id?: string | null; character_name: string | null; chapter_ordinal: number; chapter_title: string;
    position: number; source: 'text' | 'heading'; text: string; live: boolean; chapter_segments_remaining: number; chapter_segments_total: number };
  replacement?: { chapter_ordinal: number; completed_segments: number; total_segments: number };
  progress: { chapters_total: number; chapters_planned: number; chapters_completed: number;
    segments_total: number; segments_completed: number; current_chapter_ordinal: number | null };
};
export type AudioChapterVersion = {
  book_id: string; content_version: number; cast_revision_id: string; chapter_ordinal: number;
  /** Resolved by the server for display; internal revision and ordinal fields are not shown in V5. */
  chapter_title?: string;
};
export type AudioChapter = AudioChapterVersion & {
  status: 'empty' | 'partial' | 'complete' | 'reclaimed'; segments: number; expected_segments: number | null; bytes: number;
};
export type AudioStorageUsage = {
  storage_available: boolean; capacity_bytes: number; high_watermark_bytes: number; low_watermark_bytes: number;
  host_free_bytes: number | null; minimum_free_bytes: number; reserved_bytes: number; used_bytes: number;
  orphan_bytes: number; objects: number; needs_cleanup: boolean;
  playback_30_days: { shared_requests: number; live_requests: number }; chapters: AudioChapter[];
};
export type AudioStorage = {
  usage: AudioStorageUsage; target_bytes: number; reclaimable_bytes: number;
  candidates: (AudioChapterVersion & { reason: 'cold_book' | 'completed_chapter'; bytes: number; reclaimable_bytes: number })[];
  protected: (AudioChapterVersion & { reason: 'pinned' | 'read_lease' | 'write_reservation' | 'active_window' | 'playback_incomplete' | 'inventory' | 'staging' | 'rollback' })[];
};
export type AudioCleanupResult = {
  reclaimed_bytes: number; remaining_target_bytes: number; reclaimed: AudioChapterVersion[]; usage: AudioStorageUsage;
};
export type TtsQuotaWindow = {
  period: '1h' | '5h' | 'day' | 'week' | 'month' | 'other';
  unit: 'characters' | 'seconds' | 'credits' | 'requests' | 'tokens' | 'percent';
  starts_at: string | null; reset_at: string | null; used: number | null; limit: number | null;
  used_percent: number | null; exhausted: boolean | null;
  local_chars: number | null; reserved_chars: number | null; effective_used: number | null;
};
export type ProviderUsagePeriod = '1h' | '5h' | 'day' | 'week' | 'month' | 'other';
export type ProviderUsageUnit = 'characters' | 'seconds' | 'credits' | 'requests' | 'tokens' | 'percent';
export type ProviderUsageWindow = {
  label?: string; period: ProviderUsagePeriod; unit: ProviderUsageUnit;
  starts_at?: string; reset_at?: string; used?: number; limit?: number; used_percent?: number; exhausted?: boolean;
};
export type ProviderUsageBalance = {
  currency?: string; unit?: Exclude<ProviderUsageUnit, 'percent'>; remaining?: number; insufficient?: boolean;
};
export type ProviderUsageMetric = {
  id: string; label: string; value: string | number; unit?: string; period?: ProviderUsagePeriod; currency?: string;
};
export type ProviderUsageSnapshot = {
  status: 'known' | 'partial' | 'stale' | 'unavailable' | 'not_configured' | 'unsupported';
  source: 'fish' | 'speechify' | 'azure_monitor' | 'balance_url' | 'gateway' | 'none';
  as_of: string | null; checked_at: string | null; next_check_at: string | null; error: string | null;
  windows: ProviderUsageWindow[]; balance: ProviderUsageBalance | null; metrics: ProviderUsageMetric[];
};
export type ProviderUsageConfigInput =
  | { source: 'none' }
  | { source: 'gateway'; credential?: string | null }
  | { source: 'balance_url'; url: string; credential?: string | null }
  | { source: 'azure_monitor'; tenant_id: string; client_id: string; resource_id: string; monthly_limit?: number; credential?: string | null };
export type ProviderUsageConfig =
  | { source: 'none'; credential_configured?: boolean }
  | { source: 'gateway'; credential_configured: boolean }
  | { source: 'balance_url'; url: string; credential_configured: boolean }
  | { source: 'azure_monitor'; tenant_id: string; client_id: string; resource_id: string; monthly_limit?: number; credential_configured: boolean };
export type TtsAccountQuota = {
  account_id: string; billing: TtsBilling; status: 'known' | 'unknown'; as_of: string | null;
  windows: TtsQuotaWindow[];
  balance: { currency: string | null; unit: string | null; remaining: number | null; insufficient: boolean | null } | null;
  holds: { code: string; retry_at: string | null }[];
  official?: ProviderUsageSnapshot;
};
export type TtsUsageAttempt = {
  source?: 'immediate' | 'background' | 'preview' | null;
  budget?: 'personal' | 'public' | 'admin' | null;
  id: string; account_id: string; voice_id: string; group_id: string | null; book_id: string | null; provider: string | null;
  requested_chars: number; status: 'pending' | 'succeeded' | 'rejected' | 'uncertain'; error: string | null;
  upstream_status?: number | null;
  failure_scope?: string | null;
  failure_detail?: string | null;
  latency_ms?: number | null;
  started_at: string; finished_at: string | null;
};
type TtsAttemptCounts = { requests: number; chars: number };
export type TtsManagedUsage = {
  accounts: TtsAccountQuota[]; attempts: TtsUsageAttempt[]; next_cursor?: string | null;
  summary?: TtsAttemptCounts & { by_status: Record<TtsUsageAttempt['status'], TtsAttemptCounts> };
};

export type VirtualPart = {
  index: number; source: 'heading' | 'text'; start: number; end: number; sentence_start: number;
  start_sample: number; end_sample: number;
};

export type Capabilities = {
  name: string;
  api_version: string;
  source_url: string | null;
  license: string;
  capabilities: {
    reader_open_v1: boolean;
    voices: boolean;
    multi_voice: boolean;
    upstream_sources: boolean;
    tts_provider: string;
    anchor_speech: boolean;
    reading_plan_v1: boolean;
    playback_quality_v1?: boolean;
    virtual_chapter_v1?: boolean;
  };
};

export type AiSelection = { account_id: string; model_id: string };
export type AiModelInput = AiSelection & { enabled: boolean };
export type AiModelState = AiModelInput & { cooldown_until: string | null; reason: string | null; active: boolean };
export type AiSettings = { selection: AiSelection | null; models: AiModelState[] };
export type AiCatalogAccount = {
  account_id: string;
  label: string;
  enabled: boolean;
  models: { id: string; label: string; enabled: boolean; structured?: boolean; source?: 'deployment' | 'saved' }[];
  error: string | null;
};
export type AiModel = { id: string; label: string; enabled: boolean; structured: boolean };
export type AiAccountConfigInput = { label: string; base_url: string; local: boolean; api_key?: string | null };
export type AiAccountConfig = Omit<AiAccountConfigInput, 'api_key'> & { id: string; credential_configured: boolean };
export type AiProbe = { status: 'ok' | 'failed'; checked_at: string; reason?: string; latency_ms?: number };
export type AiUsageRow = {
  account_id: string; model_id: string; month: string; calls: number;
  input_tokens: number; output_tokens: number; total_tokens: number;
};
export type AiUsage = { input_tokens: number; output_tokens: number; total_tokens: number; calls: number };
export type AiUsageCall = {
  id: string; at: string; account_id: string; model_id: string;
  source: 'chapter_analysis' | 'reading_supplement' | 'analysis_unknown' | 'connection_test' | 'voice_tag_classification' | 'character_brief' | 'plugin';
  plugin_id: string | null; operation: string | null;
  status: 'unknown' | 'succeeded' | 'failed' | 'canceled'; error: string | null;
  job_id: string | null; book_id: string | null; chapter_id: string | null;
  input_tokens: number | null; output_tokens: number | null; total_tokens: number | null;
  calls: number; granularity: 'call' | 'aggregate';
};
export type AiUsageSummary = AiUsage & { detailed: AiUsage; analysis_batches: AiUsage; monthly: AiUsage };
export type AiUsageCallsPage = {
  calls: AiUsageCall[]; summary: AiUsageSummary; next_cursor: string | null;
};
export type AiAccount = {
  id: string; label: string; local: boolean; enabled: boolean; models: AiModel[];
  last_test: AiProbe | null;
  usage: { quota: 'unknown'; balance: 'unknown'; recorded?: AiUsageRow[]; official?: ProviderUsageSnapshot };
};
export type AiJobStatus = 'queued' | 'running' | 'paused' | 'waiting_quota' | 'ready' | 'failed' | 'canceled';
export type AiJobAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type AiJob = {
  id: string; bookId: string; contentHash: string; contentVersion: number;
  accountId: string; modelId: string; status: AiJobStatus; error: string | null; retryAt: string | null;
  retryCount?: number; maxRetry?: number; chapterResponseTimeoutMs?: number;
  requestedBy: string; createdAt: string; updatedAt: string; finishedAt: string | null;
  totalChapters: number; completedChapters: number; current: boolean;
  targeted?: boolean; mode?: 'missing' | 'rebuild'; reusedChapters?: number; ranges?: { start: number; end: number }[];
  review?: { ordinal: number; resultId: number; revisionId: string };
};
export type AiEvidence = {
  chapterId: string; start: number; end: number; quote: string; paragraphIndex: number; endParagraphIndex: number;
};
export type AiCharacter = {
  id: string; name: string; aliases: string[]; gender: string | null; age: string | number | null;
  personality: string[]; evidence: AiEvidence[]; confidence?: number | null;
};
export type AiDialogue = AiEvidence & { characterId: string | null };
export type AiResult = { characters: AiCharacter[]; dialogue: AiDialogue[] };
export type AiRevisionEntry = { id: string; baseRevisionId: string | null; userId: string; createdAt: string; published: boolean; note: string | null };
export type AiRevision = AiResult & AiRevisionEntry;

/** Half-open UTF-16 offsets into the server's chapter text or title. */
type SpeechRange = { chapter_ordinal: number; source: 'text' | 'heading'; start: number; end: number };

export type SpeechAnchor = SpeechRange & (
  | { playback_id?: never; plan_revision_id?: never }
  | { playback_id: string; plan_revision_id: string }
);

export type SpeechPlanInput = SpeechRange & {
  content_version: string; playback_id: string; voice_id: string; mode: 'buffered' | 'pcm'; plan_revision_id?: string;
};
export type SpeechPlan = Pick<SpeechPlanInput, 'content_version' | 'chapter_ordinal' | 'source'> & {
  plan_revision_id: string;
  parts: { start: number; end: number; pause_after_ms?: number }[];
  next_offset: number | null;
};

export type SpeakOptions = { voiceId: string; rate?: number; signal?: AbortSignal } & (
  | { text: string; bookId?: string; contentVersion?: string; segmentId?: string; anchor?: never }
  | { anchor: SpeechAnchor; bookId: string; contentVersion: string; text?: never; segmentId?: never }
);
