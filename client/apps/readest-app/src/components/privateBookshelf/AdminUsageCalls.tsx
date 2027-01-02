import { Button, Input, Select } from '@headlessui/react';
import { useCallback, useRef, useState } from 'react';
import type { AiUsageCall, PrivateBookshelfApi, TtsAccount, TtsUsageAttempt } from '@/services/privateBookshelf';
import { AiFeedback, aiReason, useAiRead } from './AdminAiState';
import { taskReason } from './AdminAudioUi';
import { quantity, utcTime } from './AdminProviderUsage';
import { ProviderPage, ProviderPanel, ProviderRow, decodeProviderId, usageHref } from './AdminProviderUi';
import { ttsProviderLabel } from './AdminTtsAccountEditor';
import { useAdminMobile } from './AdminMobile';
import { useUsageFeed, type UsageRow } from './AdminUsageFeed';
import { AdminUsageMobile, type UsagePosition } from './AdminUsageMobile';
import { currentPeriod, UsagePeriodFields, usageQuery, type PeriodProps } from './AdminUsagePeriod';

const statuses = { pending: '处理中', succeeded: '成功', rejected: '供应商拒绝', uncertain: '结果未知' };
const sources = { immediate: '即时朗读', background: '后台生产', preview: '试听' };
const budgets = { personal: '个人', public: '书库', admin: '管理' };
const usageFilterPattern = String.raw`(?=.*\S)[^\x00-\x1f\x7f]+`;
const providers = ['azure', 'fish', 'speechify', 'qwen', 'mock'];
type Scope = { kind: 'ai' | 'tts'; id: string };
type Filters = Partial<Record<'account' | 'book_id' | 'status' | 'source' | 'provider' | 'group_id' | 'plugin_id' | 'operation', string>>;
type Props = PeriodProps & {
  api: PrivateBookshelfApi; base: string; scope?: Scope; book?: string; detail?: string;
};

function Filter({ label, value, options, disabled, change }: {
  label: string; value?: string; options: Map<string, string>; disabled?: boolean; change: (value?: string) => void;
}) {
  return <label className='pbs-admin-field'>{label}
    <Select disabled={disabled} value={value == null ? '' : `value:${value}`}
      onChange={(event) => change(event.target.value ? event.target.value.slice(6) : undefined)}>
      <option value=''>全部{label}</option>
      {value != null && !options.has(value) && <option value={`value:${value}`}>{value}</option>}
      {[...options].map(([id, title]) => <option key={id} value={`value:${id}`}>{title}</option>)}
    </Select>
  </label>;
}

