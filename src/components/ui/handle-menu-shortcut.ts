import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isDesktop, platformKeys, primaryModifier } from '../../services/desktop.ts';

/** The chord as source code writes it: `Meta` stands for the command modifier of the active OS. */
export function desktopKeys(event: KeyboardEvent) {
  if (!isDesktop() || !primaryModifier(event) || event.defaultPrevented || event.isComposing) return;
  const plus = event.key === '+';
  const key = plus ? '=' : event.altKey && event.code.startsWith('Key') ? event.code.slice(3)
    : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  return (event.altKey ? 'Alt+' : '') + (event.shiftKey && !plus ? 'Shift+' : '') + 'Meta+' + key;
}

/** Resolve only the focused menu's commands. A submenu has its own shortcuts. */
export function menuShortcut(event: ReactKeyboardEvent<HTMLElement>) {
  const keys = platformKeys(desktopKeys(event.nativeEvent));
  if (!keys || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('[role="menu"]') !== event.currentTarget) return;
  for (const item of event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"][aria-keyshortcuts]')) {
    if (item.getAttribute('aria-keyshortcuts') !== keys || item.closest('[role="menu"]') !== event.currentTarget) continue;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && item.getAttribute('aria-disabled') !== 'true' && !item.hasAttribute('data-disabled')) item.click();
    return;
  }
}
