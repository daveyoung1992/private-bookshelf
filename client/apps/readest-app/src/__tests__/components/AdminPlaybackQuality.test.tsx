import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { AdminPlaybackQuality } from '@/components/privateBookshelf/AdminPlaybackQuality';
import { QualityIncidentDetail } from '@/components/privateBookshelf/AdminPlaybackQualityViews';
import type {
  QualityIncident, QualityQuery, QualityReport, QualitySection, QualitySession, QualityStats,
} from '@/services/privateBookshelf/qualityTypes';

type Load = (section: QualitySection, query?: QualityQuery, id?: string) => Promise<QualityReport>;
const metadata = { as_of: '2026-12-04T01:02:03.000Z', pending: 2 };
const stats: QualityStats = {
  played_ms: 7_200_000, observed_ms: 3_600_000, stalls: 3, waiting_ms: 4_500, hits: 3, misses: 1,
  first_audio_count: 4, first_audio_p50_ms: 100, first_audio_p95_ms: 1100, first_audio_max_ms: 1400,
  handover_p95_ms: null, chapter_change_p95_ms: null, interruptions: 0, dropped: 1,
};
const session: QualitySession = {
  id: 'session/one', book_id: 'book/one', book_title: '长篇测试书', username: '读者甲', user_id: 'reader-a',
  chapter_ordinal: 3, chapter_title: '正文的原书标题', mode: 'chapter', state: 'playing', rate: 1.5, source: 'shared',
  started_at: metadata.as_of, updated_at: metadata.as_of, played_ms: 12000, observed_ms: 10000, first_audio_ms: 900,
  stalls: 1, waiting_ms: 900, dropped: 1, reason: null, position_ms: 14000, local_buffer_ms: 3000,
  min_buffer_ms: 0, server_buffer_ms: null,
};
const incident: QualityIncident = {
  event_id: 'event/one', session_id: session.id, book_id: session.book_id, book_title: session.book_title,
  username: session.username, chapter_ordinal: 3, chapter_title: session.chapter_title, at: metadata.as_of, mode: 'chapter', source: 'live',
  kind: 'handover', confidence: 'inferred', reason: 'capacity', recovered: false, duration_ms: 2170,
  request_ms: 5170, server_ms: 5100, queue_ms: 3000, synthesis_ms: 2000, decode_ms: 70,
  local_buffer_ms: 0, offset_ms: 12000, attempt_ids: ['attempt-1'], account_id: 'account/a',
};

function mount(hash: string, load: Load) {
  window.history.replaceState(null, '', hash);
  function Route() {
    const [route, setRoute] = useState(window.location.hash);
    useEffect(() => {
      const sync = () => setRoute(window.location.hash);
      window.addEventListener('hashchange', sync);
      return () => window.removeEventListener('hashchange', sync);
    }, []);
    const [path, search] = route.split('?');
    const [, section = 'overview', id] = path!.split('/');
    return <AdminPlaybackQuality section={section as QualitySection} search={search} id={id ? decodeURIComponent(id) : undefined}
      load={load} books={[{ id: session.book_id, title: session.book_title }]} users={[{ id: session.user_id, username: session.username }]} />;
  }
  return render(<Route />);
}

function navigate(name: string) {
  const link = screen.getByRole('link', { name });
  fireEvent.click(link);
  window.location.hash = link.getAttribute('href')!;
  fireEvent(window, new Event('hashchange'));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

test('renders the overview, four trends and source breakdown, and carries inclusive UTC dates into a metric drilldown', async () => {
  const load = vi.fn<Load>().mockResolvedValue({ ...metadata, totals: stats,
    days: [{ ...stats, day: '2026-12-03' }], sources: [{ ...stats, source: 'shared' }] });
  mount('#playback-quality?from=2026-12-03&to=2026-12-04', load);
  expect(await screen.findByText('积压 2 批待分析')).toBeTruthy();
  expect(screen.getByText(/覆盖率 50%/)).toBeTruthy();
  expect(screen.getByText('3 次')).toBeTruthy();
  expect(screen.getAllByText('4.5 秒')).toHaveLength(2);
  expect(screen.getAllByText('75%')).toHaveLength(2);
  for (const name of ['收听时长', '首声延迟', '卡顿次数和等待时长', '库存命中率']) {
    const chart = screen.getByRole('region', { name });
    expect(within(chart).getByRole('rowheader', { name: '2026-12-03' })).toBeTruthy();
    expect(chart.querySelector('meter')).toBeTruthy();
  }
  expect(screen.getByRole('link', { name: '未知来源' }).getAttribute('href')).toContain('source=unknown');
  navigate('每实播小时卡顿');
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('incidents', expect.objectContaining({ from: '2026-12-03', to: '2026-12-04' }), undefined));
  expect(await screen.findByText('暂无符合筛选条件的卡顿记录。')).toBeTruthy();
});

