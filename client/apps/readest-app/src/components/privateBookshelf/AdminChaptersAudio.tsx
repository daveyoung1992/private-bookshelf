import { Button } from '@headlessui/react';
import { Headphones, Pause, Play, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PrivateBookshelfApi } from '@/services/privateBookshelf';
import type { ChapterMedia } from '@/services/privateBookshelf/adminChapterMedia';
import { useAiRead } from './AdminAiState';
import { audioBytes } from './AdminAudioUi';

type Props = { api: PrivateBookshelfApi; media: ChapterMedia };
function time(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function recording(media: ChapterMedia) {
  const clips = media.clips.filter((clip) => clip.ready && clip.audio_path);
  const timed = clips.every((clip) => clip.duration_ms && clip.duration_ms > 0);
  let duration = 0;
  const tracks = clips.map((clip) => {
    const start = duration;
    duration += timed ? clip.duration_ms! : 1;
    return { clip, start };
  });
  const voices = new Set(clips.map((clip) => clip.actual_voice_id));
  const voiceCount = voices.has(null) ? null : voices.size;
  return { tracks, timed, duration, voiceCount };
}

export function RecordingScope({ media, manual }: { media: ChapterMedia; manual: boolean }) {
  const { tracks, timed, duration } = recording(media);
  const length = !timed ? '总时长未知' : duration < 1000 ? '不足 1 秒' : time(duration);
  return <div className='pbs-admin-stack' style={{ gap: 6 }}>
    <strong>当前{media.status === 'complete' ? '完整可播' : '部分可播'} · {tracks.length} 段 · {length}</strong>
    {media.deletion_references !== undefined && <p>共将移除 {media.deletion_references} 条录音引用。</p>}
    <p>将删除本章全部录音，包括保留的旧录音。{manual
      ? '手动替换过正文时，可能包括同一位置原章节的录音。'
      : '不涉及原正文的录音。'}</p>
    <p>保留正文、分析、其他章节和仍被引用的文件。删除后无法直接撤销，再次收听可能需要重新合成并消耗用量。</p>
  </div>;
}

export function ChapterPlayer({ api, media, active, setActive, suspended, showText = true }: Props & {
  active: boolean; setActive: (value: boolean) => void; suspended?: boolean; showText?: boolean;
}) {
  const { tracks, timed, duration, voiceCount } = useMemo(() => recording(media), [media]);
  const [position, setPosition] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const player = useRef<HTMLAudioElement | null>(null);
  const [paused, setPaused] = useState(false);
  const current = useRef<AbortController | null>(null);
  const playingIndex = useRef(-1);
  const indexAt = (ms: number) => Math.max(0, tracks.findLastIndex(({ start }) => start <= ms));
  const stop = useCallback(() => {
    current.current?.abort();
    current.current = null;
    setActive(false);
    setPaused(false);
    setLoading(false);
  }, [setActive]);
  const pause = useCallback(() => {
    if (loading) return stop();
    player.current?.pause();
    setPaused(true);
    setActive(false);
  }, [loading, setActive, stop]);
  useEffect(() => {
    if (active && suspended) pause();
  }, [active, suspended, pause]);
  useEffect(() => () => {
    current.current?.abort();
    setActive(false);
  }, [setActive]);

  function toggle() {
    const audio = player.current;
    if (active) return pause();
    if (audio && paused) {
      const request = current.current;
      setActive(true);
      setPaused(false);
      void audio.play().catch(() => {
        if (request !== current.current) return;
        stop();
        setError('无法继续播放，请重试。');
      });
    } else void play(position >= duration ? 0 : position);
  }

  async function play(at: number) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const audio = player.current ??= new Audio();
    const index = indexAt(at);
    playingIndex.current = index;
    const { clip, start } = tracks[index]!;
    setActive(true);
    setError('');
    setLoading(true);
    setPosition(at);
    function fail() {
      if (signal.aborted) return;
      stop();
      setError('这段录音暂时无法播放，请刷新后核对。');
    }
    try {
      const blob = await api.adminChapterMedia.clip(media.book_id, media.chapter_ordinal, clip, signal);
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      signal.addEventListener('abort', () => {
        audio.onended = audio.ontimeupdate = audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        URL.revokeObjectURL(url);
      }, { once: true });
      audio.onerror = fail;
      audio.onended = () => {
        const next = tracks[index + 1];
        if (next) void play(next.start);
        else { stop(); setPosition(duration); }
      };
      if (timed) audio.ontimeupdate = () => {
        setPosition(Math.min(tracks[index + 1]?.start ?? duration, start + audio.currentTime * 1000));
      };
      audio.src = url;
      if (timed && at > start) audio.currentTime = (at - start) / 1000;
      await audio.play();
      if (!signal.aborted) setLoading(false);
    } catch { fail(); }
  }

  function seek(at: number) {
    setPosition(at);
    if (!active && !paused) return;
    if (at >= duration) stop();
    else if (!loading && timed && indexAt(at) === playingIndex.current) {
      player.current!.currentTime = (at - tracks[indexAt(at)]!.start) / 1000;
    } else if (paused) stop();
    else void play(at);
  }

  const label = timed ? time(position) : `第 ${indexAt(position) + 1} 段`;
  const progress = timed ? position / duration : position / Math.max(1, tracks.length - 1);
  return <div className='pbs-ch-player'>
    <div className='pbs-ch-spread'><span><Headphones size={18} /> 已保存录音</span>
      <small>{media.status === 'complete' ? '可播放' : '部分可播'}</small></div>
    <div className='pbs-ch-transport'>
      <Button aria-label={active ? '暂停' : '播放音频'} onClick={toggle}>
        {active ? <Pause fill='currentColor' /> : <Play fill='currentColor' />}
      </Button>
      <div className='pbs-ch-track'>
        {/* Decorative bars. Only the highlighted fraction represents playback progress. */}
        <div className='pbs-ch-wave' aria-hidden='true'>
          {Array.from({ length: 78 }, (_, i) => <i key={i} data-played={i / 78 <= progress}
            style={{ height: 6 + Math.abs(Math.cos(i * 1.4) * Math.sin(i * 3.3)) * 36 }} />)}
        </div>
        <input type='range' aria-label='播放进度' min={0} max={timed ? duration : tracks.length - 1} step={1}
          value={timed ? position : indexAt(position)} aria-valuetext={label} onChange={(event) => seek(Number(event.target.value))} />
        <div className='pbs-ch-spread'><span>{label}</span><span>{timed ? time(duration) : `共 ${tracks.length} 段`}</span></div>
      </div>
    </div>
    <div className='pbs-ch-spread'>
      <small role='status'>{loading ? '正在读取录音…' : voiceCount === null ? `${tracks.length} 段录音` :
        `${tracks.some(({ clip }) => clip.character_id) ? '分角色朗读' : '旁白朗读'} · ${voiceCount} 个声音`}</small>
      <Button aria-label={timed ? '后退 15 秒' : '上一段'} onClick={() => seek(Math.max(0, position - (timed ? 15000 : 1)))}>
        <Undo2 size={16} />{timed ? '15 秒' : '上一段'}
      </Button>
    </div>
    {showText && (active || paused) && <p>{tracks[indexAt(position)]?.clip.text}</p>}
    {error && <p role='alert'>{error}</p>}
  </div>;
}

