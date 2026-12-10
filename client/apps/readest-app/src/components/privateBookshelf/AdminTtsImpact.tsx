import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTtsImpact, AdminTtsImpactEffect, AdminTtsImpactInput } from '@/services/privateBookshelf/ttsImpact';
import { useAiRead } from './AdminAiState';
import { AdminTable } from './AdminUi';
import { AdminTtsFeedback } from './AdminTtsUi';

export type AdminTtsChange = {
  input: AdminTtsImpactInput;
  label: string;
  action: string;
  apply: () => Promise<boolean>;
};

const effectLabel: Record<AdminTtsImpactEffect, string> = {
  unavailable: '新合成将不可用',
  already_unavailable: '当前已无法新合成',
  routing_changed: '组内路由将变化',
  routing_unchanged: '配音路由保持原状',
};

function ImpactDetails({ impact }: { impact: AdminTtsImpact }) {
  const { bindings, binding_counts, book_count, groups, group_count, reader_targets_hidden } = impact;
  const bindingCount = binding_counts.published + binding_counts.draft;
  return <>
    <p role='status'>涉及 {book_count} 本书、{group_count} 个音色组和 {bindingCount} 条配音绑定（已发布 {binding_counts.published} 条、草稿 {binding_counts.draft} 条）。</p>
    {reader_targets_hidden > 0 && <p>读者目录将移除 {reader_targets_hidden} 个音色或音色组，原来直接选择这些声音的读者需要重新选声。</p>}
    {!!group_count && <section className='pbs-admin-stack'>
      <h3>音色组</h3>
      <AdminTable headings={['组名', '可用候选数', '影响']}>
        {groups.map((group) => <tr key={group.id}>
          <th scope='row'>{group.label}</th><td>{group.candidates_before} → {group.candidates_after}</td>
          <td>{effectLabel[group.effect]}{group.reader_visible_before && !group.reader_visible_after && <><br />读者目录隐藏</>}</td>
        </tr>)}
      </AdminTable>
      {groups.length < group_count && <p className='pbs-admin-caption'>显示前 {groups.length} / {group_count} 个组。</p>}
      <p className='pbs-admin-caption'>候选数依据账号、音色和组的配置计算，实时额度、并发和供应商健康状态由实际合成时判断。</p>
    </section>}
    {!!bindingCount && <section className='pbs-admin-stack'>
      <h3>书籍配音绑定</h3>
      <AdminTable headings={['书籍 / 版本', '旁白或角色', '绑定声音', '影响']}>
        {bindings.map((binding) => <tr key={JSON.stringify([binding.book_id, binding.state, binding.character_id])}>
          <th scope='row'>{binding.book_title}<br /><small>{binding.state === 'published' ? '已发布' : '草稿'}</small></th>
          <td>{binding.character_id === null ? '旁白' : binding.character_name ?? binding.character_id}</td>
          <td>{binding.target_label}</td><td>{effectLabel[binding.effect]}</td>
        </tr>)}
      </AdminTable>
      {bindings.length < bindingCount && <p className='pbs-admin-caption'>显示前 {bindings.length} / {bindingCount} 条，已发布绑定优先。</p>}
    </section>}
    <p className='pbs-admin-caption'>已有共享音频可在通过书籍授权和播放版本校验后继续复用。缓存缺段需要用当前可用候选合成。</p>
  </>;
}

export function AdminTtsImpactDialog({ api, change, onClose }: {
  api: PrivateBookshelfApi;
  change: AdminTtsChange;
  onClose: () => void;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(false);
  const load = useCallback(() => api.adminTtsImpact(change.input), [api, change]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法预览影响。');
  useEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  return <dialog ref={dialog} aria-labelledby={titleId} className='pbs-admin-panel'
    style={{ position: 'fixed', margin: 'auto', width: 'min(92vw, 760px)', maxHeight: '85vh', overflow: 'auto' }}
    onCancel={(event) => { event.preventDefault(); if (!submitting) onClose(); }}>
    <div className='pbs-admin-stack'>
      <h2 id={titleId}>{change.action} · {change.label}</h2>
      <AdminTtsFeedback loading={loading} error={error} retry={error ? () => void refresh() : undefined} />
      {data && !loading && !error && <ImpactDetails impact={data} />}
      {submitError && <p role='alert' className='pbs-admin-message error'>操作未完成，请重新核对预览。</p>}
      <div className='pbs-admin-actions'>
        <button type='button' className='pbs-admin-button' disabled={submitting} onClick={onClose}>取消</button>
        <button type='button' className='pbs-admin-button danger' disabled={loading || !!error || !data || submitting}
          onClick={async () => {
            setSubmitting(true);
            setSubmitError(false);
            if (await change.apply()) {
              onClose();
            } else {
              setSubmitError(true);
              setSubmitting(false);
              await refresh();
            }
          }}>确认{change.action}</button>
      </div>
    </div>
  </dialog>;
}
