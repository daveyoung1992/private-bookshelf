import { useEffect, useState, type ReactNode } from 'react';
import { Badge, BookTabs, Button, Icon, Modal, Page, Panel } from './ui';

type Chapter = { title: string; text: string };
type Rule = 'advert' | 'spacing' | 'punctuation';
type Version = { number: number; note: string; chapters: Chapter[]; rules: Rule[] };
type Book = {
  id: string;
  title: string;
  author: string;
  format: 'TXT' | 'EPUB';
  category: string;
  age: string;
  listed: boolean;
  description: string;
  source: Chapter[];
  versions: Version[];
};
type Group = { id: string; name: string; description: string; books: string[] };
type Member = { id: string; name: string; all: boolean; books: string[]; groups: string[]; limitAge: boolean; age: number; allowUnrated: boolean };
type Draft = Pick<Book, 'title' | 'author' | 'format' | 'category' | 'age' | 'listed' | 'source'> & {
  filename: string;
  rules: Rule[];
  groups: string[];
  members: string[];
};

const harbor: Chapter[] = [
  { title: '起雾的码头', text: '入夜时，雾从港口漫上来。林舟把那封没有落款的信折了两次，塞进口袋。\n\n「今晚还有船吗？」他问。\n\n—— 示例下载站广告 ——' },
  { title: '未寄出的信', text: '邮筒早就漆成了灰色。林舟在邮筒前站了一会儿，还是把手放回了口袋。' },
  { title: '灯塔来客', text: '灯塔的门开着。她把伞靠在墙上，  听见楼梯上有人说：「等一等！！！」\n\n—— 示例下载站广告 ——' },
  { title: '逆风航行', text: '风从船头吹来。船长把灯挂低一些，照见水面上卷起的白沫。' },
  { title: '旧船的名字', text: '蓝漆脱落的地方露出两个字：归潮。林舟在父亲的笔记上见过这个名字。' },
  { title: '天亮之前', text: '雾快散了。桌上多出一封回信，信封里装着一枚船票。' },
];
const hills: Chapter[] = [
  { title: '山脚', text: '清晨的山路还湿着。青禾听见坡下的溪水，便沿着石阶慢慢往上走。' },
  { title: '过桥', text: '木桥尽头是一间茶棚。摊主搁下书，笑着递来一杯刚泡的茶。' },
];
const categories = ['小说', '随笔', '未分类'];
const rulesCatalog: { id: Rule; label: string; detail: string; apply: (text: string) => string }[] = [
  { id: 'advert', label: '移除下载广告', detail: '删除含「示例下载站广告」的整行', apply: (text) => text.split('\n').filter((line) => !line.includes('示例下载站广告')).join('\n').trimEnd() },
  { id: 'spacing', label: '合并异常空白', detail: '将行内连续空格合并成一个空格', apply: (text) => text.replace(/[ \t\u3000]{2,}/g, ' ') },
  { id: 'punctuation', label: '合并重复标点', detail: '将连续的感叹号或问号归并为一个', apply: (text) => text.replace(/([！？!?])\1+/g, '$1') },
];
const profiles = [
  { name: '网文轻清理', description: '移除下载广告，整理正文空白和标点。', rules: ['advert', 'spacing', 'punctuation'] as Rule[] },
  { name: '基础排版', description: '合并行内空白，适用于只需整理版面的正文。', rules: ['spacing'] as Rule[] },
];

function applyRules(text: string, rules: Rule[]) {
  return rulesCatalog.reduce((result, rule) => rules.includes(rule.id) ? rule.apply(result) : result, text);
}

function cleaned(chapters: Chapter[], rules: Rule[]) {
  return chapters.map((chapter) => ({ ...chapter, text: applyRules(chapter.text, rules) }));
}

const initialBooks: Book[] = [
  { id: 'harbor', title: '雾港来信', author: '林舟', format: 'TXT', category: '小说', age: '12', listed: true, description: '一封没有落款的信，把一位旅人引到雾中的港口。', source: harbor, versions: [
    { number: 2, note: '清理下载广告及异常空白', chapters: cleaned(harbor, ['advert', 'spacing']), rules: ['advert', 'spacing'] },
    { number: 1, note: '首次导入', chapters: harbor, rules: [] },
  ] },
  { id: 'hills', title: '山路小记', author: '青禾', format: 'EPUB', category: '随笔', age: '6', listed: true, description: '从山脚到茶棚，记下沿路的人与风物。', source: hills, versions: [{ number: 1, note: '首次导入', chapters: hills, rules: [] }] },
];
const initialGroups: Group[] = [
  { id: 'family', name: '家庭共读', description: '家中读者可共读的书目。', books: ['harbor', 'hills'] },
  { id: 'weekend', name: '周末随读', description: '适合周末读完的短篇和随笔。', books: ['hills'] },
];
const initialMembers: Member[] = [
  { id: 'reader', name: '示例读者', all: true, books: [], groups: [], limitAge: false, age: 18, allowUnrated: false },
  { id: 'junior', name: '示例少年', all: false, books: [], groups: ['family'], limitAge: true, age: 10, allowUnrated: false },
  { id: 'guest', name: '示例访客', all: false, books: ['hills'], groups: [], limitAge: false, age: 18, allowUnrated: false },
];

// The app unmounts this section when opening an analysis or audio tab.
let librarySession = {
  books: initialBooks, groups: initialGroups, members: initialMembers,
  bookId: 'harbor', groupId: 'family', memberId: 'junior', resultId: '',
  profileRules: profiles.map((profile) => profile.rules),
};

export function currentLibraryBook(): { id: string; title: string; author: string; chapterCount: number } {
  const { books, bookId } = librarySession;
  const book = books.find((item) => item.id === bookId) ?? books[0];
  return { id: book.id, title: book.title, author: book.author, chapterCount: book.versions[0].chapters.length };
}

