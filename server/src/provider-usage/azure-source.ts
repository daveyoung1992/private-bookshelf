import { readUsageJson, UsageFetchError } from './transport.ts';
import type { ProviderUsageReading, UsageWindow } from './types.ts';

type AzureMonitorConfig = {
  tenant_id: string;
  client_id: string;
  client_secret: string;
  resource_id: string;
  monthly_limit?: number;
};

const ARM = 'https://management.azure.com';
const NAMESPACE = 'Microsoft.CognitiveServices/accounts';
const API_VERSION = '2023-10-01';
// https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-cognitiveservices-accounts-metrics
// Speech documents this meter alongside its billable-character rules. ProcessedCharacters is for Immersive Reader.
const CHARACTER_METRIC = 'SynthesizedCharacters';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function validAzureResourceId(value: string): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  if (parts.length !== 9) return false;
  const [root, subscriptions, subscription, resourceGroups, group, providers, namespace, type, account] = parts;
  return root === '' && subscriptions.toLowerCase() === 'subscriptions' && GUID.test(subscription)
    && resourceGroups.toLowerCase() === 'resourcegroups' && /^[\p{L}\p{Nd}_.()-]{1,90}$/u.test(group)
    && !group.endsWith('.') && providers.toLowerCase() === 'providers'
    && namespace.toLowerCase() === 'microsoft.cognitiveservices' && type.toLowerCase() === 'accounts'
    && /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/i.test(account);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new UsageFetchError('invalid_response');
  return value;
}

function isCharacterMetric(value: unknown): boolean {
  const name = record(record(value)?.name)?.value;
  return typeof name === 'string' && name.toLowerCase() === CHARACTER_METRIC.toLowerCase();
}

function hasCharacterDefinition(payload: unknown): boolean {
  return array(record(payload)?.value).some((entry) => {
    if (!isCharacterMetric(entry)) return false;
    const definition = record(entry);
    return definition?.unit === 'Count' && (definition.primaryAggregationType === 'Total'
      || (Array.isArray(definition.supportedAggregationTypes) && definition.supportedAggregationTypes.includes('Total')));
  });
}

function azureTimestamp(value: unknown): number {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value) : NaN;
}

function monthTotal(payload: unknown, start: number, cutoff: number): number | undefined {
  const response = record(payload);
  const metrics = array(response?.value);
  if (response?.timespan !== undefined) {
    const [from, to, ...extra] = typeof response.timespan === 'string' ? response.timespan.split('/') : [];
    if (extra.length || azureTimestamp(from) !== start || azureTimestamp(to) !== cutoff) {
      throw new UsageFetchError('invalid_response');
    }
  }
  if (metrics.length === 0) return undefined;
  const metric = record(metrics[0]);
  if (metrics.length !== 1 || !metric || !isCharacterMetric(metric) || metric.unit !== 'Count') {
    throw new UsageFetchError('invalid_response');
  }
  if (metric.errorCode !== undefined && metric.errorCode !== 'Success') throw new UsageFetchError('unavailable');

  // Metrics List specifies one point for FULL. Without a dimension filter the REST API rolls up across dimensions.
  const series = array(metric.timeseries);
  if (series.length === 0) return undefined;
  const aggregate = record(series[0]);
  if (series.length !== 1 || !aggregate
    || (aggregate.metadatavalues !== undefined && array(aggregate.metadatavalues).length !== 0)) {
    throw new UsageFetchError('invalid_response');
  }
  const points = array(aggregate.data);
  if (points.length === 0) return undefined;
  const point = record(points[0]);
  if (points.length !== 1 || !point) throw new UsageFetchError('invalid_response');
  const timestamp = azureTimestamp(point.timeStamp);
  if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= cutoff) {
    throw new UsageFetchError('invalid_response');
  }
  if (point.total === null || point.total === undefined) return undefined;
  if (typeof point.total !== 'number' || !Number.isSafeInteger(point.total) || point.total < 0) {
    throw new UsageFetchError('invalid_response');
  }
  return point.total;
}

