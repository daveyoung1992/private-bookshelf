import { Button } from '@headlessui/react';
import type { AdminBook } from '@/services/privateBookshelf';
import { ListFilter, RefreshCw } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import type {
  AdminBookTaskPage, AdminBookTaskQuery, AdminTask, AdminTaskCategory, AdminTaskPage, AdminTaskQuery, AdminTaskStatus,
} from '@/services/privateBookshelf/adminTasks';
import { aiReason, AiTime, useAiRead } from './AdminAiState';
import { AdminBookTaskBoard } from './AdminBookTaskBoard';
import { AudioProgress, AudioVersionLabel, audioFailureLabels, audioJobsHref, readingPlanHref } from './AdminAudioUi';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle } from './AdminUi';

const PAGE_SIZE = 30;
const categories = {
  import: '导入', cleanup: '正文清理', ai: '人物分析', audio: '音频任务', reclaim: '文件回收',
} satisfies Record<AdminTaskCategory, string>;
const statuses = {
  queued: '排队中', running: '进行中', awaiting_confirmation: '待确认', paused: '已暂停', waiting: '等待资源',
  ready: '已完成', failed: '失败', partial: '部分完成', canceled: '已取消', superseded: '已替换',
} satisfies Record<AdminTaskStatus, string>;
const operations = {
  previewing: '正在试跑预览', publishing: '正在保存正文', invalid_preview: '预览未通过',
  awaiting_confirmation: '预览已就绪', imported: '确认入库', revision: '发布正文修订', restore: '恢复历史正文',
  analysis: '人物分析', reading_analysis: '朗读补分析', audio: '音频任务',
  reading_reclaim: '阅读文件回收', audio_reclaim: '共享音频回收',
} satisfies Record<Task['operation'], string>;
type Task = AdminTask;
const audioReasons: Readonly<Record<string, string>> = {
  ...audioFailureLabels,
  capacity: '等待合成并发位。', no_candidate: '没有可用的可保存共享音频的音色。', storage_full: '共享音频空间不足。',
  storage_disabled: '共享音频存储未启用。', storage_incomplete: '部分共享音频缺失。',
  chapter_analysis_pending: '等待章节分析。', chapter_cast_pending: '等待章节配音。',
  cast_changed: '绑定的配音版本已变化。', cast_superseded: '任务已由新版配音替换。',
  content_changed: '绑定的正文版本已变化。', analysis_changed: '绑定的人物分析已变化。',
  voice_storage_disabled: '供应商未启用共享音频保存。',
  attempt_interrupted: '上次生成中断。',
};

const pollFirstPage = () => true;
const quantities = new Intl.NumberFormat('zh-CN');

function TaskLink({ task }: { task: Task }) {
  const { category, book_id: bookId, job_id: jobId, operation } = task;
  if (operation === 'reading_analysis' && bookId) {
    return <a href={readingPlanHref(bookId, jobId ?? undefined)}>查看朗读补分析</a>;
  }
  if (category === 'ai' && jobId) {
    return <a href={bookId ? `${bookHref(bookId, 'characters')}/${encodeURIComponent(jobId)}` : `#jobs/${encodeURIComponent(jobId)}`}>查看分析任务</a>;
  }
  if (category === 'audio') {
    const href = bookId ? `${audioJobsHref(bookId)}${jobId ? `/${encodeURIComponent(jobId)}` : ''}` : '#audio-jobs';
    return <a href={href}>{jobId ? '查看音频任务' : '查看音频库存'}</a>;
  }
  if (operation === 'audio_reclaim') return <a href='#storage'>查看音频存储与回收</a>;
  if (operation === 'reading_reclaim' || (!bookId && task.status === 'ready')) return <a href='#audit'>查看操作记录</a>;
  if (category === 'cleanup' && bookId) return <a href={bookHref(bookId, 'versions')}>前往正文版本</a>;
  if (bookId) return <a href={bookHref(bookId)}>查看书籍</a>;
  return <a href='#upload'>前往导入页</a>;
}

function TaskResult({ task }: { task: AdminTask }) {
  const result = task.reclaim;
  if (result && 'bytes' in result) return <>
    已释放 {quantities.format(result.bytes)} 字节 · 已移除 {quantities.format(result.chapters)} 章音频引用
    {result.remaining_bytes > 0 && <><br />距离本次回收目标还差 {quantities.format(result.remaining_bytes)} 字节</>}
  </>;
  if (result) return <>
    已处理 {result.removed} 个无引用对象 · 保留 {result.referenced} 个有引用对象
    {result.retrying > 0 && <><br />{result.retrying} 个对象将重试</>}
  </>;
  if (task.progress && task.progress.total > 0) {
    return task.category === 'audio' ? <>已完成 {task.progress.completed} 章</>
      : <AudioProgress {...task.progress} label='章已完成' />;
  }
  return null;
}

