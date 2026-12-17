import { useCallback, useState, type ReactNode } from 'react';
import type { AdminBook, AiJob as Job, AiJobAction as JobAction, AiJobDetail as JobDetail, AiSettings, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, ConfirmAction, matchesSearch } from './AdminUi';
import { AiFeedback, AiTime, aiReason, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAiReview } from './AdminAiReview';
import { readingPlanHref } from './AdminAudioUi';

const statuses: Record<Job['status'], string> = {
  queued: '排队中', running: '分析中', paused: '已暂停', waiting_quota: '等待额度',
  ready: '分析完成', failed: '失败', canceled: '已取消',
};
const actions: Record<JobAction, { label: string; notice: string }> = {
  pause: { label: '暂停', notice: '任务已暂停。' },
  resume: { label: '恢复', notice: '任务已恢复排队。' },
  retry: { label: '重试', notice: '任务已重新排队。' },
  cancel: { label: '取消任务', notice: '任务已取消。' },
};

const inProgress = (job: Job) => job.status === 'queued' || job.status === 'running' || job.status === 'waiting_quota' || !!job.retryAt;
const pollJobs = (jobs: Job[]) => jobs.some(inProgress);
const pollBookJobs = (jobs: Job[]) => !jobs.some((job) => job.current) || pollJobs(jobs);
const pollResult = (detail: JobDetail) => inProgress(detail.job);
const activeJob = (jobs?: Job[]) => jobs?.find((job) => job.current && (inProgress(job) || job.status === 'paused'));

function resultHref(job: Job, book?: AdminBook) {
  return book ? `${bookHref(book.id, 'characters')}/${encodeURIComponent(job.id)}` : `#jobs/${encodeURIComponent(job.id)}`;
}

function JobState({ job }: { job: Job }) {
  const reason = job.error === 'book_not_authorized'
    ? '任务在旧设置下中断，可手动重试。'
    : job.error && aiReason(job.error, '任务未能继续，请核对当前配置。');
  return <div>
    <AdminStatus active={job.status === 'ready' || job.status === 'running'}>
      {job.status === 'queued' && job.error === 'not_configured' ? '等待配置分析模型'
        : job.status === 'queued' && job.error === 'external_transfer_denied' ? '等待书籍外送授权'
        : statuses[job.status]}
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
  return <span>已分析 {job.completedChapters} / {job.totalChapters} 章</span>;
}

