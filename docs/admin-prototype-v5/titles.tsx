import { WindowRows } from "./window-rows";
import { Grip } from "./navigation";
import { useState, useEffect } from "react";
import { Button, Dialog, DialogPanel, DialogTitle, Input } from "@headlessui/react";
import type { Book } from "./types";
const names = [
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
// Only the sample books have a preface, introduction and prologue.
export const sampleTitles = (total: number, b: number) =>
  Array.from({ length: total }, (_, j) =>
    j < 3 ? ["序言", "引子", "楔子"][j] : "第 " + (j - 2) + " 章　" + names[(j + 1 + b * 2) % names.length],
  );
export const heading = (value: string | undefined, n: number) => value?.trim() || "第 " + n + " 章";
export const chapterTitle = (book: Book | undefined, n: number) => heading(book?.headings?.[n - 1], n);
export function matchesTitle(title: string, term: string) {
  const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
  const q = norm(term),
    s = norm(title);
  return /^\d+$/.test(q) ? (s.match(/\d+/g)?.some((d) => Number(d) === Number(q)) ?? false) : s.includes(q);
}
export function TitleRange({
  book,
  start,
  end,
  onChange,
}: {
  book: Book;
  start: number;
  end: number;
  onChange: (start: number, end: number) => void;
}) {
  const [field, choose] = useState(""),
    [q, search] = useState("");
  useEffect(() => {
    const onPop = () => choose(history.state?.titleSelect || "");
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const dismiss = () => {
    choose("");
    if (history.state?.titleSelect) history.back();
  };
  const from = field === "起始章节";
  const ids = field
    ? Array.from({ length: book.total }, (_, i) => i + 1).filter(
        (i) => (from || i >= start) && matchesTitle(chapterTitle(book, i), q),
      )
    : [];
  return (
    <div className="pair">
      {["起始章节", "结束章节"].map((label, i) => (
        <Button
          className="range"
          key={label}
          onClick={() => {
            try {
              history.pushState({ ...history.state, titleSelect: label }, "");
            } catch {
              /* File previews can still close using the on-screen control. */
            }
            choose(label);
            search("");
          }}
        >
          {label}
          <span>{chapterTitle(book, i ? end : start)}　›</span>
        </Button>
      ))}
      <Dialog className="overlay" open={!!field} onClose={dismiss}>
        <div className="shade" />
        <DialogPanel className="sheet">
          <Grip close={dismiss} />
          <div className="spread">
            <DialogTitle>选择{field}</DialogTitle>
            <Button onClick={dismiss}>取消</Button>
          </div>
          <label className="search">
            <Input
              placeholder="输入章号或标题"
              value={q}
              onChange={(e) => {
                search(e.target.value);
              }}
            />
          </label>
          <div>
            <WindowRows
              items={ids}
              id={JSON.stringify([book.name, start, field, q])}
              initial={q ? 0 : ids.indexOf(from ? start : end)}
              space={Math.round(innerHeight * 0.46)}
              height={58}
              render={(n) => (
                <Button
                  className="row"
                  key={n}
                  onClick={() => {
                    if (from) onChange(n, start === end ? n : Math.max(n, end));
                    else onChange(start, n);
                    dismiss();
                  }}
                >
                  {chapterTitle(book, n)}
                </Button>
              )}
            />
            {!ids.length && <p>没有符合条件的章节</p>}
          </div>
        </DialogPanel>
      </Dialog>
    </div>
  );
}
