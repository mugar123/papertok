import { readerContent } from './reader-content.ts';
import type { bandPainter } from './passage-bands.ts';

// agent-passage.ts finds the words and passage-bands.ts paints them. A tour draws
// each new highlight in reading order and leaves the view on the last passage.
// When the reader takes over, pending marks appear in place without strokes.
// Each line of temporary ink scales over its hidden band on the compositor.

type Painter = ReturnType<typeof bandPainter>;
type PaintedBox = ReturnType<Painter['boxesOf']>[number];

/** One line's ink: when, within the stroke, it starts and is full, as fractions of the stroke. */
export interface StrokeLine { from: number; to: number }

/** A highlight waiting for the tour: how far down the text it starts, and how far in on that line. */
export interface Waiting { id: string; top: number; left: number }

/** `--ease-out`. */
const DRY_EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';
/** A stroke of one line, and what each further line adds, up to a bound. */
const LINE_MS = 720;
const MORE_LINES_MS = 160;
const STROKE_MAX_MS = 1600;
const LINE_RETURN_MS = 120;
const DRY_MS = 480;
const FADE_MS = 160;
/** How long the tour waits once a highlight is down, before the next stroke or glide: one at a time, the higher first. */
const STAY_MS = 240;
/** Highlights that arrive together are put in order together: the tour starts once they stop coming, or after the bound. */
const GATHER_MS = 450;
const GATHER_MAX_MS = 1500;
/** A glide takes this long, and this much more for the square root of the screens it crosses. */
const GLIDE_MS = 600;
const GLIDE_SCREEN_MS = 600;
/** Long journeys keep a bounded easing clock; each frame crosses at most a fifth of the viewport. */
const GLIDE_MAX_MS = 6000;
const GLIDE_FRAME_VIEW = 0.2;
/** A delayed frame does not make up all the time lost to layout in one scroll step. */
const GLIDE_FRAME_MS = 32;
/** A capped glide slows as it approaches its destination, even after its easing clock ends. */
const GLIDE_SETTLE_MS = 90;
/** Minimum landing inset for longer passages, and the lowest comfortable starting line. */
const COMFORT = { top: 0.12, bottom: 0.7 };
/** Where in the view a highlight is brought to: 30% of the way down, where the eye is when reading. */
const LAND = 0.3;
/** Leave the bottom of the view clear of the floating reader controls. */
const INK_BOTTOM = 0.85;
/** Keep the ink above the dock and its focus ring. */
const DOCK_CLEARANCE = 16;
/** How many frames a highlight waits to be painted before it is shown without a stroke. */
const PAINT_FRAMES = 6;

/** The stroke's length: a line at a writing pace, more lines a little longer. */
export const strokeDuration = (lines: number) => Math.min(LINE_MS + MORE_LINES_MS * Math.max(0, lines - 1), STROKE_MAX_MS);

/** Pause between lines and keep the writing speed constant across a passage. */
export function strokePlan(widths: number[]): StrokeLine[] {
  const total = widths.reduce((sum, width) => sum + Math.max(0, width), 0);
  const returns = Math.max(0, widths.length - 1);
  const gap = returns ? Math.min(LINE_RETURN_MS / strokeDuration(widths.length), .25 / returns) : 0;
  const writing = 1 - gap * returns;
  let done = 0;
  return widths.map((width, index) => {
    const offset = () => index * gap + writing * (total ? done / total : index / widths.length);
    const from = offset();
    done += Math.max(0, width);
    return { from, to: index === returns ? 1 : offset() };
  });
}

/** Where the view goes for a highlight at `top` (px from the top of the visible text). */
export function followMove(top: number, viewport: number): { kind: 'stay' } | { kind: 'glide'; by: number } {
  if (top >= 0 && top <= viewport * COMFORT.bottom) return { kind: 'stay' };
  return { kind: 'glide', by: top - viewport * LAND };
}

