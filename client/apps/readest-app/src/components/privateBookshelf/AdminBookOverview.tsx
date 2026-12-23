import { Button } from '@headlessui/react';
import { ArrowRight, Pause, Play } from 'lucide-react';
import { useCallback, useEffect } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ActiveTaskSummary } from '@/services/privateBookshelf/adminTasks';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AudioFeedback, chapterHref, taskReason, tasksHref } from './AdminAudioUi';
import { AdminChapterGrid } from './AdminChapterGrid';
import { AdminStatus } from './AdminUi';

const kinds = {
  replenishment: '自动补货', targeted: '范围补齐', regeneration: '角色重录', plan_diff: '章节音频更新',
  chapter_reprocess: '章节音频更新', analysis: '人物分析', reading_analysis: '朗读分析',
} satisfies Record<ActiveTaskSummary['kind'], string>;
const statuses = {
  queued: '排队中', waiting: '排队中', running: '进行中', paused: '已暂停', awaiting_confirmation: '待确认',
} satisfies Record<ActiveTaskSummary['status'], string>;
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

  const stock = data?.replenishment;
  const tasks = data?.active_tasks ?? [];
  const chapters = data?.chapters ?? [];
  const allTasks = tasksHref({ view: 'active', book: book.id });
  const enabled = book.enabled && data?.enabled;
  const state = !enabled ? '已下架' : stock?.state === 'none' ? '尚未开启自动准备' :
    stock?.paused ? '库存已暂停' : '自动准备已开启';
  const pending = stock?.state === 'pending' && !tasks.some(({ kind }) => kind === 'replenishment');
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
    {stock && <>
      <dl className='pbs-admin-inset pbs-ch-stock'>
        <div><dt>最近收听</dt><dd>{stock.focus_ordinal == null ? '尚无收听记录' : chapterLink(stock.focus_ordinal)}</dd></div>
        <div><dt>音频已备至</dt><dd>{stock.continuous_end != null ? chapterLink(stock.continuous_end) :
          stock.state === 'none' ? '尚无库存记录' : '尚无连续录音'}</dd></div>
        <div><dt>连续可播</dt><dd>{stock.continuous_ready == null ? '—' : `${stock.continuous_ready} 章`}</dd></div>
      </dl>
      <div className='pbs-ch-spread'>
        <div className='pbs-admin-actions'><h3>自动补货</h3>
          <AdminStatus active={!!enabled && stock.paused === false}>{state}</AdminStatus>
        </div>
        <Button className='pbs-admin-button' disabled={!enabled || stock.paused == null || loading || mutation.busy || !!error}
          onClick={toggle}>{stock.paused ? <Play size={14} /> : <Pause size={14} />}{stock.paused ? '恢复库存' : '暂停库存'}</Button>
      </div>
      {pending && <p className='pbs-admin-caption'>库存待补需求</p>}
      {stock.state === 'failed' && <p className='pbs-admin-caption'>自动准备中断，请查看任务记录。</p>}
      {stock.reason && <p className='pbs-admin-caption'>{taskReason(stock.reason, true)}</p>}
      <AudioFeedback error={mutation.error} notice={mutation.notice} />
      <section className='pbs-ch-tasks' aria-label='本书活动任务'>
        <h3>本书活动任务</h3>
        {!tasks.length && <p className='pbs-admin-caption'>暂无活动任务</p>}
        {tasks.map(({ id, kind, status, reason, range_label }) => {
          const confirm = status === 'awaiting_confirmation';
          const chapter = confirm && chapters.find((cell) => cell.awaiting_confirmation && cell.task_ids.includes(id));
          return <article key={id}>
            <div className='pbs-admin-actions'>
              <strong>{kinds[kind]}</strong>
              <AdminStatus active={status === 'running'} warning={confirm}>{statuses[status]}</AdminStatus>
              <span>{range_label}</span>
              {confirm && <a href={chapter ? chapterHref(book.id, chapter.ordinal, 'audio') : allTasks}>前往确认</a>}
            </div>
            {reason && <small>{taskReason(reason, kind !== 'analysis' && kind !== 'reading_analysis')}</small>}
          </article>;
        })}
      </section>
      <AdminChapterGrid bookId={book.id} chapters={chapters} mobile={mobile} />
    </>}
  </section>;
}
