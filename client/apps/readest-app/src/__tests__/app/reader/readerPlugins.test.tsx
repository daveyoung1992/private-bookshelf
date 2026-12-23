import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleClick, handleMousedown, handleMouseup } from '@/app/reader/utils/iframeEventHandlers';
import AnnotationToolButton from '@/app/reader/components/annotator/AnnotationToolButton';
import DesktopFooterBar from '@/app/reader/components/footerbar/DesktopFooterBar';
import { NavigationBar } from '@/app/reader/components/footerbar/NavigationBar';
import { ReaderPlugins, useSelectionPlugins } from '@/components/privateBookshelf/ReaderPlugins';
import { PlaybackAway } from '@/services/privateBookshelf/playbackNavigation';
import { createReaderPluginsApi, type ReaderPluginsApi } from '@/services/privateBookshelf/apiReaderPlugins';
import type { PluginPanelProps } from '@/services/privateBookshelf/readerPlugin';
import type { FoliateView } from '@/types/view';
import { getToolbarToolTypes } from '@/utils/annotationToolbar';

const views = vi.hoisted(() => new Map<string, FoliateView>());
vi.mock('@reader-plugins', async () => {
  const { readerPlugin } = await import('@/services/privateBookshelf/readerPlugin');
  function Panel({ api, selection }: PluginPanelProps) {
    return <button onClick={() => void api.json('GET items')}>{selection || '无选文'}</button>;
  }
  return { builtins: [
    readerPlugin({ id: 'sample', label: '示例', actions: ['toolbar', 'selection'], selection: true, routes: [] }, { default: Panel }),
    readerPlugin({ id: 'list', label: '列表', actions: ['toolbar'], selection: false, routes: ['GET items'] }, { default: Panel }),
  ] };
});
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({}) }));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (label: string) => label }));
vi.mock('@/store/sidebarStore', () => ({ useSidebarStore: () => ({}) }));
vi.mock('@/store/readerStore', () => ({ useReaderStore: () => ({
  getView: (key: string) => views.get(key) ?? null, getViewState: () => null, getViewSettings: () => null,
}) }));
vi.mock('@/services/privateBookshelf/readerHost', () => ({ isPrivateReader: true }));
vi.mock('@/app/reader/components/footerbar/PageJumpInput', () => ({ default: () => null }));

const dismiss = vi.fn();
const toolbar = { bookKey: 'hash-view', actionTab: '', gridInsets: { top: 0, bottom: 0, left: 0, right: 0 },
  forceMobileLayout: false, onSetActionTab: vi.fn() };
const navigationHandlers = { onPrevPage: vi.fn(), onNextPage: vi.fn(), onPrevSection: vi.fn(),
  onNextSection: vi.fn(), onGoBack: vi.fn(), onGoForward: vi.fn(), onProgressChange: vi.fn() };
