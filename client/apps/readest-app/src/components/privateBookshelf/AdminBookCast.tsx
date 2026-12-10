import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ApiError, type AdminBook, type BookCastAdmin, type BookCastDraftInput, type BookCastRevision,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { isSameLang } from '@/utils/lang';
import { bookHref } from './AdminBooks';
import { AdminCastRegeneration } from './AdminCastRegeneration';
import { ttsProviderLabel } from './AdminTts';
import { AdminEmpty, AdminStatus } from './AdminUi';

type CastForm = {
  narration: string;
  fallback: BookCastDraftInput['fallback'];
  assignments: Record<string, string>;
};

type BindingState = 'none' | 'narration' | 'ready' | 'resend' | 'new' | 'stale';

const castErrorReasons: Readonly<Record<string, string>> = {
  analysis_not_published: '本书暂时没有可用于配音的人物分析，请查看分析进度。',
  analysis_changed: '人物分析修订已变化，请刷新后按当前分析重新绑定。',
  content_changed: '正文版本已变化，请刷新后重新绑定。',
  cast_not_published: '本书尚未发布配音表。',
  voice_unavailable: '所选音色或音色组当前不可用，请检查供应商账号和音色设置。',
  invalid_cast: '配音表内容未通过校验，请核对旁白、人物和换声策略。',
  invalid_voice: '所选声音不能直接发布：独立音色需为可见音色，仅在组内使用的音色请选择所属音色组。',
  invalid_character: '人物分析中的角色已变化，请刷新后重试。',
  draft_changed: '草稿已被更新，请刷新后重新核对再发布。',
  cast_changed: '配音表版本已变化，请刷新后重试。',
  book_not_found: '书籍已不可用。',
};

function castError(failure: unknown, fallback: string) {
  if (failure instanceof ApiError) {
    if (failure.code && Object.hasOwn(castErrorReasons, failure.code)) return castErrorReasons[failure.code]!;
    if (failure.status === 401) return '登录已过期，请重新登录管理员账号。';
    if (failure.status === 403) return '当前账号没有管理权限，请切换到管理员账号。';
    if (failure.status === 404) return '书籍或人物分析已不可用，请刷新后重试。';
    if (failure.status === 409) return '配音表或依据版本已变化，请刷新后重新核对。';
    if (failure.status === 429) return '当前请求受限，请稍后重试。';
    if (failure.status === 400 || failure.status === 422) return '提交内容未通过校验，请检查填写项。';
  }
  return fallback;
}

function timeLabel(value: string) {
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? new Date(stamp).toLocaleString('zh-CN') : '—';
}

function shortId(value: string | null | undefined) {
  if (!value) return '—';
  return value.length > 10 ? value.slice(0, 8) : value;
}

function genderLabel(value: string | null) {
  if (!value) return '';
  if (value === 'male') return '男';
  if (value === 'female') return '女';
  if (value === 'unknown') return '性别未知';
  return value;
}

function traits(character: BookCastAdmin['characters'][number]) {
  return [genderLabel(character.gender), character.age === null || character.age === '' ? '' : `${character.age}`]
    .filter(Boolean).join(' · ');
}

function sourceRevision(data: BookCastAdmin): BookCastRevision | undefined {
  return data.draft ?? data.published;
}

function formOf(data: BookCastAdmin, revision: BookCastDraftInput | undefined): CastForm {
  const assignments: Record<string, string> = {};
  for (const character of data.characters) assignments[character.id] = '';
  for (const { character_id, voice_id } of revision?.assignments ?? []) {
    if (voice_id && Object.hasOwn(assignments, character_id)) assignments[character_id] = voice_id;
  }
  return {
    narration: revision?.narration_voice_id ?? '',
    fallback: revision?.fallback ?? 'sentence',
    assignments,
  };
}

function knownCharacters(data: BookCastAdmin) {
  const bindings = [...(data.published?.assignments ?? []), ...(data.draft?.assignments ?? [])];
  return new Set(bindings.map(({ character_id }) => character_id));
}

function castSuggestion(data: BookCastAdmin, suggestion: BookCastDraftInput | null | undefined) {
  if (!suggestion || suggestion.content_version !== data.content_version ||
    suggestion.analysis_revision_id !== data.analysis_revision_id) return;
  const voices = new Set(data.voice_options.map(({ id }) => id));
  const characters = new Set(data.characters.map(({ id }) => id));
  const known = knownCharacters(data);
  const narrator = !sourceRevision(data) && voices.has(suggestion.narration_voice_id)
    ? { narration: suggestion.narration_voice_id, fallback: suggestion.fallback } : undefined;
  const assignments = new Map<string, string>();
  for (const { character_id, voice_id } of suggestion.assignments) {
    if (voice_id && voices.has(voice_id) && characters.has(character_id) && !known.has(character_id)) {
      assignments.set(character_id, voice_id);
    }
  }
  return narrator || assignments.size ? { narrator, assignments } : undefined;
}

function signature(data: BookCastAdmin, form: CastForm) {
  return JSON.stringify([
    form.narration, form.fallback,
    data.characters.map(({ id }) => [id, form.assignments[id] ?? '']),
  ]);
}

