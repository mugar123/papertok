import { Component, createRef, useId, useLayoutEffect, useRef, type ComponentProps, type FocusEventHandler, type MouseEventHandler, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import { blockInlines, type FullText, type Inline } from '../../utils/full-text.ts';
import { keepReaderLine } from '../agent/agent-column.ts';
import { suspendTabStops } from './reader-tab-stops.ts';
import FullTextArticle from './full-text-article.tsx';
import { captureReaderDocument, captureReaderPlace, replaceReaderDocument, type ReaderDocumentSnapshot, type ReaderDocumentTransition } from './reader-document-motion.ts';

type Props = ComponentProps<typeof FullTextArticle> & {
  scroller: HTMLElement | null; transition: ReaderDocumentTransition; readerActive: boolean; nativeLayout?: boolean;
  /**
   * Asked once, as the reader mounts: whether its first document may be mounted over several frames.
   * Restoring a scroll offset or a link in the body needs the whole text laid out.
   */
  fillsInFrames?: () => boolean;
  /**
   * Each document shown once all of it is mounted, at once or after its last frame; null as a
   * reader mounts a document in parts, so a viewer that remounts its reader does not keep the old fact.
   */
  onFilled?: (doc: FullText | null) => void;
};

/** The body blocks a first commit mounts under the head and abstract: a tall window's worth. */
const FIRST_BLOCKS = 12;
/** The windows of text kept mounted below the one read while the rest arrives in parts (`watchIntent`). */
const AHEAD = 3;
/** How long after its last scroll event a text still counts as being scrolled, in ms. */
const SCROLL_REST = 150;
const items = (doc: FullText) => doc.body.length + doc.notes.length + doc.references.length;

const largeDocuments = new WeakMap<FullText, boolean>();

function largeMathDocument(doc: FullText) {
  const cached = largeDocuments.get(doc);
  if (cached !== undefined) return cached;
  const count = (content: Inline[]): number => content.reduce((sum, item) =>
    sum + (item.t === 'math' ? 1 : 'children' in item ? count(item.children) : 0), 0);
  let formulas = 0;
  for (const block of doc.body) {
    formulas += block.t === 'equation' ? 1 : blockInlines(block).reduce((sum, text) => sum + count(text), 0);
    if (formulas >= 128) break;
  }
  largeDocuments.set(doc, formulas >= 128);
  return formulas >= 128;
}

function leaveParkedArticle(element: HTMLElement) {
  const active = element.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || !element.contains(active)) return;
  const scroller = element.closest<HTMLElement>('.ft-scroll');
  if (scroller?.getAttribute('aria-hidden') === 'true') active.blur();
  else scroller?.focus({ preventScroll: true });
}

