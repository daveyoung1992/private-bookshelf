import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, type BookCategory, type ImportedBook, type PrivateBookshelfApi } from '@/services/privateBookshelf';

type Preview = Awaited<ReturnType<PrivateBookshelfApi['adminUploadEpub']>>;
type Operation = '上传并预览' | '读取选中章节' | '确认入库' | '改选文件';

type Props = {
  api: PrivateBookshelfApi;
  categories: BookCategory[];
  disabled: boolean;
  onConfirmed: (book: ImportedBook) => Promise<void>;
};

const epubErrors: Record<string, string> = {
  EPUB_DRM: '此 EPUB 含有加密内容或 DRM，请选择无 DRM 的 EPUB。',
  EPUB_FIXED_LAYOUT: '此 EPUB 采用固定版式，请选择可重排版式。',
  EPUB_INVALID_ZIP: '文件不是完整的 EPUB 压缩包，请检查原件或重新下载。',
  EPUB_INVALID_PACKAGE: 'EPUB 缺少有效的书籍清单。',
  EPUB_INVALID_XML: 'EPUB 的目录或章节文档格式无效。',
  EPUB_EXTERNAL_CONTENT: 'EPUB 清单引用了外部资源，请先将资源打包进文件。',
  EPUB_UNSUPPORTED_VERSION: '此 EPUB 版本暂不支持，请使用 EPUB 2 或 EPUB 3。',
  EPUB_LIMIT_EXCEEDED: 'EPUB 内部文档或解压后的大小超过导入限制。',
  EPUB_MISSING_CHAPTER: 'EPUB 缺少可读取的章节。',
  EPUB_UNSUPPORTED_CHAPTER: 'EPUB 含有不支持的章节格式。',
};

function importError(failure: unknown, operation: Operation) {
  const uploading = operation === '上传并预览';
  if (uploading && failure instanceof ApiError && failure.code && epubErrors[failure.code]) {
    return epubErrors[failure.code];
  }
  switch (failure instanceof ApiError ? failure.status : undefined) {
    case 400: return uploading ? 'EPUB 文件损坏或结构无效，请检查原文件。' : `${operation}失败，请检查所填资料或当前预览。`;
    case 401:
    case 403: return '请重新使用管理员账号登录。';
    case 404: return 'EPUB 预览已失效，请改选文件并重新上传。';
    case 409: return 'EPUB 导入任务正在处理或已更新，请稍后重试。';
    case 413: return 'EPUB 文件超过大小限制。';
    case 415: return 'EPUB 格式或版本不受支持。请选用可重排且没有 DRM 保护的 EPUB。';
    case 422: return uploading ? '此 EPUB 无法导入，可能含有 DRM、采用固定版式、版本不受支持或文件结构损坏。'
      : '当前 EPUB 预览无法入库，请检查资料或重新上传文件。';
    case 429: return '当前导入请求过多，请稍后重试。';
    default: return `${operation}失败，请检查网络连接后重试。`;
  }
}

function EpubCover({ api, id }: { api: PrivateBookshelfApi; id: string }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void api.adminEpubCover(id, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, id]);

  if (failed) return <p role='status'>无法显示内嵌封面预览。</p>;
  if (!url) return <p role='status'>正在读取内嵌封面…</p>;
  return <figure className='pbs-admin-cover'>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={url} alt='EPUB 内嵌封面预览' onError={() => setFailed(true)} />
  </figure>;
}

