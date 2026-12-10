import { isLocalProviderHost } from '../local-endpoints.ts';
import { quotaTime } from '../tts/tts-quota.ts';
import { readUsageJson, UsageFetchError } from './transport.ts';
import type { ProviderUsageReading, UsageBalance, UsageWindow } from './types.ts';

export function usageObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function usageAmount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

export function parseBalanceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || /[\s\x00-\x1f\x7f\\?#]/u.test(value)) return undefined;
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return undefined;
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalProviderHost(url.hostname)))) return undefined;
  return url.href;
}

const periods = ['1h', '5h', 'day', 'week', 'month', 'other'] as const;
const balanceUnits = ['characters', 'seconds', 'credits', 'requests', 'tokens'] as const;
const units = [...balanceUnits, 'percent'] as const;

function quantity(value: unknown) {
  const number = usageAmount(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function iso(value: unknown) {
  const time = quotaTime(value);
  return time === null ? undefined : new Date(time).toISOString();
}

function readWindow(raw: unknown): UsageWindow | undefined {
  const data = usageObject(raw);
  const period = periods.find((value) => value === data?.period);
  const unit = units.find((value) => value === data?.unit);
  if (!data || !period || !unit) return undefined;
  const used = quantity(data.used);
  const limit = quantity(data.limit);
  const used_percent = quantity(data.used_percent);
  const reset_at = iso(data.reset_at);
  const starts_at = iso(data.starts_at);
  if (used === undefined && limit === undefined && used_percent === undefined && typeof data.exhausted !== 'boolean') return undefined;
  return { period, unit, used, limit, used_percent, reset_at, starts_at,
    exhausted: typeof data.exhausted === 'boolean' ? data.exhausted : undefined };
}

function readBalance(raw: unknown): UsageBalance | undefined {
  const data = usageObject(raw);
  const remaining = usageAmount(data?.remaining);
  const currency = typeof data?.currency === 'string' && /^[A-Z]{3}$/u.test(data.currency) ? data.currency : undefined;
  const unit = balanceUnits.find((value) => value === data?.unit);
  if (remaining === undefined || Boolean(unit) === Boolean(currency)) return undefined;
  return { remaining, currency, unit, insufficient: typeof data?.insufficient === 'boolean' ? data.insufficient : undefined };
}

/** The endpoint returns an account snapshot, not gateway-wide request logs or an admin response. */
export async function collectBalanceUsage(url: string, credential: string | null | undefined, signal?: AbortSignal): Promise<ProviderUsageReading> {
  const payload = usageObject(await readUsageJson(url, {
    headers: { Accept: 'application/json', ...(credential && { Authorization: `Bearer ${credential}` }) },
  }, signal));
  if (!payload) throw new UsageFetchError('invalid_response');
  const windows = (Array.isArray(payload.windows) ? payload.windows.slice(0, 30) : []).flatMap((item) => readWindow(item) ?? []);
  const balance = readBalance(payload.balance);
  const spend = usageObject(payload.spend);
  const cost = quantity(spend?.amount);
  const currency = typeof spend?.currency === 'string' && /^[A-Z]{3}$/u.test(spend.currency) ? spend.currency : undefined;
  const period = periods.find((value) => value === spend?.period);
  const metrics = cost !== undefined && currency ? [{ id: 'spend', label: '用量费用', value: cost, currency, period }] : [];
  if (!windows.length && !balance && !metrics.length) throw new UsageFetchError('invalid_response');
  const as_of = iso(payload.as_of);
  return { windows, balance, metrics, as_of, status: payload.status === 'partial' ? 'partial' : 'known' };
}
