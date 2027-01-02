import { Button, Checkbox, Field, Label } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { aiError, AiFeedback, AiTime, useAiMutation, useAiRead } from './AdminAiState';
import { taskHref, tasksHref } from './AdminAudioUi';
import { ChapterRangeControls, chapterRangeTitle, useAdminChapterTitles, type AdminChapterTitleLookup, type ChapterRange, type Scope } from './AdminChapterRange';

type Request = Parameters<PrivateBookshelfApi['adminStartAiJob']>[0];
type Props = {
  api: PrivateBookshelfApi;
  bookId: string;
  book?: Pick<AdminBook, 'title' | 'content_version'>;
  mutation: ReturnType<typeof useAiMutation>;
  onAccepted: (id: string) => void;
};

export function AnalysisOptions({ rebuild, change }: { rebuild: boolean; change: (value: boolean) => void }) {
  return <Field className='pbs-admin-check min-h-11'>
    <Checkbox as='span' checked={rebuild} onChange={change}
      className='flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--admin-control)] data-[checked]:bg-[var(--admin-primary)] data-[checked]:text-white'>
      {rebuild && '✓'}
    </Checkbox>
    <Label>重新分析已有结果的章节</Label>
  </Field>;
}

function overlaps(ranges: ChapterRange[], ordinal: number) {
  return ranges.some(({ start, end }) => start <= ordinal && ordinal <= end);
}

