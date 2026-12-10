import { Disclosure, DisclosureButton, DisclosurePanel } from '@headlessui/react';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Library, currentLibraryBook } from './library';
import { Providers } from './providers';
import { Operations, selectPrototypeTask } from './operations';
import { CastWorkflow, initialCast } from './cast';
import { Badge, BookTabs, Button, Icon, Modal, Page, Panel } from './ui';

const groups = [
  { label: '', items: [['home', '概览', 'home'], ['tasks', '任务中心', 'list']] },
  { label: '书库', items: [['books', '书库', 'book'], ['collections', '分类与分组', 'folder'], ['profiles', '清理规则组', 'filter'], ['members', '成员与权限', 'users']] },
  { label: '分析与语音', items: [['ai-providers', 'AI 供应商', 'sparkles'], ['analysis-settings', '人物分析设置', 'settings'], ['tts-providers', 'TTS 供应商', 'mic'], ['voices', '音色与分组', 'audio']] },
  { label: '运维', items: [['ai-usage', 'AI 用量', 'sparkles'], ['usage', 'TTS 用量', 'audio'], ['storage', '音频存储与回收', 'disk'], ['audit', '操作记录', 'file']] },
];
const libraries = new Set(['books', 'book', 'versions', 'cleanup', 'profiles', 'upload', 'import-result', 'collections', 'group', 'members', 'member', 'access']);
const providers = new Set(['ai-providers', 'ai-provider', 'analysis-settings', 'ai-usage', 'tts-providers', 'tts-provider', 'voices', 'voice-group', 'usage']);
const operations = new Set(['tasks', 'task', 'analysis-jobs', 'characters', 'audio-jobs', 'storage', 'audit']);
const reader = new Set(['reader-home', 'reader-detail', 'reader-player']);
const labels: Record<string, string> = {
  home: '概览', tasks: '任务中心', task: '任务详情', books: '书库', book: '书籍资料', versions: '正文版本', cleanup: '正文清理',
  profiles: '清理规则组', upload: '导入书籍', 'import-result': '导入结果', collections: '分类与分组', group: '书籍分组',
  members: '成员与权限', member: '成员资料', access: '访问权限', 'ai-providers': 'AI 供应商', 'ai-provider': 'AI 账号',
  'analysis-settings': '人物分析设置', 'analysis-jobs': '人物分析任务', 'ai-usage': 'AI 用量', characters: '人物分析结果', 'tts-providers': 'TTS 供应商',
  'tts-provider': 'TTS 账号', voices: '音色与分组', 'voice-group': '音色组详情', usage: 'TTS 用量',
  cast: '角色配音', 'chapter-audio': '章节音频', 'audio-jobs': '预生成任务', storage: '音频存储与回收', audit: '操作记录',
  'reader-home': '读者书架', 'reader-detail': '读者书籍详情', 'reader-player': '阅读与听书',
};
const parent: Record<string, string> = {
  book: 'books', versions: 'books', cleanup: 'books', upload: 'books', 'import-result': 'books', characters: 'books', cast: 'books',
  'chapter-audio': 'books', group: 'collections', member: 'members', access: 'members', 'ai-provider': 'ai-providers',
  'tts-provider': 'tts-providers', 'voice-group': 'voices', 'audio-jobs': 'tasks', 'analysis-jobs': 'tasks', task: 'tasks',
  'reader-detail': 'reader-home', 'reader-player': 'reader-home',
};

function currentPage() {
  const route = window.location.hash.slice(1);
  return Object.hasOwn(labels, route) ? route : 'home';
}

function Brand() {
  return <div className='brand'><div className='brand-mark'><Icon name='book' size={20} /></div><div><strong>私有书架</strong><small>管理后台</small></div></div>;
}

function Navigation({ page, go, onClick }: { page: string; go: (id: string) => void; onClick?: () => void }) {
  return <nav className='side-navigation' aria-label='后台导航'>{groups.map((group) => <div key={group.label} className='nav-group'>
    {group.label && <p className='nav-label'>{group.label}</p>}
    {group.items.map(([id, label, icon]) => <button className='nav-item' type='button' key={id} aria-current={page === id || parent[page] === id ? 'page' : undefined}
      onClick={() => { go(id); onClick?.(); }}><Icon name={icon} />{label}</button>)}
  </div>)}</nav>;
}

