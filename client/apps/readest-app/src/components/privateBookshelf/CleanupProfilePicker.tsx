import { useCallback, useState } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import { useAiRead } from './AdminAiState';

export function CleanupProfilePicker({ api, ruleCount, onApply }: {
  api: PrivateBookshelfApi;
  ruleCount: number;
  onApply: (id: string, replace: boolean) => void;
}) {
  const load = useCallback(() => api.adminCleanupProfiles(), [api]);
  const { data, error, loading, refresh } = useAiRead(load, '无法读取清理规则组。');
  const [id, setId] = useState('');
  const [replace, setReplace] = useState(false);
  const profiles = data?.filter(({ enabled }) => enabled) ?? [];
  const selected = profiles.find((profile) => profile.id === id);
  const replacing = replace && ruleCount > 0;
  const overLimit = selected && selected.rules.length + (replacing ? 0 : ruleCount) > 20;

  return <div className='profile-picker'>
    <label>清理规则组
      <select aria-label='清理规则组' value={selected?.id ?? ''} disabled={loading || !!error || !profiles.length}
        onChange={(event) => setId(event.target.value)}>
        <option value=''>{loading ? '正在读取…' : profiles.length ? '选择已启用的规则组' : '暂无已启用的规则组'}</option>
        {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}（{profile.rules.length} 条）</option>)}
      </select>
    </label>
    {error && <p role='alert'>{error} <button type='button' onClick={() => void refresh()}>重新读取</button></p>}
    {selected && ruleCount > 0 && <label className='replace-rules'>
      <input type='checkbox' checked={replace} onChange={(event) => setReplace(event.target.checked)} />
      替换当前 {ruleCount} 条草稿规则
    </label>}
    {overLimit && <p role='status'>加入后超过 20 条。可以删减现有规则，或选择替换当前规则。</p>}
    {selected && <button type='button' disabled={!!overLimit || loading || !!error}
      onClick={() => onApply(selected.id, replacing)}>{replacing ? '用规则组替换当前规则' : '追加规则组'}</button>}
    <p>加入的规则可在本书编辑和试跑，发布后随正文版本保存。</p>
    <style jsx>{`
      .profile-picker { display: grid; gap: 8px; border: 1px solid #dfe3d9; background: #f7f8f4;
        padding: 12px; border-radius: 8px; }
      p { margin: 0; }
      label { display: grid; gap: 4px; }
      select { align-self: start; max-width: 100%; padding: 8px; color: #202c26; background: #fffefa;
        border: 1px solid #cdd5c9; border-radius: 8px; font: inherit; font-size: max(16px, 1em); }
      label.replace-rules { display: flex; align-items: center; gap: 8px; }
      .replace-rules input { width: auto; }
      button { justify-self: start; border: 1px solid #cdd5c9; border-radius: 8px;
        padding: 6px 12px; min-height: 36px; color: #254f3e; background: #fffefa; font: inherit; }
      button:disabled { opacity: .55; }
    `}</style>
  </div>;
}
