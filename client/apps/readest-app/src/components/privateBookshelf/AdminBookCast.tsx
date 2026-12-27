import { useAdminMobile } from './AdminMobile';
import { AdminMobileRows } from './AdminMobileRows';
import { Button, Disclosure, DisclosureButton, DisclosurePanel, Input, Select } from '@headlessui/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import { AudioLines, ChevronLeft, ChevronRight, MicVocal, Search, Users } from 'lucide-react';
import { ApiError, type AdminBook, type AudioJob, type BookCastAdmin, type BookCastDraftInput, type PrivateBookshelfApi, type TtsTagBindings, type TtsTagTarget } from '@/services/privateBookshelf';
import type { RoleRecordingsResult } from '@/services/privateBookshelf/adminRoleRecordings';
import { AdminEmpty, matchesSearch } from './AdminUi';
import { AdminBookCastStyles } from './AdminBookCastStyles';
import { CastDialog, CastPreviewButton, CastPreviewStatus, CastVoicePicker, CastVoiceStyles, useRolePreview } from './AdminCastVoice';
import { AdminCastRegeneration } from './AdminCastRegeneration';
import { AdminRoleAliases } from './AdminRoleAliases';
import { assignmentValue, baseRevision, castError, castSuggestion, characterTraits, displayRevision,
  expectedRevisionId, formOf, hasStaleOnlyBase, isCastEnabled, readCastRecents, rememberCastRecents } from './AdminCastSupport';

type Character = BookCastAdmin['characters'][number];
type Props = { api: PrivateBookshelfApi; book: AdminBook; chapterOrdinal?: number; chapterCharacters?: string[]; returnTo?: 'info' | 'tasks' | 'stock' | number };
type Role = string | null;
type Flow = { id: Role; fromDetail: boolean; origin: string };
type ListLocation = { query: string; page: number; scroll: number; mobilePosition: { top: number } };
const locations = new WeakMap<PrivateBookshelfApi, Map<string, ListLocation>>();
const pageSize = 30;
type Rows = { roles: (Character | null)[]; render: (role: Character | null) => ReactNode };
type CastPage = { kind: 'list' | 'match' } | { kind: 'detail'; id: Role } | { kind: 'tags' | 'aliases'; id: string };
const words = (text: string) => text.normalize('NFKC').trim().toLowerCase().split(/[\s,，、]+/u).filter(Boolean);
function aliasSummary(role: Character, query = '') {
  const alias = role.aliases.find((name) => matchesSearch(query, name)) ?? role.aliases[0];
  return role.aliases.length > 1 ? `${alias} 等 ${role.aliases.length} 个别名` : alias;
}
function profile(role: Character) {
  return [characterTraits(role).replace(/^([男女])(?= ·|$)/u, '$1声').replace(' · ', ' '), ...role.personality].filter(Boolean).join(' ');
}
function tagTarget(data: BookCastAdmin, id: string): TtsTagTarget {
  return { kind: 'character', id, book_id: data.book_id, analysis_revision_id: data.analysis_revision_id! };
}
function activeTags(snapshot: TtsTagBindings) {
  const ids = new Set(snapshot.effective);
  return snapshot.tags.filter((tag) => ids.has(tag.id));
}
// A binding response includes the shared vocabulary. Only scan other characters for possible tag hits.
function useRoleTags(api: PrivateBookshelfApi, data: BookCastAdmin | undefined, detail: Role | undefined,
  voice: BookCastAdmin['voice_options'][number] | undefined, roles: Character[], query: string) {
  const cache = useMemo(() => ({ names: new Map<string, string[]>(), search: new Map<string, string>(), vocabulary: '' }),
    [api, data?.book_id, data?.analysis_revision_id]);
  const [voiceTags, setVoiceTags] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [, redraw] = useState(0);
  const updateTags = useCallback((id: string, snapshot: TtsTagBindings) => {
    const tags = activeTags(snapshot);
    const describe = (entries: typeof tags) => entries.flatMap((tag) => [tag.name, ...tag.aliases]).join(' ').normalize('NFKC').toLowerCase();
    cache.names.set(id, tags.map((tag) => tag.name));
    cache.search.set(id, describe(tags));
    cache.vocabulary = describe(snapshot.tags);
  }, [cache]);
  const ids = JSON.stringify(roles.map((role) => role.id));
  useEffect(() => {
    setSearching(false); setSearchError(false);
    if (!data?.analysis_revision_id || !api.adminVoiceTags) return;
    const tokens = words(query);
    const missing = (typeof detail === 'string' ? [detail] : tokens.length ? JSON.parse(ids) as string[] : [])
      .filter((id) => !cache.names.has(id));
    if (!missing.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async (id: string) => {
      const snapshot = await api.adminVoiceTags(tagTarget(data, id), signal);
      signal.throwIfAborted(); updateTags(id, snapshot);
    };
    const search = async () => {
      try {
        if (detail !== undefined || !cache.names.size) await load(missing.shift()!);
        if (tokens.some((term) => cache.vocabulary.includes(term))) {
          let next = 0;
          const worker = async () => { while (next < missing.length && !signal.aborted) await load(missing[next++]!); };
          await Promise.all([worker(), worker(), worker()]);
        }
      } catch {
        if (!signal.aborted && tokens.length) setSearchError(true);
      } finally {
        if (!signal.aborted) { setSearching(false); redraw((n) => n + 1); }
      }
    };
    if (tokens.length) setSearching(true);
    const timer = setTimeout(() => void search(), tokens.length ? 180 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, data, detail, cache, ids, query, updateTags]);
  useEffect(() => {
    setVoiceTags('');
    if (detail === undefined || !voice || !api.adminVoiceTags) return;
    const controller = new AbortController();
    void api.adminVoiceTags({ kind: voice.kind === 'group' ? 'group' : 'voice', id: voice.id }, controller.signal).then((snapshot) => {
      if (!controller.signal.aborted) setVoiceTags(activeTags(snapshot).map((tag) => tag.name).join(' '));
    }).catch(() => {});
    return () => controller.abort();
  }, [api, detail, voice]);
  return { tagsByRole: cache.names, tagSearch: cache.search, searching, searchError, voiceTags, updateTags };
}

function RoleTags({ api, data, id, onBusyChange, onSaved }: {
  api: PrivateBookshelfApi; data: BookCastAdmin; id: string; onBusyChange: (busy: boolean) => void;
  onSaved: (snapshot: TtsTagBindings) => Promise<void>;
}) {
  const [snapshot, setSnapshot] = useState<TtsTagBindings>();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const writing = useRef(false);
  const { book_id, analysis_revision_id } = data;
  const target = useMemo<TtsTagTarget>(() => ({ kind: 'character', id, book_id, analysis_revision_id: analysis_revision_id! }), [book_id, analysis_revision_id, id]);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api.adminVoiceTags(target, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setSnapshot(result); setText(activeTags(result).map((tag) => tag.name).join(' '));
      }
    }).catch(() => { if (!controller.signal.aborted) setError('人物标签暂时无法读取。'); });
    return () => controller.abort();
  }, [api, target, attempt]);
  const tags = snapshot?.tags ?? [];
  const byName = new Map(tags.flatMap((tag) => [tag.name, ...tag.aliases].map((name) => [name.normalize('NFKC').toLowerCase(), tag] as const)));
  const tokens = [...new Set(words(text))];
  const selected = new Set(tokens.map((word) => byName.get(word)?.id));
  const unknown = tokens.filter((word) => !byName.has(word));
  const single = (category: string) => category === '性别' || category === '年龄';
  const conflict = ['性别', '年龄'].find((category) => tags.filter((tag) => tag.category === category && selected.has(tag.id)).length > 1);
  async function save() {
    if (!snapshot || writing.current || conflict) return;
    writing.current = true; setBusy(true); onBusyChange(true); setError('');
    try {
      const ids = new Set(tokens.flatMap((word) => byName.get(word)?.id ?? []));
      for (const word of unknown) ids.add((await api.adminCreateVoiceTag(word)).id);
      const inherited = new Set(snapshot.inherited);
      const updated = await api.adminSaveVoiceTagBindings({ target, revision: snapshot.revision,
        added: [...ids].filter((value) => !inherited.has(value) || snapshot.added.includes(value)),
        removed: [...new Set([...snapshot.inherited, ...snapshot.removed])].filter((value) => !ids.has(value)) });
      await onSaved(updated);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) { setSnapshot(undefined); setError('标签已变化，请重新加载后核对。'); }
      else setError(castError(failure, '未确认标签保存结果，请重新加载后核对。'));
    } finally { writing.current = false; setBusy(false); onBusyChange(false); }
  }
  return <>
    {error && <p role='alert'>{error}<Button onClick={() => setAttempt((value) => value + 1)}>重新加载</Button></p>}
    {!snapshot && !error && <p role='status'>正在读取人物标签…</p>}
    {snapshot && <>
      <div className='pbs-role-box pbs-admin-stack'>
        <label className='pbs-admin-field'>人物标签<Input value={text} disabled={busy} onChange={(event) => setText(event.target.value)} /></label>
        <small>点击已有标签添加或移除，输入新词用空格分隔。</small>
        <div className='pbs-role-chips'>{tags.map((tag) => <Button key={tag.id} disabled={busy} aria-pressed={selected.has(tag.id)} onClick={() => {
          const next = tokens.filter((word) => {
            const current = byName.get(word);
            return current?.id !== tag.id && (!single(tag.category) || current?.category !== tag.category);
          }).map((word) => byName.get(word)?.name ?? word);
          if (!selected.has(tag.id)) next.push(tag.name);
          setText(next.join(' '));
        }}>{tag.name}</Button>)}</div>
        {conflict && <small role='alert'>{conflict}只能选择一个标签。</small>}
        {!!unknown.length && <small>保存时会创建新标签“{unknown.join('、')}”，服务端可能使用 AI 归类词名。</small>}
      </div>
      <Button className='pbs-admin-button primary' disabled={busy || !!conflict} onClick={() => void save()}>{busy ? '正在保存…' : '保存人物标签'}</Button>
    </>}
  </>;
}