function Overview({ go }: { go: (id: string) => void }) {
  return <Page title='概览' subtitle='查看需要处理的书籍和任务。' actions={<Button tone='primary' onClick={() => go('upload')}><Icon name='plus' />导入书籍</Button>}>
    <div className='metrics'>
      <button type='button' className='metric' onClick={() => go('books')}><span>已上架</span><strong>12</strong><small>共 14 本书</small></button>
      <button type='button' className='metric' onClick={() => go('tasks')}><span>进行中</span><strong>2</strong><small>人物分析与预生成</small></button>
      <button type='button' className='metric metric-alert' onClick={() => go('tasks')}><span>需处理</span><strong>2</strong><small>查看失败和待确认任务</small></button>
    </div>
    <Panel title='待处理' actions={<Button onClick={() => go('tasks')}>任务中心<Icon name='arrow' size={15} /></Button>}>
      <div className='overview-list'>
        <div className='between'><div className='row'><span className='list-icon warm'><Icon name='sparkles' /></span><div><strong>雾港来信</strong><p className='muted'>预生成 · 第 5 章等待供应商恢复</p></div></div>
          <Button onClick={() => { selectPrototypeTask('T-2414'); go('task'); }}>查看任务<Icon name='right' size={14} /></Button></div>
        <div className='between'><div className='row'><span className='list-icon'><Icon name='book' /></span><div><strong>海边书简</strong><p className='muted'>已入库 · 待上架</p></div></div>
          <Button onClick={() => go('books')}>查看书库<Icon name='right' size={14} /></Button></div>
      </div>
    </Panel>
    <Panel title='最近管理'><div className='overview-list'><div className='between'><div className='row'><span className='mini-cover'>{'雾港'}</span><div><strong>雾港来信</strong><p className='muted'>4 / 6 章已分析 · 3 章完整可播</p></div></div>
      <Button onClick={() => go('cast')}>角色配音<Icon name='right' size={14} /></Button></div></div></Panel>
  </Page>;
}

const passages = ['雾从海面慢慢漫上来。到傍晚，连桥头的路灯也只剩下一团昏黄。林舟在码头站了一会儿，把信贴着衬衣塞进内袋。',
  '“傍晚之前，我会把这封信送到灯塔。”他把船桨放平，回头望了一眼岸上的人。', '小秋接过灯，往他的手背上照了照。“把灯借给我吧，回来的路很暗。”'];

function ReaderPrototype({ page, go }: { page: string; go: (id: string) => void }) {
  const [settings, setSettings] = useState(false);
  const [query, setQuery] = useState('');
  const [playing, setPlaying] = useState(false);
  const [paragraph, setParagraph] = useState(1);
  const [mode, setMode] = useState('分角色');
  const [rate, setRate] = useState('1×');
  if (page === 'reader-player') return <Page title='雾港来信' subtitle='第二章 · 未寄出的信' actions={<Button onClick={() => go('reader-detail')}><Icon name='back' />返回详情</Button>}>
    <article className='reader-paper'><h2>未寄出的信</h2>{passages.map((passage, index) => <p key={passage} className={index === paragraph ? 'reader-current' : ''}>{passage}</p>)}</article>
    <div className='reader-transport between'><div><strong>{playing ? '正在朗读' : '已暂停'}</strong><p className='muted'>{mode} · {rate}</p></div>
      <div className='row'><Button className='icon-button' aria-label='上一句' onClick={() => setParagraph(Math.max(0, paragraph - 1))}><Icon name='left' /></Button>
        <Button tone='primary' className='icon-button' aria-label={playing ? '暂停朗读' : '开始朗读'} onClick={() => setPlaying(!playing)}><Icon name={playing ? 'pause' : 'play'} /></Button>
        <Button className='icon-button' aria-label='下一句' onClick={() => setParagraph(Math.min(passages.length - 1, paragraph + 1))}><Icon name='right' /></Button>
        <Button className='icon-button' aria-label='听书设置' onClick={() => setSettings(true)}><Icon name='settings' /></Button></div></div>
    <Modal open={settings} title='听书设置' onClose={() => setSettings(false)} actions={<Button onClick={() => setSettings(false)}>完成</Button>}>
      <label className='field'>听书模式<select value={mode} onChange={(event) => setMode(event.target.value)}><option>分角色</option><option>单音色</option></select></label>
      <label className='field'>语速<select value={rate} onChange={(event) => setRate(event.target.value)}><option>1×</option><option>1.25×</option><option>1.5×</option></select></label>
    </Modal>
  </Page>;
  if (page === 'reader-detail') return <Page title='雾港来信' subtitle='林舟 著 · 短篇小说' actions={<Button onClick={() => go('reader-home')}><Icon name='back' />返回书架</Button>}>
    <Panel><div className='reader-book'><div className='cover-art'><span>雾港<br />来信</span><small>林舟</small></div><div className='stack'><p>一封在雾夜寄出的信，沿着潮湿的木栈桥，抵达了已经熄灯的灯塔。</p>
      <p className='muted'>读至第二章 · 未寄出的信</p><div className='row'><Button tone='primary' onClick={() => go('reader-player')}>继续阅读<Icon name='arrow' /></Button></div></div></div></Panel>
    <Panel title='目录'><details className='disclosure'><summary>查看章节</summary><ol>{['起雾的码头', '未寄出的信', '灯塔来客'].map((chapter) => <li key={chapter}>{chapter}</li>)}</ol></details></Panel>
  </Page>;
  return <Page title='我的书架' actions={<Button className='icon-button' aria-label='书架设置' onClick={() => setSettings(true)}><Icon name='settings' /></Button>}>
    <Panel title='继续阅读'><div className='reader-book'><div className='cover-art'><span>雾港<br />来信</span><small>林舟</small></div><div className='stack'><h2>雾港来信</h2><p className='muted'>第二章 · 未寄出的信</p>
      <div className='row'><Button tone='primary' onClick={() => go('reader-player')}>继续阅读</Button><Button onClick={() => go('reader-detail')}>书籍详情</Button></div></div></div></Panel>
    <Panel title='全部书籍' actions={<input type='search' aria-label='搜索书架' placeholder='书名或作者' value={query} onChange={(event) => setQuery(event.target.value)} />}>
      {(!query || '雾港来信 林舟'.includes(query.trim())) ? <div className='overview-list'><div className='between'><div className='row'><span className='mini-cover'>雾港</span><div>雾港来信<p className='muted'>林舟</p></div></div><Button onClick={() => go('reader-detail')}>详情</Button></div></div> : <p className='muted'>没有符合条件的书籍。</p>}
    </Panel><Modal open={settings} title='书架设置' onClose={() => setSettings(false)} actions={<Button onClick={() => setSettings(false)}>完成</Button>}>
      <details className='disclosure'><summary>服务器连接与诊断</summary><p className='muted'>交互原型使用示例书架。</p></details>
    </Modal>
  </Page>;
}

