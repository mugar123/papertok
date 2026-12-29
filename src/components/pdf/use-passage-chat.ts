import { useLayoutEffect, useRef, useState } from 'react';
import type { PassageSelection as NoteSelection } from '../../hooks/use-passage-annotations.ts';
import type { HighlightColor } from '../../services/user-highlight-service.ts';
import type { PassageDraft } from '../agent/passage-prompt.tsx';
import { toastError } from '../ui/toast.ts';
import { annotationRange, draftLocation, draftRange, passageBlock, passageFromRange, type PassageSelection } from './passage-range.ts';
import { goToReaderChange } from './reader-change-location.ts';
import { readerContent } from './reader-content.ts';

type Attachment = {
  selection: NoteSelection;
  section: string;
  color: HighlightColor;
  /** A passage already highlighted: the chat offers no Highlight for it. */
  highlighted: boolean;
  owner: string;
  prefix: string;
  thread?: string;
};

function sectionAt(root: HTMLElement, range: Range) {
  const block = passageBlock(range.startContainer);
  if (!block) return 'Selected passage';
  const sections = readerContent(root).querySelectorAll('.ft-section, .ft-subsection');
  for (let i = sections.length - 1; i >= 0; i--) {
    const heading = sections[i];
    if (heading === block || (heading.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      return heading.textContent?.trim() || 'Selected passage';
    }
  }
  return block.closest('.ft-abstract') ? 'Abstract' : 'Selected passage';
}

/** A passage in the composer belongs to the current thread and edition.
 * Keep the logical quote, not the transient selection or its old coordinates. */
export function usePassageChat({ root, owner, prefix, thread, onLocate, onOpen, onAsk, onHighlight }: {
  root: HTMLElement | null;
  owner: string;
  prefix: string;
  thread?: string;
  /** Reveal the mounted paper, including when a compact chat covers it. */
  onLocate: (selection: Pick<NoteSelection, 'sectionId' | 'quote' | 'occurrence'>) => HTMLElement | null;
  onOpen: (pointer: boolean, range: Range) => void;
  onAsk: (selection: NoteSelection, prompt: string) => boolean;
  onHighlight: (passage: PassageSelection, color: HighlightColor) => void;
}) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attached = attachments.find(a => a.owner === owner && (!a.thread || a.thread === thread));
  const journey = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => journey.current?.abort(), [owner, thread]);
  useLayoutEffect(() => {
    if (!root) journey.current?.abort();
  }, [root]);

  // Opening the panel can recall the last conversation on this paper.
  // Bind the new quote to that conversation, then keep it on this edition
  // if the reader looks at a different version or thread and returns.
  if (attached && !attached.thread && thread) {
    setAttachments([{ ...attached, thread }, ...attachments.filter(a => a !== attached && (a.owner !== owner || a.thread !== thread))]);
  }

  const locate = (selection: Pick<NoteSelection, 'sectionId' | 'quote' | 'occurrence'>, pointer: boolean) => {
    journey.current?.abort();
    const text = onLocate(selection);
    if (!text) {
      toastError('Select the passage again in the current version.');
      return;
    }
    const controller = new AbortController();
    journey.current = controller;
    const { sectionId, quote, occurrence } = selection;
    // The text may still be under the chat until React commits the close.
    requestAnimationFrame(() => {
      if (controller.signal.aborted || !text.isConnected || text.closest('[inert], [hidden]')) return;
      void goToReaderChange(text, { passage: sectionId, quote, occurrence }, pointer, controller.signal)
        .catch(() => { if (!controller.signal.aborted) toastError('Select the passage again in the current version.'); });
    });
  };
  const discuss = (selection: NoteSelection, pointer: boolean, color: HighlightColor, highlighted = false) => {
    const range = root && annotationRange(root, selection);
    if (!root || !range) return false;
    const section = sectionAt(root, range);
    // The popover's anchor is a live DOM range, which is not part of a chat.
    const next = { selection: { ...selection, anchor: undefined }, section, color, highlighted, owner, prefix };
    setAttachments(previous => [next, ...previous.filter(a => a.thread)]);
    onOpen(pointer, range);
    return true;
  };

  // The text and its location identify the question, even for repeated
  // quotes in a single paragraph. Color and screen coordinates do not.
  const selection = attached?.selection;
  const scope = selection ? JSON.stringify([
    owner, thread, selection.sectionId, selection.paragraphIndex, selection.quote, selection.occurrence ?? 0,
    selection.quoteStart, selection.quoteEnd, selection.endSectionId, selection.endParagraphIndex, selection.endQuote,
  ]) : '';
  const dismiss = () => setAttachments(previous => previous.filter(a => a !== attached));
  const updated = attached && draftLocation(attached.selection, attached.prefix, prefix);
  const passageDraft: PassageDraft | undefined = attached && updated ? {
    scope,
    paused: !root,
    section: attached.section,
    highlighted: attached.highlighted,
    quote: attached.selection.text ?? attached.selection.quote,
    locate: pointer => locate(updated, pointer),
    ask: (prompt, keepDraft) => {
      if (!root) return false;
      if (!draftRange(root, updated)) {
        toastError('Select the passage again in the current version.');
        return false;
      }
      if (!onAsk(updated, prompt)) return false;
      if (!keepDraft) dismiss();
      return true;
    },
    highlight: keepDraft => {
      const range = root && draftRange(root, updated);
      const passage = range && passageFromRange(root, range);
      if (!passage) {
        toastError('Select the passage again in the current version.');
        return;
      }
      onHighlight(passage, attached.color);
      if (!keepDraft) dismiss();
    },
    dismiss,
  } : undefined;
  return { discuss, passageDraft, locate };
}
