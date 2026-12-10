import { isDeepStrictEqual } from 'node:util';
import { quotaTime } from '../tts/tts-quota.ts';
import { readUsageJson, UsageFetchError } from './transport.ts';
import type { ProviderUsageReading, UsageMetric, UsagePeriod } from './types.ts';

type Connection = { provider: 'fish' | 'speechify'; apiKey: string; model: string };
type JsonObject = Record<string, unknown>;
type Section = Omit<ProviderUsageReading, 'as_of' | 'status'> & { partial?: boolean };
type Source = readonly [url: string, parse: (data: JsonObject) => Section];

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function amount(value: unknown, signed = false): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER
    && (signed || value >= 0)) return value;
}

function identifier(value: unknown, apiKey: string): string | undefined {
  if (typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(value) && !value.includes(apiKey)) return value;
}

function fishWallet(data: JsonObject, connection: Connection): Section {
  const credit = data.credit;
  const remaining = amount(typeof credit === 'string' && /^-?\d+(?:\.\d+)?$/u.test(credit)
    ? Number(credit) : credit, true);
  const walletStatus = identifier(data.balance_status, connection.apiKey);
  const freeCredit = typeof data.has_free_credit === 'boolean' ? data.has_free_credit : undefined;
  const metrics: UsageMetric[] = [];
  if (walletStatus !== undefined) metrics.push({ id: 'balance_status', label: 'Fish 钱包状态', value: walletStatus });
  if (freeCredit !== undefined) metrics.push({ id: 'free_credit', label: 'Fish 免费额度', value: freeCredit ? '是' : '否' });
  if (remaining === undefined) return { metrics, partial: true };
  const balance = { currency: 'USD', remaining };
  // The paid S3 Pro model uses the API wallet. A free credit can outlast its paid balance.
  const routing = connection.model === 's3-pro' && (remaining > 0 || freeCredit === false) ? { balance } : undefined;
  const partial = (data.balance_status != null && walletStatus === undefined)
    || (data.has_free_credit != null && freeCredit === undefined);
  return { metrics, balance, routing, partial };
}

function fishPackage(data: JsonObject): Section {
  const limit = amount(data.total);
  const remaining = amount(data.balance);
  const metrics: UsageMetric[] = [];
  const periods: Record<string, UsagePeriod> = { month: 'month', monthly: 'month', week: 'week', weekly: 'week', day: 'day', daily: 'day' };
  const billingPeriod = typeof data.billing_period === 'string' ? data.billing_period.toLowerCase() : '';
  const period = Object.hasOwn(periods, billingPeriod) ? periods[billingPeriod]! : 'other';
  if (remaining !== undefined) metrics.push({ id: 'package_balance', label: 'Fish 套餐剩余额度', value: remaining, unit: 'credits', period });
  if (limit === undefined || remaining === undefined || remaining > limit) return { metrics, partial: true };

  const end = typeof data.current_period_end === 'string'
    ? quotaTime(data.current_period_end.replace(/(\.\d{3})\d+(?=Z|[+-])/u, '$1')) : null;
  const reset_at = end === null ? undefined : new Date(end).toISOString();
  return {
    metrics,
    windows: [{ period, unit: 'credits', used: limit - remaining, limit, ...(reset_at ? { reset_at } : {}) }],
    partial: data.current_period_end != null && end === null,
  };
}

function speechifyBalance(data: JsonObject): Section {
  const remaining = amount(data.available_usd, true);
  const held = amount(data.held_usd);
  const spend = amount(data.monthly_spend, true);
  const budget = amount(data.monthly_budget);
  const metrics: UsageMetric[] = [];
  if (held !== undefined) metrics.push({ id: 'held_usd', label: 'Speechify 冻结余额', value: held, currency: 'USD' });
  if (spend !== undefined) metrics.push({ id: 'monthly_spend', label: 'Speechify 本月支出', value: spend, currency: 'USD', period: 'month' });
  if (budget !== undefined && budget > 0) metrics.push({ id: 'monthly_budget', label: 'Speechify 月度预算', value: budget, currency: 'USD', period: 'month' });
  const balance = remaining === undefined ? undefined : { currency: 'USD', remaining };
  // A workspace can have a character allowance with no USD balance.
  const partial = remaining === undefined || spend === undefined
    || (data.held_usd != null && held === undefined) || (data.monthly_budget != null && budget === undefined);
  return { balance, metrics, partial };
}

