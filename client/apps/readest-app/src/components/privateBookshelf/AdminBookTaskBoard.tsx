import { Button } from '@headlessui/react';
import { ArrowRight, Pause, Play } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import type { AdminBook, AudioInventoryItem, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AudioFeedback, audioJobsHref, castHref, chapterHref, TaskPage, taskHref, taskKinds, taskReason, TaskRows, useTaskMobile } from './AdminAudioUi';
import { chapterTitle, useAdminChapterTitles } from './AdminChapterRange';
import { TaskFeedback } from './AdminTaskDetail';
import { AdminEmpty, AdminTitle } from './AdminUi';

const poll = () => true;
type Props = { api: PrivateBookshelfApi; books: AdminBook[]; bookId?: string };
type Entry = { book: AdminBook; item?: AudioInventoryItem };
const positions = new WeakMap<PrivateBookshelfApi, { top: number; page: number }>();
const pageSize = 32;

// Fetch the book's live status only when requested. Keep operational diagnostics out of the task list.
function BookActivity({ api, book }: { api: PrivateBookshelfApi; book: AdminBook }) {
  const load = useCallback(async () => {
    const page = await api.adminTaskBooks({ book_id: book.id, offset: 0, limit: 1 });
    return page.books.find((entry) => entry.book_id === book.id &&
      (book.content_version == null || book.content_version === entry.content_version));
  }, [api, book.id, book.content_version]);
  const read = useAiRead(load, '暂时无法读取收听和配音状态。', poll);
  if (!read.data) return <TaskFeedback {...read} />;
  const { playback, immediate, cast, synthesis, analysis } = read.data;
  const activity = { idle: '', playing: '正在播放', waiting: '等待音频', starting: '正在准备播放', paused: '播放已暂停', stale: '收听状态暂未更新' };
  const recording = { idle: '', reserved: '等待录制', running: '正在录制', committing: '保存录音中', stale: '录制中断，等待恢复' };
  const playable = playback.report === 'reported' ? playback.quality_sessions : playback.activity_sessions;
  const sources = playback.sources ? [
    playback.sources.shared > 0 && `库存命中 ${playback.sources.shared} 次`,
    playback.sources.live > 0 && `即时合成 ${playback.sources.live} 次`,
    playback.sources.unknown > 0 && `来源未知 ${playback.sources.unknown} 次`,
  ].filter(Boolean) : [];
  return <>
    <TaskFeedback {...read} />
    <dl>
      {activity[playback.state] && <><dt>当前收听</dt><dd>{activity[playback.state]}{playable > 0 && playback.state !== 'stale' && ` · ${playable} 次收听`}</dd></>}
      {sources.length > 0 && <><dt>播放来源</dt><dd>{sources.join(' · ')}</dd></>}
      {recording[immediate.state] && <><dt>边听边录</dt><dd>{recording[immediate.state]}</dd></>}
      {cast.state !== 'ready' && <><dt>配音</dt><dd>{cast.state === 'outdated' ? '请核对最新配音' : cast.waiting_for === 'analysis' ? '等待分析' : '待确认配音'}</dd></>}
    </dl>
    <div className='pbs-admin-actions'>
      {analysis.job_id && <a href={taskHref('detail', `ai:${analysis.job_id}`)}>查看人物分析</a>}
      {analysis.reading?.job_id && <a href={audioJobsHref(book.id, analysis.reading.job_id)}>查看章节分析任务</a>}
      {synthesis.job_id && synthesis.state !== 'idle' && <a href={audioJobsHref(book.id, synthesis.job_id)}>查看语音任务</a>}
    </div>
  </>;
}

// Multiple listeners can have disjoint windows. Only show the continuous target at the most recent position.
function endOfWindow(ordinals: number[], first: number) {
  const set = new Set(ordinals);
  let next = first;
  while (set.has(next)) next++;
  return next > first ? next - 1 : undefined;
}