export function AdminImportedAiStatus({ api, bookId }: { api: PrivateBookshelfApi; bookId: string }) {
  const load = useCallback(() => api.adminAiJobs(bookId), [api, bookId]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的分析任务。', pollBookJobs);
  const job = activeJob(data) ?? data?.find((entry) => entry.current);
  return <div className='pbs-admin-inset pbs-admin-stack'>
    <h3>导入后的人物分析</h3>
    <AiFeedback error={error} loading={loading} retry={error ? () => void refresh() : undefined} />
    {job ? <div className='pbs-admin-actions'><JobState job={job} /><JobProgress job={job} /><JobModel job={job} /></div>
      : data && <p className='pbs-admin-caption'>暂无本书的分析任务。可查看分析模型配置或手动发起。</p>}
    <div className='pbs-admin-actions'>
      <a className='pbs-admin-button' href={bookHref(bookId, 'characters')}>查看人物分析任务</a>
      {data && (!job || job.error === 'not_configured' || job.error === 'model_unavailable') && <a href='#analysis-settings'>分析模型设置</a>}
    </div>
  </div>;
}

function JobControls({ job, disabled, act }: {
  job: Job; disabled: boolean; act: (action: JobAction) => Promise<boolean>;
}) {
  const available: JobAction[] = [];
  if (job.status === 'queued' || job.status === 'running' || job.status === 'waiting_quota') available.push('pause');
  if (job.current && job.status === 'paused') available.push('resume');
  if (job.current && (job.status === 'failed' || job.status === 'waiting_quota')) available.push('retry');
  const canCancel = inProgress(job) || job.status === 'paused' || job.status === 'failed';
  if (!available.length && !canCancel) return null;

  return <div className='pbs-admin-actions'>
    {available.map((action) => <button key={action} type='button' className='pbs-admin-button' disabled={disabled}
      onClick={() => void act(action)}>{actions[action].label}</button>)}
    {canCancel && <ConfirmAction label={actions.cancel.label} confirm='确认取消任务' disabled={disabled}
      onConfirm={() => act('cancel')}>取消这项分析任务？已取得的部分结果仍可在此查看。</ConfirmAction>}
  </div>;
}

function JobTable({ jobs, books, selectedId, controls }: {
  jobs: Job[]; books: AdminBook[]; selectedId?: string; controls?: (job: Job) => ReactNode;
}) {
  const byBook = new Map(books.map((book) => [book.id, book]));
  return <AdminTable headings={['书籍 / 正文版本', '最近使用的账号 / 模型', '进度', '状态', '最近更新', '操作']}>
    {jobs.map((job) => {
      const book = byBook.get(job.bookId);
      return <tr key={job.id}>
        <td>{book ? <a href={bookHref(book.id)}>{book.title}</a> : '书籍已不可用'}<br />
          <small>正文 v{job.contentVersion}{job.current ? '' : ' · 当前不可执行'}</small></td>
        <td><JobModel job={job} /></td>
        <td><JobProgress job={job} /></td>
        <td><JobState job={job} /></td><td><AiTime value={job.updatedAt} /></td>
        <td><div className='pbs-admin-stack'>
          <a href={resultHref(job, book)} className='pbs-admin-button primary' aria-current={selectedId === job.id ? 'location' : undefined}>
            查看人物分析结果
          </a>
          {controls?.(job)}
        </div></td>
      </tr>;
    })}
  </AdminTable>;
}

function JobResult({ api, jobId, bookId }: { api: PrivateBookshelfApi; jobId: string; bookId?: string }) {
  const load = useCallback(async () => {
    const detail = await api.adminAiJob(jobId);
    if (bookId && detail.job.bookId !== bookId) return null;
    return detail;
  }, [api, bookId, jobId]);
  const poll = useCallback((result: JobDetail | null) => !!result && pollResult(result), []);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取人物分析结果。', poll);
  const mutation = useAiMutation();
  const act = (action: JobAction) => mutation.run(async () => {
    await api.adminAiJobAction(jobId, action);
    await refresh();
  }, actions[action].notice);
  return <>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <h2>人物分析结果</h2>
        <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy}
          onClick={() => void refresh()}>刷新结果</button>
        {bookId && data?.job.current && data.job.status === 'failed' && <button type='button'
          className='pbs-admin-button primary' disabled={loading || mutation.busy}
          onClick={() => void act('retry')}>继续分析</button>}
      </div>
      <AiFeedback error={mutation.error || error} notice={mutation.notice} loading={loading} busy={mutation.busy} />
      {data === null && <AdminEmpty>这项任务不属于当前书籍。</AdminEmpty>}
      {data && <>
        <div className='pbs-admin-actions'>
          <JobState job={data.job} /><span>正文 v{data.job.contentVersion}</span>
          <JobProgress job={data.job} />
          <JobModel job={data.job} />
        </div>
        {data.chapters.length > 0 && <details>
          <summary>已完成章节（{data.chapters.length}）</summary>
          <p>第 {data.chapters.map(({ ordinal }) => ordinal).join('、')} 章</p>
        </details>}
        {bookId && <a href={bookHref(bookId, 'cast')}>查看角色配音</a>}
        {!bookId && <JobControls job={data.job} disabled={mutation.busy || loading || !!error} act={act} />}
      </>}
    </section>
    {data && <AdminAiReview api={api} detail={data} disabled={loading || !!error} refresh={() => refresh()} />}
  </>;
}

