import { useEffect, useState, type ReactNode } from 'react';
import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { ApiError } from '@/services/privateBookshelf';
import {
  playbackDiagnosticIncidentKinds, type QualityEvent, type QualityIncident,
  type QualityReport, type QualitySession, type QualitySource, type QualityStats,
} from '@/services/privateBookshelf/qualityTypes';
import { bookHref, TaskRows } from './AdminAudioUi';
import { ttsAccountHref } from './AdminTtsUi';
import { useAdminMobile } from './AdminMobile';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';
import { QualityTime, QualityTimings, QualityTrend, qualityNumber, qualityValue } from './AdminPlaybackQualityCharts';
import { downloadRecordJson, RecordFacts, RecordLink } from './AdminRecordUi';

export const qualityModes = {
  chapter: '整章', cast: '分角色', single: '单音色', pcm: 'PCM', web_audio: 'Web Audio',
};
export const qualitySources = { shared: '库存命中', live: '即时合成', unknown: '未知来源' };
export const qualityEvents = {
  start: '开始起播', first_audio: '首声', resume: '恢复播放', pause: '暂停', seek: '主动跳转',
  handover: '片段交接', chapter_change: '跨章', stall: '段内卡顿', interruption: '异常中断', end: '结束',
  gap: '监测缺口', buffer_low: '缓冲低点',
  web_audio_fallback: 'Web Audio 初始化降级', background: '进入后台', foreground: '回到前台',
  system_interruption: '系统音频中断', clock_stall: '播放时钟停滞', media_state_desync: '媒体状态失步',
  prefetch_failure: '音频预取失败', inventory_recovery: '音频库存恢复',
} satisfies Record<QualityEvent['kind'], string>;
export const qualityReasons: Readonly<Record<string, string>> = {
  network: '传输或接收', decode: '解码', provider: '供应商', capacity: '等待合成并发', empty: '库存缺货',
  system: '系统中断', auth: '授权失败', unknown: '未知', user: '主动结束', completed: '自然结束',
  canceled: '已取消', ready: '音频已就绪', timeout: '超时', quota: '额度限制', slow_start: '起播慢',
  lost: '失联', error: '异常中断', incomplete: '监测不完整',
};
const states = {
  starting: '等待首声', playing: '正在播放', waiting: '等待音频', paused: '已暂停', ended: '已结束', error: '异常中断', lost: '失联',
} satisfies Record<QualitySession['state'], string>;
const confidence = { observed: '直接观测', inferred: '推测', unknown: '未知' };
const diagnosticIncidents = new Set<QualityEvent['kind']>(playbackDiagnosticIncidentKinds);
const diagnosticDescriptions: Partial<Record<QualityEvent['kind'], string>> = {
  web_audio_fallback: 'Web Audio 初始化失败，播放器切换到备用播放路径。',
  system_interruption: '客户端检测到系统音频中断。',
  clock_stall: '客户端检测到播放时钟停止推进。可结合会话时间线查看停滞前后的播放状态。',
  media_state_desync: '客户端检测到媒体状态与播放器预期不一致。',
  prefetch_failure: '客户端检测到预取失败。请结合会话时间线核对后续音频是否就绪。',
};

type MobileListProps = { mobile?: boolean; more?: () => void; position?: { top: number } };

function chapterTitle(title: string | null | undefined) {
  return title?.trim() || '章节标题不可用';
}

function QualityList<T>({ label, items, keyOf, render, more, position, mobile, estimate = 120 }: {
  label: string;
  items: T[];
  keyOf: (item: T) => string;
  render: (item: T) => ReactNode;
  more?: () => void;
  position?: { top: number };
  mobile?: boolean;
  estimate?: number;
}) {
  return <div role='list' aria-label={label}>
    {mobile && (items.length > 6 || more) ? <TaskRows items={items} keyOf={keyOf} more={more} position={position} estimate={estimate}
      render={(item) => <div role='listitem'>{render(item)}</div>} />
      : items.map((item) => <div key={keyOf(item)} role='listitem'>{render(item)}</div>)}
  </div>;
}

