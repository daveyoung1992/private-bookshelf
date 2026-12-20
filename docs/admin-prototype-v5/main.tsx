import { createRoot } from "react-dom/client";
import { useState, useEffect, useRef } from "react";
import { Button as B, Input } from "@headlessui/react";
import {
  LibraryBig,
  ListChecks,
  AudioLines,
  Settings2,
  ChevronLeft,
  Search,
  BookOpen,
  Check,
  ArrowRight,
} from "lucide-react";
import { Section as Library, pages as library } from "./library";
import { Section as Settings, pages as settings } from "./settings";
import { Section as Voices, pages as voices, getVoiceNames, getCast } from "./voices";
import { Section as Providers, pages as providers } from "./providers";
import { Section as Tasks, pages as tasksPages } from "./tasks";
import { Chapter, pages as chapters } from "./chapter";
import type { Book, Task, Props } from "./types";
import { useDemo } from "./demo";
const nav = [
  ["书库", "0", LibraryBig],
  ["任务", "tasks", ListChecks],
  ["音色库", "voices", AudioLines],
  ["设置", "settings", Settings2],
] as const;
const pages = [
  ...chapters,
  ...library,
  ...voices,
  ...tasksPages,
  ...settings,
  ...providers,
  [
    "0/0/150/3",
    "本章角色",
    "选择章节 → 角色",
    "每人只出现一次，原位试听、换声或点开人物",
    "共用全书配音设置，本章重录只作用于打开的章节",
  ] as [string, string, string, string, string],
];
Object.assign(window, { prototypePages: pages });
import { originalRecording, initialAudio } from "./stock";
import { sampleTitles } from "./titles";
const seed: Book[] = [
  ["雾港来信", "沈青禾", "悬疑", 2168],
  ["长夜观星录", "顾泊", "幻想", 76],
  ["一碗春天", "陆遥", "散文", 120],
  ["候鸟地图", "夏望", "旅行", 25],
].map(
  ([name, author, category, total], i) =>
    ({
      name,
      author,
      category,
      total,
      headings:
        i === 2
          ? Array.from({ length: Number(total) }, (_, j) => "第 " + (j + 1) + " 章")
          : sampleTitles(Number(total), i),
      enabled: i !== 3,
    }) as Book,
);
const places = "青山 云海 松林 星河 小城 海岛 旧巷 长安 远岸 长街 雨巷 江南".split(" ");
const subjects = "微光 故事 夜话 书店 春雨 晚风 游记 归途 笔记 回声 花开 风物".split(" ");
for (const [a, place] of places.entries())
  for (const [j, subject] of subjects.entries()) {
    const k = a * subjects.length + j;
    const total = 24 + ((k * 97) % 800);
    seed.push({
      name: place + subject,
      author: ["方苒", "钟宁", "贺之南", "陈砚", "苏心远"][k % 5],
      category: ["旅行", "幻想", "悬疑", "散文"][k % 4],
      enabled: k % 17 !== 0,
      total,
    });
  }
