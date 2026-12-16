import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LuChevronRight,
  LuLoaderCircle,
  LuMic,
  LuPlay,
  LuRefreshCw,
  LuSave,
  LuSearch,
  LuSparkles,
  LuUserRound,
} from 'react-icons/lu';
import {
  ApiError,
  type AdminBook,
  type BookCastAdmin,
  type BookCastDraftInput,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, matchesSearch, useAdminPage } from './AdminUi';
import { CastAuditionDialog, CastDialog, CastVoicePicker, CastVoiceStyles } from './AdminCastVoice';
import {
  assignmentValue,
  availabilityLabel,
  baseRevision,
  castConflict,
  castError,
  castRecentVoices,
  castSuggestion,
  characterTraits,
  displayRevision,
  expectedRevisionId,
  formOf,
  hasStaleOnlyBase,
  isCastEnabled,
  knownCharacters,
  NARRATION_KEY,
  readCastRecents,
  reconcileCastRow,
  rememberCastRecents,
  saveCastBinding,
  saveCastFallback,
  shortId,
  staleLabel,
  timeLabel,
  type CastForm,
  type CastSuggestion,
  type CastVoice,
} from './AdminCastSupport';

type Character = BookCastAdmin['characters'][number];
type ConfirmKind = 'publish' | 'reload';
type AuditionState = {
  characterId: string | null;
  name: string;
  voice: CastVoice;
  returnFocus: HTMLElement | null;
};

const FALLBACK_KEY = '__fallback__';
const REBASE_KEY = '__rebase__';
const SYNC_KEY = '__sync__';

function rowKey(characterId: string | null) {
  return characterId ?? NARRATION_KEY;
}

function roleName(characters: Character[], characterId: string | null) {
  if (characterId === null) return '旁白';
  return characters.find(({ id }) => id === characterId)?.name ?? '角色';
}

function draftInput(data: BookCastAdmin, form: CastForm): BookCastDraftInput | undefined {
  if (!data.analysis_revision_id) return undefined;
  return {
    content_version: data.content_version,
    analysis_revision_id: data.analysis_revision_id,
    narration_voice_id: form.narration,
    assignments: data.characters.map(({ id }) => ({
      character_id: id,
      voice_id: form.assignments[id] || null,
    })),
    fallback: form.fallback,
  };
}

function GuidancePanel({ data, book }: { data: BookCastAdmin; book: AdminBook }) {
  const missingAnalysis = !data.analysis_revision_id;
  return (
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>角色配音表</h2>
      {!missingAnalysis ? (
        <>
          <AdminEmpty>当前没有可用于本书的配音候选。</AdminEmpty>
          <p className='pbs-admin-caption'>
            请检查供应商账号是否已启用，以及是否有可用的独立音色或音色组。
          </p>
          <a className='pbs-admin-button' href='#speech'>
            TTS 供应商
          </a>
        </>
      ) : (
        <>
          <AdminEmpty>等待首批可用于配音的章节分析。</AdminEmpty>
          <div className='pbs-admin-actions'>
            <a className='pbs-admin-button primary' href={bookHref(book.id, 'characters')}>
              查看分析进度
            </a>
            <a className='pbs-admin-button' href='#analysis-settings'>
              人物分析设置
            </a>
          </div>
        </>
      )}
      {data.characters.length > 0 && (
        <div>
          <h3>已识别的人物（{data.characters.length}）</h3>
          <p>{data.characters.map(({ name }) => name).join('、')}</p>
        </div>
      )}
    </section>
  );
}

