import { Button, Disclosure, DisclosureButton, DisclosurePanel, Radio, RadioGroup } from '@headlessui/react';
import { AudioLines, ChevronDown, ChevronLeft, RefreshCw, Users } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { readCharacters, type BookCharacters, type CharacterClient } from '@/services/privateBookshelf/apiCharacters';
import { ApiError } from '@/services/privateBookshelf/apiTransport';
import { useThemeStore } from '@/store/themeStore';
import { shelfSchemeVars } from './colorSchemes';
import s from './ReaderCharacters.module.css';
import { TemporaryVoice } from './TemporaryVoice';

export type ReaderCharactersProps = {
  client: CharacterClient;
  bookId: string;
  bookTitle: string;
  /** Zero-based reader index. Omit when there is no current chapter. */
  chapterIndex?: number | null;
  initialView?: BookCharacters['view'];
  onBack: () => void;
  backLabel?: string;
};

const colors = ['#1d7968', '#486989', '#a45f33', '#5d4c8a', '#67783e'];
const initial = (name: string) => Array.from(name.trim()).at(-1);
const sharedDialogue = '同章对白';

function briefStatusMessage(data: BookCharacters) {
  if (data.brief_status === 'ready') return null;
  if (data.brief_status === 'not_triggered') {
    return data.analysis_incomplete ? '全书分析完成后会自动生成人物简介。' : '人物简介待自动生成。';
  }
  const status = data.brief_status === 'pending' ? '人物简介生成中。' : '人物简介生成失败。';
  const hasPrevious = data.characters.some(({ tier, identity, intro }) => tier || identity || intro) ||
    data.relations.some(({ label }) => label !== sharedDialogue);
  return hasPrevious ? `${status}当前展示上一份人物资料。` : status;
}

function Relations({ data }: { data: BookCharacters }) {
  const people = new Map(data.characters.map((person, index) => [person.id, {
    ...person, color: colors[index % colors.length],
  }]));
  const links = data.relations.flatMap(({ from_id, to_id, label }) => {
    const from = people.get(from_id);
    const to = people.get(to_id);
    return from && to && from !== to && label ? [{ from, to, label }] : [];
  });
  if (!links.length) return null;
  const coOccurrence = links.every(({ label }) => label === sharedDialogue);
  // Keep both ends of each displayed line. A simple slice can leave five isolated nodes.
  const adjacent = new Map<string, Set<string>>();
  for (const { from, to } of links) {
    if (!adjacent.has(from.id)) adjacent.set(from.id, new Set());
    if (!adjacent.has(to.id)) adjacent.set(to.id, new Set());
    adjacent.get(from.id)!.add(to.id);
    adjacent.get(to.id)!.add(from.id);
  }
  const remaining = [...people.values()].filter(person => adjacent.has(person.id));
  const nodes: typeof remaining = [];
  while (remaining.length && nodes.length < 5) {
    const previous = nodes.at(-1);
    const next = previous ? remaining.findIndex(person => adjacent.get(previous.id)?.has(person.id)) : -1;
    const index = next >= 0 ? next : remaining.findIndex(person => nodes.some(node => adjacent.get(node.id)?.has(person.id)));
    if (index < 0 && nodes.length === 4) break;
    nodes.push(remaining.splice(Math.max(index, 0), 1)[0]!);
  }
  const positions = new Map(nodes.map((person, index) => {
    const angle = 2 * Math.PI * index / nodes.length - (nodes.length === 2 ? 0 : Math.PI / 2);
    return [person, { x: 170 + 111 * Math.cos(angle), y: 110 + 78 * Math.sin(angle) }];
  }));
  return (
    <div className={s['graph']}>
      {coOccurrence && <p className={s['legend']}><strong>同章对白</strong>连线表示两人在同一章都有对白</p>}
      <svg viewBox={nodes.length === 2 ? '0 60 340 105' : '0 0 340 236'} role='img'
        aria-label={coOccurrence ? '同章对白简图' : '人物关系简图'} textAnchor='middle'>
        {links.map(({ from, to, label }, index) => {
          const a = positions.get(from);
          const b = positions.get(to);
          if (!a || !b) return null;
          return (
            <g key={index}>
              <title>{from.name} · {label} · {to.name}</title>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke='var(--accent)' strokeOpacity='.45' strokeWidth={1.6} />
              {!coOccurrence && <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 5} fontSize='12' fill='var(--sub)'>
                {Array.from(label).slice(0, 5).join('')}
              </text>}
            </g>
          );
        })}
        {nodes.map(person => {
          const point = positions.get(person)!;
          return (
            <g key={person.id} transform={`translate(${point.x} ${point.y})`}>
              <circle r='22' fill={person.color} />
              <text y='6' fontSize='17' fontWeight='700' fill='white'>{initial(person.name)}</text>
              <text y='38' fontSize='13' fill='var(--ink)' stroke='var(--surface)' strokeWidth='5' paintOrder='stroke'>{Array.from(person.name).slice(0, 6).join('')}</text>
            </g>
          );
        })}
      </svg>
      <Disclosure>
        <DisclosureButton className={s['action']}>{coOccurrence ? '全部同章对白' : '全部关系'}（{links.length}）<ChevronDown size={16} /></DisclosureButton>
        <DisclosurePanel as='ul'>
          {links.map(({ from, to, label }, index) => <li key={index}>{from.name} · {label} · {to.name}</li>)}
        </DisclosurePanel>
      </Disclosure>
    </div>
  );
}

