import { useCallback, useState } from 'react';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import { AiTime, useAiMutation, useAiRead } from './AdminAiState';
import { AdminAudioForm } from './AdminAudioForm';
import { AudioBookRef, AudioFeedback, audioJobsHref, AudioProgress, ttsUsageHref } from './AdminAudioUi';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, ConfirmAction } from './AdminUi';

type Job = Awaited<ReturnType<PrivateBookshelfApi['adminAudioJobs']>>[number];
type Action = Parameters<PrivateBookshelfApi['adminAudioJobAction']>[1];

const statuses = {
  queued: '排队中', running: '生成中', paused: '已暂停', waiting: '等待资源',
  ready: '生成完成', failed: '失败', canceled: '已取消', superseded: '已替换',
} satisfies Record<Job['status'] | 'superseded', string>;

const actions = {
  pause: { label: '暂停', notice: '任务已暂停。' },
  resume: { label: '恢复', notice: '任务已恢复。' },
  retry: { label: '重试', notice: '任务已重新排队。' },
  cancel: { label: '取消任务', notice: '任务已取消。' },
} satisfies Record<Action, { label: string; notice: string }>;

const reasons: Readonly<Record<string, string>> = {
  capacity: '等待可用的合成并发位。',
  quota: '供应商额度不足。',
  rate_limit: '供应商限制了请求频率。',
  storage_full: '共享音频存储空间不足。',
  storage_disabled: '服务端暂未启用共享音频存储。',
  voice_storage_disabled: '所选音色的供应商未启用共享音频保存。可实时听书，或在启用保存后重试。',
  storage_incomplete: '部分音频文件缺失，请重试以补齐。',
  content_changed: '绑定的正文已变更，请为当前版本创建新任务。',
  analysis_changed: '绑定的人物分析已变更，请核对当前配音。',
  cast_changed: '绑定的配音已变更，请为当前配音创建新任务。',
  cast_superseded: '此任务已被新版配音替换。',
  cast_not_published: '书籍配音尚未确认发布。',
  analysis_not_published: '书籍暂时没有可用于配音的人物分析。',
  chapter_analysis_pending: '有新章节完成分析后，任务会继续预生成。',
  book_not_found: '书籍已下架或不可用。',
  chapter_not_found: '绑定的章节已不可用。',
  voice_pin_mismatch: '本章已固定的音色与合成结果不一致。',
  voice_replacement_limit: '本章该角色已自动换声一次。请核对供应商状态后再重试。',
  voice_replacement_in_progress: '该章已有替补音色在生成。',
  voice_replacement_expired: '暂存音频已过期。重试会重新准备该章的替换片段。',
  regeneration_overlap: '同一章节已有待处理的重生成任务。',
  regeneration_unverified_range: '现有片段与当前正文归属无法核对。原录音仍可播放。',
  regeneration_ranges_changed: '章节片段在重生成期间发生变化。原录音仍可播放，可重试。',
  voice_unavailable: '当前配音音色不可用。',
  no_candidate: '当前没有可用于共享预生成的音色候选。',
  voice_not_found: '绑定的音色已不可用。',
  attempt_interrupted: '上次生成中断，请确认后重试。',
  reconciliation_required: '请在合成记录中核对上一笔请求的扣费结果。',
  redispatch_required: '请在合成记录中批准重新计费。',
  timeout: '供应商响应超时。',
  unavailable: '供应商暂不可用。',
  auth: '供应商鉴权失败。',
  admin_required: '发起任务的管理员账号已不可用。',
  invalid_output: '供应商返回了无效音频。',
  invalid_selection: '预生成范围超出当前章节目录，请刷新版本。',
  invalid_audio_job_action: '任务状态已变化，请核对最新操作。',
};

function jobStatus(job: Job) {
  return job.error === 'cast_superseded' ? 'superseded' : job.status;
}

const pollJobs = (jobs: Job[]) => jobs.some((job) => {
  const status = jobStatus(job);
  return status === 'queued' || status === 'running' || status === 'waiting';
});

function dispatchBlock(job: Job) {
  if (job.actions.includes('retry') || job.actions.includes('resume')) return undefined;
  return job.error === 'reconciliation_required' || job.error === 'redispatch_required' ? job.error : undefined;
}

