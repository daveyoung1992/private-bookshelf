import type { ReactNode } from 'react';
import { AdminEmpty, AdminTable } from './AdminUi';

export const qualityNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const utcDateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function qualityValue(value: number | null | undefined, unit = '') {
  return value != null && Number.isFinite(value) ? `${qualityNumber.format(value)}${unit}` : '未知';
}

export function QualityTime({ value }: { value?: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value))) return <>未知</>;
  return <time dateTime={value}>{utcDateTime.format(new Date(value))}</time>;
}

type TrendSeries<T> = {
  label: string;
  value: (row: T) => number | null | undefined;
  format: (value: number) => string;
  maximum?: number;
  scale?: string;
};

export function QualityTrend<T>({ title, timeLabel, rows, rowKey, rowLabel, series }: {
  title: string;
  timeLabel: string;
  rows: T[];
  rowKey: (row: T) => string;
  rowLabel: (row: T) => ReactNode;
  series: TrendSeries<T>[];
}) {
  const maxima = series.map(({ value, maximum }) => maximum ?? rows.reduce((max, row) => Math.max(max, value(row) ?? 0), 1));
  const scales = new Map<string, number>();
  series.forEach(({ scale }, index) => {
    if (scale) scales.set(scale, Math.max(scales.get(scale) ?? 1, maxima[index]!));
  });
  const hasSamples = series.some(({ value }) => rows.some((row) => value(row) != null));
  return <section className='pbs-admin-inset pbs-admin-stack' aria-label={title}>
    <h3>{title}</h3>
    {hasSamples ? <div style={{ maxHeight: 340, overflowY: 'auto' }}>
      <AdminTable headings={[timeLabel, ...series.map(({ label }) => label)]}>
        {rows.map((row) => <tr key={rowKey(row)}>
          <th scope='row'>{rowLabel(row)}</th>
          {series.map(({ label, value, format, scale }, index) => {
            const sample = value(row);
            return <td key={label}>{sample == null ? '暂无数据' : <>
              <span>{format(sample)}</span><br />
              <meter value={sample} max={scale ? scales.get(scale) : maxima[index]} aria-hidden='true'
                style={{ width: '100%', minWidth: 48 }} />
            </>}</td>;
          })}
        </tr>)}
      </AdminTable>
    </div> : <AdminEmpty>暂无数据</AdminEmpty>}
  </section>;
}

export function QualityTimings({ stages }: { stages: { label: string; durationMs: number | null }[] }) {
  if (!stages.some(({ durationMs }) => durationMs != null)) return <AdminEmpty>暂无请求阶段耗时。</AdminEmpty>;
  const maximum = Math.max(1, ...stages.map(({ durationMs }) => durationMs ?? 0));
  return <>
    <p className='pbs-admin-caption'>阶段起点未知，各时间条按各自起点对齐。阶段可能并行，等待时长以事件记录为准。</p>
    <div role='list' aria-label='请求阶段耗时' className='pbs-admin-stack' style={{ gap: 10 }}>
      {stages.map(({ label, durationMs }) => <div key={label} role='listitem'>
        <div className='pbs-admin-actions' style={{ justifyContent: 'space-between' }}>
          <span className='pbs-admin-caption'>{label}</span><strong>{qualityValue(durationMs, ' ms')}</strong>
        </div>
        {durationMs != null && <meter value={durationMs} max={maximum} aria-hidden='true' style={{ width: '100%' }} />}
      </div>)}
    </div>
  </>;
}
