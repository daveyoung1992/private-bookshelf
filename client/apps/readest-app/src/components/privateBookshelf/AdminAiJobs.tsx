import { Button, Select } from '@headlessui/react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { readingPlanAdmin, type ReadingPlanAnalysisJob } from '@/services/privateBookshelf/readingPlanAdmin';
import type { AdminBook, AiJob as Job, AiJobAction as JobAction, AiSettings, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AdminEmpty, AdminStatus, AdminTitle, ConfirmAction, matchesSearch } from './AdminUi';
import { AiFeedback, AiTime, isPartialAnalysisReady, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAiReview } from './AdminAiReview';
import { aiJobHref, AudioProgress, castHref, chapterHref, TaskLink, taskReason, TaskRows } from './AdminAudioUi';

const statuses: Record<Job['status'] | 'inventory_ready', string> = {
  queued: '排队中', running: '分析中', paused: '已暂停', waiting_quota: '等待额度',
  inventory_ready: '按需库存已达标', ready: '全书分析完成', failed: '失败', canceled: '已取消',
};
const displayStatus = (job: Job) => isPartialAnalysisReady(job) ? 'inventory_ready' : job.status;
const actions: Record<JobAction, { label: string; notice: string }> = {
  pause: { label: '暂停', notice: '任务已暂停。' },
  resume: { label: '恢复', notice: '任务已恢复排队。' },
  retry: { label: '重试', notice: '任务已重新排队。' },
  cancel: { label: '取消任务', notice: '任务已取消。' },
};

const inProgress = (job: Job) => job.status === 'queued' || job.status === 'running' || job.status === 'waiting_quota' || !!job.retryAt;
const pollJobs = (jobs: Job[]) => jobs.some(inProgress);
type JobStatus = Awaited<ReturnType<PrivateBookshelfApi['adminAiJobStatus']>>;
const pollResult = (detail: JobStatus | null) => !!detail?.job.current && inProgress(detail.job);
const activeJob = (jobs?: Job[]) => jobs?.find((job) => job.current && (inProgress(job) || job.status === 'paused'));

function JobState({ job }: { job: Job }) {
  const reason = taskReason(job.error);
  return <div>
    <AdminStatus active={job.status === 'ready' || job.status === 'running'} warning={!!reason || job.status === 'failed' || job.status === 'waiting_quota'}>
      {job.status === 'queued' && job.error === 'not_configured' ? '等待配置分析模型' : statuses[displayStatus(job)]}
    </AdminStatus>
    {reason && <><br /><small>{reason}</small></>}
    {!!job.retryCount && job.maxRetry !== undefined && <><br /><small>本段自动重试 {job.retryCount} / {job.maxRetry} 次</small></>}
    {(job.status === 'running' || job.retryAt) && job.chapterResponseTimeoutMs !== undefined &&
      <><br /><small>当前响应等待上限 {job.chapterResponseTimeoutMs / 1000} 秒</small></>}
    {job.retryAt && <><br /><small>预计自动重试 <AiTime value={job.retryAt} /></small></>}
  </div>;
}

function JobModel({ job }: { job: Job }) {
  return job.modelId ? <a href={`#ai-providers/${encodeURIComponent(job.accountId)}`}>
    最近使用 {job.accountId} / {job.modelId}
  </a> : <span>尚未调用模型</span>;
}

function JobProgress({ job }: { job: Job }) {
  return <div><span>已分析 {job.completedChapters} / {job.totalChapters} 章</span>
    {job.totalChapters > 0 && <progress className='block' aria-label='分析进度' value={job.completedChapters} max={job.totalChapters} />}
  </div>;
}

