import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  ApiError, type AuditCategory, type AuditEntry, type AuditFilters, type AuditOutcome, type AuditPage, type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { AiTime, aiError } from './AdminAiState';
import { TaskRows, useTaskMobile } from './AdminAudioUi';
import { AdminEmpty, AdminStatus, AdminTitle } from './AdminUi';
import { downloadRecordJson, RecordPage } from './AdminRecordUi';

type PageRequest = { filters: Omit<AuditFilters, 'cursor' | 'limit'>; cursors: string[] };
type ReadResult = { api: PrivateBookshelfApi; request: PageRequest } & (
  { page: AuditPage; error?: never; denied?: never } | { page?: never; error: string; denied: boolean }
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

export function auditActionLabel(action: string) {
  return actionLabels[action] ?? action;
}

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
  'admin.book.version.download': '下载正文',
  'admin.book.content.download': '下载当前正文',
  'admin.import.upload': '上传 TXT',
  'admin.import.preview': '预览 TXT 导入',
  'admin.import.confirm': '确认 TXT 入库',
  'admin.import.revise': '上传替换正文',
  'admin.import.publish_revision': '更新 TXT 正文',
  'admin.import.restore_version': '恢复历史正文',
  'admin.epub.upload': '上传电子书',
  'admin.epub.preview': '预览电子书导入',
  'admin.epub.confirm': '确认电子书入库',
  'admin.epub.revise': '创建电子书清理草稿',
  'admin.epub.publish_revision': '更新电子书正文',
  'admin.epub.restore_version': '恢复历史正文',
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
  'admin.tts.audio.delete': '删除本章音频',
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

function actionLabel(action: string) {
  return Object.hasOwn(actionLabels, action) ? actionLabels[action] : action;
}

function AuditRow({ entry }: { entry: AuditEntry }) {
  return <article role='listitem' data-testid='audit-row' data-audit-id={entry.id}
    aria-label={`${actionLabel(entry.action)} · ${outcomes[entry.outcome]}`} className='pbs-admin-stack'
    style={{ gap: 5, padding: '10px 0', borderBottom: '1px solid var(--admin-line)' }}>
    <div className='pbs-admin-actions' style={{ justifyContent: 'space-between' }}>
      <h3>{actionLabel(entry.action)}</h3>
      <AdminStatus active={entry.outcome === 'success'} warning={entry.outcome !== 'success'}>{outcomes[entry.outcome]}</AdminStatus>
    </div>
    <small>{entry.actor_username || entry.actor_id || '—'} · <AiTime value={entry.at} />
      {entry.target && <> · 目标 ID：{entry.target}</>}</small>
    {entry.detail && <p>{entry.detail}</p>}
    <small>{entry.action}{entry.actor_username && entry.actor_id ? ` · ${entry.actor_id}` : ''}</small>
  </article>;
}

export function AdminAudit({ api }: { api: PrivateBookshelfApi }) {
  const timezoneHintId = useId();
  const dateErrorId = useId();
  const [invalidField, setInvalidField] = useState('');
  const exportHintId = useId();
  const mobile = useTaskMobile();
  const position = useRef({ top: 0 });
  const [previous, setPrevious] = useState<{ api: PrivateBookshelfApi; entries: AuditEntry[] }>();
  const [request, setRequest] = useState<PageRequest>({ filters: {}, cursors: [] });
  const [result, setResult] = useState<ReadResult>();
  const [dateError, setDateError] = useState('');
  const [exportMessage, setExportMessage] = useState('');
  const current = result?.request === request && result.api === api ? result : undefined;
  const { page, error } = current ?? {};
  const loading = !current;
  const pageNumber = request.cursors.length + 1;
  const entries = mobile && !current?.denied
    ? [...new Map([...(previous?.api === api ? previous.entries : []), ...(page?.entries ?? [])].map((entry) => [entry.id, entry])).values()]
    : page?.entries ?? [];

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
        const denied = failure instanceof ApiError && [401, 403, 404].includes(failure.status);
        if (denied) setPrevious(undefined);
        setResult({ api, request, error, denied });
      }
    });
    return () => controller.abort();
  }, [api, request]);

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const invalid = (name: string, message: string) => {
      const field = event.currentTarget.querySelector<HTMLInputElement>(`input[name="${name}"]`);
      field?.closest('details')?.setAttribute('open', '');
      setInvalidField(name);
      setDateError(message);
      field?.focus({ preventScroll: true });
      requestAnimationFrame(() => field?.scrollIntoView?.({ block: 'center' }));
    };
    const from = localDayBoundary(String(form.get('from') ?? ''));
    const to = localDayBoundary(String(form.get('to') ?? ''), true);
    if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
      invalid(from && !Number.isFinite(from.getTime()) ? 'from' : 'to', '请输入有效的日期。');
      return;
    }
    if (from && to && from >= to) {
      invalid('from', '开始日期须早于或等于结束日期。');
      return;
    }
    setDateError('');
    setExportMessage('');
    setPrevious(undefined);
    position.current.top = 0;
    const search = String(form.get('query') ?? '').trim();
    const action = Object.entries(actionLabels).find(([, label]) => label === search)?.[0];
    setRequest({
      filters: {
        category: (form.get('category') || undefined) as AuditCategory | undefined,
        outcome: (form.get('outcome') || undefined) as AuditOutcome | undefined,
        query: action || search || undefined,
        from: from?.toISOString(),
        to: to?.toISOString(),
      },
      cursors: [],
    });
  }

  function nextPage(append: boolean) {
    const cursor = page?.next_cursor;
    if (!cursor || loading) return;
    if (!append) position.current.top = 0;
    setExportMessage('');
    setPrevious(append ? { api, entries } : undefined);
    setRequest({ ...request, cursors: [...request.cursors, cursor] });
  }

  return <RecordPage>
    <AdminTitle title='操作审计' actions={
      <button type='button' className='pbs-admin-button' disabled={loading} onClick={() => {
        setPrevious(undefined);
        setExportMessage('');
        position.current.top = 0;
        setRequest({ ...request, cursors: [] });
      }}>刷新</button>
    } />
    <section className='pbs-admin-panel pbs-admin-stack' data-testid='admin-audit'>
      <form className='pbs-admin-stack' onSubmit={applyFilters}>
        <div className='pbs-admin-toolbar' style={{ alignItems: 'end' }}>
          <label className='pbs-admin-field' style={{ flex: '1 1 200px' }}>搜索操作或对象
            <input type='search' name='query' maxLength={120} placeholder='账号名、操作名称或目标 ID' />
          </label>
          <button type='submit' className='pbs-admin-button primary'>搜索</button>
        </div>
        <details>
          <summary>高级筛选{(request.filters.category || request.filters.outcome || request.filters.from || request.filters.to) && <small> · 已启用</small>}</summary>
          <div className='pbs-admin-stack'>
            <div className='pbs-admin-form-grid'>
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
                <input type='date' name='from' onChange={() => setDateError('')}
                  aria-invalid={!!dateError && invalidField === 'from'}
                  aria-describedby={dateError ? dateErrorId : timezoneHintId} />
              </label>
              <label className='pbs-admin-field'>结束日期
                <input type='date' name='to' onChange={() => setDateError('')}
                  aria-invalid={!!dateError && invalidField === 'to'}
                  aria-describedby={dateError ? dateErrorId : timezoneHintId} />
              </label>
            </div>
            {dateError && <p id={dateErrorId} role='alert' className='pbs-admin-message error'>{dateError}</p>}
            <p id={timezoneHintId} className='pbs-admin-caption'>日期筛选与记录时间均使用设备本地时区，起止日期均包含当天。</p>
            <div className='pbs-admin-actions'>
              <button type='submit' className='pbs-admin-button'>应用筛选</button>
              <button type='reset' className='pbs-admin-button' onClick={() => {
                setDateError('');
                setPrevious(undefined);
                setExportMessage('');
                position.current.top = 0;
                setRequest({ filters: {}, cursors: [] });
              }}>重置筛选</button>
            </div>
          </div>
        </details>
      </form>
      {loading && !entries.length && <p role='status'>正在读取操作记录…</p>}
      <div className='pbs-admin-stack' aria-busy={loading}>
        {error && <div className='pbs-admin-stack'>
          <p role='alert' className='pbs-admin-message error'>{error}</p>
          <button type='button' className='pbs-admin-button' onClick={() => setRequest({ ...request })}>重试</button>
        </div>}
        {entries.length ? <div role='list' aria-label='操作记录列表'>
          {mobile && (entries.length > 6 || page?.next_cursor) ? <TaskRows items={entries} keyOf={(entry) => entry.id}
            estimate={130} position={position.current} more={page?.next_cursor ? () => nextPage(true) : undefined}
            render={(entry) => <AuditRow entry={entry} />} />
            : entries.map((entry) => <AuditRow key={entry.id} entry={entry} />)}
        </div> : page && <AdminEmpty>没有符合条件的操作记录。</AdminEmpty>}
        {loading && !!entries.length && <p role='status'>正在读取更多操作记录…</p>}
      </div>
      {!mobile && <nav className='pbs-admin-actions' aria-label='操作记录分页'>
        <button type='button' className='pbs-admin-button' disabled={loading || pageNumber === 1}
          onClick={() => {
            setPrevious(undefined);
            setExportMessage('');
            position.current.top = 0;
            setRequest({ ...request, cursors: request.cursors.slice(0, -1) });
          }}>上一页</button>
        <span role='status' data-testid='audit-page'>第 {pageNumber} 页</span>
        <button type='button' className='pbs-admin-button' disabled={loading || !page?.next_cursor}
          onClick={() => nextPage(false)}>下一页</button>
      </nav>}
      <button type='button' className='pbs-admin-button' style={{ width: '100%' }} disabled={loading || !!error || !entries.length}
        aria-describedby={exportHintId}
        onClick={() => {
          try {
            downloadRecordJson('audit.json', entries.map(({ id, at, actor_id, actor_username, action, target, outcome, detail }) =>
              ({ id, at, actor_id, actor_username, action, target, outcome, detail })));
            setExportMessage(`已导出当前读取的 ${entries.length} 条记录。`);
          } catch { setExportMessage('导出失败，请重试。'); }
        }}>导出当前记录</button>
      <small id={exportHintId}>导出当前已读取的 {entries.length} 条记录。</small>
      {exportMessage && <p role='status'>{exportMessage}</p>}
    </section>
  </RecordPage>;
}
