import { WindowRows } from "./window-rows";
import { heading as defaultTitle } from "./titles";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Button as B,
  Checkbox,
  Disclosure,
  DisclosureButton,
  DisclosurePanel,
  Input,
  Select,
  Textarea,
} from "@headlessui/react";
import {
  Check,
  ChevronRight,
  ChevronDown,
  Download,
  FilePen,
  Folder,
  FolderPlus,
  Library,
  Pencil,
  Trash2,
  Upload,
  Users,
} from "lucide-react";
import { useDemo } from "./demo";
import type { Book, Props } from "./types";

export const pages: [string, string, string, string, string][] = [
  ["library/add", "添加书籍", "书库 → 添加书籍", "选文件或直接用示例", "单本 TXT 本地读取，EPUB 模拟解析"],
  [
    "library/add/batch",
    "批量导入",
    "添加书籍 → 批量导入",
    "默认全选，可移除或重试失败项",
    "多文件演示仅使用文件名与样例正文，单本 TXT 支持本地读取",
  ],
  ["library/add/manual", "手动录入", "添加书籍 → 手动录入", "粘贴多章正文", "按章标题拆分，可整篇录入"],
  [
    "library/add/preview",
    "入库预览",
    "添加书籍 → 示例",
    "核对章节后直接入库",
    "改标题、起始章、清理、资料和上架状态",
  ],
  ["library/more/0", "单书操作", "书库 → ⋯", "直接选择动作", "上下架、下载 TXT 示例、查看授权来源"],
  ["library/edit/0", "编辑资料", "⋯ → 编辑资料", "封面与资料一次保存", "本地图片预览、分类、适龄和简介"],
  ["library/update/0", "更新正文", "⋯ → 更新正文", "文件与粘贴共用入口", "整书替换，保留原资料"],
  ["library/update/0/preview", "核对新正文", "更新正文 → 预览", "对照章数后确认", "清理与替换，模拟重新分析"],
  ["library/delete/0", "永久删除", "⋯ → 永久删除", "核对书名防误删", "移除书目、分组关联和任务"],
  ["library/groups", "分类与分组", "书库 → 分类与分组", "分开浏览和授权", "查看书量与授权人数"],
  ["library/category/new", "新增分类", "分类与分组 → 新增分类", "填写名称", "校验重名"],
  ["library/category/0", "编辑分类", "分类与分组 → 分类名", "直接改名或移除", "同步书目，移除后归入未分类"],
  ["library/group/new", "新增分组", "分类与分组 → 新增分组", "同页选书和成员", "可多选，使用示例成员"],
  [
    "library/group/0",
    "编辑分组",
    "分类与分组 → 分组名",
    "勾选后统一保存",
    "模拟分组授权，不计算成员其他权限",
  ],
];
const sample =
  "第一章 灯塔\n天还没亮，港口亮起了第一盏灯。\n本书由示例站整理\n\n\n第二章 归航\n小船穿过雾气，靠上石阶。\n第三章 晨钟\n远处传来钟声。";
const blank = { name: "", ids: [] as number[], users: [] as number[] };
const reader = {
  active: true,
  scope: "指定",
  books: [] as number[],
  groups: [] as number[],
  age: false,
  limit: 12,
  unknown: false,
  sessions: 2,
};
const fresh: Book = { name: "海边清晨", author: "林溪", category: "未分类", total: 3, enabled: true };