export function AdminImportedAiStatus({ api, bookId }: { api: PrivateBookshelfApi; bookId: string }) {
  const load = useCallback((signal: AbortSignal) => api.adminAiJobs(bookId, signal), [api, bookId]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的分析任务。', pollJobs);
  const job = activeJob(data) ?? data?.find((entry) => entry.current);
  return <div className='pbs-admin-inset pbs-admin-stack'>
    <h3>导入后的人物分析</h3>
    <AiFeedback error={error} loading={loading} retry={error ? () => void refresh() : undefined} />
    {job ? <div className='pbs-admin-actions'><JobState job={job} /><JobProgress job={job} /><JobModel job={job} /></div>
      : data && <p className='pbs-admin-caption'>暂无本书的分析任务。可查看分析模型配置或手动发起。</p>}
    <div className='pbs-admin-actions'>
      <a className='pbs-admin-button' href={job ? aiJobHref(job.id) : '#jobs'}>查看人物分析任务</a>
      {data && (!job || job.error === 'not_configured' || job.error === 'model_unavailable') && <a href='#analysis-settings'>分析模型设置</a>}
    </div>
  </div>;
}

function JobControls({ job, disabled, act }: {
  job: Job; disabled: boolean; act: (action: JobAction) => Promise<boolean>;
}) {
  if (!job.current) return null;
  const available: JobAction[] = [];
  if (['queued', 'running', 'waiting_quota'].includes(job.status)) available.push('pause');
  if (job.status === 'paused') available.push('resume');
  if (job.status === 'failed' || job.status === 'waiting_quota') available.push('retry');
  if (available.length) available.push('cancel');
  return <AnalysisActions allowed={'actions' in job && Array.isArray(job.actions) ? job.actions : available} disabled={disabled} act={act} />;
}

function AnalysisActions({ allowed, disabled, act }: {
  allowed: JobAction[]; disabled: boolean; act: (action: JobAction) => Promise<boolean>;
}) {
  return <div className='pbs-admin-actions'>
    {allowed.filter((action) => Object.hasOwn(actions, action)).map((action) => action === 'cancel'
      ? <ConfirmAction key={action} label={actions.cancel.label} confirm='确认取消任务' disabled={disabled}
        onConfirm={() => act('cancel')}>取消这项分析任务？已取得的部分结果仍可查看。</ConfirmAction>
      : <Button key={action} className='pbs-admin-button' disabled={disabled}
        onClick={() => void act(action)}>{actions[action].label}</Button>)}
  </div>;
}

function JobTable({ jobs, books, selectedId, controls }: {
  jobs: Job[]; books: AdminBook[]; selectedId?: string; controls?: (job: Job) => ReactNode;
}) {
  const byBook = new Map(books.map((book) => [book.id, book]));
  return <TaskRows items={jobs} keyOf={(job) => job.id} render={(job) => <>
    <TaskLink name='查看人物分析结果' title={byBook.get(job.bookId)?.title ?? '书籍已不可用'} href={aiJobHref(job.id)}
      status={statuses[displayStatus(job)]} warning={!!job.error || ['failed', 'waiting_quota'].includes(job.status)}
      active={job.status === 'ready' || job.status === 'running'}
      summary={<>{!job.current && '历史任务 · '}{selectedId === job.id && '当前查看 · '}<AiTime value={job.updatedAt} /></>}>
      <JobProgress job={job} />
      {job.error && <small style={{ color: 'var(--admin-warn)' }}>{taskReason(job.error)}</small>}
      {job.retryAt && <small> 预计自动重试 <AiTime value={job.retryAt} /></small>}
    </TaskLink>
    <JobModel job={job} />
    {controls?.(job)}
  </>} />;
}

function JobResult({ api, jobId, bookId, refreshCount, books }: {
  api: PrivateBookshelfApi; jobId: string; bookId?: string; refreshCount?: number; books?: AdminBook[];
}) {
  const load = useCallback(async (signal: AbortSignal) => {
    const detail = await api.adminAiJobStatus(jobId, signal);
    if (detail.job.id !== jobId || (bookId && detail.job.bookId !== bookId)) return null;
    return detail;
  }, [api, bookId, jobId, refreshCount]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取人物分析结果。', pollResult);
  const mutation = useAiMutation();
  const act = (action: JobAction) => mutation.run(async () => {
    try { await api.adminAiJobAction(jobId, action); }
    finally { await refresh(); }
  }, actions[action].notice);
  return <>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <h2>{books?.find((book) => book.id === data?.job.bookId)?.title ?? '人物分析结果'}</h2>
        <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy}
          onClick={() => void refresh()}>刷新结果</button>
      </div>
      <AiFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} busy={mutation.busy} />
      {data === null && <AdminEmpty>这项任务不属于当前书籍。</AdminEmpty>}
      {data && <>
        <div className='pbs-admin-actions'>
          <JobState job={data.job} /><AiTime value={data.job.updatedAt} />
          <JobProgress job={data.job} />
          <JobModel job={data.job} />
        </div>
        {data.job.current && isPartialAnalysisReady(data.job) && <div className='pbs-admin-actions'>
          <p className='pbs-admin-caption'>如需复核全书，可手动继续分析剩余章节。</p>
          {!bookId && <FullBookAnalysis api={api} bookId={data.job.bookId} busy={loading || !!error || mutation.busy} onStarted={refresh} />}
        </div>}
        {data.job.current ? <div className='pbs-admin-actions'>
          <a href={chapterHref(data.job.bookId, 1, 'analysis')}>查看章节分析</a>
          <a href={castHref(data.job.bookId)}>查看角色配音</a>
          {data.job.error && <a href='#analysis-settings'>分析模型设置</a>}
        </div> : <p>历史任务，仅供查看。正文已变化，当前无法继续执行。</p>}
        {!bookId && <JobControls job={data.job} disabled={mutation.busy || loading || !!error} act={act} />}
      </>}
    </section>
    {data && (data.job.completedChapters > 0
      ? <AdminAiReview api={api} status={data} disabled={loading || !!error} refresh={refresh} />
      : <section className='pbs-admin-panel'><AdminEmpty>完成首章分析后，这里会显示识别到的人物及原文证据。</AdminEmpty></section>)}
  </>;
}