function App() {
  const [page, setPage] = useState(currentPage);
  const [cast, setCast] = useState(initialCast);
  const readMode = reader.has(page);
  function go(next: string) {
    if (!Object.hasOwn(labels, next)) return;
    if (next === currentPage()) return;
    window.history.pushState(null, '', `#${next}`);
    setPage(next);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
  useEffect(() => {
    const route = () => { setPage(currentPage()); window.scrollTo(0, 0); };
    window.addEventListener('popstate', route);
    window.addEventListener('hashchange', route);
    return () => { window.removeEventListener('popstate', route); window.removeEventListener('hashchange', route); };
  }, []);
  useEffect(() => { document.title = `${labels[page]} · 私有书架原型`; }, [page]);
  const bookContext = currentLibraryBook();
  const bookSubview = page === 'cast' || page === 'chapter-audio' || page === 'characters';
  const content = bookSubview && bookContext.id !== 'harbor' ? <Page title={bookContext.title} subtitle={bookContext.author && `${bookContext.author} 著`}>
      <BookTabs active={page} go={go} />
      <Panel title={labels[page]}><p className='muted'>这本书有 {bookContext.chapterCount} 章。等待人物分析和音频任务完成。</p></Panel>
    </Page> : readMode ? <ReaderPrototype key={page} page={page} go={go} />
    : libraries.has(page) ? <Library page={page} go={go} />
    : providers.has(page) ? <Providers page={page} go={go} />
    : operations.has(page) ? <Operations page={page} go={go} />
    : page === 'cast' || page === 'chapter-audio' ? <CastWorkflow key={page} page={page} go={go} state={cast} update={setCast} />
    : <Overview go={go} />;
  return <div className={`shell ${readMode ? 'reader-shell' : ''}`}>
    {!readMode && <aside className='sidebar'><Brand /><Navigation page={page} go={go} />
      <button type='button' className='nav-item sidefoot' onClick={() => go('reader-home')}><Icon name='book' />查看读者端<Icon name='arrow' size={14} /></button></aside>}
    <main className='main'>
      <header className='topbar'>
        {!readMode && <Disclosure as='div' className='mobile-nav'>{({ close }) => <>
          <DisclosureButton className='button icon-button' aria-label='后台导航菜单'><Icon name='menu' /></DisclosureButton>
          <DisclosurePanel className='mobile-panel'><Navigation page={page} go={go} onClick={() => close()} /></DisclosurePanel>
        </>}</Disclosure>}
        <div className='crumb'>{readMode ? '读者端' : '管理后台'}<Icon name='right' size={12} /><span>{labels[page]}</span></div>
        <div className='row topbar-tools'><Badge>交互原型</Badge>{readMode && <Button onClick={() => go('home')}>回到管理后台</Button>}</div>
      </header>
      <div className='content'>{content}</div>
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
