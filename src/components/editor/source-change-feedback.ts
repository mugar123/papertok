import { Annotation, StateEffect, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';

/** False applies a background file's snapshot without replaying feedback when it opens. */
export const incomingSource = Annotation.define<boolean>();
const clearFeedback = StateEffect.define<null>();
const revealFeedback = StateEffect.define<{ generation: number; starts: number[]; reduced: boolean }>();
/** Outer marks keep syntax tokens together without changing wrapping or cursor geometry. */
export const sourceChangeFeedback = ViewPlugin.fromClass(class {
  decorations: DecorationSet = Decoration.none;
  timer: ReturnType<typeof setTimeout> | undefined;
  fallback: ReturnType<typeof setTimeout> | undefined;
  frame: number | undefined;
  generation = 0;
  elements: HTMLElement[] = [];
  animations: Animation[] = [];
  view: EditorView;
  constructor(view: EditorView) { this.view = view; }
  update(update: ViewUpdate) {
    if (update.transactions.some(transaction => transaction.effects.some(effect => effect.is(clearFeedback)))) {
      this.decorations = Decoration.none;
      this.stop();
      return;
    }
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (!effect.is(revealFeedback) || effect.value.generation !== this.generation) continue;
        const { starts, reduced } = effect.value;
        const delays = new Map(starts.map((from, index) => [from, reduced ? '0ms' : `${(Math.min(index, 4) + 1) * 40}ms`]));
        const marks: Range<Decoration>[] = [];
        this.decorations.between(0, update.state.doc.length, (from, to, decoration) => {
          const delay = delays.get(from);
          // CodeMirror repairs attributes from its decorations on every DOM update.
          marks.push(delay === undefined ? decoration.range(from, to) : Decoration.mark({
            class: 'cm-source-updated', attributes: {
              'data-source-start': String(from),
              'data-source-reveal': reduced ? 'fade' : 'sweep',
              style: `animation-delay: ${delay}`,
            },
          }).range(from, to));
        });
        this.decorations = Decoration.set(marks);
      }
    }
    if (!update.docChanged) return;
    this.stop();
    this.decorations = Decoration.none;
    if (!update.transactions.some(transaction => transaction.annotation(incomingSource))) return;
    const positions = new Set<number>();
    update.changes.iterChangedRanges((_from, _to, from, to) => {
      const first = update.state.doc.lineAt(from);
      // The end is exclusive: an edit ending at the next line's start did not change that line.
      const last = update.state.doc.lineAt(Math.max(from, to - 1));
      for (const range of update.view.visibleRanges) {
        const start = Math.max(first.from, range.from);
        const end = Math.min(last.to, range.to);
        if (start > end) continue;
        for (let number = update.state.doc.lineAt(start).number; number <= update.state.doc.lineAt(end).number; number++) {
          positions.add(update.state.doc.line(number).from);
        }
      }
    });
    this.decorations = Decoration.set([...positions].sort((a, b) => a - b).flatMap(position => {
      const line = update.state.doc.lineAt(position);
      return update.view.visibleRanges.flatMap(range => {
        const from = Math.max(line.from, range.from);
        const to = Math.min(line.to, range.to);
        return from < to ? [Decoration.mark({ class: 'cm-source-updated', attributes: { 'data-source-start': String(from) } }).range(from, to)] : [];
      });
    }));
    if (!this.decorations.size) return;
    const generation = this.generation;
    let started = false;
    const play = () => {
      if (started || generation !== this.generation) return;
      started = true;
      const viewport = this.view.scrollDOM.getBoundingClientRect();
      // CodeMirror draws a margin outside the viewport. Only ink on screen receives a mask.
      const visible = [...this.view.dom.querySelectorAll<HTMLElement>('.cm-source-updated')].filter(element => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.bottom > viewport.top && box.top < viewport.bottom;
      });
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const starts = [...new Set(visible.map(element => Number(element.dataset.sourceStart)))];
      this.view.dispatch({ effects: revealFeedback.of({ generation, starts, reduced }) });
      this.elements = [...this.view.dom.querySelectorAll<HTMLElement>('[data-source-reveal]')];
      // Reset a reused span after a rapid revision, once all styles have been written.
      for (const element of this.elements) {
        const ink = element.getAnimations?.().filter(animation => 'animationName' in animation && (animation.animationName === 'rdWriteIn' || animation.animationName === 'fadeIn')) ?? [];
        ink.forEach(animation => { animation.currentTime = 0; animation.play(); });
        this.animations.push(...ink);
      }
      // Cleanup does not depend on animationend, including stalled WebKit animations.
      this.timer = setTimeout(() => this.view.dispatch({ effects: clearFeedback.of(null) }), 600);
    };
    this.frame = requestAnimationFrame(play);
    this.fallback = setTimeout(play, 250);
  }
  stop() {
    this.generation++;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    clearTimeout(this.fallback);
    clearTimeout(this.timer);
    this.frame = this.fallback = undefined;
    this.timer = undefined;
    this.animations.forEach(animation => animation.cancel());
    this.animations = [];
    this.elements.forEach(element => {
      delete element.dataset.sourceReveal;
      element.style.removeProperty('animation-delay');
    });
    this.elements = [];
  }
  destroy() { this.stop(); }
}, { provide: plugin => EditorView.outerDecorations.of(view => view.plugin(plugin)?.decorations ?? Decoration.none) });
