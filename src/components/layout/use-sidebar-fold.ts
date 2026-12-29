import { useId, useState, type MouseEvent } from 'react';
import { getSidebarFoldStorageKey, type SidebarFold } from '../../utils/user-scoped-storage.ts';
import './sidebar-fold.css';

function readOpen(key: string) {
  try {
    return localStorage.getItem(key) !== '0';
  } catch {
    return true;
  }
}

function writeOpen(key: string, open: boolean) {
  try {
    localStorage.setItem(key, open ? '1' : '0');
  } catch {
    // No storage: the fold keeps its state until the window closes.
  }
}

/**
 * A list of the Mac sidebar that folds under its heading, open until the account closes it. Used
 * by components mounted per account (`key`), so another account starts from its own folds.
 */
export function useSidebarFold(uid: string, section: SidebarFold) {
  const key = getSidebarFoldStorageKey(uid, section);
  const [open, setOpen] = useState(() => readOpen(key));
  // The last toggle's input: from the keyboard, the fold is there at once.
  const [instant, setInstant] = useState(false);
  const id = useId();
  return {
    open,
    disclosure: {
      'aria-expanded': open,
      'aria-controls': id,
      'data-instant': instant ? '' : undefined,
      onClick: (event: MouseEvent) => {
        setInstant(event.detail === 0);
        writeOpen(key, !open);
        setOpen(!open);
      },
    },
    // Inert as soon as it closes, while it still folds away on screen.
    fold: { id, className: 'ds-fold', inert: !open, 'data-open': open ? '' : undefined, 'data-instant': instant ? '' : undefined },
  };
}
