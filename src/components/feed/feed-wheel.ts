import { feedHeight } from './feed-height.ts';

// Chromium waits about this long for momentum after a lift before it snaps.
const REST_MS = 100;
// The lift speed is the average over the last stretch of the drag.
const SPEED_WINDOW_MS = 80;
// Stiffness of the landing, per millisecond. Critically damped, a paper is
// home in under half a second from anywhere on the screen.
const PULL = 0.02;
// A trackpad can report a few stray pixels as the fingers lift.
const SLOP_PX = 3;

/** Whether a scroller between the pointer and the feed keeps this wheel. */
function keptInside(target: EventTarget | null, feed: HTMLElement, delta: number) {
  const view = feed.ownerDocument.defaultView;
  if (!view || !(target instanceof view.Element)) return false;
  for (let node: Element | null = target; node && node !== feed; node = node.parentElement) {
    const style = view.getComputedStyle(node);
    if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue;
    // Chromium does not chain past a scroller that contains its overscroll,
    // even one with nothing to scroll.
    if (style.overscrollBehaviorY && style.overscrollBehaviorY !== 'auto') return true;
    const room = delta < 0 ? node.scrollTop : node.scrollHeight - node.clientHeight - node.scrollTop;
    if (room > 1) return true;
  }
  return false;
}

/**
 * Two fingers move the feed directly, and on the lift the paper lands from
 * the speed it was let go with.
 *
 * Chromium's own snap discards that speed: every lift runs the same curve,
 * about 0.85 s long, and its last pixels crawl for half a second (measured
 * in the app, 2026-12-21). The momentum flag on the wheel event says when
 * the fingers lifted, which is what makes a landing of our own possible.
 * Without it the browser keeps the wheel.
 *
 * A wheel without momentum, a mouse's included, moves the feed by what it
 * reports and settles on the nearest paper once it rests.
 *
 * `arrived` runs when a paper is in place. The frames in between each end a
 * scroll of their own, and the last one may not move the feed at all.
 */
