/**
 * Paint the paused keyframe before releasing it. Other callbacks in the first rAF can restore
 * a long reader; starting there lets WebKit spend the animation before that frame is painted.
 * The second rAF starts after that work. The initial timer covers a window delivering no frames;
 * once frames arrive a longer deadline preserves that paint without waiting forever for a
 * second frame from an occluded native window.
 */
const NO_FRAME_MS = 250;

export function afterFirstPaint(play: () => void) {
  let frame = 0;
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    cancelAnimationFrame(frame);
    play();
  };
  let backstop = setTimeout(start, NO_FRAME_MS);
  frame = requestAnimationFrame(() => {
    clearTimeout(backstop);
    backstop = setTimeout(start, 1000);
    frame = requestAnimationFrame(start);
  });
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(backstop);
  };
}

export function startOnFirstFrame(target: () => HTMLElement | null | undefined, phase: string) {
  return afterFirstPaint(() => {
    const element = target();
    if (element) element.dataset.live = phase;
  });
}
