import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type BookCastAdmin, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import {
  readingPlanAdmin,
  readingPlanBase,
  type ReadingPlanPage,
  type ReadingPlanAnnotation,
  type ReadingPlanDiff,
  type ReadingPlanPart,
  type ReadingPlanPronunciation,
  type ReadingPlanPauseAnnotation,
} from '@/services/privateBookshelf/readingPlanAdmin';
import { aiError, useAiRead } from './AdminAiState';
import { audioJobsHref, chapterHref } from './AdminAudioUi';
import { AdminChapterRange, useAdminChapterTitles } from './AdminChapterRange';
import { ReadingPlanAnnotationEditor, ReadingPlanDiffReview } from './AdminReadingPlanReview';
import { useAdminMobile } from './AdminMobile';
import { AdminMobileRows } from './AdminMobileRows';
import { useEditorPages } from './useEditorPages';
import { AdminEmpty } from './AdminUi';

type Props = {
  api: PrivateBookshelfApi;
  bookId: string;
  chapterOrdinal?: number;
  chapterTitle?: string;
  cast?: BookCastAdmin;
};

type Editor = { part: ReadingPlanPart; pronunciation?: ReadingPlanPronunciation; pause?: NonNullable<ReadingPlanPart['pauses']>[number]; joinAt?: number };
type OpenEditor = Editor & { base: ReadingPlanPage; originals: ReadingPlanPart[] };
class PlanChanged extends Error {}
const changed = '断句或标音已变化，请刷新后核对原文。';

function planVersion(page: ReadingPlanPage) {
  return JSON.stringify([page.chapter_ordinal, readingPlanBase(page), page.draft_id, page.generation,
    page.plan_revision_id, page.review_digest, page.total]);
}

function sameRange(part: ReadingPlanPart, current: ReadingPlanPart | undefined) {
  return current && current.position === part.position && current.source === part.source && current.start === part.start &&
    current.end === part.end && current.text === part.text && current.character_id === part.character_id;
}

const origins: Readonly<Record<string, string>> = {
  ai: '分析建议', dictionary: '内置词典', fixed: '按上下文匹配', manual: '本处标音', occurrence: '本处标音',
  confirmed: '全书同词', book: '全书同词',
};

// Only contiguous text from the same speaker can contain a word split by the clip length limit.
function canJoin(part: ReadingPlanPart, next: ReadingPlanPart) {
  return part.source === next.source && part.character_id === next.character_id && part.end === next.start &&
    /\p{Unified_Ideograph}$/u.test(part.text) && /^\p{Unified_Ideograph}/u.test(next.text);
}

export function AdminReadingPlan({ chapterOrdinal = 1, ...props }: Props) {
  return <ChapterCorrections key={`${props.bookId}:${chapterOrdinal}`} {...props} chapterOrdinal={chapterOrdinal} />;
}

