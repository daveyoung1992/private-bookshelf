import { useEffect, useRef, useState } from 'react';
import {
  ApiError, type EpubImportPreview, type ImportedBook, type PrivateBookshelfApi, type TxtCleanupRule,
} from '@/services/privateBookshelf';
import { ConfirmAction } from './AdminUi';
import { CleanupProfilePicker } from './CleanupProfilePicker';
import { TxtCleanupRules, type CleanupRuleRow } from './TxtCleanupRules';

type Props = {
  api: PrivateBookshelfApi;
  bookId: string;
  currentVersion: number | undefined;
  initialPreview: EpubImportPreview;
  disabled: boolean;
  onConfirmed: (book: ImportedBook) => Promise<void>;
  onDiscarded: () => void;
  onConflict: () => void;
};

type Operation = '读取选中章节' | '刷新草稿' | '试跑清理' | '加入规则组' | '发布新版正文' | '放弃草稿';

const staleBookMessage = '当前正文版本已变化。请放弃草稿，再基于最新正文重新清理。';
const expiredDraftMessage = '清理草稿已失效。请放弃草稿，再从原件重新清理。';

function cleanupError(message: string) {
  const rule = /\brule (\d+)\b/i.exec(message)?.[1];
  const chapter = /\bchapter (\d+)\b/i.exec(message)?.[1];
  const location = rule && chapter ? `第 ${chapter} 章的规则 ${rule}。` : '';
  if (/insert a line break into an XHTML text node/i.test(message)) {
    return `${location}阅读文件的行结构由标记控制，请去掉替换内容中的换行后重新试跑。`;
  }
  if (/structure|boundar(?:y|ies)|XHTML text nodes|without changing nearby text|跨.*结构/i.test(message)) {
    return `${location}不支持跨段落或标记替换。请缩小查找范围，避开段落、链接或强调标记等边界，然后重新试跑。`;
  }
  if (rule && /regex/i.test(message)) return `规则 ${rule} 的正则表达式无效，请修改后重新试跑。`;
  if (rule && /missing chapter/i.test(message)) return `规则 ${rule} 指向的章节不存在，请调整作用范围。`;
  if (chapter && /empty|invalid title/i.test(message)) return `清理会使第 ${chapter} 章的正文为空或标题无效，请调整规则。`;
  if (/timed out/i.test(message)) return '清理试跑超时，请简化正则表达式或缩小作用范围。';
  if (/limit/i.test(message)) return '清理试跑超出处理限制，请缩小查找范围或减少替换内容。';
  return '清理试跑失败。请检查查找与替换设置，在同一段文字内匹配后重新试跑。';
}

function operationError(failure: unknown, operation: Operation) {
  if (failure instanceof ApiError) {
    if (operation === '加入规则组') {
      if (failure.status === 404 || failure.status === 409) return '这组规则已停用或删除，请重新打开规则列表。';
      if (failure.status === 400) return '加入后超过 20 条规则，请删减规则或选择替换。';
    }
    switch (failure.status) {
      case 400: return `${operation}失败，请检查规则和章节设置。`;
      case 401:
      case 403: return '请重新使用管理员账号登录。';
      case 409: return operation === '放弃草稿'
        ? '草稿正在处理，请稍后重试。'
        : '草稿正在处理或已更新，请刷新草稿后重试。';
      case 422: return '当前正文无法应用这些规则，请检查规则是否跨越段落或内联标记，然后重新试跑。';
      case 429: return '当前请求过多，请稍后重试。';
    }
  }
  return `${operation}失败，请检查网络连接后重试。`;
}

function ruleRows(rules: TxtCleanupRule[] = []): CleanupRuleRow[] {
  return rules.map((rule, index) => ({ key: index + 1, rule }));
}