function CharacterList({ data, labels, client, login, bookId }: {
  data: BookCharacters; labels?: Map<string, string>; client: CharacterClient; login: string; bookId: string;
}) {
  if (!data.characters.length) return (
    <div className={s['notice']} role='status'>
      <Users size={26} aria-hidden='true' />
      <strong>{data.view === 'chapter' ? '本章暂无人物资料' : '本书暂无人物资料'}</strong>
    </div>
  );
  return (
    <>
      {data.relations.length > 0 && <Relations data={data} />}
      <div className={s['summary']}>
        <h3>{data.view === 'chapter' ? '本章人物' : '全本人物'}</h3>
        <span>已配音 {data.cast.voiced} / {data.cast.total}</span>
      </div>
      <ul className={s['cards']}>
        {data.characters.map((person, index) => {
          const label = person.voice_id && labels?.get(person.voice_id);
          return (
            <li className={s['card']} key={person.id}>
              <div className={s['person']}>
                <span className={s['avatar']} aria-hidden='true' style={{ background: colors[index % colors.length] }}>
                  {initial(person.name)}
                </span>
                <div>
                  <strong>{person.name}</strong>
                  {person.identity && <span className={s['identity']}>{person.identity}</span>}
                  {person.aliases.length > 0 && <p>别名 · {person.aliases.join('、')}</p>}
                  {person.intro && <p>{person.intro}</p>}
                  <p>{person.first_chapter != null && `初见于第 ${person.first_chapter} 章 · `}
                    {data.view === 'chapter' ? '本章' : '全本'}对白 {person.dialogue_count} 句</p>
                </div>
              </div>
              <div className={s['voice']}>
                <AudioLines size={20} aria-hidden='true' />
                <div>{person.has_voice ? label || '已配音' : '尚未单独配音'}
                  {label && <p>默认音色</p>}
                </div>
                <TemporaryVoice client={client} login={login} bookId={bookId} character={person.id}
                  name={person.name} defaultId={person.voice_id ?? null} />
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function subscribeSession(check: () => void) {
  window.addEventListener('storage', check);
  window.addEventListener('pbs:session', check);
  return () => {
    window.removeEventListener('storage', check);
    window.removeEventListener('pbs:session', check);
  };
}

/** In-flow book page. The host owns scrolling, navigation and the shared Dock. */
export function ReaderCharacters(props: ReaderCharactersProps) {
  const login = useSyncExternalStore(subscribeSession, () => props.client.playbackLoginId(), () => null);
  return <CharactersPage key={JSON.stringify([props.bookId, props.initialView, login])} {...props} login={login} />;
}

function CharactersPage({ client, bookId, bookTitle, chapterIndex, initialView = 'book', onBack, backLabel, login }:
  ReaderCharactersProps & { login: string | null }) {
  const { themeColor, themeMode, isDarkMode } = useThemeStore();
  const [view, setView] = useState(initialView);
  const [attempt, setAttempt] = useState(0);
  const ordinal = chapterIndex != null && Number.isSafeInteger(chapterIndex) && chapterIndex >= 0
    ? chapterIndex + 1 : null;
  const chapter = view === 'chapter' ? ordinal : null;
  const request = useMemo(() => ({ client, bookId, view, chapter, attempt, login }),
    [client, bookId, view, chapter, attempt, login]);
  const [result, setResult] = useState<{
    request: typeof request; data?: BookCharacters; labels?: Map<string, string>; error?: string;
  }>();
  const current = result?.request === request ? result : undefined;
  const missingChapter = view === 'chapter' && chapter === null;

  useEffect(() => {
    if (!login || missingChapter) return;
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && client.playbackLoginId() === login;
    void readCharacters(client, bookId, chapter, controller.signal).then(async data => {
      if (!active()) return;
      setResult({ request, data });
      if (!data.characters.some(person => person.voice_id)) return;
      const voices = await client.voices().catch(() => []);
      if (active()) setResult({ request, data, labels: new Map(voices.map(voice => [voice.id, voice.label])) });
    }).catch((error: unknown) => {
      if (!active()) return;
      const status = error instanceof ApiError ? error.status : null;
      setResult({ request, error: status === 401 ? '登录已过期，请重新登录。'
        : status === 403 || status === 404 ? '本书或章节暂不可用。' : '暂时无法读取人物资料。' });
    });
    return () => controller.abort();
  }, [request, client, bookId, chapter, login, missingChapter]);

  const briefStatus = current?.data && briefStatusMessage(current.data);
  const back = backLabel ?? (initialView === 'chapter' ? '阅读' : '详情');
  return (
    <section className={s['page']} style={shelfSchemeVars(themeColor, themeMode, isDarkMode)}
      aria-label={`《${bookTitle}》人物`} data-testid='reader-characters'>
      <Button className={s['action']} onClick={onBack} aria-label={`返回${back}`}>
        <ChevronLeft size={20} aria-hidden='true' />{back}
      </Button>
      <h2>《{bookTitle}》人物</h2>
      <div className={s['controls']}>
        <p>{chapter !== null ? `第 ${chapter} 章` : '人物与配音'}</p>
        <RadioGroup className={s['switch']} value={view} onChange={setView} aria-label='人物范围'>
          <Radio as='button' type='button' value='book'>全本</Radio>
          <Radio as='button' type='button' value='chapter' disabled={ordinal === null}>本章</Radio>
        </RadioGroup>
      </div>
      {!login ? <p role='alert'>登录已过期，请重新登录。</p>
        : missingChapter ? <p role='status'>尚未定位到当前章节。</p>
        : current?.error ? (
          <div className={s['notice']}>
            <p role='alert'>{current.error}</p>
            <Button className={s['action']} onClick={() => setAttempt(value => value + 1)}>
              <RefreshCw size={16} aria-hidden='true' />重试
            </Button>
          </div>
        ) : current?.data ? <>
          {briefStatus && <p className={s['brief-status']} role='status'>{briefStatus}</p>}
          <CharacterList client={client} bookId={bookId} login={login} data={current.data} labels={current.labels} />
        </> : <p role='status'>正在读取人物资料…</p>}
    </section>
  );
}
