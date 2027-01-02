import { Button, Disclosure, DisclosureButton, DisclosurePanel, Input, Select } from '@headlessui/react';
import { Download, FilePen } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type AdminBook, type AdminBookContent, type EpubImportPreview, type PrivateBookshelfApi,
  type TxtImportPreview, type TxtPreviewSettings,
} from '@/services/privateBookshelf';
import { ManualChapters } from './AdminBooks';
import { bookHref } from './AdminAudioUi';
import { ConfirmAction } from './AdminUi';
import { LibraryOptions, LibraryPage } from './AdminLibraryUi';
import { ImportFields, type ImportReview } from './AdminBookImportFields';
import { CleanupProfilePicker } from './CleanupProfilePicker';
import { TxtCleanupRules, type CleanupRuleRow } from './TxtCleanupRules';

type Props = {
  api: PrivateBookshelfApi; book: AdminBook; active: boolean; busy: boolean; refreshAdmin: () => Promise<boolean>;
};
type Preview = TxtImportPreview | EpubImportPreview;

function contentError(failure: unknown, fallback: string) {
  if (failure instanceof ApiError) {
    if (failure.status === 401 || failure.status === 403) return '请重新使用管理员账号登录。';
    if (failure.status === 404 || failure.status === 409) return '原件、正文或预览已变化，请重新读取后核对。';
    if (failure.status === 429) return '当前预览任务过多，请稍后重试。';
    if (failure.status === 413) return '提交内容太长，请缩短后再试。';
    if (failure.status === 422) return '请检查规则、章节或文件格式。替换内容不能跨越段落或排版标记。';
  }
  return fallback;
}

function epubFilename(title: string) {
  const suffix = '.epub';
  const safeTitle = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '')
    .replace(/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?=\.|$)/iu, '_$&');
  const encoder = new TextEncoder();
  let bytesLeft = 255 - suffix.length;
  let name = '';
  for (const character of safeTitle) {
    bytesLeft -= encoder.encode(character).length;
    if (bytesLeft < 0) break;
    name += character;
  }
  return `${name || 'book'}${suffix}`;
}

