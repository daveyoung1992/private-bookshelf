import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type AiJob } from '@/services/privateBookshelf';

export function needsAnalysisReview(job: AiJob) {
  return job.status === 'failed' && job.error === 'revision_conflict';
}

export function isPartialAnalysisReady(job: AiJob) {
  return !job.targeted && job.status === 'ready' && job.completedChapters < job.totalChapters;
}

export function canReviewAiJob(job: AiJob, bookChapters?: number) {
  return job.current && job.status === 'ready' && job.completedChapters === job.totalChapters &&
    (!job.targeted || (job.totalChapters === bookChapters && job.ranges?.length === 1 && job.ranges[0]?.start === 1));
}

export function analysisScope(job: AiJob) {
  const ranges = job.ranges ?? [];
  const names = ranges.slice(0, 4).map(({ start, end }) => start === end ? `第 ${start} 章` : `第 ${start}–${end} 章`);
  if (ranges.length > names.length) names.push(`等 ${ranges.length} 个范围`);
  const mode = job.mode === 'rebuild' ? '重新分析' : job.mode === 'missing' ? '仅补缺' : '';
  return [mode, names.join('、')].filter(Boolean).join(' · ');
}

export function analysisCounts(job: AiJob) {
  if (job.reusedChapters == null) return '';
  const remaining = job.totalChapters - job.completedChapters;
  const pending = job.status === 'failed' || job.status === 'canceled' ? '未完成' : '待完成';
  return `复用 ${job.reusedChapters} 章 · 新完成 ${job.completedChapters - job.reusedChapters} 章` +
    (remaining > 0 ? ` · ${pending} ${remaining} 章` : '');
}

const reasons: Readonly<Record<string, string>> = {
  book_changed: '正文已更新，请刷新。',
  request_conflict: '请求标识与原任务不符，请查看本书任务后重新核对。',
  request_unknown: '模型调用结果尚未确认，请先核对用量和任务记录。',
  review_discarded: '已放弃本章候选，保留原分析和录音。',
  invalid_range: '章节范围超出当前目录，请重新选择。',
  book_not_found: '书籍已移除或当前不可用。',
  no_chapters: '本书没有可分析的章节。',
  account_disabled: '绑定的 AI 账号已停用。',
  model_disabled: '绑定的 AI 模型已停用。',
  model_unavailable: '绑定的 AI 模型当前不可用。',
  configuration_changed: '绑定的部署端配置已变化。',
  config_changed: '绑定的部署端配置已变化。',
  not_configured: '尚未配置或启用分析模型。',
  quota_exceeded: '供应商额度已用完。',
  insufficient_quota: '供应商额度不足。',
  rate_limited: '供应商限制了请求频率。',
  timeout: '供应商响应超时。',
  provider_unavailable: '供应商当前不可用。',
  provider_error: '供应商请求失败。',
  invalid_credentials: '供应商凭据校验失败。',
  unauthorized: '供应商拒绝了访问请求。',
  unsupported_model: '供应商不支持该模型。',
  network_error: '供应商网络连接失败。',
  invalid_request: '供应商未接受请求参数。',
  auth: '供应商凭据校验失败。',
  quota: '供应商额度不足。',
  rate_limit: '供应商限制了请求频率。',
  unavailable: '供应商当前不可用。',
  chapter_too_large: '章节超过当前模型支持的分析范围。',
  invalid_response: '供应商返回格式异常。',
  invalid_output: '结构化分析输出未通过校验。',
  output_limit: '模型输出达到长度限制，任务将在自动重试后继续。',
  invalid_revision: '提交的复核内容未通过校验。',
  revision_conflict: '其他管理员已保存了复核草稿。当前修改仍保留，请核对最新结果。',
  active_job_exists: '这本书已有进行中的任务。',
  job_not_ready: '全书分析尚未完成，可继续分析剩余章节，完成后再复核。',
};

export function aiReason(code: string, fallback: string) {
  return Object.hasOwn(reasons, code) ? reasons[code]! : fallback;
}

export function aiError(failure: unknown, fallback: string) {
  if (failure instanceof ApiError) {
    if (failure.status === 401) return '登录已过期，请重新登录管理员账号。';
    if (failure.code && Object.hasOwn(reasons, failure.code)) return aiReason(failure.code, fallback);
    if (failure.status === 403) return '当前账号没有执行此操作的权限，请核对管理员权限。';
    if (failure.status === 404) return '该项目已不可用，请刷新后重试。';
    if (failure.status === 409) return '当前配置或任务状态已变化，请刷新后核对。';
    if (failure.status === 400 || failure.status === 422) return '提交内容未通过校验，请检查填写项和当前配置。';
    if (failure.status === 413) return '这次复核变更过多，请分批保存。';
    if (failure.status === 429) return '当前请求受限，请稍后重试。';
  }
  return fallback;
}

export function useAiRead<T>(load: (signal: AbortSignal) => Promise<T>, fallback: string, poll?: (data: T) => boolean) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const pending = useRef<AbortController | null>(null);
  const lastResult = useRef<T | undefined>(undefined);
  const activeLoad = useRef<typeof load | null>(null);

  const refresh = useCallback(async (background = false) => {
    if (activeLoad.current !== load || (background && (pending.current || document.hidden))) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    if (!background) setLoading(true);
    try {
      const response = await load(controller.signal);
      if (!controller.signal.aborted) {
        lastResult.current = response;
        setData(response);
        setError('');
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) {
          lastResult.current = undefined;
          setData(undefined);
        }
        setError(aiError(failure, fallback));
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [fallback, load]);

  useEffect(() => {
    activeLoad.current = load;
    void refresh();
    const interval = poll ? window.setInterval(() => {
      if (lastResult.current !== undefined && poll(lastResult.current)) void refresh(true);
    }, 5000) : undefined;
    return () => {
      activeLoad.current = null;
      pending.current?.abort();
      pending.current = null;
      window.clearInterval(interval);
    };
  }, [load, poll, refresh]);

  // A successful write supersedes any older status read still in flight.
  function replace(value: T) {
    pending.current?.abort();
    pending.current = null;
    lastResult.current = value;
    setData(value);
    setError('');
    setLoading(false);
  }

  return { data, error, loading, refresh, replace };
}

export function useAiMutation() {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function run(work: () => Promise<unknown>, success: string) {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      setNotice(success);
      return true;
    } catch (failure) {
      setError(aiError(failure, '操作未完成，请刷新后核对服务端状态。'));
      return false;
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return { busy, error, notice, run };
}

export function AiFeedback({ error, notice, loading, busy, retry }: {
  error?: string;
  notice?: string;
  loading?: boolean;
  busy?: boolean;
  retry?: () => void;
}) {
  if (!error && !notice && !loading) return null;
  return <div className='pbs-admin-feedback'>
    {error && <p role='alert' className='pbs-admin-message error'>{error}</p>}
    {notice && <p role='status' className='pbs-admin-message'>{notice}</p>}
    {loading && <p role='status'>正在读取 AI 管理数据…</p>}
    {error && retry && <button type='button' className='pbs-admin-button' disabled={loading || busy} onClick={retry}>重新读取</button>}
  </div>;
}

export function AiTime({ value }: { value?: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value))) return <>—</>;
  return <time dateTime={value}>{new Date(value).toLocaleString('zh-CN')}</time>;
}