export function AnalysisConfirmation({ api, bookId, book, mutation, onAccepted, total, range, titles, rebuild, edit }: Props & {
  total: number; range: ChapterRange; titles: AdminChapterTitleLookup; rebuild: boolean; edit: () => void;
}) {
  const { start, end } = range;
  const count = end - start + 1;
  const directory = titles.directory;
  const version = book?.content_version;
  const load = useCallback(async (signal: AbortSignal) => {
    if (!directory?.analysis_base?.trim() || directory.total_chapters !== total || (version != null && directory.content_version !== version) ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end > total || end < start) {
      throw new ApiError(409, '正文已变化', 'book_changed');
    }
    const [preview, jobs, settings] = await Promise.all([
      api.previewChapterReprocess(bookId, { start, end, mode: 'analysis', force: false }),
      api.adminAiJobs(bookId, signal), api.adminAiSettings(),
    ]);
    const ordinals = new Set(preview.chapters.map(chapter => chapter.ordinal));
    const missing = new Set(preview.missing);
    if (preview.chapters.length !== count || ordinals.size !== count || [...ordinals].some(n => !Number.isSafeInteger(n) || n < start || n > end) ||
        missing.size !== preview.missing.length || preview.missing.some(n => !ordinals.has(n))) throw new ApiError(409, '范围已变化', 'book_changed');
    const active = jobs.filter(job => job.current && job.bookId === bookId && ['queued', 'running', 'paused', 'waiting_quota'].includes(job.status) &&
      (!job.ranges?.length || job.ranges.some(r => r.start <= end && r.end >= start)));
    const pending = active.flatMap(job => job.ranges ?? []);
    const needs = preview.chapters.filter(chapter => rebuild || missing.has(chapter.ordinal));
    const waiting = needs.filter(chapter => overlaps(pending, chapter.ordinal)).length;
    const enabled = settings.models.filter(model => model.enabled);
    const available = enabled.some(model => model.active);
    const recovery = !available && enabled.flatMap(model => model.cooldown_until ? [model.cooldown_until] : []).sort()[0];
    const request: Request = { target: { book_id: bookId, analysis_base: directory.analysis_base, ranges: [{ start, end }] },
      mode: rebuild ? 'rebuild' : 'missing', request_id: crypto.randomUUID() };
    return { request, active, waiting, missing: preview.missing, reuse: count - needs.length, expires: preview.expires_at,
      chars: needs.reduce((sum, chapter) => sum + chapter.ai_chars, 0), recovery, blocked: !!needs.length && !available && !recovery };
  }, [api, bookId, directory, version, start, end, count, total, rebuild]);
  const read = useAiRead(load, '无法核对范围和分析用量，请重新读取。');
  const data = read.data;
  const [expired, setExpired] = useState(false);
  const [failure, setFailure] = useState('');
  const [unknown, setUnknown] = useState<Request>();
  const mounted = useRef(false);
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    notice.current?.focus({ preventScroll: true });
    notice.current?.scrollIntoView?.({ block: 'nearest' });
  }, [failure, unknown]);
  useEffect(() => {
    setExpired(false);
    if (data?.expires === undefined) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, data.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [data]);

  function submit(request: Request) {
    if (mutation.busy) return;
    if (!unknown && data?.expires !== undefined && data.expires <= Date.now()) { setExpired(true); return; }
    const source = window.location.hash;
    void mutation.run(async () => {
      setFailure('');
      let job;
      try {
        job = await api.adminStartAiJob(request);
        if (!job?.id) throw new Error('Missing analysis receipt');
      } catch (error) {
        if (!mounted.current) return;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
          setFailure(aiError(error, '提交未受理，请重新核对。'));
        } else {
          setUnknown(request);
          // A list entry with the same range is not proof that this request was accepted.
          try { await api.adminAiJobs(bookId); } catch { setFailure('暂时无法读取任务，请稍后核实。'); }
        }
        return;
      }
      if (mounted.current && window.location.hash === source) onAccepted(job.id);
    }, '');
  }

  return <div className='pbs-admin-stack'>
    <div ref={notice} tabIndex={-1} className='pbs-admin-inset grid gap-1'>
      {book && <strong>《{book.title}》</strong>}
      <strong>{start === 1 && end === total && count > 1 ? '全书' : count === 1 ? '单章' : '连续章节'} · 共 {count} 章</strong>
      <p>{chapterRangeTitle(titles.titles, range)}</p>
      <p>{rebuild ? '重新分析' : '仅补缺'}，保留现有录音，不更新音频。</p>
    </div>
    {failure && <p role='alert' className='pbs-admin-message error'>{failure}</p>}
    {unknown ? <>
      <p role='status'>提交结果尚未确认，请先核对本书任务。用原请求核实时，若上次未受理，将按原范围创建任务。</p>
      <div className='pbs-admin-actions'>
        <a href={tasksHref({ book: bookId })}>查看本书进行中任务</a>
        <a href={tasksHref({ view: 'history', book: bookId })}>查看本书近期记录</a>
      </div>
      <Button type='button' className='pbs-admin-button' disabled={mutation.busy} onClick={() => submit(unknown)}>
        {mutation.busy ? '正在核实…' : '用原请求核实'}
      </Button>
    </> : <>
      <AiFeedback loading={read.loading} error={read.error} retry={() => void read.refresh()} />
      {data && !read.loading && !read.error && <>
        <div role='group' aria-label='用量与费用' className='grid gap-2 rounded-xl bg-[var(--admin-warn-bg)] p-4 text-sm text-[var(--admin-warn)]'>
          <p>选中 {count} 章 · 可复用 {data.reuse} 章 · 需分析 {count - data.reuse} 章</p>
          <p>首次分析 {data.missing.length} 章{rebuild && ` · 重新分析 ${count - data.missing.length} 章`}</p>
          {!!data.missing.length && <details><summary>查看全部未分析章节的目录序号</summary>{data.missing.join('、')}</details>}
          {data.reuse < count && <p>预计 AI 字符数 {data.chars.toLocaleString('zh-CN')}。可能消耗分析额度，费用暂无法准确估算。补齐全书后生成人物简介可能另计用量。</p>}
          {!!data.active.length && <p>本书已有未完成的分析任务。{data.waiting > 0 && `需分析章节中有 ${data.waiting} 章与在途范围重叠。`}
            {rebuild && '已派发的分析可能需要再执行一次，另计用量。'} <a href={taskHref('detail', `ai:${data.active[0]!.id}`)}>查看已有任务</a></p>}
        </div>
        {data.blocked && <p role='alert'>暂无可用的分析服务。 <a href='#analysis-settings'>检查分析设置</a></p>}
        {data.recovery && <p>可提交任务排队。预计最早恢复时间 <AiTime value={data.recovery} /></p>}
        {expired && <p role='alert'>用量信息已过期，请重新核对。</p>}
        {!failure && !expired && <Button type='button' className='pbs-admin-button primary !min-h-12 !w-full' disabled={data.blocked || mutation.busy}
          onClick={() => submit(data.request)}>{mutation.busy ? '正在提交…' : `确认${rebuild ? '重新分析' : '分析'} ${count} 章`}</Button>}
      </>}
    </>}
    <Button type='button' className='pbs-admin-button' disabled={mutation.busy} onClick={edit}>修改范围</Button>
  </div>;
}

export function AdminAnalysisForm(props: Props & { initial?: ChapterRange }) {
  const { api, bookId, mutation, initial } = props;
  const [scope, setScope] = useState<Scope>();
  const [range, setRange] = useState(initial ?? { start: 1, end: 1 });
  const [review, setReview] = useState(false);
  const [rebuild, setRebuild] = useState(false);
  const titles = useAdminChapterTitles(api, bookId, [range.start, range.end]);
  const total = titles.directory?.total_chapters ?? 0;
  if (review) return <AnalysisConfirmation {...props} total={total} range={range} titles={titles} rebuild={rebuild}
    edit={() => { setReview(false); void titles.refresh(); }} />;
  return <>
    <ChapterRangeControls api={api} bookId={bookId} total={total || range.end} titleLookup={titles} value={range}
      initialScope={scope} onScopeChange={setScope} initialOrdinal={initial?.start} onChange={setRange} disabled={!total || mutation.busy}
      options={<AnalysisOptions rebuild={rebuild} change={setRebuild} />} />
    <p>默认只补缺失的分析，保留现有录音。</p>
    <Button type='button' className='pbs-admin-button primary pbs-task-submit' disabled={titles.loading || !!titles.error || !total || mutation.busy}
      onClick={() => setReview(true)}>下一步，核对范围</Button>
  </>;
}
