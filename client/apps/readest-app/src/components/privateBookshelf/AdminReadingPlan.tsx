import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { VoiceCatalog } from './VoiceCatalog';
import { usePreviewClip } from './AdminTtsUi';
import { ApiError, type BookCastAdmin, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import {
  readingPlanAdmin,
  readingPlanBase,
  type ReadingPlanAnalysisAction,
  type ReadingPlanAnalysisJob,
  type ReadingPlanAnnotation,
  type ReadingPlanDiff,
  type ReadingPlanDiffInput,
  type ReadingPlanPage,
  type ReadingPlanPart,
  type ReadingPlanPronunciation,
} from '@/services/privateBookshelf/readingPlanAdmin';
import { aiError, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { audioJobsHref, AudioFeedback, AudioProgress } from './AdminAudioUi';
import { ReadingPlanAnnotationEditor, ReadingPlanDiffReview } from './AdminReadingPlanReview';
import { AdminEmpty, AdminStatus, AdminTable, ConfirmAction } from './AdminUi';

const statusLabels: Readonly<Record<string, string>> = {
  queued: '排队中', running: '进行中', waiting: '等待资源', waiting_quota: '等待额度', paused: '已暂停',
  ready: '已完成', completed: '已完成', failed: '失败', canceled: '已取消', superseded: '已替换',
  active: '已生效', published: '已发布', legacy: '旧版计划', pending: '待补齐', missing: '待补齐',
  partial: '部分完成', complete: '完整可播',
};
const actionLabels: Record<ReadingPlanAnalysisAction, string> = {
  pause: '暂停', resume: '恢复', cancel: '取消补分析', retry: '重试',
};
const originLabels: Readonly<Record<string, string>> = {
  ai: '分析建议', occurrence: '本处标音', book: '全书词条', dictionary: '词典', manual: '人工标音',
};
const pollAnalysis = ({ status }: ReadingPlanAnalysisJob) =>
  ['queued', 'running', 'waiting', 'waiting_quota'].includes(status);

function PlanAnalysisJob({ client, id, refreshPlan }: {
  client: ReturnType<typeof readingPlanAdmin>;
  id: string;
  refreshPlan: () => Promise<void>;
}) {
  const load = useCallback(() => client.job(id), [client, id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取朗读补分析任务。', pollAnalysis);
  const mutation = useAiMutation();
  const status = data?.status;
  useEffect(() => {
    if (status === 'ready' || status === 'completed') void refreshPlan();
  }, [status, refreshPlan]);
  const disabled = loading || !!error || mutation.busy;
  function act(action: ReadingPlanAnalysisAction) {
    return mutation.run(async () => {
      try { await client.jobAction(id, action); }
      finally { await Promise.all([refresh(), refreshPlan()]); }
    }, '补分析任务已更新。');
  }
  return <section className='pbs-admin-inset pbs-admin-stack' aria-label='朗读补分析任务'>
    <div className='pbs-admin-toolbar'>
      <h3>朗读补分析</h3>
      <button type='button' className='pbs-admin-button' disabled={loading} onClick={() => void refresh()}>刷新补分析</button>
    </div>
    <AudioFeedback loading={loading} error={mutation.error || error} notice={mutation.notice} />
    {data && <>
      <AdminStatus active={data.status === 'running' || data.status === 'ready'}>
        {statusLabels[data.status] ?? data.status}
      </AdminStatus>
      <AudioProgress completed={data.completed} total={data.total} label='章已分析' />
      {data.error && <p>{aiReason(data.error, '补分析任务暂时无法继续。')}</p>}
      <div className='pbs-admin-actions'>
        {data.actions.filter((action) => Object.hasOwn(actionLabels, action)).map((action) => action === 'cancel'
          ? <ConfirmAction key={action} label={actionLabels.cancel} confirm='确认取消补分析' disabled={disabled}
            onConfirm={() => act(action)}>取消后停止调度新的分析章节。</ConfirmAction>
          : <button key={action} type='button' className='pbs-admin-button' disabled={disabled}
            onClick={() => void act(action)}>{actionLabels[action]}</button>)}
      </div>
    </>}
  </section>;
}

function PlanScope({ page, characters, disabled, onAnalyze, onDiff }: {
  page: ReadingPlanPage;
  characters: BookCastAdmin['characters'];
  disabled: boolean;
  onAnalyze: (range: { start: number; end: number }) => Promise<boolean>;
  onDiff: (input: ReadingPlanDiffInput) => Promise<boolean>;
}) {
  const [start, setStart] = useState(String(page.chapter_ordinal));
  const [end, setEnd] = useState(String(page.chapter_ordinal));
  const [purpose, setPurpose] = useState<ReadingPlanDiffInput['purpose']>('migrate');
  const [character, setCharacter] = useState('all');
  const range = { start: Number(start), end: Number(end) };
  const valid = Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 1 && range.start <= range.end && range.end <= page.chapter_count;
  return <fieldset className='pbs-admin-inset pbs-admin-stack' disabled={disabled}>
    <legend>补分析与计划差异</legend>
    <div className='pbs-admin-toolbar'>
      <label className='pbs-admin-field'>起始章
        <input type='number' min={1} max={page.chapter_count} value={start} onChange={(event) => setStart(event.target.value)} />
      </label>
      <label className='pbs-admin-field'>结束章
        <input type='number' min={1} max={page.chapter_count} value={end} onChange={(event) => setEnd(event.target.value)} />
      </label>
      <button type='button' className='pbs-admin-button' disabled={!valid} onClick={() => void onAnalyze(range)}>提交补分析</button>
    </div>
    <div className='pbs-admin-toolbar'>
      <label className='pbs-admin-field'>差异用途
        <select value={purpose} onChange={(event) => setPurpose(event.target.value === 'regenerate' ? 'regenerate' : 'migrate')}>
          <option value='migrate'>迁移朗读计划</option><option value='regenerate'>按计划重新生成</option>
        </select>
      </label>
      <label className='pbs-admin-field'>发声对象
        <select value={character} onChange={(event) => setCharacter(event.target.value)}>
          <option value='all'>全部发声对象</option><option value='narration'>旁白</option>
          {characters.map(({ id, name }) => <option key={id} value={`character:${id}`}>{name}</option>)}
        </select>
      </label>
      <button type='button' className='pbs-admin-button' disabled={!valid} onClick={() => void onDiff({
        ...range, purpose,
        ...(character === 'all' ? {} : { character_id: character === 'narration' ? null : character.slice('character:'.length) }),
      })}>预览差异</button>
    </div>
    {!valid && <small>请填写第 1 至 {page.chapter_count} 章之间的有效范围。</small>}
    <p className='pbs-admin-caption'>补分析可能产生 AI 用量。差异预览免费，应用时另行确认。</p>
  </fieldset>;
}

type Editing = { page: ReadingPlanPage; part: ReadingPlanPart; pronunciation?: ReadingPlanPronunciation };

export function AdminReadingPlan({ api, bookId, cast, initialJobId, onAudioChange }: {
  api: PrivateBookshelfApi;
  bookId: string;
  cast?: BookCastAdmin;
  initialJobId?: string;
  onAudioChange: () => Promise<void>;
}) {
  const client = useMemo(() => readingPlanAdmin(api, bookId), [api, bookId]);
  const [chapter, setChapter] = useState(1);
  const [chapterInput, setChapterInput] = useState('1');
  const [offset, setOffset] = useState(0);
  const [analysisJobId, setAnalysisJobId] = useState(initialJobId);
  const [editing, setEditing] = useState<Editing>();
  const [preview, setPreview] = useState<{ diff: ReadingPlanDiff; requestId: string }>();
  const [voice, setVoice] = useState('');
  const audition = usePreviewClip();
  const stopAudition = audition.stop;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [audioJobId, setAudioJobId] = useState<string>();
  const pageRequest = useRef<AbortController | undefined>(undefined);
  const operating = useRef(false);
  const requestIds = useRef(new Map<string, { key: string; id: string }>());
  const load = useCallback(() => {
    pageRequest.current?.abort();
    const controller = new AbortController();
    pageRequest.current = controller;
    return client.chapter(chapter, offset, controller.signal);
  }, [client, chapter, offset]);
  useEffect(() => {
    stopAudition();
    return () => pageRequest.current?.abort();
  }, [client, stopAudition]);
  const { data, error: loadError, loading, refresh } = useAiRead(load, '暂时无法读取朗读计划。');
  const page = data?.chapter_ordinal === chapter && data.offset === offset ? data : undefined;
  const disabled = busy || loading || !!loadError || !page;
  const characters = cast?.characters ?? [];
  const voiceId = cast?.voice_options.some(({ id }) => id === voice) ? voice : '';

  function requestId(operation: string, input: unknown) {
    const key = JSON.stringify(input);
    const cached = requestIds.current.get(operation);
    if (cached?.key === key) return cached.id;
    const id = crypto.randomUUID();
    requestIds.current.set(operation, { key, id });
    return id;
  }

  async function run(work: () => Promise<string | void>, fallback: string, refreshAfter = true) {
    if (operating.current) return false;
    operating.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setNotice(await work() || '');
      if (refreshAfter) await refresh();
      return true;
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) {
        setEditing(undefined);
        setPreview(undefined);
        stopAudition();
        setError('朗读计划、草稿或任务状态有冲突。请核对刷新后的数据再操作。');
        await refresh();
      } else {
        setError(aiError(failure, fallback));
      }
      return false;
    } finally {
      operating.current = false;
      setBusy(false);
    }
  }

  function move(nextChapter: number, nextOffset: number) {
    setChapter(nextChapter);
    setChapterInput(String(nextChapter));
    setOffset(nextOffset);
    stopAudition();
    setError('');
    setNotice('');
  }

  function save(page: ReadingPlanPage, operation: ReadingPlanAnnotation) {
    return run(async () => {
      const result = await client.annotations(page, [operation]);
      setEditing(undefined);
      stopAudition();
      return `已保存标音草稿，影响 ${result.affected_chapters.length} 章。`;
    }, '标音草稿未保存，请核对原文、拼音及修订。');
  }

  function startAudition(page: ReadingPlanPage, position: number) {
    audition.toggle(String(position), async (signal) => {
      try {
        return await client.audition(page, position, voiceId, signal);
      } catch (failure) {
        if (!signal.aborted && failure instanceof ApiError && failure.status === 409) await refresh();
        throw failure;
      }
    }, {
      requestError: (failure) => aiError(failure, '试听请求未完成。再次发起前请核对用量。'),
    });
    return Promise.resolve(true);
  }

  const wantedChapter = Number(chapterInput);
  const validChapter = Number.isSafeInteger(wantedChapter) && wantedChapter >= 1 && wantedChapter <= (page?.chapter_count ?? 0);
  return <section className='pbs-admin-panel pbs-admin-stack' aria-label='朗读计划' aria-busy={loading || busy}>
    <h2>朗读计划</h2>
    <form className='pbs-admin-toolbar' onSubmit={(event) => {
      event.preventDefault();
      if (!disabled && validChapter) move(wantedChapter, 0);
    }}>
      <label className='pbs-admin-field'>章节（共 {page?.chapter_count ?? '—'} 章）
        <input type='number' min={1} max={page?.chapter_count} value={chapterInput} disabled={disabled}
          onChange={(event) => setChapterInput(event.target.value)} />
      </label>
      <button type='submit' className='pbs-admin-button' disabled={disabled || !validChapter}>查看章节</button>
      <button type='button' className='pbs-admin-button' disabled={busy || loading} onClick={() => {
        stopAudition();
        void refresh();
      }}>刷新朗读计划</button>
    </form>
    <AudioFeedback loading={loading} error={loadError || (!editing && !preview ? error : '')} notice={notice} />
    {audition.error && <p role='alert' className='pbs-admin-message error'>{audition.error}</p>}
    {audioJobId && <a href={`${audioJobsHref(bookId)}/${encodeURIComponent(audioJobId)}`}>查看计划音频任务</a>}
    {analysisJobId && <PlanAnalysisJob key={analysisJobId} client={client} id={analysisJobId} refreshPlan={refresh} />}
    {page && <>
      <div className='pbs-admin-toolbar'>
        <AdminStatus active={!!page.plan_revision_id}>{statusLabels[page.status] ?? page.status}</AdminStatus>
        <span>正文 v{page.content_version} · {page.plan_revision_id ? `计划 ${page.plan_revision_id.slice(0, 8)}` : '未发布计划'}</span>
        {page.manifest_id && <span>清单 {page.manifest_id.slice(0, 8)}</span>}
        {page.draft_id && <span>草稿 {page.draft_id.slice(0, 8)}</span>}
      </div>
      <PlanScope key={chapter} page={page} characters={characters} disabled={disabled}
        onAnalyze={(range) => run(async () => {
          const result = await client.analyze(page, range, requestId('analyze', [readingPlanBase(page), range]));
          requestIds.current.delete('analyze');
          setAnalysisJobId(result.job_id);
          return '已提交朗读补分析。';
        }, '补分析提交未完成，请核对任务状态。')}
        onDiff={(input) => run(async () => {
          const diff = await client.diff(page, input);
          setPreview({ diff, requestId: crypto.randomUUID() });
        }, '暂时无法预览朗读计划差异。', false)} />
      {!!page.parts.length && <Disclosure as='div' className='pbs-admin-stack'>
        <DisclosureButton className='pbs-admin-button' disabled={disabled}>
          试听音色 · {cast?.voice_options.find(item => item.id === voiceId)?.label ?? '当前配音或默认音色'}
        </DisclosureButton>
        <DisclosurePanel>
          {({ close }) => <div style={{ display: 'flex', height: 'clamp(290px, 48dvh, 500px)' }}>
            <VoiceCatalog voices={cast?.voice_options ?? []} mode='plan' current={voiceId} value={voiceId}
              onSelect={id => { stopAudition(); setVoice(id); close(); }}>
              <button type='button' className='pbs-admin-button' onClick={() => {
                stopAudition(); setVoice(''); close();
              }}>当前配音或默认音色</button>
            </VoiceCatalog>
          </div>}
        </DisclosurePanel>
      </Disclosure>}
      {page.parts.length ? <AdminTable headings={['片段与角色', '原文', '标音', '操作']}>
        {page.parts.map((part) => <tr key={`${page.content_hash}:${page.chapter_ordinal}:${page.generation}:${page.draft_id}:${part.position}`}>
          <td>片段 {part.position + 1}<br />{part.source === 'heading' ? '标题' : '正文'} [{part.start}, {part.end})<br />
            {part.character_id === null ? '旁白' : characters.find(({ id }) => id === part.character_id)?.name ?? part.character_id}</td>
          <td className='whitespace-pre-wrap break-words'>{part.text}</td>
          <td>
            {part.pronunciations.map((mark) => <div key={`${mark.start}:${mark.end}`}>
              <button type='button' className='pbs-admin-button' disabled={disabled} onClick={() => {
                setError('');
                setEditing({ page, part, pronunciation: mark });
              }}>{mark.original} · {mark.pinyin.join(' ')}</button>
              <div><small>{originLabels[mark.origin] ?? mark.origin} [{mark.start}, {mark.end})
                {mark.replacement && ` · 替换为「${mark.replacement}」`}</small></div>
            </div>)}
            {part.unresolved_count > 0 && <small>待复核或未落实 {part.unresolved_count} 项</small>}
          </td>
          <td><div className='pbs-admin-actions'>
            <button type='button' className='pbs-admin-button' disabled={disabled} onClick={() => {
              setError('');
              setEditing({ page, part });
            }}>新增标音</button>
            {audition.active?.id === String(part.position) ? (
              audition.active.phase === 'ready' ? (
                <Button type='button' className='pbs-admin-button' onClick={audition.retry}>播放试听</Button>
              ) : (
                <Button type='button' className='pbs-admin-button' aria-label='停止试听'
                  aria-busy={audition.active.phase === 'loading'} onClick={stopAudition}>
                  {audition.active.phase === 'loading' ? '生成中 · 停止' : '试听中 · 停止'}
                </Button>
              )
            ) : <ConfirmAction label='试听' confirm='确认付费试听' disabled={disabled}
              onConfirm={() => startAudition(page, part.position)}>
              本次试听会发起一次实际合成并计入供应商用量。
            </ConfirmAction>}
          </div></td>
        </tr>)}
      </AdminTable> : <AdminEmpty>本页暂无朗读片段。</AdminEmpty>}
      {(page.offset > 0 || page.offset + page.limit < page.total) && <div className='pbs-admin-actions'
        role='group' aria-label='朗读片段分页'>
        <button type='button' className='pbs-admin-button' disabled={disabled || page.offset === 0}
          onClick={() => move(chapter, Math.max(0, page.offset - page.limit))}>上一页片段</button>
        <span>共 {page.total} 个片段</span>
        <button type='button' className='pbs-admin-button' disabled={disabled || page.offset + page.limit >= page.total}
          onClick={() => move(chapter, page.offset + page.limit)}>下一页片段</button>
      </div>}
      {page.rollback && <ConfirmAction key={`${chapter}:${page.generation}`} label='回滚计划' confirm='确认回滚计划'
        disabled={disabled} onConfirm={() => run(async () => {
          const target = page.rollback!;
          const id = requestId('rollback', [readingPlanBase(page), page.chapter_ordinal, page.generation, target]);
          await client.rollback(page, target, id);
          requestIds.current.delete('rollback');
          stopAudition();
          await onAudioChange();
          return '已回滚本章朗读计划。';
        }, '回滚未完成，请核对当前计划。')}>
        切回第 {chapter} 章保留的计划及音频清单。
      </ConfirmAction>}
      {editing && <ReadingPlanAnnotationEditor part={editing.part} pronunciation={editing.pronunciation}
        chapter={editing.page.chapter_ordinal} busy={busy} error={error}
        close={() => { setError(''); setEditing(undefined); }} save={(op) => save(editing.page, op)} />}
    </>}
    {preview && <ReadingPlanDiffReview diff={preview.diff} busy={busy} disabled={disabled} error={error}
      close={() => { setError(''); setPreview(undefined); }} apply={() => run(async () => {
        const result = await client.apply(preview.diff.diff_id, preview.requestId);
        setPreview(undefined);
        stopAudition();
        setAudioJobId(result.job_id ?? undefined);
        await onAudioChange();
        return result.job_id ? '已提交计划音频任务。' : '朗读计划已更新。';
      }, '应用结果暂未确认，请核对任务状态。')} />}
  </section>;
}
