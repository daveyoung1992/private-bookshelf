import { WindowRows } from "./window-rows";
import { chapterTitle } from "./titles";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Button as B,
  Input,
  Select,
  Checkbox,
  Disclosure,
  DisclosureButton,
  DisclosurePanel,
  Textarea,
} from "@headlessui/react";
import {
  Activity,
  Check,
  ChevronRight,
  ChevronDown,
  Cloud,
  FileText,
  HardDrive,
  Mic2,
  Plus,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import type { Book, Props } from "./types";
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
  return <div className="set-panel">{children}</div>;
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
    <Disclosure as="div" className="set-options" defaultOpen={defaultOpen}>
      <DisclosureButton className="set-disclosure">
        {title}
        <ChevronDown />
      </DisclosureButton>
      <DisclosurePanel className="set-option-body">{children}</DisclosurePanel>
    </Disclosure>
  );
}
function useDraft<T>(key: string, initial: T, baseline: string) {
  const [stored, setStored] = useDemo<{ baseline: string; value: T } | null>(key, null);
  const value = stored?.baseline === baseline ? stored.value : initial;
  useLayoutEffect(() => {
    if (stored && stored.baseline !== baseline) setStored(null);
  }, [stored, baseline]);
  return [value, (next: T) => setStored({ baseline, value: next }), () => setStored(null)] as const;
}

