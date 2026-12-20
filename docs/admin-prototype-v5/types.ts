import type { Dispatch, SetStateAction } from "react";
export type Book = {
  name: string;
  author: string;
  category: string;
  total: number;
  enabled: boolean;
  deleted?: boolean;
  imported?: boolean;
  description?: string;
  headings?: string[];
  cover?: string;
};
export type Task = {
  id: string;
  name: string;
  b: number;
  start: number;
  end: number;
  status: "进行中" | "已完成" | "需处理" | "已暂停" | "已取消";
  reason?: string;
  audio?: boolean;
  analysis?: boolean;
  role?: string;
  targets?: number[];
  selectedVoice?: string;
};
export type Props = {
  route: string[];
  go: (url: string) => void;
  back: () => void;
  books: Book[];
  setBooks: Dispatch<SetStateAction<Book[]>>;
  enqueue: (t: Omit<Task, "id" | "status">) => void;
  notify: (msg: string) => void;
  voiceNames: string[];
  tasks: Task[];
  setTasks: Dispatch<SetStateAction<Task[]>>;
  recordings: Record<string, string>;
  casts: Record<string, Record<string, string>>;
};
// 章路径 0/书索引/目录序号/1 音频，/2 分析。自动任务跳转 tasks ，书库 0 。
