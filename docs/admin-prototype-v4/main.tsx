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
const pages = [...chapters, ...library, ...voices, ...tasksPages, ...settings, ...providers];
Object.assign(window, { prototypePages: pages });
import { sampleTitles } from "./titles";
const seed: Book[] = [
  ["雾港来信", "沈青禾", "悬疑", 2168],
  ["长夜观星录", "顾泊", "幻想", 76],
  ["一碗春天", "陆遥", "散文", 34],
  ["候鸟地图", "夏望", "旅行", 25],
].map(
  ([name, author, category, total], i) =>
    ({ name, author, category, total, headings: sampleTitles(Number(total), i), enabled: i !== 3 }) as Book,
);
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
  { id: "3", name: "导入书籍", b: 2, start: 1, end: 34, status: "已完成" },
];
const routeNow = () => decodeURI(location.hash.slice(1)) || "0";
function Index({ go }: { go: Props["go"] }) {
  const [q, set] = useState("");
  return (
    <>
      <h1>逐页评审</h1>
      <p>
        共 {pages.length} 张交互稿 · 点击页面名称进入，使用浏览器返回。所有业务均使用虚构数据，刷新会复位。
      </p>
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
  const [url, setUrl] = useState(routeNow),
    [books, setBooks] = useState(seed),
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
  const go = (path: string) => {
    location.hash = path.replace(/^#/, "");
  };
  const route = url.split("/"),
    [root, part] = route;
  const section = root === "tasks" ? 1 : root === "voices" ? 2 : root === "settings" ? 3 : 0;
  const back = () => {
    if (history.state?.inside) history.back();
    else
      go(
        root === "cast"
          ? `0/${part}`
          : root === "library"
            ? "0"
            : root === "0"
              ? route.length > 2
                ? `0/${part}`
                : "0"
              : root,
      );
  };
  useEffect(() => {
    const sync = () => {
      if (!history.state) history.replaceState({ inside: true }, "");
      setUrl(routeNow());
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    window.scrollTo(0, 0);
    ref.current?.focus({ preventScroll: true });
  }, [url]);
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
      for (let i = t.start; i <= t.end; i++) {
        const key = `${t.b}/${i}`;
        if (t.audio) {
          audio[key] = "可播放";
          voices[key] = t.role
            ? {
                ...(casts[key] ?? { 旁白: "青川", 林秋: "小禾", 温远: "长风", 陆叔: "松石" }),
                [t.role]: getCast(t.b)[t.role],
              }
            : getCast(t.b);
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
  };
  const Module =
    root === "library"
      ? Library
      : root === "tasks"
        ? Tasks
        : root === "voices" || root === "cast"
          ? Voices
          : root === "settings" && ["ai", "tts", "usage"].includes(part)
            ? Providers
            : Settings;
  const inner = root !== "0" && (url.includes("/") || root === "library");
  return (
    <>
      <aside>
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
      <main ref={ref} tabIndex={-1}>
        <div className="reviewbar">
          {inner ? (
            <B onClick={back}>
              <ChevronLeft />
              返回
            </B>
          ) : (
            <small>私有书架 · 交互稿</small>
          )}
          <B onClick={() => go(root === "review" ? "0" : "review")}>
            {root === "review" ? "返回书库" : `逐页评审 (${pages.length})`}
          </B>
        </div>
        {root === "review" ? (
          <Index go={go} />
        ) : root === "0" ? (
          <Chapter {...props} casts={casts} changes={changes} save={save} />
        ) : (
          <Module key={url} {...props} />
        )}
      </main>
      {msg && (
        <div className="toast" role="status">
          {msg}
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
