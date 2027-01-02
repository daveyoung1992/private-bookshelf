import { Button } from '@headlessui/react';
import type { LucideIcon } from 'lucide-react';
import styles from './Playback.module.css';

export type DockItem = {
  id: string;
  label: string;
  icon: LucideIcon;
  active?: boolean;
  disabled?: boolean;
  href?: string;
  onClick?: () => void;
};

/**
 * The single bottom bar owned by the root view. Its contents follow scope:
 * home （书架/继续/设置） outside a book, book tools
 * （目录/人物/配色/排版/听书） everywhere inside a book. The player docks
 * directly above it, so neither moves between pages.
 */
export function DockBar({ items, label }: { items: DockItem[]; label: string }) {
  return (
    <nav className={`pbs-dockbar ${styles['dockbar']}`} aria-label={label} data-testid='pbs-dockbar'>
      {items.map(({ id, label: text, icon: Icon, active, disabled, href, onClick }) => {
        const content = <>
          <Icon size={23} aria-hidden='true' />
          <span>{text}</span>
        </>;
        const props = {
          className: 'pbs-dockbar-item',
          'data-pbs-dock': id,
          'aria-current': active ? ('page' as const) : undefined,
          'data-active': active || undefined,
        };
        return href && !disabled
          ? <a key={id} {...props} href={href} onClick={onClick}>{content}</a>
          : <Button key={id} {...props} type='button' disabled={disabled} onClick={onClick}>{content}</Button>;
      })}
    </nav>
  );
}