function publishedBinding(data: BookCastAdmin, characterId: string) {
  return data.published?.assignments.find(({ character_id }) => character_id === characterId)?.voice_id ?? '';
}

function narratorState(data: BookCastAdmin, form: CastForm): BindingState {
  if (!form.narration) return 'none';
  if (!data.published) return 'new';
  if (data.published.stale_reason) return 'stale';
  return form.narration === data.published.narration_voice_id ? 'ready' : 'resend';
}

function characterState(data: BookCastAdmin, form: CastForm, characterId: string): BindingState {
  const selected = form.assignments[characterId] ?? '';
  const published = publishedBinding(data, characterId);
  if (!selected && !published) return 'narration';
  if (!data.published) return 'new';
  if (data.published.stale_reason) return 'stale';
  return selected === published ? 'ready' : 'resend';
}

function availabilityLabel(data: BookCastAdmin) {
  if (data.ready) return '分角色朗读可用';
  switch (data.reason) {
    case 'cast_not_published': return '配音表未发布';
    case 'analysis_not_published': return '等待可用的人物分析';
    case 'chapter_analysis_pending': return '等待章节分析';
    case 'content_changed': return '正文已变更';
    case 'analysis_changed': return '分析已变更';
    case 'voice_unavailable': return '音色不可用';
    default: return '暂不可用';
  }
}

function staleLabel(reason: 'content_changed' | 'analysis_changed' | null | undefined) {
  return reason === 'content_changed' ? '旧正文' : '旧人物分析';
}

function BindingStatus({ state }: { state: BindingState }) {
  if (state === 'stale') return <span className='cast-badge neutral'>依据已过期</span>;
  if (state === 'resend') return <span className='cast-badge warn'>绑定已变更</span>;
  if (state === 'new') return <span className='cast-badge'>待发布</span>;
  if (state === 'none') return <span className='cast-badge neutral'>未选择</span>;
  if (state === 'narration') return <span className='cast-badge neutral'>使用旁白</span>;
  return <AdminStatus active>已发布</AdminStatus>;
}

type CastVoice = BookCastAdmin['voice_options'][number];

const quickVoiceLimit = 12;
const voiceSearchPageSize = 12;
const voiceLanguageNames = new Intl.DisplayNames(['zh-CN'], { type: 'language' });

function voiceLanguageName(language: string) {
  try {
    return voiceLanguageNames.of(language.replaceAll('_', '-')) ?? '';
  } catch {
    return '';
  }
}

function voiceKindLabel({ kind }: CastVoice) {
  return kind === 'group' ? '音色组' : '独立音色';
}

function voiceOptionLabel(voice: CastVoice) {
  return `${voice.label} · ${voiceKindLabel(voice)} · ${voice.language}`;
}

function normalizeSearch(text: string) {
  return text.normalize('NFKC').toLowerCase();
}

function castVoiceCatalog(options: CastVoice[], bookLanguage: string, providers?: Map<string, string> | null) {
  const byId = new Map(options.map((voice) => [voice.id, voice]));
  const large = options.length > quickVoiceLimit;
  const preferred = bookLanguage.toLowerCase();
  const languageRank = (voice: CastVoice) => voice.language.toLowerCase() === preferred ? 0
    : isSameLang(voice.language, preferred) ? 1 : 2;
  const ordered = large ? [...options].sort((a, b) => languageRank(a) - languageRank(b)) : options;
  const groups = ordered.filter(({ kind }) => kind === 'group');
  const voices = ordered.filter(({ kind }) => kind !== 'group');
  const quickGroups = large ? groups.slice(0, 4) : groups;
  const quickVoices = large ? voices.slice(0, quickVoiceLimit - quickGroups.length) : voices;
  const search = large ? ordered.map((voice) => {
    const provider = providers?.get(voice.id) ?? '';
    const providerName = ttsProviderLabel(provider);
    return {
      voice, providerName,
      keywords: normalizeSearch([voice.label, voice.language, voiceLanguageName(voice.language), voiceKindLabel(voice),
        provider, providerName].join(' ')),
    };
  }) : [];
  return { byId, large, quickGroups, quickVoices, search };
}

type CastVoiceCatalog = ReturnType<typeof castVoiceCatalog>;

