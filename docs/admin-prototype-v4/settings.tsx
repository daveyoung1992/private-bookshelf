import { chapterTitle } from "./titles";
import { useState, type ReactNode } from "react";
import { Button as B, Input, Select, Checkbox, Textarea } from "@headlessui/react";
import {
  Activity,
  Check,
  ChevronRight,
  Cloud,
  FileText,
  HardDrive,
  Mic2,
  Plus,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import type { Props } from "./types";
import { useDemo } from "./demo";

type Member = {
  name: string;
  active: boolean;
  scope: string;
  books: number[];
  groups: number[];
  age: boolean;
  limit: number;
  unknown: boolean;
  sessions: number;
};
type Group = { name: string; books: number[] };
type Rule = {
  name: string;
  find: string;
  replacement: string;
  enabled: boolean;
  target: "text" | "title";
};
type Asset = {
  chapter: number;
  mb: number;
  reason: string;
  pinned: boolean;
  removed: boolean;
};
const emptyMember: Member = {
  name: "",
  active: true,
  scope: "指定",
  books: [],
  groups: [],
  age: false,
  limit: 12,
  unknown: false,
  sessions: 0,
};
const emptyRule: Rule = {
  name: "",
  find: "",
  replacement: "",
  enabled: true,
  target: "text",
};
const seedRules: Rule[] = [
  {
    name: "移除站点水印",
    find: "本书由示例站整理",
    replacement: "",
    enabled: true,
    target: "text",
  },
  {
    name: "统一章节标题",
    find: "【正文】",
    replacement: "",
    enabled: true,
    target: "title",
  },
];
const ages = [16, 12, 6, null];
const base = "settings";
const toggle = (items: number[], id: number, yes: boolean) =>
  yes ? [...new Set([...items, id])] : items.filter((i) => i !== id);
function Row({
  title,
  sub,
  onClick,
  icon,
}: {
  title: string;
  sub?: string;
  onClick: () => void;
  icon?: ReactNode;
}) {
  return (
    <B className="row" onClick={onClick}>
      {icon}
      <span>
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </span>
      <ChevronRight />
    </B>
  );
}
function Tick({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Checkbox className="check" checked={checked} onChange={onChange}>
      <i>{checked && <Check />}</i>
      {children}
    </Checkbox>
  );
}
function download(name: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function Panel({ children }: { children: ReactNode }) {
  return <div className="box pad set-panel">{children}</div>;
}

export function Section(props: Props) {
  return <Settings key={props.route.join("/")} {...props} />;
}
function Settings({ route, go, books, notify }: Props) {
  const [, area, page, id] = route;
  const index = Number(id ?? 0);
  const jump = (path: string) => go(`${base}/${path}`);
  const [members, setMembers] = useDemo<Member[]>("settings.members", [
    { ...emptyMember, name: "林秋", scope: "全部", sessions: 2 },
    { ...emptyMember, name: "小满", groups: [0], age: true, sessions: 1 },
  ]);
  const [groups] = useDemo<Group[]>("settings.groups", [
    { name: "家庭书单", books: [0, 1, 2] },
    { name: "睡前阅读", books: [2, 3] },
  ]);
  const [rules, setRules] = useDemo<Rule[]>("settings.rules", seedRules);
  const [assets, setAssets] = useDemo<Asset[]>("settings.assets", [
    { chapter: 146, mb: 6.2, reason: "", pinned: false, removed: false },
    { chapter: 147, mb: 6.4, reason: "", pinned: true, removed: false },
    ...[148, 149, 150, 151, 152].map((chapter, i) => ({
      chapter,
      mb: 6.4 + i / 10,
      reason: ["回退窗口", "回退窗口", "正在收听", "即将播放", "传输中"][i],
      pinned: false,
      removed: false,
    })),
  ]);
  const [water, setWater] = useDemo("settings.water", 85);
  const [audit, setAudit] = useDemo("settings.audit", [
    { time: "今天 09:18", action: "更新书籍授权", detail: "小满 · 家庭书单" },
    { time: "今天 08:40", action: "回收临时文件", detail: "12 MB" },
  ]);
  const [reviewed, setReviewed] = useDemo("settings.reviewed", false);
  const [member, editMember] = useState<Member>(
    members[index] && id !== "new" ? members[index] : emptyMember,
  );
  const [rule, editRule] = useState<Rule>(rules[index] && id !== "new" ? rules[index] : emptyRule);
  const [query, setQuery] = useState("");
  const [sample, setSample] = useState("本书由示例站整理\n船靠岸了，她还攥着那封信。");
  const [sampleTarget, setSampleTarget] = useState("text");
  const [importText, setImportText] = useState(JSON.stringify(seedRules, null, 2));
  const [password, setPassword] = useState("");
  const [threshold, setThreshold] = useState(water);
  const [selected, setSelected] = useState<number[]>(
    assets.filter((a) => !a.removed && !a.reason && !a.pinned).map((a) => a.chapter),
  );
  const [trial, setTrial] = useState(index);
  const [preview, setPreview] = useState(true);
  const [checkedAt, setCheckedAt] = useState("09:32:10");
  const log = (action: string, detail: string) => {
    setAudit((old) => [
      {
        time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
        action,
        detail,
      },
      ...old,
    ]);
    notify(`${action}成功`);
  };
  const finish = (action: string, detail: string, to: string) => {
    log(action, detail);
    jump(to);
  };
  const access = (m: Member, i: number) => {
    const sources = [
      m.books.includes(i) ? "直接授权" : "",
      ...groups.filter((g, j) => m.groups.includes(j) && g.books.includes(i)).map((g) => g.name),
    ].filter(Boolean);
    if (!m.active) return [false, "账号已停用"] as const;
    if (!books[i].enabled || books[i].deleted) return [false, "书籍未上架"] as const;
    if (m.scope !== "全部" && !sources.length) return [false, "未获授权"] as const;
    if (m.age && (ages[i] == null ? !m.unknown : ages[i]! > m.limit))
      return [false, ages[i] == null ? "未标注适龄" : `适龄 ${ages[i]}+，超过上限`] as const;
    return [true, m.scope === "全部" ? "全部上架书" : sources.join("、")] as const;
  };
  const results = (m: Member) => (
    <Panel>
      <div className="spread">
        <h2>实际可读书目</h2>
        <small>
          {books.filter((_, i) => access(m, i)[0]).length} / {books.length} 本
        </small>
      </div>
      {books.map((b, i) => {
        const [yes, why] = access(m, i);
        return (
          <div className="set-item spread" key={i}>
            <span>
              {b.name}
              <small>{why}</small>
            </span>
            <b className={yes ? "ready" : "muted"}>{yes ? "可读" : "排除"}</b>
          </div>
        );
      })}
    </Panel>
  );
  let parsed: Rule[] | undefined;
  if (area === "rules" && page === "import")
    try {
      const value = JSON.parse(importText);
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length + rules.length <= 20 &&
        value.every(
          (r) =>
            r &&
            typeof r.name === "string" &&
            r.name.trim() &&
            r.name.length <= 80 &&
            typeof r.find === "string" &&
            r.find.length > 0 &&
            r.find.length <= 300 &&
            typeof r.replacement === "string" &&
            r.replacement.length <= 1000 &&
            typeof r.enabled === "boolean" &&
            !r.regex &&
            !r.crossline &&
            !r.multiline &&
            r.chapter_ordinal == null &&
            ["text", "title"].includes(r.target),
        )
      )
        parsed = value.map(({ name, find, replacement, enabled, target }) => ({
          name,
          find,
          replacement,
          enabled,
          target,
        }));
    } catch {}
  const eligible = assets.filter((a) => !a.removed && !a.pinned && !a.reason);
  const reclaim = eligible.filter((a) => selected.includes(a.chapter));
  const sum = (items: Asset[]) => items.reduce((n, a) => n + a.mb, 0).toFixed(1);
  const used = Number(sum(assets.filter((a) => !a.removed))) + 48;
  const book = books[0]?.name || "雾港来信";
  const item = (title: string, sub: string, path: string, icon?: ReactNode) => (
    <Row title={title} sub={sub} icon={icon} onClick={() => jump(path)} />
  );
  let title = "设置",
    body: ReactNode;
  if (!area) {
    body = (
      <>
        <Panel>
          <h2>读者与内容</h2>
          {item(
            "成员与权限",
            `${members.filter((m) => m.active).length} 位启用成员 · 书籍分组与权限试算`,
            "members",
            <Users />,
          )}
          {item(
            "清理规则",
            `${rules.filter((r) => r.enabled).length} 条启用规则 · 导入与维护`,
            "rules",
            <FileText />,
          )}
        </Panel>
        <Panel>
          <h2>服务与用量</h2>
          {item("分析服务", "模型顺序、连接和额度", "ai", <Cloud />)}
          {item("合成供应商", "供应商账号、音色列表和保存许可", "tts", <Mic2 />)}
          {item("用量与额度", "分析和语音的调用明细与账期", "usage", <SlidersHorizontal />)}
        </Panel>
        <Panel>
          <h2>维护</h2>
          {item("存储空间", `已用 ${used.toFixed(1)} MB · 回收与保护`, "storage", <HardDrive />)}
          {item("运行记录", "播放体验、卡顿诊断、操作审计", "logs", <Activity />)}
        </Panel>
      </>
    );
  } else if (area === "members") {
    title = "成员与权限";
    if (page === "edit") {
      title = id === "new" ? "添加成员" : "编辑成员";
      body = (
        <>
          <Panel>
            <label>
              账号名称
              <Input value={member.name} onChange={(e) => editMember({ ...member, name: e.target.value })} />
            </label>
            <label>
              访问范围
              <Select value={member.scope} onChange={(e) => editMember({ ...member, scope: e.target.value })}>
                <option>全部</option>
                <option>指定</option>
              </Select>
            </label>
            {member.scope === "指定" && (
              <>
                <h2>书籍分组</h2>
                {groups.map((g, i) => (
                  <Tick
                    key={i}
                    checked={member.groups.includes(i)}
                    onChange={(v) =>
                      editMember({
                        ...member,
                        groups: toggle(member.groups, i, v),
                      })
                    }
                  >
                    {g.name}
                  </Tick>
                ))}
                <h2>直接授权</h2>
                {books.map((b, i) => (
                  <Tick
                    key={i}
                    checked={member.books.includes(i)}
                    onChange={(v) =>
                      editMember({
                        ...member,
                        books: toggle(member.books, i, v),
                      })
                    }
                  >
                    {b.name}
                  </Tick>
                ))}
              </>
            )}
            <Tick checked={member.age} onChange={(v) => editMember({ ...member, age: v, unknown: false })}>
              开启年龄限制
            </Tick>
            {member.age && (
              <>
                <label>
                  适龄上限
                  <Select
                    value={member.limit}
                    onChange={(e) => editMember({ ...member, limit: +e.target.value })}
                  >
                    {[6, 12, 16, 18].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </Select>
                </label>
                <Tick checked={member.unknown} onChange={(v) => editMember({ ...member, unknown: v })}>
                  允许未标注适龄的书
                </Tick>
              </>
            )}
            {id === "new" && (
              <label>
                初始口令（示例）
                <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
            )}
          </Panel>
          {results(member)}
          <B
            className="primary"
            disabled={
              !member.name.trim() ||
              members.some((m, i) => m.name === member.name.trim() && (id === "new" || i !== index)) ||
              (id === "new" && password.length < 8)
            }
            onClick={() => {
              setMembers((old) =>
                id === "new"
                  ? [...old, { ...member, name: member.name.trim() }]
                  : old.map((m, i) => (i === index ? { ...member, name: member.name.trim() } : m)),
              );
              finish("保存成员", member.name, "members");
            }}
          >
            保存成员
          </B>
        </>
      );
    } else if (page === "trial") {
      title = "权限试算";
      body = (
        <>
          <Panel>
            <label>
              选择成员
              <Select value={trial} onChange={(e) => setTrial(+e.target.value)}>
                {members.map((m, i) => (
                  <option key={i} value={i}>
                    {m.name}
                  </option>
                ))}
              </Select>
            </label>
          </Panel>
          {results(members[trial] || members[0])}
        </>
      );
    } else if (page === "account") {
      const m = members[index] || members[0];
      title = m.name + " · 账号安全";
      body = (
        <Panel>
          <p>
            {m.active ? "已启用" : "已停用"} · {m.sessions} 个有效会话
          </p>
          <B
            className={m.active ? "danger" : "primary"}
            onClick={() => {
              setMembers((old) =>
                old.map((x, i) => (i === index ? { ...x, active: !m.active, sessions: 0 } : x)),
              );
              log(m.active ? "停用账号并撤销会话" : "启用账号", m.name);
            }}
          >
            {m.active ? "停用并撤销会话" : "启用账号"}
          </B>
          <label>
            新口令（至少 8 字符）
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <B
            className="primary"
            disabled={password.length < 8}
            onClick={() => {
              setMembers((old) => old.map((x, i) => (i === index ? { ...x, sessions: 0 } : x)));
              setPassword("");
              log("重置口令并撤销会话", m.name);
            }}
          >
            重置口令
          </B>
        </Panel>
      );
    } else
      body = (
        <>
          <Panel>
            <div className="spread">
              <h2>成员</h2>
              <B className="text" onClick={() => jump("members/edit/new")}>
                <Plus />
                添加
              </B>
            </div>
            {members.map((m, i) => (
              <div key={i} className="set-item spread">
                <div>
                  <strong>{m.name}</strong>
                  <small>
                    {m.active ? "启用" : "停用"} · {books.filter((_, j) => access(m, j)[0]).length} 本可读
                  </small>
                </div>
                <div className="set-actions">
                  <B className="text" onClick={() => jump(`members/edit/${i}`)}>
                    权限
                  </B>
                  <B onClick={() => jump(`members/account/${i}`)}>账号</B>
                </div>
              </div>
            ))}
          </Panel>
          <Panel>
            <Row title="书籍分组" sub={`${groups.length} 个授权分组`} onClick={() => go("library/groups")} />
            {item("权限试算", "按成员查看命中来源与排除原因", "members/trial/1")}
          </Panel>
        </>
      );
  } else if (area === "rules") {
    title = "清理规则";
    if (page === "edit") {
      title = id === "new" ? "添加清理规则" : "编辑清理规则";
      body = (
        <Panel>
          <label>
            名称
            <Input
              value={rule.name}
              maxLength={80}
              onChange={(e) => editRule({ ...rule, name: e.target.value })}
            />
          </label>
          <label>
            作用位置
            <Select
              value={rule.target}
              onChange={(e) => editRule({ ...rule, target: e.target.value as Rule["target"] })}
            >
              <option value="text">正文</option>
              <option value="title">章标题</option>
            </Select>
          </label>
          <label>
            查找文字
            <Input
              value={rule.find}
              maxLength={300}
              onChange={(e) => editRule({ ...rule, find: e.target.value })}
            />
          </label>
          <label>
            替换为
            <Input
              value={rule.replacement}
              maxLength={1000}
              placeholder="留空即删除"
              onChange={(e) => editRule({ ...rule, replacement: e.target.value })}
            />
          </label>
          <Tick checked={rule.enabled} onChange={(v) => editRule({ ...rule, enabled: v })}>
            启用规则
          </Tick>
          <B
            className="primary"
            disabled={!rule.name.trim() || !rule.find || (id === "new" && rules.length >= 20)}
            onClick={() => {
              setRules((old) =>
                id === "new" ? [...old, rule] : old.map((r, i) => (i === index ? rule : r)),
              );
              finish("保存规则", rule.name, "rules");
            }}
          >
            保存
          </B>
          {id !== "new" && (
            <>
              <B
                disabled={index < 1}
                onClick={() => {
                  setRules((old) => {
                    const next = [...old];
                    [next[index - 1], next[index]] = [next[index], next[index - 1]];
                    return next;
                  });
                  finish("调整规则顺序", rules[index].name, "rules");
                }}
              >
                上移一位
              </B>
              <B
                className="danger"
                onClick={() => {
                  setRules((old) => old.filter((_, i) => i !== index));
                  finish("删除规则", rule.name, "rules");
                }}
              >
                删除规则
              </B>
            </>
          )}
        </Panel>
      );
    } else if (page === "import") {
      title = "导入规则";
      body = (
        <Panel>
          <label>
            选择 JSON 文件
            <Input
              type="file"
              accept=".json,application/json"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) {
                  try {
                    setImportText(await f.text());
                  } catch {
                    setImportText("");
                    notify("读取文件失败");
                  }
                }
              }}
            />
          </label>
          <label>
            或粘贴规则 JSON
            <Textarea rows={9} value={importText} onChange={(e) => setImportText(e.target.value)} />
          </label>
          <small>
            {parsed ? `校验通过 · 将追加 ${parsed.length} 条` : "需为文字替换规则 JSON，合计最多 20 条"}
          </small>
          {parsed?.map((r, i) => (
            <p key={i}>
              {r.name} · {r.find} → {r.replacement || "删除"}
            </p>
          ))}
          <B
            className="primary"
            disabled={!parsed}
            onClick={() => {
              setRules((old) => [...old, ...parsed!]);
              finish("导入规则", `${parsed!.length} 条`, "rules");
            }}
          >
            确认导入
          </B>
        </Panel>
      );
    } else if (page === "test") {
      title = "规则试算";
      const applied = rules.filter((r) => r.enabled && r.target === sampleTarget && r.find);
      const after = applied.reduce((s, r) => s.replaceAll(r.find, () => r.replacement), sample);
      body = (
        <Panel>
          <label>
            作用位置
            <Select
              value={sampleTarget}
              onChange={(e) => {
                setSampleTarget(e.target.value);
                setSample(
                  e.target.value === "title"
                    ? "【正文】第 1 章 晚班船"
                    : "本书由示例站整理\n船靠岸了，她还攥着那封信。",
                );
                setPreview(false);
              }}
            >
              <option value="text">正文</option>
              <option value="title">章标题</option>
            </Select>
          </label>
          <label>
            样例文字
            <Textarea
              rows={4}
              value={sample}
              onChange={(e) => {
                setSample(e.target.value);
                setPreview(false);
              }}
            />
          </label>
          <B className="primary" onClick={() => setPreview(true)}>
            预览清理结果
          </B>
          {preview && (
            <div className="selection">
              <strong>{after === sample ? "无变化" : "清理后"}</strong>
              <pre>{after || "（空）"}</pre>
            </div>
          )}
        </Panel>
      );
    } else
      body = (
        <>
          <Panel>
            <div className="spread">
              <h2>按顺序执行</h2>
              <B className="text" onClick={() => jump("rules/edit/new")}>
                <Plus />
                添加
              </B>
            </div>
            {rules.map((r, i) => (
              <div className="set-item spread" key={i}>
                <B className="set-edit" onClick={() => jump(`rules/edit/${i}`)}>
                  <span>
                    {r.name}
                    <small>
                      {r.target === "text" ? "正文" : "章标题"} · {r.find} → {r.replacement || "删除"}
                    </small>
                  </span>
                  <ChevronRight />
                </B>
                <Tick
                  checked={r.enabled}
                  onChange={(v) => {
                    setRules((old) => old.map((x, j) => (j === i ? { ...x, enabled: v } : x)));
                    log(v ? "启用规则" : "停用规则", r.name);
                  }}
                >
                  {r.enabled ? "启用" : "停用"}
                </Tick>
              </div>
            ))}
          </Panel>
          <Panel>
            {item("规则试算", "查看文字清理前后差异", "rules/test")}
            {item("导入规则", "JSON 校验与追加", "rules/import")}
            <B
              onClick={() => {
                download("cleanup-rules.json", rules);
                log("导出规则", `${rules.length} 条`);
              }}
            >
              导出全部规则
            </B>
          </Panel>
        </>
      );
  } else if (area === "storage") {
    title = "存储空间";
    if (page === "protect") {
      title = "章节保护";
      body = (
        <Panel>
          <h2>{book}</h2>
          {assets
            .filter((a) => !a.removed)
            .map((a) => (
              <div className="set-item spread" key={a.chapter}>
                <span>
                  {chapterTitle(books[0], a.chapter)}
                  <small>
                    {a.reason || (a.pinned ? "手动保护" : "可回收")} · {a.mb.toFixed(1)} MB
                  </small>
                </span>
                <Tick
                  checked={a.pinned}
                  onChange={(v) => {
                    setAssets((old) => old.map((x) => (x.chapter === a.chapter ? { ...x, pinned: v } : x)));
                    log(v ? "手动保护章节" : "解除手动保护", chapterTitle(books[0], a.chapter));
                  }}
                >
                  保留
                </Tick>
              </div>
            ))}
          <small>当前播放、回退、预取、传输保护由会话决定。</small>
        </Panel>
      );
    } else if (page === "reclaim") {
      title = "回收预览";
      body = (
        <Panel>
          <p>回收已离开的冷章音频，回听时按需补齐。正文和分析保留。</p>
          {eligible.map((a) => (
            <Tick
              key={a.chapter}
              checked={selected.includes(a.chapter)}
              onChange={(v) => setSelected(toggle(selected, a.chapter, v))}
            >
              {book} · {chapterTitle(books[0], a.chapter)} · {a.mb.toFixed(1)} MB
            </Tick>
          ))}
          <div className="selection">
            选中 {reclaim.length} 章 · 预计释放 {sum(reclaim)} MB
          </div>
          <small>
            已排除 {assets.filter((a) => !a.removed && (a.pinned || a.reason)).length} 个受保护章节。
          </small>
          <B
            className="primary red"
            disabled={!reclaim.length}
            onClick={() => {
              setAssets((old) =>
                old.map((a) => (reclaim.some((r) => r.chapter === a.chapter) ? { ...a, removed: true } : a)),
              );
              finish("回收音频", `${reclaim.length} 章 · ${sum(reclaim)} MB`, "storage");
            }}
          >
            确认回收
          </B>
        </Panel>
      );
    } else if (page === "policy") {
      title = "空间水位";
      body = (
        <Panel>
          <label>
            触发回收水位（%）
            <Input
              type="number"
              min={50}
              max={95}
              value={threshold}
              onChange={(e) => setThreshold(+e.target.value)}
            />
          </label>
          <p>达到水位后优先回收可重建的冷章音频，保护活跃播放范围。</p>
          <B
            className="primary"
            disabled={!Number.isInteger(threshold) || threshold < 50 || threshold > 95}
            onClick={() => {
              setWater(threshold);
              finish("保存空间水位", `${threshold}%`, "storage");
            }}
          >
            保存水位
          </B>
        </Panel>
      );
    } else
      body = (
        <>
          <Panel>
            <div className="spread">
              <h2>已用 {used.toFixed(1)} MB</h2>
              <small>容量 100 MB</small>
            </div>
            <meter min={0} max={100} low={water - 10} high={water} optimum={0} value={used} />
            <dl>
              <dt>正文、分析及其他</dt>
              <dd>48 MB</dd>
              <dt>章节音频</dt>
              <dd>{sum(assets.filter((a) => !a.removed))} MB</dd>
              <dt>可回收</dt>
              <dd>{sum(eligible)} MB</dd>
            </dl>
            <B className="primary" onClick={() => jump("storage/reclaim")}>
              预览回收
            </B>
          </Panel>
          <Panel>
            {item(
              "章节保护",
              `${assets.filter((a) => !a.removed && (a.reason || a.pinned)).length} 章受保护`,
              "storage/protect",
            )}
            {item("空间水位", `达到 ${water}% 触发回收`, "storage/policy")}
          </Panel>
        </>
      );
  } else {
    title = "运行记录";
    if (page === "live") {
      title = "实时播放";
      body = (
        <Panel>
          <div className="spread">
            <h2>最近上报</h2>
            <B
              onClick={() => {
                setCheckedAt(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
                notify("已刷新会话快照");
              }}
            >
              刷新
            </B>
          </div>
          <small>查询于 {checkedAt} · 上报快照 09:32:08</small>
          <h2>林秋 · {book}</h2>
          <dl>
            <dt>播放位置</dt>
            <dd>{chapterTitle(books[0], 150)} · 03:42</dd>
            <dt>播放模式</dt>
            <dd>分角色 · 1.2×</dd>
            <dt>客户端连续缓冲</dt>
            <dd>8 秒</dd>
            <dt>服务端连续库存</dt>
            <dd>52 秒</dd>
            <dt>累计卡顿</dt>
            <dd>1 次 · 2.17 秒</dd>
          </dl>
          {item("查看收听会话", "关联卡顿与时间线", "logs/session/0")}
          {item("查看保护范围", "播放、回退和传输保护", "storage/protect")}
        </Panel>
      );
    } else if (page === "sessions") {
      title = "收听记录";
      body = (
        <Panel>
          <label>
            筛选读者或书名
            <Input value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {["林秋", "小满"]
            .filter((name) => (name + book).includes(query))
            .map((name) =>
              item(
                name,
                `${book} · ${name === "林秋" ? "42 分钟 · 卡顿 1 次" : "18 分钟 · 无卡顿"}`,
                `logs/session/${name === "林秋" ? 0 : 1}`,
              ),
            )}
        </Panel>
      );
    } else if (page === "session") {
      title = "收听详情";
      body = (
        <Panel>
          <h2>
            {index === 0 ? "林秋" : "小满"} · {book}
          </h2>
          <dl>
            <dt>模式</dt>
            <dd>分角色</dd>
            <dt>首声</dt>
            <dd>{index === 0 ? "0.8" : "0.5"} 秒</dd>
            <dt>实播</dt>
            <dd>{index === 0 ? 42 : 18} 分钟</dd>
          </dl>
          {(index === 0
            ? [
                "09:00 · 起播",
                `09:31 · 进入${chapterTitle(books[0], 150)}`,
                "09:32 · 等待 2.17 秒",
                "09:43 · 主动停止",
              ]
            : ["08:00 · 起播", "08:18 · 主动停止"]
          ).map((s) => (
            <p key={s} className="set-item">
              {s}
            </p>
          ))}
          {index === 0 && item("跨章卡顿 · 2.17 秒", "已恢复 · 关联请求 Q-021", "logs/incident")}
          <B
            onClick={() => {
              download("listening-session.json", {
                reader: index === 0 ? "林秋" : "小满",
                book,
                minutes: index === 0 ? 42 : 18,
                firstAudioSeconds: index === 0 ? 0.8 : 0.5,
                stalls: index === 0 ? 1 : 0,
                waitSeconds: index === 0 ? 2.17 : 0,
              });
              notify("已导出会话摘要");
            }}
          >
            导出会话摘要
          </B>
        </Panel>
      );
    } else if (page === "incident") {
      title = "卡顿诊断";
      body = (
        <Panel>
          <h2>跨章等待 2.17 秒</h2>
          <small>
            {book} · {chapterTitle(books[0], 150)} · 林秋 · 09:32
          </small>
          <dl>
            <dt>预取时剩余缓冲</dt>
            <dd>3.00 秒</dd>
            <dt>库存查询</dt>
            <dd>0.12 秒</dd>
            <dt>排队及合成</dt>
            <dd>4.80 秒</dd>
            <dt>交付及起播</dt>
            <dd>0.25 秒</dd>
          </dl>
          <div className="set-timing">
            <span style={{ width: "58%" }}>可播 3s</span>
            <span>等待 2.17s</span>
          </div>
          <p>直接观测：下一章缺货，预取后 5.17 秒起播。可能受合成排队影响，已自动恢复。</p>
          {item("关联收听会话", "Q-021 · 09:32", "logs/session/0")}
          <B
            className="primary"
            disabled={reviewed}
            onClick={() => {
              setReviewed(true);
              log("标记诊断已阅", "Q-021");
            }}
          >
            {reviewed ? "已阅" : "标记已阅"}
          </B>
        </Panel>
      );
    } else if (page === "audit") {
      title = "操作审计";
      const matches = audit.filter((a) => (a.action + a.detail).includes(query));
      body = (
        <Panel>
          <label>
            搜索操作或对象
            <Input value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {matches.map((a, i) => (
            <div className="set-item" key={i}>
              <strong>{a.action}</strong>
              <small>
                管理员 · {a.time} · {a.detail}
              </small>
            </div>
          ))}
          {!matches.length && <p>没有匹配记录。</p>}
          <B
            onClick={() => {
              download("audit.json", matches);
              notify(`已导出 ${matches.length} 条记录`);
            }}
          >
            导出当前记录
          </B>
        </Panel>
      );
    } else
      body = (
        <>
          <Panel>
            <h2>今日播放体验</h2>
            <small>UTC · 2 个会话 · 覆盖率 100%</small>
            <div className="set-metrics">
              <div>
                <strong>60 分钟</strong>
                <small>实播</small>
              </div>
              <div>
                <strong>0.8 秒</strong>
                <small>首声 P95</small>
              </div>
              <div>
                <strong>1 次/小时</strong>
                <small>卡顿</small>
              </div>
              <div>
                <strong>2.17 秒/小时</strong>
                <small>等待</small>
              </div>
            </div>
            {item("实时播放", "最近会话快照 · 缓冲与库存", "logs/live")}
            {item("收听记录", "2 个会话 · 起播与结束时间线", "logs/sessions")}
            {item("卡顿诊断", `1 次跨章等待 · ${reviewed ? "已阅" : "待阅"}`, "logs/incident")}
          </Panel>
          <Panel>{item("操作审计", `${audit.length} 条记录 · 账号、规则、回收`, "logs/audit")}</Panel>
        </>
      );
  }
  return (
    <section className="settings-module">
      <header>
        <h1>{title}</h1>
      </header>
      {body}
    </section>
  );
}