function access(book: Book, member: Member, groups: Group[]) {
  const sources = member.all ? ['全部上架书籍'] : [
    ...(member.books.includes(book.id) ? ['直接授予'] : []),
    ...groups.filter((group) => member.groups.includes(group.id) && group.books.includes(book.id)).map((group) => group.name),
  ];
  const reasons: string[] = [];
  if (!book.listed) reasons.push('书籍未上架');
  if (!sources.length) reasons.push('访问范围未覆盖');
  if (member.limitAge && (!book.age ? !member.allowUnrated : Number(book.age) > member.age)) {
    reasons.push(book.age ? `最低适龄 ${book.age} 岁` : '未标注适龄');
  }
  return { allowed: reasons.length === 0, reason: (reasons.length ? reasons : sources).join(' · ') };
}

function toggle<T>(values: T[], value: T) {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function splitText(text: string): Chapter[] {
  const chapters: Chapter[] = [];
  let title = '正文';
  let lines: string[] = [];
  for (const line of text.split(/\r\n?|\n/)) {
    if (/^(?:第[零〇一二三四五六七八九十百千万\d]+[章节回卷](?:\s*.*)?|chapter\s+\d+\b.*)$/i.test(line.trim()) && line.trim().length <= 60) {
      if (lines.join('\n').trim()) chapters.push({ title, text: lines.join('\n').trim() });
      title = line.trim();
      lines = [];
    } else {
      lines.push(line);
    }
  }
  if (lines.join('\n').trim()) chapters.push({ title, text: lines.join('\n').trim() });
  return chapters;
}

function readXml(text: string) {
  const document = new DOMParser().parseFromString(text, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('文件包含无法解析的 EPUB 文档。');
  return document;
}

function xmlElements(document: Document, name: string) {
  return Array.from(document.getElementsByTagNameNS('*', name));
}

async function readEpub(file: File) {
  // @ts-ignore The vendored browser ZIP module has no TypeScript declarations.
  const { ZipReader, BlobReader, TextWriter } = await import('../../client/vendor/foliate-js/vendor/zip.js');
  type Entry = { filename: string; uncompressedSize: number; encrypted: boolean; getData?: (writer: unknown) => Promise<string> };
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false });
  try {
    const entries: Entry[] = await reader.getEntries();
    const byPath = new Map(entries.map((entry) => [entry.filename, entry]));
    let decodedSize = 0;
    async function readEntry(path: string) {
      const entry = byPath.get(path);
      if (!entry?.getData || entry.encrypted) throw new Error('无法读取 EPUB 正文文件。');
      decodedSize += entry.uncompressedSize;
      if (decodedSize > 12 * 1024 * 1024) throw new Error('EPUB 正文超过原型的 12 MB 预览上限。');
      return entry.getData(new TextWriter());
    }
    const container = readXml(await readEntry('META-INF/container.xml'));
    const opfPath = xmlElements(container, 'rootfile')[0]?.getAttribute('full-path');
    if (!opfPath) throw new Error('未找到 EPUB 书籍目录。');
    const opf = readXml(await readEntry(opfPath));
    if (xmlElements(opf, 'meta').some((meta) => meta.getAttribute('property') === 'rendition:layout' && meta.textContent?.trim() === 'pre-paginated')) {
      throw new Error('请选择可重排版式的 EPUB。');
    }
    const manifest = xmlElements(opf, 'item').filter((item) => item.getAttribute('media-type') === 'application/xhtml+xml');
    const paths = new Map(manifest.map((item) => [item.getAttribute('id'), item.getAttribute('href')]));
    const chapters: Chapter[] = [];
    const bookUrl = new URL(opfPath, 'https://epub.invalid/');
    for (const item of xmlElements(opf, 'itemref')) {
      const href = paths.get(item.getAttribute('idref'));
      if (!href || item.getAttribute('linear') === 'no') continue;
      const url = new URL(href, bookUrl);
      if (url.origin !== bookUrl.origin) continue;
      const document = readXml(await readEntry(decodeURIComponent(url.pathname.slice(1))));
      const body = xmlElements(document, 'body')[0];
      if (!body) continue;
      body.querySelectorAll('script, style').forEach((node) => node.remove());
      const heading = body.querySelector('h1, h2, h3');
      const title = heading?.textContent?.trim() || xmlElements(document, 'title')[0]?.textContent?.trim() || `第 ${chapters.length + 1} 节`;
      heading?.remove();
      body.querySelectorAll('p, div, section, li, blockquote, br, h1, h2, h3, h4, h5, h6').forEach((node) => node.after(document.createTextNode('\n')));
      const text = (body.textContent ?? '').split('\n').map((line) => line.trim()).filter(Boolean).join('\n\n');
      if (text) chapters.push({ title, text });
    }
    return { title: xmlElements(opf, 'title')[0]?.textContent?.trim(), author: xmlElements(opf, 'creator')[0]?.textContent?.trim(), chapters };
  } finally {
    await reader.close();
  }
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field">{label}{children}</label>;
}

function Choice({ checked, onChange, children }: { checked: boolean; onChange: () => void; children: ReactNode }) {
  return <label className="row" style={{ gap: 8, width: 'fit-content' }}><input type="checkbox" checked={checked} onChange={onChange} />{children}</label>;
}

function Expand({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <details className="inset">
    <summary style={{ cursor: 'pointer' }}><strong>{label}</strong>{hint && <span className="muted" style={{ marginInlineStart: 10 }}>{hint}</span>}</summary>
    <div className="stack" style={{ marginTop: 12 }}>{children}</div>
  </details>;
}

function Table({ labels, children }: { labels: string[]; children: ReactNode }) {
  return <div style={{ overflowX: 'auto' }}><table className="table"><thead><tr>{labels.map((label) => <th key={label || 'actions'} scope="col">{label || <span aria-label="操作" />}</th>)}</tr></thead><tbody>{children}</tbody></table></div>;
}

function Passage({ text }: { text: string }) {
  return <div className="inset" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 300, overflowY: 'auto', lineHeight: 1.75 }}>{text || '此处没有正文。'}</div>;
}

