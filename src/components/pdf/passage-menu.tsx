import { useLayoutEffect } from 'react';
import { ChatCircleDots } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import type { PassageSelection } from '../../hooks/use-passage-annotations.ts';
import { exceedsQuoteLimit } from '../../services/user-highlight-service.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';

export function PassageMenuItems({ selection, onNote, onHighlight, onExplain, onAsk, onVisible }: {
  selection: PassageSelection;
  onNote?: () => void;
  onHighlight?: () => void;
  onExplain?: (withPointer: boolean) => void;
  /** Takes the words to the chat, for a question of the reader's own. */
  onAsk?: (withPointer: boolean) => void;
  onVisible: (visible: boolean) => void;
}) {
  // Hide only the toolbar while the menu has focus. Escape and Copy leave the same
  // selection, handles and draft in place, even when the menu closes without a choice.
  useLayoutEffect(() => {
    onVisible(true);
    return () => onVisible(false);
  }, [onVisible]);
  const tooLong = exceedsQuoteLimit(selection.quote, selection.endQuote);
  return (
    <>
      <ContextMenuCopy value={selection.text || selection.quote}>Copy selected text</ContextMenuCopy>
      {onExplain && !tooLong && (
        <ContextMenuItem aria-keyshortcuts="Meta+J" onClick={event => onExplain(event.detail > 0)}>
          <Sparkle size={15} />Explain selection
        </ContextMenuItem>
      )}
      {onAsk && !tooLong && (
        <ContextMenuItem onClick={event => onAsk(event.detail > 0)}>
          <ChatCircleDots size={15} />Ask AI about this…
        </ContextMenuItem>
      )}
      {onNote && !tooLong && <hr role="separator" />}
      {onHighlight && !tooLong && (
        <ContextMenuItem aria-keyshortcuts="Shift+Meta+H" onClick={onHighlight}>
          <Highlighter size={15} />Highlight
        </ContextMenuItem>
      )}
      {onNote && !tooLong && (
        <ContextMenuItem aria-keyshortcuts="Shift+Meta+N" onClick={onNote}>
          <NotePencil size={15} />Add note…
        </ContextMenuItem>
      )}
    </>
  );
}
