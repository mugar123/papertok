import { holdAgentColumn, keepReaderLine } from '../agent/agent-column.ts';
import { doubleClickInterval } from '../../utils/double-click.ts';
import type { PassageEditorAnchor } from '../../utils/passage-editor-anchor.ts';
import type { ComponentProps, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, Ref, SyntheticEvent } from 'react';
import type { HighlightReadStatus } from '../../services/user-highlight-service.ts';
import type { PassageAnnotation, PassageEditorHandle } from '../../hooks/use-passage-annotations.ts';
import { memo, useCallback, useContext, useEffect, useEffectEvent, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { isDesktop } from '../../services/desktop.ts';
import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { AnimatePresence, motion, useIsPresent, usePresence, usePresenceData, useReducedMotion } from 'framer-motion';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { ChatCircleDots } from '@phosphor-icons/react/dist/csr/ChatCircleDots';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { PopoverPopup, PopoverPortal, PopoverPositioner, Popover } from '../ui/popover.tsx';
import { Button } from '../ui/button.tsx';
import { Toggle } from '../ui/toggle.ts';
import { Working } from '../ui/working.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { Drawer, DrawerContent, DrawerDescription, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import type { HighlightColor } from '../../services/user-highlight-service.ts';
import { HIGHLIGHT_COLORS, MAX_NOTE_LENGTH, highlightColor, isModelHighlight, passageQuote } from '../../services/user-highlight-service.ts';
import ScientificText from '../scientific-text.ts';
import ThinkingDots from '../reader/thinking-dots.tsx';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { toast } from 'sonner';
import { actionStart, afterOverlaysSince, sameAccount, toastError } from '../ui/toast.ts';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import { copyText } from '../../utils/clipboard.ts';
import type { NoteDrafts, UnsavedNote } from '../../utils/note-drafts.ts';
import { NOTES_WIDTH_MIN, readNotesWidth, saveNotesWidth, subscribeNotesWidth } from '../../utils/reader-preferences.ts';
import { nextNotesWidth, usePanelWidthLimit } from './reader-panel-width.ts';
import type { PassagePart } from './passage-clipboard.ts';
import type { Anchored } from './passage-range.ts';
import type { useNoteCards } from './use-note-cards.ts';
import { noteActionLabel, SAVE_ERROR } from './use-viewer-notes.ts';
import { HighlightMenuItems } from './highlight-menu-items.tsx';
import { EASE_IN_OUT, EASE_OUT, MOTION_BASE_S, MOTION_FAST_S } from '../../utils/motion-curves.ts';
import '../ui/tag.css';
import './viewer-notes.css';

const COLOR_NAMES: Record<HighlightColor, string> = { yellow: 'Yellow', teal: 'Teal', sky: 'Blue', violet: 'Violet', rose: 'Rose' };

function useDesktopHighlightPresses(origin: HTMLElement | null) {
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isDesktop()) return;
    const reader = origin?.closest('.pdf-overlay, .rd');
    let secondaryPress: MouseEvent | null = null;
    function clearSecondaryPress() { secondaryPress = null; }
    function keyDown(event: globalThis.KeyboardEvent) {
      clearSecondaryPress();
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      if (event.target instanceof Element && reader?.contains(event.target) && event.target.closest('.ft-scroll, .rd-scroll')
        && popup.current?.querySelector<HTMLTextAreaElement>('.vn-pop-input')?.value) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    function handle(event: MouseEvent) {
      const secondary = event.button === 2 || (event.button === 0 && event.ctrlKey);
      if (event.type === 'pointerdown' || event.type === 'mousedown') secondaryPress = secondary ? event : null;
      if (secondaryPress && (event.type === 'pointerup' || event.type === 'mouseup')) secondaryPress = event;
      // WKWebView can finish a Control-click with unmodified mouseup and click events.
      if (!secondary && !secondaryPress && event.type !== 'contextmenu') return;
      const target = event.target;
      if (event.type === 'click' && event.detail === 0 && !secondary) {
        // WebKit immediately forwards a label press to its input at rounded pointer coordinates.
        // A later assistive activation can target the same control at the same point.
        const source = secondaryPress?.target;
        if (!secondaryPress || event.timeStamp - secondaryPress.timeStamp > doubleClickInterval() ||
            !(source instanceof Element) || (source !== target && source.closest('label')?.control !== target) ||
            (event.clientX === 0 && event.clientY === 0) || Math.abs(event.clientX - secondaryPress.clientX) >= 1 ||
            Math.abs(event.clientY - secondaryPress.clientY) >= 1) return;
        clearSecondaryPress();
      }
      const surface = popup.current?.closest('[data-slot="dialog-portal"]') ?? popup.current;
      if (!(target instanceof Element) || !(surface?.contains(target) || reader?.contains(target))) return;
      // A context click on the painted selection may open its menu. An unsaved draft stays put.
      if (event.type === 'contextmenu' && target.closest('.ft-scroll, .rd-scroll') && !target.closest('.vn-pop-positioner')
        && popup.current?.querySelector<HTMLTextAreaElement>('.vn-pop-input')?.value === '') return;
      if (!target.closest('textarea')) event.preventDefault();
      event.stopPropagation();
    }
    const events = ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup', 'click'] as const;
    window.addEventListener('keydown', keyDown, true);
    for (const type of events) window.addEventListener(type, handle, true);
    return () => {
      window.removeEventListener('keydown', keyDown, true);
      for (const type of events) window.removeEventListener(type, handle, true);
    };
  }, [origin]);
  return popup;
}