export function Section(props: Props) {
  return <Settings key={props.route.join("/")} {...props} />;
}
function Settings({ route, go, books }: Props) {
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
    { chapter: 146, mb: 6.2, reason: "", removed: false },
    { chapter: 147, mb: 6.4, reason: "", removed: false },
    ...[148, 149, 150, 151, 152].map((chapter, i) => ({
      chapter,
      mb: 6.4 + i / 10,
      reason: ["回退窗口", "回退窗口", "正在收听", "即将播放", "传输中"][i],
      removed: false,
    })),
  ]);
  const storedAssets = assets.filter((a) => !a.removed);
  const eligible = storedAssets.filter((a) => !a.reason);
  const protectedAssets = storedAssets.filter((a) => a.reason);
  const [water, setWater] = useDemo("settings.water", 85);
  const [audit, setAudit] = useDemo("settings.audit", [
    { time: "今天 09:18", action: "更新书籍授权", detail: "小满 · 家庭书单" },
    { time: "今天 08:40", action: "回收临时文件", detail: "12 MB" },
  ]);
  const [reviewed, setReviewed] = useDemo("settings.reviewed", false);
  const draftKey = `settings.draft.${area}.${page}.${id ?? ""}`;
  const memberInitial = members[index] && id !== "new" ? members[index] : emptyMember;
  const { active: _active, sessions: _sessions, ...permissions } = memberInitial;
  const memberBase = JSON.stringify([permissions, groups.map((g) => g.name)]);
  const [member, writeMember, resetMember] = useDraft(`${draftKey}.member`, memberInitial, memberBase);
  const ruleInitial = rules[index] && id !== "new" ? rules[index] : emptyRule;
  const [rule, writeRule, resetRule] = useDraft(`${draftKey}.rule`, ruleInitial, JSON.stringify(ruleInitial));
  const [query, setQuery] = useDemo(`${draftKey}.query`, "");
  const [sample, setSample] = useDemo(
    "settings.draft.rules.test.sample",
    "本书由示例站整理\n船靠岸了，她还攥着那封信。",
  );
  const [sampleTarget, setSampleTarget] = useDemo("settings.draft.rules.test.target", "text");
  const [importText, setImportText] = useDemo(
    "settings.draft.rules.import.text",
    JSON.stringify(seedRules, null, 2),
  );
  const [password, setPassword] = useState("");
  const [threshold, setThreshold, resetThreshold] = useDraft(
    "settings.draft.water",
    String(water),
    String(water),
  );
  const [selected, setSelected] = useDemo<number[]>(
    "settings.draft.reclaim",
    eligible.map((a) => a.chapter),
  );
  const [trial, setTrial] = useDemo(`${draftKey}.trial`, index);
  const [preview, setPreview] = useDemo("settings.draft.rules.test.preview", true);
  const [checkedAt, setCheckedAt] = useDemo("settings.logs.checkedAt", "09:32:10");
  const [feedback, setFeedback] = useState<{ target: string; message: string } | null>(null);
  const [listFeedback, setListFeedback] = useDemo("settings.rules.feedback", "");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [reading, setReading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const fileRead = useRef(0);
  useLayoutEffect(
    () => () => {
      fileRead.current++;
    },
    [],
  );
  const editMember = (next: Member) => {
    writeMember(next);
    setFeedback(null);
  };
  const editRule = (next: Rule) => {
    writeRule(next);
    setFeedback(null);
    setConfirmDelete(false);
  };
  const status = (target: string) =>
    feedback?.target === target && (
      <small className="set-feedback" role="status">
        {feedback.message}
      </small>
    );
  const log = (action: string, detail: string, target = "save") => {
    setAudit((old) => [
      {
        time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
        action,
        detail,
      },
      ...old,
    ]);
    setFeedback({ target, message: `${action}成功` });
  };
  const returnToRules = (action: string, detail: string) => {
    log(action, detail);
    setListFeedback(`${action}成功`);
    resetRule();
    jump("rules");
  };
  const access = (m: Member, i: number) => {
    const sources = [
      m.books.includes(i) ? "直接授权" : "",
      ...groups.filter((g, j) => m.groups.includes(j) && g.books.includes(i)).map((g) => g.name),
    ].filter(Boolean);
    if (!m.active) return [false, "账号已停用"] as const;
    if (!books[i].enabled || books[i].deleted) return [false, "书籍未上架"] as const;
    if (m.scope !== "全部" && !sources.length) return [false, "未获授权"] as const;
    const age = (books[i] as Book & { age?: string }).age;
    const minimum = age === undefined ? ages[i] : age === "" ? null : Number(age);
    if (m.age && (minimum == null ? !m.unknown : minimum > m.limit))
      return [false, minimum == null ? "未标注适龄" : `适龄 ${minimum}+，超过上限`] as const;
    return [true, m.scope === "全部" ? "全部上架书" : sources.join("、")] as const;
  };
  const results = (m: Member, heading = true) => (
    <Panel>
      {heading && (
        <div className="spread">
          <h2>实际可读书目</h2>
          <small>
            {books.filter((_, i) => access(m, i)[0]).length} / {books.length} 本
          </small>
        </div>
      )}
      <WindowRows
        id={"access/" + m.name}
        items={books}
        space={324}
        height={80}
        render={(b, i) => {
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
        }}
      />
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
  const reclaim = eligible.filter((a) => selected.includes(a.chapter));
  const sum = (items: Asset[]) => items.reduce((n, a) => n + a.mb, 0).toFixed(1);
  const used = Number(sum(storedAssets)) + 48;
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
    if (page === "edit" && id !== "new" && !members[index]) {
      body = (
        <Panel>
          <p>成员已移除</p>
          <B onClick={() => jump("members")}>返回成员</B>
        </Panel>
      );
    } else if (page === "edit") {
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
          </Panel>
          {member.scope === "指定" && (
            <Panel>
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
              <Options
                title={`直接授权 · ${member.books.filter((i) => books[i] && !books[i].deleted).length} 本`}
                defaultOpen={member.books.length > 0}
              >
                <WindowRows
                  id={"permission/" + index}
                  items={books.flatMap((b, i) => (b.deleted ? [] : [{ b, i }]))}
                  space={308}
                  height={56}
                  render={({ b, i }) => (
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
                  )}
                />
              </Options>
            </Panel>
          )}
          <Panel>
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
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setFeedback(null);
                  }}
                />
              </label>
            )}
          </Panel>
          <Options
            title={`实际可读书目 · ${books.filter((_, i) => access(member, i)[0]).length} / ${books.length} 本`}
          >
            {results(member, false)}
          </Options>
          <B
            className="primary"
            disabled={
              !member.name.trim() ||
              members.some((m, i) => m.name === member.name.trim() && (id === "new" || i !== index)) ||
              (id === "new" && password.length < 8)
            }
            onClick={() => {
              const saved = {
                ...member,
                name: member.name.trim(),
                books: member.books.filter((i) => books[i] && !books[i].deleted),
                groups: member.groups.filter((i) => !!groups[i]),
              };
              setMembers((old) =>
                id === "new"
                  ? [...old, saved]
                  : old.map((m, i) =>
                      i === index ? { ...m, ...saved, active: m.active, sessions: m.sessions } : m,
                    ),
              );
              resetMember();
              setPassword("");
              log("保存成员", saved.name);
            }}
          >
            保存成员
          </B>
          {status("save")}
          {member !== memberInitial && (
            <B
              className="text"
              onClick={() => {
                resetMember();
                setPassword("");
                setFeedback(null);
              }}
            >
              放弃草稿
            </B>
          )}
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
    } else if (page === "account" && !members[index]) {
      body = (
        <Panel>
          <p>成员已移除</p>
          <B onClick={() => jump("members")}>返回成员</B>
        </Panel>
      );
    } else if (page === "account") {
      const m = members[index];
      title = m.name + " · 账号安全";
      const changeAccount = () => {
        setMembers((old) => old.map((x, i) => (i === index ? { ...x, active: !m.active, sessions: 0 } : x)));
        setConfirmDisable(false);
        setPassword("");
        log(m.active ? "停用账号并撤销会话" : "启用账号", m.name, "account");
      };
      body = (
        <>
          <Panel>
            <p>
              {m.active ? "已启用" : "已停用"} · {m.sessions} 个有效会话
            </p>
            <B
              className={m.active ? "danger" : "primary"}
              onClick={() => (m.active ? setConfirmDisable(true) : changeAccount())}
            >
              {m.active ? "停用并撤销会话" : "启用账号"}
            </B>
            {confirmDisable && m.active && (
              <>
                <p>
                  停用「{m.name}」并撤销 {m.sessions} 个有效会话？
                </p>
                <B className="primary red" onClick={changeAccount}>
                  确认停用并撤销会话
                </B>
                <B onClick={() => setConfirmDisable(false)}>取消</B>
              </>
            )}
            {status("account")}
          </Panel>
          <Panel>
            <label>
              新口令（至少 8 字符）
              <Input
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setFeedback(null);
                  setConfirmDisable(false);
                }}
              />
            </label>
            <B
              className="primary"
              disabled={password.length < 8}
              onClick={() => {
                setMembers((old) => old.map((x, i) => (i === index ? { ...x, sessions: 0 } : x)));
                setPassword("");
                log("重置口令并撤销会话", m.name, "credential");
              }}
            >
              重置口令
            </B>
            {status("credential")}
          </Panel>
        </>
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
    if (page === "edit" && id !== "new" && !rules[index]) {
      body = (
        <Panel>
          <p>规则已移除</p>
          <B onClick={() => jump("rules")}>返回清理规则</B>
        </Panel>
      );
    } else if (page === "edit") {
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
              resetRule();
              setConfirmDelete(false);
              log("保存规则", rule.name);
            }}
          >
            保存
          </B>
          {status("save")}
          {rule !== ruleInitial && (
            <B
              className="text"
              onClick={() => {
                resetRule();
                setFeedback(null);
                setConfirmDelete(false);
              }}
            >
              放弃草稿
            </B>
          )}
          {id !== "new" && (
            <Options title="规则管理">
              {rule !== ruleInitial && <small>请先保存或放弃草稿，再调整顺序或删除。</small>}
              <B
                disabled={index < 1 || rule !== ruleInitial}
                onClick={() => {
                  setRules((old) => {
                    const next = [...old];
                    [next[index - 1], next[index]] = [next[index], next[index - 1]];
                    return next;
                  });
                  returnToRules("调整规则顺序", rules[index].name);
                }}
              >
                上移一位
              </B>
              <B className="danger" disabled={rule !== ruleInitial} onClick={() => setConfirmDelete(true)}>
                删除规则
              </B>
              {confirmDelete && rule === ruleInitial && (
                <>
                  <p>删除「{rule.name}」？</p>
                  <B
                    className="primary red"
                    onClick={() => {
                      setRules((old) => old.filter((_, i) => i !== index));
                      returnToRules("删除规则", rule.name);
                    }}
                  >
                    确认删除规则
                  </B>
                  <B onClick={() => setConfirmDelete(false)}>取消</B>
                </>
              )}
            </Options>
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
                if (!f) return;
                e.target.value = "";
                const request = ++fileRead.current;
                setReading(true);
                setReadFailed(false);
                setFeedback({ target: "import", message: "正在读取文件…" });
                try {
                  const text = await f.text();
                  if (fileRead.current !== request || decodeURI(location.hash.slice(1)) !== route.join("/"))
                    return;
                  setImportText(text);
                  setFeedback(null);
                } catch {
                  if (fileRead.current === request) {
                    setReadFailed(true);
                    setFeedback({ target: "import", message: "读取文件失败" });
                  }
                } finally {
                  if (fileRead.current === request) setReading(false);
                }
              }}
            />
          </label>
          <label>
            或粘贴规则 JSON
            <Textarea
              rows={9}
              value={importText}
              onChange={(e) => {
                fileRead.current++;
                setReading(false);
                setReadFailed(false);
                setImportText(e.target.value);
                setFeedback(null);
              }}
            />
          </label>
          <small>
            {parsed ? `校验通过 · 将追加 ${parsed.length} 条` : "需为文字替换规则 JSON，合计最多 20 条"}
          </small>
          {parsed && (
            <div className="set-preview" aria-label="导入预览">
              {parsed.map((r, i) => (
                <p key={i}>
                  {r.name} · {r.find} → {r.replacement || "删除"}
                </p>
              ))}
            </div>
          )}
          <B
            className="primary"
            disabled={reading || readFailed || !parsed}
            onClick={() => {
              if (!parsed) return;
              setRules((old) => [...old, ...parsed]);
              setImportText("");
              log("导入规则", `${parsed.length} 条`, "import");
            }}
          >
            确认导入
          </B>
          {status("import")}
          {readFailed && (
            <B
              className="text"
              onClick={() => {
                setReadFailed(false);
                setFeedback(null);
              }}
            >
              继续使用已录入 JSON
            </B>
          )}
          {importText && (
            <B
              className="text"
              onClick={() => {
                fileRead.current++;
                setReading(false);
                setReadFailed(false);
                setImportText("");
                setFeedback(null);
              }}
            >
              放弃草稿
            </B>
          )}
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
            {listFeedback && (
              <small className="set-feedback" role="status">
                {listFeedback}
              </small>
            )}
            {rules.map((r, i) => (
              <div className="set-item" key={i}>
                <div className="spread">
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
                      setListFeedback("");
                      log(v ? "启用规则" : "停用规则", r.name, `rule-${i}`);
                    }}
                  >
                    {r.enabled ? "启用" : "停用"}
                  </Tick>
                </div>
                {status(`rule-${i}`)}
              </div>
            ))}
          </Panel>
          <Panel>
            {item("规则试算", "查看文字清理前后差异", "rules/test")}
            {item("导入规则", "JSON 校验与追加", "rules/import")}
            <Options title="更多规则操作">
              <B
                onClick={() => {
                  download("cleanup-rules.json", rules);
                  log("导出规则", `${rules.length} 条`, "export");
                }}
              >
                导出全部规则
              </B>
              {status("export")}
            </Options>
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
          <small>
            系统按播放会话自动保护正在播放、回退窗口内、已预取及传输中的章节音频。保护期间会从回收预览中排除。
          </small>
          {protectedAssets.map((a) => (
            <div className="set-item" key={a.chapter}>
              <span>
                {chapterTitle(books[0], a.chapter)}
                <small>
                  {a.reason} · {a.mb.toFixed(1)} MB
                </small>
              </span>
            </div>
          ))}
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
          <small>已排除 {protectedAssets.length} 个受系统自动保护的章节。</small>
          <B
            className="primary red"
            disabled={!reclaim.length}
            onClick={() => {
              setAssets((old) =>
                old.map((a) =>
                  !a.removed && !a.reason && reclaim.some((r) => r.chapter === a.chapter)
                    ? { ...a, removed: true }
                    : a,
                ),
              );
              setSelected([]);
              log("回收音频", `${reclaim.length} 章 · ${sum(reclaim)} MB`);
            }}
          >
            确认回收
          </B>
          {status("save")}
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
              onChange={(e) => {
                setThreshold(e.target.value);
                setFeedback(null);
              }}
            />
          </label>
          <p>达到水位后优先回收可重建的冷章音频，保护活跃播放范围。</p>
          <B
            className="primary"
            disabled={
              !Number.isInteger(Number(threshold)) || Number(threshold) < 50 || Number(threshold) > 95
            }
            onClick={() => {
              setWater(Number(threshold));
              resetThreshold();
              log("保存空间水位", `${threshold}%`);
            }}
          >
            保存水位
          </B>
          {status("save")}
          {threshold !== String(water) && (
            <B
              className="text"
              onClick={() => {
                resetThreshold();
                setFeedback(null);
              }}
            >
              放弃草稿
            </B>
          )}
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
              <dd>{sum(storedAssets)} MB</dd>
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
              `${protectedAssets.length} 章由系统自动保护`,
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
                setFeedback({ target: "refresh", message: "已刷新会话快照" });
              }}
            >
              刷新
            </B>
          </div>
          <small>查询于 {checkedAt} · 上报快照 09:32:08</small>
          {status("refresh")}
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
              setFeedback({ target: "export", message: "已导出会话摘要" });
            }}
          >
            导出会话摘要
          </B>
          {status("export")}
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
          {status("save")}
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
              setFeedback({ target: "export", message: `已导出 ${matches.length} 条记录` });
            }}
          >
            导出当前记录
          </B>
          {status("export")}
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
  ["settings/storage/protect", "章节保护", "存储 / 章节保护", "只读查看自动保护范围及原因", "播放、回退、预取、传输"],
  ["settings/storage/reclaim", "回收预览", "存储 / 预览回收", "勾选并核对后确认", "排除系统自动保护的章节"],
  ["settings/storage/policy", "空间水位", "存储 / 水位", "单项设置", "触发水位模拟"],
  ["settings/logs", "运行记录", "设置", "概览直达详情", "模拟体验指标"],
  ["settings/logs/live", "实时播放", "运行记录 / 实时播放", "刷新快照与下钻", "缓冲、库存、会话保护"],
  ["settings/logs/sessions", "收听记录", "运行记录 / 收听记录", "读者书名筛选", "会话列表"],
  ["settings/logs/session/0", "收听详情", "收听记录 / 林秋", "时间线", "卡顿关联"],
  ["settings/logs/session/1", "正常收听详情", "收听记录 / 小满", "时间线", "无异常会话"],
  ["settings/logs/incident", "卡顿诊断", "运行记录 / 卡顿诊断", "证据与耗时", "已阅与关联会话"],
  ["settings/logs/audit", "操作审计", "运行记录 / 操作审计", "搜索及导出", "本模块操作元数据"],
];