function ArticleSlot({ staged, covered, parked, preparing, filling, large, onFocus, onClick, children }: { staged: boolean; covered: boolean; parked: boolean; preparing: boolean; filling: boolean; large: boolean; onFocus: FocusEventHandler<HTMLDivElement>; onClick?: MouseEventHandler<HTMLDivElement>; children: ReactNode }) {
  const gate = useRef<HTMLDivElement>(null);
  const id = useId();
  const owns = large && 'ariaOwnsElements' in Element.prototype;
  const unavailable = staged || covered;
  useLayoutEffect(() => {
    const element = gate.current;
    if (!element || !unavailable) return undefined;
    // Under the paper's PDF the viewer hands focus on to a control in sight (pdf-viewer.tsx); a
    // blur here would drop it to the page first, where that hand-off no longer finds it.
    if (!element.closest('.ft-scroll[data-under-pdf]')) leaveParkedArticle(element);
    // A drag of the agent column only needs to resize the version being read.
    const width = element.getBoundingClientRect().width;
    if (width > 0) element.style.inlineSize = `${width}px`;
    return () => { element.style.removeProperty('inline-size'); };
  }, [unavailable]);
  // The viewer already makes a covered scroller inert. Rewriting every
  // link's tab index here forces another style pass over a long article.
  useLayoutEffect(() => {
    const element = gate.current;
    if (!element || parked || !unavailable || (covered && element.closest('.ft-scroll[inert]'))) return undefined;
    return suspendTabStops(element);
  }, [unavailable, covered, parked]);
  // Changing aria-hidden on a whole article makes WebKit revisit every MathML descendant.
  // A permanently hidden group owns the parked copy until it returns to its normal reading order.
  // `data-reader-filling` marks the text read while its later parts are still being mounted
  // (passage-bands.ts waits for the last one).
  return <>
    {owns && <div role="group" aria-hidden="true" aria-owns={unavailable ? id : undefined} />}
    <div ref={gate} id={owns ? id : undefined} onClickCapture={onClick} onFocusCapture={unavailable ? event => leaveParkedArticle(event.currentTarget) : onFocus}
      className={large ? 'ft-version-layout' : undefined} aria-hidden={(!owns && unavailable) || undefined} data-reader-covered={covered ? '' : undefined}
      data-reader-preparing={preparing ? '' : undefined} data-reader-current={staged ? undefined : ''} data-reader-staged={staged ? '' : undefined}
      data-reader-filling={filling ? '' : undefined}>{children}</div>
  </>;
}

type Snapshot = ReaderDocumentSnapshot & { focused?: Element };
type HeldPlace = { doc: FullText; snapshot: () => ReaderDocumentSnapshot; restoreLine?: () => void };
type Slot = { doc: FullText; key: number };
/**
 * `limited` is the one document mounted in parts, its first `count` items (body blocks, then notes,
 * then references): a version being prepared out of sight, or the document read filling in.
 */
type State = { shown: FullText; slots: Slot[]; limited: FullText | null; count: number };
const original = (doc: FullText) => doc.source !== 'editor';
// A page opened over the reader keeps its paper laid out beneath it, even as the sidebar changes.
const reading = (props: Props) => props.readerActive && !props.held;

function fillsFirstDocument({ doc, nativeLayout, fillsInFrames, scroller }: Props) {
  // Hidden, the window gets no frames; scrolled, the text replaces one being read.
  return Boolean(nativeLayout && fillsInFrames?.()) && !document.hidden && !(scroller && scroller.scrollTop > 0) && items(doc) > FIRST_BLOCKS;
}

/** React's snapshot runs before text mutation, while the old reading position is measurable. */
export default class ReaderDocument extends Component<Props, State> {
  static contextType = ReaderActiveContext;
  declare context: boolean;

  // The text tab stays visible through the closing slide. Stop filling it once the viewer leaves.
  private canFill() {
    return this.context && this.props.readerActive;
  }

  state: State = fillsFirstDocument(this.props)
    ? { shown: this.props.doc, slots: [{ doc: this.props.doc, key: 0 }], limited: this.props.doc, count: FIRST_BLOCKS }
    : { shown: this.props.doc, slots: [{ doc: this.props.doc, key: 0 }], limited: null, count: 0 };
  private reserve = createRef<HTMLDivElement>();
  private sequence = 0;
  /** The document being mounted in frames: a staged version, which settles a promise, or the one shown. */
  private preparation: { doc: FullText; staged: boolean; current: () => boolean; done: () => void; failed: (error: Error) => void } | null = null;
  private frame = 0;
  private batch = 8;
  /** The article resumes filling when its tab or the page above it gives it back the viewport. */
  private paused = false;
  /** The scroller watched while the text read fills (`watchIntent`). */
  private intent: HTMLElement | null = null;
  /** When the text read was last scrolled while it fills. */
  private scrolledAt = -Infinity;
  private reported: FullText | null | undefined;

