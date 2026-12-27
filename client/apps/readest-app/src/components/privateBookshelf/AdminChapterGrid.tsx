import { Button } from '@headlessui/react';
import { AlertTriangle, AudioLines, CircleHelp, Clock, GitBranch, Loader, Pause, Volume2, VolumeX } from 'lucide-react';
import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import type { ChapterGridCell } from '@/services/privateBookshelf/adminTasks';
import { chapterHref } from './AdminAudioUi';
import { chapterGridStyles } from './AdminChapterGridStyles';
import { MobileBookRows } from './AdminBooks';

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
export type GridNavigation = { target?: { ordinal: number; offset: number } };
export const ChapterGridNavigation = createContext<GridNavigation | null | undefined>(undefined);
type Rows = Props & { columns: number; navigation?: GridNavigation | null };
const desktopWidth = 128;

function ChapterRow({ index, style, data }: ListChildComponentProps<Rows>) {
  const { columns, mobile, chapters, bookId, navigation } = data;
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
        aria-label={description} title={description} onClick={event => {
          const row = event.currentTarget.parentElement;
          const main = row?.closest('.pbs-admin-main');
          if (mobile && navigation && main && row) {
            navigation.target = { ordinal, offset: row.getBoundingClientRect().top - main.getBoundingClientRect().top };
          }
          window.location.hash = chapterHref(bookId, ordinal, 'audio');
        }}>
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

export function AdminChapterGrid(props: Props) {
  const navigation = useContext(ChapterGridNavigation);
  // The overview polls while collapsed. A hidden grid must not attach to main.
  if (props.mobile && navigation === null) return null;
  return <ChapterGrid {...props} navigation={navigation} />;
}

function ChapterGrid({ bookId, chapters, mobile, navigation }: Props & Pick<Rows, 'navigation'>) {
  const inner = useRef<HTMLDivElement>(null);
  const rowHeight = mobile ? 66 : 74;
  const [layout, setLayout] = useState<{ columns: number; top?: number }>();
  const columns = layout?.columns ?? (mobile ? 3 : 4);
  const rows = Math.ceil(chapters.length / columns);
  const data = { bookId, chapters, mobile, columns, navigation };
  useLayoutEffect(() => {
    // Measure inside the desktop scroller to exclude a non-overlay scrollbar.
    const node = inner.current;
    if (!node) return;
    const measure = () => {
      const next = node.clientWidth ? Math.max(1, Math.floor(node.clientWidth / (mobile ? 84 : desktopWidth))) : columns;
      if (layout && next === columns) return;
      const main = node.closest('.pbs-admin-main');
      let top: number | undefined;
      if (mobile && main) {
        const y = main.getBoundingClientRect().top - node.getBoundingClientRect().top;
        const target = navigation?.target;
        const index = target ? chapters.findIndex(chapter => chapter.ordinal === target.ordinal) : -1;
        const offset = Math.floor(index / columns) * rowHeight - y;
        if (target && index >= 0 && (!layout || (offset > -rowHeight && offset < main.clientHeight))) {
          top = Math.floor(index / next) * rowHeight - target.offset;
        } else if (layout && y >= 0) {
          // On rotation keep the first visible chapter, or the distance past the grid.
          const row = Math.min(rows, Math.floor(y / rowHeight));
          const nextRow = row === rows ? Math.ceil(chapters.length / next) : Math.floor(row * columns / next);
          top = y + (nextRow - row) * rowHeight;
        }
      }
      setLayout({ columns: next, top });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [mobile, layout, columns, navigation, chapters, rows, rowHeight]);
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
    {mobile ? <div ref={inner}>
      {layout && <MobileBookRows key={columns} count={rows} height={rowHeight} initialTop={layout.top}>
        {(index, style) => <ChapterRow key={index} index={index} style={style} data={data} />}
      </MobileBookRows>}
    </div> : <FixedSizeList<Rows> width='100%' height={Math.min(rows, 5) * rowHeight}
      innerRef={inner} itemCount={rows} itemSize={rowHeight} overscanCount={2}
      itemData={data}>{ChapterRow}</FixedSizeList>}
  </section>;
}
