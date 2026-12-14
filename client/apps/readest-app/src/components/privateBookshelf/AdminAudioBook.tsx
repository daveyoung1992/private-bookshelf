import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  AdminBook,
  BookAudioChapter,
  BookCastAdmin,
  PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { useAiRead } from './AdminAiState';
import { audioBytes, AudioFeedback, audioJobsHref, AudioProgress, readingPlanHref } from './AdminAudioUi';
import { AdminCastRegeneration } from './AdminCastRegeneration';
import { AdminReadingPlan } from './AdminReadingPlan';
import { bookHref } from './AdminBooks';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';

const chapterStatuses = {
  empty: '待生成',
  partial: '部分可播',
  complete: '完整可播',
  reclaimed: '已回收',
  failed: '生成失败',
} satisfies Record<BookAudioChapter['status'], string>;

const chapterStatusOptions = Object.entries(chapterStatuses) as Array<
  [BookAudioChapter['status'], string]
>;

export function audioJobHref(bookId: string, jobId: string) {
  return `#audio-jobs/${encodeURIComponent(bookId)}/${encodeURIComponent(jobId)}`;
}

function ChapterDetails({
  chapter,
  contentVersion,
  castRevisionId,
}: {
  chapter: BookAudioChapter;
  contentVersion: number;
  castRevisionId: string | null;
}) {
  return (
    <details>
      <summary>片段明细</summary>
      <div className='pbs-admin-stack' style={{ gap: 6, marginTop: 6 }}>
        {chapter.expected_segments === null ? (
          <span>{chapter.segments.toLocaleString('zh-CN')} 个可播片段</span>
        ) : (
          <AudioProgress
            completed={chapter.segments}
            total={chapter.expected_segments}
            label='可播片段'
          />
        )}
        <small>
          {audioBytes(chapter.bytes)} · 正文 v{contentVersion}
          {castRevisionId ? ` · 配音 ${castRevisionId.slice(0, 8)}` : ' · 尚未发布配音'}
        </small>
      </div>
    </details>
  );
}

