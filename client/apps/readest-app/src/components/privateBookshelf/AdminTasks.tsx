import { Button, Select, Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/react';
import { ChevronLeft, ChevronRight, FileText, Headphones, ListChecks, ScanText, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type AdminBook, type AudioJobAction, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type {
  ActiveTaskPage, ActiveTaskSummary, AdminTask, AdminTaskCategory, AdminTaskPage, AdminTaskQuery, AdminTaskStatus, AdminTaskSummary,
} from '@/services/privateBookshelf/adminTasks';
import { analysisScope, AiTime, useAiRead } from './AdminAiState';
import { AdminAudioForm, wholeBookRange } from './AdminAudioForm';
import { AdminAudioJobs, audioJobName, useAudioRange } from './AdminAudioJobs';
import { bookHref, chapterHref, TaskDestination, taskHref, taskKinds, TaskPage, taskReason, TaskRetryTime, TaskRows, tasksHref } from './AdminAudioUi';
import { openTaskForm, restoreTaskTrigger, returnFromForm, showAcceptedTask, taskOrigin } from './AdminTaskCreation';
import { AnalysisDetail, needsAttention, TaskActions, TaskDetail, TaskDetailNavigation, TaskFeedback, TaskProgress, taskStatuses } from './AdminTaskDetail';
import { chapterRangeTitle, useAdminChapterTitles } from './AdminChapterRange';
import { AdminEmpty, AdminStatus, AdminTitle } from './AdminUi';
import { useAdminMobile } from './AdminMobile';
import { locateHistory, PAGE_SIZE, type HistoryReturn } from './AdminTaskHistory';
import { AdminTaskHistoryMobile, type HistoryMeasure } from './AdminTaskHistoryMobile';

const categories = {
  audio: '语音', ai: '分析', import: '导入', cleanup: '正文清理', reclaim: '文件回收',
} satisfies Record<AdminTaskCategory, string>;
const categoryIcons = { audio: Headphones, ai: ScanText, import: Upload, cleanup: FileText, reclaim: Trash2 };
const operations = {
  previewing: '生成预览', publishing: '保存正文', invalid_preview: '检查预览', awaiting_confirmation: '确认预览',
  imported: '导入书籍', revision: '更新正文', restore: '恢复正文', analysis: taskKinds.analysis, reading_analysis: taskKinds.reading_analysis,
  audio: '生成音频', chapter_reprocess: taskKinds.chapter_reprocess, reading_reclaim: '回收阅读文件', audio_reclaim: '回收录音',
} satisfies Record<AdminTask['operation'], string>;
const historyStatuses = ['ready', 'failed', 'partial', 'canceled', 'superseded'] as const;
const groups = ['running', 'queued', 'paused', 'awaiting_confirmation', 'failed'] as const;
const quantities = new Intl.NumberFormat('zh-CN');

type Props = {
  api: PrivateBookshelfApi; books: AdminBook[]; route?: string; search?: string;
  load: (query: AdminTaskQuery) => Promise<AdminTaskPage | ActiveTaskPage>;
};

function validId(value: string) {
  return value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value);
}
function validBlockerId(id: string) {
  return validId(id) && /^(audio|ai|reading|reprocess):[^,]+$/u.test(id);
}
function taskParams(search = '') {
  // URLSearchParams decodes once. Reject malformed escapes before its forgiving UTF-8 conversion.
  return new URLSearchParams(search.split('&').filter((pair) => {
    try { decodeURIComponent(pair); return true; } catch { return false; }
  }).join('&'));
}
function validPage(value: string) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger((Number(value) - 1) * PAGE_SIZE) ? Number(value) : undefined;
}
function parseFilters(search?: string) {
  const params = taskParams(search);
  const single = (key: string) => params.getAll(key).length === 1 ? params.get(key)! : '';
  const view = single('view') === 'history' ? 'history' : 'active';
  const book = single('book');
  const ids = single('blocked_by');
  const category = single('category');
  const status = single('status');
  const page = single('page');
  return {
    view, book: validId(book) ? book : undefined,
    blocked_by: view === 'active' && ids.split(',').every(validBlockerId) ? ids : undefined,
    category: Object.hasOwn(categories, category) ? category as AdminTaskCategory : undefined,
    status: historyStatuses.find(value => value === status),
    page: validPage(page) ?? 1,
    returnPage: view === 'history' ? validPage(single('return_page')) : undefined,
  } as const;
}
type Filters = ReturnType<typeof parseFilters>;

function detailHref(id: string, filters: Partial<Filters>, trail: string[] = []) {
  const query = tasksHref(filters).slice('#tasks?'.length);
  const back = trail.map(task => `&return_task=${encodeURIComponent(task)}`).join('');
  const entry = filters.returnPage && filters.returnPage !== filters.page ? `&return_page=${filters.returnPage}` : '';
  return `${taskHref('detail', id)}?${query}${entry}${back}`;
}