function VoiceSearch({ id, label, value, options, providerHint, onChoose, onClose }: {
  id: string;
  label: string;
  value: string;
  options: CastVoiceCatalog['search'];
  providerHint: string;
  onChoose: (value: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);

  const terms = normalizeSearch(query).trim().split(/\s+/).filter(Boolean);
  const matches = options.filter(({ keywords }) => terms.every((term) => keywords.includes(term)));
  const start = page * voiceSearchPageSize;
  const visible = matches.slice(start, start + voiceSearchPageSize);
  return <div id={id} className='pbs-admin-inset pbs-admin-stack' role='group' aria-label={`${label}搜索结果`}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) onClose();
    }}>
    <input type='search' ref={input} aria-label={`搜索${label}`} placeholder='名称、供应商或语言'
      value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
    {providerHint && <p role='status' className='pbs-admin-caption'>{providerHint}</p>}
    <p role='status' className='pbs-admin-caption'>{matches.length
      ? `第 ${start + 1}–${start + visible.length} 项，共 ${matches.length} 项`
      : '没有符合条件的音色。'}</p>
    {visible.length > 0 && <div className='voice-results'>
      {visible.map(({ voice, providerName }) => <button key={voice.id} type='button' className='pbs-admin-button'
        aria-current={voice.id === value || undefined} onClick={() => onChoose(voice.id)}>
        {voiceOptionLabel(voice)}{providerName && ` · ${providerName}`}{voice.id === value && '（当前）'}
      </button>)}
    </div>}
    {matches.length > voiceSearchPageSize && <div className='pbs-admin-actions'>
      <button type='button' className='pbs-admin-button' disabled={page === 0}
        onClick={() => setPage(page - 1)}>上一页</button>
      <button type='button' className='pbs-admin-button' disabled={start + visible.length >= matches.length}
        onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
    <style jsx>{`
      .voice-results { display: grid; gap: 4px; min-width: 0; }
      .voice-results button { text-align: left; white-space: normal; overflow-wrap: anywhere; }
    `}</style>
  </div>;
}

function VoiceSelect({ label, value, catalog, placeholder, searchOpen, providerHint, onToggleSearch, onChange }: {
  label: string;
  value: string;
  catalog: CastVoiceCatalog;
  placeholder: string;
  searchOpen: boolean;
  providerHint: string;
  onToggleSearch: () => void;
  onChange: (value: string) => void;
}) {
  const searchId = useId();
  const searchButton = useRef<HTMLButtonElement>(null);
  const { byId, large, quickGroups, quickVoices, search } = catalog;
  const current = byId.get(value);
  const missing = !!value && !current;
  const showCurrent = large && current && !(current.kind === 'group' ? quickGroups : quickVoices).includes(current);
  function closeSearch() {
    onToggleSearch();
    searchButton.current?.focus();
  }
  return <>
    <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value=''>{placeholder}</option>
      {missing && <option value={value} disabled>{value}（当前不可用）</option>}
      {showCurrent && <optgroup label='当前选择'>
        <option value={current.id}>{voiceOptionLabel(current)}</option>
      </optgroup>}
      {quickGroups.length > 0 && <optgroup label='音色组'>
        {quickGroups.map((voice) => <option key={voice.id} value={voice.id}>{voiceOptionLabel(voice)}</option>)}
      </optgroup>}
      {quickVoices.length > 0 && <optgroup label={large ? '常用独立音色' : '独立音色'}>
        {quickVoices.map((voice) => <option key={voice.id} value={voice.id}>{voiceOptionLabel(voice)}</option>)}
      </optgroup>}
    </select>
    {large && <button type='button' ref={searchButton} className='pbs-admin-button'
      aria-label={`${label}：${searchOpen ? '关闭音色搜索' : '搜索全部音色'}`}
      aria-expanded={searchOpen} aria-controls={searchOpen ? searchId : undefined} onClick={onToggleSearch}>
      {searchOpen ? '关闭音色搜索' : '搜索全部音色'}
    </button>}
    {large && searchOpen && <VoiceSearch id={searchId} label={label} value={value} options={search}
      providerHint={providerHint} onClose={closeSearch} onChoose={(next) => {
        if (next !== value) onChange(next);
        closeSearch();
      }} />}
  </>;
}

const previewTextLimit = 120;
const previewSampleLabels = { dialogue: '角色台词', narration: '旁白片段', fallback: '通用试听片段' };
const previewStatusLabels = {
  pending: '正在生成试听音频…',
  stopped: '已停止试听。',
  ready: '试听音频已就绪，可播放。',
};

type PreviewResult =
  | { status: 'idle' | 'pending' | 'stopped' }
  | { status: 'ready'; clip: Blob }
  | { status: 'error'; message: string };

