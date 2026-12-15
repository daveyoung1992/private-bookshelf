import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TTSScrubber from '@/app/reader/components/tts/TTSScrubber';
import { eventDispatcher } from '@/utils/event';

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));

const bookKey = 'book-view';

function setup() {
  vi.useFakeTimers();
  let info = { sessionId: 'first', duration: 100, position: 25, measuredFraction: 1 };
  const seek = vi.fn().mockResolvedValue(undefined);
  const preview = vi.fn();
  render(<TTSScrubber bookKey={bookKey} isEink onGetPlaybackInfo={() => info}
    onSeek={seek} onSeekPreview={preview} />);
  const slider = screen.getByRole<HTMLInputElement>('slider');
  const update = async (patch: Partial<typeof info>) => {
    info = { ...info, ...patch };
    await act(() => eventDispatcher.dispatch('tts-playback-info-change', { bookKey }));
  };
  return { slider, seek, preview, update };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('renders exact small backward seeks and duration changes on the same and a new sid', async () => {
  const { slider, update } = setup();
  await update({ position: 23, duration: 100.5 });
  expect(slider.valueAsNumber).toBe(23);
  expect(slider.max).toBe('100.5');
  await update({ sessionId: 'second', position: 22, duration: 101 });
  expect(slider.valueAsNumber).toBe(22);
  expect(slider.max).toBe('101');
});

it('cancels pointer and delayed keyboard seeks and commits a fresh gesture only once', async () => {
  const { slider, seek, preview, update } = setup();
  fireEvent.pointerDown(slider);
  fireEvent.change(slider, { target: { value: '45.2' } });
  fireEvent.pointerCancel(slider);
  fireEvent.pointerUp(slider);
  expect(slider.valueAsNumber).toBe(25);
  expect(seek).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();

  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  fireEvent.change(slider, { target: { value: '26' } });
  fireEvent.keyUp(slider, { key: 'ArrowRight' });
  await update({ sessionId: 'second', position: 10, duration: 101 });
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(slider.valueAsNumber).toBe(10);
  expect(seek).not.toHaveBeenCalled();

  fireEvent.pointerDown(slider);
  fireEvent.change(slider, { target: { value: '15.3' } });
  await act(async () => {
    fireEvent.pointerUp(slider);
    fireEvent.touchEnd(slider);
    await update({ position: 15.3 });
  });
  expect(seek).toHaveBeenCalledExactlyOnceWith(15.3);
});