export function bindFeedWheel(feed: HTMLElement, arrived: () => void) {
  const view = feed.ownerDocument.defaultView;
  if (!view || !('momentum' in view.WheelEvent.prototype)) {
    return { busy: false, release() {}, disconnect() {} };
  }
  const reduced = view.matchMedia('(prefers-reduced-motion: reduce)');

  // The paper the drag started on, while this owns the scroll.
  let origin: number | null = null;
  // Where the paper is landing, the frame that moves it there, and whether
  // momentum said the fingers lifted or the wheel only rested.
  let landing: { index: number; frame: number; lifted: boolean } | null = null;
  let rest: ReturnType<typeof setTimeout> | undefined;
  let written = 0;
  let stray = 0;
  let strayAt = 0;
  const trail: { at: number; delta: number }[] = [];

  function release() {
    if (landing) cancelAnimationFrame(landing.frame);
    clearTimeout(rest);
    landing = null;
    origin = null;
    stray = 0;
    trail.length = 0;
    feed.style.removeProperty('scroll-snap-type');
  }

  function write(top: number) {
    feed.scrollTop = top;
    written = feed.scrollTop;
  }

  // A refresh or a restored position moved the feed: that scroll owns it now.
  const moved = () => Math.abs(feed.scrollTop - written) > 1;

  // One drag moves one paper, as `scroll-snap-stop: always` has it.
  function limits(height: number) {
    const end = Math.max(0, feed.scrollHeight - feed.clientHeight);
    return [Math.max(0, (origin! - 1) * height), Math.min(end, (origin! + 1) * height)];
  }

  function follow(delta: number, at: number) {
    const [low, high] = limits(feedHeight(feed));
    write(Math.min(high, Math.max(low, feed.scrollTop + delta)));
    trail.push({ at, delta });
  }

  function liftSpeed(at: number) {
    const recent = trail.filter(sample => at - sample.at <= SPEED_WINDOW_MS);
    if (recent.length < 2) return 0;
    const travelled = recent.slice(1).reduce((sum, sample) => sum + sample.delta, 0);
    return travelled / Math.max(1, at - recent[0].at);
  }

  // A flick goes on to the paper it was heading for. A wheel that rests
  // settles on the nearest one.
  function land(direction: number, speed: number, at: number) {
    if (landing) cancelAnimationFrame(landing.frame);
    landing = null;
    clearTimeout(rest);
    const height = feedHeight(feed);
    if (origin === null || !height || moved()) return release();
    const [low, high] = limits(height);
    const from = feed.scrollTop;
    const page = from / height;
    const index = direction > 0 ? Math.ceil(page) : direction < 0 ? Math.floor(page) : Math.round(page);
    const to = Math.min(high, Math.max(low, index * height));
    const distance = to - from;
    const arrive = () => {
      write(to);
      release();
      arrived();
    };
    if (Math.abs(distance) <= 1 || reduced.matches) return arrive();
    // Let go faster than the spring pulls, the paper keeps that speed and
    // slows into place without passing it.
    const pull = Math.max(PULL, speed / distance);
    const lifted = direction !== 0;
    const frame = (now: number) => {
      if (moved()) return release();
      const time = Math.max(0, now - at);
      const left = Math.exp(-pull * time) * (distance + (pull * distance - speed) * time);
      // The last pixel of a spring takes a tenth of a second by itself.
      if (Math.abs(left) <= 1) return arrive();
      write(Math.min(high, Math.max(low, to - left)));
      landing = { index: Math.round(to / height), frame: requestAnimationFrame(frame), lifted };
    };
    landing = { index: Math.round(to / height), frame: requestAnimationFrame(frame), lifted };
  }

  function wheel(event: WheelEvent) {
    // Chromium scrolls a gesture itself once it let one of its events
    // through, and sends the rest non-cancelable. It needs its snap back.
    if (!event.cancelable) return release();
    if (event.defaultPrevented || event.deltaMode !== event.DOM_DELTA_PIXEL
      || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if ('momentum' in event && event.momentum === true) {
      // Momentum belongs to the drag it follows. Its first event is the last
      // step of that drag and says the fingers lifted, and which way. The
      // rest never moves the feed.
      event.preventDefault();
      const direction = Math.sign(event.deltaY);
      if (origin !== null && !landing) {
        follow(event.deltaY, event.timeStamp);
        land(direction, direction * Math.max(0, direction * liftSpeed(event.timeStamp)), event.timeStamp);
      } else if (landing && !landing.lifted) {
        // The wheel had rested before its momentum began.
        land(direction, 0, event.timeStamp);
      }
      return;
    }
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX) || !event.deltaY) {
      if (origin !== null) event.preventDefault();
      return;
    }
    let delta = event.deltaY;
    if (landing) {
      // A few pixels after the lift must not take the paper back. More
      // than that is the fingers again, and they take it where it is.
      event.preventDefault();
      if (event.timeStamp - strayAt > REST_MS) stray = 0;
      stray += delta;
      strayAt = event.timeStamp;
      if (Math.abs(stray) <= SLOP_PX) return;
      cancelAnimationFrame(landing.frame);
      // After a lift this is a new drag, from the paper the last one chose.
      // After a rest the fingers may never have left.
      if (landing.lifted) origin = landing.index;
      landing = null;
      delta = stray;
      stray = 0;
      trail.length = 0;
    } else if (origin === null || moved()) {
      const height = feedHeight(feed);
      if (!height || keptInside(event.target, feed, delta)) return release();
      origin = Math.round(feed.scrollTop / height);
      // Chromium would snap every position written below.
      feed.style.setProperty('scroll-snap-type', 'none');
      trail.length = 0;
    }
    event.preventDefault();
    follow(delta, event.timeStamp);
    clearTimeout(rest);
    const restAt = event.timeStamp + REST_MS;
    rest = setTimeout(() => land(0, 0, restAt), REST_MS);
  }

  feed.addEventListener('wheel', wheel, { passive: false });
  return {
    /** Whether the feed is under the fingers or landing. */
    get busy() { return origin !== null; },
    /** Hands the scroll back to one that starts elsewhere, a key's included. */
    release,
    disconnect() {
      feed.removeEventListener('wheel', wheel);
      release();
    },
  };
}
