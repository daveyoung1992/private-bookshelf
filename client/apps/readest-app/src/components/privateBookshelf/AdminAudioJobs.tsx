import { Button } from '@headlessui/react';
import { ListChecks } from 'lucide-react';
import { useCallback } from 'react';
import { ApiError, type AdminBook, type AudioJob, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTaskStatus } from '@/services/privateBookshelf/adminTasks';
import { readingPlanAdmin, type ReadingPlanAnalysisJob } from '@/services/privateBookshelf/readingPlanAdmin';
import { useAiRead } from './AdminAiState';
import { bookHref, castHref, chapterHref, TaskDestination, TaskPage, taskKinds, taskReason } from './AdminAudioUi';
import { AdminBookTaskBoard } from './AdminBookTaskBoard';
import { chapterRangeTitle, chapterTitle, useAdminChapterTitles } from './AdminChapterRange';
import { TaskDetail, TaskFeedback, taskStatuses } from './AdminTaskDetail';
import { AdminTitle } from './AdminUi';

type Props = { api: PrivateBookshelfApi; books: AdminBook[]; initialBookId?: string; jobId?: string };
type Job = AudioJob | ReadingPlanAnalysisJob;
const poll = (job: Job) => ['queued', 'running', 'waiting', 'waiting_quota'].includes(job.status);

export function audioJobName(job: AudioJob) {
  if (job.selection?.kind === 'recordings') return '角色重录';
  if (job.regeneration) return job.regeneration.character_id === undefined ? '重新生成音频'
    : job.regeneration.character_id === null ? '旁白重录' : '角色重录';
  if ('diff_id' in job && job.diff_id) return '更新音频';
  return job.selection?.kind === 'range' ? taskKinds.targeted : '生成音频';
}

export function useAudioRange(api: PrivateBookshelfApi, book: AdminBook | undefined, job?: AudioJob) {
  const sparse = job?.selection?.kind === 'recordings';
  const current = !!book && !!job && book.id === job.book_id && (book.content_version == null || book.content_version === job.content_version);
  const start = current && !sparse ? job.chapter_start : undefined;
  const end = current && !sparse ? job.chapter_end : undefined;
  const source = start && end ? job?.replacement?.chapter_ordinal ?? job?.progress.current_chapter_ordinal ?? start : undefined;
  const labels = useAdminChapterTitles(api, book?.id ?? '', start && end ? [start, end, source ?? start] : []);
  const count = job?.selection?.kind === 'recordings' ? job.selection.count : job?.progress.chapters_total;
  const names = start && end && labels.titles.size ? chapterRangeTitle(labels.titles, { start, end }) : '';
  const range = [sparse ? '已有录音' : names, count && count > 0 && (!names || count > 1) ? `共 ${count} 章` : ''].filter(Boolean).join(' · ');
  return { current, source, range, labels, sparse };
}

function RetryInfo({ count, limit }: { count?: number; limit?: number }) {
  if (!count || count < 1) return null;
  return <><dt className='sr-only'>重试情况</dt>
    <dd style={{ gridColumn: '1 / -1' }}>{limit && limit > 0 ? `自动重试 ${count} / ${limit} 次` : `已重试 ${count} 次`}</dd></>;
}

function CurrentSegment({ current, roleId }: { current: NonNullable<AudioJob['current']>; roleId?: string | null }) {
  // Whole-range jobs synthesize whichever role speaks the line; role jobs always show the one role.
  const who = roleId !== undefined ? current.character_name ?? '旁白' : current.character_name ?? '多角色';
  const index = current.chapter_segments_total - current.chapter_segments_remaining + 1;
  return <><dt>{current.live ? '正在合成' : '下一段'}</dt><dd aria-live='polite'>
    {!current.live && <><strong>等待中</strong> · </>}<strong>{who}</strong> · {current.chapter_title} · 第 {index} / {current.chapter_segments_total} 句
    <blockquote className='pbs-task-quote'>{current.text}</blockquote></dd></>;
}

