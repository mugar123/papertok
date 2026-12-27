import { useRef, useState, type ReactElement, type MouseEvent } from 'react';
import type { Icon } from '@phosphor-icons/react/lib';
import { isDesktop } from '../../services/desktop.ts';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../ui/context-menu.tsx';
import { DropdownMenuItem } from '../ui/dropdown-menu.tsx';

type FolderAction = { id: string; label: string; Icon: Icon; disabled?: boolean; onSelect: () => void };

const folderShortcuts: Record<string, string> = {
  edit: 'Meta+E', earlier: 'Meta+ArrowLeft', later: 'Meta+ArrowRight', delete: 'Meta+Backspace',
  share: 'Shift+Meta+S', bibtex: 'Alt+Meta+B', ris: 'Alt+Meta+R',
};

export function FolderMenuItems({ actions, defer }: { actions: FolderAction[]; defer?: (action: () => void) => void }) {
  const Item = defer ? ContextMenuItem : DropdownMenuItem;
  return actions.map(({ id, label, Icon, disabled, onSelect }) => (
    <Item key={id} aria-keyshortcuts={isDesktop() ? folderShortcuts[id] : undefined} disabled={disabled} onClick={defer ? () => defer(onSelect) : onSelect}>
      <Icon size={15} aria-hidden="true" />{label}
    </Item>
  ));
}

export default function ListFolderMenu({ folder, name, actions, onOpenList, selecting }: {
  selecting: boolean;
  folder: ReactElement;
  name: string;
  actions: FolderAction[];
  onOpenList: () => void;
}) {
  const trigger = useRef<HTMLDivElement>(null);
  const selected = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Element | { getBoundingClientRect: () => DOMRect }>();
  const folderButton = () => trigger.current?.querySelector<HTMLButtonElement>('[data-list-id]');

  function openAtPointer(event: MouseEvent) {
    event.preventDefault();
    const point = new DOMRect(event.clientX, event.clientY, 0, 0);
    setAnchor({ getBoundingClientRect: () => point });
    setOpen(true);
  }

  return (
    <ContextMenu open={open} onOpenChange={next => {
      if (next && !actions.length) return;
      if (next) setAnchor(undefined);
      setOpen(next);
    }} onOpenChangeComplete={next => {
      if (next) return;
      const action = selected.current;
      selected.current = null;
      action?.();
    }}>
      <ContextMenuTrigger ref={trigger} render={folder}
        onClick={event => {
          if (event.ctrlKey && actions.length) openAtPointer(event);
          else if (!selecting && event.detail < 2) onOpenList();
        }}
        onKeyDown={event => {
          if (!actions.length) return;
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          setAnchor(folderButton() ?? event.currentTarget);
          setOpen(true);
        }}
      />
      <ContextMenuContent anchor={anchor} side="bottom" sideOffset={2} aria-label={`Actions for ${name}`}
        finalFocus={() => {
          const focused = document.activeElement;
          return !focused || focused === document.body || focused.closest('[role="menu"]') ? folderButton() : false;
        }}>
        <FolderMenuItems actions={actions} defer={action => { selected.current = action; }} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