/** A long journey begins where the reader is, with a slower, bounded easing clock. */
export function glidePlan(from: number, to: number, viewport: number) {
  const screens = Math.abs(to - from) / Math.max(1, viewport);
  return { start: from, duration: Math.min(GLIDE_MAX_MS, Math.round(GLIDE_MS + GLIDE_SCREEN_MS * Math.sqrt(screens))) };
}

/**
 * The glide's progress at `t`, a fraction of its time: a sine ease-in-out, which sets off and
 * arrives gently and peaks at π/2, about 1.6 times its average speed. The house `--ease-in-out`
 * peaks at about 5 times its average: right for a short move, but over a glide of seconds its
 * middle crosses screens of text too fast to follow.
 */
export const glideAt = (t: number) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, t)))) / 2;

/**
 * The tour's next highlight: the first in the text from where the last one drawn starts
 * (`from`, or the first of all when nothing is drawn yet), and the ones above that, which the
 * tour has passed and shows without a stroke.
 */
export function nextInOrder<Mark extends Waiting>(marks: Mark[], from: number | null): { next: Mark | null; passed: Mark[] } {
  const sorted = [...marks].sort((a, b) => a.top - b.top || a.left - b.left);
  // Within a pixel is the same line, still ahead of the reader's eye.
  const passed = from === null ? [] : sorted.filter(mark => mark.top < from - 1);
  return { next: sorted.find(mark => !passed.includes(mark)) ?? null, passed };
}

const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export interface ArrivalsOptions {
  painter: () => Pick<Painter, 'boxesOf' | 'release'> | null;
  /** The scrolling text. */
  scroller: HTMLElement;
  /** Whether the view follows the agent now (the reader has not taken it over). */
  following: () => boolean;
  reduceMotion: () => boolean;
  /** Something other than the tour moved the view during it: the reader has it now. */
  lost: () => void;
  /** A tour starts or ends. */
  touring: (active: boolean) => void;
  /** A highlight tour can still be resumed after an interruption. */
  available?: (available: boolean) => void;
}

/**
 * The highlights arriving in one viewer. `add` takes the id of a band that `hold` keeps out of
 * sight; the tour draws it in, or shows it at once, and always releases it. `close` says the
 * agent's answer has ended, `stop` that the reader has taken the view.
 */