// The selection clears immediately. Keep its editor until Base UI finishes closing.
export function PassageEditorPresence({ children }: { children: ReactNode }) {
  const [pointer, setPointer] = useState(false);
  useEffect(() => {
    if (!isDesktop()) return;
    const onPointer = () => setPointer(true);
    const onKey = () => setPointer(false);
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);
  return <AnimatePresence custom={pointer}>{children}</AnimatePresence>;
}

type PassageEditorProps = {
  ref?: Ref<PassageEditorHandle>;
  quote: string;
  clipboardText?: string;
  error: boolean;
  menuOpen?: boolean;
  selectionTooLong?: boolean;
  selectionError?: string;
  initialNote: string;
  /** The colour chosen before a save that failed, when the editor reopens on its passage. */
  initialColor?: HighlightColor;
  returnFocus: HTMLElement | null;
  anchor: PassageEditorAnchor;
  busy: boolean;
  sheet: boolean;
  /** The Mac sends a question straight to the agent beside the paper. */
  askAgent?: {
    onAsk: (question: string, withPointer: boolean) => boolean;
    disabled?: boolean;
    title?: string;
  };
  /** On the web the editor switches between notes and the annotation service. */
  ask?: { price: ReactNode; disabled: boolean; title?: string; onAsk: (question: string) => void };
  onSave: (note: string, color: HighlightColor) => void;
  onCancel: () => void;
};

export function PassageEditor({ ref, quote, clipboardText, anchor, busy, error, menuOpen, selectionTooLong, selectionError, initialNote, initialColor = 'yellow', returnFocus, sheet, ask, askAgent, onSave, onCancel }: PassageEditorProps) {
  const popup = useDesktopHighlightPresses(menuOpen ? null : returnFocus);
  const sentToAgent = useRef(false);
  const finalFocus = () => sentToAgent.current ? false : returnFocus ?? true;
  const scrollRoot = anchor.contextElement.closest<HTMLElement>('.ft-scroll, .rd-scroll');
  const mountPortal = useCallback((portal: HTMLDivElement | null) => {
    const table = anchor.contextElement.closest('.ft-table-scroll');
    if (!portal || !table) return;
    // A table clips its children. Move the portal's origin with the cell inside it,
    // while the outer reader scrolls both the table and the editor natively.
    const followCell = () => {
      const cell = anchor.getBoundingClientRect();
      const bounds = table.getBoundingClientRect();
      portal.style.left = `${cell.left - bounds.left}px`;
      portal.style.top = `${cell.top - bounds.top}px`;
    };
    followCell();
    table.addEventListener('scroll', followCell, { passive: true });
    return () => {
      table.removeEventListener('scroll', followCell);
      portal.style.removeProperty('left');
      portal.style.removeProperty('top');
    };
  }, [anchor]);
  const active = useContext(ReaderActiveContext);
  const copyWithNotice = useCopyNotice(active ? clipboardText : null);
  const [draft, setDraft] = useState(initialNote);
  const [color, setColor] = useState<HighlightColor>(initialColor);
  const [mode, setMode] = useState<'note' | 'ask'>('note');
  const desktop = isDesktop();
  const pointer = usePresenceData() === true;
  const [animateEntry] = useState(desktop && pointer && !sheet && !menuOpen);
  const { open } = usePopupOpenOnMount(animateEntry);
  const [present, remove] = usePresence(desktop && !sheet && !menuOpen && open);
  const asking = Boolean(ask) && mode === 'ask';
  const noteId = useId();
  const errorId = useId();
  const field = useRef<HTMLTextAreaElement | null>(null);
  const requestedFocus = useRef(false);
  const mountField = useCallback((node: HTMLTextAreaElement | null) => {
    field.current = node;
    if (node && !sheet) setTimeout(() => {
      if (field.current !== node || !node.isConnected) return;
      if (requestedFocus.current || !document.activeElement?.closest('.vn-handle')) node.focus({ preventScroll: true });
      requestedFocus.current = false;
    });
  }, [sheet]);
  useEffect(() => {
    document.documentElement.dataset.passageColor = color;
    return () => { delete document.documentElement.dataset.passageColor; };
  }, [color]);
  const note = draft.trim();
  const submitDisabled = busy || selectionTooLong || Boolean(selectionError) || (asking && ask?.disabled);
  const message = selectionTooLong ? 'This selection is too long to save. Shorten it to highlight, add a note, or ask AI.' : selectionError || (error ? SAVE_ERROR : '');
  // Context commands on the painted selection act on this exact draft, even
  // while its toolbar is hidden. Only Add note asks to leave a focused handle.
  useImperativeHandle(ref, () => ({
    focus() {
      if (field.current) field.current.focus({ preventScroll: true });
      else requestedFocus.current = true;
    },
    save() { if (!submitDisabled) onSave(note, color); },
    finishSave(savedNote, savedColor = 'yellow') {
      if (note !== savedNote) return;
      if (color === savedColor) onCancel();
      // The note is already saved. Leave the new colour ready to apply on its own.
      else setDraft('');
    },
  }));
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (submitDisabled) return;
    // An empty question asks the AI to explain the passage.
    if (asking) ask?.onAsk(note);
    else onSave(note, color);
  };
  const copy = () => {
    if (clipboardText) void copyWithNotice(() => copyText(clipboardText), 'Could not copy the passage. Try again.');
  };
  const copyShortcut = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'c') return;
    if (event.target === field.current && field.current.selectionStart !== field.current.selectionEnd) return;
    event.preventDefault();
    copy();
  };
  const form = (
    <form onSubmit={submit} onKeyDown={clipboardText ? copyShortcut : undefined}>
      <label htmlFor={noteId} className="visually-hidden">{asking ? 'Question for the AI (optional)' : 'Note (optional)'}</label>
      <div className={clipboardText ? 'vn-copy-row' : undefined}>
        <Textarea
          id={noteId}
          ref={mountField}
          rows={1}
          className="vn-pop-input"
          value={draft}
          maxLength={MAX_NOTE_LENGTH}
          placeholder={ask || askAgent ? 'Ask AI a question, or save a note.' : 'Add a note (optional)'}
          aria-describedby={message ? errorId : undefined}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !sheet && !event.nativeEvent.isComposing) submit(event); }}
        />
        {clipboardText && (
          <Button type="button" variant="ghost" size="sm" aria-label="Copy selected text" onClick={copy}>Copy</Button>
        )}
      </div>
      {message && <p id={errorId} className="vn-pop-error" role="status">{message}</p>}
      <div className="vn-pop-bar">
        {askAgent && (
          <Button type="button" variant="ghost" size="sm" disabled={submitDisabled || askAgent.disabled}
            title={askAgent.title} onClick={event => { sentToAgent.current = askAgent.onAsk(note, event.detail > 0); }}>
            <ChatCircleDots size={15} aria-hidden="true" />Ask AI
          </Button>
        )}
        {ask && (
          <Tabs value={mode} onValueChange={(next) => { setMode(next === 'ask' ? 'ask' : 'note'); field.current?.focus(); }} className="vn-pop-modes">
            <TabsList variant="pill" aria-label="Note or question">
              <TabsTrigger value="ask" className="vn-pop-mode">Ask AI</TabsTrigger>
              <TabsTrigger value="note" className="vn-pop-mode">Note</TabsTrigger>
            </TabsList>
          </Tabs>
        )}
        <div className="vn-pop-actions">
        {/* The day's AI uses, beside the button that spends one. */}
        {asking && ask?.price && (
          <span className="rd-tag rd-tag--ai rd-uses" title={ask.title}>
            <Sparkle size={12} aria-hidden="true" />
            {ask.price}
          </span>
        )}
        {!asking && (
        <fieldset className="vn-swatches">
          <legend className="visually-hidden">Highlight colour</legend>
          {HIGHLIGHT_COLORS.map(option => (
            <label key={option} className="vn-swatch" data-color={option} title={COLOR_NAMES[option]}>
              <input type="radio" name={`${noteId}-color`} value={option} checked={color === option} onChange={() => setColor(option)} />
              <span className="visually-hidden">{COLOR_NAMES[option]}</span>
            </label>
          ))}
        </fieldset>
        )}
        {asking
          ? (
            <Button type="submit" size="icon-sm" className="vn-pop-send" disabled={submitDisabled} focusableWhenDisabled aria-label={note ? 'Ask AI' : 'Explain this passage'} title={ask?.title ?? (note ? 'Ask (Enter)' : 'Explain (Enter)')}>
              <ChatCircleDots size={16} aria-hidden="true" />
            </Button>
          )
          : sheet
            ? <Button type="submit" disabled={submitDisabled}>{note ? 'Save note' : 'Highlight'}</Button>
            : (
              <Button type="submit" size={desktop ? 'sm' : 'icon-sm'} className="vn-pop-send vn-pop-save" disabled={submitDisabled} aria-label={note ? 'Save highlight with note' : 'Save highlight'} title="Save (Enter)">
                {desktop && note ? <NotePencil size={15} aria-hidden="true" /> : <Highlighter size={16} aria-hidden="true" />}
                {desktop && (note ? 'Save' : 'Highlight')}
              </Button>
            )}
        </div>
      </div>
    </form>
  );
  if (menuOpen) return null;
  if (sheet) {
    return (
      <Drawer open onOpenChange={(next) => { if (!next) onCancel(); }}>
        <DrawerContent ref={popup} className="vn-sheet" overlayClassName="vn-sheet-backdrop" forceOverlay viewportClassName="vn-sheet-viewport" finalFocus={finalFocus}>
          <DrawerHandle />
          <DrawerTitle render={<h2 />} className="visually-hidden">Highlight this passage</DrawerTitle>
          <DrawerDescription render={<blockquote />} className="vn-quote vn-sheet-quote" data-color={color}>{quote}</DrawerDescription>
          {form}
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    // A press on a passage handle adjusts the passage; it is not a press outside the editor.
    <Popover open={open && present} onOpenChangeComplete={next => { if (!next) remove?.(); }}
      onOpenChange={(next, details) => { if (!next && !(details.event?.target instanceof Element && details.event.target.closest('.vn-handle'))) onCancel(); }}>
      <PopoverPrimitive.Portal container={scrollRoot ?? undefined} ref={mountPortal} className="vn-editor-portal">
        <PopoverPrimitive.Positioner disableAnchorTracking anchor={anchor} side="bottom" align="start" sideOffset={12} collisionPadding={10} className="vn-pop-positioner">
          <PopoverPrimitive.Popup ref={popup} className="vn-pop vn-editor" data-pointer={pointer || undefined} inert={!present} data-ask={ask ? '' : undefined} aria-label="Highlight this passage" initialFocus={false} finalFocus={finalFocus}>
            <PopoverPrimitive.Description className="visually-hidden">{quote}</PopoverPrimitive.Description>
            {form}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </Popover>
  );
}

