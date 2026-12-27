import { Button, Field, Input, Label, Select, Textarea } from '@headlessui/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type {
  ReadingPlanAnnotation,
  ReadingPlanDiff,
  ReadingPlanPart,
  ReadingPlanPronunciation,
  ReadingPlanPauseAnnotation,
} from '@/services/privateBookshelf/readingPlanAdmin';
import { ChapterPanel, useAdminChapterTitles } from './AdminChapterRange';
import { useAdminMobile } from './AdminMobile';
import { ConfirmAction, useAdminPage } from './AdminUi';

type DialogProps = { busy: boolean; error: string; close: () => void };
type Excerpt = Pick<ReadingPlanPronunciation, 'start' | 'end' | 'original'>;
type PauseExcerpt = NonNullable<ReadingPlanPart['pauses']>[number];
const han = /^\p{Unified_Ideograph}+$/u;

function selectedText(input: HTMLTextAreaElement, part: ReadingPlanPart): Excerpt {
  // Textareas collapse CRLF. The server anchors against raw UTF-16, separately for headings and body text.
  let { selectionStart, selectionEnd } = input;
  for (const newline of part.text.matchAll(/\r\n/gu)) {
    if (newline.index < selectionStart) selectionStart++;
    if (newline.index < selectionEnd) selectionEnd++;
  }
  return { start: part.start + selectionStart, end: part.start + selectionEnd,
    original: part.text.slice(selectionStart, selectionEnd) };
}

