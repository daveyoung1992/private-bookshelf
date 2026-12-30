import { Button, Checkbox, Field, Label, Select } from '@headlessui/react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ChapterReprocessPreview as Preview } from '@/services/privateBookshelf/readingPlanAdmin';
import { aiError, AiTime, useAiMutation, useAiRead } from './AdminAiState';
import { audioJobsHref, AudioProgress, taskHref, taskReason } from './AdminAudioUi';
import { bookHref } from './AdminBooks';
import { ChapterPanel, ChapterRangeControls, chapterRangeTitle, chapterTitle, useAdminChapterTitles, type ChapterRange, type Scope } from './AdminChapterRange';
import { AdminStatus } from './AdminUi';
import { AnalysisConfirmation, AnalysisOptions } from './AdminAnalysisForm';

type Inventory = Awaited<ReturnType<PrivateBookshelfApi['getAnalysisInventory']>>;
type JobResult = Awaited<ReturnType<PrivateBookshelfApi['startChapterReprocess']>>;
type Job = Omit<JobResult, 'chapters'> & {
  retry_at?: string | null;
  chapters?: (NonNullable<JobResult['chapters']>[number] & { audio_job_id?: string | null })[];
};
type Mode = Parameters<PrivateBookshelfApi['previewChapterReprocess']>[1]['mode'];
export type ChapterReprocessAction = 'analysis' | 'audio' | 'update';

const modes = {
  update: '重新分析并更新音频',
  analysis: '仅分析',
  audio: '仅重新生成音频',
} satisfies Record<Mode, string>;
const actions = { analysis: '重新分析', audio: '重新生成音频', update: '更新音频' };
const jobStates: Readonly<Record<string, string>> = {
  queued: '排队中', pending: '待处理', running: '处理中', waiting: '等待处理', paused: '已暂停',
  awaiting_confirmation: '待确认', completed: '已完成', ready: '已完成', partial: '部分完成', failed: '失败', canceled: '已取消', cancelled: '已取消',
};
const pendingStates = ['queued', 'pending', 'running', 'waiting', 'paused', 'awaiting_confirmation'];
const pollJob = (job: Job | null) => !!job && pendingStates.includes(job.status);
const pollInventory = () => true;
const terminal = ['completed', 'ready', 'partial', 'failed', 'canceled', 'cancelled'];
const reasons: Record<string, string> = {
  diff_stale: '范围、分析或配音已变化，请重新核对用量并确认。',
  confirmation_required: '用量需要重新核对，请确认可能产生的费用后继续。',
  chapter_analysis_pending: '所选范围缺少有效分析，无法提交章节任务。',
  cast_not_published: '本书尚无可用配音，请先配置人物与配音。',
  regeneration_overlap: '本书已有相关任务，请等待任务结束后重新核对。',
  voice_unavailable: '配音使用的音色不可用，请核对人物与配音。',
  storage_full: '音频存储空间不足，请核对存储设置。',
  storage_disabled: '共享音频存储尚未启用。',
  book_not_authorized: '本书尚未获得分析授权，请核对分析设置。',
  model_not_authorized: '当前模型尚未获得本书的分析授权。',
  external_transfer_denied: '本书未授权向分析服务传输正文。',
  book_ai_disabled: '本书的分析服务尚未启用。',
};

type Issue = { message: string; code?: string };

function reprocessError(failure: unknown, fallback: string): Issue {
  const code = failure instanceof ApiError ? failure.code : undefined;
  return { code, message: code && Object.hasOwn(reasons, code) ? reasons[code]! : aiError(failure, fallback) };
}

