import { Button, Checkbox, Field, Input, Label } from '@headlessui/react';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { LuCheck } from 'react-icons/lu';
import type { AdminBook, AudioChapterVersion, PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AudioStorageCandidate, AudioWatermarks } from '@/services/privateBookshelf/audioStorageAdmin';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AudioFeedback, audioBytes, audioChapterKey, chapterHref, TaskRows, useTaskMobile } from './AdminAudioUi';
import { AdminEmpty, AdminStatus, AdminTitle, useAdminPage } from './AdminUi';
import { RecordFacts, RecordLink, RecordPage } from './AdminRecordUi';

type Storage = Awaited<ReturnType<PrivateBookshelfApi['adminAudioStorage']>>;
type CleanupResult = Awaited<ReturnType<PrivateBookshelfApi['adminAudioCleanup']>>;
type Candidate = AudioStorageCandidate;
type Protected = Storage['protected'][number];
type StorageSection = 'overview' | 'protect' | 'reclaim' | 'policy';
type StorageRow = AudioChapterVersion & {
  reason?: Candidate['reason'] | Protected['reason']; bytes?: number; reclaimable_bytes?: number;
  manifest_id?: string; recording_id?: string;
};
type Selection = { ids: Set<string>; set: (id: string, checked: boolean) => void; disabled: boolean; limit: number };

function storageRowKey(chapter: StorageRow) {
  return chapter.recording_id ?? JSON.stringify([audioChapterKey(chapter), chapter.manifest_id]);
}

const PAGE_BATCH = 32;
const listPositions = new WeakMap<PrivateBookshelfApi, Map<string, { top: number; count: number }>>();
const titles = { overview: '存储空间', protect: '章节保护', reclaim: '回收预览', policy: '空间水位' };
const reasons = {
  cold_book: '冷书 · 当前无活跃听者',
  completed_chapter: '已离开当前收听窗口',
  inventory: '当前收听和补货所需库存',
  staging: '重录或换声暂存中',
  rollback: '历史正文保护期内',
  pinned: '当前保留期内',
  read_lease: '读取中 · 读取租约',
  write_reservation: '写入中 · 写入预留',
  active_window: '活跃听书会话的播放窗口',
  playback_incomplete: '仍有活跃听者尚未听完或离开该章',
} satisfies Record<NonNullable<StorageRow['reason']>, string>;

function currentSection(): StorageSection {
  const [route, section] = window.location.hash.split('/');
  if (route !== '#storage') return 'overview';
  return section === 'protect' || section === 'reclaim' || section === 'policy' ? section : 'overview';
}

