import { ApiError } from './api';

export const bookExtensions = [
  'txt', 'epub', 'mobi', 'azw', 'azw3', 'pdf', 'cbz', 'fb2', 'md', 'markdown', 'html', 'htm', 'xhtml', 'docx',
] as const;
export type BookFormat = Uppercase<(typeof bookExtensions)[number]>;

export function bookFormat(filename: string): BookFormat | undefined {
  const extension = /^.+\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  return bookExtensions.find((item) => item === extension)?.toUpperCase() as BookFormat | undefined;
}

export function validateUpload(file: Pick<File, 'name' | 'size'>) {
  const format = bookFormat(file.name);
  if (!format) return '不支持此文件扩展名。';
  if (file.name.length > 255 || /[/\\\p{Cc}]/u.test(file.name)) return '文件名过长或含有非法字符。';
  if (!file.size) return '文件为空，请检查原件。';
  const limit = format === 'TXT' ? 20 : 64;
  if (file.size > limit * 1024 * 1024) return `${format} 文件超过 ${limit} MiB，请选择较小的文件。`;
  return undefined;
}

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

export function importError(failure: unknown, operation: '上传并预览' | '读取选中章节' | '确认入库' | '移除预览', format: BookFormat): string {
  const uploading = operation === '上传并预览';
  if (uploading && failure instanceof ApiError && failure.code) {
    const epubReason = epubErrors[failure.code];
    if (format === 'EPUB' && epubReason) return epubReason;
    if (failure.code === 'DOCUMENT_LIMIT') return `${format} 转换超时或超过资源限制，请精简文件后重试。`;
    if (failure.code === 'DOCUMENT_CONVERSION_FAILED') return `无法转换 ${format}，请检查文件格式、完整性、加密状态及大小。`;
    if (failure.code === 'DOCUMENT_ENCRYPTED' || failure.code === 'EPUB_DRM') return `此 ${format} 含有加密内容或 DRM，请选择未加密的文件。`;
  }
  switch (failure instanceof ApiError ? failure.status : undefined) {
    case 400: return uploading ? `请检查 ${format} 文件名和文件内容。` : `${operation}失败，请检查所填资料或当前预览。`;
    case 401:
    case 403: return '请重新使用管理员账号登录。';
    case 404: return '预览已失效，请移除后重新上传。';
    case 409: return '导入任务正在处理或已更新，请稍后重试。';
    case 413: return `${format} 文件超过大小限制（${format === 'TXT' ? 20 : 64} MiB）。`;
    case 415: return `${format} 格式或版本不受支持。`;
    case 422: return uploading ? `无法解析 ${format}，请检查文件是否完整、未加密且含有可读取的内容。`
      : '当前预览无法入库，请检查资料或重新上传文件。';
    case 429: return '当前预览任务过多，请先确认或移除已有预览，再重试。';
    default: return operation === '确认入库' ? '暂未确认入库结果。请用同一预览重试，或前往书库核对。'
      : `${operation}失败，请检查网络连接后重试。`;
  }
}
