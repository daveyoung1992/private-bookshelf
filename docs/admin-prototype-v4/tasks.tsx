import { Button as B, Input, Select } from "@headlessui/react";
import {
  ChevronRight,
  Headphones,
  ScanText,
  ListChecks,
  Pause,
  Play,
  RefreshCw,
  TriangleAlert,
  ArrowRight,
} from "lucide-react";
import type { Props, Task } from "./types";
import { useDemo } from "./demo";
import { useState } from "react";

const statuses = ["全部", "需处理", "进行中", "已暂停", "已完成", "已取消"];
const typeOf = (t: Task) => (t.audio ? "语音" : t.analysis ? "分析" : "导入");
import { chapterTitle, TitleRange } from "./titles";
const percent = (t: Task) => (t.status === "已完成" ? 100 : t.id === "1" ? 50 : t.id === "2" ? 40 : 0);
const statusClass = (status: string) =>
  status === "需处理" ? "task-error" : status === "已完成" ? "ready" : "";

function Progress({ task }: { task: Task }) {
  return (
    <div className="task-progress">
      <progress aria-label="任务进度" max={100} value={percent(task)} />
      <small>{percent(task)}%</small>
    </div>
  );
}

export function Section({ route, go, books, enqueue, notify, tasks, setTasks, recordings }: Props) {
  const range = (t: Task) =>
    t.start === t.end
      ? chapterTitle(books[t.b], t.start)
      : chapterTitle(books[t.b], t.start) +
        " 至 " +
        chapterTitle(books[t.b], t.end) +
        " · 共 " +
        (t.end - t.start + 1) +
        " 章";
  const [status, setStatus] = useDemo("tasks-status", "全部");
  const [bookFilter, setBookFilter] = useDemo("tasks-book", "全部");
  const [kind, setKind] = useDemo("tasks-kind", "全部");
  const [paused, setPaused] = useDemo<Record<number, boolean>>("tasks-stock-paused", {});
  const [, page, arg] = route;
  const availableBooks = books
    .map((book, i) => ({ book, i }))
    .filter(({ book }) => !book.deleted && book.total > 0);
  const b = arg === undefined ? availableBooks[0]?.i : Number(arg);
  const book = books[b];
  const total = book?.total || 0;
  const anchor = (i: number) => Math.min(books[i].total, i === 0 ? 150 : i === 1 ? 14 : 1);
  const recording = (i: number, n: number) =>
    recordings[`${i}/${n}`] ??
    (n <= anchor(i) + (i > 3 ? 0 : 1)
      ? "可播放"
      : n <= anchor(i) + (i > 3 ? 3 : 4) ||
          tasks.some((t) => t.b === i && t.analysis && t.status === "已完成" && n >= t.start && n <= t.end)
        ? "待生成"
        : "待分析");
  const [start, setStart] = useState(String(total ? anchor(b) : 1));
  const [end, setEnd] = useState(String(Math.min(total, Number(start) + 4)));
  const bookName = (i: number) => books[i]?.name ?? "已移除书籍";
  const bookOptions = availableBooks.map(({ book, i }) => (
    <option key={i} value={i}>
      {book.name}
    </option>
  ));
  const validBook = !!book && !book.deleted && total > 0;
  const bookSelect = (
    <label>
      选择书籍
      <Select value={b} onChange={(e) => go(`tasks/${page}/${e.target.value}`)}>
        {bookOptions}
      </Select>
    </label>
  );
  const changeStatus = (task: Task, next: Task["status"]) => {
    setTasks((old) =>
      old.map((t) =>
        t.id === task.id ? { ...t, status: next, reason: next === "进行中" ? undefined : t.reason } : t,
      ),
    );
    notify(`任务${next === "进行中" ? "已继续处理" : next}`);
  };

  if (page === "detail" || page === "cancel") {
    const t = tasks.find((t) => t.id === arg);
    if (!t)
      return (
        <>
          <h1>任务详情</h1>
          <div className="box pad">任务不存在</div>
          <B onClick={() => go("tasks")}>返回任务列表</B>
        </>
      );
    const active = ["进行中", "需处理", "已暂停"].includes(t.status);
    const canOpen = books[t.b] && !books[t.b].deleted && t.start >= 1 && t.start <= books[t.b].total;
    if (page === "cancel")
      return (
        <>
          <h1>取消任务</h1>
          <div className="box pad task-stack">
            <strong>
              {t.name} · {bookName(t.b)}
            </strong>
            <small>{range(t)}</small>
            <p>停止后续处理，保留已完成的分析和录音。需要时可以重新提交任务。</p>
            <B
              className="primary red"
              disabled={!active}
              onClick={() => {
                changeStatus(t, "已取消");
                go(`tasks/detail/${t.id}`);
              }}
            >
              确认取消任务
            </B>
            <B onClick={() => go(`tasks/detail/${t.id}`)}>返回详情</B>
          </div>
        </>
      );
    return (
      <>
        <h1>{t.name}</h1>
        <div className="box pad task-stack">
          <div className="spread">
            <strong>{bookName(t.b)}</strong>
            <small className={statusClass(t.status)}>{t.status}</small>
          </div>
          {t.role && <small>{t.role}</small>}
          <Progress task={t} />
          <dl>
            <dt>任务类型</dt>
            <dd>
              {typeOf(t)}
              {t.audio && t.analysis && " + 分析"}
            </dd>
            <dt>处理范围</dt>
            <dd>{range(t)}</dd>
            <dt>处理进度</dt>
            <dd>
              {Math.floor(((t.end - t.start + 1) * percent(t)) / 100)} / {t.end - t.start + 1} 章
            </dd>
          </dl>
          {t.status === "需处理" && (
            <div className="task-failure">
              <strong>
                <TriangleAlert /> 失败原因
              </strong>
              <p>{t.reason || "处理暂时中断"}</p>
              <p>确认服务可用后重试，已完成的结果会保留。</p>
            </div>
          )}
          {t.status === "已暂停" && <p className="hint">已暂停后续处理，可随时恢复。</p>}
          {t.status === "已完成" && <p className="hint">处理完成，可查看书中结果。</p>}
          {t.status === "已取消" && <p>任务已停止，已完成的结果仍可查看。</p>}
          {t.status === "进行中" && (
            <B className="primary" onClick={() => changeStatus(t, "已暂停")}>
              <Pause />
              暂停任务
            </B>
          )}
          {t.status === "需处理" && (
            <B className="primary" onClick={() => changeStatus(t, "进行中")}>
              <RefreshCw />
              重试任务
            </B>
          )}
          {t.status === "已暂停" && (
            <B className="primary" onClick={() => changeStatus(t, "进行中")}>
              <Play />
              恢复任务
            </B>
          )}
          {t.status === "已取消" && (
            <B
              className="primary"
              disabled={!canOpen}
              onClick={() => {
                const { id, status, reason, ...request } = t;
                enqueue(request);
                setStatus("全部");
                go("tasks");
              }}
            >
              <RefreshCw />
              重新提交
            </B>
          )}
          {active && (
            <B className="danger" onClick={() => go(`tasks/cancel/${t.id}`)}>
              取消任务
            </B>
          )}
        </div>
        {canOpen && (
          <B
            className="box row task-link"
            onClick={() => go(t.audio || t.analysis ? `0/${t.b}/${t.start}/${t.audio ? 1 : 2}` : `0/${t.b}`)}
          >
            <ListChecks />
            <span>
              <strong>查看{t.audio || t.analysis ? "源章节" : "导入书籍"}</strong>
              <small>
                {bookName(t.b)} · {chapterTitle(books[t.b], t.start)}
              </small>
            </span>
            <ChevronRight />
          </B>
        )}
      </>
    );
  }

  if (page === "stock")
    return (
      <>
        <header>
          <h1>自动准备</h1>
          <B className="text" onClick={() => go("tasks")}>
            任务记录 <ArrowRight />
          </B>
        </header>
        <p>随实际收听位置准备音频，分析目标领先 3 章。</p>
        {availableBooks.map(({ book, i }) => {
          const position = anchor(i),
            target = Math.min(book.total, position + (i > 3 ? 0 : 1)),
            analysisTarget = Math.min(book.total, target + 3);
          const states = Array.from({ length: book.total }, (_, j) => recording(i, j + 1));
          const future = states.slice(position);
          const gap = future.findIndex((state) => state !== "可播放");
          const continuous = gap < 0 ? future.length : gap;
          const analysisGap = states.slice(position - 1).findIndex((state) => state === "待分析");
          const analysisEnd = analysisGap < 0 ? book.total : position + analysisGap - 1;
          return (
            <div className="box pad task-stack" key={i}>
              <div className="spread">
                <h2>{book.name}</h2>
                <small className={paused[i] ? "" : "ready"}>
                  {paused[i] ? "库存已暂停" : book.enabled ? "自动准备已开启" : "已下架"}
                </small>
              </div>
              <dl className="stock-names">
                <dt>最近收听</dt>
                <dd>{i > 3 ? "尚未收听" : chapterTitle(book, position)}</dd>
                <dt>音频已备至</dt>
                <dd>
                  {recording(i, position) === "可播放"
                    ? chapterTitle(book, position + continuous)
                    : "当前章未生成"}
                </dd>
                <dt>分析已备至</dt>
                <dd>{analysisEnd >= position ? chapterTitle(book, analysisEnd) : "当前章待分析"}</dd>
                {continuous < target - position && (
                  <>
                    <dt>音频目标</dt>
                    <dd>{chapterTitle(book, target)}</dd>
                  </>
                )}
                {analysisEnd < analysisTarget && (
                  <>
                    <dt>分析目标</dt>
                    <dd>{chapterTitle(book, analysisTarget)}</dd>
                  </>
                )}
              </dl>
              {recording(i, position) !== "可播放" && (
                <p className="task-error">当前位置{recording(i, position)}，可定向补齐。</p>
              )}
              <div className="task-actions">
                <B
                  onClick={() => {
                    setPaused((old) => ({ ...old, [i]: !old[i] }));
                    notify(`${book.name}：库存${paused[i] ? "已恢复" : "已暂停"}`);
                  }}
                  disabled={!book.enabled}
                >
                  {paused[i] ? <Play /> : <Pause />}
                  {paused[i] ? "恢复库存" : "暂停库存"}
                </B>
                <B className="primary" onClick={() => go(`tasks/fill/${i}`)}>
                  范围补齐
                </B>
                <B className="text" onClick={() => go(`tasks/analysis/${i}`)}>
                  全书分析
                </B>
              </div>
            </div>
          );
        })}
      </>
    );

  if (page === "analysis" || page === "fill") {
    const analysis = page === "analysis";
    const s = Number(start),
      e = Number(end);
    const valid =
      validBook &&
      (analysis || (Number.isInteger(s) && Number.isInteger(e) && s >= 1 && e <= total && e >= s));
    const missing =
      valid && !analysis
        ? Array.from({ length: e - s + 1 }, (_, j) => s + j).filter((n) => recording(b, n) !== "可播放")
        : [];
    const runs: { start: number; end: number }[] = [];
    for (const n of missing) {
      const last = runs[runs.length - 1];
      if (last && last.end + 1 === n) last.end = n;
      else runs.push({ start: n, end: n });
    }
    return (
      <>
        <h1>{analysis ? "全书分析" : "范围定向补齐"}</h1>
        <div className="box pad task-stack">
          <div className="pair">{bookSelect}</div>
          {validBook &&
            (analysis ? (
              <>
                <div className="selection">
                  <strong>共 {total} 章</strong>
                  <span>
                    {chapterTitle(book, 1)} 至 {chapterTitle(book, total)}
                  </span>
                </div>
                <p>分析全书人物、对白和语气，保留现有录音，可能消耗分析额度。</p>
              </>
            ) : (
              <>
                <TitleRange
                  book={book}
                  start={s}
                  end={e}
                  onChange={(a, z) => {
                    setStart(String(a));
                    setEnd(String(z));
                  }}
                />
                <div className="selection">
                  <strong>需补齐 {missing.length} 章</strong>
                  <span>已可播 {e - s + 1 - missing.length} 章</span>
                </div>
                <p>仅处理缺失录音，必要时先分析。可能消耗分析及合成额度。</p>
              </>
            ))}
          <B
            className="primary"
            disabled={!valid || (!analysis && !missing.length)}
            onClick={() => {
              if (analysis) enqueue({ name: "全书分析", b, start: 1, end: total, analysis: true });
              else
                for (const scope of runs)
                  enqueue({
                    name: "范围补齐",
                    b,
                    ...scope,
                    audio: true,
                    analysis: missing.some(
                      (n) => n >= scope.start && n <= scope.end && recording(b, n) === "待分析",
                    ),
                  });
              setStatus("全部");
              setBookFilter(String(b));
              setKind("全部");
              go("tasks");
            }}
          >
            {analysis ? "确认全书分析" : `确认补齐 ${missing.length} 章`}
          </B>
        </div>
      </>
    );
  }

  const filtered = tasks.filter(
    (t) =>
      (status === "全部" || t.status === status) &&
      (bookFilter === "全部" || t.b === Number(bookFilter)) &&
      (kind === "全部" || typeOf(t) === kind || (kind === "分析" && t.analysis)),
  );
  return (
    <>
      <h1>任务</h1>
      <B className="box row task-link" onClick={() => go("tasks/stock")}>
        <Headphones />
        <span>
          <strong>自动准备</strong>
          <small>音频库存、分析目标和暂停控制</small>
        </span>
        <ChevronRight />
      </B>
      <div className="box pad task-stack">
        <div className="spread">
          <h2>任务记录</h2>
          <B
            className="text"
            onClick={() => go(`tasks/analysis/${availableBooks[0]?.i}`)}
            disabled={!availableBooks.length}
          >
            <ScanText />
            全书分析
          </B>
        </div>
        <div className="task-filters">
          <Select aria-label="任务状态" value={status} onChange={(e) => setStatus(e.target.value)}>
            {statuses.map((s) => (
              <option key={s} value={s}>
                {s === "全部" ? "全部状态" : `${s} (${tasks.filter((t) => t.status === s).length})`}
              </option>
            ))}
          </Select>
          <Select aria-label="按书筛选" value={bookFilter} onChange={(e) => setBookFilter(e.target.value)}>
            <option value="全部">全部书籍</option>
            {bookOptions}
          </Select>
          <Select aria-label="按类型筛选" value={kind} onChange={(e) => setKind(e.target.value)}>
            {["全部", "语音", "分析", "导入"].map((k) => (
              <option value={k} key={k}>
                {k === "全部" ? "全部类型" : k}
              </option>
            ))}
          </Select>
        </div>
        {filtered.map((t) => (
          <B key={t.id} className="task-row" onClick={() => go(`tasks/detail/${t.id}`)}>
            <div className="task-stack">
              <div className="spread">
                <strong>{t.name}</strong>
                <small className={statusClass(t.status)}>{t.status}</small>
              </div>
              <small>
                {bookName(t.b)} · {range(t)}
              </small>
              <Progress task={t} />
              {t.status === "需处理" && <small className="task-error">{t.reason}</small>}
            </div>
            <ChevronRight />
          </B>
        ))}
        {!filtered.length && (
          <B
            onClick={() => {
              setStatus("全部");
              setBookFilter("全部");
              setKind("全部");
            }}
          >
            没有匹配任务 · 清除筛选
          </B>
        )}
      </div>
    </>
  );
}

