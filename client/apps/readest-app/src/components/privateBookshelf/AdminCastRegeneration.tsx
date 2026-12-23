import { Button, Disclosure, DisclosureButton, DisclosurePanel, Field, Fieldset, Input, Label, Radio, RadioGroup } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type {
  RoleRecordingsPreview, RoleRecordingsRequest, RoleRecordingsResult,
} from '@/services/privateBookshelf/adminRoleRecordings';
import { bookHref } from './AdminAudioUi';
import { castError } from './AdminCastSupport';
import { CastDialog, CastVoiceStyles } from './AdminCastVoice';

type Scope = 'future' | 'chapter' | 'all';
type PreviewState = { data?: RoleRecordingsPreview; error?: string };

export type AdminCastRegenerationProps = {
  api: PrivateBookshelfApi;
  bookId: string;
  characterId: string | null;
  name: string;
  castRevisionId: string | null;
  chapterOrdinal?: number;
  currentLabel: string;
  nextLabel: string;
  voiceId?: string | null;
  onFuture?: () => Promise<void>;
  onQueued: (result: RoleRecordingsResult) => void;
  onClose: () => void;
  onBack?: () => void;
  onConflict?: () => void;
};

function previewError(error: unknown) {
  if (error instanceof ApiError && error.code === 'diff_stale') return '已有录音或配音已变化，请重新核对录音范围。';
  if (error instanceof ApiError && error.code === 'storage_full') return '录音存储空间不足，请先清理空间。';
  if (error instanceof ApiError && error.code === 'regeneration_overlap') return '已有重录任务正在处理这些录音，请先查看任务。';
  if (error instanceof ApiError && error.code === 'no_recordings') return '没有可重录的已有录音。';
  return castError(error, '暂时无法读取可重录的录音，请重试。');
}

function estimateLabel(preview: RoleRecordingsPreview) {
  return [`预计 ${preview.estimated_chars} 个字`, ...preview.estimates.map(({ min, max, unit, incomplete }) =>
    `${min === max ? min : `${min}–${max}`} ${unit}${incomplete ? '（部分可估算）' : ''}`),
    ...(preview.unknown_estimates ? ['部分用量无法估算'] : [])].join(' · ');
}