function JobState({ job }: { job: Job }) {
  const status = jobStatus(job);
  if (status === 'superseded') return <AdminStatus active={false}>{statuses.superseded}</AdminStatus>;
  const waitingForAnalysis = status === 'waiting' && job.error === 'chapter_analysis_pending';
  const block = dispatchBlock(job);
  const reason = block ?? (job.error === 'reconciliation_required' || job.error === 'redispatch_required' ? null : job.error);
  const { retry_count: retries, max_retries: maxRetries } = job;
  return <div>
    <AdminStatus active={status === 'running' || status === 'ready'}>
      {block === 'reconciliation_required' ? '待对账' : block === 'redispatch_required' ? '待批准重发'
        : waitingForAnalysis ? '等待章节分析' : statuses[status]}
    </AdminStatus>
    {job.replacement && <><br /><small>第 {job.replacement.chapter_ordinal} 章换声重做 · {job.replacement.completed_segments} / {job.replacement.total_segments} 段</small></>}
    {reason && <><br /><small>{Object.hasOwn(reasons, reason) ? reasons[reason] : '任务暂时无法继续。'}</small></>}
    {retries != null && <><br /><small>自动重试 {retries}{maxRetries != null ? ` / ${maxRetries}` : ''} 次</small></>}
    {retries == null && maxRetries != null && <><br /><small>最多自动重试 {maxRetries} 次</small></>}
    {job.retry_at && <><br /><small>预计重试 <AiTime value={job.retry_at} /></small></>}
  </div>;
}

function JobProgress({ progress }: { progress: Job['progress'] }) {
  return <div>
    <AudioProgress completed={progress.chapters_completed} total={progress.chapters_total} label='章已完成' />
    {progress.current_chapter_ordinal !== null && <div><small>首个未完成章节为第 {progress.current_chapter_ordinal} 章</small></div>}
    {progress.segments_total > 0 && <div><small>{progress.segments_completed} / {progress.segments_total} 个已规划片段完成</small></div>}
  </div>;
}

function JobControls({ job, disabled, act }: { job: Job; disabled: boolean; act: (action: Action) => Promise<boolean> }) {
  if (jobStatus(job) === 'superseded') return null;
  const block = dispatchBlock(job);
  return <div className='pbs-admin-actions'>
    {block && <a href={ttsUsageHref(job.book_id, block === 'reconciliation_required')}>
      {block === 'reconciliation_required' ? '处理对账' : '处理重发'}
    </a>}
    {job.actions.map((action) => action === 'cancel'
      ? <ConfirmAction key={action} label={actions.cancel.label} confirm='确认取消任务' disabled={disabled} onConfirm={() => act('cancel')}>
        取消后停止调度新片段。已写入的共享音频可继续使用。
      </ConfirmAction>
      : <button key={action} type='button' className='pbs-admin-button' disabled={disabled} onClick={() => void act(action)}>
        {actions[action].label}
      </button>)}
  </div>;
}