function partial(asOf: Date, message: string): ProviderUsageReading {
  return {
    status: 'partial', as_of: asOf.toISOString(),
    metrics: [{ id: 'azure_monitor_data', label: 'Azure Monitor 数据状态', value: message }],
  };
}

export async function collectAzureUsage(config: AzureMonitorConfig, signal?: AbortSignal): Promise<ProviderUsageReading> {
  const { tenant_id, client_id, client_secret, resource_id, monthly_limit } = config;
  if (!validAzureResourceId(resource_id) || typeof tenant_id !== 'string'
    || !(GUID.test(tenant_id) || (tenant_id.length <= 253 && DOMAIN.test(tenant_id)))
    || typeof client_id !== 'string' || !GUID.test(client_id)
    || typeof client_secret !== 'string' || client_secret.trim().length === 0
    || (monthly_limit !== undefined && (!Number.isSafeInteger(monthly_limit) || monthly_limit < 0))) {
    throw new UsageFetchError('invalid_response');
  }

  const tokenResponse = record(await readUsageJson(`https://login.microsoftonline.com/${tenant_id}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id, client_secret, scope: `${ARM}/.default`,
    }),
  }, signal));
  const token = tokenResponse?.access_token;
  if (typeof token !== 'string' || !/^[a-z0-9._~+/-]+=*$/i.test(token)) throw new UsageFetchError('invalid_response');

  const base = `${ARM}${resource_id.split('/').map(encodeURIComponent).join('/')}/providers/Microsoft.Insights`;
  const params = { 'api-version': API_VERSION, metricnamespace: NAMESPACE };
  const options = { headers: { accept: 'application/json', authorization: `Bearer ${token}` } };
  const definitions = await readUsageJson(`${base}/metricDefinitions?${new URLSearchParams(params)}`, options, signal);
  if (!hasCharacterDefinition(definitions)) {
    return partial(new Date(), '此资源未提供可汇总的语音合成字符指标。');
  }

  const cutoff = new Date(Math.floor(Date.now() / 1000) * 1000);
  const year = cutoff.getUTCFullYear();
  const month = cutoff.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1));
  const reset = new Date(Date.UTC(year, month + 1, 1));
  if (cutoff.getTime() === start.getTime()) return partial(cutoff, 'UTC 月度刚开始，等待 Azure Monitor 发布采样。');
  const query = new URLSearchParams({
    ...params, metricnames: CHARACTER_METRIC, aggregation: 'Total', interval: 'FULL',
    timespan: `${start.toISOString()}/${cutoff.toISOString()}`, AutoAdjustTimegrain: 'false',
  });
  const payload = await readUsageJson(`${base}/metrics?${query}`, options, signal);
  if (Date.now() >= reset.getTime()) return partial(new Date(), 'UTC 月度已切换，等待新月份的采样。');
  const used = monthTotal(payload, start.getTime(), cutoff.getTime());
  if (used === undefined) return partial(cutoff, 'Azure Monitor 尚未返回本 UTC 月的语音合成字符采样，数据可能延迟入库。');

  const window: UsageWindow = {
    period: 'month', unit: 'characters', starts_at: start.toISOString(), reset_at: reset.toISOString(), used,
  };
  if (monthly_limit !== undefined) window.limit = monthly_limit;
  return {
    status: 'known', as_of: cutoff.toISOString(), windows: [window],
    metrics: [
      { id: 'azure_monitor_metric', label: 'Azure Monitor 指标', value: CHARACTER_METRIC },
      { id: 'azure_monitor_data', label: 'Azure Monitor 数据状态',
        value: '按 UTC 日历月汇总。观测时间为本次查询截止时间，指标可能延迟入库。费用以 Azure 账单为准。' },
    ],
    ...(monthly_limit === undefined ? {} : { routing: { windows: [{ ...window }] } }),
  };
}
