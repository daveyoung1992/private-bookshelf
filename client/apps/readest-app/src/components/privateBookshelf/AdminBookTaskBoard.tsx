import { RefreshCw } from 'lucide-react';
import { useCallback, useState } from 'react';
import type {
  AdminBookAnalysis,
  AdminBookCast,
  AdminBookImmediate,
  AdminBookPlayback,
  AdminBookReplenishment,
  AdminBookSynthesis,
  AdminBookTask,
  AdminBookTaskAnalysisState,
  AdminBookTaskPage,
  AdminBookTaskQuery,
} from '@/services/privateBookshelf/adminTasks';
import { AiTime, aiReason, useAiRead } from './AdminAiState';
import { audioFailureLabels } from './AdminAudioUi';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';

const PAGE_SIZE = 30;
const pollBoard = () => true;

const failureReasons: Readonly<Record<string, string>> = {
  ...audioFailureLabels,
  capacity: '等待可用的合成并发位。',
  quota: '供应商额度不足。',
  rate_limit: '供应商限制了请求频率。',
  storage_full: '共享音频存储空间不足。',
  storage_disabled: '服务端暂未启用共享音频存储。',
  voice_storage_disabled: '所选音色的供应商未启用共享音频保存。',
  storage_incomplete: '部分共享音频文件缺失。',
  content_changed: '绑定的正文版本已变化。',
  analysis_changed: '绑定的人物分析已变化。',
  cast_changed: '绑定的配音已变化。',
  cast_superseded: '任务已被新版配音替换。',
  chapter_analysis_pending: '等待所需章节完成分析。',
  chapter_cast_pending: '等待章节配音。',
  cast_not_published: '书籍配音尚未确认发布。',
  analysis_not_published: '书籍暂时没有可用于配音的人物分析。',
  voice_unavailable: '当前配音音色不可用。',
  voice_not_found: '绑定的音色已不可用。',
  no_candidate: '当前没有可用于保存共享音频的音色。',
  attempt_interrupted: '上次生成中断。',
  inventory_obsolete: '本次补货需求已失效。',
  book_not_found: '书籍已下架或不可用。',
  book_changed: '正文版本已变化。',
  book_not_authorized: '管理员账号已不可用。',
  not_configured: '尚未配置所需服务。',
  model_unavailable: '当前分析模型不可用。',
  provider_unavailable: '供应商当前不可用。',
  provider_error: '供应商请求失败。',
  timeout: '供应商响应超时。',
};

function reasonLabel(reason: string | undefined) {
  if (!reason) return '';
  return failureReasons[reason] ?? aiReason(reason, '请到对应任务或库存查看原因。');
}

const analysisLabels: Record<AdminBookTaskAnalysisState, string> = {
  none: '未开始分析', waiting: '等待分析', running: '分析中', paused: '分析已暂停',
  ready: '分析完成', failed: '分析失败', canceled: '分析已取消', stale: '过期/断开',
};

const castLabels: Record<AdminBookCast['state'], string> = {
  waiting: '等待配音', draft: '待发布配音', ready: '配音已发布', outdated: '配音已过期',
};

const synthesisLabels: Record<AdminBookSynthesis['state'], string> = {
  idle: '无后台合成', queued: '后台合成排队', running: '后台合成中',
  waiting: '等待资源', paused: '后台合成已暂停', failed: '后台合成失败', stale: '过期/断开',
};
const synthesisKinds: Record<NonNullable<AdminBookSynthesis['kind']>, string> = {
  replenishment: '自动补货', targeted: '定向补齐', regeneration: '重生成', plan_diff: '朗读计划差异',
};

const replenishmentLabels: Record<AdminBookReplenishment['state'], string> = {
  none: '未登记补货', paused: '补货已暂停', running: '补货中', waiting: '等待补货',
  failed: '补货失败', pending: '待补货', satisfied: '库存充足',
};

const immediateLabels: Record<AdminBookImmediate['state'], string> = {
  idle: '无即时合成', reserved: '即时合成排队', running: '即时合成中',
  committing: '即时合成提交中', stale: '过期/断开',
};

const playbackLabels: Record<AdminBookPlayback['state'], string> = {
  idle: '无实时播放', playing: '正在播放', waiting: '等待音频', starting: '等待首声',
  paused: '已暂停', stale: '过期/断开',
};

function SmallLines({ lines }: { lines: Array<string | null | undefined> }) {
  const visible = lines.filter((line): line is string => Boolean(line));
  if (!visible.length) return null;
  return <>{visible.map((line, index) => <span key={`${index}:${line}`}><br /><small>{line}</small></span>)}</>;
}

