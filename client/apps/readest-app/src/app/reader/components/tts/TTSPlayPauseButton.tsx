import { MdOutlinePause, MdPauseCircleFilled, MdPlayArrow, MdPlayCircleFilled } from 'react-icons/md';
import { LoaderCircle, Pause, Play } from 'lucide-react';
import { useTranslation } from '@/hooks/useTranslation';

interface TTSPlayPauseButtonProps {
  isPlaying: boolean;
  isWaiting?: boolean;
  onTogglePlay: () => void;
  className: string;
  iconSize: number;
  filled?: boolean;
  bookshelf?: boolean;
  label?: string;
}

export default function TTSPlayPauseButton({
  isPlaying,
  isWaiting,
  onTogglePlay,
  className,
  iconSize,
  filled,
  bookshelf,
  label,
}: TTSPlayPauseButtonProps) {
  const _ = useTranslation();
  const PauseIcon = filled ? MdPauseCircleFilled : MdOutlinePause;
  const PlayIcon = filled ? MdPlayCircleFilled : MdPlayArrow;
  const Icon = bookshelf ? (isPlaying ? Pause : Play) : (isPlaying ? PauseIcon : PlayIcon);

  return (
    <button
      type='button'
      className={className}
      aria-label={label ?? (isPlaying || isWaiting ? _('Pause') : _('Play'))}
      aria-busy={isWaiting || undefined}
      onClick={onTogglePlay}
    >
      {isWaiting && bookshelf ? (
        <LoaderCircle aria-hidden='true' size={iconSize} className='motion-safe:animate-spin' />
      ) : isWaiting ? (
        <span
          aria-hidden='true'
          className='inline-grid place-items-center'
          style={{ width: iconSize, height: iconSize }}
        >
          <span className='loading loading-spinner loading-sm' />
        </span>
      ) : (
        <Icon size={iconSize} />
      )}
    </button>
  );
}