export const pages: [string, string, string, string, string][] = [
  ["settings", "设置", "底栏", "三组入口", "服务页由独立模块提供"],
  ["settings/members", "成员与权限", "设置", "权限与账号分开", "添加、编辑、停启"],
  ["settings/members/edit/new", "添加成员", "成员 / 添加", "同屏表单与试算", "模拟口令与授权"],
  ["settings/members/edit/1", "编辑成员", "成员 / 权限", "即时预览", "直接与分组授权、年龄"],
  ["settings/members/account/0", "账号安全", "成员 / 账号", "两项操作", "重置口令与停用撤销会话"],
  ["settings/members/trial/1", "权限试算", "成员 / 权限试算", "逐书给出原因", "上架、范围与年龄交集"],
  ["settings/rules", "清理规则", "设置", "直接启停", "维护与文件导出"],
  ["settings/rules/edit/0", "编辑规则", "规则 / 规则名称", "单条编辑", "文字替换与删除"],
  ["settings/rules/edit/new", "添加规则", "规则 / 添加", "单条表单", "正文或标题"],
  ["settings/rules/test", "规则试算", "规则 / 试算", "输入后查看结果", "顺序替换"],
  ["settings/rules/import", "导入规则", "规则 / 导入", "校验后确认", "JSON 追加，文字规则"],
  ["settings/storage", "存储空间", "设置", "空间总量与可回收量", "样例章节音频"],
  ["settings/storage/protect", "章节保护", "存储 / 保护", "逐章保留", "会话保护与手动保护"],
  ["settings/storage/reclaim", "回收预览", "存储 / 预览回收", "核对后确认", "排除保护，释放空间"],
  ["settings/storage/policy", "空间水位", "存储 / 水位", "单项设置", "触发水位模拟"],
  ["settings/logs", "运行记录", "设置", "概览直达详情", "模拟体验指标"],
  ["settings/logs/live", "实时播放", "运行记录 / 实时播放", "刷新快照与下钻", "缓冲、库存、会话保护"],
  ["settings/logs/sessions", "收听记录", "运行记录 / 收听记录", "读者书名筛选", "会话列表"],
  ["settings/logs/session/0", "收听详情", "收听记录 / 林秋", "时间线", "卡顿关联"],
  ["settings/logs/session/1", "正常收听详情", "收听记录 / 小满", "时间线", "无异常会话"],
  ["settings/logs/incident", "卡顿诊断", "运行记录 / 卡顿诊断", "证据与耗时", "已阅与关联会话"],
  ["settings/logs/audit", "操作审计", "运行记录 / 操作审计", "搜索及导出", "本模块操作元数据"],
];