export function EpubRevisionForm({
  api, bookId, currentVersion, initialPreview, disabled, onConfirmed, onDiscarded, onConflict,
}: Props) {
  const [preview, setPreview] = useState(initialPreview);
  const [rows, setRows] = useState(() => ruleRows(initialPreview.cleanup_rules));
  const [edited, setEdited] = useState(false);
  const [trialRevision, setTrialRevision] = useState<number>();
  const [pending, setPending] = useState<Operation>();
  const [error, setError] = useState<string>();
  const [blocked, setBlocked] = useState<string>();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [confirmationUncertain, setConfirmationUncertain] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const { id, revision, chapters, sample } = preview;
  const baseVersion = initialPreview.base_version;
  const busy = disabled || pending !== undefined;
  const versionError = initialPreview.book_id !== bookId || baseVersion === undefined || revision === undefined
    ? '草稿缺少有效的书籍或版本信息，请放弃草稿后重新清理。'
    : currentVersion !== undefined && baseVersion !== currentVersion ? staleBookMessage : undefined;
  const editingLocked = busy || Boolean(blocked || versionError) || confirmationUncertain;
  const canPublish = !busy && !blocked && (confirmationUncertain || (!versionError && currentVersion === baseVersion)) &&
    !needsRefresh && !edited && !preview.cleanup_error && revision !== undefined && trialRevision === revision;

  async function run(operation: Operation, work: (signal: AbortSignal) => Promise<void>) {
    if (disabled || request.current) return false;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setPending(operation);
    setError(undefined);
    try {
      await work(signal);
      return !signal.aborted;
    } catch (failure) {
      if (signal.aborted) return false;
      const status = failure instanceof ApiError ? failure.status : undefined;
      if (operation === '发布新版正文' && (status === undefined || status >= 500)) {
        setConfirmationUncertain(true);
        setError('暂未确认发布结果。请用同一草稿重试确认，或退出后查看当前正文。');
      } else if (operation === '加入规则组' || operation === '放弃草稿') {
        setError(operationError(failure, operation));
      } else if (status === 404) {
        setBlocked(expiredDraftMessage);
      } else if (failure instanceof ApiError && status === 409 &&
        (failure.message.startsWith('book content version changed') || failure.code === 'content_changed')) {
        setBlocked(staleBookMessage);
      } else {
        if (status === 409) {
          setTrialRevision(undefined);
          setNeedsRefresh(true);
          onConflict();
        }
        setError(operationError(failure, operation));
      }
      return false;
    } finally {
      request.current = null;
      if (!signal.aborted) setPending(undefined);
    }
  }

  function acceptPreview(next: EpubImportPreview, chapter: number) {
    if (next.id !== id || next.book_id !== bookId || next.base_version !== baseVersion ||
      next.revision === undefined || (revision !== undefined && next.revision < revision) || next.sample.ordinal !== chapter) {
      throw new ApiError(409, 'unexpected EPUB revision preview');
    }
    if (next.revision !== revision) setTrialRevision(undefined);
    setPreview(next);
    setNeedsRefresh(false);
  }

  function readChapter(chapter: number, operation: '读取选中章节' | '刷新草稿') {
    if (editingLocked) return;
    void run(operation, async (signal) => {
      const next = await api.adminEpubPreview(id, chapter);
      if (signal.aborted) return;
      acceptPreview(next, chapter);
      if (!edited && next.revision !== revision) setRows(ruleRows(next.cleanup_rules));
    });
  }

  function editRules(next: CleanupRuleRow[]) {
    setRows(next);
    setEdited(true);
    setTrialRevision(undefined);
  }

  function applyProfile(profileId: string, replace: boolean) {
    if (editingLocked) return;
    void run('加入规则组', async (signal) => {
      const profile = await api.adminCleanupProfile(profileId, signal);
      if (signal.aborted) return;
      if (!profile.enabled) throw new ApiError(409, 'cleanup profile disabled');
      const remaining = replace ? [] : rows;
      if (remaining.length + profile.rules.length > 20) throw new ApiError(400, 'too many cleanup rules');
      const lastKey = Math.max(0, ...remaining.map(({ key }) => key));
      editRules([...remaining, ...profile.rules.map((rule, index) => ({ key: lastKey + index + 1, rule }))]);
    });
  }

  function trialCleanup() {
    if (editingLocked || needsRefresh || !chapters.length) return;
    void run('试跑清理', async (signal) => {
      setTrialRevision(undefined);
      const next = await api.adminUpdateEpubPreview(id, { cleanup_rules: rows.map(({ rule }) => rule), chapter: sample.ordinal });
      if (signal.aborted) return;
      if (next.revision === revision) throw new ApiError(409, 'EPUB preview revision did not advance');
      acceptPreview(next, sample.ordinal);
      if (next.cleanup_rules) setRows(ruleRows(next.cleanup_rules));
      setEdited(false);
      if (!next.cleanup_error) setTrialRevision(next.revision);
    });
  }

  function publish() {
    if (!canPublish || revision === undefined) return Promise.resolve(false);
    return run('发布新版正文', async (signal) => {
      const book = await api.adminPublishEpubRevision(id, revision);
      if (!signal.aborted) await onConfirmed(book);
    });
  }

  function discard() {
    void run('放弃草稿', async (signal) => {
      await api.adminDiscardEpub(id).catch((failure: unknown) => {
        if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
      });
      if (!signal.aborted) onDiscarded();
    });
  }

  const sampleTitle = sample.title ?? chapters.find(({ ordinal }) => ordinal === sample.ordinal)?.title;
  const originalText = sample.original_text ?? (preview.cleanup_rules?.length ? undefined : sample.text);

  return <div className='pbs-admin-stack' data-testid='epub-revision-form'>
    <div className='pbs-admin-actions'>
      <span>原始文件 <strong>{preview.filename}</strong></span>
      <button type='button' className='pbs-admin-button' data-testid='epub-revision-refresh' disabled={editingLocked}
        onClick={() => readChapter(sample.ordinal, '刷新草稿')}>刷新草稿</button>
      <button type='button' className='pbs-admin-button' data-testid='epub-revision-discard' disabled={busy}
        onClick={discard}>放弃草稿</button>
    </div>
    {pending && <p role='status'>{pending}中…</p>}
    {(blocked || versionError || error) && <p role='alert' className='pbs-admin-message error' data-testid='epub-revision-error'>
      {[blocked ?? versionError, error].filter(Boolean).join(' ')}
    </p>}
    <label className='pbs-admin-field'>目录与正文预览（共 {preview.chapter_count} 章）
      <select aria-label='目录与正文预览' data-testid='epub-revision-chapter' value={sample.ordinal} disabled={editingLocked}
        onChange={(event) => readChapter(Number(event.target.value), '读取选中章节')}>
        {chapters.map(({ ordinal, title }) => <option key={ordinal} value={ordinal}>{ordinal}. {title}</option>)}
      </select>
    </label>
    <form className='pbs-admin-stack' onSubmit={(event) => { event.preventDefault(); trialCleanup(); }}>
      <h3>试跑本书清理</h3>
      <fieldset className='pbs-admin-stack' disabled={editingLocked}>
        <CleanupProfilePicker api={api} ruleCount={rows.length} onApply={applyProfile} />
        <TxtCleanupRules rows={rows} chapters={chapters} onChange={editRules} />
        <button type='submit' className='pbs-admin-button primary' data-testid='epub-revision-trial'
          disabled={needsRefresh || !chapters.length}>试跑并更新对照</button>
      </fieldset>
    </form>
    {edited && <p role='status'>规则已修改。以下为上次预览，重新试跑后才能发布。</p>}
    {preview.cleanup_error && <p role='alert' className='pbs-admin-message error' data-testid='epub-revision-cleanup-error'>
      {cleanupError(preview.cleanup_error)}
    </p>}
    <div className='comparison'>
      <div className='sample-column'>
        <h3>清理前{sample.original_title && ` · ${sample.original_title}`}</h3>
        <div className='sample' role='region' aria-label='清理前正文' tabIndex={0}>{originalText ?? '当前草稿未提供原文片段。'}</div>
        {(sample.original_truncated ?? (sample.original_text === undefined && originalText !== undefined && sample.truncated)) &&
          <p className='pbs-admin-caption'>仅显示部分正文。</p>}
      </div>
      {!preview.cleanup_error && <div className='sample-column'>
        <h3>清理后{sampleTitle && ` · ${sampleTitle}`}</h3>
        <div className='sample' role='region' aria-label='清理后正文' tabIndex={0}>{sample.text}</div>
        {sample.truncated && <p className='pbs-admin-caption'>仅显示部分正文。</p>}
      </div>}
    </div>
    {!preview.cleanup_error && preview.cleanup_stats && <div className='pbs-admin-stack' data-testid='epub-revision-matches'>
      <p role='status'>全书 {preview.cleanup_stats.reduce((sum, item) => sum + item.matches, 0)} 处规则命中 · 第 {sample.ordinal} 章对照</p>
      {!!sample.cleanup_trace?.length && <ol className='trace-list'>
        {sample.cleanup_trace.map((item) => <li key={item.rule_index}><details className='pbs-admin-inset'>
          <summary>规则 {item.rule_index} · 本章 {item.matches} 处命中</summary>
          <div className='comparison'>
            <div><small>输入{item.before_truncated && '（截取）'}</small><div className='sample'>{item.before}</div></div>
            <div><small>输出{item.after_truncated && '（截取）'}</small><div className='sample'>{item.after}</div></div>
          </div>
        </details></li>)}
      </ol>}
    </div>}
    {!edited && !preview.cleanup_error && !blocked && !versionError && trialRevision !== revision &&
      <p className='pbs-admin-caption'>请先试跑并核对清理结果，再发布新版正文。</p>}
    <ConfirmAction key={revision} label='发布新正文' confirm='确认发布' disabled={!canPublish} onConfirm={publish}>
      试跑通过的清理结果将替换当前正文和目录。受影响的续读位置可能调整，分角色朗读可能需要重新分析。原件会保留。
    </ConfirmAction>
    <style jsx>{`
      .comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      .sample-column { display: grid; gap: 6px; align-content: start; min-width: 0; }
      .sample { max-height: 18rem; overflow: auto; white-space: pre-wrap; padding: 12px; line-height: 1.65;
        border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-bg); }
      .trace-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
      summary { cursor: pointer; }
      @media (max-width: 560px) { .comparison { grid-template-columns: 1fr; } }
    `}</style>
  </div>;
}
