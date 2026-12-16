import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, type AdminBook, type AdminUser } from '@/services/privateBookshelf';
import {
  playbackDiagnosticIncidentKinds, type QualityMode, type QualityQuery, type QualityReport,
  type QualitySection, type QualitySource,
} from '@/services/privateBookshelf/qualityTypes';
import { aiError } from './AdminAiState';
import { AdminTitle } from './AdminUi';
import { QualityTime } from './AdminPlaybackQualityCharts';
import {
  QualityIncidentDetail, QualityIncidents, QualityLive, QualityOverview, QualitySessionDetail, QualitySessions,
  qualityEvents, qualityModes, qualityReasons, qualitySources,
} from './AdminPlaybackQualityViews';

const sections = { overview: '体验总览', live: '实时播放', sessions: '收听记录', incidents: '卡顿分析' };
const sessionReasons = ['user', 'completed', 'error', 'lost', 'incomplete', 'canceled', 'unknown'] as const;
const incidentKinds = [
  'start', 'first_audio', 'handover', 'chapter_change', 'stall', 'interruption', ...playbackDiagnosticIncidentKinds,
] as const;
const periods = [[1, '今天'], [7, '近 7 天'], [30, '近 30 天']] as const;
const PAGE_SIZE = 25;
const LIVE_INTERVAL_MS = 10_000;

type LoadQuality = (section: QualitySection, query?: QualityQuery, id?: string) => Promise<QualityReport>;
type FilterOption = { value: string; label: string };
type Catalog = { books: Pick<AdminBook, 'id' | 'title'>[]; users: Pick<AdminUser, 'id' | 'username'>[] };

type Request = { section: QualitySection; id?: string; query: QualityQuery };

function recentDays(days: number) {
  const today = new Date();
  const from = new Date(today);
  from.setUTCDate(from.getUTCDate() - days + 1);
  return { from: from.toISOString().slice(0, 10), to: today.toISOString().slice(0, 10) };
}

function dateValue(text: string | null) {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : undefined;
}

function qualityHref(section: QualitySection, params: URLSearchParams, id?: string) {
  const path = section === 'overview' ? '' : `/${section}`;
  const suffix = id ? `/${encodeURIComponent(id)}` : '';
  const query = params.toString();
  return `#playback-quality${path}${suffix}${query ? `?${query}` : ''}`;
}

function reportQuery(section: QualitySection, params: URLSearchParams, id?: string): QualityQuery {
  const cursor = params.get('cursor') || undefined;
  if (id || section === 'live') return { limit: PAGE_SIZE, cursor };
  const from = dateValue(params.get('from'));
  const to = dateValue(params.get('to'));
  const dates = from && to && from <= to ? { from, to } : recentDays(7);
  const rawSource = params.get('source');
  const query: QualityQuery = { ...dates };
  if (rawSource && Object.hasOwn(qualitySources, rawSource)) query.source = rawSource as QualitySource;
  if (section === 'overview') return query;
  query.limit = PAGE_SIZE;
  query.cursor = cursor;
  if (section === 'sessions') {
    const mode = params.get('mode');
    return { ...query, book_id: params.get('book_id') || undefined, user_id: params.get('user_id') || undefined,
      mode: mode && Object.hasOwn(qualityModes, mode) ? mode as QualityMode : undefined,
      reason: params.get('end_reason') || undefined };
  }
  const minimum = params.get('min_ms');
  const minMs = minimum ? Number(minimum) : undefined;
  const recovered = params.get('recovered');
  return { ...query, kind: params.get('kind') || undefined, reason: params.get('reason') || undefined,
    recovered: recovered === 'true' ? true : recovered === 'false' ? false : undefined,
    min_ms: minMs != null && Number.isSafeInteger(minMs) && minMs >= 0 ? minMs : undefined };
}

function FilterSelect({ name, label, value, options }: { name: string; label: string; value?: string; options: FilterOption[] }) {
  return <label className='pbs-admin-field'>{label}
    <select name={name} defaultValue={value ?? ''}>
      <option value=''>全部</option>
      {value && !options.some((option) => option.value === value) && <option value={value}>当前筛选项</option>}
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>;
}

function options(labels: Readonly<Record<string, string>>) {
  return Object.entries(labels).map(([value, label]) => ({ value, label }));
}

