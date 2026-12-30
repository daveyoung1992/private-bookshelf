/**
 * The ONLY network client for Private Bookshelf — NEW CODE, not upstream.
 *
 * Hard boundaries:
 *  - every request goes to the configured own-server origin (/api/* only);
 *  - no TTS endpoint/key/model path/token is ever read from config or UI;
 *  - `speak` returns opaque audio bytes; provider internals stay on the server;
 *  - with `bookId`, the server enforces its shared book-permission gate first.
 */

import type { operations } from '@/contract-types/generatedApiTypes';
import { createAdminChapterMedia } from './adminChapterMedia';
import { createAdminRoleRecordings } from './adminRoleRecordings';
import { createAdminLibraryApi, type AdminLibraryApi } from './apiAdminLibrary';
import { createAdminTasksApi, type AdminTasksApi } from './apiAdminTasks';
import { createAdminVoicesApi, type AdminVoicesApi } from './apiAdminVoices';
import { ApiAuth, type ApiClientOptions } from './apiAuth';
import { PlaybackApi, type PlaybackActivityInput, type PlaybackSessionCreateInput } from './apiPlayback';
import { createReaderApi, type ReaderApi } from './apiReader';
import { createReaderPluginsApi } from './apiReaderPlugins';
import type { Request } from './apiRequest';
import { ApiError, type AdminPreviewAudio } from './apiTransport';
import { TtsApi, type SpeakBookCastInput } from './apiTts';
import type { QualityBatch, QualityQuery, QualitySection } from './qualityTypes';
import type {
  Book, Capabilities, Chapter, ChapterRef,
  CleanupProfile, CleanupProfileInput,
  AiAccount, AiAccountConfig, AiAccountConfigInput, AiCatalogAccount, AiCharacter, AiJob, AiJobAction, AiModelInput, AiProbe, AiResult, AiRevision, AiRevisionEntry, AiSettings, AiUsageCall, AiUsageCallsPage,
  BookCastActivity, BookCastAdmin, BookCastBindingInput, BookCastDraftInput, BookCastPlanInput,
  EpubImportPreview, ImportedBook, ProviderUsageConfig, ProviderUsageConfigInput, ProviderUsageSnapshot,
  SpeakOptions, SpeechPlanInput, TxtCleanupRule, TxtImportPreview, TxtPreviewSettings,
} from './types';

export type { ApiClientOptions } from './apiAuth';
export type { PlaybackProcessState, PlaybackSessionCreateInput, PlaybackSessionCreateResponse } from './apiPlayback';
export type { ReadingProgress } from './apiReader';
export { abortableDelay, type BookCastPreparation } from './apiTts';
export {
  ApiError, MAX_VIRTUAL_AUDIO_BYTES, PCM_STREAM_PATH, VirtualAudioLimitError,
  type AdminPreviewAudio,
} from './apiTransport';

const privateApiModules = Symbol('private-bookshelf-api-modules');
type PrivateApiModules = ReaderApi & AdminTasksApi & AdminVoicesApi & AdminLibraryApi;