function speechifyUsage(data: JsonObject, apiKey: string): Section {
  const total = amount(data.total_cost_usd, true);
  const metrics: UsageMetric[] = [];
  if (total !== undefined) metrics.push({ id: 'usage_total_usd', label: 'Speechify 本月用量费用', value: total, currency: 'USD', period: 'month' });
  if (!Array.isArray(data.groups)) return { metrics, partial: true };

  let partial = total === undefined;
  const byModel = new Map<string, { chars?: number; usd?: number }>();
  for (const entry of data.groups) {
    const group = object(entry);
    if (!group || typeof group.product !== 'string' || (group.product === 'tts' && typeof group.unit !== 'string')) {
      partial = true;
      continue;
    }
    if (group.product !== 'tts' || group.unit !== 'characters') continue;
    const model = identifier(group.value, apiKey);
    const quantity = amount(group.quantity);
    const chars = Number.isSafeInteger(quantity) ? quantity : undefined;
    const usd = amount(group.cost_usd, true);
    if (chars === undefined || usd === undefined || model === undefined) partial = true;
    if (model === undefined) continue;
    if (byModel.has(model)) {
      // The report is grouped by model. Multiple rows for one model are ambiguous.
      byModel.set(model, {});
      partial = true;
      continue;
    }
    byModel.set(model, { chars, usd });
  }
  for (const [model, { chars, usd }] of byModel) {
    if (chars !== undefined) metrics.push({ id: `chars_${model}`, label: `字符 · ${model}`, value: chars, unit: 'characters', period: 'month' });
    if (usd !== undefined) metrics.push({ id: `usd_${model}`, label: `费用 · ${model}`, value: usd, currency: 'USD', period: 'month' });
  }
  return { metrics, partial };
}

function speechifyEntitlements(data: JsonObject, apiKey: string): Section {
  const current = object(data.current);
  if (!current) return { partial: true };
  const concurrency = amount(current.tts_concurrency);
  const rps = amount(current.tts_requests_per_second);
  const metrics: UsageMetric[] = [];
  if (concurrency !== undefined && Number.isSafeInteger(concurrency)) {
    metrics.push({ id: 'tts_concurrency', label: 'Speechify TTS 并发上限', value: concurrency, unit: 'requests' });
  }
  if (rps !== undefined) metrics.push({ id: 'tts_rps', label: 'Speechify TTS 每秒请求上限', value: rps, unit: 'requests/s' });
  const partial = metrics.length !== 2;
  const plans = Object.entries(object(data.catalog) ?? {}).filter(([, plan]) => isDeepStrictEqual(plan, current));
  const plan = plans.length === 1 ? identifier(plans[0]?.[0], apiKey) : undefined;
  if (plan !== undefined) metrics.push({ id: 'plan', label: 'Speechify 当前套餐', value: plan });
  return { metrics, partial };
}

async function readSection([url, parse]: Source, init: RequestInit, signal?: AbortSignal): Promise<Section> {
  const data = object(await readUsageJson(url, init, signal));
  if (data === undefined) throw new UsageFetchError('invalid_response');
  const section = parse(data);
  if (!section.balance && !section.windows?.length && !section.metrics?.length) throw new UsageFetchError('invalid_response');
  return section;
}

export async function collectTtsUsage(connection: Connection, signal?: AbortSignal): Promise<ProviderUsageReading> {
  if (!connection.apiKey.trim()) throw new UsageFetchError('auth');
  const sources: Source[] = connection.provider === 'fish' ? [
    ['https://api.fish.audio/wallet/self/api-credit?check_free_credit=true', (data) => fishWallet(data, connection)],
    ['https://api.fish.audio/wallet/self/package', fishPackage],
  ] : [
    ['https://api.speechify.ai/v1/workspaces/current/balance', speechifyBalance],
    ['https://api.speechify.ai/v1/workspaces/current/usage?group_by=model', (data) => speechifyUsage(data, connection.apiKey)],
    ['https://api.speechify.ai/v1/workspaces/current/entitlements', (data) => speechifyEntitlements(data, connection.apiKey)],
  ];
  const init = { method: 'GET', headers: { Authorization: `Bearer ${connection.apiKey}`, Accept: 'application/json' } };
  const as_of = new Date().toISOString();
  const results = await Promise.allSettled(sources.map((source) => readSection(source, init, signal)));
  if (signal?.aborted) throw new UsageFetchError('unavailable');
  const sections = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  if (!sections.length) {
    const codes = results.flatMap((result) => result.status === 'rejected' && result.reason instanceof UsageFetchError
      ? [result.reason.code] : []);
    const code = (['auth', 'rate_limit', 'unavailable', 'invalid_response'] as const).find((code) => codes.includes(code));
    throw new UsageFetchError(code ?? 'unavailable');
  }
  const status = sections.length === sources.length && sections.every((section) => !section.partial) ? 'known' : 'partial';
  const windows = sections.flatMap((section) => section.windows ?? []);
  const metrics = sections.flatMap((section) => section.metrics ?? []);
  const balance = sections.find((section) => section.balance)?.balance;
  const routing = sections.find((section) => section.routing)?.routing;
  return {
    as_of,
    status,
    ...(windows.length ? { windows } : {}),
    ...(metrics.length ? { metrics } : {}),
    ...(balance ? { balance } : {}),
    ...(routing ? { routing } : {}),
  };
}
