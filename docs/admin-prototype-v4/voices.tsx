import { TitleRange } from "./titles";
import { useEffect, useState, type ReactNode } from "react";
import { Button as B, Input, Select } from "@headlessui/react";
import { AudioLines, ChevronRight, Play, Square, Search, Mic2, Users, Plus } from "lucide-react";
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
const roles = ["旁白", "林秋", "温远", "陆叔"];
const initial = Object.fromEntries(roles.map((r, i) => [r, names[i]]));
const bindings = new Map<number, Record<string, string>>();
export function getVoiceNames(): string[] {
  return [...names];
}
export function getCast(b: number): Record<string, string> {
  return { ...(bindings.get(b) ?? initial) };
}

type Group = { name: string; order: number[]; manual?: boolean; tags?: string };
const defaults: Group[] = [
  { name: "沉稳叙述", order: [0, 5, 6] },
  { name: "青年女声", order: [1, 4, 6] },
  { name: "青年男声", order: [2, 7] },
  { name: "长者", order: [3, 5] },
];
const split = (s: string) => [...new Set(s.split(/[、，,\s]+/).filter(Boolean))];
export function Section({ route, go, books, enqueue, notify, tasks }: Props) {
  const [root, id, view, key] = route,
    local = root === "cast",
    b = local ? Number(id) : 0,
    base = `cast/${b}`;
  const [profile, setProfile] = useDemo(base + ".traits", tags.slice(0, 4));
  const [labels, setLabels] = useDemo("voices.tags", tags);
  const [groups, setGroups] = useDemo("voices.groups", defaults);
  const [aliases, setAliases] = useDemo<Record<string, string[]>>(base + ".aliases", {
    林秋: ["阿秋"],
    温远: ["小温"],
    陆叔: ["陆师傅"],
  });
  const cast = getCast(b),
    people = Object.keys(cast),
    role = roles[+key],
    voice = cast[role],
    detail = `${base}/role/${key}`;
  const group = groups[+view],
    order = group?.order ?? [];
  const [text, edit] = useState(
    local
      ? view === "aliases"
        ? (aliases[role]?.join("、") ?? "")
        : ""
      : id === "tags"
        ? labels[+view]
        : (group?.name ?? ""),
  );
  const [members, setMembers] = useState(order);
  const [manual, routeMode] = useState(group?.manual ?? false);
  const [groupTags, groupLabel] = useState(group?.tags ?? "");
  const [traits, trait] = useState(profile[+key] ?? "");
  const [confirmDelete, ask] = useState(false);
  const [groupView, showGroups] = useState(view === "pickgroup");
  const [newName, nameVoice] = useState("");
  const [features, feature] = useState("青年");
  const [source, owner] = useState(owners.get(+view) ?? "示例语音套餐");
  const [enabled, enable] = useState(!inactive.has(+view));
  const [target, choose] = useState("");
  const [playing, play] = useState("");
  const total = books[b]?.total ?? 0;
  const spot = String(Math.min(total, b === 0 ? 150 : 1));
  const [start, from] = useState(spot),
    [end, to] = useState(spot);
  useEffect(() => {
    if (playing) {
      const t = setTimeout(() => play(""), 4000);
      return () => clearTimeout(t);
    }
  }, [playing]);
  const save = (url: string, msg: string) => {
    go(url);
    notify(msg);
  };
  const bind = (next: Record<string, string>, url: string) => {
    bindings.set(b, next);
    save(url, "配音已更新，已有录音保持不变");
  };
  const page = (title: string, body: ReactNode, action?: ReactNode) => (
    <section className="vcast">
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
  const preview = (n: string) => (
    <B
      className="text"
      aria-label={(playing === n ? "停止" : "试听") + n}
      onClick={() => play(playing === n ? "" : n)}
    >
      {playing === n ? (
        <>
          <Square />
          停止
        </>
      ) : (
        <>
          <Play />
          试听
        </>
      )}
    </B>
  );
  const sample = playing && (
    <div className="selection" role="status">
      <strong>{playing} · 模拟试听</strong>
      <span>海上的雾散了，远处亮起一盏灯。</span>
      <i key={playing} />
    </div>
  );
  const field = (label: string) => (
    <label>
      {label}
      <Input value={text} onChange={(e) => edit(e.target.value)} />
    </label>
  );
  const pool = view === "pick" && target ? groups[+target].order : names.map((_, i) => i);
  const list = pool.filter(
    (i) =>
      (!local || !inactive.has(i)) &&
      (names[i] + labels[i] + (owners.get(i) ?? "示例语音套餐")).includes(text.trim()),
  );
  const catalog = (
    <>
      <label className="search">
        <Search />
        <Input placeholder="搜索音色或标签" value={text} onChange={(e) => edit(e.target.value)} />
      </label>
      {local && (
        <Select aria-label="按组筛选" value={target} onChange={(e) => choose(e.target.value)}>
          <option value="">全部音色</option>
          {groups.map((g, i) => (
            <option key={i} value={i}>
              {g.name} · 按替补顺序
            </option>
          ))}
        </Select>
      )}
      {sample}
      <div className="box vlist">
        {list.map((i) => {
          const n = names[i],
            used = people.filter((p) => cast[p] === n).join("、");
          return (
            <div className="spread" key={n}>
              {local ? (
                <>
                  <div>
                    <strong>{n}</strong>
                    <small>{labels[i]}</small>
                    {used && <small>{used}在用</small>}
                  </div>
                  {preview(n)}
                  <B
                    className="text"
                    disabled={voice === n}
                    onClick={() => bind({ ...cast, [role]: n }, detail)}
                  >
                    {voice === n ? "当前" : "选用"}
                  </B>
                </>
              ) : (
                <>
                  {link(
                    n,
                    (inactive.has(i) ? "已停用 · " : "") + labels[i],
                    `voices/tags/${i}`,
                    <AudioLines />,
                  )}
                  {preview(n)}
                </>
              )}
            </div>
          );
        })}
        {!list.length && (
          <B
            onClick={() => {
              edit("");
              choose("");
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
      const used = books.filter((book, j) => !book.deleted && Object.values(getCast(j)).includes(names[idx]));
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
          <label>
            <input type="checkbox" checked={enabled} onChange={(e) => enable(e.target.checked)} /> 参与选声
          </label>
          {!enabled && <p>停用后不再自动选用。当前 {used.length} 本书使用此声音，已有录音不变。</p>}
          <B
            className="primary"
            disabled={id === "new" && (!newName.trim() || names.includes(newName.trim()))}
            onClick={() => {
              if (id === "new") {
                names.push(newName.trim());
                tags.push("");
                setLabels([...labels, features.trim()]);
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
          {sample}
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
            <div>
              {names.map(
                (n, i) =>
                  !members.includes(i) && (
                    <B className="text" key={i} onClick={() => setMembers([...members, i])}>
                      <Plus />
                      {n}
                    </B>
                  ),
              )}
            </div>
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
        </>,
      );
    }
    return page(
      "音色库",
      <>
        <div className="tabs">
          {["音色", "音色组"].map((n, i) => (
            <B key={n} aria-pressed={!!id === !!i} onClick={() => go(i ? "voices/groups" : "voices")}>
              {n}
            </B>
          ))}
        </div>
        {id ? (
          <>
            <div className="box pad">
              {groups.map((g, i) =>
                link(g.name, g.order.map((k) => names[k]).join(" → "), `voices/group/${i}`, <Users />),
              )}
            </div>
            <B className="primary" onClick={() => go("voices/group/new")}>
              <Plus />
              新建音色组
            </B>
          </>
        ) : (
          <>
            <B className="primary" onClick={() => go("voices/new")}>
              <Plus />
              添加音色
            </B>
            {catalog}
          </>
        )}
      </>,
      <B className="text" onClick={() => go("settings/tts")}>
        <Mic2 />
        合成供应商
      </B>,
    );
  }
  if (!total || books[b].deleted) return page("书籍不可用", <B onClick={() => go("0")}>返回书库</B>);
  if (!view)
    return page(
      "人物与配音",
      <>
        <div className="box vlist">
          {people.map((r) => (
            <div className="spread" key={r}>
              {link(
                `${r} · ${cast[r]}`,
                r === "旁白" ? "全书叙述" : aliases[r]?.join("、") || "无别名",
                `${base}/role/${roles.indexOf(r)}`,
                <Mic2 />,
              )}
              <B className="text" onClick={() => go(`${base}/pick/${roles.indexOf(r)}`)}>
                换声
              </B>
            </div>
          ))}
        </div>
        <small>配音适用于全书。点开角色可单独重录。</small>
      </>,
      <B className="primary" onClick={() => go(base + "/auto")}>
        自动匹配
      </B>,
    );
  if (view === "auto") {
    const next: Record<string, string> = {};
    for (const p of people) {
      const score = (i: number) =>
        split(profile[roles.indexOf(p)]).filter((t) => split(labels[i]).includes(t)).length;
      const ranked = names
        .map((_, i) => i)
        .filter((i) => !inactive.has(i))
        .sort((a, b) => score(b) - score(a));
      const first = ranked[0],
        pool = groups.find((g) => g.order[0] === first)?.order ?? [];
      next[p] =
        names[
          [...pool, ...ranked].find((i) => !inactive.has(i) && !Object.values(next).includes(names[i])) ??
            ranked[0]
        ] ?? cast[p];
    }
    return page(
      "自动匹配",
      <>
        <p>按角色标签匹配，优先使用未占用的声音。首选冲突时先查同组替补。</p>
        <div className="box pad pair">
          {people.map((p) => (
            <div className="spread" key={p}>
              <div>
                <strong>{p}</strong>
                <small>{profile[roles.indexOf(p)]}</small>
              </div>
              {cast[p]} → {next[p]}
            </div>
          ))}
        </div>
        <B className="primary" onClick={() => bind(next, base)}>
          确认全书配音
        </B>
        <B onClick={() => go("voices/groups")}>查看替补顺序</B>
      </>,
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
  if (view === "pick" || view === "pickgroup")
    return page(
      role + "换声",
      <>
        <small>选择后适用于本书，已有录音不变。</small>
        <div className="tabs">
          <B aria-pressed={!groupView} onClick={() => showGroups(false)}>
            单个音色
          </B>
          <B aria-pressed={groupView} onClick={() => showGroups(true)}>
            绑定音色组
          </B>
        </div>
        {groupView ? (
          <>
            {sample}
            {groups.map((g) => (
              <div className="box pad pair" key={g.name}>
                <strong>{g.name}</strong>
                <small>
                  {g.manual ? "固定首选" : "自动替补"} · {g.order.map((i) => names[i]).join(" → ")}
                </small>
                {preview(names[g.order[0]])}
                <B
                  className="primary"
                  disabled={g.name === voice}
                  onClick={() => bind({ ...cast, [role]: g.name }, detail)}
                >
                  {g.name === voice ? "已绑定" : "选用此组"}
                </B>
              </div>
            ))}
          </>
        ) : (
          catalog
        )}
      </>,
    );
  if (view === "record") {
    const invalid =
      ![start, end].every((v) => Number.isInteger(+v) && +v >= 1 && +v <= total) || +end < +start;
    const active = tasks.some((t) => t.b === b && t.role === role && ["进行中", "已暂停"].includes(t.status));
    return page(
      `重录${role}`,
      <>
        <div className="selection">
          <strong>
            {role} · {voice}
          </strong>
          <span>仅替换范围内该角色的录音，可能消耗合成额度。</span>
        </div>
        <div className="box pad pair">
          <TitleRange
            book={books[b]}
            start={+start}
            end={+end}
            onChange={(a, z) => {
              from(String(a));
              to(String(z));
            }}
          />
          <small>共 {+end - +start + 1} 章</small>
        </div>
        <B
          className="primary"
          disabled={invalid && !active}
          onClick={() => {
            if (!active)
              enqueue({ name: `重录${role} · ${voice}`, b, start: +start, end: +end, audio: true, role });
            go("tasks");
          }}
        >
          {active ? "查看已有重录任务" : "确认重录"}
        </B>
      </>,
    );
  }
  if (view === "aliases" && +key) {
    const others = people.filter((p) => p !== role && p !== "旁白"),
      values = split(text),
      conflict = values.find((a) => roles.includes(a) || others.some((p) => aliases[p]?.includes(a)));
    return page(
      `${role}的别名与合并`,
      <>
        <div className="box pad pair">
          {field("别名 · 用顿号分隔")}
          {conflict && <small className="danger">{conflict} 已被占用</small>}
          <B
            className="primary"
            disabled={!!conflict}
            onClick={() => {
              setAliases({ ...aliases, [role]: values });
              save(detail, "别名已保存");
            }}
          >
            保存别名
          </B>
        </div>
        {!!others.length && (
          <div className="box pad pair">
            <label>
              将 {role} 合并到
              <Select value={target} onChange={(e) => choose(e.target.value)}>
                <option value="">选择保留的人物</option>
                {others.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </Select>
            </label>
            {target && (
              <p>
                {role}和已保存的别名将归入{target}，统一使用{cast[target]}。
              </p>
            )}
            <B
              className="danger"
              disabled={!target}
              onClick={() => {
                setAliases({ ...aliases, [target]: [...aliases[target], role, ...aliases[role]] });
                delete cast[role];
                bind(cast, base);
              }}
            >
              确认合并人物
            </B>
          </div>
        )}
      </>,
    );
  }
  return page(
    role,
    <>
      {sample}
      <div className="box pad">
        {link(
          "换声试听",
          `${voice} · ${labels[names.indexOf(voice)] ?? "音色组"}`,
          `${base}/pick/${key}`,
          <AudioLines />,
        )}
        {+key > 0 && link("人物标签", profile[+key] || "添加标签", base + "/traits/" + key, <Users />)}
        {link("按角色重录", "指定章节范围", `${base}/record/${key}`, <Mic2 />)}
        {role !== "旁白" &&
          link("别名与合并", aliases[role].join("、") || "添加别名", `${base}/aliases/${key}`, <Users />)}
      </div>
      <B className="text" onClick={() => go(base)}>
        全部人物与配音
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
  ["cast/0/pick/1", "换声试听", "林秋 → 换声", "选用即生效", "按组筛选，保留已有录音"],
  ["cast/0/record/1", "按角色重录", "林秋 → 按角色重录", "默认单章", "起止范围校验、任务联动"],
  [
    "cast/0/pickgroup/1",
    "按组换声",
    "换声试听 → 绑定音色组",
    "直接预览首位成员",
    "选择组后全书使用，旧录音保留",
  ],
  [
    "cast/0/traits/1",
    "人物标签",
    "人物详情 → 人物标签",
    "常用项点选，少量新词直接输入",
    "保存仅影响本书匹配，模拟词表",
  ],
  ["cast/0/aliases/1", "别名与合并", "林秋 → 别名与合并", "选择保留对象", "别名去重，合并沿用目标音色"],
];