export function RecordingDetails({ api, media }: Props) {
  const load = useCallback((signal: AbortSignal) => api.adminBookCast(media.book_id, signal), [api, media.book_id]);
  const cast = useAiRead(load, '暂时无法读取音色名称。');
  const { tracks, timed, duration, voiceCount } = recording(media);
  const names = new Map(media.roles.map((role) => [role.character_id, role.name]));
  const voices = new Map(cast.data?.voice_options.map(({ id, label }) => [id, label]));
  const recorded = new Map<string | null, Set<string>>();
  for (const { clip } of tracks) {
    const ids = recorded.get(clip.character_id) ?? new Set();
    ids.add(voices.get(clip.actual_voice_id ?? '') ?? '音色未知');
    recorded.set(clip.character_id, ids);
  }
  return <>
    <div className='pbs-ch-summary'>
      {timed && `时长 ${time(duration)} · `}{tracks.length} 段 · {audioBytes(media.bytes)}
      <small>{media.last_generated_at ? <time dateTime={media.last_generated_at}>
        {new Date(media.last_generated_at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })} 生成
      </time> : <span>生成时间未知</span>}{voiceCount !== null && <> · <span>{voiceCount} 个声音</span></>}</small>
    </div>
    <h3>实际录音用声</h3>
    {cast.loading && <p role='status'>正在读取音色…</p>}
    {cast.error && <p role='alert'>{cast.error}<Button className='pbs-admin-button' onClick={() => void cast.refresh()}>重试</Button></p>}
    {!cast.loading && Array.from(recorded, ([id, labels]) => <div key={id ?? ''} className='pbs-ch-spread'>
      <span>{id === null ? '旁白' : names.get(id) ?? cast.data?.characters.find((c) => c.id === id)?.name ?? '未识别角色'}</span>
      <strong>{Array.from(labels).join('、')}</strong>
    </div>)}
  </>;
}
