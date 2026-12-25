import { desktopPlatform, isDesktop, platformKeys } from '../../services/desktop.ts';
import './menu-shortcut.css';

const macSymbols: Record<string, string> = {
  Alt: '⌥', Shift: '⇧', Meta: '⌘', Control: '⌃', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Backspace: '⌫', Enter: '↩', '=': '+', '-': '−',
};

const nonMacLabels: Record<string, string> = {
  Alt: 'Alt', Shift: 'Shift', Control: 'Ctrl', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Backspace: 'Backspace', Enter: 'Enter', '=': '+', '-': '-',
};

export function MenuShortcut({ keys }: { keys?: string }) {
  if (!keys || !isDesktop()) return null;
  const mac = desktopPlatform() === 'macos';
  const map = mac ? macSymbols : nonMacLabels;
  const parts = platformKeys(keys).split('+').map(key => map[key] ?? key);
  return <kbd className="menu-shortcut" aria-hidden="true">{mac ? parts.join('') : parts.join('+')}</kbd>;
}
