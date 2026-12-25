import { Button, Select, Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/react';
import { ListChecks, ScanText } from 'lucide-react';
import { useCallback, useEffect, useMemo } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type {
  ActiveTaskPage, ActiveTaskSummary, AdminTask, AdminTaskCategory, AdminTaskPage, AdminTaskQuery, AdminTaskStatus, AdminTaskSummary,
} from '@/services/privateBookshelf/adminTasks';
import { AiTime, useAiRead } from './AdminAiState';
import { AdminAudioForm, wholeBookRange } from './AdminAudioForm';
import { AdminAudioJobs, audioJobName, useAudioRange } from './AdminAudioJobs';
import { AudioProgress, audioJobsHref, bookHref, chapterHref, TaskDestination, taskHref, TaskLink, TaskPage, taskReason, TaskRetryTime, TaskRows, tasksHref } from './AdminAudioUi';
import { AnalysisDetail, needsAttention, TaskActions, TaskDetail, TaskFeedback, taskStatuses } from './AdminTaskDetail';
import { AdminEmpty, AdminTitle } from './AdminUi';

const PAGE_SIZE = 30;
const categories = {
  audio: '语音', ai: '分析', import: '导入', cleanup: '正文清理', reclaim: '文件回收',
} satisfies Record<AdminTaskCategory, string>;
const operations = {
  previewing: '生成预览', publishing: '保存正文', invalid_preview: '检查预览', awaiting_confirmation: '确认预览',
  imported: '导入书籍', revision: '更新正文', restore: '恢复正文', analysis: '分析章节', reading_analysis: '分析章节',
  audio: '生成音频', chapter_reprocess: '章节音频更新', reading_reclaim: '回收阅读文件', audio_reclaim: '回收录音',
} satisfies Record<AdminTask['operation'], string>;
const taskKinds = {
  replenishment: '自动补货', regeneration: '角色重录', targeted: '范围补齐', plan_diff: '章节音频更新',
  chapter_reprocess: operations.chapter_reprocess, analysis: operations.analysis, reading_analysis: operations.reading_analysis,
} satisfies Record<ActiveTaskSummary['kind'], string>;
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
function parseFilters(search = '') {
  // URLSearchParams decodes once. Reject malformed escapes before its forgiving UTF-8 conversion.
  const params = new URLSearchParams(search.split('&').filter((pair) => {
    try { decodeURIComponent(pair); return true; } catch { return false; }
  }).join('&'));
  const single = (key: string) => params.getAll(key).length === 1 ? params.get(key)! : '';
  const view = single('view') === 'history' ? 'history' : 'active';
  const book = single('book');
  const ids = single('blocked_by');
  const category = single('category');
  const status = single('status');
  const page = single('page');
  return {
    view, book: validId(book) ? book : undefined,
    blocked_by: view === 'active' && ids.split(',').every(id => validId(id) && /^(audio|ai|reading|reprocess):.+$/u.test(id)) ? ids : undefined,
    category: Object.hasOwn(categories, category) ? category as AdminTaskCategory : undefined,
    status: historyStatuses.find(value => value === status),
    page: /^[1-9]\d*$/.test(page) && Number.isSafeInteger((Number(page) - 1) * PAGE_SIZE) ? Number(page) : 1,
  } as const;
}
type Filters = ReturnType<typeof parseFilters>;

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
function recordHref(task: AdminTask) {
  if ((task.operation === 'audio' || task.operation === 'reading_analysis') && task.book_id && task.job_id) {
    return audioJobsHref(task.book_id, task.job_id);
  }
  return taskHref('detail', task.operation === 'analysis' && task.job_id ? `ai:${task.job_id}` : task.id);
}

type RecordProps = { task: AdminTask; book?: AdminBook; api: PrivateBookshelfApi };
function RecordRow({ task, book, name, scope, completed, href }: RecordProps & { name?: string; scope?: string; completed?: number; href?: string }) {
  const partial = task.operation === 'analysis' && task.status === 'ready' && task.progress && task.progress.completed < task.progress.total;
  const progress = task.progress ?? (completed ? { completed, total: completed } : undefined);
  const retrying = automaticReclaimRetry(task);
  const summary = retrying ? '系统会自动重试，无需手动处理'
    : scope || resultOf(task) || formatOf(task, book) || (progress && progress.total > 0 ? `共 ${progress.total} 章` : '');
  const reason = reasonFor(task);
  const blocked = !!task.blocked_by_ids?.length;
  const status = partial ? '已按需准备' : retrying ? '系统自动处理' : task.status === 'waiting' ? '等待中' : taskStatuses[task.status];
  return <TaskLink href={href ?? recordHref(task)} name={name ?? operations[task.operation]} title={taskTitle(task)}
    status={status} active={task.status === 'ready'}
    warning={needsAttention(task.status, task.reason)} summary={summary || (!task.book_title && <AiTime value={task.updated_at} />)}>
    {progress && <AudioProgress {...progress} compact />}
    {blocked && <small className='pbs-task-alert'>等待阻塞任务释放占用。</small>}
    {reason && <small className='pbs-task-alert'>{blocked ? `上次等待原因 · ${reason}` : reason}</small>}
    <TaskRetryTime value={task.retry_at} paused={task.status === 'paused'} />
  </TaskLink>;
}

// History has no per-book active projection. Only resolve audio details for mounted rows.
function AudioRecord(props: RecordProps & { showProgress?: boolean }) {
  const { api, task, book } = props;
  const load = useCallback(async () => {
    const job = await api.adminAudioJob(task.job_id!);
    return job.id === task.job_id && job.book_id === task.book_id ? job : undefined;
  }, [api, task.job_id, task.book_id]);
  const { data } = useAiRead(load, '暂时无法读取任务范围。');
  const { range } = useAudioRange(api, book, data);
  const progress = props.showProgress && task.progress;
  const scope = [range, progress && `${progress.completed} / ${progress.total} 章`].filter(Boolean).join(' · ');
  return <RecordRow {...props} name={data && audioJobName(data)} scope={scope} />;
}
function useImportedRange({ api, book, task }: RecordProps) {
  const load = useCallback((signal: AbortSignal) => {
    if (!book || task.status !== 'ready' || !['import', 'cleanup'].includes(task.category) ||
        (book.content_version != null && task.content_version != null && book.content_version !== task.content_version)) return Promise.resolve(null);
    return wholeBookRange(api, book.id, signal, task.content_version);
  }, [api, book, task.status, task.category, task.content_version]);
  return useAiRead(load, '无法核对导入章节。').data;
}
function ImportRecord(props: RecordProps) {
  const range = useImportedRange(props);
  return <RecordRow {...props} completed={range?.count} scope={range ? `${range.title} · 共 ${range.count} 章` : undefined} />;
}
function TaskRecord(props: RecordProps) {
  if (props.task.operation === 'audio' && props.task.job_id) return <AudioRecord {...props} />;
  if (props.task.category === 'import' || props.task.category === 'cleanup') return <ImportRecord {...props} />;
  return <RecordRow {...props} />;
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

function ReprocessDetail({ api, task, book, refresh }: RecordProps & { refresh: () => Promise<void> }) {
  const bookId = task.book_id;
  const reprocessId = task.id.startsWith('reprocess:') ? task.id.slice('reprocess:'.length) : undefined;
  const load = useCallback(async () => bookId ? api.getChapterReprocess(bookId) : null, [api, bookId]);
  const read = useAiRead(load, '暂时无法读取章节更新任务。');
  const job = read.data;
  const latestMatches = !!job && `reprocess:${job.id}` === task.id;
  const canRetry = !!bookId && latestMatches && (task.status === 'failed' || task.status === 'awaiting_confirmation')
    && (job.mode === 'update' || job.mode === 'analysis' || job.mode === 'audio');
  const canCancel = !!bookId && (task.status === 'failed' || task.status === 'running' || task.status === 'waiting');
  const actions: ('retry' | 'cancel')[] = [...(canRetry ? ['retry' as const] : []), ...(canCancel ? ['cancel' as const] : [])];
  const act = async (action: 'pause' | 'resume' | 'retry' | 'cancel') => {
    if (!bookId) return;
    if (action === 'cancel') {
      await api.cancelChapterReprocess(bookId, reprocessId);
      return;
    }
    if (action === 'retry' && job) {
      const mode = job.mode;
      if (mode === 'update' || mode === 'analysis' || mode === 'audio') {
        const input: { start: number; end: number; mode: 'update' | 'analysis' | 'audio'; force: boolean } = {
          start: job.start, end: job.end, mode, force: Boolean(job.force),
        };
        await api.previewChapterReprocess(bookId, input);
        await api.startChapterReprocess(bookId, { ...input, confirm: true });
      }
    }
  };
  const range = latestMatches ? (job.start === job.end ? `第 ${job.start} 章` : `第 ${job.start}–${job.end} 章 · 共 ${job.end - job.start + 1} 章`)
    : task.progress ? `共 ${task.progress.total} 章` : undefined;
  const reload = async () => { await Promise.all([refresh(), read.refresh()]); };
  return <TaskDetail name={operations[task.operation]} title={taskTitle(task) || categories[task.category]} kind={categories[task.category]}
    status={task.status} reason={reasonFor(task)} retryAt={task.retry_at} range={range} progress={task.progress}
    actions={actions} act={act} refresh={reload} disabled={read.loading}
    source={bookId ? <ReprocessLink api={api} task={task} book={book} /> : undefined}>
    <dt>更新时间</dt><dd><AiTime value={task.updated_at} /></dd>
  </TaskDetail>;
}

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
    source={task.operation === 'chapter_reprocess' && task.status === 'failed' && task.book_id ? <ReprocessLink {...props} />
      : href && <TaskDestination href={href} name={source} icon={<ListChecks size={16} />}>
        {[book?.title, range?.first].filter(Boolean).join(' · ')}
      </TaskDestination>}>
    {format && <><dt>文件格式</dt><dd>{format}</dd></>}
    <dt>更新时间</dt><dd><AiTime value={task.updated_at} /></dd>
  </TaskDetail>;
}

function HistoryDetail({ api, load, books, id }: Props & { id: string }) {
  const lookup = useCallback(async (signal: AbortSignal) => {
    let offset = 0;
    for (;;) {
      const page = await load(id.startsWith('draft:') ? { view: 'active' } : { view: 'history', offset, limit: PAGE_SIZE });
      signal.throwIfAborted();
      const match = page.tasks.find((entry) => entry.id === id);
      if (match || page.next_offset == null || page.next_offset <= offset) return match ?? null;
      offset = page.next_offset;
    }
  }, [load, id]);
  const read = useAiRead(lookup, '无法读取任务详情。', pollPreview);
  const task = read.data;
  if (!task) return <TaskPage><AdminTitle title='任务详情' /><TaskFeedback {...read} />
    {task === null && <AdminEmpty>任务不存在或预览已结束。</AdminEmpty>}<a href='#tasks'>返回任务列表</a></TaskPage>;
  if (task.job_id && task.book_id && (task.operation === 'audio' || task.operation === 'reading_analysis')) {
    return <AdminAudioJobs api={api} books={books} initialBookId={task.book_id} jobId={task.job_id} />;
  }
  if (task.job_id && task.operation === 'analysis') return <AnalysisDetail api={api} books={books} jobId={task.job_id} />;
  if (task.operation === 'chapter_reprocess') return <><TaskFeedback {...read} /><ReprocessDetail api={api} book={books.find((entry) => entry.id === task.book_id)} task={task} refresh={read.refresh} /></>;
  return <><TaskFeedback {...read} /><RecordDetail api={api} book={books.find((entry) => entry.id === task.book_id)} task={task} /></>;
}
const pollVisible = () => document.visibilityState === 'visible';
const pollPreview = (task: AdminTask | null) => pollVisible() && task?.status === 'running' && !task.job_id;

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
function ActiveRecord({ labels, refresh, disabled, ...props }: RecordProps & {
  labels: ReturnType<typeof bookLabels>; refresh: () => Promise<void>; disabled: boolean;
}) {
  const { api, task } = props;
  const { book_id, job_id, operation, progress, blocked_by_ids, status } = task;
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
  const scope = [data?.range_label, stage, progress && `${progress.completed} / ${progress.total} 章`].filter(Boolean).join(' · ');
  return <article className='pbs-admin-stack pbs-task-entry' aria-label={`${name} · ${taskTitle(task)}`}>
    {!data && !loading && operation === 'audio' && job_id ? <AudioRecord {...props} showProgress />
      : <RecordRow {...props} name={name} scope={scope} href={parent && book_id ? bookHref(book_id) : undefined} />}
    <div className='pbs-task-controls'>
      {!!blocked_by_ids?.length && <a href={tasksHref({ blocked_by: blocked_by_ids.join(',') })}>查看阻塞任务</a>}
      {parent && book_id && (status === 'awaiting_confirmation' || status === 'failed') && <ReprocessLink {...props} />}
      {job_id && !!actions?.length && <TaskActions key={job_id} compact name={name} title={taskTitle(task)} kind='语音' status={status}
        range={scope} actions={actions} disabled={disabled} refresh={refresh} uncertain={actions.includes('retry')}
        act={action => api.adminAudioJobAction(job_id, action)} />}
    </div>
  </article>;
}

function ActiveTasks({ api, load, books, filters: { book, blocked_by } }: Props & { filters: Filters }) {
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
    : <ActiveRecord api={api} task={row} book={byId.get(row.book_id ?? '')} labels={labels} disabled={read.loading || !!read.error} refresh={read.refresh} />;
  return <div className='pbs-admin-stack'>
    {data && 'summary' in data && <RunningSummary summary={data.summary} />}
    {(book || blocked_by) && <div className='pbs-task-controls'>
      {book && <span>筛选书籍 · {byId.get(book)?.title ?? book}</span>}
      {blocked_by && <span>仅显示指定的阻塞任务（{blocked_by.split(',').length} 项）</span>}
      <a href={tasksHref()}>清除筛选</a>
    </div>}
    <TaskFeedback {...read} />
    {data && !rows.length && <AdminEmpty>{blocked_by ? <><span>阻塞任务已结束或不存在</span> · <a href={tasksHref()}>查看全部进行中任务</a></>
      : '暂无进行中的任务。'}</AdminEmpty>}
    {rows.length > 12 ? <TaskRows items={rows} keyOf={keyOf} render={render} estimate={176} fit />
      : rows.map(row => <div key={keyOf(row)}>{render(row)}</div>)}
  </div>;
}

function TaskHistory({ api, load, books, filters }: Props & { filters: Filters }) {
  const { category, status, book, page } = filters;
  const offset = (page - 1) * PAGE_SIZE;
  const loadPage = useCallback(() => load({ view: 'history', category, status, book_id: book, limit: PAGE_SIZE, offset }),
    [load, category, status, book, offset]);
  const read = useAiRead(loadPage, '暂时无法读取任务。');
  const { data } = read;
  const queue = data?.reading_file_queue;
  const byId = new Map(books.map(entry => [entry.id, entry]));
  const change = (next: Partial<Filters>) => { window.location.hash = tasksHref({ ...filters, page: 1, ...next }); };
  return <section className='pbs-admin-panel pbs-admin-stack' aria-label='任务记录'>
    <div className='pbs-task-filters'>
      <Select aria-label='任务状态' value={status ?? ''} onChange={event => change({ status: historyStatuses.find(value => value === event.target.value) })}>
        <option value=''>全部状态</option>
        {historyStatuses.map(key => <option key={key} value={key}>{key === 'failed' ? '未成功' : taskStatuses[key]}</option>)}
      </Select>
      <Select aria-label='按类型筛选' value={category ?? ''} onChange={event => change({ category: event.target.value as AdminTaskCategory })}>
        <option value=''>全部类型</option>
        {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
      <Select aria-label='按书筛选' value={book ?? ''} onChange={event => change({ book: event.target.value })}>
        <option value=''>全部书籍</option>
        {book && !byId.has(book) && <option value={book}>{book}</option>}
        {books.map(entry => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
      </Select>
    </div>
    <TaskFeedback {...read} />
    {!!data?.tasks.length && <TaskRows items={data.tasks} keyOf={task => task.id} fit paginated={page > 1 || data.next_offset != null} estimate={148}
      render={task => <TaskRecord task={task} api={api} book={byId.get(task.book_id ?? '')} />} />}
    {data && !data.tasks.length && <AdminEmpty>{category || status || book ? <>没有匹配任务。<a href={tasksHref({ view: 'history' })}>清除筛选</a></> : '暂无任务记录。'}</AdminEmpty>}
    {(page > 1 || data?.next_offset != null) && <div className='pbs-admin-actions' role='group' aria-label='任务分页'>
      <Button className='pbs-admin-button' disabled={read.loading || page === 1} onClick={() => change({ page: page - 1 })}>上一页</Button>
      <span>第 {page} 页</span>
      <Button className='pbs-admin-button' disabled={read.loading || data?.next_offset == null} onClick={() => change({ page: page + 1 })}>下一页</Button>
    </div>}
    {!book && queue && queue.pending > 0 && <small>
      {queue.pending} 个阅读文件待回收{queue.due > 0 ? `，其中 ${queue.due} 个已到检查时间` : queue.next_eligible_at && <>，最早检查时间 <AiTime value={queue.next_eligible_at} /></>}
    </small>}
  </section>;
}

function TaskList(props: Props) {
  const filters = parseFilters(props.search);
  const selected = props.books.find(book => book.id === filters.book) ?? props.books.find(book => book.enabled);
  return <TaskPage>
    <AdminTitle title='任务' actions={selected ? <a href={taskHref('analysis', selected.id)}><ScanText aria-hidden size={16} />全书分析</a> : <Button disabled>全书分析</Button>} />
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
  const [, page, arg] = route.split('/');
  let id = '';
  try { id = decodeURIComponent(arg ?? ''); } catch { /* malformed link */ }
  if (!page) return <TaskList {...props} />;
  if (page === 'analysis' || page === 'fill') return <AdminAudioForm key={route} api={api} books={books} mode={page} initialBookId={id}
    onSubmitted={book => { window.location.hash = tasksHref({ book }); }} />;
  if (page === 'detail' && id.startsWith('ai:')) return <AnalysisDetail key={id} api={api} books={books} jobId={id.slice(3)} />;
  if (page === 'detail' && id) return <HistoryDetail key={id} {...props} id={id} />;
  return <TaskPage><AdminEmpty>任务不存在。</AdminEmpty><a href='#tasks'>返回任务列表</a></TaskPage>;
}