function blockerIds(task: AdminTask) {
  return [...new Set(task.blocked_by_ids?.filter(id => validBlockerId(id) && id !== task.id))];
}

function taskTitle(task: AdminTask) {
  return task.book_title || (task.category === 'reclaim' ? '' : task.status === 'ready' ? '书籍已不可用' : '待导入书籍');
}
function automaticReclaimRetry(task: AdminTask) {
  if (task.operation !== 'reading_reclaim') return false;
  return !task.reclaim || ('retrying' in task.reclaim && task.reclaim.retrying > 0);
}
function reasonFor(task: AdminTask) {
  if (task.operation === 'invalid_preview') return '请返回预览页检查拆章或清理规则。';
  if (task.category === 'reclaim' && task.status === 'failed' && !task.reclaim) {
    return task.operation === 'audio_reclaim' ? '本次回收未完成，请到存储空间重新预览并执行回收。' : '本次回收未完成。';
  }
  return taskReason(task.wait_reason ?? task.reason, task.category === 'audio');
}
function resultOf(task: AdminTask) {
  const result = task.reclaim;
  if (!result) return '';
  const lines = 'bytes' in result ? [result.bytes > 0 && `已释放 ${quantities.format(result.bytes)} 字节`,
    result.chapters > 0 && `已回收 ${result.chapters} 章录音`, result.remaining_bytes > 0 && `距离目标还差 ${quantities.format(result.remaining_bytes)} 字节`]
    : [result.removed > 0 && `已移除 ${result.removed} 个文件`, result.referenced > 0 && `保留 ${result.referenced} 个在用文件`,
      result.retrying > 0 && `${result.retrying} 个文件将重试`];
  return lines.filter(Boolean).join(' · ');
}
function formatOf(task: AdminTask, book?: AdminBook) {
  return task.format ? task.format === 'txt' ? 'TXT' : book?.format || '电子书' : '';
}
type RecordProps = { task: AdminTask; book?: AdminBook; api: PrivateBookshelfApi };
type RowProps = RecordProps & { href: string };
function RecordRow({ task, book, name = operations[task.operation], scope, completed, href }: RowProps & {
  name?: string; scope?: string; completed?: number;
}) {
  const partial = task.operation === 'analysis' && task.status === 'ready' && task.progress && task.progress.completed < task.progress.total;
  const progress = task.progress ?? (completed ? { completed, total: completed } : undefined);
  const retrying = automaticReclaimRetry(task);
  const summary = retrying ? '系统会自动重试，无需手动处理' : scope || resultOf(task) || formatOf(task, book);
  const reason = reasonFor(task);
  const blocked = blockerIds(task).length > 0;
  const review = task.operation === 'analysis' && task.status === 'failed' && task.reason === 'revision_conflict';
  const status = review ? '待核对' : partial ? '已按需准备' : retrying ? '系统自动处理' : task.status === 'waiting' ? '等待中' : taskStatuses[task.status];
  const title = taskTitle(task);
  if (partial) name = '按需分析';
  const Icon = categoryIcons[task.category];
  return <a href={href} className='pbs-task-row pbs-task-record' aria-label={[name, title, status, '详情'].filter(Boolean).join(' · ')}>
    <span className='pbs-task-icon'><Icon aria-hidden size={19} /></span>
    <div className='pbs-task-record-body'>
      <div className='pbs-task-summary'><strong>{name}</strong>
        <AdminStatus active={task.status === 'ready' || task.status === 'running'} warning={blocked || needsAttention(task.status, task.reason)}>
          {status}
        </AdminStatus>
      </div>
      {title && <span className='pbs-task-book'>{title}</span>}
      {(summary || scope !== undefined) && <small className={scope !== undefined ? 'pbs-task-range' : undefined} title={summary}>{summary}</small>}
      <small><AiTime value={task.updated_at} /></small>
      {progress && <TaskProgress {...progress} />}
      {blocked && <small className='pbs-task-alert'>等待阻塞任务释放占用。</small>}
      {reason && <small className='pbs-task-alert'>{blocked ? `上次等待原因 · ${reason}` : reason}</small>}
      <TaskRetryTime value={task.retry_at} paused={task.status === 'paused'} />
    </div>
    <ChevronRight aria-hidden size={16} />
  </a>;
}