function InventoryCard({ api, book, item, disabled, toggle }: Entry & {
  api: PrivateBookshelfApi; disabled: boolean; toggle: (item: AudioInventoryItem) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const focus = item?.focus_ordinal ?? 1;
  const load = useCallback(() => api.getAnalysisInventory(book.id), [api, book.id]);
  const analysis = useAiRead(load, '暂时无法读取分析进度。', poll);
  const ready = analysis.data?.ready ?? [];
  const end = endOfWindow(ready, focus);
  const audio = item?.continuous_end;
  const active = book.enabled && !!item && !item.paused;
  const target = active && analysis.data ? endOfWindow(analysis.data.analysis, focus) : undefined;
  const audioTarget = active && analysis.data ? endOfWindow(analysis.data.audio, item.focus_ordinal ? focus + 1 : focus) : undefined;
  const pendingAudio = audioTarget && audioTarget > (audio ?? 0) ? audioTarget : undefined;
  const pendingAnalysis = target && target > (end ?? 0) ? target : undefined;
  const ordinals = [item?.focus_ordinal, audio, end, pendingAnalysis, pendingAudio, item?.next_ordinal, ...(item?.positions ?? [])]
    .filter((n): n is number => !!n && !item?.chapter_titles?.[n]?.trim());
  const labels = useAdminChapterTitles(api, book.id, ordinals);
  const link = (n: number, tab: 'audio' | 'analysis' = 'audio') => <a href={chapterHref(book.id, n, tab)}>
    {item?.chapter_titles?.[n]?.trim() || chapterTitle(labels.titles, n)}
  </a>;
  const reason = active && item.reason && !['running', 'queued', 'paused', 'waiting'].includes(item.reason)
    ? item.reason === 'failed' ? '自动准备中断，请查看任务记录。' : taskReason(item.reason, true) : '';
  const others = item?.positions.filter((n) => n !== item.focus_ordinal) ?? [];
  const state = !book.enabled ? '已下架' : !item ? '尚未开启自动准备' : item.paused ? '库存已暂停' : '自动准备已开启';
  return <article className='pbs-admin-panel pbs-admin-stack pbs-task-stock' aria-label={book.title}>
    <div><h2 className='line-clamp-2' title={book.title}>{book.title}</h2>
      <small aria-live='polite' style={{ color: active ? 'var(--admin-green)' : undefined }}>{state}</small>
    </div>
    <div className='pbs-task-buttons'>
      <Button className='pbs-admin-button' disabled={disabled || !book.enabled || !item} onClick={() => item && toggle(item)}>
        {item?.paused ? <Play size={14} /> : <Pause size={14} />}{item?.paused ? '恢复库存' : '暂停库存'}
      </Button>
      <a className='pbs-admin-button primary' href={taskHref('fill', book.id)}>{taskKinds.targeted}</a>
      <a className='pbs-admin-button' href={`${taskHref('analysis', book.id)}?start=${focus}&end=${focus}`}>{taskKinds.analysis}</a>
    </div>
    <dl>
      <dt>最近收听</dt><dd>{item?.focus_ordinal ? link(focus) : '尚未收听'}</dd>
      <dt>音频已备至</dt><dd>{audio ? link(audio) : item ? '尚无连续录音' : '尚无库存记录'}</dd>
      {analysis.data && <><dt>分析已备至</dt><dd>{end ? link(end, 'analysis') : '当前章待分析'}</dd></>}
      {pendingAudio && <><dt>音频目标</dt><dd>{link(pendingAudio)}</dd></>}
      {pendingAnalysis && <><dt>分析目标</dt><dd>{link(pendingAnalysis, 'analysis')}</dd></>}
    </dl>
    {reason && <small className='pbs-task-alert'>{reason} {item?.reason === 'storage_full' && <a href='#storage'>存储空间</a>}</small>}
    {(analysis.error || labels.error) && <div className='pbs-admin-actions'><small role='alert'>{analysis.error || labels.error}</small>
      <Button className='pbs-admin-button' onClick={() => { void analysis.refresh(); void labels.refresh(); }}>重新读取</Button></div>}
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}><summary>收听与配音</summary>
      <dl>
        {item && item.continuous_ready > 0 && <><dt>连续可播</dt><dd>{item.continuous_ready} 章</dd></>}
        {item?.playable_ms != null && item.playable_ms > 0 && <><dt>可播时长</dt><dd>{Math.ceil(item.playable_ms / 1000)} 秒</dd></>}
        {item?.next_ordinal && item.next_ordinal !== pendingAudio && <><dt>下一章</dt><dd>{link(item.next_ordinal)}</dd></>}
        {others.length > 0 && <><dt>其他收听位置</dt><dd>{others.map((n) => <div key={n}>{link(n)}</div>)}</dd></>}
        {ready.length > 0 && <><dt>全书已分析</dt><dd>{ready.length} 章</dd></>}
      </dl>
      {expanded && <BookActivity api={api} book={book} />}
      <div className='pbs-admin-actions'><a href={castHref(book.id, 'stock')}>人物与配音</a><a href={chapterHref(book.id, focus)}>章节音频</a></div>
    </details>
  </article>;
}