export function HighlightActions({ passage, anchor, returnFocus, onColor, onCopy, onDelete, onNote, onAsk, onClose }: {
  passage: PassageAnnotation;
  anchor: { getBoundingClientRect: () => DOMRect };
  returnFocus: HTMLElement;
  onColor: (color: HighlightColor) => Promise<void>;
  onCopy: () => Promise<void>;
  onDelete: () => HTMLElement;
  /** Writes a note on this highlight, in Notes (the Mac app). */
  onNote?: () => void;
  /** Answers whether the chat took the highlight, and the focus with it. */
  onAsk?: (withPointer: boolean) => boolean;
  onClose: () => void;
}) {
  const popup = useDesktopHighlightPresses(returnFocus);
  // The note's field or the chat takes the focus: the popover must not take it back.
  const handedOff = useRef(false);
  const fromText = anchor !== returnFocus;
  const reduced = useReducedMotion();
  const animate = fromText && !reduced;
  const { open, requestClose } = usePopupOpenOnMount(animate);
  const restore = useRef(returnFocus);
  const active = useContext(ReaderActiveContext);
  const copy = useCopyNotice(active && open ? passage.id : null);
  const [saving, setSaving] = useState(false);
  const colorAttempt = useRef<{ error?: string | number } | null>(null);
  function clearAttempt() {
    if (colorAttempt.current?.error !== undefined) toast.dismiss(colorAttempt.current.error);
    colorAttempt.current = null;
  }
  useLayoutEffect(() => clearAttempt, [active, open, passage.id]);
  const changeColor = async (color: HighlightColor, keyboard: boolean) => {
    const close = keyboard ? onClose : requestClose;
    clearAttempt();
    if (highlightColor(passage) === color) { close(); return; }
    const startedAt = actionStart();
    const attempt: { error?: string | number } = {};
    colorAttempt.current = attempt;
    setSaving(true);
    try {
      await onColor(color);
      if (colorAttempt.current === attempt && sameAccount(startedAt)) close();
    } catch {
      afterOverlaysSince(startedAt, () => {
        if (colorAttempt.current === attempt) attempt.error = toastError('Could not change the colour. Try again.');
      });
    } finally {
      setSaving(false);
    }
  };
  return (
    <Popover open={open} onOpenChange={(next, details) => {
      if (next) return;
      if (details.event instanceof window.KeyboardEvent) onClose();
      else requestClose();
    }} onOpenChangeComplete={next => { if (!next) onClose(); }}>
      <PopoverPortal>
        <PopoverPositioner anchor={anchor} side="bottom" align="start" sideOffset={6} collisionPadding={10} className="vn-pop-positioner">
          <PopoverPopup ref={popup} className="vn-pop vn-actions" data-pointer={animate || undefined} aria-label="Highlight actions" finalFocus={() => handedOff.current ? false : restore.current.isConnected ? restore.current : true}>
            <fieldset className="vn-swatches" disabled={saving || passage.unsaved}>
              <legend className="visually-hidden">Highlight colour</legend>
              {HIGHLIGHT_COLORS.map(color => (
                <Button key={color} variant="ghost" size="icon-sm" className="vn-swatch" data-color={color}
                  aria-label={COLOR_NAMES[color]} title={COLOR_NAMES[color]} aria-pressed={highlightColor(passage) === color}
                  onClick={event => { void changeColor(color, event.detail === 0); }} />
              ))}
            </fieldset>
            {onNote && (
              <Button variant="ghost" size="sm" disabled={saving} onClick={() => { handedOff.current = true; onNote(); }}>{noteActionLabel(passage)}</Button>
            )}
            {onAsk && (
              <Button variant="ghost" size="sm" disabled={saving} onClick={event => {
                handedOff.current = true;
                handedOff.current = onAsk(event.detail > 0);
              }}>Ask AI</Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => { void copy(onCopy, 'Could not copy the full passage.'); }}>Copy text</Button>
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => { restore.current = onDelete(); }}>Delete highlight</Button>
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </Popover>
  );
}