function downloadEpub(blob: Blob, filename: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function rulesOf(preview: Preview) {
  return (preview.cleanup_rules ?? []).map((rule, key) => ({ key, rule }));
}

function previewError(preview: Preview) {
  const reason = preview.cleanup_error || ('error' in preview && preview.error);
  if (!reason && preview.status !== 'invalid' && preview.chapters.length) return '';
  if (reason && /encoding|decode|control characters/i.test(reason)) return '无法读取文本，请更换编码后重新拆章。';
  if (reason && /pattern|regex/i.test(reason)) return '请检查章节标题或清理规则的正则表达式。';
  if (reason && /timed out|limit/i.test(reason)) return '清理或拆章超出处理限制，请简化规则后重试。';
  if (reason && /structure|boundar|xhtml|line break/i.test(reason)) return '替换不能跨段落、链接或排版标记，请缩小查找范围。';
  return '无法生成可用正文。请检查编码、拆章与清理设置。';
}

export function ContentPreview({ api, initial, busy, current, onClose, onUpdated, review }: {
  api: PrivateBookshelfApi; initial: Preview; busy: boolean;
} & ({ current: AdminBookContent; onClose: () => void; onUpdated: () => Promise<void>; review?: never } |
  { review: ImportReview; current?: never; onClose?: never; onUpdated?: never })) {
  const [editing, setEditing] = useState(!review);
  const [titleEdit, setTitleEdit] = useState<string>();
  const [preview, setPreview] = useState(initial);
  const txt = 'encoding' in preview ? preview : null;
  const [encoding, setEncoding] = useState(txt?.encoding ?? 'auto');
  const [rule, setRule] = useState<'auto' | 'paragraphs' | 'none' | 'pattern'>(typeof txt?.chapter_rule === 'object' ? 'pattern' : txt?.chapter_rule ?? 'auto');
  const [pattern, setPattern] = useState(typeof txt?.chapter_rule === 'object' ? txt.chapter_rule.pattern : '');
  const [rows, setRows] = useState(() => rulesOf(initial));
  const [start, setStart] = useState(txt?.start_ordinal ?? 1);
  const [trial, setTrial] = useState<number>();
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const { id, revision, sample, chapters } = preview;
  const settings: TxtPreviewSettings = { encoding, chapter_rule: rule === 'pattern' ? { pattern } : rule };
  const splitChanged = !!txt && (encoding !== txt.encoding || JSON.stringify(settings.chapter_rule) !== JSON.stringify(txt.chapter_rule));
  const stale = !!current && current.content_version !== initial.base_version;
  const disabled = busy || !!pending;
  const locked = disabled || blocked || uncertain || stale;
  const invalid = previewError(preview);
  const applied = preview.cleanup_rules ?? [];
  const dirty = rows.length !== applied.length || rows.some(({ rule }, i) => JSON.stringify(rule) !== JSON.stringify(applied[i]));
  const selected = sample?.ordinal ?? chapters[0]?.ordinal;
  const chapterTitle = chapters.find(({ ordinal }) => ordinal === selected)?.title ?? '';
  const nextTitle = titleEdit?.trim() ?? '';
  const renaming = !!nextTitle && nextTitle !== chapterTitle;
  const ready = !renaming && !splitChanged && !invalid && !dirty && (!!review || (revision !== undefined && trial === revision)) && chapters.some(({ ordinal }) => ordinal === start);
  const scoped = rows.some(({ rule }) => rule.chapter_ordinal !== null) || preview.cleanup_rules?.some((item) => item.chapter_ordinal !== null);

  async function run(operation: string, work: (signal: AbortSignal) => Promise<void>) {
    if (disabled || request.current) return false;
    const controller = new AbortController();
    request.current = controller;
    setPending(operation);
    setError('');
    try {
      await work(controller.signal);
      return true;
    } catch (failure) {
      if (controller.signal.aborted) return false;
      if (operation === '替换正文' && (!(failure instanceof ApiError) || failure.status >= 500)) {
        setUncertain(true);
        setError('尚未确认替换结果，请返回书库核对。不要重复提交。');
      } else if (operation === '加入规则组') {
        setError('规则组已变更或合计超过 20 条，请重新选择。');
      } else {
        if (failure instanceof ApiError && [404, 409].includes(failure.status)) setBlocked(true);
        setError(contentError(failure, `${operation}失败，请检查网络连接后重试。`));
      }
      return false;
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending('');
    }
  }

  function accept(next: Preview, mode: 'read' | 'split' | 'trial', chapter?: number) {
    if (next.id !== id || next.book_id !== initial.book_id || next.base_version !== initial.base_version ||
        ('encoding' in next) !== !!txt || (mode === 'read' ? next.revision !== revision :
          !Number.isSafeInteger(next.revision) || next.revision === undefined || next.revision <= (revision ?? 0)) ||
        (chapter !== undefined && !previewError(next) && next.sample?.ordinal !== chapter)) {
      throw new ApiError(409, 'unexpected preview');
    }
    setPreview(next);
    setTitleEdit(undefined);
    if (mode === 'read') return;
    setRows(rulesOf(next));
    if (mode === 'split') setStart('start_ordinal' in next ? next.start_ordinal ?? 1 : 1);
    setTrial(mode === 'trial' && !previewError(next) ? next.revision : undefined);
  }

  function edit(next: CleanupRuleRow[]) {
    setRows(next);
    setTrial(undefined);
  }

  // Imports persist chapter changes through the same ordered rules that build
  // the reading file. Limit a title edit to this chapter, including for EPUBs.
  function rename() {
    if (!selected || !renaming || rows.length >= 20 || !chapterTitle || chapterTitle.length > 300) return;
    const key = Math.max(0, ...rows.map((row) => row.key)) + 1;
    edit([...rows, { key, rule: { name: '修改章节标题', target: 'title', chapter_ordinal: selected,
      find: chapterTitle, replacement: nextTitle, enabled: true, regex: false, multiline: false, crossline: false } }]);
    setTitleEdit(undefined);
    setEditing(true);
  }

  function applyProfile(profileId: string, replace: boolean) {
    void run('加入规则组', async (signal) => {
      const profile = await api.adminCleanupProfile(profileId, signal);
      if (signal.aborted) return;
      const kept = replace ? [] : rows;
      if (!profile.enabled || kept.length + profile.rules.length > 20) throw new ApiError(409, 'invalid profile');
      const key = Math.max(0, ...kept.map((row) => row.key)) + 1;
      edit([...kept, ...profile.rules.map((rule, index) => ({ key: key + index, rule }))]);
    });
  }

  function confirm() {
    if (locked || !ready || revision === undefined || !onUpdated) return Promise.resolve(false);
    return run('替换正文', async (signal) => {
      const result = txt ? (await api.adminConfirmTxt(id, { revision, start_ordinal: start })).book
        : await api.adminPublishEpubRevision(id, revision);
      if (result.id !== initial.book_id) throw new Error('unexpected book');
      if (!signal.aborted) await onUpdated();
    });
  }

  const total = Math.max(0, preview.chapter_count - start + 1);
  return <section className='pbs-admin-stack'>
    <div className='library-selection'>
      <strong>{preview.filename}</strong>
      <span>{current ? `原有 ${current.chapter_count} 章，更新后 ${total} 章` : `预计入库 ${total} 章`}{start > 1 && `，跳过前 ${start - 1} 章`}</span>
    </div>
    {review && !!preview.duplicate_book_ids?.length && <p role='status'>书库中已有 {preview.duplicate_book_ids.length} 本书使用相同的原始文件。</p>}
    {'warnings' in preview && preview.warnings?.map((warning, index) => <p key={index} className='pbs-admin-message'>{warning}</p>)}
    <section className='pbs-admin-panel pbs-admin-stack'>
    <header><h2>章节预览</h2>
      {review ? <Button className='library-subtle' disabled={disabled} onClick={review.discard}>移除预览</Button>
        : <Button className='library-subtle' disabled={disabled || uncertain} onClick={() => void run('退出预览', async (signal) => {
        try {
          if (txt) await api.adminDiscardTxt(id);
          else await api.adminDiscardEpub(id);
        } catch (failure) {
          if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
        }
        if (!signal.aborted) onClose();
      })}>退出预览</Button>}
    </header>
    {pending && <p role='status'>{pending}中…</p>}
    {(error || stale) && <p className='pbs-admin-message error' role='alert'>{error || '正文已变化，请退出预览后重新核对。'}</p>}
    {txt && <form onSubmit={(event) => {
      event.preventDefault();
      if (locked || !splitChanged || renaming) return;
      void run('更新拆章', async (signal) => {
        setTrial(undefined);
        const next = await api.adminUpdateTxtPreview(id, {
          ...settings, cleanup_rules: rows.map(({ rule }) => rule).filter((item) => item.chapter_ordinal === null),
        });
        if (!signal.aborted) accept(next, 'split');
      });
    }}>
      <fieldset disabled={locked} className='pbs-admin-stack'>
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field'>文本编码
            <Select aria-label='文本编码' value={encoding} onChange={(event) => setEncoding(event.target.value as typeof encoding)}>
              <option value='auto'>自动识别</option><option value='utf-8'>UTF-8</option><option value='gb18030'>GB18030</option>
            </Select>
          </label>
          <label className='pbs-admin-field'>拆章规则
            <Select aria-label='拆章规则' value={rule} onChange={(event) => setRule(event.target.value as typeof rule)}>
              <option value='auto'>自动识别章节标题</option><option value='paragraphs'>按空行分段</option>
              <option value='none'>全文一章</option><option value='pattern'>自定义章节标题正则表达式</option>
            </Select>
          </label>
        </div>
        {rule === 'pattern' && <label className='pbs-admin-field'>章节标题正则表达式
          <Input value={pattern} required maxLength={300} onChange={(event) => setPattern(event.target.value)} />
        </label>}
        {splitChanged && <Button className='pbs-admin-button' disabled={renaming} type='submit'>{scoped ? '重新拆章并移除章节规则' : '更新拆章'}</Button>}
      </fieldset>
    </form>}
    {invalid && <p role='alert' className='pbs-admin-message error'>{invalid}</p>}
    {!!chapters.length && <>
      <label className='pbs-admin-field'>目录与正文预览
        <Select aria-label='目录与正文预览' value={selected} disabled={locked || splitChanged || renaming} onChange={(event) => {
          const chapter = Number(event.target.value);
          void run('读取章节', async (signal) => {
            const next = txt ? await api.adminTxtPreview(id, chapter) : await api.adminEpubPreview(id, chapter);
            if (!signal.aborted) accept(next, 'read', chapter);
          });
        }}>{chapters.map(({ ordinal, title }) => <option key={ordinal} value={ordinal}>{title}</option>)}</Select>
      </label>
      <label className='pbs-admin-field'>章节标题<Input value={titleEdit ?? chapterTitle} maxLength={300} onBlur={() => { if (!renaming) setTitleEdit(undefined); }}
        disabled={locked || dirty || rows.length >= 20 || !chapterTitle || chapterTitle.length > 300}
        onChange={(event) => setTitleEdit(event.target.value)} /></label>
      {renaming && <div className='pbs-admin-actions'>
        <Button className='pbs-admin-button' disabled={locked} onClick={rename}>加入本章改名规则</Button>
        <Button className='library-subtle' disabled={locked} onClick={() => setTitleEdit(undefined)}>取消改名</Button>
        <small>试跑并核对新章名后生效。</small>
      </div>}
      {sample && review && trial === undefined && !applied.length && <div key={selected} className='library-sample' role='region' aria-label='章节正文预览' tabIndex={0}>{sample.text}</div>}

    </>}
    </section>
    {!!chapters.length && <>
      <section className='pbs-admin-panel pbs-admin-stack'>
      <header><h2>正文清理</h2>{review && <a href='#cleanup-profiles' className='library-subtle'>维护清理规则</a>}</header>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (locked || splitChanged) return;
        void run('试跑清理', async (signal) => {
          setTrial(undefined);
          const input = { cleanup_rules: rows.map(({ rule }) => rule), chapter: selected };
          const next = txt ? await api.adminUpdateTxtPreview(id, { ...settings, ...input }) : await api.adminUpdateEpubPreview(id, input);
          if (!signal.aborted) accept(next, 'trial', selected);
        });
      }}>
        <fieldset disabled={locked || splitChanged || renaming} className='pbs-admin-stack'>
          {review && <Button type='button' className='library-subtle' aria-expanded={editing} onClick={() => setEditing(!editing)}>
            {editing ? '收起规则' : '编辑和排序规则'}</Button>}
          {editing && <>
            {review ? <CleanupProfilePicker api={api} ruleCount={rows.length} onApply={applyProfile} /> : <Disclosure>
              <DisclosureButton className='library-subtle'>清理规则组</DisclosureButton>
              <DisclosurePanel><CleanupProfilePicker api={api} ruleCount={rows.length} onApply={applyProfile} /></DisclosurePanel>
            </Disclosure>}
            <TxtCleanupRules rows={rows} chapters={chapters} onChange={edit} />
            <Button className='pbs-admin-button primary' type='submit'>试跑并更新对照</Button>
          </>}
          {dirty && <small role='status'>规则已修改，请试跑并核对结果。</small>}
        </fieldset>
      </form>
      {sample && (!review || trial !== undefined || applied.length > 0) && <div className='pbs-admin-form-grid'>
        <div><h3>清理前 · {sample.original_title ?? chapters.find((item) => item.ordinal === selected)?.title}</h3>
          <div className='sample' role='region' aria-label='清理前正文' tabIndex={0}>
            {sample.original_text ?? (preview.cleanup_rules?.length ? '未提供原文片段。' : sample.text)}</div>
        </div>
        {!invalid && <div><h3>清理后 · {sample.title ?? chapters.find((item) => item.ordinal === selected)?.title}</h3>
          <div className='sample' role='region' aria-label='清理后正文' tabIndex={0}>{sample.text}</div></div>}
      </div>}
      {(sample?.original_truncated || sample?.truncated) && <p className='pbs-admin-caption'>仅显示部分正文。</p>}
      {ready && trial !== undefined && <p role='status'>全书 {preview.cleanup_stats?.reduce((sum, item) => sum + item.matches, 0) ?? 0} 处规则命中</p>}
      {sample?.cleanup_trace?.map((item) => <details key={item.rule_index}>
        <summary>规则 {item.rule_index} · 本章 {item.matches} 处命中</summary>
        <div className='pbs-admin-form-grid'><div className='sample'>{item.before}</div><div className='sample'>{item.after}</div></div>
      </details>)}
      {txt && <LibraryOptions title='入库范围' open={start > 1}><label className='pbs-admin-field'>从哪一章开始入库
        <Select aria-label={review ? '入库起始章节' : '起始章节'} value={start} disabled={locked || splitChanged} onChange={(event) => setStart(Number(event.target.value))}>
          {chapters.map(({ ordinal, title }) => <option key={ordinal} value={ordinal}>{title}</option>)}
        </Select>
      </label></LibraryOptions>}
      </section>
    </>}
    {review ? <ImportFields api={api} preview={preview} start={start} review={review} disabled={locked} ready={ready} /> : !!chapters.length && <>
      {!ready && <p className='pbs-admin-caption'>请先试跑并核对结果，再替换正文。</p>}
      <ConfirmAction key={`${revision}-${start}-${ready}`} label='替换正文' confirm='确认替换正文' disabled={locked || !ready} onConfirm={confirm}>
        将替换全书正文和目录，保留书籍资料和原件。续读位置可能调整。原录音不会随这次替换删除，也不会按章序转到新正文。再次收听可能需要重新分析和重新合成。
      </ConfirmAction>
    </>}
    <style jsx>{`
      .sample { max-height: 18rem; overflow: auto; white-space: pre-wrap; line-height: 1.7;
        padding: 12px; border: 1px solid var(--admin-line); border-radius: 10px; background: var(--admin-bg); }
    `}</style>
  </section>;
}

