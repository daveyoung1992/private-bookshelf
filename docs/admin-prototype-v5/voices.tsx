import { WindowRows } from "./window-rows";
import { initialAudio, listening, originalVoices, originalRecording, chapterLines } from "./stock";
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  Button as B,
  Input,
  Select,
  Textarea,
  TabGroup,
  TabList,
  Tab,
  TabPanels,
  TabPanel,
} from "@headlessui/react";
import {
  AudioLines,
  ChevronRight,
  LoaderCircle,
  Play,
  Square,
  Search,
  Mic2,
  Users,
  Plus,
} from "lucide-react";
import { useDemo } from "./demo";
import type { Props } from "./types";

const names = ["青川", "小禾", "长风", "松石", "晚晴", "南山", "清露", "云帆"];
const tags = [
  "男声 沉稳 旁白",
  "女声 青年 温柔",
  "男声 青年 明亮",
  "男声 年长 浑厚",
  "女声 青年 明快",
  "男声 年长 沉稳",
  "女声 温柔 旁白",
  "男声 青年 清朗",
];
const inactive = new Set<number>();
const owners = new Map<number, string>();
const roles = Object.keys(originalVoices);
const initial = { ...originalVoices };
const profiles = tags.slice(0, roles.length);
const initialAliases: Record<string, string[]> = {
  林秋: ["阿秋"],
  温远: [
    "小温",
    "温先生",
    "Wen Yuan",
    ...Array.from({ length: 97 }, (_, i) => "青舟" + String(i + 1).padStart(2, "0")),
  ],
  陆叔: ["陆师傅"],
};
function aliasSummary(list: string[] = [], q = "") {
  if (!list.length) return "";
  const hit = q.trim() && list.find((x) => x.toLowerCase().includes(q.trim().toLowerCase()));
  const first = hit || list[0];
  const chars = Array.from(first);
  return (
    (chars.length > 12 ? chars.slice(0, 12).join("") + "…" : first) +
    (list.length > 1 ? " 等 " + list.length + " 个别名" : "")
  );
}
const parseAliases = (s: string) =>
  Array.from(
    new Set(
      s
        .split(/[,，、\n\r]+/u)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  );

// 每组按听感搭配音色与人物，斜线后是书中的称呼。
const samples = [
  [
    "女声 青年 清亮",
    "溪月 初雪 鹿鸣 晓棠 沐晴 念夏 晨星 映荷 桐雨 白露",
    "沈知夏/小夏 叶青宁/叶记者 顾小北 乔安然 苏芮 郁梨 方念 许栀 罗小满 田晓燕 孟澄 池月 陈嘉宜",
  ],
  [
    "男声 青年 爽朗",
    "朝阳 海桐 逐浪 明远 青野 向晨 新雨 星原 远帆 沐风",
    "江海生/阿生 陈望舒/小陈 韩一帆 周行 方子航 白宇 宁川 郭扬 戚航 胡飞 程朗 许舟 齐天乐",
  ],
  [
    "女声 中年 知性",
    "书宁 兰心 文澜 芷兰 秋水 若云 嘉言 清和 青黛 墨香",
    "宋岚/宋医生 许明珠/许主任 孟冬梅 舒静 祝晓华 冯曼 梁佩文 何文静 蒋如意 孔云霞 尹红 周景兰 陆文娟",
  ],
  [
    "男声 中年 低沉",
    "墨川 北辰 暮山 松涛 远钟 苍柏 石桥 山岚 沧海 寒江",
    "顾廷山/顾船长 赵明德/赵局长 韩峥 沈毅 周柏舟 薛诚 张振海 方正平 杨绍安 余江 罗启明 邓承志 马世宏",
  ],
  [
    "女声 少年 活泼",
    "糖豆 芽芽 小桃 叮铃 橙子 豆苗 米粒 小鹿 果果 泡芙",
    "唐小雨/雨点儿 姜苗苗/小苗 贺小鱼 林果儿 高欣怡 张小圆 宋佳佳 王笑笑 李贝贝 刘朵 陈萌 孙晓月 薛双双",
  ],
  [
    "男声 少年 明快",
    "小麦 阿满 乐乐 北斗 星仔 飞鱼 小树 竹马 小石头 阿七",
    "程小虎/虎子 温子墨/小墨 苏小宝 伍星 秦乐天 谢小宇 杜飞扬 白小松 彭多多 姚远 田一鸣 李小冬 季天天",
  ],
  [
    "女声 年长 慈祥",
    "桂香 暖阳 秋桂 柳絮 梅子 素心 冬青 春和 玉琴 余晖",
    "林秀英/林奶奶 沈玉兰/沈婆婆 何桂芬 赵春华 陈素珍 黄月娥 宋金凤 谭秀芝 秦淑华 顾雪梅 刘巧云 金桂枝 李阿婆",
  ],
  [
    "男声 年长 沙哑",
    "老槐 沙洲 磐石 岩松 古道 残阳 老井 霜河 归舟 朔风",
    "徐长海/老徐 彭守义/灯塔看守人 张伯安 沈万年 胡老爹 江望海 罗大爷 施有福 梁国栋 崔荣 范永寿 邵德全 郑福生",
  ],
  [
    "女声 青年 温柔",
    "晚樱 轻舟 春晓 竹音 雨眠 月白 知暖 诗雨 海棠 如歌",
    "季晚舟/阿晚 梁静姝/梁老师 沈安琪 余微 郑云舒 江蔓 谢婉 周小柔 董诗涵 苏棉 蒋遥 林南音 陶知意",
  ],
  [
    "男声 青年 斯文",
    "书白 听竹 砚池 云深 清晏 淮安 子墨 怀瑾 云书 言初",
    "许文博/许律师 贺知行/知行 季修远 林淮安 任书言 唐景和 刘思源 陈子谦 郑允文 段明轩 曾予安 钟亦凡 祝南星",
  ],
  [
    "女声 中年 干练",
    "明珠 霁月 锦秋 晴岚 红枫 夏至 云杉 青萍 碧霄 映雪",
    "贺敏/贺站长 齐曼/齐警官 石慧 崔淑琴 田英 翁娜 邱敏 白丽华 吕文君 向梅 潘洁 方晓莉 刘宁",
  ],
  [
    "男声 中年 浑厚",
    "岳峰 远山 铁杉 大川 高原 浩然 雷鸣 岩海 长河 昆仑",
    "方志强/方队长 秦大勇/秦师傅 刘建军 王海涛 林振东 林敬业 白松 黄进 蒋大山 郭威 乔国强 董成 莫海峰",
  ],
  [
    "女声 青年 冷静",
    "疏影 北雪 清霜 冰蓝 夜雨 若水 白茶 望舒 雪松 寒露",
    "秦霜/秦法医 顾安澜/顾助理 黎清 叶凌 夏乔 魏如冰 戚言 万静 温书瑶 安洁 庄颜 蔺清和 徐之遥",
  ],
  [
    "男声 青年 低沉",
    "夜航 玄青 流云 深蓝 北岸 墨岩 寒星 秋山 霁川 林深",
    "严峻/严探员 魏沉舟/大副 邵阳 徐北辰 翟宁 柳骁 林默 金旭 程野 丁凯 姜城 冯锐 戴云飞",
  ],
  [
    "女声 中年 旁白",
    "锦书 安澜 静秋 清泉 云锦 月华 晚霞 依兰 晴窗 南音",
    "陆静怡/电台主播 余海燕/余馆长 秦芳 蔡晓琴 杜清雅 王素云 周玲 朱瑛 何秀琴 龚雪 王秋月 孙兰 章美华",
  ],
  [
    "男声 年长 旁白",
    "远岫 江潮 钟山 鹤鸣 石泉 松风 北冥 海岳 东篱 山海",
    "周怀远/周教授 叶秉文/叶校长 范学林 钟正清 洪文远 梁守诚 金明哲 卢长青 袁启年 李仲平 汪德安 陈敬之 唐望潮/老船医",
  ],
];
const styles = ["自然", "细腻", "舒缓", "有力", "柔和", "利落", "轻快", "克制", "醇厚", "亲切"];
for (const [profile, voices, characters] of samples) {
  const options = voices.split(" ");
  options.forEach((name, i) => {
    if (i % 3 === 2) owners.set(names.length, "示例语音备用");
    names.push(name);
    tags.push(`${profile} ${styles[i]}`);
  });
  characters.split(" ").forEach((entry, i) => {
    const [person, ...aliases] = entry.split("/");
    roles.push(person);
    initialAliases[person] = aliases;
    profiles.push(`${profile} ${styles[i % options.length]}`);
    // 部分配角共用默认音色，便于预览在用人数和自动匹配后的变化。
    initial[person] = options[i] ?? options[0];
  });
}
const bindings = new Map<number, Record<string, string>>();
export function getVoiceNames(): string[] {
  return [...names];
}
function bookCast(b: number) {
  return bindings.get(b) ?? initial;
}
const mergedInto = new Map<string, string>();
export function speakerName(book: number, name: string) {
  while (mergedInto.has(book + "/" + name)) name = mergedInto.get(book + "/" + name)!;
  return name;
}
export function getCast(book: number, chapter: number, reanalyzed: boolean) {
  const cast = bookCast(book);
  const names = chapterLines(book, chapter, reanalyzed).map(([speaker]) => speakerName(book, speaker));
  return Object.fromEntries(names.filter((name) => name in cast).map((name) => [name, cast[name]]));
}

type Group = { name: string; order: number[]; manual?: boolean; tags?: string };
const defaults: Group[] = [
  { name: "沉稳叙述", order: [0, 5, 6] },
  { name: "青年女声", order: [1, 4, 6] },
  { name: "青年男声", order: [2, 7] },
  { name: "长者", order: [3, 5] },
];
const split = (s: string) => [...new Set(s.split(/[、，,\s]+/).filter(Boolean))];
const roleIds = roles.map((_, i) => i);
function matchCast(cast: Record<string, string>, profile: string[], labels: string[], groups: Group[]) {
  const next: Record<string, string> = {};
  const used = new Set<number>();
  const available = labels
    .map((label, i) => ({ i, tags: new Set(split(label)) }))
    .filter(({ i }) => !inactive.has(i));
  for (const id of roleIds) {
    const person = roles[id];
    if (!(person in cast)) continue;
    const traits = split(profile[id]);
    const gender = traits.find((t) => t === "男声" || t === "女声");
    const age = traits.find((t) => ["少年", "青年", "中年", "年长"].includes(t));
    const ranked = available
      .filter(({ tags }) => (!gender || tags.has(gender)) && (!age || tags.has(age)))
      .map(({ i, tags }) => ({ i, score: traits.filter((t) => tags.has(t)).length }))
      .sort((a, b) => b.score - a.score);
    const first = ranked[0]?.i;
    const fallback = groups.find((g) => !g.manual && g.order[0] === first)?.order ?? [];
    const choice =
      fallback.find((i) => !inactive.has(i) && !used.has(i)) ??
      ranked.find(({ i }) => !used.has(i))?.i ??
      first;
    next[person] = choice === undefined ? cast[person] : names[choice];
    if (choice !== undefined) used.add(choice);
  }
  return next;
}
const previewDuration = 4000;
const sampleText = "海上的雾散了，远处亮起一盏灯。";
type Preview = { id: string; phase: "loading" | "playing" };

function usePreview() {
  const [active, setActive] = useState<Preview | null>(null);
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    if (!active) return;
    const loading = active.phase === "loading";
    const timer = window.setTimeout(
      () => {
        setActive((current) => {
          if (current !== active) return current;
          return loading ? { id: active.id, phase: "playing" } : null;
        });
      },
      loading ? 350 : previewDuration,
    );
    // The prototype disables CSS animations entirely in reduced-motion mode.
    const step =
      !loading && window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? window.setInterval(() => setProgress((p) => Math.min(1, p + 1000 / previewDuration)), 1000)
        : undefined;
    const stop = () => setActive(null);
    const onVisibility = () => {
      if (document.hidden) stop();
    };
    // Opening the picker keeps the role page mounted behind the panel.
    const exits = ["pbs-go", "popstate", "pagehide"];
    exits.forEach((event) => window.addEventListener(event, stop));
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(step);
      exits.forEach((event) => window.removeEventListener(event, stop));
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active]);

  const preview = (name: string, id = name) => {
    const phase = active?.id === id ? active.phase : undefined;
    const loading = phase === "loading";
    const Icon = loading ? LoaderCircle : phase ? Square : Play;
    return (
      <B
        className="text vpreview"
        data-phase={phase}
        aria-label={(loading ? "加载中，取消试听" : phase ? "停止" : "试听") + name}
        aria-description={`模拟试听 · ${sampleText}`}
        title={`${name} · 模拟试听 · ${sampleText}`}
        onClick={() => {
          setProgress(0);
          setActive(phase ? null : { id, phase: "loading" });
        }}
      >
        <Icon aria-hidden="true" />
        {loading ? "加载" : phase ? "停止" : "试听"}
      </B>
    );
  };
  const previewStyle = {
    "--v-preview-duration": `${previewDuration}ms`,
    "--v-progress": Math.max(0.02, progress),
  } as CSSProperties;
  return { preview, previewStyle, stop: () => setActive(null) };
}