function WindowRole({ index, style, data }: ListChildComponentProps<Rows>) {
  return <div style={style}>{data.render(data.roles[index]!)}</div>;
}

const taskLabels: Record<AudioJob['status'], string> = {
  queued: '等待处理', running: '重录中', paused: '已暂停', waiting: '等待额度或资源',
  ready: '重录完成', failed: '需要处理', canceled: '已取消', superseded: '已停止',
};

function RoleTask({ api, bookId, jobId, name, onReady }: { api: PrivateBookshelfApi; bookId: string; jobId: string; name: string; onReady: () => void }) {
  const [job, setJob] = useState<AudioJob>();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const result = await api.adminAudioJob(jobId);
        if (!active) return;
        setJob(result);
        if (result.status === 'ready') onReady();
        else if (['queued', 'running', 'waiting', 'paused'].includes(result.status)) timer = setTimeout(read, 3000);
      } catch { if (active) timer = setTimeout(read, 5000); }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [api, jobId, onReady]);
  return <a className='pbs-role-task' href={`#audio-jobs/${encodeURIComponent(bookId)}/${encodeURIComponent(jobId)}`}>
    <span>{name} · 录音更新</span><strong>{job ? taskLabels[job.status] : '查看任务'} <ChevronRight size={18} aria-hidden /></strong>
  </a>;
}

export function AdminBookCast(props: Props) {
  return <BookCast key={JSON.stringify([props.book.id, props.chapterOrdinal])} {...props} />;
}

