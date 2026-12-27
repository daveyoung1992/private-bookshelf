import { Input, Select } from '@headlessui/react';
import { useCallback } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiRead } from './AdminAiState';

export type UsagePeriod = { month: string; from: string; to: string };
export type PeriodProps = { period: UsagePeriod; change: (value: UsagePeriod) => void };

export function currentPeriod(): UsagePeriod {
  const now = new Date();
  const month = now.toISOString().slice(0, 7);
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  return { month, from: `${month}-01`, to: last.toISOString().slice(0, 10) };
}

export function UsagePeriodFields({ period, change }: PeriodProps) {
  const now = new Date();
  const months = Array.from({ length: 12 }, (_, index) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1)).toISOString().slice(0, 7));
  return <>
    <label className='pbs-admin-field'>账期（UTC）
      <Select value={period.month} onChange={(event) => change({ ...period, month: event.target.value })}>
        {months.map((month) => <option key={month}>{month}</option>)}
        <option value='custom'>自选</option>
        <option value=''>全部账期</option>
      </Select>
    </label>
    {period.month === 'custom' && <>
      <label className='pbs-admin-field'>开始日
        <Input type='date' value={period.from} max={period.to} onChange={(event) => change({ ...period, from: event.target.value })} />
      </label>
      <label className='pbs-admin-field'>结束日
        <Input type='date' value={period.to} min={period.from} onChange={(event) => change({ ...period, to: event.target.value })} />
      </label>
    </>}
  </>;
}

// Both date fields include the selected day. The API excludes the UTC end boundary.
export function usageDateRange(from: string, through: string) {
  return { from, to: new Date(Date.parse(through) + 86400000).toISOString().slice(0, 10) };
}

export function usageQuery(period: UsagePeriod, filters: Record<string, string | undefined>) {
  const query = new URLSearchParams({ limit: '25' });
  const invalid = period.month === 'custom' && (!period.from || !period.to || period.from > period.to);
  if (period.month === 'custom' && !invalid) {
    const range = usageDateRange(period.from, period.to);
    query.set('from', range.from);
    query.set('to', range.to);
  } else if (period.month) query.set('month', period.month);
  for (const [field, value] of Object.entries(filters)) {
    if (value === '') query.set(`${field}_missing`, '1');
    else if (value !== undefined) query.set(field, value);
  }
  return invalid ? '' : query.toString();
}

export function useTtsPage(api: PrivateBookshelfApi, period: UsagePeriod, filters: Record<string, string | undefined>, enabled = true) {
  const query = usageQuery(period, filters);
  const key = enabled ? query : '';
  const load = useCallback(async () => key ? { key, usage: await api.adminTtsUsage(new URLSearchParams(key)) } : null, [api, key]);
  const page = useAiRead(load, '暂时无法读取合成用量。');
  return { ...page, error: !query ? '请选择有效的起止日期。' : page.error,
    usage: page.data?.key === key ? page.data.usage : undefined };
}