export function EpubImportForm({ api, categories, disabled, onConfirmed }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState<Operation>();
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const focusFile = useRef(false);
  const previewId = preview?.id;
  const chapterId = useId();
  const busy = disabled || Boolean(pending);

  useEffect(() => {
    if (previewId) previewHeading.current?.focus();
    else if (focusFile.current) {
      focusFile.current = false;
      fileInput.current?.focus();
    }
  }, [previewId]);

  async function run(operation: Operation, action: () => Promise<void>) {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setPending(operation);
    setError(undefined);
    try {
      await action();
    } catch (failure) {
      setError(importError(failure, operation));
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  }

  function upload() {
    if (!file) return;
    if (!/\.epub$/iu.test(file.name) || file.size === 0) {
      setError('请选择非空的 .epub 文件。');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setError('EPUB 文件超过 20 MiB，请选择较小的文件。');
      return;
    }
    void run('上传并预览', async () => {
      setPreview(await api.adminUploadEpub(file));
      setFile(null);
    });
  }

  function discard(id: string) {
    void run('改选文件', async () => {
      await api.adminDiscardEpub(id).catch((failure: unknown) => {
        if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
      });
      focusFile.current = true;
      setPreview(null);
    });
  }

  function confirmImport(id: string, fields: FormData) {
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    const title = text('title');
    if (!title) {
      setError('请输入导入书名。');
      return;
    }
    const age = text('age_min');
    void run('确认入库', async () => {
      const { book } = await api.adminConfirmEpub(id, {
        title,
        author: text('author'),
        language: text('language'),
        summary: text('summary'),
        age_min: age === '' ? undefined : Number(age),
        category_id: text('category_id') || undefined,
        use_cover: fields.has('use_cover'),
      });
      setPreview(null);
      await onConfirmed(book);
    });
  }

  return <div className='pbs-admin-stack epub-import'>
    {!preview && <form onSubmit={(event) => { event.preventDefault(); upload(); }}>
      <fieldset className='pbs-admin-stack' disabled={busy}>
        <label className='pbs-admin-field'>EPUB 文件
          <input ref={fileInput} type='file' accept='.epub,application/epub+zip' onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setError(undefined);
          }} />
        </label>
        <p className='pbs-admin-caption'>支持可重排、无 DRM 的 EPUB，最大 20 MiB。</p>
        <button type='submit' className='pbs-admin-button primary' disabled={!file}>上传并预览</button>
      </fieldset>
    </form>}
    {pending && <p role='status'>{pending}中…</p>}
    {error && <p className='pbs-admin-message error' role='alert'>{error}</p>}
    {preview && <>
      <div className='pbs-admin-actions epub-file'>
        <span>已上传 <strong>{preview.filename}</strong></span>
        <button type='button' className='pbs-admin-button' disabled={busy} onClick={() => discard(preview.id)}>改选文件</button>
      </div>
      {!!preview.duplicate_book_ids.length && <p role='status'>书库中已有 {preview.duplicate_book_ids.length} 本书使用相同的原始 EPUB。</p>}
      {!!preview.warnings?.length && <ul className='pbs-admin-message' aria-label='转换说明'>
        {preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
      </ul>}
      <h3 ref={previewHeading} tabIndex={-1}>核对目录与正文</h3>
      <p className='pbs-admin-caption'>共 {preview.chapter_count} 章</p>
      <label className='pbs-admin-field' htmlFor={chapterId}>目录与正文预览</label>
      <select id={chapterId} value={preview.sample.ordinal} disabled={busy} onChange={(event) => {
        const chapter = Number(event.target.value);
        void run('读取选中章节', async () => setPreview(await api.adminEpubPreview(preview.id, chapter)));
      }}>
        {preview.chapters.map(({ ordinal, title, word_count }) => (
          <option key={ordinal} value={ordinal}>{ordinal}. {title} · {word_count} 字</option>
        ))}
      </select>
      <div className='epub-sample' tabIndex={0} role='region' aria-label='章节正文预览'>{preview.sample.text}</div>
      {preview.sample.truncated && <p className='pbs-admin-caption'>仅显示本章正文片段。</p>}
      <form key={preview.id} className='pbs-admin-inset pbs-admin-stack' onSubmit={(event) => {
        event.preventDefault();
        confirmImport(preview.id, new FormData(event.currentTarget));
      }}>
        <h3>核对书籍资料</h3>
        {preview.has_cover ? <EpubCover api={api} id={preview.id} /> : <p>无内嵌封面</p>}
        <fieldset className='pbs-admin-stack' disabled={busy}>
          {preview.has_cover && <label className='pbs-admin-check'>
            <input type='checkbox' name='use_cover' defaultChecked />使用内嵌封面
          </label>}
          <label className='pbs-admin-field'>导入书名
            <input name='title' required maxLength={300} defaultValue={preview.suggested_title} />
          </label>
          <label className='pbs-admin-field'>导入作者
            <input name='author' maxLength={300} defaultValue={preview.suggested_author ?? ''} />
          </label>
          <label className='pbs-admin-field'>语言
            <input name='language' maxLength={40} defaultValue={preview.language ?? ''} />
          </label>
          <label className='pbs-admin-field'>简介
            <textarea name='summary' maxLength={5000} defaultValue={preview.summary ?? ''} />
          </label>
          <label className='pbs-admin-field'>最低适龄
            <input name='age_min' type='number' min={0} max={120} placeholder='留空表示未标注' />
          </label>
          <label className='pbs-admin-field'>分类
            <select name='category_id' defaultValue=''>
              <option value=''>未分类</option>
              {categories.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <p className='pbs-admin-caption'>确认入库后，可先授权再启用。</p>
          <button type='submit' className='pbs-admin-button primary'>确认入库</button>
        </fieldset>
      </form>
    </>}
    <style jsx>{`
      .epub-import { overflow-wrap: anywhere; }
      .epub-file { justify-content: space-between; padding: 8px 12px; border-radius: 8px; background: var(--admin-soft); }
      .epub-sample { max-height: 18rem; overflow: auto; white-space: pre-wrap; padding: 12px; line-height: 1.65;
        border: 1px solid var(--admin-line); border-radius: 8px; background: var(--admin-bg); }
    `}</style>
  </div>;
}