function IssueHelp({ code, bookId, mode }: { code?: string; bookId: string; mode: string }) {
  if (!code) return null;
  if (['cast_not_published', 'voice_unavailable', 'voice_not_found', 'chapter_cast_pending'].includes(code))
    return <a href={bookHref(bookId, 'cast')}>人物与配音</a>;
  if (['chapter_analysis_pending', 'analysis_not_published'].includes(code))
    return <a href={bookHref(bookId, 'characters')}>查看分析任务</a>;
  if (['storage_disabled', 'storage_full'].includes(code))
    return <a href='#storage'>音频存储</a>;
  if (['book_not_authorized', 'model_not_authorized', 'external_transfer_denied', 'book_ai_disabled', 'not_configured'].includes(code))
    return <a href='#analysis-settings'>分析设置</a>;
  if (['quota_exceeded', 'insufficient_quota', 'rate_limited', 'account_disabled', 'invalid_credentials', 'model_disabled', 'model_unavailable'].includes(code))
    return <a href={mode === 'audio' ? '#speech' : '#ai-providers'}>查看服务设置</a>;
  if (['active_job_exists', 'regeneration_overlap'].includes(code)) return <a href='#tasks'>查看任务</a>;
  return null;
}

function firstTitles(ordinals: readonly number[]) {
  return [...new Set(ordinals)].sort((a, b) => a - b).slice(0, 4);
}

function titleList(titles: ReadonlyMap<number, string>, ordinals: readonly number[]) {
  if (!ordinals.length) return '无';
  const names = firstTitles(ordinals).map((ordinal) => chapterTitle(titles, ordinal));
  const count = new Set(ordinals).size;
  return names.join('、') + (count > names.length ? ` 等 ${count} 章` : '');
}

function InventoryStatus({ api, bookId, inventory, total }: {
  api: PrivateBookshelfApi; bookId: string; inventory: Inventory; total: number;
}) {
  const ready = new Set(inventory.ready);
  const missing = inventory.analysis.filter((ordinal) => !ready.has(ordinal));
  const { titles } = useAdminChapterTitles(api, bookId,
    [inventory.current, inventory.audio, inventory.analysis, missing].flatMap(firstTitles));
  return <div className='pbs-admin-inset pbs-admin-stack' style={{ gap: 6 }}>
    <div className='pbs-admin-actions'>
      <AdminStatus active={inventory.active}>{inventory.active ? '收听窗口活跃' : '暂无活跃收听'}</AdminStatus>
      <span>当前章 {titleList(titles, inventory.current)}</span>
    </div>
    <p>音频目标 {titleList(titles, inventory.audio)} · 分析目标 {titleList(titles, inventory.analysis)}</p>
    {inventory.analysis.length > 0 && <p>目标内分析已就绪 {inventory.analysis.length - missing.length} / {inventory.analysis.length} 章
      {missing.length ? ` · 缺口 ${titleList(titles, missing)}` : ' · 分析目标已达标'}
    </p>}
    <p className='pbs-admin-caption'>全书分析已就绪 {ready.size}{total > 0 && ` / ${total}`} 章</p>
  </div>;
}

function TaskStatus({ api, bookId, job }: { api: PrivateBookshelfApi; bookId: string; job: Job }) {
  const { titles } = useAdminChapterTitles(api, bookId, [job.start, job.end]);
  const current = job.chapters?.find(({ ordinal }) => ordinal === job.start + job.completed);
  const changes = job.chapters?.reduce((sum, { changes: c }) => ({
    added: sum.added + (c?.added ?? 0), reassigned: sum.reassigned + (c?.reassigned ?? 0),
    unresolved: sum.unresolved + (c?.unresolved ?? 0), reuse: sum.reuse + (c?.reuse ?? 0),
    record: sum.record + (c?.replace ?? 0) + (c?.missing ?? 0),
  }), { added: 0, reassigned: 0, unresolved: 0, reuse: 0, record: 0 });
  return <div className='pbs-admin-inset pbs-admin-stack' style={{ gap: 6 }} role='group' aria-label='最近的章节任务'>
    <div className='pbs-admin-actions'>
      <AdminStatus active={pollJob(job)} warning={job.status === 'failed'}>
        {job.error === 'confirmation_required' ? '待确认' : Object.hasOwn(jobStates, job.status) ? jobStates[job.status] : '状态未知'}
      </AdminStatus>
      <span>{job.mode === 'audio' ? '音频任务' : Object.hasOwn(modes, job.mode) ? modes[job.mode as Mode] : '章节任务'} · {chapterRangeTitle(titles, job)}</span>
    </div>
    <AudioProgress completed={job.completed} total={job.end - job.start + 1} label='章已处理' />
    {changes && <p className='pbs-admin-caption'>
      {job.mode !== 'audio' && <>新增对白 {changes.added} · 改归属 {changes.reassigned} · 未确定人物 {changes.unresolved}。 </>}
      {job.mode !== 'analysis' && <>计划复用 {changes.reuse} 段，合成 {changes.record} 段。</>}
    </p>}
    {job.error && <p role='alert' className='pbs-admin-message error'>
      {Object.hasOwn(reasons, job.error) ? reasons[job.error] : taskReason(job.error, job.mode !== 'analysis')} <IssueHelp code={job.error} bookId={bookId} mode={job.mode} />
    </p>}
    {job.retry_at && <p className='pbs-admin-caption'>下次重试 <AiTime value={job.retry_at} /></p>}
    {current?.audio_job_id && <a href={audioJobsHref(bookId, current.audio_job_id)}>查看音频任务</a>}
  </div>;
}

