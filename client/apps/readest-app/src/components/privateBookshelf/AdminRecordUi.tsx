import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export function RecordPage({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return <div className='pbs-record-page' style={{ maxWidth: 960, marginInline: 'auto' }}>
    <div className='pbs-admin-stack' style={{ maxWidth: wide ? undefined : 680 }}>{children}</div>
    <style>{'.pbs-record-page .pbs-admin-title { margin-bottom: 2px; }'}</style>
  </div>;
}

export function RecordLink({ href, title, summary, label }: {
  href: string; title: ReactNode; summary?: ReactNode; label?: string;
}) {
  return <a href={href} aria-label={label} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) auto',
    gap: 12, padding: '12px 0', color: 'var(--admin-ink)', textDecoration: 'none', borderBottom: '1px solid var(--admin-line)' }}>
    <span><strong>{title}</strong>{summary && <small style={{ display: 'block', marginTop: 4 }}>{summary}</small>}</span>
    <ChevronRight size={18} aria-hidden style={{ color: 'var(--admin-muted)' }} />
  </a>;
}

export function RecordFacts({ items }: { items: [string, ReactNode][] }) {
  return <dl style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.35fr)',
    gap: '10px 16px', margin: 0, fontSize: 14 }}>
    {items.map(([label, value]) => <div key={label} style={{ display: 'contents' }}>
      <dt style={{ color: 'var(--admin-muted)' }}>{label}</dt>
      <dd style={{ margin: 0, textAlign: 'end', fontVariantNumeric: 'tabular-nums' }}>{value}</dd>
    </div>)}
  </dl>;
}

export function downloadRecordJson(filename: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2), '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try { link.click(); }
  finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
