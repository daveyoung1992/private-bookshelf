import { Combobox, ComboboxInput, ComboboxOption, ComboboxOptions, Popover, PopoverButton, PopoverPanel } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import { Badge, BookTabs, Button, Icon, Modal, Page, Panel } from './ui';
import { queuePrototypeAudio, selectPrototypeTask } from './operations';

const voices = [
  { id: 'narration-qwen', name: '青原', provider: 'Qwen3‑TTS', language: '普通话', description: '沉稳 · 男声' },
  { id: 'marine', name: '晚晴', provider: 'Azure Speech', language: '普通话', description: '清晰 · 女声' },
  { id: 'wood', name: '闻舟', provider: 'Fish Audio', language: '普通话', description: '自然 · 男声' },
  { id: 'story-group', name: '雾港旁白组', provider: '音色组', language: '普通话', description: '2 个可用候选' },
  { id: 'snow', name: '雪枝', provider: 'Qwen3‑TTS', language: '普通话', description: '温和 · 女声' },
  { id: 'sun', name: '晓夕', provider: 'Azure Speech', language: '粤语', description: '明亮 · 女声' },
  { id: 'river', name: '长河', provider: 'Speechify', language: '普通话', description: '克制 · 男声' },
  { id: 'amber', name: '望潮', provider: 'Fish Audio', language: '普通话', description: '清朗 · 男声' },
  { id: 'cliff', name: '岸声', provider: 'Speechify', language: '英语', description: '少年 · 男声' },
];
const narration = { id: 'narrator', name: '旁白', description: '叙述文字', quote: '潮水退后，旧木栈桥露出了一排湿漉漉的脚印。' };
const roles = [narration,
  { id: 'lin', name: '林舟', description: '码头信使', quote: '傍晚之前，我会把这封信送到灯塔。' },
  { id: 'qiu', name: '小秋', description: '修船匠的女儿', quote: '把灯借给我吧，回来的路很暗。' },
  { id: 'chen', name: '陈伯', description: '渡口守夜人', quote: '雾散之前，先别把船解开。' },
  { id: 'song', name: '宋遥', description: '信件的收件人', quote: '信里的人，到底回来了吗？' },
];
const chapters = ['起雾的码头', '未寄出的信', '灯塔来客', '逆风航行', '旧船的名字', '天亮之前'];
const originalAudio = new Set(['narrator', 'lin', 'qiu', 'chen']);
const useNarration = { id: '', name: '使用旁白', provider: '', language: '', description: '' };
const voiceById = (id: string) => voices.find((voice) => voice.id === id);
const byRole = (id: string) => roles.find((role) => role.id === id);
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase();

type Voice = typeof voices[number];
type Role = typeof roles[number];
type Regen = { role?: string; chapter?: number };
type Submission = { role: string; start: number; end: number };
export type CastState = { bindings: Record<string, string>; recent: string[]; outdated: string[]; jobs: Submission[]; enabled: boolean };
export const initialCast: CastState = {
  bindings: { narrator: 'narration-qwen', lin: 'wood', qiu: 'marine', chen: 'story-group', song: '' },
  recent: ['wood', 'marine', 'narration-qwen', 'story-group'], outdated: [], jobs: [], enabled: true,
};

