import { randomUUID } from 'node:crypto';
import type { ContextMenuParams, WebContents } from 'electron';
import type { DesktopEditMenu, KeyboardEdit } from '../../src/types/desktop.d.ts';

type Target = Pick<ContextMenuParams, 'x' | 'y' | 'isEditable' | 'formControlType' | 'mediaType' | 'hasImageContents' | 'misspelledWord' | 'dictionarySuggestions'> & {
  editFlags: Pick<KeyboardEdit, 'canUndo' | 'canRedo' | 'canCopy' | 'canCut' | 'canSelectAll'> & { canPaste: boolean };
};
type Contents = Pick<WebContents, 'copyImageAt' | 'replaceMisspelling' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'>;

function commandsFor(target: Target): DesktopEditMenu['commands'] {
  if (target.mediaType === 'image' && target.hasImageContents) return [{ action: 'copyImage', enabled: true }];
  const { isEditable, formControlType: field, editFlags: allowed } = target;
  if (!isEditable && !['text-area', 'input-text', 'input-search', 'input-url', 'input-email', 'input-telephone', 'input-number'].includes(field)) return [];
  const secret = field === 'input-password';
  const commands: DesktopEditMenu['commands'] = [];
  if (isEditable) {
    if (!secret && target.misspelledWord) {
      for (const suggestion of target.dictionarySuggestions.slice(0, 5)) {
        commands.push({ action: 'suggestion', suggestion, enabled: true });
      }
    }
    commands.push({ action: 'undo', enabled: allowed.canUndo }, { action: 'redo', enabled: allowed.canRedo });
    if (!secret) commands.push({ action: 'cut', enabled: allowed.canCut });
  }
  if (!secret) commands.push({ action: 'copy', enabled: allowed.canCopy });
  if (isEditable) commands.push({ action: 'paste', enabled: allowed.canPaste });
  commands.push({ action: 'selectAll', enabled: allowed.canSelectAll });
  return commands;
}

/** The renderer draws PaperTok's menu. Only the current menu can run an edit, once, on this page. */
export function editMenu(contents: Contents) {
  let active: (DesktopEditMenu & { x: number; y: number }) | undefined;
  return {
    open(target: Target): DesktopEditMenu | undefined {
      active = undefined;
      const commands = commandsFor(target);
      if (!commands.length) return undefined;
      const ticket = randomUUID();
      active = { ticket, commands, x: target.x, y: target.y };
      return { ticket, commands };
    },
    choose(ticket: unknown, index: unknown) {
      if (!active || active.ticket !== ticket) return false;
      const { x, y, commands } = active;
      active = undefined;
      if (typeof index !== 'number' || !Number.isInteger(index)) return false;
      const item = commands[index];
      if (!item?.enabled) return false;
      if (item.action === 'copyImage') contents.copyImageAt(x, y);
      else if (item.action === 'suggestion') contents.replaceMisspelling(item.suggestion!);
      else contents[item.action]();
      return true;
    },
    reset() { active = undefined; },
  };
}
