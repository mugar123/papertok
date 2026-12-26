import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { ChatCircleDots } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { Note } from '@phosphor-icons/react/dist/csr/Note';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { noteActionLabel } from './use-viewer-notes.ts';

/** A saved highlight opens its counterpart in the paper or Notes. Copy the full text, including any intervening paragraphs. */
export function HighlightMenuItems({ passage, text, onGoTo, onShowNote, onNote, onAsk, onChangeColor, onDelete }: {
  passage: PassageAnnotation;
  text: string | null;
  onGoTo?: () => void;
  onShowNote?: () => void;
  onNote?: () => void;
  onAsk?: (withPointer: boolean) => void;
  onChangeColor?: () => void;
  onDelete: () => void;
}) {
  return (
    <>
      {onGoTo && <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={onGoTo}><ArrowSquareOut size={15} />Go to passage</ContextMenuItem>}
      {onShowNote && <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={onShowNote}><Note size={15} />Show in Notes</ContextMenuItem>}
      {onNote && <ContextMenuItem aria-keyshortcuts="Shift+Meta+N" onClick={onNote}><NotePencil size={15} />{noteActionLabel(passage)}…</ContextMenuItem>}
      {onAsk && <ContextMenuItem onClick={event => onAsk(event.detail > 0)}><ChatCircleDots size={15} />Ask AI about this…</ContextMenuItem>}
      {text ? <ContextMenuCopy value={text}>Copy highlight</ContextMenuCopy>
        : <ContextMenuItem aria-keyshortcuts="Meta+C" disabled><Copy size={15} />Copy highlight</ContextMenuItem>}
      {passage.note && <ContextMenuCopy value={passage.note} shortcut="Shift+Meta+C">Copy note</ContextMenuCopy>}
      {onChangeColor && <ContextMenuItem aria-keyshortcuts="Meta+E" disabled={passage.unsaved} onClick={onChangeColor}>
        <Highlighter size={15} />Change colour…
      </ContextMenuItem>}
      <hr role="separator" />
      <ContextMenuItem onClick={onDelete}><Trash size={15} />Delete highlight</ContextMenuItem>
    </>
  );
}
