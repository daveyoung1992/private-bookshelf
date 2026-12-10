import { Dialog, DialogPanel, DialogTitle, Description } from '@headlessui/react';
import { LuArrowDown, LuArrowLeft, LuArrowRight, LuAudioLines, LuBookOpen, LuCheck, LuChevronDown, LuChevronLeft, LuChevronRight, LuCircleHelp, LuClock3, LuEllipsis, LuFileText, LuFolder, LuHardDrive, LuHouse, LuList, LuMenu, LuMic, LuPause, LuPlay, LuPlus, LuRefreshCw, LuSave, LuSearch, LuSettings2, LuSlidersHorizontal, LuSparkles, LuTrash2, LuUpload, LuUsers, LuX } from 'react-icons/lu';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

const icons = {
  arrow: LuArrowRight, back: LuArrowLeft, down: LuArrowDown, book: LuBookOpen, play: LuPlay, pause: LuPause,
  check: LuCheck, clock: LuClock3, chevron: LuChevronDown, left: LuChevronLeft, right: LuChevronRight,
  more: LuEllipsis, file: LuFileText, folder: LuFolder, disk: LuHardDrive, home: LuHouse, list: LuList,
  menu: LuMenu, mic: LuMic, plus: LuPlus, refresh: LuRefreshCw, save: LuSave, search: LuSearch,
  settings: LuSettings2, filter: LuSlidersHorizontal, sparkles: LuSparkles, trash: LuTrash2, upload: LuUpload,
  users: LuUsers, close: LuX, audio: LuAudioLines, help: LuCircleHelp,
};

export function Icon({ name, size = 17 }: { name: string; size?: number }) {
  const Glyph = icons[name as keyof typeof icons] ?? LuCircleHelp;
  return <Glyph size={size} aria-hidden='true' />;
}

export function Button({ tone = 'quiet', className = '', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: 'primary' | 'quiet' | 'danger';
}) {
  return <button type={type} className={`button ${tone} ${className}`} {...props} />;
}

export function Page({ title, subtitle, actions, children }: {
  title: string; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode;
}) {
  return <div className='page'>
    <header className='page-head'><div><h1>{title}</h1>{subtitle && <p className='muted'>{subtitle}</p>}</div>
      {actions && <div className='row page-actions'>{actions}</div>}</header>
    {children}
  </div>;
}

export function Panel({ title, actions, children, className = '' }: {
  title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`panel ${className}`}>
    {(title || actions) && <header className='panel-head between'>{title && <h2>{title}</h2>}{actions}</header>}
    {children}
  </section>;
}

export function Badge({ tone = 'neutral', children }: {
  tone?: 'green' | 'amber' | 'neutral' | 'red'; children: ReactNode;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Modal({ open, title, description, onClose, children, actions }: {
  open: boolean; title: string; description?: ReactNode; onClose: () => void; children?: ReactNode; actions?: ReactNode;
}) {
  return <Dialog open={open} onClose={onClose} className='dialog-root'>
    <div className='dialog-backdrop' aria-hidden='true' />
    <div className='dialog-viewport'>
      <DialogPanel className='dialog-panel'>
        <header className='between dialog-heading'><DialogTitle as='h2'>{title}</DialogTitle>
          <Button className='icon-button bare' aria-label='关闭对话框' onClick={onClose}><Icon name='close' /></Button>
        </header>
        {description && <Description className='muted dialog-description'>{description}</Description>}
        {children && <div className='dialog-body stack'>{children}</div>}
        {actions && <footer className='dialog-actions row'>{actions}</footer>}
      </DialogPanel>
    </div>
  </Dialog>;
}

export function Tabs({ items, active, onChange, label = '页面导航' }: {
  items: { id: string; label: string }[]; active: string; onChange: (id: string) => void; label?: string;
}) {
  return <nav className='tabs' aria-label={label}>{items.map((item) => <Button key={item.id}
    className='tab' aria-current={item.id === active ? 'page' : undefined} onClick={() => onChange(item.id)}>{item.label}</Button>)}</nav>;
}

export function BookTabs({ active, go }: { active: string; go: (page: string) => void }) {
  return <Tabs label='书籍管理' items={[
    { id: 'book', label: '资料' }, { id: 'versions', label: '正文版本' }, { id: 'characters', label: '人物分析' },
    { id: 'cast', label: '角色配音' }, { id: 'chapter-audio', label: '章节音频' },
  ]} active={active} onChange={go} />;
}