function AnalysisRecord({ visible, ...props }: RowProps & { visible: boolean }) {
  const { api, task } = props;
  const load = useCallback(async (signal: AbortSignal) => {
    if (!visible || !task.job_id) return null;
    const { job } = await api.adminAiJobStatus(task.job_id, signal);
    return job.id === task.job_id && job.bookId === task.book_id && job.targeted ? job : null;
  }, [api, task.job_id, task.book_id, visible]);
  const { data } = useAiRead(load, '无法读取分析范围。');
  return <RecordRow {...props} name={data?.mode === 'rebuild' ? '重新分析章节' : taskKinds.analysis} scope={data ? analysisScope(data) : ''} />;
}
function AudioRecord({ visible = true, ...props }: RowProps & { visible?: boolean }) {
  const { api, task, book } = props;
  const load = useCallback(async () => {
    if (!visible) return undefined;
    const job = await api.adminAudioJob(task.job_id!);
    return job.id === task.job_id && job.book_id === task.book_id ? job : undefined;
  }, [api, task.job_id, task.book_id, visible]);
  const { data } = useAiRead(load, '暂时无法读取任务范围。');
  const { range } = useAudioRange(api, book, data);
  return <RecordRow {...props} name={data && audioJobName(data)} scope={range} />;
}
function useImportedRange({ api, book, task }: RecordProps, visible = true) {
  const load = useCallback((signal: AbortSignal) => {
    if (!visible || !book || task.status !== 'ready' || !['import', 'cleanup'].includes(task.category) ||
        (book.content_version != null && task.content_version != null && book.content_version !== task.content_version)) return Promise.resolve(null);
    return wholeBookRange(api, book.id, signal, task.content_version);
  }, [api, book, task.status, task.category, task.content_version, visible]);
  return useAiRead(load, '无法核对导入章节。').data;
}
function ImportRecord({ visible, ...props }: RowProps & { visible: boolean }) {
  const range = useImportedRange(props, visible);
  // A delayed directory response must not insert a progress bar above the visible rows.
  const count = props.book?.content_version === props.task.content_version ? props.book?.chapter_count : undefined;
  return <RecordRow {...props} completed={count ?? undefined} scope={range ? `${range.title} · 共 ${range.count} 章` : ''} />;
}

// Resolve extra details only as the row approaches the viewport.
function HistoryRecord({ layout, ...props }: RowProps & { layout?: HistoryMeasure }) {
  const row = useRef<HTMLLIElement>(null);
  const measure = layout?.measure;
  const attach = useCallback((node: HTMLLIElement | null) => {
    row.current = node;
    measure?.(node);
  }, [measure]);
  const audio = props.task.operation === 'audio' && !!props.task.job_id;
  const imported = ['import', 'cleanup'].includes(props.task.category) && props.task.status === 'ready';
  const analysis = props.task.operation === 'analysis' && !!props.task.job_id;
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || (!audio && !imported && !analysis) || !row.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setVisible(true);
    }, { rootMargin: '300px' });
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [audio, imported, analysis, visible]);
  return <li ref={attach} data-index={layout?.index} style={layout && { transform: `translateY(${layout.start}px)` }}>
    {audio ? <AudioRecord {...props} visible={visible} />
      : analysis ? <AnalysisRecord {...props} visible={visible} />
      : imported ? <ImportRecord {...props} visible={visible} /> : <RecordRow {...props} />}
  </li>;
}

// The reprocess endpoint returns the latest request for a book, which may have replaced this row.
function ReprocessLink({ api, task }: RecordProps) {
  const bookId = task.book_id!;
  const load = useCallback(async () => {
    const job = await api.getChapterReprocess(bookId);
    if (!job || `reprocess:${job.id}` !== task.id) return null;
    const ordinal = job.start + job.completed;
    return Number.isSafeInteger(ordinal) && ordinal >= 1 && ordinal <= job.end ? chapterHref(bookId, ordinal) : null;
  }, [api, bookId, task.id]);
  const read = useAiRead(load, '无法定位待处理章节。');
  if (!read.data) return <><TaskFeedback {...read} />{read.data === null && <a href={bookHref(bookId)}>查看本书章节</a>}</>;
  return <a href={read.data}>{task.status === 'awaiting_confirmation' ? '前往确认' : '前往章节重新处理'}</a>;
}

