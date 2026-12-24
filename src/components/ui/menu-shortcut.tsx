import { isDesktop } from '../../services/desktop.ts';
import './menu-shortcut.css';

const symbols: Record<string, string> = {
  Alt: '⌥', Shift: '⇧', Meta: '⌘', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Backspace: '⌫', Enter: '↩', '=': '+', '-': '−',
};

export function MenuShortcut({ keys }: { keys?: string }) {
  if (!keys || !isDesktop()) return null;
  return <kbd className="menu-shortcut" aria-hidden="true">{keys.split('+').map(key => symbols[key] ?? key).join('')}</kbd>;
}
