import { useAdminMobile } from './AdminMobile';
import type { ActiveTaskSummary } from '@/services/privateBookshelf/adminTasks';
import { AdminMobileRows } from './AdminMobileRows';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { VariableSizeList, type ListChildComponentProps } from 'react-window';
import { aiReason, AiTime } from './AdminAiState';
import { taskStyles } from './AdminTaskStyles';

type AudioVersion = { content_version: number; cast_revision_id: string };
type BookAudioVersion = AudioVersion & { book_id: string };
type AudioChapter = BookAudioVersion & { chapter_ordinal: number };

export const audioFailureLabels: Readonly<Record<string, string>> = {
  invalid_input: '无法朗读所选内容，请检查章节和读音。',
  invalid_request: '合成服务未接受本次请求，请检查服务设置。',
  voice_unavailable: '当前配音音色不可用。',
  model_unavailable: '当前合成模型不可用，请检查供应商配置。',
  dispatch_limit: '已达到生成次数上限，请检查合成服务。',
  capacity: '等待合成服务释放可用容量。',
  unavailable: '合成供应商暂时无法连接。',
  storage_full: '音频存储空间不足。',
  storage_disabled: '暂未开启录音保存。',
  storage_incomplete: '部分录音缺失。',
  content_changed: '正文已更新，请核对当前章节。',
  analysis_changed: '人物分析已更新，请核对当前配音。',
  cast_changed: '角色配音已变化，任务会读取当前配音后继续。',
  cast_superseded: '任务已由当前配音接续，已完成的录音会保留。',
  cast_not_published: '请先设置本书的角色配音。',
  analysis_not_published: '书籍暂时没有可用于配音的人物分析。',
  chapter_analysis_pending: '等待所需章节完成分析。',
  chapter_cast_pending: '等待章节配音。',
  book_not_found: '书籍已下架或不可用。',
  chapter_not_found: '所选章节已不可用。',
  voice_pin_mismatch: '生成过程中角色音色发生变化，任务会按当前音色重新排队。',
  voice_replacement_limit: '该片段已有换声结果，请查看当前配音和录音。',
  voice_replacement_in_progress: '这段录音已纳入正在处理的换声范围，任务会排队。',
  voice_replacement_expired: '暂存音频已过期，重试会重新准备该章的替换片段。',
  regeneration_overlap: '其他任务正在处理同一章，完成后会自动继续。',
  regeneration_unverified_range: '无法核对现有片段与正文的对应关系，原录音仍可播放。',
  regeneration_ranges_changed: '章节片段在重录期间发生变化，原录音仍可播放。',
  no_candidate: '暂无可保存录音的音色。',
  voice_not_found: '绑定的音色已不可用。',
  attempt_interrupted: '上次生成中断。',
  admin_required: '发起任务的管理员账号已不可用。',
  invalid_output: '供应商返回了无效音频。',
  invalid_selection: '所选范围超出当前目录，请刷新章节。',
  inventory_obsolete: '收听库存需求已变化，任务会按当前收听需求继续。',
  invalid_audio_job_action: '任务状态已变化，请核对最新操作。',
  pronunciation_unsupported: '当前音色不支持所选读音。',
  speech_too_long: '朗读片段过长，请检查断句。',
  diff_stale: '待更新的片段已变化，请重新核对。',
  plan_changed: '章节分析或配音已变化，请重新核对。',
  render_failed: '音频生成失败，请检查合成服务。',
};

export function taskReason(code?: string | null, audio = false) {
  if (!code) return '';
  if (code === 'revision_conflict' && !audio) return '候选与人工修订冲突，请核对后决定是否采用。';
  if (code === 'capacity' && !audio) return '等待分析服务释放可用容量。';
  if (code === 'layout_mismatch') return '章节结构已变化，请重新核对。';
  if (code === 'unsplittable') return '无法拆分朗读片段，请检查章节内容。';
  if (audio && Object.hasOwn(audioFailureLabels, code)) return audioFailureLabels[code]!;
  if (['configuration_changed', 'config_changed'].includes(code)) return '服务设置已变化，请重新核对。';
  if (['account_disabled', 'model_disabled', 'model_unavailable'].includes(code)) return '分析服务暂不可用，请检查服务设置。';
  if (code === 'invalid_output') return '无法使用本次分析结果，请检查分析服务。';
  if (['usage_unknown', 'unknown_usage', 'uncertain', 'delivery_unknown'].includes(code)) return '未能确认请求结果。';
  if (['book_not_authorized', 'model_not_authorized', 'external_transfer_denied', 'book_ai_disabled'].includes(code)) return '分析未获授权，请核对书籍和模型设置。';
  return aiReason(code, '任务暂时无法继续，请核对任务详情和服务设置。');
}

