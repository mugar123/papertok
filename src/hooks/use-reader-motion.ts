import { useLayoutEffect, useRef, type RefObject } from 'react';
import { EASE_DRAWER, MOTION_BASE_S, MOTION_FAST_S } from '../utils/motion-curves.ts';
import { afterFirstPaint } from '../utils/start-on-first-frame.ts';

// Normalized desktop page-opening timings matching page-transition.css (`--page-enter-ms`,
// `pageCover`, `--page-reduced-ms`, `--ease-out-cubic`).
const TRAVEL = 'cubic-bezier(0.33, 1, 0.68, 1)';
const PAGE_ENTER_MS = 220;
const PAGE_COVER_MS = Math.round(PAGE_ENTER_MS * 0.36);
const PAGE_REDUCED_MS = 120;

// Register while paused so Base UI sees the animation before it decides that a close is done.
// A long content commit cannot spend its duration before the first painted frame.
function playOnNextFrame(animations: Animation[]) {
  animations.forEach(animation => animation.pause());
  let started = false;
  let release: number | undefined;
  const play = () => {
    if (started) return;
    started = true;
    animations.forEach(animation => animation.play());
    release = window.setTimeout(() => animations.forEach(animation => animation.cancel()), 600);
  };
  const frame = requestAnimationFrame(play);
  const backstop = window.setTimeout(play, 250);
  // WebKit can suspend the animation clock while a native window is occluded. Its
  // finished promise then never releases the first, transparent frame.

  return () => {
    cancelAnimationFrame(frame);
    window.clearTimeout(backstop);
    window.clearTimeout(release);
  };
}

/** Motion only: Base UI still owns dismissal, focus and the popup's mounted lifetime. */
export function useReaderMotion(open: boolean, popup: HTMLElement | null, enabled: boolean, enter = true) {
  const active = useRef<Animation[]>([]);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const closing = wasOpen.current && !open;
    wasOpen.current = open;
    const element = popup;
    const previous = active.current;
    // Desktop puts its toolbar in the window title bar, outside this dialog.
    // Move the clipped viewport in the direction of page navigation. Never
    // promote the article or the (potentially very long) stack of PDF pages.
    const shell = element?.hasAttribute('data-shell');
    const surface = element?.querySelector<HTMLElement>(shell ? ':scope > .pdf-viewer' : '.pdf-topbar, .rd-topbar');
    const offset = shell ? 'translateX(56px)' : 'translateY(12px)';
    // Read before cancelling: a close during entry must start at the visible frame.
    const opacity = element && previous.length ? Number(getComputedStyle(element).opacity) : open ? 0 : 1;
    const transform = surface && previous.length ? getComputedStyle(surface).transform : open ? offset : 'none';
    previous.forEach(animation => animation.cancel());
    active.current = [];
    if (!enabled || !element || (!open && !closing) || (open && !enter) || typeof element.animate !== 'function') return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const duration = reduced ? PAGE_REDUCED_MS : open ? PAGE_ENTER_MS : 1000 * MOTION_BASE_S;
    // Arriving, the sheet covers the page under it on the same clock as `pageCover`
    // in page-transition.css (36% of the 220ms travel), so the reader matches a detail page.
    const cover = open && !reduced ? PAGE_COVER_MS : duration;
    const animations = [element.animate([{ opacity }, { opacity: open ? 1 : 0 }], { duration: cover, easing: 'linear', fill: 'both' })];
    if (surface && !reduced) {
      animations.push(surface.animate([{ transform }, { transform: open ? 'none' : offset }], {
        duration, easing: TRAVEL, fill: 'both',
      }));
    }
    active.current = animations;
    // Release the finished layers, including before the reader is unmounted on close.
    void Promise.all(animations.map(animation => animation.finished)).then(() => {
      if (active.current !== animations) return;
      animations.forEach(animation => animation.cancel());
      active.current = [];
    }, () => {});
    if (!shell || !open) return playOnNextFrame(animations);
    // Both shell layers are ready now. Let Chromium start them at its next
    // paint, even if mounting the first article page keeps the main thread busy.
    const release = window.setTimeout(() => animations.forEach(animation => animation.cancel()), 600);
    return () => window.clearTimeout(release);
  }, [open, popup, enabled, enter]);
  useLayoutEffect(() => () => {
    active.current.forEach(animation => animation.cancel());
    active.current = [];
  }, []);
}

/**
 * The loading sheet's leave. It stays over the text until the text's first part has been painted,
 * then fades from over it: a flat sheet costs the compositor nothing, where fading the text itself,
 * long and still mounting, left WebKit without a frame and the text appeared at once. `left` unmounts it.
 */