function AudioDetail({ api, book, job, disabled, refresh }: {
  api: PrivateBookshelfApi; book?: AdminBook; job: AudioJob; disabled: boolean; refresh: () => Promise<void>;
}) {
  const { current: range, source, range: rangeLabel, labels, sparse } = useAudioRange(api, book, job);
  const status = job.error === 'cast_superseded' ? 'superseded' : job.status;
  const { chapters_completed, chapters_total, segments_completed, segments_total } = job.progress;
  const replacement = job.replacement;
  const segments = replacement?.completed_segments ?? segments_completed;
  const total = replacement?.total_segments ?? segments_total;
  const roleId = job.regeneration ? job.regeneration.character_id : undefined;
  const roleName = job.regeneration?.character_name ?? job.current?.character_name ?? null;
  const live = job.current;
  const checkInventory = range && !job.regeneration && job.selection?.kind === 'range'
    && (poll(job) || status === 'paused' || status === 'failed');
  const loadKind = useCallback(async () => {
    if (!checkInventory) return null;
    const { books } = await api.adminTaskBooks({ book_id: job.book_id });
    const snapshot = books.find(entry => entry.book_id === job.book_id && entry.content_version === job.content_version);
    if (snapshot?.synthesis?.job_id === job.id) return snapshot.synthesis.kind;
    return snapshot?.active_tasks?.find(task => task.id === `audio:${job.id}`)?.kind ?? null;
  }, [api, job.id, job.book_id, job.content_version, checkInventory]);
  const kind = useAiRead(loadKind, '暂时无法核对补货方式。').data;
  const automatic = kind === 'replenishment';
  return <TaskDetail name={automatic ? taskKinds.replenishment : audioJobName(job)} title={book?.title ?? '书籍已不可用'} kind='语音' status={status}
    progress={{ completed: chapters_completed, total: chapters_total }} range={rangeLabel} reason={taskReason(job.error, true)}
    retryAt={job.retry_at} disabled={disabled} refresh={refresh}
    note={!range ? '原章节已不可用，仅可查看任务记录。' : live ? `${live.live ? '正在合成' : '等待中'} ${roleName ?? ''} · ${live.chapter_title}` : undefined}
    actions={range && status !== 'superseded' ? job.actions : []} act={(action) => api.adminAudioJobAction(job.id, action)}
    source={range && <>
      {source && <TaskDestination icon={<ListChecks size={16} />} name={status === 'ready' ? '播放章节录音' : '查看源章节'} href={chapterHref(job.book_id, source)}>
        {book?.title} · {chapterTitle(labels.titles, source)}
      </TaskDestination>}
      <div className='pbs-admin-actions'>
        {source && <a href={chapterHref(job.book_id, source, 'analysis')}>查看章节分析</a>}
        <a href={castHref(job.book_id, 'tasks')}>人物与配音</a>
        {job.error === 'storage_full' && <a href='#storage'>存储空间</a>}
        {labels.error && <Button className='pbs-admin-button' onClick={() => void labels.refresh()}>重试读取章名</Button>}
      </div>
    </>}>
    {!sparse && total > 0 && <><dt>{replacement ? '换声进度' : '已录片段'}</dt><dd>{segments} / {total} 段</dd></>}
    {automatic && <><dt>补货方式</dt><dd>重试时按当前收听位置续补。</dd></>}
    {!kind && checkInventory && job.actions.includes('retry') && <><dt>重试范围</dt><dd>自动补货按当前收听位置续补，手动补齐沿用所选范围。</dd></>}
    {roleId !== undefined && <><dt>重录角色</dt><dd>{roleName ?? (roleId === null ? '旁白' : '该角色')}</dd></>}
    {live && range && <CurrentSegment current={live} roleId={roleId} />}
    <RetryInfo count={job.retry_count} limit={job.max_retries} />
  </TaskDetail>;
}

function JobDetail({ api, books, initialBookId, jobId }: Props & { jobId: string }) {
  const load = useCallback(async (signal: AbortSignal): Promise<Job> => {
    let job: Job;
    try { job = await api.adminAudioJob(jobId); }
    catch (error) {
      // Existing book-scoped analysis links share the audio route, but use a separate job store.
      if (!(error instanceof ApiError && error.status === 404 && initialBookId)) throw error;
      signal.throwIfAborted();
      job = await readingPlanAdmin(api, initialBookId).job(jobId);
    }
    if (job.id !== jobId || (initialBookId && 'book_id' in job && job.book_id !== initialBookId)) throw new Error('Wrong task');
    return job;
  }, [api, initialBookId, jobId]);
  const read = useAiRead(load, '暂时无法读取这项任务，请核对书籍和任务。', poll);
  const job = read.data;
  if (!job) return <TaskPage><AdminTitle title='任务详情' /><TaskFeedback {...read} /><a href='#tasks'>返回任务列表</a></TaskPage>;
  const book = books.find(({ id }) => id === ('book_id' in job ? job.book_id : initialBookId));
  const disabled = read.loading || !!read.error;
  return <>
    <TaskFeedback {...read} />
    {'progress' in job ? <AudioDetail api={api} job={job} book={book} disabled={disabled} refresh={read.refresh} />
      : <TaskDetail name={taskKinds.reading_analysis} title={book?.title ?? '书籍已不可用'} kind='分析'
        status={Object.hasOwn(taskStatuses, job.status) ? job.status as AdminTaskStatus : 'waiting'}
        progress={{ completed: job.completed, total: job.total }} range={job.total > 0 ? `共 ${job.total} 章` : undefined}
        reason={taskReason(job.error)} retryAt={job.retry_at} disabled={disabled} refresh={read.refresh}
        actions={book ? job.actions : []} act={(action) => readingPlanAdmin(api, initialBookId!).jobAction(jobId, action)}
        source={book && <TaskDestination name='查看书籍章节' href={bookHref(book.id)} icon={<ListChecks size={16} />}>{book.title}</TaskDestination>}>
        <RetryInfo count={job.retry_count} />
      </TaskDetail>}
  </>;
}

export function AdminAudioJobs(props: Props) {
  return props.jobId ? <JobDetail key={`${props.initialBookId}:${props.jobId}`} {...props} jobId={props.jobId} />
    : <AdminBookTaskBoard key={props.initialBookId} api={props.api} books={props.books} bookId={props.initialBookId} />;
}
