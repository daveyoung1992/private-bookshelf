import { bookHref } from './AdminBooks';

type AudioVersion = { content_version: number; cast_revision_id: string };
type BookAudioVersion = AudioVersion & { book_id: string };
type AudioChapter = BookAudioVersion & { chapter_ordinal: number };

export const audioFailureLabels = {
  invalid_input: '本次合成的输入无效，请检查章节内容或朗读计划。',
  invalid_request: '供应商拒绝了合成请求，请检查合成配置。',
  voice_unavailable: '当前配音音色不可用。',
  model_unavailable: '当前合成模型不可用，请检查供应商配置。',
  dispatch_limit: '已达到实际派发次数上限。',
};

export function audioJobsHref(bookId: string) {
  return `#audio-jobs/${encodeURIComponent(bookId)}`;
}

export function readingPlanHref(bookId: string, jobId?: string) {
  return `${bookHref(bookId, 'audio')}/reading-plan${jobId ? `/${encodeURIComponent(jobId)}` : ''}`;
}

export function audioChapterKey(chapter: AudioChapter) {
  return JSON.stringify([chapter.book_id, chapter.content_version, chapter.cast_revision_id, chapter.chapter_ordinal]);
}

export function AudioVersionLabel({ version }: { version: AudioVersion }) {
  return <span title={version.cast_revision_id}>正文 v{version.content_version} · 配音 {version.cast_revision_id.slice(0, 8)}</span>;
}

export function AudioBookRef({ version, title }: { version: BookAudioVersion; title?: string }) {
  return <>{title ? <a href={bookHref(version.book_id, 'audio')}>{title}</a> : '书籍已不可用'}
    <br /><small><AudioVersionLabel version={version} /></small></>;
}

export function AudioFeedback({ loading, error, notice }: { loading?: boolean; error?: string; notice?: string }) {
  return <div className='pbs-admin-feedback'>
    {loading && <p role='status'>正在读取共享音频数据…</p>}
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
  </div>;
}

export function AudioProgress({ completed, total, label }: { completed: number; total: number; label: string }) {
  return <div>
    <span>{completed.toLocaleString('zh-CN')} / {total.toLocaleString('zh-CN')} {label}</span>
    {total > 0 && <div><progress aria-label={label} value={completed} max={total}
      style={{ accentColor: 'var(--admin-green)', maxWidth: '100%' }} /></div>}
  </div>;
}

export function audioBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ${units[unit]}`;
}