export class PrivateBookshelfApi {
  private readonly auth: ApiAuth;
  private readonly playback: PlaybackApi;
  private readonly tts: TtsApi;
  private readonly request: Request;
  readonly adminChapterMedia: ReturnType<typeof createAdminChapterMedia>;
  readonly adminRoleRecordings: ReturnType<typeof createAdminRoleRecordings>;
  declare bookContentVersion: ReaderApi['bookContentVersion'];
  declare openBook: ReaderApi['openBook'];
  declare resumeBook: ReaderApi['resumeBook'];
  declare bookFileWithVersion: ReaderApi['bookFileWithVersion'];
  declare saveReaderState: ReaderApi['saveReaderState'];
  declare saveReadingProgress: ReaderApi['saveReadingProgress'];
  declare adminAudioJobs: AdminTasksApi['adminAudioJobs'];
  declare adminAudioJob: AdminTasksApi['adminAudioJob'];
  declare adminAudioInventory: AdminTasksApi['adminAudioInventory'];
  declare adminAudioInventoryAction: AdminTasksApi['adminAudioInventoryAction'];
  declare adminStartAudioJob: AdminTasksApi['adminStartAudioJob'];
  declare adminAudioJobAction: AdminTasksApi['adminAudioJobAction'];
  declare adminAudioStorage: AdminTasksApi['adminAudioStorage'];
  declare adminSaveAudioWatermarks: AdminTasksApi['adminSaveAudioWatermarks'];
  declare adminPreviewAudioCleanup: AdminTasksApi['adminPreviewAudioCleanup'];
  declare adminAudioCleanup: AdminTasksApi['adminAudioCleanup'];
  declare adminTasks: AdminTasksApi['adminTasks'];
  declare getAnalysisInventory: AdminTasksApi['getAnalysisInventory'];
  declare getChapterReprocess: AdminTasksApi['getChapterReprocess'];
  declare previewChapterReprocess: AdminTasksApi['previewChapterReprocess'];
  declare startChapterReprocess: AdminTasksApi['startChapterReprocess'];
  declare cancelChapterReprocess: AdminTasksApi['cancelChapterReprocess'];
  declare adminTaskBooks: AdminTasksApi['adminTaskBooks'];
  declare adminTtsUsage: AdminTasksApi['adminTtsUsage'];
  declare adminCreateTtsAccount: AdminVoicesApi['adminCreateTtsAccount'];
  declare adminTtsAccountConfig: AdminVoicesApi['adminTtsAccountConfig'];
  declare adminSaveTtsAccountConfig: AdminVoicesApi['adminSaveTtsAccountConfig'];
  declare adminCreateTtsVoice: AdminVoicesApi['adminCreateTtsVoice'];
  declare adminSaveTtsVoiceConfig: AdminVoicesApi['adminSaveTtsVoiceConfig'];
  declare adminTtsAccounts: AdminVoicesApi['adminTtsAccounts'];
  declare adminUpdateTtsAccount: AdminVoicesApi['adminUpdateTtsAccount'];
  declare adminSetTtsVoice: AdminVoicesApi['adminSetTtsVoice'];
  declare adminVoiceGroups: AdminVoicesApi['adminVoiceGroups'];
  declare adminCreateVoiceGroup: AdminVoicesApi['adminCreateVoiceGroup'];
  declare adminUpdateVoiceGroup: AdminVoicesApi['adminUpdateVoiceGroup'];
  declare adminDeleteVoiceGroup: AdminVoicesApi['adminDeleteVoiceGroup'];
  declare adminVoiceTags: AdminVoicesApi['adminVoiceTags'];
  declare adminCreateVoiceTag: AdminVoicesApi['adminCreateVoiceTag'];
  declare adminUpdateVoiceTag: AdminVoicesApi['adminUpdateVoiceTag'];
  declare adminSaveVoiceTagBindings: AdminVoicesApi['adminSaveVoiceTagBindings'];
  declare adminTtsImpact: AdminVoicesApi['adminTtsImpact'];
  declare adminBookContent: AdminLibraryApi['adminBookContent'];
  declare adminCurrentBookFile: AdminLibraryApi['adminCurrentBookFile'];
  declare adminReviseEpubBook: AdminLibraryApi['adminReviseEpubBook'];
  declare adminReviseBook: AdminLibraryApi['adminReviseBook'];
  declare adminAudit: AdminLibraryApi['adminAudit'];
  declare adminLibrary: AdminLibraryApi['adminLibrary'];
  declare adminBooks: AdminLibraryApi['adminBooks'];
  declare adminCategories: AdminLibraryApi['adminCategories'];
  declare adminCreateCategory: AdminLibraryApi['adminCreateCategory'];
  declare adminUpdateCategory: AdminLibraryApi['adminUpdateCategory'];
  declare adminDeleteCategory: AdminLibraryApi['adminDeleteCategory'];
  declare adminBookGroups: AdminLibraryApi['adminBookGroups'];
  declare adminCreateBookGroup: AdminLibraryApi['adminCreateBookGroup'];
  declare adminUpdateBookGroup: AdminLibraryApi['adminUpdateBookGroup'];
  declare adminDeleteBookGroup: AdminLibraryApi['adminDeleteBookGroup'];
  declare adminAccessPreview: AdminLibraryApi['adminAccessPreview'];
  declare adminBookCover: AdminLibraryApi['adminBookCover'];
  declare adminSetBookCover: AdminLibraryApi['adminSetBookCover'];
  declare adminDeleteBookCover: AdminLibraryApi['adminDeleteBookCover'];
  declare bookCover: AdminLibraryApi['bookCover'];
  declare adminCreateBook: AdminLibraryApi['adminCreateBook'];
  declare adminUpdateBook: AdminLibraryApi['adminUpdateBook'];
  declare adminDeleteBookPermanently: AdminLibraryApi['adminDeleteBookPermanently'];
  declare adminUsers: AdminLibraryApi['adminUsers'];
  declare adminCreateUser: AdminLibraryApi['adminCreateUser'];
  declare adminUpdateUser: AdminLibraryApi['adminUpdateUser'];