function subscribe(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

function StorageChapterList({ api, rows, books, label, selection }: {
  api: PrivateBookshelfApi; rows: StorageRow[]; books: AdminBook[]; label: string; selection?: Selection;
}) {
  const mobile = useTaskMobile();
  const [position] = useState(() => {
    let positions = listPositions.get(api);
    if (!positions) listPositions.set(api, positions = new Map());
    let saved = positions.get(label);
    if (!saved) positions.set(label, saved = { top: 0, count: PAGE_BATCH });
    return saved;
  });
  const [count, setCount] = useState(position.count);
  const { pageRows, pagination } = useAdminPage(rows, label);
  const bookNames = new Map(books.map(({ id, title }) => [id, title]));
  const more = useCallback(() => setCount((current) => {
    const next = Math.min(rows.length, current + PAGE_BATCH);
    position.count = next;
    return next;
  }), [rows.length, position]);

  function render(chapter: StorageRow) {
    const book = bookNames.get(chapter.book_id);
    const title = chapter.chapter_title?.trim() || '章节标题不可用';
    const name = `${book ?? '书籍已不可用'} · ${title}`;
    const summary = [chapter.reason && reasons[chapter.reason], chapter.bytes != null && audioBytes(chapter.bytes)].filter(Boolean).join(' · ');
    const id = chapter.recording_id;
    const checked = !!id && !!selection?.ids.has(id);
    return <article role='listitem' aria-label={name} className='flex items-center gap-3'>
      {selection && id && <Checkbox aria-label={`选择回收 ${name}`} checked={checked}
        disabled={selection.disabled || (!checked && selection.ids.size >= selection.limit)}
        onChange={(next) => selection.set(id, next)}
        className='flex h-8 w-8 shrink-0 items-center justify-center rounded border border-[var(--admin-control)] data-[checked]:bg-[var(--admin-primary)] data-[checked]:text-white data-[disabled]:opacity-50'>
        {checked && <LuCheck aria-hidden='true' />}
      </Checkbox>}
      <div className='min-w-0 flex-1'>
        {book ? <RecordLink href={chapterHref(chapter.book_id, chapter.chapter_ordinal)} title={name} label={title} summary={summary} />
          : <div style={{ padding: '12px 0', borderBottom: '1px solid var(--admin-line)' }}>
            <strong>{name}</strong><p className='pbs-admin-caption'>{summary}</p>
          </div>}
      </div>
    </article>;
  }

  return <div role='list' aria-label={label}>
    {mobile && rows.length > 6 ? <TaskRows items={rows.slice(0, count)} keyOf={storageRowKey} more={more} position={position} estimate={110} render={render} />
      : <>{(mobile ? rows : pageRows).map((chapter) => <div key={storageRowKey(chapter)}>{render(chapter)}</div>)}{!mobile && pagination}</>}
  </div>;
}

function percent(value: number) {
  return String(Number((value * 100).toPrecision(15)));
}

function StorageOverview({ data, disabled }: { data: Storage; disabled: boolean }) {
  const { usage } = data;
  const known = usage.storage_available && usage.capacity_bytes > 0;
  return <>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <div className='pbs-admin-actions' style={{ justifyContent: 'space-between' }}>
        <h2>已用 {audioBytes(usage.used_bytes)}</h2><small>{known ? `容量 ${audioBytes(usage.capacity_bytes)}` : '存储容量未知'}</small>
      </div>
      {known && <meter aria-label='已用共享音频容量' min={0} max={usage.capacity_bytes}
        value={Math.min(usage.used_bytes, usage.capacity_bytes)} low={usage.low_watermark_bytes}
        high={usage.high_watermark_bytes} optimum={0} style={{ width: '100%' }} />}
      <RecordFacts items={[
        ['共享音频', audioBytes(usage.used_bytes)], ['写入预留', audioBytes(usage.reserved_bytes)],
        ['自动回收预计释放', audioBytes(data.reclaimable_bytes)],
      ]} />
      {disabled ? <button className='pbs-admin-button primary' disabled style={{ width: '100%' }}>预览回收</button>
        : <a className='pbs-admin-button primary' href='#storage/reclaim' style={{ width: '100%' }}>预览回收</a>}
    </section>
    <section className='pbs-admin-panel'>
      <RecordLink href='#storage/protect' title='章节保护' summary={`${data.protected.length} 条章节音频受保护`} />
      <RecordLink href='#storage/policy' title='空间水位' summary={`达到 ${percent(data.policy?.high_watermark ?? (known ? usage.high_watermark_bytes / usage.capacity_bytes : 0.85))}% 触发回收`} />
    </section>
    <details className='pbs-admin-panel'>
      <summary>近 30 天分角色音频取用</summary>
      <RecordFacts items={[
        ['共享命中', `${usage.playback_30_days.shared_requests.toLocaleString('zh-CN')} 次`],
        ['实时响应', `${usage.playback_30_days.live_requests.toLocaleString('zh-CN')} 次`],
      ]} />
      <a href='#tasks?view=active'>查看音频库存</a>
    </details>
  </>;
}

function StoragePolicy({ data, disabled, save }: { data: Storage; disabled: boolean; save: (policy: AudioWatermarks) => void }) {
  const { usage } = data;
  const policy = data.policy ?? { high_watermark: usage.capacity_bytes ? usage.high_watermark_bytes / usage.capacity_bytes : 0.85,
    low_watermark: usage.capacity_bytes ? usage.low_watermark_bytes / usage.capacity_bytes : 0.7 };
  const [high, setHigh] = useState(() => percent(policy.high_watermark));
  const [low, setLow] = useState(() => percent(policy.low_watermark));
  const valid = high !== '' && low !== '' && 0 <= Number(low) && Number(low) < Number(high) && Number(high) <= 100;
  const known = usage.storage_available && usage.capacity_bytes > 0;
  const projected = usage.used_bytes + usage.reserved_bytes;
  const overHigh = known && projected > 0 && projected >= usage.high_watermark_bytes;
  return <section className='pbs-admin-panel pbs-admin-stack'>
    {known && <div><AdminStatus active={!overHigh} warning={overHigh}>{overHigh ? '已达高水位' : '低于高水位'}</AdminStatus></div>}
    <RecordFacts items={[
      ['当前高水位', `${percent(policy.high_watermark)}%${known ? ` · ${audioBytes(usage.high_watermark_bytes)}` : ''}`],
      ['当前低水位', `${percent(policy.low_watermark)}%${known ? ` · ${audioBytes(usage.low_watermark_bytes)}` : ''}`],
      ['占用与写入预留', audioBytes(projected)],
      ['宿主剩余空间', usage.host_free_bytes === null ? '未知' : audioBytes(usage.host_free_bytes)],
      ['宿主最低保留', audioBytes(usage.minimum_free_bytes)], ['当前回收目标', audioBytes(data.target_bytes)],
    ]} />
    <p>达到高水位后，自动回收尝试释放空间至低水位。活跃播放和服务端保护持续生效。</p>
    <form className='pbs-admin-stack' onSubmit={(event) => {
      event.preventDefault();
      if (valid && !disabled) save({ high_watermark: Number(high) / 100, low_watermark: Number(low) / 100 });
    }}>
      <Field className='pbs-admin-stack'>
        <Label>触发回收水位（%）</Label>
        <Input className='pbs-admin-input' type='number' min={0} max={100} step='any' required disabled={disabled}
          value={high} onChange={(event) => setHigh(event.currentTarget.value)} />
      </Field>
      <Field className='pbs-admin-stack'>
        <Label>回收目标水位（%）</Label>
        <Input className='pbs-admin-input' type='number' min={0} max={100} step='any' required disabled={disabled}
          value={low} onChange={(event) => setLow(event.currentTarget.value)} />
      </Field>
      {!valid && <small>请填写 0% ≤ 低水位 &lt; 高水位 ≤ 100%。</small>}
      <Button type='submit' className='pbs-admin-button primary' disabled={disabled || !valid}>保存水位</Button>
    </form>
  </section>;
}

function StorageContent({ api, books, section }: { api: PrivateBookshelfApi; books: AdminBook[]; section: StorageSection }) {
  const load = useCallback(() => api.adminAudioStorage({ selection: section === 'reclaim' }), [api, section]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取共享音频存储。');
  const mutation = useAiMutation();
  const [result, setResult] = useState<CleanupResult>();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const disabled = loading || mutation.busy || !!error;
  const selectionLimit = data?.selection_limit ?? 100;
  const selection: Selection | undefined = section === 'reclaim' && data ? {
    ids: selected, limit: selectionLimit, disabled,
    set: (id, checked) => setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    }),
  } : undefined;
  const savePolicy = (policy: AudioWatermarks) => void mutation.run(async () => {
    await api.adminSaveAudioWatermarks(policy);
    await refresh();
  }, '空间水位已保存。');
  const chapterSizes = new Map(data?.usage.chapters.map((chapter) => [audioChapterKey(chapter), chapter.bytes]));
  const canReclaim = !!data && (data.candidates.length > 0 || data.usage.orphan_bytes > 0);

  return <RecordPage>
    <AdminTitle title={titles[section]} actions={<>
      {section !== 'overview' && <a className='pbs-admin-button' href='#storage'>返回存储空间</a>}
      <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy} onClick={() => void refresh()}>刷新</button>
    </>} />
    {(loading || mutation.error || error) && <AudioFeedback loading={loading} error={mutation.error || error} />}
    {mutation.busy && <p role='status'>正在执行回收…</p>}
    {data && section === 'overview' && <StorageOverview data={data} disabled={disabled} />}
    {data && section === 'protect' && <section className='pbs-admin-panel pbs-admin-stack'>
      {data.protected.length ? <StorageChapterList api={api} label='受保护的章节' books={books}
        rows={data.protected.map((chapter) => ({ ...chapter, bytes: chapterSizes.get(audioChapterKey(chapter)) }))} />
        : <AdminEmpty>当前没有受保护的章节音频。</AdminEmpty>}
      <small>当前播放、回退、补货、暂存和传输保护由服务端决定。</small>
    </section>}
    {data && section === 'policy' && <StoragePolicy data={data} disabled={disabled} save={savePolicy} />}
    {section === 'reclaim' && <>
      {result && <section className='pbs-admin-panel pbs-admin-stack' aria-label='回收结果'>
        <h2>回收结果</h2>
        <p role='status'>实际释放 {audioBytes(result.reclaimed_bytes)} · 已回收 {result.reclaimed.length} 章录音 · 距当次目标还差 {audioBytes(result.remaining_target_bytes)}</p>
        {!!result.reclaimed.length && <details><summary>查看已回收章节</summary>
          <StorageChapterList api={api} label='已回收章节' rows={result.reclaimed} books={books} />
        </details>}
      </section>}
      {data && <section className='pbs-admin-panel pbs-admin-stack'>
        <p>回收冷书及已离开的章节音频，回听时按需补齐。正文和分析保留。</p>
        {data.candidates.length ? <StorageChapterList api={api} label='回收候选章节' rows={data.candidates} books={books} selection={selection} />
          : !data.usage.orphan_bytes && <AdminEmpty>当前没有回收候选。</AdminEmpty>}
        {data.usage.orphan_bytes > 0 && <p>无引用文件预计可释放 {audioBytes(data.usage.orphan_bytes)}。</p>}
        <div className='pbs-admin-message'>候选 {data.candidates.length} 章录音 · 已选择 {selected.size} 章 · 预计释放 {audioBytes(data.reclaimable_bytes)}</div>
        <small>已排除 {data.protected.length} 条受保护的章节音频。执行时服务端会重新核对活跃播放、引用、预览有效期和回收事实。</small>
        <button type='button' className='pbs-admin-button danger' style={{ width: '100%',
          background: 'var(--admin-red)', color: 'var(--admin-paper)', borderColor: 'var(--admin-red)' }} disabled={disabled || !canReclaim}
          onClick={() => void mutation.run(async () => {
            const preview = selected.size ? await api.adminPreviewAudioCleanup([...selected]) : undefined;
            setResult(await api.adminAudioCleanup(preview?.preview_id));
            setSelected(new Set());
            await refresh();
          }, '')}>确认回收{selected.size ? `已选择的 ${selected.size} 章` : '预览中的候选'}</button>
      </section>}
    </>}
  </RecordPage>;
}

export function AdminAudioStorage({ api, books }: { api: PrivateBookshelfApi; books: AdminBook[] }) {
  const section = useSyncExternalStore(subscribe, currentSection, () => 'overview' as StorageSection);
  return <StorageContent key={section} api={api} books={books} section={section} />;
}
