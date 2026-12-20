import { Button, Select } from '@headlessui/react';
import { LuSlidersHorizontal } from 'react-icons/lu';

export type VoiceFilterValues = {
  language: string;
  provider: string;
  gender: string;
  kind: string;
};

export type VoiceFilterOptions = {
  language: Array<{ value: string; label: string }>;
  provider: Array<{ value: string; label: string }>;
  gender: Array<{ value: string; label: string }>;
  kind: Array<{ value: string; label: string }>;
};

export function VoiceFilterButton({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return <Button type='button' className='vc-filter-button' aria-label='筛选' aria-expanded={expanded} onClick={onToggle}>
    <LuSlidersHorizontal size={18} aria-hidden='true' />
  </Button>;
}

export function VoiceFilterFields({ values, options, onChange }: {
  values: VoiceFilterValues;
  options: VoiceFilterOptions;
  onChange: (key: keyof VoiceFilterValues, value: string) => void;
}) {
  const fields: Array<[keyof VoiceFilterValues, string]> = [
    ['language', '语言'], ['provider', '供应商'], ['gender', '性别'], ['kind', '类型'],
  ];
  return <div className='vc-fields vc-role-fields'>
    {fields.map(([key, label]) => <Select key={key} aria-label={label} value={values[key]}
      onChange={(event) => onChange(key, event.target.value)}>
      <option value=''>全部{label}</option>
      {options[key].map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </Select>)}
  </div>;
}