  constructor(options: ApiClientOptions) {
    this.auth = new ApiAuth(options);
    this.playback = new PlaybackApi(this.auth);
    this.tts = new TtsApi(this.auth);
    const request = this.auth.request.bind(this.auth);
    this.request = request;
    this.adminChapterMedia = createAdminChapterMedia(request);
    this.adminRoleRecordings = createAdminRoleRecordings(request);
    const modules = Object.assign(
      createReaderApi({ host: this.auth.host, request }), createAdminTasksApi(request),
      createAdminVoicesApi(request), createAdminLibraryApi(request),
    );
    Object.defineProperty(this, privateApiModules, { value: modules, enumerable: false });
  }

  /** Public AGPL §13 source entry displayed in settings. */
  capabilities(): Promise<Capabilities> {
    return this.request<Capabilities>('/api/capabilities', {}, false);
  }

  login(username: string, password: string) {
    return this.auth.login(username, password);
  }

  logout() {
    return this.auth.logout();
  }

  authRequest<T>(path: string, body?: object): Promise<T> {
    return this.auth.authRequest<T>(path, body);
  }

  readerPlugins(bookId: string) {
    return createReaderPluginsApi(this.request, bookId, () => this.auth.getSession()?.loginId);
  }

  async books(): Promise<Book[]> {
    return (await this.request<{ books: Book[] }>('/api/books')).books;
  }

  async book(id: string, signal?: AbortSignal): Promise<Book> {
    return (await this.request<{ book: Book }>(`/api/books/${encodeURIComponent(id)}`, { signal, cache: 'no-store' })).book;
  }

  async chapters(id: string, signal?: AbortSignal): Promise<ChapterRef[]> {
    return (await this.request<{ chapters: ChapterRef[] }>(
      `/api/books/${encodeURIComponent(id)}/chapters`, { signal, cache: 'no-store' },
    )).chapters;
  }

  async chapter(id: string, ordinal: number, contentVersion?: string, signal?: AbortSignal): Promise<Chapter> {
    return (await this.request<{ chapter: Chapter }>(
      `/api/books/${encodeURIComponent(id)}/chapters/${ordinal}`, { signal }, true, false, { content_version: contentVersion },
    )).chapter;
  }

  withPlaybackLock<T>(key: string, work: (loginId: string) => Promise<T>) {
    return this.playback.withPlaybackLock(key, work);
  }

  playbackLoginId(): string | null {
    return this.playback.playbackLoginId();
  }

  reportPlaybackQuality(bookId: string, batch: QualityBatch, keepalive = false) {
    return this.playback.reportPlaybackQuality(bookId, batch, keepalive);
  }

  adminPlaybackQuality(section: QualitySection, query: QualityQuery = {}, id?: string) {
    return this.playback.adminPlaybackQuality(section, query, id);
  }

  adminMarkPlaybackIncidentReviewed(id: string) {
    return this.playback.adminMarkPlaybackIncidentReviewed(id);
  }

  createPlaybackSession(bookId: string, input: PlaybackSessionCreateInput, signal: AbortSignal) {
    return this.playback.createPlaybackSession(bookId, input, signal);
  }