function ReportFilters({ section, query, params, books, users }: Catalog & {
  section: QualitySection; query: QualityQuery; params: URLSearchParams;
}) {
  const [error, setError] = useState('');

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const from = dateValue(String(form.get('from') ?? ''));
    const to = dateValue(String(form.get('to') ?? ''));
    if (!from || !to || from > to) {
      setError('请选择有效的起止日期，开始日期须早于或等于结束日期。');
      return;
    }
    const next = new URLSearchParams(params);
    for (const [field, value] of form) {
      if (value) next.set(field, String(value));
      else next.delete(field);
    }
    setError('');
    window.location.hash = qualityHref(section, next);
  }

  return <section className='pbs-admin-panel pbs-admin-stack' aria-label='筛选播放体验'>
    <div className='pbs-admin-actions' aria-label='日期快捷筛选' role='group'>
      {periods.map(([days, label]) => {
        const range = recentDays(days);
        const selected = query.from === range.from && query.to === range.to;
        const next = new URLSearchParams(params);
        next.set('from', range.from);
        next.set('to', range.to);
        return <a key={days} className={`pbs-admin-button${selected ? ' primary' : ''}`}
          href={qualityHref(section, next)} aria-current={selected ? 'true' : undefined}>{label}</a>;
      })}
    </div>
    <form onSubmit={apply} className='pbs-admin-stack'>
      <div className='pbs-admin-toolbar'>
        <label className='pbs-admin-field'>开始日期（UTC）<input name='from' type='date' required defaultValue={query.from} /></label>
        <label className='pbs-admin-field'>结束日期（UTC）<input name='to' type='date' required defaultValue={query.to} /></label>
        {section === 'sessions' && <>
          <FilterSelect name='book_id' label='书籍' value={query.book_id} options={books.map(({ id, title }) => ({ value: id, label: title }))} />
          <FilterSelect name='user_id' label='读者' value={query.user_id} options={users.map(({ id, username }) => ({ value: id, label: username }))} />
          <FilterSelect name='mode' label='播放模式' value={query.mode} options={options(qualityModes)} />
          <FilterSelect name='end_reason' label='结束原因' value={query.reason}
            options={sessionReasons.map((value) => ({ value, label: qualityReasons[value]! }))} />
        </>}
        <FilterSelect name='source' label='音频来源' value={query.source} options={options(qualitySources)} />
        {section === 'incidents' && <>
          <FilterSelect name='kind' label='卡顿阶段' value={query.kind}
            options={incidentKinds.map((value) => ({ value, label: qualityEvents[value] }))} />
          <label className='pbs-admin-field'>最短时长（ms）<input name='min_ms' type='number' min={0} step={1} defaultValue={query.min_ms} /></label>
          <FilterSelect name='reason' label='原因' value={query.reason} options={options(qualityReasons)} />
          <FilterSelect name='recovered' label='恢复情况' value={query.recovered?.toString()}
            options={[{ value: 'true', label: '已恢复' }, { value: 'false', label: '未恢复' }]} />
        </>}
      </div>
      {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
      <div className='pbs-admin-actions'>
        <button type='submit' className='pbs-admin-button primary'>应用筛选</button>
        <button type='reset' className='pbs-admin-button' onClick={() => {
          setError('');
          window.location.hash = qualityHref(section, new URLSearchParams());
        }}>重置筛选</button>
      </div>
    </form>
  </section>;
}