export function ReadingPlanAnnotationEditor({ part, pronunciation, pause, chapter, joinAt, busy, blocked = false, error, close, save }: DialogProps & {
  blocked?: boolean;
  part: ReadingPlanPart;
  pronunciation?: ReadingPlanPronunciation;
  pause?: PauseExcerpt;
  chapter: number;
  joinAt?: number;
  save: (operation: ReadingPlanAnnotation | ReadingPlanPauseAnnotation | Array<ReadingPlanAnnotation | ReadingPlanPauseAnnotation>) => Promise<boolean>;
}) {
  const excerpt = useRef<HTMLTextAreaElement>(null);
  const [range, setRange] = useState<Excerpt | undefined>(pronunciation ?? pause);
  const [pinyin, setPinyin] = useState(pronunciation?.pinyin.join(' ') ?? '');
  const [replacement, setReplacement] = useState(pronunciation?.replacement ?? '');
  const initialPause = pause?.pause_after_ms ? String(pause.pause_after_ms) :
    part.pause_after_ms ? String(part.pause_after_ms) : 'natural';
  const [pauseValue, setPauseValue] = useState(initialPause);
  const [selectionError, setSelectionError] = useState('');
  const bookRule = pronunciation?.origin === 'confirmed' || pronunciation?.origin === 'book';
  const localRule = pronunciation?.origin === 'manual' || pronunciation?.origin === 'occurrence';
  const [scope, setScope] = useState<ReadingPlanAnnotation['scope']>(bookRule ? 'book' : 'occurrence');
  const [wholeWord, setWholeWord] = useState(false);
  const syllables = pinyin.trim().toLowerCase().replaceAll('ü', 'v').split(/\s+/u).filter(Boolean);
  const count = range ? [...range.original].length : 0;
  const validScope = scope === 'occurrence' || (wholeWord && count >= 2);
  const canRemove = scope === 'book' ? bookRule : localRule;
  const validPinyin = count > 0 && syllables.length === count && syllables.every((item) => /^[a-z]+[1-5]$/u.test(item));
  const substitute = replacement.trim() || null;
  const validReplacement = !substitute || (han.test(substitute) && [...substitute].length === count);
  const pauseOnly = !pronunciation && !pinyin.trim() && pauseValue !== 'natural';

  function selectExcerpt() {
    if (!excerpt.current) return;
    const selected = selectedText(excerpt.current, part);
    setRange(undefined);
    setWholeWord(false);
    setPinyin('');
    setReplacement('');
    setPauseValue('natural');
    if (!han.test(selected.original)) return setSelectionError('请选择连续的完整汉字。');
    if (joinAt !== undefined && (selected.start >= joinAt || selected.end <= joinAt)) {
      return setSelectionError('请选择包含断点两侧汉字的完整词。');
    }
    setRange(selected);
    setSelectionError('');
  }

  async function submit(op: ReadingPlanAnnotation['op']) {
    if (!range || busy || blocked) return false;
    if ((!pronunciation && !pinyin.trim()) || (pause && !validPinyin)) {
      if (pauseValue === 'natural') return pause ? removePause() : false;
      return save({ op: 'set', scope: 'pause', apply_to: pause?.apply_to ?? 'occurrence', chapter_ordinal: chapter, source: part.source,
        start: range.start, end: range.end, original: range.original, pause_after_ms: Number(pauseValue) as 0 | 200 | 600 });
    }
    if (!validScope || (op === 'set' ? !validPinyin || !validReplacement : !canRemove)) return false;
    const operations: Array<ReadingPlanAnnotation | ReadingPlanPauseAnnotation> = [{ op, scope, chapter_ordinal: chapter, source: part.source,
      start: range.start, end: range.end, original: range.original,
      pinyin: op === 'set' ? syllables : pronunciation!.pinyin,
      replacement: op === 'set' ? substitute : pronunciation!.replacement }];
    if (pauseValue !== 'natural') operations.push({ op: 'set', scope: 'pause', apply_to: scope,
      chapter_ordinal: chapter, source: part.source, start: range.start, end: range.end, original: range.original,
      pause_after_ms: Number(pauseValue) as 0 | 200 | 600 });
    return save(operations);
  }

  async function removePause() {
    if (!range || busy || blocked) return false;
    return save({ op: 'remove', scope: 'pause', apply_to: pause?.apply_to ?? 'occurrence', chapter_ordinal: chapter,
      source: part.source, start: range.start, end: range.end, original: range.original });
  }

  const boundary = joinAt === undefined ? undefined : joinAt - part.start;
  return <ChapterPanel manageBack variant='operation' busy={busy} title={boundary === undefined ? '调整读音' : '合读跨段词'} close={() => { if (!busy) close(); }}>
    {!pronunciation && <>
      {boundary !== undefined && <p>选中断点两侧的完整词并标音，让词内不断开。当前断点在「{[...part.text.slice(0, boundary)].slice(-5).join('')}」与「{[...part.text.slice(boundary)].slice(0, 5).join('')}」之间。</p>}
      <Field className='pbs-admin-field'>
        <Label>片段原文</Label>
        <Textarea ref={excerpt} rows={4} readOnly value={part.text} disabled={busy} />
      </Field>
      <Button className='pbs-admin-button' disabled={busy} onClick={selectExcerpt}>使用所选原文</Button>
      {selectionError && <p role='alert'>{selectionError}</p>}
    </>}
    {range && <p className='pbs-admin-inset whitespace-pre-wrap'>{part.text.slice(0, range.start - part.start)}<mark>{range.original}</mark>{part.text.slice(range.end - part.start)}</p>}
    <Field className='pbs-admin-field'>
      <Label>拼音（每字一项，以空格分隔，声调 1–5）</Label>
      <Input value={pinyin} disabled={busy || !range} onChange={(event) => setPinyin(event.target.value)} placeholder='yin2 hang2' />
      {pinyin && !validPinyin && <small>请填写 {count} 个带声调数字的音节。</small>}
    </Field>
    <Field className='pbs-admin-field'>
      <Label>同音替换（可选）</Label>
      <Input value={replacement} disabled={busy || !range} onChange={(event) => setReplacement(event.target.value)} />
      {!validReplacement && <small>替换字需与原文字数相同。</small>}
    </Field>
    <Field className='pbs-admin-field'>
      <Label>读音规则</Label>
      <Select value={scope} disabled={busy || !range} onChange={(event) => {
        setScope(event.target.value === 'book' ? 'book' : 'occurrence');
        setWholeWord(false);
      }}>
        <option value='occurrence'>仅本处</option>
        <option value='book' disabled={count < 2}>全书同词（至少两个字）</option>
      </Select>
    </Field>
    {scope === 'book' && <>
      <label className='pbs-admin-check'><Input type='checkbox' checked={wholeWord} disabled={busy}
        onChange={(event) => setWholeWord(event.target.checked)} /> 确认所选原文是完整词</label>
      <p className='pbs-admin-caption'>本处标音优先于全书规则。要更新其他章节，请在应用范围中选择相应章节。</p>
    </>}
    <Field className='pbs-admin-field'>
      <Label>词后停顿</Label>
      <Select value={pauseValue} disabled={busy || !range} onChange={(event) => setPauseValue(event.target.value)}>
        <option value='natural'>自然停顿</option>
        <option value='0'>不断开</option>
        <option value='200'>短停顿</option>
        <option value='600'>长停顿</option>
      </Select>
    </Field>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    <div className='pbs-admin-actions'>
      <Button className='pbs-admin-button primary' disabled={busy || blocked || !range ||
        (pauseOnly ? false : !validPinyin || !validReplacement || !validScope)}
        onClick={() => void submit('set')}>保存调整</Button>
      <Button className='pbs-admin-button' disabled={busy} onClick={close}>取消</Button>
      {part.pause_after_ms && <Button className='pbs-admin-button' disabled={busy || blocked || !range}
        onClick={() => void removePause()}>恢复停顿默认</Button>}
    </div>
    {canRemove && <ConfirmAction label='恢复默认' confirm='确认恢复默认' disabled={busy || blocked || !validScope}
      onConfirm={() => submit('remove')}>
      将移除「{range?.original}」的{bookRule ? '全书同词规则' : '本处标音'}，重新按其余规则朗读。
    </ConfirmAction>}
  </ChapterPanel>;
}

