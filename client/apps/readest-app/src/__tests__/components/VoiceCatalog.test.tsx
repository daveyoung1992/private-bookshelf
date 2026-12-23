import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { VoiceCatalog } from '@/components/privateBookshelf/VoiceCatalog';
import { shelfSchemeVars } from '@/components/privateBookshelf/colorSchemes';

const voices = Array.from({ length: 2005 }, (_, index) => ({
  id: `voice-${index}`,
  label: `音色 ${index}`,
  language: index % 2 ? 'zh-CN' : 'en',
  provider: index % 2 ? 'azure' : 'fish',
  gender: index % 2 ? 'female' : 'male',
  disabled: index === 2,
}));

function mockViewport() {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(72);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('shares the host palette with audition controls and the portaled filter sheet', async () => {
  const light = shelfSchemeVars('cherry', 'light', false);
  const dark = shelfSchemeVars('grass', 'dark', true);
  const view = (theme: typeof light) => (
    <div style={theme}>
      <VoiceCatalog voices={voices.slice(0, 4)} current='voice-1' value='voice-1'
        playingId='voice-1' autoFocus={false} onSelect={vi.fn()} onPreview={vi.fn()}
        filterSheetStyle={theme} />
    </div>
  );
  const { container, rerender } = render(view(light));
  const catalog = container.querySelector('.pbs-voice-catalog')!;
  const aliases = {
    '--vc-bg': '--surface', '--vc-field': '--surface2', '--vc-ink': '--ink',
    '--vc-muted': '--sub', '--vc-line': '--line', '--vc-accent': '--accent',
    '--vc-on-accent': '--on-accent', '--vc-soft': '--accent-soft',
  };
  for (const [alias, token] of Object.entries(aliases)) {
    expect(getComputedStyle(catalog).getPropertyValue(alias)).toContain(`var(${token},`);
  }
  const sample = screen.getByRole('button', { name: '试听候选 · 音色 1' });
  expect(getComputedStyle(sample).color).toBe('var(--vc-on-accent)');
  expect(catalog.contains(sample)).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  const sheet = await screen.findByRole('dialog', { name: '筛选音色' });
  expect(container.contains(sheet)).toBe(false);
  for (const theme of [light, dark]) {
    rerender(view(theme));
    for (const token of Object.values(aliases)) {
      expect(sheet.style.getPropertyValue(token)).toBe(theme[token as keyof typeof theme]);
    }
    expect(sheet.style.colorScheme).toBe(theme.colorScheme);
    const confirm = within(sheet).getByRole('button', { name: '确认筛选' });
    expect(getComputedStyle(confirm).color).toBe('var(--vc-on-accent)');
  }
  fireEvent.change(within(sheet).getByRole('combobox', { name: '语言' }), { target: { value: '普通话' } });
  fireEvent.click(within(sheet).getByRole('button', { name: '确认筛选' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '筛选音色' })).toBeNull());
  expect(screen.getByRole('button', { name: '移除语言筛选' })).toBeTruthy();
});

test('windows the options and audition buttons together throughout a 2,005-voice catalog', async () => {
  mockViewport();
  const onSelect = vi.fn();
  const onPreview = vi.fn();
  const { container, unmount } = render(
    <VoiceCatalog
      voices={voices}
      current='voice-8'
      value='voice-1'
      autoFocus={false}
      onSelect={onSelect}
      onPreview={onPreview}
    />,
  );
  const list = within(screen.getByRole('listbox'));
  const audition = within(screen.getByRole('group', { name: '候选音色试听' }));
  const options = list.getAllByRole('option');
  expect(options.length).toBeLessThan(40);
  expect(options[0]?.getAttribute('data-voice-id')).toBe('voice-8');
  expect(options[0]?.getAttribute('aria-setsize')).toBe('2005');
  expect(list.getByRole('option', { selected: true }).getAttribute('data-voice-id')).toBe('voice-1');
  expect(audition.getAllByRole('button')).toHaveLength(options.length);
  const disabledPreview = audition.getByRole('button', { name: '试听候选 · 音色 2' });
  expect((disabledPreview as HTMLButtonElement).disabled).toBe(true);
  expect(list.queryByRole('option', { name: /^音色 2004 / })).toBeNull();

  const scroller = container.querySelector<HTMLDivElement>('.vc-scroll')!;
  scroller.scrollTop = 35_000;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(list.queryByRole('option', { name: /^音色 8 / })).toBeNull());
  expect(list.getAllByRole('option').length).toBeLessThan(40);
  expect(audition.getAllByRole('button')).toHaveLength(list.getAllByRole('option').length);

  fireEvent.change(screen.getByRole('combobox'), { target: { value: '音色 2004' } });
  const last = await list.findByRole('option', { name: /^音色 2004 / });
  expect(last.getAttribute('aria-posinset')).toBe('1');
  fireEvent.click(audition.getByRole('button', { name: '试听候选 · 音色 2004' }));
  expect(onPreview).toHaveBeenCalledExactlyOnceWith('voice-2004');
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.mouseDown(last);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('voice-2004');
  unmount();
  expect(container.childElementCount).toBe(0);
});

test('updates controls immediately and only applies the latest search, filters and scope', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const onSelect = vi.fn();
  render(
    <VoiceCatalog
      voices={voices.slice(0, 8)}
      current=''
      value=''
      recent={['voice-1', 'voice-2']}
      autoFocus={false}
      onSelect={onSelect}
    />,
  );
  const search = screen.getByRole('combobox', { name: '搜索音色、语言或供应商' }) as HTMLInputElement;
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  const language = screen.getByRole('combobox', { name: '语言' }) as HTMLSelectElement;
  const list = screen.getByRole('listbox');
  fireEvent.change(language, { target: { value: '普通话' } });
  expect(language.value).toBe('普通话');
  expect(screen.getByRole('button', { name: '移除语言筛选' }).textContent).toContain('普通话');
  expect(screen.getAllByRole('status').some((node) => node.textContent?.includes('正在筛选音色'))).toBe(true);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(8);
  fireEvent.mouseDown(list.querySelector('[data-voice-id="voice-0"]')!);
  expect(onSelect).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(35));

  fireEvent.change(language, { target: { value: '英语' } });
  fireEvent.click(screen.getByRole('button', { name: '最近' }));
  fireEvent.change(search, { target: { value: '２' } });
  expect(language.value).toBe('英语');
  expect(search.value).toBe('２');
  expect(screen.getByRole('button', { name: '最近' }).getAttribute('aria-pressed')).toBe('true');
  act(() => vi.advanceTimersByTime(25));
  expect(screen.getAllByRole('status').some((node) => node.textContent?.includes('正在筛选音色'))).toBe(true);
  expect(list.querySelectorAll('[role="option"]')).toHaveLength(8);

  act(() => vi.advanceTimersByTime(50));
  expect(screen.getAllByRole('status').some((node) => node.textContent === '找到 1 个音色')).toBe(true);
  const options = within(screen.getByRole('listbox')).getAllByRole('option');
  expect(options).toHaveLength(1);
  expect(options[0]?.getAttribute('data-voice-id')).toBe('voice-2');
});