function ChapterPreview({ chapters }: { chapters: Chapter[] }) {
  const [index, setIndex] = useState(0);
  const chapter = chapters[index] ?? chapters[0];
  if (!chapter) return <p className="muted">暂无可预览章节。</p>;
  return <div className="stack">
    <Field label="预览章节"><select value={chapters[index] ? index : 0} onChange={(event) => setIndex(Number(event.target.value))}>{chapters.map((item, i) => <option key={i} value={i}>{i + 1}. {item.title}</option>)}</select></Field>
    <Passage text={chapter.text} />
  </div>;
}

function RuleOptions({ selected, onChange }: { selected: Rule[]; onChange: (rules: Rule[]) => void }) {
  return <div className="stack">
    {rulesCatalog.map((rule) => <Choice key={rule.id} checked={selected.includes(rule.id)} onChange={() => onChange(toggle(selected, rule.id))}>
      <span><strong>{rule.label}</strong><br /><small className="muted">{rule.detail}</small></span>
    </Choice>)}
  </div>;
}

function CleanupComparison({ chapters, rules }: { chapters: Chapter[]; rules: Rule[] }) {
  const [index, setIndex] = useState(0);
  const chapter = chapters[index] ?? chapters[0];
  if (!chapter) return null;
  const after = applyRules(chapter.text, rules);
  const hits = rulesCatalog.filter((rule) => rules.includes(rule.id) && rule.apply(chapter.text) !== chapter.text);
  return <div className="stack">
    <Field label="对照章节"><select value={chapters[index] ? index : 0} onChange={(event) => setIndex(Number(event.target.value))}>{chapters.map((item, i) => <option key={i} value={i}>{i + 1}. {item.title}</option>)}</select></Field>
    <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}><Badge tone={hits.length ? 'green' : 'neutral'}>{hits.length ? `命中 ${hits.length} 条规则` : '本章无变化'}</Badge>{hits.length > 0 && <span className="muted">{hits.map((rule) => rule.label).join(' · ')} · 减少 {chapter.text.length - after.length} 字符</span>}</div>
    <div className="form-grid">
      <div className="stack" style={{ minWidth: 0 }}><strong>原文</strong><Passage text={chapter.text} /></div>
      <div className="stack" style={{ minWidth: 0 }}><strong>清理后</strong><Passage text={after} /></div>
    </div>
  </div>;
}

function ScopeTable({ rows, label }: { rows: { name: string; allowed: boolean; reason: string }[]; label: string }) {
  return <Table labels={[label, '访问结果', '原因']}>
    {rows.map(({ name, allowed, reason }, index) => <tr key={index}><td>{name}</td><td><Badge tone={allowed ? 'green' : 'neutral'}>{allowed ? '可读' : '不可读'}</Badge></td><td className="muted">{reason}</td></tr>)}
  </Table>;
}

