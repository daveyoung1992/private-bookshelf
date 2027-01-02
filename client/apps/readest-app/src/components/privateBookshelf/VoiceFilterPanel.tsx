import { ComboboxInput } from '@headlessui/react';
import { type RefObject, useEffect, useRef } from 'react';
import { LuCircleX, LuSearch } from 'react-icons/lu';
import { VoiceFilterButton, VoiceFilterFields, type VoiceFilterOptions, type VoiceFilterValues } from './VoiceFilterControls';

export type VoiceFilterInputMode = 'plain' | 'combobox';

export function VoiceFilterPanel({
  query,
  onQueryChange,
  placeholder,
  ariaLabel,
  count,
  loading,
  expanded,
  sheet,
  onToggle,
  values,
  options,
  onChange,
  inputMode = 'plain',
  inputRef,
  autoFocus = false,
  onInputBlur,
  onInputKeyDownCapture,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  count?: number;
  loading?: boolean;
  expanded: boolean;
  sheet?: boolean;
  onToggle: () => void;
  values: VoiceFilterValues;
  options: VoiceFilterOptions;
  onChange: (key: keyof VoiceFilterValues, value: string) => void;
  inputMode?: VoiceFilterInputMode;
  inputRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
  onInputBlur?: () => void;
  onInputKeyDownCapture?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
}) {
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  useEffect(() => {
    if (autoFocus) ref.current?.focus({ preventScroll: true });
  }, [autoFocus, ref]);
  const inputProps = {
    ref,
    'aria-label': ariaLabel,
    placeholder,
    value: query,
    autoComplete: 'off',
    spellCheck: false,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onQueryChange(event.target.value),
    onBlur: onInputBlur,
    onKeyDownCapture: onInputKeyDownCapture,
  };
  return <div className='voice-filter-panel'>
    <div className='voice-filter-search'>
      <LuSearch size={18} aria-hidden='true' />
      {inputMode === 'combobox'
        ? <ComboboxInput {...inputProps} displayValue={() => query} />
        : <input {...inputProps} type='search' />}
      {query && <button type='button' aria-label='清空搜索' onClick={() => onQueryChange('')}>
        <LuCircleX size={18} aria-hidden='true' />
      </button>}
      <small role='status'>{loading ? '查找中' : count === undefined ? null : `${count} 项`}</small>
      <VoiceFilterButton expanded={expanded} onToggle={onToggle} />
    </div>
    {expanded && !sheet && <VoiceFilterFields values={values} options={options} onChange={onChange} />}
    <style>{`
      .voice-filter-panel { flex: none; }
      .voice-filter-search { min-height: 48px; display: flex; align-items: center; gap: 8px; padding: 0 12px; background: var(--admin-paper, var(--vc-field)); border: 1px solid var(--admin-line, var(--vc-line)); border-radius: 12px; color: var(--admin-muted, var(--vc-muted)); }
      .voice-filter-search > input { flex: 1; min-width: 0; padding: 0; border: 0 !important; outline: none; box-shadow: none; appearance: none; background: transparent !important; color: var(--admin-ink, var(--vc-ink)); font-size: 16px; }
      .voice-filter-search > svg { flex: none; }
      .voice-filter-search > small { flex: none; white-space: nowrap; }
      .voice-filter-search > button { flex: none; display: grid; place-items: center; border: 0; background: transparent; color: inherit; min-width: 36px; min-height: 36px; }
      .voice-filter-search .vc-filter-button { display: inline-flex; flex: 0 0 48px; align-items: center; justify-content: center; min-width: 48px; min-height: 48px; margin-inline-end: -12px; padding: 0; border: 0; border-radius: 10px 12px 12px 10px; white-space: nowrap; line-height: 1; }
      .voice-filter-search .vc-filter-button svg { flex: none; }
      .voice-filter-panel .vc-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 8px; }
      .voice-filter-panel .vc-fields select { width: 100%; min-height: 44px; padding: 4px 8px; border: 1px solid var(--admin-line, var(--vc-line)); border-radius: 10px; background: var(--admin-paper, var(--vc-field)); color: var(--admin-ink, var(--vc-ink)); font-size: 16px; }
    `}</style>
  </div>;
}
