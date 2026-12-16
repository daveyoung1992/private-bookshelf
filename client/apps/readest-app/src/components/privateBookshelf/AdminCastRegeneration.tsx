import { Description, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ApiError,
  type BookCastAdmin,
  type PrivateBookshelfApi,
} from '@/services/privateBookshelf';
import { aiError } from './AdminAiState';
import { bookHref } from './AdminBooks';

export type CastRegenerationQueueInput = {
  start: number;
  end: number;
  character_id?: string | null;
  expected_cast_revision_id: string;
};

/** undefined = all subjects, null = narration, string = character id. */
export type CastRegenerationTarget = string | null | undefined;

export type AdminCastRegenerationProps = {
  api: PrivateBookshelfApi;
  bookId: string;
  open: boolean;
  onClose: () => void;
  totalChapters: number;
  castRevisionId: string | null;
  characters: BookCastAdmin['characters'];
  initialTarget?: CastRegenerationTarget;
  initialChapter?: number;
  disabled?: boolean;
  onQueued?: (jobId: string) => void;
  onConflict?: () => void;
};

const scopeReasons: Readonly<Record<string, string>> = {
  cast_changed: '配音修订已变化，请核对最新的配音信息后重试。',
  content_changed: '正文版本已变化，请核对最新的章节信息后重试。',
  analysis_changed: '人物分析已变化，请核对最新的章节信息后重试。',
  draft_changed: '配音草稿已变化，请核对最新的配音信息后重试。',
  invalid_selection: '章节范围已变化或超出当前正文，请核对最新的章节信息后重试。',
  chapter_not_found: '所选章节已不可用，请核对最新范围。',
  cast_not_published: '本书尚未发布可用的角色配音。',
  voice_unavailable: '当前配音使用的音色不可用，请先在「角色配音」页核对音色。',
  invalid_character: '所选角色已不在当前配音中，请重新选择。',
  invalid_cast: '配音修订或章节范围未通过校验，请刷新后核对。',
  regeneration_overlap: '所选范围已有待处理的重生成任务，请等待完成或调整范围。',
  storage_disabled: '服务端暂未启用共享音频存储，暂时不能重生成。',
  storage_full: '共享音频存储空间不足，请先在「音频存储」页清理空间。',
  book_not_found: '书籍已下架或不可用。',
  voice_not_found: '绑定的音色已不可用，请先在「角色配音」页核对。',
};

function scopeError(failure: unknown) {
  if (!(failure instanceof ApiError)) return '';
  if (failure.code && Object.hasOwn(scopeReasons, failure.code)) return scopeReasons[failure.code]!;
  return failure.status === 409 ? '配音、正文或章节范围已变化，请核对最新数据后重试。' : '';
}

function targetValue(target: CastRegenerationTarget) {
  if (target === undefined) return 'all';
  return target === null ? 'narration' : `character:${target}`;
}

function targetLabel(target: string, characters: BookCastAdmin['characters']) {
  if (target === 'all') return '全部发声对象';
  if (target === 'narration') return '旁白音频';
  const id = target.startsWith('character:') ? target.slice('character:'.length) : target;
  const name = characters.find(({ id: characterId }) => characterId === id)?.name;
  return name ? `角色「${name}」的音频` : `角色 ${id} 的音频`;
}