function ReprocessDetail({ api, task, book, refresh, disabled }: RecordProps & { refresh: () => Promise<void>; disabled: boolean }) {
  const bookId = task.book_id;
  const load = useCallback(async () => bookId ? api.getChapterReprocess(bookId) : null, [api, bookId]);
  const read = useAiRead(load, '暂时无法读取章节更新任务。', pollReprocess);
  const job = read.data;
  const latestMatches = !!job && `reprocess:${job.id}` === task.id;
  const mode = job?.mode;
  const current = book && latestMatches && (book.content_version == null || book.content_version === task.content_version);
  const retry = current && job.status === 'failed' && ['failed', 'awaiting_confirmation'].includes(task.status)
    && (mode === 'update' || mode === 'audio');
  const cancel = current && task.status !== 'awaiting_confirmation' && ['running', 'waiting', 'failed'].includes(job.status);
  const actions: AudioJobAction[] = current && task.job_id ? task.actions?.filter(action => action === 'pause' || action === 'resume') ?? [] : [];
  if (retry) actions.push('retry');
  if (cancel) actions.push('cancel');
  const act = async (action: AudioJobAction) => {
    if (!bookId || !current || !actions.includes(action)) return;
    const origin = window.location.hash;
    const verify = async (statuses: string[]) => {
      const latest = await api.getChapterReprocess(bookId);
      if (latest?.id !== job.id || !statuses.includes(latest.status) || origin !== window.location.hash) {
        throw new ApiError(409, 'Reprocess task changed');
      }
    };
    if (action === 'cancel') {
      await verify(['running', 'waiting', 'failed']);
      await api.cancelChapterReprocess(bookId, job.id);
    }
    if ((action === 'pause' || action === 'resume') && task.job_id) await api.adminAudioJobAction(task.job_id, action);
    if (action === 'retry' && retry) {
      const input = { start: job.start, end: job.end, mode, force: Boolean(job.force) } as const;
      await verify(['failed']);
      await api.previewChapterReprocess(bookId, input);
      await verify(['failed']);
      await api.startChapterReprocess(bookId, { ...input, confirm: true });
    }
  };
  const { titles, loading } = useAdminChapterTitles(api, bookId ?? '', current ? [job.start, job.end] : []);
  const range = current ? loading ? '正在读取章名…' : chapterRangeTitle(titles, job)
    : task.progress ? `共 ${task.progress.total} 章` : undefined;
  const ordinal = current ? task.status === 'ready' ? job.start : job.start + job.completed : null;
  const analysis = mode === 'analysis';
  const name = !latestMatches ? operations.chapter_reprocess : analysis ? job.start === job.end ? '单章重新分析' : '多章重新分析'
    : mode === 'audio' ? '章节音频更新' : '分析并更新音频';
  const source = bookId && (ordinal && Number.isSafeInteger(ordinal) && job && ordinal >= 1 && ordinal <= job.end
    ? <TaskDestination name={task.status === 'awaiting_confirmation' ? '前往确认' : task.status === 'ready' ? analysis ? '查看章节分析' : '播放章节录音' : '查看源章节'}
      href={chapterHref(bookId, ordinal, analysis ? 'analysis' : 'audio')} icon={<ListChecks size={16} />} />
    : <TaskDestination name='查看本书章节' href={bookHref(bookId)} icon={<ListChecks size={16} />} />);
  const reload = async () => { await Promise.all([refresh(), read.refresh()]); };
  return <>
    <TaskFeedback {...read} />
    <TaskDetail name={name} title={taskTitle(task) || categories[task.category]} kind={analysis ? '分析' : categories[task.category]}
      status={task.status} reason={reasonFor(task)} retryAt={task.retry_at} range={range} progress={task.progress}
      note={read.data !== undefined && !current ? '原任务已被替换或书籍已不可用，仅可查看记录。' : undefined}
      actions={actions} act={act} refresh={reload} disabled={disabled || read.loading || !!read.error} source={source}>
      {task.job_id && <><dt>当前阶段</dt><dd>音频合成</dd></>}
      {analysis && current && bookId && job.status === 'failed' && <><dt>重新分析</dt><dd>
        <a href={`${taskHref('analysis', bookId)}?start=${job.start}&end=${job.end}`}>核对原范围</a>
      </dd></>}
      <dt>更新时间</dt><dd><AiTime value={task.updated_at} /></dd>
    </TaskDetail>
  </>;
}
const pollReprocess = (job: Awaited<ReturnType<PrivateBookshelfApi['getChapterReprocess']>>) =>
  pollVisible() && !!job && ['running', 'waiting'].includes(job.status);

function RecordDetail(props: RecordProps) {
  const { task, book } = props;
  const range = useImportedRange(props);
  const preview = ['previewing', 'publishing', 'invalid_preview', 'awaiting_confirmation'].includes(task.operation);
  const reclaim = task.category === 'reclaim';
  const href = reclaim ? task.operation === 'audio_reclaim' ? '#storage' : '#audit' : preview
    ? task.category === 'cleanup' && book ? `#books/${encodeURIComponent(book.id)}/versions` : '#upload'
    : book ? bookHref(book.id) : undefined;
  const source = reclaim ? task.operation === 'audio_reclaim' ? '存储空间' : '操作记录' : preview ? '返回预览' : task.category === 'import' ? '查看导入书籍' : '查看书籍';
  const format = formatOf(task, book);
  const retrying = automaticReclaimRetry(task);
  return <TaskDetail name={operations[task.operation]} title={taskTitle(task) || categories[task.category]} kind={categories[task.category]}
    status={task.status} statusLabel={retrying ? '系统自动处理' : undefined} reason={reasonFor(task)} retryAt={task.retry_at}
    note={retrying ? '系统回收遇到临时问题，会继续自动重试，无需手动处理。如果持续出现，请检查服务器磁盘空间和阅读文件目录权限。' : resultOf(task) || undefined}
    range={range ? `${range.title} · 共 ${range.count} 章` : undefined}
    progress={task.progress ?? (range ? { completed: range.count, total: range.count } : undefined)}
    source={href && <TaskDestination href={href} name={source} icon={<ListChecks size={16} />}>
        {[book?.title, range?.first].filter(Boolean).join(' · ')}
      </TaskDestination>}>
    {format && <><dt>文件格式</dt><dd>{format}</dd></>}
    <dt>更新时间</dt><dd><AiTime value={task.updated_at} /></dd>
  </TaskDetail>;
}

