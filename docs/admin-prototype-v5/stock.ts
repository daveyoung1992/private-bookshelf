import type { Task } from "./types";
export const listening = (b: number) => [150, 14, 100][b];
export const initialAudio = (b: number, n: number) =>
  b === 2 ? n === 1 || n === 100 : n <= (listening(b) ?? 1) + (b > 3 ? 0 : 1);
export const initialAnalysis = (b: number, n: number) =>
  b === 2 ? n <= 4 || (n >= 100 && n <= 103) : n <= (listening(b) ?? 1) + (b > 3 ? 3 : 4);
export const includesChapter = (t: Task, n: number) =>
  t.targets ? t.targets.includes(n) : t.start <= n && n <= t.end;
export const originalVoices: Record<string, string> = {
  旁白: "青川",
  林秋: "小禾",
  温远: "长风",
  陆叔: "松石",
};

// 单一的样例发言表，展示与录音范围都从这份数据取人物。
export function chapterLines(book: number, chapter: number, reanalyzed: boolean) {
  if (book === 0 && chapter === 151)
    return [
      ["旁白", "自然", "渡船离岸，桥上的人影慢慢远了。"],
      ["温远", "平和", "“往北走吗？”"],
      ["陆叔", "轻声", "“等潮水过去。”"],
      ["温远", "平和", "“好，我去收绳。”"],
    ];
  return [
    ["旁白", "自然", "船靠岸了，长街尽头传来钟声。"],
    ["林秋", "轻声", "“你明天还会来吗？”"],
    [reanalyzed ? "林秋" : "温远", "平和", "“会的。老地方见。”"],
    ["陆叔", "呼喊", "“快上岸，潮水来了！”"],
  ];
}
export function originalRecording(book: number, chapter: number) {
  if (book !== 0 || chapter !== 151) return originalVoices;
  return Object.fromEntries(chapterLines(book, chapter, false).map(([name]) => [name, originalVoices[name]]));
}