function Selection({ text }: { text: string }) {
  const buttons = useSelectionPlugins(text, dismiss);
  return <div className='selection-buttons'>{buttons.map(button =>
    <AnnotationToolButton key={button.pluginId} showTooltip {...button} />)}</div>;
}
function reader(api: ReaderPluginsApi, text = '一段选文', away = false) {
  return <PlaybackAway.Provider value={away}>
    <ReaderPlugins api={api}>
      <NavigationBar {...toolbar} />
      <DesktopFooterBar {...toolbar} progressFraction={0} progressValid={false} navigationHandlers={navigationHandlers} onSpeakText={vi.fn()} />
      <Selection text={text} />
    </ReaderPlugins>
  </PlaybackAway.Provider>;
}
function client() {
  const request = vi.fn().mockResolvedValue({ plugins: ['remote', 'sample', 'sample'] });
  const api = createReaderPluginsApi(request, 'current', () => 'login');
  return { ...api, bind: vi.fn(api.bind), request };
}
const mobile = '.pbs-reading-tools .pbs-tool-sample';
const desktop = '.pbs-tool-sample:not(.pbs-reading-tools *)';
const selectionButton = '.selection-buttons button[aria-label="示例"]';
const close = () => fireEvent.click(screen.getByRole('button', { name: '关闭示例' }));
async function open(selector = mobile) {
  await waitFor(() => expect(document.querySelector(selector)).toBeTruthy());
  fireEvent.click(document.querySelector(selector)!);
  await screen.findByRole('dialog', { name: '示例' });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  dismiss.mockClear();
});
afterEach(() => {
  cleanup();
  views.clear();
  document.querySelectorAll('iframe[data-test-book]').forEach(frame => frame.remove());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function bookSelection(text: string, key = toolbar.bookKey) {
  const frame = document.createElement('iframe');
  frame.dataset['testBook'] = '';
  document.body.append(frame);
  const doc = frame.contentDocument!;
  doc.body.textContent = text;
  const range = doc.createRange();
  range.selectNodeContents(doc.body);
  const selection = doc.getSelection()!;
  selection.addRange(range);
  const bounds = new DOMRect(0, 0, 600, 600);
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(10, 10, 100, 20), configurable: true });
  vi.spyOn(doc, 'hasFocus').mockReturnValue(true);
  const view = {
    isConnected: true, lastLocation: { cfi: 'page-1' }, history: {},
    getBoundingClientRect: () => bounds,
    renderer: { getContents: () => [{ doc }] },
    deselect: () => selection.removeAllRanges(),
  } as unknown as FoliateView;
  views.set(key, view);
  return { doc, range, selection, view };
}

it('a delayed single tap cannot dismiss the selection made by a double tap', () => {
  vi.useFakeTimers();
  const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  try {
    const tap = () => {
      handleMousedown('book', new MouseEvent('mousedown'));
      handleMouseup('book', new MouseEvent('mouseup'));
      handleClick('book', { current: false }, false, new MouseEvent('click'));
    };
    tap();
    tap(); // same millisecond, as can happen with synthesized touch clicks
    vi.advanceTimersByTime(300);
    const clicks = () => post.mock.calls.map(([event]) => event.type).filter(type => type.endsWith('-click'));
    expect(clicks()).toEqual(['iframe-double-click']);
    vi.advanceTimersByTime(300);
    tap();
    vi.advanceTimersByTime(300);
    expect(clicks()).toEqual(['iframe-double-click', 'iframe-single-click']);
  } finally {
    post.mockRestore();
    vi.useRealTimers();
  }
});

it('exposes only bundled, enabled actions in both toolbars and the selection menu', async () => {
  const api = client();
  api.request.mockResolvedValueOnce({ plugins: ['remote', '__proto__'] });
  const page = render(reader(api));
  await act(async () => {});
  expect(screen.queryByLabelText('示例')).toBeNull();
  const enabled = client();
  page.rerender(reader(enabled));
  await waitFor(() => expect(screen.getAllByLabelText('示例')).toHaveLength(3));
  expect(document.querySelector(selectionButton)?.textContent).toBe('');
  expect(document.querySelector(selectionButton + ' svg')).toBeTruthy();
  expect(document.querySelector(mobile)?.textContent).toBe('示例');
  expect(getToolbarToolTypes(['ask-ai', 'copy'], false)).toEqual(['copy']);
  expect(enabled.bind).not.toHaveBeenCalled();
  await open(selectionButton);
  expect(screen.getByText('一段选文')).toBeTruthy();
  expect(dismiss).toHaveBeenCalledOnce();
  close();
  page.rerender(reader(enabled, '   '));
  expect(document.querySelector(selectionButton)).toBeNull();
  await open(desktop);
  expect(screen.getByText('无选文')).toBeTruthy();
});

it('collects multiple toolbar plugins behind More and preserves only the authorized launch selection', async () => {
  const api = client();
  api.request.mockResolvedValueOnce({ plugins: ['sample', 'list', 'remote'] });
  const { selection } = bookSelection('折叠前的选文');
  render(reader(api));
  const more = await screen.findByRole('button', { name: '更多' });
  expect(document.querySelector(mobile)).toBeNull();
  fireEvent.pointerDown(more);
  selection.removeAllRanges();
  fireEvent.click(more);
  const menu = await screen.findByRole('group', { name: '更多工具' });
  expect([...menu.querySelectorAll('.pbs-tool-plugin')].map(button => button.textContent)).toEqual(['示例', '列表']);
  await open();
  expect(screen.getByText('折叠前的选文')).toBeTruthy();
  expect(menu.isConnected).toBe(false);
  close();
  fireEvent.pointerDown(more);
  fireEvent.click(more);
  fireEvent.click(await screen.findByText('列表', { selector: '.pbs-reading-tools button span' }));
  expect(await screen.findByText('无选文')).toBeTruthy();
});