export function TaskRetryTime({ value, paused }: { value?: string | null; paused?: boolean }) {
  const retryAt = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(retryAt)) return null;
  const label = paused ? '恢复后最早可重试' : retryAt <= Date.now() ? '已到重试时间' : '预计重试';
  return <small>{label} <AiTime value={value} /></small>;
}

export function tasksHref({ view = 'active', book, blocked_by, category, status, page }: {
  view?: 'active' | 'history'; book?: string; blocked_by?: string; category?: string; status?: string; page?: number;
} = {}) {
  const query = [`view=${view}`];
  if (book) query.push(`book=${encodeURIComponent(book)}`);
  if (view === 'active' && blocked_by) query.push(`blocked_by=${encodeURIComponent(blocked_by).replaceAll('%3A', ':').replaceAll('%2C', ',')}`);
  if (view === 'history') {
    if (category) query.push(`category=${encodeURIComponent(category)}`);
    if (status) query.push(`status=${encodeURIComponent(status)}`);
    if (page && page > 1) query.push(`page=${page}`);
  }
  return `#tasks?${query.join('&')}`;
}

export const taskKinds = {
  replenishment: '自动补货', targeted: '补齐章节音频', regeneration: '角色重录', plan_diff: '章节音频更新',
  chapter_reprocess: '章节重新处理', analysis: '章节分析', reading_analysis: '朗读分析',
} satisfies Record<ActiveTaskSummary['kind'], string>;

export function taskHref(page: 'analysis' | 'fill' | 'detail', id: string) {
  return `#tasks/${page}/${encodeURIComponent(id)}`;
}

export function bookHref(bookId: string) {
  return `#books/${encodeURIComponent(bookId)}/chapters`;
}

export function audioJobsHref(bookId: string, jobId: string) {
  return `#audio-jobs/${encodeURIComponent(bookId)}/${encodeURIComponent(jobId)}`;
}

export function aiJobHref(jobId: string) {
  return `#jobs/${encodeURIComponent(jobId)}`;
}

export function chapterHref(bookId: string, ordinal: number, tab: 'audio' | 'analysis' = 'audio') {
  return `#books/${encodeURIComponent(bookId)}/chapters/${ordinal}/${tab}`;
}

export function castHref(bookId: string, from?: 'tasks' | 'stock') {
  return `#books/${encodeURIComponent(bookId)}/cast${from ? `/${from}` : ''}`;
}

export function audioChapterKey(chapter: AudioChapter) {
  return JSON.stringify([chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal]);
}

export function AudioBookRef({ version, title }: { version: BookAudioVersion & { chapter_ordinal?: number }; title?: string }) {
  return title ? <a href={chapterHref(version.book_id, version.chapter_ordinal ?? 1)}>{title}</a> : <>书籍已不可用</>;
}

