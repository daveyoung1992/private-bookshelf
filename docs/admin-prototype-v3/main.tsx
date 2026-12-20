import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Button as B, Dialog, DialogPanel, DialogTitle, Input, Select, Checkbox } from "@headlessui/react";
import {
  LibraryBig,
  ListChecks,
  AudioLines,
  Settings2,
  ChevronRight,
  ChevronLeft,
  Search,
  Plus,
  BookOpen,
  Check,
  Headphones,
  Play,
  Pause,
  Trash2,
  RefreshCw,
  ScanText,
  X,
  ArrowRight,
  Mic2,
  Cloud,
  Users,
  HardDrive,
  Activity,
  SlidersHorizontal,
  Folder,
  FileText,
  Volume2,
  TriangleAlert,
  Undo2,
} from "lucide-react";

const nav = [
  ["书库", LibraryBig],
  ["任务", ListChecks],
  ["音色库", AudioLines],
  ["设置", Settings2],
] as const;
const books = [
  ["雾港来信", "沈青禾", "悬疑", 168],
  ["长夜观星录", "顾泊", "幻想", 76],
  ["一碗春天", "陆遥", "散文", 34],
  ["候鸟地图", "夏望", "旅行", 25],
] as const;
const titles = [
  "晚班船",
  "远处的灯",
  "信号中断",
  "一封旧信",
  "潮水退去",
  "回声",
  "岸上的人",
  "钟声响起",
  "潮汐表",
  "失约",
  "雾中的桥",
  "向北",
  "渡口",
  "空房间",
];
const groups = [
  [
    "读者与内容",
    [
      ["成员与权限", Users, "账号、书籍分组、适龄和访问预览"],
      ["清理规则", FileText, "导入和更新正文时使用的模板"],
    ],
  ],
  [
    "服务与用量",
    [
      ["分析服务", Cloud, "模型顺序、连接和额度"],
      ["合成供应商", Mic2, "供应商账号、音色目录和保存许可"],
      ["用量与额度", SlidersHorizontal, "分析和语音的调用明细与账期"],
    ],
  ],
  [
    "维护",
    [
      ["存储空间", HardDrive, "空间水位、受保护章节和回收预览"],
      ["运行记录", Activity, "播放体验、卡顿、请求和操作审计"],
    ],
  ],
] as const;
const locations = ["音频", "分析"];
const path = () => location.hash.slice(1).split("/").map(Number);
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const titlesOf = (book: number, n: number) =>
  n <= 3 ? ["序言", "引子", "楔子"][n - 1] : `第 ${n - 3} 章　${titles[(n + book * 2) % titles.length]}`;
