import { Button, Checkbox, Field, Input, Label } from '@headlessui/react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LuCheck } from 'react-icons/lu';
import { ApiError, type AdminBook, type AudioChapterVersion, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AudioSelectionPreview, AudioStorageCandidate, AudioWatermarks } from '@/services/privateBookshelf/audioStorageAdmin';
import { aiError, useAiMutation, useAiRead } from './AdminAiState';
import { AudioFeedback, audioBytes, audioChapterKey, chapterHref, TaskRows, useTaskMobile } from './AdminAudioUi';
import { AdminEmpty, AdminStatus, AdminTitle, ConfirmAction, useAdminPage } from './AdminUi';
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

function recordingLabel(chapter: StorageRow, book?: AdminBook) {
  const historical = book?.content_version != null && book.content_version !== chapter.content_version;
  const title = historical ? '原正文录音（章名不可用）' : chapter.chapter_title?.trim() || '章节标题不可用';
  // For manually edited books the server may resolve the same position to a new title.
  const current = !historical && book?.format === null && chapter.chapter_title?.trim();
  return { title, name: `${book?.title ?? '书籍已不可用'} · ${current ? '当前目录「' + title + '」' : title}`,
    link: !!book && !historical && !!chapter.chapter_title?.trim() };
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
  const byId = new Map(books.map(book => [book.id, book]));
  const more = useCallback(() => setCount((current) => {
    const next = Math.min(rows.length, current + PAGE_BATCH);
    position.count = next;
    return next;
  }), [rows.length, position]);

  function render(chapter: StorageRow) {
    const { title, name, link } = recordingLabel(chapter, byId.get(chapter.book_id));
    const summary = [chapter.reason && reasons[chapter.reason], chapter.bytes != null && audioBytes(chapter.bytes)].filter(Boolean).join(' · ');
    const id = chapter.recording_id;
    const checked = !!id && !!selection?.ids.has(id);
    return <article role='listitem' aria-label={name} className='flex items-center gap-3'>
      {selection && id && <Checkbox aria-label={`选择回收 ${name}`} checked={checked}
        disabled={selection.disabled || (!checked && selection.ids.size >= selection.limit)}
        onChange={(next) => selection.set(id, next)}
        className='flex h-11 w-11 shrink-0 items-center justify-center rounded border border-[var(--admin-control)] data-[checked]:bg-[var(--admin-primary)] data-[checked]:text-white data-[disabled]:opacity-50'>
        {checked && <LuCheck aria-hidden='true' />}
      </Checkbox>}
      <div className='min-w-0 flex-1'>
        {link ? <RecordLink href={chapterHref(chapter.book_id, chapter.chapter_ordinal)} title={name} label={title} summary={summary} />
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

type Cleanup = (intent: 'policy' | AudioSelectionPreview) => Promise<boolean>;
type Outcome = { result: CleanupResult; estimate?: number } | { error: string };
const consequence = '保留正文、分析和仍被引用的文件。回收后无法直接撤销，再次收听可能需要重新合成并消耗用量。';
const previewId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

// The parent keys this control by the selection. Even A → B → A must obtain a fresh preview.
function SelectionPreview({ api, ids, disabled, execute, busy }: {
  api: PrivateBookshelfApi; ids: Set<string>; disabled: boolean; execute: Cleanup; busy: boolean;
}) {
  const [preview, setPreview] = useState<AudioSelectionPreview>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const expired = '预览已过期，请重新预览并核对。';
  useEffect(() => {
    if (!ids.size) return;
    let stale = false;
    let expiry: number | undefined;
    const timer = window.setTimeout(async () => {
      try {
        const next = await api.adminPreviewAudioCleanup([...ids]);
        if (stale) return;
        if (!previewId.test(next?.preview_id) || !Number.isSafeInteger(next.expires_at) ||
            !Number.isSafeInteger(next.reclaimable_bytes) || next.reclaimable_bytes < 0) {
          setError('预览无效，请重新预览。');
          return;
        }
        const remaining = next.expires_at - Date.now();
        if (remaining <= 0) return setError(expired);
        setPreview(next);
        expiry = window.setTimeout(() => setError(expired), remaining);
      } catch (reason) {
        if (!stale) setError(`预览失败。${reason instanceof ApiError && reason.status === 409
          ? '录音或保护状态已变化，请刷新库存后核对。' : aiError(reason, '请检查连接后重新预览。')}`);
      }
    }, 150);
    return () => { stale = true; window.clearTimeout(timer); window.clearTimeout(expiry); };
  }, [api, ids, attempt]);
  return <>
    {error ? <div className='pbs-admin-actions'>
      <p className='pbs-admin-message error' role='alert'>{error}</p>
      <Button className='pbs-admin-button' disabled={disabled} onClick={() => { setError(''); setPreview(undefined); retry(n => n + 1); }}>重新预览</Button>
    </div> : <p className='pbs-admin-message' role='status'>已选择 {ids.size} 章录音 · {!ids.size ? '请勾选录音' : preview
      ? `预计释放 ${audioBytes(preview.reclaimable_bytes)}，预览有效至 ${new Date(preview.expires_at).toLocaleTimeString('zh-CN')}`
      : '正在更新预估…'}</p>}
    <p>{consequence}</p>
    <Button className='pbs-admin-button danger' disabled={disabled || !ids.size || !preview || !!error} onClick={() => {
      if (!ids.size || !preview || error || disabled) return;
      if (preview.expires_at <= Date.now()) return setError(expired);
      void execute(preview);
    }}>{busy ? '正在执行回收…' : `确认回收所选 ${ids.size} 章录音`}</Button>
  </>;
}

function ReclaimControls({ api, data, books, disabled, execute, busy }: {
  api: PrivateBookshelfApi; data: Storage; books: AdminBook[]; disabled: boolean; execute: Cleanup; busy: boolean;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [policy, setPolicy] = useState(false);
  const limit = data.selection_limit;
  const candidates: Candidate[] = data.candidates;
  const ids = new Set(candidates.map(row => row.recording_id));
  const valid = Number.isSafeInteger(limit) && limit > 0 && ids.size === candidates.length && [...ids].every(Boolean);
  const byId = new Map(books.map(book => [book.id, book]));
  const chosen = candidates.filter(row => selected.has(row.recording_id));
  const selection: Selection = {
    ids: selected, limit, disabled: disabled || !valid,
    set: (id, checked) => setSelected(current => {
      if (!ids.has(id) || (checked && current.size >= limit)) return current;
      const next = new Set(current);
      if (checked) next.add(id); else next.delete(id);
      return next;
    }),
  };
  return <>
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='指定回收'>
      <h2>指定回收</h2>
      <p>只回收勾选的录音。已排除 {data.protected.length} 条受保护的录音。列表中的文件大小不代表可释放空间。</p>
      {candidates.length ? <>
        <div className='pbs-admin-actions'>
          <Button className='pbs-admin-button' disabled={selection.disabled || candidates.length > limit || selected.size === ids.size} onClick={() => setSelected(ids)}>全选</Button>
          <Button className='pbs-admin-button' disabled={disabled || !selected.size} onClick={() => setSelected(new Set())}>清空选择</Button>
          <span>已选 {selected.size} / {candidates.length}</span>
        </div>
        {candidates.length > limit && <small>候选过多，请手动选择，每次最多 {limit} 章录音。</small>}
        <StorageChapterList api={api} label='回收候选章节' rows={candidates} books={books} selection={selection} />
      </> : <AdminEmpty>当前没有回收候选。</AdminEmpty>}
      {!!chosen.length && <details open={chosen.length <= 3}>
        <summary>核对所选录音（{chosen.length}）</summary>
        <ul>{chosen.map(row => <li key={row.recording_id}>{recordingLabel(row, byId.get(row.book_id)).name} · {audioBytes(row.bytes)}</li>)}</ul>
        {chosen.some(row => byId.get(row.book_id)?.format === null) && <small>手动替换过正文时，当前目录的章名可能与录音时不同。</small>}
      </details>}
      {valid && selected.size <= limit && chosen.length === selected.size
        ? <SelectionPreview key={JSON.stringify([...selected])} api={api} ids={selected} disabled={disabled} execute={execute} busy={busy && !policy} />
        : <p role='alert'>无法核实选择范围或数量上限，请刷新库存。</p>}
    </section>
    <section className='pbs-admin-panel pbs-admin-stack' aria-label='策略回收'>
      <h2>策略回收</h2>
      <p>按空间水位和保护策略回收冷书及已离开收听窗口的录音，并清理无引用文件。不使用上方勾选。</p>
      <small>当前空间目标 {audioBytes(data.target_bytes)} · 无引用文件 {audioBytes(data.usage.orphan_bytes)}</small>
      <ConfirmAction key={selected.size} label='按策略回收' confirm={busy && policy ? '正在按策略回收…' : '确认按策略回收'}
        disabled={disabled || (!candidates.length && !data.usage.orphan_bytes)} onConfirm={() => { setPolicy(true); return execute('policy'); }}>
        按执行时的策略和库存重新计算，可能回收未勾选的录音，也可能无需回收。{consequence}
      </ConfirmAction>
    </section>
  </>;
}

function CleanupOutcome({ outcome, api, books, disabled, close }: {
  outcome: Outcome; api: PrivateBookshelfApi; books: AdminBook[]; disabled: boolean; close: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView?.({ block: 'start' });
  }, []);
  return <section ref={panel} tabIndex={-1} className='pbs-admin-panel pbs-admin-stack' aria-label='回收结果'>
    <h2>回收结果</h2>
    {'error' in outcome ? <p className='pbs-admin-message error' role='alert'>{outcome.error}</p> : <>
      <p role='status'>实际释放 {audioBytes(outcome.result.reclaimed_bytes)} · 已回收 {outcome.result.reclaimed.length} 章录音 · 距当次目标还差 {audioBytes(outcome.result.remaining_target_bytes)}</p>
      {outcome.estimate !== undefined && outcome.estimate !== outcome.result.reclaimed_bytes &&
        <p>与预估的 {audioBytes(outcome.estimate)} 有差异，以上为实际释放量。</p>}
      {!!outcome.result.reclaimed.length && <details open={outcome.result.reclaimed.length <= 6}><summary>查看已回收章节</summary>
        <StorageChapterList api={api} label='已回收章节' rows={outcome.result.reclaimed} books={books} />
      </details>}
    </>}
    <Button className='pbs-admin-button' disabled={disabled} onClick={close}>查看最新库存</Button>
  </section>;
}

function StorageContent({ api, books, section }: { api: PrivateBookshelfApi; books: AdminBook[]; section: StorageSection }) {
  const load = useCallback(async (signal: AbortSignal) => ({ api, report: await api.adminAudioStorage({ selection: section === 'reclaim', signal }) }), [api, section]);
  const { data: loaded, error, loading, refresh } = useAiRead(load, '暂时无法读取共享音频存储。');
  const data = loaded?.api === api ? loaded.report : undefined;
  const mutation = useAiMutation();
  const [receipt, setReceipt] = useState<{ api: PrivateBookshelfApi; outcome: Outcome }>();
  const [revision, resetSelection] = useState(0);
  const disabled = loading || mutation.busy || !!error;
  const execute: Cleanup = intent => mutation.run(async () => {
    try {
      const result = intent === 'policy' ? await api.adminAudioCleanup() : await api.adminAudioCleanup(intent.preview_id);
      if (!Array.isArray(result.reclaimed) || !Number.isSafeInteger(result.reclaimed_bytes) ||
          !Number.isSafeInteger(result.remaining_target_bytes)) throw new Error('unexpected cleanup receipt');
      setReceipt({ api, outcome: { result, estimate: intent === 'policy' ? undefined : intent.reclaimable_bytes } });
    } catch (reason) {
      const error = !(reason instanceof ApiError) || reason.status >= 500 || reason.status === 408
        ? '回收结果未知，请核对最新库存，不要重复提交。'
        : reason.status === 409 ? '预览已失效，录音或保护状态已变化。请重新选择并预览。' : aiError(reason, '回收失败，请核对最新库存。');
      setReceipt({ api, outcome: { error } });
    }
    await refresh();
  }, '');
  const savePolicy = (policy: AudioWatermarks) => void mutation.run(async () => {
    await api.adminSaveAudioWatermarks(policy);
    await refresh();
  }, '空间水位已保存。');
  const chapterSizes = new Map(data?.usage.chapters.map((chapter) => [audioChapterKey(chapter), chapter.bytes]));
  const outcome = receipt?.api === api ? receipt.outcome : undefined;

  return <RecordPage>
    <AdminTitle title={titles[section]} actions={<>
      {section !== 'overview' && <a className='pbs-admin-button' href='#storage'>返回存储空间</a>}
      <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy} onClick={() => { resetSelection(n => n + 1); void refresh(); }}>刷新</button>
    </>} />
    {(loading || mutation.error || error) && <AudioFeedback loading={loading} error={mutation.error || error} />}
    {mutation.busy && !outcome && <p role='status' className={section === 'policy' ? undefined : 'sr-only'}>{section === 'policy' ? '正在保存水位…' : '正在执行回收…'}</p>}
    {data && section === 'overview' && <StorageOverview data={data} disabled={disabled} />}
    {data && section === 'protect' && <section className='pbs-admin-panel pbs-admin-stack'>
      {data.protected.length ? <StorageChapterList api={api} label='受保护的章节' books={books}
        rows={data.protected.map((chapter) => ({ ...chapter, bytes: chapterSizes.get(audioChapterKey(chapter)) }))} />
        : <AdminEmpty>当前没有受保护的章节音频。</AdminEmpty>}
      <small>当前播放、回退、补货、暂存和传输保护由服务端决定。</small>
    </section>}
    {data && section === 'policy' && <StoragePolicy data={data} disabled={disabled} save={savePolicy} />}
    {section === 'reclaim' && (outcome
      ? <CleanupOutcome outcome={outcome} api={api} books={books} disabled={disabled} close={() => setReceipt(undefined)} />
      : data && <ReclaimControls key={revision} api={api} data={data} books={books} disabled={disabled} busy={mutation.busy} execute={execute} />)}
  </RecordPage>;
}

export function AdminAudioStorage({ api, books }: { api: PrivateBookshelfApi; books: AdminBook[] }) {
  const section = useSyncExternalStore(subscribe, currentSection, () => 'overview' as StorageSection);
  return <StorageContent key={section} api={api} books={books} section={section} />;
}
