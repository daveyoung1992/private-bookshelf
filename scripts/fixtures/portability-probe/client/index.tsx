import { useEffect, useState } from 'react';
import { Button } from '@headlessui/react';
import type { PluginPanelProps } from '@/services/privateBookshelf/readerPlugin';

type Snapshot = { title: string; records: { value: string }[] };

export default function PortabilityPanel({ api }: PluginPanelProps) {
  const [state, setState] = useState<Snapshot>();
  useEffect(() => {
    const controller = new AbortController();
    void api.json<Snapshot>('GET inspect', { signal: controller.signal }).then(setState).catch(error => {
      if (!controller.signal.aborted) throw error;
    });
    return () => controller.abort();
  }, [api]);
  async function save() {
    await api.json('POST save', { body: { value: 'saved' } });
    setState(await api.json<Snapshot>('GET inspect'));
  }
  return <div className='p-4' data-testid='PORTABILITY_PANEL_8F6C'>
    <p>{state?.title}</p>
    <p>{state?.records.at(-1)?.value ?? 'empty'}</p>
    <Button className='btn' disabled={!state} onClick={save}>Save sample</Button>
  </div>;
}
