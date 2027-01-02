import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, RefreshCw, ScanText, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { ApiError, type AdminBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ChapterMedia } from '@/services/privateBookshelf/adminChapterMedia';
import type { Expression } from '@/services/privateBookshelf/readingPlanAdmin';
import { aiError, useAiRead } from './AdminAiState';
import { AudioProgress, audioBytes, audioJobsHref, taskReason } from './AdminAudioUi';
import { AdminBookCast } from './AdminBookCast';
import { taskOrigin } from './AdminTaskCreation';
import { AdminBookOverview } from './AdminBookOverview';
import { BookActions, BookStatus, bookHref, useBookActionMenu } from './AdminBooks';
import { ChapterPanel } from './AdminChapterRange';
import { ChapterGridNavigation, type GridNavigation } from './AdminChapterGrid';
import { useAdminMobile } from './AdminMobile';
import { AdminChapterReprocess } from './AdminChapterReprocess';
import { ChapterPlayer, RecordingDetails, RecordingScope } from './AdminChaptersAudio';
import { AdminChaptersList } from './AdminChaptersList';
import { AdminChaptersStyles } from './AdminChaptersStyles';
import { ShelfBookCover } from './ShelfBookCover';

type Props = { api: PrivateBookshelfApi; book: AdminBook; ordinal?: number; tab?: string };
const tabs = { audio: '音频', analysis: '分析', roles: '角色' };
const panels = { detail: '录音详情', delete: '删除本章音频' };
type Panel = keyof typeof panels;
type Job = Awaited<ReturnType<PrivateBookshelfApi['getChapterReprocess']>>;
const states: Record<string, string> = {
  queued: '排队中', pending: '待处理', running: '进行中', waiting: '等待中', paused: '已暂停', ready: '已完成',
  completed: '已完成', failed: '失败', partial: '部分完成', canceled: '已取消', cancelled: '已取消', awaiting_confirmation: '待确认',
};
const activeJob = (job: Job | undefined) => !!job && ['queued', 'pending', 'running', 'waiting', 'paused', 'awaiting_confirmation'].includes(job.status);
const tones: Record<string, string> = {
  soft: '轻声', loud: '响亮', whisper: '耳语', shout: '呼喊', restrained: '克制', slow: '慢速', fast: '快速',
  calm: '平和', happy: '高兴', sad: '悲伤', angry: '愤怒', fearful: '恐惧', excited: '兴奋', anxious: '焦急',
};
function tone(expression: Expression | null) {
  if (!expression) return '自然';
  return [expression.emotion, expression.delivery, expression.volume, expression.speed]
    .map((value) => value && tones[value]).filter(Boolean).join(' · ') || '自然';
}

// The overview unmounts while a chapter is open. Retain only its clicked cell
// and viewport offset, scoped to this authenticated client and book version.
const grids = new WeakMap<PrivateBookshelfApi, Map<string, GridNavigation>>();
function gridNavigation(api: PrivateBookshelfApi, book: AdminBook) {
  let books = grids.get(api);
  if (!books) grids.set(api, books = new Map());
  const key = `${book.id}/${book.content_version}`;
  let navigation = books.get(key);
  if (!navigation) books.set(key, navigation = {});
  return navigation;
}

