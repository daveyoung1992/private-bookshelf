import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button, Textarea } from '@headlessui/react';
import { ArrowUp, X } from 'lucide-react';
import type { PluginPanelProps } from '@/services/privateBookshelf/readerPlugin';
import { createAskBookApi, QUESTION_LIMIT, SELECTION_LIMIT, type ChatTurn } from './api';

export { MessageCircleQuestion as Icon } from 'lucide-react';

type DisplayedTurn = ChatTurn & { selection?: string };

const Turn = memo(function Turn({ question, answer, selection, pending }: DisplayedTurn & { pending?: boolean }) {
  return <div className='space-y-3 whitespace-pre-wrap [overflow-wrap:anywhere]'>
    <div className='bg-base-200 ms-auto w-fit max-w-[90%] space-y-2 rounded-2xl rounded-br-sm px-4 py-2'>
      {selection && <div className='border-primary/60 border-s-2 ps-3'>
        <p className='text-primary text-xs font-semibold'>选文引用</p>
        <blockquote className='max-h-32 overflow-y-auto text-sm' dir='auto'>{selection}</blockquote>
      </div>}
      <p dir='auto'>{question}</p>
    </div>
    {pending && !answer ? <p role='status' className='text-base-content/60'>正在回答…</p> : <p dir='auto'>{answer}</p>}
  </div>;
});

export default function AskBookPanel({ api: sdk, selection }: PluginPanelProps) {
  const api = useMemo(() => createAskBookApi(sdk), [sdk]);
  const [turns, setTurns] = useState<DisplayedTurn[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const [excerpt, setExcerpt] = useState(selection?.trim());
  const [pending, setPending] = useState<DisplayedTurn>();
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const tooLong = (excerpt?.length ?? 0) > SELECTION_LIMIT;
  const canSend = !!turns && !pending && !tooLong && !!draft.trim() && draft.length <= QUESTION_LIMIT;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoadFailed(false);
    void api.history(signal).then(history => {
      if (!signal.aborted) setTurns(history);
    }).catch(() => {
      if (!signal.aborted) setLoadFailed(true);
    });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [api, attempt]);

  useEffect(() => {
    const element = log.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [turns, pending]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSend || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const question = draft.trim();
    const sent = { question, selection: excerpt };
    let answer = '';
    follow.current = true;
    setFailed(false);
    setPending({ ...sent, answer });
    try {
      await api.ask(question, excerpt, signal, delta => {
        if (signal.aborted) return;
        answer += delta;
        setPending({ ...sent, answer });
      });
      if (signal.aborted) return;
      setTurns(history => [...(history ?? []), { ...sent, answer }]);
      setDraft('');
      setExcerpt(undefined);
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      request.current = null;
      if (!signal.aborted) setPending(undefined);
    }
  };

  return <>
    <div ref={log} role='log' aria-label='问答记录' aria-busy={!!pending}
      className='min-h-0 flex-1 select-text space-y-6 overflow-y-auto overscroll-contain p-5 leading-relaxed'
      onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; }}>
      {loadFailed ? <div className='space-y-3 text-center'>
        <p role='alert'>暂时无法读取问答记录。</p>
        <Button className='btn btn-sm' onClick={() => setAttempt(value => value + 1)}>重新加载</Button>
      </div> : !turns ? <p role='status'>正在读取问答记录…</p> : !turns.length && !pending && (
        <p className='text-base-content/70 py-8 text-center'>{excerpt ? '想了解这段文字的哪些细节？' : '想了解书中的人物、情节或观点？也可以选中原文来提问。'}</p>
      )}
      {turns?.map((turn, index) => <Turn key={index} {...turn} />)}
      {pending && <Turn {...pending} pending />}
    </div>
    <form onSubmit={submit} autoComplete='off'
      className='border-base-300 max-h-full space-y-2 overflow-y-auto border-t px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]'>
      {failed && <p role='alert' className='text-error text-sm'>未能完成回答，请稍后再试。</p>}
      {excerpt && !pending && <div className='bg-base-200 border-primary/60 rounded-xl border-s-4 px-3 pb-2'>
        <div className='flex items-center justify-between gap-2'>
          <p className='text-primary text-sm font-semibold'>选文引用</p>
          <Button type='button' className='btn btn-circle btn-sm btn-ghost shrink-0' aria-label='移除选文' onClick={() => setExcerpt(undefined)}><X size={18} /></Button>
        </div>
        <blockquote className='overflow-y-auto whitespace-pre-wrap text-sm [max-height:min(16dvh,6rem)] [overflow-wrap:anywhere]' dir='auto'>{excerpt}</blockquote>
      </div>}
      {tooLong && <p role='alert' className='text-error text-sm'>选文超过 {SELECTION_LIMIT} 字，请缩短后重选或移除选文。</p>}
      <div className='flex items-end gap-2'>
        <Textarea rows={2} aria-label='问题' maxLength={QUESTION_LIMIT} spellCheck={false} autoComplete='off'
          placeholder={pending ? '正在回答…' : turns?.length ? '继续追问…' : '输入你的问题…'}
          className='textarea textarea-bordered min-w-0 flex-1 resize-none text-base'
          value={pending ? '' : draft} readOnly={!!pending} onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing &&
                (event.ctrlKey || event.metaKey || window.matchMedia('(pointer: fine)').matches)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />
        <Button type='submit' aria-label='发送问题' disabled={!canSend} className='btn btn-circle btn-primary'>
          <ArrowUp size={22} />
        </Button>
      </div>
      {!pending && draft.length >= QUESTION_LIMIT - 100 && <p className='text-end text-xs'>{draft.length} / {QUESTION_LIMIT}</p>}
    </form>
  </>;
}