export function AdminBookCast({
  api,
  book,
  onRegenerate,
}: {
  api: PrivateBookshelfApi;
  book: AdminBook;
  onRegenerate?: (characterId: string | null) => void;
}) {
  const [data, setData] = useState<BookCastAdmin>();
  const [form, setForm] = useState<CastForm>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [fallbackError, setFallbackError] = useState('');
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState('');
  const [suggested, setSuggested] = useState<CastSuggestion>();
  const [suggestionPending, setSuggestionPending] = useState(false);
  const [recent, setRecent] = useState<string[]>(() => readCastRecents());
  const [providers, setProviders] = useState<Map<string, string> | null>();
  const [audition, setAudition] = useState<AuditionState>();
  const [editor, setEditor] = useState<{
    id: string | null;
    initial: string;
    trigger: HTMLButtonElement;
  }>();
  const [confirm, setConfirm] = useState<ConfirmKind>();
  const [confirmError, setConfirmError] = useState('');
  const [needsCastSync, setNeedsCastSync] = useState(false);
  const suggestionRequest = useRef<AbortController | null>(null);
  const operating = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let active = true;
    let suggestionTimer: number | undefined;
    setLoading(true);
    setError('');
    setNotice('');
    setRowErrors({});
    setFallbackError('');
    setConfirm(undefined);
    setConfirmError('');
    setAudition(undefined);
    setEditor(undefined);
    setSuggested(undefined);
    setSuggestionPending(false);
    setNeedsCastSync(false);

    function requestSuggestion(initial: BookCastAdmin) {
      if (signal.aborted) return;
      setSuggestionPending(true);
      const ask = () => {
        const suggestionController = new AbortController();
        suggestionRequest.current = suggestionController;
        void api
          .adminSuggestBookCast(book.id, suggestionController.signal)
          .then(({ suggested: result, pending }) => {
            if (signal.aborted) return;
            if (
              result &&
              (result.content_version !== initial.content_version ||
                result.analysis_revision_id !== initial.analysis_revision_id)
            )
              return;
            const suggestion = castSuggestion(initial, result);
            if (suggestion) {
              setSuggested(suggestion);
              if (suggestion.narrator) {
                setForm((current) =>
                  current && !displayRevision(initial) && !current.narration
                    ? { ...current, ...suggestion.narrator }
                    : current,
                );
              }
            }
            setSuggestionPending(pending);
            if (pending) suggestionTimer = window.setTimeout(ask, 3000);
          })
          .catch(() => {
            if (!signal.aborted) setSuggestionPending(false);
          });
      };
      ask();
    }

    void api
      .adminBookCast(book.id)
      .then((next) => {
        if (!active) return;
        const revision = displayRevision(next);
        const suggestion = castSuggestion(next, next.suggested);
        const initial = formOf(next, revision);
        setData(next);
        setForm(
          suggestion?.narrator && !revision ? { ...initial, ...suggestion.narrator } : initial,
        );
        setSuggested(suggestion);
        setRecent(readCastRecents());
        const known = knownCharacters(next);
        if (
          next.analysis_revision_id &&
          next.voice_options.length > 0 &&
          (!revision || next.characters.some(({ id }) => !known.has(id)))
        )
          requestSuggestion(next);
      })
      .catch((failure) => {
        if (active) setError(castError(failure, '暂时无法读取本书配音表，请重试。'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      suggestionRequest.current?.abort();
      suggestionRequest.current = null;
      window.clearTimeout(suggestionTimer);
    };
  }, [api, book.id, reload]);

  const voiceOptions = data?.voice_options;
  const needsProviders = !!voiceOptions?.length && voiceOptions.some(({ provider }) => !provider);
  useEffect(() => {
    if (!needsProviders) {
      setProviders(undefined);
      return;
    }
    let active = true;
    setProviders(undefined);
    // Cast options are authoritative. The public catalog only supplies provider names
    // when an older server response omits them.
    void api
      .voices()
      .then((voices) => {
        if (active)
          setProviders(
            new Map(
              voices
                .filter(({ kind }) => kind !== 'group')
                .map(({ id, provider }) => [id, provider]),
            ),
          );
      })
      .catch(() => {
        if (active) setProviders(null);
      });
    return () => {
      active = false;
    };
  }, [api, book.id, needsProviders, reload]);

  const catalog = useMemo(
    () =>
      (voiceOptions ?? []).map((voice) => ({
        ...voice,
        provider: voice.provider ?? providers?.get(voice.id) ?? '',
      })),
    [voiceOptions, providers],
  );
  const voicesById = useMemo(() => new Map(catalog.map((voice) => [voice.id, voice])), [catalog]);
  const providerHint = needsProviders
    ? providers === undefined
      ? '正在读取供应商信息…'
      : providers === null
        ? '暂时无法按供应商搜索，可按名称或语言查询。'
        : ''
    : '';

  const display = data ? displayRevision(data) : undefined;
  const base = data ? baseRevision(data) : undefined;
  const expected = data ? expectedRevisionId(data) : null;
  const enabled = data ? isCastEnabled(data) : false;
  const staleOnly = data ? hasStaleOnlyBase(data) : false;
  const anyBusy = savingKey !== null || publishing;
  const interactionBusy = anyBusy || loading || !!confirm;
  const narratorDirty = !!form && form.narration !== (display?.narration_voice_id ?? '');
  const fallbackDirty = !!form && form.fallback !== (display?.fallback ?? 'sentence');
  const rowDirty = (characterId: string) =>
    !!form && (form.assignments[characterId] ?? '') !== assignmentValue(display, characterId);
  const hasDirtyRows =
    !!form && (narratorDirty || !!data?.characters.some(({ id }) => rowDirty(id)));
  const dirty = hasDirtyRows || fallbackDirty;
  const validForm =
    !!data &&
    !!form &&
    !!form.narration &&
    voicesById.has(form.narration) &&
    data.characters.every(
      ({ id }) => !form.assignments[id] || voicesById.has(form.assignments[id]),
    );
  const missingSelection =
    !!data &&
    !!form &&
    ((!!form.narration && !voicesById.has(form.narration)) ||
      data.characters.some(
        ({ id }) => !!form.assignments[id] && !voicesById.has(form.assignments[id]),
      ));
  const canRebase = staleOnly && validForm && !anyBusy && !loading;
  const canPublishDraft =
    !!data?.draft &&
    data.draft.stale_reason === null &&
    !!data.analysis_revision_id &&
    !dirty &&
    validForm &&
    !anyBusy &&
    !loading &&
    !!form;
  const canSaveFallback = fallbackDirty && !staleOnly && expected !== null && !anyBusy && !loading;

  const analyzedChapters =
    data?.analyzed_chapters ??
    data?.chapter_results
      ?.filter(({ analysis_ready }) => analysis_ready)
      .map(({ chapter_ordinal }) => chapter_ordinal) ??
    [];
  const totalChapters = data?.chapter_results?.length;
  const summary = data
    ? `已分析 ${analyzedChapters.length}${totalChapters === undefined ? '' : ` / ${totalChapters}`} 章 · ${data.characters.length} 位角色`
    : '';
  const shownCharacters = useMemo(() => data?.characters.filter((character) =>
    matchesSearch(search, character.name, ...(character.aliases ?? []), ...(character.personality ?? [])),
  ) ?? [], [data?.characters, search]);
  const { pageRows, pagination } = useAdminPage(shownCharacters, search);
  const outdated = new Set(data?.outdated_voice_roles ?? []);
  const suggestionById = suggested?.assignments ?? new Map<string, string>();
  const suggestionHint =
    !display && suggested?.narrator && form?.narration === suggested.narrator.narration;
  const boundCount =
    data && form ? data.characters.filter(({ id }) => !!form.assignments[id]).length : 0;
  const narrationCount = data && form ? data.characters.length - boundCount : 0;
  const narrationName = voicesById.get(form?.narration ?? '')?.label ?? '未选择';
  const publishLabel = data?.published ? '重新确认发布' : '启用分角色朗读';
  const publishAction = data?.published ? '确认重新发布' : '确认启用';

  function patch(next: Partial<CastForm>) {
    suggestionRequest.current?.abort();
    suggestionRequest.current = null;
    setSuggestionPending(false);
    setForm((current) => (current ? { ...current, ...next } : current));
    setNotice('');
  }

  function selectNarration(value: string) {
    setRowErrors((current) => {
      const next = { ...current };
      delete next[NARRATION_KEY];
      return next;
    });
    patch({ narration: value });
  }

  function selectCharacter(characterId: string, value: string) {
    setRowErrors((current) => {
      const next = { ...current };
      delete next[characterId];
      return next;
    });
    if (!form || (form.assignments[characterId] ?? '') === value) return;
    patch({ assignments: { ...form.assignments, [characterId]: value } });
  }

  function selectFallback(value: BookCastDraftInput['fallback']) {
    setFallbackError('');
    patch({ fallback: value });
  }

  function openAudition(
    characterId: string | null,
    name: string,
    voice: CastVoice | undefined,
    returnFocus: HTMLElement | null,
  ) {
    if (!voice) return;
    setEditor(undefined);
    setAudition({ characterId, name, voice, returnFocus });
  }

  function closeAudition() {
    const target = audition?.returnFocus;
    setAudition(undefined);
    window.setTimeout(() => {
      if (target?.isConnected) target.focus();
    }, 0);
  }

  function requestReload() {
    if (loading || operating.current) return;
    if (dirty) {
      setConfirmError('');
      setConfirm('reload');
      return;
    }
    setReload((value) => value + 1);
  }

  function regenerateHref(characterId: string | null) {
    return `#books/${encodeURIComponent(book.id)}/audio/regenerate/${encodeURIComponent(characterId ?? 'narration')}`;
  }

  function isRevisionConflict(failure: unknown) {
    return (
      castConflict(failure) &&
      !(failure instanceof ApiError && failure.code === 'narrator_required')
    );
  }

  /**
   * A revision conflict leaves the form on an old expected revision. Fetch the
   * latest binding and preserve every local row/fallback edit, so the next
   * explicit save is based on the server's current revision. This never submits.
   */
  async function syncLatestPreservingEdits() {
    if (!data || !form) return null;
    try {
      const next = await api.adminBookCast(book.id);
      const nextDisplay = displayRevision(next);
      const assignments: Record<string, string> = {};
      for (const character of next.characters) {
        const wasEdited =
          data.characters.some(({ id }) => id === character.id) && rowDirty(character.id);
        assignments[character.id] = wasEdited
          ? (form.assignments[character.id] ?? '')
          : assignmentValue(nextDisplay, character.id);
      }
      const merged: CastForm = {
        narration: narratorDirty ? form.narration : (nextDisplay?.narration_voice_id ?? ''),
        fallback: fallbackDirty ? form.fallback : (nextDisplay?.fallback ?? 'sentence'),
        assignments,
      };
      const identityChanged =
        next.content_version !== data.content_version ||
        next.analysis_revision_id !== data.analysis_revision_id;
      setData(next);
      setForm(merged);
      if (identityChanged) setSuggested(undefined);
      return identityChanged
        ? '正文或人物分析已变化，已读取最新配音表并保留你的未保存修改。请核对后重新保存。'
        : '配音表已被其他管理员更新，已读取最新绑定并保留你的未保存修改。请核对后重新保存。';
    } catch {
      return null;
    }
  }

  async function reconcileAfterConflict(failure: unknown) {
    if (!isRevisionConflict(failure)) return null;
    const message = await syncLatestPreservingEdits();
    setNeedsCastSync(!message);
    return message;
  }

  async function retrySync() {
    if (!data || !form || operating.current || loading) return;
    operating.current = true;
    setSavingKey(SYNC_KEY);
    setError('');
    setNotice('');
    try {
      const message = await syncLatestPreservingEdits();
      if (message) {
        setNeedsCastSync(false);
        setRowErrors({});
        setFallbackError('');
        setConfirmError('');
        setNotice(message);
      } else {
        setError('暂时无法读取最新配音表，请稍后重试；你的未保存修改仍保留。');
      }
    } finally {
      operating.current = false;
      setSavingKey(null);
    }
  }

  async function saveRow(characterId: string | null) {
    if (!data?.analysis_revision_id || !form || operating.current || loading || staleOnly) return;
    const key = rowKey(characterId);
    const name = roleName(data.characters, characterId);
    const voiceId =
      characterId === null ? form.narration : (form.assignments[characterId] ?? '') || null;
    if (
      characterId === null
        ? !voiceId || !voicesById.has(voiceId)
        : !!voiceId && !voicesById.has(voiceId)
    )
      return;
    if (
      characterId !== null &&
      (!base?.narration_voice_id || narratorDirty || !narrationAvailable)
    ) {
      setRowErrors((current) => ({ ...current, [key]: '请先保存旁白音色，再保存角色配音。' }));
      return;
    }
    operating.current = true;
    setSavingKey(key);
    suggestionRequest.current?.abort();
    suggestionRequest.current = null;
    setSuggestionPending(false);
    setError('');
    setNotice('');
    setRowErrors((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      const next = await saveCastBinding(api, book.id, {
        content_version: data.content_version,
        analysis_revision_id: data.analysis_revision_id,
        expected_revision_id: expected,
        character_id: characterId,
        voice_id: voiceId,
      });
      setData(next);
      setNeedsCastSync(false);
      setForm((current) =>
        current ? reconcileCastRow(current, next, characterId, voiceId) : current,
      );
      if (editor?.id === characterId) closeEditor(false);
      if (voiceId) setRecent(rememberCastRecents([voiceId]));
      const stillOutdated = (next.outdated_voice_roles ?? []).includes(characterId);
      setNotice(
        `${name}的配音已保存。${
          isCastEnabled(next)
            ? '后续生成使用新音色，已有音频继续播放。'
            : '已保存为草稿，启用分角色朗读后生效。'
        }${stillOutdated ? '仍有旧配置生成的片段，可在该行按需重生成。' : ''}`,
      );
    } catch (failure) {
      const reconciled = await reconcileAfterConflict(failure);
      const message = reconciled ?? castError(failure, '保存配音未完成，请重试。');
      setRowErrors((current) => ({
        ...current,
        [key]: reconciled
          ? message
          : isRevisionConflict(failure)
            ? `${message} 请使用「版本与刷新」重新读取后再重试。`
            : castConflict(failure)
              ? `${message} 本次修改仍保留在当前行。`
              : message,
      }));
    } finally {
      operating.current = false;
      setSavingKey(null);
    }
  }

  async function saveFallback() {
    if (!data?.analysis_revision_id || !form || operating.current || loading || staleOnly) return;
    if (expected === null) {
      setFallbackError('请先保存旁白音色，再设置换声。');
      return;
    }
    operating.current = true;
    setSavingKey(FALLBACK_KEY);
    suggestionRequest.current?.abort();
    suggestionRequest.current = null;
    setSuggestionPending(false);
    setError('');
    setNotice('');
    setFallbackError('');
    try {
      const next = await saveCastFallback(api, book.id, {
        content_version: data.content_version,
        analysis_revision_id: data.analysis_revision_id,
        expected_revision_id: expected,
        fallback: form.fallback,
      });
      setData(next);
      setNeedsCastSync(false);
      setForm((current) =>
        current
          ? { ...current, fallback: displayRevision(next)?.fallback ?? current.fallback }
          : current,
      );
      setNotice(
        `换声设置已保存。${isCastEnabled(next) ? '下次开始播放时生效。' : '启用分角色朗读后生效。'}`,
      );
    } catch (failure) {
      const reconciled = await reconcileAfterConflict(failure);
      setFallbackError(reconciled ?? castError(failure, '换声设置未保存，请重试。'));
    } finally {
      operating.current = false;
      setSavingKey(null);
    }
  }

  async function rebaseDraft() {
    if (!data || !form || operating.current || loading || !validForm) return;
    const input = draftInput(data, form);
    if (!input) return;
    operating.current = true;
    setSavingKey(REBASE_KEY);
    suggestionRequest.current?.abort();
    suggestionRequest.current = null;
    setSuggestionPending(false);
    setError('');
    setNotice('');
    try {
      const next = await api.adminSaveBookCast(book.id, input, false);
      setData(next);
      setNeedsCastSync(false);
      setForm(formOf(next, displayRevision(next)));
      setSuggested(undefined);
      setRecent(rememberCastRecents(castRecentVoices(next)));
      setEditor(undefined);
      setNotice('已按当前正文和人物分析重新保存配音草稿，请确认发布。');
    } catch (failure) {
      const reconciled = await reconcileAfterConflict(failure);
      setError(reconciled ?? castError(failure, '按当前分析重新保存未完成，请重试。'));
    } finally {
      operating.current = false;
      setSavingKey(null);
    }
  }

  async function publishDraft() {
    if (!data?.draft || data.draft.stale_reason !== null || operating.current || loading) return;
    operating.current = true;
    setPublishing(true);
    suggestionRequest.current?.abort();
    suggestionRequest.current = null;
    setSuggestionPending(false);
    setConfirmError('');
    try {
      const next = await api.adminPublishBookCast(book.id, data.draft.id);
      setData(next);
      setNeedsCastSync(false);
      setForm(formOf(next, displayRevision(next)));
      setSuggested(undefined);
      setRecent(rememberCastRecents(castRecentVoices(next)));
      setConfirm(undefined);
      setNotice('分角色朗读已启用。');
    } catch (failure) {
      const reconciled = await reconcileAfterConflict(failure);
      setConfirmError(reconciled ?? castError(failure, '发布配音未完成，请重试。'));
    } finally {
      operating.current = false;
      setPublishing(false);
    }
  }

  const savedNarration = display?.narration_voice_id ?? '';
  const narrationAvailable = !!savedNarration && voicesById.has(savedNarration);

  function closeEditor(cancel: boolean) {
    if (!editor || (cancel && interactionBusy)) return;
    if (cancel) {
      if (editor.id === null) {
        if (form?.narration !== editor.initial) selectNarration(editor.initial);
      } else if (form?.assignments[editor.id] !== editor.initial)
        selectCharacter(editor.id, editor.initial);
    }
    setEditor(undefined);
    window.setTimeout(() => {
      if (editor.trigger.isConnected) editor.trigger.focus({ preventScroll: true });
    }, 0);
  }

  function canSaveRow(characterId: string | null, value: string) {
    if (interactionBusy || staleOnly) return false;
    if (characterId === null) return narratorDirty && voicesById.has(value);
    return (
      rowDirty(characterId) &&
      narrationAvailable &&
      !narratorDirty &&
      (!value || voicesById.has(value))
    );
  }

  function renderEditor() {
    if (!editor || !data || !form) return null;
    const { id } = editor;
    const character = data.characters.find((item) => item.id === id);
    if (id !== null && !character) return null;
    const name = character?.name ?? '旁白';
    const current = id === null ? savedNarration : assignmentValue(display, id);
    const value = id === null ? form.narration : (form.assignments[id] ?? '');
    const suggestedVoice = id === null ? suggested?.narrator?.narration : suggestionById.get(id);
    const details = [
      character && characterTraits(character),
      suggestedVoice &&
        voicesById.has(suggestedVoice) &&
        `建议 · ${voicesById.get(suggestedVoice)?.label}`,
    ]
      .filter(Boolean)
      .join(' · ');
    const hint = staleOnly
      ? '保留修改后，按当前分析重新保存整表并确认发布。'
      : character && (!narrationAvailable || narratorDirty)
        ? '请先保存可用的旁白音色，再保存角色配音。'
        : enabled
          ? '保存只影响后续生成，已有音频可按角色重生成。'
          : '保存为草稿，确认启用后生效。';
    return (
      <CastVoicePicker
        key={rowKey(id)}
        api={api}
        bookId={book.id}
        target={{ characterId: id, name }}
        options={catalog}
        recent={recent}
        current={current}
        value={value}
        narration={
          voicesById.has(form.narration) && (staleOnly || !narratorDirty) ? form.narration : ''
        }
        details={details}
        aliases={character?.aliases}
        hint={[providerHint, hint].filter(Boolean).join(' ')}
        error={rowErrors[rowKey(id)]}
        busy={interactionBusy}
        saving={savingKey === rowKey(id)}
        dirty={current !== value}
        canSave={canSaveRow(id, value)}
        onChange={(next) => (id === null ? selectNarration(next) : selectCharacter(id, next))}
        onClose={() => closeEditor(true)}
        onKeep={() => closeEditor(false)}
        onSave={() => void saveRow(id)}
      />
    );
  }

  function renderRow(character: Character | null) {
    if (!data || !form) return null;
    const characterId = character?.id ?? null;
    const key = rowKey(characterId);
    const name = character?.name ?? '旁白';
    const value = character ? (form.assignments[character.id] ?? '') : form.narration;
    const isDirty = character ? rowDirty(character.id) : narratorDirty;
    const effectiveVoiceId = character ? value || savedNarration : value;
    const voice = voicesById.get(effectiveVoiceId);
    const saving = savingKey === key;
    const rowError = rowErrors[key];
    const suggestionId = character ? suggestionById.get(character.id) : undefined;
    const suggestion = suggestionId ? voicesById.get(suggestionId) : undefined;
    const showOutdated = !isDirty && outdated.has(characterId);
    const canSave = canSaveRow(characterId, value);
    const Icon = character ? LuUserRound : LuMic;
    const voiceLabel = value
      ? (voice?.label ?? '原音色已不可用')
      : character
        ? '使用旁白'
        : '请选择音色';
    const saveHint = staleOnly
      ? '请先按当前分析重新保存整表'
      : character !== null && narratorDirty
        ? '请先保存旁白音色'
        : undefined;
    return (
      <div
        key={key}
        className='pbs-cast-row'
        role='group'
        aria-label={name}
        data-active={editor?.id === characterId}
      >
        <div className='pbs-cast-subject'>
          <button
            type='button'
            className='pbs-cast-trigger'
            aria-label={`${name}的音色`}
            aria-expanded={editor?.id === characterId}
            disabled={interactionBusy}
            onClick={(event) => {
              if (editor?.id === characterId) closeEditor(false);
              else setEditor({ id: characterId, initial: value, trigger: event.currentTarget });
            }}
          >
            <Icon size={18} aria-hidden='true' />
            <span>
              <span className='pbs-role-name'>
                <strong>{name}</strong>
                {!!character?.aliases?.length && <span>{character.aliases.length} 个别名</span>}
              </span>
              <small>{voiceLabel}{!character && ' · 全书叙述'}</small>
            </span>
            <LuChevronRight size={16} aria-hidden='true' />
          </button>
          {!!value && !voice && <small role='alert'>该音色当前不可用，请重新选择。</small>}
          {suggestion && suggestion.id !== value && (
            <button
              type='button'
              className='pbs-cast-suggestion'
              disabled={interactionBusy}
              aria-label={`为${name}采用建议音色 ${suggestion.label}`}
              onClick={() => character && selectCharacter(character.id, suggestion.id)}
            >
              <LuSparkles size={13} aria-hidden='true' />
              采用建议 · {suggestion.label}
            </button>
          )}
        </div>
        <div className='pbs-cast-actions'>
          <button
            type='button'
            className='pbs-cast-icon'
            aria-label={`试听${name}`}
            title={`试听${name}`}
            disabled={!voice || interactionBusy}
            onClick={(event) => openAudition(characterId, name, voice, event.currentTarget)}
          >
            <LuPlay size={17} aria-hidden='true' />
          </button>
          {(isDirty || saving) && (
            <button
              type='button'
              className='pbs-cast-icon save'
              aria-label={`保存${name}的配音`}
              title={saveHint ?? `保存${name}的配音`}
              disabled={!canSave || saving}
              aria-busy={saving || undefined}
              onClick={() => void saveRow(characterId)}
            >
              {saving ? (
                <LuLoaderCircle className='pbs-cast-spin' size={17} aria-hidden='true' />
              ) : (
                <LuSave size={17} aria-hidden='true' />
              )}
            </button>
          )}
          {showOutdated &&
            (onRegenerate ? (
              <button
                type='button'
                className='pbs-cast-icon'
                aria-label={`重生成${name}的音频`}
                title={`重生成${name}的音频`}
                disabled={interactionBusy}
                onClick={() => onRegenerate(characterId)}
              >
                <LuRefreshCw size={17} aria-hidden='true' />
              </button>
            ) : (
              <a
                className='pbs-cast-icon'
                href={regenerateHref(characterId)}
                aria-label={`重生成${name}的音频`}
                title={`重生成${name}的音频`}
              >
                <LuRefreshCw size={17} aria-hidden='true' />
              </a>
            ))}
        </div>
        {rowError && (
          <p role='alert' className='pbs-cast-row-error'>
            {rowError}
          </p>
        )}
        {saving && (
          <p role='status' className='pbs-cast-row-status'>
            正在保存{name}的配音…
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      {(error || notice || loading || needsCastSync) && (
        <div className='pbs-admin-feedback'>
          {error && (
            <p role='alert' className='pbs-admin-message error'>
              {error}
            </p>
          )}
          {notice && (
            <p role='status' className='pbs-admin-message'>
              {notice}
            </p>
          )}
          {loading && (
            <p role='status' className='pbs-admin-caption'>
              正在读取本书配音表…
            </p>
          )}
          {needsCastSync && (
            <button
              type='button'
              className='pbs-admin-button'
              disabled={loading || anyBusy}
              aria-busy={savingKey === SYNC_KEY || undefined}
              onClick={() => void retrySync()}
            >
              {savingKey === SYNC_KEY ? '正在读取最新绑定…' : '保留修改并重新读取最新绑定'}
            </button>
          )}
          {error && (
            <button
              type='button'
              className='pbs-admin-button'
              disabled={loading || anyBusy}
              onClick={requestReload}
            >
              {dirty ? '放弃修改并重新读取' : '重新读取配音表'}
            </button>
          )}
        </div>
      )}

      {!data ? (
        loading ? (
          <section className='pbs-admin-panel'>
            <p role='status'>正在读取本书配音表…</p>
          </section>
        ) : (
          <section className='pbs-admin-panel pbs-admin-stack'>
            <AdminEmpty>暂时无法读取本书配音表。</AdminEmpty>
            <div className='pbs-admin-actions'>
              <button
                type='button'
                className='pbs-admin-button'
                onClick={() => setReload((value) => value + 1)}
              >
                重新读取
              </button>
            </div>
          </section>
        )
      ) : !data.analysis_revision_id || data.voice_options.length === 0 ? (
        <GuidancePanel data={data} book={book} />
      ) : (
        form && (
          <>
            <CastVoiceStyles />
            <section className='pbs-admin-panel pbs-cast-panel' aria-labelledby='book-cast-heading'>
              <div className='pbs-cast-header'>
                <div>
                  <h2 id='book-cast-heading'>角色配音</h2>
                  <p className='pbs-admin-caption'>
                    {summary}
                    {enabled && !data.ready && ` · ${availabilityLabel(data)}`}
                  </p>
                  {suggestionHint && (
                    <p className='pbs-admin-caption'>已预选建议的旁白音色，可手动修改。</p>
                  )}
                </div>
                <AdminStatus active={enabled}>
                  {enabled ? '分角色已启用' : data.draft ? '草稿待发布' : '尚未启用分角色'}
                </AdminStatus>
              </div>

              {data.published?.stale_reason && (
                <p role='alert' className='pbs-admin-message error'>
                  当前发布版基于{staleLabel(data.published.stale_reason)}
                  ，分角色朗读暂不可用。已保存的绑定仍显示；请核对后重新保存并发布。
                </p>
              )}
              {data.draft?.stale_reason && (
                <p role='alert' className='pbs-admin-message error'>
                  当前草稿基于{staleLabel(data.draft.stale_reason)}
                  ，未生效。请按当前分析重新保存整表后再发布。
                </p>
              )}
              {staleOnly && (
                <div className='pbs-admin-inset pbs-cast-enable'>
                  <div>
                    <strong>配音依据已过期</strong>
                    <p className='pbs-admin-caption'>
                      按当前正文和人物分析重新保存页面上的绑定，再确认发布。
                    </p>
                  </div>
                  <button
                    type='button'
                    className='pbs-admin-button primary'
                    disabled={!canRebase}
                    onClick={() => void rebaseDraft()}
                  >
                    {savingKey === REBASE_KEY ? '正在保存…' : '按当前分析重新保存草稿'}
                  </button>
                </div>
              )}
              {suggestionPending && (
                <p role='status' className='pbs-admin-caption'>
                  正在生成音色建议…
                </p>
              )}
              {!enabled && !staleOnly && (
                <div className='pbs-admin-inset pbs-cast-enable'>
                  <div>
                    <strong>{data.draft ? '草稿待启用' : '尚未启用分角色'}</strong>
                    <p className='pbs-admin-caption'>
                      {data.draft
                        ? dirty
                          ? '请先保存各行改动和换声设置。'
                          : '启用后，读者可选择分角色。'
                        : '可先逐行保存旁白和角色配音。保存旁白后即可保存角色。'}
                    </p>
                  </div>
                  <button
                    type='button'
                    className='pbs-admin-button primary'
                    disabled={!canPublishDraft}
                    onClick={() => {
                      setConfirmError('');
                      setConfirm('publish');
                    }}
                  >
                    {publishLabel}
                  </button>
                </div>
              )}

              {data.characters.length === 0 && (
                <p className='pbs-admin-caption'>
                  已完成的分析暂未识别到人物。可先配置旁白，并在
                  <a href={bookHref(book.id, 'characters')}>人物分析</a>页查看结果。
                </p>
              )}
              {missingSelection && (
                <p role='alert' className='pbs-admin-message error'>
                  部分已选声音当前不可用，请重新选择后再保存。
                </p>
              )}

              <div className='pbs-cast-workspace' data-editing={!!editor}>
                <div className='pbs-cast-roles'>
                  <label className='pbs-cast-search'>
                    <LuSearch size={17} aria-hidden='true' />
                    <input
                      type='search'
                      aria-label='搜索角色'
                      placeholder='搜索角色或别名'
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                  </label>
                  <div className='pbs-cast-list' aria-label='角色配音列表'>
                    <div className='pbs-cast-column-head' aria-hidden='true'>
                      <span>角色与音色</span>
                      <span>操作</span>
                    </div>
                    {renderRow(null)}
                    {pageRows.map((character) => renderRow(character))}
                    {!shownCharacters.length && (
                      <p className='pbs-cast-empty' role='status'>
                        未找到匹配的角色。
                      </p>
                    )}
                  </div>
                  {pagination}

                  <details className='pbs-cast-disclosure'>
                    <summary>
                      换声设置{fallbackDirty && <span className='pbs-cast-dirty'>未保存</span>}
                    </summary>
                    <fieldset disabled={interactionBusy} className='pbs-admin-stack'>
                      <label className='pbs-cast-choice'>
                        <input
                          type='radio'
                          name='book-cast-fallback'
                          value='sentence'
                          checked={form.fallback === 'sentence'}
                          onChange={() => selectFallback('sentence')}
                        />
                        <span>
                          <strong>句间替换</strong>
                          <small>
                            从下一完整句段开始，改用已试听的组内替补；不改变已合成章节的固定音色。
                          </small>
                        </span>
                      </label>
                      <label className='pbs-cast-choice'>
                        <input
                          type='radio'
                          name='book-cast-fallback'
                          value='hold'
                          checked={form.fallback === 'hold'}
                          onChange={() => selectFallback('hold')}
                        />
                        <span>
                          <strong>保持原声</strong>
                          <small>停在当前句，等待原音色恢复；不拼接半句，也不改用替补。</small>
                        </span>
                      </label>
                    </fieldset>
                    <p className='pbs-admin-caption'>
                      未匹配的对白由旁白朗读。只有音色组会在组内切换实际音色，独立音色没有组内替补。
                    </p>
                    {fallbackDirty && (
                      <div className='pbs-admin-actions'>
                        <button
                          type='button'
                          className='pbs-admin-button'
                          disabled={!canSaveFallback}
                          onClick={() => void saveFallback()}
                        >
                          {savingKey === FALLBACK_KEY ? '正在保存…' : '保存换声设置'}
                        </button>
                        {expected === null && (
                          <span className='pbs-admin-caption'>请先保存旁白音色，再设置换声。</span>
                        )}
                      </div>
                    )}
                    {fallbackError && (
                      <p role='alert' className='pbs-admin-message error'>
                        {fallbackError}
                      </p>
                    )}
                  </details>

                  <details className='pbs-cast-disclosure'>
                    <summary>版本与刷新</summary>
                    <p className='pbs-cast-meta'>
                      <span>正文 v{data.content_version}</span>
                      <span>
                        分析修订 <code>{shortId(data.analysis_revision_id)}</code>
                      </span>
                      {data.published ? (
                        <span>
                          当前发布 <code>{shortId(data.published.id)}</code> ·{' '}
                          <time dateTime={data.published.updated_at}>
                            {timeLabel(data.published.updated_at)}
                          </time>
                        </span>
                      ) : (
                        <span>尚无已发布配音表</span>
                      )}
                      {data.draft && (
                        <span>
                          草稿 <code>{shortId(data.draft.id)}</code> ·{' '}
                          <time dateTime={data.draft.updated_at}>
                            {timeLabel(data.draft.updated_at)}
                          </time>
                        </span>
                      )}
                    </p>
                    <p className='pbs-admin-caption'>
                      配音表发布后，已分析的章节可分角色朗读。音色变更仅用于尚未生成的片段。
                    </p>
                    <div className='pbs-admin-actions'>
                      <button
                        type='button'
                        className='pbs-admin-button'
                        disabled={interactionBusy}
                        onClick={requestReload}
                      >
                        {loading ? '正在读取…' : '刷新配音与分析进度'}
                      </button>
                      <a className='pbs-admin-button' href={bookHref(book.id, 'characters')}>
                        人物分析结果
                      </a>
                      <a
                        className='pbs-admin-button'
                        href={`#audio-jobs/${encodeURIComponent(book.id)}`}
                      >
                        音频库存
                      </a>
                    </div>
                  </details>
                </div>
                {renderEditor()}
              </div>
            </section>

            {audition && (
              <CastAuditionDialog
                key={JSON.stringify([book.id, audition.characterId, audition.voice.id])}
                api={api}
                bookId={book.id}
                target={audition}
                onClose={closeAudition}
              />
            )}

            <CastDialog
              open={confirm === 'publish'}
              title={publishLabel}
              description='读者可在播放器选择分角色。'
              onClose={() => {
                if (!publishing) {
                  setConfirm(undefined);
                  setConfirmError('');
                }
              }}
              actions={
                <>
                  <button
                    type='button'
                    className='pbs-cast-button'
                    disabled={publishing}
                    onClick={() => {
                      setConfirm(undefined);
                      setConfirmError('');
                    }}
                  >
                    取消
                  </button>
                  <button
                    type='button'
                    className='pbs-cast-button primary'
                    disabled={publishing || !data.draft || data.draft.stale_reason !== null}
                    onClick={() => void publishDraft()}
                  >
                    {publishing ? '正在发布…' : publishAction}
                  </button>
                </>
              }
            >
              <div className='pbs-cast-dialog-copy'>
                <p>
                  当前旁白：{narrationName}；{boundCount} 个角色单独配音，{narrationCount}{' '}
                  个使用旁白。
                </p>
                <p>发布后，已有音频会继续保留，音色变更仅用于尚未生成的片段。</p>
                {confirmError && (
                  <p role='alert' className='pbs-cast-dialog-error'>
                    {confirmError}
                  </p>
                )}
              </div>
            </CastDialog>

            <CastDialog
              open={confirm === 'reload'}
              title='放弃未保存的修改？'
              description='重新读取会丢失当前页面上的音色和换声设置。'
              onClose={() => {
                setConfirm(undefined);
                setConfirmError('');
              }}
              actions={
                <>
                  <button
                    type='button'
                    className='pbs-cast-button'
                    onClick={() => setConfirm(undefined)}
                  >
                    取消
                  </button>
                  <button
                    type='button'
                    className='pbs-cast-button danger'
                    onClick={() => {
                      setConfirm(undefined);
                      setReload((value) => value + 1);
                    }}
                  >
                    放弃并重新读取
                  </button>
                </>
              }
            >
              <p className='pbs-cast-dialog-note'>
                已保存的配音不会被删除；未保存的改动需要重新选择。
              </p>
            </CastDialog>
          </>
        )
      )}

      <style jsx>{`
      .pbs-cast-panel { display: grid; gap: 14px; }
      .pbs-cast-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
      .pbs-cast-header p { margin-top: 4px; }
      .pbs-cast-workspace { display: grid; align-items: start; gap: 20px; grid-template-columns: minmax(0, 1fr); }
      .pbs-cast-roles { display: grid; gap: 10px; min-width: 0; }
      @media (min-width: 861px) {
        .pbs-cast-workspace[data-editing=true] { grid-template-columns: minmax(230px, 32%) minmax(0, 1fr); }
        .pbs-cast-workspace .pbs-cast-list { max-height: 62dvh; overflow-y: auto; }
      }
      .pbs-cast-search {
        display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 10px;
        border: 1px solid var(--admin-line); border-radius: 11px; background: var(--admin-soft); color: var(--admin-muted);
      }
      .pbs-cast-search:focus-within { box-shadow: 0 0 0 2px #4b855941; }
      .pbs-cast-search input {
        width: 100%; min-height: 44px; padding: 0; border: 0 !important; outline: 0;
        background: transparent; color: var(--admin-ink); font: inherit; font-size: 16px;
      }
      .pbs-cast-list {
        min-width: 0; overflow: hidden;
        background: var(--admin-paper);
      }
      .pbs-cast-column-head {
        display: grid; grid-template-columns: minmax(0, 1fr) 94px;
        gap: 6px; padding: 5px 6px; color: var(--admin-muted);
        font-size: 12px; font-weight: 650;
      }
      .pbs-cast-list :global(.pbs-cast-row) {
        display: grid; grid-template-columns: minmax(0, 1fr) 94px;
        gap: 6px; align-items: center; padding: 8px 6px; border-bottom: 1px solid var(--admin-line);
      }
      .pbs-cast-list :global(.pbs-cast-row:last-child) { border-bottom: 0; }
      .pbs-cast-list :global(.pbs-cast-subject) { display: grid; gap: 2px; min-width: 0; }
      .pbs-cast-list :global(.pbs-cast-subject small) { display: block; color: var(--admin-muted); font-size: 12px; overflow-wrap: anywhere; }
      .pbs-cast-list :global(.pbs-cast-row[data-active=true]) { background: var(--admin-soft); box-shadow: inset 0 0 0 1.5px var(--admin-green); border-radius: 12px; }
      .pbs-cast-list :global(.pbs-cast-trigger) { display: flex; align-items: center; gap: 8px; min-height: 54px; width: 100%; min-width: 0; text-align: start; padding: 3px; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
      .pbs-cast-list :global(.pbs-cast-trigger > svg) { flex: none; }
      .pbs-cast-list :global(.pbs-cast-trigger > span) { flex: 1; min-width: 0; }
      .pbs-cast-list :global(.pbs-role-name) { display: flex; align-items: center; gap: 6px; }
      .pbs-cast-list :global(.pbs-role-name strong) { overflow-wrap: anywhere; }
      .pbs-cast-list :global(.pbs-role-name > span) { flex: none; padding: 2px 6px; border-radius: 6px; color: var(--admin-green); background: var(--admin-soft); font-size: 12px; }
      .pbs-cast-list :global(.pbs-cast-trigger:hover) { color: var(--admin-green); }
      .pbs-cast-list :global(.pbs-cast-subject > small) { color: var(--admin-red); }
      .pbs-cast-list :global(.pbs-cast-actions) { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .pbs-cast-list :global(.pbs-cast-icon) {
        display: grid; place-items: center; flex: 0 0 auto; width: 40px; height: 40px; padding: 0;
        border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-paper);
        color: var(--admin-ink); text-decoration: none; cursor: pointer;
      }
      .pbs-cast-list :global(.pbs-cast-icon:hover:not(:disabled)) { background: var(--admin-soft); }
      .pbs-cast-list :global(.pbs-cast-icon.save) { border-color: #106757; background: #106757; color: #fff; }
      .pbs-cast-list :global(.pbs-cast-icon.save:hover:not(:disabled)) { background: #1c3b2e; }
      .pbs-cast-list :global(.pbs-cast-icon:disabled) { opacity: .5; cursor: default; }
      .pbs-cast-list :global(.pbs-cast-suggestion) {
        justify-self: start; display: inline-flex; align-items: center; gap: 4px; padding: 2px 0;
        border: 0; background: transparent; color: var(--admin-green); font: inherit; font-size: 12px;
        font-weight: 650; text-decoration: underline; cursor: pointer;
      }
      .pbs-cast-list :global(.pbs-cast-row-error) {
        grid-column: 1 / -1; margin: 0; padding: 8px 10px; border-radius: 6px;
        background: var(--admin-soft); color: var(--admin-red); font-size: 13px;
      }
      .pbs-cast-list :global(.pbs-cast-row-status) { grid-column: 1 / -1; color: var(--admin-muted); font-size: 12px; }
      .pbs-cast-empty { padding: 20px 12px; text-align: center; color: var(--admin-muted); }
      .pbs-cast-enable { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
      .pbs-cast-enable p { margin-top: 3px; }
      .pbs-cast-disclosure { border: 1px solid var(--admin-line); padding: 6px 10px; border-radius: 10px; }
      .pbs-cast-disclosure > summary { padding: 5px 0; color: var(--admin-green); font-weight: 650; cursor: pointer; }
      .pbs-cast-disclosure[open] > summary { margin-bottom: 8px; }
      .pbs-cast-choice {
        display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px;
        border: 1px solid var(--admin-line); border-radius: 8px;
      }
      .pbs-cast-choice input { margin-top: 3px; accent-color: var(--admin-green); }
      .pbs-cast-choice strong, .pbs-cast-choice small { display: block; }
      .pbs-cast-choice small { color: var(--admin-muted); font-weight: 400; }
      .pbs-cast-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--admin-muted); }
      .pbs-cast-meta code { font-variant-numeric: tabular-nums; }
      .pbs-cast-dirty {
        display: inline-block; margin-left: 8px; padding: 1px 7px; border-radius: 99px;
        background: #fdf3e2; color: #8a5a1f; font-size: 12px;
      }
      .pbs-cast-list :global(.pbs-cast-spin) { animation: pbs-cast-spin 1s linear infinite; }
      @keyframes pbs-cast-spin { to { transform: rotate(360deg); } }
      @media (max-width: 720px) {
        .pbs-cast-column-head { display: none; }
        .pbs-cast-list :global(.pbs-cast-row) { grid-template-columns: minmax(0, 1fr) auto; gap: 8px 6px; padding: 10px 0; }
        .pbs-cast-list :global(.pbs-cast-row-error), .pbs-cast-list :global(.pbs-cast-row-status) { grid-column: 1 / -1; }
        .pbs-cast-list :global(.pbs-cast-icon) { width: 44px; height: 44px; }
        .pbs-cast-list { padding-inline: 3px; }
        .pbs-cast-enable { align-items: flex-start; }
        .pbs-cast-enable .pbs-admin-button { width: 100%; }
      }
      @media (max-width: 420px) {
        .pbs-cast-search { width: 100%; }
        .pbs-cast-search input { width: 100%; }
      }
    `}</style>
    </>
  );
}