export function AdminAiJobs({ api, books, jobId }: { api: PrivateBookshelfApi; books: AdminBook[]; jobId: string }) {
  const load = useCallback(() => api.adminAiJobs(), [api]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取人物分析任务。', pollJobs);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const bookNames = new Map(books.map(({ id, title }) => [id, title]));
  const visible = data?.filter((job) => matchesSearch(query, bookNames.get(job.bookId)) && (!status || status === job.status));
  return <>
    <AdminTitle title={jobId ? '人物分析结果' : '人物分析任务'} description='查看导入后自动发起的分析、逐章进度、部分结果和自动重试时间。'
      actions={jobId ? <a className='pbs-admin-button' href='#jobs'>返回任务列表</a>
        : <a className='pbs-admin-button' href='#analysis-settings'>模型设置</a>} />
    {jobId ? <JobResult api={api} jobId={jobId} /> : <section className='pbs-admin-panel pbs-admin-stack'>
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
      {visible && (visible.length ? <JobTable jobs={visible} books={books} />
        : <AdminEmpty>{data?.length ? '没有符合条件的任务。' : '暂无人物分析任务。启用分析模型后，导入书籍会自动分析，也可在书籍详情手动发起。'}</AdminEmpty>)}
    </section>}
  </>;
}

const pollCooling = (settings: AiSettings) => settings.models.some((model) => model.enabled && !!model.cooldown_until);

function StartJob({ api, disabled, restart, start }: {
  api: PrivateBookshelfApi; disabled: boolean; restart: boolean; start: () => void;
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
        onClick={start}>{restart ? '重新发起分析' : '新建分析任务'}</button>
      <a className='pbs-admin-button' href='#analysis-settings'>分析模型设置</a>
    </div>
  </div>;
}

function BookAiPolicy({ api, bookId }: { api: PrivateBookshelfApi; bookId: string }) {
  const load = useCallback(async () => {
    const [accounts, policy] = await Promise.all([api.adminAiAccounts(), api.adminBookAiPolicy(bookId)]);
    return { accounts: accounts.filter((account) => !account.local), allowed: policy.allowed_account_ids };
  }, [api, bookId]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的 AI 外送授权。');
  const mutation = useAiMutation();
  const [draft, setDraft] = useState<string[] | null>(null);
  const allowed = draft ?? data?.allowed ?? [];
  const dirty = !!data && JSON.stringify([...allowed].sort()) !== JSON.stringify([...data.allowed].sort());
  return <div className='pbs-admin-inset pbs-admin-stack'>
    <h3>外部 AI 外送授权</h3>
    <p className='pbs-admin-caption'>只有勾选的外部 AI 账号可以收到本书正文（人物分析、补充朗读与角色推荐）。
      未勾选时正文不会发送，分析任务会排队等待授权。本地账号不需要授权。</p>
    <AiFeedback error={mutation.error || error} loading={loading} notice={mutation.notice}
      retry={error ? () => void refresh() : undefined} />
    {data && (data.accounts.length ? data.accounts.map((account) => <label className='pbs-admin-check' key={account.id}>
      <input type='checkbox' checked={allowed.includes(account.id)} disabled={mutation.busy}
        onChange={(event) => setDraft(event.target.checked
          ? [...allowed, account.id] : allowed.filter((id) => id !== account.id))} />
      <span>{account.label} <small>· {account.id}{account.enabled ? '' : ' · 已停用'}</small></span>
    </label>) : <p className='pbs-admin-caption'>尚未配置外部 AI 账号。</p>)}
    {data && data.accounts.length > 0 && <div className='pbs-admin-actions'>
      <button type='button' className='pbs-admin-button primary' disabled={!dirty || mutation.busy}
        onClick={() => void mutation.run(async () => {
          await api.adminSaveBookAiPolicy(bookId, { allowed_account_ids: allowed });
          setDraft(null);
          await refresh();
        }, '外送授权已保存。')}>保存外送授权</button>
    </div>}
  </div>;
}

export function AdminAiBook({ api, book, jobId }: { api: PrivateBookshelfApi; book: AdminBook; jobId: string }) {
  const load = useCallback(() => api.adminAiJobs(book.id), [api, book.id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的分析任务。', pollBookJobs);
  const mutation = useAiMutation();
  const [resultRefresh, setResultRefresh] = useState(0);
  const active = activeJob(data);
  const current = active ?? data?.find((job) => job.current);
  const selectedId = jobId || current?.id || data?.[0]?.id;
  return <>
    <div className='pbs-admin-actions' style={{ marginBottom: 16 }}>
      <a className='pbs-admin-button' href='#jobs'>返回任务列表</a>
      <a className='pbs-admin-button' href={readingPlanHref(book.id)}>朗读计划</a>
    </div>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions'>
        <h2>本书分析任务</h2>
        <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy}
          onClick={() => void refresh()}>刷新任务</button>
      </div>
      <AiFeedback error={mutation.error || error} loading={loading} notice={mutation.notice} />
      <BookAiPolicy api={api} bookId={book.id} />
      <StartJob api={api} disabled={loading || !!error || mutation.busy || !!active} restart={!!data?.length} start={() => {
        const sourceRoute = window.location.hash;
        void mutation.run(async () => {
          const job = await api.adminStartAiJob(book.id);
          await refresh();
          if (window.location.hash === sourceRoute) window.location.hash = resultHref(job, book);
        }, '分析任务已提交。');
      }} />
      {active && <p className='pbs-admin-caption'>当前正文版本已有进行中的分析任务。</p>}
      {data && (data.length ? <JobTable jobs={data} books={[book]} selectedId={selectedId} controls={(job) =>
        <JobControls job={job} disabled={loading || !!error || mutation.busy} act={(action) => mutation.run(async () => {
          await api.adminAiJobAction(job.id, action);
          if (job.id === selectedId) setResultRefresh((value) => value + 1);
          await refresh();
        }, actions[action].notice)} />
      } /> : <AdminEmpty>本书暂无分析任务。启用分析模型后，导入书籍时会自动发起，也可在此手动发起。</AdminEmpty>)}
    </section>
    {selectedId && <JobResult key={`${selectedId}:${resultRefresh}`} api={api} bookId={book.id} jobId={selectedId} />}
  </>;
}
