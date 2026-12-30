import { Button, Select } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type AdminBook, type BookAudioPage, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AiTime, useAiMutation, useAiRead } from './AdminAiState';
import { AdminChapterRange, type ChapterRange, useAdminChapterTitles } from './AdminChapterRange';
import { AudioFeedback, audioJobsHref, bookHref, castHref, chapterHref, TaskPage, taskHref, taskKinds, taskReason, tasksHref } from './AdminAudioUi';
import { TaskFeedback } from './AdminTaskDetail';
import { returnFromForm } from './AdminTaskCreation';
import { AdminEmpty, AdminTitle } from './AdminUi';

type Props = {
  api: PrivateBookshelfApi; books: AdminBook[]; initialBookId: string; mode: 'fill' | 'analysis';
  source?: string;
  onSubmitted: (bookId: string, taskId?: string) => void;
};
type Fields = Pick<Props, 'api' | 'onSubmitted'> & { book: AdminBook; busy: boolean; submit: (work: () => Promise<void>) => void };

// Never continue submitting ranges after leaving the confirmation page.
function useCurrentPage() {
  const ref = useRef(false);
  useEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return () => ref.current;
}

export async function wholeBookRange(api: PrivateBookshelfApi, bookId: string, signal: AbortSignal, version?: number | null) {
  const first = await api.adminChapterMedia.list(bookId, { page: 1, signal });
  const count = first.total_chapters;
  if (!count || (version != null && first.content_version !== version)) return null;
  const page = Math.ceil(count / first.per_page);
  const last = page > 1 ? await api.adminChapterMedia.list(bookId, { page, per_page: first.per_page, signal }) : first;
  const start = first.chapters[0], end = last.chapters.at(-1);
  if (first.content_version !== last.content_version || count !== last.total_chapters || start?.chapter_ordinal !== 1 || end?.chapter_ordinal !== count ||
      !start.title.trim() || !end.title.trim()) throw new Error('Directory changed');
  if (first.analysis_base !== last.analysis_base) throw new Error('Directory changed');
  return { base: first.analysis_base, count, title: count === 1 ? start.title : `${start.title} 至 ${end.title}`, first: start.title };
}

function CheckSubmission({ book }: { book: AdminBook }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    const main = node?.closest('main');
    if (!node || !main) return;
    node.focus({ preventScroll: true });
    main.scrollTop += node.getBoundingClientRect().top - main.getBoundingClientRect().top - 12;
  }, []);
  return <div ref={ref} tabIndex={-1} className='pbs-admin-stack'>
    <p role='status'>《{book.title}》提交结果尚未确认，请先核对本书任务。</p>
    <div className='pbs-admin-actions'>
      <a href={tasksHref({ book: book.id })}>查看本书进行中任务</a>
      <a href={tasksHref({ view: 'history', book: book.id })}>查看本书近期记录</a>
    </div>
  </div>;
}

function WholeBook({ api, book, busy, submit, onSubmitted }: Fields) {
  const current = useCurrentPage();
  const load = useCallback(async (signal: AbortSignal) => {
    const [scope, jobs, settings] = await Promise.all([
      wholeBookRange(api, book.id, signal, book.content_version), api.adminAiJobs(book.id, signal), api.adminAiSettings(),
    ]);
    if (scope && !scope.base) throw new Error('Missing analysis base');
    const conflict = jobs.find((job) => job.current && job.bookId === book.id && ['queued', 'running', 'paused', 'waiting_quota'].includes(job.status));
    const enabled = settings.models.filter((model) => model.enabled);
    const active = enabled.some((model) => model.active);
    const recovery = active ? undefined : enabled.flatMap((model) => model.cooldown_until ? [model.cooldown_until] : []).sort()[0];
    return { scope, conflict, recovery, available: active || !!recovery };
  }, [api, book.id, book.content_version]);
  const read = useAiRead(load, '无法核对全书范围和分析服务。');
  const data = read.data;
  const [unknown, setUnknown] = useState(false);
  return <>
    <TaskFeedback {...read} />
    {unknown && <CheckSubmission book={book} />}
    {data && (data.conflict ? <a href={taskHref('detail', `ai:${data.conflict.id}`)}>已有未完成的分析任务，查看任务</a>
      : !data.scope ? <AdminEmpty>没有可分析的章节，请核对当前书籍。</AdminEmpty> : <>
        <div className='pbs-admin-inset'><strong>共 {data.scope.count} 章</strong><p>{data.scope.title}</p></div>
        <p>分析全书人物、对白和语气，保留现有录音，可能消耗分析额度。如有自动配音待办，可能发布或补充配音并产生合成用量。</p>
        {!data.available && <p role='alert'>暂无可用的分析服务。 <a href='#analysis-settings'>检查分析设置</a></p>}
        {data.recovery && <p>可提交任务排队。预计最早恢复时间 <AiTime value={data.recovery} /></p>}
        {!unknown && <Button className='pbs-admin-button primary pbs-task-submit'
          disabled={busy || read.loading || !!read.error || !data.available} onClick={() => submit(async () => {
            const source = window.location.hash;
            let accepted;
            try { accepted = await api.adminStartAiJob(book.id, data.scope!.base!); }
            catch (error) {
              const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500;
              if (!rejected) setUnknown(true);
              await read.refresh();
              if (rejected) throw error;
              return;
            }
            if (current() && window.location.hash === source) onSubmitted(book.id, `ai:${accepted.id}`);
          })}>{busy ? '正在提交…' : '确认全书分析'}</Button>}
      </>)}
  </>;
}