export function AudioFeedback({ loading, error, notice }: { loading?: boolean; error?: string; notice?: string }) {
  if (!loading && !error && !notice) return null;
  return <div className='pbs-admin-feedback'>
    {loading && <p role='status'>正在读取…</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
  </div>;
}

export function TaskPage({ children }: { children: ReactNode }) {
  return <div className='pbs-task-page pbs-admin-stack'><style>{taskStyles}</style>{children}</div>;
}

export function TaskDestination({ href, icon, name, children }: { href: string; icon: ReactNode; name: string; children?: ReactNode }) {
  return <a className='pbs-admin-panel pbs-task-link' href={href}>
    {icon}<span><strong>{name}</strong>{children && <small>{children}</small>}</span><ChevronRight aria-hidden size={16} />
  </a>;
}

export function AudioProgress({ completed, total, label = '章', compact }: {
  completed: number; total: number; label?: string; compact?: boolean;
}) {
  if (!(total > 0 && completed > 0)) return null;
  const value = Math.min(completed, total);
  const percent = value === total ? 100 : Math.min(99, Math.round(value * 100 / total));
  return <div aria-live='polite' className='pbs-task-progress'>
    {!compact && <small>{value.toLocaleString('zh-CN')} / {total.toLocaleString('zh-CN')} {label}</small>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
      <progress aria-label={label === '章' ? '任务进度' : label} value={value} max={total}
        style={{ flex: 1, minWidth: 0, height: 7, accentColor: 'var(--admin-green)' }} />
      <span style={{ minWidth: '3.5em', textAlign: 'right', whiteSpace: 'nowrap' }}>{percent ? `${percent}%` : '<1%'}</span>
    </div>
  </div>;
}

export function TaskLink({ href, name, title, status, warning, active, summary, children }: {
  href: string; name: string; title: string; status: string; warning: boolean; active: boolean; summary: ReactNode; children?: ReactNode;
}) {
  return <a href={href} aria-label={[name, title, status].filter(Boolean).join(' · ')} className='pbs-task-row'
    style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto', gap: 8, textDecoration: 'none', width: '100%' }}>
    <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
      <div className='pbs-task-summary' style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
        <strong className='truncate' title={name}>{name}</strong>
        <small style={{ whiteSpace: 'nowrap', color: warning ? 'var(--admin-red)' : active ? 'var(--admin-green)' : undefined }}>{status}</small>
      </div>
      <small className='line-clamp-2'>{title && <span>{title}</span>}{title && summary && ' · '}{summary}</small>
      {children}
    </div>
    <ChevronRight aria-hidden size={16} />
  </a>;
}

export { useAdminMobile as useTaskMobile } from './AdminMobile';

type Rows<T> = { items: T[]; render: (item: T) => ReactNode; keyOf: (item: T) => string; more?: () => void;
  estimate?: number; position?: { top: number }; fit?: boolean; paginated?: boolean };
type MeasuredRows<T> = Rows<T> & { measure: (index: number, height: number) => void };

function TaskRow<T>({ data, index, style }: ListChildComponentProps<MeasuredRows<T>>) {
  const row = useRef<HTMLDivElement>(null);
  const { measure } = data;
  useEffect(() => {
    const node = row.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure(index, node.offsetHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, [index, measure]);
  return <div style={style}>
    <div ref={row} className='pbs-task-item' style={{ borderBottom: '1px solid var(--admin-line)', padding: '10px 2px' }}>
      {data.render(data.items[index]!)}
    </div>
  </div>;
}

// Allow long failure messages and expanded confirmations to wrap without nested row scrollbars.
export function TaskRows<T>(props: Rows<T>) {
  const mobile = useAdminMobile();
  if (mobile) return <AdminMobileRows position={props.position} items={props.items} keyOf={props.keyOf} more={props.more} estimate={props.estimate ?? 150}
    render={item => <div className='pbs-task-item' style={{ borderBottom: '1px solid var(--admin-line)', padding: '10px 2px' }}>{props.render(item)}</div>} />;
  return <DesktopTaskRows {...props} />;
}

function DesktopTaskRows<T>(props: Rows<T>) {
  const { items, keyOf, more, estimate = 150, position } = props;
  const list = useRef<VariableSizeList>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<number, number>());
  const [capacity, setCapacity] = useState(560);
  const [height, setHeight] = useState(estimate * items.length);
  useEffect(() => {
    const node = viewport.current;
    if (!props.fit || !node) return;
    const resizeViewport = () => {
      const main = node.closest('.pbs-admin-main');
      const top = node.getBoundingClientRect().top + (main?.scrollTop ?? 0);
      const bottom = main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
      setCapacity(Math.max(220, Math.floor(window.innerHeight - top - bottom - (props.paginated ? 76 : 24))));
    };
    resizeViewport();
    window.addEventListener('resize', resizeViewport);
    return () => window.removeEventListener('resize', resizeViewport);
  }, [props.fit, props.paginated]);
  const [last, setLast] = useState(-1);
  const measure = useCallback((index: number, value: number) => {
    if (!value || heights.current.get(index) === value) return;
    heights.current.set(index, value);
    list.current?.resetAfterIndex(index);
    if (items.length < 8) setHeight(items.reduce((sum, _, i) => sum + (heights.current.get(i) ?? estimate), 0));
  }, [items.length, estimate]);
  useEffect(() => {
    if (last >= 0 && last >= items.length - 7) more?.();
  }, [last, items.length, more]);
  return <VariableSizeList ref={list} outerRef={viewport} height={items.length < 8 ? Math.min(capacity, height) : capacity} width='100%'
    itemCount={items.length} estimatedItemSize={estimate} itemSize={(index) => heights.current.get(index) ?? estimate}
    itemData={{ ...props, measure }} itemKey={(index) => keyOf(items[index]!)} overscanCount={3}
    initialScrollOffset={position?.top} onScroll={({ scrollOffset }) => { if (position) position.top = scrollOffset; }}
    onItemsRendered={({ visibleStopIndex }) => setLast(visibleStopIndex)}>
    {TaskRow<T>}
  </VariableSizeList>;
}

export function audioBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[unit]}`;
}