function Usage({ preview, mode }: { preview: Preview; mode: Mode }) {
  const aiChars = preview.chapters.reduce((sum, chapter) => sum + chapter.ai_chars, 0);
  const ttsChars = preview.chapters.reduce((sum, chapter) => sum + (chapter.chars ?? 0), 0);
  const estimates = new Map<string, { min: number; max: number; incomplete: boolean }>();
  for (const chapter of preview.chapters) for (const { unit, min, max, incomplete } of chapter.estimates ?? []) {
    const previous = estimates.get(unit);
    estimates.set(unit, { min: (previous?.min ?? 0) + min, max: (previous?.max ?? 0) + max, incomplete: incomplete || !!previous?.incomplete });
  }
  const unknown = preview.chapters.reduce((sum, chapter) => sum + (chapter.unknown_estimates ?? 0), 0);
  const reuse = preview.chapters.reduce((sum, chapter) => sum + (chapter.reuse ?? 0), 0);
  const record = preview.chapters.reduce((sum, chapter) => sum + (chapter.replace ?? 0) + (chapter.missing ?? 0), 0);
  return <>
    <details><summary>查看预计用量</summary>
    {mode !== 'audio' && <p>预计 AI 字符数 {aiChars.toLocaleString('zh-CN')}</p>}
    {mode !== 'analysis' && <>
      <p>预计合成 {ttsChars.toLocaleString('zh-CN')} 字符</p>
      <p>按当前计划估算复用 {reuse.toLocaleString('zh-CN')} 段，合成 {record.toLocaleString('zh-CN')} 段。</p>
      {[...estimates].map(([unit, estimate]) => <p key={unit}>
        {unit === 'requests' ? '调用次数' : unit === 'characters' ? '字符' : unit}：{estimate.min === estimate.max ? estimate.max : `${estimate.min}–${estimate.max}`}{estimate.incomplete && '（部分候选）'}
      </p>)}
      {unknown > 0 && <p>{unknown} 段暂缺计费估算。</p>}
    </>}
    </details>
    <p className='pbs-admin-caption'>{preview.unknown_usage && '部分用量暂无法估算。'}费用以实际调用为准。
      {mode === 'update' && '分析后如需超出已确认范围的合成，将重新请求确认。'}
    </p>
  </>;
}

type ReprocessProps = {
  api: PrivateBookshelfApi;
  bookId: string;
  book?: Pick<AdminBook, 'title' | 'content_version'>;
  total: number;
  initialOrdinal?: number;
  action?: ChapterReprocessAction;
  analyzed?: boolean;
  onComplete?: () => void;
};

type JobRead = ReturnType<typeof useAiRead<Job | null>>;
type Mutation = ReturnType<typeof useAiMutation>;

const rangeAction = '分析或录制章节';
const primaryButton = 'pbs-admin-button primary !min-h-12 !w-full';
const secondaryButton = 'pbs-admin-button !w-full !border-transparent !bg-transparent !text-[var(--admin-ink)]';

