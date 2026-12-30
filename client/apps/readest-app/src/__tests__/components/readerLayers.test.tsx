import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { afterPlayerClose, useReaderLayer } from '@/components/privateBookshelf/readerLayers';

function Picker() {
  const [filter, setFilter] = useState(false);
  useReaderLayer(filter ? 'filter' : '', layer => setFilter(!!layer), true, 'voice');
  return <button onClick={() => setFilter(!filter)}>{filter ? 'cancel' : 'filter'}</button>;
}

function Reader() {
  const [page, setPage] = useState<'voice' | 'speed' | ''>('');
  useReaderLayer(page, setPage);
  return <>
    <button onClick={() => setPage('voice')}>voice</button>
    <button onClick={() => setPage('speed')}>speed</button>
    {page === 'voice' && <Picker />}
  </>;
}

function pop(state: unknown) {
  act(() => {
    history.replaceState(state, '');
    window.dispatchEvent(new PopStateEvent('popstate', { state }));
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  history.replaceState(null, '', '/');
});

it('traverses nested layers without replaying pushes or persisting a filter draft', () => {
  history.replaceState({ __N: true, options: { scroll: false } }, '', '/readest/');
  const push = vi.spyOn(history, 'pushState');
  const go = vi.spyOn(history, 'go').mockImplementation(() => {});
  const { unmount } = render(<Reader />);
  fireEvent.click(screen.getByText('voice'));
  const voice = history.state;
  fireEvent.click(screen.getByText('filter'));
  const filter = history.state;
  expect(filter.options).toEqual({ scroll: false, pbsLayers: [
    { owner: expect.any(String), layer: 'voice' }, { owner: expect.any(String), layer: 'filter' },
  ] });
  expect(location.pathname).toBe('/readest/');
  pop(voice);
  expect(screen.getByText('filter')).toBeTruthy();
  pop({ __N: true, options: { pbsLayers: [] } });
  expect(screen.queryByText('filter')).toBeNull();
  pop(voice);
  pop(filter);
  expect(go).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('cancel'));
  expect(go).toHaveBeenCalledExactlyOnceWith(-1);
  pop(voice);
  fireEvent.click(screen.getByText('speed'));
  expect(push).toHaveBeenCalledTimes(2);
  expect(history.state.options.pbsLayers.map((item: { layer: string }) => item.layer)).toEqual(['speed']);
  unmount();
  render(<Reader />);
  pop(voice);
  expect(screen.queryByText('filter')).toBeNull();
});

it('only routes to reading once the player has returned to its own parent', () => {
  const read = vi.fn();
  const player = { options: { pbsLayers: [{ owner: 'visit', layer: 'player' }] } };
  history.replaceState(player, '', '/readest/');
  afterPlayerClose(read);
  expect(read).not.toHaveBeenCalled();
  pop({ options: { pbsLayers: [] } });
  expect(read).toHaveBeenCalledOnce();
  pop(player);
  afterPlayerClose(read);
  history.replaceState(null, '', '/readest/reader.html');
  pop(null);
  expect(read).toHaveBeenCalledOnce();
});