export function ChapterVoices({
  book,
  lines,
  go,
  recorded,
}: {
  book: number;
  lines: string[][];
  go: Props["go"];
  recorded?: Record<string, string>;
}) {
  const { preview, previewStyle } = usePreview();
  const [groups] = useDemo("voices.groups", defaults);
  const cast = bookCast(book);
  const speakers = [...new Set(lines.map(([speaker]) => speaker))].filter(
    (name) => name !== "旁白" && name in cast,
  );
  if (!speakers.length) return <p>本章没有已识别的说话人。</p>;
  return (
    <section className="vcast chapter-voices" style={previewStyle} aria-label="本章人物">
      <h3>
        本章人物 <small>{speakers.length} 人</small>
      </h3>
      <div className="vlist">
        {speakers.map((person) => {
          const voice = cast[person],
            group = groups.find((g) => g.name === voice);
          const sample = group ? names[group.order[0]] : voice;
          const old = recorded?.[person];
          return (
            <div className="spread chapter-person" key={person}>
              <B
                className="person-entry"
                aria-label={person + "的人物详情"}
                onClick={() => go(`cast/${book}/role/${roles.indexOf(person)}`)}
              >
                <strong>
                  {person}
                  <ChevronRight size={15} />
                </strong>
                <small>
                  {group ? "音色组 · " : ""}
                  {voice}
                </small>
                {old && old !== voice && <small className="old-voice">录音仍用{old}</small>}
              </B>
              {preview(sample, person)}
              <B
                className="text"
                aria-label={"更换" + person + "的音色"}
                onClick={() => go("cast/" + book + "/pick/" + roles.indexOf(person))}
              >
                换声
              </B>
            </div>
          );
        })}
      </div>
    </section>
  );
}
export function Section({ route, go, books, enqueue, notify, tasks, recordings, casts }: Props) {
  const [root, id, view, key] = route,
    local = root === "cast",
    b = local ? Number(id) : 0,
    base = `cast/${b}`;
  const [profile, setProfile] = useDemo(base + ".traits", profiles);
  const [labels, setLabels] = useDemo("voices.tags", tags);
  const [groups, setGroups] = useDemo("voices.groups", defaults);
  const [aliases, setAliases] = useDemo(base + ".aliases", initialAliases);
  const cast = bookCast(b),
    people = roles.filter((r) => r in cast),
    role = roles[+key],
    voice = cast[role],
    detail = `${base}/role/${key}`;
  const origin: string | undefined = history.state?.chapterOrigin;
  const chapterNumber = origin ? Number(origin.split("/")[2]) : undefined;
  const [pending, selectVoice] = useState("");
  const [later, defer] = useState(false);
  const chosen = pending || voice;
  // 先匹配全书再筛选预览，搜索不会改变替补顺序或最终保存的人物范围。
  const suggested = useMemo(
    () => (view === "auto" ? matchCast(cast, profile, labels, groups) : null),
    [view, cast, profile, labels, groups],
  );
  const group = groups[+view],
    order = group?.order ?? [];
  const [text, edit] = useState(local ? "" : id === "tags" ? labels[+view] : (group?.name ?? ""));
  const [draftAliases, changeAliases] = useState(aliases[role] ?? []);
  const [aliasSearch, searchAliases] = useState("");
  const [mergeQuery, filterMerge] = useState("");
  const [sameVoiceConfirmed, confirmSame] = useState(false);
  const [members, setMembers] = useState(order);
  const [manual, routeMode] = useState(group?.manual ?? false);
  const [groupTags, groupLabel] = useState(group?.tags ?? "");
  const [traits, trait] = useState(profile[+key] ?? "");
  const [confirmDelete, ask] = useState(false);
  const path = route.join("/");
  const [query, search] = useDemo(path + ".query", "");
  const [filter, filterByGroup] = useDemo(path + ".filter", "");
  const [libraryGroups, showLibraryGroups] = useDemo("voices.libraryGroups", false);
  const [groupView, showGroups] = useDemo(path + ".groupView", view === "pickgroup");
  const [newName, nameVoice] = useState("");
  const [features, feature] = useState("青年");
  const [source, owner] = useState(owners.get(+view) ?? "示例语音套餐");
  const [enabled, enable] = useState(!inactive.has(+view));
  const [target, choose] = useState("");
  const { preview, previewStyle, stop } = usePreview();
  const switchPicker = (next: boolean) => {
    if (groupView === next) return;
    stop();
    showGroups(next);
  };
  const total = books[b]?.total ?? 0;
  const [allExisting, chooseAll] = useState(false);
  const save = (url: string, msg: string) => {
    go(url);
    notify(msg);
  };
  const bind = (next: Record<string, string>, url: string) => {
    bindings.set(b, next);
    save(url, "配音已更新，已有录音保持不变");
  };
  const page = (title: string, body: ReactNode, action?: ReactNode) => (
    <section className="vcast" style={previewStyle}>
      <header>
        <div>
          {local && <small>{books[b]?.name}</small>}
          <h1>{title}</h1>
        </div>
        {action}
      </header>
      {body}
    </section>
  );
  const link = (name: string, sub: string, url: string, icon?: ReactNode) => (
    <B className="row" key={url} onClick={() => go(url)}>
      {icon}
      <span>
        <strong>{name}</strong>
        <small>{sub}</small>
      </span>
      <ChevronRight />
    </B>
  );
  const field = (label: string) => (
    <label>
      {label}
      <Input value={text} onChange={(e) => edit(e.target.value)} />
    </label>
  );
  const terms = split(query.toLowerCase());
  const matches = (...values: string[]) => {
    const haystack = values.join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  };
  const searchBox = (label: string, count: number) => (
    <label className="search">
      <Search />
      <Input
        type="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(e) => {
          stop();
          search(e.target.value);
        }}
      />
      <small aria-live="polite">{count} 项</small>
    </label>
  );
  const selectedGroup = local ? groups.find((g) => g.name === filter) : undefined;
  const listId = (name: string) => `${name}/${path}/${JSON.stringify([terms, selectedGroup?.name])}`;
  const byVoice = new Map<string, string[]>();
  if (local && (view === "pick" || view === "pickgroup")) {
    for (const person of people) {
      const name = cast[person];
      if (!byVoice.has(name)) byVoice.set(name, []);
      byVoice.get(name)!.push(person);
    }
  }
  const usage = (name: string) => {
    const used = byVoice.get(name);
    if (!used) return null;
    return (
      <small title={used.join("、")}>
        {used.length === 1 ? used[0] : `${used[0]}等 ${used.length} 人`}在用
      </small>
    );
  };
  const editingGroup = !local && id === "group";
  const pool = selectedGroup?.order ?? names.map((_, i) => i);
  const list = pool.filter(
    (i) =>
      (!local || !inactive.has(i)) &&
      (!editingGroup || !members.includes(i)) &&
      matches(names[i], labels[i], owners.get(i) ?? "示例语音套餐", ...(byVoice.get(names[i]) ?? [])),
  );
  const catalog = (
    <>
      {searchBox("搜索音色或标签", list.length)}
      {local && (
        <Select
          className="vfilter"
          aria-label="按组筛选"
          value={selectedGroup?.name ?? ""}
          onChange={(e) => {
            stop();
            filterByGroup(e.target.value);
          }}
        >
          <option value="">全部音色</option>
          {groups.map((g) => (
            <option key={g.name} value={g.name}>
              {g.name} · 按替补顺序
            </option>
          ))}
        </Select>
      )}
      <div className="box vlist">
        <WindowRows
          items={list}
          id={listId(local ? "换声" : editingGroup ? "添加成员" : "音色库")}
          height={88}
          render={(i) => {
            const name = names[i];
            const description = (inactive.has(i) ? "已停用 · " : "") + labels[i];
            return (
              <div className="spread vrow">
                {local || editingGroup ? (
                  <div>
                    <strong title={name}>{name}</strong>
                    <small title={description}>{description}</small>
                    {usage(name)}
                  </div>
                ) : (
                  link(name, description, `voices/tags/${i}`, <AudioLines />)
                )}
                {preview(name)}
                {local && (
                  <B
                    className="text"
                    disabled={voice === name}
                    onClick={() => {
                      stop();
                      selectVoice(name);
                    }}
                  >
                    {voice === name ? "当前" : "选用"}
                  </B>
                )}
                {editingGroup && (
                  <B className="text" onClick={() => setMembers([...members, i])}>
                    加入
                  </B>
                )}
              </div>
            );
          }}
        />
        {!list.length && (
          <B
            onClick={() => {
              stop();
              search("");
              filterByGroup("");
            }}
          >
            没有匹配音色，清空筛选
          </B>
        )}
      </div>
    </>
  );
  if (!local) {
    if (id === "new" || id === "edit") {
      const idx = id === "new" ? names.length : +view;
      const used = books.filter(
        (book, j) => !book.deleted && Object.values(bookCast(j)).includes(names[idx]),
      );
      return page(
        id === "new" ? "添加音色" : "音色设置",
        <div className="box pad pair">
          {id === "new" ? (
            <label>
              显示名称
              <Input value={newName} onChange={(e) => nameVoice(e.target.value)} />
            </label>
          ) : (
            <strong>{names[idx]}</strong>
          )}
          <label>
            来自合成账号
            <Select value={source} onChange={(e) => owner(e.target.value)}>
              <option>示例语音套餐</option>
              <option>示例语音备用</option>
            </Select>
          </label>
          {id === "new" && (
            <label>
              初始标签
              <Input value={features} onChange={(e) => feature(e.target.value)} />
            </label>
          )}
          <label className="check">
            <input type="checkbox" checked={enabled} onChange={(e) => enable(e.target.checked)} /> 参与选声
          </label>
          {!enabled && <p>停用后不再自动选用。当前 {used.length} 本书使用此声音，已有录音不变。</p>}
          <B
            className="primary"
            disabled={id === "new" && (!newName.trim() || names.includes(newName.trim()))}
            onClick={() => {
              if (id === "new") {
                names.push(newName.trim());
                setLabels([...labels, features.trim()]);
                tags.push("");
              }
              owners.set(idx, source);
              if (enabled) inactive.delete(idx);
              else inactive.add(idx);
              save("voices", "已保存音色");
            }}
          >
            保存音色
          </B>
        </div>,
      );
    }
    if (id === "tags")
      return page(
        names[+view],
        <>
          <div className="box pad pair">
            {link("音色设置", owners.get(+view) ?? "示例语音套餐", "voices/edit/" + view)}
            {field("音色标签")}
            <small>点选已有标签；输入新名称时用空格分隔。</small>
            <div className="chips">
              {Array.from(new Set(labels.flatMap(split))).map((x) => (
                <B
                  key={x}
                  aria-pressed={split(text).includes(x)}
                  onClick={() =>
                    edit(
                      (split(text).includes(x)
                        ? split(text).filter((k) => k !== x)
                        : [...split(text), x]
                      ).join(" "),
                    )
                  }
                >
                  {x}
                </B>
              ))}
            </div>
            <small>官方提供 · {tags[+view]}</small>
            <B onClick={() => edit(tags[+view])}>恢复官方标签</B>
            <p>用于全局搜索与自动匹配。</p>
            <B
              className="primary"
              disabled={!split(text).length}
              onClick={() => {
                setLabels(labels.map((l, i) => (i === +view ? split(text).join(" ") : l)));
                save("voices", "标签已保存");
              }}
            >
              保存标签
            </B>
          </div>
          <h2>所属音色组</h2>
          {groups.map(
            (g, i) =>
              g.order.includes(+view) &&
              link(g.name, g.order.map((j) => names[j]).join(" → "), `voices/group/${i}`),
          )}
          <B className="text" onClick={() => go("voices/groups")}>
            管理音色组
          </B>
        </>,
        preview(names[+view]),
      );
    if (id === "group") {
      const name = text.trim(),
        invalid = !name || groups.some((g) => g !== group && g.name === name);
      return page(
        group ? "编辑音色组" : "新建音色组",
        <>
          <div className="box pad pair">
            {field("组名")}
            <label>
              使用方式
              <Select value={manual ? "固定" : "自动"} onChange={(e) => routeMode(e.target.value === "固定")}>
                <option value="自动">按顺序自动替补</option>
                <option value="固定">固定使用首位成员</option>
              </Select>
            </label>
            <label>
              组标签
              <Input
                value={groupTags}
                placeholder="输入标签，用空格分隔"
                onChange={(e) => groupLabel(e.target.value)}
              />
            </label>
            <small>
              成员共有特征 ·{" "}
              {Array.from(new Set(members.flatMap((i) => split(labels[i]))))
                .filter((tag) => members.every((i) => split(labels[i]).includes(tag)))
                .join("、") || "暂无"}
            </small>
            <small>首选被占用时，自动匹配按顺序尝试替补。</small>
            {members.map((i, k) => (
              <div className="spread" key={i}>
                <strong>
                  {k ? `替补 ${k}` : "首选"} · {names[i]}
                </strong>
                <B disabled={!k} onClick={() => setMembers([i, ...members.filter((j) => j !== i)])}>
                  置顶
                </B>
                <B className="danger" onClick={() => setMembers(members.filter((j) => j !== i))}>
                  移除
                </B>
              </div>
            ))}
            {invalid && name && <small className="danger">组名重复</small>}
            <B
              className="primary"
              disabled={invalid || members.length < 2}
              onClick={() => {
                const next = [...groups];
                next[group ? +view : groups.length] = { name, order: members, manual, tags: groupTags };
                if (group && name !== group.name)
                  for (const bound of bindings.values())
                    for (const r in bound) if (bound[r] === group.name) bound[r] = name;
                setGroups(next);
                save("voices/groups", "音色组已保存");
              }}
            >
              {members.length < 2 ? "至少选择两个音色" : "保存音色组"}
            </B>
          </div>
          {group && (
            <B
              className="danger"
              onClick={() => {
                if ([...bindings.values()].some((c) => Object.values(c).includes(group.name)))
                  return notify("这个组正在使用，请先更换人物配音");
                if (!confirmDelete) return ask(true);
                setGroups(groups.filter((g) => g !== group));
                save("voices/groups", "组已解散，原配音保留");
              }}
            >
              {confirmDelete ? "确认解散，保留成员音色" : "解散此组"}
            </B>
          )}
          <h2>添加成员</h2>
          {catalog}
        </>,
      );
    }
    const groupsOpen = id === "groups" || libraryGroups;
    return page(
      "音色库",
      <>
        <div className="tabs">
          {["音色", "音色组"].map((n, i) => (
            <B
              key={n}
              aria-pressed={groupsOpen === !!i}
              onClick={() => {
                if (groupsOpen === !!i) return;
                stop();
                showLibraryGroups(!!i);
                go(i ? "voices/groups" : "voices");
              }}
            >
              {n}
            </B>
          ))}
        </div>
        <B className="primary" onClick={() => go(groupsOpen ? "voices/group/new" : "voices/new")}>
          <Plus />
          {groupsOpen ? "新建音色组" : "添加音色"}
        </B>
        {groupsOpen ? (
          <div className="box vlist">
            <WindowRows
              items={groups}
              id={`音色组/${path}`}
              height={88}
              render={(g, i) => (
                <div className="spread vrow">
                  {link(g.name, g.order.map((k) => names[k]).join(" → "), `voices/group/${i}`, <Users />)}
                </div>
              )}
            />
          </div>
        ) : (
          catalog
        )}
      </>,
      <B className="text" onClick={() => go("settings/tts")}>
        <Mic2 />
        合成供应商
      </B>,
    );
  }
  if (!total || books[b].deleted) return page("书籍不可用", <B onClick={() => go("0")}>返回书库</B>);
  if (!view || suggested) {
    const title = suggested ? "自动匹配" : "人物与配音";
    const visible = roleIds.filter((i) => {
      const r = roles[i];
      return r in cast && matches(r, aliases[r]?.join(" ") ?? "", profile[i], cast[r], suggested?.[r] ?? "");
    });
    return page(
      title,
      <>
        {suggested && <p>按角色标签匹配，优先使用未占用的声音。首选冲突时先查同组替补。</p>}
        {searchBox("搜索人物、别名、音色或标签", visible.length)}
        <div className="box vlist">
          <WindowRows
            items={visible}
            id={listId(title)}
            height={88}
            render={(i) => {
              const r = roles[i];
              if (suggested) {
                const change = `${cast[r]} → ${suggested[r]}`;
                return (
                  <div className="spread vrow">
                    <div>
                      <strong>{r}</strong>
                      <small title={profile[i]}>{profile[i]}</small>
                    </div>
                    <span className="vmatch" title={change}>
                      {change}
                    </span>
                  </div>
                );
              }
              const alias = aliasSummary(aliases[r], query);
              return (
                <div className="spread vrow">
                  {link(
                    `${r} · ${cast[r]}`,
                    i === 0 ? "全书叙述" : [alias, profile[i]].filter(Boolean).join(" · ") || "无别名",
                    `${base}/role/${i}`,
                    <Mic2 />,
                  )}
                  <B className="text" onClick={() => go(`${base}/pick/${i}`)}>
                    换声
                  </B>
                </div>
              );
            }}
          />
          {!visible.length && <B onClick={() => search("")}>没有匹配人物，清空筛选</B>}
        </div>
        {suggested ? (
          <>
            <B className="primary" onClick={() => bind(suggested, base)}>
              确认全书配音
            </B>
            <B onClick={() => go("voices/groups")}>查看替补顺序</B>
          </>
        ) : (
          <small>配音适用于全书。点开角色可单独重录。</small>
        )}
      </>,
      !suggested && (
        <B className="primary" onClick={() => go(base + "/auto")}>
          自动匹配
        </B>
      ),
    );
  }
  if (!voice) return page("人物已合并", <B onClick={() => go(base)}>查看人物与配音</B>);
  if (view === "traits")
    return page(
      role + "的人物标签",
      <>
        <div className="box pad pair">
          <label>
            人物标签
            <Input value={traits} onChange={(e) => trait(e.target.value)} />
          </label>
          <small>点击已有标签添加或移除，输入新词用空格分隔。</small>
          <div className="chips">
            {Array.from(new Set(labels.flatMap(split))).map((x) => (
              <B
                key={x}
                aria-pressed={split(traits).includes(x)}
                onClick={() =>
                  trait(
                    (split(traits).includes(x)
                      ? split(traits).filter((k) => k !== x)
                      : [...split(traits), x]
                    ).join(" "),
                  )
                }
              >
                {x}
              </B>
            ))}
          </div>
        </div>
        <B
          className="primary"
          onClick={() => {
            setProfile(profile.map((t, i) => (i === +key ? split(traits).join(" ") : t)));
            save(detail, "已保存，重新匹配时使用");
          }}
        >
          保存人物标签
        </B>
      </>,
    );
  if (!pending && (view === "pick" || view === "pickgroup"))
    return page(
      role + "换声",
      <>
        <small>选好音色后，可决定是否更新本书中{role}的已有录音。</small>
        <div className="tabs">
          <B aria-pressed={!groupView} onClick={() => switchPicker(false)}>
            单个音色
          </B>
          <B aria-pressed={groupView} onClick={() => switchPicker(true)}>
            绑定音色组
          </B>
        </div>
        {groupView ? (
          <div className="box vlist">
            <WindowRows
              items={groups}
              id={`绑定音色组/${path}`}
              height={120}
              render={(g) => (
                <div className="spread vrow vgroup">
                  <div>
                    <strong>{g.name}</strong>
                    <small>
                      {g.manual ? "固定首选" : "自动替补"} · {g.order.map((i) => names[i]).join(" → ")}
                    </small>
                    {usage(g.name)}
                  </div>
                  {preview(names[g.order[0]], g.name)}
                  <B
                    className="primary"
                    disabled={g.name === voice}
                    onClick={() => {
                      stop();
                      selectVoice(g.name);
                    }}
                  >
                    {g.name === voice ? "已绑定" : "选用此组"}
                  </B>
                </div>
              )}
            />
            {!groups.length && <B onClick={() => go("voices/group/new")}>新建音色组</B>}
          </div>
        ) : (
          catalog
        )}
      </>,
    );
  const existing =
    pending || view === "record" || view === "role"
      ? Array.from({ length: total }, (_, i) => i + 1).filter((i) => {
          const k = b + "/" + i;
          return (
            (recordings[k] ?? (initialAudio(b, i) ? "可播放" : "")) === "可播放" &&
            role in (casts[k] ?? originalRecording(b, i))
          );
        })
      : [];
  const previousVoice = (i: number) => (casts[b + "/" + i] ?? originalRecording(b, i))[role];
  const changed = existing.filter((i) => previousVoice(i) !== chosen);
  const active = tasks.find((t) => t.b === b && t.role === role && ["进行中", "已暂停"].includes(t.status));
  const recordName = changed.length ? "换声后更新录音" : "用相同音色重录";
  if (view === "record" || pending) {
    const now = chapterNumber ?? listening(b);
    const current = now && existing.includes(now) ? [now] : [];
    const skip = !!pending && (later || (!allExisting && (!current.length || !!active)));
    const targets = skip ? [] : allExisting ? existing : current;
    const different = targets.filter((i) => previousVoice(i) !== chosen);
    const unchanged = targets.length - different.length;
    const done = () => {
      if (origin) return go(origin);
      if (history.state?.prev === base || history.state?.prev === detail) return go(history.state.prev);
      go(detail);
    };
    return page(
      pending
        ? role + "换声"
        : role + " · " + (unchanged && !different.length ? "用相同音色重录" : recordName),
      <>
        <div className="selection">
          <strong>{pending ? voice + " → " + pending : "当前配音 · " + voice}</strong>
          {pending && (
            <span>
              保存后，本书中{role}的新录音都使用「{chosen}」。
            </span>
          )}
          <span>
            {!targets.length
              ? pending
                ? "保留已有录音，不消耗重录额度。"
                : "后续新录音自动使用当前配音。"
              : different.length
                ? targets.length === 1
                  ? "原录音使用「" + previousVoice(targets[0]) + "」，更新后使用「" + chosen + "」。"
                  : different.length +
                    " 章将换声" +
                    (unchanged ? "，另有 " + unchanged + " 章会用相同音色重录。" : "。")
                : "所选录音已使用当前音色，无需更新。"}
          </span>
        </div>
        <div role="group" aria-label="重录范围" className="role-scope">
          {pending && (
            <B
              aria-pressed={skip}
              onClick={() => {
                defer(true);
                chooseAll(false);
                confirmSame(false);
              }}
            >
              <strong>只用于今后生成的录音</strong>
              <small>不重录已有音频</small>
            </B>
          )}
          <B
            aria-pressed={!skip && !allExisting && !!current.length}
            disabled={!current.length || !!active}
            onClick={() => {
              defer(false);
              chooseAll(false);
              confirmSame(false);
            }}
          >
            <strong>{chapterNumber ? "仅重录本章" : "仅当前收听章节"}</strong>
            <small>
              {!now ? "目前没有正在收听的章节" : current.length ? "共 1 章" : "当前章暂无该角色录音"}
            </small>
          </B>
          <B
            aria-pressed={!skip && allExisting}
            disabled={!existing.length || !!active}
            onClick={() => {
              defer(false);
              chooseAll(true);
              confirmSame(false);
            }}
          >
            <strong>该角色的全部已有录音</strong>
            <small>{existing.length ? "共 " + existing.length + " 章" : "暂无该角色的录音"}</small>
          </B>
        </div>
        {active && pending ? (
          <small>该角色正在重录，暂时只能保存后续配音。</small>
        ) : (
          !skip && <small>只重录{role}，不补录空缺章节，不改变其他声音。可能消耗合成额度。</small>
        )}
        {!!unchanged && !active && (
          <label className="check same-confirm">
            <input
              type="checkbox"
              checked={sameVoiceConfirmed}
              onChange={(e) => confirmSame(e.target.checked)}
            />
            我仍要用相同音色重新录制{unchanged > 1 ? " " + unchanged + " 章" : ""}
          </label>
        )}
        <B
          className="primary"
          disabled={!skip && !active && (!targets.length || (!!unchanged && !sameVoiceConfirmed))}
          onClick={() => {
            if (active && !pending) return go("tasks/detail/" + active.id);
            if (!skip && (!targets.length || active)) return;
            if (pending) bindings.set(b, { ...cast, [role]: pending });
            if (skip) {
              notify("已保存配音，已有录音不变");
              done();
              return;
            }
            enqueue({
              name: (different.length ? "换声重录" : "同音色重录") + role + " · " + chosen,
              b,
              start: targets[0],
              end: targets[targets.length - 1],
              targets,
              selectedVoice: chosen,
              audio: true,
              role,
            });
            if (pending || origin) done();
            else go("tasks");
          }}
        >
          {skip
            ? "保存配音，不重录"
            : active
              ? "查看已有重录任务"
              : targets.length
                ? (different.length ? "确认换声重录 " : "确认同音色重录 ") + targets.length + " 章"
                : existing.length
                  ? "请选择重录范围"
                  : "暂无可重录的音频"}
        </B>
        {pending && (
          <B
            className="text"
            onClick={() => {
              selectVoice("");
              defer(false);
              chooseAll(false);
              confirmSame(false);
            }}
          >
            重新选声
          </B>
        )}
      </>,
    );
  }
  if (view === "aliases" && +key) {
    const others = people.filter((p) => p !== role && p !== "旁白"),
      values = [...new Set([...draftAliases, ...parseAliases(text)])],
      conflict = values.find((a) => roles.includes(a) || others.some((p) => aliases[p]?.includes(a)));
    const shown = values.filter((a) => a.toLowerCase().includes(aliasSearch.trim().toLowerCase()));
    const dirty = values.join(",") !== (aliases[role] ?? []).join(",");
    const choices = others.filter((r) =>
      [r, ...(aliases[r] ?? [])].some((v) => v.toLowerCase().includes(mergeQuery.trim().toLowerCase())),
    );
    return page(
      role,
      <TabGroup defaultIndex={route[4] === "merge" ? 1 : 0}>
        <TabList className="tabs alias-tabs">
          <Tab>别名</Tab>
          <Tab>角色合并</Tab>
        </TabList>
        <TabPanels>
          <TabPanel className="box pad pair">
            <label>
              添加或修改别名
              <Textarea
                rows={2}
                value={text}
                onChange={(e) => edit(e.target.value)}
                placeholder="小温, Wen Yuan, Mr. Wen"
              />
            </label>
            <small>点别名可修改。批量输入用半角逗号 (,) 或换行分隔。</small>
            <div className="spread">
              <strong>别名 · {values.length}</strong>
              {dirty && <small>未保存</small>}
            </div>
            {(values.length > 6 || aliasSearch) && (
              <label className="search">
                <Search />
                <Input
                  type="search"
                  placeholder="搜索别名"
                  value={aliasSearch}
                  onChange={(e) => searchAliases(e.target.value)}
                />
              </label>
            )}
            {!shown.length && <small>{aliasSearch ? "没有匹配的别名" : "尚未添加别名"}</small>}
            <WindowRows
              items={shown}
              height={52}
              space={208}
              id={JSON.stringify([base, role, aliasSearch])}
              render={(a) => (
                <div className="alias-line">
                  <B
                    className="alias-edit"
                    title={a}
                    aria-label={"编辑别名" + a}
                    onClick={() => {
                      changeAliases(values.filter((x) => x !== a));
                      edit(a);
                      searchAliases("");
                      document.querySelector<HTMLTextAreaElement>(".vcast textarea")?.focus();
                    }}
                  >
                    <span>{a}</span>
                  </B>
                  <B
                    className="danger text"
                    aria-label={"移除别名" + a}
                    onClick={() => {
                      changeAliases(values.filter((x) => x !== a));
                      edit("");
                    }}
                  >
                    移除
                  </B>
                </div>
              )}
            />
            {conflict && <small className="danger">{conflict} 已被占用</small>}
            <B
              className="primary"
              disabled={!!conflict || !dirty}
              onClick={() => {
                setAliases({ ...aliases, [role]: values });
                save(detail, "别名已保存");
              }}
            >
              保存别名
            </B>
          </TabPanel>
          <TabPanel className="box pad pair">
            <strong>将{role}合并到</strong>
            <label className="search">
              <Search />
              <Input
                type="search"
                placeholder="搜索要保留的人物或别名"
                value={mergeQuery}
                onChange={(e) => {
                  filterMerge(e.target.value);
                  choose("");
                }}
              />
            </label>
            {choices.length ? (
              <WindowRows
                id={JSON.stringify([base, role, "merge", mergeQuery])}
                height={56}
                space={224}
                items={choices}
                render={(r) => (
                  <B className="merge-option" aria-pressed={target === r} onClick={() => choose(r)}>
                    <strong>{r}</strong>
                    <small>{cast[r]}</small>
                    {target === r && <span>✓</span>}
                  </B>
                )}
              />
            ) : (
              <small>没有符合条件的人物</small>
            )}
            {dirty && <small>别名有未保存的改动，请先切回「别名」保存。</small>}
            {target && (
              <p>
                {role}和已保存的别名将归入{target}，统一使用{cast[target]}。
              </p>
            )}
            <B
              className="danger"
              disabled={!target || dirty}
              onClick={() => {
                setAliases({ ...aliases, [target]: [...aliases[target], role, ...aliases[role]] });
                const next = { ...cast };
                mergedInto.set(b + "/" + role, target);
                delete next[role];
                bind(next, origin ?? base);
              }}
            >
              确认合并人物
            </B>
          </TabPanel>
        </TabPanels>
      </TabGroup>,
    );
  }
  return page(
    role,
    <>
      <div className="box pad">
        {link(
          "换声试听",
          `${voice} · ${labels[names.indexOf(voice)] ?? "音色组"}`,
          `${base}/pick/${key}`,
          <AudioLines />,
        )}
        {+key > 0 && link("人物标签", profile[+key] || "添加标签", base + "/traits/" + key, <Users />)}
        {role !== "旁白" &&
          link("别名与合并", aliasSummary(aliases[role]) || "添加别名", base + "/aliases/" + key, <Users />)}
        {active ? (
          link("查看重录任务", active.status, "tasks/detail/" + active.id, <Mic2 />)
        ) : changed.length ? (
          link(recordName, changed.length + " 章仍使用其他音色", base + "/record/" + key, <Mic2 />)
        ) : existing.length ? (
          <details className="optional-record">
            <summary>更多操作</summary>
            {link(
              recordName,
              "录音已使用当前音色，仅在对听感不满意时重录",
              base + "/record/" + key,
              <Mic2 />,
            )}
          </details>
        ) : (
          <small>暂无该角色的录音，后续将使用当前配音。</small>
        )}
      </div>
      <B className="text" onClick={() => go(origin ?? base)}>
        {origin ? "返回本章角色" : "全部人物与配音"}
      </B>
    </>,
    preview(voice),
  );
}