function CastPreviewPanel({ id, api, bookId, characterId, name, voice, onClose }: {
  id: string;
  api: PrivateBookshelfApi;
  bookId: string;
  characterId: string | null;
  name: string;
  voice: BookCastAdmin['voice_options'][number];
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [sample, setSample] = useState<keyof typeof previewSampleLabels | 'loading' | 'unavailable'>('loading');
  const [result, setResult] = useState<PreviewResult>({ status: 'idle' });
  const request = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const clip = result.status === 'ready' ? result.clip : null;
  const count = [...text].length;
  const tooLong = count > previewTextLimit;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.adminBookCastPreviewSample(bookId, characterId, signal).then(({ text: sampleText, source }) => {
      if (signal.aborted) return;
      setText(sampleText);
      setSample(source);
    }).catch(() => {
      if (!signal.aborted) setSample('unavailable');
    });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [api, bookId, characterId]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!clip || !audio) return;
    const url = URL.createObjectURL(clip);
    audio.src = url;
    void audio.play().catch(() => undefined);
    return () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(url);
    };
  }, [clip]);

  async function generatePreview() {
    if (request.current || sample === 'loading' || tooLong) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setResult({ status: 'pending' });
    try {
      const next = await api.adminPreviewBookCast(bookId, {
        voice_id: voice.id,
        ...(characterId === null ? {} : { character_id: characterId }),
        ...(text.trim() ? { text } : {}),
      }, signal);
      if (signal.aborted) return;
      if (!next.size) throw new Error('empty preview');
      setResult({ status: 'ready', clip: next });
    } catch (failure) {
      if (!signal.aborted) setResult({ status: 'error', message: castError(failure, '试听未完成，请核对音色和供应商状态后重试。') });
    } finally {
      if (!signal.aborted) request.current = null;
    }
  }

  function stopPreview() {
    request.current?.abort();
    request.current = null;
    setResult({ status: 'stopped' });
  }

  return <section id={id} className='pbs-admin-inset pbs-admin-stack' aria-labelledby={`${id}-heading`}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) onClose();
    }}>
    <h3 id={`${id}-heading`}>试听 {name}</h3>
    <p className='pbs-admin-caption'>音色：{voice.label}</p>
    <label className='pbs-admin-field'>试听文本（可选）
      <textarea rows={3} value={text} disabled={sample === 'loading'} aria-invalid={tooLong || undefined}
        aria-describedby={`${id}-hint`} onChange={(event) => setText(event.target.value)} />
    </label>
    <p id={`${id}-hint`} className='pbs-admin-caption'>留空时使用默认片段。{count} / {previewTextLimit} 个 Unicode 码点。
      {tooLong && `请将文本缩短至 ${previewTextLimit} 个码点以内。`}</p>
    {sample === 'loading' && <p role='status'>正在读取默认试听文本…</p>}
    {sample === 'unavailable' && <p role='status'>暂时无法读取默认试听文本，可以自行输入或留空重试。</p>}
    {sample !== 'loading' && sample !== 'unavailable' && <p className='pbs-admin-caption'>默认文本来源：{previewSampleLabels[sample]}</p>}
    <div className='pbs-admin-actions'>
      <button type='button' className='pbs-admin-button primary'
        disabled={sample === 'loading' || tooLong || result.status === 'pending'}
        onClick={() => void generatePreview()}>生成试听</button>
      {(result.status === 'pending' || result.status === 'ready') && <button type='button' className='pbs-admin-button'
        onClick={stopPreview}>停止试听</button>}
      <button type='button' className='pbs-admin-button' onClick={onClose}>关闭试听</button>
    </div>
    {result.status !== 'idle' && result.status !== 'error' && <p role='status'>{previewStatusLabels[result.status]}</p>}
    {result.status === 'error' && <p role='alert' className='pbs-admin-message error'>{result.message}</p>}
    {result.status === 'ready' && <audio ref={audioRef} controls aria-label={`${name}的试听音频`} style={{ maxWidth: '100%' }}
      onError={() => setResult({ status: 'error', message: '浏览器无法播放此试听音频。' })} />}
  </section>;
}

function GuidancePanel({ data, book }: { data: BookCastAdmin; book: AdminBook }) {
  const missingAnalysis = !data.analysis_revision_id;
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>角色配音表</h2>
    {!missingAnalysis ? <>
      <AdminEmpty>当前没有可用于本书的配音候选。</AdminEmpty>
      <p className='pbs-admin-caption'>请检查供应商账号是否已启用，以及是否有可用的独立音色或音色组。</p>
      <a className='pbs-admin-button' href='#speech'>TTS 供应商</a>
    </> : <>
      <AdminEmpty>等待首批可用于配音的章节分析。</AdminEmpty>
      <div className='pbs-admin-actions'>
        <a className='pbs-admin-button primary' href={bookHref(book.id, 'characters')}>查看分析进度</a>
        <a className='pbs-admin-button' href='#analysis-settings'>人物分析设置</a>
      </div>
    </>}
    {data.characters.length > 0 && <div>
      <h3>已识别的人物（{data.characters.length}）</h3>
      <p>{data.characters.map(({ name }) => name).join('、')}</p>
    </div>}
  </section>;
}