function BookCast({ api, book, chapterOrdinal, chapterCharacters, returnTo }: Props) {
  const chapter = chapterOrdinal !== undefined;
  const bookRoot = `#books/${encodeURIComponent(book.id)}`;
  const chapterCastHref = `${bookRoot}/cast/${chapterOrdinal}`;
  const returnChapter = typeof returnTo === 'number' ? returnTo : undefined;
  const [returnHref, returnLabel] = returnTo === 'info' ? [`${bookRoot}/info`, '返回书籍资料'] :
    returnChapter !== undefined ? [`${bookRoot}/chapters/${returnChapter}/roles`, '返回本章角色'] :
    returnTo === 'tasks' ? ['#tasks', '返回任务'] :
    [`${bookRoot}/chapters`, '返回章节列表'];
  const [data, setData] = useState<BookCastAdmin>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const locationKey = JSON.stringify([book.id, chapterOrdinal]);
  const savedLocation = useRef(locations.get(api)?.get(locationKey) ?? { query: '', page: 0, scroll: 0, mobilePosition: { top: 0 } });
  const [query, setQuery] = useState(savedLocation.current.query);
  const [page, setPage] = useState(savedLocation.current.page);
  const mobile = useAdminMobile();
  const [recent, setRecent] = useState(readCastRecents);
  const [view, setView] = useState<CastPage>(() => {
    const saved = typeof window !== 'undefined' && window.history.state?.pbsCastPage;
    return saved?.locationKey === locationKey ? saved.view : { kind: 'list' };
  });
  const detail = 'id' in view ? view.id : undefined;
  const matching = view.kind === 'match';
  const [matchQuery, setMatchQuery] = useState('');
  const [matchPage, setMatchPage] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const mainScroll = useRef(0);
  const [picker, setPicker] = useState<Flow>();
  const [confirmation, setConfirmation] = useState<Flow & { voiceId?: string }>();
  const [recorded, setRecorded] = useState<{
    data: BookCastAdmin; ids: Map<string, string[]>; labels: Map<string, string>; members: Map<string, Set<string>>;
  } | null>();
  const [merged, setMerged] = useState<Record<string, string>>({});
  const [enabling, setEnabling] = useState(false);
  const setup = matching ? 'match' : enabling ? 'enable' : undefined;
  const [busy, setBusy] = useState(false);
  const [task, setTask] = useState<{ id: string; name: string }>();
  const writing = useRef(false);
  const list = useRef<FixedSizeList<Rows>>(null);
  const listTrigger = useRef<HTMLElement | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const rowTriggers = useRef(new Map<string, HTMLElement>());
  const preview = useRolePreview(api, book.id);
  const stopPreview = preview.stop;

  const read = useCallback(async (signal?: AbortSignal) => {
    const next = await api.adminBookCast(book.id, signal);
    signal?.throwIfAborted();
    setData(next);
    return next;
  }, [api, book.id]);
  const onTaskReady = useCallback(() => { void read().catch(() => setError('录音更新已完成，请刷新配音状态。')); }, [read]);
  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).catch((failure) => {
      if (!controller.signal.aborted) setError(castError(failure, '暂时无法读取人物与配音。'));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [read]);

  async function refresh() {
    setLoading(true); setError('');
    try { await read(); }
    catch (failure) { setError(castError(failure, '暂时无法读取最新人物与配音。')); }
    finally { setLoading(false); }
  }
  const voices = useMemo(() => new Map(data?.voice_options.map((voice) => [voice.id, voice])), [data]);
  useEffect(() => {
    setRecorded(undefined);
    if (chapterOrdinal === undefined || !data?.analysis_revision_id || !api.adminChapterMedia) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.adminChapterMedia.detail(book.id, chapterOrdinal, signal).then(async (media) => {
      signal.throwIfAborted();
      if (media.content_version !== undefined && media.content_version !== data.content_version) throw new Error('Chapter changed');
      const ids = new Map(media.roles.map((role) => [role.character_id, [...new Set(role.actual_voice_ids)]]));
      const labels = new Map([...voices].map(([id, voice]) => [id, voice.label]));
      const members = new Map<string, Set<string>>();
      const bindings = new Map(data.published?.assignments.map((a) => [a.character_id, a.voice_id]));
      const needsGroups = media.roles.some((role) => role.actual_voice_ids.length &&
        voices.get(bindings.get(role.character_id) || data.published?.narration_voice_id || '')?.kind === 'group');
      const needsLabels = media.roles.some((role) => role.actual_voice_ids.some((id) => !labels.has(id)));
      const [groups, catalog] = await Promise.all([
        needsGroups ? api.adminVoiceGroups?.().catch(() => undefined) : undefined,
        needsLabels ? api.adminTtsAccounts?.().catch(() => undefined) : undefined,
      ]);
      for (const group of groups ?? []) members.set(group.id, new Set(group.members.map((item) => item.voice_id)));
      for (const account of catalog?.accounts ?? []) for (const voice of account.voices) labels.set(voice.id, voice.label);
      if (!signal.aborted) setRecorded({ data, ids, labels, members });
    }).catch(() => { if (!signal.aborted) setRecorded(null); });
    return () => controller.abort();
  }, [api, book.id, chapterOrdinal, voices, data]);
  const characters = useMemo(() => new Map(data?.characters.map((role) => [role.id, role])), [data]);
  const revision = data && displayRevision(data);
  const enabled = !!data && isCastEnabled(data);
  const stale = !!data && hasStaleOnlyBase(data);
  const suggestion = useMemo(() => data && castSuggestion(data), [data]);
  const narration = revision?.narration_voice_id ?? '';
  const characterId = (id: string) => {
    let current = id;
    while (merged[current] && merged[current] !== current) current = merged[current]!;
    return current;
  };
  const inChapter = chapter ? [...new Set((chapterCharacters ?? []).map(characterId))].flatMap((id) => {
    const character = characters.get(id); return character ? [character] : [];
  }) : data?.characters ?? [];
  const shortChapter = chapter && inChapter.length <= 6;
  const roleQuery = matching ? matchQuery : shortChapter ? '' : query;
  useEffect(() => {
    let saved = locations.get(api);
    if (!saved) locations.set(api, saved = new Map());
    savedLocation.current = { ...savedLocation.current, query, page };
    saved.set(locationKey, savedLocation.current);
  }, [api, locationKey, query, page]);
  const roleName = (id: Role) => id === null ? '旁白' : characters.get(id)?.name ?? '角色';
  const assignments = useMemo(() => new Map(revision?.assignments.map((a) => [a.character_id, a.voice_id ?? ''])), [revision]);
  const binding = (id: Role) => id === null ? narration : assignments.get(id);
  const effective = (id: Role) => binding(id) || narration;
  const voiceLabel = (id: Role, value = binding(id)) => {
    const voice = voices.get(value || (id !== null ? narration : ''));
    const label = voice ? `${voice.label}${voice.kind === 'group' ? '（音色组）' : ''}` : value ? '音色不可用' : '未选择音色';
    return id !== null && !value ? `${value === undefined ? '待匹配' : '使用旁白'} · ${label}` : label;
  };
  function recording(id: Role) {
    const bookOutdated = !!data?.outdated_voice_roles?.includes(id);
    if (!chapter || id === null) return { outdated: bookOutdated, description: bookOutdated ? '已有录音仍使用其他音色' : '' };
    if (recorded === null) return { description: '本章录音暂时无法读取' };
    if (!recorded || recorded.data !== data) return { description: '正在读取本章录音…' };
    const actual = recorded.ids.get(id) ?? [];
    const voice = voices.get(effective(id));
    const accepted = voice?.kind === 'group' ? recorded.members.get(voice.id) : undefined;
    const comparable = enabled && !!voice && (voice.kind !== 'group' || !!accepted);
    const old = comparable ? actual.filter((value) => value !== effective(id) && !accepted?.has(value)) : [];
    const labels = (ids: string[]) => ids.map((value) => recorded.labels.get(value) ?? '音色不可用').join('、');
    const outdated = old.length > 0;
    const other = bookOutdated && !outdated && comparable;
    return { outdated, old: outdated ? `录音仍用${labels(old)}` : '',
      description: actual.length ? `本章已录音色 ${labels(actual)}` : '本章暂无录音',
      current: other && actual.length > 0 && `本章已用${labels(actual)}`,
      other: other && '其他章节仍使用旧配音' };
  }
  const suggestedValue = (id: Role) => id === null ? suggestion?.narrator?.narration : suggestion?.assignments.get(id);
  const { tagsByRole, tagSearch, voiceTags, searching, searchError, updateTags } = useRoleTags(api, data, detail, voices.get(effective(detail ?? null)),
    inChapter, view.kind === 'list' || matching ? roleQuery : '');
  const terms = words(roleQuery);
  const filtered = (chapter ? inChapter : [null, ...inChapter]).filter((role) => {
    if (!terms.length) return true;
    const id = role?.id ?? null;
    const text = [roleName(id), voiceLabel(id), matching ? voiceLabel(id, suggestedValue(id)) : '',
      ...(role ? [...role.aliases, profile(role), tagSearch.get(role.id)] : ['全书叙述'])].join(' ').normalize('NFKC').toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const pages = Math.ceil(filtered.length / pageSize);
  const currentPage = Math.max(0, Math.min(matching ? matchPage : page, pages - 1));
  const changePage = matching ? setMatchPage : setPage;
  const pageRows = mobile ? filtered : filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  function resetList(next: string, index = 0) {
    stopPreview();
    (matching ? setMatchQuery : setQuery)(next); changePage(index);
    if (!matching) {
      savedLocation.current.scroll = 0;
      savedLocation.current.mobilePosition.top = 0;
    }
    list.current?.scrollTo(0);
  }
  const canChange = (id: Role) => !!data?.analysis_revision_id && voices.size > 0 && (id === null || !!(stale ? narration : baseRevision(data)?.narration_voice_id));
  const phase = (key: string) => preview.active?.id === key ? preview.active.phase : undefined;
  const audition = (id: Role, key: string) => { if (effective(id)) preview.play(key, id, effective(id)); };
  const pendingBack = useRef(0);
  // A successful save may navigate before React commits the final busy=false render.
  const returning = useRef(false);
  function navigate(next: CastPage, trigger?: HTMLElement) {
    stopPreview(); setNotice('');
    if (trigger) {
      listTrigger.current = trigger;
      mainScroll.current = trigger.closest('main')?.scrollTop ?? 0;
    }
    window.history.pushState({ ...window.history.state, pbsCastPage: { locationKey, view: next } }, '');
    setView(next);
  }
  function back(steps = 1) {
    if (window.history.state?.pbsCastPage?.locationKey !== locationKey) return;
    stopPreview();
    // CastDialog owns the extra history entry until its last panel unmounts.
    if (window.history.state?.pbsRoleDialog) pendingBack.current = steps;
    else { returning.current = true; window.history.go(-steps); }
  }
  const routeBack = useRef<(event: PopStateEvent) => void>(() => {});
  useEffect(() => {
    const url = window.location.href;
    const handle = (event: PopStateEvent) => {
      if (window.location.href === url) routeBack.current(event);
    };
    window.addEventListener('popstate', handle);
    return () => window.removeEventListener('popstate', handle);
  }, [locationKey]);
  useEffect(() => {
    routeBack.current = (event: PopStateEvent) => {
      // Next may replace the current entry during popstate. Keep the browser's original target.
      const destination = event.state?.pbsCastPage ?? window.history.state?.pbsCastPage;
      if (destination?.locationKey === locationKey && !window.history.state?.pbsCastPage) {
        window.history.replaceState({ ...window.history.state, pbsCastPage: destination }, '');
      }
      if (pendingBack.current) {
        const steps = pendingBack.current; pendingBack.current = 0;
        returning.current = true;
        window.history.go(-steps); return;
      }
      const saved = destination;
      const intentional = returning.current;
      returning.current = false;
      const next: CastPage = saved?.locationKey === locationKey ? saved.view : { kind: 'list' };
      if (next.kind === view.kind && (!('id' in next) || next.id === detail)) return;
      if (!intentional && (writing.current || busy)) { window.history.forward(); return; }
      stopPreview(); setView(next);
      if (next.kind === 'list') focusList();
    };
  });
  useEffect(() => {
    if (view.kind === 'list') return;
    const main = heading.current?.closest('main');
    if (main) main.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [view]);
  function showPicker(id: Role, fromDetail: boolean, trigger?: HTMLElement) {
    stopPreview();
    if (trigger) listTrigger.current = trigger;
    setPicker({ id, fromDetail, origin: window.location.href });
  }
  function focusList() {
    requestAnimationFrame(() => {
      const trigger = listTrigger.current?.isConnected ? listTrigger.current : detail !== undefined ? rowTriggers.current.get(`list:${detail ?? 'narration'}`) : searchInput.current;
      const main = (trigger ?? searchInput.current)?.closest('main');
      if (main && view.kind !== 'list') main.scrollTop = mainScroll.current;
      (trigger ?? searchInput.current)?.focus({ preventScroll: true });
    });
  }
  function closePicker() { setPicker(undefined); if (!picker?.fromDetail) focusList(); }
  function closeFlow() {
    stopPreview(); setConfirmation(undefined); setPicker(undefined);
  }
  function complete(flow: Flow) {
    closeFlow();
    if (window.location.href !== flow.origin) return;
    if (chapter && flow.fromDetail) back();
    else if (!chapter && returnChapter !== undefined) window.location.hash = returnHref;
    else if (!flow.fromDetail) focusList();
  }
  function showRegeneration(id: Role) {
    stopPreview();
    setConfirmation({ id, fromDetail: true, origin: window.location.href });
  }

  async function saveFuture(flow: Flow & { voiceId?: string }) {
    if (!data?.analysis_revision_id || flow.voiceId === undefined) return;
    const input = { content_version: data.content_version, analysis_revision_id: data.analysis_revision_id,
      expected_revision_id: expectedRevisionId(data), character_id: flow.id, voice_id: flow.voiceId || null };
    try {
      let saved: BookCastAdmin;
      if (stale) {
        const latest = await api.adminBookCast(book.id);
        if (latest.analysis_revision_id !== data.analysis_revision_id || latest.content_version !== data.content_version || displayRevision(latest)?.id !== revision?.id) {
          throw new ApiError(409, 'cast changed', 'cast_changed');
        }
        const form = formOf(data, revision);
        if (flow.id === null) form.narration = flow.voiceId;
        else form.assignments[flow.id] = flow.voiceId;
        saved = await api.adminSaveBookCast(book.id, { content_version: data.content_version,
          analysis_revision_id: data.analysis_revision_id, narration_voice_id: form.narration, fallback: form.fallback,
          assignments: data.characters.flatMap(({ id }) => form.assignments[id] === undefined ? [] : [{ character_id: id, voice_id: form.assignments[id] || null }]),
        }, false);
      } else saved = await api.adminSaveBookCastBinding(book.id, input);
      setData(saved);
    } catch (failure) {
      const latest = await read().catch(() => undefined);
      const saved = latest && displayRevision(latest);
      const actual = flow.id === null ? saved?.narration_voice_id : assignmentValue(saved, flow.id);
      if (actual !== flow.voiceId || failure instanceof ApiError && failure.status === 409) {
        if (!latest) { setError('保存结果暂未确认，请刷新配音后核对。'); closeFlow(); }
        throw failure;
      }
    }
    if (flow.voiceId) setRecent(rememberCastRecents([flow.voiceId]));
    setNotice(`${roleName(flow.id)}的配音已保存。${enabled ? '今后生成使用新配音，已有录音保留。' : '启用分角色朗读后生效。'}`);
    complete(flow);
  }

  function queued(flow: Flow & { voiceId?: string }, result: RoleRecordingsResult) {
    if (flow.voiceId) setRecent(rememberCastRecents([flow.voiceId]));
    setNotice(`${result.binding_saved ? '配音已保存，' : ''}重录任务已提交。更新完成前仍可播放已有录音。`);
    setTask({ id: result.job_id, name: roleName(flow.id) });
    if (result.binding_saved && flow.voiceId !== undefined) setData((current) => {
      if (!current?.published) return current;
      const published = current.published;
      const assignments = flow.id === null ? published.assignments : [
        ...published.assignments.filter(({ character_id }) => character_id !== flow.id),
        { character_id: flow.id, voice_id: flow.voiceId || null },
      ];
      return { ...current, cast_revision_id: result.cast_revision_id, published: { ...published,
        id: result.cast_revision_id, assignments, narration_voice_id: flow.id === null ? flow.voiceId! : published.narration_voice_id } };
    });
    complete(flow);
    void refresh();
  }

  function setupInput(): BookCastDraftInput | undefined {
    if (!data?.analysis_revision_id) return;
    const form = formOf(data, revision);
    const match = setup === 'match' ? suggestion : undefined;
    const voice = form.narration || match?.narrator?.narration;
    if (!voice || !voices.has(voice)) return;
    return { content_version: data.content_version, analysis_revision_id: data.analysis_revision_id,
      narration_voice_id: voice, fallback: match?.narrator?.fallback ?? form.fallback,
      assignments: data.characters.flatMap(({ id }) => {
        const value = form.assignments[id] ?? match?.assignments.get(id);
        return value === undefined ? [] : [{ character_id: id, voice_id: value || null }];
      }) };
  }

  async function applySetup() {
    const input = setupInput();
    if (!data || !input || writing.current) return;
    writing.current = true; setBusy(true); setError('');
    let applied = 0;
    try {
      const latest = await api.adminBookCast(book.id);
      if (latest.content_version !== data.content_version || latest.analysis_revision_id !== data.analysis_revision_id ||
        displayRevision(latest)?.id !== revision?.id) {
        setData(latest); setEnabling(false); setError('配音或分析已变化，请重新核对后确认。'); return;
      }
      let saved = latest;
      if (setup === 'match' && enabled) {
        for (const [characterId, voiceId] of suggestion?.assignments ?? []) {
          saved = await api.adminSaveBookCastBinding(book.id, { content_version: data.content_version,
            analysis_revision_id: input.analysis_revision_id, expected_revision_id: expectedRevisionId(saved), character_id: characterId, voice_id: voiceId });
          applied++;
          setData(saved);
        }
      } else saved = setup === 'enable' && baseRevision(data) && data.draft && !enabled
        ? await api.adminPublishBookCast(book.id, data.draft.id) : await api.adminSaveBookCast(book.id, input, true);
      setData(saved); setEnabling(false); setNotice('分角色朗读已启用，今后生成使用当前配音。');
      await read().catch(() => saved);
      if (matching) back();
    } catch (failure) {
      setEnabling(false);
      await read().catch(() => undefined);
      setError(`${applied ? `已保存 ${applied} 位人物的配音。` : ''}${castError(failure, '配音设置未确认，请重新读取后核对。')}`);
    }
    finally { writing.current = false; setBusy(false); }
  }

  async function saveFallback(value: BookCastDraftInput['fallback']) {
    if (!data?.analysis_revision_id || !expectedRevisionId(data) || writing.current) return;
    writing.current = true; setBusy(true); setError('');
    try {
      setData(await api.adminSaveBookCastFallback(book.id, { content_version: data.content_version,
        analysis_revision_id: data.analysis_revision_id, expected_revision_id: expectedRevisionId(data), fallback: value }));
      setNotice('组内替补设置已保存。'); await read().catch(() => undefined);
    } catch (failure) { setError(castError(failure, '设置保存未确认，请刷新后核对。')); }
    finally { writing.current = false; setBusy(false); }
  }

  function row(role: Character | null) {
    const id = role?.id ?? null;
    const name = roleName(id);
    const key = `list:${id ?? 'narration'}`;
    const traits = role ? tagsByRole.get(role.id)?.join(' ') ?? profile(role) : '全书叙述';
    const subtitle = role ? [aliasSummary(role, roleQuery), traits].filter(Boolean).join(' · ') || '无别名' : traits;
    const status = recording(id);
    if (matching) {
      const change = `${voiceLabel(id)} → ${voiceLabel(id, suggestedValue(id))}`;
      const reasons = data?.match_notes?.find((note) => note.character_id === id)?.reasons.join('、');
      return <div className='pbs-role-row pbs-role-spread' role='group' aria-label={name}>
        <span><strong>{name}</strong><small>{[traits, reasons].filter(Boolean).join(' · ')}</small></span>
        <span className='pbs-role-change-label' title={change}>{change}</span>
      </div>;
    }
    return <div className='pbs-role-row' role='group' aria-label={name}>
      <Button ref={(element) => { if (element) rowTriggers.current.set(key, element); else rowTriggers.current.delete(key); }}
        className='pbs-role-name' aria-label={`${name}详情`} aria-description={[voiceLabel(id), chapter ? status.description : subtitle, status.old].filter(Boolean).join(' · ')} onClick={(event) => navigate({ kind: 'detail', id }, event.currentTarget)}>
        {!chapter && <MicVocal size={18} aria-hidden />}
        <span>
          <strong>{name}{chapter ? <ChevronRight size={15} aria-hidden /> : ` · ${voiceLabel(id)}`}</strong>
          <small>{chapter ? voiceLabel(id) : subtitle}</small>
          {status.current && <small>{status.current}</small>}
          {status.outdated && <small className='pbs-role-old'>{chapter ? status.old : '录音待更新'}</small>}
        </span>
        {!chapter && <ChevronRight size={18} aria-hidden />}
      </Button>
      {chapter && <CastPreviewButton name={name} phase={phase(key)} error={preview.subject === key ? preview.error : undefined}
        disabled={!voices.has(effective(id))} onClick={() => audition(id, key)} />}
      <Button className='pbs-role-switch' aria-label={`为${name}换声`} disabled={!canChange(id) || busy || loading}
        onClick={(event) => showPicker(id, false, event.currentTarget)}>换声</Button>
      {chapter && <CastPreviewStatus phase={phase(key)} progress={preview.active?.id === key ? preview.active.progress : undefined} error={preview.subject === key ? preview.error : undefined} />}
    </div>;
  }
  const currentRole = detail === undefined || detail === null ? undefined : characters.get(detail);
  const detailKey = `detail:${detail ?? 'narration'}`;
  const setupDraft = setup && setupInput();
  const invalidSetup = !setupDraft || setupDraft.assignments.some(({ voice_id }) => voice_id !== null && !voices.has(voice_id));
  const canMatch = !!(suggestion?.narrator || suggestion?.assignments.size);
  const isList = view.kind === 'list';
  const title = matching ? '自动匹配' : detail === undefined ? '人物与配音' : roleName(detail) + (view.kind === 'tags' ? '的人物标签' : '');
  const status = recording(detail ?? null);
  const refreshingOld = confirmation && confirmation.voiceId === undefined && status.outdated;
  const refreshButton = <Button disabled={busy || loading} onClick={() => void refresh()}>{error ? '重新读取' : '刷新'}</Button>;
  const rowHeight = chapter ? 92 : 88;
  return <>
    <CastVoiceStyles />
    <AdminBookCastStyles />
    <section aria-label={chapter && isList ? '本章人物' : title} className={`pbs-admin-stack pbs-role-panel${chapter && isList ? ' pbs-role-chapter' : ' pbs-role-page'}`}>
      {!isList ? <Button className='pbs-role-back' disabled={busy} onClick={() => back()} aria-label={view.kind === 'aliases' || view.kind === 'tags' ? '返回人物详情' : '返回'}>
        <ChevronLeft aria-hidden size={18} />返回
      </Button> : !chapter && <a className='pbs-role-back' href={returnHref}><ChevronLeft aria-hidden size={18} />{returnLabel}</a>}
      {isList && chapter ? <div className='pbs-role-spread'>
        <h2 aria-label='本章角色'>本章人物 <small>{inChapter.length} 人</small></h2>
        <a className='pbs-ch-link' href={chapterCastHref}>全书人物与配音</a>
      </div> : <header className='pbs-role-spread'>
        <div><small>{book.title}</small><h1 tabIndex={-1} ref={heading}>{title}</h1></div>
        {isList && data?.analysis_revision_id && <Button className='pbs-admin-button primary' disabled={busy || loading || !voices.size}
          onClick={(event) => { setMatchQuery(''); setMatchPage(0); navigate({ kind: 'match' }, event.currentTarget); }}>自动匹配</Button>}
        {view.kind === 'detail' && detail !== undefined && <div className='pbs-role-audition'>
          <CastPreviewButton name={roleName(detail)} phase={phase(detailKey)} disabled={!voices.has(effective(detail))} onClick={() => audition(detail, detailKey)} />
          <CastPreviewStatus phase={phase(detailKey)} progress={preview.active?.id === detailKey ? preview.active.progress : undefined} error={preview.subject === detailKey ? preview.error : undefined} />
        </div>}
      </header>}
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
      {(error || (isList && chapter && !shortChapter)) && refreshButton}
      {task && <RoleTask api={api} bookId={book.id} jobId={task.id} name={task.name} onReady={onTaskReady} />}
      {loading && <p role='status'>正在读取人物与配音…</p>}
      {data && (isList || matching) && <>
        {!data.analysis_revision_id || (chapter && chapterCharacters === undefined) ? <AdminEmpty>
          {chapter ? '本章' : '本书'}尚无可用的人物分析。<a href={chapter ? `#books/${encodeURIComponent(book.id)}/chapters/${chapterOrdinal}/analysis` : `#books/${encodeURIComponent(book.id)}/characters`}>查看分析</a>
        </AdminEmpty> : <>
          {stale && <p className='pbs-admin-message error'>正文或人物分析已更新，请核对配音并重新启用分角色朗读。</p>}
          {matching && <p>按角色标签匹配，保留已选配音。确认时应用全书匹配结果，已有录音保留。</p>}
          {!chapter && isList && !enabled && <Button className='pbs-admin-button primary' disabled={!narration || !voices.has(narration) || busy} onClick={() => setEnabling(true)}>启用分角色朗读</Button>}
          {!data.voice_options.length && <p className='pbs-admin-caption'>暂无可用音色。<a href='#speech'>查看合成供应商</a></p>}
          {!shortChapter && <label className='pbs-role-search'><Search aria-hidden size={18} />
            <Input ref={searchInput} type='search' aria-label='搜索角色' placeholder='搜索人物、别名、音色或标签' value={roleQuery}
              onChange={(event) => resetList(event.target.value)} />
            <small>{filtered.length} 项</small></label>}
          {searching && <small role='status'>正在搜索人物标签…</small>}
          {searchError && <small role='alert'>部分人物标签暂时无法读取。</small>}
          <div className={chapter ? 'pbs-role-list' : 'pbs-role-list pbs-role-box'} key={view.kind}>
            {mobile ? <AdminMobileRows position={matching ? undefined : savedLocation.current.mobilePosition} items={pageRows} estimate={rowHeight} keyOf={role => role?.id ?? 'narration'} render={row} />
              : pageRows.length > 6 ? <FixedSizeList<Rows> ref={list} itemCount={pageRows.length} itemSize={rowHeight} height={Math.min(558, pageRows.length * rowHeight)} width='100%' overscanCount={4}
              initialScrollOffset={matching ? 0 : Math.min(savedLocation.current.scroll, pageRows.length * rowHeight - 558)}
              onScroll={({ scrollOffset }) => { if (!matching) savedLocation.current.scroll = scrollOffset; }}
              itemData={{ roles: pageRows, render: row }} itemKey={(index) => pageRows[index]?.id ?? 'narration'}>{WindowRole}</FixedSizeList>
              : pageRows.map((role) => <div key={role?.id ?? 'narration'}>{row(role)}</div>)}
            {!mobile && pages > 1 && <div className='pbs-role-spread'>
              <Button disabled={currentPage === 0} onClick={() => resetList(roleQuery, currentPage - 1)}>上一页</Button>
              <small>第 {currentPage + 1} / {pages} 页 · 共 {filtered.length} 位</small>
              <Button disabled={currentPage + 1 >= pages} onClick={() => resetList(roleQuery, currentPage + 1)}>下一页</Button>
            </div>}
            {!filtered.length && !searching && <AdminEmpty>{roleQuery ? <Button onClick={() => resetList('')}>没有匹配人物，清空筛选</Button> : '本章已分析，暂无人物发言。'}</AdminEmpty>}
          </div>
          {matching ? <>
            {!canMatch && <small>暂无可应用的新匹配。</small>}
            <Button className='pbs-admin-button primary' disabled={busy || !canMatch || invalidSetup} onClick={() => void applySetup()}>{busy ? '正在保存…' : '确认全书配音'}</Button>
            <Button className='pbs-role-center' onClick={() => {
              window.location.hash = 'voice-groups';
              window.history.replaceState({ ...window.history.state, ttsGroups: true }, '');
            }}>查看替补顺序</Button>
          </> : !chapter && <>
            <small>配音适用于全书。点开角色可单独重录。</small>
            <Disclosure><DisclosureButton className='pbs-role-more'>更多操作</DisclosureButton>
              <DisclosurePanel className='pbs-admin-stack'>
                {enabled && <small>分角色已启用</small>}
                {revision && !stale && <label className='pbs-admin-field'>组内替补
                  <Select value={revision.fallback} disabled={busy} onChange={(event) => void saveFallback(event.target.value as BookCastDraftInput['fallback'])}>
                    <option value='sentence'>句间切换组内替补</option><option value='hold'>保持原声</option>
                  </Select>
                </label>}
                {!error && refreshButton}
              </DisclosurePanel>
            </Disclosure>
          </>}
        </>}
      </>}
      {data && detail != null && !currentRole && <AdminEmpty>该人物已合并或不在当前分析中。</AdminEmpty>}
      {view.kind === 'detail' && data && detail !== undefined && (detail === null || currentRole) && <>
        <div className='pbs-role-box'>
          <Button className='pbs-role-action' aria-label='换声试听' disabled={!canChange(detail) || busy || loading} onClick={() => showPicker(detail, true)}>
            <AudioLines size={19} aria-hidden /><span><strong>换声试听</strong>
              <small>{[voiceLabel(detail), voiceTags].filter(Boolean).join(' · ')}</small>
              {chapter && <small>{status.description}</small>}
              {status.other && <small>{status.other}</small>}
            </span><ChevronRight size={18} aria-hidden />
          </Button>
          {currentRole && <>
            <Button className='pbs-role-action' aria-label='人物标签' onClick={() => navigate({ kind: 'tags', id: currentRole.id })}>
              <Users size={19} aria-hidden /><span><strong>人物标签</strong><small>{(tagsByRole.get(currentRole.id)?.join(' ') ?? profile(currentRole)) || '添加标签'}</small></span><ChevronRight size={18} aria-hidden />
            </Button>
            <Button className='pbs-role-action' aria-label='别名与合并' onClick={() => navigate({ kind: 'aliases', id: currentRole.id })}>
              <Users size={19} aria-hidden /><span><strong>别名与合并</strong><small>{aliasSummary(currentRole) || '添加别名'}</small></span><ChevronRight size={18} aria-hidden />
            </Button>
          </>}
          {status.outdated ? <Button className='pbs-role-action' aria-label='更新已有录音' disabled={!enabled || loading}
            onClick={() => showRegeneration(detail)}>
            <MicVocal size={19} aria-hidden /><span><strong>更新已有录音</strong><small className='pbs-role-old'>{status.old || status.description}</small></span><ChevronRight size={18} aria-hidden />
          </Button> : <Disclosure>
            <DisclosureButton className='pbs-role-more'>更多操作</DisclosureButton>
            <DisclosurePanel><Button className='pbs-role-action' disabled={!enabled || loading}
              onClick={() => showRegeneration(detail)}>
              <MicVocal size={19} aria-hidden /><span><strong>用当前配音重录</strong></span><ChevronRight size={18} aria-hidden />
            </Button></DisclosurePanel>
          </Disclosure>}
        </div>
        <Button className='pbs-role-center' onClick={() => back()}>{chapter ? '返回本章角色' : '全部人物与配音'}</Button>
      </>}
      {view.kind === 'aliases' && data && currentRole && <AdminRoleAliases api={api} data={data} character={currentRole} mobile={mobile} voiceLabel={voiceLabel}
        onBusyChange={setBusy} onSaved={async (target) => {
          if (target) setMerged((prev) => ({ ...prev, [currentRole.id]: target }));
          await read().catch(() => setError('人物修改已保存，请刷新人物列表。'));
          setNotice(target ? '角色合并已保存。请核对当前配音与已有录音。' : '别名已保存。');
          back(target ? 2 : 1);
        }} />}
      {view.kind === 'tags' && data && currentRole && <RoleTags api={api} data={data} id={currentRole.id} onBusyChange={setBusy}
        onSaved={async (snapshot) => {
          updateTags(currentRole.id, snapshot);
          await read().catch(() => setError('标签已保存，请刷新配音与匹配建议。'));
          setNotice('人物标签已保存，重新匹配时使用。'); back();
        }} />}
    </section>
    {picker && data && <CastVoicePicker api={api} bookId={book.id} target={{ characterId: picker.id, name: roleName(picker.id) }}
      options={data.voice_options} recent={recent} current={binding(picker.id)} narration={voices.has(narration) ? narration : ''}
      suggested={picker.id === null ? suggestion?.narrator?.narration : suggestion?.assignments.get(picker.id)}
      paused={!!confirmation} onClose={closePicker} onSelect={(value) => setConfirmation({ ...picker, voiceId: value })} />}
    {confirmation && data && <AdminCastRegeneration key={JSON.stringify([confirmation.id, confirmation.voiceId, data.cast_revision_id])}
      api={api} bookId={book.id} name={roleName(confirmation.id)} characterId={confirmation.id} chapterOrdinal={chapterOrdinal ?? returnChapter}
      castRevisionId={enabled ? data.published!.id : null}
      currentLabel={refreshingOld ? `${voiceLabel(confirmation.id)} · ${status.old || status.description}` : voiceLabel(confirmation.id)}
      nextLabel={voiceLabel(confirmation.id, confirmation.voiceId ?? binding(confirmation.id))}
      voiceId={confirmation.voiceId === undefined ? undefined : confirmation.voiceId || null}
      onFuture={confirmation.voiceId !== undefined ? () => saveFuture(confirmation) : undefined}
      onQueued={(result) => queued(confirmation, result)} onConflict={() => { void refresh(); }} onClose={() => setConfirmation(undefined)}
      onBack={picker ? () => setConfirmation(undefined) : undefined} />}
    {enabling && data && <CastDialog open title='启用分角色朗读' onClose={() => { if (!busy) setEnabling(false); }}
      actions={<><Button className='pbs-cast-button' disabled={busy} onClick={() => setEnabling(false)}>取消</Button>
        <Button className='pbs-cast-button primary' disabled={busy || invalidSetup}
          onClick={() => void applySetup()}>{busy ? '正在保存…' : '确认'}</Button></>}>
      {setupDraft ? <div className='pbs-admin pbs-admin-stack'><p>旁白 {voices.get(setupDraft.narration_voice_id)?.label}</p>
        <p>确认后可使用分角色朗读，今后生成使用当前配音。</p></div> : <p>请先选择可用的旁白音色。</p>}
    </CastDialog>}
  </>;
}