/**
 * The panel's two views. Memoized: the tabs' indicator measures the tabs in its render, and the panel
 * renders with every render of the viewer, the commit that uncovers a parked reader included, where
 * that measuring paid for restyling the whole paper (about 130 ms on a long one, in the Mac app).
 */
const NotesViews = memo(function NotesViews({ notes, ai }: { notes: number; ai: number }) {
  return (
    <TabsList variant="pill" className="vn-views" aria-label="Note views">
      <TabsTrigger value="all" className="vn-view">Notes <span className="vn-count">{notes}</span></TabsTrigger>
      <TabsTrigger value="ai" className="vn-view"><Sparkle size={13} aria-hidden="true" />AI <span className="vn-count">{ai}</span></TabsTrigger>
    </TabsList>
  );
});

// Exit keeps the old card mounted until its height reaches zero. Shift+Tab
// must skip it as soon as focus moves to the next card.
function NoteEntry(props: ComponentProps<typeof motion.li>) {
  const present = useIsPresent();
  return <motion.li {...props} className="vn-row" inert={isDesktop() && !present} />;
}

/** How long a card that is going fades before the gap it leaves starts to close. */
const CLOSE_AFTER_S = 0.07;
/** A snapshot from the cache follows most writes and is replaced at once: only one that lasts is news. */
const CACHED_NOTICE_AFTER_MS = 800;

type QuoteParts = (passage: Anchored) => PassagePart[] | null;

/** The words of a highlight with their formulas set as math. The stored quote has only their glyphs. */
function CardQuote({ passage, parts, menu, onGoTo }: { passage: Anchored; parts?: QuoteParts; menu: boolean; onGoTo?: () => void }) {
  const desktop = isDesktop();
  // By its words, not its row: each change in the account brings a new row for every highlight.
  const { sectionId, quote, occurrence, endSectionId, endQuote, sourcePassage } = passage;
  const found = useMemo(() => parts?.({ sectionId, quote, occurrence, endSectionId, endQuote, sourcePassage }),
    [parts, sectionId, quote, occurrence, endSectionId, endQuote, sourcePassage]);
  const words = (
    <span className="vn-quote-text">
      {found
        ? found.map((part, index) => typeof part === 'string' ? part : part.tex
          // The space keeps a closing backslash off the sign.
          ? <ScientificText key={index} unset={part.glyphs}>{`$${part.tex} $`}</ScientificText>
          : part.glyphs)
        : <ScientificText>{passageQuote(passage)}</ScientificText>}
    </span>
  );
  if (!onGoTo) return words;
  return (
    // Math gives a button no name of its own, so each formula is in the name as it reads.
    <button type="button" className="vn-goto" onClick={onGoTo}
      aria-label={found?.map(part => typeof part === 'string' ? part : part.glyphs).join('')}
      title={desktop ? undefined : 'Go to the passage'}
      aria-description={!desktop ? undefined : menu ? 'Go to the passage. Press Shift+F10 for highlight actions.' : 'Go to the passage.'}
      aria-keyshortcuts={desktop && menu ? 'Shift+F10' : undefined}>
      {words}
    </button>
  );
}

/** The words of a note as they stand, not saved yet. */
function UnsavedWords({ drafts, id }: { drafts: NoteDrafts; id: string }) {
  const note = useSyncExternalStore(drafts.subscribe, () => drafts.read(id)?.note ?? '');
  return <p className="vn-note"><ScientificText source="note">{note}</ScientificText></p>;
}

/**
 * Tells the reader what was not saved, once for each failure. `listed`: Notes is on screen, and its
 * cards say it there. Anywhere else a notice does, until it is closed or what it says is saved.
 */
export function UnsavedNotice({ failures, listed, reader, onRetry, onTold }: {
  failures: readonly UnsavedNote[];
  listed: boolean;
  /** The reader's popup: the notice waits for whatever opened over it to leave. */
  reader: HTMLElement | null;
  onRetry: () => void;
  onTold: () => void;
}) {
  const attempts = failures.map(({ failed }) => failed?.attempt).join();
  const message = failures.length > 1
    ? `${failures.length} notes and highlights could not be saved. Check your connection and try again.`
    : failures[0]?.failed?.message;
  const retry = useEffectEvent(onRetry);
  const told = useEffectEvent(onTold);
  useEffect(() => {
    if (!attempts) return undefined;
    if (listed) {
      told();
      return undefined;
    }
    let active = true;
    let notice: string | number | undefined;
    afterOverlaysSince(actionStart({ within: reader }), () => {
      if (!active) return;
      notice = toastError(message, {
        action: { label: 'Try again', onClick: () => retry() },
        // Sonner also calls this for the removal below, which leaves the failure to be told again.
        onDismiss: () => { if (active) told(); },
      });
    });
    return () => {
      active = false;
      if (notice !== undefined) toast.dismiss(notice);
    };
  }, [attempts, message, listed, reader]);
  return null;
}