it('lets a toolbar-only panel access its own JSON resource without reading or clearing selections', async () => {
  const api = client();
  api.request.mockResolvedValueOnce({ plugins: ['list'] });
  const { doc, selection } = bookSelection('私有选文');
  const read = vi.spyOn(doc, 'getSelection');
  render(reader(api));
  await waitFor(() => expect(screen.getAllByLabelText('列表')).toHaveLength(2));
  expect(document.querySelector('.selection-buttons button')).toBeNull();
  const button = document.querySelector('.pbs-reading-tools .pbs-tool-list')!;
  fireEvent.pointerDown(button);
  fireEvent.click(button, { detail: 1 });
  fireEvent.click(await screen.findByText('无选文'));
  expect(read).not.toHaveBeenCalled();
  expect(selection.toString()).toBe('私有选文');
  expect(api.request.mock.calls[1]?.[0]).toBe('/api/plugins/list/books/current/items');
});

it.each([desktop, mobile])('captures the live iframe selection before toolbar focus changes on %s', async selector => {
  const { selection } = bookSelection('当前书的选文');
  bookSelection('其他书的选文', 'other-book');
  render(reader(client(), '旧的菜单文本'));
  await waitFor(() => expect(document.querySelector(selector)).toBeTruthy());
  const button = document.querySelector(selector)!;
  fireEvent.pointerDown(button, { pointerType: selector === desktop ? 'mouse' : 'touch' });
  selection.removeAllRanges();
  fireEvent.click(button, { detail: 1 });
  await screen.findByText('当前书的选文');
  close();
  await open(selector);
  expect(screen.getByText('无选文')).toBeTruthy();
});

it('discards snapshots on cancellation and relocation, and ignores off-page native selections', async () => {
  const { range, selection, view } = bookSelection('过期选文');
  render(reader(client()));
  await waitFor(() => expect(document.querySelector(mobile)).toBeTruthy());
  const button = document.querySelector(mobile)!;
  fireEvent.pointerDown(button);
  selection.removeAllRanges();
  fireEvent.pointerCancel(button);
  fireEvent.click(button, { detail: 1 });
  expect(screen.getByText('无选文')).toBeTruthy();
  close();
  selection.addRange(range);
  fireEvent.pointerDown(button);
  view.lastLocation = { cfi: 'page-2' };
  fireEvent.click(button, { detail: 1 });
  expect(screen.getByText('无选文')).toBeTruthy();
  close();
  Object.defineProperty(range, 'getBoundingClientRect', { value: () => new DOMRect(-1000, 10, 100, 20) });
  await open();
  expect(screen.getByText('无选文')).toBeTruthy();
});

it('fits the keyboard viewport', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 720, offsetTop: 0 });
  vi.stubGlobal('visualViewport', viewport);
  render(reader(client()));
  await open();
  const container = document.querySelector<HTMLElement>('[data-reader-plugin="sample"] .h-dvh')!;
  viewport.height = 380;
  viewport.offsetTop = 20;
  viewport.dispatchEvent(new Event('resize'));
  expect(container.style.height).toBe('380px');
  expect(container.style.top).toBe('20px');
});

it.each(['close', 'away', 'switch'])('revokes even a panel that does not manage its own lifetime on %s', async reason => {
  const api = client();
  const page = render(reader(api));
  await open();
  const signal = api.bind.mock.calls[0]![1];
  expect(signal.aborted).toBe(false);
  if (reason === 'close') close();
  else if (reason === 'away') page.rerender(reader(api, '', true));
  else page.rerender(reader(client()));
  expect(signal.aborted).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  if (reason === 'away') page.rerender(reader(api));
  await open();
  expect(screen.getByText('无选文')).toBeTruthy();
});