// Each write accepts one continuous range. Never bridge a gap of complete recordings.
async function missingRanges(api: PrivateBookshelfApi, bookId: string, first: BookAudioPage, range: ChapterRange, signal: AbortSignal) {
  const runs: ChapterRange[] = [];
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end > first.total_chapters || end < start || !(first.per_page > 0)) {
    throw new Error('Invalid scope');
  }
  let expected = start;
  for (let page = Math.ceil(start / first.per_page); page <= Math.ceil(end / first.per_page); page++) {
    signal.throwIfAborted();
    const data = await api.adminChapterMedia.list(bookId, { page, per_page: first.per_page, signal });
    if (data.content_version !== first.content_version || data.cast_revision_id !== first.cast_revision_id ||
        data.total_chapters !== first.total_chapters || data.per_page !== first.per_page) throw new Error('Directory changed');
    for (const { chapter_ordinal: ordinal, title, status } of data.chapters) {
      if (ordinal < start || ordinal > end) continue;
      if (ordinal !== expected++ || !title.trim()) throw new Error('Incomplete directory');
      if (status === 'complete') continue;
      const last = runs.at(-1);
      if (last && last.end + 1 === ordinal) last.end = ordinal;
      else runs.push({ start: ordinal, end: ordinal });
    }
  }
  if (expected !== end + 1) throw new Error('Incomplete range');
  return { runs, count: runs.reduce((total, run) => total + run.end - run.start + 1, 0) };
}

function FillPreview({ api, book, first, range, busy, submit, onSubmitted }: Fields & { first: BookAudioPage; range: ChapterRange }) {
  const current = useCurrentPage();
  const { start, end } = range;
  const load = useCallback(async (signal: AbortSignal) => {
    const [{ runs, count }, jobs] = await Promise.all([
      missingRanges(api, book.id, first, { start, end }, signal), api.adminAudioJobs(book.id),
    ]);
    const conflict = jobs.find((job) => job.book_id === book.id && job.content_version === first.content_version &&
      ['queued', 'running', 'waiting', 'paused'].includes(job.status) && runs.some(({ start, end }) =>
        job.chapter_start != null && job.chapter_end != null && job.chapter_start <= end && job.chapter_end >= start));
    return { runs, count, conflict };
  }, [api, book.id, first, start, end]);
  const read = useAiRead(load, '无法核对录音缺口，章节或配音可能已变化。');
  const data = read.data;
  const playable = data ? end - start + 1 - data.count : 0;
  const [failure, setFailure] = useState<{ message: string; firstId?: string; unknown: boolean }>();
  async function create(runs: ChapterRange[]) {
    const source = window.location.hash;
    const submitted: string[] = [];
    try {
      for (const run of runs) {
        if (!current() || window.location.hash !== source) return;
        submitted.push((await api.adminStartAudioJob(book.id, run)).id);
      }
      if (current() && window.location.hash === source) onSubmitted(book.id);
    } catch (error) {
      const unknown = !(error instanceof ApiError && error.status >= 400 && error.status < 500);
      const reason = !unknown ? taskReason(error.code, true) || '本次提交未受理。' : '本次任务是否创建尚未确认。';
      const created = submitted.length ? `已确认创建 ${submitted.length} 个任务。` : '';
      setFailure({ message: `${created}${reason}已停止后续提交。`, firstId: submitted[0], unknown });
      await read.refresh();
    }
  }
  if (failure) return <>
    <p role='alert' className='pbs-admin-message error'>{failure.message}</p>
    {failure.firstId && <a href={audioJobsHref(book.id, failure.firstId)}>查看已提交的任务</a>}
    {data?.conflict && data.conflict.id !== failure.firstId && <a href={audioJobsHref(book.id, data.conflict.id)}>查看范围内的任务</a>}
    {failure.unknown ? <CheckSubmission book={book} /> : <a href={tasksHref({ book: book.id })}>查看本书进行中任务</a>}
  </>;
  return <>
    <TaskFeedback {...read} />
    {data && (data.count === 0 ? <p>所选章节均已完整可播，无需补齐。</p> : <>
      <div className='pbs-admin-inset'><strong>需补齐 {data.count} 章</strong>{playable > 0 && <p>已可播 {playable} 章</p>}</div>
      {data.conflict ? <a href={audioJobsHref(book.id, data.conflict.id)}>范围内已有未完成的语音任务，查看任务</a> : <>
        <p>{data.runs.length > 1 && `分为 ${data.runs.length} 个任务。`}只补缺失片段，保留已有录音。必要时先分析，可能消耗分析及合成额度。</p>
        <Button className='pbs-admin-button primary pbs-task-submit' disabled={busy || read.loading || !!read.error}
          onClick={() => submit(() => create(data.runs))}>{busy ? '正在提交…' : `确认补齐 ${data.count} 章`}</Button>
      </>}
    </>)}
  </>;
}