export const pages: [string, string, string, string, string][] = [
  ["voices", "音色库", "底栏 → 音色库", "列表直接试听", "标签搜索、模拟播放、供应商入口"],
  ["voices/new", "添加音色", "音色库 → 添加音色", "账号、名称和标签同页填写", "使用示例账号，不连接供应商"],
  ["voices/edit/1", "音色设置", "小禾 → 音色设置", "低频启停放在详情内", "展示停用影响范围"],
  ["voices/tags/1", "音色标签", "音色库 → 小禾", "集中编辑", "全局影响搜索和匹配"],
  ["voices/groups", "音色组", "音色库 → 音色组", "顺序一览", "查看首选与替补"],
  ["voices/group/new", "新建音色组", "音色组 → 新建", "按选取顺序加入", "至少两个音色"],
  ["voices/group/0", "编辑音色组", "音色组 → 沉稳叙述", "置顶改首选", "增删成员、解散组"],
  ["cast/0", "人物与配音", "雾港来信 → 人物与配音", "直接换声", "全书统一绑定"],
  ["cast/0/role/0", "旁白", "人物与配音 → 旁白", "试听与重录", "旁白独立，不合并"],
  ["cast/0/role/1", "人物详情", "人物与配音 → 林秋", "按角色集中处理", "换声、重录、别名"],
  ["cast/0/auto", "自动匹配", "人物与配音 → 自动匹配", "对照后确认", "标签评分与同组替补"],
  ["cast/0/pick/1", "换声试听", "林秋 → 换声", "选择后确认如何处理已有录音", "仅后续、本章或全部已有录音"],
  [
    "cast/0/record/1",
    "角色录音",
    "林秋 → 更多操作 → 用相同音色重录",
    "换声后直接显示更新入口，同音色重录另需确认",
    "全部仅处理该角色已有录音，跳过空缺和已删除章节",
  ],
  [
    "cast/0/pickgroup/1",
    "按组换声",
    "换声试听 → 绑定音色组",
    "直接预览首位成员",
    "配音适用于全书，已有录音按选择处理",
  ],
  [
    "cast/0/traits/1",
    "人物标签",
    "人物详情 → 人物标签",
    "常用项点选，少量新词直接输入",
    "保存仅影响本书匹配，模拟词表",
  ],
  [
    "cast/2/aliases/2",
    "别名与合并",
    "温远 → 别名与合并",
    "列表显示摘要，支持搜索、移除与批量添加",
    "半角逗号或换行分隔，保留姓名空格，示例含 100 个别名",
  ],
  [
    "cast/2/aliases/2/merge",
    "角色合并",
    "温远 → 别名与合并 → 角色合并",
    "无需滚过别名列表，按姓名或别名查找",
    "选择保留角色并核对音色；未保存的别名会阻止合并",
  ],
];
