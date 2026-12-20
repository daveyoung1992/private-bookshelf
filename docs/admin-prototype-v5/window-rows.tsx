import { FixedSizeList, type ListChildComponentProps } from "react-window";
import { Button } from "@headlessui/react";
import { useLayoutEffect, useState, useRef, useSyncExternalStore, type ReactNode } from "react";
const narrow = matchMedia("(max-width: 879px)");
const listen = (cb: () => void) => {
  narrow.addEventListener("change", cb);
  return () => narrow.removeEventListener("change", cb);
};
export const useMobile = () => useSyncExternalStore(listen, () => narrow.matches);
const memory = new Map<string, { top: number; count: number; page: number }>();
const batch = 32;
const inspect = new URLSearchParams(location.search).has("inspect");
type Props<T> = {
  items: readonly T[];
  id: string;
  height: number;
  render: (v: T, index: number) => ReactNode;
  className?: string;
  initial?: number;
  space?: number;
};
function Row({ data, index, style }: ListChildComponentProps) {
  return (
    <div
      className="window-item"
      style={style}
      data-item={index + data.start}
      role="listitem"
      aria-posinset={index + data.start + 1}
      aria-setsize={data.items.length}
    >
      {data.render(data.items[index + data.start], index + data.start)}
    </div>
  );
}
export function WindowRows<T>(props: Props<T>) {
  const mobile = useMobile();
  const key = props.id + "|" + mobile;
  return props.items.length ? <Rows key={key} {...props} mobile={mobile} identity={key} /> : null;
}
function Rows<T>({
  items,
  height,
  id,
  render,
  initial = 0,
  className = "",
  mobile,
  identity,
  space,
}: Props<T> & { mobile: boolean; identity: string }) {
  const host = useRef<HTMLDivElement>(null);
  const list = useRef<FixedSizeList>(null);
  const size = items.length;
  const center = Math.max(0, Math.min(size - 1, initial));
  const saved = memory.get(identity);
  const [page, show] = useState(saved?.page ?? Math.floor(center / batch));
  const [count, load] = useState(Math.max(saved?.count ?? 0, batch, center + batch));
  const [visible, measure] = useState(0);
  const [capacity, resize] = useState(space ?? 340);
  const first = mobile ? 0 : Math.min(page, Math.floor((size - 1) / batch)) * batch;
  const loaded = Math.min(size - first, mobile ? count : batch);
  const top = Math.min(
    Math.max(0, loaded * height - 1),
    saved?.top ?? Math.max(0, center - first - 2) * height,
  );
  useLayoutEffect(() => {
    const el = host.current!;
    const update = () => {
      const sheet = el.closest(".sheet");
      const base = sheet?.getBoundingClientRect().top ?? 0;
      const y = el.getBoundingClientRect().top - base + (sheet ? sheet.scrollTop : window.scrollY);
      const available = (sheet ? innerHeight * 0.88 : innerHeight) - y - (sheet ? 32 : mobile ? 108 : 84);
      resize(space ?? Math.max(Math.min(2 * height, 235), Math.floor(available)));
    };
    const handle = requestAnimationFrame(update);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(handle);
      window.removeEventListener("resize", update);
    };
  }, [space, mobile]);
  const viewport = Math.min(loaded * height, capacity);
  const change = (n: number) => {
    memory.set(identity, { top: 0, page: n, count });
    show(n);
    list.current?.scrollTo(0);
  };
  return (
    <div
      className="window-root"
      ref={host}
      data-total={size}
      data-loaded={loaded}
      aria-label={id.split("/")[0]}
    >
      <FixedSizeList
        className={"window-scroll " + className}
        ref={list}
        height={viewport}
        width="100%"
        itemSize={height}
        itemCount={loaded}
        initialScrollOffset={top}
        overscanCount={4}
        itemData={{ items, render, start: first }}
        onScroll={({ scrollOffset }) => {
          if (host.current && !host.current.clientHeight) return;
          memory.set(identity, { top: scrollOffset, page, count });
          if (memory.size > 160) memory.delete(memory.keys().next().value!);
        }}
        onItemsRendered={({ visibleStopIndex, overscanStartIndex, overscanStopIndex }) => {
          if (inspect) measure(overscanStopIndex - overscanStartIndex + 1);
          if (mobile && loaded < size && visibleStopIndex >= loaded - 6) load(loaded + batch);
        }}
      >
        {Row}
      </FixedSizeList>
      {inspect && (
        <small className="window-meter">
          共 {size} 项 · 已载入 {loaded} · 当前渲染 {visible} 项
        </small>
      )}
      {!mobile && size > batch && (
        <div className="spread">
          <Button disabled={!first} onClick={() => change(page - 1)}>
            上一页
          </Button>
          <small>
            {Math.floor(first / batch) + 1} / {Math.ceil(size / batch)}
          </small>
          <Button disabled={first + loaded >= size} onClick={() => change(page + 1)}>
            下一页
          </Button>
        </div>
      )}
    </div>
  );
}