function AnalysisCell({ analysis }: { analysis: AdminBookAnalysis }) {
  const reading = analysis.reading;
  const progress = analysis.progress && analysis.progress.total > 0
    ? `分析进度 ${analysis.progress.completed} / ${analysis.progress.total} 章` : null;
  const readingText = reading
    ? `朗读补分析：${analysisLabels[reading.state]}${
      reading.progress && reading.progress.total > 0
        ? ` ${reading.progress.completed} / ${reading.progress.total} 章` : ''
    }${reading.stale ? '（任务租约已过期）' : ''}`
    : null;
  return <div>
    <AdminStatus active={analysis.state === 'running' || analysis.state === 'ready'}
      warning={analysis.stale || analysis.state === 'failed' || analysis.state === 'stale'}>
      {analysisLabels[analysis.state]}
    </AdminStatus>
    <SmallLines lines={[
      analysis.stale ? '任务租约已过期，等待恢复' : null,
      progress,
      reasonLabel(analysis.reason),
      analysis.retry_at ? `预计重试 ${new Date(analysis.retry_at).toLocaleString('zh-CN')}` : null,
      readingText,
    ]} />
  </div>;
}

function CastCell({ cast }: { cast: AdminBookCast }) {
  return <div>
    <AdminStatus active={cast.state === 'ready'} warning={cast.state === 'outdated' || cast.state === 'draft'}>{castLabels[cast.state]}</AdminStatus>
    <SmallLines lines={[
      cast.state === 'waiting'
        ? cast.waiting_for === 'analysis' ? '等待章节分析完成' : '等待可用音色或管理员发布'
        : null,
      cast.state === 'outdated'
        ? cast.reason === 'content_changed' ? '正文版本已变化，需要重新发布配音' : '人物分析已变化，需要重新发布配音'
        : null,
    ]} />
  </div>;
}

function SynthesisCell({ bookId, synthesis }: { bookId: string; synthesis: AdminBookSynthesis }) {
  const progress = synthesis.progress;
  const progressText = progress && progress.chapters_total > 0
    ? `章节 ${progress.chapters_completed} / ${progress.chapters_total}${
      progress.segments_total > 0
        ? ` · 片段 ${progress.segments_completed} / ${progress.segments_total}` : ''
    }`
    : null;
  const current = progress?.current_chapter_ordinal != null
    ? `当前目录第 ${progress.current_chapter_ordinal} 项` : null;
  const kind = synthesis.kind ? synthesisKinds[synthesis.kind] : null;
  return <div>
    <AdminStatus active={synthesis.state === 'running' || synthesis.state === 'queued'}
      warning={synthesis.stale || synthesis.state === 'failed' || synthesis.state === 'stale'}>
      {synthesisLabels[synthesis.state]}
    </AdminStatus>
    <SmallLines lines={[
      synthesis.stale ? '任务租约已过期，等待恢复' : null,
      kind,
      progressText,
      current,
      reasonLabel(synthesis.reason),
      synthesis.retry_at ? `预计重试 ${new Date(synthesis.retry_at).toLocaleString('zh-CN')}` : null,
    ]} />
    {synthesis.job_id && synthesis.state !== 'idle' && <>
      <br /><a href={`#audio-jobs/${encodeURIComponent(bookId)}/${encodeURIComponent(synthesis.job_id)}`}>查看后台任务</a>
    </>}
  </div>;
}

function ReplenishmentCell({ replenishment }: { replenishment: AdminBookReplenishment }) {
  const summary = replenishment.state !== 'none'
    ? `连续可播 ${replenishment.continuous_ready} 章 · 目标 ${replenishment.target} 章 · 已分配 ${replenishment.allocated} 章`
    : null;
  const next = replenishment.next_ordinal != null
    ? `下一候选目录第 ${replenishment.next_ordinal} 项 · 优先级 ${replenishment.priority}` : null;
  return <div>
    <AdminStatus active={replenishment.state === 'running' || replenishment.state === 'pending'}
      warning={replenishment.state === 'failed' || !!replenishment.reason}>
      {replenishmentLabels[replenishment.state]}
    </AdminStatus>
    <SmallLines lines={[summary, next, reasonLabel(replenishment.reason)]} />
  </div>;
}

function ImmediateCell({ immediate }: { immediate: AdminBookImmediate }) {
  return <div>
    <AdminStatus active={immediate.state === 'reserved' || immediate.state === 'running' || immediate.state === 'committing'}
      warning={immediate.stale > 0 || immediate.state === 'stale'}>
      {immediateLabels[immediate.state]}
    </AdminStatus>
    <SmallLines lines={[
      immediate.stale > 0 && immediate.state !== 'stale' ? `另有 ${immediate.stale} 路过期/断开` : null,
      immediate.state === 'stale' ? `${immediate.stale} 路合成租约或尝试已过期，等待恢复` : null,
      immediate.active > 0 ? `活跃 ${immediate.active} 路` : null,
    ]} />
  </div>;
}

