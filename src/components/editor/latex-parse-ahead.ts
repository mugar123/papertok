import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';

/**
 * Up to this many characters (about 2 MB of LaTeX), the whole document is parsed ahead. Measured
 * in Node, the parser reads about 10,000 characters a millisecond, so this is a few hundred
 * milliseconds of idle time.
 */
const PARSE_AHEAD_LIMIT = 2_000_000;
/** In a longer document, idle parsing stops this many characters past the visible text. */
const PARSE_AHEAD_WINDOW = 200_000;
/** Milliseconds of parsing per idle slice: a keystroke that arrives during one waits a few milliseconds at most. */
const IDLE_SLICE_MS = 5;
/** Milliseconds of parsing per frame while visible text has no syntax tree. */
const FRAME_SLICE_MS = 8;
/** An idle callback runs within this many milliseconds even if the page never goes idle. */
const IDLE_TIMEOUT_MS = 1_000;
/** Without `requestIdleCallback` (some WebKit versions), slices are spaced this far apart. */
const FALLBACK_DELAY_MS = 40;

/** Run `slice` with a time budget when the page is idle; returns a canceller. */
function requestIdleSlice(slice: (budget: number) => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback((deadline) => {
      slice(deadline.didTimeout ? IDLE_SLICE_MS : Math.max(1, Math.min(IDLE_SLICE_MS, deadline.timeRemaining())));
    }, { timeout: IDLE_TIMEOUT_MS });
    return () => { cancelIdleCallback(handle); };
  }
  const handle = setTimeout(() => { slice(IDLE_SLICE_MS); }, FALLBACK_DELAY_MS);
  return () => { clearTimeout(handle); };
}

/**
 * CodeMirror's stream parser stops at the end of the visible text and leaves the rest to a
 * worker that waits 100-500 ms after each scroll, so text scrolled into quickly is drawn
 * uncoloured and coloured a moment later. This plugin parses the rest of the document in
 * short idle slices, and when visible text still has no tree it parses down to it on the next
 * frame (except after a long jump in a document over the cap; see `visibleTextNeedsFrame`).
 * Parsing from the start also keeps math and verbatim state across long jumps, which the
 * stream parser drops when it skips ahead.
 */
export const latexParseAhead = ViewPlugin.fromClass(class {
  private readonly view: EditorView;
  private cancelIdle: (() => void) | null = null;
  private frame: number | null = null;

  constructor(view: EditorView) {
    this.view = view;
    this.scheduleIdle();
    this.checkViewport();
  }

  update(update: ViewUpdate) {
    // Activity postpones idle work, so a slice does not land in the middle of a scroll or typing burst.
    if (update.docChanged || update.viewportChanged) {
      this.cancelIdle?.();
      this.cancelIdle = null;
      this.scheduleIdle();
    }
    this.checkViewport();
  }

  destroy() {
    this.cancelIdle?.();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
  }

  /**
   * Parsing carries over from slice to slice; the editor gets the new tree once a slice reaches
   * the target. A slice always runs after activity: an edit or a jump the parser skipped can
   * leave the tree long enough but incomplete, and only `ensureSyntaxTree` checks for that.
   */
  private scheduleIdle() {
    if (this.cancelIdle) return;
    this.cancelIdle = requestIdleSlice((budget) => {
      this.cancelIdle = null;
      const { state: { doc }, viewport } = this.view;
      const target = doc.length <= PARSE_AHEAD_LIMIT ? doc.length : Math.min(doc.length, viewport.to + PARSE_AHEAD_WINDOW);
      if (!this.publish(target, budget)) this.scheduleIdle();
    });
  }

  private checkViewport() {
    if (this.frame !== null || !this.visibleTextNeedsFrame()) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (this.visibleTextNeedsFrame()) this.publish(this.view.viewport.to, FRAME_SLICE_MS);
      this.checkViewport();
    });
  }

  /**
   * Visible text has no tree yet, and the tree ends close enough above it to parse down to it.
   * `ensureSyntaxTree` always parses from the top, so after a long jump in a document over the
   * cap the frame leaves it to CodeMirror's own parser, which restarts at the visible text.
   */
  private visibleTextNeedsFrame(): boolean {
    const { state, viewport } = this.view;
    const parsed = syntaxTree(state).length;
    return parsed < viewport.to && (state.doc.length <= PARSE_AHEAD_LIMIT || viewport.to - parsed <= PARSE_AHEAD_WINDOW);
  }

  /** Parse up to `upto` for at most `budget` ms; once it gets there, give the editor the tree. */
  private publish(upto: number, budget: number): boolean {
    const tree = ensureSyntaxTree(this.view.state, upto, budget);
    if (tree && tree !== syntaxTree(this.view.state)) this.view.dispatch({});
    return tree !== null;
  }
});