export function AdminBookTaskBoard({ api, books, bookId }: Props) {
  const load = useCallback(() => api.adminAudioInventory(), [api]);
  const stock = useAiRead(load, '暂时无法读取库存。', poll);
  const mutation = useAiMutation();
  const mobile = useTaskMobile();
  const [position] = useState(() => {
    if (bookId) return { top: 0, page: 0 };
    const saved = positions.get(api) ?? { top: 0, page: 0 };
    positions.set(api, saved);
    return saved;
  });
  const entries = useMemo(() => {
    const byId = new Map(stock.data?.map((item) => [item.book_id, item]));
    return books.filter((book) => !bookId || book.id === bookId).map((book) => ({ book, item: byId.get(book.id) }));
  }, [books, stock.data, bookId]);
  const [selected, setSelected] = useState(position.page);
  const pages = Math.ceil(entries.length / pageSize);
  const page = Math.max(0, Math.min(selected, pages - 1));
  const paginated = !mobile && pages > 1;
  const visible = paginated ? entries.slice(page * pageSize, (page + 1) * pageSize) : entries;
  function changePage(next: number) {
    position.top = 0;
    position.page = next;
    setSelected(next);
  }
  function toggle(item: AudioInventoryItem) {
    void mutation.run(async () => {
      try { stock.replace(await api.adminAudioInventoryAction(item.book_id, item.paused ? 'resume' : 'pause')); }
      catch (error) { await stock.refresh(); throw error; }
    }, item.paused ? '自动准备已恢复。' : '自动准备已暂停。');
  }
  return <TaskPage>
    <AdminTitle title='自动准备' actions={<a href='#tasks'>任务记录 <ArrowRight aria-hidden size={16} /></a>} />
    <p className='pbs-admin-caption'>随实际收听位置准备音频，分析目标领先 3 章。</p>
    <TaskFeedback {...stock} />
    <AudioFeedback error={mutation.error} notice={mutation.notice} />
    <section aria-label='按书库存' aria-busy={stock.loading}>
      {stock.data && (entries.length ? <TaskRows key={paginated ? page : 'all'} items={visible} fit paginated={paginated} estimate={272} position={position} keyOf={({ book }) => book.id}
        render={({ book, item }) => <InventoryCard key={`${book.id}:${item?.paused}`} book={book} item={item} api={api}
          disabled={stock.loading || mutation.busy || !!stock.error} toggle={toggle} />} /> : <AdminEmpty>暂无可查看的书籍。</AdminEmpty>)}
    </section>
    {stock.data && paginated && <div className='pbs-admin-actions' role='group' aria-label='库存分页'>
      <Button className='pbs-admin-button' disabled={!page} onClick={() => changePage(page - 1)}>上一页</Button>
      <small>{page + 1} / {pages}</small>
      <Button className='pbs-admin-button' disabled={page + 1 >= pages} onClick={() => changePage(page + 1)}>下一页</Button>
    </div>}
    {bookId && <a href='#tasks?view=active'>查看全部活动任务</a>}
  </TaskPage>;
}
