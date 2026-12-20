import { type ReactNode } from 'react';
import { VoiceFilterButton, VoiceFilterFields, type VoiceFilterOptions, type VoiceFilterValues } from './VoiceFilterControls';

export function VoiceFilterPanel({
  search,
  count,
  loading,
  expanded,
  onToggle,
  values,
  options,
  onChange,
  className = '',
}: {
  search: ReactNode;
  count?: number;
  loading?: boolean;
  expanded: boolean;
  onToggle: () => void;
  values: VoiceFilterValues;
  options: VoiceFilterOptions;
  onChange: (key: keyof VoiceFilterValues, value: string) => void;
  className?: string;
}) {
  return <>
    <div className={`voice-filter-panel ${className}`}>
      <div className='voice-filter-search'>
        {search}
        <small role='status'>{loading ? '查找中' : count === undefined ? null : `${count} 项`}</small>
        <VoiceFilterButton expanded={expanded} onToggle={onToggle} />
      </div>
      {expanded && <VoiceFilterFields values={values} options={options} onChange={onChange} />}
    </div>
    <style>{`
      .voice-filter-panel { flex: none; }
      .voice-filter-search { min-height: 48px; display: flex; align-items: center; gap: 8px; padding: 0 12px; background: var(--admin-paper, var(--vc-field)); border: 1px solid var(--admin-line, var(--vc-line)); border-radius: 12px; color: var(--admin-muted, var(--vc-muted)); }
      .voice-filter-search > input { flex: 1; min-width: 0; padding: 0; border: 0 !important; outline: none; box-shadow: none; appearance: none; background: transparent !important; color: var(--admin-ink, var(--vc-ink)); font-size: 16px; }
      .voice-filter-search > svg { flex: none; }
      .voice-filter-search > small { flex: none; white-space: nowrap; }
      .voice-filter-search .vc-filter-button { flex: none; }
      .voice-filter-panel .vc-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
      .voice-filter-panel .vc-fields select { width: 100%; min-height: 44px; padding: 4px 8px; border: 1px solid var(--admin-line, var(--vc-line)); border-radius: 10px; background: var(--admin-paper, var(--vc-field)); color: var(--admin-ink, var(--vc-ink)); font-size: 16px; }
    `}</style>
  </>;
}
