import { Combobox, ComboboxButton, ComboboxInput, ComboboxOption, ComboboxOptions, Label } from '@headlessui/react';
import { useState } from 'react';

export type AiModelOption = {
  id: string;
  label: string;
  detail?: string;
  disabled?: boolean;
};

export function AdminAiModelPicker({ label, placeholder, options, selected, disabled, describedBy, invalid, onSelect }: {
  label: string;
  placeholder: string;
  options: AiModelOption[];
  selected: string;
  disabled?: boolean;
  describedBy?: string;
  invalid?: boolean;
  onSelect: (option: AiModelOption) => void;
}) {
  const [query, setQuery] = useState('');
  const current = options.find((option) => option.id === selected) ?? null;
  const term = query.trim().toLowerCase();
  const matches = options.filter((option) => `${option.label} ${option.detail ?? ''}`.toLowerCase().includes(term));

  return <Combobox value={current} by='id' disabled={disabled} onClose={() => setQuery('')}
    onChange={(option: AiModelOption | null) => { if (option) onSelect(option); }}>
    <div className='pbs-admin-field'>
      <Label>{label}</Label>
      <div className='pbs-model-control'>
        <ComboboxInput autoComplete='off' spellCheck={false} placeholder={placeholder}
          displayValue={(option: AiModelOption | null) => option?.label ?? ''}
          aria-describedby={describedBy} aria-invalid={invalid || undefined}
          onChange={(event) => setQuery(event.target.value)} />
        <ComboboxButton type='button' aria-label={`展开${label}选项`} />
      </div>
    </div>
    <ComboboxOptions className='pbs-model-options' anchor='bottom start' modal={false}>
      {matches.map((option) => <ComboboxOption key={option.id} as='div' value={option} disabled={option.disabled}>
        <span>{option.label}</span>
        {option.detail && <small>{option.detail}</small>}
      </ComboboxOption>)}
      {!matches.length && <div className='pbs-model-empty' role='status'>没有匹配的模型。</div>}
    </ComboboxOptions>
  </Combobox>;
}
