import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button as B, Input, Select, Checkbox } from "@headlessui/react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import type { Props } from "./types";
import { useDemo } from "./demo";

type Kind = "ai" | "tts";
type Account = {
  id: string;
  kind: Kind;
  name: string;
  provider: string;
  target: string;
  model: string;
  quotaTarget: string;
  local: boolean;
  enabled: boolean;
  credential: string;
  tested: string;
  parallel: number;
  reserve: number;
  billing: string;
  free: boolean;
  storage: boolean;
  tags: string[];
  source: string;
  quotaCredential: string;
  limit: number;
  read: string;
  catalog: string;
};
type Model = { account: string; name: string; enabled: boolean };
type Call = {
  id: string;
  account: string;
  model: string;
  at: string;
  amount: number;
  output?: number;
  book: number;
  source: string;
  status: string;
  group?: string;
};
const month = "2026-06";
const initial = (id: string, kind: Kind, name: string, provider: string): Account => ({
  id,
  kind,
  name,
  provider,
  target: provider === "Azure Speech" ? "demo-east" : "https://demo.example.invalid/v1",
  model: "demo-speech-standard",
  quotaTarget: "https://quota.example.invalid/usage",
  local: false,
  enabled: true,
  credential: "demo-key-a",
  tested: "连通 · 186 ms · 06-18 09:20",
  parallel: 4,
  reserve: 10000,
  billing: "套餐",
  free: false,
  storage: true,
  tags: ["普通话", "自然"],
  source: kind === "ai" ? "用量网关" : provider === "Azure Speech" ? "Azure Monitor" : "供应商官方",
  quotaCredential: "demo-read-only",
  limit: 500000,
  read: "06-18 09:20",
  catalog: "06-18 09:20",
});
const sample = [
  initial("ai-1", "ai", "示例分析主账号", "OpenAI 兼容"),
  initial("ai-2", "ai", "示例分析备用", "OpenAI 兼容"),
  initial("tts-1", "tts", "示例语音套餐", "Azure Speech"),
  initial("tts-2", "tts", "示例语音备用", "Fish Audio"),
];
const catalogNames = ["demo-text-fast", "demo-text-pro", "demo-text-lite"];
const initialModels: Model[] = [
  { account: "ai-1", name: catalogNames[0], enabled: true },
  { account: "ai-2", name: catalogNames[1], enabled: true },
];
const initialCalls: Call[] = [
  {
    id: "a101",
    account: "ai-1",
    model: catalogNames[0],
    at: `${month}-18 09:24`,
    amount: 12480,
    output: 1820,
    book: 0,
    source: "章节分析",
    status: "成功",
  },
  {
    id: "t102",
    account: "tts-1",
    model: "青川",
    at: `${month}-18 09:26`,
    amount: 864,
    book: 0,
    source: "后台生产",
    status: "成功",
    group: "沉稳男声",
  },
  {
    id: "t103",
    account: "tts-2",
    model: "小禾",
    at: `${month}-18 09:29`,
    amount: 126,
    book: 0,
    source: "即时朗读",
    status: "结果未知",
    group: "青年女声",
  },
  {
    id: "t104",
    account: "tts-1",
    model: "青川",
    at: "2026-05-28 14:08",
    amount: 1200,
    book: 0,
    source: "后台生产",
    status: "成功",
  },
];
const root = (kind: Kind) => `settings/${kind}`;
const ap = (a: Account) => `${root(a.kind)}/account/${a.id}`;
const up = (id: string) => `settings/usage/account/${id}`;
const n = (value: number) => value.toLocaleString("zh-CN");
const now = () => `${month}-18 ${new Date().toISOString().slice(11, 16)}`;
function Row({ title, sub, onClick }: { title: string; sub?: string; onClick: () => void }) {
  return (
    <B className="row" onClick={onClick}>
      <span>
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </span>
      <ChevronRight />
    </B>
  );
}
function Choices({
  label,
  name,
  value,
  options,
}: {
  label: string;
  name: string;
  value: string;
  options: string[];
}) {
  return (
    <label>
      {label}
      <Select name={name} defaultValue={value}>
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </Select>
    </label>
  );
}
function Flag({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Checkbox className="check" checked={checked} onChange={onChange}>
      <i>{checked && <Check />}</i>
      {label}
    </Checkbox>
  );
}
function Panel({ children }: { children: ReactNode }) {
  return <div className="box pad pv-panel">{children}</div>;
}