type TaskLookup = { task?: AdminTask; active?: boolean };

function TaskRouteDetail({ api, load, books, search, id }: Props & { id: string }) {
  const filters = parseFilters(search);
  const { view, category, status, book, page } = filters;
  const trail = [...new Set(taskParams(search).getAll('return_task').filter(value => validId(value) && value !== id))];
  const previous = trail.at(-1);
  const fromHistory = view === 'history' && !previous;
  const lookup = useCallback(async (signal: AbortSignal): Promise<TaskLookup> => {
    const draft = id.startsWith('draft:');
    if (!fromHistory && (draft || validBlockerId(id))) {
      const active = await load({ view: 'active', blocked_by: draft ? undefined : id });
      signal.throwIfAborted();
      const task = active.tasks.find(entry => entry.id === id);
      if (task || draft) return { task, active: !!task };
      if (id.startsWith('audio:') || id.startsWith('ai:')) return {};
    }
    if (fromHistory) {
      const batch = await locateHistory(load, { view: 'history', category, status, book_id: book, offset: (page - 1) * PAGE_SIZE }, signal, id);
      return { task: batch.tasks.find(entry => entry.id === id) };
    }
    const query: AdminTaskQuery = { view: 'history', offset: 0, limit: PAGE_SIZE };
    const history = await load(query);
    signal.throwIfAborted();
    const task = history.tasks.find(entry => entry.id === id);
    if (task || search || !history.next_offset) return { task };
    // Old links lack pagination context. Keep the fallback bounded.
    const next = await load({ ...query, offset: history.next_offset });
    signal.throwIfAborted();
    return { task: next.tasks.find(entry => entry.id === id) };
  }, [load, id, fromHistory, category, status, book, page, search]);
  const read = useAiRead(lookup, '无法读取任务详情。', pollTask);
  const task = read.data?.task;
  const back = previous ? detailHref(previous, filters, trail.slice(0, -1)) : tasksHref({ ...filters, page: filters.returnPage ?? page });
  const blockers = task ? blockerIds(task).map(blocker => {
    const existing = trail.indexOf(blocker);
    return { id: blocker, href: detailHref(blocker, filters, existing >= 0 ? trail.slice(0, existing) : [...trail, id]) };
  }) : [];
  const currentBook = books.find(entry => entry.id === task?.book_id);
  let detail;
  if (task?.job_id && task.book_id && (task.operation === 'audio' || task.operation === 'reading_analysis')) {
    detail = <AdminAudioJobs api={api} books={books} initialBookId={task.operation === 'reading_analysis' ? task.book_id : undefined} jobId={task.job_id} />;
  } else if (task?.job_id && task.operation === 'analysis') {
    detail = <AnalysisDetail api={api} books={books} jobId={task.job_id} />;
  } else if (task?.operation === 'chapter_reprocess') {
    detail = <ReprocessDetail api={api} task={task} book={currentBook} refresh={read.refresh} disabled={read.loading || !!read.error} />;
  } else if (task) {
    detail = <RecordDetail api={api} task={task} book={currentBook} />;
  } else if (read.data && id.startsWith('audio:')) {
    detail = <AdminAudioJobs api={api} books={books} jobId={id.slice('audio:'.length)} />;
  } else if (read.data && id.startsWith('ai:')) {
    detail = <AnalysisDetail api={api} books={books} jobId={id.slice('ai:'.length)} />;
  } else {
    detail = <><AdminTitle title='任务详情' />{read.data && <AdminEmpty>{fromHistory ? <>
      任务列表已变化，未找到这条记录。<Button className='pbs-admin-button' disabled={read.loading} onClick={() => void read.refresh()}>刷新</Button>
    </> : '任务不存在或已失效。'}</AdminEmpty>}</>;
  }
  return <TaskPage>
    <nav aria-label='任务导航'><a className='pbs-admin-button pbs-task-back' href={back} onClick={event => returnFromForm(event, api)}>
      <ChevronLeft aria-hidden size={16} />{previous ? '返回原任务' : '返回任务列表'}
    </a></nav>
    <TaskFeedback {...read} />
    <TaskDetailNavigation.Provider value={{ blockers }}>{detail}</TaskDetailNavigation.Provider>
  </TaskPage>;
}
const pollVisible = () => document.visibilityState === 'visible';
const pollTask = ({ active, task }: TaskLookup) => pollVisible() && !!active && !!task
  && ['running', 'queued', 'waiting', 'paused', 'awaiting_confirmation'].includes(task.status);