function reasonLabel(reason: string | null | undefined) {
  return reason && Object.hasOwn(qualityReasons, reason) ? qualityReasons[reason] : '未知';
}

function seconds(ms: number | null | undefined) {
  return qualityValue(ms == null ? ms : ms / 1000, ' 秒');
}

function milliseconds(ms: number | null | undefined) {
  return qualityValue(ms, ' ms');
}

function recovery(value: boolean | undefined) {
  return value == null ? '未知' : value ? '已恢复' : '未恢复';
}

function sourceLabel(source: QualitySource) {
  return qualitySources[source] ?? qualitySources.unknown;
}

function ratio(numerator: number, denominator: number) {
  return denominator > 0 ? numerator / denominator * 100 : null;
}

function hitRate(stats: QualityStats, chapters: boolean) {
  const whole = stats.chapter_hits ?? 0;
  const misses = stats.chapter_misses ?? 0;
  return chapters ? ratio(whole, whole + misses)
    : ratio(stats.hits - whole, stats.hits + stats.misses - whole - misses);
}

function sampleValue(value: number | null, unit = '') {
  return value == null ? '暂无数据' : qualityValue(value, unit);
}

function hasStats(stats: QualityStats) {
  return !!(stats.played_ms || stats.observed_ms || stats.first_audio_count || stats.stalls || stats.waiting_ms ||
    stats.hits || stats.misses || stats.interruptions || stats.dropped);
}

