/**
 * AGPL §13 source entry — NEW CODE, not upstream.
 * `GET /api/capabilities` returns the deployment's `source_url`; every
 * network-interacting build must expose a clear way to get the source.
 */
import React from 'react';

export function SourceLink({ url, compact = false }: { url: string | null; compact?: boolean }) {
  if (!url) {
    return (
      <span style={{ color: '#b45309', fontSize: 13 }}>
        未配置源码入口（PBS_SOURCE_URL）；部署者须按 AGPL  提供 Corresponding Source。
      </span>
    );
  }
  let safe: string | null = null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') safe = parsed.href;
  } catch {
    safe = null;
  }
  if (!safe) return null;
  return (
    <a href={safe} target='_blank' rel='noopener noreferrer'
      style={{ color: 'var(--pbs-source-link, #2563eb)', fontSize: 13 }}>
      {compact ? 'Source · 源码' : 'Source（本实例源码 · AGPL-3.0-only）'}
    </a>
  );
}