/** Each scope is selected by the server against the actual recorded segments. */
export function AdminCastRegeneration({ api, bookId, characterId, name, castRevisionId,
  chapterOrdinal, currentLabel, nextLabel, voiceId, onFuture, onQueued, onClose, onBack, onConflict }: AdminCastRegenerationProps) {
  const [scope, setScope] = useState<Scope>(onFuture ? 'future' : 'all');
  const [previews, setPreviews] = useState<Partial<Record<'chapter' | 'all', PreviewState>>>({});
  const [refresh, setRefresh] = useState(0);
  const [same, setSame] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const writing = useRef(false);
  const recordings = api.adminRoleRecordings;
  const selected = scope === 'future' ? undefined : previews[scope]?.data;

  useEffect(() => {
    setPreviews({});
    setSame(false);
    if (!castRevisionId || !recordings) return;
    const controller = new AbortController();
    const base = { expected_cast_revision_id: castRevisionId, character_id: characterId,
      ...(voiceId !== undefined && { voice_id: voiceId }) };
    const inputs: RoleRecordingsRequest[] = [
      { ...base, scope: 'chapter', ...(chapterOrdinal !== undefined && { chapter_ordinal: chapterOrdinal }) },
      { ...base, scope: 'all' },
    ];
    for (const input of inputs) {
      void recordings.preview(bookId, input, controller.signal).then((data) => {
        if (!controller.signal.aborted) setPreviews((prev) => ({ ...prev, [input.scope]: { data } }));
      }).catch((failure) => {
        if (!controller.signal.aborted) setPreviews((prev) => ({ ...prev, [input.scope]: { error: previewError(failure) } }));
      });
    }
    return () => controller.abort();
  }, [recordings, bookId, characterId, castRevisionId, chapterOrdinal, voiceId, refresh]);

  function renew() {
    setError('');
    setSame(false);
    setRefresh((value) => value + 1);
  }

  async function submit() {
    if (writing.current) return;
    if (scope === 'future' ? !onFuture : !selected?.segment_count || !recordings || (selected.same_voice_count > 0 && !same)) return;
    if (selected && !uncertain && selected.expires_at <= Date.now()) {
      renew();
      setError('录音范围已过期，请核对重新读取的范围后确认。');
      return;
    }
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      if (scope === 'future') await onFuture!();
      else onQueued(await recordings.execute(bookId, { diff_id: selected!.diff_id, confirm: true,
        ...(same && { confirm_same_voice: true }) }));
    } catch (failure) {
      if (scope !== 'future' && failure instanceof ApiError && failure.status === 409) {
        setUncertain(false);
        renew();
        onConflict?.();
        setError(failure.code === 'no_recordings' || failure.code === 'regeneration_overlap' ? previewError(failure) : '配音或录音范围已变化，请核对后重新确认。');
      } else if (scope !== 'future' && (!(failure instanceof ApiError) || failure.status >= 500)) {
        // The confirmation id is idempotent. Retain it for explicitly checking the original submission.
        setUncertain(true);
        setError('提交结果暂时未知。请查看任务，或核实本次提交。');
      } else {
        setError(castError(failure, scope === 'future' ? '配音保存结果未确认，请重新读取配音后核对。' : '重录任务未提交，配音和已有录音请刷新核对。'));
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const choices = [
    ...(onFuture ? [{ id: 'future' as const, label: '只用于今后生成的录音' }] : []),
    { id: 'chapter' as const, label: chapterOrdinal === undefined ? '仅重录当前收听章' : '仅重录本章' },
    { id: 'all' as const, label: '该角色的全部已有录音' },
  ];
  const canSubmit = scope === 'future' ? !!onFuture : !!selected?.segment_count && (!selected.same_voice_count || same);
  const sameVoice = currentLabel === nextLabel;
  const submitLabel = scope === 'future' ? '保存配音，不重录'
    : `${onFuture || !sameVoice ? '确认换声重录' : '确认同音色重录'} ${selected?.chapter_count ?? 0} 章`;
  return <>
    <CastVoiceStyles />
    <CastDialog open title={onFuture ? `${name}换声` : `${name} · ${sameVoice ? '用相同音色重录' : '换声后更新录音'}`}
      onClose={() => { if (!busy) onClose(); }}
      actions={<>
        <Button className='pbs-cast-button' disabled={busy} onClick={onBack && !uncertain ? onBack : onClose}>{onBack && !uncertain ? '重新选声' : '取消'}</Button>
        <Button className='pbs-cast-button primary' disabled={busy || !canSubmit} onClick={() => void submit()}>
          {busy ? '正在提交…' : uncertain ? '核实本次提交' : submitLabel}
        </Button>
      </>}>
      <div className='pbs-admin pbs-admin-stack'>
        <div className='pbs-role-change'>
          <strong>{onFuture ? `${currentLabel} → ${nextLabel}` : `当前配音 · ${currentLabel}`}</strong>
          <span>{onFuture
            ? `保存后，本书中${name}的新录音都使用「${nextLabel}」。`
            : '已有录音在更新完成前仍可播放，后续新录音自动使用当前配音。'}</span>
          {!onFuture && sameVoice && <span>所选录音已使用当前音色，无需更新配音。</span>}
        </div>
        <RadioGroup value={scope} onChange={(value: Scope) => { setScope(value); setSame(false); setError(''); }}
          disabled={busy || uncertain} aria-label='已有录音处理方式' className='pbs-admin-stack'>
          {choices.map(({ id, label }) => {
            const state = id === 'future' ? undefined : previews[id];
            const disabled = id !== 'future' && (!castRevisionId || !recordings || !state?.data?.segment_count);
            return <Field key={id} disabled={disabled} className='pbs-admin-inset pbs-role-scope'>
              <Radio value={id} className='pbs-role-radio' />
              <Label>{label}</Label>
              <small>{id === 'future' ? '不重录已有音频' : state?.data
                ? `共 ${state.data.chapter_count} 章` : state?.error
                  ?? (!castRevisionId ? '请先启用分角色朗读' : !recordings ? '暂时无法读取录音范围' : '正在核对已有录音…')}</small>
            </Field>;
          })}
        </RadioGroup>
        {!uncertain && (previews.chapter?.error || previews.all?.error) && <Button className='pbs-admin-button' disabled={busy} onClick={renew}>重新核对录音范围</Button>}
        {scope === 'future' ? <p className='pbs-admin-caption'>保留已有录音，不消耗重录额度。</p> : selected && selected.segment_count > 0 && <>
          <p className='pbs-admin-caption'>只重录{name}，不补录空缺章节，不改变其他声音。可能消耗合成额度。</p>
          <Disclosure as='div' className='pbs-role-estimate'>
            <DisclosureButton className='pbs-cast-button'>查看用量估算</DisclosureButton>
            <DisclosurePanel>
              <p>{estimateLabel(selected)}</p>
              <p className='pbs-admin-caption'>估算仅用于确认本次费用风险，实际用量以供应商结算为准。</p>
            </DisclosurePanel>
          </Disclosure>
        </>}
        {!!selected?.same_voice_count && <Fieldset disabled={busy || uncertain} className='pbs-role-same'>
          <Field className='pbs-admin-check'><Input type='checkbox' checked={same} onChange={(event) => setSame(event.target.checked)} />
            <Label>我仍要用相同音色重新录制并消耗合成额度</Label></Field>
        </Fieldset>}
        {error && <p role='alert' className='pbs-cast-dialog-error'>{error}</p>}
        {(uncertain || previews.chapter?.error || previews.all?.error) && <a href={bookHref(bookId)}>查看本书任务</a>}
      </div>
      <style jsx global>{`
        .pbs-role-change { display: grid; gap: 5px; padding: 12px; border-radius: 12px; background: var(--admin-soft,#edf5f2); }
        .pbs-role-change strong, .pbs-role-change span { margin: 0; }
        .pbs-role-scope { display: grid; grid-template-columns: 24px minmax(0,1fr); gap: 4px 8px; align-items: center; min-height: 44px; }
        .pbs-role-scope:has(.pbs-role-radio[data-checked]) { border-color: var(--admin-green); background: var(--admin-soft,#edf5f2); box-shadow: inset 0 0 0 1px var(--admin-green); }
        .pbs-role-scope small { grid-column: 2; }
        .pbs-role-scope[data-disabled] { opacity: .65; }
        .pbs-role-scope label { cursor: pointer; }
        .pbs-role-radio { width: 20px; height: 20px; border: 1px solid var(--admin-control); border-radius: 50%; }
        .pbs-role-radio[data-checked] { background: var(--admin-green); box-shadow: inset 0 0 0 4px var(--admin-paper); }
        .pbs-role-estimate > button { min-height: 44px; }
        .pbs-role-estimate p { margin: 8px 0 0; }
        .pbs-role-same { min-width: 0; margin: 0; padding: 0; border: 0; }
      `}</style>
    </CastDialog>
  </>;
}
