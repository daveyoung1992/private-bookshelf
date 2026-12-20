import { Button as B, Select } from "@headlessui/react";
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
import { useMemo, useState } from "react";
import { WindowRows } from "./window-rows";
import { chapterTitle, TitleRange } from "./titles";
import { initialAudio, initialAnalysis, listening } from "./stock";

const statuses = ["全部", "需处理", "进行中", "已暂停", "已完成", "已取消"];
const typeOf = (t: Task) => (t.audio ? "语音" : t.analysis ? "分析" : "导入");
const percent = (t: Task) => (t.status === "已完成" ? 100 : t.id === "1" ? 50 : t.id === "2" ? 40 : 0);
const statusClass = (status: string) =>
  status === "需处理" ? "task-error" : status === "已完成" ? "ready" : "";

function Progress({ task, detail = false }: { task: Task; detail?: boolean }) {
  const value = percent(task);
  const count = task.targets?.length ?? task.end - task.start + 1;
  return (
    <div className="task-progress" aria-live="polite">
      {detail && (
        <small>
          {Math.floor((count * value) / 100)} / {count} 章
        </small>
      )}
      <div className="task-track">
        <progress aria-label="任务进度" max={100} value={value} />
        <span>{value}%</span>
      </div>
    </div>
  );
}

export function Section(props: Props) {
  return (
    <section className="task-page">
      <TaskContent {...props} />
    </section>
  );
}