export function AdminBookVersions(props: Props) {
  return props.active ? <UpdateContent key={props.book.id} {...props} /> : null;
}

function UpdateContent({ api, book, busy, refreshAdmin }: Props) {
  const [content, setContent] = useState<AdminBookContent>();
  const [preview, setPreview] = useState<Preview>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const [updated, setUpdated] = useState(false);
  const result = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!updated) return;
    result.current?.focus({ preventScroll: true });
    result.current?.scrollIntoView?.({ block: 'center' });
  }, [updated]);
  const [uncertain, setUncertain] = useState(false);
  const request = useRef<AbortController | null>(null);
  const disabled = busy || !!pending;
  useEffect(() => {
    const controller = new AbortController();
    setContent(undefined);
    setError('');
    void api.adminBookContent(book.id, controller.signal).then((result) => {
      if (!controller.signal.aborted) setContent(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(contentError(failure, '暂时无法读取当前正文。'));
    });
    return () => controller.abort();
  }, [api, book.id, book.content_version, book.content_hash, refresh]);
  useEffect(() => () => request.current?.abort(), []);

  async function run(operation: string, work: (signal: AbortSignal) => Promise<void>) {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(operation);
    setError('');
    try {
      await work(controller.signal);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (operation === '替换正文' && (!(failure instanceof ApiError) || failure.status >= 500)) {
        setUncertain(true);
        void refreshAdmin().catch(() => false);
      } else setError(contentError(failure, `${operation}失败，请重试。`));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending('');
    }
  }

  function reload() {
    setPreview(undefined);
    setRefresh((value) => value + 1);
  }

  async function onUpdated() {
    setUpdated(true);
    reload();
    if (!await refreshAdmin().catch(() => false)) setError('正文已更新，书库信息未刷新，请重新读取。');
  }

  const downloadOnly = typeof window !== 'undefined' && window.location.hash.endsWith('/versions/download');
  return <LibraryPage title={downloadOnly ? '下载当前 EPUB' : preview ? '核对新正文' : '更新正文'}>
    <div className='library-spread'>
      <p>《{book.title}》{content && !preview ? ` · 原有 ${content.chapter_count} 章` : ''}</p>
      {content?.can_download && <Button className='pbs-admin-button' disabled={disabled} onClick={() => void run('下载 EPUB', async (signal) => {
        const blob = await api.adminCurrentBookFile(book.id, signal);
        if (!signal.aborted) downloadEpub(blob, epubFilename(book.title));
      })}><Download aria-hidden size={17} />下载当前 EPUB</Button>}
    </div>
    {pending && <p role='status'>{pending}中…</p>}
    {updated && !downloadOnly && <div className='pbs-admin-actions'>
      <p ref={result} tabIndex={-1} role='status' className='pbs-admin-message'>正文已更新。</p>
      <a className='pbs-admin-button' href={bookHref(book.id)}>查看新目录</a>
    </div>}
    {uncertain && <p role='alert' className='pbs-admin-message error'>尚未确认替换结果，请返回书库核对。不要重复提交。</p>}
    {error && <div className='pbs-admin-actions'>
      <p role='alert' className='pbs-admin-message error'>{error}</p>
      {!preview && <Button className='pbs-admin-button' disabled={disabled} onClick={reload}>重新读取正文</Button>}
    </div>}
    {!content && !error && <p role='status'>正在读取正文…</p>}
    {content && (downloadOnly ? !content.can_download && <p>当前没有可下载的阅读文件。</p> : preview ? <ContentPreview key={preview.id} api={api} initial={preview} current={content} busy={disabled} onClose={reload} onUpdated={onUpdated} />
      : content.can_revise_epub || content.can_revise_txt ? <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>从原件更新</h2>
        <p>先预览章节和清理结果。确认后替换全书正文，保留原件和书籍资料。</p>
        <Button className='pbs-admin-button primary' disabled={disabled} onClick={() => void run('生成预览', async (signal) => {
          const next = content.can_revise_epub ? await api.adminReviseEpubBook(book.id, signal) : await api.adminReviseBook(book.id, signal);
          if (signal.aborted) return;
          if (!next.id || next.book_id !== book.id || next.base_version !== content.content_version ||
              !Number.isSafeInteger(next.revision) || ('encoding' in next) === content.can_revise_epub) {
            throw new ApiError(409, 'unexpected preview');
          }
          setUpdated(false);
          setPreview(next);
        })}><FilePen size={18} aria-hidden />预览章节</Button>
      </section> : book.format === null && !content.can_download ? <div className='pbs-admin-stack'>
        <p className='pbs-admin-message sticky top-0 z-10 text-sm'>手动替换会保留原录音。同一位置可能仍关联旧章录音，收听新正文可能需要重新合成。</p>
        <ManualChapters busy={disabled || uncertain} replace={(chapters) => {
          setUpdated(false);
          void run('替换正文', async (signal) => {
            await api.adminUpdateBook(book.id, { chapters });
            if (!signal.aborted) await onUpdated();
          });
        }} />
      </div> : <p className='pbs-admin-caption'>当前没有可用于更新正文的原件。</p>)}
  </LibraryPage>;
}