const samples: Task[] = [
  {
    id: "1",
    name: "重新生成音频",
    b: 0,
    start: 143,
    end: 144,
    status: "需处理",
    reason: "合成供应商暂时无法连接",
    audio: true,
  },
  { id: "2", name: "分析章节", b: 1, start: 16, end: 20, status: "进行中", analysis: true },
  { id: "3", name: "导入书籍", b: 2, start: 1, end: 120, status: "已完成" },
];
import { Panel, useNavigation, sheetParent } from "./navigation";
function Index({ go }: { go: Props["go"] }) {
  const [q, set] = useDemo("review-filter", "");
  return (
    <>
      <h1>逐页评审</h1>
      <p>
        共 {pages.length} 张交互稿 · 点击页面名称进入，使用浏览器返回。所有业务均使用虚构数据，刷新会复位。
      </p>
      <a
        style={{ color: "var(--green)" }}
        href={location.search.includes("inspect") ? "?preview=5#0" : "?inspect=1#0"}
      >
        {location.search.includes("inspect") ? "退出列表检查" : "查看列表加载与渲染数量"}
      </a>
      <label className="search">
        <Search />
        <Input placeholder="查找页面或功能" value={q} onChange={(e) => set(e.target.value)} />
      </label>
      {pages.map(
        ([url, name, path, ux, scope], i) =>
          [name, path, scope].join("").includes(q) && (
            <div className="box pad audit" key={url}>
              <B onClick={() => go(url)}>
                {i + 1}. {name}
                <ArrowRight />
              </B>
              <small>{path}</small>
              <p>
                <b>操作</b>　{ux}
              </p>
              <p>
                <b>覆盖</b>　{scope}
              </p>
            </div>
          ),
      )}
    </>
  );
}
function App() {
  const { url, go, back } = useNavigation();
  const [books, setBooks] = useState(seed),
    [tasks, setTasks] = useState(samples),
    [recordings, save] = useState<Record<string, string>>({}),
    [changes, mark] = useState<Record<string, string>>({}),
    [msg, toast] = useState("");
  const [casts, setCasts] = useDemo<Record<string, Record<string, string>>>("recordings-cast", {});
  const timer = useRef<number>(0),
    last = useRef(samples),
    counter = useRef(4),
    ref = useRef<HTMLElement>(null);
  const notify = (s: string) => {
    toast(s);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => toast(""), 3200);
  };
  const route = url.split("/"),
    [root, part] = route;
  const section = root === "tasks" ? 1 : root === "voices" ? 2 : root === "settings" ? 3 : 0;
  const enqueue: Props["enqueue"] = (t) => {
    const id = String(counter.current++);
    setTasks((p) => [{ ...t, id, status: "进行中" }, ...p]);
    notify("模拟任务已提交，可在任务中查看");
  };
  useEffect(() => {
    const timers = tasks
      .filter((t) => t.status === "进行中" && t.id !== "2")
      .map((t) =>
        setTimeout(
          () =>
            setTasks((a) =>
              a.map((r) => (r.id === t.id && r.status === "进行中" ? { ...r, status: "已完成" } : r)),
            ),
          5200,
        ),
      );
    return () => timers.forEach(clearTimeout);
  }, [tasks]);
  useEffect(() => {
    for (const t of tasks) {
      if (t.status !== "已完成" || last.current.some((r) => r.id === t.id && r.status === "已完成")) continue;
      const audio: Record<string, string> = {},
        states: Record<string, string> = {},
        voices: Record<string, Record<string, string>> = {};
      for (const i of t.targets ?? Array.from({ length: t.end - t.start + 1 }, (_, j) => t.start + j)) {
        const key = t.b + "/" + i;
        if (t.role) {
          const actual = casts[key] ?? originalRecording(t.b, i);
          if (!(t.role in actual) || (recordings[key] ?? (initialAudio(t.b, i) ? "可播放" : "")) !== "可播放")
            continue;
          voices[key] = { ...actual, [t.role]: t.selectedVoice! };
          continue;
        }
        if (t.audio) {
          audio[key] = "可播放";
          voices[key] = getCast(t.b, i, !!t.analysis || !!changes[key]?.startsWith("分析"));
          states[key] = t.analysis || changes[key]?.startsWith("分析") ? "分析及录音已更新" : "录音已更新";
        } else if (t.analysis) states[key] = "分析已更新";
      }
      save((v) => ({ ...v, ...audio }));
      mark((v) => ({ ...v, ...states }));
      setCasts((v) => ({ ...v, ...voices }));
    }
    last.current = tasks;
  }, [tasks]);
  const props: Props = {
    route,
    go,
    back,
    books,
    setBooks,
    enqueue,
    notify,
    voiceNames: getVoiceNames(),
    tasks,
    setTasks,
    recordings,
    casts,
  };
  const sheet = root !== "0" ? sheetParent(url) : "";
  const behind = sheet && history.state?.prev && history.state.prev !== "review" ? history.state.prev : sheet;
  const base = sheet ? behind : url;
  const screen = (path: string) => {
    const route = path.split("/"),
      [entry, part] = route;
    const Module =
      entry === "library"
        ? Library
        : entry === "tasks"
          ? Tasks
          : entry === "voices" || entry === "cast"
            ? Voices
            : entry === "settings" && ["ai", "tts", "usage"].includes(part)
              ? Providers
              : Settings;
    if (entry === "review") return <Index go={go} />;
    if (entry === "0")
      return (
        <Chapter key={"book-" + (part ?? "shelf")} {...props} route={route} changes={changes} save={save} />
      );
    return <Module key={path} {...props} route={route} />;
  };
  const inner = !base.startsWith("0") && base.includes("/");
  return (
    <>
      <aside data-section={section}>
        <div className="brand">
          <BookOpen />
          私有书架
        </div>
        <div className="rail">
          {nav.map(([name, link, I], i) => (
            <B key={link} onClick={() => go(link)} aria-current={section === i ? "page" : undefined}>
              <I />
              {name}
              {i === 1 && tasks.some((t) => t.status === "需处理") && <i />}
            </B>
          ))}
        </div>
        <small>交互稿 · 模拟数据</small>
      </aside>
      <main ref={ref} tabIndex={-1} data-route={base.split("/")[0]}>
        <div className="reviewbar">
          {inner ? (
            <B onClick={back}>
              <ChevronLeft />
              返回
            </B>
          ) : (
            <small>
              <BookOpen size={16} />
              私有书架 <em>设计预览</em>
            </small>
          )}
          <B onClick={() => go(root === "review" ? "0" : "review")}>
            {root === "review" ? "返回书库" : `逐页评审 (${pages.length})`} <ArrowRight size={14} />
          </B>
        </div>
        <div className="stage">{screen(base)}</div>
      </main>
      {sheet && (
        <Panel close={back} title={pages.find((p) => p[0] === url)?.[1] ?? "操作"}>
          {screen(url)}
        </Panel>
      )}
      {msg && (
        <div className="toast" role="status">
          {msg}
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