  static getDerivedStateFromProps({ doc }: Props, state: State): Partial<State> | null {
    if (doc === state.shown) return null;
    const ready = state.slots.find(slot => slot.doc === doc);
    const previous = state.slots.find(slot => slot.doc === state.shown)!;
    const opposite = state.slots.find(slot => original(slot.doc) !== original(doc) && slot.key !== (ready ?? previous).key);
    const slots = state.slots.flatMap(slot => {
      if (slot === opposite || slot === ready) return [slot];
      return !ready && slot === previous ? [{ ...slot, doc }] : [];
    });
    return { shown: doc, slots, limited: null };
  }

  private filling() {
    return this.state.limited === this.props.doc && this.state.count < items(this.props.doc);
  }

  /** Mounts the rest of the document being filled in now, as one commit, for what needs all of it. */
  complete() {
    if (!this.filling()) return;
    this.finishPreparation(true);
    flushSync(() => this.setState(state => ({ count: state.limited ? items(state.limited) : state.count })));
  }

  prepare(doc: FullText, current: () => boolean): Promise<void> | undefined {
    if (this.preparation?.staged) this.finishPreparation(false);
    if (document.hidden || !this.props.nativeLayout || (!largeMathDocument(doc) && !largeMathDocument(this.props.doc)) || doc === this.props.doc || !this.props.scroller
      || this.state.slots.some(slot => slot.doc === doc && doc !== this.state.limited)) return undefined;
    // The document being read is mounted whole before another version is prepared beside it.
    if (this.preparation) this.finishPreparation(false);
    const slot = { doc, key: ++this.sequence };
    return new Promise<void>((done, failed) => {
      this.preparation = { doc, staged: true, current, done, failed };
      this.batch = 8;
      this.setState(state => ({
        slots: [...state.slots.filter(item => item.doc === state.shown || original(item.doc) !== original(doc)), slot],
        limited: doc, count: 0,
      }), this.advancePreparation);
    });
  }

  private finishPreparation(ready: boolean, error?: Error) {
    cancelAnimationFrame(this.frame);
    const request = this.preparation;
    this.preparation = null;
    this.paused = false;
    this.watchIntent();
    if (!request) return;
    // A fill that stops early mounts the rest at once: the document read is never left in part.
    if (!request.staged) {
      if (!ready && this.filling()) this.setState(state => ({ count: state.limited ? items(state.limited) : state.count }));
      return;
    }
    if (!ready) this.setState(state => ({
      slots: state.slots.filter(slot => slot.doc !== request.doc || slot.doc === state.shown), limited: null,
    }));
    if (error) request.failed(error);
    else request.done();
  }

  private advancePreparation = () => {
    this.frame = requestAnimationFrame(() => {
      const request = this.preparation;
      if (!request) return;
      if (!request.current() || !this.props.scroller) { this.finishPreparation(false); return; }
      // A profile or another tab owns the next frame. A staged revision still has a caller waiting for it.
      if (!request.staged && !this.canFill()) { this.paused = true; return; }
      const total = items(request.doc);
      const count = Math.min(total, this.state.count + this.batch);
      const start = performance.now();
      flushSync(() => this.setState({ count }));
      const gate = this.props.scroller?.querySelector<HTMLElement>(request.staged ? ':scope > [data-reader-preparing] > .ft-article' : ':scope > [data-reader-current] > .ft-article');
      if (!gate) { this.finishPreparation(false, new Error('The Reader could not prepare the paper layout. Reopen this version to try again.')); return; }
      // Include React's commit and WebKit's native layout when sizing the next batch. Appended below
      // the text on screen, a batch leaves the scroll position where it was. Each batch renders only
      // its own blocks (full-text-article.tsx), so its cost does not grow with what is mounted.
      void gate.offsetHeight;
      if (count === total) { this.finishPreparation(true); return; }
      // Leave room for painting and input even when the reader is still.
      const scrolling = !request.staged && start - this.scrolledAt < SCROLL_REST;
      const budget = scrolling ? 4 : 10;
      this.batch = Math.max(scrolling ? 1 : 4, Math.min(64, this.batch * 2, Math.floor(this.batch * budget / Math.max(1, performance.now() - start))));
      this.advancePreparation();
    });
  };

