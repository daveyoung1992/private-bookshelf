import { Button } from '@headlessui/react';
import { ListChecks, Pause, Play, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { ApiError, type AdminBook, type AiJob, type AudioJobAction, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTaskStatus } from '@/services/privateBookshelf/adminTasks';
import { analysisCounts, analysisScope, isPartialAnalysisReady, needsAnalysisReview, useAiMutation, useAiRead } from './AdminAiState';
import { aiJobHref, AudioFeedback, AudioProgress, castHref, chapterHref, TaskDestination, TaskPage, taskHref, taskKinds, taskReason, TaskRetryTime } from './AdminAudioUi';
import { ChapterPanel, chapterTitle, useAdminChapterTitles } from './AdminChapterRange';
import { AdminEmpty, AdminStatus, AdminTitle, ConfirmAction } from './AdminUi';

export const TaskDetailNavigation = createContext<{ blockers: { id: string; href: string }[] } | null>(null);

export function TaskProgress({ completed, total }: { completed: number; total: number }) {
  if (total <= 0) return null;
  if (completed > 0) return <AudioProgress completed={completed} total={total} />;
  return <div className='pbs-task-progress' aria-live='polite'>
    <small>0 / {total.toLocaleString('zh-CN')} 章</small>
    <div className='pbs-task-progress-track'><progress aria-label='任务进度' value={0} max={total} /><span>0%</span></div>
  </div>;
}

export const taskStatuses = {
  queued: '排队中', running: '进行中', awaiting_confirmation: '待确认', paused: '已暂停', waiting: '排队中',
  ready: '已完成', failed: '需处理', partial: '部分完成', canceled: '已取消', superseded: '已替换',
} satisfies Record<AdminTaskStatus, string>;

export function needsAttention(status: AdminTaskStatus, reason?: string | null) {
  return ['failed', 'partial', 'awaiting_confirmation', 'waiting'].includes(status) || (!!reason && status !== 'superseded');
}

export function TaskFeedback({ error, loading, refresh }: { error: string; loading: boolean; refresh: () => Promise<void> }) {
  return <>
    <AudioFeedback loading={loading} error={error} />
    {error && <Button className='pbs-admin-button' disabled={loading} onClick={() => void refresh()}>重新读取</Button>}
  </>;
}

const controls = {
  pause: { label: '暂停任务', icon: Pause, notice: '任务已暂停。' },
  resume: { label: '恢复任务', icon: Play, notice: '任务已恢复。' },
  retry: { label: '重试任务', icon: RefreshCw, notice: '任务已重新排队。' },
  cancel: { label: '取消任务', icon: X, notice: '任务已取消。' },
};

type Action = AudioJobAction;
const allowedStatuses: Record<Action, AdminTaskStatus[]> = {
  pause: ['queued', 'running', 'waiting'],
  resume: ['paused', 'waiting'],
  retry: ['failed', 'waiting', 'awaiting_confirmation'],
  cancel: ['queued', 'running', 'waiting', 'paused', 'failed'],
};
type Props = {
  name: string; title: string; kind: string; status: AdminTaskStatus; range?: ReactNode; reason?: string;
  progress?: { completed: number; total: number }; retryAt?: string | null; note?: ReactNode;
  actions?: Action[]; act?: (action: Action) => Promise<unknown>; refresh?: () => Promise<void>; disabled?: boolean;
  children?: ReactNode; source?: ReactNode; statusLabel?: string;
};

function taskNote(status: AdminTaskStatus, actions: Action[]) {
  switch (status) {
    case 'ready': return '处理完成，可查看结果。';
    case 'paused': return '已完成的结果会保留，可随时恢复。';
    case 'canceled': return '已完成的结果仍可查看。';
    case 'superseded': return '请查看最新任务。';
    case 'queued': return '任务正在排队。';
    case 'running': return actions.includes('pause') ? '正在处理，可随时暂停。' : '正在处理。';
    case 'awaiting_confirmation': return '请回到预览页核对并确认。';
    case 'waiting': return '条件满足后将继续处理。';
    default: return actions.includes('retry') ? '确认服务可用后重试，已完成的结果会保留。' : '请核对已完成的结果。';
  }
}

export function TaskActions({ name, title, kind, status, range, actions = [], act, refresh, disabled, compact }: Props & { compact?: boolean }) {
  const [confirm, setConfirm] = useState<'cancel'>();
  const mutation = useAiMutation();
  const [failure, setFailure] = useState('');
  const blocked = disabled || mutation.busy;
  const available = act ? actions.filter(action => Object.hasOwn(allowedStatuses, action) && allowedStatuses[action].includes(status)) : [];
  function perform(action: Action) {
    if (!act || blocked || !available.includes(action)) return;
    setConfirm(undefined);
    void mutation.run(async () => {
      setFailure('');
      try { await act(action); }
      catch (error) {
        if (error instanceof ApiError && error.code) setFailure(taskReason(error.code, kind === '语音'));
        throw error;
      } finally { await refresh?.(); }
    }, controls[action].notice);
  }
  return <>
      {!!available.length && <div className={compact ? 'pbs-admin-actions' : 'pbs-task-buttons detail'}>
        {available.map((action) => {
          const { icon: Icon, label } = controls[action];
          const cancel = action === 'cancel';
          return <Button key={action} className={`pbs-admin-button ${cancel ? 'danger' : 'primary'}`} disabled={blocked}
            onClick={() => cancel ? setConfirm('cancel') : perform(action)}>
            <Icon aria-hidden size={16} />{label}
          </Button>;
        })}
      </div>}
      <AudioFeedback error={failure || mutation.error} notice={mutation.notice} />
    {confirm && available.includes(confirm) && <ChapterPanel variant='operation' title={controls[confirm].label} manageBack close={() => setConfirm(undefined)}>
      <strong>{name} · {title}</strong>
      {range && <small>{range}</small>}
      <p>停止后续处理，保留已完成的分析和录音。</p>
      <Button className='pbs-admin-button danger' style={{ width: '100%' }}
        disabled={blocked} onClick={() => perform(confirm)}>确认取消任务</Button>
      <Button className='pbs-admin-button' style={{ width: '100%' }} onClick={() => setConfirm(undefined)}>{compact ? '返回列表' : '返回详情'}</Button>
    </ChapterPanel>}
  </>;
}

export function TaskDetail(props: Props) {
  const { name, title, kind, status, statusLabel, range, progress, reason, retryAt, note, actions = [], children, source } = props;
  const navigation = useContext(TaskDetailNavigation);
  const warning = needsAttention(status, reason);
  const blocked = !!navigation?.blockers.length;
  return <TaskPage>
    <AdminTitle title={name} actions={!navigation && <a href='#tasks'>返回任务列表</a>} />
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='任务详情'>
      <div className='pbs-admin-inset pbs-admin-stack'>
        <div className='pbs-task-summary'><strong>{title}</strong>
          <span aria-live='polite'><AdminStatus warning={warning || blocked} active={status === 'ready' || status === 'running'}>
            {statusLabel ?? (status === 'waiting' ? '等待中' : taskStatuses[status])}
          </AdminStatus></span>
        </div>
        {progress && <TaskProgress {...progress} />}
      </div>
      {status === 'ready' && source}
      {status !== 'ready' && <TaskActions {...props} />}
      <div className={`pbs-admin-message pbs-task-note${warning || blocked ? ' error' : ''}`}>
        {blocked && <strong>等待阻塞任务释放占用。</strong>}
        {(reason || status === 'failed') && <strong><TriangleAlert aria-hidden size={16} className='inline' /> {reason || '处理暂时中断。'}</strong>}
        {(note || !blocked) && <p>{note ?? taskNote(status, actions)}</p>}
        <TaskRetryTime value={retryAt} paused={status === 'paused'} />
        {navigation?.blockers.map(({ id, href }) => <a key={id} className='pbs-admin-button pbs-task-blocker' href={href}>
          查看阻塞任务 · {id}
        </a>)}
      </div>
      <dl><dt>任务类型</dt><dd>{kind}</dd>{range && <><dt>处理范围</dt><dd>{range}</dd></>}{children}</dl>
    </section>
    {status !== 'ready' && source}
  </TaskPage>;
}

// The book analysis status endpoint predates explicit action lists. Match its transition table only when absent.
function analysisActions(job: AiJob): Action[] {
  if (!job.current || needsAnalysisReview(job)) return [];
  if ('actions' in job && Array.isArray(job.actions)) return job.actions;
  switch (job.status) {
    case 'running': case 'queued': return ['pause', 'cancel'];
    case 'waiting_quota': return ['pause', 'retry', 'cancel'];
    case 'paused': return ['resume', 'cancel'];
    case 'failed': return ['retry', 'cancel'];
    default: return [];
  }
}
const poll = (job: AiJob) => job.current && ['queued', 'running', 'waiting_quota'].includes(job.status);

function ResolveCandidate({ api, job, disabled, refresh, replace }: {
  api: PrivateBookshelfApi; job: AiJob; disabled: boolean; refresh: () => Promise<void>; replace: (job: AiJob) => void;
}) {
  const mutation = useAiMutation();
  const review = job.review;
  if (!review) return <Button className='pbs-admin-button' disabled={disabled} onClick={() => void refresh()}>重新读取候选信息</Button>;
  const { ordinal, resultId, revisionId } = review;
  const decide = (action: 'adopt' | 'discard') => mutation.run(async () => {
    try {
      const updated = await api.adminAiJobAction(job.id, { action, resultId, revisionId });
      if (updated.id !== job.id || updated.bookId !== job.bookId) throw new Error('Unexpected review receipt');
      replace(updated);
    } catch (error) {
      await refresh();
      throw error;
    }
  }, '');
  return <div className='pbs-admin-stack' key={JSON.stringify([resultId, revisionId])}>
    <div className='pbs-admin-actions'>
      <ConfirmAction label='采用本章候选' confirm='确认采用本章候选' disabled={disabled || mutation.busy} onConfirm={() => decide('adopt')}>
        确认采用第 {ordinal} 章候选？本章当前分析将被替换，请先核对人工修订。已有录音保留。
      </ConfirmAction>
      <ConfirmAction label='放弃' confirm='确认放弃本章候选' disabled={disabled || mutation.busy} onConfirm={() => decide('discard')}>
        确认放弃第 {ordinal} 章候选？本章继续使用原分析和录音。
      </ConfirmAction>
    </div>
    {mutation.busy && <p role='status'>正在提交核对结果…</p>}
    {mutation.error && <p role='alert'>核对结果未确认，请检查最新任务状态后再操作。</p>}
  </div>;
}

export function AnalysisDetail({ api, jobId, books }: { api: PrivateBookshelfApi; jobId: string; books: AdminBook[] }) {
  const load = useCallback(async (signal: AbortSignal) => {
    const { job } = await api.adminAiJobStatus(jobId, signal);
    if (job.id !== jobId) throw new Error('Wrong analysis task');
    return job;
  }, [api, jobId]);
  const read = useAiRead(load, '无法读取分析任务。', poll);
  const job = read.data;
  const book = books.find(({ id }) => id === job?.bookId);
  const current = book && job?.current && (book.content_version == null || book.content_version === job.contentVersion);
  const ordinal = job?.review?.ordinal ?? job?.ranges?.[0]?.start ?? (job?.targeted ? undefined : 1);
  const labels = useAdminChapterTitles(api, job?.bookId ?? '', current && ordinal && job.totalChapters ? [ordinal] : []);
  const coverage = useAiRead(useCallback(async () => {
    if (!current || !job?.targeted) return null;
    const inventory = await api.getAnalysisInventory(job.bookId);
    return new Set(inventory.ready).size;
  }, [api, current, job?.bookId, job?.targeted, job?.completedChapters, job?.status]), '无法读取全书分析进度。');
  const total = labels.directory?.total_chapters ?? book?.chapter_count;
  if (!job) return <TaskPage><AdminTitle title={taskKinds.analysis} /><TaskFeedback {...read} /><a href='#tasks'>返回任务列表</a></TaskPage>;
  const partial = isPartialAnalysisReady(job);
  const review = needsAnalysisReview(job);
  return <>
    <TaskFeedback {...read} />
    <TaskDetail name={partial ? '按需分析' : job.mode === 'rebuild' ? '重新分析章节' : taskKinds.analysis} kind='分析' title={book?.title ?? '书籍已不可用'} status={review ? 'awaiting_confirmation' : job.status === 'waiting_quota' ? 'waiting' : job.status}
      statusLabel={review ? '待核对' : partial ? '已按需准备' : undefined} progress={{ completed: job.completedChapters, total: job.totalChapters }}
      range={job.targeted ? `${analysisScope(job)} · 共 ${job.totalChapters} 章` : partial ? `按需完成 ${job.completedChapters} 章` : `共 ${job.totalChapters} 章`}
      reason={taskReason(job.error)} retryAt={job.retryAt} disabled={read.loading || !!read.error} refresh={read.refresh}
      note={!current ? '正文已变化或书籍已不可用，仅可查看原任务。' : review ? '核对期间原分析与录音仍可使用。'
        : partial ? '已完成当前收听范围的分析，可继续分析其余章节。' : undefined}
      actions={current ? analysisActions(job) : []} act={(action) => api.adminAiJobAction(job.id, action)}
      source={current ? <>
        {review && <section className='pbs-admin-panel pbs-admin-stack'>
          <a className='pbs-admin-button primary' href={aiJobHref(job.id)}>查看候选</a>
          <ResolveCandidate api={api} job={job} disabled={read.loading || !!read.error} refresh={read.refresh} replace={read.replace} />
        </section>}
        {ordinal && <TaskDestination name={job.status === 'ready' ? '查看章节分析' : '查看源章节'} icon={<ListChecks size={16} />} href={chapterHref(book.id, ordinal, 'analysis')}>
          {book.title}{labels.titles.size ? ` · ${chapterTitle(labels.titles, ordinal)}` : ''}
        </TaskDestination>}
        <div className='pbs-admin-actions'>
          {partial && <a href={taskHref('analysis', book.id)}>继续分析全书</a>}
          {!review && job.completedChapters > 0 && <a href={aiJobHref(job.id)}>查看人物分析结果</a>}
          <a href={castHref(book.id, 'tasks')}>人物与配音</a>
          {!review && job.error && job.error !== 'review_discarded' && <a href='#analysis-settings'>分析服务设置</a>}
        </div>
      </> : <AdminEmpty>原章节已不可用。</AdminEmpty>}>
      {job.targeted && analysisCounts(job) && <><dt>本次任务</dt><dd>{analysisCounts(job)}</dd></>}
      {current && job.targeted && <>
        <dt>全书有效分析</dt><dd>{coverage.error ? <TaskFeedback {...coverage} /> : coverage.data == null ? '正在读取…'
          : `${coverage.data}${total ? ` / ${total}` : ''} 章`}</dd>
      </>}
    </TaskDetail>
  </>;
}