export function AdminAiJobs({ api, books, jobId }: { api: PrivateBookshelfApi; books: AdminBook[]; jobId: string }) {
  return <>
    <AdminTitle title={jobId ? '人物分析结果' : 'AI 任务'} actions={<>
      <a className='pbs-admin-button' href='#tasks'>任务记录</a>
      {jobId ? <a className='pbs-admin-button' href='#jobs'>返回 AI 任务</a>
        : <a className='pbs-admin-button' href='#analysis-settings'>模型设置</a>}
    </>} />
    {jobId ? <JobResult key={jobId} api={api} books={books} jobId={jobId} /> : <JobList api={api} books={books} />}
  </>;
}

function JobList({ api, books }: { api: PrivateBookshelfApi; books: AdminBook[] }) {
  const load = useCallback((signal: AbortSignal) => api.adminAiJobs(undefined, signal), [api]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取人物分析任务。', pollJobs);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const bookNames = new Map(books.map(({ id, title }) => [id, title]));
  const visible = data?.filter((job) => matchesSearch(query, bookNames.get(job.bookId)) && (!status || status === displayStatus(job)));
  const [bookId, setBookId] = useState('');
  return <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>全书分析</h2>
      <Select aria-label='选择分析书籍' value={bookId} onChange={(event) => setBookId(event.target.value)}>
        <option value=''>选择书籍</option>
        {books.map((book) => <option key={book.id} value={book.id} disabled={!book.enabled}>{book.title}</option>)}
      </Select>
      {bookId && bookNames.has(bookId) && <FullBookAnalysis key={bookId} api={api} bookId={bookId} busy={loading || !!error} onStarted={refresh} />}
      <h2>历史任务</h2>
      <div className='pbs-admin-toolbar'>
        <select aria-label='任务状态' value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value=''>全部状态</option>
          {Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
        <input type='search' aria-label='按书名搜索任务' placeholder='搜索书名' value={query}
          onChange={(event) => setQuery(event.target.value)} />
        <button type='button' className='pbs-admin-button' disabled={loading} onClick={() => void refresh()}>刷新任务</button>
      </div>
      <AiFeedback error={error} loading={loading} />
      {visible && (visible.length ? <JobTable key={JSON.stringify([query, status])} jobs={visible} books={books} />
        : <AdminEmpty>{data?.length ? '没有符合条件的任务。' : '暂无人物分析任务。启用分析模型后，导入书籍会自动分析，也可在书籍详情手动发起。'}</AdminEmpty>)}
  </section>;
}

const pollReading = (job: ReadingPlanAnalysisJob) => ['queued', 'running', 'waiting', 'waiting_quota'].includes(job.status);

// Supplemental analysis has its own book-scoped status and action endpoints.
export function ReadingJob({ api, jobId, bookId }: { api: PrivateBookshelfApi; jobId: string; bookId: string }) {
  const client = useMemo(() => readingPlanAdmin(api, bookId), [api, bookId]);
  const load = useCallback(async () => {
    if (!bookId) throw new Error('Missing book');
    const job = await client.job(jobId);
    if (job.id !== jobId || ('book_id' in job && job.book_id !== bookId)) throw new Error('Mismatched task');
    return job;
  }, [bookId, client, jobId]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取朗读补分析任务。', pollReading);
  const mutation = useAiMutation();
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <AiFeedback loading={loading} error={mutation.error || error} notice={mutation.notice} />
    <Button className='pbs-admin-button' disabled={loading || mutation.busy} onClick={() => void refresh()}>刷新任务</Button>
    {data && <>
      <AdminStatus active={data.status === 'ready' || data.status === 'running'} warning={!!data.error}>
        {data.status === 'ready' ? '已完成' : Object.hasOwn(statuses, data.status) ? statuses[data.status as Job['status']] : '等待处理'}
      </AdminStatus>
      <AudioProgress completed={data.completed} total={data.total} label='章已分析' />
      <span>当前模型 {data.model_id ?? '未知'} · 已重试 {data.retry_count} 次</span>
      {data.error && <p>{taskReason(data.error)}</p>}
      {data.retry_at && <p>预计自动重试 <AiTime value={data.retry_at} /></p>}
      <AnalysisActions allowed={data.actions} disabled={loading || !!error || mutation.busy} act={(action) => mutation.run(async () => {
        try { await client.jobAction(jobId, action); } finally { await refresh(); }
      }, actions[action].notice)} />
      <a href={chapterHref(bookId, 1, 'analysis')}>查看章节分析</a>
    </>}
  </section>;
}

export function FullBookAnalysis({ api, bookId, busy, onStarted, label }: {
  api: PrivateBookshelfApi; bookId: string; busy: boolean; onStarted?: () => Promise<void>; label?: string;
}) {
  const [open, setOpen] = useState(false);
  const mutation = useAiMutation();
  const load = useCallback(async (signal: AbortSignal) => {
    if (!open) return null;
    const [first, jobs] = await Promise.all([api.adminChapterMedia.list(bookId, { page: 1, signal }), api.adminAiJobs(bookId, signal)]);
    const count = first.total_chapters;
    const page = Math.ceil(count / first.per_page);
    const last = page > 1 ? await api.adminChapterMedia.list(bookId, { page, per_page: first.per_page, signal }) : first;
    const start = first.chapters[0]?.title;
    const end = last.chapters.at(-1)?.title;
    if (first.content_version !== last.content_version || (count && (!start || !end))) throw new Error('Invalid chapter range');
    if (!first.analysis_base || first.analysis_base !== last.analysis_base || count !== last.total_chapters) throw new Error('Directory changed');
    return { base: first.analysis_base, count, title: count === 1 ? start : `${start} 至 ${end}`, active: activeJob(jobs) };
  }, [api, bookId, open]);
  const { data, error, loading, refresh } = useAiRead(load, '无法核对全书范围，请刷新重试。');
  if (!open) return <>
    {mutation.notice && <p role='status' className='pbs-admin-message'>{mutation.notice}</p>}
    {label ? <StartJob api={api} disabled={busy} label={label} start={() => setOpen(true)} />
      : <Button className='pbs-admin-button' disabled={busy} onClick={() => setOpen(true)}>全书分析</Button>}
  </>;
  return <div className='pbs-admin-inset pbs-admin-stack'>
    <AiFeedback error={mutation.error || error} loading={loading} retry={error ? () => void refresh() : undefined} />
    {!loading && data && (data.active ? <a href={aiJobHref(data.active.id)}>已有进行中或暂停的任务，查看任务</a>
      : !data.count ? <p>本书暂无章节。</p> : <>
        <strong>{data.title} · 共 {data.count} 章</strong>
        <p>分析全书人物、对白和语气，保留现有录音，可能消耗分析额度。如有自动配音待办，还可能发布或补充配音并产生合成用量。</p>
        <StartJob api={api} disabled={busy || !!error || mutation.busy} label='确认全书分析' start={() => {
          const source = window.location.hash;
          void mutation.run(async () => {
            const job = await api.adminStartAiJob(bookId, data.base);
            await onStarted?.();
            if (window.location.hash === source) window.location.hash = aiJobHref(job.id);
            setOpen(false);
          }, '分析任务已提交。').then((success) => { if (!success) void refresh(); });
        }} />
      </>)}
    <Button className='pbs-admin-button' disabled={mutation.busy} onClick={() => setOpen(false)}>取消</Button>
  </div>;
}

const pollCooling = (settings: AiSettings) => settings.models.some((model) => model.enabled && !!model.cooldown_until);

function StartJob({ api, disabled, label, start }: {
  api: PrivateBookshelfApi; disabled: boolean; label: string; start: () => void;
}) {
  const load = useCallback(() => api.adminAiSettings(), [api]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取分析模型。', pollCooling);
  const enabled = data?.models.filter((model) => model.enabled) ?? [];
  const active = enabled.find((model) => model.active);
  const recovery = enabled.flatMap((entry) => entry.cooldown_until ? [entry.cooldown_until] : []).sort()[0];
  const blocked = enabled.length === 0 ? '请先添加并启用分析模型。'
    : !active && !recovery ? '当前没有可用的分析模型，请检查模型设置。' : '';
  return <div className='pbs-admin-stack'>
    <AiFeedback error={error} loading={loading} retry={error ? () => void refresh() : undefined} />
    {active && <p className='pbs-admin-caption'>已启用 {enabled.length} 个模型，当前生效 {active.account_id} / {active.model_id}。实际使用的模型以任务记录为准。</p>}
    {!active && recovery && <p className='pbs-admin-caption'>模型冷却中，可提交任务排队。预计最早恢复时间 <AiTime value={recovery} /></p>}
    {data && blocked && <p className='pbs-admin-caption'>{blocked}</p>}
    <div className='pbs-admin-actions'>
      <button type='button' className='pbs-admin-button primary' disabled={disabled || !data || loading || !!error || !!blocked}
        onClick={start}>{label}</button>
      <a className='pbs-admin-button' href='#analysis-settings'>分析模型设置</a>
    </div>
  </div>;
}

export function AdminAiBook({ api, book, jobId }: { api: PrivateBookshelfApi; book: AdminBook; jobId: string }) {
  const load = useCallback((signal: AbortSignal) => api.adminAiJobs(book.id, signal), [api, book.id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的分析任务。', pollJobs);
  const mutation = useAiMutation();
  const [resultRefresh, setResultRefresh] = useState(0);
  const active = activeJob(data);
  const current = active ?? data?.find((job) => job.current);
  const selectedId = jobId || current?.id || data?.[0]?.id;
  const startLabel = current && isPartialAnalysisReady(current) ? '继续分析全书'
    : data?.length ? '重新发起分析' : '新建分析任务';
  return <>
    <div className='pbs-admin-actions' style={{ marginBottom: 16 }}>
      <a className='pbs-admin-button' href='#jobs'>返回任务列表</a>
      <a className='pbs-admin-button' href={chapterHref(book.id, 1, 'analysis')}>章节分析</a>
    </div>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <h2>本书分析任务</h2>
        <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy}
          onClick={() => void refresh()}>刷新任务</button>
      </div>
      <AiFeedback error={mutation.error || error} loading={loading} notice={mutation.notice} />
      <FullBookAnalysis api={api} bookId={book.id} busy={loading || !!error || mutation.busy || !!active}
        label={startLabel} onStarted={async () => {
          setResultRefresh((value) => value + 1);
          await refresh();
        }} />
      {active && <p className='pbs-admin-caption'>本书已有进行中的分析任务。</p>}
      {data && (data.length ? <JobTable jobs={data} books={[book]} selectedId={selectedId} controls={(job) =>
        <JobControls job={job} disabled={loading || !!error || mutation.busy} act={(action) => mutation.run(async () => {
          try { await api.adminAiJobAction(job.id, action); }
          finally {
            if (job.id === selectedId) setResultRefresh((value) => value + 1);
            await refresh();
          }
        }, actions[action].notice)} />
      } /> : <AdminEmpty>本书暂无分析任务。启用分析模型后，导入书籍时会自动发起，也可在此手动发起。</AdminEmpty>)}
    </section>
    {selectedId && <JobResult key={selectedId} api={api} bookId={book.id} jobId={selectedId} refreshCount={resultRefresh} />}
  </>;
}
