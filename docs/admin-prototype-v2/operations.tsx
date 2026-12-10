import { useMemo, useRef, useState } from 'react';
import { Badge, BookTabs, Button, Icon, Modal, Page, Panel, Tabs } from './ui';

type Go = (page: string) => void;

const BOOK = {
  title: '雾港来信',
  author: '林舟',
  text: '正文 v2',
  analysis: '分析 r2',
  publishedAnalysis: '分析 r1',
  cast: '配音 v2',
  chapters: ['起雾的码头', '未寄出的信', '灯塔来客', '逆风航行', '旧船的名字', '天亮之前'],
};

type TaskStatus = 'running' | 'paused' | 'failed' | 'waiting' | 'done' | 'queued';
type TaskKind = '人物分析' | '音频预生成' | '文本清理' | '存储回收';
type StepState = 'done' | 'partial' | 'running' | 'queued' | 'failed';
type TaskStep = { label: string; state: StepState; note: string };
type TaskEvent = { time: string; actor: string; text: string };
type TaskFailure = { title: string; detail: string; items: { label: string; reason: string }[] };
type Task = {
  id: string; kind: TaskKind; title: string; book: string; scope: string;
  status: TaskStatus; done: number; total: number; unit: string;
  updated: string; started: string; owner: string; model: string;
  next?: string; note?: string; failure?: TaskFailure; steps: TaskStep[];
  events: TaskEvent[]; resultPage?: string; retryCount?: number;
};

type AuditCategory = '账号' | '授权' | '书籍' | '分析' | '音频' | '供应商' | '系统';
type AuditResult = '成功' | '拒绝' | '失败';
type AuditEntry = {
  id: string; time: string; dayOffset: number; actor: string; role: string;
  action: string; category: AuditCategory; object: string; result: AuditResult;
  ip: string; requestId: string; summary: string; taskId?: string;
};
type NewAudit = Omit<AuditEntry, 'id' | 'time' | 'dayOffset' | 'requestId'> & {
  time?: string; dayOffset?: number; requestId?: string;
};

type CharacterStatus = 'confirmed' | 'pending';
type CharacterEvidence = {
  attribute: string; candidate: string; confidence: number; chapter: string; quote: string;
};
type CharacterDialogue = {
  chapter: string; quote: string; attribution: string; confidence: number;
};
type Character = {
  id: string; name: string; aliases: string; role: string; gender: string; age: string;
  trait: string; status: CharacterStatus; confidence: number; first: string; lines: number;
  note?: string; evidence: CharacterEvidence[]; dialogue: CharacterDialogue[];
};

type CoverageState = '完整可播' | '部分可播' | '生成中' | '待生成' | '失败' | '已回收';
type ChapterCoverage = { chapter: string; state: CoverageState; size: string; note: string };
type StorageCandidate = {
  id: string; order: number; object: string; scope: string; reason: string; size: number;
};
type AudioScope = 'selected' | 'first' | 'all';

let rememberedTaskId: string | null = null;

const TASK_STATUS_META: Record<TaskStatus, { label: string; tone: 'green' | 'amber' | 'neutral' | 'red' }> = {
  running: { label: '进行中', tone: 'green' },
  paused: { label: '已暂停', tone: 'amber' },
  failed: { label: '需处理', tone: 'red' },
  waiting: { label: '等待中', tone: 'amber' },
  done: { label: '已完成', tone: 'green' },
  queued: { label: '排队中', tone: 'neutral' },
};

const STEP_META: Record<StepState, { label: string; tone: 'green' | 'amber' | 'neutral' | 'red' }> = {
  done: { label: '完成', tone: 'green' },
  partial: { label: '部分完成', tone: 'amber' },
  running: { label: '进行中', tone: 'green' },
  queued: { label: '排队中', tone: 'neutral' },
  failed: { label: '失败', tone: 'red' },
};

const COVERAGE_META: Record<CoverageState, 'green' | 'amber' | 'neutral' | 'red'> = {
  完整可播: 'green', 部分可播: 'amber', 生成中: 'green', 待生成: 'neutral', 失败: 'red', 已回收: 'neutral',
};

const AUDIT_CATEGORIES: AuditCategory[] = ['账号', '授权', '书籍', '分析', '音频', '供应商', '系统'];

const TASK_KIND_CATEGORY: Record<TaskKind, AuditCategory> = {
  人物分析: '分析', 音频预生成: '音频', 文本清理: '书籍', 存储回收: '音频',
};

const CHAPTER_COVERAGE: ChapterCoverage[] = [
  { chapter: '第 1 章 起雾的码头', state: '完整可播', size: '24.6 MiB', note: '48 / 48 段' },
  { chapter: '第 2 章 未寄出的信', state: '完整可播', size: '21.8 MiB', note: '44 / 44 段' },
  { chapter: '第 3 章 灯塔来客', state: '完整可播', size: '26.1 MiB', note: '52 / 52 段' },
  { chapter: '第 4 章 逆风航行', state: '生成中', size: '7.8 MiB', note: '24 / 48 段 · 小秋的角色片段生成中' },
  { chapter: '第 5 章 旧船的名字', state: '失败', size: '—', note: '主账号冷却至 15:40 · 失败项可重试' },
  { chapter: '第 6 章 天亮之前', state: '已回收', size: '—', note: '回听时按需补齐 · 旧版片段仍受保护' },
];

const STORAGE_CANDIDATES: StorageCandidate[] = [
  { id: 'tmp-expired', order: 1, object: '临时区', scope: '过期临时文件', reason: '租约已过期 6 小时', size: 1.2 },
  { id: 'old-version', order: 2, object: `《${BOOK.title}》正文 v1 / 配音 r1`, scope: '旧版无引用对象', reason: '0 个清单引用 · 无读写租约', size: 13.4 },
  { id: 'cold-chapters', order: 3, object: `《${BOOK.title}》正文 v2 / 配音 v1`, scope: '第 1–3 章冷章音频', reason: '54 天未读听 · 近 30 天 0 人 · 无活跃会话', size: 17.8 },
  { id: 'old-fragments', order: 4, object: `《${BOOK.title}》正文 v2 / 配音 v2`, scope: '第 3 章旧片段', reason: '活跃听者均已听完并离开 · 回退窗口外', size: 2.2 },
];

const PROTECTED_AUDIO = [
  { object: `《${BOOK.title}》正文 v2 / 配音 v2`, scope: '第 4 章 逆风航行', reason: '活跃设备播放窗口', size: '840 MiB' },
  { object: `《${BOOK.title}》正文 v2 / 配音 v2`, scope: '第 4 章第 25–36 段', reason: '仍被待播片段引用', size: '56 MiB' },
  { object: `《${BOOK.title}》正文 v2 / 配音 v2`, scope: '第 4 章新增片段', reason: '生成中 · 写租约', size: '9 MiB' },
  { object: `《${BOOK.title}》正文 v2 / 配音 v2`, scope: '第 1–3 章', reason: '管理员固定保留', size: '96 MiB' },
];

const CHARACTERS: Character[] = [
  {
    id: 'lin', name: '林舟', aliases: '阿舟 · 送信的', role: '码头信使', gender: '男', age: '约 28 岁',
    trait: '守诺、克制', status: 'confirmed', confidence: 92, first: '第 1 章 §4', lines: 42,
    evidence: [
      { attribute: '性别', candidate: '男', confidence: 97, chapter: '第 1 章 §4', quote: '他把帆布包往肩上一甩，先替陈伯扶住门。' },
      { attribute: '年龄', candidate: '约 28 岁', confidence: 81, chapter: '第 2 章 §7', quote: '看模样不到三十，眼角却已经有了细纹。' },
      { attribute: '性格', candidate: '守诺', confidence: 88, chapter: '第 1 章 §9', quote: '傍晚之前，我会把这封信送到灯塔。' },
      { attribute: '身份', candidate: '码头信使', confidence: 94, chapter: '第 1 章 §5', quote: '雾港只剩他一个还肯跑夜路的信使。' },
    ],
    dialogue: [
      { chapter: '第 1 章 §9', quote: '傍晚之前，我会把这封信送到灯塔。', attribution: '林舟', confidence: 96 },
      { chapter: '第 3 章 §6', quote: '信没丢，只是来晚了一天。', attribution: '林舟', confidence: 91 },
    ],
  },
  {
    id: 'qiu', name: '小秋', aliases: '小秋姑娘', role: '修船匠的女儿', gender: '女', age: '约 17 岁',
    trait: '直率、好奇', status: 'confirmed', confidence: 86, first: '第 2 章 §5', lines: 26,
    evidence: [
      { attribute: '性别', candidate: '女', confidence: 98, chapter: '第 2 章 §5', quote: '小秋把修好的船灯举到眼前，眯起一只眼。' },
      { attribute: '年龄', candidate: '约 17 岁', confidence: 72, chapter: '第 2 章 §8', quote: '修船匠说她还不到独自出港的年纪。' },
      { attribute: '性格', candidate: '直率', confidence: 84, chapter: '第 2 章 §9', quote: '她问：那封信里，是不是写了谁要回来？' },
      { attribute: '身份', candidate: '修船匠的女儿', confidence: 95, chapter: '第 2 章 §5', quote: '小秋是修船匠唯一的女儿。' },
    ],
    dialogue: [
      { chapter: '第 2 章 §9', quote: '把灯借给我吧，回来的路很暗。', attribution: '小秋', confidence: 93 },
      { chapter: '第 4 章 §3', quote: '你每次都说快到了。', attribution: '小秋', confidence: 88 },
    ],
  },
  {
    id: 'chen', name: '陈伯', aliases: '陈老头 · 守夜的', role: '渡口守夜人', gender: '男', age: '60 岁上下',
    trait: '谨慎、嘴硬心软', status: 'confirmed', confidence: 89, first: '第 3 章 §2', lines: 21,
    evidence: [
      { attribute: '性别', candidate: '男', confidence: 99, chapter: '第 3 章 §2', quote: '陈伯把渡口的缆绳在掌心绕了一圈。' },
      { attribute: '年龄', candidate: '60 岁上下', confidence: 76, chapter: '第 3 章 §3', quote: '他在渡口守了四十年夜。' },
      { attribute: '性格', candidate: '嘴硬心软', confidence: 83, chapter: '第 3 章 §7', quote: '他嘴上说不等，还是把灯留到了天亮。' },
      { attribute: '身份', candidate: '渡口守夜人', confidence: 97, chapter: '第 3 章 §2', quote: '渡口夜里只有陈伯一个人。' },
    ],
    dialogue: [
      { chapter: '第 3 章 §5', quote: '雾散之前，先别把船解开。', attribution: '陈伯', confidence: 95 },
      { chapter: '第 4 章 §8', quote: '信送到就够了，别问回信。', attribution: '陈伯', confidence: 87 },
    ],
  },
  {
    id: 'song', name: '宋遥', aliases: '遥遥 · 收信人', role: '信件的收件人', gender: '女', age: '约 25 岁（另有 29 岁候选）',
    trait: '安静、克制', status: 'pending', confidence: 68, first: '第 4 章 §6', lines: 9,
    note: '年龄候选冲突 2 处，对白归属有 1 处 61% 以下的低置信度片段；第 5 章分析完成后再核对。',
    evidence: [
      { attribute: '性别', candidate: '女', confidence: 89, chapter: '第 4 章 §6', quote: '宋遥接过信，指尖在封口上停了一下。' },
      { attribute: '年龄', candidate: '约 25 岁', confidence: 66, chapter: '第 4 章 §7', quote: '她比林舟小两三岁。' },
      { attribute: '年龄', candidate: '29 岁（冲突）', confidence: 48, chapter: '第 4 章 §9', quote: '三年前她刚满二十六。' },
      { attribute: '性格', candidate: '安静', confidence: 74, chapter: '第 4 章 §8', quote: '她没有拆信，只把它压在灯下。' },
      { attribute: '身份', candidate: '收件人', confidence: 92, chapter: '第 4 章 §6', quote: '信封上写着她的名字。' },
    ],
    dialogue: [
      { chapter: '第 4 章 §9', quote: '信里的人，到底回来了吗？', attribution: '宋遥 · 原候选 78%', confidence: 78 },
      { chapter: '第 4 章 §10', quote: '我没有等他。', attribution: '未归属 · 旁白兜底', confidence: 61 },
    ],
  },
];