export function Library({ page, go }: { page: string; go: (page: string) => void }) {
  const [books, setBooks] = useState(librarySession.books);
  const [groups, setGroups] = useState(librarySession.groups);
  const [members, setMembers] = useState(librarySession.members);
  const [bookId, setBookId] = useState(librarySession.bookId);
  const [groupId, setGroupId] = useState(librarySession.groupId);
  const [memberId, setMemberId] = useState(librarySession.memberId);
  const [resultId, setResultId] = useState(librarySession.resultId);
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState('all');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [step, setStep] = useState<'pick' | 'preview' | 'publish'>('pick');
  const [cleanupMode, setCleanupMode] = useState<'book' | 'import'>('book');
  const [importRules, setImportRules] = useState<Rule[]>([]);
  const [bookRules, setBookRules] = useState<Rule[] | null>(null);
  const [accessMode, setAccessMode] = useState<'book' | 'member'>('book');
  const [saved, setSaved] = useState('');
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  const [bookEdit, setBookEdit] = useState<Book | null>(null);
  const [groupEdit, setGroupEdit] = useState<Group | null>(null);
  const [memberEdit, setMemberEdit] = useState<Member | null>(null);
  const [profileRules, setProfileRules] = useState(librarySession.profileRules);
  const [dialog, setDialog] = useState<{
    title: string; description?: string; content?: ReactNode; label?: string; confirm?: () => void; danger?: boolean;
  } | null>(null);

  useEffect(() => {
    librarySession = { books, groups, members, bookId, groupId, memberId, resultId, profileRules };
  }, [books, groups, members, bookId, groupId, memberId, resultId, profileRules]);

  const book = books.find((item) => item.id === bookId) ?? books[0];
  const group = groups.find((item) => item.id === groupId) ?? groups[0];
  const member = members.find((item) => item.id === memberId) ?? members[0];
  const activeBook = bookEdit?.id === book.id ? bookEdit : book;
  const activeGroup = groupEdit?.id === group.id ? groupEdit : group;
  const activeMember = memberEdit?.id === member.id ? memberEdit : member;
  const currentVersion = book.versions[0];

  const navigate = (destination: string) => {
    setSaved('');
    go(destination);
  };
  const back = (destination: string, label: string) => <Button tone="quiet" onClick={() => navigate(destination)}><Icon name="back" size={16} />{label}</Button>;
  const tabs = (active: string) => <BookTabs active={active} go={navigate} />;
  const notice = saved && <span className="muted" role="status">{saved}</span>;
  const replaceBook = (next: Book) => setBooks((items) => items.map((item) => item.id === next.id ? next : item));
  const beginUpload = () => {
    setDraft(null);
    setStep('pick');
    setFileError('');
    setCleanupMode('book');
    navigate('upload');
  };
  const selectBook = (id: string) => {
    setBookId(id);
    setBookEdit(null);
    setCleanupMode('book');
    setBookRules(null);
    navigate('book');
  };
  const setFile = (source: Chapter[], filename: string, format: Book['format'], title: string, author = '') => {
    setDraft({ source, filename, format, title, author, category: '未分类', age: '', listed: false, rules: [], groups: [], members: [] });
    setFileError('');
    setStep('preview');
  };

  async function selectLocal(file: File) {
    const format = file.name.toLowerCase().endsWith('.txt') ? 'TXT' : file.name.toLowerCase().endsWith('.epub') ? 'EPUB' : null;
    setFileError('');
    if (!format || file.size > 12 * 1024 * 1024) {
      setFileError('请选择 12 MB 以内的 TXT 或 EPUB 文件。');
      return;
    }
    setReading(true);
    try {
      let title = file.name.replace(/\.[^.]+$/, '');
      let author = '';
      let chapters: Chapter[];
      if (format === 'EPUB') {
        const result = await readEpub(file);
        title = result.title || title;
        author = result.author || '';
        chapters = result.chapters;
      } else {
        const bytes = await file.arrayBuffer();
        const signature = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
        let text: string;
        if (signature[0] === 0xff && signature[1] === 0xfe) {
          text = new TextDecoder('utf-16le').decode(bytes);
        } else if (signature[0] === 0xfe && signature[1] === 0xff) {
          text = new TextDecoder('utf-16be').decode(bytes);
        } else {
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
          catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
        }
        chapters = splitText(text);
      }
      if (!chapters.length) throw new Error('文件中没有可预览的正文。');
      setFile(chapters, file.name, format, title, author);
    } catch (error) {
      setFileError(error instanceof Error ? `解析失败。${error.message}` : '解析失败，请更换文件。');
    } finally {
      setReading(false);
    }
  }

  function publishVersion(chapters: Chapter[], rules: Rule[], note: string) {
    replaceBook({ ...book, versions: [{ number: currentVersion.number + 1, note, chapters, rules }, ...book.versions] });
    setBookEdit(null);
    setBookRules(null);
    navigate('versions');
    setSaved('新版正文已发布。');
  }

  function planImport(input: Draft) {
    const id = 'import-' + (books.length + 1);
    const newBook: Book = {
      id, title: input.title.trim(), author: input.author.trim(), format: input.format, category: input.category, age: input.age, listed: input.listed,
      description: '', source: input.source,
      versions: [{ number: 1, note: '首次导入', chapters: cleaned(input.source, input.rules).filter(({ text }) => text.trim()), rules: input.rules }],
    };
    const nextGroups = groups.map((item) => input.groups.includes(item.id) ? { ...item, books: [...item.books, id] } : item);
    const nextMembers = members.map((item) => input.members.includes(item.id) ? { ...item, books: [...item.books, id] } : item);
    return { newBook, nextGroups, nextMembers };
  }

  const ageSelect = (value: string, onChange: (value: string) => void) => <select value={value} onChange={(event) => onChange(event.target.value)}>
    <option value="">未标注</option>{['6', '9', '12', '16', '18'].map((age) => <option value={age} key={age}>{age} 岁及以上</option>)}
  </select>;
  const categorySelect = (value: string, onChange: (value: string) => void) => <select value={value} onChange={(event) => onChange(event.target.value)}>{categories.map((name) => <option key={name}>{name}</option>)}</select>;
  const previewMembers = (targetBook: Book, targetMembers = members, targetGroups = groups) => <ScopeTable label="成员" rows={targetMembers.map((item) => ({ name: item.name, ...access(targetBook, item, targetGroups) }))} />;
  const previewBooks = (targetMember: Member) => <ScopeTable label="书籍" rows={books.map((item) => ({ name: item.title, ...access(item, targetMember, groups) }))} />;
  const previewButton = (target: Book, version = target.versions[0]) => <Button onClick={() => setDialog({ title: `${target.title} · 正文 v${version.number}`, content: <ChapterPreview chapters={version.chapters} /> })}>预览正文</Button>;
  const cover = (item: Book) => <span className="mini-cover" aria-hidden="true">{Array.from(item.title).slice(0, 2).join('')}</span>;
  const listing = (item: Book) => <Badge tone={item.listed ? 'green' : 'neutral'}>{item.listed ? '已上架' : '未上架'}</Badge>;

  let content: ReactNode;
  switch (page) {
    case 'books': {
      const query = filter.trim().toLowerCase();
      const results = books.filter((item) => `${item.title} ${item.author}`.toLowerCase().includes(query) && (status === 'all' || item.listed === (status === 'listed')));
      content = <Page title="书库" subtitle="管理书籍、正文版本和上架状态。" actions={<Button tone="primary" onClick={beginUpload}><Icon name="upload" size={16} />导入书籍</Button>}>
        <div className="stack">
          <div className="row" style={{ flexWrap: 'wrap' }}><Button onClick={() => navigate('collections')}>分类与分组</Button><Button onClick={() => navigate('profiles')}>清理配置</Button></div>
          <Panel>
            <div className="toolbar">
              <div className="row"><Icon name="search" size={17} /><input type="search" aria-label="按书名或作者搜索" placeholder="搜索书名或作者" value={filter} onChange={(event) => setFilter(event.target.value)} /></div>
              <select aria-label="上架状态" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">全部状态</option><option value="listed">已上架</option><option value="unlisted">未上架</option></select>
              <span className="muted">{results.length} 本书</span>
            </div>
            <Table labels={['书籍', '分类', '适龄', '正文版本', '状态', '']}>
              {results.map((item) => <tr key={item.id}>
                <td><div className="row">{cover(item)}<div><strong>{item.title}</strong><br /><small className="muted">{item.author || '作者未标注'} · {item.format}</small></div></div></td>
                <td>{item.category}</td><td>{item.age ? `${item.age}+` : '未标注'}</td><td>v{item.versions[0].number}</td><td>{listing(item)}</td>
                <td><Button tone="quiet" onClick={() => selectBook(item.id)} aria-label={`打开《${item.title}》`}>打开<Icon name="right" size={15} /></Button></td>
              </tr>)}
              {!results.length && <tr><td colSpan={6} className="muted">没有匹配的书籍。</td></tr>}
            </Table>
          </Panel>
        </div>
      </Page>;
      break;
    }
    case 'book':
      content = <Page title={book.title} subtitle={`${book.author || '作者未标注'} · ${book.format} · 正文 v${currentVersion.number}`} actions={back('books', '返回书库')}>
        <div className="stack">{tabs('book')}
          <Panel title="书籍资料" actions={listing(book)}>
            <div className="stack">
              <div className="form-grid">
                <Field label="书名"><input value={activeBook.title} onChange={(event) => setBookEdit({ ...activeBook, title: event.target.value })} /></Field>
                <Field label="作者"><input value={activeBook.author} onChange={(event) => setBookEdit({ ...activeBook, author: event.target.value })} /></Field>
                <Field label="分类">{categorySelect(activeBook.category, (category) => setBookEdit({ ...activeBook, category }))}</Field>
                <Field label="最低适龄">{ageSelect(activeBook.age, (age) => setBookEdit({ ...activeBook, age }))}</Field>
              </div>
              <Field label="简介"><textarea rows={3} value={activeBook.description} onChange={(event) => setBookEdit({ ...activeBook, description: event.target.value })} /></Field>
              <div className="row" style={{ flexWrap: 'wrap' }}><Button tone="primary" disabled={!activeBook.title.trim() || !bookEdit} onClick={() => {
                replaceBook({ ...activeBook, title: activeBook.title.trim(), author: activeBook.author.trim() });
                setBookEdit(null);
                setSaved('书籍资料已保存。');
              }}>保存资料</Button>{previewButton(book)}{notice}</div>
            </div>
          </Panel>
          <Panel title="上架与读者访问">
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <Button onClick={() => { setAccessMode('book'); navigate('access'); }}>查看可读成员</Button>
              <Button tone={book.listed ? 'danger' : 'primary'} onClick={() => setDialog({
                title: `${book.listed ? '下架' : '上架'}《${book.title}》`, label: book.listed ? '确认下架' : '确认上架', danger: book.listed,
                description: book.listed ? '下架后，读者将失去访问权。正文、授权记录和阅读进度会保留。' : '上架后，符合访问范围和适龄条件的成员可阅读。',
                confirm: () => { replaceBook({ ...book, listed: !book.listed }); setBookEdit(null); setSaved(book.listed ? '书籍已下架。' : '书籍已上架。'); },
              })}>{book.listed ? '下架书籍' : '上架书籍'}</Button>
            </div>
          </Panel>
        </div>
      </Page>;
      break;
    case 'versions':
      content = <Page title="正文版本" subtitle={`《${book.title}》 · 阅读与单音色朗读使用当前发布版本。`} actions={back('book', '返回书籍')}>
        <div className="stack">{tabs('versions')}
          <Panel title="版本记录" actions={<Button tone="primary" onClick={() => { setBookRules(currentVersion.rules); setCleanupMode('book'); navigate('cleanup'); }}>重新清理</Button>}>
            {notice}
            <Table labels={['版本', '来源', '章节', '状态', '']}>
              {book.versions.map((version) => <tr key={version.number}>
                <td><strong>v{version.number}</strong></td><td>{version.note}</td><td>{version.chapters.length} 章</td>
                <td><Badge tone={version === currentVersion ? 'green' : 'neutral'}>{version === currentVersion ? '当前发布' : '已归档'}</Badge></td>
                <td><div className="row" style={{ flexWrap: 'wrap' }}>{previewButton(book, version)}{version !== currentVersion && <Button onClick={() => setDialog({
                  title: `回退到正文 v${version.number}`, label: '确认回退',
                  description: `将旧正文发布为 v${currentVersion.number + 1}，现行 v${currentVersion.number} 继续归档。新版配音发布前，分角色朗读暂停提供。`,
                  confirm: () => publishVersion(version.chapters, version.rules, `回退自 v${version.number}`),
                })}>回退</Button>}</div></td>
              </tr>)}
            </Table>
          </Panel>
        </div>
      </Page>;
      break;
    case 'upload': {
      const plan = draft && planImport(draft);
      content = <Page title="导入书籍" subtitle="从 TXT 或可重排 EPUB 准备正文。" actions={back('books', '返回书库')}>
        <div className="stack">
          <div className="row" aria-label="导入进度" style={{ flexWrap: 'wrap', gap: 8 }}>
            <Badge tone={step === 'pick' ? 'green' : 'neutral'}>选择文件</Badge><Icon name="right" size={14} /><Badge tone={step === 'preview' ? 'green' : 'neutral'}>预览正文</Badge><Icon name="right" size={14} /><Badge tone={step === 'publish' ? 'green' : 'neutral'}>入库设置</Badge>
          </div>
          {step === 'pick' || !draft ? <div className="form-grid">
            <Panel title="本地文件"><div className="stack">
              <div className="inset stack"><Icon name="upload" size={24} /><Field label="选择 TXT 或 EPUB"><input type="file" accept=".txt,.epub,text/plain,application/epub+zip" disabled={reading} onChange={(event) => { const file = event.target.files?.[0]; if (file) void selectLocal(file); event.target.value = ''; }} /></Field></div>
              {reading && <p role="status" className="muted">正在读取正文…</p>}{fileError && <p role="alert">{fileError}</p>}
            </div></Panel>
            <Panel title="试用示例"><div className="stack">
              <div className="row between"><span><strong>雾港来信</strong><br /><small className="muted">林舟 · {harbor.length} 章</small></span><Button disabled={reading} onClick={() => setFile(harbor, '雾港来信.txt', 'TXT', '雾港来信', '林舟')}>选择 TXT</Button></div>
              <div className="row between"><span><strong>山路小记</strong><br /><small className="muted">青禾 · 2 节</small></span><Button disabled={reading} onClick={() => setFile(hills, '山路小记.epub', 'EPUB', '山路小记', '青禾')}>选择 EPUB</Button></div>
            </div></Panel>
          </div> : step === 'preview' ? <Panel title="目录与原文" actions={<Badge tone="green">{draft.format} · {draft.source.length} 节</Badge>}>
            <div className="stack"><span className="muted">{draft.filename}</span><ChapterPreview key={draft.filename} chapters={draft.source} />
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <Button tone="quiet" onClick={() => setStep('pick')}>更换文件</Button>
                <Button onClick={() => { setCleanupMode('import'); setImportRules(draft.rules); navigate('cleanup'); }}>{draft.rules.length ? '调整清理' : '预览清理（可选）'}</Button>
                <Button tone="primary" onClick={() => setStep('publish')}>继续入库</Button>
              </div>
            </div>
          </Panel> : <div className="stack">
            <Panel title="书籍资料" actions={<Badge>{plan?.newBook.versions[0].chapters.length} 节 · {draft.rules.length ? `应用 ${draft.rules.length} 条清理规则` : '使用原文'}</Badge>}>
              <div className="form-grid">
                <Field label="书名"><input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></Field>
                <Field label="作者"><input value={draft.author} onChange={(event) => setDraft({ ...draft, author: event.target.value })} /></Field>
                <Field label="分类">{categorySelect(draft.category, (category) => setDraft({ ...draft, category }))}</Field>
                <Field label="最低适龄">{ageSelect(draft.age, (age) => setDraft({ ...draft, age }))}</Field>
              </div>
            </Panel>
            <Panel title="授权与上架">
              <div className="stack">
                <Choice checked={draft.listed} onChange={() => setDraft({ ...draft, listed: !draft.listed })}>入库后立即上架</Choice>
                <Expand label="加入授权分组" hint={`已选 ${draft.groups.length} 个`}>
                  {groups.map((item) => <Choice key={item.id} checked={draft.groups.includes(item.id)} onChange={() => setDraft({ ...draft, groups: toggle(draft.groups, item.id) })}>{item.name}</Choice>)}
                </Expand>
                <Expand label="直接授权成员" hint={`已选 ${draft.members.length} 位`}>
                  {members.filter((item) => !item.all).map((item) => <Choice key={item.id} checked={draft.members.includes(item.id)} onChange={() => setDraft({ ...draft, members: toggle(draft.members, item.id) })}>{item.name}</Choice>)}
                  <small className="muted">拥有全库权限的成员仍需满足适龄条件。</small>
                </Expand>
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <Button tone="quiet" onClick={() => setStep('preview')}>返回预览</Button>
                  <Button onClick={() => plan && setDialog({ title: '上架权限预览', description: '按当前上架选项、成员授权和年龄限制试算。', content: previewMembers(plan.newBook, plan.nextMembers, plan.nextGroups) })}>预览读者权限</Button>
                  <Button tone="primary" disabled={!draft.title.trim() || !plan?.newBook.versions[0].chapters.length} onClick={() => {
                    if (!plan) return;
                    setBooks([...books, plan.newBook]); setGroups(plan.nextGroups); setMembers(plan.nextMembers);
                    setBookId(plan.newBook.id); setResultId(plan.newBook.id); setBookEdit(null); setGroupEdit(null); setMemberEdit(null); setBookRules(null);
                    setDraft(null); setStep('pick'); setCleanupMode('book'); navigate('import-result');
                  }}>{draft.listed ? '入库并上架' : '保存到书库'}</Button>
                </div>
              </div>
            </Panel>
          </div>}
        </div>
      </Page>;
      break;
    }
    case 'cleanup': {
      const importing = cleanupMode === 'import' && draft !== null;
      const source = importing ? draft.source : book.source;
      const selected = importing ? importRules : bookRules ?? currentVersion.rules;
      const updateRules = importing ? setImportRules : setBookRules;
      const nextChapters = cleaned(source, selected);
      const retained = nextChapters.filter(({ text }) => text.trim());
      const changed = source.filter((chapter, i) => chapter.text !== nextChapters[i].text).length;
      const differs = JSON.stringify(retained) !== JSON.stringify(currentVersion.chapters) || rulesCatalog.some(({ id }) => selected.includes(id) !== currentVersion.rules.includes(id));
      content = <Page title="预览清理" subtitle={`《${importing ? draft.title : book.title}》 · ${source.length} 节原文`} actions={importing ? <Button tone="quiet" onClick={() => { setStep('preview'); navigate('upload'); }}>返回原文预览</Button> : back('versions', '返回正文版本')}>
        <div className="stack">
          <Panel title="清理配置" actions={<Badge>{selected.length} 条已启用</Badge>}>
            <div className="stack">
              <Field label="从规则组复制"><select value="" onChange={(event) => { if (event.target.value !== '') updateRules(profileRules[Number(event.target.value)]); }}><option value="">选择规则组</option>{profiles.map((profile, i) => <option key={profile.name} value={i}>{profile.name}</option>)}</select></Field>
              <Expand label="清理规则" hint="按列表顺序执行"><RuleOptions selected={selected} onChange={updateRules} /></Expand>
            </div>
          </Panel>
          <Panel title="删改对照" actions={<Badge tone={changed ? 'amber' : 'neutral'}>{changed} 节有变化</Badge>}>
            <div className="stack">
              <CleanupComparison key={importing ? draft.filename : book.id} chapters={source} rules={selected} />
              {retained.length < source.length && <p role="status" className="muted">清理结果中有 {source.length - retained.length} 节空章，入库或发布时会跳过。</p>}
              <div className="row" style={{ flexWrap: 'wrap' }}>
                {importing ? <>
                  <Button tone="quiet" onClick={() => { setDraft({ ...draft, rules: [] }); setStep('publish'); navigate('upload'); }}>跳过清理</Button>
                  <Button tone="primary" disabled={!retained.length} onClick={() => { setDraft({ ...draft, rules: selected }); setStep('publish'); navigate('upload'); }}>应用并继续</Button>
                </> : <Button tone="primary" disabled={!retained.length || !differs} onClick={() => setDialog({
                  title: `发布正文 v${currentVersion.number + 1}`, label: '确认发布',
                  description: `新版保留 ${retained.length} 节，当前正文将归档。新版配音发布前，分角色朗读暂停提供。`,
                  confirm: () => publishVersion(retained, selected, '重新清理原文'),
                })}>发布新版本</Button>}
              </div>
            </div>
          </Panel>
        </div>
      </Page>;
      break;
    }
    case 'profiles':
      content = <Page title="清理配置" subtitle="在导入或重新清理时，可从规则组复制一套规则。" actions={back('books', '返回书库')}>
        <Panel title="共享规则组"><div className="stack">
          {profiles.map((profile, index) => <Expand key={profile.name} label={profile.name} hint={`${profileRules[index].length} 条已启用`}>
            <p className="muted">{profile.description}</p>
            <RuleOptions selected={profileRules[index]} onChange={(rules) => setProfileRules((current) => current.map((existing, i) => i === index ? rules : existing))} />
          </Expand>)}
        </div></Panel>
      </Page>;
      break;
    case 'import-result': {
      const imported = books.find((item) => item.id === resultId);
      if (!imported) {
        content = <Page title="导入结果" actions={back('books', '返回书库')}>
          <Panel><p className="muted">本次会话暂无导入结果。</p><Button tone="primary" onClick={beginUpload}>导入书籍</Button></Panel>
        </Page>;
        break;
      }
      const readers = members.filter((item) => access(imported, item, groups).allowed).length;
      const version = imported.versions[0];
      content = <Page title="导入完成" subtitle="首个正文版本已入库，可从原文重新清理。" actions={back('books', '返回书库')}>
        <Panel title={imported.title} actions={listing(imported)}><div className="stack">
          <div className="inset row" style={{ flexWrap: 'wrap' }}><Icon name="check" size={20} /><span>正文 v{version.number} · {version.chapters.length} 节 · {readers} 位成员可读</span></div>
          <div className="row" style={{ flexWrap: 'wrap' }}><Button tone="primary" onClick={() => selectBook(imported.id)}>查看书籍</Button><Button onClick={() => { setBookId(imported.id); setAccessMode('book'); navigate('access'); }}>查看授权结果</Button><Button tone="quiet" onClick={beginUpload}>继续导入</Button></div>
        </div></Panel>
      </Page>;
      break;
    }
    case 'collections':
      content = <Page title="分类与分组" subtitle="分类用于浏览，分组用于向成员授权。" actions={back('books', '返回书库')}>
        <div className="stack">
          <Panel title="授权分组"><Table labels={['分组', '书籍', '获授成员', '']}>
            {groups.map((item) => <tr key={item.id}><td><strong>{item.name}</strong><br /><small className="muted">{item.description}</small></td><td>{item.books.length} 本</td><td>{members.filter((person) => person.groups.includes(item.id)).length} 位</td>
              <td><Button tone="quiet" onClick={() => { setGroupId(item.id); setGroupEdit(null); navigate('group'); }}>管理<Icon name="chevron" size={15} /></Button></td></tr>)}
          </Table></Panel>
          <Panel title="书籍分类"><div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>{categories.map((category) => <Badge key={category}>{category} · {books.filter((item) => item.category === category).length} 本</Badge>)}</div></Panel>
        </div>
      </Page>;
      break;
    case 'group': {
      const granted = members.filter((item) => item.groups.includes(group.id));
      const proposed = groups.map((item) => item.id === group.id ? activeGroup : item);
      const changes = granted.flatMap((person) => books.flatMap((item) => {
        const before = access(item, person, groups);
        const after = access(item, person, proposed);
        return before.allowed === after.allowed ? [] : [{ name: `${person.name} · ${item.title}`, ...after }];
      }));
      content = <Page title={group.name} subtitle="调整分组书单，预览成员实际阅读权限的变化。" actions={back('collections', '返回分类与分组')}>
        <div className="stack">
          <Panel title="分组设置"><div className="stack">
            <div className="form-grid">
              <Field label="分组名称"><input value={activeGroup.name} onChange={(event) => setGroupEdit({ ...activeGroup, name: event.target.value })} /></Field>
              <Field label="说明"><input value={activeGroup.description} onChange={(event) => setGroupEdit({ ...activeGroup, description: event.target.value })} /></Field>
            </div>
            <Expand label="分组书籍" hint={`已选 ${activeGroup.books.length} 本`}>
              {books.map((item) => <Choice key={item.id} checked={activeGroup.books.includes(item.id)} onChange={() => setGroupEdit({ ...activeGroup, books: toggle(activeGroup.books, item.id) })}>{item.title}</Choice>)}
            </Expand>
            <Expand label="获授成员" hint={`${granted.length} 位`}>
              {granted.length ? granted.map((item) => <Button key={item.id} tone="quiet" onClick={() => { setMemberId(item.id); setMemberEdit(null); navigate('member'); }}>{item.name}<Icon name="chevron" size={15} /></Button>) : <span className="muted">尚无成员获授本分组。</span>}
            </Expand>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <Button onClick={() => setDialog({ title: '分组变更预览', content: changes.length ? <ScopeTable label="成员与书籍" rows={changes} /> : <p className="muted">当前设置不会改变成员可读书目。</p> })}>预览影响</Button>
              <Button tone="primary" disabled={!groupEdit || !activeGroup.name.trim()} onClick={() => {
                setGroups(groups.map((item) => item.id === group.id ? { ...activeGroup, name: activeGroup.name.trim() } : item));
                setGroupEdit(null); setSaved('分组已保存。');
              }}>保存分组</Button>{notice}
            </div>
          </div></Panel>
        </div>
      </Page>;
      break;
    }
    case 'members':
      content = <Page title="成员" subtitle="查看和配置成员的阅读范围与年龄限制。">
        <Panel><Table labels={['成员', '访问范围', '年龄限制', '可读书籍', '']}>
          {members.map((item) => <tr key={item.id}><td><strong>{item.name}</strong></td><td>{item.all ? '全部上架书籍' : `${item.books.length} 本直接授权 · ${item.groups.length} 个分组`}</td><td>{item.limitAge ? `按 ${item.age} 岁筛选` : '未启用'}</td><td>{books.filter((target) => access(target, item, groups).allowed).length} 本</td>
            <td><Button tone="quiet" onClick={() => { setMemberId(item.id); setMemberEdit(null); navigate('member'); }}>管理<Icon name="chevron" size={15} /></Button></td></tr>)}
        </Table></Panel>
      </Page>;
      break;
    case 'member': {
      const edit = (changes: Partial<Member>) => setMemberEdit({ ...activeMember, ...changes });
      const count = books.filter((item) => access(item, activeMember, groups).allowed).length;
      content = <Page title={member.name} subtitle="阅读范围和年龄限制共同决定成员能读哪些书。" actions={back('members', '返回成员')}>
        <Panel title="阅读权限" actions={<Badge tone="green">试算可读 {count} 本</Badge>}>
          <div className="stack">
            <Expand label="访问范围" hint={activeMember.all ? '全部上架书籍' : `${activeMember.books.length} 本直接授权 · ${activeMember.groups.length} 个分组`}>
              <Field label="范围类型"><select value={activeMember.all ? 'all' : 'picked'} onChange={(event) => edit({ all: event.target.value === 'all' })}><option value="all">全部上架书籍</option><option value="picked">指定书籍和分组</option></select></Field>
              {!activeMember.all && <>
                <Expand label="授权分组" hint={`已选 ${activeMember.groups.length} 个`}>{groups.map((item) => <Choice key={item.id} checked={activeMember.groups.includes(item.id)} onChange={() => edit({ groups: toggle(activeMember.groups, item.id) })}>{item.name}</Choice>)}</Expand>
                <Expand label="直接授权书籍" hint={`已选 ${activeMember.books.length} 本`}>{books.map((item) => <Choice key={item.id} checked={activeMember.books.includes(item.id)} onChange={() => edit({ books: toggle(activeMember.books, item.id) })}>{item.title}</Choice>)}</Expand>
              </>}
            </Expand>
            <Expand label="年龄限制" hint={activeMember.limitAge ? `按 ${activeMember.age} 岁筛选` : '未启用'}>
              <Choice checked={activeMember.limitAge} onChange={() => edit({ limitAge: !activeMember.limitAge })}>按成员年龄限制书籍</Choice>
              {activeMember.limitAge && <>
                <Field label="成员年龄"><select value={activeMember.age} onChange={(event) => edit({ age: Number(event.target.value) })}>{Array.from({ length: 19 }, (_, age) => <option key={age} value={age}>{age === 18 ? '18 岁及以上' : `${age} 岁`}</option>)}</select></Field>
                <Choice checked={activeMember.allowUnrated} onChange={() => edit({ allowUnrated: !activeMember.allowUnrated })}>允许阅读未标注适龄的书籍</Choice>
              </>}
            </Expand>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              <Button onClick={() => { setAccessMode('member'); navigate('access'); }}>预览实际可读范围</Button>
              <Button tone="primary" disabled={!memberEdit} onClick={() => { setMembers(members.map((item) => item.id === member.id ? activeMember : item)); setMemberEdit(null); setSaved('成员权限已保存。'); }}>保存权限</Button>{notice}
            </div>
          </div>
        </Panel>
      </Page>;
      break;
    }
    case 'access': {
      const byMember = accessMode === 'member';
      content = <Page title="权限预览" subtitle={byMember ? `成员 · ${member.name}` : `书籍 · 《${book.title}》`} actions={back(byMember ? 'member' : 'book', byMember ? '返回成员' : '返回书籍')}>
        <Panel title={byMember ? '成员可读范围' : '书籍可读成员'} actions={byMember ? <Badge tone={memberEdit ? 'amber' : 'neutral'}>{memberEdit ? '试算未保存的权限' : '当前权限'}</Badge> : listing(book)}>
          {byMember ? previewBooks(activeMember) : previewMembers(book)}
        </Panel>
      </Page>;
      break;
    }
    default:
      return null;
  }

  return <>{content}{dialog && <Modal open title={dialog.title} description={dialog.description} onClose={() => setDialog(null)} actions={<>
    <Button tone="quiet" onClick={() => setDialog(null)}>{dialog.confirm ? '取消' : '关闭'}</Button>
    {dialog.confirm && <Button tone={dialog.danger ? 'danger' : 'primary'} onClick={() => { dialog.confirm?.(); setDialog(null); }}>{dialog.label || '确认'}</Button>}
  </>}>{dialog.content}</Modal>}</>;
}