function PickVoice({ role, value, recent, onSelect, onAudition }: {
  role: Role; value: string; recent: string[]; onSelect: (id: string) => void; onAudition: (voice: Voice) => void;
}) {
  const [query, setQuery] = useState('');
  const auditions = useRef<HTMLDivElement>(null);
  const current = voiceById(value) ?? useNarration;
  const allowNarration = role.id !== 'narrator';
  const recentIds = [...new Set([value, ...recent])].filter(Boolean).slice(0, 9);
  const defaults = (recentIds.length ? recentIds.map(voiceById).filter((v): v is Voice => !!v) : voices.slice(0, 8));
  const matches = norm(query).split(/\s+/u).filter(Boolean);
  const available = matches.length ? voices.filter((voice) => matches.every((q) =>
    norm(`${voice.name} ${voice.provider} ${voice.language} ${voice.description}`).includes(q))) : defaults;
  const options = !matches.length && allowNarration ? [useNarration, ...available] : available;
  return <Popover className='voice-picker' onKeyDown={(event) => { if (event.key === 'Escape') setQuery(''); }}>
    {({ close }) => <>
      <PopoverButton className='voice-trigger' aria-label={`${role.name}的音色`} onClick={() => setQuery('')}>
        <Icon name={current.provider === '音色组' ? 'audio' : 'mic'} size={15} />
        <span className='voice-current'>{current.name}</span>{current.provider && <small>{current.provider}</small>}
        <Icon name='chevron' size={15} />
      </PopoverButton>
      <PopoverPanel anchor='bottom start' className='voice-popover' focus onKeyDownCapture={(event) => {
        if (event.key !== 'Tab' || event.shiftKey || !(event.target instanceof HTMLInputElement)) return;
        const preview = auditions.current?.querySelector('button');
        if (!preview) return;
        event.preventDefault();
        event.stopPropagation();
        preview.focus();
      }}>
        <Combobox value={current} by='id' onChange={(option: Voice | null) => {
          if (!option) return;
          onSelect(option.id); setQuery(''); close();
        }} immediate>
          <div className='voice-search'><Icon name='search' /><ComboboxInput aria-label={`搜索${role.name}的音色`}
            placeholder='按名称、供应商或语言搜索' autoComplete='off' onChange={(event) => setQuery(event.target.value)} /></div>
          <div className='voice-section-label'>{matches.length ? `搜索结果 · ${available.length}` : '当前与最近使用'}</div>
          {options.length ? <div className='voice-results'>
            <ComboboxOptions static modal={false} className='voice-options'>
              {options.map((voice) => <ComboboxOption key={voice.id} value={voice} className='voice-option'>
                <span><strong>{voice.name}</strong>{voice.provider && <small>{voice.provider} · {voice.language} · {voice.description}</small>}</span>
                {voice.id === value && <Icon name='check' size={16} />}
              </ComboboxOption>)}
            </ComboboxOptions>
            <div ref={auditions} className='voice-auditions' role='group' aria-label='候选音色试听'>
              {options.map((voice) => <div key={voice.id} className='voice-audition-slot'>
                {voice.id && <Button className='icon-button bare' title={`试听候选 · ${voice.name}`} aria-label={`试听候选 · ${voice.name}`}
                  onClick={() => { close(); onAudition(voice); }}><Icon name='play' size={16} /></Button>}
              </div>)}
            </div>
          </div> : <p className='voice-empty muted'>没有匹配的音色。</p>}
        </Combobox>
      </PopoverPanel>
    </>}
  </Popover>;
}

function Audition({ role, voice, onClose }: { role: Role; voice: Voice; onClose: () => void }) {
  const [text, setText] = useState(role.quote);
  const [trying, setTrying] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => () => window.speechSynthesis?.cancel(), []);
  function play() {
    if (!text.trim()) return;
    window.speechSynthesis?.cancel();
    const available = window.speechSynthesis?.getVoices().filter(({ localService, lang }) => localService && /^zh\b/i.test(lang)) ?? [];
    if (!available.length) {
      setMessage('已提交示例试听。当前浏览器没有本地中文语音。');
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text.trim());
    utterance.voice = available[Math.max(0, voices.findIndex(({ id }) => id === voice.id)) % available.length];
    utterance.lang = utterance.voice.lang;
    utterance.rate = 0.92;
    utterance.onend = () => { setTrying(false); setMessage('试听完成 · 使用设备语音演示'); };
    utterance.onerror = () => { setTrying(false); setMessage('本地试听暂不可用。'); };
    setTrying(true); setMessage('正在试听 · 使用设备语音演示');
    window.speechSynthesis.speak(utterance);
  }
  return <Modal open title={`试听 · ${role.name}`} description={<>{voice.name} · {voice.provider}</>} onClose={onClose}
    actions={<><Button onClick={onClose}>取消</Button><Button tone='primary' disabled={!text.trim()} onClick={() => {
      if (trying) { window.speechSynthesis?.cancel(); setTrying(false); setMessage('已停止试听。'); } else play();
    }}><Icon name={trying ? 'pause' : 'play'} />{trying ? '停止' : '试听'}</Button></>}>
    <label className='field'>试听文本<textarea rows={3} maxLength={120} value={text} onChange={(event) => setText(event.target.value)} /></label>
    <p className='muted'>{text === role.quote ? (role.id === 'narrator' ? '默认使用最新已分析章节的一段旁白。' : '默认使用最新已分析章节中的最后一句台词。') : '正在使用自填试听文本。'}</p>
    {message && <p role='status' className='inset'>{message}</p>}
  </Modal>;
}