function RunningSummary({ summary }: { summary: AdminTaskSummary }) {
  return <dl className='pbs-admin-panel pbs-task-counts' aria-label='全站运行摘要'>
    <div><dt>后台合成</dt><dd>{summary.workers_used} / {summary.workers_limit}</dd></div>
    <div><dt>进行中</dt><dd>{summary.running_count}</dd></div>
    <div><dt>排队中</dt><dd>{summary.queued_count}</dd></div>
    <div><dt>实时合成占用</dt><dd>{summary.immediate_active_count}</dd></div>
  </dl>;
}

// Only the book projection distinguishes automatic replenishment from a manual range.
// Share simultaneous lookups and discard the chapter grid immediately after extracting the labels.
function bookLabels(api: PrivateBookshelfApi) {
  const pending = new Map<string, Promise<ActiveTaskSummary[]>>();
  return (bookId: string) => {
    let request = pending.get(bookId);
    if (!request) {
      request = api.adminTaskBooks({ book_id: bookId })
        .then(page => page.books.find(book => book.book_id === bookId)?.active_tasks ?? [])
        .finally(() => pending.delete(bookId));
      pending.set(bookId, request);
    }
    return request;
  };
}
function ActiveRecord({ labels, refresh, disabled, ...props }: RowProps & {
  labels: ReturnType<typeof bookLabels>; refresh: () => Promise<void>; disabled: boolean;
}) {
  const { api, task, book } = props;
  const { book_id, job_id, operation, status } = task;
  const load = useCallback(async () => {
    if (!book_id || (task.category !== 'audio' && task.category !== 'ai')) return null;
    return (await labels(book_id)).find(entry => entry.id === task.id) ?? null;
  }, [labels, book_id, task.id, task.category]);
  const { data, loading } = useAiRead(load, '无法读取任务范围。');
  const parent = operation === 'chapter_reprocess';
  const name = parent ? operations.chapter_reprocess : data ? taskKinds[data.kind] : operations[operation];
  const actions = task.actions?.filter(action => operation === 'audio' || (parent && status !== 'awaiting_confirmation' && status !== 'failed'
    && (action === 'pause' || action === 'resume')));
  const stage = parent && job_id ? '音频合成' : '';
  const scope = [data?.range_label, stage].filter(Boolean).join(' · ');
  const blockers = blockerIds(task);
  const requiresChapter = parent && book_id && (status === 'awaiting_confirmation' || status === 'failed');
  const canAct = job_id && book && (book.content_version == null || book.content_version === task.content_version) && !!actions?.length;
  return <article className='pbs-task-entry' aria-label={`${name} · ${taskTitle(task)}`}>
    {!data && !loading && operation === 'audio' && job_id ? <AudioRecord {...props} /> : <RecordRow {...props} name={name} scope={scope} />}
    {(!!blockers.length || requiresChapter || canAct) && <div className='pbs-task-controls'>
      {!!blockers.length && <a href={tasksHref({ blocked_by: blockers.join(',') })}>查看阻塞任务</a>}
      {requiresChapter && <ReprocessLink {...props} />}
      {canAct && <TaskActions key={job_id} compact name={name} title={taskTitle(task)} kind='语音' status={status}
        range={scope} actions={actions} disabled={disabled} refresh={refresh}
        act={action => api.adminAudioJobAction(job_id, action)} />}
    </div>}
  </article>;
}

function changeFilters(filters: Filters, next: Partial<Filters>) {
  window.location.hash = tasksHref({ ...filters, page: 1, ...next });
}

function TaskBookFilter({ books, filters }: { books: AdminBook[]; filters: Filters }) {
  const { book } = filters;
  return <Select aria-label='按书筛选' value={book ?? ''} onChange={event => changeFilters(filters, { book: event.target.value })}>
    <option value=''>全部书籍</option>
    {book && !books.some(entry => entry.id === book) && <option value={book}>{book}</option>}
    {books.map(entry => <option key={entry.id} value={entry.id}>
      {filters.view === 'active' && book === entry.id ? `筛选书籍 · ${entry.title}` : entry.title}
    </option>)}
  </Select>;
}

