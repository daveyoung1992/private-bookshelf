import { useCallback, useState } from 'react';
import type { AdminBook, PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiMutation, useAiRead } from './AdminAiState';
import { AudioBookRef, AudioFeedback, audioBytes, audioChapterKey } from './AdminAudioUi';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle, ConfirmAction } from './AdminUi';

type Storage = Awaited<ReturnType<PrivateBookshelfApi['adminAudioStorage']>>;
type CleanupResult = Awaited<ReturnType<PrivateBookshelfApi['adminAudioCleanup']>>;

const candidateReasons = {
  cold_book: '冷书 · 当前无活跃听者',
  completed_chapter: '已离开当前收听窗口',
} satisfies Record<Storage['candidates'][number]['reason'], string>;

const protectionReasons = {
  inventory: '当前收听和补货所需库存',
  staging: '重录或换声暂存中',
  rollback: '版本回滚保护期内',
  pinned: '当前保留期内',
  read_lease: '读取中 · 读取租约',
  write_reservation: '写入中 · 写入预留',
  active_window: '活跃听书会话的播放窗口',
  playback_incomplete: '仍有活跃听者尚未听完或离开该章',
} satisfies Record<Storage['protected'][number]['reason'], string>;

function Watermarks({ usage, target, reclaimable }: { usage: Storage['usage']; target: number; reclaimable: number }) {
  const projected = usage.used_bytes + usage.reserved_bytes;
  const overHigh = projected > 0 && projected >= usage.high_watermark_bytes;
  return <div className='pbs-admin-grid metrics'>
    <section className='pbs-admin-panel pbs-admin-metric'>
      <h2>共享音频占用</h2>
      <strong>{audioBytes(usage.used_bytes)}</strong>
      {usage.storage_available && usage.capacity_bytes > 0 && <meter aria-label='已用共享音频容量'
        min={0} max={usage.capacity_bytes} value={Math.min(usage.used_bytes, usage.capacity_bytes)}
        low={usage.low_watermark_bytes} high={usage.high_watermark_bytes} optimum={0} style={{ width: '100%' }} />}
      <small>{usage.storage_available ? `容量 ${audioBytes(usage.capacity_bytes)}` : '存储空间读数不可用'} · 写入预留 {audioBytes(usage.reserved_bytes)}</small>
    </section>
    <section className='pbs-admin-panel pbs-admin-stack'>
      <h2>空间水位</h2>
      {usage.storage_available && <>
        <div><AdminStatus active={!overHigh}>{overHigh ? '已达高水位' : '低于高水位'}</AdminStatus></div>
        <p>低水位 {audioBytes(usage.low_watermark_bytes)} · 高水位 {audioBytes(usage.high_watermark_bytes)}</p>
      </>}
      <p>宿主剩余空间 {usage.host_free_bytes === null ? '未知' : audioBytes(usage.host_free_bytes)}</p>
      <small>宿主最低保留 {audioBytes(usage.minimum_free_bytes)}</small>
    </section>
    <section className='pbs-admin-panel pbs-admin-metric'>
      <h2>预计可释放</h2>
      <strong>{audioBytes(reclaimable)}</strong>
      <small>当前回收目标 {audioBytes(target)}</small>
    </section>
  </div>;
}

export function AdminAudioStorage({ api, books }: { api: PrivateBookshelfApi; books: AdminBook[] }) {
  const load = useCallback(() => api.adminAudioStorage(), [api]);
  const { data, error, loading, refresh } = useAiRead(load, '暂时无法读取共享音频存储。');
  const mutation = useAiMutation();
  const [result, setResult] = useState<CleanupResult>();
  const bookNames = new Map(books.map(({ id, title }) => [id, title]));
  const disabled = loading || mutation.busy || !!error;

  return <>
    <AdminTitle title='音频存储与回收' description='查看空间水位、回收候选和受保护的章节音频。'
      actions={<a className='pbs-admin-button' href='#audio-jobs'>查看音频库存</a>} />
    <div className='pbs-admin-actions' style={{ marginBottom: 16 }}>
      <button type='button' className='pbs-admin-button' disabled={loading || mutation.busy} onClick={() => void refresh()}>刷新存储</button>
      {mutation.busy && <p role='status' className='pbs-admin-caption'>正在执行回收…</p>}
    </div>
    <AudioFeedback loading={loading} error={mutation.error || error} />
    {result && <section className='pbs-admin-panel pbs-admin-stack' aria-label='回收结果' style={{ marginBottom: 16 }}>
      <h2>回收结果</h2>
      <p role='status'>实际释放 {audioBytes(result.reclaimed_bytes)} · 已回收 {result.reclaimed.length} 个章节版本 · 距当次目标还差 {audioBytes(result.remaining_target_bytes)}</p>
      {!!result.reclaimed.length && <details>
        <summary>查看已回收章节</summary>
        <AdminTable headings={['书籍 / 版本', '章节']}>
          {result.reclaimed.map((chapter) => <tr key={audioChapterKey(chapter)}>
            <td><AudioBookRef version={chapter} title={bookNames.get(chapter.book_id)} /></td>
            <td>第 {chapter.chapter_ordinal} 章</td>
          </tr>)}
        </AdminTable>
      </details>}
    </section>}
    {data && <>
      <Watermarks usage={data.usage} target={data.target_bytes} reclaimable={data.reclaimable_bytes} />
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>近 30 天分角色音频取用</h2>
        <p>共享命中 {data.usage.playback_30_days.shared_requests.toLocaleString('zh-CN')} 次 · 实时响应 {data.usage.playback_30_days.live_requests.toLocaleString('zh-CN')} 次</p>
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>回收候选</h2>
        {data.candidates.length || data.usage.orphan_bytes ? <AdminTable headings={['书籍 / 版本', '范围', '入选依据', '预计释放']}>
          {data.usage.orphan_bytes > 0 && <tr>
            <td>共享音频存储</td><td>无引用文件</td><td>当前无引用或在途租约</td><td>{audioBytes(data.usage.orphan_bytes)}</td>
          </tr>}
          {data.candidates.map((chapter) => <tr key={audioChapterKey(chapter)}>
            <td><AudioBookRef version={chapter} title={bookNames.get(chapter.book_id)} /></td>
            <td>第 {chapter.chapter_ordinal} 章</td><td>{candidateReasons[chapter.reason]}</td>
            <td>{audioBytes(chapter.reclaimable_bytes)}</td>
          </tr>)}
        </AdminTable> : <AdminEmpty>当前没有回收候选。</AdminEmpty>}
        {(data.usage.orphan_bytes > 0 || data.candidates.length > 0) && <ConfirmAction
          label='回收音频' confirm='确认回收' disabled={disabled} onConfirm={() => mutation.run(async () => {
            setResult(await api.adminAudioCleanup());
            await refresh();
          }, '')}>
          执行回收？服务端会按执行时的空间和保护状态重新选取候选。回收后，缺少的音频可按需补齐。
        </ConfirmAction>}
      </section>
      <section className='pbs-admin-panel pbs-admin-stack'>
        <h2>受保护的音频</h2>
        {data.protected.length ? <AdminTable headings={['书籍 / 版本', '章节', '保护原因']}>
          {data.protected.map((chapter) => <tr key={audioChapterKey(chapter)}>
            <td><AudioBookRef version={chapter} title={bookNames.get(chapter.book_id)} /></td>
            <td>第 {chapter.chapter_ordinal} 章</td><td>{protectionReasons[chapter.reason]}</td>
          </tr>)}
        </AdminTable> : <AdminEmpty>当前没有受保护的章节音频。</AdminEmpty>}
      </section>
    </>}
  </>;
}