function TaskState({ task }: { task: AdminTask }) {
  const reason = task.reason && (Object.hasOwn(audioReasons, task.reason) ? audioReasons[task.reason]
    : aiReason(task.reason, '请到任务详情查看原因。'));
  return <>
    <AdminStatus active={task.status === 'running' || task.status === 'ready'}
      warning={task.status === 'failed' || task.status === 'partial' || task.status === 'awaiting_confirmation'}>
      {statuses[task.status]}
    </AdminStatus>
    {task.operation === 'invalid_preview' && <><br /><small>请返回原预览页检查拆章或清理规则。</small></>}
    {task.category === 'reclaim' && task.status === 'failed' && !task.reclaim && <><br /><small>本次回收执行出错。</small></>}
    {reason && <><br /><small>{reason}</small></>}
    {task.retry_at && <><br /><small>预计重试 <AiTime value={task.retry_at} /></small></>}
  </>;
}

export function AdminTasks({ load, loadBookTasks, books = [] }: {
  books?: Pick<AdminBook, 'id' | 'format'>[];
  load: (query: AdminTaskQuery) => Promise<AdminTaskPage>;
  loadBookTasks?: (query: AdminBookTaskQuery) => Promise<AdminBookTaskPage>;
}) {
  const filters = useRef<HTMLSelectElement>(null);
  const [category, setCategory] = useState<AdminTaskCategory>();
  const [status, setStatus] = useState<AdminTaskStatus>();
  const [offset, setOffset] = useState(0);
  const loadPage = useCallback(() => load({ category, status, limit: PAGE_SIZE, offset }), [load, category, status, offset]);
  const { data, error, loading, refresh } = useAiRead(loadPage, '暂时无法读取任务，请刷新重试。', offset === 0 ? pollFirstPage : undefined);
  const formats = new Map(books.map((book) => [book.id, book.format]));
  const queue = data?.reading_file_queue;
  const nextOffset = data?.next_offset ?? null;

  return <>
    <AdminTitle title='任务中心' actions={<>
      {loadBookTasks && <Button className='pbs-admin-button' onClick={() => {
        filters.current?.focus({ preventScroll: true });
        filters.current?.scrollIntoView({ block: 'center' });
      }}><ListFilter size={16} aria-hidden />筛选后台任务</Button>}
      <Button className='pbs-admin-button' disabled={loading} onClick={() => void refresh()}>
        <RefreshCw size={16} aria-hidden />刷新任务
      </Button>
    </>} />
    {loadBookTasks && <AdminBookTaskBoard load={loadBookTasks} />}
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='后台任务' aria-busy={loading}>
      <h2>后台任务</h2>
      <div className='pbs-admin-toolbar'>
        <select ref={filters} aria-label='任务分类' value={category ?? ''} onChange={(event) => {
          setCategory((event.target.value || undefined) as AdminTaskCategory | undefined);
          setOffset(0);
        }}>
          <option value=''>全部分类</option>
          {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label='任务状态' value={status ?? ''} onChange={(event) => {
          setStatus((event.target.value || undefined) as AdminTaskStatus | undefined);
          setOffset(0);
        }}>
          <option value=''>全部状态</option>
          {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {(!category || category === 'import' || category === 'cleanup') && <p className='pbs-admin-caption'>
        临时记录显示当前账号在本次服务运行中已经生成的预览。上传、初次解析和恢复待提交时，请在发起页查看进度。草稿被放弃、过期或服务重启后会从列表消失。
      </p>}
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      {loading && <p role='status'>正在读取任务…</p>}
      {!loading && queue && (!category || category === 'reclaim') && <p className='pbs-admin-caption'>
        阅读文件回收队列中有 {queue.pending} 个对象，{queue.due} 个已达到回收检查时间。
        {queue.next_eligible_at && !queue.due && <> 最早可检查 <AiTime value={queue.next_eligible_at} />。</>}
      </p>}
      {!loading && data && (data.tasks.length > 0 ? <AdminTable headings={['分类 / 任务', '书籍 / 正文版本', '状态', '进度与结果', '最近更新', '入口']}>
        {data.tasks.map((task) => <tr key={task.id}>
          <td><strong>{categories[task.category]}{task.format && ` · ${task.format === 'txt' ? 'TXT' : formats.get(task.book_id ?? '') ?? '电子书'}`}</strong>
            {operations[task.operation] !== categories[task.category] && <><br /><small>{operations[task.operation]}</small></>}</td>
          <td>{task.book_title ?? (task.category === 'reclaim' ? '—' : task.status === 'ready' ? '书籍已不可用' : '待入库')}
            {task.content_version !== null && <><br /><small>{task.cast_revision_id
              ? <AudioVersionLabel version={{ content_version: task.content_version, cast_revision_id: task.cast_revision_id }} />
              : `正文 v${task.content_version}`}</small></>}</td>
          <td><TaskState task={task} /></td>
          <td><TaskResult task={task} /></td>
          <td><AiTime value={task.updated_at} /></td>
          <td><TaskLink task={task} /></td>
        </tr>)}
      </AdminTable> : <AdminEmpty>暂无符合条件的任务。</AdminEmpty>)}
      {(offset > 0 || nextOffset !== null) && <div className='pbs-admin-actions' role='group' aria-label='任务分页'>
        <button type='button' className='pbs-admin-button' disabled={loading || offset === 0}
          onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
        <span>第 {offset / PAGE_SIZE + 1} 页</span>
        <button type='button' className='pbs-admin-button' disabled={loading || nextOffset === null}
          onClick={() => { if (nextOffset !== null) setOffset(nextOffset); }}>下一页</button>
      </div>}
    </section>
  </>;
}