const INITIAL_TASKS: Task[] = [
  {
    id: 'T-2416', kind: '人物分析', title: `《${BOOK.title}》人物分析`, book: BOOK.title,
    scope: `${BOOK.text} · 第 1–6 章`, status: 'running', done: 4, total: 6, unit: '章',
    updated: '2 分钟前', started: '今天 15:02', owner: '分析队列', model: 'Qwen3-32B · 本地推理',
    next: '第 5 章 · 已完成 12 / 28 段', note: '第 5 章完成后自动归并人物；前 4 章结果可先核对。',
    steps: [
      { label: '第 1 章 起雾的码头', state: 'done', note: '24 段 · 识别 6 人' },
      { label: '第 2 章 未寄出的信', state: 'done', note: '31 段 · 识别 7 人' },
      { label: '第 3 章 灯塔来客', state: 'done', note: '28 段 · 识别 5 人' },
      { label: '第 4 章 逆风航行', state: 'done', note: '36 段 · 识别 8 人' },
      { label: '第 5 章 旧船的名字', state: 'running', note: '12 / 28 段 · 正在归并人物' },
      { label: '第 6 章 天亮之前', state: 'queued', note: '等待调度' },
    ],
    events: [
      { time: '今天 15:02', actor: '系统', text: '任务开始 · 正文 v2 / 分析 r2' },
      { time: '今天 15:14', actor: '系统', text: '第 4 章完成，累计识别 4 位主要人物' },
      { time: '今天 15:21', actor: '系统', text: '第 5 章拆分 28 段，已发出 12 段' },
    ],
    resultPage: 'characters',
  },
  {
    id: 'T-2415', kind: '音频预生成', title: `《${BOOK.title}》预生成`, book: BOOK.title,
    scope: `${BOOK.cast} · 第 4 章 逆风航行`, status: 'running', done: 24, total: 48, unit: '段',
    updated: '刚刚', started: '今天 14:48', owner: '预生成队列', model: 'Qwen3-TTS · 主账号',
    next: '第 4 章 · 剩余 24 段', note: '同章同角色保持同一实际音色；主账号额度不足时暂不切换。',
    steps: [
      { label: '第 4 章 · 旁白', state: 'done', note: '12 / 12 段' },
      { label: '第 4 章 · 林舟', state: 'done', note: '8 / 8 段' },
      { label: '第 4 章 · 小秋', state: 'running', note: '4 / 16 段' },
      { label: '第 4 章 · 陈伯', state: 'queued', note: '0 / 12 段' },
    ],
    events: [
      { time: '今天 14:48', actor: '系统', text: '任务开始 · 配音 v2 / 第 4 章' },
      { time: '今天 15:02', actor: '系统', text: '旁白与林舟片段完成，小秋开始' },
    ],
    resultPage: 'audio-jobs',
  },
  {
    id: 'T-2414', kind: '音频预生成', title: `《${BOOK.title}》第 5 章补生成`, book: BOOK.title,
    scope: `${BOOK.cast} · 第 5 章 旧船的名字`, status: 'failed', done: 0, total: 44, unit: '段',
    updated: '8 分钟前', started: '今天 14:36', owner: '预生成队列', model: 'Qwen3-TTS · 主账号',
    next: '主账号冷却至 15:40 · 失败片段可重试', note: '已生成片段为 0；失败项保留，重试不会重复计费。',
    failure: {
      title: '候选账号冷却，44 段未开始',
      detail: '主账号返回 429，冷却至 15:40；备用账号并发已满。任务保留在第 5 章开头，不会写入半句音频。',
      items: [
        { label: '第 5 章 · 旁白 12 段', reason: '主账号 429 · 等待冷却' },
        { label: '第 5 章 · 林舟 12 段', reason: '备用账号并发已满' },
        { label: '第 5 章 · 小秋 10 段', reason: '流式返回中断 · 未写入半句' },
      ],
    },
    steps: [
      { label: '第 5 章 · 旁白', state: 'failed', note: '0 / 12 段' },
      { label: '第 5 章 · 林舟', state: 'failed', note: '0 / 12 段' },
      { label: '第 5 章 · 小秋', state: 'failed', note: '0 / 10 段' },
      { label: '第 5 章 · 陈伯', state: 'queued', note: '0 / 10 段' },
    ],
    events: [
      { time: '今天 14:36', actor: '系统', text: '任务开始 · 第 5 章' },
      { time: '今天 14:51', actor: '系统', text: '主账号 429，暂停调度' },
      { time: '今天 14:52', actor: '系统', text: '等待备用账号并发释放' },
    ],
    resultPage: 'audio-jobs',
  },
  {
    id: 'T-2413', kind: '人物分析', title: `《${BOOK.title}》分析 r1 补跑`, book: BOOK.title,
    scope: '正文 v1 · 第 4–6 章', status: 'paused', done: 2, total: 3, unit: '章',
    updated: '21 分钟前', started: '今天 14:20', owner: '分析队列', model: 'DeepSeek-V3 · 云端',
    next: '第 6 章 · 等待恢复', note: '管理员暂停；r2 已覆盖同一正文，待确认是否保留 r1 对照结果。',
    steps: [
      { label: '第 4 章 逆风航行', state: 'done', note: '36 段 · 结果已保存' },
      { label: '第 5 章 旧船的名字', state: 'done', note: '28 段 · 结果已保存' },
      { label: '第 6 章 天亮之前', state: 'queued', note: '等待恢复' },
    ],
    events: [
      { time: '今天 14:20', actor: '系统', text: '任务开始 · 分析 r1 补跑' },
      { time: '今天 14:39', actor: '管理员', text: '暂停任务，保留已完成 2 章' },
    ],
  },
  {
    id: 'T-2412', kind: '存储回收', title: '音频卷自动回收', book: BOOK.title,
    scope: '全库候选 · 临时文件、旧版与冷章', status: 'waiting', done: 0, total: 4, unit: '批',
    updated: '36 分钟前', started: '今天 14:12', owner: '空间管家', model: '内置空间策略',
    next: '等待音频卷降至 70% 以下', note: '当前 86% 高于高水位；达到低水位后继续，活跃播放窗口与写租约不回收。',
    steps: [
      { label: '临时文件', state: 'queued', note: '等待低水位' },
      { label: '无引用旧版', state: 'queued', note: '等待低水位' },
      { label: '冷书章节', state: 'queued', note: '等待低水位' },
      { label: '已听完旧章', state: 'queued', note: '最后执行' },
    ],
    events: [
      { time: '今天 14:12', actor: '系统', text: '扫描候选，等待低水位' },
    ],
    resultPage: 'storage',
  },
  {
    id: 'T-2411', kind: '文本清理', title: `《${BOOK.title}》正文清理`, book: BOOK.title,
    scope: '规则组「中文小说通用」· 6 章', status: 'done', done: 6, total: 6, unit: '章',
    updated: '今天 14:10', started: '今天 13:58', owner: '清理队列', model: '规则引擎',
    note: '发布后阅读与单音色朗读立即使用正文 v2。', steps: [
      { label: '6 章正文', state: 'done', note: '去广告行、合并空行、统一标题格式' },
      { label: '发布正文 v2', state: 'done', note: '原件与 v1 保留' },
    ],
    events: [
      { time: '今天 13:58', actor: '系统', text: '开始清理 6 章' },
      { time: '今天 14:10', actor: '管理员', text: '发布正文 v2' },
    ],
  },
  {
    id: 'T-2410', kind: '音频预生成', title: `《${BOOK.title}》前 3 章预生成`, book: BOOK.title,
    scope: `${BOOK.cast} · 第 1–3 章`, status: 'done', done: 3, total: 3, unit: '章',
    updated: '今天 13:52', started: '今天 13:21', owner: '预生成队列', model: 'Qwen3-TTS · 主账号',
    note: '获授权读者共享已生成片段。', steps: [
      { label: '第 1 章 起雾的码头', state: 'done', note: '48 / 48 段' },
      { label: '第 2 章 未寄出的信', state: 'done', note: '44 / 44 段' },
      { label: '第 3 章 灯塔来客', state: 'done', note: '52 / 52 段' },
    ],
    events: [
      { time: '今天 13:21', actor: '系统', text: '任务开始 · 第 1–3 章' },
      { time: '今天 13:52', actor: '系统', text: '3 章完整可播' },
    ],
    resultPage: 'audio-jobs',
  },
  {
    id: 'T-2409', kind: '人物分析', title: `《${BOOK.title}》分析 r1`, book: BOOK.title,
    scope: `正文 v1 · ${BOOK.publishedAnalysis} · 6 章`, status: 'done', done: 6, total: 6, unit: '章',
    updated: '今天 12:35', started: '今天 11:40', owner: '分析队列', model: 'Qwen3-32B · 本地推理',
    note: '分析 r1 已发布，作为当前配音表的依据。', steps: [
      { label: '第 1–6 章', state: 'done', note: '6 章结果已发布' },
    ],
    events: [
      { time: '今天 11:40', actor: '系统', text: '任务开始 · 分析 r1' },
      { time: '今天 12:35', actor: '管理员', text: '发布分析 r1' },
    ],
    resultPage: 'characters',
  },
];