type DiffChapter = ReadingPlanDiff['chapters'][number];

// ChapterPanel scrolls its inner panel. The Headless UI dialog root has zero height.
function MobileDiffChapters({ chapters, render, more }: {
  chapters: readonly DiffChapter[]; render: (row: DiffChapter) => ReactNode; more?: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const panel = () => list.current?.closest<HTMLElement>('.pbs-admin-panel') ?? null;
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const node = list.current;
    const parent = panel();
    if (!node || !parent) return;
    const measure = () => setMargin(node.getBoundingClientRect().top - parent.getBoundingClientRect().top + parent.scrollTop);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    observer.observe(node);
    for (let el = node.previousElementSibling; el; el = el.previousElementSibling) observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const windowed = chapters.length > 24;
  const virtualizer = useVirtualizer({ count: chapters.length, getScrollElement: panel, enabled: windowed,
    estimateSize: () => 130, scrollMargin: margin, overscan: 6, getItemKey: index => chapters[index]!.chapter_ordinal });
  const rows = virtualizer.getVirtualItems();
  const atEnd = rows.at(-1)?.index === chapters.length - 1;
  useEffect(() => {
    if (atEnd) more?.();
  }, [atEnd, more]);
  return <div ref={list} style={{ minWidth: 0 }}>
    {windowed ? <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
      {rows.map(row => <div key={row.key} data-index={row.index} ref={virtualizer.measureElement}
        style={{ position: 'absolute', width: '100%', top: 0, paddingBottom: 10, transform: `translateY(${row.start - margin}px)` }}>
        {render(chapters[row.index]!)}
      </div>)}
    </div> : chapters.map(render)}
  </div>;
}

export function ReadingPlanDiffReview({ api, bookId, ordinal, title, diff, busy, error, close, apply }: DialogProps & {
  api: PrivateBookshelfApi;
  bookId: string;
  ordinal: number;
  title?: string;
  diff: ReadingPlanDiff;
  apply: () => Promise<boolean>;
}) {
  const [expired, setExpired] = useState(() => Date.now() >= diff.expires_at);
  useEffect(() => {
    const timeout = window.setTimeout(() => setExpired(true), Math.max(0, diff.expires_at - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [diff.expires_at]);
  const mobile = useAdminMobile();
  const desktop = useAdminPage(diff.chapters, diff.diff_id);
  // Each successful batch keeps its titles. Only request the next directory pages at the tail.
  const [loaded, setLoaded] = useState({ count: 0, titles: new Map<number, string>() });
  const pageRows = mobile ? diff.chapters.slice(loaded.count, loaded.count + 32) : desktop.pageRows;
  const directory = useAdminChapterTitles(api, bookId, pageRows.map(row => row.chapter_ordinal).filter(id => id !== ordinal || !title));
  const name = (id: number) => id === ordinal && title ? title : directory.titles.get(id) ?? (mobile ? loaded.titles.get(id) : undefined);
  const missingTitle = pageRows.some(row => !name(row.chapter_ordinal));
  const end = loaded.count + pageRows.length;
  const more = mobile && !missingTitle && end < diff.chapters.length ? () => {
    setLoaded({ count: end, titles: new Map([...loaded.titles, ...directory.titles]) });
  } : undefined;
  const renderChapter = (row: DiffChapter) => <div key={row.chapter_ordinal} className='pbs-admin-inset'>
    <strong>{name(row.chapter_ordinal)}</strong>
    <p>复用 {row.reuse} 段 · 补录 {row.missing} 段 · 替换 {row.replace} 段 · 移除 {row.retire} 段</p>
    <p>预计合成 {row.chars} 字符</p>
    {row.estimates?.map(({ unit, min, max, incomplete }) => <p key={unit}>
      {min === max ? max : `${min}–${max}`} {unit}{incomplete ? '（部分候选）' : ''}
    </p>)}
    {!!row.unknown_estimates && <small>{row.unknown_estimates} 段费用暂无法估算</small>}
  </div>;
  return <ChapterPanel manageBack variant='operation' busy={busy} title='差量预览' close={() => { if (!busy) close(); }}>
    <p>共 {diff.chapters.length} 章，预计合成 {diff.estimated_chars.toLocaleString('zh-CN')} 字符。已有可用录音将复用。</p>
    {diff.unresolved_count > 0 && <p>有 {diff.unresolved_count} 处读音可能无法应用，请核对。</p>}
    {missingTitle && (directory.loading ? <p role='status'>正在读取章名…</p> : <div className='pbs-admin-actions'>
      <p role='alert'>{directory.error || '部分章名暂不可用。'}</p>
      <Button className='pbs-admin-button' onClick={() => void directory.refresh()}>重试读取章名</Button>
    </div>)}
    {mobile ? <MobileDiffChapters chapters={diff.chapters.slice(0, end)}
      render={renderChapter} more={more} /> : <>{pageRows.map(renderChapter)}{desktop.pagination}</>}
    <p className='pbs-admin-caption'>应用范围内已保存的调整。新录音可能产生费用，实际以供应商用量为准。预览有效至 {new Date(diff.expires_at).toLocaleString('zh-CN')}。</p>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {expired && <p role='alert'>预览已过期，请关闭后重新预览。</p>}
    <div className='pbs-admin-actions'>
      <Button className='pbs-admin-button primary' disabled={busy || expired || !pageRows.length || missingTitle || (mobile && end < diff.chapters.length)}
        onClick={() => {
          if (Date.now() >= diff.expires_at) setExpired(true);
          else void apply();
        }}>确认应用差量</Button>
    </div>
  </ChapterPanel>;
}
