import { Fragment, useEffect, useState } from 'react';
import { Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import {
  playbackDiagnosticIncidentKinds, type QualityEvent, type QualityIncident,
  type QualityReport, type QualitySession, type QualitySource, type QualityStats,
} from '@/services/privateBookshelf/qualityTypes';
import { audioJobsHref } from './AdminAudioUi';
import { ttsAccountHref } from './AdminTtsUi';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';
import { QualityTime, QualityTimings, QualityTrend, qualityNumber, qualityValue } from './AdminPlaybackQualityCharts';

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
    <div className='pbs-admin-grid'>
      {metrics.map(({ label, value, hint, href }) => <section key={label} className='pbs-admin-panel pbs-admin-metric'>
        <h2><a href={href}>{label}</a></h2><strong style={{ fontSize: 'clamp(20px, 4vw, 32px)' }}>{value}</strong>
        {hint && <small>{hint}</small>}
      </section>)}
    </div>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>体验覆盖与首声样本</h2>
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
      <h2>每日趋势</h2>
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

export function QualityLive({ sessions, sessionHref, checkedAt }: {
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
  const headings = ['读者 / 书籍', '目录位置', '模式 / 倍速', '媒体位置', '音频来源', '本地缓冲', '服务端连续库存',
    '累计卡顿', '最近上报（UTC）', '最近状态', '缓冲曲线'];
  return <AdminTable headings={headings}>
    {sessions.map((session) => {
      const delayed = checkedAt - Date.parse(session.updated_at) > REPORT_DELAY_MS;
      return <Disclosure key={session.id} as={Fragment}>
        <tr>
          <td>{session.username}<br /><a href={sessionHref(session.id)}>{session.book_title}</a></td>
          <td>第 {session.chapter_ordinal} 项{session.chapter_title && <><br />{session.chapter_title}</>}</td>
          <td>{qualityModes[session.mode] ?? '未知'} · {qualityValue(session.rate, '×')}</td>
          <td>{seconds(session.position_ms)}</td><td>{sourceLabel(session.source)}</td>
          <td>{seconds(session.local_buffer_ms)}</td><td>{seconds(session.server_buffer_ms)}</td>
          <td>{qualityValue(session.stalls, ' 次')}<br />{seconds(session.waiting_ms)}</td>
          <td><QualityTime value={session.updated_at} /></td>
          <td>{delayed ? <><AdminStatus active={false}>上报延迟</AdminStatus>
            {session.state !== 'lost' && <><br /><small>上次状态 {states[session.state]}</small></>}</>
            : <AdminStatus active={session.state === 'playing'}>
            {states[session.state]}
          </AdminStatus>}</td>
          <td><DisclosureButton className='pbs-admin-button' aria-label={`缓冲曲线 · ${session.username} · ${session.book_title}`}>查看曲线</DisclosureButton></td>
        </tr>
        <DisclosurePanel as='tr'><td colSpan={headings.length}>
          <QualityTrend title='近期缓冲曲线' timeLabel='上报时间（UTC）' rows={history[session.id] ?? [session]}
            rowKey={(sample) => sample.updated_at} rowLabel={(sample) => <QualityTime value={sample.updated_at} />} series={[
              { label: '本地连续缓冲', value: (sample) => sample.local_buffer_ms, format: seconds, scale: 'ms' },
              { label: '本地缓冲低点', value: (sample) => sample.min_buffer_ms, format: seconds, scale: 'ms' },
              { label: '服务端连续库存', value: (sample) => sample.server_buffer_ms, format: seconds, scale: 'ms' },
            ]} />
        </td></DisclosurePanel>
      </Disclosure>;
    })}
  </AdminTable>;
}

function sessionOutcome(session: QualitySession) {
  if (session.state === 'lost') return '失联';
  if (session.state === 'error') return session.reason ? `异常中断 · ${reasonLabel(session.reason)}` : '异常中断';
  if (session.reason) return reasonLabel(session.reason);
  return session.state === 'ended' ? '未知' : '尚无结束记录';
}

export function QualitySessions({ sessions, detailHref }: { sessions: QualitySession[]; detailHref: (id: string) => string }) {
  if (!sessions.length) return <AdminEmpty>暂无符合筛选条件的收听记录。</AdminEmpty>;
  return <AdminTable headings={['读者 / 书籍', '模式 / 来源', '开始（UTC）', '结束上报（UTC）', '实播', '首声', '卡顿', '等待', '结束原因']}>
    {sessions.map((session) => <tr key={session.id}>
      <td>{session.username}<br /><a href={detailHref(session.id)}>{session.book_title}</a></td>
      <td>{qualityModes[session.mode] ?? '未知'}<br />{sourceLabel(session.source)}</td>
      <td><QualityTime value={session.started_at} /></td>
      <td><QualityTime value={session.state === 'ended' || session.state === 'error' ? session.updated_at : null} /></td>
      <td>{seconds(session.played_ms)}</td><td>{milliseconds(session.first_audio_ms)}</td>
      <td>{qualityValue(session.stalls, ' 次')}</td><td>{seconds(session.waiting_ms)}</td>
      <td>{sessionOutcome(session)}{session.dropped > 0 && <><br /><small>监测不完整（缺口 {session.dropped}）</small></>}</td>
    </tr>)}
  </AdminTable>;
}

export function QualitySessionDetail({ session, events, incidentHref }: {
  session?: QualitySession;
  events: QualityIncident[];
  incidentHref: (event: QualityIncident) => string;
}) {
  return <>
    {session && <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>{session.book_title} · {session.username}</h2>
      <p>第 {session.chapter_ordinal} 项 {session.chapter_title} · {qualityModes[session.mode] ?? '未知模式'} · {sourceLabel(session.source)}</p>
      <p>开始 <QualityTime value={session.started_at} /> · 最近上报 <QualityTime value={session.updated_at} /> · {sessionOutcome(session)}</p>
      <p>实播 {seconds(session.played_ms)} · 可观测 {seconds(session.observed_ms)} · 首声 {milliseconds(session.first_audio_ms)}</p>
      <p>卡顿 {qualityValue(session.stalls, ' 次')} · 等待 {seconds(session.waiting_ms)}
        {session.dropped > 0 && <> · 监测不完整（缺口 {session.dropped}）</>}</p>
    </section>}
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>会话时间线</h2>
      {events.length ? <AdminTable headings={['时间（UTC）', '会话内偏移', '节点', '目录位置', '耗时', '本地缓冲', '原因 / 恢复']}>
        {events.map((event) => <tr key={event.event_id}>
          <td><QualityTime value={event.at} /></td><td>{seconds(event.offset_ms)}</td>
          <td>{qualityEvents[event.kind] ?? '未知节点'}</td><td>第 {event.chapter_ordinal} 项</td>
          <td>{milliseconds(event.duration_ms)}</td><td>{seconds(event.local_buffer_ms)}</td>
          <td>{event.reason && reasonLabel(event.reason)}{event.recovered != null && <> · {recovery(event.recovered)}</>}
            {(diagnosticIncidents.has(event.kind) || event.kind === 'interruption' || (event.kind === 'first_audio' && event.duration_ms >= (event.source === 'shared' ? 2000 : 6000)) ||
              (event.duration_ms >= 500 && ['handover', 'chapter_change', 'stall'].includes(event.kind))) && <><br />
              <a href={incidentHref(event)}>{diagnosticIncidents.has(event.kind) ? '查看诊断详情' : '查看卡顿详情'}</a></>}</td>
        </tr>)}
      </AdminTable> : <AdminEmpty>暂无时间线节点，历史明细到期后仅保留会话摘要。</AdminEmpty>}
    </section>
  </>;
}

export function QualityIncidents({ incidents, detailHref }: {
  incidents: QualityIncident[];
  detailHref: (incident: QualityIncident) => string;
}) {
  if (!incidents.length) return <AdminEmpty>暂无符合筛选条件的卡顿记录。</AdminEmpty>;
  return <AdminTable headings={['发生时间（UTC）', '书籍 / 读者', '阶段', '时长', '原因', '证据', '恢复情况']}>
    {incidents.map((event) => <tr key={`${event.session_id}:${event.event_id}`}>
      <td><QualityTime value={event.at} /></td>
      <td><a href={detailHref(event)}>{event.book_title}</a><br />{event.username} · 第 {event.chapter_ordinal} 项</td>
      <td>{qualityEvents[event.kind] ?? '未知阶段'}</td><td>{milliseconds(event.duration_ms)}</td>
      <td>{reasonLabel(event.reason)}</td><td>{confidence[event.confidence]}</td><td>{recovery(event.recovered)}</td>
    </tr>)}
  </AdminTable>;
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

export function QualityIncidentDetail({ incident, sessionHref, bookAvailable }: {
  incident?: QualityIncident;
  sessionHref: (id: string) => string;
  bookAvailable: (id: string) => boolean;
}) {
  if (!incident) return <section className='pbs-admin-panel'><AdminEmpty>暂无卡顿明细，历史明细可能已到期。</AdminEmpty></section>;
  const diagnostic = diagnosticDescriptions[incident.kind];
  const attempts = incident.attempt_ids ?? [];
  const stages = [
    { label: '客户端请求', durationMs: incident.request_ms },
    { label: '服务端处理', durationMs: incident.server_ms },
    { label: '排队', durationMs: incident.queue_ms },
    { label: '供应商合成', durationMs: incident.synthesis_ms },
    { label: '客户端解码', durationMs: incident.decode_ms },
  ].map(({ label, durationMs }) => ({ label, durationMs: durationMs ?? null }));
  return <>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>{qualityEvents[incident.kind] ?? '未知阶段'} · {incident.book_title}</h2>
      <p>{incident.username} · 第 {incident.chapter_ordinal} 项 · {qualityModes[incident.mode] ?? '未知模式'} · {sourceLabel(incident.source)}</p>
      <p>发生于 <QualityTime value={incident.at} /> · 会话偏移 {seconds(incident.offset_ms)}
        {!diagnostic && <> · 持续 {milliseconds(incident.duration_ms)}</>}</p>
      {diagnostic ? <><p>{diagnostic}</p><p>证据 {confidence[incident.confidence]}</p></> : <>
        <p>本地缓冲 {seconds(incident.local_buffer_ms)} · 计划停顿 {milliseconds(incident.planned_ms)}</p>
        <p>原因 {reasonLabel(incident.reason)} · 证据 {confidence[incident.confidence]} · 恢复情况 {recovery(incident.recovered)}</p>
      </>}
      <nav className='pbs-admin-actions' aria-label='相关管理记录'>
        <a href={sessionHref(incident.session_id)}>查看会话</a>
        {bookAvailable(incident.book_id) && <a href={audioJobsHref(incident.book_id)}>查看音频库存</a>}
        {attempts.length > 0 && <a href={bookAvailable(incident.book_id)
          ? `#tts-usage/${encodeURIComponent(incident.book_id)}` : '#tts-usage'}>查看 TTS 用量</a>}
        {incident.account_id && <a href={ttsAccountHref(incident.account_id)}>查看供应商详情</a>}
      </nav>
    </section>
    {!diagnostic && <><section className='pbs-admin-panel pbs-admin-stack'>
      <h2>请求阶段耗时</h2>
      <p>{explainWait(incident)}</p>
      <QualityTimings stages={stages} />
      {incident.delivery_id && <p>音频交付 ID <code>{incident.delivery_id}</code></p>}
    </section>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>关联尝试</h2>
      {attempts.length ? <AdminTable headings={['合成尝试 ID']}>
        {attempts.map((id) => <tr key={id}><td><code>{id}</code></td></tr>)}
      </AdminTable> : <AdminEmpty>暂无关联的合成尝试。</AdminEmpty>}
    </section></>}
  </>;
}