test('applies custom session filters, resets pagination, and restores the original filtered cursor from detail', async () => {
  const load = vi.fn<Load>(async (_section, query, id) => ({ ...metadata,
    sessions: id ? undefined : [session], session: id ? session : undefined,
    events: id ? [incident] : undefined, next_cursor: query?.cursor ? null : id ? 'event cursor' : 'page / 2',
  }));
  mount('#playback-quality/sessions?from=2026-12-01&to=2026-12-04', load);
  await screen.findByRole('link', { name: '下一页' });
  navigate('下一页');
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('sessions', expect.objectContaining({ cursor: 'page / 2' }), undefined));
  expect(screen.getByText('高级筛选').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByText('高级筛选'));
  fireEvent.change(screen.getByLabelText('书籍'), { target: { value: session.book_id } });
  fireEvent.change(screen.getByLabelText('读者'), { target: { value: session.user_id } });
  fireEvent.change(screen.getByLabelText('播放模式'), { target: { value: 'chapter' } });
  fireEvent.change(screen.getByLabelText('结束原因'), { target: { value: 'completed' } });
  fireEvent.change(screen.getByLabelText('开始日期（UTC）'), { target: { value: '2026-12-02' } });
  fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
  const filters = { from: '2026-12-02', to: '2026-12-04', book_id: session.book_id, user_id: session.user_id,
    mode: 'chapter', reason: 'completed', cursor: undefined };
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('sessions', expect.objectContaining(filters), undefined));
  await screen.findByRole('link', { name: '下一页' });
  navigate('下一页');
  await screen.findByRole('link', { name: '上一页' });
  navigate(`${session.username} · ${session.book_title}`);
  expect(await screen.findByRole('heading', { name: '会话时间线' })).toBeTruthy();
  expect(screen.getByText(/· 片段交接$/)).toBeTruthy();
  expect(load).toHaveBeenLastCalledWith('sessions', { limit: 25, cursor: undefined }, session.id);
  navigate('下一页');
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('sessions', { limit: 25, cursor: 'event cursor' }, session.id));
  navigate('返回收听记录');
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('sessions', expect.objectContaining({ ...filters, cursor: 'page / 2' }), undefined));
  expect(screen.getByLabelText('结束原因')).toHaveProperty('value', 'completed');
});

test('filters incidents by evidence category and non-recovery and renders authorized record links and phase durations', async () => {
  const load = vi.fn<Load>(async (_section, query, id) => ({ ...metadata,
    incidents: id ? undefined : [incident], incident: id ? incident : undefined, next_cursor: id && !query?.cursor ? 'detail-next' : null,
  }));
  mount('#playback-quality/incidents?from=2026-12-01&to=2026-12-04', load);
  await screen.findByText(/推测 · 未恢复/);
  fireEvent.click(screen.getByText('高级筛选'));
  fireEvent.change(screen.getByLabelText('卡顿阶段'), { target: { value: 'handover' } });
  fireEvent.change(screen.getByLabelText('最短时长（ms）'), { target: { value: '1000' } });
  fireEvent.change(screen.getByLabelText('原因'), { target: { value: 'capacity' } });
  fireEvent.change(screen.getByLabelText('恢复情况'), { target: { value: 'false' } });
  fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('incidents', expect.objectContaining({
    kind: 'handover', min_ms: 1000, reason: 'capacity', recovered: false,
  }), undefined));
  await screen.findByRole('link', { name: `片段交接 · ${session.book_title}` });
  navigate(`片段交接 · ${session.book_title}`);
  await screen.findByText('关联管理记录');
  fireEvent.click(screen.getByText('关联管理记录'));
  expect(await screen.findByText('attempt-1')).toBeTruthy();
  expect(screen.getByText(/阶段起点未知/)).toBeTruthy();
  expect(screen.getByText('5,170 ms')).toBeTruthy();
  expect(screen.getByRole('link', { name: '查看音频库存' }).getAttribute('href')).toBe('#books/book%2Fone/chapters');
  expect(screen.getByRole('link', { name: '查看 TTS 用量' }).getAttribute('href')).toBe('#tts-usage/book%2Fone');
  expect(screen.getByRole('link', { name: '查看供应商详情' }).getAttribute('href')).toBe('#speech/account/account%2Fa');
  expect(screen.getByRole('link', { name: '查看会话' }).getAttribute('href')).toContain('#playback-quality/sessions/session%2Fone');
  navigate('下一页');
  await waitFor(() => expect(load).toHaveBeenLastCalledWith('incidents', { limit: 25, cursor: 'detail-next' }, incident.event_id));
});

