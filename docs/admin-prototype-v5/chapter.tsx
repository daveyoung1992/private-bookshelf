import { useState, useEffect, useLayoutEffect, useRef } from "react";
import { Grip } from "./navigation";
import { WindowRows, useMobile } from "./window-rows";
const listOffsets = new Map<string, number>();
import { Button as B, Input, Select, Checkbox, Dialog, DialogPanel, DialogTitle } from "@headlessui/react";
import {
  Search,
  Play,
  Pause,
  Undo2,
  Headphones,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  RefreshCw,
  Trash2,
  ScanText,
  Plus,
  Folder,
  Check,
  Mic2,
  X,
  SlidersHorizontal,
} from "lucide-react";
import { useDemo } from "./demo";
import type { Props } from "./types";
export const pages: [string, string, string, string, string][] = [
  [
    "0",
    "书库",
    "首页",
    "书名进章节列表，右侧更多直接处理低频操作。",
    "书名、作者、分类、上下架、导入、分组；不设书级中转页。",
  ],
  [
    "0/0",
    "章节列表",
    "书库 → 雾港来信",
    "上次听到的位置优先，未选择时桌面不展示可操作旧章节。",
    "2168 章，可按标题、章号、状态查找。人物与配音只从章节列表进入。",
  ],
  [
    "0/0/150/1",
    "已有录音",
    "章节列表 → 第147章",
    "播放和重录优先，删除单独确认。",
    "播放、定位、暂停、后退、详情、重录和删除。进度仅模拟。",
  ],
  [
    "0/0/150/1/detail",
    "录音详情",
    "音频 → 录音详情",
    "低频信息独立查看，不编辑绑定。",
    "实际音色、大小、时长、生成日期和片段；旧录音不随换声改变。",
  ],
  [
    "0/0/150/1/audio",
    "重录范围",
    "音频 → 重新生成音频",
    "默认本章，连续范围用快捷章数或搜索。",
    "本章、连续、全书。未分析时先补齐分析。",
  ],
  [
    "0/0/150/1/range",
    "选择连续章节",
    "重录范围 → 连续章节",
    "首尾显示原书标题，按章数选择包含起始章。",
    "含跨章缺口提示，无法静默跳过未分析章节。",
  ],
  [
    "0/0/150/1/pickStart",
    "查找起始章",
    "连续章节 → 起始章节",
    "按章号、标题定位。",
    "调整起点越过终点时同步向后移动终点。",
  ],
  [
    "0/0/150/1/pickEnd",
    "查找截止章",
    "连续章节 → 结束章节",
    "整屏查找，避免滚动数千项。",
    "搜索标题或章号，手机滚动续载，桌面分页。早于起点不可选。",
  ],
  [
    "0/0/150/1/confirmAudio",
    "确认重录",
    "重录范围 → 下一步",
    "最后核对书名、章名、数量和费用。",
    "重录已有音频，沿用最新分析；范围可返回修改。",
  ],
  [
    "0/0/150/1/sync",
    "更新变化的录音",
    "音频 → 分析更新提示 → 更新音频",
    "直接复用刚完成的分析。",
    "只重录变化片段，费用确认；独立模拟该提示。",
  ],
  [
    "0/0/150/1/delete",
    "删除录音",
    "音频 → 删除本章音频",
    "危险操作独立，明确仅删除本章录音。",
    "只删录音，播放或处理中受保护。",
  ],
  ["0/0/152/1", "尚无录音", "章节列表 → 第149章", "有分析即可直接生成。", "保留分析，和未分析状态分开。"],
  [
    "0/0/155/1",
    "待分析",
    "章节列表 → 第152章",
    "说明为什么不能录音，直接去分析。",
    "允许先分析，初次分析需正式服务接入。",
  ],
  [
    "0/0/150/2",
    "人物对白与语气",
    "选章 → 分析",
    "逐条展示说话人、原文和语气。",
    "重新分析、断句和纠音。切换角色查看本章人物。",
  ],
  [
    "0/0/150/2/analysis",
    "分析范围",
    "分析 → 重新分析",
    "与重录共用选章，默认只做分析。",
    "可勾选更新变化录音，说明额外合成消耗。",
  ],
  [
    "0/0/150/2/confirmAnalysis",
    "核对分析",
    "分析范围 → 下一步",
    "明确操作是否涉及音频。",
    "确认后转任务；成功自动更新，无额外人工步骤。",
  ],
  [
    "0/0/150/2/pronounce",
    "断句与纠音",
    "分析 → 断句与纠音",
    "按原文选位置，读音和停顿一起调整。",
    "支持本处、全书同词、恢复默认，示例为固定词。",
  ],
];
import { ChapterVoices, speakerName } from "./voices";
import { chapterTitle, matchesTitle } from "./titles";
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const clean = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
import {
  originalRecording,
  chapterLines,
  initialAudio,
  initialAnalysis,
  listening,
  includesChapter,
} from "./stock";
export function Chapter({
  route,
  go,
  books,
  enqueue,
  notify,
  tasks,
  recordings,
  save,
  casts,
  changes,
}: Props & { save: any; casts: any; changes: any }) {
  const [, key, number, t, act = ""] = route,
    b = +key,
    book = books[b],
    total = book?.total || 1,
    n = Number(number) || 1,
    view = t === "3" ? 3 : t === "2" ? 2 : 1,
    id = `${b}/${n}`,
    anchor = Math.min(listening(b) ?? 1, total);
  const mobile = useMobile();
  const [lastFix, fix] = useDemo<Record<string, number>>("pendingfix", {});
  const [q, find] = useDemo("book-q", ""),
    [cat, category] = useDemo("book-filter", "全部分类"),
    [enabled, shelf] = useDemo("shelf", "全部状态"),
    [filters, toggle] = useDemo("filter-show", false),
    [term, search] = useDemo("term/" + b, ""),
    [filter, filterBy] = useDemo("filter/" + b, "全部"),
    [query, pick] = useState(""),
    [offset, jump] = useDemo<number | null>("page/" + b, null),
    [pos, seek] = useState(0),
    [playing, play] = useState(false),
    [range, mode] = useState("本章"),
    [start, from] = useState(n),
    [end, to] = useState(n),
    [update, check] = useState(false),
    [fixes, setFixes] = useDemo<Record<string, string>>("pronounce", {}),
    [word, change] = useState("长街"),
    [reading, sound] = useState("cháng jiē"),
    [pause, stop] = useState("自然停顿"),
    [all, global] = useState(false);
  const duration = 536 + (n % 3),
    title = (i: number) => chapterTitle(book, i);
  const known = (i: number) => !!changes[b + "/" + i] || initialAnalysis(b, i);
  const status = (i: number) =>
    recordings[b + "/" + i] || (initialAudio(b, i) ? "可播放" : known(i) ? "待生成" : "待分析");
  const match = (i: number, s: string) => matchesTitle(title(i), s);
  const size = Array.from({ length: total }, (_, i) => i + 1),
    matches = size.filter((i) => match(i, term) && (filter === "全部" || status(i) === filter)),
    chapter = (i: number, v = view) => `0/${b}/${i}/${v}`,
    open = (a: string) => go(`${chapter(n)}/${a}`),
    close = () => go(chapter(n)),
    reset = () => {
      filterBy("全部");
      search("");
      jump(null);
    };
  const active = tasks.filter((a) => a.b === b && ["进行中", "已暂停"].includes(a.status)),
    busy = active.some((a) => includesChapter(a, n)),
    available = status(n) === "可播放",
    task = tasks.find((a) => a.b === b && includesChapter(a, n) && a.id !== "3");
  const at = matches.indexOf(number ? n : anchor),
    base = Math.max(0, Math.floor((at < 0 ? 0 : at) / 50) * 50),
    first = Math.min(Math.max(0, offset ?? base), Math.max(0, Math.floor((matches.length - 1) / 50) * 50));
  const directory = useRef<HTMLDivElement>(null);
  useEffect(() => {
    play(false);
    seek(0);
    from(n);
    to(n);
    mode("本章");
    check(false);
    change("长街");
    sound("cháng jiē");
    stop("自然停顿");
    global(false);
  }, [id]);
  const listKey = JSON.stringify([b, term, filter, first]);
  useEffect(() => {
    play(false);
    pick("");
    if (act === "range" || act === "pickEnd" || act === "pickStart") mode("连续章节");
    if (act === "range" && start === end) to(Math.min(total, n + 1));
  }, [act, view]);
  useEffect(() => {
    if (!playing) return;
    const x = setInterval(() => seek((p) => Math.min(duration, p + 1)), 1000);
    return () => clearInterval(x);
  }, [playing, duration]);
  useEffect(() => {
    if (pos === duration) play(false);
  }, [pos]);
  useLayoutEffect(() => {
    const l = directory.current;
    if (!l || !l.clientHeight) return;
    const item = l.querySelector("[aria-current]") as HTMLElement;
    l.scrollTop = listOffsets.get(listKey) ?? (item ? item.offsetTop - 98 : 0);
    if (
      number &&
      item &&
      (item.offsetTop < l.scrollTop || item.offsetTop + item.offsetHeight > l.scrollTop + l.clientHeight)
    )
      l.scrollTop = item.offsetTop - 98;
  }, [listKey, id, number, act]);
  const results = books
    .map((a, i) => ({ ...a, i }))
    .sort((a, b) => Number(!!b.imported) - Number(!!a.imported) || (a.imported ? b.i - a.i : a.i - b.i))
    .filter(
      (a) =>
        !a.deleted &&
        clean(a.name + a.author).includes(clean(q)) &&
        (cat === "全部分类" || cat === a.category) &&
        (enabled === "全部状态" || a.enabled === (enabled === "已上架")),
    );
  if (!key)
    return (
      <>
        <header>
          <h1>书库</h1>
          <B className="primary compact" onClick={() => go("library/add")}>
            <Plus />
            添加书籍
          </B>
        </header>
        <div className="tools">
          <label className="search">
            <Search />
            <Input placeholder="书名或作者" value={q} onChange={(e) => find(e.target.value)} />
          </label>
          <B onClick={() => toggle(!filters)}>
            <SlidersHorizontal />
            筛选
          </B>
        </div>
        {filters && (
          <div className="line">
            <Select aria-label="分类" value={cat} onChange={(e) => category(e.target.value)}>
              {[...new Set(["全部分类", ...books.map((a) => a.category)])].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
            <Select aria-label="上架状态" value={enabled} onChange={(e) => shelf(e.target.value)}>
              {["全部状态", "已上架", "未上架"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
          </div>
        )}
        <div className="spread">
          <strong>{results.length} 本书</strong>
          <B className="text" onClick={() => go("library/groups")}>
            <Folder />
            分类与分组
          </B>
        </div>
        <div className="box shelf virtual-shelf">
          <WindowRows
            items={results}
            id={JSON.stringify(["books", q, cat, enabled, books.length])}
            height={mobile ? 116 : 154}
            render={({ name, i, author, enabled, total, cover, category }) => (
              <div className="bookrow" key={i}>
                <B onClick={() => go(`0/${i}`)}>
                  {cover?.startsWith("blob:") ? (
                    <img className="cover" src={cover} alt="" />
                  ) : (
                    <span
                      className={"cover c" + (i % 4)}
                      style={cover?.startsWith("#") ? { background: cover } : {}}
                    >
                      {name.slice(0, 5)}
                    </span>
                  )}
                  <span>
                    <strong>{name}</strong>
                    <small>
                      {author} · {category}
                    </small>
                    <small className="meta">
                      {total.toLocaleString("zh-CN")} 章{" "}
                      <span className={enabled ? "available" : "unlisted"}>
                        {enabled ? "已上架" : "未上架"}
                      </span>
                    </small>
                  </span>
                </B>
                <B aria-label={name + "更多操作"} onClick={() => go(`library/more/${i}`)}>
                  <MoreHorizontal />
                </B>
              </div>
            )}
          />
          {!results.length && (
            <B
              onClick={() => {
                find("");
                category("全部分类");
                shelf("全部状态");
              }}
            >
              没有结果，清除筛选
            </B>
          )}
        </div>
      </>
    );
  if (!book || book.deleted || n > total) return <B onClick={() => go("0")}>内容不可用，返回书库</B>;
  const showDetail =
    number && matches.includes(n) && (mobile || matches.slice(first, first + 50).includes(n));
  const pickStart = act === "pickStart",
    list = size.filter((i) => (pickStart || i >= start) && match(i, query));
  const jumpPage = (a: number, len: number, limit: number, move: (i: number) => void) => (
    <div className="spread">
      <B disabled={!a} onClick={() => move(a - limit)}>
        上一页
      </B>
      <small>
        {1 + Math.floor(a / limit)} / {Math.max(1, Math.ceil(len / limit))}
      </small>
      <B disabled={a + limit >= len} onClick={() => move(a + limit)}>
        下一页
      </B>
    </div>
  );
  const analysis = view === 2,
    action = analysis ? "analysis" : "audio",
    actionName = analysis ? (known(n) ? "重新分析" : "分析章节") : available ? "重新生成音频" : "生成音频";
  if (pickStart || act === "pickEnd")
    return (
      <>
        <header>
          <B onClick={() => open(action)}>
            <ChevronLeft />
            返回范围
          </B>
          <h2>选择{pickStart ? "起始" : "结束"}章节</h2>
        </header>
        <label className="search">
          <Search />
          <Input
            placeholder="输入章号或标题"
            value={query}
            onChange={(e) => {
              pick(e.target.value);
            }}
          />
        </label>
        <div className="box pad">
          <WindowRows
            items={list}
            id={JSON.stringify(["pick", act, b, start, query])}
            height={62}
            initial={query ? 0 : list.indexOf(pickStart ? start : end)}
            render={(i) => (
              <B
                key={i}
                className="row"
                onClick={() => {
                  if (pickStart) {
                    from(i);
                    to(Math.max(i, end));
                  } else to(i);
                  mode("连续章节");
                  open(action);
                }}
              >
                {title(i)}
                {i === (pickStart ? start : end) && <Check />}
              </B>
            )}
          />
          {!list.length && <p>没有找到{!pickStart ? "起始章之后的" : ""}章节，试试其他章名。</p>}
        </div>
      </>
    );
  const a = range === "本章" ? n : range === "全书" ? 1 : start,
    z = range === "本章" ? n : range === "全书" ? total : end,
    count = z - a + 1;
  const missing = analysis ? 0 : size.filter((i) => i >= a && i <= z && !known(i)).length,
    conflict = active.find((x) =>
      x.targets ? x.targets.some((i) => i >= a && i <= z) : x.start <= z && x.end >= a,
    ),
    confirm = act.startsWith("confirm");
  const changesNeeded = available && (changes[id] === "分析已更新" || !!lastFix[id]);
  const recorded = casts[id] ?? originalRecording(b, n);
  const voiceCount = new Set(Object.values(recorded)).size;
  const lines = chapterLines(b, n, !!changes[id]?.startsWith("分析")).map(([s, ...rest]) => [
    speakerName(b, s),
    ...rest,
  ]);
  const fixKey = all ? "all/" + b : id;
  const submit = () => {
    if (!analysis || update) fix((v) => ({ ...v, [id]: 0 }));
    enqueue({ b, start: a, end: z, name: actionName, analysis, audio: !analysis || update });
    close();
  };
  const panel = (
    <Dialog open={!!act} onClose={close} className="overlay">
      <div className="shade" />
      <DialogPanel className="sheet">
        <Grip close={close} />
        <div className="spread">
          <DialogTitle as="h2">
            {act === "sync"
              ? "更新音频"
              : act === "delete"
                ? "删除本章音频"
                : act === "detail"
                  ? "录音详情"
                  : act === "pronounce"
                    ? "断句与纠音"
                    : actionName}
          </DialogTitle>
          <B aria-label="关闭" onClick={close}>
            <X />
          </B>
        </div>
        <small>
          《{book.name}》 · {title(n)}
        </small>
        {act === "sync" ? (
          <>
            <p>按最新分析只重录有变化的片段。不再调用 AI，可能消耗语音合成额度。</p>
            <B
              disabled={busy}
              className="primary"
              onClick={() => {
                fix((v) => ({ ...v, [id]: 0 }));
                enqueue({ b, start: n, end: n, name: "更新音频", audio: true });
                close();
              }}
            >
              确认更新音频
            </B>
            <B onClick={close}>取消</B>
          </>
        ) : act === "delete" ? (
          <>
            <strong>仅删除这一章的录音</strong>
            <p>保留正文、分析和其他章节。再次收听时可能产生合成用量。</p>
            <B
              className="primary red"
              disabled={!available || busy || playing}
              onClick={() => {
                save((s: any) => ({ ...s, [id]: "已删除" }));
                notify("已删除本章音频");
                close();
              }}
            >
              确认删除音频
            </B>
            <B onClick={close}>取消</B>
          </>
        ) : act === "detail" ? (
          <>
            <div className="selection">
              时长 {fmt(duration)} · 82 段 · 6.4 MB<small>今天 09:20 生成 · {voiceCount} 个声音</small>
            </div>
            <h2>实际录音用声</h2>
            {Object.entries(recorded).map(([name, voice]) => (
              <div className="spread" key={name}>
                <span>{name}</span>
                <strong>{String(voice)}</strong>
              </div>
            ))}
            <B onClick={close}>完成</B>
          </>
        ) : act === "pronounce" ? (
          <>
            <p>船靠岸了，长街尽头传来钟声。</p>
            <label>
              原文位置
              <Select
                value={word}
                onChange={(e) => {
                  change(e.target.value);
                  sound(e.target.value === "长街" ? "cháng jiē" : "zhōng shēng");
                }}
              >
                <option>长街</option>
                <option>钟声</option>
              </Select>
            </label>
            <label>
              读音
              <Input value={reading} onChange={(e) => sound(e.target.value)} />
            </label>
            <label>
              词后停顿
              <Select value={pause} onChange={(e) => stop(e.target.value)}>
                {["自然停顿", "不断开", "短停顿", "长停顿"].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </label>
            <Checkbox className="check" checked={all} onChange={global}>
              <i>{all && <Check />}</i>应用到全书同词
            </Checkbox>
            <B
              className="primary"
              disabled={!reading.trim()}
              onClick={() => {
                fix((v) => ({ ...v, [id]: 1 }));
                setFixes((old) => ({ ...old, [fixKey]: `${word} · ${reading} · ${pause}` }));
                close();
              }}
            >
              保存调整
            </B>
            <B
              onClick={() => {
                setFixes((old) => ({ ...old, [fixKey]: "" }));
                close();
              }}
            >
              恢复默认
            </B>
          </>
        ) : (
          <>
            {!confirm && (
              <>
                <div className="tabs">
                  {["本章", "连续章节", "全书"].map((x) => (
                    <B key={x} aria-pressed={range === x} onClick={() => mode(x)}>
                      {x}
                    </B>
                  ))}
                </div>
                {range === "连续章节" && (
                  <>
                    <B className="range" onClick={() => open("pickStart")}>
                      起始章节<span>{title(a)}</span>
                      <ChevronRight />
                    </B>
                    <B className="range" onClick={() => open("pickEnd")}>
                      结束章节<span>{title(z)}</span>
                      <ChevronRight />
                    </B>
                    <div className="line fast">
                      {[5, 10, 20, 50].map((m) => (
                        <B key={m} disabled={a + m - 1 > total} onClick={() => to(a + m - 1)}>
                          {m} 章
                        </B>
                      ))}
                    </div>
                  </>
                )}
                {analysis && (
                  <Checkbox className="check" checked={update} onChange={check}>
                    <i>{update && <Check />}</i>同时更新受影响的音频
                  </Checkbox>
                )}
              </>
            )}
            <div className="selection">
              <strong>
                {range} · 共 {count} 章
              </strong>
              {title(a)}
              {z !== a && <span>至 {title(z)}</span>}
            </div>
            <p>
              {analysis
                ? update
                  ? "重新分析，只重录有变化的片段。"
                  : "只更新分析，现有录音不变。"
                : "沿用最新分析与当前配音，完整录制每一章。"}
            </p>
            {missing > 0 ? (
              <>
                <p className="danger">{missing} 章尚未分析。先分析该范围或缩小范围。</p>
                <B onClick={() => go(`${chapter(n, 2)}/analysis`)}>先分析该范围</B>
              </>
            ) : conflict ? (
              <B onClick={() => go(`tasks/detail/${conflict.id}`)}>范围内有未完成任务，查看进度</B>
            ) : (
              <>
                <div className="hint">
                  {analysis ? (update ? "分析和语音合成" : "AI 分析") : "语音合成"}可能消耗额度。
                  {range === "全书" ? "已选全书，请核对数量。" : ""}
                </div>
                <B
                  className="primary"
                  onClick={() => (confirm ? submit() : open(analysis ? "confirmAnalysis" : "confirmAudio"))}
                >
                  {confirm ? `确认${analysis ? "分析" : "录制"} ${count} 章` : "下一步，核对范围"}
                </B>
              </>
            )}
            <B onClick={() => (confirm ? open(action) : close())}>{confirm ? "修改范围" : "取消"}</B>
          </>
        )}
      </DialogPanel>
    </Dialog>
  );
  const player = (
    <div className="player">
      <div className="spread">
        <span>
          <Headphones /> 已保存录音
        </span>
        <span className="light">模拟播放</span>
      </div>
      <div className="transport">
        <B
          className="play"
          aria-label={playing ? "暂停" : "播放音频"}
          onClick={() => {
            if (pos === duration) seek(0);
            play(!playing);
          }}
        >
          {playing ? <Pause /> : <Play fill="currentColor" />}
        </B>
        <div className="track">
          <div className="wave">
            {Array.from({ length: 78 }, (_, i) => (
              <i
                key={i}
                style={{
                  height: 6 + Math.abs(Math.cos(i * 1.4) * Math.sin(i * 3.3)) * 36,
                  background: i / 78 <= pos / duration ? "#faf7ec" : "#85aea5",
                }}
              />
            ))}
          </div>
          <input
            type="range"
            aria-label="播放进度"
            min={0}
            max={duration}
            value={pos}
            onChange={(e) => seek(+e.target.value)}
          />
          <div className="spread">
            <span>{fmt(pos)}</span>
            <span>{fmt(duration)}</span>
          </div>
        </div>
      </div>
      <div className="spread">
        <small>分角色朗读 · {voiceCount} 个声音</small>
        <B onClick={() => seek(Math.max(0, pos - 15))}>
          <Undo2 size={15} /> 15 秒
        </B>
      </div>
    </div>
  );

  const listView = (
    <div className="directory box">
      <div className="pad">
        <div className="spread">
          <h2>章节列表</h2>
          <B className="text" onClick={() => go(`cast/${b}`)}>
            <Mic2 />
            人物与配音
          </B>
        </div>
        <label className="search">
          <Search />
          <Input
            aria-label="查找章节"
            placeholder="输入章号或标题"
            value={term}
            onChange={(e) => {
              search(e.target.value);
              jump(null);
            }}
          />
          {term && (
            <B aria-label="清空" onClick={reset}>
              <X />
            </B>
          )}
        </label>
        <div className="spread">
          <small>共 {matches.length} 章</small>
          <Select
            aria-label="筛选状态"
            value={filter}
            onChange={(e) => {
              filterBy(e.target.value);
              jump(null);
            }}
          >
            {["全部", "可播放", "待生成", "待分析", "已删除"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Select>
        </div>
      </div>
      {mobile ? (
        !number && (
          <>
            {matches.length ? (
              <WindowRows
                className="chapters"
                items={matches}
                id={listKey}
                initial={at}
                height={62}
                render={(i) => (
                  <B aria-current={i === anchor ? "true" : undefined} onClick={() => go(chapter(i))}>
                    <span>{title(i)}</span>
                    <small className={status(i) === "可播放" ? "ready" : ""}>{status(i)}</small>
                  </B>
                )}
              />
            ) : (
              <div className="chapters">
                <B onClick={reset}>没有结果，清除筛选</B>
              </div>
            )}
          </>
        )
      ) : (
        <>
          <div
            className="chapters"
            ref={directory}
            onScroll={(e) => {
              if (e.currentTarget.clientHeight) listOffsets.set(listKey, e.currentTarget.scrollTop);
            }}
          >
            {matches.slice(first, first + 50).map((i) => (
              <B
                key={i}
                aria-current={i === (number ? n : anchor) ? "true" : undefined}
                onClick={() => {
                  if (directory.current) listOffsets.set(listKey, directory.current.scrollTop);
                  go(chapter(i));
                }}
              >
                <span>{title(i)}</span>
                <small className={status(i) === "可播放" ? "ready" : ""}>{status(i)}</small>
              </B>
            ))}
            {!matches.length && <B onClick={reset}>没有结果，清除筛选</B>}
          </div>
          {matches.length > 50 && jumpPage(first, matches.length, 50, (x) => jump(x))}
        </>
      )}
    </div>
  );
  return (
    <>
      <div className="bookbar">
        <B className="desk" onClick={() => go("0")}>
          <ChevronLeft />
          书库
        </B>
        <B className="phone" onClick={() => (number ? go(`0/${b}`) : go("0"))}>
          <ChevronLeft />
          {number ? "章节列表" : "书库"}
        </B>
        <strong>{book.name}</strong>
      </div>
      <div className={"columns " + (number ? "selected" : "")}>
        {listView}
        <div className="detail box">
          {!showDetail ? (
            <>
              <h2>请选择章节</h2>
              <p>从列表中选择一章，查看已有录音和分析结果。</p>
              {number && <B onClick={reset}>清除筛选</B>}
            </>
          ) : (
            <>
              <div className="spread">
                <h2>{title(n)}</h2>
                <div className="line">
                  {[-1, 1].map((d, i) => (
                    <B
                      key={i}
                      aria-label={i ? "下一章" : "上一章"}
                      disabled={n + d < 1 || n + d > total}
                      onClick={() => {
                        reset();
                        go(chapter(n + d));
                      }}
                    >
                      {i ? <ChevronRight /> : <ChevronLeft />}
                    </B>
                  ))}
                </div>
              </div>
              <div className="tabs chapter-tabs">
                {["音频", "分析", "角色"].map((s, i) => (
                  <B key={s} aria-pressed={view === i + 1} onClick={() => go(chapter(n, i + 1))}>
                    {s}
                  </B>
                ))}
              </div>
              <div key={view} className="tab-content">
                {view === 3 ? (
                  known(n) ? (
                    <ChapterVoices
                      book={b}
                      lines={lines}
                      go={go}
                      recorded={available ? recorded : undefined}
                    />
                  ) : (
                    <>
                      <p>尚未分析本章，暂时没有角色信息。</p>
                      <B className="primary" onClick={() => go(chapter(n, 2))}>
                        查看分析
                      </B>
                    </>
                  )
                ) : !analysis ? (
                  <>
                    {available ? (
                      player
                    ) : (
                      <p>
                        {!known(n)
                          ? "请先分析本章，确定人物和对白。"
                          : "本章还没有录音，已有分析可用于生成。"}
                      </p>
                    )}
                    {changesNeeded && (
                      <div className="hint">
                        录音尚未应用最新分析。
                        <B
                          onClick={() => {
                            open("sync");
                          }}
                        >
                          更新音频
                        </B>
                      </div>
                    )}
                    <B
                      className="primary"
                      disabled={busy}
                      onClick={() => (known(n) ? open("audio") : go(chapter(n, 2)))}
                    >
                      <RefreshCw />
                      {known(n) ? actionName : "查看分析"}
                    </B>
                    {available && (
                      <>
                        <B onClick={() => open("detail")}>
                          录音详情
                          <ChevronRight />
                        </B>
                        <B className="danger text" disabled={playing || busy} onClick={() => open("delete")}>
                          <Trash2 />
                          删除本章音频
                        </B>
                        {playing && <small className="play-note">暂停后可删除本章音频</small>}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <B
                      className="primary"
                      disabled={busy}
                      onClick={() => {
                        check(false);
                        open("analysis");
                      }}
                    >
                      <ScanText />
                      {actionName}
                    </B>
                    {changes[id] === "分析已更新" && (
                      <div className="selection">
                        <strong>分析已完成</strong>
                        <span>{available ? "原录音仍可播放，可在音频页更新。" : "可以生成本章音频了。"}</span>
                      </div>
                    )}
                    {known(n) && (
                      <>
                        {[fixes[id], fixes["all/" + b]].filter(Boolean).map((x) => (
                          <small key={x}>{x}</small>
                        ))}
                        {lines.map(([s, t, l], i) => (
                          <div key={i} className="speech">
                            <strong>{s}</strong>
                            <small>{t}</small>
                            <p>{l}</p>
                          </div>
                        ))}
                        <B className="text" onClick={() => open("pronounce")}>
                          断句与纠音
                          <ChevronRight />
                        </B>
                      </>
                    )}
                  </>
                )}
                {task && (
                  <B className="chapter-task-link" onClick={() => go("tasks/detail/" + task.id)}>
                    <span title={task.name}>{task.name}</span>
                    <span>{task.status}</span>
                    <ChevronRight aria-hidden="true" />
                  </B>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {panel}
    </>
  );
}