export function QualityOverview({ report, sessionsHref, incidentsHref, sourceHref }: {
  report: QualityReport;
  sessionsHref: string;
  incidentsHref: string;
  sourceHref: (source: QualitySource) => string;
}) {
  const mobile = useAdminMobile();
  function jump(id: string) {
    const section = document.getElementById(id);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: 'start' });
  }
  const back = mobile && <Button className='pbs-admin-button' onClick={() => jump('quality-filters')}>回到筛选</Button>;
  const { totals, days = [], sources = [] } = report;
  const stats = totals && hasStats(totals) ? totals : undefined;
  const hours = stats ? stats.observed_ms / 3_600_000 : 0;
  const metrics = [
    { label: '实播时长', value: stats ? seconds(stats.played_ms) : '暂无数据', href: sessionsHref,
      hint: stats ? `可观测实播 ${seconds(stats.observed_ms)}` : undefined },
    { label: '首声 P95', value: sampleValue(stats?.first_audio_p95_ms ?? null, ' ms'), href: sessionsHref,
      hint: `首声样本 ${qualityNumber.format(totals?.first_audio_count ?? 0)} 个` },
    { label: '每实播小时卡顿', value: stats ? qualityValue(hours > 0 ? stats.stalls / hours : null, ' 次') : '暂无数据',
      href: incidentsHref, hint: '以可观测实播时长为分母' },
    { label: '每实播小时等待', value: stats ? qualityValue(hours > 0 ? stats.waiting_ms / 1000 / hours : null, ' 秒') : '暂无数据',
      href: incidentsHref, hint: '以可观测实播时长为分母' },
    { label: '整章库存命中率', value: sampleValue(stats ? hitRate(stats, true) : null, '%'), href: sessionsHref,
      hint: '按实际起播的整章计' },
    { label: '分段库存命中率', value: sampleValue(stats ? hitRate(stats, false) : null, '%'), href: sessionsHref,
      hint: '按实际起播的分角色片段计' },
  ];
  const daily = { rows: days, timeLabel: '日期（UTC）', rowKey: (day: { day: string }) => day.day,
    rowLabel: (day: { day: string }) => day.day };
  return <div className='pbs-admin-stack'>
    {mobile && <nav className='pbs-admin-actions' aria-label='报表定位'>
      <Button className='pbs-admin-button' onClick={() => jump('quality-coverage')}>覆盖与样本</Button>
      <Button className='pbs-admin-button' onClick={() => jump('quality-daily')}>跳至趋势</Button>
    </nav>}
    <div className='pbs-admin-grid'>
      {metrics.map(({ label, value, hint, href }) => <section key={label} className='pbs-admin-panel pbs-admin-metric'>
        <h2><a href={href}>{label}</a></h2><strong style={{ fontSize: 'clamp(20px, 4vw, 32px)' }}>{value}</strong>
        {hint && <small>{hint}</small>}
      </section>)}
    </div>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2 id='quality-coverage' tabIndex={-1}>体验覆盖与首声样本</h2>
      {back}
      <p>可观测实播覆盖率 {sampleValue(stats ? ratio(stats.observed_ms, stats.played_ms) : null, '%')}
        {' · '}可观测实播 {stats ? seconds(stats.observed_ms) : '暂无数据'}
        {' · '}上报缺口 {qualityValue(totals?.dropped, ' 个')}</p>
      <p>首声 P50 {sampleValue(stats?.first_audio_p50_ms ?? null, ' ms')}
        {' · '}首声最大值 {sampleValue(stats?.first_audio_max_ms ?? null, ' ms')}</p>
      <p>句间交接 P95 {milliseconds(stats?.handover_p95_ms)} · 跨章交接 P95 {milliseconds(stats?.chapter_change_p95_ms)}
        {' · '}异常中断 {qualityValue(totals?.interruptions, ' 次')}</p>
      <p className='pbs-admin-caption'>分位数由每日耗时分布估算。仅统计来源已知的实际起播，单音色、试听和废弃预取不计入库存命中率。</p>
      <AdminTable headings={['音频来源', '实播时长', '首声样本', '首声 P50', '首声 P95', '首声最大值']}>
        {(Object.keys(qualitySources) as QualitySource[]).map((source) => {
          const row = sources.find((item) => item.source === source);
          return <tr key={source}><td><a href={sourceHref(source)}>{sourceLabel(source)}</a></td>
            <td>{row && hasStats(row) ? seconds(row.played_ms) : '暂无数据'}</td>
            <td>{qualityValue(row?.first_audio_count ?? 0)}</td>
            <td>{sampleValue(row?.first_audio_p50_ms ?? null, ' ms')}</td>
            <td>{sampleValue(row?.first_audio_p95_ms ?? null, ' ms')}</td>
            <td>{sampleValue(row?.first_audio_max_ms ?? null, ' ms')}</td></tr>;
        })}
      </AdminTable>
    </section>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2 id='quality-daily' tabIndex={-1}>每日趋势</h2>
      {back}
      <div className='pbs-admin-grid'>
        <QualityTrend {...daily} title='收听时长' series={[
          { label: '实播秒数', value: (day) => hasStats(day) ? day.played_ms / 1000 : null, format: (value) => qualityValue(value, ' 秒') },
        ]} />
        <QualityTrend {...daily} title='首声延迟' series={[
          { label: 'P50', value: (day) => day.first_audio_p50_ms, format: milliseconds, scale: 'ms' },
          { label: 'P95', value: (day) => day.first_audio_p95_ms, format: milliseconds, scale: 'ms' },
          { label: '最大值', value: (day) => day.first_audio_max_ms, format: milliseconds, scale: 'ms' },
          { label: '样本数', value: (day) => day.first_audio_count || null, format: qualityValue },
        ]} />
        <QualityTrend {...daily} title='卡顿次数和等待时长' series={[
          { label: '卡顿次数', value: (day) => day.observed_ms || day.stalls ? day.stalls : null, format: qualityValue },
          { label: '等待秒数', value: (day) => day.observed_ms || day.waiting_ms ? day.waiting_ms / 1000 : null,
            format: (value) => qualityValue(value, ' 秒') },
        ]} />
        <QualityTrend {...daily} title='库存命中率' series={[
          { label: '整章', value: day => hitRate(day, true), maximum: 100, format: (value) => qualityValue(value, '%') },
          { label: '分段', value: day => hitRate(day, false), maximum: 100, format: (value) => qualityValue(value, '%') },
        ]} />
      </div>
    </section>
  </div>;
}