export const pages: [string, string, string, string, string][] = [
  ["tasks", "任务中心", "底栏 → 任务", "一处筛选所有任务，异常随列表显示", "按书、状态和类型筛选"],
  [
    "tasks/detail/1",
    "语音任务需处理",
    "任务 → 重新生成音频",
    "显示具体原因，直接重试",
    "进度、失败恢复、取消及源章节",
  ],
  ["tasks/detail/2", "分析任务进行中", "任务 → 分析章节", "暂停在详情首要位置", "暂停、恢复和取消"],
  ["tasks/detail/3", "导入任务已完成", "任务 → 导入书籍", "完成结果可直接定位", "查看导入书籍"],
  ["tasks/cancel/1", "取消任务确认", "任务详情 → 取消任务", "确认后停止处理", "保留完成结果，可重新提交"],
  [
    "tasks/stock",
    "自动准备与库存",
    "任务 → 自动准备",
    "按书查看目标和库存",
    "连续可播量、暂停恢复、定向补齐",
  ],
  ["tasks/analysis/0", "全书分析", "任务 → 全书分析", "选书后确认范围和用量", "全书分析独立发起"],
  [
    "tasks/fill/0",
    "范围定向补齐",
    "自动准备 → 范围补齐",
    "默认近期章节，明确显示缺口",
    "按章节范围仅补缺失录音",
  ],
];