  playbackTimeline(sid: string, cursor: number | undefined, signal: AbortSignal) {
    return this.playback.playbackTimeline(sid, cursor, signal);
  }

  playbackSource(sid: string, size: number, signal: AbortSignal) {
    return this.playback.playbackSource(sid, size, signal, this);
  }

  playbackAudio(sid: string, signal: AbortSignal) {
    return this.playback.playbackAudio(sid, signal);
  }

  nextChapterAudio(sid: string, signal: AbortSignal) {
    return this.playback.nextChapterAudio(sid, signal);
  }

  postPlaybackActivity(sid: string, input: PlaybackActivityInput, signal?: AbortSignal) {
    return this.playback.postPlaybackActivity(sid, input, signal);
  }

  deletePlaybackSession(sid: string, signal?: AbortSignal) {
    return this.playback.deletePlaybackSession(sid, signal);
  }

  playbackProcessState(bookId: string, playbackId: string, signal?: AbortSignal) {
    return this.playback.playbackProcessState(bookId, playbackId, signal);
  }

  closePlaybackProcess(bookId: string, playbackId: string, generation: string, signal?: AbortSignal) {
    return this.playback.closePlaybackProcess(bookId, playbackId, generation, signal);
  }

  updateBookCastActivity(bookId: string, input: BookCastActivity, signal: AbortSignal) {
    return this.playback.updateBookCastActivity(bookId, input, signal);
  }

  voices(filters: { lang?: string; gender?: string; provider?: string } = {}) {
    return this.tts.voices(filters);
  }

  speak(options: SpeakOptions, onDispatch?: () => void) {
    return this.tts.speak(options, onDispatch);
  }

  planSpeech(bookId: string, input: SpeechPlanInput, signal: AbortSignal) {
    return this.tts.planSpeech(bookId, input, signal);
  }

  streamSpeech(options: SpeakOptions) {
    return this.tts.streamSpeech(options);
  }

  bookCast(bookId: string, signal?: AbortSignal) {
    return this.tts.bookCast(bookId, signal);
  }

  prepareBookCast(bookId: string, chapter: number, signal: AbortSignal) {
    return this.tts.prepareBookCast(bookId, chapter, signal);
  }

  bookCastPreparationStatus(bookId: string, chapter: number, signal: AbortSignal) {
    return this.tts.bookCastPreparationStatus(bookId, chapter, signal);
  }

  planBookCast(bookId: string, input: BookCastPlanInput, signal: AbortSignal) {
    return this.tts.planBookCast(bookId, input, signal);
  }

  speakBookCast(bookId: string, input: SpeakBookCastInput, signal: AbortSignal, onDispatch?: () => void) {
    return this.tts.speakBookCast(bookId, input, signal, onDispatch);
  }

  // --- Admin-only management (original requirements 1 & 2) -----------------
  // All writes require an admin session; the server enforces it even if a
  // non-admin calls these methods. No book-source or subscription data here.