export function AdminChapters({ api, book, ordinal, tab }: Props) {
  const mobile = useAdminMobile();
  const grid = gridNavigation(api, book);
  const gridDetail = mobile && !!ordinal && !!grid.target;
  const root = bookHref(book.id);
  const view = tab === 'analysis' || tab === 'roles' || tab === 'task' ? tab : 'audio';
  const overview = ordinal === undefined && <AdminBookOverview key={`${book.id}/${book.content_version}`} api={api} book={book} mobile={mobile} />;
  const landing = mobile && ordinal === undefined;
  const menu = useBookActionMenu();
  const loadCover = useCallback((id: string, signal: AbortSignal) => api.adminBookCover(id, signal), [api]);
  return <div className='pbs-chapters' data-managed-scroll={landing || undefined}>
    <AdminChaptersStyles />
    <header className={landing ? 'pbs-ch-book-header' : 'pbs-ch-spread'}>
      <a href={mobile && ordinal ? root : '#books'}><ChevronLeft size={18} aria-hidden />{mobile && ordinal ? '章节列表' : '书库'}</a>
      {landing ? <div className='pbs-ch-book'>
        <ShelfBookCover bookId={book.id} title={book.title} loadCover={book.has_cover ? loadCover : undefined} />
        <div className='pbs-ch-book-copy'>
          <h1 tabIndex={-1}>{book.title}</h1>
          <p>{book.author || '作者未填写'}</p>
          <div className='pbs-admin-actions'>
            {book.chapter_count != null && <small>共 {book.chapter_count.toLocaleString('zh-CN')} 章</small>}
            <BookStatus enabled={book.enabled} />
          </div>
          <Button className='pbs-admin-button' aria-haspopup='dialog' onClick={() => menu.open(book)}>
            <Ellipsis size={18} aria-hidden />更多操作
          </Button>
        </div>
      </div> : <h1 tabIndex={-1}>{book.title}</h1>}
    </header>
    <div className='pbs-ch-columns'>
      {landing && <Disclosure as='section' className='pbs-admin-panel pbs-ch-collapse' defaultOpen={!!grid.target || taskOrigin(api)?.trigger === 'overview'}>
        <h2><DisclosureButton className='pbs-ch-collapse-trigger' onClick={() => { grid.target = undefined; }}>
          任务与库存总览<ChevronDown size={18} aria-hidden /></DisclosureButton></h2>
        <DisclosurePanel unmount={false}>{({ open }) =>
          <ChapterGridNavigation.Provider value={open ? grid : null}>{overview}</ChapterGridNavigation.Provider>
        }</DisclosurePanel>
      </Disclosure>}
      <AdminChaptersList key={`${book.id}/${book.content_version}/${mobile}/${gridDetail}`} api={api} bookId={book.id}
        ordinal={ordinal} tab={view} mobile={mobile} grid={grid}>
        {(total, reset, refresh) => ordinal && <Chapter key={ordinal} api={api} book={book} ordinal={ordinal}
          root={root} tab={view} total={total} reset={reset} refreshList={refresh} />}
      </AdminChaptersList>
      {!mobile && overview}
    </div>
    {menu.selected && <BookActions book={menu.selected} category={menu.selected.category_name ?? '未分类'}
      loadCover={loadCover} close={menu.close} />}
  </div>;
}

// The range control owns the trigger and dialog. Keep that one button as the focus and click target.
function ChapterAction({ label, disabled, action, ...options }: ComponentProps<typeof AdminChapterReprocess> & {
  book: AdminBook; label: string; disabled: boolean; action: 'audio' | 'analysis';
}) {
  const Icon = action === 'analysis' ? ScanText : RefreshCw;
  const nameTrigger = useCallback((host: HTMLFieldSetElement | null) => {
    host?.querySelector(':scope > section > button')?.setAttribute('aria-label', label);
  }, [label]);
  return <fieldset ref={nameTrigger} disabled={disabled} className='pbs-ch-primary'>
    <AdminChapterReprocess {...options} action={action} />
    <span aria-hidden><Icon size={18} />{label}</span>
  </fieldset>;
}