export function AdminBookCast({ api, book }: { api: PrivateBookshelfApi; book: AdminBook }) {
  const [data, setData] = useState<BookCastAdmin | null>(null);
  const [form, setForm] = useState<CastForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<'save' | 'publish' | 'regenerate' | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [reload, setReload] = useState(0);
  const [suggested, setSuggested] = useState<ReturnType<typeof castSuggestion>>();
  const [edited, setEdited] = useState(false);
  const suggestionRequest = useRef<AbortController | null>(null);
  const [previewTarget, setPreviewTarget] = useState<string | null>();
  const previewPanelId = useId();
  const previewTrigger = useRef<HTMLButtonElement | null>(null);
  const [voiceSearchTarget, setVoiceSearchTarget] = useState<string | null>();
  const [voiceProviders, setVoiceProviders] = useState<Map<string, string> | null>();
  const voiceOptions = data?.voice_options;
  const largeVoiceCatalog = (voiceOptions?.length ?? 0) > quickVoiceLimit;
  const catalog = useMemo(() => castVoiceCatalog(voiceOptions ?? [], book.language, voiceProviders),
    [voiceOptions, book.language, voiceProviders]);
  const providerHint = voiceProviders === undefined ? '正在读取供应商信息…'
    : voiceProviders === null ? '暂时无法按供应商搜索，可按名称或语言查询。' : '';

  useEffect(() => {
    if (!largeVoiceCatalog) return;
    let active = true;
    setVoiceProviders(undefined);
    // Cast options determine book eligibility. The public catalog supplies only provider names.
    void api.voices().then((voices) => {
      if (active) setVoiceProviders(new Map(voices.filter(({ kind }) => kind !== 'group').map(({ id, provider }) => [id, provider])));
    }).catch(() => {
      if (active) setVoiceProviders(null);
    });
    return () => { active = false; };
  }, [api, book.id, largeVoiceCatalog, reload]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    suggestionRequest.current = controller;
    let active = true;
    let suggestionTimer: number | undefined;
    setLoading(true);
    setPreviewTarget(undefined);
    setVoiceSearchTarget(undefined);
    setConfirming(false);
    setError('');
    setNotice('');

    function requestSuggestion(initial: BookCastAdmin) {
      if (signal.aborted) return;
      void api.adminSuggestBookCast(book.id, signal).then(({ suggested: result, pending }) => {
        if (signal.aborted) return;
        if (result && (result.content_version !== initial.content_version ||
          result.analysis_revision_id !== initial.analysis_revision_id)) return;
        const suggestion = castSuggestion(initial, result);
        if (suggestion) {
          setSuggested(suggestion);
          const { narrator } = suggestion;
          if (narrator) setForm((current) => current && { ...current, ...narrator });
        }
        if (pending) suggestionTimer = window.setTimeout(() => requestSuggestion(initial), 3000);
      }).catch(() => undefined);
    }

    void api.adminBookCast(book.id).then((next) => {
      if (!active) return;
      const revision = sourceRevision(next);
      const suggestion = castSuggestion(next, next.suggested);
      setData(next);
      setForm({ ...formOf(next, revision), ...suggestion?.narrator });
      setSuggested(suggestion);
      setEdited(false);
      const known = knownCharacters(next);
      if (next.analysis_revision_id && next.voice_options.length > 0 &&
        (!revision || next.characters.some(({ id }) => !known.has(id)))) requestSuggestion(next);
    }).catch((failure) => {
      if (active) setError(castError(failure, '暂时无法读取本书配音表，请重试。'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(suggestionTimer);
    };
  }, [api, book.id, reload]);

  const voicesById = catalog.byId;
  const missingSelection = !!data && !!form && (
    (!!form.narration && !voicesById.has(form.narration)) ||
    data.characters.some(({ id }) => !!form.assignments[id] && !voicesById.has(form.assignments[id]))
  );
  const saved = data ? sourceRevision(data) : undefined;
  const baseline = data ? signature(data, formOf(data, saved)) : '';
  const dirty = !!data && !!form && signature(data, form) !== baseline;
  const staleRevision = !!saved?.stale_reason;
  const valid = !!form && !!form.narration && voicesById.has(form.narration) &&
    !!data && data.characters.every(({ id }) => !form.assignments[id] || voicesById.has(form.assignments[id]));
  const draft = data?.draft;
  const canSubmit = !!data?.analysis_revision_id && valid && !busy && !loading;
  const canSave = canSubmit && (dirty || staleRevision);
  const canPublish = canSave || (canSubmit && !!draft && !draft.stale_reason);

  const narrator = data && form ? narratorState(data, form) : 'none';
  const characterStates = data && form
    ? new Map(data.characters.map(({ id }) => [id, characterState(data, form, id)]))
    : new Map<string, BindingState>();
  const changedCount = form && data
    ? (narrator === 'resend' ? 1 : 0) + [...characterStates.values()].filter((state) => state === 'resend').length
    : 0;
  const fallbackChanged = !!data?.published && !!form && form.fallback !== data.published.fallback;

  function patch(next: Partial<CastForm>) {
    suggestionRequest.current?.abort();
    setEdited(true);
    setForm((current) => current ? { ...current, ...next } : current);
  }

  function selectCharacter(characterId: string, voiceId: string) {
    if (form) patch({ assignments: { ...form.assignments, [characterId]: voiceId } });
  }

  function toggleVoiceSearch(target: string | null) {
    setVoiceSearchTarget((current) => current === target ? undefined : target);
  }

  function closePreview() {
    setPreviewTarget(undefined);
    previewTrigger.current?.focus();
  }

  function previewButton(characterId: string | null, name: string, voiceId: string) {
    const available = voicesById.has(voiceId);
    const open = available && previewTarget === characterId;
    return <button type='button' className='pbs-admin-button' disabled={!available}
      aria-expanded={open} aria-controls={open ? previewPanelId : undefined}
      onClick={(event) => {
        previewTrigger.current = event.currentTarget;
        setPreviewTarget(open ? undefined : characterId);
      }}>试听 {name}</button>;
  }

  function previewRow(characterId: string | null, name: string, voiceId: string) {
    if (previewTarget !== characterId || loading || busy || confirming) return null;
    const voice = voicesById.get(voiceId);
    if (!voice) return null;
    return <tr><td colSpan={4}>
      <CastPreviewPanel key={JSON.stringify([book.id, characterId, voice.id])} id={previewPanelId} api={api}
        bookId={book.id} characterId={characterId} name={name} voice={voice} onClose={closePreview} />
    </td></tr>;
  }

  async function submit(publish: boolean) {
    if (!data?.analysis_revision_id || !form || !(publish ? canPublish : canSave)) return;
    suggestionRequest.current?.abort();
    setPreviewTarget(undefined);
    setPending(publish ? 'publish' : 'save');
    setError('');
    setNotice('');
    try {
      const next = publish && draft && !canSave
        ? await api.adminPublishBookCast(book.id, draft.id)
        : await api.adminSaveBookCast(book.id, {
          content_version: data.content_version,
          analysis_revision_id: data.analysis_revision_id,
          narration_voice_id: form.narration,
          assignments: data.characters.map(({ id }) => ({
            character_id: id, voice_id: form.assignments[id] || null,
          })),
          fallback: form.fallback,
        }, publish);
      setData(next);
      setForm(formOf(next, sourceRevision(next)));
      setSuggested(undefined);
      setEdited(false);
      setNotice(publish ? '配音已确认。已有音频会继续保留，音色变更仅用于尚未生成的片段。'
        : '草稿已保存，确认发布后生效。');
    } catch (failure) {
      setError(castError(failure, publish ? '发布配音修订未完成，请刷新后重试。' : '保存草稿未完成，请刷新后重试。'));
    } finally {
      setConfirming(false);
      setPending(null);
    }
  }

  async function regenerate(scope: Parameters<PrivateBookshelfApi['adminRegenerateBookCast']>[1]) {
    setPreviewTarget(undefined);
    setPending('regenerate');
    try {
      const next = await api.adminRegenerateBookCast(book.id, scope);
      setData(next);
      if (!dirty) setForm(formOf(next, sourceRevision(next)));
      if (next.analysis_revision_id !== data?.analysis_revision_id || next.content_version !== data?.content_version) {
        setSuggested(undefined);
      }
    } finally {
      setPending(null);
    }
  }

  const analyzed = data?.analyzed_chapters;
  const publishHint = !data
    ? ''
    : !data.analysis_revision_id
      ? '等待可用于配音的人物分析。'
      : data.voice_options.length === 0
        ? '请先启用可用于角色配音的音色或音色组。'
        : !valid
          ? '请为旁白和已绑定的人物选择当前可用的声音。'
          : !canPublish && data.published && !data.draft && !busy && !loading
            ? '当前发布版已是最新。'
            : '';

  return <>
    {(error || notice) && <div className='pbs-admin-feedback'>
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
      {error && <button type='button' className='pbs-admin-button' disabled={busy || loading}
        onClick={() => setReload((value) => value + 1)}>
        {edited && dirty ? '放弃当前修改并重新读取' : '重新读取配音表'}
      </button>}
      {loading && <p role='status'>正在读取本书配音表…</p>}
    </div>}

    {data && <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <h2>章节分析进度</h2>
        <button type='button' className='pbs-admin-button' disabled={busy || loading || confirming || (edited && dirty)}
          onClick={() => setReload((value) => value + 1)}>刷新配音与分析进度</button>
      </div>
      {analyzed && (analyzed.length > 0 ? <details>
        <summary>已分析 {analyzed.length} 章 · {data.characters.length} 位人物</summary>
        <p>第 {analyzed.join('、')} 章</p>
      </details> : <p className='pbs-admin-caption'>等待首章分析结果。</p>)}
      <p className='pbs-admin-caption'>配音表发布后，已分析的章节可分角色朗读。新识别的角色默认使用旁白。</p>
    </section>}
    {!data ? (loading
      ? <section className='pbs-admin-panel'><p role='status'>正在读取本书配音表…</p></section>
      : !error && <section className='pbs-admin-panel pbs-admin-stack'>
        <AdminEmpty>暂时无法读取本书配音表。</AdminEmpty>
        <div className='pbs-admin-actions'>
          <button type='button' className='pbs-admin-button' onClick={() => setReload((value) => value + 1)}>重新读取</button>
        </div>
      </section>)
      : !data.analysis_revision_id || data.voice_options.length === 0
        ? <GuidancePanel data={data} book={book} />
        : form && <>
            <div className='pbs-admin-grid detail'>
              <div>
                <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-cast-heading'>
                  <div className='cast-head'>
                    <div>
                      <h2 id='book-cast-heading'>角色配音表</h2>
                      <p className='pbs-admin-caption'>旁白和每位人物可分别绑定音色组或独立音色。人物留空时使用旁白。</p>
                      {suggested?.narrator && !saved && form.narration === suggested.narrator.narration &&
                        <p className='pbs-admin-caption'>已预选建议的旁白音色，可手动修改。</p>}
                    </div>
                    <div className='pbs-admin-actions'>
                      <AdminStatus active={data.ready}>{availabilityLabel(data)}</AdminStatus>
                      {data.draft && <span className='cast-badge neutral'>草稿待发布</span>}
                    </div>
                  </div>

                  <p className='cast-meta'>
                    <span>正文 v{data.content_version}</span>
                    <span>分析修订 <code>{shortId(data.analysis_revision_id)}</code></span>
                    {data.published
                      ? <span>当前发布 <code>{shortId(data.published.id)}</code> · <time dateTime={data.published.updated_at}>{timeLabel(data.published.updated_at)}</time></span>
                      : <span>尚无已发布配音表</span>}
                    {data.draft && <span>草稿 <code>{shortId(data.draft.id)}</code> · <time dateTime={data.draft.updated_at}>{timeLabel(data.draft.updated_at)}</time></span>}
                  </p>

                  {data.published?.stale_reason && <p role='alert' className='pbs-admin-message error'>
                    当前发布版基于{staleLabel(data.published.stale_reason)}。确认发布新版后可恢复分角色朗读。
                  </p>}
                  {data.draft?.stale_reason && <p role='alert' className='pbs-admin-message error'>
                    草稿基于{staleLabel(data.draft.stale_reason)}。保存或确认发布时会采用当前分析。
                  </p>}
                  {data.characters.length === 0 && <p className='pbs-admin-caption'>
                    已完成的分析暂未识别到人物。可先配置旁白，并在<a href={bookHref(book.id, 'characters')}>人物分析</a>页查看结果。
                  </p>}

                  <fieldset disabled={busy || loading || confirming} className='pbs-admin-stack'>
                    <div className='pbs-admin-table-scroll' role='region' aria-label='角色配音绑定，可横向滚动' tabIndex={0}>
                      <table>
                        <thead><tr>
                          <th scope='col'>发声对象</th><th scope='col'>依据</th>
                          <th scope='col'>绑定声音</th><th scope='col'>状态</th>
                        </tr></thead>
                        <tbody>
                          <tr>
                            <td><div className='cast-subject'><strong>旁白</strong><small>叙述文字</small></div></td>
                            <td>全书叙述</td>
                            <td><div className='cast-bind'>
                              <VoiceSelect label='旁白的音色' value={form.narration} catalog={catalog}
                                placeholder='请选择旁白音色' providerHint={providerHint} searchOpen={voiceSearchTarget === null}
                                onToggleSearch={() => toggleVoiceSearch(null)} onChange={(value) => patch({ narration: value })} />
                              {!!form.narration && !voicesById.has(form.narration) &&
                                <small role='alert'>该音色当前不可用，请重新选择。</small>}
                              {previewButton(null, '旁白', form.narration)}
                            </div></td>
                            <td><BindingStatus state={narrator} /></td>
                          </tr>
                          {previewRow(null, '旁白', form.narration)}
                          {data.characters.map((character) => {
                            const value = form.assignments[character.id] ?? '';
                            const voiceId = value || form.narration;
                            const state = characterStates.get(character.id);
                            const suggestion = voicesById.get(suggested?.assignments.get(character.id) ?? '');
                            return <Fragment key={character.id}>
                              <tr>
                                <td><div className='cast-subject'>
                                  <strong>{character.name}</strong>
                                  {character.aliases.length > 0 && <small>别名：{character.aliases.join('、')}</small>}
                                  {traits(character) && <small>{traits(character)}</small>}
                                </div></td>
                                <td>人物分析</td>
                                <td><div className='cast-bind'>
                                  <VoiceSelect label={`${character.name}的音色`} value={value} catalog={catalog}
                                    placeholder='使用旁白' providerHint={providerHint} searchOpen={voiceSearchTarget === character.id}
                                    onToggleSearch={() => toggleVoiceSearch(character.id)}
                                    onChange={(next) => selectCharacter(character.id, next)} />
                                  {!!value && !voicesById.has(value) && <small role='alert'>该音色当前不可用，请重新选择。</small>}
                                  {suggestion && suggestion.id !== value && <button type='button' className='pbs-admin-button'
                                    aria-label={`为${character.name}采用建议音色 ${suggestion.label}`}
                                    onClick={() => selectCharacter(character.id, suggestion.id)}>采用建议音色 · {suggestion.label}</button>}
                                  {previewButton(character.id, character.name, voiceId)}
                                </div></td>
                                <td><BindingStatus state={state ?? 'none'} /></td>
                              </tr>
                              {previewRow(character.id, character.name, voiceId)}
                            </Fragment>;
                          })}
                        </tbody>
                      </table>
                    </div>
                    <p className='pbs-admin-caption'>
                      “使用旁白”表示该人物不单独配音，其发言与未匹配的对白都由旁白朗读。
                      仅组内使用的具体音色不会单独列出，请选择所属音色组；未对读者显示的组仍可用于本书配音。
                    </p>
                  </fieldset>
                </section>

                <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-cast-fallback-heading'>
                  <h2 id='book-cast-fallback-heading'>未匹配对白与换声</h2>
                  <p className='pbs-admin-caption'>未匹配的对白由旁白朗读。只有音色组会在组内切换实际音色，独立音色没有组内替补。</p>
                  <fieldset disabled={busy || loading || confirming} className='pbs-admin-stack'>
                    <legend className='cast-legend'>原音色暂不可用时</legend>
                    <label className='cast-choice'>
                      <input type='radio' name='book-cast-fallback' value='sentence'
                        checked={form.fallback === 'sentence'} onChange={() => patch({ fallback: 'sentence' })} />
                      <span><strong>句间替换</strong>
                        <small>从下一完整句段开始，改用已试听的组内替补；不改变已合成章节的固定音色。</small></span>
                    </label>
                    <label className='cast-choice'>
                      <input type='radio' name='book-cast-fallback' value='hold'
                        checked={form.fallback === 'hold'} onChange={() => patch({ fallback: 'hold' })} />
                      <span><strong>保持原声</strong>
                        <small>停在当前句，等待原音色恢复；不拼接半句，也不改用替补。</small></span>
                    </label>
                  </fieldset>
                </section>
              </div>

              <div>
                <section className='pbs-admin-panel pbs-admin-stack' aria-labelledby='book-cast-publish-heading'>
                  <h2 id='book-cast-publish-heading'>保存与确认</h2>
                  <p className='pbs-admin-caption'>已有音频会继续保留，音色变更仅用于尚未生成的片段。符合预生成条件的章节会自动进入队列。</p>
                  <div className='pbs-admin-actions'>
                    <button type='button' className='pbs-admin-button' disabled={!canSave || confirming}
                      onClick={() => void submit(false)}>{pending === 'save' ? '正在保存…' : '保存草稿'}</button>
                  </div>
                  <p className='pbs-admin-caption' role='status'>
                    {!form.narration
                      ? '请先选择旁白音色。'
                      : dirty
                        ? '当前修改尚未保存。'
                        : staleRevision
                          ? '当前发布依据已过期，可按当前正文与分析重新确认。'
                          : '没有未保存的修改。'}
                  </p>
                  {missingSelection && <p role='alert' className='pbs-admin-message error'>
                    部分已选声音当前不可用，请重新选择后再保存。
                  </p>}

                  <div className='pbs-admin-inset pbs-admin-stack'>
                    <h3>当前版与发布影响</h3>
                    {data.published ? <>
                      <p>当前发布 <code>{shortId(data.published.id)}</code>，
                        <time dateTime={data.published.updated_at}>{timeLabel(data.published.updated_at)}</time>。</p>
                      {changedCount > 0
                        ? <p role='status'>与当前发布版相比，{changedCount} 个发声对象有改动。发布后，同一正文的在播读者可以听完当前章。</p>
                        : <p>当前绑定与发布版一致。</p>}
                      {fallbackChanged && <p>发布后，新换声策略将在下次开始播放时生效。</p>}
                    </> : <p>等待首次确认配音表。</p>}
                  </div>

                  {confirming
                    ? <div className='pbs-admin-inset pbs-admin-stack' role='group' aria-label='确认发布配音修订'>
                      <p>发布当前的旁白、角色音色及换声设置？已有音频会继续保留，新音色仅用于尚未生成的片段。</p>
                      <div className='pbs-admin-actions'>
                        <button type='button' className='pbs-admin-button' disabled={busy}
                          onClick={() => setConfirming(false)}>取消</button>
                        <button type='button' className='pbs-admin-button primary' disabled={!canPublish}
                          onClick={() => void submit(true)}>{pending === 'publish' ? '正在发布…' : '发布配音修订'}</button>
                      </div>
                    </div>
                    : <button type='button' className='pbs-admin-button primary' disabled={!canPublish}
                      onClick={() => {
                        suggestionRequest.current?.abort();
                        setPreviewTarget(undefined);
                        setConfirming(true);
                      }}>确认发布</button>}
                  {publishHint && <p className='pbs-admin-caption'>{publishHint}</p>}

                  <div className='pbs-admin-actions'>
                    <a className='pbs-admin-button' href={bookHref(book.id, 'characters')}>人物分析结果</a>
                    <a className='pbs-admin-button' href={`#audio-jobs/${encodeURIComponent(book.id)}`}>音频预生成</a>
                  </div>
                </section>
                {data.published && !data.published.stale_reason && <AdminCastRegeneration
                  key={JSON.stringify([book.id, data.content_version, reload])} api={api} bookId={book.id}
                  contentVersion={data.content_version} castRevisionId={data.published.id} characters={data.characters}
                  disabled={loading || busy || confirming} regenerate={regenerate} />}
              </div>
            </div>
            <style jsx>{`
              .cast-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 10px; }
              .cast-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0; color: var(--admin-muted); }
              .cast-meta code { font-variant-numeric: tabular-nums; }
              .cast-subject { display: grid; gap: 2px; min-width: 120px; text-align: left; }
              .cast-subject small { display: block; }
              .cast-bind { display: grid; gap: 4px; min-width: 210px; }
              .cast-bind small { color: var(--admin-red); }
              .cast-badge {
                display: inline-block; border-radius: 99px; padding: 3px 9px; white-space: nowrap;
                background: var(--admin-soft); color: var(--admin-green); font-size: 12px; font-weight: 650;
              }
              .cast-badge.warn { background: #fdf3e2; color: #8a5a1f; }
              .cast-badge.neutral { background: #edece5; color: #4d574d; }
              .cast-legend { padding: 0; font-weight: 600; }
              .cast-choice {
                display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px;
                border: 1px solid var(--admin-line); border-radius: 8px;
              }
              .cast-choice input { margin-top: 3px; }
              .cast-choice strong, .cast-choice small { display: block; }
            `}</style>
          </>}
  </>;
}