function ReportContent({ load, request, params, filters, cursors, books }: {
  load: LoadQuality;
  request: Request;
  params: URLSearchParams;
  filters: URLSearchParams;
  cursors: Map<string, string>;
  books: Catalog['books'];
}) {
  const { section, id } = request;
  const [result, setResult] = useState<{ data?: QualityReport; error?: string; checkedAt: number }>();
  const [revision, setRevision] = useState(0);
  // The parent keys this component by its request, so pagination and filters remount it.
  const [initialRequest] = useState(request);
  useEffect(() => {
    let active = true;
    let inFlight = false;
    let denied = false;
    let timer: number | undefined;
    const live = initialRequest.section === 'live';
    async function read() {
      if (inFlight || denied || (live && document.hidden)) return;
      inFlight = true;
      try {
        const data = await load(initialRequest.section, initialRequest.query, initialRequest.id);
        if (active) setResult({ data, checkedAt: Date.now() });
      } catch (failure) {
        if (!active) return;
        denied = failure instanceof ApiError && [401, 403].includes(failure.status);
        const retain = !denied && live && !(failure instanceof ApiError && failure.status === 404);
        const error = initialRequest.id && failure instanceof ApiError && failure.status === 404
          ? '该明细已不可用，历史明细可能已到期。'
          : aiError(failure, '暂时无法读取播放体验数据，请重试。');
        setResult((previous) => ({ data: retain ? previous?.data : undefined, error, checkedAt: Date.now() }));
      } finally {
        inFlight = false;
      }
    }
    function visibilityChanged() {
      window.clearInterval(timer);
      if (document.hidden) return;
      void read();
      timer = window.setInterval(() => void read(), LIVE_INTERVAL_MS);
    }
    if (live) {
      document.addEventListener('visibilitychange', visibilityChanged);
      visibilityChanged();
    } else void read();
    return () => {
      active = false;
      window.clearInterval(timer);
      if (live) document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [load, initialRequest, revision]);

  function detailHref(target: 'sessions' | 'incidents', detail: string) {
    const next = new URLSearchParams(filters);
    const listCursor = section === target ? params.get(id ? 'list_cursor' : 'cursor') : null;
    if (listCursor) next.set('list_cursor', listCursor);
    return qualityHref(target, next, detail);
  }

  const report = result?.data;
  const currentCursor = params.get('cursor');
  const nextParams = new URLSearchParams(params);
  const current = qualityHref(section, params, id);
  if (report?.next_cursor) nextParams.set('cursor', report.next_cursor);
  const next = report?.next_cursor && report.next_cursor !== currentCursor ? qualityHref(section, nextParams, id) : '';
  nextParams.delete('cursor');
  const previous = cursors.get(current);

  return <div className='pbs-admin-stack' aria-busy={!result}>
    {!result && <p role='status'>正在读取播放体验数据…</p>}
    {result?.error && <div className='pbs-admin-feedback'>
      <p role='alert' className='pbs-admin-message error'>{result.error}{report && ' 当前显示上次成功读取的快照。'}</p>
      <button type='button' className='pbs-admin-button' onClick={() => {
        setResult(undefined);
        setRevision(revision + 1);
      }}>重新读取</button>
    </div>}
    {report && <>
      <div className='pbs-admin-actions pbs-admin-caption'>
        <span>数据截至（UTC） <QualityTime value={report.as_of} /></span>
        <AdminBacklog pending={report.pending} />
      </div>
      {section === 'overview' && <QualityOverview report={report}
        sessionsHref={qualityHref('sessions', filters)} incidentsHref={qualityHref('incidents', filters)}
        sourceHref={(source) => {
          const next = new URLSearchParams(filters);
          next.set('source', source);
          return qualityHref('sessions', next);
        }} />}
      {section === 'live' && <section className='pbs-admin-panel pbs-admin-stack' aria-label='实时播放会话'>
        <p className='pbs-admin-caption'>可见时每 10 秒刷新。展示最近一次上报的状态，超过 120 秒标为上报延迟。</p>
        <QualityLive sessions={report.sessions ?? emptySessions} sessionHref={(detail) => detailHref('sessions', detail)} checkedAt={result.checkedAt} />
      </section>}
      {section === 'sessions' && (id ? <QualitySessionDetail session={report.session} events={report.events ?? []}
        incidentHref={(event) => detailHref('incidents', event.event_id)} />
        : <section className='pbs-admin-panel' aria-label='收听记录表'>
          <QualitySessions sessions={report.sessions ?? []} detailHref={(detail) => detailHref('sessions', detail)} />
        </section>)}
      {section === 'incidents' && (id ? <QualityIncidentDetail incident={report.incident}
        sessionHref={(detail) => detailHref('sessions', detail)} bookAvailable={(bookId) => books.some((book) => book.id === bookId)} />
        : <section className='pbs-admin-panel' aria-label='卡顿记录表'>
          <QualityIncidents incidents={report.incidents ?? []} detailHref={(event) => detailHref('incidents', event.event_id)} />
        </section>)}
    </>}
    {(currentCursor || next) && <nav className='pbs-admin-actions' aria-label='报表分页'>
      {currentCursor && <a href={previous ?? qualityHref(section, nextParams, id)} className='pbs-admin-button'>
        {previous ? '上一页' : '第一页'}
      </a>}
      {next && <a href={next} className='pbs-admin-button' onClick={() => cursors.set(next, current)}>下一页</a>}
    </nav>}
  </div>;
}

const emptySessions: NonNullable<QualityReport['sessions']> = [];

function AdminBacklog({ pending }: { pending: number }) {
  return <span className='pbs-admin-status'>{pending > 0 ? `积压 ${pending} 批待分析` : '无待分析批次'}</span>;
}

export function AdminPlaybackQuality({ section, id, search, load, books, users }: Catalog & {
  section: QualitySection; id?: string; search?: string; load: LoadQuality;
}) {
  const cursors = useRef(new Map<string, string>());
  const params = new URLSearchParams(search);
  const query = reportQuery(section, params, id);
  if (query.from && query.to) {
    params.set('from', query.from);
    params.set('to', query.to);
  }
  const filters = new URLSearchParams(params);
  filters.delete('cursor');
  filters.delete('list_cursor');
  const back = new URLSearchParams(filters);
  const listCursor = params.get('list_cursor');
  if (listCursor) back.set('cursor', listCursor);
  const requestKey = qualityHref(section, params, id);
  const title = id ? section === 'sessions' ? '会话详情' : '卡顿详情' : sections[section];
  return <>
    <AdminTitle title={title} actions={id && <a className='pbs-admin-button' href={qualityHref(section, back)}>返回{sections[section]}</a>} />
    <nav className='pbs-admin-toolbar' aria-label='播放体验导航' style={{ marginBottom: 16 }}>
      {(Object.keys(sections) as QualitySection[]).map((item) => <a key={item} href={qualityHref(item, item === section && id ? back : filters)}
        aria-current={section === item ? id ? 'location' : 'page' : undefined}
        className={`pbs-admin-button${section === item ? ' primary' : ''}`}>{sections[item]}</a>)}
    </nav>
    <div className='pbs-admin-stack'>
      {!id && section !== 'live' && <ReportFilters key={`filters:${section}:${search ?? ''}`} section={section}
        query={query} params={filters} books={books} users={users} />}
      <ReportContent key={requestKey} load={load} request={{ section, id, query }} params={params} filters={filters} cursors={cursors.current} books={books} />
    </div>
  </>;
}