let prototypeTaskSequence = 2416;
const queuedAudioTasks: Task[] = [];

function nextPrototypeTaskId() {
  prototypeTaskSequence += 1;
  return `T-${prototypeTaskSequence}`;
}

function roleLabel(role: string) {
  const names: Record<string, string> = {
    all: '全部发声对象', narrator: '旁白', lin: '林舟', qiu: '小秋', chen: '陈伯', song: '宋遥',
  };
  return names[role] ?? (role.trim() || '全部发声对象');
}

/**
 * 原型的最小跨模块交接：CastWorkflow 无需把 Operations 状态提升到 App。
 * 请求进入模块级队列，Operations 在 audio-jobs / tasks 路由挂载时合并。
 */
export function selectPrototypeTask(id: string) { rememberedTaskId = id; }

export function queuePrototypeAudio({ role, start, end }: { role: string; start: number; end: number }) {
  const first = Math.min(BOOK.chapters.length, Math.max(1, Math.trunc(start) || 1));
  const last = Math.min(BOOK.chapters.length, Math.max(first, Math.trunc(end) || first));
  const target = roleLabel(role);
  const range = first === last ? `第 ${first} 章` : `第 ${first}–${last} 章`;
  const chapters = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const id = nextPrototypeTaskId();
  const task: Task = {
    id, kind: '音频预生成', title: `《${BOOK.title}》${target}重生成`, book: BOOK.title,
    scope: `${BOOK.cast} · ${range} · ${target}`, status: 'queued', done: 0,
    total: chapters.length * 12, unit: '段', updated: '刚刚', started: '尚未开始',
    owner: '预生成队列', model: 'Qwen3-TTS · 主账号',
    next: '等待调度 · 复用已有片段', note: '按指定范围重生成。范围之外的已有片段继续复用。',
    steps: chapters.map((chapter) => ({
      label: `第 ${chapter} 章 ${chapterTitle(chapter)}`, state: 'queued', note: `等待调度 · ${target}`,
    })),
    events: [{ time: '刚刚', actor: '管理员', text: `从角色配音页加入队列 · ${target}` }],
    resultPage: 'audio-jobs',
  };
  queuedAudioTasks.unshift(task);
  return id;
}

const INITIAL_AUDITS: AuditEntry[] = [
  {
    id: 'AUD-1084', time: '今天 15:24', dayOffset: 0, actor: '管理员', role: '管理员',
    action: '发布正文', category: '书籍', object: `《${BOOK.title}》${BOOK.text}`, result: '成功',
    ip: '10.0.0.5', requestId: 'req-84f2a1', summary: '正文 v1 → v2；6 章；原件与 v1 保留',
  },
  {
    id: 'AUD-1083', time: '今天 15:06', dayOffset: 0, actor: '管理员', role: '管理员',
    action: '暂停后台任务', category: '分析', object: 'T-2413 · 分析 r1 补跑', result: '成功',
    ip: '10.0.0.5', requestId: 'req-27ac90', summary: '状态 进行中 → 已暂停；已完成 2 / 3 章', taskId: 'T-2413',
  },
  {
    id: 'AUD-1082', time: '今天 14:48', dayOffset: 0, actor: '管理员', role: '管理员',
    action: '创建预生成任务', category: '音频', object: `《${BOOK.title}》第 4 章`, result: '成功',
    ip: '10.0.0.5', requestId: 'req-3fb10d', summary: '范围 第 4 章；预计 48 段；已有片段复用', taskId: 'T-2415',
  },
  {
    id: 'AUD-1081', time: '今天 14:32', dayOffset: 0, actor: '管理员', role: '管理员',
    action: '修改音色可见性', category: '供应商', object: '雾港旁白组 · 晚晴', result: '成功',
    ip: '10.0.0.5', requestId: 'req-9c41e2', summary: '独立可见 → 仅组内使用；影响 1 本书',
  },
  {
    id: 'AUD-1080', time: '今天 13:20', dayOffset: 0, actor: '管理员', role: '管理员',
    action: '回收音频对象', category: '音频', object: '音频卷 · 临时区', result: '成功',
    ip: '10.0.0.5', requestId: 'req-6d02bf', summary: '释放 1.2 GiB；复查 3 个会话与 2 个租约', taskId: 'T-2412',
  },
  {
    id: 'AUD-1079', time: '昨天 21:12', dayOffset: 1, actor: '小雨', role: '成员',
    action: '请求章节音频', category: '授权', object: `《${BOOK.title}》第 5 章`, result: '拒绝',
    ip: '192.168.10.24', requestId: 'req-a710c4', summary: '未命中可读范围；未发起合成',
  },
  {
    id: 'AUD-1078', time: '8 天前 16:40', dayOffset: 8, actor: '管理员', role: '管理员',
    action: '更新可读范围', category: '授权', object: '成员 阿岚', result: '成功',
    ip: '10.0.0.5', requestId: 'req-11b3e8', summary: '新增分组「夜航」；预览命中 4 本书',
  },
  {
    id: 'AUD-1077', time: '46 天前 02:00', dayOffset: 46, actor: '系统', role: '系统',
    action: '执行元数据备份', category: '系统', object: '备份卷 · daily', result: '成功',
    ip: '127.0.0.1', requestId: 'req-backup-46', summary: '备份原件索引、权限、进度与分析配置；不含音频',
  },
];

function taskPercent(task: Task) {
  return task.total > 0 ? Math.min(100, Math.round((task.done / task.total) * 100)) : 0;
}

function chapterTitle(index: number) {
  return BOOK.chapters[index - 1] ?? `第 ${index} 章`;
}

function describeAudioScope(scope: AudioScope, chapters: number[]) {
  if (scope === 'all') return `全书 ${BOOK.chapters.length} 章`;
  if (scope === 'first') return chapters.length ? `第 1–${chapters.length} 章` : '前几章';
  if (!chapters.length) return '未选择章节';
  if (chapters.length <= 3) return `第 ${chapters.join('、')} 章`;
  return `第 ${chapters[0]}–${chapters[chapters.length - 1]} 章（${chapters.length} 章）`;
}

