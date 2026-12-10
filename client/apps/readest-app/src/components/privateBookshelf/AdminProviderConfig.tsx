import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { AdminStatus } from './AdminUi';

export function AdminConfigDisclosure({ title, disabled, children }: {
  title: string;
  disabled: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  return <div>
    <button ref={trigger} type='button' className='pbs-admin-button' aria-expanded={open} aria-controls={id}
      disabled={disabled} onClick={() => setOpen(!open)}>{title}</button>
    <div id={id} hidden={!open} className='pbs-admin-inset' style={{ marginTop: 10 }}>{open && children(() => {
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus());
    })}</div>
  </div>;
}

export function AdminConfigForm({ title, submitLabel, disabled, focusOnMount, save, close, children }: {
  title: string;
  submitLabel: string;
  disabled: boolean;
  focusOnMount?: boolean;
  save: (fields: FormData) => Promise<boolean>;
  close: () => void;
  children: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (focusOnMount) form.current?.focus();
  }, [focusOnMount]);

  return <form ref={form} tabIndex={focusOnMount ? -1 : undefined} aria-label={title} onSubmit={async (event) => {
    event.preventDefault();
    if (!disabled && await save(new FormData(event.currentTarget))) close();
  }}>
    <fieldset disabled={disabled} className='pbs-admin-stack'>
      {children}
      <div className='pbs-admin-actions'>
        <button type='submit' className='pbs-admin-button primary'>{submitLabel}</button>
        <button type='button' className='pbs-admin-button' onClick={close}>取消</button>
      </div>
    </fieldset>
  </form>;
}

export function configText(fields: FormData, name: string) {
  return String(fields.get(name) ?? '').trim();
}

export function hasChangedServiceUrl(current: string, previous: string | undefined) {
  try {
    return new URL(current).href.replace(/\/+$/, '') !== previous;
  } catch {
    return current !== previous;
  }
}

export function AdminConfigField({ label, ...input }: ComponentPropsWithoutRef<'input'> & { label: string }) {
  return <label className='pbs-admin-field'>{label}<input {...input} /></label>;
}

export function AdminCredentialField({ configured, required }: { configured?: boolean; required?: boolean }) {
  const hint = useId();
  return <div className='pbs-admin-stack'>
    {configured !== undefined && <div>凭据 <AdminStatus active={configured}>{configured ? '已配置' : '未配置'}</AdminStatus></div>}
    <AdminConfigField label='API 密钥' name='api_key' type='password' autoComplete='new-password'
      required={required} aria-describedby={configured ? hint : undefined} />
    {configured && <p id={hint} className='pbs-admin-caption'>
      {required ? '更改连接目标时，请重新填写密钥。' : '留空保留现有密钥。'}
    </p>}
  </div>;
}