function PlaybackCell({ playback }: { playback: AdminBookPlayback }) {
  const label = playback.report === 'unreported'
    ? `${playbackLabels[playback.state]} · 未上报`
    : playbackLabels[playback.state];
  const sessions = playback.report === 'reported' ? playback.quality_sessions : playback.activity_sessions;
  const sources = playback.sources;
  const sourceText = sources.shared || sources.live || sources.unknown
    ? `库存命中 ${sources.shared}${
      sources.live ? ` · 即时合成 ${sources.live}` : ''
    }${sources.unknown ? ` · 未知 ${sources.unknown}` : ''}`
    : null;
  const chapters = playback.chapters.length ? `目录第 ${playback.chapters.join('、')} 项` : null;
  const details = [
    playback.report === 'unreported' ? '仅收到播放活动，质量明细未上报' : null,
    playback.state === 'stale' ? '最近播放上报已过期或断开' : null,
    sessions > 0 ? `${sessions} 个会话` : null,
    playback.state !== 'stale' ? chapters : null,
    playback.state !== 'stale' ? sourceText : null,
    playback.stale_sessions > 0 && playback.state !== 'stale' ? `另有 ${playback.stale_sessions} 个过期/断开` : null,
  ];
  return <div>
    <AdminStatus active={playback.state === 'playing' || playback.state === 'waiting' || playback.state === 'starting'}
      warning={playback.state === 'stale' || playback.report === 'unreported'}>
      {label}
    </AdminStatus>
    <SmallLines lines={details} />
  </div>;
}

function BookCell({ book }: { book: AdminBookTask }) {
  return <div>
    <a href={bookHref(book.book_id, 'audio')}>{book.book_title}</a>
    <SmallLines lines={[`正文 v${book.content_version}${book.enabled ? '' : ' · 未上架'}`]} />
  </div>;
}

export function AdminBookTaskBoard({ load, bookId }: {
  load: (query: AdminBookTaskQuery) => Promise<AdminBookTaskPage>;
  bookId?: string;
}) {
  const [pageState, setPageState] = useState<{ bookId?: string; offset: number }>({ bookId, offset: 0 });
  const offset = pageState.bookId === bookId ? pageState.offset : 0;
  const loadPage = useCallback(() => load({ book_id: bookId, limit: PAGE_SIZE, offset }), [load, bookId, offset]);
  const { data, error, loading, refresh } = useAiRead(loadPage, '暂时无法读取统一任务状态，请刷新重试。', pollBoard);
  const nextOffset = data?.next_offset ?? null;
  const changeOffset = (next: number) => setPageState({ bookId, offset: next });

  return <section className='pbs-admin-panel pbs-admin-stack pbs-task-board' aria-label='按书统一任务' aria-busy={loading}>
    <div className='pbs-admin-toolbar'>
      <h2>统一任务总览</h2>
      <button type='button' className='pbs-admin-button' disabled={loading}
        onClick={() => void refresh()}><RefreshCw aria-hidden size={16} />刷新统一状态</button>
    </div>
    <p className='pbs-admin-caption'>
      新书排在前面。「过期/断开」表示任务租约已过期或播放上报已中断。「未上报」表示已收到播放活动，尚无播放质量明细。
      {data && <> 状态截至 <AiTime value={data.checked_at} />。</>}
    </p>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {loading && <p role='status'>正在读取统一任务状态…</p>}
    {!loading && data && (data.books.length > 0
      ? <AdminTable headings={['书籍', '分析', '配音', '后台合成', '补货', '即时合成', '实时播放']}>
        {data.books.map((book) => <tr key={book.book_id}>
          <td><BookCell book={book} /></td>
          <td><AnalysisCell analysis={book.analysis} /></td>
          <td><CastCell cast={book.cast} /></td>
          <td><SynthesisCell bookId={book.book_id} synthesis={book.synthesis} /></td>
          <td><ReplenishmentCell replenishment={book.replenishment} /></td>
          <td><ImmediateCell immediate={book.immediate} /></td>
          <td><PlaybackCell playback={book.playback} /></td>
        </tr>)}
      </AdminTable>
      : <AdminEmpty>暂无书籍任务状态。</AdminEmpty>)}
    {(offset > 0 || nextOffset !== null) && <div className='pbs-admin-actions' role='group' aria-label='按书任务分页'>
      <button type='button' className='pbs-admin-button' disabled={loading || offset === 0}
        onClick={() => changeOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
      <span>第 {offset / PAGE_SIZE + 1} 页</span>
      <button type='button' className='pbs-admin-button' disabled={loading || nextOffset === null}
        onClick={() => { if (nextOffset !== null) changeOffset(nextOffset); }}>下一页</button>
    </div>}
  </section>;
}
