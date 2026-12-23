import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button, Textarea } from '@headlessui/react';
import { ArrowUp, Square, X } from 'lucide-react';
import styles from './panel.module.css';
import type { PluginPanelProps } from '@/services/privateBookshelf/readerPlugin';
import { createAskBookApi, QUESTION_LIMIT, SELECTION_LIMIT, type ChatTurn } from './api';

export { RiChatAiLine as Icon } from 'react-icons/ri';
export const toolbarLabel = '问书';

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

// Older WebViews lack field-sizing. Remeasure on wrapping changes as well as edits.
function fitQuestion(el: HTMLTextAreaElement) {
  const scroll = el.scrollTop;
  el.style.height = 'auto';
  if (el.value) el.style.height = `${el.scrollHeight}px`;
  el.scrollTop = scroll;
}

function useQuestionHeight(value: string) {
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (input.current && !CSS.supports?.('field-sizing', 'content')) fitQuestion(input.current);
  }, [value]);
  useEffect(() => {
    const el = input.current;
    if (!el || CSS.supports?.('field-sizing', 'content') || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      fitQuestion(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return input;
}

// Safari may still report the home indicator inset when it is behind the keyboard.
function useBottomInset() {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const el = panel.current;
    if (!viewport || !el) return;
    const update = () => {
      const covered = Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height);
      el.style.setProperty('--covered-bottom', `${covered}px`);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);
  return panel;
}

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
  const composing = useRef(false);
  const value = pending ? '' : draft;
  const input = useQuestionHeight(value);
  const panel = useBottomInset();
  const hasQuestion = !!value.trim();
  const tooLong = (excerpt?.length ?? 0) > SELECTION_LIMIT;
  const canSend = !!turns && hasQuestion && !tooLong && draft.length <= QUESTION_LIMIT;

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

  useEffect(() => {
    const element = log.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (follow.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const stop = () => {
    request.current?.abort();
    request.current = null;
    setPending(undefined);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSend || composing.current || request.current) return;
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
      // A stopped stream may settle after a new question has started.
      if (request.current === controller) request.current = null;
      if (!signal.aborted) setPending(undefined);
    }
  };

  return <div ref={panel} className={styles['panel']}>
    <div ref={log} role='log' aria-label='问答记录' aria-busy={!!pending}
      className='min-h-0 flex-1 select-text space-y-6 overflow-y-auto overscroll-contain px-5 leading-relaxed [&>:first-child]:mt-5 [&>:last-child]:mb-5'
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
    <form onSubmit={submit} autoComplete='off' className='flex max-h-full shrink-0 flex-col gap-2 px-[12px] pt-2'>
      <div className='min-h-0 space-y-2 overflow-y-auto overscroll-contain empty:hidden'>
        {failed && <p role='alert' className='text-error text-sm'>未能完成回答，请稍后再试。</p>}
        {excerpt && !pending && <div className='bg-base-200 border-primary/60 rounded-xl border-s-4 px-3 pb-2'>
          <div className='flex items-center justify-between gap-2'>
            <p className='text-primary text-sm font-semibold'>选文引用</p>
            <Button type='button' className='btn btn-circle btn-sm btn-ghost shrink-0' aria-label='移除选文' onClick={() => setExcerpt(undefined)}><X size={18} /></Button>
          </div>
          <blockquote className={`${styles['quote']} overflow-y-auto overscroll-contain whitespace-pre-wrap text-sm [overflow-wrap:anywhere]`} dir='auto'>{excerpt}</blockquote>
        </div>}
        {tooLong && <p role='alert' className='text-error text-sm'>选文超过 {SELECTION_LIMIT} 字，请缩短后重选或移除选文。</p>}
        {value.length >= QUESTION_LIMIT - 100 && <p className='text-end text-xs'>{value.length} / {QUESTION_LIMIT}</p>}
      </div>
      <div className={`${styles['composer']} border-base-content/15 bg-base-100 focus-within:border-primary/40`}
        data-draft={hasQuestion || undefined} data-pending={!!pending || undefined}>
        <label className={styles['field']}>
          <Textarea ref={input} rows={1} aria-label='问题' maxLength={QUESTION_LIMIT} spellCheck={false} autoComplete='off'
            placeholder={pending ? '正在回答…' : turns?.length ? '继续追问…' : '输入你的问题…'}
            className={`${styles['question']} bg-transparent placeholder:text-base-content/50`}
            value={value} readOnly={!!pending} onChange={event => setDraft(event.target.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229 || pending) return;
              if (event.ctrlKey || event.metaKey || window.matchMedia('(pointer: fine)').matches) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }} />
        </label>
        {pending ? <Button key='stop' type='button' aria-label='停止回答' onClick={stop} className={`${styles['action']} btn btn-circle btn-neutral`}>
          <Square size={15} fill='currentColor' />
        </Button> : <Button key='send' type='submit' aria-label='发送问题' aria-hidden={!hasQuestion} disabled={!canSend}
          className={`${styles['action']} btn btn-circle btn-primary`}>
          <ArrowUp size={21} strokeWidth={2.5} />
        </Button>}
      </div>
    </form>
  </div>;
}