test('links to diagnostics from the session timeline and offers an incident filter', async () => {
  const { event_id, session_id, book_id, book_title, username, chapter_ordinal, chapter_title, at, mode, source, offset_ms } = incident;
  const diagnostic: QualityIncident = {
    event_id, session_id, book_id, book_title, username, chapter_ordinal, chapter_title, at, mode, source, offset_ms,
    kind: 'prefetch_failure', duration_ms: 0, confidence: 'observed',
  };
  const load = vi.fn<Load>(async (section, _query, id) => ({ ...metadata,
    session: section === 'sessions' ? session : undefined,
    events: section === 'sessions' ? [diagnostic, { ...diagnostic, event_id: 'visibility', kind: 'background' }] : undefined,
    incident: section === 'incidents' && id ? diagnostic : undefined,
    incidents: section === 'incidents' && !id ? [diagnostic] : undefined,
  }));
  mount('#playback-quality/sessions/session%2Fone', load);
  expect(await screen.findByText(/· 进入后台$/)).toBeTruthy();
  expect(screen.getAllByRole('link', { name: '查看诊断详情' })).toHaveLength(1);
  navigate('查看诊断详情');
  expect(await screen.findByText(/客户端检测到预取失败/)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '请求阶段耗时' })).toBeNull();
  navigate('返回卡顿诊断');
  expect(await screen.findByRole('option', { name: '音频预取失败' })).toHaveProperty('value', 'prefetch_failure');
});

test('polls live only while visible, marks stale reports, and retains recent buffer snapshots', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T01:05:00Z'));
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  const load = vi.fn<Load>().mockResolvedValueOnce({ ...metadata, sessions: [session] })
    .mockResolvedValue({ ...metadata, sessions: [{ ...session, updated_at: '2026-12-04T01:05:10.000Z', local_buffer_ms: 4500 }] });
  mount('#playback-quality/live', load);
  await act(async () => {});
  expect(screen.getByText('上报延迟')).toBeTruthy();
  expect(screen.getByText(/正文的原书标题 ·/)).toBeTruthy();
  expect(screen.getByRole('link', { name: /查看保护范围/ }).getAttribute('href')).toBe('#storage/protect');
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(9999); });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(load).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('上报延迟')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /缓冲曲线 · 读者甲/ }));
  expect(within(screen.getByRole('region', { name: '近期缓冲曲线' })).getAllByRole('rowheader')).toHaveLength(2);
  hidden = true;
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(load).toHaveBeenCalledTimes(2);
  hidden = false;
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(load).toHaveBeenCalledTimes(3);
});

test('exports a normal listening session summary and omits diagnostic links when there were no incidents', async () => {
  const normal = { ...session, state: 'ended' as const, reason: 'user', stalls: 0, waiting_ms: 0, dropped: 0 };
  const load = vi.fn<Load>().mockResolvedValue({ ...metadata, session: normal, events: [{ ...incident,
    kind: 'end', duration_ms: 0, reason: 'user', event_id: 'end', recovered: undefined }] });
  const blobs: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = (value: Blob) => { blobs.push(value); return 'blob:session'; };
    static override revokeObjectURL = vi.fn();
  });
  const downloads: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { downloads.push(this.download); });
  mount('#playback-quality/sessions/session%2Fone', load);
  await screen.findByRole('heading', { name: '会话时间线' });
  expect(screen.queryByRole('link', { name: /查看卡顿详情|查看诊断详情/ })).toBeNull();
  expect(screen.getByText('主动结束')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '导出会话摘要' }));
  expect(downloads).toEqual(['listening-session.json']);
  expect(screen.getByText('已导出会话摘要。')).toBeTruthy();
  const json = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blobs[0]!);
  });
  expect(JSON.parse(json)).toMatchObject({ book_id: session.book_id, username: session.username,
    first_audio_ms: session.first_audio_ms, stalls: 0, waiting_ms: 0, reason: 'user' });
  expect(JSON.parse(json)).not.toHaveProperty('events');
});

test('marks a diagnostic as reviewed and keeps the state visible', async () => {
  const markReviewed = vi.fn().mockResolvedValue('2026-12-04T01:03:04.000Z');
  render(<QualityIncidentDetail incident={incident} markReviewed={markReviewed}
    sessionHref={(id) => `#session/${id}`} bookAvailable={() => true} />);
  expect(screen.getByText('待阅')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '标记已阅' }));
  await waitFor(() => expect(markReviewed).toHaveBeenCalledWith(incident.event_id));
  expect(await screen.findByText(/已阅 ·/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '标记已阅' })).toBeNull();
});

