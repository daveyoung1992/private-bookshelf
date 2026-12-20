import { Button } from '@headlessui/react';
import { useCallback, useRef, useState } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { AdminTtsImpact, AdminTtsImpactEffect, AdminTtsImpactInput } from '@/services/privateBookshelf/ttsImpact';
import { useAiRead } from './AdminAiState';
import { AdminTable } from './AdminUi';
import { AdminTtsFeedback, TtsDialog } from './AdminTtsUi';

export type AdminTtsChange = {
  input: AdminTtsImpactInput;
  label: string;
  action: string;
  apply: () => Promise<boolean>;
};

const effectLabel: Record<AdminTtsImpactEffect, string> = {
  unavailable: '新合成将不可用',
  already_unavailable: '当前已无法新合成',
  routing_changed: '今后选用的声音可能变化',
  routing_unchanged: '选声方式不变',
};

function ImpactDetails({ impact }: { impact: AdminTtsImpact }) {
  const { bindings, binding_counts, book_count, groups, group_count, reader_targets_hidden } = impact;
  const bindingCount = binding_counts.published + binding_counts.draft;
  return <>
    <p role='status'>涉及 {book_count} 本书、{group_count} 个音色组和 {bindingCount} 条配音绑定。</p>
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
      <AdminTable headings={['书籍', '旁白或角色', '绑定声音', '影响']}>
        {bindings.map((binding) => <tr key={JSON.stringify([binding.book_id, binding.state, binding.character_id])}>
          <th scope='row'>{binding.book_title}</th>
          <td>{binding.character_id === null ? '旁白' : binding.character_name ?? '未命名角色'}</td>
          <td>{binding.target_label}</td><td>{effectLabel[binding.effect]}</td>
        </tr>)}
      </AdminTable>
      {bindings.length < bindingCount && <p className='pbs-admin-caption'>显示前 {bindings.length} / {bindingCount} 条。</p>}
    </section>}
    <p className='pbs-admin-caption'>已有录音会保留，播放仍需通过书籍授权。缺少的片段将按届时可用的配音合成。</p>
  </>;
}

export function AdminTtsImpactDialog({ api, change, onClose }: {
  api: PrivateBookshelfApi;
  change: AdminTtsChange;
  onClose: () => void;
}) {
  const pending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(false);
  const load = useCallback(() => api.adminTtsImpact(change.input), [api, change]);
  const { data, loading, error, refresh } = useAiRead(load, '暂时无法预览影响。');
  return <TtsDialog title={`${change.action} · ${change.label}`} busy={submitting} onClose={onClose}>
      <h3>影响预览</h3>
      <AdminTtsFeedback loading={loading} error={error} retry={error ? () => void refresh() : undefined} />
      {data && !loading && !error && <ImpactDetails impact={data} />}
      {submitError && <p role='alert' className='pbs-admin-message error'>操作未完成，请重新核对预览。</p>}
      <div className='pbs-admin-actions'>
        <Button className='pbs-admin-button' disabled={submitting} onClick={onClose}>取消</Button>
        <Button className='pbs-admin-button danger' disabled={loading || !!error || !data || submitting}
          onClick={async () => {
            if (pending.current) return;
            pending.current = true;
            setSubmitting(true);
            setSubmitError(false);
            if (await change.apply().catch(() => false)) {
              onClose();
              return;
            }
            setSubmitError(true);
            await refresh();
            pending.current = false;
            setSubmitting(false);
          }}>确认{change.action}</Button>
      </div>
  </TtsDialog>;
}
