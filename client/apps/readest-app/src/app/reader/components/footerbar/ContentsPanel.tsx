import { Button, Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { ChevronDown, X } from 'lucide-react';
import React, { useMemo, useRef, useState } from 'react';
import { useBookDataStore } from '@/store/bookDataStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import NotebookToggler from '../NotebookToggler';
import TOCView from '../sidebar/TOCView';
import styles from './ReaderTools.module.css';

export function ContentsPanel({ bookKey, children }: React.PropsWithChildren<{ bookKey: string }>) {
  const progress = useBookProgress(bookKey);
  const bookData = useBookDataStore(state => state.getBookData(bookKey));
  const toc = bookData?.bookDoc?.toc;
  const { getView, setHoveredBookKey, setBottomBarTab } = useReaderStore();
  const { setSideBarBookKey, setSideBarVisible } = useSidebarStore();
  const view = getView(bookKey);
  const [draft, setDraft] = useState<number>();
  const dragging = useRef(false);
  const fractions = useMemo(() => view?.getSectionFractions() ?? [], [view]);
  const index = progress?.index ?? -1;
  const start = fractions[index];
  const end = fractions[index + 1];
  const hasSection = start !== undefined && end !== undefined && end > start;
  const fraction = progress?.fraction;
  const known = fraction !== undefined && Number.isFinite(fraction);
  const position = known && hasSection ? (fraction - start) / (end - start) : fraction ?? 0;
  const percent = draft ?? (known ? Math.round(Math.min(1, Math.max(0, position)) * 100) : 0);
  const remaining = hasSection ? progress?.timeinfo?.section : progress?.timeinfo?.total;
  const jump = (value: number) => {
    // Foliate resolves a shared boundary to the next section. Keep 100% on this chapter's last page.
    const target = hasSection ? start + (end - start) * Math.min(value / 100, 0.999999) : value / 100;
    view?.goToFraction(target);
    setDraft(undefined);
  };
  const close = () => setBottomBarTab('');
  const returnToText = () => {
    close();
    setHoveredBookKey('');
  };

  return (
    <section aria-label='目录与进度' className={`${styles['panel']} ${styles['contents']}`}>
      <div className='flex items-center gap-2 text-sm'>
        <span className='truncate'>《{bookData?.book?.title}》</span>
        <span className='shrink-0'>{hasSection ? '本章' : '全书'}进度 <b className='text-[var(--accent)]'>{known ? `${percent}%` : '—'}</b></span>
        <Button className='btn btn-ghost btn-circle btn-sm ms-auto' aria-label='关闭目录' onClick={close}><X size={18} /></Button>
      </div>
      <input type='range' min={0} max={100} step={0.5} value={percent} disabled={!known}
        className='h-9 w-full shrink-0 cursor-pointer accent-[var(--accent)]'
        aria-label={hasSection ? '本章进度，拖动跳转' : '全书进度，拖动跳转'} aria-valuetext={`${percent}%`}
        onPointerDown={event => {
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onChange={event => {
          const input = event.currentTarget;
          if (dragging.current) setDraft(input.valueAsNumber);
          else jump(input.valueAsNumber);
        }}
        onPointerUp={event => {
          dragging.current = false;
          if (draft !== undefined) jump(event.currentTarget.valueAsNumber);
        }}
        onPointerCancel={() => { dragging.current = false; setDraft(undefined); }} />
      <div className='flex items-center justify-between gap-2 border-b border-[var(--line)] pb-2 text-sm'>
        <span className='truncate'>{progress?.sectionLabel}</span>
        {remaining !== undefined && Number.isFinite(remaining) && remaining > 0 && (
          <span className='shrink-0'>约剩 {Math.ceil(remaining)} 分钟</span>
        )}
      </div>
      <Disclosure>
        <div className='flex shrink-0 items-center gap-1 text-sm'>
          <h3 className='me-auto font-semibold'>目录</h3>
          <DisclosureButton className='btn btn-ghost btn-sm gap-1 px-2'>跳页<ChevronDown size={14} /></DisclosureButton>
          <Button className='btn btn-ghost btn-sm px-2' onClick={() => {
            returnToText();
            setSideBarBookKey(bookKey);
            setSideBarVisible(true);
          }}>笔记与书签</Button>
          <NotebookToggler bookKey={bookKey} />
        </div>
        <DisclosurePanel className='flex shrink-0 flex-col gap-3 py-2'>{children}</DisclosurePanel>
      </Disclosure>
      <div className='scroll-container min-h-24 flex-1'>
        {toc?.length ? <TOCView bookKey={bookKey} toc={toc} onNavigate={returnToText} /> : <p className='py-4 text-center'>暂无目录</p>}
      </div>
    </section>
  );
}
