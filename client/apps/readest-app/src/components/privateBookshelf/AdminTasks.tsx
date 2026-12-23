import { Button, Select } from '@headlessui/react';
import { Headphones, ListChecks, ScanText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTask, AdminTaskCategory, AdminTaskPage, AdminTaskQuery, AdminTaskStatus } from '@/services/privateBookshelf/adminTasks';
import { AiTime, useAiRead } from './AdminAiState';
import { AdminAudioForm, wholeBookRange } from './AdminAudioForm';
import { AdminAudioJobs, audioJobName, useAudioRange } from './AdminAudioJobs';
import { AudioProgress, audioJobsHref, bookHref, TaskDestination, taskHref, TaskLink, TaskPage, taskReason, TaskRows, useTaskMobile } from './AdminAudioUi';
import { AnalysisDetail, needsAttention, TaskDetail, TaskFeedback, taskStatuses } from './AdminTaskDetail';
import { AdminEmpty, AdminTitle } from './AdminUi';

const PAGE_SIZE = 30;
const categories = {
  audio: '语音', ai: '分析', import: '导入', cleanup: '正文清理', reclaim: '文件回收',
} satisfies Record<AdminTaskCategory, string>;
const operations = {
  previewing: '生成预览', publishing: '保存正文', invalid_preview: '检查预览', awaiting_confirmation: '确认预览',
  imported: '导入书籍', revision: '更新正文', restore: '恢复正文', analysis: '分析章节', reading_analysis: '分析章节',
  audio: '生成音频', reading_reclaim: '回收阅读文件', audio_reclaim: '回收录音',
} satisfies Record<AdminTask['operation'], string>;
const pollFirstPage = () => true;
const quantities = new Intl.NumberFormat('zh-CN');

type Props = {
  api: PrivateBookshelfApi; books: AdminBook[]; route?: string;
  load: (query: AdminTaskQuery) => Promise<AdminTaskPage>;
};
type Filters = { category?: AdminTaskCategory; status?: AdminTaskStatus | 'attention'; bookId: string };
// Keep navigation state only. Returning to the list always reads fresh data.
const locations = new WeakMap<Props['load'], { filters: Filters; offsets: number[]; top: number; append: boolean }>();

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
  return taskReason(task.reason, task.category === 'audio');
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
function RecordRow({ task, book, name, scope, completed }: RecordProps & { name?: string; scope?: string; completed?: number }) {
  const partial = task.operation === 'analysis' && task.status === 'ready' && task.progress && task.progress.completed < task.progress.total;
  const progress = task.progress ?? (completed ? { completed, total: completed } : undefined);
  const retrying = automaticReclaimRetry(task);
  const summary = retrying ? '系统会自动重试，无需手动处理'
    : scope || resultOf(task) || formatOf(task, book) || (progress && progress.total > 0 ? `共 ${progress.total} 章` : '');
  const href = (task.category === 'audio' || task.operation === 'reading_analysis') && task.book_id && task.job_id
    ? audioJobsHref(task.book_id, task.job_id) : taskHref('detail', task.operation === 'analysis' && task.job_id ? `ai:${task.job_id}` : task.id);
  const reason = reasonFor(task);
  return <TaskLink href={href} name={name ?? operations[task.operation]} title={taskTitle(task)}
    status={partial ? '已按需准备' : retrying ? '系统自动处理' : taskStatuses[task.status]} active={task.status === 'ready'}
    warning={needsAttention(task.status, task.reason)} summary={summary || (!task.book_title && <AiTime value={task.updated_at} />)}>
    {progress && <AudioProgress {...progress} compact />}
    {reason && <small className='pbs-task-alert truncate' title={reason}>{reason}</small>}
    {task.retry_at && <small>预计重试 <AiTime value={task.retry_at} /></small>}
  </TaskLink>;
}