test('manually refreshes a mobile live snapshot and removes sessions missing from the new response', async () => {
  const media = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ ...media(query), matches: true }));
  let rows = [session];
  const load = vi.fn<Load>(async () => ({ ...metadata, sessions: rows }));
  mount('#playback-quality/live', load);
  await screen.findByRole('heading', { name: `${session.username} · ${session.book_title}` });
  rows = [];
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(await screen.findByText('暂无近期上报的播放会话。')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: `${session.username} · ${session.book_title}` })).toBeNull();
});

test('uses UTC day shortcuts and ignores a report that arrives after navigating away', async () => {
  vi.setSystemTime(new Date('2026-12-04T00:01:00Z'));
  let finishOverview: (report: QualityReport) => void = () => {};
  const overview = new Promise<QualityReport>((resolve) => { finishOverview = resolve; });
  const load = vi.fn<Load>().mockReturnValueOnce(overview).mockResolvedValue({ as_of: null, pending: 0 });
  mount('#playback-quality', load);
  expect(screen.getByRole('link', { name: '今天' }).getAttribute('href'))
    .toBe('#playback-quality?from=2026-12-04&to=2026-12-04');
  expect(screen.getByRole('link', { name: '近 30 天' }).getAttribute('href'))
    .toBe('#playback-quality?from=2026-11-05&to=2026-12-04');
  navigate('收听记录');
  expect(await screen.findByText('暂无符合筛选条件的收听记录。')).toBeTruthy();
  await act(async () => { finishOverview({ ...metadata, totals: stats }); });
  expect(screen.queryByText('积压 2 批待分析')).toBeNull();
  expect(screen.getByText('无待分析批次')).toBeTruthy();
});

test('shows loading failures and retries into a no-sample overview', async () => {
  const load = vi.fn<Load>().mockRejectedValueOnce(new Error('failed')).mockResolvedValue({ as_of: null, pending: 0 });
  mount('#playback-quality', load);
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法读取播放体验数据');
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  expect(await screen.findByText('无待分析批次')).toBeTruthy();
  expect(within(screen.getByRole('region', { name: '收听时长' })).getByText('暂无数据')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('mobile sessions load near the end, show only real chapter titles and restore the loaded position', async () => {
  const media = window.matchMedia;
  vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({ ...media(query), matches: true }));
  const rows = Array.from({ length: 26 }, (_, index) => ({
    ...session, id: `session/${index + 1}`, book_title: `长篇测试书 ${index + 1}`,
    chapter_ordinal: index + 1, chapter_title: `正文的原书标题 ${index + 1}`,
  }));
  const load = vi.fn<Load>(async (_section, query, id) => {
    if (id) return { ...metadata, session: rows.find((row) => row.id === id), events: [], next_cursor: null };
    const second = query?.cursor === 'page-2';
    return { ...metadata, sessions: second ? rows.slice(25) : rows.slice(0, 25), next_cursor: second ? null : 'page-2' };
  });
  mount('#playback-quality/sessions?from=2026-12-01&to=2026-12-04', load);
  const list = await screen.findByRole('list', { name: '收听记录列表' });
  expect(screen.queryByRole('link', { name: '下一页' })).toBeNull();
  expect(screen.queryByText(/第\s*\d+\s*项/)).toBeNull();
  const viewport = list.firstElementChild as HTMLElement;
  const inner = viewport.firstElementChild as HTMLElement;
  Object.defineProperties(viewport, {
    clientHeight: { value: Number.parseFloat(viewport.style.height) },
    scrollHeight: { get: () => Number.parseFloat(inner.style.height) },
  });
  fireEvent.scroll(viewport, { target: { scrollTop: 20 * 120 } });
  const last = await screen.findByRole('link', { name: '读者甲 · 长篇测试书 26' });
  expect(screen.getByText(/正文的原书标题 26 ·/)).toBeTruthy();
  expect(load).toHaveBeenCalledWith('sessions', expect.objectContaining({ cursor: 'page-2' }), undefined);
  const beforeDetail = load.mock.calls.length;

  fireEvent.click(last);
  window.location.hash = last.getAttribute('href')!;
  fireEvent(window, new Event('hashchange'));
  expect(await screen.findByRole('heading', { name: '会话时间线' })).toBeTruthy();
  expect(screen.getByText('正文的原书标题 26')).toBeTruthy();
  expect(screen.queryByText(/第\s*\d+\s*项/)).toBeNull();
  navigate('返回收听记录');
  expect(await screen.findByRole('link', { name: '读者甲 · 长篇测试书 26' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '读者甲 · 长篇测试书 1' })).toBeNull();
  expect(load).toHaveBeenCalledTimes(beforeDetail + 1);
});
