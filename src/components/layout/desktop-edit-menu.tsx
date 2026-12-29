import { Fragment } from 'react';
import { ArrowArcLeft } from '@phosphor-icons/react/dist/csr/ArrowArcLeft';
import { ArrowArcRight } from '@phosphor-icons/react/dist/csr/ArrowArcRight';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Clipboard } from '@phosphor-icons/react/dist/csr/Clipboard';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { Images } from '@phosphor-icons/react/dist/csr/Images';
import { Scissors } from '@phosphor-icons/react/dist/csr/Scissors';
import { SelectionAll } from '@phosphor-icons/react/dist/csr/SelectionAll';
import type { DesktopEditMenu, EditCommand } from '../../types/desktop.d.ts';
import { invoke } from '../../services/desktop.ts';
import { passageClipboardText } from '../pdf/passage-clipboard.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { confirmCopy, toastError } from '../ui/toast.ts';

const shortcuts: Partial<Record<EditCommand, string>> = {
  undo: 'Meta+Z', redo: 'Shift+Meta+Z', cut: 'Meta+X', copy: 'Meta+C', paste: 'Meta+V', selectAll: 'Meta+A', copyImage: 'Meta+C',
};

const labels = {
  undo: ['Undo', ArrowArcLeft], redo: ['Redo', ArrowArcRight],
  cut: ['Cut', Scissors], copy: ['Copy', Copy], paste: ['Paste', Clipboard],
  selectAll: ['Select all', SelectionAll], copyImage: ['Copy image', Images], suggestion: ['', Check],
} as const;

export function editTarget(event: MouseEvent | KeyboardEvent) {
  if (!(event.target instanceof Element)) return null;
  const field = event.target.closest<HTMLElement>('input, textarea, [contenteditable="true"], [contenteditable=""], img[src]');
  if (!field) return null;
  const control = field.matches('input, textarea') ? field as HTMLInputElement | HTMLTextAreaElement : null;
  const start = control?.selectionStart;
  const end = control?.selectionEnd;
  const direction = control?.selectionDirection;
  const focus = field.matches('img') ? null : field;
  const x = event instanceof MouseEvent ? event.clientX : field.getBoundingClientRect().left;
  const y = event instanceof MouseEvent ? event.clientY : field.getBoundingClientRect().bottom;
  return {
    field, focus, x, y,
    restore() {
      if (!field.isConnected) return false;
      if (!focus) return true;
      focus.focus({ preventScroll: true });
      if (control && start != null && end != null) control.setSelectionRange(start, end, direction ?? 'none');
      return document.activeElement === field;
    },
  };
}

export type EditTarget = NonNullable<ReturnType<typeof editTarget>>;

export async function editItems(target: EditTarget, { commands, ticket }: DesktopEditMenu, choose: (apply: () => void) => void) {
  const source = target.field.matches('.cm-content')
    ? (await import('../editor/source-edit-commands.ts')).sourceEditCommands(target.field)
    : null;
  const items = commands.map(({ action, enabled, suggestion }, index) => {
    const [label, Icon] = labels[action];
    const local = action === 'undo' || action === 'redo' || action === 'selectAll' ? source?.[action] : null;
    const separate = index > 0 && (action === 'undo' || action === 'cut' || action === 'selectAll' || (action === 'paste' && commands[index - 1].action === 'redo'));
    return (
      <Fragment key={index}>
        {separate && <hr role="separator" />}
        <ContextMenuItem aria-keyshortcuts={shortcuts[action]} disabled={!(local?.enabled ?? enabled)} onClick={() => choose(() => {
          if (!target.restore()) return;
          const field = target.field;
          const run = local?.run ?? (action === 'selectAll' && (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
            ? () => field.select() : null);
          if (run) {
            run();
            invoke('desktop_edit', { ticket, index: null }).catch(console.error);
            return;
          }
          invoke<boolean>('desktop_edit', { ticket, index }).then(done => {
            if (!done) toastError('Open the menu again to edit here.');
            else if (action === 'copy') confirmCopy();
            else if (action === 'copyImage') confirmCopy('Image copied');
          }).catch(() => toastError('The edit could not be completed.'));
        })}>
          <Icon size={15} />{suggestion ?? label}
        </ContextMenuItem>
      </Fragment>
    );
  });
  if (target.field.matches('img') && commands.some(command => command.action === 'copyImage')) {
    const caption = target.field.closest('.ft-figure-frame')?.querySelector(':scope > figcaption')
      ?? target.field.closest('.ft-figure')?.querySelector(':scope > figcaption');
    if (caption) {
      const range = document.createRange();
      range.selectNodeContents(caption);
      const text = passageClipboardText(range);
      if (text) items.push(<ContextMenuCopy key="caption" value={text} shortcut="Shift+Meta+C">Copy caption</ContextMenuCopy>);
    }
  }
  return items;
}