type Metadata = Pick<Book, "name" | "author" | "category" | "cover" | "description"> & {
  age?: string;
  language?: string;
  tags?: string;
};
type ImportDraft = {
  source: { text: string; name: string };
  meta: Metadata;
  enabled: boolean;
  start: number;
  chapter: number;
  clean: boolean;
  split: boolean;
  titles: Record<number, string>;
  encoding: string;
};
const initialImport = (): ImportDraft => ({
  source: { text: sample, name: fresh.name },
  meta: { name: fresh.name, author: fresh.author, category: fresh.category },
  enabled: true,
  start: 0,
  chapter: 0,
  clean: true,
  split: true,
  titles: {},
  encoding: "utf-8",
});
const emptyImport = (): ImportDraft => ({
  ...initialImport(),
  source: { text: "", name: "未命名书籍" },
  meta: { name: "未命名书籍", author: "", category: "未分类" },
});
const metadata = (book: Book & Partial<Metadata>): Metadata => ({
  name: book.name,
  author: book.author,
  category: book.category,
  cover: book.cover,
  description: book.description,
  age: book.age,
  language: book.language,
  tags: book.tags,
});
const initialBatch = () => [
  { name: "群岛笔记.txt", ready: true, selected: true },
  { name: "极夜之光.epub", ready: true, selected: true },
  { name: "白昼航线.txt", ready: false, selected: false },
];
function Panel({ children }: { children: ReactNode }) {
  return <div className="lib-panel">{children}</div>;
}
function Options({
  title,
  children,
  defaultOpen = false,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <Disclosure as="div" className="lib-options" defaultOpen={defaultOpen}>
      <DisclosureButton className="lib-disclosure">
        {title}
        <ChevronDown />
      </DisclosureButton>
      <DisclosurePanel className="lib-option-body">{children}</DisclosurePanel>
    </Disclosure>
  );
}
function releaseCover(cover?: string, saved?: string) {
  if (cover?.startsWith("blob:") && cover !== saved) URL.revokeObjectURL(cover);
}
export function Section(props: Props) {
  return <LibraryPage key={props.route.join("/")} {...props} />;
}
function LibraryPage({ route, go, books, setBooks, setTasks, enqueue, notify }: Props) {
  const [, page, id, step] = route,
    i = Number(id),
    book = books[i],
    add = page === "add",
    update = page === "update",
    group = page === "group";
  const [cats, setCats] = useDemo(
    "lib.categories",
    [...new Set(books.map((b) => b.category))].filter((c) => c !== "未分类"),
  );
  const [members, setMembers] = useDemo("settings.members", [
    { ...reader, name: "林秋", scope: "全部" },
    { ...reader, name: "小满", groups: [0], age: true, sessions: 1 },
  ]);
  const [lists, setLists] = useDemo("settings.groups", [
    { name: "家庭书单", books: [0, 1, 2] },
    { name: "睡前阅读", books: [2, 3] },
  ]);
  const groups = lists.map((g, k) => ({
    name: g.name,
    ids: g.books,
    users: members.flatMap((m, j) => (m.scope === "指定" && m.groups.includes(k) ? [j] : [])),
  }));
  const [rules] = useDemo("settings.rules", [
    { name: "移除站点水印", find: "本书由示例站整理", replacement: "", enabled: true, target: "text" },
    { name: "统一章节标题", find: "【正文】", replacement: "", enabled: true, target: "title" },
  ]);
  const [texts, setTexts] = useDemo<Record<number, string>>("lib.texts", {});
  const initialEntry = group ? groups[i] || blank : { ...blank, name: cats[i] || "" };
  const entryBase = JSON.stringify(
    group ? [initialEntry, lists, members.map((m) => [m.name, m.scope])] : cats,
  );
  const [entryDraft, saveEntry] = useDemo<{ base: string; value: typeof blank } | null>(
    `lib.draft.${page}.${id}.entry`,
    null,
  );
  const entry = entryDraft?.base === entryBase ? entryDraft.value : initialEntry;
  const setEntry = (value: typeof blank) => saveEntry({ base: entryBase, value });
  const [confirm, ask] = useState(false),
    [typed, type] = useState("");
  const [draft, setDraft] = useDemo<ImportDraft>(
    `lib.draft.import.${add ? "new" : Number.isInteger(i) ? i : "unused"}`,
    initialImport(),
  );
  const [editDraft, saveEdit] = useDemo<{ base: string; meta: Metadata } | null>(`lib.draft.meta.${i}`, null);
  const editBase = JSON.stringify(book && metadata(book));
  useLayoutEffect(() => {
    if (page === "edit" && editDraft && editDraft.base !== editBase) {
      releaseCover(editDraft.meta.cover, book?.cover);
      saveEdit(null);
    }
  }, [page, editDraft, editBase]);
  const { source, clean, split, titles, encoding, enabled } = draft;
  const meta =
    page === "edit" && book ? (editDraft?.base === editBase ? editDraft.meta : metadata(book)) : draft.meta;
  const changeDraft = (change: Partial<ImportDraft>) => setDraft((old) => ({ ...old, ...change }));
  const setMeta = (value: Metadata) => {
    if (page === "edit") saveEdit({ base: editBase, meta: value });
    else changeDraft({ meta: value });
  };
  const [batch, queue] = useDemo("lib.draft.batch", initialBatch());
  const fileRead = useRef(0);
  useLayoutEffect(
    () => () => {
      fileRead.current++;
    },
    [],
  );
  const [fileFeedback, setFileFeedback] = useState("");
  const [reading, setReading] = useState(false);
  const replaceSource = (text: string, name: string) => {
    fileRead.current++;
    setReading(false);
    if (add) releaseCover(meta.cover);
    setDraft({
      ...draft,
      source: { text, name },
      start: 0,
      chapter: 0,
      titles: {},
      ...(add
        ? {
            meta: { name, author: name === fresh.name ? fresh.author : "", category: "未分类" },
            enabled: true,
          }
        : {}),
    });
  };
  const discardImport = () => {
    fileRead.current++;
    setReading(false);
    if (add) releaseCover(draft.meta.cover);
    setDraft(emptyImport());
    setFileFeedback("草稿已清除");
  };
  const finish = (msg: string, path = "0") => {
    go(path);
    notify(msg);
  };
  const patch = (change: Partial<Book>) =>
    setBooks((old) => old.map((b, k) => (k === i ? { ...b, ...change } : b)));
  const screen = (title: string, body: ReactNode) => (
    <section className="lib pair">
      <h1>{title}</h1>
      <div className={page === "more" || page === "delete" ? "box pad pair" : "lib-content"}>{body}</div>
    </section>
  );
  const row = (name: string, sub: string, Icon: typeof Folder, action: () => void) => (
    <B key={name} className="row" onClick={action}>
      <Icon />
      <span className={Icon === Trash2 ? "danger" : ""}>
        <strong>{name}</strong>
        <small>{sub}</small>
      </span>
      <ChevronRight />
    </B>
  );
  const check = (label: string, on: boolean, toggle: () => void) => (
    <Checkbox key={label} className="check" checked={on} onChange={toggle}>
      <i>{on && <Check />}</i>
      {label}
    </Checkbox>
  );
  if (page === "groups")
    return screen(
      "分类与分组",
      <>
        {[false, true].map((g) => {
          const title = g ? "分组" : "分类",
            path = "library/" + (g ? "group" : "category") + "/";
          return (
            <div className="lib-panel" key={title}>
              <header>
                <h2>{g ? "书籍分组" : "分类"}</h2>
                <B className="text" onClick={() => go(path + "new")}>
                  <FolderPlus />
                  新增{title}
                </B>
              </header>
              <small>{g ? "向成员授权组内上架书籍，可跨分类。" : "用于浏览和筛选，不改变访问权限。"}</small>
              {g
                ? groups.map((x, k) =>
                    row(
                      x.name,
                      `${x.ids.filter((j) => books[j] && !books[j].deleted).length} 本 · ${x.users.length} 位成员`,
                      Users,
                      () => go(path + k),
                    ),
                  )
                : cats.map((c, k) =>
                    row(c, books.filter((b) => !b.deleted && b.category === c).length + " 本", Folder, () =>
                      go(path + k),
                    ),
                  )}
            </div>
          );
        })}
      </>,
    );
  if (group || page === "category") {
    if (id !== "new" && !(group ? groups[i] : cats[i])) {
      return screen("项目已移除", <B onClick={() => go("library/groups")}>返回分类与分组</B>);
    }
    const name = entry.name.trim(),
      label = group ? "分组" : "分类",
      old = cats[i];
    const duplicate =
      (group ? groups.map((g) => g.name) : cats).some((n, k) => n === name && k !== i) ||
      (!group && name === "未分类");
    function save(remove = false) {
      if (group) {
        const next = [...lists],
          index = id === "new" ? next.length : i;
        if (remove) next.splice(index, 1);
        else next[index] = { name, books: entry.ids.filter((j) => books[j] && !books[j].deleted) };
        setLists(next);
        setMembers(
          members.map((m, j) => {
            const ids = m.groups.filter((k) => k !== index).map((k) => (remove && k > index ? k - 1 : k));
            if (!remove && (m.scope === "全部" ? m.groups.includes(index) : entry.users.includes(j)))
              ids.push(index);
            return { ...m, groups: ids };
          }),
        );
      } else {
        const next = [...cats];
        if (remove) next.splice(i, 1);
        else next[id === "new" ? next.length : i] = name;
        setCats(next);
        if (old)
          setBooks(books.map((b) => (b.category === old ? { ...b, category: remove ? "未分类" : name } : b)));
      }
      saveEntry(null);
      finish(label + (remove ? "已删除" : "已保存"), "library/groups");
    }
    return screen(
      (id === "new" ? "新增" : "编辑") + label,
      <>
        <Panel>
          <label>
            {label}名称
            <Input value={entry.name || ""} onChange={(e) => setEntry({ ...entry, name: e.target.value })} />
          </label>
          {duplicate && <small className="danger">名称已使用，请更换。</small>}
        </Panel>
        {group &&
          (["ids", "users"] as const).map((key) => (
            <div className="lib-panel" key={key}>
              <h2>
                {key === "ids" ? "组内书籍" : "授权成员"} · {entry[key].length}
              </h2>
              {key === "users" && <small>仅列出指定范围的成员。全部上架书权限和适龄限制保持不变。</small>}
              <WindowRows
                id={"group/" + id + key}
                height={60}
                space={300}
                items={(key === "ids"
                  ? books.map((b) => (b.deleted ? "" : b.name + (b.enabled ? "" : "（已下架）")))
                  : members.map((m) => (m.scope === "全部" ? "" : m.name))
                )
                  .map((s, j) => ({ s, j }))
                  .filter((x) => x.s)}
                render={({ s, j }) => {
                  const on = entry[key].includes(j);
                  return (
                    s &&
                    check(s, on, () =>
                      setEntry({
                        ...entry,
                        [key]: on ? entry[key].filter((k) => k !== j) : [...entry[key], j],
                      }),
                    )
                  );
                }}
              />
            </div>
          ))}
        <B className="primary" disabled={!name || duplicate} onClick={() => save()}>
          保存{label}
        </B>
        {entryDraft?.base === entryBase && (
          <B
            className="text"
            onClick={() => {
              saveEntry(null);
              ask(false);
            }}
          >
            放弃草稿
          </B>
        )}
        {id !== "new" && (
          <Options title={`管理${label}`} defaultOpen={confirm}>
            {confirm ? (
              <>
                <p>{group ? "仅撤销此分组的授权，其他授权保留。" : "该分类下的书将改为未分类。"}</p>
                <B className="primary red" onClick={() => save(true)}>
                  确认删除{label}
                </B>
                <B onClick={() => ask(false)}>取消</B>
              </>
            ) : (
              <B className="danger" onClick={() => ask(true)}>
                删除{label}
              </B>
            )}
          </Options>
        )}
      </>,
    );
  }
  if (add && id === "batch") {
    const selected = batch.filter((x) => x.selected && x.ready);
    return screen(
      "批量导入",
      <>
        <Panel>
          <p>选取 TXT 或 EPUB。此演示只读文件名，每本使用三章样例正文。</p>
          <Input
            type="file"
            multiple
            accept=".txt,.epub"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              if (files.length) queue(files.map((f) => ({ name: f.name, ready: true, selected: true })));
              e.target.value = "";
            }}
          />
        </Panel>
        <Panel>
          {!batch.length && (
            <B className="text" onClick={() => queue(initialBatch())}>
              用示例文件
            </B>
          )}
          {batch.map((x, i) => (
            <div key={i} className="lib-batch-row">
              {x.ready ? (
                check(x.name, x.selected, () =>
                  queue(batch.map((y, j) => (j === i ? { ...y, selected: !y.selected } : y))),
                )
              ) : (
                <>
                  <strong>{x.name}</strong>
                  <p>读取失败</p>
                  <B
                    onClick={() =>
                      queue(batch.map((y, j) => (i === j ? { ...y, ready: true, selected: true } : y)))
                    }
                  >
                    重试读取
                  </B>
                </>
              )}
              <B className="danger" onClick={() => queue(batch.filter((y, j) => i !== j))}>
                移除
              </B>
            </div>
          ))}
        </Panel>
        <small>确认后加入书库，按每本书的首章策略准备，可能消耗分析及合成额度。</small>
        <B
          className="primary"
          disabled={!selected.length}
          onClick={() => {
            const added = selected.map((x) => ({
              ...fresh,
              name: x.name.replace(/\.[^.]+$/, ""),
              total: 3,
              headings: ["第一章 清晨", "第二章 归来", "第三章 日落"],
            }));
            setBooks([...books, ...added.map((x) => ({ ...x, imported: true }))]);
            added.forEach((x, j) =>
              enqueue({ name: "分析章节", start: 1, end: 3, b: books.length + j, analysis: true }),
            );
            queue([]);
            finish("已加入 " + added.length + " 本书");
          }}
        >
          确认导入 {selected.length} 本
        </B>
        {batch.length > 0 && (
          <B className="text" onClick={() => queue([])}>
            放弃草稿
          </B>
        )}
      </>,
    );
  }
  if (!add && (!book || book.deleted)) return screen("书籍已移除", <B onClick={() => go("0")}>返回书库</B>);
  const coverMeta = page === "more" ? book : meta;
  const cover = coverMeta.cover?.startsWith("blob:") ? (
    <img className="cover" src={coverMeta.cover} alt="封面" />
  ) : (
    <div className="cover" style={{ background: coverMeta.cover }}>
      {coverMeta.name.slice(0, 5)}
    </div>
  );
  if (page === "more")
    return screen(
      book.name,
      <>
        <div className="tools">
          {cover}
          <div>
            {book.author} · {book.total} 章
            <small>
              {book.category} · {book.enabled ? "已上架" : "已下架"}
            </small>
          </div>
        </div>
        <div>
          {row("编辑资料", "书名、封面、分类和简介", Pencil, () => go("library/edit/" + i))}
          {row(
            book.enabled ? "下架" : "上架",
            book.enabled ? "停止读者访问，保留进度和配音" : "恢复已授权读者访问",
            Library,
            () => {
              patch({ enabled: !book.enabled });
              finish(book.enabled ? "已下架" : "已上架");
            },
          )}
          {row("更新正文", "先预览章节和清理结果", FilePen, () => go("library/update/" + i))}
          {row("下载示例", "TXT · " + (texts[i] ? "已录入正文" : "节选"), Download, () => {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(
              new Blob([texts[i] || "第一章 " + book.name + "\n船靠岸了，她还攥着那封信。"]),
            );
            a.download = book.name + ".txt";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            notify("已开始下载");
          })}
          {row(
            "分组授权",
            groups
              .filter((g) => g.ids.includes(i))
              .map((g) => g.name)
              .join("、") || "未加入分组",
            Users,
            () => go("library/groups"),
          )}
          {row("永久删除", "清除正文、录音与关联记录", Trash2, () => go("library/delete/" + i))}
        </div>
      </>,
    );
  if (page === "delete")
    return screen(
      "永久删除",
      <>
        <h2>《{book.name}》</h2>
        <p className="danger">
          将删除全部 {book.total} 章正文、进度、分析和录音，移除授权和任务。此操作无法撤销，已有备份保留。
        </p>
        <label>
          输入完整书名确认
          <Input value={typed} onChange={(e) => type(e.target.value)} />
        </label>
        <B
          className="primary red"
          disabled={typed !== book.name}
          onClick={() => {
            patch({ deleted: true, enabled: false });
            setTasks((t) => t.filter((x) => x.b !== i));
            setLists(lists.map((g) => ({ ...g, books: g.books.filter((k) => k !== i) })));
            setMembers(members.map((m) => ({ ...m, books: m.books.filter((k) => k !== i) })));
            const copy = { ...texts };
            delete copy[i];
            setTexts(copy);
            releaseCover(editDraft?.meta.cover, book.cover);
            releaseCover(book.cover);
            saveEdit(null);
            setDraft(emptyImport());
            finish("已删除《" + book.name + "》");
          }}
        >
          永久删除此书
        </B>
        <B onClick={() => go("library/more/" + i)}>取消</B>
      </>,
    );
  const validCategory = meta.category === "未分类" || cats.includes(meta.category);
  const fields = (
    <>
      <label>
        书名
        <Input value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} />
      </label>
      <label>
        作者
        <Input value={meta.author} onChange={(e) => setMeta({ ...meta, author: e.target.value })} />
      </label>
      <label>
        分类
        <Select value={meta.category} onChange={(e) => setMeta({ ...meta, category: e.target.value })}>
          {Array.from(new Set(["未分类", ...cats, meta.category])).map((c) => (
            <option key={c}>{c}</option>
          ))}
        </Select>
      </label>
      {!validCategory && <small className="danger">原分类已变更，请重新选择分类。</small>}
      <Options
        title="封面与其他资料"
        defaultOpen={!!meta.cover || !!meta.age || !!meta.tags || !!meta.description || !!meta.language}
      >
        <div className="tools lib-cover-field">
          {cover}
          <label>
            选择封面
            <Input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file && ["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
                  releaseCover(meta.cover, page === "edit" ? book.cover : undefined);
                  setMeta({ ...meta, cover: URL.createObjectURL(file) });
                }
                e.target.value = "";
              }}
            />
          </label>
        </div>
        <label>
          文字封面配色
          <Select
            value={meta.cover || ""}
            onChange={(e) => {
              if (e.target.value !== meta.cover)
                releaseCover(meta.cover, page === "edit" ? book.cover : undefined);
              setMeta({ ...meta, cover: e.target.value });
            }}
          >
            <option value="">默认</option>
            {meta.cover?.startsWith("blob:") && <option value={meta.cover}>本地图片</option>}
            <option value="#214e48">松绿</option>
            <option value="#344967">藏蓝</option>
            <option value="#9d4a33">陶红</option>
          </Select>
        </label>
        <label>
          最低适龄
          <Input
            type="number"
            min={0}
            max={18}
            placeholder="未标注"
            value={meta.age || ""}
            onChange={(e) => {
              if (e.target.validity.valid) setMeta({ ...meta, age: e.target.value });
            }}
          />
        </label>
        <label>
          语言
          <Input
            value={meta.language ?? "中文"}
            onChange={(e) => setMeta({ ...meta, language: e.target.value })}
          />
        </label>
        <label>
          标签
          <Input
            placeholder="用逗号分隔"
            value={meta.tags || ""}
            onChange={(e) => setMeta({ ...meta, tags: e.target.value })}
          />
        </label>
        <label>
          简介
          <Textarea
            value={meta.description || ""}
            onChange={(e) => setMeta({ ...meta, description: e.target.value })}
          />
        </label>
      </Options>
    </>
  );
  if (page === "edit")
    return screen(
      "编辑资料",
      <>
        <Panel>{fields}</Panel>
        <B
          className="primary"
          disabled={!meta.name.trim() || !validCategory}
          onClick={() => {
            releaseCover(book.cover, meta.cover);
            patch({
              ...meta,
              name: meta.name.trim(),
              category: cats.includes(meta.category) ? meta.category : "未分类",
            });
            saveEdit(null);
            finish("资料已保存");
          }}
        >
          保存资料
        </B>
        {editDraft?.base === editBase && (
          <B
            className="text"
            onClick={() => {
              releaseCover(meta.cover, book.cover);
              saveEdit(null);
            }}
          >
            放弃草稿
          </B>
        )}
      </>,
    );
  const preview = update ? "library/update/" + i + "/preview" : "library/add/preview";
  const hasDraft =
    !!source.text.trim() &&
    (source.text !== sample ||
      source.name !== fresh.name ||
      !clean ||
      !split ||
      !enabled ||
      draft.start !== 0 ||
      draft.chapter !== 0 ||
      Object.keys(titles).length > 0 ||
      JSON.stringify(meta) !== JSON.stringify(initialImport().meta) ||
      encoding !== "utf-8");
  if (id !== "preview" && step !== "preview") {
    const manual = id === "manual";
    return screen(
      update ? "更新正文" : manual ? "手动录入" : "添加书籍",
      <>
        {update && (
          <p>
            《{book.name}》 · 原有 {book.total} 章。确认后替换全书正文，保留书籍资料。
          </p>
        )}
        {!manual && (
          <Panel>
            <h2 className="tools">
              <Upload />
              导入文件
            </h2>
            <small>TXT 最大 20 MB，EPUB 最大 64 MB（使用示例章节）</small>
            <Options title="读取选项" defaultOpen={encoding !== "utf-8"}>
              <label>
                TXT 编码
                <Select
                  value={encoding}
                  onChange={(e) => {
                    fileRead.current++;
                    setReading(false);
                    changeDraft({ encoding: e.target.value });
                  }}
                >
                  <option value="utf-8">UTF-8</option>
                  <option value="gb18030">GB18030</option>
                </Select>
              </label>
            </Options>
            <Input
              aria-label="选择书籍文件"
              type="file"
              accept=".txt,.epub"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const request = ++fileRead.current;
                const epub = /\.epub$/i.test(f.name);
                e.target.value = "";
                setReading(false);
                if (!/\.(txt|epub)$/i.test(f.name) || !f.size || f.size > (epub ? 64 : 20) * 1048576)
                  return setFileFeedback("请检查文件格式和大小");
                setReading(true);
                setFileFeedback("正在读取文件…");
                try {
                  const text = epub
                    ? sample
                    : new TextDecoder(encoding, { fatal: true }).decode(await f.arrayBuffer());
                  if (request !== fileRead.current || decodeURI(location.hash.slice(1)) !== route.join("/"))
                    return;
                  if (!text.trim()) return setFileFeedback("正文为空");
                  replaceSource(text, f.name.replace(/\.[^.]+$/, ""));
                  go(preview);
                } catch {
                  if (request === fileRead.current) setFileFeedback("无法读取，请检查编码后重新选择");
                } finally {
                  if (request === fileRead.current) setReading(false);
                }
              }}
            />
            <B
              className="primary"
              onClick={() => {
                if (source.text !== sample || source.name !== fresh.name) replaceSource(sample, fresh.name);
                go(preview);
              }}
            >
              用示例预览 · 海边清晨
            </B>
            {fileFeedback && <small role="status">{fileFeedback}</small>}
            {add && hasDraft && (
              <B className="text" disabled={reading} onClick={() => go(preview)}>
                继续入库预览 · {source.name}
              </B>
            )}
          </Panel>
        )}
        {manual || update ? (
          <Panel>
            <header>
              <h2>粘贴正文</h2>
              <B className="text" onClick={() => replaceSource("", "未命名书籍")}>
                清空
              </B>
            </header>
            <label>
              正文 · 章标题单独一行
              <Textarea
                rows={10}
                value={source.text}
                onChange={(e) => {
                  fileRead.current++;
                  setReading(false);
                  setFileFeedback("");
                  changeDraft({
                    source: { ...source, text: e.target.value },
                    start: 0,
                    chapter: 0,
                    titles: {},
                  });
                }}
              />
            </label>
            <B className="primary" disabled={reading || !source.text.trim()} onClick={() => go(preview)}>
              预览章节
            </B>
          </Panel>
        ) : (
          <Panel>
            {row("手动录入", "粘贴或输入多章正文", FilePen, () => go("library/add/manual"))}
            {row("批量导入", "多本书一起添加", Folder, () => go("library/add/batch"))}
          </Panel>
        )}
        {hasDraft && (
          <B className="text" onClick={discardImport}>
            放弃草稿
          </B>
        )}
      </>,
    );
  }
  const raw = source.text.trim();
  if (!raw)
    return screen(
      "正文为空",
      <B onClick={() => go(add ? "library/add/manual" : "library/update/" + i)}>重新录入</B>,
    );
  const chunks = split ? raw.split(/\r?\n(?=第\s*[零〇一二三四五六七八九十百千万\d]+\s*[章节回卷])/) : [raw];
  const apply = (s: string, target: string) =>
    clean
      ? rules.reduce(
          (v, r) =>
            r.enabled && r.target === target && r.find ? v.replaceAll(r.find, () => r.replacement) : v,
          s,
        )
      : s;
  const start = Math.min(draft.start, chunks.length - 1);
  const chapter = Math.min(draft.chapter, chunks.length - 1);
  const parts = chunks.map((s, j) => {
    const p = s.indexOf("\n"),
      heading = split && p > 0 && /^第.+?[章节回卷]/.test(s);
    return {
      title: defaultTitle(
        titles[j] ?? apply(heading ? s.slice(0, p).trim() : "", "title"),
        j >= start ? j - start + 1 : j + 1,
      ),
      body: heading ? s.slice(p + 1) : s,
    };
  });
  const scrub = (s: string) =>
    clean
      ? apply(s, "text")
          .replace(/(\r?\n){3,}/g, "\n\n")
          .trim()
      : s;
  const cur = parts[chapter],
    total = parts.length - start;
  const invalid = parts.findIndex((p, j) => j >= start && (!p.title.trim() || !scrub(p.body)));
  function submit() {
    const b = add ? books.length : i;
    const text = parts
      .slice(start)
      .map((p) => p.title.trim() + "\n" + scrub(p.body))
      .join("\n\n");
    setDraft(emptyImport());
    setTexts((old) => ({ ...old, [b]: text }));
    const headings = parts.slice(start).map((p) => p.title.trim());
    if (add)
      setBooks((old) => [
        ...old,
        { ...meta, imported: true, name: meta.name.trim(), enabled, total, headings },
      ]);
    else patch({ total, headings });
    enqueue({ name: "分析章节", b, start: 1, end: Math.min(4, total), analysis: true });
    finish(add ? "已添加书籍，开始分析" : "正文已更新，开始分析");
  }
  return screen(
    update ? "核对新正文" : "预览章节",
    <>
      <div className="selection">
        <strong>{update ? book.name : source.name}</strong>
        {update ? `原 ${book.total} 章 → 替换为` : "预计入库"} {total} 章
      </div>
      <Panel>
        <h2>章节预览</h2>
        {check("按「第一章」等标题分章", split, () =>
          changeDraft({ split: !split, start: 0, chapter: 0, titles: {} }),
        )}
        <label>
          选择章节查看
          <Select value={chapter} onChange={(e) => changeDraft({ chapter: +e.target.value })}>
            {parts.map((p, j) => (
              <option key={j} value={j}>
                {p.title}
              </option>
            ))}
          </Select>
        </label>
        <label>
          章节标题
          <Input
            value={titles[chapter] ?? cur.title}
            placeholder={cur.title}
            onBlur={() => {
              if (titles[chapter] !== undefined && !titles[chapter].trim()) {
                const next = { ...titles };
                delete next[chapter];
                changeDraft({ titles: next });
              }
            }}
            onChange={(e) => changeDraft({ titles: { ...titles, [chapter]: e.target.value } })}
          />
        </label>
        <p className="lib-body">{scrub(cur.body)}</p>
      </Panel>
      <Panel>
        <h2>正文清理</h2>
        {check(`应用 ${rules.filter((r) => r.enabled).length} 条规则并合并空行`, clean, () =>
          changeDraft({ clean: !clean }),
        )}
        <header>
          <small>本章清理 {cur.body.length - scrub(cur.body).length} 字符</small>
          <B className="text" onClick={() => go("settings/rules")}>
            维护清理规则
          </B>
        </header>
        <Options title="入库范围" defaultOpen={start > 0}>
          <label>
            从哪一章开始入库
            <Select
              value={start}
              onChange={(e) => changeDraft({ start: +e.target.value, chapter: +e.target.value })}
            >
              {parts.map((p, j) => (
                <option key={j} value={j}>
                  {p.title}
                </option>
              ))}
            </Select>
          </label>
        </Options>
      </Panel>
      {add && (
        <Panel>
          <h2>书籍资料</h2>
          {fields}
          {check("入库后上架", enabled, () => changeDraft({ enabled: !enabled }))}
        </Panel>
      )}
      <small>确认后自动分析所选章节，可能消耗额度。</small>
      {invalid >= 0 && (
        <B className="danger" onClick={() => changeDraft({ chapter: invalid })}>
          {parts[invalid].title} 正文为空，点击检查
        </B>
      )}
      <B
        className="primary"
        disabled={(add && (!meta.name.trim() || !validCategory)) || invalid >= 0}
        onClick={submit}
      >
        {update ? "确认替换全书正文" : "确认入库"} · {total} 章
      </B>
      <B
        className="text"
        onClick={() => {
          discardImport();
          go(add ? "library/add" : "library/update/" + i);
        }}
      >
        放弃草稿
      </B>
    </>,
  );
}