function Regenerate({ initial, chapterCount, onClose, onConfirm }: {
  initial: Regen; chapterCount: number; onClose: () => void; onConfirm: (job: Submission) => void;
}) {
  const [role, setRole] = useState(initial.role ?? 'all');
  const [start, setStart] = useState(String(initial.chapter ?? 1));
  const [end, setEnd] = useState(String(initial.chapter ?? Math.min(3, chapterCount)));
  const valid = Number.isInteger(Number(start)) && Number.isInteger(Number(end)) && +start >= 1 && +end >= +start && +end <= chapterCount;
  const summary = role === 'all' ? '全部发声对象' : byRole(role)?.name;
  return <Modal open title='重新生成音频' description='选择章节范围。对象范围之外的现有片段继续复用。' onClose={onClose}
    actions={<><Button onClick={onClose}>取消</Button><Button tone='primary' disabled={!valid} onClick={() => onConfirm({ role, start: +start, end: +end })}>确认重生成</Button></>}>
    <label className='field'>发声对象<select value={role} disabled={!!initial.role} onChange={(event) => setRole(event.target.value)}>
      <option value='all'>全部发声对象</option>{roles.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
    </select></label>
    <div className='between'>
      <strong>章节范围</strong>
      <Button onClick={() => { setStart('1'); setEnd(String(chapterCount)); }}>全部章节</Button>
    </div>
    <div className='form-grid'>
      <label className='field'>起始章<input type='number' min={1} max={chapterCount} value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label className='field'>结束章<input type='number' min={1} max={chapterCount} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    <div className='inset'>{valid ? `将重生成第 ${start} 至 ${end} 章 · ${summary}` : `请填写第 1 至 ${chapterCount} 章中的有效范围。`}</div>
  </Modal>;
}

export function CastWorkflow({ page, go, state, update }: {
  page: string; go: (page: string) => void; state: CastState; update: (next: (value: CastState) => CastState) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [queuedId, setQueuedId] = useState('');
  const [filter, setFilter] = useState('');
  const [audition, setAudition] = useState<{ role: Role; voice: Voice }>();
  const [regen, setRegen] = useState<Regen>();
  const [enable, setEnable] = useState(false);
  const [fallback, setFallback] = useState('sentence');
  const [showVersions, setShowVersions] = useState(false);
  const chapterPage = page === 'chapter-audio';
  const historyAudio = state.jobs.some(({ role }) => role === 'all');
  const shown = roles.filter(({ name, description }) => norm(`${name} ${description}`).includes(norm(search)));

  function save(id: string) {
    const value = draft[id];
    update((old) => ({ ...old, bindings: { ...old.bindings, [id]: value },
      recent: value ? [...new Set([value, ...old.recent])].slice(0, 8) : old.recent,
      outdated: originalAudio.has(id) ? [...new Set([...old.outdated, id])] : old.outdated }));
    setDraft((old) => Object.fromEntries(Object.entries(old).filter(([key]) => key !== id)));
    setStatus(`${byRole(id)?.name}的配音已保存。${originalAudio.has(id) ? '已有录音继续使用。' : ''}`);
  }

  function queue(job: Submission) {
    update((old) => ({ ...old, jobs: [...old.jobs, job] }));
    setQueuedId(queuePrototypeAudio(job));
    setRegen(undefined);
    setStatus(`第 ${job.start} 至 ${job.end} 章的${job.role === 'all' ? '' : `${byRole(job.role)?.name}音频`}已进入重生成队列。`);
  }

  return <Page title='雾港来信' subtitle='林舟 著' actions={<Button onClick={() => go('books')}><Icon name='back' />返回书库</Button>}>
    <BookTabs active={page} go={go} />
    {status && <div role='status' className='inline-notice'><Icon name='check' />{status}
      {queuedId && <button className='text-button' type='button' onClick={() => { selectPrototypeTask(queuedId); go('task'); }}>查看任务</button>}
    </div>}
    {chapterPage ? <Panel title='章节音频' actions={<Button tone='primary' onClick={() => setRegen({})}><Icon name='refresh' />重新生成</Button>}>
      <div className='between chapter-summary'><p className='muted'>6 章 · 3 章完整可播{state.jobs.length > 0 && ` · ${state.jobs.length} 项重生成待处理`}</p>
        <div className='row'>
          <select aria-label='音频状态' value={filter} onChange={(event) => setFilter(event.target.value)}><option value=''>全部状态</option><option value='完整可播'>完整可播</option><option value='待生成'>待生成</option><option value='排队中'>排队中</option></select>
          <Button onClick={() => setShowVersions(!showVersions)} aria-expanded={showVersions}>版本信息<Icon name='chevron' size={14} /></Button>
        </div>
      </div>
      {showVersions && <p className='inset muted'>当前正文 v2 · 配音修订 {state.jobs.length + 3}。已有音频按有序片段复用。</p>}
      <div className='table-wrap'><table className='table chapters-table'><thead><tr><th>章节</th><th>音频状态</th><th>操作</th></tr></thead><tbody>
        {chapters.map((title, index) => {
          const ordinal = index + 1;
          const pending = state.jobs.some((job) => job.start <= ordinal && job.end >= ordinal);
          const label = pending ? '排队中' : ordinal <= 3 ? '完整可播' : '待生成';
          if (filter && filter !== label) return null;
          return <tr key={title}><td><strong>第 {ordinal} 章 · {title}</strong></td><td><Badge tone={pending ? 'amber' : ordinal <= 3 ? 'green' : 'neutral'}>{label}</Badge></td>
            <td><Button className='icon-button' aria-label={`重新生成第 ${ordinal} 章`} title={`重新生成第 ${ordinal} 章`}
              onClick={() => setRegen({ chapter: ordinal })} disabled={pending && historyAudio}><Icon name='refresh' /></Button></td></tr>;
        })}
      </tbody></table></div>
    </Panel> : <Panel title='角色配音' actions={<Badge tone={state.enabled ? 'green' : 'neutral'}>{state.enabled ? '分角色已启用' : '尚未启用分角色'}</Badge>}>
      <div className='between cast-toolbar'><p className='muted'>已分析 4 / 6 章 · {roles.length - 1} 位角色</p>
        <label className='search-field'><Icon name='search' /><input type='search' aria-label='搜索角色' placeholder='搜索角色' value={search}
          onChange={(event) => setSearch(event.target.value)} /></label></div>
      {!state.enabled && <div className='between inset'>可先逐行保存配音。<Button tone='primary' onClick={() => setEnable(true)}>启用分角色朗读</Button></div>}
      <div className='cast-list' aria-label='角色配音列表'>
        <div className='cast-grid cast-column-head' aria-hidden='true'><span>发声对象</span><span>音色</span><span>操作</span></div>
        {shown.map((role) => {
          const current = draft[role.id] ?? state.bindings[role.id] ?? '';
          const auditionVoice = voiceById(current || state.bindings.narrator);
          const dirty = current !== (state.bindings[role.id] ?? '');
          const queued = state.jobs.some(({ role: target }) => target === role.id || target === 'all');
          return <div key={role.id} className='cast-grid cast-line' role='group' aria-label={role.name}>
            <div className='cast-role'><strong>{role.name}</strong>{role.id === 'narrator' && <small>全书叙述</small>}</div>
            <PickVoice role={role} value={current} recent={state.recent} onSelect={(voice) => setDraft((records) => ({ ...records, [role.id]: voice }))}
              onAudition={(voice) => setAudition({ role, voice })} />
            <div className='cast-controls row'>
              <Button className='icon-button' title={`试听${role.name}`} aria-label={`试听${role.name}`}
                onClick={() => auditionVoice && setAudition({ role, voice: auditionVoice })} disabled={!auditionVoice}><Icon name='play' /></Button>
              {dirty && <Button tone='primary' className='icon-button' title={`保存${role.name}的配音`} aria-label={`保存${role.name}的配音`}
                onClick={() => save(role.id)}><Icon name='save' /></Button>}
              {!dirty && state.outdated.includes(role.id) && <Button className='icon-button' title={`重生成${role.name}的音频`}
                aria-label={`重生成${role.name}的音频`} onClick={() => setRegen({ role: role.id })}><Icon name='refresh' /></Button>}
              {queued && <Badge tone='amber'>已排队</Badge>}
            </div>
          </div>;
        })}
        {!shown.length && <p className='voice-empty muted' role='status'>未找到匹配的角色。</p>}
      </div>
      <details className='disclosure'><summary>换声设置</summary>
        <label className='field'>组内首选暂不可用时<select value={fallback} onChange={(event) => setFallback(event.target.value)}>
          <option value='sentence'>从下一句切换到组内替补</option><option value='hold'>等待原音色恢复</option>
        </select></label>
      </details>
    </Panel>}
    {audition && <Audition role={audition.role} voice={audition.voice} onClose={() => setAudition(undefined)} />}
    {regen && <Regenerate initial={regen} chapterCount={chapters.length} onClose={() => setRegen(undefined)} onConfirm={queue} />}
    {enable && <Modal open title='启用分角色朗读' description='读者可在播放器选择分角色，符合条件的章节会进入预生成队列。' onClose={() => setEnable(false)}
      actions={<><Button onClick={() => setEnable(false)}>取消</Button><Button tone='primary' onClick={() => {
        update((old) => ({ ...old, enabled: true })); setEnable(false); setStatus('已启用分角色朗读。');
      }}>确认启用</Button></>} />}
  </Page>;
}
