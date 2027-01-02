import { Button, Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { useEffect, useRef, useState } from 'react';
import { focusVisibleControl, useReaderLayer } from './readerLayers';
import type { CharacterClient } from '@/services/privateBookshelf/apiCharacters';
import type { Voice } from '@/services/privateBookshelf/types';
import { setTemporaryVoice, temporaryVoices } from '@/services/privateBookshelf/temporaryVoices';
import { useThemeStore } from '@/store/themeStore';
import { shelfSchemeVars } from './colorSchemes';
import { usePreviewClip } from './AdminTtsUi';
import { VoiceCatalog } from './VoiceCatalog';
import s from './TemporaryVoice.module.css';

type Props = { client: CharacterClient; login: string; bookId: string; character: string; name: string; defaultId: string | null };

export function TemporaryVoice({ client, login, bookId, character, name, defaultId }: Props) {
  const { themeColor, themeMode, isDarkMode } = useThemeStore();
  const [open, setOpen] = useState<boolean>();
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const [voices, setVoices] = useState<Voice[]>();
  const [error, setError] = useState(false);
  const [choice, setChoice] = useState('');
  const preview = usePreviewClip();
  const active = temporaryVoices(login, bookId);
  const current = active.get(character);
  const close = () => { preview.stop(); setOpen(false); };
  const apply = (id?: string) => {
    if (client.playbackLoginId() !== login) return;
    setTemporaryVoice(login, bookId, character, id === defaultId ? undefined : id);
    close();
  };
  const show = async () => {
    setChoice(current ?? defaultId ?? '');
    setOpen(true);
    setError(false);
    setVoices(undefined);
    try {
      const list = await client.voices();
      if (client.playbackLoginId() === login) setVoices(list.filter(v => v.enabled));
    } catch { setError(true); }
  };
  useReaderLayer(open ? 'voice' : '', next => {
    if (next) void show();
    else close();
  }, open !== undefined);
  useEffect(() => {
    const restore = wasOpen.current && !open;
    wasOpen.current = !!open;
    if (!restore) return;
    const frame = requestAnimationFrame(() => focusVisibleControl(trigger.current));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return <>
    <Button ref={trigger} className={s['change']} onClick={show} aria-label={`为${name}换音色`}>{current ? (voices?.find(v => v.id === current)?.label ?? '临时音色') : '换音色'}</Button>
    <Dialog open={!!open} onClose={close} className={s['overlay']} style={shelfSchemeVars(themeColor, themeMode, isDarkMode)}>
      <DialogPanel className={s['panel']}>
        <header><DialogTitle>{name} · 临时换音色</DialogTitle><Button onClick={close}>取消</Button></header>
        <p>仅本标签页有效，下次开始分角色朗读时生效。试听和即时合成会计入用量。</p>
        {error ? <Button onClick={show}>加载失败，重试</Button> : !voices ? <p role='status'>正在读取音色…</p> : !voices.length ?
          <p role='status'>暂无可用音色</p> : <VoiceCatalog voices={voices} current={current ?? defaultId ?? ''}
            filterSheetStyle={shelfSchemeVars(themeColor, themeMode, isDarkMode)}
            recent={Array.from(active.values())} autoFocus={false} value={choice} onSelect={setChoice} playingId={preview.playingId} loadingId={preview.loadingId}
            onPreview={id => preview.toggle(id, async signal => {
              if (client.playbackLoginId() !== login) throw new Error('login changed');
              const contentVersion = await client.bookContentVersion(bookId, signal);
              if (!contentVersion || client.playbackLoginId() !== login) throw new Error('book changed');
              const audio = await client.speak({ bookId, contentVersion, text: '这是私有书架的语音试听。', voiceId: id, signal });
              return new Blob([audio.audio], { type: audio.contentType });
            })} />}
        {preview.error && <p role='alert'>{preview.error}</p>}
        <footer><Button disabled={!current} onClick={() => apply()}>恢复默认</Button>
          <Button disabled={!voices?.some(v => v.id === choice)} onClick={() => apply(choice)}>应用音色</Button></footer>
      </DialogPanel>
    </Dialog>
  </>;
}