export function createArrivals({ painter, scroller, following, reduceMotion, lost, touring, available = () => {} }: ArrivalsOptions) {
  /** Highlights painted out of sight, waiting for the tour. */
  const waiting = new Set<string>();
  /** Strokes being drawn, by highlight: stopping the tour shows their highlights at once. */
  const drawing = new Map<string, Animation[]>();
  const inks = new Set<HTMLElement>();
  let disposed = false;
  let playing = false;
  /** The agent's answer may still add highlights. */
  let more = false;
  // Follow resumes at the last remaining highlight of this answer, even
  // when the reader undoes the newest one while the tour is paused.
  const targets = new Set<string>();
  let revisit: string | null = null;
  /** The tour under way, and where the last highlight it drew starts. */
  let tour: { from: number | null } | null = null;
  /** Where the tour last put the view: anywhere else during a tour, the reader moved it. */
  let placedAt = 0;
  /** How tall the text was when last seen: a change is the text growing or shrinking (a figure that loads, say). */
  let textHeight = 0;
  let anchor: { block: HTMLElement; top: number } | null = null;
  let anchorFrame = 0;
  let glideFrame = 0;
  let glideEnd: ((arrived: boolean) => void) | null = null;
  /** Wakes a tour that waits for the agent: a highlight arrived, the answer ended or the tour stopped. */
  let wake: (() => void) | null = null;

  const release = (id: string) => painter()?.release(id);
  const signal = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const nextSignal = () => new Promise<void>((resolve) => { wake = resolve; });

  async function painted(id: string) {
    for (let frame = 0; frame < PAINT_FRAMES && !disposed; frame += 1) {
      const boxes = painter()?.boxesOf(id) ?? [];
      if (boxes.length) return boxes;
      await nextFrame();
    }
    return [];
  }

  /** Where a highlight's first line is, from the top of the visible text. */
  const inView = (first: PaintedBox) => first.block.getBoundingClientRect().top - scroller.getBoundingClientRect().top + first.box.top;

  const visible = (boxes: PaintedBox[]) => {
    const view = scroller.getBoundingClientRect();
    return boxes.some(({ block, box }) => {
      const top = block.getBoundingClientRect().top + box.top;
      return top < view.bottom && top + (box.bottom - box.top) > view.top;
    });
  };

  const placeView = (top: number) => {
    scroller.scrollTop = top;
    placedAt = scroller.scrollTop;
    textHeight = scroller.scrollHeight;
    if (anchor?.block.isConnected) anchor.top = anchor.block.getBoundingClientRect().top + placedAt;
  };

  // A measured text block preserves evidence of an anchor move even when ResizeObserver
  // runs before WebKit adjusts scrollTop. Total height alone loses that evidence too soon.
  const anchored = () => {
    const moved = scroller.scrollTop - placedAt;
    const grew = anchor?.block.isConnected
      ? anchor.block.getBoundingClientRect().top + scroller.scrollTop - anchor.top
      : scroller.scrollHeight - textHeight;
    return grew !== 0 && Math.sign(moved) === Math.sign(grew) && Math.abs(moved) <= Math.abs(grew) + 1;
  };
  const rememberAnchor = () => {
    if (anchor?.block.isConnected) anchor.top = anchor.block.getBoundingClientRect().top + scroller.scrollTop;
    textHeight = scroller.scrollHeight;
  };
  const sizes = new ResizeObserver(() => {
    if (!tour) return;
    if (Math.abs(scroller.scrollTop - placedAt) > 1 && anchored()) placedAt = scroller.scrollTop;
    cancelAnimationFrame(anchorFrame);
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      if (tour) rememberAnchor();
    });
  });

  /** During a tour, the view anywhere but where the tour put it was moved by the reader. */
  const onScroll = () => {
    if (!tour || Math.abs(scroller.scrollTop - placedAt) <= 1) return;
    if (!anchored()) {
      lost();
      return;
    }
    placedAt = scroller.scrollTop;
    rememberAnchor();
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });

  function beginTour() {
    placedAt = scroller.scrollTop;
    textHeight = scroller.scrollHeight;
    sizes.disconnect();
    for (const child of readerContent(scroller).children) sizes.observe(child);
    tour = { from: null };
    touring(true);
    return tour;
  }

  function endTour() {
    if (!tour) return;
    sizes.disconnect();
    cancelAnimationFrame(anchorFrame);
    anchorFrame = 0;
    anchor = null;
    tour = null;
    touring(false);
  }

  /** Follow the live target until it settles, disappears or the reader takes over.
   * Only an explicit Follow can go back to an earlier mark. */
  function glide(aim: () => number | null, resuming: boolean): Promise<boolean> {
    cancelAnimationFrame(glideFrame);
    glideEnd?.(false);
    const bounded = () => {
      const top = aim();
      if (top === null) return null;
      const floor = resuming ? 0 : scroller.scrollTop;
      return Math.max(floor, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    };
    const first = bounded();
    if (first === null) return Promise.resolve(false);
    let target = first;
    if (Math.abs(target - scroller.scrollTop) < 1) return Promise.resolve(true);
    if (reduceMotion()) {
      placeView(target);
      // The new place is painted in the next frame; what follows starts after it, not inside it.
      return nextFrame().then(nextFrame).then(() => !disposed && tour !== null);
    }
    const { start: origin, duration } = glidePlan(scroller.scrollTop, target, scroller.clientHeight);
    let from = origin;
    let written = from;
    let progress = 0;
    return new Promise((resolve) => {
      const end = (arrived: boolean) => {
        if (glideEnd === end) glideEnd = null;
        resolve(arrived);
      };
      glideEnd = end;
      let previous: number | null = null;
      let elapsed = 0;
      let minStep = 1;
      const step = (now: number) => {
        glideFrame = 0;
        if (disposed || !tour) {
          end(false);
          return;
        }
        const frameMs = previous === null ? 0 : Math.min(GLIDE_FRAME_MS, Math.max(0, now - previous));
        elapsed += frameMs;
        previous = now;
        const live = bounded();
        if (live === null) {
          end(false);
          return;
        }
        // Retarget from the visible position. A late layout change cannot skip a screen or
        // finish the glide merely because its easing clock has expired.
        if (progress < 1 && (Math.abs(live - target) > 1 || Math.abs(scroller.scrollTop - written) > 1)) {
          from = (scroller.scrollTop - live * progress) / (1 - progress);
        }
        target = live;
        progress = glideAt(Math.min(1, elapsed / duration));
        const wanted = progress === 1 ? target : from + (target - from) * progress;
        const before = scroller.scrollTop;
        const remaining = Math.abs(target - before);
        const settleLimit = Math.max(minStep, remaining * (1 - Math.exp(-frameMs / GLIDE_SETTLE_MS)));
        const frameLimit = Math.max(1, scroller.clientHeight * GLIDE_FRAME_VIEW);
        const stepLimit = Math.min(frameLimit, settleLimit);
        // Even a subpixel reflow can round the eased position a pixel back.
        const distance = Math.max(resuming ? -stepLimit : 0, Math.min(stepLimit, wanted - before));
        placeView(before + distance);
        written = scroller.scrollTop;
        // scrollTop snaps to device pixels. Once the full target has been
        // written, its rounded value is the closest reachable destination.
        if (progress === 1 && remaining <= stepLimit) {
          end(true);
          return;
        }
        // At low zoom even a whole CSS pixel can round back to the same
        // position. Grow a stalled final step without skipping a viewport.
        if (progress === 1 && written === before) {
          if (stepLimit === frameLimit) {
            end(false);
            return;
          }
          minStep = stepLimit * 2;
        } else minStep = 1;
        glideFrame = requestAnimationFrame(step);
      };
      glideFrame = requestAnimationFrame(step);
    });
  }

  /** Draws the highlight in; resolves when it is down (the ink dries on its own). */
  function draw(id: string, boxes: PaintedBox[], how: 'stroke' | 'fade', hold?: Array<() => void>) {
    const fade = how === 'fade' || reduceMotion();
    const plan = strokePlan(boxes.map(({ box }) => box.right - box.left));
    const duration = strokeDuration(boxes.length);
    // Read before writing. A rewrap during the stroke hands drawing back
    // to the live bands instead of leaving a stale trail on different words.
    const sizes = new Map(boxes.map(({ block }) => [block, { width: block.offsetWidth, height: block.offsetHeight }]));
    const lines = boxes.map(({ block, box, order, color }) => {
      const ink = document.createElement(block.matches('ul, ol') ? 'li' : 'span');
      ink.className = 'vn-ink';
      ink.setAttribute('aria-hidden', 'true');
      ink.dataset.color = color;
      Object.assign(ink.style, {
        left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px`,
      });
      // Over its own band, under the text.
      ink.style.setProperty('--vn-order', String(order + 1));
      block.append(ink);
      inks.add(ink);
      return ink;
    });
    const strokes = lines.map((ink, index) => (fade
      ? ink.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: 'linear', fill: 'both' })
      : ink.animate([
        { transform: 'scaleX(0)', offset: 0 },
        { transform: 'scaleX(0)', offset: plan[index].from },
        { transform: 'scaleX(1)', offset: plan[index].to },
        { transform: 'scaleX(1)', offset: 1 },
      ], { duration, easing: 'linear', fill: 'both' })));
    drawing.set(id, strokes);
    const clear = (nodes: HTMLElement[]) => nodes.forEach(node => { node.remove(); inks.delete(node); });
    const host = scroller.ownerDocument.defaultView;
    const checkReflow = () => {
      for (const [block, size] of sizes) {
        if (block.offsetWidth === size.width && block.offsetHeight === size.height) continue;
        for (const stroke of strokes) stroke.cancel();
        remove();
        break;
      }
    };
    const reflow = new ResizeObserver(checkReflow);
    // Window resizes arrive before the next animation frame. A panel
    // changing the width inside the window is caught during layout.
    host?.addEventListener('resize', checkReflow);
    function remove() {
      host?.removeEventListener('resize', checkReflow);
      reflow.disconnect();
      clear(lines);
    }
    for (const block of sizes.keys()) reflow.observe(block);
    return Promise.all(strokes.map(stroke => stroke.finished)).then(() => {
      drawing.delete(id);
      if (fade || disposed) remove();
      else if (hold) hold.push(remove);
      else {
        void Promise.all(lines.map(ink => ink.animate([{ opacity: 1 }, { opacity: 0 }], { duration: DRY_MS, easing: DRY_EASE, fill: 'both' }).finished))
          .then(remove, remove);
      }
      return true;
    }, () => { drawing.delete(id); remove(); return false; });
  }

  /** Shows a highlight without the tour: faded in where the reader can see it, else just there. */
  function quietly(id: string, boxes: PaintedBox[]) {
    if (boxes.length && visible(boxes)) void draw(id, boxes, 'fade').then(() => release(id));
    else release(id);
  }

  /** The highlights waiting, where each starts; one that is not painted is shown as it is. */
  async function placed() {
    const found = await Promise.all([...waiting].map(async id => ({ id, boxes: await painted(id) })));
    const marks: Array<Waiting & { boxes: PaintedBox[] }> = [];
    const scrolled = scroller.scrollTop;
    for (const { id, boxes } of found) {
      if (!waiting.has(id)) continue;
      if (!boxes.length) {
        waiting.delete(id);
        release(id);
        continue;
      }
      marks.push({ id, boxes, top: scrolled + inView(boxes[0]), left: boxes[0].box.left });
    }
    return marks;
  }

  const lineBottom = (line: PaintedBox) => inView(line) + line.box.bottom - line.box.top;

  // Both elements are positioned in the reader stage. offsetTop keeps
  // the dock's resting edge even when a scroll translates it out of view
  // and focusing one of the controls can bring it back mid-stroke.
  function inkBoundary() {
    const limit = scroller.clientHeight * INK_BOTTOM;
    const dock = scroller.parentElement?.querySelector<HTMLElement>('.pdf-dock-root');
    return dock?.offsetHeight ? Math.min(limit, dock.offsetTop - scroller.offsetTop - DOCK_CLEARANCE) : limit;
  }

  /** Fit the stroke above the dock before it starts. */
  function approach(id: string, first: PaintedBox, last: PaintedBox, resuming: boolean) {
    const top = inView(first);
    if (!resuming && top < 0) return false;
    const bottom = lineBottom(last);
    const height = scroller.clientHeight;
    const limit = inkBoundary();
    // At high zoom, reduce the top inset before giving up on a complete
    // line. If even that cannot fit, release the band without a detour.
    const room = limit - (first.box.bottom - first.box.top);
    if (room < 0) return false;
    const inset = Math.min(height * COMFORT.top, room);
    const land = Math.max(inset, Math.min(height * LAND, limit - (bottom - top)));
    anchor = { block: first.block, top: scroller.scrollTop + first.block.getBoundingClientRect().top };
    if (followMove(top, height).kind === 'stay' && bottom <= limit) return true;
    // Undo removes the highlight while its paragraph stays mounted.
    return glide(() => (targets.has(id) && first.block.isConnected
      ? scroller.scrollTop + inView(first) - land : null), resuming);
  }

  /** For a passage taller than the viewport, hold the ink already down
   * until the remaining lines have been brought into view and drawn. */
  async function show(mark: Waiting & { boxes: PaintedBox[] }, current: { from: number | null }) {
    const { id } = mark;
    waiting.delete(id);
    const resuming = revisit === id;
    if (resuming) revisit = null;
    const active = () => !disposed && tour === current && targets.has(id);
    const held: Array<() => void> = [];
    let boxes = mark.boxes;
    let index = 0;
    try {
      while (active() && index < boxes.length) {
        if (!await approach(id, boxes[index], boxes[boxes.length - 1], resuming) || !active()) return;
        const live = painter()?.boxesOf(id) ?? [];
        // A rewrap invalidates the count of lines already drawn.
        if ((index && live.length !== boxes.length) || !live[index] || !visible([live[index]])) return;
        boxes = live;
        current.from = mark.top;
        if (resuming) break;
        // A resize or the scroll limit can put the line below its target.
        // Reduced motion fades the full passage without extra scroll jumps.
        const bottom = inkBoundary();
        let end = reduceMotion() ? boxes.length : index;
        while (end < boxes.length && lineBottom(boxes[end]) <= bottom + 1) end += 1;
        if (end === index) return;
        if (!await draw(id, boxes.slice(index, end), 'stroke', end < boxes.length ? held : undefined)) return;
        index = end;
      }
    } finally {
      // The permanent band is already painted under the ink.
      release(id);
      for (const remove of held) remove();
    }
    if (active()) await Promise.race([wait(STAY_MS), nextSignal()]);
  }

  /** Highlights made together are drawn in the order of the text, not the order they came in: waits until they stop coming. */
  async function gather() {
    if (!waiting.size) return;
    const began = performance.now();
    for (let count = -1; count !== waiting.size && following() && !disposed && performance.now() - began < GATHER_MAX_MS;) {
      count = waiting.size;
      await Promise.race([wait(GATHER_MS), nextSignal()]);
    }
  }

  async function play() {
    if (playing) return;
    playing = true;
    try {
      if (!revisit) await gather();
      while (!disposed && following()) {
        const marks = await placed();
        if (disposed || !following()) break;
        const current = tour ?? (marks.length ? beginTour() : null);
        const { next, passed } = nextInOrder(marks, current?.from ?? null);
        for (const mark of passed) {
          waiting.delete(mark.id);
          quietly(mark.id, mark.boxes);
        }
        if (next && current) await show(next, current);
        else if (more || waiting.size) {
          // The agent is still answering: the view stays on its last highlight until the next.
          // One that came in while the others were measured is already waiting, its signal gone.
          if (!waiting.size) await nextSignal();
          if (waiting.size) await gather();
        } else {
          targets.clear();
          available(false);
          endTour();
          break;
        }
      }
    } finally {
      playing = false;
      // Highlights that arrived as the tour ended start the next one.
      if (!disposed && waiting.size && following()) void play();
    }
  }

  /** Ends the tour at once: the view stays where the reader put it and every highlight is shown. */
  function stop() {
    cancelAnimationFrame(glideFrame);
    glideFrame = 0;
    glideEnd?.(false);
    for (const strokes of drawing.values()) for (const stroke of strokes) stroke.cancel();
    for (const id of waiting) release(id);
    waiting.clear();
    endTour();
    signal();
  }

  return {
    add(id: string) {
      if (disposed) return;
      if (!more) targets.clear();
      targets.add(id);
      available(true);
      more = true;
      if (!following()) {
        void painted(id).then(boxes => quietly(id, boxes));
        return;
      }
      waiting.add(id);
      signal();
      void play();
    },
    remove(id: string) {
      if (disposed || !targets.delete(id)) return;
      if (waiting.delete(id)) release(id);
      if (revisit === id) revisit = null;
      for (const stroke of drawing.get(id) ?? []) stroke.cancel();
      if (targets.size) return;
      available(false);
      stop();
    },
    /** The agent's answer has ended: no more highlights come in it. */
    close() {
      more = false;
      signal();
    },
    resume() {
      const latest = [...targets].at(-1);
      if (disposed || !latest || !following()) return;
      if (!tour) beginTour();
      revisit = latest;
      waiting.add(latest);
      signal();
      void play();
    },
    stop,
    dispose() {
      disposed = true;
      stop();
      available(false);
      scroller.removeEventListener('scroll', onScroll);
      inks.forEach(ink => ink.remove());
      inks.clear();
    },
  };
}
