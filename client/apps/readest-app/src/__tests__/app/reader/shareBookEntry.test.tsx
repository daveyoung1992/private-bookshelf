import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Upstream "Share Book" needs the Readest cloud session, which the private
// bookshelf host never has. The entry must disappear only in the private
// reader profile; the upstream profile keeps it.

const mocks = vi.hoisted(() => {
  const viewSettings = {
    scrolled: false, scrolledDirection: 'vertical', webtoonMode: false, zoomLevel: 100,
    contrast: 100, zoomMode: 'fit-page', spreadMode: 'auto', keepCoverSpread: false,
    invertImgColorInDark: false, applyThemeToPDF: false, vertical: false, rtl: false,
  };
  const book = { hash: 'hash', format: 'EPUB', title: 'Book', author: 'Author' };
  return {
    viewSettings, book,
    dispatch: vi.fn(),
    detailViewProps: null as { onShare?: () => void; onExport?: () => void } | null,
  };
});

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => ({ getBookFileSize: async () => 1, fetchBookDetails: async () => null }) },
    appService: { hasWindow: false },
  }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({
    themeMode: 'auto', isDarkMode: false, setThemeMode: vi.fn(), safeAreaInsets: null,
  }),
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    getView: () => null, getViewSettings: () => mocks.viewSettings, getViewState: () => null,
    getProgress: () => ({ location: 'epubcfi(/6/2)' }), setViewSettings: vi.fn(), recreateViewer: vi.fn(),
  }),
}));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({ getBookData: () => ({ book: mocks.book, bookDoc: {} }), getConfig: () => null }),
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ setSettingsDialogOpen: vi.fn(), setSettingsDialogBookKey: vi.fn() }),
}));
vi.mock('@/helpers/settings', () => ({ saveViewSettings: vi.fn() }));
vi.mock('@/utils/event', () => ({ eventDispatcher: { dispatch: mocks.dispatch } }));
vi.mock('@/components/Menu', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div role='menu'>{children}</div>,
}));
vi.mock('@/components/MenuItem', () => ({
  default: ({ label, onClick }: { label: string; onClick?: () => void }) => (
    <button role='menuitem' onClick={onClick}>{label}</button>
  ),
}));
vi.mock('@/components/Dialog', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('@/components/DeleteConfirmAlert', () => ({ default: () => null }));
vi.mock('@/components/Spinner', () => ({ default: () => null }));
vi.mock('@/components/metadata/useMetadataEdit', () => ({ useMetadataEdit: () => ({}) }));
vi.mock('@/components/metadata/BookDetailEdit', () => ({ default: () => null }));
vi.mock('@/components/metadata/SourceSelector', () => ({ default: () => null }));
vi.mock('@/components/metadata/BookDetailView', () => ({
  default: (props: { onShare?: () => void; onExport?: () => void }) => {
    mocks.detailViewProps = props;
    return (
      <div>
        {props.onShare && <button onClick={props.onShare}>Share Book</button>}
        {props.onExport && <button onClick={props.onExport}>Export Book</button>}
      </div>
    );
  },
}));

const loadViewMenu = async (profile: string) => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_READEST_PROFILE', profile);
  return (await import('@/app/reader/components/ViewMenu')).default;
};

const loadDetailModal = async (profile: string) => {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_READEST_PROFILE', profile);
  return (await import('@/components/metadata/BookDetailModal')).default;
};

beforeEach(() => {
  mocks.dispatch.mockClear();
  mocks.detailViewProps = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

it('hides Share Book and its orphan divider in the private reader view menu', async () => {
  const ViewMenu = await loadViewMenu('private-bookshelf');
  const { container } = render(<ViewMenu bookKey='hash-1' />);

  expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Share Book' })).toBeNull();
  // Invert Image In Dark Mode is the last entry: no divider may trail it.
  const menu = container.querySelector('[role=menu]')!;
  expect(menu.lastElementChild?.textContent).toBe('Invert Image In Dark Mode');
});

it('keeps Share Book in the upstream (non-private) reader view menu', async () => {
  const ViewMenu = await loadViewMenu('');
  const { container } = render(<ViewMenu bookKey='hash-1' />);

  const menu = container.querySelector('[role=menu]')!;
  expect(menu.lastElementChild?.textContent).toBe('Share Book');
  expect(menu.lastElementChild?.previousElementSibling?.tagName).toBe('HR');

  fireEvent.click(screen.getByRole('menuitem', { name: 'Share Book' }));
  expect(mocks.dispatch).toHaveBeenCalledWith('show-share-dialog', {
    book: mocks.book, cfi: 'epubcfi(/6/2)',
  });
});

it('removes Share Book but keeps Export Book in the private reader book details', async () => {
  const BookDetailModal = await loadDetailModal('private-bookshelf');
  render(<BookDetailModal book={mocks.book as never} isOpen onClose={vi.fn()} />);
  await waitFor(() => expect(mocks.detailViewProps).not.toBeNull());

  expect(mocks.detailViewProps!.onShare).toBeUndefined();
  expect(mocks.detailViewProps!.onExport).toBeTypeOf('function');
  expect(screen.queryByText('Share Book')).toBeNull();
  expect(screen.getByText('Export Book')).toBeTruthy();
});

it('keeps Share Book in the upstream (non-private) book details', async () => {
  const BookDetailModal = await loadDetailModal('');
  render(<BookDetailModal book={mocks.book as never} isOpen onClose={vi.fn()} />);
  await waitFor(() => expect(mocks.detailViewProps).not.toBeNull());

  expect(mocks.detailViewProps!.onShare).toBeTypeOf('function');
  fireEvent.click(screen.getByText('Share Book'));
  expect(mocks.dispatch).toHaveBeenCalledWith('show-share-dialog', { book: mocks.book });
});