function CallDetails({ back, status, fields, href, warning, error }: {
  back: string; status: string; fields: string[][]; href?: string; warning?: boolean; error?: string | null;
}) {
  return <ProviderPage title='调用详情' back={back}>
    <ProviderPanel>
      <strong style={{ color: warning ? 'var(--admin-red)' : 'var(--admin-green)' }}>{status}</strong>
      <dl>{fields.map(([label, value]) => <div key={label} className='pv-kv'><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {error && <small>{error === 'canceled' ? '播放已取消。' : aiReason(error, '供应商请求失败。')}</small>}
      {status === statuses.uncertain && <p className='pbs-admin-message'>请求可能已经计费，请核对供应商读数。</p>}
      {href && <ProviderRow title='查看账号额度' href={href} />}
    </ProviderPanel>
  </ProviderPage>;
}

const aiCallSources: Record<AiUsageCall['source'], string> = {
  chapter_analysis: '章节分析', reading_supplement: '朗读补充分析', analysis_unknown: '分析请求',
  connection_test: '连接测试', voice_tag_classification: '音色标签分类', character_brief: '人物简报', plugin: '插件',
};
const aiCallStatuses: Record<AiUsageCall['status'], string> = {
  unknown: '历史记录', succeeded: '成功', failed: '失败', canceled: '已取消',
};
function isAiSource(source?: string) {
  return source === 'ai' || (source !== undefined && Object.hasOwn(aiCallSources, source));
}
function callSource(row: AiUsageCall) {
  return [aiCallSources[row.source], row.plugin_id, row.operation].filter(Boolean).join(' · ');
}
function token(value: number | null) { return value == null ? '供应商未返回' : quantity(value); }

function AnalysisDetails({ row, account, back }: { row: AiUsageCall; account: string; back: string }) {
  return <CallDetails back={back} status={aiCallStatuses[row.status]} warning={row.status === 'failed'}
    href={usageHref('ai', row.account_id)} error={row.error} fields={[
      ['请求编号', row.id], ['请求时间（UTC）', utcTime(row.at)], ['实际账号', account], ['模型', row.model_id],
      ['请求类型', aiCallSources[row.source]],
      ...(row.source === 'plugin' ? [['插件 ID', row.plugin_id ?? '—'], ['操作', row.operation ?? '未记录']] : []),
      ['关联任务', row.job_id ?? '—'], ['书籍', row.book_id ?? '—'],
      ['章节', row.chapter_id ?? '—'], ['调用次数', quantity(row.calls)],
      ['输入 Token', token(row.input_tokens)], ['输出 Token', token(row.output_tokens)], ['总 Token', token(row.total_tokens)],
      ['记录粒度', row.granularity === 'call' ? '单次调用' : '合并记录'],
    ]} />;
}

function voiceName(attempt: TtsUsageAttempt, account?: TtsAccount) {
  return account?.voices.find((voice) => voice.id === attempt.voice_id)?.label ?? attempt.voice_id;
}

const synthesisFailureScopes: Readonly<Record<string, string>> = {
  input: '输入内容或请求参数',
  voice: '音色',
  model: '合成模型',
  account: '供应商账号',
  provider: '语音供应商',
  network: '网络连接',
  storage: '音频存储',
};

const synthesisFailureDetails: Readonly<Record<string, string>> = {
  media_type: '响应的媒体类型不符合要求',
  empty: '响应内容为空',
  too_large: '响应内容超过大小限制',
  text_response: '供应商返回了文本内容',
  wave_header: 'WAV 音频文件头无效',
  riff_size: 'WAV 文件声明的长度与实际长度不符',
  format: '音频格式不符合要求',
  sample_rate: '音频采样率不符合要求',
  byte_rate: '音频字节率不符合要求',
  chunk_size: 'WAV 数据块长度异常',
  pcm_data: 'PCM 音频数据无效',
  missing_data: 'WAV 文件缺少音频数据',
  json: 'JSON 响应格式无效',
  base64: 'Base64 音频数据无效',
  encoding: '音频编码不符合要求',
  container: '音频容器格式不符合要求',
  dns: '域名解析失败',
  connect: '无法建立网络连接',
  tls: 'TLS 安全连接失败',
  timeout: '请求超时',
  connection_reset: '网络连接被重置',
  network: '网络通信失败',
  body_read: '读取响应内容失败',
  http: 'HTTP 响应状态异常',
};

function synthesisDiagnostic(value: string | null | undefined, labels: Readonly<Record<string, string>>) {
  if (!value) return '—';
  return Object.hasOwn(labels, value) ? labels[value]! : value;
}

function SynthesisDetails({ row, account, book, group, back }: {
  row: TtsUsageAttempt; account?: TtsAccount; book: string; group?: string; back: string;
}) {
  return <CallDetails back={back} status={statuses[row.status]} warning={row.status === 'uncertain' || row.status === 'rejected'}
    href={account && usageHref('tts', account.id)} fields={[
      ['请求编号', row.id], ['请求时间（UTC）', utcTime(row.started_at)], ['书籍', book],
      ['请求来源', row.source ? sources[row.source] : '历史记录'],
      ...(row.budget ? [['预算', budgets[row.budget]]] : []),
      ['实际账号', account?.label ?? (row.account_id.startsWith('legacy:') ? '默认账号' : row.account_id)],
      ['供应商', row.provider ? ttsProviderLabel(row.provider) : '未知'], ['模型 / 音色', voiceName(row, account)],
      ['音色组', group ?? row.group_id ?? '—'], ['请求字符', quantity(row.requested_chars)],
      ['HTTP 状态', quantity(row.upstream_status)], ['耗时', quantity(row.latency_ms, 'ms')],
      ['失败范围', synthesisDiagnostic(row.failure_scope, synthesisFailureScopes)],
      ['具体原因', synthesisDiagnostic(row.failure_detail, synthesisFailureDetails)],
      ['错误码', row.error ?? '—'],
      ...(row.error ? [['错误说明', row.error === 'canceled' ? '播放已取消。' : taskReason(row.error, true)]] : []),
    ]} />;
}

export function AdminUsageCalls({ api, base, scope, book, detail, period, change }: Props) {
  const [filters, setFilters] = useState<Filters>({ book_id: book });
  const mobile = useAdminMobile();
  const position = useRef<UsagePosition | undefined>(undefined);
  const selected = scope ? `${scope.kind}:${scope.id}` : filters.account;
  const aiOnly = selected?.startsWith('ai:') || isAiSource(filters.source);
  const [expanded, setExpanded] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [legacyPeriod, setLegacyPeriod] = useState({ ...period, month: '' });
  const range = book ? legacyPeriod : period;
  const ai = useAiRead(useCallback(async () => scope?.kind === 'tts' ? [] : api.adminAiAccounts(), [api, scope?.kind]),
    '暂时无法读取分析用量。');
  const tts = useAiRead(useCallback(async () => {
    if (scope?.kind === 'ai') return null;
    const [catalog, books, groups] = await Promise.all([api.adminTtsAccounts(), api.adminBooks(), api.adminVoiceGroups()]);
    return { accounts: catalog.accounts, books, groups };
  }, [api, scope?.kind]), '暂时无法读取合成账号或书籍。');
  const { status, source, book_id, provider, group_id } = filters;
  const ttsQuery = usageQuery(range, {
    account_id: selected?.startsWith('tts:') ? selected.slice(4) : undefined,
    status, source, book_id, provider, group_id,
  });
  const aiAccounts = new Map(ai.data?.map((item) => [item.id, item.label]));
  const accounts = new Map(tts.data?.accounts.map((item) => [item.id, item]));
  const books = new Map(tts.data?.books.map((item) => [item.id, item.title]));
  const groups = new Map(tts.data?.groups.map((item) => [item.id, item.label]));
  const bookName = (row: TtsUsageAttempt) => row.book_id ? books.get(row.book_id) ?? row.book_id : '未归属';
  const includeAi = aiOnly || (!selected?.startsWith('tts:') && !status && book_id === undefined &&
    provider === undefined && group_id === undefined && !source);
  const aiQuery = usageQuery(range, {
    account_id: selected?.startsWith('ai:') ? selected.slice(3) : undefined,
    source: source === 'ai' ? undefined : source, status,
    plugin_id: source === 'plugin' ? filters.plugin_id || undefined : undefined,
    operation: source === 'plugin' ? filters.operation || undefined : undefined,
  });
  const feed = useUsageFeed(api, includeAi ? aiQuery : '', aiOnly ? '' : ttsQuery, detail);
  const attempts = feed.rows.flatMap(entry => entry.kind === 'tts' ? [entry.row] : []);
  const aiDetail = useAiRead(useCallback(async () => detail?.startsWith('ai/')
    ? api.adminAiUsageCall(decodeProviderId(detail.slice(3))) : null, [api, detail]), '暂时无法读取 AI 调用详情。');
  const loading = ai.loading || tts.loading || [feed.ai, feed.tts].some(item => item.loading && !item.requested.length);
  const error = ai.error || tts.error || feed.ai.error || feed.tts.error || !ttsQuery;
  if (detail) {
    const [kind, encoded] = detail.split('/');
    const id = decodeProviderId(encoded);
    const attempt = attempts.find((item) => item.id === id);
    const isAi = kind === 'ai';
    const reading = isAi ? aiDetail.loading : feed.tts.loading && !feed.tts.requested.length;
    if (isAi && aiDetail.data && aiDetail.data.id === id) return <AnalysisDetails back={base} row={aiDetail.data} account={aiAccounts.get(aiDetail.data.account_id) ?? aiDetail.data.account_id} />;
    if (kind === 'tts' && attempt) return <SynthesisDetails back={base} row={attempt} account={accounts.get(attempt.account_id)}
      book={bookName(attempt)} group={attempt.group_id ? groups.get(attempt.group_id) : undefined} />;
    return <ProviderPage title='调用详情' back={base}>
      <AiFeedback error={isAi ? aiDetail.error : feed.tts.error} retry={() => isAi ? void aiDetail.refresh() : feed.retry('tts')} />
      <p role='status'>{reading ? '正在读取…' : '调用记录不可用'}</p>
      <ProviderRow title='查看调用明细' href={base} />
    </ProviderPage>;
  }
  const accountOptions = new Map<string, string>();
  for (const [id, label] of aiAccounts) accountOptions.set(`ai:${id}`, `分析 · ${label}`);
  for (const [id, item] of accounts) accountOptions.set(`tts:${id}`, `合成 · ${item.label}`);
  const providerOptions = new Map([['', '供应商未知'], ...providers.map((id): [string, string] => [id, ttsProviderLabel(id)])]);
  for (const attempt of attempts) {
    if (!accounts.has(attempt.account_id)) accountOptions.set(`tts:${attempt.account_id}`, attempt.account_id);
    if (attempt.book_id && !books.has(attempt.book_id)) books.set(attempt.book_id, attempt.book_id);
    if (attempt.group_id && !groups.has(attempt.group_id)) groups.set(attempt.group_id, attempt.group_id);
    if (attempt.provider && !providerOptions.has(attempt.provider)) providerOptions.set(attempt.provider, ttsProviderLabel(attempt.provider));
  }
  function setPeriod(next: typeof period) {
    (book ? setLegacyPeriod : change)(next);
  }
  function filter(field: keyof Filters, value?: string) {
    if (field === 'account') setFilters({ account: value });
    else if (field === 'source' && (aiOnly || isAiSource(value))) {
      const keepStatus = aiOnly && (selected?.startsWith('ai:') || isAiSource(value));
      setFilters({ account: selected, source: value, status: keepStatus ? status : undefined });
    } else setFilters({ ...filters, [field]: value });
  }
  const totals = feed.ttsSummary;
  const aiSummary = feed.aiSummary;
  const aiCallsCount = (aiSummary?.detailed.calls ?? 0) + (aiSummary?.analysis_batches.calls ?? 0);
  const calls = aiCallsCount + (totals?.requests ?? attempts.length);
  const tokens = (aiSummary?.detailed.total_tokens ?? 0) + (aiSummary?.analysis_batches.total_tokens ?? 0);
  const chars = totals?.chars ?? attempts.reduce((sum, row) => sum + row.requested_chars, 0);
  function renderRow(entry: UsageRow) {
    const { kind, row } = entry;
    const href = `${base}/detail/${kind}/${encodeURIComponent(row.id)}`;
    return kind === 'ai' ? <ProviderRow key={href} href={href}
      title={`${row.model_id} · ${callSource(row)} · ${aiCallStatuses[row.status]}`}
      sub={`${utcTime(row.at)} · ${row.total_tokens == null ? 'Token 未返回' : `${quantity(row.total_tokens)} Token`} · ${aiAccounts.get(row.account_id) ?? row.account_id}`} />
      : <ProviderRow key={href} href={href} title={`${voiceName(row, accounts.get(row.account_id))} · ${statuses[row.status]}`}
        sub={`${utcTime(row.started_at)} · ${row.source ? `${sources[row.source]} · ` : ''}${quantity(row.requested_chars)} 字符 · ${bookName(row)}`} />;
  }
  const sourceOptions = new Map<string, string>(selected?.startsWith('ai:') ? [] : Object.entries(sources));
  if (!selected?.startsWith('tts:')) {
    if (!selected?.startsWith('ai:')) sourceOptions.set('ai', 'AI 调用');
    for (const [id, label] of Object.entries(aiCallSources)) sourceOptions.set(id, label);
  }
  const statusOptions = new Map<string, string>(Object.entries(aiOnly ? aiCallStatuses : statuses));
  const summary = [selected && accountOptions.get(selected), status && statusOptions.get(status),
    book_id === '' ? '未归属' : book_id && books.get(book_id), source && sourceOptions.get(source),
    provider !== undefined && providerOptions.get(provider), group_id !== undefined && groups.get(group_id),
    filters.plugin_id, filters.operation].filter(Boolean).join(' · ');
  return <ProviderPage title='调用明细' back={scope ? usageHref(scope.kind, scope.id) : '#tts-usage'}>
    <ProviderPanel>
      <div className='pv-filters'>
        <UsagePeriodFields period={range} change={setPeriod} />
      </div>
      {mobile && <Button className='pbs-admin-button' aria-expanded={showFilters}
        style={{ maxWidth: '100%' }} onClick={() => setShowFilters(value => !value)}>
        <span className='truncate'>{showFilters ? '收起筛选' : '筛选调用'}{summary && ' · ' + summary}</span>
      </Button>}
      <div hidden={mobile && !showFilters}>
        <div className='pv-filters'>
          <Filter label='账号' value={selected} options={accountOptions} disabled={!!scope} change={(value) => filter('account', value)} />
          <Filter label='状态' value={status} options={statusOptions} change={(value) => filter('status', value)} />
          {!aiOnly && <Filter label='书籍' value={book_id} options={new Map([['', '未归属'], ...books])} change={(value) => filter('book_id', value)} />}
          <Filter label='来源' value={source} options={sourceOptions} change={(value) => filter('source', value)} />
        </div>
        {source === 'plugin' && <form className='pv-filters' onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setFilters({ ...filters, plugin_id: String(data.get('plugin_id')), operation: String(data.get('operation')) });
        }}>
          <label className='pbs-admin-field'>插件 ID
            <Input name='plugin_id' defaultValue={filters.plugin_id} maxLength={512} pattern={usageFilterPattern} placeholder='精确匹配' />
          </label>
          <label className='pbs-admin-field'>操作
            <Input name='operation' defaultValue={filters.operation} maxLength={512} pattern={usageFilterPattern} placeholder='精确匹配' />
          </label>
          <Button type='submit' className='pbs-admin-button'>筛选插件调用</Button>
        </form>}
        {!aiOnly && <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary>更多合成筛选</summary>
          <div className='pv-filters'>
            <Filter label='供应商' value={provider} options={providerOptions} change={(value) => filter('provider', value)} />
            <Filter label='音色组' value={group_id} options={new Map([['', '无音色组'], ...groups])} change={(value) => filter('group_id', value)} />
          </div>
        </details>}
      </div>
      <AiFeedback error={ai.error} retry={() => void ai.refresh()} />
      <AiFeedback error={tts.error} retry={() => void tts.refresh()} />
      <AiFeedback error={!ttsQuery ? '请选择有效的起止日期。' : ''} />
      <div className='pv-spread'>
        {loading ? <span role='status'>正在读取…</span> : <strong>{error ? '已读取' : '共'} {quantity(calls)} 次调用</strong>}
        <Button className='pbs-admin-button' onClick={() => { setFilters({}); setPeriod(currentPeriod()); feed.reset(); }}>重置筛选</Button>
      </div>
      {!loading && <small>{quantity(tokens)} Token · {quantity(chars)} 字符</small>}
      {mobile ? <AdminUsageMobile key={`${feed.ai.query}|${feed.tts.query}`} rows={feed.rows} position={position}
        render={renderRow} more={feed.canLoad ? () => feed.more() : undefined} />
        : feed.rows.filter(entry => entry.page === feed.page).map(renderRow)}
      {!selected?.startsWith('tts:') && <small>AI 明细只展示账本中的真实请求。供应商未返回的 Token 保留为空，历史合并记录会标注记录粒度。</small>}
      {feed.ai.error && <AiFeedback error={`AI · ${feed.ai.error}`} retry={() => feed.retry('ai')} />}
      {feed.tts.error && <AiFeedback error={`语音合成 · ${feed.tts.error}`} retry={() => feed.retry('tts')} />}
      {feed.loading && !loading && <p role='status'>正在读取更多调用…</p>}
      {!calls && !loading && !error && <p>此范围内暂无调用。</p>}
      {!mobile && (feed.page > 0 || feed.hasNext) && <div className='pbs-admin-actions'>
        <Button className='pbs-admin-button' disabled={feed.loading || !feed.page} onClick={() => feed.more(feed.page - 1)}>上一页</Button>
        <span>第 {feed.page + 1} 页</span>
        <Button className='pbs-admin-button' disabled={feed.loading || !feed.hasNext || !!feed.ai.error || !!feed.tts.error} onClick={() => feed.more(feed.page + 1)}>下一页</Button>
      </div>}
    </ProviderPanel>
  </ProviderPage>;
}