// Only enrich mounted rows. The aggregate response has counts but no selection or chapter titles.
function AudioRecord(props: RecordProps) {
  const { api, task, book } = props;
  const load = useCallback(async () => {
    const job = await api.adminAudioJob(task.job_id!);
    return job.id === task.job_id && job.book_id === task.book_id ? job : undefined;
  }, [api, task.job_id, task.book_id]);
  const { data } = useAiRead(load, '暂时无法读取任务范围。');
  const { range } = useAudioRange(api, book, data);
  return <RecordRow {...props} name={data && audioJobName(data)} scope={range} />;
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
  if (props.task.category === 'audio' && props.task.job_id) return <AudioRecord {...props} />;
  if (props.task.category === 'import' || props.task.category === 'cleanup') return <ImportRecord {...props} />;
  return <RecordRow {...props} />;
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
    source={href && <TaskDestination href={href} name={source} icon={<ListChecks size={16} />}>
      {[book?.title, range?.first].filter(Boolean).join(' · ')}
    </TaskDestination>}>
    {format && <><dt>文件格式</dt><dd>{format}</dd></>}
    <dt>更新时间</dt><dd><AiTime value={task.updated_at} /></dd>
  </TaskDetail>;
}

// Imports, cleanups and reclaim records have no single-record endpoint. Resolve by stable ID, never by row index.
function HistoryDetail({ api, load, books, id }: Props & { id: string }) {
  const lookup = useCallback(async (signal: AbortSignal) => {
    let offset = 0;
    for (;;) {
      const page = await load({ offset, limit: PAGE_SIZE });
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
  if (task.job_id && task.book_id && (task.category === 'audio' || task.operation === 'reading_analysis')) {
    return <AdminAudioJobs api={api} books={books} initialBookId={task.book_id} jobId={task.job_id} />;
  }
  if (task.job_id && task.operation === 'analysis') return <AnalysisDetail api={api} books={books} jobId={task.job_id} />;
  return <><TaskFeedback {...read} /><RecordDetail api={api} book={books.find((entry) => entry.id === task.book_id)} task={task} /></>;
}
const pollPreview = (task: AdminTask | null) => task?.status === 'running' && !task.job_id;

function TaskHistory({ api, load, books, category, status, bookId, clear }: Props & Filters & { clear: () => void }) {
  const mobile = useTaskMobile();
  const position = useMemo(() => {
    const saved = locations.get(load);
    const filters = { category, status, bookId };
    if (saved && saved.filters.category === category && saved.filters.status === status && saved.filters.bookId === bookId) return saved;
    return { filters, offsets: [0], top: 0, append: false };
  }, [load, category, status, bookId]);
  const [offsets, setOffsets] = useState(position.offsets);
  const [restoreTo] = useState(position.append ? position.offsets.at(-1) : undefined);
  const [previous, setPrevious] = useState<AdminTask[]>([]);
  const offset = offsets.at(-1)!;
  useEffect(() => {
    position.offsets = offsets;
    position.append = mobile;
    locations.set(load, position);
  }, [position, offsets, mobile, load]);
  const loadPage = useCallback(async (signal: AbortSignal) => {
    const tasks: AdminTask[] = [];
    let cursor = restoreTo === offset ? 0 : offset;
    for (;;) {
      const page = await load({ category, status: status === 'attention' ? undefined : status, limit: PAGE_SIZE, offset: cursor });
      signal.throwIfAborted();
      tasks.push(...page.tasks.filter((task) => (!bookId || task.book_id === bookId) && (status !== 'attention' || needsAttention(task.status, task.reason))));
      if ((tasks.length && cursor >= offset) || page.next_offset == null || page.next_offset <= cursor) return { ...page, tasks, offset };
      cursor = page.next_offset;
    }
  }, [load, category, status, bookId, offset, restoreTo]);
  const read = useAiRead(loadPage, '暂时无法读取任务。', !offset && !bookId && status !== 'attention' ? pollFirstPage : undefined);
  const data = read.data?.offset === offset ? read.data : undefined;
  const byId = new Map(books.map((book) => [book.id, book]));
  const queue = data?.reading_file_queue;
  const next = data?.next_offset;
  const tasks = Array.from(new Map([...previous, ...(data?.tasks ?? [])].map((task) => [task.id, task])).values());
  function advance(append: boolean) {
    if (read.loading || read.error || next == null || next <= offset) return;
    if (!append) position.top = 0;
    setPrevious(append ? tasks : []);
    setOffsets([...offsets, next]);
  }
  return <>
    <TaskFeedback {...read} />
    {!!tasks.length && <TaskRows items={tasks} keyOf={(task) => task.id} position={position} more={mobile ? () => advance(true) : undefined}
      fit paginated={!mobile && (offset > 0 || next != null)} estimate={148}
      render={(task) => <TaskRecord task={task} api={api} book={byId.get(task.book_id ?? '')} />} />}
    {data && !tasks.length && (category || status || bookId ? <Button className='pbs-admin-button' onClick={clear}>没有匹配任务 · 清除筛选</Button>
      : <AdminEmpty>暂无任务记录。</AdminEmpty>)}
    {(offset > 0 || next != null) && !mobile && <div className='pbs-admin-actions' role='group' aria-label='任务分页'>
      <Button className='pbs-admin-button' disabled={read.loading || !offset}
        onClick={() => { position.top = 0; setPrevious([]); setOffsets(offsets.slice(0, -1)); }}>上一页</Button>
      <span>第 {offsets.length} 页</span>
      <Button className='pbs-admin-button' disabled={read.loading || next == null} onClick={() => advance(false)}>下一页</Button>
    </div>}
    {!bookId && (!category || category === 'reclaim') && queue && queue.pending > 0 && <small>
      {queue.pending} 个阅读文件待回收{queue.due > 0 ? `，其中 ${queue.due} 个已到检查时间` : queue.next_eligible_at && <>，最早检查时间 <AiTime value={queue.next_eligible_at} /></>}
    </small>}
  </>;
}

function TaskList(props: Props) {
  const { books, load } = props;
  const saved = locations.get(load)?.filters;
  const [filters, setFilters] = useState<Filters>(saved ?? { bookId: '' });
  const { category, status, bookId } = filters;
  const selected = books.find((book) => book.id === bookId) ?? books.find((book) => book.enabled);
  const change = (next: Filters) => { locations.delete(load); setFilters(next); };
  return <TaskPage>
    <AdminTitle title='任务' />
    <TaskDestination href='#audio-jobs' name='自动准备' icon={<Headphones aria-hidden size={16} />}>音频与分析库存</TaskDestination>
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='任务记录'>
      <div className='pbs-admin-actions'><h2>任务记录</h2>
        {selected ? <a href={taskHref('analysis', selected.id)}><ScanText aria-hidden size={16} />全书分析</a> : <Button disabled>全书分析</Button>}
      </div>
      <div className='pbs-task-filters'>
        <Select aria-label='任务状态' value={status ?? ''} onChange={(event) => change({ ...filters, status: (event.target.value || undefined) as Filters['status'] })}>
          <option value=''>全部状态</option><option value='attention'>需处理</option>
          {Object.entries(taskStatuses).map(([key, label]) => <option key={key} value={key}>{key === 'failed' ? '未成功' : label}</option>)}
        </Select>
        <Select aria-label='按类型筛选' value={category ?? ''} onChange={(event) => change({ ...filters, category: (event.target.value || undefined) as Filters['category'] })}>
          <option value=''>全部类型</option>
          {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select>
        <Select aria-label='按书筛选' value={bookId} onChange={(event) => change({ ...filters, bookId: event.target.value })}>
          <option value=''>全部书籍</option>
          {books.map((book) => <option key={book.id} value={book.id}>{book.title}</option>)}
        </Select>
      </div>
      <TaskHistory key={JSON.stringify(filters)} {...props} {...filters} clear={() => change({ bookId: '' })} />
    </section>
  </TaskPage>;
}

export function AdminTasks(props: Props) {
  const { api, books, load, route = 'tasks' } = props;
  const [, page, arg] = route.split('/');
  let id = '';
  try { id = decodeURIComponent(arg ?? ''); } catch { /* malformed link */ }
  if (!page) return <TaskList {...props} />;
  if (page === 'analysis' || page === 'fill') return <AdminAudioForm key={route} api={api} books={books} mode={page} initialBookId={id}
    onSubmitted={(bookId) => {
      locations.set(load, { filters: { bookId }, offsets: [0], top: 0, append: false });
      window.location.hash = '#tasks';
    }} />;
  if (page === 'detail' && id.startsWith('ai:')) return <AnalysisDetail key={id} api={api} books={books} jobId={id.slice(3)} />;
  if (page === 'detail' && id) return <HistoryDetail key={id} {...props} id={id} />;
  return <TaskPage><AdminEmpty>任务不存在。</AdminEmpty><a href='#tasks'>返回任务列表</a></TaskPage>;
}