// Normal batches may arrive up to once a minute. Mark delay after two such reporting periods.
const REPORT_DELAY_MS = 120_000;
const LIVE_BUFFER_POINTS = 12;
type BufferSample = Pick<QualitySession, 'updated_at' | 'local_buffer_ms' | 'server_buffer_ms' | 'min_buffer_ms'>;

function readingDuration(ms: number) {
  return ms >= 60_000 ? qualityValue(ms / 60_000, ' 分钟') : seconds(ms);
}

function stallSummary(session: QualitySession) {
  return session.stalls ? `卡顿 ${qualityValue(session.stalls, ' 次')}` : '无卡顿记录';
}

export function QualityLive({ sessions, sessionHref, checkedAt, mobile, more, position }: MobileListProps & {
  sessions: QualitySession[];
  sessionHref: (id: string) => string;
  checkedAt: number;
}) {
  const [history, setHistory] = useState<Record<string, BufferSample[]>>({});
  useEffect(() => {
    setHistory((previous) => Object.fromEntries(sessions.map((session) => {
      const samples = previous[session.id] ?? [];
      return [session.id, samples.at(-1)?.updated_at === session.updated_at
        ? samples : [...samples.slice(-(LIVE_BUFFER_POINTS - 1)), session]];
    })));
  }, [sessions]);

  if (!sessions.length) return <AdminEmpty>暂无近期上报的播放会话。</AdminEmpty>;
  return <QualityList label='实时播放会话列表' items={sessions} keyOf={(session) => session.id}
    mobile={mobile} more={more} position={position} estimate={400} render={(session) => {
      const delayed = checkedAt - Date.parse(session.updated_at) > REPORT_DELAY_MS;
      return <section className='pbs-admin-stack' style={{ padding: '12px 0', borderBottom: '1px solid var(--admin-line)' }}>
        <div className='pbs-admin-actions' style={{ justifyContent: 'space-between' }}>
          <h3>{session.username} · {session.book_title}</h3>
          <AdminStatus active={!delayed && session.state === 'playing'} warning={delayed}>
            {delayed ? '上报延迟' : states[session.state]}
          </AdminStatus>
        </div>
        <small>最近上报（UTC） <QualityTime value={session.updated_at} />
          {delayed && ` · 上次状态 ${states[session.state]}`}</small>
        <RecordFacts items={[
          ['播放位置', `${chapterTitle(session.chapter_title)} · ${seconds(session.position_ms)}`],
          ['播放模式', `${qualityModes[session.mode] ?? '未知'} · ${qualityValue(session.rate, '×')}`],
          ['音频来源', sourceLabel(session.source)],
          ['客户端连续缓冲', seconds(session.local_buffer_ms)], ['服务端连续库存', seconds(session.server_buffer_ms)],
          ['累计卡顿', `${qualityValue(session.stalls, ' 次')} · ${seconds(session.waiting_ms)}`],
        ]} />
        <RecordLink href={sessionHref(session.id)} title='查看收听会话' summary='关联卡顿与时间线' />
        <RecordLink href='#storage/protect' title='查看保护范围' summary='播放、回退和传输保护' />
        <Disclosure>
          <DisclosureButton className='pbs-admin-button'
            aria-label={`缓冲曲线 · ${session.username} · ${session.book_title}`}>查看缓冲曲线</DisclosureButton>
          <DisclosurePanel>
            <QualityTrend title='近期缓冲曲线' timeLabel='上报时间（UTC）' rows={history[session.id] ?? [session]}
              rowKey={(sample) => sample.updated_at} rowLabel={(sample) => <QualityTime value={sample.updated_at} />} series={[
                { label: '本地连续缓冲', value: (sample) => sample.local_buffer_ms, format: seconds, scale: 'ms' },
                { label: '本地缓冲低点', value: (sample) => sample.min_buffer_ms, format: seconds, scale: 'ms' },
                { label: '服务端连续库存', value: (sample) => sample.server_buffer_ms, format: seconds, scale: 'ms' },
              ]} />
          </DisclosurePanel>
        </Disclosure>
      </section>;
    }} />;
}