function App() {
  const [[section = 0, b, which, tab], setRoute] = useState(path);
  const book = books[b] || books[0],
    total = book[3],
    anchor = b === 0 ? 150 : Math.min(14, total - 4),
    n = which || anchor;
  const inside = section === 0 && !!books[b],
    view = tab === 2 ? 2 : 1,
    id = `${b}/${n}`;
  const [q, query] = useState(""),
    [term, search] = useState(""),
    [filter, filterBy] = useState("全部"),
    [modal, show] = useState(""),
    [more, describe] = useState(""),
    [start, from] = useState(n),
    [end, to] = useState(n),
    [update, toggle] = useState(false),
    [phase, step] = useState(false),
    [pos, seek] = useState(0),
    [playing, play] = useState(false),
    [task, setTask] = useState<any>(null),
    [removed, remove] = useState<string[]>([]),
    [notice, say] = useState(""),
    [kind, choose] = useState(0),
    [analyzed, setAnalyzed] = useState<string[]>([]),
    [done, complete] = useState<string[]>([]);
  const go = (url: string) => {
    show("");
    say("");
    play(false);
    location.hash = url;
  };
  const chapter = (i: number, v = 1) => go(`0/${b}/${i}/${v}`);
  const info = (title: string, body: string) => {
    describe(body);
    show(title);
  };
  const title = (i: number) => titlesOf(b, i);
  const state = (i: number) =>
    removed.includes(`${b}/${i}`)
      ? "已删除"
      : done.includes(`${b}/${i}`) || i <= anchor + 1
        ? "可播放"
        : i <= anchor + 4 || analyzed.includes(b + "/" + i)
          ? "待生成"
          : "待分析";
  const available = state(n) === "可播放";
  const tag = (i: number) => (
    <small className={state(i) === "可播放" ? "ready" : ""}>
      {state(i) === "可播放" && <Headphones size={14} />}
      {state(i)}
    </small>
  );
  const size = Array.from({ length: total }, (_, i) => i + 1);
  const matches = size.filter(
    (i) =>
      (!term || String(i) === term || title(i).includes(term)) && (filter === "全部" || state(i) === filter),
  );
  const duration = 536 + (n - anchor) * 3;
  const open = (s: string) => {
    play(false);
    describe("");
    show(s);
    from(n);
    to(n);
    toggle(false);
    step(false);
  };
  const recording = modal === "重新生成音频" || modal === "生成音频",
    analysis = modal === "重新分析" || modal === "分析章节",
    deleting = modal === "删除本章音频";
  const scope = size.filter((i) => i >= start && i <= end),
    invalid = !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > total || start > end;
  const missing = recording ? scope.filter((i) => state(i) === "待分析") : [];
  const rangeLabel = `目录 ${start}${start === end ? "" : ` – ${end}`} · 共 ${scope.length} 章`;
  const busy = task?.busy && task.b === b;
  const finish = (t: any) => {
    const keys = t.scope.map((i: number) => `${t.b}/${i}`);
    if (t.audio) {
      remove((prev) => prev.filter((i) => !keys.includes(i)));
      complete((prev) => [...new Set([...prev, ...keys])]);
    }
    if (t.analysis) setAnalyzed((old) => [...new Set([...old, ...keys])]);
    setTask({ ...t, busy: false });
  };
  useEffect(() => {
    const sync = () => {
      setRoute(path());
      play(false);
      say("");
      show("");
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    seek(0);
    play(false);
  }, [id]);
  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => seek((p) => Math.min(duration, p + 1)), 1000);
    return () => clearInterval(t);
  }, [playing, duration]);
  useEffect(() => {
    if (pos >= duration) play(false);
  }, [pos, duration]);
  useEffect(() => {
    if (!task?.busy) return;
    const t = setTimeout(() => finish(task), 6000);
    return () => clearTimeout(t);
  }, [task]);
  useEffect(() => {
    const list = document.querySelector(".chapters"),
      item = list?.querySelector("[aria-current]");
    if (item && list) list.scrollTop = (item as HTMLElement).offsetTop - 105;
  }, [b, n, term, filter, which]);
  const reset = () => {
    search("");
    filterBy("全部");
  };
  const controls = (
    <div className="rail">
      {nav.map(([label, Icon], i) => (
        <B
          key={label}
          aria-current={section === i ? "page" : undefined}
          onClick={() => {
            reset();
            go(String(i));
          }}
        >
          <Icon />
          {label}
          {i === 1 && task?.busy && <i />}
        </B>
      ))}
    </div>
  );
  const row = (label: string, sub: string, Icon: any, click = () => info(label, sub)) => (
    <B key={label} className="row" onClick={click}>
      <Icon />
      <span>
        <strong>{label}</strong>
        <small>{sub}</small>
      </span>
      <ChevronRight />
    </B>
  );
  const scopeFields = (
    <>
      <div className="pair">
        {["起始章节", "结束章节"].map((l, i) => (
          <label key={l}>
            {l}
            <Select
              aria-label={l}
              value={i ? end : start}
              onChange={(e) => {
                const k = Number(e.target.value);
                if (i) to(k);
                else {
                  from(k);
                  if (k > end) to(k);
                }
              }}
            >
              {size.map((k) => (
                <option value={k} key={k} disabled={i === 1 && k < start}>
                  {title(k)} · 目录 {k}
                </option>
              ))}
            </Select>
          </label>
        ))}
      </div>
      {invalid ? (
        <p className="danger">请输入 1 至 {total} 的连续范围，结束序号不能小于起始序号。</p>
      ) : (
        <div className="selection">
          <strong>{rangeLabel}</strong>
        </div>
      )}
      {missing.length > 0 && (
        <p className="danger">
          目录 {missing[0]} 起有 {missing.length} 章尚未分析。请先分析或缩小范围。
        </p>
      )}
      {analysis && (
        <Checkbox className="check" checked={update} onChange={toggle}>
          <i>{update && <Check size={16} />}</i>同时更新受影响的音频
        </Checkbox>
      )}
      <p>
        {recording
          ? "范围内所有章节都会完整录制，沿用现有分析和配音。"
          : update
            ? "重新分析人物、对白和语气，只重录有变化的片段。"
            : "只更新所选章节的分析结果，现有录音不变。"}
      </p>
    </>
  );
  const back = (
    <>
      <B
        className="desk back"
        onClick={() => {
          reset();
          go("0");
        }}
      >
        <ChevronLeft />
        书库
      </B>
      <B
        className="phone back"
        onClick={() => {
          if (which) go(`0/${b}`);
          else {
            reset();
            go("0");
          }
        }}
      >
        <ChevronLeft />
        {which ? "章节目录" : "书库"}
      </B>
    </>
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
        <small>分角色朗读 · 4 个声音</small>
        <B onClick={() => seek(Math.max(0, pos - 15))}>
          <Undo2 size={15} /> 15 秒
        </B>
      </div>
    </div>
  );
  const chapterList = (
    <div className="directory box">
      <div className="pad">
        <div className="spread">
          <h2>章节目录</h2>
          <small>共 {total} 章</small>
        </div>
        <label className="search">
          <Search />
          <Input
            aria-label="查找章节"
            placeholder="搜索章节标题或目录序号"
            value={term}
            onChange={(e) => search(e.target.value.trim())}
          />
          {term && (
            <B aria-label="清空" onClick={() => search("")}>
              <X />
            </B>
          )}
        </label>
        <div className="spread">
          <span className="muted">
            {term || filter !== "全部" ? `找到 ${matches.length} 章` : "目录序号 / 原书标题"}
          </span>
          <Select aria-label="按音频状态筛选" value={filter} onChange={(e) => filterBy(e.target.value)}>
            {["全部", "可播放", "待生成", "待分析", "已删除"].map((k) => (
              <option key={k} value={k}>
                {k === "全部" ? "全部状态" : k}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <div className="chapters">
        {matches.map((i) => (
          <B key={i} aria-current={i === n ? "true" : undefined} onClick={() => chapter(i, view)}>
            <span className="num">{i}</span>
            <span>{title(i)}</span>
            {tag(i)}
          </B>
        ))}
        {!matches.length && <B onClick={reset}>没有对应章节，重置筛选</B>}
      </div>
    </div>
  );
  const chapterView = (
    <div className="detail box">
      <div className="spread">
        <small>
          目录第 {n} 项 · 共 {total} 项
        </small>
        <div className="line">
          <B aria-label="上一章" disabled={n === 1} onClick={() => chapter(n - 1, view)}>
            <ChevronLeft />
          </B>
          <B aria-label="下一章" disabled={n === total} onClick={() => chapter(n + 1, view)}>
            <ChevronRight />
          </B>
        </div>
      </div>
      <h1>{title(n)}</h1>
      <div className="tabs">
        {locations.map((l, i) => (
          <B key={l} aria-pressed={view === i + 1} onClick={() => chapter(n, i + 1)}>
            {l}
          </B>
        ))}
      </div>
      {notice && (
        <div className="hint" role="status">
          {notice}
        </div>
      )}
      {task && task.b === b && task.scope.includes(n) && (
        <B className="hint" onClick={() => go("1")}>
          {task.busy ? "正在处理" : "任务已完成"} · 查看任务 <ArrowRight />
        </B>
      )}
      {view === 1 ? (
        <>
          {available ? (
            <>
              {player}
              <dl>
                <dt>音频时长</dt>
                <dd>{fmt(duration)}</dd>
                <dt>已存片段</dt>
                <dd>82 / 82 · 6.4 MB</dd>
                <dt>旁白</dt>
                <dd>青川 · 男声</dd>
              </dl>
            </>
          ) : (
            <div className="selection">
              <strong>{state(n) === "待分析" ? "先完成本章分析" : "本章没有已保存录音"}</strong>
              <span>
                {state(n) === "待分析" ? "分析后才能分角色生成音频。" : "正文与分析已保留，可按需生成。"}
              </span>
            </div>
          )}
          {state(n) === "待分析" ? (
            <B className="primary" onClick={() => chapter(n, 2)}>
              查看分析
            </B>
          ) : (
            <B
              className="primary"
              disabled={busy}
              onClick={() => open(available ? "重新生成音频" : "生成音频")}
            >
              <RefreshCw />
              {available ? "重新生成音频" : "生成音频"}
            </B>
          )}
          {available && (
            <B className="danger text" disabled={busy || playing} onClick={() => open("删除本章音频")}>
              <Trash2 />
              删除本章音频
            </B>
          )}
          {playing && <small>请暂停播放后再删除。</small>}
        </>
      ) : (
        <>
          <div className="spread">
            <h2>对白与语气</h2>
            <small>
              {state(n) === "待分析" ? "尚未分析" : analyzed.includes(id) ? "分析已完成" : "3 位人物"}
            </small>
          </div>
          <B
            disabled={busy}
            className="primary"
            onClick={() => open(state(n) === "待分析" ? "分析章节" : "重新分析")}
          >
            <ScanText />
            {state(n) === "待分析" ? "分析章节" : "重新分析"}
          </B>
          {state(n) !== "待分析" &&
            [
              ["旁白", "自然", "船靠岸了，她还攥着那封信。"],
              ["林秋", "轻声", "“你明天还会来吗？”"],
              [analyzed.includes(id) ? "林秋" : "温远", "平和", "“会的。老地方见。”"],
              ["陆叔", "呼喊", "“快上岸，潮水来了！”"],
            ].map(([s, t, l]) => (
              <div className="speech" key={s}>
                <strong>{s}</strong>
                <small>{t}</small>
                <p>{l}</p>
              </div>
            ))}
          <B className="text" onClick={() => info("断句与纠音", "按原文定位停顿、读音和全书词条。")}>
            断句与纠音 <ChevronRight />
          </B>
        </>
      )}
    </div>
  );
  const list = (
    <>
      <header>
        <div>
          <small>我的书架</small>
          <h1>书库</h1>
        </div>
        <B
          className="primary"
          onClick={() => info("添加书籍", "选择文件或手动录入 → 预览目录和清理结果 → 设定上架和读者权限。")}
        >
          <Plus />
          添加书籍
        </B>
      </header>
      <div className="tools">
        <label className="search">
          <Search />
          <Input placeholder="搜索书名或作者" value={q} onChange={(e) => query(e.target.value)} />
        </label>
        <B onClick={() => info("分类与分组", "按分类浏览书籍，或编辑用于读者授权的书籍分组。")}>
          <Folder />
          分类与分组
        </B>
      </div>
      <div className="spread">
        <h2>最近打开</h2>
        <small>共 {books.length} 本</small>
      </div>
      <div className="books box">
        {books.map(
          ([name, author, category, count], i) =>
            `${name}${author}`.includes(q) && (
              <B
                key={name}
                onClick={() => {
                  reset();
                  go(`0/${i}`);
                }}
              >
                <span className={"cover c" + i}>{name}</span>
                <span>
                  <strong>{name}</strong>
                  <small>
                    {author} · {category}
                  </small>
                  <small>
                    {count} 章　·　
                    {
                      Array.from({ length: count }, (_, j) => j + 1).filter(
                        (k) =>
                          !removed.includes(i + "/" + k) &&
                          (k <= [151, 15, 15, 15][i] || done.includes(i + "/" + k)),
                      ).length
                    }{" "}
                    章有音频
                  </small>
                </span>
                <span className="desk">查看章节</span>
                <ChevronRight />
              </B>
            ),
        )}
        {!books.some((x) => (x[0] + x[1]).includes(q)) && <p className="pad">没有找到这本书。</p>}
      </div>
    </>
  );
  const tasks = (
    <>
      <header>
        <h1>任务</h1>
      </header>
      <div className="box pad">
        <h2>章节任务</h2>
        {task ? (
          row(
            task.name,
            `${books[task.b][0]} · 目录 ${task.range} · ${task.busy ? "正在处理" : "已完成"}`,
            ListChecks,
            () => go(`0/${task.b}/${task.scope[0]}/${task.audio ? 1 : 2}`),
          )
        ) : (
          <p>没有正在执行的任务。</p>
        )}
      </div>
      <div className="box pad">
        <h2>自动准备</h2>
        {row(books[0][0], "收听至 150 · 音频至 151 · 分析至 154", Headphones, () => go("0/0/150/1"))}
      </div>
    </>
  );
  const sounds = (
    <>
      <header>
        <h1>音色库</h1>
      </header>
      <div className="tabs">
        {["音色", "音色组"].map((k, i) => (
          <B key={k} aria-pressed={i === kind} onClick={() => choose(i)}>
            {k}
          </B>
        ))}
      </div>
      <div className="box pad">
        {(kind
          ? [
              ["青年温柔女声", "3 个可替补音色"],
              ["沉稳男声", "2 个可替补音色"],
            ]
          : [
              ["青川", "男声 · 沉稳 · 旁白"],
              ["小禾", "女声 · 温柔 · 清澈"],
              ["长风", "男声 · 青年 · 明亮"],
            ]
        ).map(([s, t]) => row(s, t, kind ? AudioLines : Volume2))}
      </div>
    </>
  );
  return (
    <>
      <aside>
        <div className="brand">
          <BookOpen />
          私有书架
        </div>
        {controls}
        <small>交互原型 · 模拟数据</small>
      </aside>
      <main className={inside ? "inside" : ""}>
        <div className="top">
          <b>私有书架</b>
          <small>原型 · 模拟数据</small>
        </div>
        {inside ? (
          <>
            <div className="bookbar">
              {back}
              <span className="booktitle">{book[0]}</span>
            </div>
            <div className={"columns " + (which ? "selected" : "")}>
              {chapterList}
              {chapterView}
            </div>
          </>
        ) : section === 1 ? (
          tasks
        ) : section === 2 ? (
          sounds
        ) : section === 3 ? (
          <>
            <header>
              <h1>设置</h1>
            </header>
            {groups.map(([g, items]) => (
              <div key={g} className="box pad">
                <h2>{g}</h2>
                {items.map(([s, I, t]) => row(s, t, I))}
              </div>
            ))}
          </>
        ) : (
          list
        )}
      </main>
      <Dialog open={!!modal} onClose={() => show("")} className="overlay">
        <div className="shade" />
        <DialogPanel className="sheet">
          <div className="spread">
            <DialogTitle as="h2">{modal}</DialogTitle>
            <B aria-label="关闭" onClick={() => show("")}>
              <X />
            </B>
          </div>
          {more ? (
            <>
              <p>{more}</p>
              <small>本页为功能定位示意，未连接真实服务。</small>
            </>
          ) : deleting ? (
            <>
              <p>
                删除《{book[0]}》{title(n)} 的录音？
              </p>
              <p>仅删除目录第 {n} 项的音频，保留正文、分析和其他章节。再次收听时可能产生合成费用。</p>
              <B
                className="primary red"
                onClick={() => {
                  remove([...removed, id]);
                  show("");
                  say("已删除本章录音");
                }}
              >
                确认删除音频
              </B>
              <B className="text" onClick={() => show("")}>
                取消
              </B>
            </>
          ) : (
            <>
              <small>
                《{book[0]}》 · 共 {total} 章
              </small>
              {!phase ? (
                scopeFields
              ) : (
                <>
                  <div className="selection">
                    <strong>{rangeLabel}</strong>
                    <span>{title(start)}</span>
                    {start !== end && <span>至　{title(end)}</span>}
                  </div>
                  <p>
                    {recording
                      ? `完整重录 ${scope.length} 章。保留原分析与配音，逐章完成后替换旧录音。`
                      : update
                        ? "重新分析后，仅重录发生变化的片段。"
                        : "只更新分析结果，现有录音不变。"}
                  </p>
                  <div className="hint">
                    <TriangleAlert /> {recording ? "语音合成" : update ? "AI 分析和语音合成" : "AI 分析"}
                    可能消耗额度
                  </div>
                </>
              )}
              <B
                className="primary"
                disabled={invalid || !!missing.length || task?.busy}
                onClick={() => {
                  if (!phase) return step(true);
                  setTask({
                    b,
                    scope,
                    range: `${start} – ${end}`,
                    audio: recording || update,
                    analysis,
                    busy: true,
                    name: modal,
                  });
                  show("");
                }}
              >
                {phase ? `确认${recording ? "重录" : "分析"} ${scope.length} 章` : "下一步，核对范围"}
                <ArrowRight />
              </B>
              <B className="text" onClick={() => (phase ? step(false) : show(""))}>
                {phase ? "修改范围" : "取消"}
              </B>
            </>
          )}
        </DialogPanel>
      </Dialog>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