function FillFields(props: Fields) {
  const { api, book, busy } = props;
  const load = useCallback(async (signal: AbortSignal) => {
    const [cast, first, stock] = await Promise.all([api.adminBookCast(book.id, signal), api.adminChapterMedia.list(book.id, { page: 1, signal }), api.adminAudioInventory()]);
    return { cast, first, focus: stock.find((entry) => entry.book_id === book.id)?.focus_ordinal ?? 1 };
  }, [api, book.id]);
  const read = useAiRead(load, '暂时无法读取本书的配音和章节。');
  const data = read.data;
  const [selection, setSelection] = useState<ChapterRange>();
  const total = data?.first.total_chapters ?? 0;
  const focus = Math.min(Math.max(data?.focus ?? 1, 1), Math.max(1, total));
  const range = selection ?? { start: focus, end: Math.min(total, focus + 4) };
  const blocked = !data ? '' : !total ? '当前正文没有章节。' : data.cast.reason ? taskReason(data.cast.reason, true)
    : data.cast.content_version !== data.first.content_version || data.cast.cast_revision_id !== data.first.cast_revision_id
      ? '章节或配音已变化，请刷新章节。' : !data.cast.ready ? '请先设置本书的角色配音。' : '';
  const labels = useAdminChapterTitles(api, book.id, data && !blocked ? [range.start, range.end] : []);
  return <>
    <TaskFeedback {...read} />
    {blocked && <><p role='alert'>{blocked}</p><div className='pbs-admin-actions'>
      <a href={castHref(book.id, 'tasks')}>查看本书配音</a><a href={chapterHref(book.id, focus, 'analysis')}>查看章节分析</a>
      <Button className='pbs-admin-button' disabled={busy || read.loading} onClick={() => void read.refresh()}>刷新章节</Button>
    </div></>}
    {data && !blocked && !read.error && <>
      <AdminChapterRange api={api} bookId={book.id} total={total} initialOrdinal={focus} value={range} onChange={setSelection} disabled={busy} titleLookup={labels} />
      <FillPreview key={`${range.start}-${range.end}`} {...props} busy={busy || labels.loading || !!labels.error} first={data.first} range={range} />
    </>}
  </>;
}

export function AdminAudioForm({ api, books, initialBookId, mode, onSubmitted, source }: Props) {
  const [bookId, setBookId] = useState(initialBookId);
  const book = books.find((entry) => entry.id === bookId);
  const mutation = useAiMutation();
  const [submittedBook, setSubmittedBook] = useState('');
  const Fields = mode === 'analysis' ? WholeBook : FillFields;
  const fromBook = mode === 'fill' && !source && !!initialBookId;
  const back = source ?? (fromBook ? bookHref(initialBookId) : tasksHref());
  return <TaskPage>
    <AdminTitle title={mode === 'analysis' ? taskKinds.analysis : taskKinds.targeted} actions={
      <a href={back} onClick={event => returnFromForm(event, api)}>{fromBook ? '返回章节列表' : '返回任务列表'}</a>} />
    <section className='pbs-admin-panel pbs-admin-stack'>
      <label className='pbs-admin-field'>选择书籍
        <Select value={book ? bookId : ''} disabled={mutation.busy} onChange={(event) => setBookId(event.target.value)}>
          {!book && <option value=''>请选择书籍</option>}
          {books.map((entry) => <option key={entry.id} value={entry.id}>{entry.title}{entry.enabled ? '' : ' · 已下架'}</option>)}
        </Select>
      </label>
      {mode === 'fill' && <p>自动补货跟随收听位置。手动补齐仅补缺失片段，整章重录和角色重录请从章节操作发起。</p>}
      {book && (book.enabled ? <Fields key={book.id} api={api} book={book} busy={mutation.busy} onSubmitted={onSubmitted}
        submit={(work) => { setSubmittedBook(book.id); void mutation.run(work, ''); }} /> : <p role='alert'>请先上架本书。 <a href='#books'>返回书库</a></p>)}
      {submittedBook === bookId && <AudioFeedback error={mutation.error} />}
    </section>
  </TaskPage>;
}
