import { Button } from '@headlessui/react';
import { AlertTriangle, AudioLines, CircleHelp, Clock, GitBranch, Loader, Pause, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import type { ChapterGridCell } from '@/services/privateBookshelf/adminTasks';
import { chapterHref } from './AdminAudioUi';
import { chapterGridStyles } from './AdminChapterGridStyles';

const states = {
  failed: { label: '需处理', Icon: AlertTriangle },
  audio_processing: { label: '音频处理中', Icon: AudioLines },
  analyzing: { label: '分析中', Icon: Loader },
  audio_ready: { label: '可播放', Icon: Volume2 },
  analysis_ready: { label: '待合成', Icon: GitBranch },
  reclaimed: { label: '已回收', Icon: VolumeX },
  empty: { label: '未开始', Icon: null },
} satisfies Record<ChapterGridCell['state'], { label: string; Icon: typeof Loader | null }>;
const badges = [
  { field: 'queued', label: '排队中', Icon: Clock },
  { field: 'paused', label: '已暂停', Icon: Pause },
  { field: 'awaiting_confirmation', label: '待确认', Icon: CircleHelp },
] as const;

type Props = { bookId: string; chapters: ChapterGridCell[]; mobile: boolean };
type Rows = Props & { columns: number };
const desktopWidth = 128;

function ChapterRow({ index, style, data }: ListChildComponentProps<Rows>) {
  const { columns, mobile, chapters, bookId } = data;
  const start = index * columns;
  const gridTemplateColumns = `repeat(${columns}, ${mobile ? 'minmax(0, 1fr)' : `${desktopWidth}px`})`;
  return <div className='pbs-ch-grid-row' style={{ ...style, gridTemplateColumns }}>
    {chapters.slice(start, start + columns).map((chapter) => {
      const { title, ordinal, state } = chapter;
      const { Icon, label } = states[state];
      const flags = badges.filter(({ field }) => chapter[field]);
      const partial = state === 'analysis_ready' && chapter.audio_partial;
      const description = [title, label, ...flags.map((flag) => flag.label), partial && '部分可播'].filter(Boolean).join(' · ');
      return <Button key={ordinal} type='button' className='pbs-ch-cell' data-state={state}
        aria-label={description} title={description} onClick={() => { window.location.hash = chapterHref(bookId, ordinal, 'audio'); }}>
        <span className='pbs-ch-symbol' aria-hidden>
          {Icon && <Icon size={19} className={state === 'analyzing' ? 'motion-safe:animate-spin' : undefined} />}
          {flags.length > 0 && <span className='pbs-ch-flags'>
            {flags.map(({ field, Icon: Flag }) => <Flag key={field} size={13} strokeWidth={2.5} />)}
          </span>}
        </span>
        <span className='pbs-ch-cell-title'>{title}</span>
        <span className='pbs-ch-cell-status'>{partial ? '部分可播' : label}</span>
      </Button>;
    })}
  </div>;
}

export function AdminChapterGrid({ bookId, chapters, mobile }: Props) {
  const inner = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(mobile ? 320 : 512);
  const rowHeight = mobile ? 66 : 74;
  const columns = Math.max(1, Math.floor(width / (mobile ? 84 : desktopWidth)));
  const rows = Math.ceil(chapters.length / columns);
  useEffect(() => {
    // Measure inside the scroller to exclude a non-overlay scrollbar from the column count.
    const node = inner.current;
    if (!node) return;
    const measure = () => { if (node.clientWidth) setWidth(node.clientWidth); };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return <section className='pbs-ch-grid' aria-label='章节状态'>
    <style>{chapterGridStyles}</style>
    <div className='pbs-ch-spread'><h3>章节状态</h3><small>共 {chapters.length} 章</small></div>
    <div className='pbs-ch-legend' role='group' aria-label='状态图例'>
      {Object.entries(states).map(([state, { label, Icon }]) => <span key={state} className='badge badge-outline' data-state={state}>
        {Icon ? <Icon size={14} aria-hidden /> : <span className='pbs-ch-hollow' aria-hidden />}{label}
      </span>)}
      {badges.map(({ field, label, Icon }) => <span key={field} className='badge badge-outline'>
        <Icon size={14} aria-hidden />{label}
      </span>)}
    </div>
    {rows === 0 && <p className='pbs-admin-caption'>暂无章节状态。</p>}
    <FixedSizeList<Rows> width='100%' height={Math.min(rows, mobile ? 4 : 5) * rowHeight}
      innerRef={inner} itemCount={rows} itemSize={rowHeight} overscanCount={2}
      itemData={{ bookId, chapters, mobile, columns }}>{ChapterRow}</FixedSizeList>
  </section>;
}
