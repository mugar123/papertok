import { keepReaderLine } from '../agent/agent-column.ts';
import { measurePdf } from './pdf-page-geometry.ts';
import { readerContent } from './reader-content.ts';
import { EASE_DRAWER, EASE_OUT, MOTION_BASE_S, MOTION_SHEET_S } from '../../utils/motion-curves.ts';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';

const slideId = 'reader-column';
const exchangeId = 'reader-exchange';
const movingScrollports = new WeakMap<HTMLElement, Animation>();

type Edge = { element: HTMLElement; position: () => number; before: number };

function paintedPanel(element: HTMLElement) {
  return { left: element.getBoundingClientRect().left, opacity: Number(getComputedStyle(element).opacity) };
}

/**
 * Measure the painted position, including an unfinished slide. Chromium lays the document
 * out at its final width once. Moving the scrollport carries the first line even when a
 * newly open panel has already taken its share of the viewport.
 */
export function prepareReaderSlide(stage: HTMLElement, panel: 'agent' | 'notes' | 'sidebar', passage?: Range | null) {
  const drawer = panel === 'sidebar' ? document.querySelector<HTMLElement>('.ds-sidebar')
    : stage.querySelector<HTMLElement>(panel === 'notes' ? '.vn-side' : '.ag-panel');
  const opposite = panel === 'sidebar' ? null
    : stage.querySelector<HTMLElement>(panel === 'notes' ? '.ag-panel' : '.vn-side');
  const motion = drawer?.getAnimations?.() ?? [];
  const reversing = motion.some(animation => 'transitionProperty' in animation
    && animation.transitionProperty === (panel === 'notes' ? 'translate' : 'transform'));
  const exchange = motion.some(animation => animation.id === exchangeId)
    || opposite?.getAnimations?.().some(animation => animation.id === exchangeId);
  // Either layer may own the painted edge on a second click mid-exchange.
  // An ordinary close makes the old panel inert before it leaves the
  // window. A click on the other inspector can still catch that slide.
  const painted = opposite && paintedPanel(opposite);
  const outgoing = opposite && painted && (exchange || !opposite.hasAttribute('data-hidden') || painted.opacity > 0) ? painted : null;
  const incoming = drawer && exchange ? paintedPanel(drawer) : null;
  const surface = incoming && (!outgoing || incoming.opacity > outgoing.opacity) ? incoming : outgoing;
  const edges: Edge[] = [];
  const track = (element: HTMLElement | null, reference = element, centre = false, parent?: HTMLElement) => {
    if (!element || !reference) return;
    const position = () => {
      const box = reference.getBoundingClientRect();
      return box.left + (centre ? box.width / 2 : 0) - (parent?.getBoundingClientRect().left ?? 0);
    };
    edges.push({ element, position, before: position() });
  };
  const paper = !stage.hasAttribute('data-covered');
  const scroller = paper && stage.querySelector<HTMLElement>(':scope > :is(.ft-scroll, .rd-scroll):not([data-under-pdf])');
  const restore = scroller && scroller.scrollTop >= 1 && keepReaderLine(stage, passage);
  if (scroller) track(scroller, readerContent(scroller).querySelector<HTMLElement>('.ft-article, .rd-doc'));
  const pdf = paper ? stage.querySelector<HTMLElement>(':scope > .pdf-view-layer:not([hidden])') : null;
  const pages = pdf?.querySelector<HTMLElement>('.pdf-pages');
  const page = pages && measurePdf(pages);
  if (paper) {
    track(stage.querySelector<HTMLElement>('.pdf-dock-root'));
    track(stage.querySelector<HTMLElement>('.ag-follow'));
    if (pdf) track(pdf, pdf, true);
  } else {
    const session = stage.querySelector<HTMLElement>('.rd-podcast-session');
    if (session) {
      track(session, session, true);
      track(stage.querySelector<HTMLElement>('.rd-podcast-drawer[data-open]'));
    }
  }
  if (panel === 'agent' && stage.hasAttribute('data-notes-open')) {
    track(stage.querySelector<HTMLElement>('.vn-side'));
    track(stage.querySelector<HTMLElement>('.vn-resizer'));
  }
  if (panel === 'sidebar') {
    track(stage.querySelector<HTMLElement>('.ag-panel:not([data-hidden])'));
    const editor = stage.querySelector<HTMLElement>('.le-pane:not([hidden])');
    if (editor) {
      track(editor);
      // A reversal starts at the painted edges. Measure inside the moving pane
      // so its translation is counted once, even part way through a slide.
      const parts = editor.querySelectorAll<HTMLElement>('.le-bar-end, .le-preview-col, .le-source-column, .le-resizer');
      for (const part of parts) track(part, part, false, editor);
    }
  }

  return (opening: boolean, instant: boolean) => {
    const targets = edges.map(({ element }) => element);
    if (page) targets.push(page.sheet);
    for (const element of targets) {
      for (const animation of element.getAnimations?.() ?? []) {
        if (animation.id === slideId) animation.cancel();
      }
    }
    if (restore) restore();
    const fit = page?.restore();
    const swap = drawer && surface && (opening || exchange) && (!opposite || opposite.hasAttribute('data-hidden'));
    if (swap) {
      // Both inspectors occupy the same edge. Two independent CSS slides
      // would uncover the whole column between them, even at equal widths.
      for (const element of [drawer, opposite]) {
        for (const animation of element?.getAnimations?.() ?? []) {
          if ('transitionProperty' in animation) animation.cancel();
        }
      }
    }
    if (instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const held = panel === 'agent' && stage.querySelector('.ag-panel[data-hold]');
    // CSS shortens a transition reversed in flight. Match its remaining travel.
    const transition = drawer?.getAnimations?.().find(animation => 'transitionProperty' in animation
      && animation.transitionProperty === (panel === 'notes' ? 'translate' : 'transform'));
    const duration = transition?.effect?.getTiming().duration ?? (opening ? MOTION_SHEET_S : MOTION_BASE_S) * 1000;
    const curve = opening || panel === 'sidebar' ? EASE_DRAWER : EASE_OUT;
    const moves = edges.filter(({ element }) => !swap || !element.matches('.vn-side, .vn-resizer'))
      .map(({ element, position, before }) => ({ element, offset: before - position() }));
    const slides: Animation[] = [];
    // Visible and suppressed layers can be scheduled on different threads.
    // Both need the same zero even if one of them never paints.
    const swapStart = swap ? document.timeline?.currentTime : null;
    const animate = (element: HTMLElement, frames: Keyframe[], id = slideId) => {
      if (!element.isConnected || !element.animate) return;
      // An additive transform can strand the paper on the main thread while
      // Chromium already paints the drawer on the compositor. Only a sidebar
      // move has to compose with the chat or editor's own transform.
      const layered = panel === 'sidebar' && element.closest('.ag-panel, .le-pane');
      const slide = element.animate(frames, {
        id, composite: layered ? 'add' : 'replace', duration,
        fill: swap ? 'backwards' : 'auto',
        easing: `cubic-bezier(${curve.join(', ')})`,
      });
      if (element === scroller && 'finished' in slide) {
        // The layout already has its final gutter. Its thumb would otherwise
        // jump halfway across the page before the inspector even starts.
        movingScrollports.set(element, slide);
        element.setAttribute('data-column-slide', '');
        const reveal = () => {
          if (movingScrollports.get(element) !== slide) return;
          movingScrollports.delete(element);
          element.removeAttribute('data-column-slide');
        };
        void slide.finished.then(reveal, reveal);
      }
      if (held) slide.pause();
      // A reversed CSS transition starts on this frame. A new web animation
      // normally waits for the next one, leaving the paper one frame behind.
      else if (swapStart != null) slide.startTime = swapStart;
      else if (reversing && transition) slide.startTime = transition.startTime ?? document.timeline.currentTime;
      slides.push(slide);
    };
    if (swap) {
      const right = stage.getBoundingClientRect().right;
      const end = opening ? right - drawer.getBoundingClientRect().width : right;
      // Hand over the same moving surface to the selected inspector. A
      // crossfade here would print the two headers on top of one another.
      // Keep a clock on both layers so either can reverse the movement.
      const carry = (element: HTMLElement, selected: boolean) => {
        const width = element.getBoundingClientRect().width;
        const left = right - width;
        // A narrower inspector starts to the left of its resting position.
        // Extend its background to the right without reflowing its text.
        const gap = selected ? Math.max(0, left - surface.left) : 0;
        const fill = gap && width ? Array.from({ length: Math.ceil(gap / width) }, (_, index) =>
          `${Math.min(gap, width * (index + 1))}px 0 var(--inspector)`).join(', ') : 'none';
        const frame = (x: number, opacity: number) => ({
          translate: 'none', transform: `translateX(${x - left}px)`,
          visibility: selected ? 'visible' : 'hidden', opacity: selected ? opacity : 0, boxShadow: fill,
        });
        animate(element, [frame(surface.left, surface.opacity), frame(end, opening ? 1 : 0)], exchangeId);
      };
      if (opposite) carry(opposite, false);
      carry(drawer, true);
    }
    for (const { element, offset } of moves) {
      const scale = element === pdf && fit ? fit.scaleX : 1;
      if (Math.abs(offset) < 1 && scale === 1) continue;
      animate(element, [
        { transform: `translateX(${offset}px) scaleX(${scale})` }, { transform: 'translateX(0) scaleX(1)' },
      ]);
    }
    // Scale the PDF vertically inside its fixed-height viewport, about the page
    // being read. The surrounding layer only moves its left and right edges.
    if (fit && page && fit.scaleY !== 1) {
      const origin = `50% ${fit.origin}px`;
      animate(page.sheet, [
        { transformOrigin: origin, transform: `translateY(${fit.top}px) scaleY(${fit.scaleY})` },
        { transformOrigin: origin, transform: 'translateY(0) scaleY(1)' },
      ]);
    }
    if (!slides.length) return;
    const release = held && afterFirstPaint(() => {
      const start = swap ? document.timeline?.currentTime : null;
      for (const slide of slides) if (slide.playState === 'paused') {
        if (start != null) slide.startTime = start;
        else slide.play();
      }
    });
    return () => {
      if (release) release();
      for (const slide of slides) slide.cancel();
    };
  };
}