function ActiveTasks({ api, load, books, filters }: Props & { filters: Filters }) {
  const { book, blocked_by } = filters;
  const loadPage = useCallback(async () => pollVisible() ? load({ view: 'active', book_id: book, blocked_by }) : null,
    [load, book, blocked_by]);
  const read = useAiRead(loadPage, '暂时无法读取任务。', pollVisible);
  const { refresh } = read;
  useEffect(() => {
    const resume = () => { if (pollVisible()) void refresh(); };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [refresh]);
  const labels = useMemo(() => bookLabels(api), [api]);
  const byId = new Map(books.map(entry => [entry.id, entry]));
  const { data } = read;
  const rows: (AdminTask | AdminTaskStatus)[] = [];
  for (const status of groups) {
    const tasks = data?.tasks.filter(task => task.status === status || (status === 'queued' && task.status === 'waiting')
      || (status === 'failed' && task.status === 'partial'));
    if (tasks?.length) {
      rows.push(status);
      for (const task of tasks) rows.push(task);
    }
  }
  const keyOf = (row: typeof rows[number]) => typeof row === 'string' ? row : row.id;
  const render = (row: typeof rows[number]) => typeof row === 'string' ? <h2 className='pbs-task-group'>{taskStatuses[row]}</h2>
    : <ActiveRecord api={api} task={row} href={detailHref(row.id, filters)} book={byId.get(row.book_id ?? '')} labels={labels}
      disabled={read.loading || !!read.error} refresh={read.refresh} />;
  return <div className='pbs-admin-stack'>
    {data && 'summary' in data && <RunningSummary summary={data.summary} />}
    <div className='pbs-task-filters pbs-task-active-filters'>
      <TaskBookFilter books={books} filters={filters} />
      {(book || blocked_by) && <a href={tasksHref()}>清除筛选</a>}
    </div>
    {blocked_by && <small className='pbs-task-filter-note'>仅显示指定的阻塞任务（{blocked_by.split(',').length} 项）</small>}
    <TaskFeedback {...read} />
    {data && !rows.length && <AdminEmpty>{blocked_by ? <>
      <span>{book ? '所选书籍没有匹配的阻塞任务' : '阻塞任务已结束或不存在'}</span> · <a href={tasksHref()}>查看全部进行中任务</a>
    </> : book ? '所选书籍暂无进行中的任务。' : '暂无进行中的任务。'}</AdminEmpty>}
    {rows.length > 12 ? <TaskRows items={rows} keyOf={keyOf} render={render} estimate={176} fit />
      : rows.map(row => <div key={keyOf(row)}>{render(row)}</div>)}
  </div>;
}

function TaskHistory({ api, load, books, filters, position }: Props & { filters: Filters; position: HistoryReturn }) {
  const mobile = useAdminMobile();
  const { category, status, book, page } = filters;
  const query = useMemo(() => ({ view: 'history' as const, category, status, book_id: book, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
    [category, status, book, page]);
  const byId = new Map(books.map(entry => [entry.id, entry]));
  const change = (next: Partial<Filters>) => changeFilters(filters, next);
  const empty = <AdminEmpty>{mobile && page > 1 ? <>当前页没有记录。<a href={tasksHref({ ...filters, page: 1 })}>返回最新记录</a></> : category || status || book ? <>没有匹配任务。<a href={tasksHref({ view: 'history' })}>清除筛选</a></> : '暂无任务记录。'}</AdminEmpty>;
  const queue = ({ reading_file_queue: info }: AdminTaskPage) => !book && info && info.pending > 0 && <small>
    {info.pending} 个阅读文件待回收{info.due > 0 ? `，其中 ${info.due} 个已到检查时间` : info.next_eligible_at && <>，最早检查时间 <AiTime value={info.next_eligible_at} /></>}
  </small>;
  return <section className='pbs-admin-stack' aria-label='任务记录' data-managed-scroll={mobile || undefined}>
    <div className='pbs-task-filters'>
      <Select aria-label='任务状态' value={status ?? ''} onChange={event => change({ status: historyStatuses.find(value => value === event.target.value) })}>
        <option value=''>全部状态</option>
        {historyStatuses.map(key => <option key={key} value={key}>{key === 'failed' ? '未成功' : taskStatuses[key]}</option>)}
      </Select>
      <Select aria-label='按类型筛选' value={category ?? ''} onChange={event => change({ category: event.target.value as AdminTaskCategory })}>
        <option value=''>全部类型</option>
        {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
      <TaskBookFilter books={books} filters={filters} />
    </div>
    {mobile ? <AdminTaskHistoryMobile entry={tasksHref(filters)} position={position} query={query} load={load} empty={empty} queue={queue}
      render={({ task, offset }, layout) => <HistoryRecord key={task.id} task={task} api={api} layout={layout} book={byId.get(task.book_id ?? '')}
        href={detailHref(task.id, { ...filters, page: Math.floor(offset / PAGE_SIZE) + 1, returnPage: page })} />} />
      : <DesktopHistory query={query} load={load} page={page} change={change} empty={empty} queue={queue}
        render={task => <HistoryRecord key={task.id} task={task} api={api} href={detailHref(task.id, filters)} book={byId.get(task.book_id ?? '')} />} />}
  </section>;
}

function DesktopHistory({ query, load, page, change, render, empty, queue }: {
  query: AdminTaskQuery; load: Props['load']; page: number; change: (next: Partial<Filters>) => void;
  render: (task: AdminTask) => React.ReactNode; empty: React.ReactNode; queue: (batch: AdminTaskPage) => React.ReactNode;
}) {
  const loadPage = useCallback(() => load(query), [load, query]);
  const read = useAiRead(loadPage, '暂时无法读取任务。');
  const { data } = read;
  return <>
    <TaskFeedback {...read} />
    {data && (data.tasks.length ? <ul className='pbs-task-history'>{data.tasks.map(render)}</ul> : empty)}
    {(page > 1 || data?.next_offset != null) && <div className='pbs-admin-actions pbs-task-pagination' role='group' aria-label='任务分页'>
      <Button className='pbs-admin-button' disabled={read.loading || page === 1} onClick={() => change({ page: page - 1 })}>上一页</Button>
      <span>第 {page} 页</span>
      <Button className='pbs-admin-button' disabled={read.loading || data?.next_offset == null} onClick={() => change({ page: page + 1 })}>下一页</Button>
    </div>}
    {data && queue(data)}
  </>;
}

function TaskList(props: Props & { position: HistoryReturn }) {
  const filters = parseFilters(props.search);
  const selected = filters.book ? props.books.find(book => book.id === filters.book) : props.books.find(book => book.enabled);
  const query = tasksHref(filters).slice('#tasks?'.length);
  const actions = (['analysis', 'fill'] as const).map(mode => {
    const name = mode === 'analysis' ? taskKinds.analysis : taskKinds.targeted;
    const Icon = mode === 'analysis' ? ScanText : Headphones;
    return selected ? <a key={mode} href={`${taskHref(mode, selected.id)}?${query}`} onClick={event => {
      props.position.rememberList?.();
      openTaskForm(event, props.api, mode);
    }} ref={link => {
      const origin = taskOrigin(props.api);
      if (!link || origin?.trigger !== mode) return;
      const frame = requestAnimationFrame(() => restoreTaskTrigger(link, origin.offset));
      return () => cancelAnimationFrame(frame);
    }}><Icon aria-hidden size={16} />{name}</a> : <Button key={mode} disabled>{name}</Button>;
  });
  return <TaskPage>
    <AdminTitle title='任务' actions={actions} />
    <TabGroup className='pbs-admin-stack' selectedIndex={filters.view === 'active' ? 0 : 1}
      onChange={index => { window.location.hash = tasksHref({ view: index ? 'history' : 'active', book: filters.book }); }}>
      <TabList className='pbs-task-tabs' aria-label='任务视图'><Tab>进行中</Tab><Tab>历史记录</Tab></TabList>
      <TabPanels>
        <TabPanel><ActiveTasks key={props.search} {...props} filters={filters} /></TabPanel>
        <TabPanel><TaskHistory key={props.search} {...props} filters={filters} /></TabPanel>
      </TabPanels>
    </TabGroup>
  </TaskPage>;
}

export function AdminTasks(props: Props) {
  const { api, books, route = 'tasks' } = props;
  const [, page, arg, extra] = route.split('/');
  let id = '';
  try { id = decodeURIComponent(arg ?? ''); } catch { /* malformed link */ }
  const position = useMemo<HistoryReturn>(() => ({}), [api]);
  if (!page) return <TaskList {...props} position={position} />;
  if (page === 'analysis' || page === 'fill') {
    const params = taskParams(props.search);
    const filters = params.has('view') ? parseFilters(props.search) : undefined;
    const ordinal = (name: string) => {
      const values = params.getAll(name);
      const value = values.length === 1 ? values[0]! : '';
      return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
    };
    const start = ordinal('start');
    const end = ordinal('end');
    const initialRange = start && end && start <= end ? { start, end } : undefined;
    if (page === 'analysis' && (params.has('start') || params.has('end')) && !initialRange) {
      return <TaskPage><AdminEmpty>章节范围无效，请重新选择。</AdminEmpty><a href={taskHref('analysis', id)}>重新选择</a></TaskPage>;
    }
    return <AdminAudioForm key={`${route}?${props.search}`} api={api} books={books} mode={page} initialBookId={id}
      source={filters && tasksHref(filters)} initialRange={initialRange} onSubmitted={(book, taskId) => {
        if (taskId) showAcceptedTask(api, detailHref(taskId, filters ?? { book }));
        else window.location.hash = tasksHref({ book });
      }} />;
  }
  if (page === 'detail' && extra === undefined && validId(id)) {
    if (!props.search && id.startsWith('ai:') && validBlockerId(id)) return <AnalysisDetail key={id} api={api} books={books} jobId={id.slice(3)} />;
    if (!/^(audio|ai|reading|reprocess):/u.test(id) || validBlockerId(id)) return <TaskRouteDetail key={`${id}?${props.search}`} {...props} id={id} />;
  }
  return <TaskPage><AdminEmpty>任务不存在。</AdminEmpty><a href={tasksHref(parseFilters(props.search))}>返回任务列表</a></TaskPage>;
}