function RegenerationDialog({
  bookId,
  open,
  onClose,
  totalChapters,
  castRevisionId,
  characters,
  initialTarget,
  initialChapter,
  disabled,
  queue,
  onConflict,
}: {
  bookId: string;
  open: boolean;
  onClose: () => void;
  totalChapters: number;
  castRevisionId: string | null;
  characters: BookCastAdmin['characters'];
  initialTarget?: CastRegenerationTarget;
  initialChapter?: number;
  disabled?: boolean;
  queue: (input: CastRegenerationQueueInput) => Promise<void>;
  onConflict?: () => void;
}) {
  const startInput = useRef<HTMLInputElement>(null);
  const openedSession = useRef<string | undefined>(undefined);
  const [target, setTarget] = useState('all');
  const [start, setStart] = useState('1');
  const [end, setEnd] = useState('1');
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState('');
  const [error, setError] = useState('');
  const total = Math.max(0, Math.floor(totalChapters));
  const locked = initialTarget !== undefined;
  const session = `${targetValue(initialTarget)}:${initialChapter ?? ''}`;
  const startNumber = Number(start);
  const endNumber = Number(end);
  const valid =
    total > 0 &&
    Number.isSafeInteger(startNumber) &&
    Number.isSafeInteger(endNumber) &&
    startNumber >= 1 &&
    endNumber >= startNumber &&
    endNumber <= total;
  const subject = targetLabel(target, characters);
  const blocked = disabled || busy || !castRevisionId || total === 0;
  const scopedId = target.startsWith('character:') ? target.slice('character:'.length) : undefined;
  const scopedCharacterKnown =
    scopedId === undefined || characters.some(({ id }) => id === scopedId);
  const scopedCharacterMissing =
    scopedId !== undefined && characters.length > 0 && !scopedCharacterKnown;
  const summary = valid
    ? `将重新生成第 ${startNumber} 至 ${endNumber} 章的${subject}。范围外已有片段继续复用。`
    : total > 0
      ? `请填写第 1 至 ${total} 章之间的有效范围。`
      : '当前正文没有可重生成的章节。';

  useEffect(() => {
    if (!open) {
      openedSession.current = undefined;
      return;
    }
    if (openedSession.current === session) return;
    openedSession.current = session;
    const chapter = Math.min(Math.max(1, initialChapter ?? 1), Math.max(1, total));
    setTarget(targetValue(initialTarget));
    setStart(String(chapter));
    setEnd(String(initialChapter === undefined ? Math.min(3, Math.max(1, total)) : chapter));
    setBusy(false);
    setValidation('');
    setError('');
  }, [initialChapter, initialTarget, open, session, total]);

  function requestClose() {
    if (!busy) onClose();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked) return;
    if (!valid) {
      setValidation(`请输入第 1 至 ${total} 章之间的范围，结束章不能早于起始章。`);
      return;
    }
    if (scopedCharacterMissing) {
      setValidation('所选角色已不在当前配音中，请刷新后重新选择。');
      return;
    }
    const input: CastRegenerationQueueInput = {
      start: startNumber,
      end: endNumber,
      expected_cast_revision_id: castRevisionId!,
    };
    if (target === 'narration') input.character_id = null;
    else if (scopedId !== undefined) input.character_id = scopedId;
    setValidation('');
    setError('');
    setBusy(true);
    void queue(input).then(
      () => {
        setBusy(false);
        onClose();
      },
      (failure: unknown) => {
        setBusy(false);
        const conflict = scopeError(failure);
        if (conflict) {
          setError(conflict);
          onConflict?.();
        } else {
          setError(aiError(failure, '重生成请求未提交，请稍后重试。'));
        }
      },
    );
  }

  return (
    <Dialog className='fixed inset-0 z-[110]' open={open} onClose={requestClose} initialFocus={startInput}>
      <DialogBackdrop
        style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(16, 32, 26, 0.56)' }}
      />
      <div
        className='pbs-admin'
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 61,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr)',
          placeItems: 'center',
          minHeight: 0,
          height: 'auto',
          overflowY: 'auto',
          padding: 16,
          background: 'transparent',
        }}
      >
        <DialogPanel
          className='pbs-admin-panel pbs-admin-stack'
          data-testid='admin-cast-regeneration-dialog'
          style={{
            width: 'min(560px, 100%)',
            margin: 'auto',
            maxHeight: 'calc(100dvh - 32px)',
            overflowY: 'auto',
          }}
        >
          <div
            className='pbs-admin-toolbar'
            style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}
          >
            <div className='pbs-admin-stack' style={{ gap: 4 }}>
              <DialogTitle as='h2'>重新生成音频</DialogTitle>
              <Description className='pbs-admin-caption'>
                选择章节范围。对象范围之外的现有片段继续复用。
              </Description>
            </div>
            <button
              type='button'
              className='pbs-admin-button'
              aria-label='关闭重生成对话框'
              disabled={busy}
              onClick={requestClose}
            >
              ×
            </button>
          </div>
          <form className='pbs-admin-stack' onSubmit={submit}>
            <fieldset className='pbs-admin-stack' disabled={blocked}>
              <label className='pbs-admin-field'>
                发声对象
                <select
                  aria-label='发声对象'
                  value={target}
                  disabled={locked || blocked}
                  onChange={(event) => {
                    setTarget(event.target.value);
                    setValidation('');
                  }}
                >
                  <option value='all'>全部发声对象</option>
                  <option value='narration'>旁白</option>
                  {characters.length > 0 && (
                    <optgroup label='角色'>
                      {characters.map(({ id, name }) => (
                        <option key={id} value={`character:${id}`}>
                          {name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {scopedId !== undefined && !scopedCharacterKnown && (
                    <option value={target}>{targetLabel(target, characters)}</option>
                  )}
                </select>
              </label>
              {locked && (
                <p className='pbs-admin-caption' data-testid='admin-cast-regeneration-locked'>
                  已按角色界限锁定为{targetLabel(target, characters)}。
                </p>
              )}
              <div className='pbs-admin-toolbar' style={{ justifyContent: 'space-between' }}>
                <strong>章节范围</strong>
                <button
                  type='button'
                  className='pbs-admin-button'
                  disabled={blocked || total === 0}
                  onClick={() => {
                    setStart('1');
                    setEnd(String(total));
                    setValidation('');
                  }}
                >
                  全部章节
                </button>
              </div>
              <div className='pbs-admin-form-grid'>
                <label className='pbs-admin-field'>
                  起始章
                  <input
                    ref={startInput}
                    name='start'
                    type='number'
                    min={1}
                    max={total}
                    required
                    value={start}
                    onChange={(event) => {
                      setStart(event.target.value);
                      setValidation('');
                    }}
                  />
                </label>
                <label className='pbs-admin-field'>
                  结束章
                  <input
                    name='end'
                    type='number'
                    min={1}
                    max={total}
                    required
                    value={end}
                    onChange={(event) => {
                      setEnd(event.target.value);
                      setValidation('');
                    }}
                  />
                </label>
              </div>
            </fieldset>
            <div
              className='pbs-admin-inset'
              role='status'
              data-testid='admin-cast-regeneration-summary'
            >
              {summary}
            </div>
            {!castRevisionId && (
              <p role='alert' className='pbs-admin-message error'>
                本书尚未发布可用的角色配音，请先在
                <a href={bookHref(bookId, 'cast')}>书籍的角色配音页</a>发布配音修订。
              </p>
            )}
            {total === 0 && !disabled && (
              <p className='pbs-admin-caption'>当前正文没有章节，暂时不能重生成。</p>
            )}
            {disabled && (
              <p className='pbs-admin-caption'>正在刷新章节或配音信息，完成后可提交。</p>
            )}
            {validation && (
              <p role='alert' className='pbs-admin-message error'>
                {validation}
              </p>
            )}
            {error && (
              <p
                role='alert'
                className='pbs-admin-message error'
                data-testid='admin-cast-regeneration-error'
              >
                {error}
              </p>
            )}
            <div className='pbs-admin-actions' style={{ justifyContent: 'flex-end' }}>
              <button
                type='button'
                className='pbs-admin-button'
                disabled={busy}
                onClick={requestClose}
              >
                取消
              </button>
              <button
                type='submit'
                className='pbs-admin-button primary'
                disabled={blocked || !valid}
              >
                {busy ? '正在提交…' : '确认重生成'}
              </button>
            </div>
          </form>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

export function AdminCastRegeneration({
  api,
  bookId,
  onQueued,
  ...props
}: AdminCastRegenerationProps) {
  return (
    <RegenerationDialog
      {...props}
      bookId={bookId}
      queue={async (input) => {
        // The server requires an explicit confirmation flag for scoped regeneration.
        const body = { ...input, confirm: true as const };
        const { job_id: jobId } = await api.adminQueueBookCastRegeneration(bookId, body);
        onQueued?.(jobId);
      }}
    />
  );
}
