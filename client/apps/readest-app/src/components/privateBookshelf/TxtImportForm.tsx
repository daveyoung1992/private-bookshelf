import { useId, useRef, useState } from 'react';
import { ConfirmAction } from './AdminUi';
import { CleanupProfilePicker } from './CleanupProfilePicker';
import { TxtCleanupRules, type CleanupRuleRow } from './TxtCleanupRules';
import {
  ApiError, type ImportedBook, type PrivateBookshelfApi, type TxtImportPreview,
  type TxtCleanupRule, type TxtPreviewSettings,
} from '@/services/privateBookshelf';

const encodingLabels = { 'utf-8': 'UTF-8', gb18030: 'GB18030' };
const previewErrors: Record<string, string> = {
  'unable to decode file with selected encoding': '无法用所选编码解码，请切换编码后重新预览。',
  'file contains unsupported control characters': '文本含有不支持的控制字符，请检查文件和编码。',
  'file has no text': '文件没有可导入的正文。',
  'invalid chapter heading pattern': '章节标题的正则表达式无效。',
  'chapter parsing timed out': '拆章超时，请简化标题规则后重试。',
  'chapter limit is 5000': '章节数超过 5000，请调整拆章规则。',
  'cleanup timed out': '清理试跑超时，请简化正则表达式或缩小作用范围。',
  'cleanup output exceeds the size limit': '清理后的文本超过大小限制，请检查替换规则。',
};

function sameCleanupRules(draft: TxtCleanupRule[], saved: TxtCleanupRule[]) {
  return draft.length === saved.length && draft.every((rule, index) => {
    const previous = saved[index]!;
    return (Object.keys(rule) as Array<keyof TxtCleanupRule>).every((key) => rule[key] === previous[key]);
  });
}

function importError(error: unknown, operation: string, revising: boolean) {
  const status = error instanceof ApiError ? error.status : undefined;
  if (operation === '加入规则组' && (status === 404 || status === 409)) {
    return '这组规则已停用或删除，请重新打开规则列表。';
  }
  if (operation === '加入规则组' && status === 400) return '加入后超过 20 条规则，请删减规则或选择替换。';
  if (revising) {
    if (status === 400) return `${operation}失败，请检查预览设置。`;
    if (status === 404) return '预览已失效。请退出本次编辑，再从原件重新清理。';
    if (status === 409 && error instanceof ApiError && error.message === 'book content version changed') {
      return '当前正文版本已变化。请退出本次编辑，再基于最新版本重新清理。';
    }
    if (status === 409) return '预览正在处理或书籍有更新，请稍后重试。若当前版本已变化，请退出本次编辑后重新清理。';
    if (status === 422) return '当前预览无法发布，请调整设置并重新试跑。';
  }
  switch (status) {
    case 400: return `${operation}失败，请检查文件和表单内容。`;
    case 401:
    case 403: return '请重新使用管理员账号登录。';
    case 404: return '导入任务已失效，请重新上传 TXT。';
    case 409: return '导入任务正在处理或预览已更新，请稍后重试。';
    case 413: return '文件太大，TXT 上限为 20 MiB。';
    case 422: return '当前预览无法导入，请调整设置并重新预览。';
    case 429: return '当前导入任务过多，请稍后重试。';
    default: return `${operation}失败，请检查网络连接后重试。`;
  }
}

type Props = {
  api: PrivateBookshelfApi;
  disabled: boolean;
  onConfirmed: (book: ImportedBook) => Promise<void>;
  revision?: { initialPreview: TxtImportPreview; onDiscard: () => Promise<void> };
};

