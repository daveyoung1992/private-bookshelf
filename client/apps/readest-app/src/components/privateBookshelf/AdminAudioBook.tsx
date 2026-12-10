import { useCallback, useState } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiRead } from './AdminAiState';
import { audioBytes, audioChapterKey, AudioFeedback, audioJobsHref, AudioProgress, AudioVersionLabel } from './AdminAudioUi';
import { AdminEmpty, AdminStatus, AdminTable } from './AdminUi';

type Storage = Awaited<ReturnType<PrivateBookshelfApi['adminAudioStorage']>>;
type Chapter = Storage['usage']['chapters'][number];

const chapterStatuses = {
  empty: '无可播片段', partial: '部分可播', complete: '完整可播', reclaimed: '已回收',
} satisfies Record<Chapter['status'], string>;

export function AdminBookAudio({ api, book }: { api: PrivateBookshelfApi; book: AdminBook }) {
  const load = useCallback(async () => {
    const storage = await api.adminAudioStorage();
    return storage.usage.chapters.filter((chapter) => chapter.book_id === book.id);
  }, [api, book.id]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取本书的共享章节音频。');
  const [status, setStatus] = useState('');
  const visible = data?.filter((chapter) => !status || status === chapter.status);

  return <section className='pbs-admin-panel pbs-admin-stack'>
    <h2>章节音频</h2>
    <div className='pbs-admin-toolbar'>
      <a className='pbs-admin-button primary' href={audioJobsHref(book.id)}>进入本书预生成</a>
      <button className='pbs-admin-button' type='button' disabled={loading} onClick={() => void refresh()}>刷新章节音频</button>
      {data && data.length > 0 && <select aria-label='可播状态' value={status} onChange={(event) => setStatus(event.target.value)}>
        <option value=''>全部可播状态</option>
        {Object.entries(chapterStatuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>}
    </div>
    <AudioFeedback loading={loading} error={error} />
    {visible && (visible.length ? <AdminTable headings={['正文 / 配音版本', '章节', '可播状态', '片段进度', '引用音频大小']}>
      {visible.map((chapter) => <tr key={audioChapterKey(chapter)}>
        <td><AudioVersionLabel version={chapter} /></td>
        <td>第 {chapter.chapter_ordinal} 章</td>
        <td><AdminStatus active={chapter.status === 'complete'}>{chapterStatuses[chapter.status]}</AdminStatus></td>
        <td>{chapter.expected_segments === null ? `${chapter.segments} 个可播片段`
          : <AudioProgress completed={chapter.segments} total={chapter.expected_segments} label='可播片段' />}</td>
        <td>{audioBytes(chapter.bytes)}</td>
      </tr>)}
    </AdminTable> : <AdminEmpty>{data?.length ? '没有符合条件的章节音频。' : '本书暂无共享章节音频记录。'}</AdminEmpty>)}
  </section>;
}