// can_delete checks for references and active work. It does not attest to the original chapter title.
const unavailable = {
  changed: '书库与录音对应的正文信息不一致。请从书库重新打开这本书核对。',
  missing: '此处仍有录音记录，但当前没有可播片段。可能只剩旧录音，也可能是文件已不可用。',
  legacy: '这本手动录入的书缺少与正文绑定的录音清单。即使能试听，录音也可能属于同一位置的原章节。',
  incomplete: '录音核对信息不完整，无法确认要移除的全部录音。',
};
function deletionReview(book: AdminBook, ordinal: number, media?: ChapterMedia): {
  target?: string; reason?: keyof typeof unavailable;
} {
  if (!media || (!media.can_delete && !media.segments)) return {};
  if (media.book_id !== book.id || media.chapter_ordinal !== ordinal ||
      !Number.isSafeInteger(book.content_version) || media.content_version !== book.content_version) return { reason: 'changed' };
  if (!media.segments) return { reason: 'missing' };
  // A current confirmation token cannot attest to the original text of an unbound clip.
  if (!book.format && !media.manifest_id) return { reason: 'legacy' };
  if (!media.can_delete) return {};
  const clips = media.clips.filter((clip) => clip.ready && clip.audio_path);
  if (clips.length !== media.segments || !/^[a-f0-9]{64}$/.test(media.media_revision) ||
      !media.title?.trim() || !book.title?.trim()) return { reason: 'incomplete' };
  return { target: JSON.stringify([book.id, book.title, book.content_hash, media.content_version, ordinal, media.title,
    media.media_revision, media.manifest_id, media.status, clips.map(({ id, duration_ms }) => [id, duration_ms])]) };
}