export function AdminBookAudio({
  api,
  book,
  regenerateCharacter,
  openRegeneration,
}: {
  api: PrivateBookshelfApi;
  book: AdminBook;
  /** undefined = do not auto-open, null = narration, non-empty string = character id. */
  regenerateCharacter?: string | null;
  openRegeneration?: boolean;
}) {
  const headingId = useId();
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<'' | BookAudioChapter['status']>('');
  const [dialog, setDialog] = useState<{ target?: string | null; chapter?: number }>();
  const request = useRef<AbortController | undefined>(undefined);
  const autoOpened = useRef<string | undefined>(undefined);
  const loadPage = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const result = await api.adminBookAudio(book.id, {
      page,
      ...(status ? { status } : {}),
      signal: controller.signal,
    });
    const lastPage =
      result.per_page > 0 ? Math.max(1, Math.ceil(result.filtered_total / result.per_page)) : 1;
    if (result.page > lastPage) setPage(lastPage);
    else if (result.page !== page) setPage(result.page);
    return result;
  }, [api, book.id, page, status]);
  const { data, error, loading, refresh } = useAiRead(loadPage, '暂时无法读取本书的章节音频。');
  const loadCast = useCallback(() => api.adminBookCast(book.id), [api, book.id]);
  const cast = useAiRead(loadCast, '暂时无法读取角色列表。');
  const characters: BookCastAdmin['characters'] = cast.data?.characters ?? [];
  const autoOpen =
    openRegeneration === true ||
    (openRegeneration === undefined && regenerateCharacter !== undefined);
  const autoRequest = `${openRegeneration === undefined ? 'default' : openRegeneration ? 'open' : 'closed'}:${
    regenerateCharacter === undefined
      ? 'all'
      : regenerateCharacter === null
        ? 'narration'
        : `character:${regenerateCharacter}`
  }`;
  const canRegenerate = !!data && data.total_chapters > 0 && !!data.cast_revision_id;
  const totalPages =
    data && data.per_page > 0 ? Math.max(1, Math.ceil(data.filtered_total / data.per_page)) : 1;
  const currentPage = data?.page ?? page;

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!autoOpen) {
      autoOpened.current = undefined;
      return;
    }
    if (autoOpened.current === autoRequest || !data) return;
    autoOpened.current = autoRequest;
    setDialog({ target: regenerateCharacter });
  }, [autoOpen, autoRequest, data, regenerateCharacter]);

  const planHref = readingPlanHref(book.id);
  const hash = typeof window === 'undefined' ? '' : window.location.hash;
  if (hash === planHref || hash.startsWith(`${planHref}/`)) {
    let jobId: string | undefined;
    try { jobId = decodeURIComponent(hash.slice(planHref.length + 1)) || undefined; }
    catch { jobId = undefined; }
    return <>
      <div className='pbs-admin-actions'>
        <a className='pbs-admin-button' href={bookHref(book.id, 'audio')}>返回章节音频</a>
        <a className='pbs-admin-button' href={audioJobsHref(book.id)}>查看预生成任务</a>
      </div>
      <AdminReadingPlan api={api} bookId={book.id} cast={cast.data} initialJobId={jobId} onAudioChange={refresh} />
    </>;
  }

  return (
    <section
      className='pbs-admin-panel pbs-admin-stack'
      aria-labelledby={headingId}
      aria-busy={loading}
      data-testid='admin-book-audio'
    >
      <div
        className='pbs-admin-toolbar'
        style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
      >
        <div className='pbs-admin-stack' style={{ gap: 4 }}>
          <h2 id={headingId}>章节音频</h2>
          {data && (
            <p className='pbs-admin-caption' data-testid='admin-book-audio-summary'>
              共 {data.total_chapters} 章{status ? `，当前筛选 ${data.filtered_total} 章` : ''}。
              当前正文 v{data.content_version}
              {data.cast_revision_id
                ? ` · 配音 ${data.cast_revision_id.slice(0, 8)}`
                : ' · 尚未发布配音'}
              。
            </p>
          )}
        </div>
        <div className='pbs-admin-actions'>
          <a className='pbs-admin-button' href={planHref}>朗读计划</a>
          <button
            type='button'
            className='pbs-admin-button primary'
            disabled={!canRegenerate || loading}
            title={data && !data.cast_revision_id ? '请先在角色配音页发布配音修订' : undefined}
            onClick={() => setDialog({})}
          >
            重新生成
          </button>
          <a className='pbs-admin-button' href={audioJobsHref(book.id)}>
            查看预生成任务
          </a>
        </div>
      </div>
      <div className='pbs-admin-toolbar'>
        <select
          aria-label='可播状态'
          value={status}
          disabled={loading && !data}
          onChange={(event) => {
            setStatus(event.target.value as '' | BookAudioChapter['status']);
            setPage(1);
          }}
        >
          <option value=''>全部可播状态</option>
          {chapterStatusOptions.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button
          type='button'
          className='pbs-admin-button'
          disabled={loading}
          onClick={() => void refresh()}
        >
          刷新章节音频
        </button>
      </div>
      {data && !data.cast_revision_id && (
        <p className='pbs-admin-caption'>
          本书尚未发布可用的角色配音。请先在
          <a href={bookHref(book.id, 'cast')}>角色配音页</a>发布配音修订，再按范围重生成章节音频。
        </p>
      )}
      {cast.error && (
        <div className='pbs-admin-feedback'>
          <p role='alert' className='pbs-admin-message error'>
            {cast.error} 仍可按范围重生成，但角色名称可能显示为 ID。
          </p>
          <button
            type='button'
            className='pbs-admin-button'
            disabled={cast.loading}
            onClick={() => void cast.refresh()}
          >
            重新读取角色
          </button>
        </div>
      )}
      <AudioFeedback loading={loading} error={error} />
      {error && (
        <div className='pbs-admin-actions'>
          <button
            type='button'
            className='pbs-admin-button'
            disabled={loading}
            onClick={() => void refresh()}
          >
            重新读取章节
          </button>
        </div>
      )}
      {data &&
        (data.chapters.length > 0 ? (
          <AdminTable headings={['章节', '可播状态', '操作']}>
            {data.chapters.map((chapter) => (
              <tr
                key={`${data.content_version}:${data.cast_revision_id}:${chapter.chapter_ordinal}`}
                data-testid={`admin-book-audio-chapter-${chapter.chapter_ordinal}`}
              >
                <td>
                  <strong>
                    第 {chapter.chapter_ordinal} 章 · {chapter.title}
                  </strong>
                  <ChapterDetails
                    chapter={chapter}
                    contentVersion={data.content_version}
                    castRevisionId={data.cast_revision_id}
                  />
                </td>
                <td>
                  <AdminStatus active={chapter.status === 'complete'}>
                    {chapterStatuses[chapter.status]}
                  </AdminStatus>
                  {chapter.status === 'failed' && (
                    <>
                      <br />
                      <small>可对本章再次发起重生成。</small>
                    </>
                  )}
                </td>
                <td>
                  <button
                    type='button'
                    className='pbs-admin-button'
                    title={`重新生成第 ${chapter.chapter_ordinal} 章`}
                    aria-label={`重新生成第 ${chapter.chapter_ordinal} 章`}
                    disabled={!canRegenerate || loading}
                    onClick={() => setDialog({ chapter: chapter.chapter_ordinal })}
                  >
                    <span aria-hidden='true'>↻</span>
                  </button>
                </td>
              </tr>
            ))}
          </AdminTable>
        ) : (
          <AdminEmpty>
            {data.total_chapters === 0
              ? '当前正文没有章节。'
              : status
                ? '没有符合可播状态的章节。'
                : '本书暂无章节音频记录。'}
          </AdminEmpty>
        ))}
      {data && data.filtered_total > data.per_page && (
        <div className='pbs-admin-actions' role='group' aria-label='章节音频分页'>
          <button
            type='button'
            className='pbs-admin-button'
            disabled={loading || currentPage <= 1}
            onClick={() => setPage(Math.max(1, currentPage - 1))}
          >
            上一页
          </button>
          <span>
            第 {currentPage} / {totalPages} 页 · 共 {data.filtered_total} 章
          </span>
          <button
            type='button'
            className='pbs-admin-button'
            disabled={loading || currentPage >= totalPages}
            onClick={() => setPage(currentPage + 1)}
          >
            下一页
          </button>
        </div>
      )}
      {dialog && (
        <AdminCastRegeneration
          api={api}
          bookId={book.id}
          open
          onClose={() => setDialog(undefined)}
          totalChapters={data?.total_chapters ?? 0}
          castRevisionId={data?.cast_revision_id ?? null}
          characters={characters}
          initialTarget={dialog.target}
          initialChapter={dialog.chapter}
          disabled={loading || !data}
          onConflict={() => {
            void refresh();
            void cast.refresh();
          }}
          onQueued={(jobId) => {
            window.location.hash = audioJobHref(book.id, jobId);
          }}
        />
      )}
    </section>
  );
}
