import {
  createContext, useContext, useEffect, useMemo, useRef, useState,
  type PropsWithChildren,
} from 'react';
import { Button as HeadlessButton, Dialog, DialogBackdrop, DialogPanel, DialogTitle } from '@headlessui/react';
import { X } from 'lucide-react';
import Button from '@/components/Button';
import { useReaderStore } from '@/store/readerStore';
import type { FoliateView } from '@/types/view';
import { getRangeRectInWebview, getTextFromRange } from '@/utils/sel';
import type { PluginApi, ReaderPluginsApi } from '@/services/privateBookshelf/apiReaderPlugins';
import type { ReaderPlugin } from '@/services/privateBookshelf/readerPlugin';
import { PlaybackAway } from '@/services/privateBookshelf/playbackNavigation';
import { touchRange } from '@/app/reader/utils/touchSelection';
import { builtins } from '@reader-plugins';

type Launch = { plugin: ReaderPlugin; selection?: string };
const PluginContext = createContext<{ plugins: ReaderPlugin[]; open: (launch: Launch) => void } | null>(null);

export function ReaderPlugins({ api, children }: PropsWithChildren<{ api?: ReaderPluginsApi }>) {
  const away = useContext(PlaybackAway);
  const [session, setSession] = useState<{ api: ReaderPluginsApi; plugins: ReaderPlugin[]; panel?: Launch }>();
  useEffect(() => {
    if (!api || away || !builtins.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api.list(signal).then(ids => {
      if (!signal.aborted) setSession({ api, plugins: builtins.filter(plugin => ids.includes(plugin.id)) });
    }).catch(() => { /* Optional plugins must not block reading. */ });
    return () => {
      controller.abort();
      setSession(undefined);
    };
  }, [api, away]);

  // The player can keep a hidden reader mounted after navigating to a different book.
  const current = !away && session?.api === api ? session : undefined;
  const plugins = current?.plugins;
  const actions = useMemo(() => plugins && {
    plugins,
    open: (panel?: Launch) => setSession(previous => previous?.plugins === plugins ? { ...previous, panel } : previous),
  }, [plugins]);
  return <PluginContext.Provider value={actions ?? null}>
    {children}
    {current?.panel && <PluginDialog key={current.panel.plugin.id} {...current.panel} api={current.api} close={() => actions?.open()} />}
  </PluginContext.Provider>;
}

// Foliate's selection belongs to the section iframe, not the reader window.
// Only use ranges still visible in this book's live renderer.
function readSelection(view: FoliateView | null) {
  if (!view?.isConnected) return undefined;
  const docs = view.renderer?.getContents().map(content => content.doc) ?? [];
  const focused = docs.find(doc => doc.hasFocus());
  const bounds = view.getBoundingClientRect();
  const selections = (focused ? [focused] : docs).flatMap(doc => {
    const selection = doc.getSelection();
    const range = touchRange(doc)?.range ?? (selection?.rangeCount ? selection.getRangeAt(0) : null);
    if (!range || range.collapsed) return [];
    const rect = getRangeRectInWebview(range);
    if (!rect || rect.right <= bounds.left || rect.left >= bounds.right ||
        rect.bottom <= bounds.top || rect.top >= bounds.bottom) return [];
    const text = getTextFromRange(range, ['rt']).trim();
    return text ? [text] : [];
  });
  return selections.length === 1 ? selections[0] : undefined;
}

type SelectionSnapshot = { view: FoliateView | null; cfi?: string; selection?: string; open: (launch: Launch) => void };

export function useToolbarPlugins(bookKey: string) {
  const context = useContext(PluginContext);
  const { getView } = useReaderStore();
  const plugins = context?.plugins.filter(plugin => plugin.actions.includes('toolbar')) ?? [];
  const snapshot = useRef<SelectionSnapshot | undefined>(undefined);
  const capture = () => {
    snapshot.current = undefined;
    if (!context || !plugins.some(plugin => plugin.selection)) return;
    const view = getView(bookKey);
    snapshot.current = { view, cfi: view?.lastLocation?.cfi, selection: readSelection(view), open: context.open };
  };
  useEffect(() => () => { snapshot.current = undefined; }, [context, bookKey]);
  return { plugins, capture, snapshot };
}

export function ReaderPluginButtons({ bookKey, mobile = false, overflow }: {
  bookKey: string; mobile?: boolean; overflow?: React.RefObject<SelectionSnapshot | undefined>;
}) {
  const context = useContext(PluginContext);
  // The popover unmounts on dismissal. Do not keep a book view or a quotation after it closes.
  useEffect(() => () => { if (overflow) overflow.current = undefined; }, [overflow]);
  return context?.plugins.filter(plugin => plugin.actions.includes('toolbar')).map(plugin => (
    <PluginToolbarButton key={`${bookKey}:${plugin.id}`} bookKey={bookKey} mobile={mobile}
      plugin={plugin} open={context.open} overflow={overflow} />
  ));
}

function PluginToolbarButton({ bookKey, mobile, plugin, open, overflow }: {
  overflow?: React.RefObject<SelectionSnapshot | undefined>;
  bookKey: string; mobile: boolean; plugin: ReaderPlugin; open: (launch: Launch) => void;
}) {
  const { getView } = useReaderStore();
  const press = useRef<SelectionSnapshot | undefined>(undefined);
  const actions = {
    onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => {
      const view = getView(bookKey);
      const selection = plugin.selection ? readSelection(view) : undefined;
      // Snapshot before the browser transfers focus out of the iframe.
      press.current = { view, cfi: view?.lastLocation?.cfi, selection, open };
      if (selection) event.preventDefault();
    },
    onPointerCancel: () => { press.current = undefined; },
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      const view = getView(bookKey);
      const captured = plugin.selection && overflow?.current?.selection ? overflow.current : press.current;
      press.current = undefined;
      let selection: string | undefined;
      if (captured && (event.detail || overflow)) {
        if (view?.isConnected && captured.view === view && captured.cfi === view.lastLocation?.cfi && captured.open === open) {
          selection = captured.selection;
        }
      } else if (plugin.selection) {
        selection = readSelection(view);
      }
      open({ plugin, selection });
      if (selection) {
        view?.renderer?.getContents().forEach(({ doc }) => touchRange(doc)?.dismiss());
        view?.deselect();
      }
    },
  };
  const className = `pbs-tool-plugin pbs-tool-${plugin.id}`;
  if (mobile) return <HeadlessButton type='button' className={`pbs-dockbar-item ${className}`}
    aria-label={plugin.label} {...actions}>
    <plugin.Icon size={23} aria-hidden />
    <span>{overflow ? plugin.label : plugin.toolbarLabel || plugin.label}</span>
  </HeadlessButton>;
  return <Button label={plugin.label} className={className} icon={<plugin.Icon size={18} />} {...actions} />;
}

