import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TTSPlayPauseButton from '@/app/reader/components/tts/TTSPlayPauseButton';

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
afterEach(cleanup);

it('keeps the Pause button usable while showing the waiting indicator', () => {
  const toggle = vi.fn();
  const props = { className: 'btn', iconSize: 32, onTogglePlay: toggle };
  const { rerender } = render(<TTSPlayPauseButton {...props} isPlaying={false} isWaiting />);
  const waiting = screen.getByRole<HTMLButtonElement>('button', { name: 'Pause', busy: true });
  expect(waiting.disabled).toBe(false);
  expect(waiting.querySelector('.loading-spinner')).not.toBeNull();
  fireEvent.click(waiting);
  expect(toggle).toHaveBeenCalledOnce();

  rerender(<TTSPlayPauseButton {...props} isPlaying />);
  expect(screen.getByRole('button', { name: 'Pause', busy: false }).querySelector('.loading-spinner')).toBeNull();

  rerender(<TTSPlayPauseButton {...props} isPlaying={false} />);
  expect(screen.getByRole('button', { name: 'Play', busy: false })).toBeTruthy();
});
