import { Button } from '@headlessui/react';
import { ArrowRight, Pause, Play } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ActiveTaskSummary, AdminBookReplenishment } from '@/services/privateBookshelf/adminTasks';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AudioFeedback, chapterHref, taskHref, taskKinds, taskReason, TaskRetryTime, tasksHref } from './AdminAudioUi';
import { openTaskForm, restoreTaskTrigger, taskOrigin } from './AdminTaskCreation';
import { AdminChapterGrid } from './AdminChapterGrid';
import { AdminStatus } from './AdminUi';

const statuses = {
  queued: '排队中', waiting: '等待中', running: '进行中', paused: '已暂停', awaiting_confirmation: '待确认',
} satisfies Record<ActiveTaskSummary['status'], string>;
const stockStates = {
  none: '未登记自动补货', paused: '库存已暂停', running: '正在补货', waiting: '等待补货',
  failed: '补货失败', pending: '库存待补', satisfied: '库存已满足',
} satisfies Record<AdminBookReplenishment['state'], string>;
const visible = () => document.visibilityState === 'visible';

type Props = { api: PrivateBookshelfApi; book: AdminBook; mobile: boolean };

export function AdminBookOverview({ api, book, mobile }: Props) {
  const load = useCallback(async () => {
    // useAiRead also invokes the initial load for tabs opened in the background.
    if (!visible()) return null;
    const { books } = await api.adminTaskBooks({ book_id: book.id });
    return books.find((entry) => entry.book_id === book.id &&
      (book.content_version == null || entry.content_version === book.content_version)) ?? null;
  }, [api, book.id, book.content_version]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法读取任务与库存。', visible);
  const mutation = useAiMutation();
  useEffect(() => {
    const resume = () => { if (visible()) void refresh(true); };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [refresh]);

  const fill = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const origin = taskOrigin(api);
    const link = fill.current;
    if (!link || origin?.trigger !== 'overview' || origin.form !== taskHref('fill', book.id)) return;
    const frame = requestAnimationFrame(() => restoreTaskTrigger(link, origin.offset));
    return () => cancelAnimationFrame(frame);
  }, [api, book.id, data?.enabled, mobile]);

  const stock = data?.replenishment;
  const tasks = data?.active_tasks ?? [];
  const chapters = data?.chapters ?? [];
  const allTasks = tasksHref({ view: 'active', book: book.id });
  const enabled = book.enabled && data?.enabled;
  const automatic = tasks.filter(task => task.kind === 'replenishment');
  const state = !enabled ? '已下架' : stock && stockStates[stock.state];
  const pending = enabled && (stock?.state === 'pending' || stock?.state === 'waiting') && !automatic.length;
  const reasonShownInTask = automatic.some(task => task.reason === stock?.reason);
  const stockReason = stock?.reason === 'capacity' ? '当前没有可调度的补货章节。' : taskReason(stock?.reason, true);
  function chapterLink(ordinal: number) {
    return <a href={chapterHref(book.id, ordinal, 'audio')}>
      {chapters.find((chapter) => chapter.ordinal === ordinal)?.title ?? `第 ${ordinal} 章`}
    </a>;
  }
  function toggle() {
    const resume = stock?.paused;
    void mutation.run(async () => {
      try { await api.adminAudioInventoryAction(book.id, resume ? 'resume' : 'pause'); }
      finally { if (visible()) await refresh(); }
    }, resume ? '自动准备已恢复。' : '自动准备已暂停。');
  }

  return <section className='pbs-admin-panel pbs-admin-stack pbs-ch-overview' aria-label='任务与库存总览'>
    <div className='pbs-ch-spread pbs-admin-actions'>
      <h2>任务与库存总览</h2>
      <a href={allTasks}>查看本书全部任务<ArrowRight size={16} aria-hidden /></a>
    </div>
    <AudioFeedback loading={loading && !data} error={error} />
    {error && <Button className='pbs-admin-button' onClick={() => void refresh()}>重新读取</Button>}
    {!data && !mobile && <p className='pbs-admin-caption'>请选择章节</p>}
    {data === null && !error && <p className='pbs-admin-caption'>暂无本书当前版本的任务与库存信息。</p>}
    {enabled && <div className='pbs-admin-actions'>
      <a className='pbs-admin-button primary' ref={fill} href={taskHref('fill', book.id)}
        onClick={event => openTaskForm(event, api, 'overview')}>{taskKinds.targeted}</a>
      <small>手动选择章节，只补缺失录音。</small>
    </div>}
    {stock && <>
      <dl className='pbs-admin-inset pbs-ch-stock'>
        <div><dt>最近收听</dt><dd>{stock.focus_ordinal == null ? '尚无收听记录' : chapterLink(stock.focus_ordinal)}</dd></div>
        <div><dt>音频已备至</dt><dd>{stock.continuous_end != null ? chapterLink(stock.continuous_end) :
          stock.state === 'none' ? '尚无库存记录' : '尚无连续录音'}</dd></div>
        <div><dt>连续可播</dt><dd>{stock.continuous_ready == null ? '—' : `${stock.continuous_ready} 章`}</dd></div>
      </dl>
      <div className='pbs-ch-spread'>
        <div className='pbs-admin-actions'><h3>自动补货</h3>
          <AdminStatus active={!!enabled && (stock.state === 'running' || stock.state === 'satisfied')}
            warning={!!enabled && stock.state === 'failed'}>{state}</AdminStatus>
        </div>
        <Button className='pbs-admin-button' disabled={!enabled || stock.paused == null || loading || mutation.busy || !!error}
          onClick={toggle}>{stock.paused ? <Play size={14} /> : <Pause size={14} />}{stock.paused ? '恢复库存' : '暂停库存'}</Button>
      </div>
      <p className='pbs-admin-caption'>自动补货会随收听位置向后准备音频。</p>
      {pending && <p className='pbs-admin-caption'>暂无补货任务{stock.next_ordinal != null && <> · 待补章节 {chapterLink(stock.next_ordinal)}</>}</p>}
      {enabled && stock.state === 'failed' && <a href={tasksHref({ view: 'history', book: book.id, category: 'audio', status: 'failed' })}>查看音频任务失败记录</a>}
      {enabled && !reasonShownInTask && stockReason && <p className='pbs-admin-caption'>{stockReason}</p>}
      <AudioFeedback error={mutation.error} notice={mutation.notice} />
      <section className='pbs-ch-tasks' aria-label='本书活动任务'>
        <h3>本书活动任务</h3>
        {!tasks.length && <p className='pbs-admin-caption'>暂无活动任务</p>}
        {tasks.map(({ id, kind, status, reason, range_label, retry_at }) => {
          const confirm = status === 'awaiting_confirmation';
          const chapter = confirm && chapters.find((cell) => cell.awaiting_confirmation && cell.task_ids.includes(id));
          return <article key={id}>
            <div className='pbs-admin-actions'>
              <strong>{taskKinds[kind]}</strong>
              <AdminStatus active={status === 'running'} warning={confirm}>{statuses[status]}</AdminStatus>
              <span>{range_label}</span>
              {confirm && <a href={chapter ? chapterHref(book.id, chapter.ordinal, 'audio') : allTasks}>前往确认</a>}
            </div>
            {reason && <small>{taskReason(reason, kind !== 'analysis' && kind !== 'reading_analysis')}</small>}
            <TaskRetryTime value={retry_at} paused={status === 'paused'} />
          </article>;
        })}
      </section>
      <AdminChapterGrid bookId={book.id} chapters={chapters} mobile={mobile} />
    </>}
  </section>;
}