export function TxtImportForm({ api, disabled, onConfirmed, revision }: Props) {
  const initial = revision?.initialPreview;
  const initialRule = initial?.chapter_rule ?? 'auto';
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<TxtImportPreview | null>(initial ?? null);
  const [encoding, setEncoding] = useState<TxtPreviewSettings['encoding']>(initial?.encoding ?? 'auto');
  const [rule, setRule] = useState<'auto' | 'paragraphs' | 'none' | 'pattern'>(typeof initialRule === 'object' ? 'pattern' : initialRule);
  const [pattern, setPattern] = useState(typeof initialRule === 'object' ? initialRule.pattern : '');
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [authorEdited, setAuthorEdited] = useState(false);
  const [startOrdinal, setStartOrdinal] = useState(initial?.start_ordinal ?? 1);
  const [cleanupRows, setCleanupRows] = useState<CleanupRuleRow[]>(() =>
    (initial?.cleanup_rules ?? []).map((rule, index) => ({ key: index + 1, rule })));
  const [cleanupOpen, setCleanupOpen] = useState(Boolean(revision));
  const [trialRevision, setTrialRevision] = useState<number>();
  const [confirmationUncertain, setConfirmationUncertain] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState<{ message: string; publishing?: boolean } | null>(null);
  const requestInFlight = useRef(false);
  const rangeId = useId();

  const settings: TxtPreviewSettings = { encoding, chapter_rule: rule === 'pattern' ? { pattern } : rule };
  const settingsChanged = Boolean(preview && (encoding !== preview.encoding ||
    JSON.stringify(settings.chapter_rule) !== JSON.stringify(preview.chapter_rule)));
  const cleanupRules = cleanupRows.map(({ rule: cleanupRule }) => cleanupRule);
  const appliedCleanup = preview?.cleanup_rules ?? [];
  const cleanupChanged = !sameCleanupRules(cleanupRules, appliedCleanup);
  const chapterRules = cleanupRules.some((entry) => entry.chapter_ordinal !== null) ||
    appliedCleanup.some((entry) => entry.chapter_ordinal !== null);
  const sample = preview?.sample;
  const hasChapters = Boolean(preview?.chapters.length);
  const previewReady = hasChapters && preview?.status === 'ready' && !settingsChanged && !cleanupChanged;
  const trialReady = Boolean(preview && trialRevision === preview.revision);
  const canRunCleanup = Boolean(revision || cleanupChanged || preview?.cleanup_error);
  const busy = disabled || Boolean(pending);
  const editingLocked = busy || confirmationUncertain;

  async function run(operation: string, action: () => Promise<void>) {
    if (disabled || requestInFlight.current) return false;
    requestInFlight.current = true;
    setPending(operation);
    setError(null);
    try {
      await action();
      return true;
    } catch (failure) {
      setError({ message: importError(failure, operation, Boolean(revision)), publishing: operation === '确认发布' });
      return false;
    } finally {
      requestInFlight.current = false;
      setPending('');
    }
  }

  function applyCleanupProfile(id: string, replace: boolean) {
    void run('加入规则组', async () => {
      const profile = await api.adminCleanupProfile(id);
      if (!profile.enabled) throw new ApiError(409, 'cleanup profile disabled');
      const remaining = replace ? [] : cleanupRows;
      if (remaining.length + profile.rules.length > 20) throw new ApiError(400, 'too many cleanup rules');
      const lastKey = Math.max(0, ...remaining.map(({ key }) => key));
      setCleanupRows([...remaining, ...profile.rules.map((rule, index) => ({ key: lastKey + index + 1, rule }))]);
      setTrialRevision(undefined);
    });
  }

  function upload(input: HTMLFormElement) {
    if (!file) return;
    if (!/\.txt$/iu.test(file.name) || file.size === 0 || file.size > 20 * 1024 * 1024) {
      setError({ message: '请选择非空的 .txt 文件，大小上限为 20 MiB。' });
      return;
    }
    void run('上传并解析', async () => {
      const result = await api.adminUploadTxt(file);
      setPreview(result);
      setEncoding(result.encoding);
      setRule('auto');
      setPattern('');
      setTitle(result.filename.slice(0, -4));
      setAuthor(result.suggested_author ?? '');
      setAuthorEdited(false);
      setStartOrdinal(1);
      setCleanupRows([]);
      setCleanupOpen(false);
      setFile(null);
      input.reset();
    });
  }

  function confirmImport() {
    if (!preview || !previewReady || !title.trim()) return;
    void run('确认入库', async () => {
      const { book } = await api.adminConfirmTxt(preview.id, {
        revision: preview.revision, title: title.trim(), author: author.trim(), enabled: false,
        start_ordinal: startOrdinal,
      });
      setPreview(null);
      await onConfirmed(book);
    });
  }

  async function confirmRevision() {
    if (!preview || !previewReady || !trialReady) return false;
    return run('确认发布', async () => {
      const { book } = await api.adminConfirmTxt(preview.id, {
        revision: preview.revision, start_ordinal: startOrdinal,
      }).catch((failure: unknown) => {
        if (!(failure instanceof ApiError) || failure.status >= 500) setConfirmationUncertain(true);
        throw failure;
      });
      await onConfirmed(book);
    });
  }

  return (
    <div className='txt-import'>
      {!revision && <h3>1. 上传 TXT</h3>}
      {preview ? (
        <div className='txt-filename'>
          <span>{revision ? '原始 TXT' : '已上传'} <strong>{preview.filename}</strong></span>
          {revision ? <button className='txt-secondary' type='button' disabled={busy}
            onClick={() => void run('退出编辑', revision.onDiscard)}>退出本次编辑</button>
            : <button className='txt-secondary' type='button' disabled={busy}
              onClick={() => { setPreview(null); setFile(null); }}>改选文件</button>}
        </div>
      ) : !revision && (
        <form onSubmit={(event) => { event.preventDefault(); upload(event.currentTarget); }}>
          <fieldset disabled={busy}>
            <label>TXT 文件
              <input type='file' accept='.txt,text/plain' onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
            </label>
            <button type='submit' disabled={!file}>上传并预览</button>
          </fieldset>
        </form>
      )}
      {pending && pending !== '确认发布' && <p role='status'>{pending}中…</p>}
      {error && !error.publishing && <p role='alert'>{error.message}</p>}
      {preview && (
        <>
          <h3>{revision ? '1' : '2'}. 核对拆章与正文</h3>
          {!revision && !!preview.duplicate_book_ids.length && <p role='status'>书库中已有 {preview.duplicate_book_ids.length} 本书使用相同的原始 TXT。</p>}
          <form onSubmit={(event) => {
            event.preventDefault();
            if (editingLocked || !settingsChanged) return;
            void run('更新拆章', async () => {
              const result = await api.adminUpdateTxtPreview(preview.id, {
                ...settings, cleanup_rules: appliedCleanup.filter((entry) => entry.chapter_ordinal === null),
              });
              setPreview(result);
              setCleanupRows((rows) => rows.filter(({ rule: entry }) => entry.chapter_ordinal === null));
              if (!revision && !authorEdited) setAuthor(result.suggested_author ?? '');
              setStartOrdinal(revision ? result.start_ordinal ?? 1 : 1);
            });
          }}>
            <fieldset disabled={editingLocked}>
              <label>文本编码
                <select aria-label='文本编码' value={encoding} onChange={(event) => setEncoding(event.target.value as typeof encoding)}>
                  <option value='auto'>自动识别</option>
                  <option value='utf-8'>UTF-8</option>
                  <option value='gb18030'>GB18030</option>
                </select>
              </label>
              <label>拆章规则
                <select aria-label='拆章规则' value={rule} onChange={(event) => setRule(event.target.value as typeof rule)}>
                  <option value='auto'>自动识别章节标题</option>
                  <option value='paragraphs'>按空行分段</option>
                  <option value='none'>全文一章</option>
                  <option value='pattern'>自定义章节标题正则表达式</option>
                </select>
              </label>
              {rule === 'pattern' && <label>章节标题正则表达式
                <input value={pattern} required maxLength={300} onChange={(event) => setPattern(event.target.value)} />
              </label>}
              {settingsChanged && chapterRules && <p role='status'>拆章后章号可能变化。重新拆章会移除所有限定章节的规则，并保留全书规则。</p>}
              <button type='submit' disabled={!settingsChanged}>{chapterRules ? '重新拆章并移除章节规则' : '更新拆章'}</button>
            </fieldset>
          </form>
          {settingsChanged && <p role='status'>拆章设置已修改，请先更新拆章。</p>}
          {preview.error && !preview.cleanup_error && <p role='alert'>{previewErrors[preview.error] ?? '解析失败，请检查编码和拆章规则。'}</p>}
          {hasChapters && (
            <>
              <p>当前预览共 {preview.chapter_count} 章{preview.detected_encoding && ` · ${encodingLabels[preview.detected_encoding]}`}</p>
              <label>目录与正文预览
                <select aria-label='目录与正文预览' value={preview.sample?.ordinal ?? 1} disabled={editingLocked || settingsChanged}
                  onChange={(event) => {
                    const chapter = Number(event.target.value);
                    void run('读取选中章节', async () => setPreview(await api.adminTxtPreview(preview.id, chapter)));
                  }}>
                  {preview.chapters.map(({ ordinal, title: chapterTitle }) => <option key={ordinal} value={ordinal}>{ordinal}. {chapterTitle}</option>)}
                </select>
              </label>
              {sample && <>
                <p>预览第 {sample.ordinal} 章 · {sample.ordinal < startOrdinal
                  ? '将跳过' : `${revision ? '新版' : '入库'}第 ${sample.ordinal - startOrdinal + 1} 章`}</p>
                <div className='txt-sample' tabIndex={0} role='region' aria-label='章节正文预览'>{sample.original_text ?? sample.text}</div>
                {(sample.original_truncated ?? sample.truncated) && <p>正文仅显示前 2,000 个字符。</p>}
              </>}
              <form className='txt-cleanup' onSubmit={(event) => {
                event.preventDefault();
                if (editingLocked || settingsChanged || !canRunCleanup) return;
                void run('试跑清理', async () => {
                  if (revision) setTrialRevision(undefined);
                  const result = await api.adminUpdateTxtPreview(preview.id, {
                    ...settings,
                    cleanup_rules: cleanupRules,
                    chapter: sample?.ordinal ?? 1,
                  });
                  setPreview(result);
                  const savedRules = result.cleanup_rules;
                  if (savedRules?.length === cleanupRows.length) {
                    setCleanupRows((rows) => rows.map((row, index) => ({ ...row, rule: savedRules[index]! })));
                  }
                  if (revision && result.status === 'ready') setTrialRevision(result.revision);
                });
              }}>
                <h3>{revision ? '2. 试跑本书清理' : '3. 预览本书清理'}</h3>
                <fieldset disabled={editingLocked || settingsChanged}>
                  <button type='button' className='txt-secondary' aria-expanded={cleanupOpen}
                    onClick={() => setCleanupOpen((open) => !open)}>{cleanupOpen ? '收起规则' : '编辑和排序规则'}</button>
                  {cleanupOpen && <>
                    <CleanupProfilePicker api={api} ruleCount={cleanupRows.length} onApply={applyCleanupProfile} />
                    <TxtCleanupRules rows={cleanupRows} chapters={preview.chapters} onChange={setCleanupRows} />
                  </>}
                  {cleanupChanged && <p role='status'>规则已修改。试跑后才能确认{revision ? '发布' : '入库'}。</p>}
                  {cleanupOpen && <button type='submit' disabled={!canRunCleanup}>试跑并更新对照</button>}
                </fieldset>
                {preview.cleanup_error && <p role='alert'>{previewErrors[preview.cleanup_error] ?? `清理试跑失败（${preview.cleanup_error}）`}</p>}
                {(appliedCleanup.length > 0 || (revision && trialReady)) && preview.status === 'ready' && sample && <>
                  <p role='status'>{(preview.cleanup_stats ?? []).reduce((sum, item) => sum + item.matches, 0)} 处规则命中 · 第 {sample.ordinal} 章对照</p>
                  <div className='txt-comparison'>
                    <div><strong>{sample.original_title ?? '原文'}</strong>
                      <div className='txt-sample' tabIndex={0} role='region' aria-label='清理前正文'>{sample.original_text ?? sample.text}</div></div>
                    <div><strong>{sample.title ?? '清理结果'}</strong>
                      <div className='txt-sample' tabIndex={0} role='region' aria-label='清理后正文'>{sample.text}</div></div>
                  </div>
                  <ol className='txt-trace'>
                    {(sample.cleanup_trace ?? []).map((item) => (
                      <li key={item.rule_index}><details>
                        <summary>规则 {item.rule_index} · {item.matches} 处命中</summary>
                        <div className='txt-comparison'>
                          <div><small>输入{item.before_truncated && '（截取）'}</small><div className='txt-sample'>{item.before}</div></div>
                          <div><small>输出{item.after_truncated && '（截取）'}</small><div className='txt-sample'>{item.after}</div></div>
                        </div>
                      </details></li>
                    ))}
                  </ol>
                </>}
              </form>
              <form className='txt-confirm' onSubmit={(event) => { event.preventDefault(); if (!revision) confirmImport(); }}>
                <h3>{revision ? '3' : '4'}. 选择发布范围并确认</h3>
                <fieldset disabled={editingLocked || !previewReady}>
                  <label>{revision ? '发布起始章节' : '入库起始章节'}
                    <select aria-label={revision ? '发布起始章节' : '入库起始章节'} aria-describedby={rangeId} value={startOrdinal}
                      onChange={(event) => setStartOrdinal(Number(event.target.value))}>
                      {preview.chapters.map(({ ordinal, title: chapterTitle }) => <option key={ordinal} value={ordinal}>{ordinal}. {chapterTitle}</option>)}
                    </select>
                  </label>
                  <p id={rangeId} role='status'>预览第 {startOrdinal} 章将成为{revision ? '新版' : '入库'}第 1 章，共{revision ? '发布' : '入库'} {preview.chapter_count - startOrdinal + 1} 章。{startOrdinal > 1 && `跳过前 ${startOrdinal - 1} 章。`}原始 TXT 完整保留。</p>
                  {!revision && <>
                    <label>导入书名<input value={title} required maxLength={300} onChange={(event) => setTitle(event.target.value)} /></label>
                    <label>导入作者<input value={author} maxLength={300} onChange={(event) => {
                      setAuthor(event.target.value);
                      setAuthorEdited(true);
                    }} /></label>
                    {preview.suggested_author && !authorEdited && <p>已从文件头识别作者，可以编辑。</p>}
                    <p>确认入库后，书籍处于待启用状态，可先授权再启用。</p>
                    <button type='submit' disabled={!title.trim()}>确认入库</button>
                  </>}
                </fieldset>
                {revision && <>
                  {previewReady && !trialReady && <p>请先试跑清理并核对正文，再发布新版本。</p>}
                  <ConfirmAction key={`${preview.revision}:${startOrdinal}`} label='发布新正文' confirm='确认发布'
                    disabled={busy || !previewReady || !trialReady} onConfirm={confirmRevision}>
                    发布后，阅读正文、目录和单音色朗读会切换到新版。受正文改动影响的阅读进度可能回到章首，分角色朗读可能需要重新分析与配置。
                    原始 TXT、现有阅读授权和上架状态都会保留。
                  </ConfirmAction>
                  {pending === '确认发布' && <p role='status'>正在发布新版正文…</p>}
                  {error?.publishing && <p role='alert'>{confirmationUncertain
                    ? '暂未确认发布结果。请用同一预览重试确认发布，或退出后查看版本记录。' : error.message}</p>}
                </>}
              </form>
            </>
          )}
        </>
      )}
      <style jsx>{`
        .txt-import { min-width: 0; overflow-wrap: anywhere; color: #202c26; }
        .txt-cleanup { margin-top: 20px; }
        .txt-comparison { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
        .txt-trace { padding: 0; display: grid; gap: 8px; list-style: none; }
        .txt-trace details { padding: 8px 12px; border-radius: 8px; border: 1px solid #dfe3d9; }
        .txt-trace summary { cursor: pointer; }
        @media(max-width: 560px) { .txt-comparison { grid-template-columns: 1fr; } }
        fieldset { display: grid; gap: 10px; min-width: 0; padding: 0; margin: 12px 0; border: 0; }
        label { display: grid; gap: 4px; min-width: 0; }
        input:not([type=checkbox]), select {
          width: 100%; min-width: 0; box-sizing: border-box; min-height: 44px;
          padding: 8px; border: 1px solid #cbd5e1; border-radius: 6px; font: inherit; font-size: 16px;
        }
        h3 { font-size: 1rem; margin: 20px 0 8px; }
        .txt-filename { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 8px 12px; background: #e8efe6; border-radius: 8px; }
        .txt-secondary { background: #fffefa; color: #254f3e; border: 1px solid #cdd5c9; }
        .txt-confirm { margin: 16px 0 0; padding: 12px 16px; border: 1px solid #dfe3d9; border-radius: 10px; background: #f6f7f1; }
        .txt-confirm h3 { margin-top: 0; }
        .txt-confirm button { font-weight: 700; }
        button { justify-self: start; min-height: 44px; padding: 8px 16px; border: 0; border-radius: 6px; background: #254f3e; color: white; font: inherit; cursor: pointer; }
        button:disabled { opacity: .55; cursor: default; }
        p { margin: 8px 0; }
        [role=alert] { color: #b91c1c; }
        .txt-sample { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 18rem; overflow: auto; padding: 12px; margin-top: 8px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; line-height: 1.65; }
      `}</style>
    </div>
  );
}