function FeedbackButton({
  label,
  pending,
  success,
  failure,
  disabled,
  run,
}: {
  label: string;
  pending: string;
  success: string;
  failure: string;
  disabled?: boolean;
  run: () => boolean;
}) {
  const [phase, setPhase] = useState<"idle" | "pending" | "success" | "failure">("idle");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const Icon = { idle: RefreshCw, pending: LoaderCircle, success: Check, failure: TriangleAlert }[phase];
  const text = { idle: label, pending, success, failure }[phase];
  return (
    <B
      className="pv-feedback-button"
      data-phase={phase}
      disabled={disabled}
      aria-disabled={phase === "pending" || disabled || undefined}
      aria-busy={phase === "pending"}
      onClick={() => {
        if (phase === "pending" || disabled) return;
        window.clearTimeout(timer.current);
        setPhase("pending");
        timer.current = window.setTimeout(() => {
          setPhase(run() ? "success" : "failure");
          timer.current = window.setTimeout(() => setPhase("idle"), 2600);
        }, 700);
      }}
    >
      <Icon aria-hidden="true" />
      <span aria-live="polite">{text}</span>
    </B>
  );
}

function AccountForm({
  account,
  kind,
  save,
  isNew,
}: {
  account: Account;
  kind: Kind;
  save: (a: Account) => void;
  isNew: boolean;
}) {
  const [provider, setProvider] = useState(account.provider);
  const [local, setLocal] = useState(account.local);
  const [storage, setStorage] = useState(account.storage);
  const [free, setFree] = useState(account.free);
  const allowsLocal = kind === "ai" || provider === "Qwen TTS" || provider === "Mock";
  const targets =
    provider === "Azure Speech"
      ? ["demo-east", "demo-west"]
      : ["https://demo.example.invalid/v1", "https://backup.example.invalid/v1"];
  return (
    <form
      className="box pad pv-panel pair"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const text = (key: string) => String(f.get(key) || "");
        const target = text("target") || account.target;
        save({
          ...account,
          name: text("name").trim(),
          provider,
          target,
          local: allowsLocal && local,
          model: text("model") || account.model,
          storage,
          free,
          parallel: Number(f.get("parallel")) || account.parallel,
          reserve: Number(f.get("reserve") ?? account.reserve),
          billing: text("billing") || account.billing,
          ...(isNew || target !== account.target || provider !== account.provider || local !== account.local
            ? { tested: "尚未测试", credential: "未授权" }
            : {}),
        });
      }}
    >
      <small>示例账号 ID　{account.id}</small>
      <label>
        账号名称
        <Input name="name" required maxLength={36} defaultValue={account.name} />
      </label>
      {kind === "tts" && (
        <label>
          供应商
          <Select value={provider} disabled={!isNew} onChange={(e) => setProvider(e.target.value)}>
            {["Azure Speech", "Fish Audio", "Speechify", "Qwen TTS", "Mock"].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </Select>
        </label>
      )}
      <Choices
        key={provider}
        label={provider === "Azure Speech" ? "示例区域" : "服务地址"}
        name="target"
        value={targets.includes(account.target) ? account.target : targets[0]}
        options={targets}
      />
      {(provider === "Fish Audio" || provider === "Speechify") && (
        <Choices
          label="示例模型 ID"
          name="model"
          value={account.model}
          options={["demo-speech-standard", "demo-speech-fast"]}
        />
      )}
      {allowsLocal ? <Flag label="本地服务" checked={local} onChange={setLocal} /> : null}
      {kind === "tts" && (
        <>
          <label>
            并发上限
            <Input name="parallel" type="number" min={1} max={64} required defaultValue={account.parallel} />
          </label>
          <label>
            后台预留字符数
            <Input name="reserve" type="number" min={0} required defaultValue={account.reserve} />
          </label>
          <Choices
            name="billing"
            label="计费方式"
            value={account.billing}
            options={["自动", "套餐", "按量"]}
          />
          <Flag label="允许保存共享音频" checked={storage} onChange={setStorage} />
          <Flag label="免费账号" checked={free} onChange={setFree} />
        </>
      )}
      <B type="submit" className="primary">
        保存账号配置
      </B>
    </form>
  );
}

