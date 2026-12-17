import { quotaTime } from '../tts/tts-quota.ts';
import { parseBalanceUrl, usageAmount, usageObject } from './balance-source.ts';
import { readUsageJson, UsageFetchError } from './transport.ts';
import type { ProviderUsageReading, UsageMetric, UsagePeriod, UsageWindow } from './types.ts';

const periodNames: Record<UsagePeriod, string> = {
  '1h': '1 小时', '5h': '5 小时', day: '日', week: '周', month: '月', other: '其他',
};

function windowPeriod(name: unknown): UsagePeriod {
  switch (typeof name === 'string' && name.trim().toLowerCase()) {
    case '1h': case '1 hour': case 'hourly': return '1h';
    case '5h': case '5 hours': return '5h';
    case '24h': case '1d': case '1 day': case 'daily': case 'day': return 'day';
    case '7d': case '7 days': case 'weekly': case 'week': return 'week';
    case '30d': case '30 days': case 'monthly': case 'month': return 'month';
    default: return 'other';
  }
}

function percent(value: unknown) {
  const number = usageAmount(value);
  return number !== undefined && number >= 0 && number <= 100 ? number : undefined;
}

function quotaWindows(payload: unknown) {
  const cards = usageObject(payload)?.data;
  if (!Array.isArray(cards)) throw new UsageFetchError('invalid_response');
  const windows: UsageWindow[] = [];
  let partial = false;
  const now = Date.now();
  for (const [account, raw] of cards.entries()) {
    const card = usageObject(raw);
    if (!Array.isArray(card?.windows)) { partial = true; continue; }
    if (card.error || card.readError) partial = true;
    for (const [index, item] of card.windows.entries()) {
      const span = usageObject(item);
      if (!span) { partial = true; continue; }
      const period = windowPeriod(span.name);
      const label = `账号 ${account + 1} · ${periodNames[period]}窗口 ${index + 1}`;
      // Go emits RFC3339Nano. quotaTime accepts millisecond precision.
      const reset = quotaTime(typeof span.resetsAt === 'string'
        ? span.resetsAt.replace(/(\.\d{3})\d{1,6}(?=Z|[+-])/u, '$1') : undefined);
      const remaining = percent(span.remaining);
      const used = percent(span.used) ?? (remaining === undefined ? undefined : 100 - remaining);
      const unread = card.error || card.readError || span.notReadSince || span.text || span.unlimited || span.balance != null
        || (span.resetsAt != null && (reset === null || reset <= now));
      const window: UsageWindow = { period, unit: 'percent', label };
      if (reset !== null) window.reset_at = new Date(reset).toISOString();
      if (!unread && used !== undefined) window.used_percent = used;
      else partial = true;
      windows.push(window);
    }
  }
  return { windows, partial };
}

async function dailySummary(read: (path: string) => Promise<unknown>) {
  let data = usageObject(await read('usage?period=24h'));
  // v0.1.5972 maps unsupported periods to 30d. Ask for its explicit local day.
  if (data?.period === '30d') data = usageObject(await read('usage?period=today'));
  if (!data || (data.period !== 'today' && data.period !== '24h')) throw new UsageFetchError('invalid_response');
  const when = data.period === 'today' ? '今日' : '近 24 小时';
  const metrics: UsageMetric[] = [];
  const calls = usageAmount(data.calls);
  const cost = usageAmount(data.cost);
  const unpriced = usageAmount(data.unpriced);
  if (calls !== undefined && Number.isSafeInteger(calls) && calls >= 0) {
    metrics.push({ id: 'calls', label: `用量网关${when}请求数`, value: calls, unit: 'requests', period: 'day' });
  }
  // A zero cost with unpriced calls gives no evidence that those calls were free.
  const priced = cost !== undefined && cost >= 0 && (cost > 0 || unpriced === 0);
  if (priced) metrics.push({ id: 'spend', label: `用量网关${when}已定价请求估算费用`, value: cost, currency: 'USD', period: 'day' });
  if (!metrics.length) throw new UsageFetchError('invalid_response');
  return { metrics, partial: !priced || unpriced !== 0 };
}

export function usageNamespace(): string {
  const value = process.env.PBS_USAGE_NAMESPACE || 'gateway';
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new UsageFetchError('invalid_response');
  return value;
}

export async function collectGatewayUsage(baseUrl: string, credential: string, signal?: AbortSignal): Promise<ProviderUsageReading> {
  const url = parseBalanceUrl(baseUrl);
  if (!url || !credential.trim()) throw new UsageFetchError(!url ? 'invalid_response' : 'auth');
  const root = url.replace(/\/+$/u, '').replace(/\/v1$/u, '');
  const read = (path: string) => readUsageJson(`${root}/v1/${usageNamespace()}/${path}`, {
    method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${credential}` },
  }, signal);
  const [quota, usage] = await Promise.allSettled([read('quotas?kept=1').then(quotaWindows), dailySummary(read)]);
  signal?.throwIfAborted();
  if (quota.status === 'rejected' && usage.status === 'rejected') throw quota.reason;
  const metrics: UsageMetric[] = [{ id: 'scope', label: '统计范围', value: '用量网关全局账号池；无法精确筛选路由组，费用覆盖网关所有调用方。' }];
  if (usage.status === 'fulfilled') metrics.push(...usage.value.metrics);
  return {
    status: quota.status === 'fulfilled' && !quota.value.partial && usage.status === 'fulfilled' && !usage.value.partial ? 'known' : 'partial',
    windows: quota.status === 'fulfilled' ? quota.value.windows : [], metrics,
  };
}
