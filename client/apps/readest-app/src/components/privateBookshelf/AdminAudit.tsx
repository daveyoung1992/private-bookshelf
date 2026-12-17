import { useEffect, useId, useState, type FormEvent } from 'react';
import {
  ApiError, type AuditCategory, type AuditFilters, type AuditOutcome, type AuditPage, type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { AiTime, aiError } from './AdminAiState';
import { AdminEmpty, AdminStatus, AdminTable, AdminTitle } from './AdminUi';

type PageRequest = { filters: Omit<AuditFilters, 'cursor' | 'limit'>; cursors: string[] };
type ReadResult = { api: PrivateBookshelfApi; request: PageRequest } & (
  { page: AuditPage; error?: never } | { page?: never; error: string }
);

const categories = {
  account: '账号与权限',
  books: '书库',
  ai: 'AI 人物分析',
  tts: 'TTS 与音频',
  system: '系统',
} satisfies Record<AuditCategory, string>;

const outcomes = {
  success: '成功',
  denied: '拒绝',
  failure: '失败',
} satisfies Record<AuditOutcome, string>;

const actionLabels: Readonly<Record<string, string>> = {
  'auth.login': '登录',
  'auth.refresh': '续期会话',
  'admin.user.create': '创建成员',
  'admin.user.update': '更新成员',
  'book.denied': '访问书籍被拒绝',
  'admin.book.create': '创建书籍',
  'admin.book.update': '更新书籍',
  'admin.book.disable': '下架书籍',
  'admin.book.delete_permanent': '永久删除书籍',
  'admin.book.cover.update': '更新封面',
  'admin.book.cover.remove': '移除封面',
  'admin.book.version.download': '下载书籍版本',
  'admin.book.content.download': '下载当前正文',
  'admin.import.upload': '上传 TXT',
  'admin.import.preview': '预览 TXT 导入',
  'admin.import.confirm': '确认 TXT 入库',
  'admin.import.revise': '上传 TXT 修订',
  'admin.import.publish_revision': '发布 TXT 修订',
  'admin.import.restore_version': '恢复 TXT 版本',
  'admin.epub.upload': '上传电子书',
  'admin.epub.preview': '预览电子书导入',
  'admin.epub.confirm': '确认电子书入库',
  'admin.epub.revise': '创建电子书清理草稿',
  'admin.epub.publish_revision': '发布电子书修订',
  'admin.epub.restore_version': '恢复电子书版本',
  'analysis.ensure': '请求人物分析',
  'analysis.retry': '重试人物分析',
  'admin.ai.account.create': '创建 AI 账号',
  'admin.ai.account.update': '更新 AI 账号',
  'admin.ai.account.test': '测试 AI 账号',
  'admin.ai.model.create': '创建 AI 模型',
  'admin.ai.model.update': '更新 AI 模型',
  'admin.ai.settings.update': '更新 AI 设置',
  'admin.ai.book.policy': '更新书籍分析策略',
  'admin.ai.job.start': '启动人物分析任务',
  'admin.ai.result.save': '保存人物分析草稿',
  'admin.ai.result.publish': '发布人物分析结果',
  'cast.update': '更新配音绑定',
  'tts.speak': '合成语音',
  'tts.denied': '语音合成被拒绝',
  'admin.tts.account.create': '创建 TTS 账号',
  'admin.tts.account.update': '更新 TTS 账号',
  'admin.tts.voice.create': '创建音色',
  'admin.tts.voice.update': '更新音色',
  'admin.tts.voice.preview': '试听音色',
  'admin.tts.cast.preview': '试听角色配音',
  'admin.tts.cast.regenerate': '重新生成角色配音',
  'admin.tts.cast.draft': '保存配音草稿',
  'admin.tts.cast.publish': '发布角色配音',
  'tts.cast.auto_publish': '自动发布默认配音',
  'admin.tts.audio_job.create': '创建音频任务',
  'admin.tts.inventory.pause': '暂停自动补货',
  'admin.tts.inventory.resume': '恢复自动补货',
  'admin.tts.audio_storage.cleanup': '回收共享音频存储',
  'usage.read': '查看用量',
  'audit.read': '查看操作记录',
};

const PAGE_SIZE = 25;

function localDayBoundary(value: string, endOfDay = false) {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00`);
  if (endOfDay) date.setHours(24, 0, 0, 0);
  return date;
}

export function AdminAudit({ api }: { api: PrivateBookshelfApi }) {
  const timezoneHintId = useId();
  const [request, setRequest] = useState<PageRequest>({ filters: {}, cursors: [] });
  const [result, setResult] = useState<ReadResult>();
  const [dateError, setDateError] = useState('');
  const current = result?.request === request && result.api === api ? result : undefined;
  const { page, error } = current ?? {};
  const loading = !current;
  const pageNumber = request.cursors.length + 1;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api.adminAudit({
      ...request.filters,
      cursor: request.cursors.at(-1),
      limit: PAGE_SIZE,
    }, signal).then((response) => {
      if (!signal.aborted) setResult({ api, request, page: response });
    }).catch((failure: unknown) => {
      if (!signal.aborted) {
        const error = failure instanceof ApiError && failure.status === 404
          ? '操作记录暂不可用。'
          : aiError(failure, '暂时无法读取操作记录，请重试。');
        setResult({ api, request, error });
      }
    });
    return () => controller.abort();
  }, [api, request]);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const from = localDayBoundary(String(form.get('from') ?? ''));
    const to = localDayBoundary(String(form.get('to') ?? ''), true);
    if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
      setDateError('请输入有效的日期。');
      return;
    }
    if (from && to && from >= to) {
      setDateError('开始日期须早于或等于结束日期。');
      return;
    }
    setDateError('');
    setRequest({
      filters: {
        category: (form.get('category') || undefined) as AuditCategory | undefined,
        outcome: (form.get('outcome') || undefined) as AuditOutcome | undefined,
        query: String(form.get('query') ?? '').trim() || undefined,
        from: from?.toISOString(),
        to: to?.toISOString(),
      },
      cursors: [],
    });
  }

  function nextPage() {
    const cursor = page?.next_cursor;
    if (!cursor) return;
    setRequest({ ...request, cursors: [...request.cursors, cursor] });
  }

  return <>
    <AdminTitle title='操作记录' actions={
      <button type='button' className='pbs-admin-button' onClick={() => setRequest({ ...request, cursors: [] })}>刷新</button>
    } />
    <section className='pbs-admin-panel pbs-admin-stack' data-testid='admin-audit'>
      <form className='pbs-admin-stack' onSubmit={applyFilters}>
        <div className='pbs-admin-form-grid'>
          <label className='pbs-admin-field' style={{ gridColumn: '1 / -1' }}>搜索操作记录
            <input type='search' name='query' maxLength={120} placeholder='账号名、操作代码或目标 ID' />
          </label>
          <label className='pbs-admin-field'>操作分组
            <select name='category'>
              <option value=''>全部分组</option>
              {Object.entries(categories).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className='pbs-admin-field'>操作结果
            <select name='outcome'>
              <option value=''>全部结果</option>
              {Object.entries(outcomes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className='pbs-admin-field'>开始日期
            <input type='date' name='from' aria-describedby={timezoneHintId} />
          </label>
          <label className='pbs-admin-field'>结束日期
            <input type='date' name='to' aria-describedby={timezoneHintId} />
          </label>
        </div>
        <p id={timezoneHintId} className='pbs-admin-caption'>日期筛选与记录时间均使用设备本地时区，起止日期均包含当天。</p>
        {dateError && <p role='alert' className='pbs-admin-message error'>{dateError}</p>}
        <button type='submit' className='pbs-admin-button primary'>应用筛选</button>
      </form>
      {loading && <p role='status'>正在读取操作记录…</p>}
      <div className='pbs-admin-stack' aria-busy={loading} hidden={loading}>
        {error && <div className='pbs-admin-stack'>
          <p role='alert' className='pbs-admin-message error'>{error}</p>
          <button type='button' className='pbs-admin-button' onClick={() => setRequest({ ...request })}>重试</button>
        </div>}
        {page && (page.entries.length ? <AdminTable headings={['时间 ↓', '操作者', '操作', '目标 ID', '结果', '详情']}>
          {page.entries.map((entry) => <tr key={entry.id} data-testid='audit-row' data-audit-id={entry.id}>
            <td style={{ whiteSpace: 'nowrap' }}><AiTime value={entry.at} /></td>
            <td>{entry.actor_username || entry.actor_id || '—'}
              {entry.actor_username && entry.actor_id && <><br /><small>{entry.actor_id}</small></>}
            </td>
            <td>{Object.hasOwn(actionLabels, entry.action)
              ? <>{actionLabels[entry.action]}<br /><small>{entry.action}</small></>
              : entry.action}
            </td>
            <td>{entry.target ?? '—'}</td>
            <td><AdminStatus active={entry.outcome === 'success'}>{outcomes[entry.outcome]}</AdminStatus></td>
            <td>{entry.detail ?? '—'}</td>
          </tr>)}
        </AdminTable> : <AdminEmpty>没有符合条件的操作记录。</AdminEmpty>)}
      </div>
      <nav className='pbs-admin-actions' aria-label='操作记录分页'>
        <button type='button' className='pbs-admin-button' disabled={loading || pageNumber === 1}
          onClick={() => setRequest({ ...request, cursors: request.cursors.slice(0, -1) })}>上一页</button>
        <span role='status' data-testid='audit-page'>第 {pageNumber} 页</span>
        <button type='button' className='pbs-admin-button' disabled={!page?.next_cursor} onClick={nextPage}>下一页</button>
      </nav>
    </section>
  </>;
}