export function Section({ route, go, notify, books, voiceNames }: Props) {
  const [accounts, setAccounts] = useDemo("providers.accounts", sample);
  const [models, setModels] = useDemo("providers.models", initialModels);
  const [calls, setCalls] = useDemo("providers.calls", initialCalls);
  const [query, search] = useState("");
  const [period, setPeriod] = useDemo("providers.period", month);
  const [filter, setFilter] = useDemo("providers.filter", "全部账号");
  const [status, setStatus] = useDemo("providers.status", "全部状态");
  const [book, setBook] = useDemo("providers.book", "全部书籍");
  const [source, setSource] = useDemo("providers.source", "全部来源");
  const [from, setFrom] = useDemo("providers.from", `${month}-01`),
    [to, setTo] = useDemo("providers.to", `${month}-30`);
  const [, kind, view, id, action] = route;
  const usage = kind === "usage";
  const k: Kind = kind === "tts" ? "tts" : "ai";
  const a = accounts.find((x) => x.id === id && (usage || x.kind === k));
  const [quotaSource, setQuotaSource] = useState(a?.source || "未接入");
  const inPeriod = (c: Call) =>
    period === "自选" ? c.at.slice(0, 10) >= from && c.at.slice(0, 10) <= to : c.at.startsWith(period);
  const list = accounts.filter((x) => x.kind === k);
  const update = (account: Account, message?: string) => {
    setAccounts((old) => old.map((x) => (x.id === account.id ? account : x)));
    if (message) notify(message);
  };
  const patchAccount = (id: string, patch: Partial<Account>) =>
    setAccounts((old) => old.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const enter = (url: string) => go(url);
  const available = (m: Model) =>
    accounts.some((x) => x.id === m.account && x.enabled && (x.local || x.credential !== "未授权"));
  const active = models.find((m) => m.enabled && available(m));
  const changeModels = (next: Model[]) => setModels(next);
  const move = (i: number, d: number) => {
    const next = [...models];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    changeModels(next);
  };
  let content: ReactNode;
  if (!usage && view === "add") {
    const fresh = initial(
      `${k}-${accounts.length + 1}`,
      k,
      k === "ai" ? "示例分析新账号" : "示例语音新账号",
      k === "ai" ? "OpenAI 兼容" : "Azure Speech",
    );
    content = (
      <>
        <h1>新增{kind === "ai" ? "分析" : "合成"}账号</h1>
        <AccountForm
          account={fresh}
          kind={k}
          isNew
          save={(x) => {
            setAccounts((old) => [...old, { ...x, source: "未接入", read: "尚未读取" }]);
            notify("示例账号已创建，请完成授权");
            enter(ap(x) + "/auth");
          }}
        />
      </>
    );
  } else if (!usage && view === "account" && a) {
    const path = ap(a);
    const tested = a.tested.split(" · ");
    const testTime = tested.length > 1 ? tested.pop() : undefined;
    if (action === "edit")
      content = (
        <>
          <h1>编辑账号</h1>
          <AccountForm
            account={a}
            kind={k}
            isNew={false}
            save={(x) => {
              update(x, "配置已保存");
              enter(path);
            }}
          />
        </>
      );
    else if (action === "auth")
      content = (
        <>
          <h1>账号授权</h1>
          <Panel>
            <h2>{a.name}</h2>
            <p>当前凭据 {a.credential === "未授权" ? "未配置" : "已配置"}</p>
            <form
              className="pair"
              onSubmit={(e) => {
                e.preventDefault();
                const credential = String(new FormData(e.currentTarget).get("credential"));
                update({ ...a, credential, tested: "尚未测试" }, "示例授权已更新");
                enter(path);
              }}
            >
              <Choices
                name="credential"
                label="API 示例凭据"
                value={a.credential}
                options={["未授权", "demo-key-a", "demo-key-b"]}
              />
              <B type="submit" className="primary">
                保存授权
              </B>
            </form>
          </Panel>
        </>
      );
    else if (action === "tags" && k === "tts")
      content = (
        <>
          <h1>账号通用标签</h1>
          <Panel>
            <h2>{a.name}</h2>
            <p>标签由此账号的音色继承，具体音色可以单独调整。</p>
            {["普通话", "自然", "清晰", "温暖", "沉稳", "明亮", "叙事"].map((t) => (
              <Flag
                key={t}
                label={t}
                checked={a.tags.includes(t)}
                onChange={(v) =>
                  update({ ...a, tags: v ? [...a.tags, t] : a.tags.filter((x) => x !== t) })
                }
              />
            ))}
          </Panel>
        </>
      );
    else if (action === "catalog" && k === "ai")
      content = (
        <>
          <h1>模型列表</h1>
          <Panel>
            <div className="pv-feedback">
              <div>
                <strong>最近读取</strong>
                <small>{a.catalog}</small>
              </div>
              <FeedbackButton
                label="刷新"
                pending="刷新中…"
                success="已刷新"
                failure="刷新失败"
                run={() => {
                  patchAccount(a.id, { catalog: now() });
                  return true;
                }}
              />
            </div>
            <Input
              aria-label="搜索模型"
              placeholder="搜索模型 ID"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <small>支持结构化输出</small>
            {catalogNames
              .filter((m) => m.includes(query))
              .map((m) => {
                const added = models.some((x) => x.account === a.id && x.name === m);
                return (
                  <div className="pv-item" key={m}>
                    <span>{m}</span>
                    <B
                      disabled={added || !a.enabled || (!a.local && a.credential === "未授权")}
                      className="text"
                      onClick={() => changeModels([...models, { account: a.id, name: m, enabled: true }])}
                    >
                      {added ? "已添加" : "添加"}
                    </B>
                  </div>
                );
              })}
            <B onClick={() => enter(root(k) + "/models")}>
              查看分析模型顺序
              <ChevronRight />
            </B>
          </Panel>
        </>
      );
    else
      content = (
        <>
          <h1>{a.name}</h1>
          <Panel>
            <div className="spread">
              <strong>{a.provider}</strong>
              <Flag
                label="启用"
                checked={a.enabled}
                onChange={(v) => update({ ...a, enabled: v })}
              />
            </div>
            <small>
              {a.id} · {a.local ? "本地" : "外部服务"}
              {k === "tts" ? ` · ${a.parallel} 并发 · ${a.storage ? "允许保存" : "禁止保存"}` : ""}
            </small>
            <div className="pv-feedback">
              <div>
                <strong>{tested.join(" · ")}</strong>
                <small>{testTime}</small>
              </div>
              <FeedbackButton
                label="测试连接"
                pending="测试中…"
                success="连接测试通过"
                failure="未授权"
                disabled={!a.enabled}
                run={() => {
                  const ok = a.local || a.credential !== "未授权";
                  patchAccount(a.id, { tested: `${ok ? "连通 · 186 ms" : "失败 · 未授权"} · ${now()}` });
                  if (ok)
                    setCalls((old) => [
                      {
                        id: `probe-${Date.now()}`,
                        account: a.id,
                        model:
                          k === "ai"
                            ? models.find((m) => m.account === a.id && m.enabled)?.name || "列表探测"
                            : "示例音色",
                        at: now(),
                        amount: k === "ai" ? 48 : 12,
                        output: k === "ai" ? 8 : undefined,
                        book: -1,
                        source: "连接测试",
                        status: "成功",
                      },
                      ...old,
                    ]);
                  return ok;
                }}
              />
            </div>
          </Panel>
          <Panel>
            <Row title="账号配置" sub={a.target} onClick={() => enter(path + "/edit")} />
            <Row
              title="账号授权"
              sub={a.credential === "未授权" ? "未配置" : "凭据已配置"}
              onClick={() => enter(path + "/auth")}
            />
            {k === "ai" ? (
              <Row title="模型列表" sub="从供应商列表添加分析模型" onClick={() => enter(path + "/catalog")} />
            ) : (
              <>
                <Row
                  title="音色列表"
                  sub={`${voiceNames.length || 3} 个示例音色 · 在音色库维护`}
                  onClick={() => enter("voices")}
                />
                <Row
                  title="账号通用标签"
                  sub={a.tags.join(" · ") || "未设置"}
                  onClick={() => enter(path + "/tags")}
                />
              </>
            )}
            <Row title="用量与额度" sub={a.source} onClick={() => enter(up(a.id))} />
          </Panel>
        </>
      );
  } else if (!usage && view === "models" && k === "ai") {
    content = (
      <>
        <h1>分析模型顺序</h1>
        <Panel>
          <p>按顺序选择可用模型，调整即时保存，下次分析生效。</p>
          {!active && <small>无可用模型</small>}
          {models.map((m, i) => (
            <div className="pv-model" key={`${m.account}/${m.name}`}>
              <div>
                <strong>
                  {i + 1}. {m.name}
                </strong>
                <small>
                  {accounts.find((x) => x.id === m.account)?.name} ·{" "}
                  {!m.enabled ? "已停用" : !available(m) ? "账号不可用" : m === active ? "当前生效" : "待命"}
                </small>
              </div>
              <div className="pv-actions">
                <Flag
                  label="启用"
                  checked={m.enabled}
                  onChange={(v) => changeModels(models.map((x, j) => (i === j ? { ...x, enabled: v } : x)))}
                />
                <B aria-label={`上移 ${m.name}`} disabled={!i} onClick={() => move(i, -1)}>
                  <ArrowUp />
                </B>
                <B
                  aria-label={`下移 ${m.name}`}
                  disabled={i === models.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown />
                </B>
                <B
                  aria-label={`移除 ${m.name}`}
                  onClick={() => changeModels(models.filter((_, j) => i !== j))}
                >
                  <Trash2 />
                </B>
              </div>
            </div>
          ))}
        </Panel>
        <Panel>
          <h2>添加模型</h2>
          {list.map((x) => (
            <Row key={x.id} title={x.name} sub="打开模型列表" onClick={() => enter(ap(x) + "/catalog")} />
          ))}
        </Panel>
      </>
    );
  } else if (usage && view === "account" && a) {
    const used = calls
      .filter((c) => c.account === a.id && inPeriod(c))
      .reduce((s, c) => s + c.amount + (c.output || 0), 0);
    const unit = a.kind === "ai" ? "Token" : "字符";
    const quotaKnown = a.source !== "未接入" && a.read !== "尚未读取" && !a.read.startsWith("读取失败");
    const windows =
      a.kind === "ai"
        ? [
            { label: "5 小时", pct: 32, reset: "今日 14:00" },
            { label: "每周", pct: 58, reset: "周一 00:00" },
          ]
        : [{ label: "每月", pct: 36, reset: "07-01 00:00" }];
    if (action === "config")
      content = (
        <>
          <h1>额度接口配置</h1>
          <form
            className="box pad pv-panel pair"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              update(
                {
                  ...a,
                  source: quotaSource,
                  quotaTarget: String(f.get("url") || a.quotaTarget),
                  quotaCredential: String(f.get("credential") || "无认证"),
                  limit: Number(f.get("limit") ?? a.limit),
                  read: "尚未读取",
                },
                "额度接口配置已保存",
              );
              enter(up(a.id));
            }}
          >
            <p>{a.name}</p>
            <label>
              用量来源
              <Select value={quotaSource} onChange={(e) => setQuotaSource(e.target.value)}>
                {(a.kind === "ai"
                  ? ["未接入", "用量网关", "自定义 JSON"]
                  : a.provider === "Azure Speech"
                    ? ["未接入", "Azure Monitor"]
                    : ["未接入", "供应商官方"]
                ).map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </label>
            {quotaSource === "自定义 JSON" && (
              <Choices
                name="url"
                label="示例只读接口"
                value={a.quotaTarget}
                options={["https://quota.example.invalid/usage", "https://backup.example.invalid/usage"]}
              />
            )}
            {quotaSource === "用量网关" && <small>读取账号服务地址 {a.target}</small>}
            {quotaSource !== "未接入" && (
              <Choices
                name="credential"
                label="读取授权"
                value={a.quotaCredential}
                options={["无认证", "demo-read-only", "demo-read-backup"]}
              />
            )}
            {quotaSource === "Azure Monitor" && (
              <>
                <label>
                  示例租户 / 客户端
                  <Input readOnly value="demo-tenant / demo-client" />
                </label>
                <label>
                  示例资源
                  <Input readOnly value="/demo/speech" />
                </label>
                <label>
                  本站每月字符上限
                  <Input name="limit" type="number" min={1} required defaultValue={a.limit || 500000} />
                </label>
              </>
            )}
            <B type="submit" className="primary">
              保存用量配置
            </B>
          </form>
        </>
      );
    else
      content = (
        <>
          <h1>用量与额度</h1>
          <Panel>
            <h2>{a.name}</h2>
            <div className="pv-feedback">
              <div>
                <strong>{a.source}</strong>
                <small>{a.read}</small>
              </div>
              <FeedbackButton
                label="刷新"
                pending="刷新中…"
                success="已刷新"
                failure="未接入"
                run={() => {
                  const ok = a.source !== "未接入";
                  patchAccount(a.id, { read: ok ? now() : "读取失败：未接入" });
                  return ok;
                }}
              />
            </div>
            <p>{quotaKnown ? "供应商当前窗口 · 示例读数" : "供应商额度未知"}</p>
            {windows.map(({ label, pct, reset }) => (
              <div className="pv-window" key={label}>
                <div className="spread">
                  <strong>{label}</strong>
                  <span>{quotaKnown ? `${pct}% 已用` : "—"}</span>
                </div>
                <div className="pv-meter">
                  <progress
                    aria-label={`${label}已用额度`}
                    aria-hidden={!quotaKnown}
                    value={quotaKnown ? pct : 0}
                    max={100}
                  />
                </div>
                <small>重置 {quotaKnown ? `${reset} UTC` : "—"}</small>
              </div>
            ))}
            <small>可用余额　{quotaKnown ? (a.kind === "ai" ? "¥ 42.00" : "128 示例积分") : "—"}</small>
            {a.source === "Azure Monitor" && <small>本站配置上限 {n(a.limit)} 字符 / 月</small>}
            <Row title="额度接口配置" sub="来源、只读授权" onClick={() => enter(up(a.id) + "/config")} />
          </Panel>
          <Panel>
            <h2>本站账期</h2>
            <label>
              账期（UTC）
              <Select value={period} onChange={(e) => setPeriod(e.target.value)}>
                {[month, "2026-05", "自选"].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
            </label>
            {period === "自选" && (
              <div className="pair">
                <label>
                  开始日
                  <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label>
                  结束日
                  <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                </label>
              </div>
            )}
            <strong className="pv-usage-total">
              {n(used)} <span>{unit}</span>
            </strong>
            {a.kind === "tts" && <small>在途预留 0 字符 · 后台预留 {n(a.reserve)} 字符</small>}
            <Row title="调用明细" onClick={() => enter(`settings/usage/calls/${a.id}`)} />
          </Panel>
        </>
      );
  } else if (usage && view === "call") {
    const c = calls.find((x) => x.id === id);
    const account = accounts.find((x) => x.id === c?.account);
    content =
      c && account ? (
        <>
          <h1>调用详情</h1>
          <Panel>
            <strong className={c.status === "成功" ? "ready" : "danger"}>{c.status}</strong>
            <dl>
              {[
                ["请求编号", c.id],
                ["请求时间（UTC）", c.at],
                ["书籍", books[c.book]?.name || "未归属"],
                ["请求来源", c.source],
                ["实际账号", account.name],
                ["模型 / 音色", c.model],
                ["音色组", c.group || "—"],
                [account.kind === "ai" ? "输入 Token" : "请求字符", n(c.amount)],
                ...(c.output !== undefined ? [["输出 Token", n(c.output)]] : []),
              ].map(([label, value]) => (
                <div className="pv-kv" key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {c.status === "结果未知" && <p className="hint">请求可能已经计费，请核对供应商读数。</p>}
            <Row title="查看账号额度" onClick={() => enter(up(account.id))} />
          </Panel>
        </>
      ) : (
        <>
          <h1>调用记录不可用</h1>
          <B onClick={() => enter("settings/usage/calls")}>查看调用明细</B>
        </>
      );
  } else if (usage && view === "calls") {
    const rows = calls.filter(
      (c) =>
        (!id || c.account === id) &&
        (id || filter === "全部账号" || c.account === filter) &&
        (status === "全部状态" || c.status === status) &&
        (book === "全部书籍" || String(c.book) === book) &&
        (source === "全部来源" || c.source === source) &&
        inPeriod(c),
    );
    content = (
      <>
        <h1>调用明细</h1>
        <Panel>
          <div className="pv-filters pair">
            <label>
              账期（UTC）
              <Select value={period} onChange={(e) => setPeriod(e.target.value)}>
                {[month, "2026-05", "自选"].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
            </label>
            {period === "自选" && (
              <>
                <label>
                  开始日
                  <Input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label>
                  结束日
                  <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                </label>
              </>
            )}
            <label>
              账号
              <Select value={id || filter} disabled={!!id} onChange={(e) => setFilter(e.target.value)}>
                <option>全部账号</option>
                {accounts.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </Select>
            </label>
            <label>
              状态
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                {["全部状态", "成功", "结果未知", "供应商拒绝"].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </label>
            <label>
              书籍
              <Select value={book} onChange={(e) => setBook(e.target.value)}>
                <option>全部书籍</option>
                {books.map((b, i) => (
                  <option key={i} value={i}>
                    {b.name}
                  </option>
                ))}
                <option value="-1">未归属</option>
              </Select>
            </label>
            <label>
              来源
              <Select value={source} onChange={(e) => setSource(e.target.value)}>
                {["全部来源", "章节分析", "后台生产", "即时朗读", "连接测试"].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </label>
          </div>
          <div className="spread">
            <strong>共 {rows.length} 次调用</strong>
            <B
              className="text"
              onClick={() => {
                setFilter("全部账号");
                setBook("全部书籍");
                setStatus("全部状态");
                setSource("全部来源");
                setPeriod(month);
              }}
            >
              重置筛选
            </B>
          </div>
          <small>
            {n(
              rows
                .filter((c) => accounts.find((a) => a.id === c.account)?.kind === "ai")
                .reduce((s, c) => s + c.amount + (c.output || 0), 0),
            )}{" "}
            Token ·{" "}
            {n(
              rows
                .filter((c) => accounts.find((a) => a.id === c.account)?.kind === "tts")
                .reduce((s, c) => s + c.amount, 0),
            )}{" "}
            字符
          </small>
          {rows.map((c) => (
            <Row
              key={c.id}
              title={`${c.model} · ${c.status}`}
              sub={`${c.at} · ${n(c.amount + (c.output || 0))} ${accounts.find((x) => x.id === c.account)?.kind === "ai" ? "Token" : "字符"} · ${books[c.book]?.name || "未归属"}`}
              onClick={() => enter(`settings/usage/call/${c.id}`)}
            />
          ))}
          {!rows.length && <p>此范围内暂无调用。</p>}
        </Panel>
      </>
    );
  } else if (usage)
    content = (
      <>
        <h1>用量与额度</h1>
        <Panel>
          <Row
            title="调用明细"
            sub="按 UTC 账期、账号、书籍及来源查询"
            onClick={() => enter("settings/usage/calls")}
          />
        </Panel>
        {(["ai", "tts"] as const).map((t) => (
          <Panel key={t}>
            <h2>{t === "ai" ? "分析服务" : "语音合成"}</h2>
            {accounts
              .filter((x) => x.kind === t)
              .map((x) => (
                <Row
                  key={x.id}
                  title={x.name}
                  sub={`${x.source} · ${x.read === "尚未读取" || x.read.startsWith("读取失败") ? x.read : "已读取"}`}
                  onClick={() => enter(up(x.id))}
                />
              ))}
          </Panel>
        ))}
      </>
    );
  else
    content = (
      <>
        <header>
          <h1>{k === "ai" ? "分析服务" : "合成供应商"}</h1>
          <B className="primary" onClick={() => enter(root(k) + "/add")}>
            <Plus />
            新增
          </B>
        </header>
        <Panel>
          {k === "ai" ? (
            <Row
              title="分析模型顺序"
              sub={active ? `当前 ${active.name}` : "暂无可用模型"}
              onClick={() => enter(root(k) + "/models")}
            />
          ) : (
            <Row title="统一音色列表" sub="浏览、试听及管理音色" onClick={() => enter("voices")} />
          )}
        </Panel>
        <Panel>
          <h2>供应商账号</h2>
          {list.map((x) => (
            <Row
              key={x.id}
              title={x.name}
              sub={`${x.provider} · ${x.enabled ? "启用" : "停用"} · ${x.credential === "未授权" && !x.local ? "未授权" : x.tested.split(" · ")[0]}`}
              onClick={() => enter(ap(x))}
            />
          ))}
        </Panel>
      </>
    );
  return <section className="pv">{content}</section>;
}

export const pages: [string, string, string, string, string][] = [
  ["settings/ai", "分析服务", "设置", "当前模型与账号分开", "新增、启停、访问配置"],
  ["settings/ai/add", "新增分析账号", "分析服务 → 新增", "单表单", "虚构地址，保存后授权"],
  ["settings/ai/account/ai-1", "分析账号", "分析服务 → 账号", "状态与测试置顶", "连接、列表、配置与用量"],
  ["settings/ai/account/ai-1/edit", "编辑分析账号", "分析账号 → 配置", "单表单", "名称、连接目标、本地推理"],
  ["settings/ai/account/ai-1/auth", "分析账号授权", "分析账号 → 授权", "固定示例凭据", "授权、替换、撤除"],
  [
    "settings/ai/account/ai-1/catalog",
    "供应商模型列表",
    "分析账号 → 模型列表",
    "搜索与逐项添加",
    "刷新列表、配置分析模型",
  ],
  [
    "settings/ai/models",
    "分析模型顺序",
    "分析服务 → 模型顺序",
    "即时调整，明确当前模型",
    "跨账号排序、启停和移除",
  ],
  ["settings/tts", "合成供应商", "设置", "音色库入口独立", "账号列表与新增"],
  ["settings/tts/add", "新增合成账号", "合成供应商 → 新增", "配置集中", "示例供应商、并发、计费、保存许可"],
  [
    "settings/tts/account/tts-1",
    "合成账号",
    "合成供应商 → 账号",
    "高频状态与测试置顶",
    "设置、授权、音色列表、标签、用量",
  ],
  [
    "settings/tts/account/tts-1/edit",
    "编辑合成账号",
    "合成账号 → 配置",
    "单表单",
    "并发、预留、计费与保存许可",
  ],
  [
    "settings/tts/account/tts-1/auth",
    "合成账号授权",
    "合成账号 → 授权",
    "示例授权选择",
    "替换与撤除示例凭据",
  ],
  ["settings/tts/account/tts-1/tags", "账号通用标签", "合成账号 → 标签", "勾选即时更新", "账号级继承标签"],
  ["settings/usage", "用量与额度", "设置", "账号与调用入口", "分析、合成共用布局"],
  [
    "settings/usage/account/ai-1",
    "分析用量",
    "用量 → 分析账号",
    "供应商窗口与本站账期独立呈现",
    "多窗口、余额、刷新与接口",
  ],
  [
    "settings/usage/account/ai-1/config",
    "分析额度接口",
    "分析用量 → 配置",
    "固定示例连接",
    "网关、JSON 读数与示例只读授权",
  ],
  ["settings/usage/account/tts-1", "合成用量", "用量 → 合成账号", "按账期查看", "额度、预留与实际调用"],
  [
    "settings/usage/account/tts-1/config",
    "合成额度接口",
    "合成用量 → 配置",
    "固定示例资源",
    "Azure Monitor、字符上限及读取授权",
  ],
  ["settings/usage/calls", "调用明细", "用量 → 调用明细", "过滤后逐条下钻", "账期、账号、书籍、来源、状态"],
  ["settings/usage/calls/tts-1", "账号调用明细", "合成用量 → 调用明细", "预选账号", "复用调用筛选"],
  ["settings/usage/call/a101", "分析调用详情", "调用明细 → 分析请求", "键值明细", "模型、输入输出 Token"],
  [
    "settings/usage/call/t103",
    "合成调用详情",
    "调用明细 → 未知结果请求",
    "状态与计费提示",
    "实际音色、音色组、字符与来源",
  ],
];
