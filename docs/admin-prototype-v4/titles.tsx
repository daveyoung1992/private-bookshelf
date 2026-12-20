import { useState } from "react";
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
    [q, search] = useState(""),
    [limit, more] = useState(30);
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
            choose(label);
            search("");
            more(30);
          }}
        >
          {label}
          <span>{chapterTitle(book, i ? end : start)}　›</span>
        </Button>
      ))}
      <Dialog className="overlay" open={!!field} onClose={() => choose("")}>
        <div className="shade" />
        <DialogPanel className="sheet">
          <div className="spread">
            <DialogTitle>选择{field}</DialogTitle>
            <Button onClick={() => choose("")}>取消</Button>
          </div>
          <label className="search">
            <Input
              placeholder="输入章号或标题"
              value={q}
              onChange={(e) => {
                search(e.target.value);
                more(30);
              }}
            />
          </label>
          <div style={{ maxHeight: "54dvh", overflow: "auto" }}>
            {ids.slice(0, limit).map((n) => (
              <Button
                className="row"
                key={n}
                onClick={() => {
                  if (from) onChange(n, start === end ? n : Math.max(n, end));
                  else onChange(start, n);
                  choose("");
                }}
              >
                {chapterTitle(book, n)}
              </Button>
            ))}
            {!ids.length && <p>没有符合条件的章节</p>}
            {ids.length > limit && <Button onClick={() => more(limit + 30)}>显示更多</Button>}
          </div>
        </DialogPanel>
      </Dialog>
    </div>
  );
}