function Chapter({ api, book, ordinal, tab, total, root, reset, refreshList }: Required<Props> & {
  total: number; root: string; reset: (ordinal: number) => void; refreshList: () => void;
}) {
  const href = `${root}/${ordinal}`;
  const load = useCallback((signal: AbortSignal) => api.adminChapterMedia.detail(book.id, ordinal, signal), [api, book.id, ordinal]);
  const { data: media, error, refresh, replace, loading } = useAiRead(load, '章节读取失败。');
  const loadJob = useCallback(async () => {
    const latest = await api.getChapterReprocess(book.id);
    return latest && ordinal >= latest.start && ordinal <= latest.end ? latest : null;
  }, [api, book.id, ordinal]);
  const task = useAiRead(loadJob, '暂时无法核对本章任务。', activeJob);
  const job = task.data;
  const busy = activeJob(job);
  const jobName = job?.mode === 'analysis' ? '分析章节' : job?.mode === 'audio' ? '生成音频' : '分析并更新音频';
  const status = job && (job.error === 'confirmation_required' ? '待确认' : states[job.status] ?? '状态未知');
  const [panel, setPanel] = useState<Panel>();
  const [playing, setPlaying] = useState(false);
  const [confirmedTarget, setConfirmedTarget] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const removing = useRef<AbortController | null>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const { target, reason: blockedReason } = deletionReview(book, ordinal, media);
  useEffect(() => () => removing.current?.abort(), [api, tab, target]);
  useEffect(() => {
    if (!notice && !failure) return;
    feedback.current?.focus({ preventScroll: true });
    feedback.current?.scrollIntoView?.({ block: 'center' });
  }, [notice, failure]);
  const previous = useRef<Job>(null);
  const { refresh: refreshTask } = task;
  const previousTab = useRef(tab);
  useEffect(() => {
    if (previousTab.current === tab) return;
    previousTab.current = tab;
    setPanel(undefined);
    setNotice('');
    setFailure('');
    // The router aborts outstanding reads on navigation. Keep the chapter header mounted while revalidating.
    void refresh();
    void refreshTask();
  }, [tab, refresh, refreshTask]);
  useEffect(() => {
    // The shared range dialog consumes its own Back entry on close, including after a successful submission.
    const url = window.location.href;
    const readStatus = () => {
      if (window.location.href === url && !window.history.state?.pbsChapterDialog) void refreshTask(true);
    };
    window.addEventListener('popstate', readStatus);
    return () => window.removeEventListener('popstate', readStatus);
  }, [refreshTask, tab]);
  const refreshAll = useCallback(() => {
    void refresh();
    refreshList();
  }, [refresh, refreshList]);
  useEffect(() => {
    if (job === undefined) return;
    if (activeJob(previous.current) && (!activeJob(job) || previous.current?.completed !== job?.completed)) refreshAll();
    previous.current = job;
  }, [job, refreshAll]);

  const deleteBlocked = !target || playing || busy || deleting || loading || task.loading || !!task.error;
  function open(value: Panel) {
    if (value === 'delete') setConfirmedTarget(target);
    setPanel(value);
  }
  function close() { setPanel(undefined); }

  async function remove() {
    if (!media || deleteBlocked || confirmedTarget !== target || removing.current) return;
    const controller = new AbortController();
    removing.current = controller;
    setDeleting(true);
    setNotice('');
    setFailure('');
    let sent = false;
    let changed = false;
    try {
      const latest = await load(controller.signal);
      if (controller.signal.aborted) return;
      if (deletionReview(book, ordinal, latest).target !== confirmedTarget) {
        changed = true;
        replace(latest);
        setFailure('章节或录音已变化，未提交删除。请重新核对范围。');
        return;
      }
      sent = true;
      const result = await api.adminChapterMedia.remove(book.id, ordinal, media.media_revision);
      if (result.chapter_ordinal !== ordinal || result.status !== 'reclaimed') throw new Error('unexpected chapter receipt');
      setNotice(`已删除本章音频，移除 ${result.removed_segments} 条录音引用，实际释放 ${audioBytes(result.reclaimed_bytes)}。`);
    } catch (reason) {
      if (!sent) setFailure(aiError(reason, '无法核对最新录音，未提交删除。请刷新后重试。'));
      else if (!(reason instanceof ApiError) || reason.status >= 500 || reason.status === 408) {
        setFailure('删除结果未知，请核对最新录音状态，不要重复提交。');
      } else setFailure(reason.code === 'chapter_audio_conflict' ? '本章正在播放或处理中，未删除录音。' :
        reason.status === 409 ? '录音已变化，请核对最新详情后重新确认。' : aiError(reason, '删除失败，请刷新后核对。'));
    } finally {
      removing.current = null;
      setDeleting(false);
      close();
      if (!controller.signal.aborted) {
        if (changed) refreshList();
        else refreshAll();
      }
    }
  }

  const outcome = (notice || failure) && <p ref={feedback} tabIndex={-1} role={failure ? 'alert' : 'status'}
    className={`pbs-admin-message${failure ? ' error' : ''}`}>{failure || notice}</p>;

  if (error || !media) return <section className='pbs-admin-panel'>
    {outcome}
    {error ? <p role='alert'>{error}<Button className='pbs-admin-button' onClick={() => void refresh()}>重试</Button></p> :
      <p role='status'>正在读取章节…</p>}
  </section>;
  const analyzed = media.analysis.ready;
  const available = media.clips.some((clip) => clip.ready && clip.audio_path);
  const lines = media.analysis.lines.filter((line) => line.source === 'text');
  const roleNames = new Map(media.roles.map((role) => [role.character_id, role.name]));
  const chapterCharacters = Array.from(roleNames.keys()).filter(Boolean);
  const options = { api, book, bookId: book.id, total, initialOrdinal: ordinal,
    onComplete: () => { void refreshTask(); refreshAll(); } };
  const cast = { api, book, chapterOrdinal: ordinal, chapterCharacters };
  const taskChapter = job?.chapters?.find((item) => item.ordinal === ordinal);
  const audioJob = taskChapter && 'audio_job_id' in taskChapter && typeof taskChapter.audio_job_id === 'string' && taskChapter.audio_job_id;
  const needsUpdate = media.analysis_changed || media.analysis_pending_audio;
  const analysisDone = job?.mode === 'analysis' && (job.status === 'ready' || job.status === 'completed');
  return <section className='pbs-admin-panel pbs-admin-stack pbs-ch-detail'>
    <div className='pbs-ch-spread'>
      <h2>{media.title}</h2>
      <div className='pbs-admin-actions'>
        {[-1, 1].map((step) => <Button key={step} aria-label={step === 1 ? '下一章' : '上一章'}
          disabled={ordinal + step < 1 || ordinal + step > total} onClick={() => {
            reset(ordinal + step);
            window.location.hash = `${root}/${ordinal + step}/${tab}`;
          }}>{step === 1 ? <ChevronRight size={20} aria-hidden /> : <ChevronLeft size={20} aria-hidden />}</Button>)}
      </div>
    </div>
    {tab !== 'task' && <nav className='pbs-ch-tabs' aria-label='章节内容' data-tab={tab}>
      {Object.entries(tabs).map(([key, label]) => <a key={key} href={`${href}/${key}`}
        aria-current={tab === key ? 'page' : undefined}>{label}</a>)}
    </nav>}
    <div key={tab} className='pbs-admin-stack pbs-ch-content'>
      {outcome}
      {tab === 'audio' && <>
        {failure && !loading && target && <RecordingScope media={media} manual={!book.format} />}
        {blockedReason && <div className='pbs-admin-message error pbs-admin-actions' role='alert' style={{ alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 230px' }}>
            <p>无法核实当前章节的录音归属，已停用删除。{unavailable[blockedReason]}</p>
            {media.deletion_references !== undefined && <p>该位置共有 {media.deletion_references} 条录音引用。</p>}
            {blockedReason !== 'changed' && <small>可查看受保护录音和回收候选。若仍无法辨认，请保留录音。</small>}
          </div>
          {blockedReason === 'changed' ? <a className='pbs-admin-button' href='#books'>返回书库核对</a>
            : <a className='pbs-admin-button' href='#storage'>查看存储空间</a>}
        </div>}
        {available ? <ChapterPlayer key={media.media_revision} api={api} media={media} showText={!blockedReason}
          active={playing} setActive={setPlaying} suspended={!!panel} /> : !blockedReason &&
          <p>{!analyzed ? '请先分析本章，确定人物和对白。' : media.status === 'reclaimed' ? '本章录音已回收，分析仍保留。' :
            '本章还没有录音，已有分析可用于生成。'}</p>}
        {available && media.status !== 'complete' && <p className='pbs-admin-caption'>仅播放已保存的片段，跳过缺失部分。</p>}
        {available && analyzed && needsUpdate &&
          <fieldset disabled={busy} className='pbs-ch-hint pbs-ch-spread'>录音尚未应用最新分析。
            <AdminChapterReprocess {...options} action='update' />
          </fieldset>}
        {analyzed ? <ChapterAction {...options} action='audio' label={available ? '重新生成音频' : '生成音频'} disabled={busy} /> :
          <a className='pbs-admin-button primary' href={`${href}/analysis`}><RefreshCw size={18} />查看分析</a>}
        {available && <Button className='pbs-ch-link' onClick={() => open('detail')}>录音详情<ChevronRight size={18} /></Button>}
        {(available || media.can_delete) && <Button className='pbs-ch-link danger' disabled={deleteBlocked}
          onClick={() => open('delete')}><Trash2 size={17} />删除本章音频</Button>}
        {!blockedReason && (playing ? <small>暂停后可删除本章音频</small> : available && !media.can_delete && <small>本章录音暂时受保护，无法删除。</small>)}
      </>}
      {tab === 'analysis' && <>
        <ChapterAction {...options} action='analysis' analyzed={analyzed} label={analyzed ? '重新分析本章' : '分析本章'} disabled={false} />
        {!analyzed ? <p>本章尚未分析。</p> : <>
          {analysisDone && <div className='pbs-ch-summary' role='status'>
            <strong>分析已完成</strong>
            {!available ? '可以生成本章音频了。' : needsUpdate ? '原录音仍可播放，可在音频页更新。' : '原录音仍可播放。'}
          </div>}
          {lines.length ? <div className='pbs-ch-lines'>
            {lines.map((line) => <article key={line.position}>
              <strong>{line.character_id ? roleNames.get(line.character_id) ?? '未识别角色' : '旁白'}</strong>
              <small>{tone(line.expression)}</small>
              <p>{line.text}</p>
            </article>)}
          </div> : <p>本章没有可展示的台词。</p>}
          <a className='pbs-ch-link' href={`${href}/corrections`}>断句与纠音<ChevronRight size={18} /></a>
        </>}
      </>}
      {tab === 'task' && <section className='pbs-admin-stack' aria-label='任务详情'>
        <h3>任务详情</h3>
        {!job ? <p>{task.loading ? '正在读取任务…' : '本章已无可查看的任务。'}</p> : <>
          <strong>{jobName} · {status}</strong>
          <AudioProgress label='章已处理' completed={job.completed} total={job.end - job.start + 1} />
          {taskChapter?.changes?.added !== undefined && <p>新增对白 {taskChapter.changes.added} 段，调整归属 {taskChapter.changes.reassigned ?? 0} 段。</p>}
          {taskChapter?.changes?.reuse !== undefined && <p>复用 {taskChapter.changes.reuse} 段，需录制 {(taskChapter.changes.replace ?? 0) + (taskChapter.changes.missing ?? 0)} 段。</p>}
          {(job.error || job.status === 'failed') && <p role='alert'>{job.error === 'confirmation_required' ? '用量或范围已变化，请重新预览并确认。' : taskReason(job.error || 'unknown', job.mode !== 'analysis')}</p>}
        </>}
        <div className='pbs-admin-actions'>
          <a className='pbs-admin-button' href={`${href}/analysis`}>返回章节</a>
          {audioJob && <a className='pbs-admin-button' href={audioJobsHref(book.id, audioJob)}>查看音频任务</a>}
          <a className='pbs-admin-button' href='#tasks'>查看全部任务</a>
        </div>
      </section>}
      {tab === 'roles' && (!analyzed ? <>
        <p>尚未分析本章，暂时没有角色信息。</p>
        <a className='pbs-admin-button primary' href={`${href}/analysis`}>查看分析</a>
      </> : chapterCharacters.length ? <AdminBookCast {...cast} /> : <>
        <p>本章没有已识别的说话角色。</p>
        <a className='pbs-ch-link' href={`#books/${encodeURIComponent(book.id)}/cast/${ordinal}`}>全书人物与配音</a>
      </>)}
      {task.error && <p role='alert'>{task.error}<Button className='pbs-admin-button' onClick={() => void task.refresh()}>重试</Button></p>}
      {job && tab !== 'task' && <a className='pbs-ch-task' href={`${href}/task`}>
        <span title={jobName}>{jobName}</span><span data-warning={job.status === 'failed'}>{status}</span>
        <ChevronRight size={18} aria-hidden />
      </a>}
    </div>
    {panel && <ChapterPanel variant='operation' manageBack busy={deleting} title={panels[panel]} close={close}>
        <small className='pbs-ch-context'>《{book.title}》 · {blockedReason ? `当前目录「${media.title}」，录音原章名无法核实` : media.title}</small>
        {panel === 'detail' && <>
          <RecordingDetails api={api} media={media} />
          <Button onClick={close}>完成</Button>
        </>}
        {panel === 'delete' && <>
          {target && <RecordingScope media={media} manual={!book.format} />}
          {confirmedTarget !== target && <p role='alert'>录音已变化，请核对最新详情后重新确认。</p>}
          <Button className='pbs-admin-button pbs-ch-confirm' disabled={deleteBlocked || confirmedTarget !== target}
            onClick={() => void remove()}>{deleting ? '正在删除…' : '确认删除音频'}</Button>
          <Button data-autofocus disabled={deleting} onClick={close}>取消</Button>
        </>}
    </ChapterPanel>}
  </section>;
}