  /**
   * While the text read is still being mounted, its scrolling is watched. The parts go on arriving
   * in their frames, far faster than a reader scrolls, for as long as `AHEAD` windows of text are
   * mounted below the one read; with less, the rest is mounted at once, so a scroll never reaches
   * the end of what is mounted. Mounting the rest at the reader's first move instead, as this did,
   * held a long paper still for most of a second with part of its window not painted yet.
   *
   * Only `scroll` is listened to. In WebKit an element's wheel listeners are part of its style, which
   * its descendants inherit: adding or removing one on the scroller restyled the whole text under it,
   * 0.45 s on a paper of 31,000 nodes, as its last part arrived.
   */
  private watchIntent() {
    const target = this.preparation && !this.preparation.staged && this.canFill() ? this.props.scroller : null;
    if (target === this.intent) return;
    this.intent?.removeEventListener('scroll', this.scrolled);
    this.intent = target;
    target?.addEventListener('scroll', this.scrolled, { passive: true });
  }

  private scrolled = () => {
    this.scrolledAt = performance.now();
    const scroller = this.intent;
    // Each part is laid out as it is mounted (advancePreparation), so this measures nothing anew.
    if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > AHEAD * scroller.clientHeight) return;
    this.complete();
  };

  private stop: (() => void) | null = null;
  /** The text as it was left: its place measured then, its passages read if another document replaces it. */
  private held: HeldPlace | null = null;

  private lastFocused: Element | null = null;
  // React reports focus from a citation's portalled drawer through its owning article.
  private rememberFocus: FocusEventHandler<HTMLDivElement> = event => { this.lastFocused = event.target; };

  getSnapshotBeforeUpdate(previous: Props): Snapshot | HeldPlace | null {
    // The text left is read before another document replaces it.
    if (this.held && previous.doc !== this.props.doc) this.held.snapshot();
    if (!this.props.scroller) return null;
    if (previous.readerActive && !this.props.readerActive && this.reserve.current) {
      // Preserve the listening or editing position while both versions are clipped.
      this.reserve.current.style.height = `${this.props.scroller.scrollHeight}px`;
    }
    if (!reading(previous)) {
      return reading(this.props) && this.props.transition === 'revision' && !this.held
        ? captureReaderDocument(this.props.scroller, false) : null;
    }
    if (previous.doc === this.props.doc && reading(this.props)) return null;
    // Left for the PDF, Editor or Listen, the place read is measured while it is laid out; its passages
    // are read only if another document replaces it before it is read again.
    if (previous.doc === this.props.doc) {
      const { scroller, nativeLayout } = this.props;
      const stage = nativeLayout && scroller.scrollTop > 0 && scroller.closest<HTMLElement>('.pdf-stage');
      // Opening a panel in another view can rewrap the same paper while it is hidden.
      return { doc: previous.doc, snapshot: captureReaderPlace(scroller), restoreLine: stage ? keepReaderLine(stage) : undefined };
    }
    const snapshot = captureReaderDocument(this.props.scroller);
    const active = this.props.scroller.ownerDocument.activeElement;
    return reading(this.props) && active && active === this.lastFocused
      ? { ...snapshot, focused: active } : snapshot;
  }

  componentDidUpdate(previous: Props, _state: unknown, taken: Snapshot | HeldPlace | null) {
    this.reportFilled();
    this.watchIntent();
    if (this.lastFocused && !this.lastFocused.isConnected) this.lastFocused = null;
    if (!reading(this.props)) {
      if (taken) this.held = 'snapshot' in taken ? taken : { doc: previous.doc, snapshot: () => taken };
      this.stop?.();
      return;
    }
    if (this.paused && this.preparation && this.canFill()) {
      this.paused = false;
      this.advancePreparation();
    }
    const snapshot: Snapshot | null = taken && 'snapshot' in taken ? taken.snapshot() : taken;
    // Restore the reading position only after the new version is visible.
    const before = snapshot ?? (this.held && this.held.doc !== this.props.doc ? this.held.snapshot() : null);
    const previousDoc = this.held?.doc ?? previous.doc;
    if (!before && this.held?.doc === this.props.doc) this.held.restoreLine?.();
    this.held = null;
    if (!before || !this.props.scroller) return;
    this.stop?.();
    this.stop = replaceReaderDocument(this.props.scroller, before, {
      transition: this.props.transition,
      comparison: this.props.nativeLayout && (this.props.transition === 'switch' || this.props.transition === 'instant')
        && original(previousDoc) !== original(this.props.doc),
    });
    const document = this.props.scroller.ownerDocument;
    if (snapshot?.focused && !snapshot.focused.isConnected && document.activeElement === document.body) {
      this.props.scroller.focus({ preventScroll: true });
    }
    // References belonging to the original remain under its own provenance in the article.
    if (previous.doc.source !== this.props.doc.source) window.getSelection()?.removeAllRanges();
  }

  private visibilityChanged = () => {
    // A minimized native window stops delivering animation frames. Its next paint can lay
    // out the committed document when it is uncovered.
    if (!document.hidden || !this.preparation) return;
    if (this.preparation.staged) this.finishPreparation(true);
    else this.finishPreparation(false);
  };

  /** Tells the viewer each document shown once all of it is mounted. */
  private reportFilled() {
    const whole = this.filling() ? null : this.props.doc;
    if (this.reported === whole) return;
    this.reported = whole;
    this.props.onFilled?.(whole);
  }

  componentDidMount() {
    document.addEventListener('visibilitychange', this.visibilityChanged);
    if (this.filling()) {
      const { doc } = this.props;
      this.preparation = { doc, staged: false, current: () => this.state.limited === doc && this.props.doc === doc, done: () => {}, failed: () => {} };
      this.advancePreparation();
    }
    this.watchIntent();
    this.reportFilled();
  }

  // A link to a place in the text (a section, a figure, a note) that may not be mounted yet is
  // followed once the rest of the text is: the press reaches the article's own handler after this.
  // A citation opens its reference's card, which needs nothing more.
  private followLink: MouseEventHandler<HTMLDivElement> = event => {
    if (event.target instanceof Element && event.target.closest('a[href^="#"]:not([data-cites])')) this.complete();
  };

  componentWillUnmount() {
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.stop?.();
    cancelAnimationFrame(this.frame);
    this.preparation?.done();
    this.preparation = null;
    this.watchIntent();
  }

  render() {
    const { doc, paper, showAbstract, passageHint, onViewPdf, held, parked, uncovered } = this.props;
    const large = Boolean(this.props.nativeLayout) && (this.state.slots.length > 1 || largeMathDocument(doc));
    return <>{this.state.slots.map(slot => {
      const staged = slot.doc !== doc;
      const limited = slot.doc === this.state.limited;
      return <ArticleSlot key={slot.key} onFocus={this.rememberFocus} onClick={staged ? undefined : this.followLink} staged={staged} parked={Boolean(parked)} preparing={staged && limited}
        filling={!staged && limited && this.state.count < items(slot.doc)} large={large} covered={large && !this.props.readerActive}>
        <FullTextArticle doc={slot.doc} paper={paper} showAbstract={showAbstract} passageHint={passageHint}
          renderLimit={limited ? this.state.count : undefined} staged={staged}
          onViewPdf={onViewPdf} held={held} parked={parked} uncovered={uncovered} />
      </ArticleSlot>;
    })}{this.props.nativeLayout && <div ref={this.reserve} className="ft-version-reserve" hidden={!large || this.props.readerActive} aria-hidden="true" />}</>;
  }
}