/** The cards notes are written in, in the Mac app, and those of what was not saved (use-note-cards.ts). */
type NoteCards = Pick<ReturnType<typeof useNoteCards>, 'drafts' | 'unsaved' | 'loose' | 'picked' | 'keyOf' | 'openId' | 'resume' | 'retry' | 'discard'> & {
  /** The field of the open one. */
  composer: ReactNode;
  onGoTo: (passage: Anchored & { id: string }) => void;
};

export function NotesSidebar({ id, open, passages, readStatus, onReconnect, active = null, aiOnly, onAiOnlyChange, thinking = null, onGoTo, quoteParts, highlightText, onActions, onRemove, onClose, tools, cards, onAsk }: {
  id: string;
  open: boolean;
  passages: PassageAnnotation[];
  readStatus?: HighlightReadStatus | null;
  /** Asks the account for the notes again when they could not be checked (the Mac app's reader). */
  onReconnect?: () => void;
  active?: string | null;
  aiOnly: boolean;
  onAiOnlyChange: (only: boolean) => void;
  thinking?: { at: number; label: string } | null;
  /** What the text on screen has at a highlight, for its formulas (the Mac app's reader). */
  quoteParts?: QuoteParts;
  highlightText?: (passage: PassageAnnotation) => string | null;
  onActions?: (passage: PassageAnnotation, button: HTMLButtonElement, afterDelete: HTMLElement | null) => void;
  onGoTo?: (passage: PassageAnnotation) => void;
  onRemove: (passage: PassageAnnotation) => void;
  onClose: () => void;
  /**
   * The Mac app's tools: with one on, what the reader selects in the text is highlighted in `ink`
   * (`highlight`) or gets a note (`note`).
   */
  tools?: { on: 'highlight' | 'note' | null; ink: HighlightColor; onTool: (tool: 'highlight' | 'note', on: boolean) => void; onInk: (color: HighlightColor) => void };
  cards?: NoteCards;
  onAsk?: (passage: PassageAnnotation, withPointer: boolean) => void;
}) {
  const desktop = isDesktop();
  const menu = useDesktopMenu();
  const list = useRef<HTMLElement | null>(null);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  // The text is searched for the cards' formulas from the first time the panel is opened.
  const [seen, setSeen] = useState(open);
  if (open && !seen) setSeen(true);
  const parts = seen ? quoteParts : undefined;
  useLayoutEffect(() => {
    if (open || !panel) return;
    // Chromium can leave a selection in the closed panel. It would still handle Copy
    // and prevent shortcuts for the paper in view.
    const selection = window.getSelection();
    if (selection?.rangeCount && panel.contains(selection.getRangeAt(0).commonAncestorContainer)) selection.removeAllRanges();
  }, [open, panel]);
  // The panel's own width while its edge is dragged (NotesResizer).
  const [preview, setPreview] = useState<number | null>(null);
  // A shortcut can unmount the separator while it owns pointer capture.
  // Discard the unfinished drag so reopening uses the saved width.
  if (!open && preview !== null) setPreview(null);
  const mountPanel = useCallback((node: HTMLElement | null) => {
    list.current = node;
    setPanel(node);
  }, []);
  // The highlighter's row wraps in a narrow panel and gains a hint while it is on: the header
  // says how tall it stands, for a note the keyboard reaches to be scrolled clear of it (viewer-notes.css).
  const measureHead = useCallback((head: HTMLElement | null) => {
    const side = head?.closest<HTMLElement>('.vn-side');
    if (!head || !side) return undefined;
    const observer = new ResizeObserver(() => side.style.setProperty('--vn-head-h', `${head.offsetHeight}px`));
    observer.observe(head);
    return () => {
      observer.disconnect();
      side.style.removeProperty('--vn-head-h');
    };
  }, []);
  const inAiView = (passage: PassageAnnotation) => isModelHighlight(passage, desktop || Boolean(passage.note));
  const modelPassages = passages.filter(inAiView);
  const shown = aiOnly ? modelPassages : passages;
  // What was not saved has its card in the whole list, over the ones that were.
  const loose = aiOnly || !cards ? [] : cards.loose;
  const ids = [...loose, ...shown].map(item => item.id);
  // Focus moves to the next entry's delete, else the previous, else the title. Found by id:
  // an entry still playing its exit is in the DOM, so a count of rows would land on it.
  const focusAfterRemoval = (id: string) => {
    const index = ids.indexOf(id);
    const next = ids[index + 1] ?? ids[index - 1];
    return (next
      ? list.current?.querySelector<HTMLElement>(`[data-passage-id="${CSS.escape(next)}"] .vn-delete`)
      : list.current?.querySelector<HTMLElement>('.vn-side-title')) ?? null;
  };
  const remove = (id: string, saved?: PassageAnnotation) => {
    focusAfterRemoval(id)?.focus();
    if (saved) onRemove(saved);
    else cards?.discard(id);
  };
  const reduceMotion = useReducedMotion();
  // An entry opens and closes its height, so the list never jumps. Leaving, its card fades and
  // slides off before the gap closes, so it is never cut in half while it can still be read.
  // The row holds its card's margin (viewer-notes.css), and overflow is clipped only while it
  // moves, so a focus ring at the edge of a settled entry is not cut off. Settled, the Mac app's
  // cards out of sight are skipped: typeset math in a long list made each opening of the panel lay
  // all of it out again. Skipped before, a card would open to a height that is only an estimate.
  const row = {
    initial: { height: 0, opacity: 0, overflowY: 'clip' },
    animate: { height: 'auto', opacity: 1, x: 0, transitionEnd: { overflowY: 'visible', ...(desktop && { contentVisibility: 'auto' }) } },
    exit: {
      height: 0, opacity: 0, x: reduceMotion ? 0 : 12, overflowY: 'clip', pointerEvents: 'none',
      transition: reduceMotion
        ? { opacity: { duration: MOTION_FAST_S }, height: { delay: MOTION_FAST_S, duration: 0 } }
        : {
          opacity: { duration: MOTION_FAST_S, ease: EASE_OUT },
          x: { duration: MOTION_FAST_S, ease: EASE_OUT },
          height: { delay: CLOSE_AFTER_S, duration: MOTION_BASE_S, ease: EASE_IN_OUT },
        },
    },
    transition: reduceMotion ? { duration: 0 } : { duration: MOTION_BASE_S, ease: EASE_OUT },
  };
  // The last save that failed, unless its field is open and says so itself. Its card comes into view
  // for a reader who is not in the list.
  const failure = cards?.unsaved.reduce<UnsavedNote | undefined>((last, item) => (
    item.id !== cards.openId && (item.failed?.attempt ?? 0) > (last?.failed?.attempt ?? 0) ? item : last), undefined);
  const failedId = failure?.id;
  const attempt = failure?.failed?.attempt;
  useEffect(() => {
    if (!open || !failedId || !attempt || list.current?.contains(document.activeElement)) return;
    list.current?.querySelector(`[data-passage-id="${CSS.escape(failedId)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, failedId, attempt]);
  useEffect(() => {
    if (open && active) list.current?.querySelector(`[data-passage-id="${CSS.escape(active)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);
  const waiting = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (thinking) waiting.current?.scrollIntoView({ block: 'nearest' });
  }, [thinking]);
  // Try again runs while the account is checked again, and keeps its button (and focus) until it
  // answers. Once the notes are checked the line goes: focus moves to the panel's title.
  const [trying, setTrying] = useState(false);
  const checking = readStatus === 'checking' || readStatus === 'cached';
  if (trying && !checking) setTrying(false);
  const [stale, setStale] = useState(false);
  if (stale && readStatus !== 'cached') setStale(false);
  useEffect(() => {
    if (readStatus !== 'cached') return undefined;
    const timer = window.setTimeout(() => setStale(true), CACHED_NOTICE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [readStatus]);
  const status = readStatus && readStatus !== 'ready' && (readStatus !== 'cached' || stale || trying) ? readStatus : null;
  const again = useRef<HTMLButtonElement | null>(null);
  const lostFocus = useRef(false);
  const againRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node && again.current && again.current === again.current.ownerDocument.activeElement) lostFocus.current = true;
    again.current = node;
  }, []);
  useLayoutEffect(() => {
    if (!lostFocus.current) return;
    lostFocus.current = false;
    list.current?.querySelector<HTMLElement>('.vn-side-title')?.focus();
  });
  // One card for a highlight, saved or not, so that a note turns from its field into its words in
  // place, and back into an unsaved one if the account does not take it.
  const card = (id: string, passage: Anchored, saved?: PassageAnnotation) => {
    const unsaved = cards?.unsaved.find(item => item.id === id);
    const writing = cards?.openId === id;
    const worded = Boolean(unsaved?.worded) && !writing;
    const current = id === (active ?? cards?.picked?.id ?? cards?.openId);
    const writable = cards && saved?.kind !== 'ai' ? cards : null;
    const noteLabel = worded ? 'Continue note' : saved ? noteActionLabel(saved) : 'Add note';
    const by = saved && !worded ? `${inAiView(saved) ? 'AI' : 'Your'} ${saved.note ? 'note' : 'highlight'}`
      : writing && !unsaved?.failed ? 'New note'
        : unsaved?.worded || !unsaved?.held ? 'Unsaved note' : 'Unsaved highlight';
    return (
      <NoteEntry key={cards?.keyOf(id) ?? id} data-passage-id={id} aria-current={current || undefined} {...row}>
        <div className="vn-item" data-active={current ? '' : undefined}
          {...desktop && open && saved && menu('Highlight actions', (trigger, afterClose) => {
            const quote = trigger.querySelector<HTMLButtonElement>('.vn-goto');
            return <HighlightMenuItems passage={saved} text={highlightText?.(saved) ?? null}
              onGoTo={quote ? () => afterClose(() => quote.click()) : undefined}
              onChangeColor={onActions && quote ? () => afterClose(() => onActions(saved, quote, focusAfterRemoval(id))) : undefined}
              onNote={writable ? () => afterClose(() => writable.resume(id)) : undefined}
              onAsk={onAsk ? pointer => afterClose(() => onAsk(saved, pointer)) : undefined}
              onDelete={() => afterClose(() => remove(id, saved))}
            />;
          })}>
          <div className="vn-entry">
            {desktop && <span className="vn-by">{by}</span>}
            {/* The words sit in their own box, which the Mac app cuts to a few lines: a clamp on the
                quote itself never took, since the button around the words is one box to it. */}
            <blockquote className="vn-quote" data-color={saved ? highlightColor(saved) : unsaved?.failed?.color ?? tools?.ink} lang={saved?.language}>
              <CardQuote passage={passage} parts={parts} menu={Boolean(saved)}
                onGoTo={saved ? onGoTo && (() => onGoTo(saved)) : () => cards?.onGoTo({ ...passage, id })} />
            </blockquote>
            <Button variant="ghost" size="icon-sm" className="vn-delete" onClick={() => remove(id, saved)}
              aria-label={`${saved ? 'Delete highlight' : `Discard ${by.toLowerCase()}`} “${passage.quote}”`} title={saved ? 'Delete' : 'Discard'}>
              <Trash size={15} aria-hidden="true" />
            </Button>
          </div>
          {worded && cards ? <UnsavedWords drafts={cards.drafts} id={id} /> : saved?.note && !writing && (
            <p className="vn-note" lang={saved.kind === 'ai' ? saved.language : undefined}>
              {saved.kind === 'ai' && <span className="visually-hidden">AI: </span>}
              {saved.kind === 'agent' && <span className="visually-hidden">Your agent: </span>}
              <ScientificText source="note">{saved.note}</ScientificText>
            </p>
          )}
          {!desktop && saved?.kind === 'agent' && <p className="vn-source"><span className="visually-hidden">Highlighted by your </span>agent</p>}
          {unsaved?.failed && !writing && <p className="vn-unsaved">{unsaved.failed.message}</p>}
          {writing ? cards.composer : (writable || (saved && onAsk)) && (
            <div className="vn-card-actions">
              {writable && unsaved?.failed && (
                <Button variant="ghost" size="sm" aria-label={`Try again to save “${passage.quote}”`} onClick={() => writable.retry(id)}>
                  <ArrowClockwise size={14} aria-hidden="true" />Try again
                </Button>
              )}
              {writable && (
                <Button variant="ghost" size="sm" className="vn-card-note" aria-label={`${noteLabel} on “${passage.quote}”`} onClick={() => writable.resume(id)}>
                  <NotePencil size={14} aria-hidden="true" />{noteLabel}
                </Button>
              )}
              {saved && onAsk && (
                <Button variant="ghost" size="sm" aria-label={`Ask AI about “${passage.quote}”`} onClick={event => onAsk(saved, event.detail > 0)}>
                  <ChatCircleDots size={14} aria-hidden="true" />Ask AI
                </Button>
              )}
            </div>
          )}
        </div>
      </NoteEntry>
    );
  };
  const items = [...loose.map(item => card(item.id, item.passage)), ...shown.map(passage => card(passage.id, passage, passage))];
  if (thinking) {
    const at = aiOnly ? passages.slice(0, thinking.at).filter(inAiView).length : thinking.at;
    items.splice(Math.max(0, Math.min(at, items.length)), 0, (
      <li key="thinking" ref={waiting} className="vn-item vn-thinking" role="status">
        <ThinkingDots />
        {thinking.label}
      </li>
    ));
  }
  function closeSidebar() {
    if (isDesktop()) list.current?.closest('.pdf-stage')?.querySelector<HTMLButtonElement>(`button[aria-controls="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    onClose();
  }
  function closeOnEscape(event: KeyboardEvent) {
    if (!isDesktop() || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    // Escape puts the tool down before it closes the panel.
    if (tools?.on) tools.onTool(tools.on, false);
    else closeSidebar();
  }
  const close = (
    <Button variant="ghost" size="icon-sm" aria-label="Close notes" title="Close" onClick={closeSidebar}>
      <X size={16} aria-hidden="true" />
    </Button>
  );
  // The list stays mounted even when empty, so the first entry still animates in and the last out.
  const body = (
    <>
      <ul className="vn-list"><AnimatePresence initial={false}>{items}</AnimatePresence></ul>
      {status && (
        <div className="vn-empty">
          <p role="status">{status === 'cached' ? 'Showing saved notes while checking for updates.'
            : status === 'unavailable' ? `Your notes could not be checked for updates.${onReconnect ? '' : ' Reopen the paper to try again.'}`
            : 'Waiting for a connection to check your notes.'}</p>
          {onReconnect && (status === 'unavailable' || trying) && (
            <Button variant="ghost" size="sm" ref={againRef} disabled={trying} focusableWhenDisabled aria-busy={trying || undefined}
              onClick={() => { setTrying(true); onReconnect(); }}>
              {trying ? <Working>Trying…</Working> : 'Try again'}
            </Button>
          )}
        </div>
      )}
      {(!readStatus || readStatus === 'ready') && items.length === 0 && (!aiOnly || desktop) && (
        <p className="vn-empty">{aiOnly
          ? 'Choose “Add note” in chat to save an explanation here.'
          : tools
            ? 'Use New highlight or New note, or right-click a selection in the text.'
            : 'Select text in the paper to highlight it or add a note.'}</p>
      )}
    </>
  );
  return (
    <>
    {open && <NotesResizer panel={panel} controls={id} preview={preview} onPreview={setPreview} onKeyDown={closeOnEscape} />}
    <aside id={id} className="vn-side" style={preview === null ? undefined : { width: preview }} onKeyDown={closeOnEscape} data-hidden={open ? undefined : ''} inert={!open} aria-labelledby={`${id}-title`} ref={mountPanel}>
      <Tabs value={aiOnly ? 'ai' : 'all'} onValueChange={next => onAiOnlyChange(next === 'ai')} className="vn-tabs">
        <div className="vn-side-head" ref={tools ? measureHead : undefined}>
          <h2 id={`${id}-title`} className="vn-side-title visually-hidden" tabIndex={-1}>Notes</h2>
          <NotesViews notes={passages.length + (cards?.loose.length ?? 0)} ai={modelPassages.length} />
          {close}
          {tools && (
            <div className="vn-marker">
              {(['highlight', 'note'] as const).map(tool => {
                const Icon = tool === 'highlight' ? Highlighter : NotePencil;
                return (
                  <Toggle key={tool} variant="brand" size="sm" className="vn-marker-toggle" pressed={tools.on === tool}
                    onPressedChange={(next) => {
                      // What it makes arrives in the full list.
                      if (next && aiOnly) onAiOnlyChange(false);
                      tools.onTool(tool, next);
                    }}>
                    <Icon size={15} weight={tools.on === tool ? 'fill' : 'regular'} aria-hidden="true" />
                    {tool === 'highlight' ? 'New highlight' : 'New note'}
                  </Toggle>
                );
              })}
              <fieldset className="vn-swatches">
                <legend className="visually-hidden">Highlight colour</legend>
                {HIGHLIGHT_COLORS.map(color => (
                  <label key={color} className="vn-swatch" data-color={color} title={COLOR_NAMES[color]}>
                    <input type="radio" name={`${id}-ink`} value={color} checked={tools.ink === color} onChange={() => tools.onInk(color)} />
                    <span className="visually-hidden">{COLOR_NAMES[color]}</span>
                  </label>
                ))}
              </fieldset>
              {tools.on && (
                <p className="vn-marker-hint">{tools.on === 'highlight' ? 'Drag over the text to highlight it. Esc to finish.' : 'Select text or click a highlight to write a note. Esc to cancel.'}</p>
              )}
            </div>
          )}
        </div>
        <TabsContent value="all">{body}</TabsContent>
        <TabsContent value="ai">{body}</TabsContent>
      </Tabs>
      {/* Here before it has anything to say, so that what it says is announced. */}
      {cards && <p className="visually-hidden" role="status">{failure && <span key={attempt}>{failure.failed?.message}</span>}</p>}
    </aside>
    </>
  );
}

const RESIZE_STEP = 16;

// The desktop reader and its dock follow the same edge as the panel. Hold
// the full article at its old layout and fit only the blocks in view, as in chat.
function resizeNotes(stage: HTMLElement) {
  let frame = 0;
  let width: number;
  let column: ReturnType<typeof holdAgentColumn> | undefined;
  const show = (next: number | null) => {
    if (next === null) stage.style.removeProperty('--notes-user-w');
    else stage.style.setProperty('--notes-user-w', `${next}px`);
  };
  return {
    move(next: number) {
      width = next;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        column ??= holdAgentColumn(stage);
        show(width);
        column.follow();
      });
    },
    finish(save?: number) {
      cancelAnimationFrame(frame);
      if (save !== undefined) {
        column ??= holdAgentColumn(stage);
        saveNotesWidth(save);
      }
      // A shortcut can close the panel before pointerup. Remove the preview
      // even when preferences changed elsewhere or storage was unavailable.
      if (column) {
        show(readNotesWidth());
        column.release();
      }
    },
  };
}

/** Click or Enter cycles through the default, widest and narrowest widths. */
function NotesResizer({ panel, controls, preview, onPreview, onKeyDown }: {
  panel: HTMLElement | null;
  controls: string;
  /** The panel's own keys (Escape closes it in the Mac app): the edge sits beside the panel, not in it. */
  onKeyDown: (event: KeyboardEvent) => void;
  /** The width the panel is drawn at while its edge is dragged, which the panel's owner applies. */
  preview: number | null;
  onPreview: (width: number | null) => void;
}) {
  const stored = useSyncExternalStore(subscribeNotesWidth, readNotesWidth);
  const measure = useCallback(() => (panel ? Math.round(panel.getBoundingClientRect().width) : 0), [panel]);
  const watch = useCallback((changed: () => void) => {
    if (!panel) return () => {};
    const observer = new ResizeObserver(changed);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [panel]);
  const width = useSyncExternalStore(watch, measure);
  const drag = useRef<{
    x: number; from: number; to: number; pointer: number; moved: boolean;
    resize: ReturnType<typeof resizeNotes> | null;
  } | null>(null);
  const stepTimer = useRef(0);
  useLayoutEffect(() => () => {
    window.clearTimeout(stepTimer.current);
    drag.current?.resize?.finish();
    drag.current = null;
  }, []);
  const restore = useRef<ReturnType<typeof keepReaderLine>>(undefined);
  const commit = (value: number | null) => {
    if (stored === value) return;
    const stage = isDesktop() && panel?.closest<HTMLElement>('.pdf-stage');
    restore.current = stage ? keepReaderLine(stage) : undefined;
    saveNotesWidth(value);
  };
  useLayoutEffect(() => {
    restore.current?.();
    restore.current = undefined;
  }, [stored]);
  const widest = usePanelWidthLimit(panel, 'notes');
  const within = (value: number) => Math.round(Math.min(widest, Math.max(NOTES_WIDTH_MIN, value)));
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current || event.button !== 0 || !panel || (isDesktop() && !event.isPrimary)) return;
    event.preventDefault();
    window.clearTimeout(stepTimer.current);
    stepTimer.current = 0;
    if (isDesktop()) event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const from = measure();
    const stage = isDesktop() && panel.closest<HTMLElement>('.pdf-stage');
    const resize = stage ? resizeNotes(stage) : null;
    drag.current = { pointer: event.pointerId, x: event.clientX, from, to: from, moved: false, resize };
    if (resize) event.currentTarget.setAttribute('data-dragging', '');
    else onPreview(from);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (state?.pointer !== event.pointerId) return;
    state.to = within(state.from + state.x - event.clientX);
    if (state.resize) {
      state.moved ||= Math.abs(event.clientX - state.x) > 3;
      if (state.moved) state.resize.move(state.to);
    } else onPreview(state.to);
  };
  const next = () => nextNotesWidth(stored, widest, stored === null && isDesktop() ? measure() : undefined);
  // The stage takes the width in the same update that ends the preview.
  const end = (event: ReactPointerEvent<HTMLDivElement>, keep: boolean) => {
    const state = drag.current;
    if (!state || state.pointer !== event.pointerId) return;
    if (keep && state.resize) move(event);
    drag.current = null;
    if (state.resize) {
      event.currentTarget.removeAttribute('data-dragging');
      state.resize.finish(keep && state.moved && state.to !== state.from ? state.to : undefined);
      // Do not move the edge out from under a second press to reset it.
      if (keep && !state.moved) stepTimer.current = window.setTimeout(() => commit(next()), doubleClickInterval());
    } else {
      if (keep) commit(state.to === state.from ? next() : state.to);
      onPreview(null);
    }
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown(event);
    if (event.defaultPrevented) return;
    const step = event.shiftKey ? 3 * RESIZE_STEP : RESIZE_STEP;
    // A held arrow can repeat before ResizeObserver reports the preceding step.
    const base = isDesktop() ? measure() : width;
    const to = event.key === 'ArrowLeft' ? within(base + step)
      : event.key === 'ArrowRight' ? within(base - step)
        : event.key === 'Home' ? NOTES_WIDTH_MIN
          : event.key === 'End' ? widest
            : event.key === 'Enter' ? next() : undefined;
    if (to === undefined) return;
    event.preventDefault();
    window.clearTimeout(stepTimer.current);
    stepTimer.current = 0;
    if (isDesktop() && to === base) return;
    if (!drag.current?.resize) commit(to);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Notes width"
      aria-controls={controls}
      aria-valuenow={width}
      // In a narrow window the layout's own width is under the narrowest a drag gives.
      aria-valuemin={Math.min(NOTES_WIDTH_MIN, width)}
      aria-valuemax={Math.max(widest, width)}
      tabIndex={0}
      className="vn-resizer"
      data-dragging={preview === null ? undefined : ''}
      style={preview === null ? undefined : { right: `calc(var(--notes-edge, 0px) + ${preview}px - var(--vn-resizer-w))` }}
      title={isDesktop() ? 'Drag or click to resize. Double-click to reset.' : 'Drag to resize the notes, or press to switch between the default, wide and narrow.'}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={event => end(event, true)}
      onPointerCancel={event => end(event, false)}
      onLostPointerCapture={event => end(event, false)}
      onDoubleClick={isDesktop() ? event => {
        if (event.detail && !stepTimer.current) return;
        window.clearTimeout(stepTimer.current);
        commit(null);
      } : undefined}
      onKeyDown={key}
    />
  );
}