function TaskContent({ route, go, books, enqueue, tasks, setTasks, recordings }: Props) {
  const range = (t: Task) =>
    t.targets
      ? "已有录音 · 共 " + t.targets.length + " 章"
      : t.start === t.end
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
  const history = useMemo<Task[]>(() => {
    const sources = books.map((book, b) => ({ book, b })).filter(({ book }) => book.total > 0);
    if (!sources.length) return [];
    return Array.from({ length: 200 }, (_, i) => {
      const { book, b } = sources[i % sources.length];
      const round = Math.floor(i / sources.length);
      const imported = round === 0 && b % 3 === 0;
      const analysis = !imported && (b + round) % 2 === 0;
      const start = imported ? 1 : 1 + ((b * 7 + round * 13) % book.total);
      return {
        id: `history-${b}-${round}`,
        name: imported ? "导入书籍" : analysis ? "分析章节" : "范围补齐",
        b,
        start,
        end: imported ? book.total : Math.min(book.total, start + 4),
        status: "已完成",
        analysis,
        audio: !imported && !analysis,
      };
    });
  }, [books]);
  const allTasks = useMemo(() => [...tasks, ...history], [tasks, history]);
  const availableBooks = books
    .map((book, i) => ({ book, i }))
    .filter(({ book }) => !book.deleted && book.total > 0);
  const b = arg === undefined ? availableBooks[0]?.i : Number(arg);
  const book = books[b];
  const total = book?.total || 0;
  const anchor = (i: number) => Math.min(books[i].total, listening(i) ?? 1);
  const recording = (i: number, n: number) =>
    recordings[`${i}/${n}`] ??
    (initialAudio(i, n)
      ? "可播放"
      : initialAnalysis(i, n) ||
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
  };

  if (page === "detail" || page === "cancel") {
    const t = allTasks.find((t) => t.id === arg);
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
    const action = {
      进行中: { label: "暂停任务", Icon: Pause },
      需处理: { label: "重试任务", Icon: RefreshCw },
      已暂停: { label: "恢复任务", Icon: Play },
      已取消: { label: "重新提交", Icon: RefreshCw },
      已完成: { label: "处理完成", Icon: ListChecks },
    }[t.status];
    const { Icon } = action;
    const note = {
      进行中: "正在处理，可随时暂停。",
      已暂停: "已完成的结果会保留，可随时恢复。",
      已完成: "可查看书中结果。",
      已取消: "已完成的结果仍可查看。",
      需处理: "确认服务可用后重试，已完成的结果会保留。",
    }[t.status];
    return (
      <>
        <h1>{t.name}</h1>
        <div className="box pad task-stack task-detail">
          <div className="task-summary">
            <strong>{bookName(t.b)}</strong>
            <small className={`task-status ${statusClass(t.status)}`} aria-live="polite">
              {t.status}
            </small>
            <Progress task={t} detail />
          </div>
          <div className="task-detail-actions">
            <B
              className="primary"
              disabled={t.status === "已完成" || (t.status === "已取消" && !canOpen)}
              onClick={() => {
                if (t.status === "已取消") {
                  const { id, status, reason, ...request } = t;
                  enqueue(request);
                  setStatus("全部");
                  go("tasks");
                } else if (active) {
                  changeStatus(t, t.status === "进行中" ? "已暂停" : "进行中");
                }
              }}
            >
              <Icon />
              {action.label}
            </B>
            {active && (
              <B className="danger" onClick={() => go(`tasks/cancel/${t.id}`)}>
                取消任务
              </B>
            )}
          </div>
          <div className={`task-note ${t.status === "需处理" ? "task-failure" : ""}`}>
            {t.status === "需处理" ? (
              <>
                <strong>
                  <TriangleAlert /> {t.reason || "处理暂时中断"}
                </strong>
                <small>{note}</small>
              </>
            ) : (
              <p>{note}</p>
            )}
          </div>
          <dl>
            <dt>任务类型</dt>
            <dd>
              {typeOf(t)}
              {t.audio && t.analysis && " + 分析"}
              {t.role && ` · ${t.role}`}
            </dd>
            <dt>处理范围</dt>
            <dd>{range(t)}</dd>
          </dl>
        </div>
        {canOpen && !t.targets && (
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
        <div className="stock-list">
          <WindowRows
            items={availableBooks}
            id="tasks-stock"
            height={innerWidth < 365 ? 300 : 248}
            render={({ book, i }) => {
              const position = anchor(i),
                target = Math.min(book.total, position + (i > 3 ? 0 : 1)),
                analysisTarget = Math.min(book.total, target + 3);
              const current = recording(i, position);
              let audioEnd = position;
              while (audioEnd < book.total && recording(i, audioEnd + 1) === "可播放") audioEnd++;
              let analysisEnd = position - 1;
              while (analysisEnd < book.total && recording(i, analysisEnd + 1) !== "待分析") analysisEnd++;
              return (
                <div className="stock-row" key={i}>
                  <div className="box pad task-stack stock-panel">
                    <div className="stock-heading">
                      <h2 title={book.name}>{book.name}</h2>
                      <small className={paused[i] || !book.enabled ? "" : "ready"} aria-live="polite">
                        {paused[i] ? "库存已暂停" : book.enabled ? "自动准备已开启" : "已下架"}
                      </small>
                    </div>
                    <div className="task-actions">
                      <B
                        onClick={() => setPaused((old) => ({ ...old, [i]: !old[i] }))}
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
                    <dl className="stock-names">
                      <dt>最近收听</dt>
                      <dd>{i > 3 ? "尚未收听" : chapterTitle(book, position)}</dd>
                      <dt>音频已备至</dt>
                      <dd>{current === "可播放" ? chapterTitle(book, audioEnd) : "当前章未生成"}</dd>
                      <dt>分析已备至</dt>
                      <dd>{analysisEnd >= position ? chapterTitle(book, analysisEnd) : "当前章待分析"}</dd>
                      {audioEnd < target && (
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
                    {current !== "可播放" && <p className="task-error">当前位置{current}，可定向补齐。</p>}
                  </div>
                </div>
              );
            }}
          />
        </div>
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

  const filtered = allTasks.filter(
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
          <small>音频与分析库存</small>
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
                {s === "全部" ? "全部状态" : `${s} (${allTasks.filter((t) => t.status === s).length})`}
              </option>
            ))}
          </Select>
          <Select aria-label="按类型筛选" value={kind} onChange={(e) => setKind(e.target.value)}>
            {["全部", "语音", "分析", "导入"].map((k) => (
              <option value={k} key={k}>
                {k === "全部" ? "全部类型" : k}
              </option>
            ))}
          </Select>
          <Select aria-label="按书筛选" value={bookFilter} onChange={(e) => setBookFilter(e.target.value)}>
            <option value="全部">全部书籍</option>
            {bookOptions}
          </Select>
        </div>
        <WindowRows
          items={filtered}
          id={`tasks-${status}-${bookFilter}-${kind}`}
          height={148}
          render={(t) => (
            <B key={t.id} className="task-row" onClick={() => go(`tasks/detail/${t.id}`)}>
              <div className="task-stack">
                <div className="task-summary">
                  <strong title={t.name}>{t.name}</strong>
                  <small className={`task-status ${statusClass(t.status)}`}>{t.status}</small>
                </div>
                <small className="task-row-range" title={`${bookName(t.b)} · ${range(t)}`}>
                  {bookName(t.b)} · {range(t)}
                </small>
                <Progress task={t} />
                {t.status === "需处理" && (
                  <small className="task-error" title={t.reason}>
                    {t.reason}
                  </small>
                )}
              </div>
              <ChevronRight />
            </B>
          )}
        />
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