function sessionOutcome(session: QualitySession) {
  if (session.state === 'lost') return '失联';
  if (session.state === 'error') return session.reason ? `异常中断 · ${reasonLabel(session.reason)}` : '异常中断';
  if (session.reason) return reasonLabel(session.reason);
  return session.state === 'ended' ? '未知' : '尚无结束记录';
}

export function QualitySessions({ sessions, detailHref, mobile, more, position }: MobileListProps & {
  sessions: QualitySession[]; detailHref: (id: string) => string;
}) {
  if (!sessions.length) return <AdminEmpty>暂无符合筛选条件的收听记录。</AdminEmpty>;
  return <QualityList label='收听记录列表' items={sessions} keyOf={(session) => session.id}
    mobile={mobile} more={more} position={position} render={(session) => <RecordLink
      href={detailHref(session.id)} title={session.username} label={`${session.username} · ${session.book_title}`}
      summary={<>{session.book_title} · {readingDuration(session.played_ms)} · {stallSummary(session)}
        <br />{chapterTitle(session.chapter_title)} · <QualityTime value={session.started_at} />
        <br />{sessionOutcome(session)}{session.dropped > 0 && ` · 监测不完整（缺口 ${session.dropped}）`}</>} />} />;
}

function isIncident(event: QualityIncident) {
  return diagnosticIncidents.has(event.kind) || event.kind === 'interruption' ||
    (event.kind === 'first_audio' && event.duration_ms >= (event.source === 'shared' ? 2000 : 6000)) ||
    (event.duration_ms >= 500 && ['handover', 'chapter_change', 'stall'].includes(event.kind));
}

export function QualitySessionDetail({ session, events, incidentHref, mobile, more, position }: MobileListProps & {
  session?: QualitySession;
  events: QualityIncident[];
  incidentHref: (event: QualityIncident) => string;
}) {
  const [exportMessage, setExportMessage] = useState('');
  return <section className='pbs-admin-panel pbs-admin-stack'>
    {session && <>
      <h2>{session.username} · {session.book_title}</h2>
      <small>{chapterTitle(session.chapter_title)}</small>
      <RecordFacts items={[
        ['模式', `${qualityModes[session.mode] ?? '未知模式'} · ${qualityValue(session.rate, '×')}`],
        ['音频来源', sourceLabel(session.source)], ['首声', seconds(session.first_audio_ms)],
        ['实播', readingDuration(session.played_ms)], ['可观测实播', readingDuration(session.observed_ms)],
        ['卡顿与等待', `${qualityValue(session.stalls, ' 次')} · ${seconds(session.waiting_ms)}`],
        ['开始（UTC）', <QualityTime value={session.started_at} />], ['最近上报（UTC）', <QualityTime value={session.updated_at} />],
        ['结束原因', sessionOutcome(session)], ['上报缺口', session.dropped > 0 ? `${session.dropped} 个 · 监测不完整` : '0 个'],
      ]} />
    </>}
    <h2>会话时间线</h2>
    {events.length ? <QualityList label='会话时间线列表' items={events} keyOf={(event) => event.event_id}
      mobile={mobile} more={more} position={position} estimate={190} render={(event) => <article className='pbs-admin-stack'
        style={{ gap: 5, padding: '10px 0', borderBottom: '1px solid var(--admin-line)' }}>
        <strong><QualityTime value={event.at} /> · {qualityEvents[event.kind] ?? '未知节点'}</strong>
        <small>{chapterTitle(event.chapter_title)} · 会话内偏移 {seconds(event.offset_ms)}</small>
        <small>耗时 {milliseconds(event.duration_ms)} · 本地缓冲 {seconds(event.local_buffer_ms)}
          {event.reason && ` · ${reasonLabel(event.reason)}`}{event.recovered != null && ` · ${recovery(event.recovered)}`}</small>
        {isIncident(event) && <RecordLink href={incidentHref(event)}
          title={diagnosticIncidents.has(event.kind) ? '查看诊断详情' : '查看卡顿详情'}
          label={diagnosticIncidents.has(event.kind) ? '查看诊断详情' : '查看卡顿详情'}
          summary={`${qualityEvents[event.kind]} · ${seconds(event.duration_ms)} · ${recovery(event.recovered)}`} />}
      </article>} /> : <AdminEmpty>暂无时间线节点，历史明细到期后仅保留会话摘要。</AdminEmpty>}
    {session && <button className='pbs-admin-button' style={{ width: '100%' }} type='button' onClick={() => {
      try {
        const { id, book_id, book_title, user_id, username, chapter_title, mode, source, state, rate, started_at,
          updated_at, played_ms, observed_ms, first_audio_ms, stalls, waiting_ms, dropped, reason } = session;
        downloadRecordJson('listening-session.json', { id, book_id, book_title, user_id, username, chapter_title, mode,
          source, state, rate, started_at, updated_at, played_ms, observed_ms, first_audio_ms, stalls, waiting_ms, dropped, reason });
        setExportMessage('已导出会话摘要。');
      } catch { setExportMessage('导出失败，请重试。'); }
    }}>导出会话摘要</button>}
    {exportMessage && <p role='status'>{exportMessage}</p>}
  </section>;
}