function ChapterCorrections({ api, bookId, chapterOrdinal: ordinal, chapterTitle, cast }:
  Props & { chapterOrdinal: number }) {
  const client = useMemo(() => readingPlanAdmin(api, bookId), [api, bookId]);
  const [offset, setOffset] = useState(0);
  const [range, setRange] = useState({ start: ordinal, end: ordinal });
  const mobile = useAdminMobile();
  const [editing, setEditing] = useState<OpenEditor>();
  const [blocked, setBlocked] = useState(false);
  const [preview, setPreview] = useState<{ diff: ReadingPlanDiff; requestId: string }>();
  const [audioJob, setAudioJob] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const operating = useRef(false);
  const preflight = useRef<AbortController | null>(null);
  useEffect(() => () => preflight.current?.abort(), [client]);
  const start = mobile ? 0 : offset;
  const load = useCallback((signal: AbortSignal) => client.chapter(ordinal, start, signal), [client, ordinal, start]);
  const { data, error: loadError, loading, refresh } = useAiRead(load, '暂时无法读取断句和标音，请重试。');
  const page = data?.chapter_ordinal === ordinal && data.offset === start ? data : undefined;
  const nextBatch = useCallback(async (last: ReadingPlanPage, signal: AbortSignal) => {
    const offset = last.offset + last.limit;
    const next = await client.chapter(ordinal, offset, signal);
    if (planVersion(next) !== planVersion(last) || next.offset !== offset || next.limit !== last.limit ||
      next.parts.length !== Math.min(next.limit, next.total - offset) ||
      next.parts.some((part, index) => part.position !== offset + index)) throw new Error(changed);
    return next;
  }, [client, ordinal]);
  const batches = useEditorPages(page, mobile && !loading && !loadError,
    last => last.offset + last.limit < last.total, nextBatch, '续读失败或断句已变化，请重试或刷新核对。');
  const parts = useMemo(() => mobile ? batches.pages.flatMap(batch => batch.parts) : page?.parts ?? [],
    [mobile, batches.pages, page]);
  const directory = useAdminChapterTitles(api, bookId, chapterTitle ? [] : [ordinal]);
  const title = chapterTitle || directory.titles.get(ordinal);
  const disabled = busy || loading || !!loadError || !page || blocked || !!batches.error;
  const needsCast = !cast && parts.some(part => part.character_id);
  const loadCast = useCallback(async (signal: AbortSignal) => needsCast ? api.adminBookCast(bookId, signal) : null,
    [api, bookId, needsCast]);
  const speakers = useAiRead(loadCast, '暂时无法读取人物名称。');
  const names = new Map((cast ?? speakers.data)?.characters.map(({ id, name }) => [id, name]));

  function open(editor: Editor, originals: ReadingPlanPart[] = [editor.part]) {
    if (!page || disabled) return;
    setError('');
    setEditing({ ...editor, base: page, originals });
  }

  function close() {
    setError('');
    setEditing(undefined);
    setPreview(undefined);
  }

  async function run(work: () => Promise<void>, fallback: string) {
    if (operating.current || disabled) return false;
    operating.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      return true;
    } catch (failure) {
      if (editing && !(failure instanceof ApiError && failure.code === 'invalid_annotation' && failure.status !== 409)) {
        setBlocked(true);
        setError(failure instanceof PlanChanged || (failure instanceof ApiError && failure.status === 409) ? changed : fallback);
      } else if (failure instanceof ApiError && (failure.status === 409 || failure.code === 'confirmation_required')) {
        close();
        setError(failure.code === 'regeneration_overlap' ? '已有录音任务在处理这些章节，请等待任务结束后重新预览。' :
          failure.code === 'chapter_analysis_pending' ? '请先在分析页完成章节分析，再重新预览。' :
            '章节或读音规则已变化，请核对最新内容后重新操作。');
        await refresh();
      } else if (failure instanceof ApiError && failure.code === 'invalid_annotation') {
        setError('请核对每个字的读音和同音替换。全书规则需要选择完整词，部分读音暂不支持。');
      } else {
        setError(aiError(failure, fallback));
      }
      return false;
    } finally {
      operating.current = false;
      setBusy(false);
    }
  }

  function save(operation: ReadingPlanAnnotation | ReadingPlanPauseAnnotation |
    Array<ReadingPlanAnnotation | ReadingPlanPauseAnnotation>) {
    return run(async () => {
      const operations = Array.isArray(operation) ? operation : [operation];
      if (!editing) throw new PlanChanged();
      const { base, originals } = editing;
      // A joined word may straddle two GETs. Recheck both original anchors, never the synthetic joined row.
      const controller = new AbortController();
      preflight.current = controller;
      const offsets = new Set(originals.map(part => Math.floor(part.position / base.limit) * base.limit));
      for (const offset of offsets) {
        const latest = await client.chapter(ordinal, offset, controller.signal);
        controller.signal.throwIfAborted();
        if (latest.offset !== offset || latest.limit !== base.limit || planVersion(latest) !== planVersion(base) ||
          originals.some(part => part.position >= offset && part.position < offset + base.limit &&
            !sameRange(part, latest.parts[part.position - offset]))) throw new PlanChanged();
      }
      preflight.current = null;
      const result = await client.annotations(base, operations);
      close();
      const change = operations.some(item => item.op === 'remove') ? '已恢复默认' : '已保存调整';
      setNotice(`${change}，影响 ${result.affected_chapters.length} 章。预览并应用后生效。`);
      await refresh();
    }, '读取或保存结果未确认，请关闭后刷新核对标音。');
  }

  function apply() {
    return run(async () => {
      const result = await client.apply(preview!.diff.diff_id, preview!.requestId);
      close();
      setAudioJob(result.job_id ?? undefined);
      setNotice(result.job_id ? '已提交差量录音任务。' : '已应用断句与纠音。');
      await refresh();
    }, '应用结果未确认，请先核对任务状态。再次确认将沿用同一请求。');
  }

  function move(to: number) {
    setError('');
    setOffset(to);
  }

  function renderPart(part: ReadingPlanPart, index: number) {
    const next = parts[index + 1];
    const speaker = part.source === 'heading' ? '章标题' : part.character_id ? names.get(part.character_id) ?? '对白' : '旁白';
    const Row = mobile ? 'div' : 'li';
    return <Row key={part.position} role='listitem' aria-posinset={part.position + 1} aria-setsize={page?.total} className='pbs-admin-inset pbs-admin-stack' style={{ gap: 6 }}>
      <div className='pbs-admin-toolbar'>
        <strong className='mr-auto'>{speaker}</strong>
        <Button className='pbs-admin-button' disabled={disabled} onClick={() => open({ part })}>新增标音</Button>
        {next && canJoin(part, next) && <Button className='pbs-admin-button' disabled={disabled} onClick={() =>
          open({ part: { ...part, end: next.end, text: part.text + next.text }, joinAt: part.end }, [part, next])}>合读跨段词</Button>}
      </div>
      <p className='whitespace-pre-wrap break-words'>{part.text}</p>
      {part.pause_after_ms && <div className='pbs-admin-actions'>
        <Button className='pbs-admin-button' disabled={disabled} onClick={() =>
          open({ part, pause: part.pauses?.find(rule => rule.end === part.end) })}>词后停顿 · {part.pause_after_ms === 200 ? '短停顿' : '长停顿'}</Button>
        <small>已写入朗读计划，播放时保留基准倍速</small>
      </div>}
      {part.pronunciations.map((mark) => <div key={`${mark.start}:${mark.end}`} className='pbs-admin-actions'>
        <Button className='pbs-admin-button' disabled={disabled} onClick={() => open({ part, pronunciation: mark })}>{mark.original} · {mark.pinyin.join(' ')}</Button>
        <small>{origins[mark.origin] ?? '读音规则'}{mark.replacement && ` · 同音替换为「${mark.replacement}」`}</small>
      </div>)}
      {part.unresolved_count > 0 && <small>有 {part.unresolved_count} 处读音待复核</small>}
    </Row>;
  }

  return <section className='pbs-admin-panel pbs-admin-stack' aria-label='断句与纠音' aria-busy={loading || busy}>
    <div className='pbs-admin-toolbar'>
      <h2>断句与纠音</h2>
      <a href={chapterHref(bookId, ordinal, 'analysis')}>返回分析</a>
      <Button className='pbs-admin-button' disabled={busy || loading} onClick={() => {
        setError('');
        setBlocked(false);
        void refresh();
        void directory.refresh();
        if (needsCast) void speakers.refresh();
      }}>刷新</Button>
    </div>
    {title && <h3>{title}</h3>}
    {loading && <p role='status'>正在读取断句和标音…</p>}
    {directory.error && <p role='alert'>{directory.error}</p>}
    {needsCast && speakers.error && <p role='alert'>{speakers.error}</p>}
    {(loadError || (!editing && !preview && error)) && <p role='alert' className='pbs-admin-message error'>{loadError || error}</p>}
    {blocked && !editing && <p role='alert'>请刷新后核对最新断句与标音。</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
    {audioJob && <a href={audioJobsHref(bookId, audioJob)}>查看录音任务</a>}
    {page && <>
      <p className='pbs-admin-caption'>每段按实际断句显示。为连续的字标音可让词内不断开，原文保持不变。</p>
      {page.analysis_pending_audio && <p className='pbs-admin-message'>分析已更新，录音尚未更新。</p>}
      {page.chapter_count > 1 && <Disclosure as='div' className='pbs-admin-stack'>
        <DisclosureButton className='pbs-admin-button' disabled={disabled}>
          应用范围 · {range.start === ordinal && range.end === ordinal ? '本章' : `已选 ${range.end - range.start + 1} 章`}
        </DisclosureButton>
        <DisclosurePanel>
          <AdminChapterRange api={api} bookId={bookId} initialOrdinal={ordinal} total={page.chapter_count}
            value={range} onChange={setRange} disabled={disabled} />
        </DisclosurePanel>
      </Disclosure>}
      <div className='pbs-admin-actions'>
        <Button className='pbs-admin-button primary' disabled={disabled || !page.total || range.end > page.chapter_count}
          onClick={() => void run(async () => {
            const diff = await client.diff(page, { ...range, purpose: 'migrate' });
            setPreview({ diff, requestId: crypto.randomUUID() });
          }, '暂时无法预览差量，请重试。')}>预览差量</Button>
        <small>预览不产生合成费用，只更新选中章节。</small>
      </div>
      {parts.length > 0 && (mobile ? <div role='list' aria-label='本章断句'>
        <AdminMobileRows items={parts} keyOf={part => part.position} estimate={230} render={renderPart}
          more={editing || preview || busy || blocked ? undefined : batches.more} />
      </div> : <ol className='pbs-admin-stack' aria-label='本章断句'>{parts.map(renderPart)}</ol>)}
      {!page.total && !loading && <AdminEmpty>暂无可调整的片段。</AdminEmpty>}
      {batches.loading && <p role='status'>正在读取更多片段…</p>}
      {batches.error && <div className='pbs-admin-actions'>
        <p role='alert'>{batches.error}</p>
        <Button className='pbs-admin-button' onClick={() => void batches.retry()}>重试读取片段</Button>
      </div>}
      {!mobile && (page.offset > 0 || page.offset + page.limit < page.total) && <div className='pbs-admin-actions' role='group' aria-label='断句分页'>
        <Button className='pbs-admin-button' disabled={disabled || !offset}
          onClick={() => move(Math.max(0, offset - page.limit))}>上一页片段</Button>
        <span>共 {page.total} 段</span>
        <Button className='pbs-admin-button' disabled={disabled || offset + page.limit >= page.total}
          onClick={() => move(offset + page.limit)}>下一页片段</Button>
      </div>}
    </>}
    {editing && <ReadingPlanAnnotationEditor {...editing} chapter={ordinal} busy={busy} blocked={blocked || !!batches.error}
      error={error || batches.error} close={close} save={save} />}
    {preview && <ReadingPlanDiffReview api={api} bookId={bookId} ordinal={ordinal} title={title} diff={preview.diff}
      busy={busy} error={error} close={close} apply={apply} />}
  </section>;
}
