import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type AnimationEvent, type Ref } from 'react';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { MapPin } from '@phosphor-icons/react/dist/csr/MapPin';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import { Working } from '../ui/working.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import Petri from '../onboarding/petri.tsx';
import { unplacedStatus, type PlacementDialogCopy, type PlacementSummary, type UnplacedAnnotation } from './reader-placement.ts';

/** What the pane can ask of the indicator: focus its button, if it shows one (false when it does not). */
export type PlacementIndicatorHandle = { focus: () => boolean };

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** The control after `group` in the bar, or the one before it when it is last. */
function neighbour(group: HTMLElement): HTMLElement | null {
  const bar = group.closest('header') ?? group.parentElement;
  const controls = [...(bar?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter(control => !group.contains(control));
  return controls.find(control => group.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING) ?? controls.at(-1) ?? null;
}

/**
 * How long a wait has to last to count. Its end is drawn only after that, so words that were barely
 * there go at once, as they always did; and its next words are held back that long, so a step that
 * is over sooner never shows.
 */
const LASTING_MS = 320;

/** No wait has just ended: nothing leaves and nothing arrives. */
const WAIT_OVER: { left: string | null; arrived: boolean } = { left: null, arrived: false };

/** Keeps `slot` on `node`, and says whether the node it held is being detached while focused. */
function detachedFocused(slot: { current: HTMLButtonElement | null }, node: HTMLButtonElement | null) {
  const focused = !node && slot.current !== null && slot.current === slot.current.ownerDocument.activeElement;
  slot.current = node;
  return focused;
}

/**
 * The bar's word on the reader's highlights in this source: checking, not loaded, all placed, or
 * how many wait for a place. Only a state that asks something of the reader is a button, and
 * highlights that could not be loaded offer Try again beside it.
 *
 * The words sit in one live region that stays mounted, so each change is announced once and a
 * re-render that keeps them says nothing (WCAG 4.1.3). A control that goes while focused hands
 * focus to the state's button, or else to the next control in the bar (WCAG 2.4.3). Try again
 * stays while it runs (`trying`), so focus stays on it until the highlights settle or fail again.
 *
 * The end of a wait that lasted `LASTING_MS` is drawn (latex-editor.css). With nothing to say
 * after it, the wait's words stay as a copy outside the live region while they leave, so the bar
 * closes up once they are gone; a state that follows the wait arrives in their place. Neither
 * plays after a shorter wait, while the editor is out of sight (`still`), nor at the end of a Try
 * again, whose button goes at once. Once a wait shows, its words give way to the next ones
 * ("Loading highlights…") only when that step has lasted `LASTING_MS` too, so one that is over
 * sooner is neither flashed nor announced, and the words that leave are the ones the reader was
 * reading.
 */
export function PlacementIndicator({ summary, trying = false, still = false, onOpen, onRetry, handle }: {
  summary: PlacementSummary | null;
  trying?: boolean;
  /** The editor is not on screen: states change without their motion. */
  still?: boolean;
  onOpen: (byPointer: boolean) => void;
  onRetry: () => void;
  handle?: Ref<PlacementIndicatorHandle>;
}) {
  const group = useRef<HTMLSpanElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const again = useRef<HTMLButtonElement | null>(null);
  const status = useId();
  // Set when a control is detached while it holds focus; React detaches a ref before it removes the node.
  const lost = useRef(false);
  const buttonRef = useCallback((node: HTMLButtonElement | null) => { lost.current ||= detachedFocused(button, node); }, []);
  const againRef = useCallback((node: HTMLButtonElement | null) => { lost.current ||= detachedFocused(again, node); }, []);
  useLayoutEffect(() => {
    if (!lost.current) return;
    lost.current = false;
    const active = group.current?.ownerDocument.activeElement;
    // A control re-attached in place, or focus already moved on, needs nothing.
    if (!group.current || (active && active !== active.ownerDocument.body && active.isConnected)) return;
    (button.current ?? neighbour(group.current))?.focus();
  });
  useImperativeHandle(handle, () => ({
    focus: () => {
      if (!button.current) return false;
      button.current.focus();
      return true;
    },
  }), []);

  // What the last render showed, to tell the end of a wait: `left` is the wait's words while they
  // leave, `arrived` marks the state that took their place until its arrival has played.
  const [shown, setShown] = useState({ state: summary?.state, text: summary?.text, trying });
  const [wait, setWait] = useState(WAIT_OVER);
  // The wait's words still on screen while its next ones are held back.
  const [kept, setKept] = useState<string | null>(null);
  // The wait on screen has lasted long enough to have been read.
  const [lasting, setLasting] = useState(false);
  const waiting = summary?.state === 'checking';
  if (shown.state !== summary?.state || shown.text !== summary?.text || shown.trying !== trying) {
    setShown({ state: summary?.state, text: summary?.text, trying });
    const said = kept ?? shown.text ?? null;
    const waited = shown.state === 'checking' && lasting && !shown.trying && !still;
    // Counted afresh for each wait: a timer that fired as the last one ended does not vouch for this one.
    if (!waiting || shown.state !== 'checking') setLasting(false);
    setWait({ left: waited && !summary ? said : null, arrived: waited && summary !== null && summary.state !== 'checking' });
    setKept(shown.state === 'checking' && summary?.state === 'checking' && !still ? said : null);
  } else if (still && (wait !== WAIT_OVER || kept !== null || lasting)) {
    setWait(WAIT_OVER);
    setKept(null);
    setLasting(false);
  }
  // Counted from the words that wait to show: a third step inside the hold starts it again.
  const next = summary?.text;
  useEffect(() => {
    if (kept === null) return undefined;
    const timer = setTimeout(() => setKept(null), LASTING_MS);
    return () => clearTimeout(timer);
  }, [kept, next]);
  // Only time in sight counts: a wait the reader did not watch has no end to draw.
  useEffect(() => {
    if (!waiting || still) return undefined;
    const timer = setTimeout(() => setLasting(true), LASTING_MS);
    return () => clearTimeout(timer);
  }, [waiting, still]);
  const played = (event: AnimationEvent<HTMLElement>) => { if (event.target === event.currentTarget) setWait(WAIT_OVER); };

  const asks = summary?.state === 'pending' || summary?.state === 'failed';
  return (
    <span className="le-placement-group" ref={group}>
      <span className="le-placement-status" role="status" id={status}>
        {summary && (asks ? (
          <Button variant="ghost" size="sm" className="le-placement" data-state={summary.state} data-arrived={wait.arrived || undefined} onAnimationEnd={played} aria-haspopup="dialog" ref={buttonRef} onClick={event => onOpen(event.detail > 0)}>
            <Highlighter size={14} aria-hidden="true" />
            {summary.text}
          </Button>
        ) : (
          <span className="le-placement" data-state={summary.state} data-arrived={wait.arrived || undefined} onAnimationEnd={played}><Highlighter size={14} aria-hidden="true" /><Working>{summary.state === 'checking' ? kept ?? summary.text : summary.text}</Working></span>
        ))}
      </span>
      {wait.left && (
        <span className="le-placement" data-state="checking" data-leaving="" aria-hidden="true" onAnimationEnd={played}>
          <Highlighter size={14} aria-hidden="true" /><Working>{wait.left}</Working>
        </span>
      )}
      {((summary?.state === 'failed' && summary.retry) || trying) && (
        <TryAgain trying={trying} ref={againRef} describedBy={status} onClick={onRetry} />
      )}
    </span>
  );
}

/** Try again, which keeps its place and focus while it runs, as Trying…. */
function TryAgain({ trying, ref, describedBy, onClick }: { trying: boolean; ref?: Ref<HTMLButtonElement>; describedBy?: string; onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" ref={ref} aria-describedby={describedBy} disabled={trying} focusableWhenDisabled aria-busy={trying || undefined} onClick={onClick}>
      {trying ? <Working>Trying…</Working> : 'Try again'}
    </Button>
  );
}

/**
 * What the reader's highlights ask in this source, under a title and description that say which
 * (`copy`). With nothing to list it is a status screen, as the app draws one: Petri, the title, what
 * happened and the way on. Highlights that could not be loaded give the Mac app's reason there, and
 * Try again. With highlights the Mac app could not place on its own, or its error
 * about them, the title heads a band with the error and a ruled list, each highlight named by its
 * colour, its words, its note and why it waits. Choosing one closes the list so the source can be
 * selected. It comes and goes at once when the keyboard opened it, as the version history does.
 */
export function PlacementDialog({ open, instant, onOpenChange, copy, unplaced, failure, retry, trying = false, problem, finalFocus, onTryAgain, onRetry, onChoose }: {
  open: boolean;
  instant: boolean;
  onOpenChange: (open: boolean, byPointer: boolean) => void;
  copy: PlacementDialogCopy;
  unplaced: UnplacedAnnotation[];
  /** Why the highlights could not be read, or null. */
  failure: string | null;
  /** Whether to offer Try again: the highlights could not be loaded. */
  retry: boolean;
  /** A Try again under way: its button stays, as Trying…. */
  trying?: boolean;
  /** The Mac app's word on why it placed nothing, shown as it comes, and what it is about. */
  problem: { message: string; kind: 'source' | 'timeLimit' | 'liveCollaboration' } | null;
  /** Where focus goes when the dialog closes; true returns it where it was. */
  finalFocus: () => HTMLElement | boolean;
  /** Try again: asks for the highlights that could not be loaded. */
  onTryAgain: () => void;
  /** Check again: reads the Mac app's word on them again. */
  onRetry: () => void;
  onChoose: (annotation: UnplacedAnnotation) => void;
}) {
  const asks = retry || trying;
  const heading = useRef<HTMLHeadingElement>(null);
  // Every highlight has its place: not said while a try is still running on the last answer.
  const done = copy.empty !== undefined && !trying;
  const listed = unplaced.length > 0 || problem !== null;
  return (
    <Dialog open={open} onOpenChange={(next, details) => {
      const { event } = details;
      onOpenChange(next, 'detail' in event && typeof event.detail === 'number' && event.detail > 0);
    }}>
      <DialogContent className="le-placement-dialog" overlayClassName="le-placement-scrim" data-instant={instant || undefined} finalFocus={finalFocus} desktopInitialFocus={heading}>
        {listed ? (
          <>
            <div className="le-placement-head">
              <DialogTitle ref={heading} tabIndex={-1}>{copy.title}</DialogTitle>
              <DialogDescription>{copy.description}</DialogDescription>
            </div>
            {(failure || asks) && (
              <div className="le-banner">
                {failure && <p className="le-error" role="alert">{failure}</p>}
                {asks && <TryAgain trying={trying} onClick={onTryAgain} />}
              </div>
            )}
            {/* Running out of time damaged nothing, so its band is not the conflict's amber: the Mac
                app's words, and Check again, the way out when the list is empty. */}
            {problem && (
              <div className={problem.kind === 'timeLimit' ? 'le-banner' : 'le-banner le-banner--conflict'} role={problem.kind === 'timeLimit' ? undefined : 'alert'}>
                <p>{problem.message}</p>
                <Button variant="outline" size="sm" onClick={onRetry}>Check again</Button>
              </div>
            )}
            {unplaced.length > 0 && (
              <ul className="le-placement-list">
                {unplaced.map(annotation => (
                  <li key={annotation.id} className="le-placement-row" data-color={annotation.color}>
                    <span className="le-placement-swatch" aria-hidden="true" />
                    <span className="le-placement-copy">
                      <span className="le-placement-quote">{annotation.quote}</span>
                      {annotation.note && <span className="le-placement-note"><ScientificText source="note">{annotation.note}</ScientificText></span>}
                      <span className="le-mono">
                        {unplacedStatus(annotation)}
                        {annotation.reason && `. ${annotation.reason}`}
                      </span>
                      {annotation.path && <span className="le-placement-path">{annotation.path}</span>}
                    </span>
                    <Button variant="outline" size="sm" aria-label={`Choose a place for “${annotation.quote}”`} onClick={() => onChoose(annotation)}>
                      <MapPin size={15} aria-hidden="true" />
                      Choose a place
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <div className="le-placement-state">
            <div className="le-placement-art" aria-hidden="true">
              <Petri pose={failure || retry ? 'upset' : done ? 'star' : 'download'} />
            </div>
            <DialogTitle ref={heading} tabIndex={-1}>{copy.title}</DialogTitle>
            {/* The sentence is the dialog's description and says each change while it is open: a
                reason as an alert, mounted when it comes, anything else as a status. */}
            <DialogDescription key={failure ? 'reason' : 'state'} className={failure ? 'le-placement-reason' : undefined} role={failure ? 'alert' : 'status'}>
              {failure ?? (done ? copy.empty : copy.description)}
            </DialogDescription>
            {/* One button through Try again, Trying… and Done, so focus stays on it when a try settles. */}
            {(asks || done) && (
              <div className="le-placement-actions">
                <Button
                  variant={asks ? 'default' : 'outline'}
                  disabled={trying}
                  focusableWhenDisabled
                  aria-busy={trying || undefined}
                  onClick={asks ? onTryAgain : event => onOpenChange(false, event.detail > 0)}
                >
                  {trying ? <Working>Trying…</Working> : asks ? 'Try again' : 'Done'}
                </Button>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Over the source while a highlight is being placed: which highlight, what to do, and Place here.
 * A refusal is said here and keeps the selection and the edits, so the reader can try again.
 * Place here comes first, as the primary action does in the column's other banners; Escape in the
 * source cancels. Both buttons keep focus while a placement runs.
 */
export function PlacementBanner({ annotation, busy, error, onPlace, onCancel }: {
  annotation: UnplacedAnnotation;
  busy: boolean;
  error: string | null;
  onPlace: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="le-banner le-banner--placing" role="region" aria-label="Placing a highlight" data-color={annotation.color}>
      <p>
        Select where <q className="le-placement-quote">{annotation.quote}</q> belongs in the source, then choose Place here.
      </p>
      <div className="le-banner-actions">
        <Button size="sm" onClick={onPlace} disabled={busy} focusableWhenDisabled aria-busy={busy || undefined}>{busy ? <Working>Placing…</Working> : 'Place here'}</Button>
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={busy} focusableWhenDisabled>Cancel</Button>
      </div>
      {error && <p className="le-banner-hint le-error" role="alert">{error}</p>}
    </div>
  );
}