export function QualityIncidents({ incidents, detailHref, mobile, more, position }: MobileListProps & {
  incidents: QualityIncident[];
  detailHref: (incident: QualityIncident) => string;
}) {
  if (!incidents.length) return <AdminEmpty>暂无符合筛选条件的卡顿记录。</AdminEmpty>;
  return <QualityList label='卡顿记录列表' items={incidents} keyOf={(event) => `${event.session_id}:${event.event_id}`}
    mobile={mobile} more={more} position={position} render={(event) => <RecordLink href={detailHref(event)}
      title={`${qualityEvents[event.kind] ?? '未知阶段'} · ${seconds(event.duration_ms)}`}
      label={`${qualityEvents[event.kind] ?? '未知阶段'} · ${event.book_title}`}
      summary={<>{event.book_title} · {event.username} · <QualityTime value={event.at} />
        <br />{chapterTitle(event.chapter_title)} · {reasonLabel(event.reason)} · {confidence[event.confidence]} · {recovery(event.recovered)}
        {' · '}{event.reviewed_at ? '已阅' : '待阅'}</>} />} />;
}

function explainWait(event: QualityIncident): string {
  if (event.reason === 'ready') return '下一段已预取，建议先核对媒体切换和解码耗时。';
  if (event.kind === 'interruption') return event.recovered ? '检测到中断，播放器随后恢复。' : '播放未正常结束，请结合下方记录检查原因。';
  if (event.kind === 'stall') return event.local_buffer_ms === 0
    ? '这段时间媒体时钟没有推进，播放器报告缓冲耗尽。仅凭缓冲为零无法定位上游原因。'
    : '检测到播放时钟停顿。仅凭这次交付的耗时无法判断播放中途停顿的原因。';
  const threshold = Math.max(500, event.duration_ms / 2);
  if ((event.decode_ms ?? 0) >= threshold) return '客户端解码耗时较长，可优先检查设备解码和音频大小。';
  if ((event.queue_ms ?? 0) >= threshold) return '首次派发前等待较长，可核对当时可用的合成并发位置。';
  if ((event.synthesis_ms ?? 0) >= threshold) return '供应商合成耗时较长，可核对预取时机及关联尝试。';
  if (event.request_ms != null && event.server_ms != null && event.request_ms - event.server_ms >= threshold) {
    return '客户端请求比服务端处理耗时更长，可检查传输与接收。两端计时范围不同，不能据此确定网络故障。';
  }
  return '尚无足够证据定位等待原因。';
}

