import { Button, Disclosure, DisclosureButton, DisclosurePanel, Field, Label, Radio, RadioGroup } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type PrivateBookshelfApi } from '@/services/privateBookshelf';
import type {
  RoleRecordingsPreview, RoleRecordingsRequest, RoleRecordingsResult,
} from '@/services/privateBookshelf/adminRoleRecordings';
import { AdminActionFeedback } from './AdminActionFeedback';
import { bookHref, tasksHref } from './AdminAudioUi';
import { assignmentValue, castError, displayRevision } from './AdminCastSupport';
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needsReview, setNeedsReview] = useState(false);
  const [bookTitle, setBookTitle] = useState('');
  const writing = useRef(false);
  const recordings = api.adminRoleRecordings;
  const [submitted, setSubmitted] = useState<RoleRecordingsPreview>();
  const uncertain = !!submitted;
  const selected = submitted ?? (scope === 'future' ? undefined : previews[scope]?.data);
  const includesSameVoice = !!selected?.same_voice_count;
  const canSubmit = scope === 'future' ? !!onFuture : !!recordings && !!selected?.segment_count;

  useEffect(() => {
    if (!api.adminTaskBooks) return;
    let active = true;
    void api.adminTaskBooks({ book_id: bookId, limit: 1 }).then(({ books }) => {
      if (active) setBookTitle(books.find((book) => book.book_id === bookId)?.book_title ?? '');
    }).catch(() => {});
    return () => { active = false; };
  }, [api, bookId]);

  useEffect(() => {
    setPreviews({});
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

  function renew(review = true) {
    setNeedsReview(review);
    setError('');
    setPreviews({});
    setRefresh((value) => value + 1);
  }

  async function checkBinding() {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      const saved = displayRevision(await api.adminBookCast(bookId));
      const current = characterId === null ? saved?.narration_voice_id : assignmentValue(saved, characterId);
      onConflict?.();
      if (current !== (voiceId ?? '')) {
        setError('当前配音与所选音色不一致，请返回核对后重新选声。');
        return;
      }
      onClose();
    } catch { setError('未能读取最新配音，请稍后再次核对。'); }
    finally { writing.current = false; setBusy(false); }
  }

  async function submit() {
    if (writing.current || needsReview || !canSubmit) return;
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
        ...(includesSameVoice && { confirm_same_voice: true }) }));
    } catch (failure) {
      if (scope !== 'future' && failure instanceof ApiError && failure.status === 409) {
        setSubmitted(undefined);
        renew();
        onConflict?.();
        const reason = failure.code === 'no_recordings' || failure.code === 'regeneration_overlap' || failure.code === 'storage_full'
          ? previewError(failure) : '配音或录音范围已变化。';
        setError(`${reason}请核对最新范围和用量后重新确认。`);
      } else if (scope !== 'future' && (!(failure instanceof ApiError) || failure.status >= 500 || failure.status === 408 || uncertain)) {
        // The confirmation id is idempotent. Retain it for explicitly checking the original submission.
        setSubmitted(selected);
        setError('提交结果未知。核实将沿用原确认，若此前未受理，可能实际发起重录并消耗合成额度。');
      } else {
        if (scope === 'future') setNeedsReview(true);
        setError(castError(failure, scope === 'future' ? '配音保存结果未确认，请重新读取配音后核对。' : '重录任务未提交，配音和已有录音请刷新核对。'));
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const choices = [
    ...(onFuture ? [{ id: 'future' as const, label: '仅今后生效' }] : []),
    { id: 'chapter' as const, label: chapterOrdinal === undefined ? '仅重录当前收听章' : '仅重录本章' },
    { id: 'all' as const, label: '该角色的全部已有录音' },
  ];
  const sameVoice = currentLabel === nextLabel;
  const updatingVoice = !!onFuture || !sameVoice;
  const rerunLabel = updatingVoice ? '确认换声重录' : '确认同音色重录';
  const submitLabel = scope === 'future' ? '保存配音，不重录'
    : `${rerunLabel} ${selected?.chapter_count ?? 0} 章${updatingVoice && includesSameVoice ? '（含相同音色）' : ''}`;
  const scopeLabel = choices.find(({ id }) => id === scope)?.label;
  const scopeError = scope === 'future' ? undefined : previews[scope]?.error;
  const checkingBinding = scope === 'future' && needsReview;
  const reviewScope = needsReview || !!scopeError;
  const taskList = tasksHref({ book: bookId });
  const message = scopeError || error;
  const needsRenew = !uncertain && !!(previews.chapter?.error || previews.all?.error);
  return <>
    <CastVoiceStyles />
    <CastDialog open title={onFuture ? `${name}换声` : `${name} · ${sameVoice ? '用相同音色重录' : '换声后更新录音'}`}
      onClose={() => { if (!busy) onClose(); }}
      actions={<>
        {message && <AdminActionFeedback className='pbs-cast-dialog-error' message={message}>
          <small>{bookTitle && `《${bookTitle}》`}{name} · {nextLabel} · {scopeLabel}
            {selected && ` · ${selected.chapter_count} 章 · ${selected.estimated_chars} 字`}</small>
          {uncertain && <a href={taskList}>查看本书任务</a>}
        </AdminActionFeedback>}
        {checkingBinding ? <Button className='pbs-cast-button primary' disabled={busy} onClick={() => void checkBinding()}>
          {busy ? '正在核对…' : '重新读取配音'}</Button> : reviewScope ? <Button className='pbs-cast-button primary'
          disabled={busy || (!scopeError && !selected)} onClick={() => {
            if (scopeError || !selected?.segment_count) renew();
            else { setNeedsReview(false); setError(''); }
          }}>重新核对录音范围</Button> : <Button className='pbs-cast-button primary' disabled={busy || !canSubmit} onClick={() => void submit()}>
          {busy ? '正在提交…' : uncertain ? '核实本次提交' : submitLabel}
        </Button>}
        <Button className='pbs-cast-button' disabled={busy} onClick={onBack && !uncertain ? onBack : onClose}>{onBack && !uncertain ? '重新选声' : '取消'}</Button>
      </>}>
      <div className='pbs-admin pbs-admin-stack'>
        <div className='pbs-role-change'>
          {bookTitle && <small>《{bookTitle}》</small>}
          <strong>{onFuture ? `${currentLabel} → ${nextLabel}` : `当前配音 · ${currentLabel}`}</strong>
          <span>{onFuture
            ? `保存后，本书中${name}的新录音都使用「${nextLabel}」。`
            : '已有录音在更新完成前仍可播放，后续新录音自动使用当前配音。'}</span>
        </div>
        <RadioGroup value={scope} onChange={(value: Scope) => { if (!busy && !uncertain && !checkingBinding && value !== scope) { setScope(value); setError(''); setNeedsReview(false); } }}
          disabled={busy || uncertain || checkingBinding} aria-label='已有录音处理方式' className='pbs-admin-stack'>
          {choices.map(({ id, label }) => {
            const state = id === 'future' ? undefined : previews[id];
            const disabled = busy || uncertain || checkingBinding || id !== 'future' && (!castRevisionId || !recordings || !state?.data?.segment_count);
            return <Field key={id} disabled={disabled} className='pbs-admin-inset pbs-role-scope'>
              <Radio value={id} className='pbs-role-radio' />
              <Label>{label}</Label>
              <small>{id === 'future' ? '不重录已有音频' : state?.data
                ? `共 ${state.data.chapter_count} 章` : state?.error
                  ?? (!castRevisionId ? '请先启用分角色朗读' : !recordings ? '暂时无法读取录音范围' : '正在核对已有录音…')}</small>
            </Field>;
          })}
        </RadioGroup>
        {needsRenew && !needsReview && !scopeError && <Button className='pbs-admin-button' disabled={busy} onClick={() => renew(false)}>重新核对录音范围</Button>}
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
        {includesSameVoice && <p className='pbs-admin-caption'>所选范围含相同音色的录音，重录这些片段也会消耗合成额度。</p>}
        {needsRenew && <a href={bookHref(bookId)}>查看本书任务</a>}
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
      `}</style>
    </CastDialog>
  </>;
}