export function useSelectionPlugins(text: string | undefined, dismiss: () => void) {
  const context = useContext(PluginContext);
  if (!context || !text?.trim()) return [];
  return context.plugins.filter(plugin => plugin.selection && plugin.actions.includes('selection')).map(plugin => ({
    pluginId: plugin.id,
    tooltipText: plugin.label,
    Icon: plugin.Icon,
    onClick: () => {
      context.open({ plugin, selection: text });
      dismiss();
    },
  }));
}

function PluginDialog({ plugin, selection, api, close }: Launch & { api: ReaderPluginsApi; close: () => void }) {
  const container = useRef<HTMLDivElement>(null);
  const [sdk, setSdk] = useState<PluginApi>();
  useEffect(() => {
    const controller = new AbortController();
    setSdk(api.bind(plugin, controller.signal));
    return () => controller.abort();
  }, [api, plugin]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = container.current;
    if (!viewport || !element) return;
    // The on-screen keyboard can pan and shrink the visual viewport independently.
    const resize = () => {
      element.style.top = `${viewport.offsetTop}px`;
      element.style.height = `${viewport.height}px`;
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, []);

  return <Dialog open onClose={close} className='relative z-[210]' data-pbs-sheet='' data-reader-plugin={plugin.id}>
    <DialogBackdrop className='fixed inset-0 bg-black/40' />
    <div ref={container} className='fixed inset-x-0 top-0 flex h-dvh items-end justify-center sm:items-center sm:p-4 sm:pt-[max(1rem,env(safe-area-inset-top))]'>
      <DialogPanel className='bg-base-100 text-base-content flex h-full w-full max-w-xl flex-col overflow-hidden pt-[env(safe-area-inset-top)] shadow-xl sm:max-h-[44rem] sm:rounded-3xl sm:pt-0'>
        <header className='border-base-300 flex shrink-0 items-center gap-2 border-b py-1 pe-2 ps-5'>
          <plugin.Icon size={20} aria-hidden />
          <DialogTitle className='flex-1 text-lg font-semibold'>{plugin.label}</DialogTitle>
          <HeadlessButton className='btn btn-circle btn-ghost' aria-label={`关闭${plugin.label}`} onClick={close}><X size={20} /></HeadlessButton>
        </header>
        {sdk && <plugin.Panel api={sdk} {...(plugin.selection && selection ? { selection } : {})} />}
      </DialogPanel>
    </div>
  </Dialog>;
}