export function QualityIncidentDetail({ incident, sessionHref, bookAvailable, markReviewed }: {
  incident?: QualityIncident;
  sessionHref: (id: string) => string;
  bookAvailable: (id: string) => boolean;
  markReviewed?: (id: string) => Promise<string>;
}) {
  const [savedAt, setSavedAt] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [reviewError, setReviewError] = useState('');
  if (!incident) return <section className='pbs-admin-panel'><AdminEmpty>暂无卡顿明细，历史明细可能已到期。</AdminEmpty></section>;
  const reviewedAt = incident.reviewed_at ?? savedAt;
  async function review() {
    if (!incident || !markReviewed || saving || reviewedAt) return;
    setSaving(true);
    setReviewError('');
    try {
      setSavedAt(await markReviewed(incident.event_id));
    } catch (error) {
      setReviewError(error instanceof ApiError && error.status === 404 ? '该诊断已不可用，可能已到期。'
        : error instanceof ApiError && [401, 403].includes(error.status) ? '请使用管理员账号重新登录。'
        : '暂时无法标记已阅，请重试。');
    } finally {
      setSaving(false);
    }
  }
  const diagnostic = diagnosticDescriptions[incident.kind];
  const attempts = incident.attempt_ids ?? [];
  const stages = [
    { label: '客户端请求', durationMs: incident.request_ms },
    { label: '服务端处理', durationMs: incident.server_ms },
    { label: '排队', durationMs: incident.queue_ms },
    { label: '供应商合成', durationMs: incident.synthesis_ms },
    { label: '客户端解码', durationMs: incident.decode_ms },
  ].map(({ label, durationMs }) => ({ label, durationMs: durationMs ?? null }));
  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>{qualityEvents[incident.kind] ?? '未知阶段'}{!diagnostic && ` · ${seconds(incident.duration_ms)}`}</h2>
    <small>{incident.book_title} · {chapterTitle(incident.chapter_title)} · {incident.username} · <QualityTime value={incident.at} /> UTC</small>
    <RecordFacts items={[
      ['播放模式', qualityModes[incident.mode] ?? '未知模式'], ['音频来源', sourceLabel(incident.source)],
      ['会话偏移', seconds(incident.offset_ms)], ['本地缓冲', seconds(incident.local_buffer_ms)],
      ['计划停顿', milliseconds(incident.planned_ms)], ['原因', reasonLabel(incident.reason)],
      ['证据', confidence[incident.confidence]], ['恢复情况', recovery(incident.recovered)],
    ]} />
    {diagnostic ? <p>{diagnostic}</p> : <>
      <h3>请求阶段耗时</h3>
      <QualityTimings stages={stages} />
      <p>{explainWait(incident)}</p>
    </>}
    <RecordLink href={sessionHref(incident.session_id)} title='关联收听会话' label='查看会话'
      summary={<>{incident.username} · <QualityTime value={incident.at} /></>} />
    <div className='pbs-admin-actions'>
      <span role='status'>{reviewedAt ? <>已阅 · <QualityTime value={reviewedAt} /> UTC</> : '待阅'}</span>
      {!reviewedAt && markReviewed && <Button className='pbs-admin-button primary' disabled={saving}
        onClick={() => void review()}>{saving ? '正在标记…' : '标记已阅'}</Button>}
    </div>
    {reviewError && <p className='pbs-admin-message error' role='alert'>{reviewError}</p>}
    <details>
      <summary>关联管理记录</summary>
      <div className='pbs-admin-stack'>
        {bookAvailable(incident.book_id) && <a href={bookHref(incident.book_id)}>查看音频库存</a>}
        {attempts.length > 0 && <a href={bookAvailable(incident.book_id)
          ? `#tts-usage/${encodeURIComponent(incident.book_id)}` : '#tts-usage'}>查看 TTS 用量</a>}
        {incident.account_id && <a href={ttsAccountHref(incident.account_id)}>查看供应商详情</a>}
        {incident.delivery_id && <p>音频交付 ID <code>{incident.delivery_id}</code></p>}
        <h3>关联尝试</h3>
        {attempts.length ? <ul>{attempts.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
          : <AdminEmpty>暂无关联的合成尝试。</AdminEmpty>}
      </div>
    </details>
  </section>;
}