function ReprocessDialog({ api, bookId, book, total, initialOrdinal, action, analyzed, job, mutation, close, onStarted }:
  ReprocessProps & { job: JobRead; mutation: Mutation; close: () => void; onStarted: (started: Job) => void }) {
  const initial = Math.min(Math.max(1, initialOrdinal ?? 1), total);
  const updateAudio = action === 'update';
  const [review, setReview] = useState(updateAudio);
  const [autoCheck, setAutoCheck] = useState(updateAudio);
  const [scope, setScope] = useState<Scope>();
  const [range, setRange] = useState<ChapterRange>({ start: initial, end: initial });
  const { start, end } = range;
  const count = end - start + 1;
  const [mode, setMode] = useState<Mode>(action === 'analysis' ? 'analysis' : action ? 'audio' : 'update');
  const [force, setForce] = useState(action === 'audio');
  const [rebuild, setRebuild] = useState(action === 'analysis' && !!analyzed);
  const [estimate, setEstimate] = useState<Preview>();
  const [estimateError, setEstimateError] = useState<Issue>();
  const [checking, setChecking] = useState(false);
  const [expired, setExpired] = useState(false);
  const requestId = useRef(0);
  const stepContent = useRef<HTMLDivElement>(null);
  const [submissionError, setSubmissionError] = useState<Issue>();
  const conflicts = estimate?.chapters.filter(({ conflict }) => conflict).map(({ ordinal }) => ordinal) ?? [];
  const missing = estimate?.missing ?? [];
  const contextOrdinal = initialOrdinal === undefined && !updateAudio ? undefined : initial;
  const titles = useAdminChapterTitles(api, bookId, [start, end, contextOrdinal ?? start, ...firstTitles(conflicts), ...firstTitles(missing)]);
  const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && start <= end && end <= total;
  const hasPendingTask = pollJob(job.data ?? null);
  const unavailableCast = mode === 'audio' && !!estimate && !missing.length && !conflicts.length &&
    estimate.chapters.some((chapter) => chapter.chars === undefined);
  const hasTitles = !titles.loading && !titles.error && !!titles.titles.get(start)?.trim() && !!titles.titles.get(end)?.trim();
  const canCheck = valid && hasTitles && (mode === 'analysis' || (!job.loading && !job.error && !hasPendingTask)) && !mutation.busy && !checking;
  const needsAnalysis = review && mode === 'audio' && (missing.length > 0 || [estimateError?.code, submissionError?.code].some(
    code => code === 'chapter_analysis_pending' || code === 'analysis_not_published'));
  const blockedRange = needsAnalysis || !!conflicts.length || unavailableCast;
  const canConfirm = review && !!estimate && !blockedRange && !expired && canCheck;
  const expiresAt = estimate?.expires_at;

  useEffect(() => () => { requestId.current++; }, []);
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  useEffect(() => { stepContent.current?.focus(); }, [review]);

  const clearEstimate = useCallback(() => {
    requestId.current++;
    setEstimate(undefined);
    setEstimateError(undefined);
    setChecking(false);
    setExpired(false);
  }, []);

  const refreshTitles = titles.refresh;
  const checkUsage = useCallback(async () => {
    if (!canCheck || mode === 'analysis') return;
    clearEstimate();
    setSubmissionError(undefined);
    const request = requestId.current;
    setChecking(true);
    try {
      const result: Preview = await api.previewChapterReprocess(bookId, { start, end, mode, force });
      if (request !== requestId.current) return;
      const ordinals = new Set(result.chapters.map(({ ordinal }) => ordinal));
      if (result.chapters.length !== count || ordinals.size !== count || [...ordinals].some((ordinal) => !Number.isSafeInteger(ordinal) || ordinal < start || ordinal > end)) {
        setEstimateError({ message: '章节范围已变化，请重新核对用量。' });
        return;
      }
      setEstimate(result);
      setExpired(result.expires_at !== undefined && result.expires_at <= Date.now());
      void refreshTitles();
    } catch (failure) {
      if (request === requestId.current) setEstimateError(reprocessError(failure, '暂时无法核对用量，请重试。'));
    } finally {
      if (request === requestId.current) setChecking(false);
    }
  }, [api, bookId, canCheck, clearEstimate, count, end, force, mode, refreshTitles, start]);

  useEffect(() => {
    if (!autoCheck || !canCheck) return;
    setAutoCheck(false);
    void checkUsage();
  }, [autoCheck, canCheck, checkUsage]);

  function editRange() {
    clearEstimate();
    setSubmissionError(undefined);
    setReview(false);
    if (mode === 'analysis') void refreshTitles();
  }

  function changeMode(next: Mode) {
    setMode(next);
    setForce(false);
  }

  const options = <>
    {mode === 'analysis' && <AnalysisOptions rebuild={rebuild} change={setRebuild} />}
    {action === 'analysis' ? <Field className='pbs-admin-check min-h-11'>
    <Checkbox as='span' checked={mode === 'update'} className='flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--admin-control)] data-[checked]:bg-[var(--admin-primary)] data-[checked]:text-white'
      onChange={(checked) => changeMode(checked ? 'update' : 'analysis')}>
      {mode === 'update' && '✓'}
    </Checkbox>
    <Label>同时更新受影响的音频</Label>
  </Field> : !action ? <>
    <label className='pbs-admin-field'>操作<Select value={mode} onChange={(event) => changeMode(event.target.value as Mode)}>
      {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Select></label>
    {mode !== 'analysis' && <label className='pbs-admin-check'>
      <input type='checkbox' checked={force} onChange={(event) => setForce(event.target.checked)} />完整录制每一章
    </label>}
  </> : undefined}
  </>;
  const description = mode === 'analysis' ? rebuild ? '重新分析所选章节，现有录音不变。' : '只补缺失的分析，现有录音不变。' : mode === 'update' ?
    force ? '重新分析后完整录制所选章节。' : '重新分析，只重录有变化的片段。' : force ?
      '沿用最新分析与当前配音，完整录制每一章。' : '按最新分析只重录有变化的片段。不再调用 AI。';
  const quota = mode === 'analysis' ? 'AI 分析' : mode === 'update' ? '分析和语音合成' : '语音合成';
  const confirmation = updateAudio ? '确认更新音频' : mode === 'audio' ? `确认录制 ${count} 章` : `确认分析 ${count} 章`;
  const success = mode === 'update' ? '已提交分析和音频更新任务。' : '已提交音频任务。';

  const title = action === 'analysis' || (action && mode === 'analysis') ? '分析章节' : action ? actions[action] : rangeAction;
  return <ChapterPanel title={title} manageBack variant='operation' busy={mutation.busy} close={close}
    onBack={review && (!updateAudio || mode === 'analysis') ? () => { editRange(); return true; } : undefined}>
    {mode === 'analysis' && review ? <AnalysisConfirmation api={api} bookId={bookId} book={book} total={total} range={range}
      titles={titles} rebuild={rebuild} mutation={mutation} edit={editRange} onAccepted={id => {
        const href = taskHref('detail', `ai:${id}`);
        // Consume only the dialog entry so Back returns to the source chapter.
        if (window.history.state?.pbsChapterDialog) window.location.replace(href);
        else window.location.hash = href;
        close();
      }} /> : <form className='pbs-admin-stack' onSubmit={async (event) => {
      event.preventDefault();
      if (!canConfirm || mode === 'analysis') return;
      if (expiresAt !== undefined && expiresAt <= Date.now()) { setExpired(true); return; }
      clearEstimate();
      setSubmissionError(undefined);
      const started = await mutation.run(async () => {
        try {
          const result = await api.startChapterReprocess(bookId, { start, end, mode, force, confirm: true });
          job.replace(result);
          onStarted(result);
        } catch (failure) {
          // The task may already exist. Read status before allowing a new confirmation.
          await job.refresh();
          setSubmissionError(reprocessError(failure, '提交结果暂不明确，已查询任务状态，请核对后再操作。'));
          throw failure;
        }
      }, success);
      if (started) close();
    }}>
      <div className='pbs-admin-stack' ref={stepContent} tabIndex={-1}>
        {(book || contextOrdinal !== undefined) && <small className='whitespace-pre-wrap'>
          {book && `《${book.title}》`}{book && contextOrdinal !== undefined && ' · '}
          {contextOrdinal !== undefined && (titles.loading ? '正在读取章名…' : chapterTitle(titles.titles, contextOrdinal))}
        </small>}
        {(!updateAudio || mode === 'analysis') && <ChapterRangeControls api={api} bookId={bookId} total={total} initialOrdinal={initialOrdinal} value={range}
          initialScope={scope} onScopeChange={setScope} titleLookup={titles} readOnly={review} options={options}
          onChange={next => { setRange(next); setRebuild(action === 'analysis' && !!analyzed && next.start === initial && next.end === initial); }} />}
        {updateAudio && titles.error && <div className='pbs-admin-actions'><p role='alert'>{titles.error}</p>
          <Button type='button' className='pbs-admin-button' disabled={titles.loading} onClick={() => void titles.refresh()}>重试读取章名</Button>
        </div>}
        {!needsAnalysis && <p className='text-[var(--admin-muted)]'>{description}</p>}
      </div>
      {!needsAnalysis && <div className='grid gap-2 rounded-xl bg-[var(--admin-warn-bg)] p-4 text-sm text-[var(--admin-warn)]' role='group' aria-label={review ? '用量与费用' : '额度提醒'}>
        <p>{quota}可能消耗额度。{start === 1 && end === total && count > 1 && '已选全书，请核对数量。'}</p>
        {checking && <p role='status'>正在核对用量…</p>}
        {estimate && <Usage preview={estimate} mode={mode} />}
      </div>}
      {estimateError && <p role='alert' className='pbs-admin-message error'>{estimateError.message} {!needsAnalysis && <IssueHelp code={estimateError.code} bookId={bookId} mode={mode} />}</p>}
      {!!conflicts.length && <p role='alert' className='pbs-admin-message error'>这些章节已有未完成的任务：{titleList(titles.titles, conflicts)}。 <a href='#tasks'>查看任务</a></p>}
      {mode === 'update' && !!missing.length && <p>其中 {missing.length} 章将首次分析，音频用量待分析后核对。</p>}
      {mode === 'audio' && !!missing.length && <div className='pbs-admin-message error'>
        <p role='alert'>{missing.length} 章尚未分析：{titleList(titles.titles, missing)}。{missing.length < count && '可修改范围，只选已分析的章节。'}</p>
        {missing.length > 4 && <details><summary>查看全部未分析章节的目录序号</summary>{missing.join('、')}</details>}
      </div>}
      {unavailableCast && <p role='alert' className='pbs-admin-message error'>本书尚无可用配音。 <a href={bookHref(bookId, 'cast')}>人物与配音</a></p>}
      {expired && <p role='alert' className='pbs-admin-message error'>用量信息已过期，请重新核对并确认。</p>}
      {mode !== 'analysis' && hasPendingTask && <p className='pbs-admin-caption'>当前书籍有未完成的任务，请等待任务结束后再提交。</p>}
      {job.data && (hasPendingTask || !!submissionError) && <TaskStatus api={api} bookId={bookId} job={job.data} />}
      {job.error && <p role='alert' className='pbs-admin-message error'>{job.error}</p>}
      {submissionError && <p role='alert' className='pbs-admin-message error'>{submissionError.message} {!needsAnalysis && <IssueHelp code={submissionError.code} bookId={bookId} mode={mode} />}</p>}
      {(job.error || submissionError) && <Button type='button' className='pbs-admin-button' disabled={job.loading || mutation.busy}
        onClick={() => void job.refresh()}>重新读取任务</Button>}
      {review ? <>
        {needsAnalysis && <Button type='button' className={primaryButton} onClick={() => {
          editRange(); changeMode('analysis'); setRebuild(false);
        }}>先分析所选章节</Button>}
        {(expired || estimateError || submissionError || blockedRange) && <Button type='button' className='pbs-admin-button' disabled={!canCheck}
          onClick={() => void checkUsage()}>{needsAnalysis ? '重新检查分析状态' : '重新核对用量'}</Button>}
        {!needsAnalysis && <Button type='submit' className={primaryButton} disabled={!canConfirm}>
          {mutation.busy ? '正在提交…' : confirmation}
        </Button>}
        <Button type='button' className={secondaryButton} disabled={mutation.busy} onClick={updateAudio ? close : editRange}>
          {updateAudio ? '取消' : '修改范围'}
        </Button>
      </> : <>
        <Button type='button' className={primaryButton} disabled={!canCheck} onClick={() => { setReview(true); void checkUsage(); }}>
          下一步，核对范围
        </Button>
        <Button type='button' className={secondaryButton} onClick={close}>取消</Button>
      </>}
    </form>}
  </ChapterPanel>;
}

function ChapterReprocess(props: ReprocessProps) {
  const { api, bookId, book, total, action, initialOrdinal, onComplete } = props;
  const headingId = useId();
  const loadInventory = useCallback(() => action ? Promise.resolve(undefined) : api.getAnalysisInventory(bookId), [api, bookId, action]);
  const loadJob = useCallback((): Promise<Job | null> => api.getChapterReprocess(bookId), [api, bookId]);
  const inventory = useAiRead(loadInventory, '暂时无法读取分析库存。', pollInventory);
  const job = useAiRead(loadJob, '暂时无法读取章节任务。', pollJob);
  const mutation = useAiMutation();
  const [open, setOpen] = useState(false);
  const previous = useRef<Job | null | undefined>(undefined);
  const latest = job.data;
  const coversChapter = latest && initialOrdinal !== undefined && latest.start <= initialOrdinal && initialOrdinal <= latest.end;
  // The chapter workspace shows its own task row for work that includes the current chapter.
  const showTask = latest && !(book && coversChapter) && (initialOrdinal === undefined || pollJob(latest) || coversChapter);

  useEffect(() => {
    const prior = previous.current;
    previous.current = latest;
    if (latest && terminal.includes(latest.status) && prior !== undefined &&
      (prior?.id !== latest.id || prior.status !== latest.status) &&
      (initialOrdinal === undefined || (latest.start <= initialOrdinal && initialOrdinal <= latest.end))) onComplete?.();
  }, [latest, initialOrdinal, onComplete]);

  return <section className='pbs-admin-stack' aria-label={action ? actions[action] : undefined} aria-labelledby={action ? undefined : headingId}>
    {!action && <div className='pbs-admin-toolbar'>
      <h3 id={headingId}>章节分析与音频</h3>
      <Button className='pbs-admin-button' type='button' disabled={inventory.loading || job.loading || mutation.busy} onClick={() => {
        void inventory.refresh(); void job.refresh();
      }}>刷新库存与任务</Button>
    </div>}
    {((!action && inventory.loading) || job.loading) && <p role='status'>正在读取任务状态…</p>}
    {inventory.error && <p role='alert' className='pbs-admin-message error'>{inventory.error}</p>}
    {!open && job.error && <div className='pbs-admin-actions'><p role='alert' className='pbs-admin-message error'>{job.error}</p>
      <Button type='button' className='pbs-admin-button' disabled={job.loading} onClick={() => void job.refresh()}>重新读取任务</Button>
    </div>}
    {!action && inventory.data && <InventoryStatus api={api} bookId={bookId} inventory={inventory.data} total={total} />}
    {!open && showTask && <TaskStatus api={api} bookId={bookId} job={latest} />}
    {!open && mutation.error && <p role='alert' className='pbs-admin-message error'>{mutation.error}</p>}
    {mutation.notice && <p role='status' className='pbs-admin-message'>{mutation.notice}</p>}
    <Button className='pbs-admin-button' type='button' disabled={total < 1 || mutation.busy} onClick={() => setOpen(true)}>
      {action ? actions[action] : rangeAction}
    </Button>
    {open && <ReprocessDialog {...props} job={job} mutation={mutation} close={() => setOpen(false)}
      onStarted={(started) => {
        if (!action) void inventory.refresh();
        if (terminal.includes(started.status)) { previous.current = started; onComplete?.(); }
      }} />}
  </section>;
}

export function AdminChapterReprocess(props: ReprocessProps) {
  // Discard the selection and estimate when the directory, chapter or tab changes.
  return <ChapterReprocess key={JSON.stringify([props.bookId, props.book?.content_version, props.total, props.initialOrdinal, props.action])} {...props} />;
}