export function AdminAudioJobs({ api, books, initialBookId, jobId }: {
  api: PrivateBookshelfApi; books: AdminBook[]; initialBookId?: string; jobId?: string;
}) {
  const load = useCallback(async () => jobId ? [await api.adminAudioJob(jobId)] : api.adminAudioJobs(), [api, jobId]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取音频预生成任务。', pollJobs);
  const mutation = useAiMutation();
  const [actionError, setActionError] = useState('');
  const [bookFilter, setBookFilter] = useState(initialBookId ?? '');
  const [statusFilter, setStatusFilter] = useState('');
  const bookNames = new Map(books.map(({ id, title }) => [id, title]));
  const linkedBook = initialBookId && bookNames.has(initialBookId) ? initialBookId : undefined;
  const filteredBook = bookNames.has(bookFilter) ? bookFilter : '';
  const visible = data?.filter((job) => (!filteredBook || job.book_id === filteredBook) &&
    (!statusFilter || jobStatus(job) === statusFilter));
  const disabled = mutation.busy || loading || !!error;

  const operate = (work: () => Promise<unknown>, notice: string) => mutation.run(async () => {
    setActionError('');
    try {
      await work();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code && Object.hasOwn(reasons, failure.code)) {
        setActionError(reasons[failure.code]!);
      }
      throw failure;
    } finally {
      await refresh();
    }
  }, notice);

  if (jobId) {
    const job = data?.find(({ id }) => id === jobId);
    return <>
      <AdminTitle title='音频任务详情' description={job?.id}
        actions={<>
          <a className='pbs-admin-button' href={job ? audioJobsHref(job.book_id) : '#audio-jobs'}>返回任务队列</a>
          <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy}
            onClick={() => void refresh()}>刷新任务</button>
        </>} />
      <AudioFeedback error={actionError || mutation.error || error} notice={mutation.notice} loading={loading} />
      {job && <section className='pbs-admin-panel pbs-admin-stack' aria-label='当前音频任务'>
        <h2>{bookNames.get(job.book_id) ?? '书籍音频'}</h2>
        <p>第 {job.chapter_start} 至 {job.chapter_end} 章 · 正文 v{job.content_version}
          {job.regeneration && ` · 重生成${job.regeneration.character_id === undefined ? '全部发声对象' :
            job.regeneration.character_id === null ? '旁白' : '所选角色'}`}</p>
        <JobState job={job} />
        <JobProgress progress={job.progress} />
        <JobControls job={job} disabled={disabled} act={(action) => operate(
          () => api.adminAudioJobAction(job.id, action), actions[action].notice,
        )} />
        <a href={bookHref(job.book_id, 'audio')}>查看本书章节音频</a>
      </section>}
    </>;
  }

  return <>
    <AdminTitle title='音频预生成任务' description='配音表发布后，已分析且符合条件的章节会自动进入预生成队列。' actions={<>
      {linkedBook && <>
        <a className='pbs-admin-button' href={bookHref(linkedBook, 'cast')}>本书角色配音</a>
        <a className='pbs-admin-button' href={bookHref(linkedBook, 'audio')}>本书章节音频</a>
      </>}
      <a className='pbs-admin-button' href='#storage'>查看存储与回收</a>
    </>} />
    <AudioFeedback error={actionError || mutation.error || error} notice={mutation.notice} />
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>任务队列</h2>
      <div className='pbs-admin-toolbar'>
        <select aria-label='按书籍筛选任务' value={filteredBook} onChange={(event) => setBookFilter(event.target.value)}>
          <option value=''>全部书籍</option>
          {books.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select>
        <select aria-label='任务状态' value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
          <option value=''>全部状态</option>
          {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <button type='button' className='pbs-admin-button' disabled={mutation.busy || loading} onClick={() => void refresh()}>刷新任务</button>
      </div>
      <AudioFeedback loading={loading} />
      {visible && (visible.length ? <AdminTable headings={['书籍 / 版本', '范围', '章节进度', '任务状态', '最近更新', '操作']}>
        {visible.map((job) => <tr key={job.id}>
          <td><AudioBookRef version={job} title={bookNames.get(job.book_id)} />
            <br /><small title={job.analysis_revision_id}>分析 {job.analysis_revision_id.slice(0, 8)}</small></td>
          <td>{job.selection.kind === 'all' && <><span>全书</span><br /></>}
            {job.chapter_start === job.chapter_end ? `第 ${job.chapter_start} 章` : `第 ${job.chapter_start}–${job.chapter_end} 章`}</td>
          <td><JobProgress progress={job.progress} /></td>
          <td><JobState job={job} /></td>
          <td><AiTime value={job.updated_at} /></td>
          <td><a href={`#audio-jobs/${encodeURIComponent(job.book_id)}/${encodeURIComponent(job.id)}`}>查看任务</a>
            <JobControls job={job} disabled={disabled} act={(action) => operate(
              () => api.adminAudioJobAction(job.id, action), actions[action].notice,
            )} /></td>
        </tr>)}
      </AdminTable> : <AdminEmpty>{data?.length ? '没有符合条件的任务。' : '暂无音频预生成任务。可在书籍的「角色配音」页发布配音表。'}</AdminEmpty>)}
    </section>
    <AdminAudioForm api={api} books={books} initialBookId={linkedBook} busy={disabled} start={(bookId, scope) => {
      void operate(async () => {
        await api.adminStartAudioJob(bookId, scope);
        setBookFilter(bookId);
        setStatusFilter('');
      }, '已创建音频预生成任务。');
    }} />
  </>;
}