function TaskStatusBadge({ status }: { status: TaskStatus }) {
  const meta = TASK_STATUS_META[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

function StepBadge({ state }: { state: StepState }) {
  const meta = STEP_META[state];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

function SummaryItem({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div className='stack' style={{ gap: 3 }}>
    <span className='muted'>{label}</span>
    <strong style={{ fontSize: 23, lineHeight: 1.15 }}>{value}</strong>
    {note && <span className='muted'>{note}</span>}
  </div>;
}

function ProgressBar({ value, max, label }: { value: number; max: number; label: string }) {
  const percent = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return <div role='progressbar' aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}
    style={{ height: 8, overflow: 'hidden', borderRadius: 99, background: 'var(--line, #e4dfd2)' }}>
    <span style={{
      display: 'block', height: '100%', width: `${percent}%`, borderRadius: 99,
      background: 'var(--green, #2f5b46)', transition: 'width .25s ease',
    }} />
  </div>;
}

function CharacterCard({ character, onEvidence }: { character: Character; onEvidence: (value: Character) => void }) {
  return <Panel title={character.name}
    actions={<Badge tone={character.status === 'confirmed' ? 'green' : 'amber'}>
      {character.status === 'confirmed' ? '已确认' : '待确认'}
    </Badge>}>
    <div className='stack' style={{ gap: 10 }}>
      <div className='muted'>{character.role} · 别名 {character.aliases}</div>
      <div className='row' style={{ gap: 6, flexWrap: 'wrap' }}>
        <Badge>{character.gender}</Badge>
        <Badge>{character.age}</Badge>
        <Badge>{character.trait}</Badge>
      </div>
      <div className='between row'><span className='muted'>首次出现</span><span>{character.first}</span></div>
      <div className='between row'><span className='muted'>对白</span><span>{character.lines} 句</span></div>
      <div className='between row'><span className='muted'>整体置信度</span><span>{character.confidence}%</span></div>
      {character.note && <p className='muted' style={{ margin: 0 }}>{character.note}</p>}
      <div><Button onClick={() => onEvidence(character)}>查看原文证据 <Icon name='right' size={14} /></Button></div>
    </div>
  </Panel>;
}

function EvidenceModal({ character, onClose }: { character: Character; onClose: () => void }) {
  return <Modal open title={`${character.name} · 原文证据`}
    description={<>{character.first} · {character.lines} 句对白 · 整体置信度 {character.confidence}%</>}
    onClose={onClose} actions={<Button onClick={onClose}>关闭</Button>}>
    <div className='inset'>先核对人物，再按需查看原文。引文来自 {BOOK.text}，未作改写；置信度由分析模型给出。</div>
    <div className='stack' style={{ gap: 8 }}>
      <strong>属性证据</strong>
      <div style={{ overflowX: 'auto' }}>
        <table className='table'>
          <thead><tr><th>属性</th><th>候选</th><th>置信度</th><th>位置</th><th>原文</th></tr></thead>
          <tbody>{character.evidence.map((item, index) => <tr key={`${item.attribute}-${index}`}>
            <td>{item.attribute}</td><td>{item.candidate}</td><td>{item.confidence}%</td>
            <td className='muted'>{item.chapter}</td><td>「{item.quote}」</td>
          </tr>)}</tbody>
        </table>
      </div>
    </div>
    <div className='stack' style={{ gap: 8 }}>
      <strong>对白归属</strong>
      <div style={{ overflowX: 'auto' }}>
        <table className='table'>
          <thead><tr><th>位置</th><th>原文</th><th>当前归属</th><th>置信度</th></tr></thead>
          <tbody>{character.dialogue.map((item, index) => <tr key={`${item.chapter}-${index}`}>
            <td className='muted'>{item.chapter}</td><td>「{item.quote}」</td><td>{item.attribution}</td>
            <td>{item.confidence}%</td>
          </tr>)}</tbody>
        </table>
      </div>
    </div>
    {character.note && <p className='muted' style={{ margin: 0 }}>{character.note}</p>}
  </Modal>;
}

export function Operations({ page, go }: { page: string; go: Go }) {
  const [tasks, setTasks] = useState<Task[]>(() => [...queuedAudioTasks, ...INITIAL_TASKS]);
  const [taskId, setTaskId] = useState(() => rememberedTaskId ?? 'T-2416');
  const [taskTab, setTaskTab] = useState('active');
  const [taskQuery, setTaskQuery] = useState('');
  const [taskKind, setTaskKind] = useState('all');
  const [lastRefresh, setLastRefresh] = useState('1 分钟前');

  const [analysisTab, setAnalysisTab] = useState('all');
  const [analysisQuery, setAnalysisQuery] = useState('');

  const [characterTab, setCharacterTab] = useState('all');
  const [evidence, setEvidence] = useState<Character | null>(null);

  const [audioOpen, setAudioOpen] = useState(false);
  const [audioScope, setAudioScope] = useState<AudioScope>('selected');
  const [audioFirst, setAudioFirst] = useState(3);
  const [audioChapters, setAudioChapters] = useState<number[]>([4]);
  const [audioError, setAudioError] = useState('');
  const [createdTaskId, setCreatedTaskId] = useState('');

  const [storageUsed, setStorageUsed] = useState(172.4);
  const [reclaimedIds, setReclaimedIds] = useState<string[]>([]);
  const [recycleOpen, setRecycleOpen] = useState(false);
  const [recycleIds, setRecycleIds] = useState<string[]>([]);
  const [reclaimNote, setReclaimNote] = useState('');
  const [lowWater, setLowWater] = useState(70);
  const [highWater, setHighWater] = useState(85);
  const [minFree, setMinFree] = useState(12);
  const [protectMinutes, setProtectMinutes] = useState(10);
  const [policyNote, setPolicyNote] = useState('');

  const [audits, setAudits] = useState<AuditEntry[]>(INITIAL_AUDITS);
  const [auditRange, setAuditRange] = useState('7');
  const [auditCategory, setAuditCategory] = useState('all');
  const [auditResult, setAuditResult] = useState('all');
  const [auditQuery, setAuditQuery] = useState('');
  const [auditDetail, setAuditDetail] = useState<AuditEntry | null>(null);

  const auditSeq = useRef(1084);

  const audioFirstCount = Math.min(BOOK.chapters.length, Math.max(1, Math.floor(audioFirst) || 1));
  const audioRunChapters = audioScope === 'all'
    ? BOOK.chapters.map((_, index) => index + 1)
    : audioScope === 'first'
      ? BOOK.chapters.slice(0, audioFirstCount).map((_, index) => index + 1)
      : [...audioChapters].sort((a, b) => a - b);
  const audioScopeLabel = describeAudioScope(audioScope, audioRunChapters);
  const audioSegments = audioRunChapters.length * 44;

  const remainingCandidates = STORAGE_CANDIDATES.filter((candidate) => !reclaimedIds.includes(candidate.id));
  const remainingStorage = remainingCandidates.reduce((total, candidate) => total + candidate.size, 0);
  const recycleTotal = STORAGE_CANDIDATES
    .filter((candidate) => recycleIds.includes(candidate.id))
    .reduce((total, candidate) => total + candidate.size, 0);
  const storagePercent = Math.round((storageUsed / 200) * 1000) / 10;

  const filteredTasks = useMemo(() => {
    const query = taskQuery.trim().toLowerCase();
    return tasks.filter((task) => {
      const tabMatch = taskTab === 'active'
        ? ['running', 'paused', 'failed', 'waiting', 'queued'].includes(task.status)
        : taskTab === 'attention'
          ? task.status === 'failed' || task.status === 'waiting'
          : taskTab === 'running'
            ? task.status === 'running'
            : taskTab === 'done'
              ? task.status === 'done'
              : true;
      const kindMatch = taskKind === 'all' || task.kind === taskKind;
      const queryMatch = !query || `${task.id} ${task.title} ${task.book} ${task.scope}`.toLowerCase().includes(query);
      return tabMatch && kindMatch && queryMatch;
    });
  }, [tasks, taskTab, taskKind, taskQuery]);

  const analysisTasks = useMemo(() => tasks.filter((task) => task.kind === '人物分析'), [tasks]);
  const filteredAnalysis = useMemo(() => {
    const query = analysisQuery.trim().toLowerCase();
    return analysisTasks.filter((task) => {
      const tabMatch = analysisTab === 'all' || task.status === analysisTab;
      const queryMatch = !query || `${task.id} ${task.title} ${task.scope} ${task.model}`.toLowerCase().includes(query);
      return tabMatch && queryMatch;
    });
  }, [analysisTasks, analysisTab, analysisQuery]);

  const filteredAudits = useMemo(() => {
    const query = auditQuery.trim().toLowerCase();
    return audits.filter((entry) => {
      const rangeMatch = entry.dayOffset <= Number(auditRange);
      const categoryMatch = auditCategory === 'all' || entry.category === auditCategory;
      const resultMatch = auditResult === 'all' || entry.result === auditResult;
      const queryMatch = !query || `${entry.actor} ${entry.action} ${entry.object} ${entry.summary}`.toLowerCase().includes(query);
      return rangeMatch && categoryMatch && resultMatch && queryMatch;
    });
  }, [audits, auditRange, auditCategory, auditResult, auditQuery]);

  const shownCharacters = CHARACTERS.filter((character) => characterTab === 'all'
    || (characterTab === 'pending' ? character.status === 'pending' : character.status === 'confirmed'));

  function addAudit(entry: NewAudit) {
    const sequence = (auditSeq.current += 1);
    const { time = '刚刚', dayOffset = 0, requestId = `req-${sequence}`, ...rest } = entry;
    setAudits((current) => [{ id: `AUD-${sequence}`, time, dayOffset, requestId, ...rest }, ...current]);
  }

  function replaceTask(id: string, update: (task: Task) => Task) {
    setTasks((current) => current.map((task) => (task.id === id ? update(task) : task)));
  }

  function taskEvent(text: string): TaskEvent {
    return { time: '刚刚', actor: '管理员', text };
  }

  function openTask(id: string) {
    rememberedTaskId = id;
    setTaskId(id);
    go('task');
  }

  function pauseTask(task: Task) {
    replaceTask(task.id, (current) => ({
      ...current, status: 'paused', updated: '刚刚',
      note: '管理员暂停；已生成的章节与片段保留，恢复后从断点继续。',
      events: [taskEvent('暂停任务'), ...current.events],
    }));
    addAudit({
      actor: '管理员', role: '管理员', action: '暂停后台任务', category: TASK_KIND_CATEGORY[task.kind],
      object: `${task.id} · ${task.title}`, result: '成功', ip: '10.0.0.5',
      summary: `状态 进行中 → 已暂停；保留 ${task.done} / ${task.total} ${task.unit}`, taskId: task.id,
    });
  }

  function resumeTask(task: Task) {
    replaceTask(task.id, (current) => ({
      ...current, status: 'running', updated: '刚刚',
      note: '管理员恢复；从断点继续，已有结果不重复生成。',
      events: [taskEvent('恢复任务'), ...current.events],
    }));
    addAudit({
      actor: '管理员', role: '管理员', action: '恢复后台任务', category: TASK_KIND_CATEGORY[task.kind],
      object: `${task.id} · ${task.title}`, result: '成功', ip: '10.0.0.5',
      summary: `状态 已暂停 → 进行中；从 ${task.done} / ${task.total} ${task.unit} 继续`, taskId: task.id,
    });
  }

  function retryTask(task: Task) {
    const attempt = (task.retryCount ?? 0) + 1;
    replaceTask(task.id, (current) => ({
      ...current, status: 'running', updated: '刚刚', failure: undefined,
      retryCount: attempt, next: '等待主账号冷却结束后从失败片段继续',
      note: `第 ${attempt} 次尝试；已生成片段保留，重试不会重复计费。`,
      events: [taskEvent(`重试失败项（第 ${attempt} 次）`), ...current.events],
    }));
    addAudit({
      actor: '管理员', role: '管理员', action: '重试失败项', category: TASK_KIND_CATEGORY[task.kind],
      object: `${task.id} · ${task.title}`, result: '成功', ip: '10.0.0.5',
      summary: `第 ${attempt} 次尝试；保留已完成 ${task.done} / ${task.total} ${task.unit}`, taskId: task.id,
    });
  }

  function startTask(task: Task) {
    replaceTask(task.id, (current) => ({
      ...current, status: 'running', started: '刚刚', updated: '刚刚',
      note: '管理员提前启动；开始前复查账号额度与读写租约。',
      events: [taskEvent('提前启动任务'), ...current.events],
    }));
    addAudit({
      actor: '管理员', role: '管理员', action: '启动后台任务', category: TASK_KIND_CATEGORY[task.kind],
      object: `${task.id} · ${task.title}`, result: '成功', ip: '10.0.0.5',
      summary: '状态 排队中 → 进行中；范围保持不变', taskId: task.id,
    });
  }

  function toggleAudioChapter(chapter: number) {
    setAudioChapters((current) => current.includes(chapter)
      ? current.filter((value) => value !== chapter)
      : [...current, chapter].sort((a, b) => a - b));
  }

  function openAudioDialog(chapter?: number) {
    setAudioScope('selected');
    setAudioChapters(chapter ? [chapter] : [4]);
    setAudioFirst(3);
    setAudioError('');
    setAudioOpen(true);
  }

  function createAudioJob() {
    if (!audioRunChapters.length) {
      setAudioError('至少选择一章后才能创建任务。');
      return;
    }
    const id = nextPrototypeTaskId();
    const label = describeAudioScope(audioScope, audioRunChapters);
    const total = audioRunChapters.length * 44;
    const task: Task = {
      id, kind: '音频预生成', title: `《${BOOK.title}》预生成`, book: BOOK.title,
      scope: `${BOOK.cast} · ${label}`, status: 'queued', done: 0, total, unit: '段',
      updated: '刚刚', started: '尚未开始', owner: '预生成队列', model: 'Qwen3-TTS · 主账号',
      next: '调度后从所选章节开始', note: '已有可播片段优先复用；开始前复查实时朗读预留额度。',
      steps: audioRunChapters.map((chapter) => ({
        label: `第 ${chapter} 章 ${chapterTitle(chapter)}`, state: 'queued', note: '等待调度 · 复用已有片段',
      })),
      events: [{ time: '刚刚', actor: '管理员', text: `创建任务 · ${label}` }],
      resultPage: 'audio-jobs',
    };
    setTasks((current) => [task, ...current]);
    addAudit({
      actor: '管理员', role: '管理员', action: '创建预生成任务', category: '音频',
      object: `《${BOOK.title}》${label}`, result: '成功', ip: '10.0.0.5',
      summary: `范围 ${label}；预计 ${total} 段；已有可播片段复用`, taskId: id,
    });
    setCreatedTaskId(id);
    setAudioOpen(false);
    setAudioError('');
  }

  function openRecycle() {
    const available = STORAGE_CANDIDATES.filter((candidate) => !reclaimedIds.includes(candidate.id));
    if (!available.length) return;
    setRecycleIds(available.map((candidate) => candidate.id));
    setRecycleOpen(true);
  }

  function toggleRecycle(id: string) {
    setRecycleIds((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id]);
  }

  function confirmRecycle() {
    const chosen = STORAGE_CANDIDATES.filter((candidate) => recycleIds.includes(candidate.id));
    if (!chosen.length) return;
    const freed = Math.round(chosen.reduce((total, candidate) => total + candidate.size, 0) * 10) / 10;
    const nextUsed = Math.max(0, Math.round((storageUsed - freed) * 10) / 10);
    setReclaimedIds((current) => [...new Set([...current, ...chosen.map((candidate) => candidate.id)])]);
    setStorageUsed(nextUsed);
    setReclaimNote(`已回收 ${freed.toFixed(1)} GiB；音频卷降至 ${nextUsed.toFixed(1)} / 200 GiB（${Math.round(nextUsed / 2)}%）。`);
    setRecycleOpen(false);
    if ((nextUsed / 200) * 100 <= lowWater) {
      replaceTask('T-2412', (task) => ({
        ...task, status: 'done', done: 4, total: 4, updated: '刚刚',
        note: '音频卷已降至低水位以下；自动回收任务完成。',
        steps: task.steps.map((step) => ({ ...step, state: 'done', note: '已处理' })),
        events: [taskEvent('音频卷降至低水位，回收完成'), ...task.events],
      }));
    }
    addAudit({
      actor: '管理员', role: '管理员', action: '回收音频对象', category: '音频', object: '音频卷',
      result: '成功', ip: '10.0.0.5', summary: `释放 ${freed.toFixed(1)} GiB；${chosen.length} 组候选；复查 3 个会话与 2 个租约`,
      taskId: 'T-2412',
    });
  }

  function savePolicy() {
    if (lowWater >= highWater) {
      setPolicyNote('低水位必须低于高水位，未保存。');
      return;
    }
    setPolicyNote('已保存；达到高水位时暂停大批量预生成，释放到低水位后恢复。');
    addAudit({
      actor: '管理员', role: '管理员', action: '更新空间策略', category: '音频', object: '音频卷策略',
      result: '成功', ip: '10.0.0.5',
      summary: `低水位 ${lowWater}%；高水位 ${highWater}%；最少保留 ${minFree} GiB；暂停保护 ${protectMinutes} 分钟`,
    });
  }

  function taskMainAction(task: Task) {
    if (task.status === 'running') {
      return <Button onClick={() => pauseTask(task)}><Icon name='pause' size={16} />暂停任务</Button>;
    }
    if (task.status === 'paused') {
      return <Button tone='primary' onClick={() => resumeTask(task)}><Icon name='play' size={16} />继续任务</Button>;
    }
    if (task.status === 'failed') {
      return <Button tone='primary' onClick={() => retryTask(task)}><Icon name='refresh' size={16} />重试失败项</Button>;
    }
    if (task.status === 'queued') {
      return <Button tone='primary' onClick={() => startTask(task)}><Icon name='play' size={16} />立即开始</Button>;
    }
    if (task.status === 'waiting') {
      return <Button disabled><Icon name='clock' size={16} />等待低水位</Button>;
    }
    if (task.status === 'done' && task.resultPage) {
      return <Button tone='primary' onClick={() => go(task.resultPage!)}>查看结果</Button>;
    }
    return null;
  }

  function audioQuickAction(task: Task) {
    if (task.status === 'running') {
      return <Button onClick={(event) => { event.stopPropagation(); pauseTask(task); }}>
        <Icon name='pause' size={14} />暂停
      </Button>;
    }
    if (task.status === 'paused') {
      return <Button onClick={(event) => { event.stopPropagation(); resumeTask(task); }}>
        <Icon name='play' size={14} />继续
      </Button>;
    }
    if (task.status === 'failed') {
      return <Button onClick={(event) => { event.stopPropagation(); retryTask(task); }}>
        <Icon name='refresh' size={14} />重试
      </Button>;
    }
    if (task.status === 'queued') {
      return <Button onClick={(event) => { event.stopPropagation(); startTask(task); }}>
        <Icon name='play' size={14} />开始
      </Button>;
    }
    return <Button onClick={(event) => { event.stopPropagation(); openTask(task.id); }}>
      <Icon name='right' size={14} />详情
    </Button>;
  }

  function tasksView() {
    const runningCount = tasks.filter((task) => task.status === 'running').length;
    const attentionCount = tasks.filter((task) => task.status === 'failed' || task.status === 'waiting').length;
    const pausedCount = tasks.filter((task) => task.status === 'paused').length;
    const doneCount = tasks.filter((task) => task.status === 'done').length;
    return <Page title='任务中心' subtitle='统一查看导入、清理、人物分析与音频预生成，以及回收任务。'
      actions={<>
        <Button onClick={() => go('analysis-jobs')}><Icon name='list' size={16} />分析任务</Button>
        <Button tone='primary' onClick={() => setLastRefresh('刚刚')}><Icon name='refresh' size={16} />刷新队列</Button>
      </>}>
      <div className='summary'>
        <SummaryItem label='进行中' value={String(runningCount)} note='音频与人物分析各 1 项' />
        <SummaryItem label='需处理' value={String(attentionCount)} note='失败与等待空间' />
        <SummaryItem label='已暂停' value={String(pausedCount)} note='保留断点，可继续' />
        <SummaryItem label='已完成' value={String(doneCount)} note={`共 ${doneCount} 项已完成`} />
      </div>
      <Tabs label='任务状态' active={taskTab} onChange={setTaskTab} items={[
        { id: 'active', label: '进行中 · 需处理' },
        { id: 'running', label: '进行中' },
        { id: 'attention', label: '需处理' },
        { id: 'done', label: '已完成' },
        { id: 'all', label: '全部' },
      ]} />
      <Panel>
        <div className='toolbar'>
          <label className='field' style={{ minWidth: 220 }}>
            <span className='muted'>搜索任务</span>
            <input type='search' value={taskQuery} onChange={(event) => setTaskQuery(event.target.value)}
              placeholder='按编号、书名或范围搜索' aria-label='搜索任务' />
          </label>
          <label className='field'>
            <span className='muted'>类型</span>
            <select value={taskKind} onChange={(event) => setTaskKind(event.target.value)} aria-label='任务类型'>
              <option value='all'>全部类型</option>
              <option value='人物分析'>人物分析</option>
              <option value='音频预生成'>音频预生成</option>
              <option value='文本清理'>文本清理</option>
              <option value='存储回收'>存储回收</option>
            </select>
          </label>
          <span className='muted'>更新于 {lastRefresh}</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>任务</th><th>类型</th><th>范围</th><th>状态</th><th>进度</th><th>更新</th><th>操作</th></tr></thead>
            <tbody>{filteredTasks.map((task) => <tr key={task.id} tabIndex={0} style={{ cursor: 'pointer' }}
              aria-label={`查看任务 ${task.id}`} onClick={() => openTask(task.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openTask(task.id);
                }
              }}>
              <td><strong>{task.id}</strong><div className='muted'>{task.title}</div></td>
              <td><Badge>{task.kind}</Badge></td>
              <td>{task.scope}</td>
              <td><TaskStatusBadge status={task.status} />
                <div className='muted' style={{ marginTop: 4 }}>{task.next ?? task.note}</div></td>
              <td>{taskPercent(task)}%<div className='muted'>{task.done} / {task.total} {task.unit}</div></td>
              <td className='muted'>{task.updated}</td>
              <td><Button onClick={(event) => { event.stopPropagation(); openTask(task.id); }}>
                详情<Icon name='right' size={14} />
              </Button></td>
            </tr>)}</tbody>
          </table>
        </div>
        {!filteredTasks.length && <div className='inset'>当前筛选没有任务。切换到「全部」查看历史任务。</div>}
      </Panel>
    </Page>;
  }

  function taskDetailView() {
    const task = tasks.find((item) => item.id === taskId) ?? tasks[0];
    if (!task) return null;
    return <Page title={`任务详情 · ${task.id}`} subtitle={`${task.kind} · 《${task.book}》`}
      actions={<>
        <Button onClick={() => go('tasks')}><Icon name='back' size={16} />返回任务中心</Button>
        {taskMainAction(task)}
      </>}>
      <div className='stack' style={{ gap: 16 }}>
        <Panel>
          <div className='between row' style={{ alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
            <div className='stack' style={{ gap: 8 }}>
              <div className='row' style={{ gap: 6, flexWrap: 'wrap' }}>
                <TaskStatusBadge status={task.status} /><Badge>{task.kind}</Badge>
                {task.retryCount ? <Badge tone='amber'>第 {task.retryCount + 1} 次尝试</Badge> : null}
              </div>
              <strong style={{ fontSize: 22 }}>{task.title}</strong>
              <span className='muted'>{task.scope}</span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <strong style={{ fontSize: 30 }}>{taskPercent(task)}%</strong>
              <div className='muted'>{task.done} / {task.total} {task.unit}</div>
            </div>
          </div>
          <div style={{ marginTop: 14 }}><ProgressBar value={task.done} max={task.total} label='任务进度' /></div>
          <div className='summary' style={{ marginTop: 16 }}>
            <SummaryItem label='对象' value={`《${task.book}》`} />
            <SummaryItem label='模型 / 供应商' value={task.model} />
            <SummaryItem label='开始' value={task.started} />
            <SummaryItem label='执行者' value={task.owner} />
            <SummaryItem label='最近更新' value={task.updated} />
            <SummaryItem label='下一步' value={task.next ?? '无'} />
          </div>
          {task.note && <div className='inset' style={{ marginTop: 14 }}>{task.note}</div>}
        </Panel>
        {task.failure && <Panel title='失败原因' actions={<Badge tone='red'>需处理</Badge>}>
          <div className='inset'>
            <strong>{task.failure.title}</strong>
            <p className='muted' style={{ margin: '6px 0 0' }}>{task.failure.detail}</p>
          </div>
          <div style={{ overflowX: 'auto', marginTop: 12 }}>
            <table className='table'>
              <thead><tr><th>失败项</th><th>原因</th></tr></thead>
              <tbody>{task.failure.items.map((item, index) => <tr key={`${item.label}-${index}`}>
                <td>{item.label}</td><td className='muted'>{item.reason}</td>
              </tr>)}</tbody>
            </table>
          </div>
          <div className='row' style={{ justifyContent: 'flex-end', marginTop: 12 }}>
            <Button tone='primary' onClick={() => retryTask(task)}><Icon name='refresh' size={16} />重试失败项</Button>
          </div>
        </Panel>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 }}>
          <Panel title='批次进度' actions={<span className='muted'>{task.done} / {task.total} {task.unit}</span>}>
            <div style={{ overflowX: 'auto' }}>
              <table className='table'>
                <thead><tr><th>章节 / 批次</th><th>状态</th><th>说明</th></tr></thead>
                <tbody>{task.steps.map((step, index) => <tr key={`${step.label}-${index}`}>
                  <td>{step.label}</td><td><StepBadge state={step.state} /></td><td className='muted'>{step.note}</td>
                </tr>)}</tbody>
              </table>
            </div>
          </Panel>
          <Panel title='事件记录'>
            <div style={{ overflowX: 'auto' }}>
              <table className='table'>
                <thead><tr><th>时间</th><th>操作者</th><th>事件</th></tr></thead>
                <tbody>{task.events.map((event, index) => <tr key={`${event.time}-${index}`}>
                  <td className='muted'>{event.time}</td><td>{event.actor}</td><td>{event.text}</td>
                </tr>)}</tbody>
              </table>
            </div>
          </Panel>
        </div>
      </div>
    </Page>;
  }

  function analysisJobsView() {
    const runningCount = analysisTasks.filter((task) => task.status === 'running').length;
    const pausedCount = analysisTasks.filter((task) => task.status === 'paused').length;
    const doneCount = analysisTasks.filter((task) => task.status === 'done').length;
    return <Page title='分析任务' subtitle='跨书查看人物分析进度、模型与结果版本。'
      actions={<>
        <Button onClick={() => go('tasks')}><Icon name='list' size={16} />任务中心</Button>
        <Button tone='primary' onClick={() => go('characters')}><Icon name='users' size={16} />人物结果</Button>
      </>}>
      <div className='summary'>
        <SummaryItem label='进行中' value={String(runningCount)} note='第 5 章分析中' />
        <SummaryItem label='已暂停' value={String(pausedCount)} note='保留已完成章节' />
        <SummaryItem label='已完成' value={String(doneCount)} note='分析 r1 已发布' />
        <SummaryItem label='当前模型' value='Qwen3-32B' note='本地推理 · 目录可用' />
      </div>
      <Panel>
        <Tabs label='分析任务状态' active={analysisTab} onChange={setAnalysisTab} items={[
          { id: 'all', label: '全部' }, { id: 'running', label: '进行中' },
          { id: 'paused', label: '已暂停' }, { id: 'done', label: '已完成' },
        ]} />
        <div className='toolbar'>
          <label className='field' style={{ minWidth: 240 }}>
            <span className='muted'>搜索</span>
            <input type='search' value={analysisQuery} onChange={(event) => setAnalysisQuery(event.target.value)}
              placeholder='按编号、书名或模型搜索' aria-label='搜索分析任务' />
          </label>
          <span className='muted'>结果归属创建时的正文与分析版本。</span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>任务</th><th>书籍 / 版本</th><th>模型</th><th>进度</th><th>状态</th><th>更新</th><th>操作</th></tr></thead>
            <tbody>{filteredAnalysis.map((task) => <tr key={task.id} tabIndex={0} style={{ cursor: 'pointer' }}
              aria-label={`查看分析任务 ${task.id}`} onClick={() => openTask(task.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openTask(task.id);
                }
              }}>
              <td><strong>{task.id}</strong><div className='muted'>{task.title}</div></td>
              <td>{task.scope}</td>
              <td>{task.model}</td>
              <td>{taskPercent(task)}%<div className='muted'>{task.done} / {task.total} {task.unit}</div></td>
              <td><TaskStatusBadge status={task.status} /></td>
              <td className='muted'>{task.updated}</td>
              <td><Button onClick={(event) => { event.stopPropagation(); go('characters'); }}>
                <Icon name='users' size={14} />人物结果
              </Button></td>
            </tr>)}</tbody>
          </table>
        </div>
        {!filteredAnalysis.length && <div className='inset'>当前筛选没有分析任务。</div>}
      </Panel>
    </Page>;
  }

  function charactersView() {
    const pendingCount = CHARACTERS.filter((character) => character.status === 'pending').length;
    return <Page title='人物结果' subtitle={`《${BOOK.title}》 · 林舟 著 · ${BOOK.text} · ${BOOK.analysis} 草稿`}
      actions={<>
        <Button onClick={() => go('analysis-jobs')}><Icon name='list' size={16} />分析任务</Button>
        <Button tone='primary' onClick={() => go('audio-jobs')}><Icon name='audio' size={16} />查看音频</Button>
      </>}>
      <BookTabs active='characters' go={go} />
      <div className='summary'>
        <SummaryItem label='已识别人物' value={String(CHARACTERS.length)} note='来自已分析的 4 章' />
        <SummaryItem label='待确认' value={String(pendingCount)} note='年龄或对白归属冲突' />
        <SummaryItem label='对白片段' value={`${CHARACTERS.reduce((total, character) => total + character.lines, 0)} 句`} note='低置信度需人工核对' />
        <SummaryItem label='分析覆盖' value='4 / 6 章' note='第 5 章分析中' />
      </div>
      <div className='inset'>本页先列人物，原文证据按需展开。分析 r2 尚未发布，读者仍使用 {BOOK.publishedAnalysis} 与 {BOOK.cast}。</div>
      <Tabs label='人物筛选' active={characterTab} onChange={setCharacterTab} items={[
        { id: 'all', label: `全部 ${CHARACTERS.length}` },
        { id: 'pending', label: `待确认 ${pendingCount}` },
        { id: 'confirmed', label: `已确认 ${CHARACTERS.length - pendingCount}` },
      ]} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14 }}>
        {shownCharacters.map((character) => <CharacterCard key={character.id} character={character}
          onEvidence={(value) => setEvidence(value)} />)}
      </div>
      {!shownCharacters.length && <div className='inset'>当前筛选没有人物。</div>}
      {evidence && <EvidenceModal character={evidence} onClose={() => setEvidence(null)} />}
    </Page>;
  }

  function audioJobsView() {
    const audioTasks = tasks.filter((task) => task.kind === '音频预生成');
    const fullCount = CHAPTER_COVERAGE.filter((chapter) => chapter.state === '完整可播').length;
    return <Page title='音频预生成' subtitle={`《${BOOK.title}》 · ${BOOK.text} / ${BOOK.publishedAnalysis} / ${BOOK.cast}`}
      actions={<Button tone='primary' onClick={() => openAudioDialog()}>
        <Icon name='plus' size={16} />新建预生成
      </Button>}>
      {createdTaskId && <div className='inset between row' style={{ gap: 12, flexWrap: 'wrap' }}>
        <span>已创建预生成任务 <strong>{createdTaskId}</strong>，已加入任务中心。</span>
        <Button onClick={() => openTask(createdTaskId)}>查看任务<Icon name='right' size={14} /></Button>
      </div>}
      <div className='summary'>
        <SummaryItem label='完整可播' value={`${fullCount} / 6 章`} note='获授权读者共享片段' />
        <SummaryItem label='当前版本占用' value='80.3 MiB' note='第 1–4 章已生成的片段' />
        <SummaryItem label='生成中' value='1 项' note='第 4 章 · 24 / 48 段' />
        <SummaryItem label='失败' value='1 项' note='第 5 章等待冷却' />
      </div>
      <Panel title='当前版本覆盖' actions={<Badge tone='amber'>音频卷高于高水位</Badge>}>
        <div className='stack' style={{ gap: 10 }}>
          <div className='between row'><span className='muted'>完整可播 {fullCount} 章 · 已回收 1 章</span><span>{BOOK.text} / {BOOK.publishedAnalysis} / {BOOK.cast}</span></div>
          <ProgressBar value={fullCount} max={BOOK.chapters.length} label='完整可播章节' />
          <div className='row' style={{ gap: 6, flexWrap: 'wrap' }}>
            <Badge tone='green'>完整可播 3</Badge><Badge tone='amber'>生成中 1</Badge>
            <Badge tone='red'>失败 1</Badge><Badge>已回收 1</Badge>
          </div>
          <p className='muted' style={{ margin: 0 }}>预生成使用已发布的 {BOOK.publishedAnalysis}。分析 r2 发布后，新修订会继承已有片段，并只补齐缺失部分。</p>
        </div>
      </Panel>
      <Panel title='预生成任务' actions={<span className='muted'>新建任务会进入统一任务中心</span>}>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>任务</th><th>范围</th><th>状态</th><th>进度</th><th>更新</th><th>操作</th></tr></thead>
            <tbody>{audioTasks.map((task) => <tr key={task.id} tabIndex={0} style={{ cursor: 'pointer' }}
              aria-label={`查看预生成任务 ${task.id}`} onClick={() => openTask(task.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  openTask(task.id);
                }
              }}>
              <td><strong>{task.id}</strong><div className='muted'>{task.title}</div></td>
              <td>{task.scope}</td>
              <td><TaskStatusBadge status={task.status} /></td>
              <td>{taskPercent(task)}%<div className='muted'>{task.done} / {task.total} {task.unit}</div></td>
              <td className='muted'>{task.updated}</td>
              <td>{audioQuickAction(task)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </Panel>
      <Panel title='章节明细' actions={<span className='muted'>当前版本 · {BOOK.cast}</span>}>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>章节</th><th>可播状态</th><th>占用</th><th>说明</th><th>操作</th></tr></thead>
            <tbody>{CHAPTER_COVERAGE.map((chapter, index) => <tr key={chapter.chapter}>
              <td><strong>{chapter.chapter}</strong></td>
              <td><Badge tone={COVERAGE_META[chapter.state]}>{chapter.state}</Badge></td>
              <td>{chapter.size}</td><td className='muted'>{chapter.note}</td>
              <td><Button onClick={() => {
                if (chapter.state === '生成中') openTask('T-2415');
                else if (chapter.state === '失败') openTask('T-2414');
                else openAudioDialog(index + 1);
              }}>{chapter.state === '生成中' ? '查看任务' : chapter.state === '失败' ? '处理失败' : chapter.state === '已回收' ? '按需补齐' : chapter.state === '完整可播' ? '重新生成' : '生成'}
              </Button></td>
            </tr>)}</tbody>
          </table>
        </div>
      </Panel>
      <Modal open={audioOpen} title='新建预生成任务'
        description={`《${BOOK.title}》 · ${BOOK.text} / ${BOOK.publishedAnalysis} / ${BOOK.cast}`}
        onClose={() => setAudioOpen(false)}
        actions={<>
          <Button onClick={() => setAudioOpen(false)}>取消</Button>
          <Button tone='primary' disabled={!audioRunChapters.length} onClick={createAudioJob}>
            创建任务{audioRunChapters.length ? ` · ${audioRunChapters.length} 章` : ''}
          </Button>
        </>}>
        <label className='field'>生成范围
          <select value={audioScope} onChange={(event) => setAudioScope(event.target.value as AudioScope)}>
            <option value='selected'>指定章节</option>
            <option value='first'>前几章</option>
            <option value='all'>全书 {BOOK.chapters.length} 章</option>
          </select>
        </label>
        {audioScope === 'first' && <label className='field'>从第 1 章开始，生成章数
          <input type='number' min={1} max={BOOK.chapters.length} value={audioFirst}
            onChange={(event) => setAudioFirst(Math.min(BOOK.chapters.length, Math.max(1, Number(event.target.value) || 1)))} />
        </label>}
        {audioScope === 'selected' && <div className='field'>
          <div className='between row' style={{ gap: 12, flexWrap: 'wrap' }}>
            <span>选择章节 <span className='muted'>已选 {audioChapters.length} / {BOOK.chapters.length}</span></span>
            <div className='row' style={{ gap: 8 }}>
              <Button onClick={() => setAudioChapters(BOOK.chapters.map((_, index) => index + 1))}>全选</Button>
              <Button onClick={() => setAudioChapters([])}>清空</Button>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
            {BOOK.chapters.map((title, index) => {
              const chapter = index + 1;
              return <label key={title} style={{
                display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px',
                border: '1px solid var(--line, #e4dfd2)', borderRadius: 8,
              }}>
                <input type='checkbox' checked={audioChapters.includes(chapter)} onChange={() => toggleAudioChapter(chapter)} />
                <span>第 {chapter} 章 · {title}</span>
              </label>;
            })}
          </div>
        </div>}
        {audioScope === 'all' && <div className='inset'>将安排全书 {BOOK.chapters.length} 章；已有 3 章完整片段会复用，已回收章节按需补齐。</div>}
        <div className='inset'>
          <strong>{audioScopeLabel} · 约 {audioSegments} 段</strong>
          <p className='muted' style={{ margin: '5px 0 0' }}>单章约 9 分钟；实际受账号额度、并发与实时朗读预留额度限制。确认后进入任务中心排队。</p>
        </div>
        {audioError && <p style={{ color: 'var(--red, #9b2c2c)', margin: 0 }} role='alert'>{audioError}</p>}
      </Modal>
    </Page>;
  }

  function storageView() {
    return <Page title='音频存储' subtitle='按书、章与版本核对占用、保护窗口与回收候选。'
      actions={<Button tone='primary' disabled={!remainingCandidates.length} onClick={openRecycle}>
        <Icon name='disk' size={16} />预览回收
      </Button>}>
      <div className='summary'>
        <div className='stack' style={{ gap: 5 }}>
          <span className='muted'>音频卷已用</span>
          <strong style={{ fontSize: 23 }}>{storageUsed.toFixed(1)} / 200 GiB</strong>
          <ProgressBar value={storageUsed} max={200} label='音频卷占用' />
          <span className='muted'>{storagePercent}% · 高水位 {highWater}%</span>
        </div>
        <SummaryItem label='预计可释放' value={`${remainingStorage.toFixed(1)} GiB`} note='按唯一物理对象估算' />
        <SummaryItem label='活跃听书会话' value='3 个' note='2 位读者 · 3 台设备 · 含短时暂停' />
        <SummaryItem label='保护窗口' value={`${protectMinutes} 分钟`} note='当前章、上一章与待播章' />
      </div>
      {reclaimNote && <div className='inset between row' style={{ gap: 12, flexWrap: 'wrap' }}>
        <span>{reclaimNote}</span>
        <Button onClick={() => go('audit')}>查看操作记录<Icon name='right' size={14} /></Button>
      </div>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16 }}>
        <Panel title='空间阈值'>
          <div className='form-grid'>
            <label className='field'>低水位（%）<input type='number' min={1} max={99} value={lowWater}
              onChange={(event) => setLowWater(Number(event.target.value))} /></label>
            <label className='field'>高水位（%）<input type='number' min={2} max={100} value={highWater}
              onChange={(event) => setHighWater(Number(event.target.value))} /></label>
            <label className='field'>最少保留（GiB）<input type='number' min={0} max={200} value={minFree}
              onChange={(event) => setMinFree(Number(event.target.value))} /></label>
            <label className='field'>短时暂停保护（分钟）<input type='number' min={1} max={60} value={protectMinutes}
              onChange={(event) => setProtectMinutes(Number(event.target.value))} /></label>
          </div>
          <div className='between row' style={{ marginTop: 12 }}>
            <span className='muted'>达到高水位暂停大批量预生成。</span>
            <Button tone='primary' onClick={savePolicy}><Icon name='save' size={15} />保存策略</Button>
          </div>
          {policyNote && <p className='muted' style={{ margin: '8px 0 0' }}>{policyNote}</p>}
        </Panel>
        <Panel title='保护窗口与共享引用'>
          <ul className='muted' style={{ margin: 0, paddingLeft: 20, lineHeight: 1.8 }}>
            <li>按活跃设备会话取当前章、上一章和待播章节的并集；短时暂停继续保护。</li>
            <li>正在传输或生成的音频持有读写租约，候选删除前会再次复查。</li>
            <li>同一对象只统计一次；最后一个引用和租约释放后才删除文件。</li>
          </ul>
        </Panel>
      </div>
      <Panel title='回收候选' actions={<span className='muted'>{remainingCandidates.length} 组可回收</span>}>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>顺序</th><th>书籍 / 版本</th><th>回收范围</th><th>入选依据</th><th>预计释放</th><th>状态</th></tr></thead>
            <tbody>{STORAGE_CANDIDATES.map((candidate) => {
              const reclaimed = reclaimedIds.includes(candidate.id);
              return <tr key={candidate.id} style={reclaimed ? { opacity: 0.55 } : undefined}>
                <td>{candidate.order}</td><td>{candidate.object}</td><td>{candidate.scope}</td>
                <td className='muted'>{candidate.reason}</td><td>{candidate.size.toFixed(1)} GiB</td>
                <td>{reclaimed ? <Badge>已回收</Badge> : <Badge tone='amber'>可回收</Badge>}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        <p className='muted' style={{ marginBottom: 0 }}>先清理临时文件与无引用旧版，再回收冷章；跳章不计为听完。</p>
      </Panel>
      <Panel title='受保护的音频'>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>书籍 / 版本</th><th>范围</th><th>保护原因</th><th>当前占用</th></tr></thead>
            <tbody>{PROTECTED_AUDIO.map((item, index) => <tr key={`${item.scope}-${index}`}>
              <td>{item.object}</td><td>{item.scope}</td><td><Badge tone='amber'>{item.reason}</Badge></td><td>{item.size}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </Panel>
      {recycleOpen && <Modal open title='回收预览'
        description='确认前会复查活跃会话、读写租约与全部清单引用；只删除无人引用的物理对象。'
        onClose={() => setRecycleOpen(false)}
        actions={<>
          <Button onClick={() => setRecycleOpen(false)}>取消</Button>
          <Button tone='danger' disabled={!recycleIds.length} onClick={confirmRecycle}>
            确认回收 · {recycleTotal.toFixed(1)} GiB
          </Button>
        </>}>
        <div className='inset'>
          <strong>预计释放 {recycleTotal.toFixed(1)} GiB</strong>
          <p className='muted' style={{ margin: '5px 0 0' }}>音频卷将从 {storageUsed.toFixed(1)} GiB 降至约 {Math.max(0, storageUsed - recycleTotal).toFixed(1)} GiB。活跃播放窗口与写租约已排除。</p>
        </div>
        <div className='stack' style={{ gap: 8 }}>
          {STORAGE_CANDIDATES.filter((candidate) => !reclaimedIds.includes(candidate.id)).map((candidate) => <label key={candidate.id}
            style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '9px 10px', border: '1px solid var(--line, #e4dfd2)', borderRadius: 8 }}>
            <input type='checkbox' checked={recycleIds.includes(candidate.id)}
              onChange={() => toggleRecycle(candidate.id)} style={{ marginTop: 3 }} />
            <span className='stack' style={{ gap: 2 }}>
              <strong>{candidate.object} · {candidate.scope}</strong>
              <span className='muted'>{candidate.reason} · 预计 {candidate.size.toFixed(1)} GiB</span>
            </span>
          </label>)}
        </div>
        <div className='inset muted'>正在播放的章节、回退窗口、待播章节和传输中的文件不会被回收。回听已回收章节时按需补齐。</div>
      </Modal>}
    </Page>;
  }

  function auditView() {
    const todayCount = audits.filter((entry) => entry.dayOffset === 0).length;
    const blockedCount = audits.filter((entry) => entry.result !== '成功').length;
    const linkedCount = audits.filter((entry) => entry.taskId).length;
    return <Page title='操作记录' subtitle='查询账号、授权、发布、分析、生成与回收记录；只保存元数据。'
      actions={<Button onClick={() => {
        setAuditRange('7'); setAuditCategory('all'); setAuditResult('all'); setAuditQuery('');
      }}><Icon name='refresh' size={16} />重置筛选</Button>}>
      <div className='summary'>
        <SummaryItem label='今日记录' value={String(todayCount)} note='最近一次 15:24' />
        <SummaryItem label='拒绝 / 失败' value={String(blockedCount)} note='需复核授权与失败原因' />
        <SummaryItem label='关联任务' value={String(linkedCount)} note='可直达任务详情' />
        <SummaryItem label='保留范围' value='90 天' note='仅元数据' />
      </div>
      <Panel title='记录' actions={<span className='muted'>{filteredAudits.length} 条</span>}>
        <div className='toolbar'>
          <label className='field'>时间范围
            <select value={auditRange} onChange={(event) => setAuditRange(event.target.value)} aria-label='时间范围'>
              <option value='7'>最近 7 天</option><option value='30'>最近 30 天</option><option value='90'>最近 90 天</option>
            </select>
          </label>
          <label className='field'>类别
            <select value={auditCategory} onChange={(event) => setAuditCategory(event.target.value)} aria-label='操作类别'>
              <option value='all'>全部类别</option>
              {AUDIT_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
            </select>
          </label>
          <label className='field'>结果
            <select value={auditResult} onChange={(event) => setAuditResult(event.target.value)} aria-label='操作结果'>
              <option value='all'>全部结果</option><option value='成功'>成功</option><option value='拒绝'>拒绝</option><option value='失败'>失败</option>
            </select>
          </label>
          <label className='field' style={{ minWidth: 230 }}>搜索
            <input type='search' value={auditQuery} onChange={(event) => setAuditQuery(event.target.value)}
              placeholder='操作者、动作或对象' aria-label='搜索操作记录' />
          </label>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className='table'>
            <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>结果</th><th>来源</th><th>操作</th></tr></thead>
            <tbody>{filteredAudits.map((entry) => <tr key={entry.id} tabIndex={0} style={{ cursor: 'pointer' }}
              aria-label={`查看操作记录 ${entry.id}`} onClick={() => setAuditDetail(entry)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setAuditDetail(entry);
                }
              }}>
              <td className='muted'>{entry.time}</td><td>{entry.actor}<div className='muted'>{entry.role}</div></td>
              <td>{entry.action}</td><td>{entry.object}</td>
              <td><Badge tone={entry.result === '成功' ? 'green' : entry.result === '拒绝' ? 'amber' : 'red'}>{entry.result}</Badge></td>
              <td className='muted'>{entry.ip}</td>
              <td><Button onClick={(event) => { event.stopPropagation(); setAuditDetail(entry); }}>详情</Button></td>
            </tr>)}</tbody>
          </table>
        </div>
        {!filteredAudits.length && <div className='inset'>当前筛选没有记录。扩大时间范围或清空搜索条件。</div>}
      </Panel>
      {auditDetail && <Modal open title={`操作详情 · ${auditDetail.id}`} description={auditDetail.action}
        onClose={() => setAuditDetail(null)}
        actions={<>
          {auditDetail.taskId && <Button tone='primary' onClick={() => {
            const task = auditDetail.taskId;
            setAuditDetail(null);
            if (task) openTask(task);
          }}>查看关联任务</Button>}
          <Button onClick={() => setAuditDetail(null)}>关闭</Button>
        </>}>
        <div className='form-grid'>
          <div className='field'><span className='muted'>时间</span><span>{auditDetail.time}</span></div>
          <div className='field'><span className='muted'>操作者</span><span>{auditDetail.actor} · {auditDetail.role}</span></div>
          <div className='field'><span className='muted'>类别</span><span>{auditDetail.category}</span></div>
          <div className='field'><span className='muted'>结果</span><Badge tone={auditDetail.result === '成功' ? 'green' : auditDetail.result === '拒绝' ? 'amber' : 'red'}>{auditDetail.result}</Badge></div>
          <div className='field'><span className='muted'>对象</span><span>{auditDetail.object}</span></div>
          <div className='field'><span className='muted'>来源 IP</span><span>{auditDetail.ip}</span></div>
          <div className='field'><span className='muted'>请求 ID</span><span>{auditDetail.requestId}</span></div>
          <div className='field'><span className='muted'>关联任务</span><span>{auditDetail.taskId ?? '无'}</span></div>
        </div>
        <div className='inset'>{auditDetail.summary}</div>
        <p className='muted' style={{ margin: 0 }}>审计只保存元数据；不包含正文、密码、令牌或供应商凭据。</p>
      </Modal>}
    </Page>;
  }

  switch (page) {
    case 'tasks': return tasksView();
    case 'task': return taskDetailView();
    case 'analysis-jobs': return analysisJobsView();
    case 'characters': return charactersView();
    case 'audio-jobs': return audioJobsView();
    case 'storage': return storageView();
    case 'audit': return auditView();
    default: return null;
  }
}