export function useReaderLoadingExit(sheet: RefObject<HTMLElement | null>, leaving: boolean, left: () => void) {
  useLayoutEffect(() => {
    if (!leaving) return undefined;
    const element = sheet.current;
    if (!element || typeof element.animate !== 'function') { left(); return undefined; }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let animations: Animation[] = [];
    let backstop: number | undefined;
    const stop = afterFirstPaint(() => {
      const duration = reduced ? 90 : 120;
      // Set first, so nothing below can leave the sheet over the text. WebKit can also suspend
      // the animation clock while a native window is occluded.
      backstop = window.setTimeout(left, 600);
      animations = [element.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: 'linear', fill: 'forwards' })];
      void animations[0].finished.then(left, () => {});
      const petri = element.querySelector('.petri');
      // Petri gives way as she fades; seen only when the wait was long enough to show her.
      if (!reduced && typeof petri?.animate === 'function') {
        animations.push(petri.animate([{ scale: 1 }, { scale: 0.97 }], { duration, easing: TRAVEL, fill: 'forwards' }));
      }
    });
    return () => {
      stop();
      window.clearTimeout(backstop);
      animations.forEach(animation => animation.cancel());
    };
  }, [sheet, leaving, left]);
}

/** Only the bounded editor surface moves; compositing a long article can stall WebKit. */
export function useReaderTabSwitch(stage: RefObject<HTMLElement | null>, view: string, instant: boolean, enabled: boolean) {
  const previous = useRef(view);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = view;
    if (!enabled || instant || from === view || view !== 'source') return;
    const root = stage.current;
    if (!root) return;
    let active: Animation | null = null;
    let observer: MutationObserver | null = null;
    let deadline: number | undefined;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const reveal = () => {
      const target = root.querySelector<HTMLElement>('.le-pane:not([hidden])');
      if (!target || typeof target.animate !== 'function') return false;
      active = target.animate(reduced ? [{ opacity: 0.9 }, { opacity: 1 }] : [
        { translate: '12px 0', opacity: 0.96 },
        { translate: '0px 0', opacity: 1 },
      ], { duration: 1000 * (reduced ? MOTION_FAST_S : MOTION_BASE_S), easing: reduced ? 'linear' : `cubic-bezier(${EASE_DRAWER.join(', ')})` });
      const owned = active;
      void owned.finished.then(() => owned.cancel(), () => {});
      observer?.disconnect();
      window.clearTimeout(deadline);
      deadline = window.setTimeout(() => owned.cancel(), 600);
      return true;
    };
    if (!reveal()) {
      observer = new MutationObserver(reveal);
      observer.observe(root, { childList: true, subtree: true });
      deadline = window.setTimeout(() => observer?.disconnect(), 600);
    }
    const stop = () => { observer?.disconnect(); active?.cancel(); };
    return () => { window.clearTimeout(deadline); stop(); };
  }, [stage, view, instant, enabled]);
}

/**
 * A PDF brought over the text by the reader's own press arrives as the editor's surface does: 12px
 * from the side its control is on, readable from the first frame. Only its bounded layer moves
 * (`.pdf-view-layer`, pdf-viewer.css); the text under it is neither moved nor faded, and going back
 * to the text uncovers it at once. `pdf` names the PDF on screen, the Original's or My version's.
 */
export function usePdfArrival(stage: RefObject<HTMLElement | null>, pdf: string | null, instant: boolean, enabled: boolean) {
  const previous = useRef(pdf);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = pdf;
    if (!enabled || instant || !pdf || from === pdf) return;
    const target = stage.current?.querySelector<HTMLElement>(`:scope > .pdf-view-layer[data-pdf="${pdf}"]`);
    if (!target || typeof target.animate !== 'function') return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const arrival = target.animate(reduced ? [{ opacity: 0.9 }, { opacity: 1 }] : [
      { translate: '12px 0', opacity: 0.96 },
      { translate: '0px 0', opacity: 1 },
    ], { duration: 1000 * (reduced ? MOTION_FAST_S : MOTION_BASE_S), easing: reduced ? 'linear' : `cubic-bezier(${EASE_DRAWER.join(', ')})` });
    // Held on its first keyframe until a frame is painted: the commit that mounts a PDF can outlast the motion.
    const stop = playOnNextFrame([arrival]);
    return () => { stop(); arrival.cancel(); };
  }, [stage, pdf, instant, enabled]);
}