  async adminUploadTxt(file: File): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>('/api/admin/imports', {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' },
    }, true, false, { filename: file.name });
    return result.import;
  }

  async adminTxtPreview(id: string, chapter: number): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>(
      `/api/admin/imports/${encodeURIComponent(id)}`, { cache: 'no-store' },
      true, false, { chapter: String(chapter) },
    );
    return result.import;
  }

  async adminCleanupProfiles(signal?: AbortSignal): Promise<CleanupProfile[]> {
    const result = await this.request<{ profiles: CleanupProfile[] }>('/api/admin/cleanup-profiles', { signal });
    return result.profiles;
  }

  async adminCleanupProfile(id: string, signal?: AbortSignal): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, { signal });
    return result.profile;
  }

  async adminCreateCleanupProfile(input: CleanupProfileInput): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>('/api/admin/cleanup-profiles', {
      method: 'POST', body: JSON.stringify(input),
    });
    return result.profile;
  }

  async adminUpdateCleanupProfile(id: string, input: CleanupProfileInput & { revision: number }): Promise<CleanupProfile> {
    const result = await this.request<{ profile: CleanupProfile }>(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
    return result.profile;
  }

  async adminRemoveCleanupProfile(id: string, revision: number): Promise<void> {
    await this.request(`/api/admin/cleanup-profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }, true, false, { revision: String(revision) });
  }

  async adminDiscardTxt(id: string): Promise<void> {
    await this.request(`/api/admin/imports/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async adminUpdateTxtPreview(id: string, settings: TxtPreviewSettings & { chapter?: number }): Promise<TxtImportPreview> {
    const result = await this.request<{ import: TxtImportPreview }>(
      `/api/admin/imports/${encodeURIComponent(id)}/preview`,
      { method: 'PUT', body: JSON.stringify(settings) },
    );
    return result.import;
  }

  adminConfirmTxt(id: string, input: {
    revision: number; title?: string; author?: string; enabled?: boolean; start_ordinal?: number;
    language?: string; summary?: string; age_min?: number | null; category_id?: string | null;
  }): Promise<{ book: ImportedBook }> {
    return this.request(`/api/admin/imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  async adminUploadEpub(file: File): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>('/api/admin/epub-imports', {
      method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' }, redirect: 'error',
    }, true, false, { filename: file.name });
    return result.import;
  }

  async adminEpubPreview(id: string, chapter: number): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>(`/api/admin/epub-imports/${encodeURIComponent(id)}`,
      { cache: 'no-store', redirect: 'error' }, true, false, { chapter: String(chapter) });
    return result.import;
  }

  async adminUpdateEpubPreview(id: string, input: { cleanup_rules: TxtCleanupRule[]; chapter?: number }): Promise<EpubImportPreview> {
    const result = await this.request<{ import: EpubImportPreview }>(`/api/admin/epub-imports/${encodeURIComponent(id)}/preview`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
    return result.import;
  }

  async adminPublishEpubRevision(id: string, revision: number): Promise<ImportedBook> {
    const result = await this.request<{ book: ImportedBook }>(`/api/admin/epub-imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify({ revision }), redirect: 'error',
    });
    return result.book;
  }

  adminEpubCover(id: string, signal?: AbortSignal): Promise<Blob> {
    return this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}/cover`, { signal, cache: 'no-store', redirect: 'error' },
      true, false, {}, (response) => response.blob());
  }

  adminConfirmEpub(id: string, input: {
    title: string; author: string; language: string; summary?: string;
    age_min?: number | null; category_id?: string | null; use_cover?: boolean;
  }): Promise<{ book: ImportedBook }> {
    return this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}/confirm`, {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    });
  }

  async adminDiscardEpub(id: string): Promise<void> {
    await this.request(`/api/admin/epub-imports/${encodeURIComponent(id)}`, { method: 'DELETE', redirect: 'error' });
  }

  async adminRefreshProviderUsage(kind: 'ai' | 'tts', id: string): Promise<ProviderUsageSnapshot> {
    return (await this.request<{ usage: ProviderUsageSnapshot }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/refresh`, {
      method: 'POST', redirect: 'error',
    })).usage;
  }

  async adminProviderUsageConfig(kind: 'ai' | 'tts', id: string): Promise<ProviderUsageConfig> {
    return (await this.request<{ config: ProviderUsageConfig }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/config`, {
      cache: 'no-store',
    })).config;
  }

  async adminSaveProviderUsageConfig(kind: 'ai' | 'tts', id: string, config: ProviderUsageConfigInput): Promise<ProviderUsageConfig> {
    return (await this.request<{ config: ProviderUsageConfig }>(`/api/admin/usage/${kind}/${encodeURIComponent(id)}/config`, {
      method: 'PUT', redirect: 'error', body: JSON.stringify(config),
    })).config;
  }

  async adminAiAccounts(): Promise<AiAccount[]> {
    return (await this.request<{ accounts: AiAccount[] }>('/api/admin/ai/accounts')).accounts;
  }

  async adminAiUsageCalls(filters = new URLSearchParams()): Promise<AiUsageCallsPage> {
    return this.request<AiUsageCallsPage>('/api/admin/ai/usage/calls', { cache: 'no-store' }, true, false,
      Object.fromEntries(filters));
  }

  async adminAiUsageCall(id: string): Promise<AiUsageCall> {
    return (await this.request<{ call: AiUsageCall }>(`/api/admin/ai/usage/calls/${encodeURIComponent(id)}`, {
      cache: 'no-store',
    })).call;
  }

  async adminCreateAiAccount(input: AiAccountConfigInput & { id: string }): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>('/api/admin/ai/accounts', {
      method: 'POST', body: JSON.stringify(input), redirect: 'error',
    })).config;
  }

  async adminAiAccountConfig(id: string): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/config`)).config;
  }

  async adminSaveAiAccountConfig(id: string, input: AiAccountConfigInput): Promise<AiAccountConfig> {
    return (await this.request<{ config: AiAccountConfig }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/config`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    })).config;
  }

  async adminUpdateAiAccount(id: string, input: { enabled: boolean }): Promise<AiAccount> {
    return (await this.request<{ account: AiAccount }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(input),
    })).account;
  }

  async adminTestAiAccount(id: string): Promise<AiProbe> {
    return (await this.request<{ result: AiProbe }>(`/api/admin/ai/accounts/${encodeURIComponent(id)}/test`, { method: 'POST' })).result;
  }

  async adminAiCatalog(signal?: AbortSignal): Promise<AiCatalogAccount[]> {
    return (await this.request<{ accounts: AiCatalogAccount[] }>('/api/admin/ai/catalog', {
      signal, cache: 'no-store', redirect: 'error',
    })).accounts;
  }

  adminAiSettings(): Promise<AiSettings> {
    return this.request<AiSettings>('/api/admin/ai/settings', { cache: 'no-store' });
  }

  adminSaveAiSettings({ models }: { models: AiModelInput[] }): Promise<AiSettings> {
    return this.request<AiSettings>('/api/admin/ai/settings', {
      method: 'PUT',
      body: JSON.stringify({ models: models.map(({ account_id, model_id, enabled }) => ({ account_id, model_id, enabled })) }),
    });
  }

  async adminAiJobs(bookId?: string, signal?: AbortSignal): Promise<AiJob[]> {
    return (await this.request<{ jobs: AiJob[] }>('/api/admin/ai/jobs', { cache: 'no-store', signal }, true, false, { book_id: bookId })).jobs;
  }

  async adminStartAiJob(body: Extract<operations['postAdminAiJobs']['requestBody']['content']['application/json'], { target: unknown }>): Promise<AiJob> {
    if (!body.target?.analysis_base?.trim()) throw new ApiError(409, '正文已更新，请刷新。', 'book_changed');
    if (!body.target.ranges?.length || body.target.ranges.some(({ start, end }) =>
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start)) {
      throw new ApiError(400, '请重新选择章节范围。', 'bad_request');
    }
    return (await this.request<{ job: AiJob }>('/api/admin/ai/jobs', {
      method: 'POST', body: JSON.stringify(body), redirect: 'error',
    })).job;
  }

  adminAiJobStatus(id: string, signal?: AbortSignal): Promise<{
    job: AiJob; completedSequence: number; latestRevisionId: string | null;
    publishedRevisionId: string | null; resultVersion: string;
  }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false, { view: 'status' });
  }

  adminAiJobPage(id: string, page: number, character?: string, signal?: AbortSignal): Promise<
    Pick<Awaited<ReturnType<PrivateBookshelfApi['adminAiJobReview']>>, 'chapters' | 'revision' | 'publishedRevision' | 'resultVersion'> & {
      page: number; pageSize: number; dialogueCount: number;
      characters: Pick<AiCharacter, 'id' | 'name'>[];
      character: AiCharacter | null;
      dialogue: AiResult['dialogue'];
    }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false,
      { view: 'page', page: String(page), character });
  }

  adminAiJobReview(id: string, signal?: AbortSignal): Promise<{
    result: AiResult; chapters: { chapterId: string; ordinal: number; title?: string }[]; resultVersion: string;
    revision: AiRevisionEntry | null; publishedRevision: AiRevisionEntry | null;
  }> {
    return this.request(`/api/admin/ai/jobs/${encodeURIComponent(id)}`, { cache: 'no-store', signal }, true, false, { view: 'review' });
  }

  async adminAiJobAction(id: string, action: AiJobAction | Extract<operations['postAdminAiJobsByJobIdAction']['requestBody']['content']['application/json'], { resultId: number }>): Promise<AiJob> {
    const body = typeof action === 'string' ? { action } : action;
    return (await this.request<{ job: AiJob }>(`/api/admin/ai/jobs/${encodeURIComponent(id)}/action`, {
      method: 'POST', body: JSON.stringify(body), redirect: 'error',
    })).job;
  }

  async adminSaveAiResult(id: string, input: Record<string, unknown>): Promise<AiRevision> {
    return (await this.request<{ revision: AiRevision }>(`/api/admin/ai/jobs/${encodeURIComponent(id)}/result`, {
      method: 'PUT', body: JSON.stringify(input),
    })).revision;
  }

  readingPlanAdmin<T>(bookId: string, tail: string, init: RequestInit = {}, query?: Record<string, string>): Promise<T> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/reading-plan${tail}`, init, true, false, query);
  }

  readingPlanAudition(bookId: string, body: Record<string, unknown>, signal?: AbortSignal) {
    return this.tts.readingPlanAudition(bookId, body, signal);
  }

  adminBookCastPreviewSample(bookId: string, characterId: string | null, signal?: AbortSignal): Promise<{
    text: string; source: 'dialogue' | 'narration' | 'fallback';
  }> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/preview`, { signal }, true, false,
      { character_id: characterId ?? undefined });
  }

  adminTtsPreview(voiceId: string, signal?: AbortSignal): Promise<AdminPreviewAudio> {
    return this.tts.preview('/api/admin/tts/preview', { voice_id: voiceId }, signal);
  }

  adminPreviewBookCast(bookId: string, input: { voice_id: string; character_id?: string; text?: string }, signal?: AbortSignal): Promise<AdminPreviewAudio> {
    return this.tts.preview(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/preview`, input, signal);
  }

  adminBookCast(bookId: string, signal?: AbortSignal): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, { cache: 'no-store', signal });
  }

  adminSaveBookCastBinding(bookId: string, input: BookCastBindingInput): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/binding`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
  }

  adminSaveBookCastFallback(bookId: string, input: Pick<BookCastBindingInput, 'content_version' | 'analysis_revision_id' | 'expected_revision_id'>
    & Pick<BookCastDraftInput, 'fallback'>): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast/fallback`, {
      method: 'PUT', body: JSON.stringify(input), redirect: 'error',
    });
  }

  adminSaveBookCast(bookId: string, input: BookCastDraftInput, publish = false): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, {
      method: 'PUT', body: JSON.stringify({ ...input, publish }),
    });
  }

  adminPublishBookCast(bookId: string, draftId: string): Promise<BookCastAdmin> {
    return this.request(`/api/admin/tts/books/${encodeURIComponent(bookId)}/cast`, {
      method: 'POST', body: JSON.stringify({ draft_id: draftId }),
    });
  }

}

const delegatedMethodNames = Object.keys(Object.assign(
  createReaderApi({ host: { baseUrl: '' }, request: (() => { throw new Error('unreachable'); }) as Request }),
  createAdminTasksApi((() => { throw new Error('unreachable'); }) as Request),
  createAdminVoicesApi((() => { throw new Error('unreachable'); }) as Request),
  createAdminLibraryApi((() => { throw new Error('unreachable'); }) as Request),
));

for (const name of delegatedMethodNames) {
  Object.defineProperty(PrivateBookshelfApi.prototype, name, {
    configurable: true,
    writable: true,
    value(this: PrivateBookshelfApi, ...args: unknown[]) {
      const modules = (this as unknown as { [privateApiModules]?: PrivateApiModules })[privateApiModules];
      if (!modules) throw new Error('PrivateBookshelfApi is not initialized');
      const method = modules[name as keyof PrivateApiModules] as (...args: never[]) => unknown;
      return method(...(args as never[]));
    },
  });
}
