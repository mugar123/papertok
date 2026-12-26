import '../../../tests/dom/dom-environment.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createArrivals, followMove, glideAt, glidePlan, nextInOrder, strokeDuration, strokePlan } from './agent-arrivals.ts';

test('one stroke follows reading order at constant ink speed with a pause between lines', () => {
  const [a, b, c] = strokePlan([600, 600, 300]);
  const ms = (interval: number) => Math.round(interval * strokeDuration(3));
  assert.equal(a.from, 0);
  assert.equal(c.to, 1);
  assert.equal(ms(b.from - a.to), 120);
  assert.equal(ms(c.from - b.to), 120);
  assert.deepEqual([a, b, c].map(line => ms(line.to - line.from)), [320, 320, 160]);
  assert.deepEqual(strokePlan([420]), [{ from: 0, to: 1 }]);
  assert.deepEqual(strokePlan([0, 100])[0], { from: 0, to: 0 });
  const many = strokePlan(Array(60).fill(100));
  assert.ok(many.every((line, i) => line.from < line.to && (i === 0 || many[i - 1].to < line.from)));
  assert.equal(many.at(-1)?.to, 1);
});

test('one line lasts 720ms and a long passage takes at most 1.6s', () => {
  assert.deepEqual([1, 2, 3, 40].map(strokeDuration), [720, 880, 1040, 1600]);
});

test('a visible line near the top stays put and distant lines land 30% of the way down', () => {
  const viewport = 800;
  assert.deepEqual(followMove(300, viewport), { kind: 'stay' });
  assert.deepEqual(followMove(900, viewport), { kind: 'glide', by: 660 });
  assert.deepEqual(followMove(-200, viewport), { kind: 'glide', by: -440 });
  assert.deepEqual(followMove(40, viewport), { kind: 'stay' });
  assert.deepEqual(followMove(700, viewport), { kind: 'glide', by: 460 });
});

test('a glide takes 600ms plus 600ms for the square root of the screens it crosses', () => {
  const viewport = 800;
  assert.deepEqual(glidePlan(0, 800, viewport), { start: 0, duration: 1200 });
  assert.deepEqual(glidePlan(4000, 800, viewport), { start: 4000, duration: 1800 });
});

test('long glides start at the current position in either direction and keep a bounded easing clock', () => {
  const viewport = 800;
  assert.equal(glidePlan(0, 30_000, viewport).start, 0);
  assert.equal(glidePlan(30_000, 0, viewport).start, 30_000);
  assert.ok(glidePlan(0, 800_000, viewport).duration <= 6000);
  assert.equal(glidePlan(0, 9600, viewport).start, 0);
});

test('a glide sets off and arrives gently, and is at most about one and a half times its average speed', () => {
  assert.equal(glideAt(0), 0);
  assert.equal(glideAt(1), 1);
  assert.ok(Math.abs(glideAt(0.5) - 0.5) < 1e-9);
  assert.ok(glideAt(0.1) < 0.1 / 2);
  assert.ok(1 - glideAt(0.9) < 0.1 / 2);
  for (let t = 0; t < 1; t += 0.01) {
    const speed = (glideAt(t + 0.01) - glideAt(t)) / 0.01;
    assert.ok(speed >= 0 && speed < 1.6, `speed ${speed} at ${t}`);
  }
});

test('the tour takes the highlights in the order of the text, whatever order they came in', () => {
  const results = { id: 'results', top: 6000, left: 0 };
  const abstract = { id: 'abstract', top: 400, left: 0 };
  const method = { id: 'method', top: 3000, left: 0 };
  assert.deepEqual(nextInOrder([results, abstract, method], null), { next: abstract, passed: [] });
  // Once the method is drawn, an abstract that comes in late is behind: it is shown without a
  // stroke, and the results come next.
  assert.deepEqual(nextInOrder([results, abstract], 3000), { next: results, passed: [abstract] });
  // On one line, left before right, and the line just drawn is still ahead of the eye.
  const right = { id: 'right', top: 3000, left: 300 };
  const left = { id: 'left', top: 3000, left: 20 };
  assert.deepEqual(nextInOrder([right, left], 3000.5), { next: left, passed: [] });
  assert.deepEqual(nextInOrder([], 3000), { next: null, passed: [] });
});

/**
 * Resize observers as the tour makes them, each with the nodes it observes. `grow` calls those
 * that observe something in its scroller, as a browser would; a disconnected one hears nothing
 * until it observes again.
 */
const observers = new Set<{ targets: Set<Element>; changed: () => void }>();
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: class {
    readonly entry: { targets: Set<Element>; changed: () => void };
    constructor(changed: () => void) {
      this.entry = { targets: new Set(), changed: () => changed() };
    }
    observe(target: Element) {
      this.entry.targets.add(target);
      observers.add(this.entry);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
      if (!this.entry.targets.size) observers.delete(this.entry);
    }
    disconnect() {
      this.entry.targets.clear();
      observers.delete(this.entry);
    }
  },
});
const watching = (scroller: Element) => [...observers].filter(({ targets }) => [...targets].some(target => scroller.contains(target)));

/**
 * A paper 10,000px tall in a view 800px tall. Each highlight is one line at a given height in
 * the text; the test DOM has no layout, so the scroller and the blocks say where they are. The
 * view's own moves announce themselves as a browser's do, after the move; the reader's scroll is
 * announced before the tour can move again, as a browser dispatches scroll events before
 * animation frames.
 */
function paper(pixelRatio = 1, viewport = 800) {
  const scroller = document.createElement('div');
  document.body.append(scroller);
  let top = 0;
  let height = 10_000;
  const views: number[] = [];
  Object.defineProperties(scroller, {
    clientHeight: { value: viewport },
    scrollHeight: { get: () => height },
    scrollTop: {
      get: () => top,
      set(value: number) {
        top = Math.round(Math.min(Math.max(0, value), height - viewport) * pixelRatio) / pixelRatio;
        views.push(top);
        setTimeout(() => scroller.dispatchEvent(new window.Event('scroll')), 1);
      },
    },
  });
  const rect = (y: number, tall: number) => ({ x: 0, y, left: 0, top: y, right: 600, bottom: y + tall, width: 600, height: tall, toJSON: () => ({}) });
  scroller.getBoundingClientRect = () => rect(0, viewport);
  const blocks = new Map<string, HTMLElement>();
  const places = new Map<string, number>();
  const at = (id: string, y: number) => {
    const block = document.createElement('p');
    block.dataset.passage = id;
    places.set(id, y);
    block.getBoundingClientRect = () => (block.isConnected ? rect(places.get(id)! - top, 24) : rect(0, 0));
    scroller.append(block);
    blocks.set(id, block);
  };
  /**
   * The text grows by `by` px at `y`, as a figure that loads. Above the view WebKit moves the
   * view along (scroll anchoring); its resize observers hear of it first, or the scroll event
   * comes first (`scrollFirst`), which the tour must take the same way.
   */
  const grow = (y: number, by: number, { scrollFirst = false, resizeFirst = false } = {}) => {
    height += by;
    for (const [id, place] of places) if (place >= y) places.set(id, place + by);
    const anchored = y < top;
    if (resizeFirst) for (const { changed } of watching(scroller)) changed();
    if (anchored) {
      top += by;
      views.push(top);
    }
    if (anchored && scrollFirst) scroller.dispatchEvent(new window.Event('scroll'));
    if (!resizeFirst) for (const { changed } of watching(scroller)) changed();
    if (anchored && !scrollFirst) setTimeout(() => scroller.dispatchEvent(new window.Event('scroll')), 1);
  };
  const released: string[] = [];
  const painter = {
    boxesOf: (id: string) => {
      const block = blocks.get(id);
      return block ? [{ block, box: { left: 0, top: 0, right: 500, bottom: 24 }, order: -4, color: 'yellow' }] : [];
    },
    release: (id: string) => { if (!released.includes(id)) released.push(id); },
  };
  /** The reader moves the view; its scroll event comes at once, or after what runs next (`later`). */
  const reader = (y: number, { later = false } = {}) => {
    top = y;
    views.push(y);
    if (later) setTimeout(() => scroller.dispatchEvent(new window.Event('scroll')), 1);
    else scroller.dispatchEvent(new window.Event('scroll'));
  };
  return { scroller, at, painter, released, views, reader, grow, blocks };
}

/**
 * WAAPI as far as the strokes use it: a `finished` that settles after the duration, or rejects
 * when cancelled. Track where strokes draw and let tests advance the tour’s clock.
 */
function animations(t: TestContext) {
  // The tour uses performance.now(), and jsdom schedules frames on an interval.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Math.ceil(performance.now()) });
  t.mock.method(performance, 'now', Date.now);

  // Advance in steps shorter than a frame, with a turn for scroll events and promises.
  async function advance(ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += 4) {
      t.mock.timers.tick(Math.min(4, ms - elapsed));
      await setImmediate();
    }
  }

  async function until(done: () => boolean, ms = 12_000) {
    for (const started = Date.now(); !done(); await advance(20)) {
      if (Date.now() - started > ms) throw new Error('timed out');
    }
  }

  const prototype = window.HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, 'animate');
  const stroked: Element[] = [];
  Object.defineProperty(prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement, frames: Keyframe[], options: { duration?: number }) {
      if (frames.some(frame => 'transform' in frame) && this.parentElement) stroked.push(this.parentElement);
      let reject: (reason: unknown) => void = () => {};
      const finished = new Promise((resolve, fail) => {
        reject = fail;
        setTimeout(resolve, options.duration ?? 0);
      });
      finished.catch(() => {});
      // Settle drying strokes so they release resize listeners before the clock resets.
      const cancel = () => reject(new Error('cancelled'));
      t.after(cancel);
      return { finished, cancel };
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(prototype, 'animate', original);
    else Reflect.deleteProperty(prototype, 'animate');
  });
  return { stroked, until, advance };
}

test('out-of-order highlights draw down the paper and leave the reader at the last passage', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released, views } = paper();
  t.after(() => scroller.remove());
  at('results', 2400);
  at('abstract', 400);
  at('method', 1400);
  const tours: boolean[] = [];
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: active => tours.push(active) });
  t.after(() => arrivals.dispose());
  for (const id of ['results', 'abstract', 'method']) arrivals.add(id);
  arrivals.close();
  await until(() => tours.length === 2);
  assert.deepEqual(released, ['abstract', 'method', 'results']);
  assert.equal(views.at(-1), 2160);
  assert.ok(views.every((top, i) => i === 0 || (top >= views[i - 1] && top - views[i - 1] <= 160)));
  assert.deepEqual(tours, [true, false]);
  // Its own moves are not taken for the reader's.
  assert.equal(lost, 0);
});

test('removing a destination during its glide does not finish travelling to the deleted mark', async t => {
  const { stroked, until } = animations(t);
  const { scroller, at, painter, released, views, blocks } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  at('method', 4000);
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => true, reduceMotion: () => false,
    lost() {}, touring() {},
  });
  t.after(() => arrivals.dispose());
  arrivals.add('abstract');
  arrivals.add('method');
  await until(() => released.includes('abstract') && views.length >= 4);
  const stopped = scroller.scrollTop;
  assert.ok(stopped > 0 && stopped < 3000);
  arrivals.remove('method');
  await until(() => released.includes('method'));
  assert.equal(scroller.scrollTop, stopped);
  assert.equal(stroked.includes(blocks.get('method')!), false);
  // A later tool call in the same answer still has a destination.
  at('results', 5100);
  arrivals.add('results');
  await until(() => released.includes('results'));
  assert.ok(scroller.scrollTop > 4000);
});

test('the reader scrolling during a glide ends the tour at once: the rest is just there and the view stays put', async (t) => {
  const { advance, until } = animations(t);
  const { scroller, at, painter, released, views, reader } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  at('method', 1400);
  at('results', 2400);
  let following = true;
  const tours: boolean[] = [];
  const arrivals = createArrivals({
    painter: () => painter,
    scroller,
    following: () => following,
    reduceMotion: () => false,
    // As the viewer does: the reader has the view, and the tour stops.
    lost: () => { following = false; arrivals.stop(); },
    touring: active => tours.push(active),
  });
  t.after(() => arrivals.dispose());
  for (const id of ['abstract', 'method', 'results']) arrivals.add(id);
  // The abstract is drawn where it is; the view then sets off for the method.
  await until(() => released.length === 1 && views.length >= 5);
  const taken = views.at(-1)! + 50;
  reader(taken);
  await until(() => released.length === 3, 200);
  assert.deepEqual([...released].sort(), ['abstract', 'method', 'results']);
  assert.deepEqual(tours, [true, false]);
  // Completing the answer must leave the reader in control.
  arrivals.close();
  await advance(1500);
  assert.equal(views.at(-1), taken);
  assert.equal(scroller.scrollTop, taken);
});

test('a figure that loads above the view during a glide moves the tour along with it, not off it', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released, views, grow } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  at('method', 1400);
  at('results', 2400);
  const tours: boolean[] = [];
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: active => tours.push(active) });
  t.after(() => arrivals.dispose());
  for (const id of ['abstract', 'method', 'results']) arrivals.add(id);
  arrivals.close();
  await until(() => released.length === 1 && views.length >= 5);
  grow(0, 300);
  await until(() => tours.length === 2);
  assert.equal(lost, 0);
  assert.deepEqual(released, ['abstract', 'method', 'results']);
  // The results moved down with the text and are still brought 30% of the way down, and the
  // view never stepped back up on the way: the glide went on from where WebKit put the view.
  assert.equal(views.at(-1), 2460);
  assert.ok(views.every((top, i) => i === 0 || top >= views[i - 1]));
});

test('a figure that loads between the view and the next highlight still brings it into view, drawn', async (t) => {
  const { stroked, until } = animations(t);
  const { scroller, at, painter, released, views, grow, blocks } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  at('method', 3000);
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  for (const id of ['abstract', 'method']) arrivals.add(id);
  arrivals.close();
  await until(() => released.length === 1 && views.length >= 5);
  // Below the view: WebKit leaves the view where it is, and the method moves 700px down.
  grow(2000, 700);
  await until(() => released.length === 2);
  assert.equal(lost, 0);
  assert.equal(Math.max(...views), 3460);
  assert.ok(stroked.includes(blocks.get('method')!));
});

test('a tour starting mid-paper never scrolls back for an earlier or already visible highlight', async t => {
  const { stroked, until } = animations(t);
  fastFrames(t);
  const { scroller, at, painter, released, views, reader, blocks } = paper();
  t.after(() => scroller.remove());
  reader(3000);
  at('earlier', 2400);
  at('visible', 3012);
  at('next', 5000);
  let ended = false;
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => true, reduceMotion: () => false,
    lost() {}, touring(active) { ended = !active; },
  });
  t.after(() => arrivals.dispose());
  for (const id of ['next', 'earlier', 'visible']) arrivals.add(id);
  arrivals.close();
  await until(() => ended);
  assert.deepEqual(released, ['earlier', 'visible', 'next']);
  assert.deepEqual(stroked, [blocks.get('visible'), blocks.get('next')]);
  assert.ok(views.every((top, i) => !i || top >= views[i - 1]));
  assert.equal(scroller.scrollTop, 4760);
});

test('a late layout change bringing the destination into view does not reverse a glide', async t => {
  const { until } = animations(t);
  fastFrames(t);
  const { scroller, at, painter, released, views, reader, grow } = paper();
  t.after(() => scroller.remove());
  reader(3000);
  at('method', 5000);
  let ended = false;
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => true, reduceMotion: () => false,
    lost() {}, touring(active) { ended = !active; },
  });
  t.after(() => arrivals.dispose());
  arrivals.add('method');
  arrivals.close();
  await until(() => scroller.scrollTop > 3400);
  // A figure ahead of the reading position shrinks, leaving the first
  // line on screen, closer to the top than the original landing point.
  const reading = scroller.scrollTop;
  grow(reading + 8, reading + 48 - 5000, { scrollFirst: true });
  await until(() => ended);
  assert.deepEqual(released, ['method']);
  assert.ok(views.every((top, i) => !i || top >= views[i - 1]));
  assert.equal(scroller.scrollTop, reading);
});

test('a figure that loads above the view while the tour waits for the agent is not taken for the reader', async (t) => {
  const { advance, until } = animations(t);
  const { scroller, at, painter, released, grow } = paper();
  t.after(() => scroller.remove());
  at('far', 3000);
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  await until(() => released.includes('far'));
  // No glide runs now: only the observer can tell the tour that WebKit moved the view.
  grow(1000, 300);
  await advance(50);
  assert.equal(lost, 0);
  assert.equal(scroller.scrollTop, 3060);
});

test('a highlight that leaves the page during the glide to it is not chased', async (t) => {
  const { stroked, until } = animations(t);
  const { scroller, at, painter, released, views, blocks } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  at('method', 1400);
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => {}, touring: () => {} });
  t.after(() => arrivals.dispose());
  for (const id of ['abstract', 'method']) arrivals.add(id);
  await until(() => released.length === 1 && views.length >= 5);
  // The abstract is hidden in the reader's settings, say: its blocks leave the page.
  blocks.get('method')!.remove();
  await until(() => released.includes('method'), 300);
  assert.equal(stroked.includes(blocks.get('method')!), false);
});

test('a reader\'s jump is not taken for the text growing once the text has grown while the tour waited', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released, grow, reader } = paper();
  t.after(() => scroller.remove());
  at('abstract', 400);
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('abstract');
  await until(() => released.length === 1);
  // The answer goes on and the tour waits; a figure far below the view loads.
  grow(5000, 2000);
  // A Go to with no motion: one scroll event, no wheel.
  reader(1500);
  assert.equal(lost, 1);
});

test('the text that came after the tour was set up is the text it watches', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released, grow, reader } = paper();
  t.after(() => scroller.remove());
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  // Another paper opens in the same viewer: its article arrives after the tour was set up.
  at('abstract', 400);
  arrivals.add('abstract');
  await until(() => released.length === 1);
  grow(5000, 2000);
  reader(1500);
  assert.equal(lost, 1);
});

test('the observer does not take a reader\'s move for the text growing when the two do not match', async (t) => {
  const { advance, until } = animations(t);
  const { scroller, at, painter, released, grow, reader } = paper();
  t.after(() => scroller.remove());
  at('far', 3000);
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  await until(() => released.includes('far'));
  // A Go to moves the view up; before its scroll event, a figure far below loads.
  reader(1500, { later: true });
  grow(8000, 100);
  await advance(50);
  assert.equal(lost, 1);
});

test('with reduced motion the view jumps straight to each new passage and stays on the last one', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released, views } = paper();
  t.after(() => scroller.remove());
  at('results', 6000);
  at('abstract', 400);
  at('method', 3000);
  const tours: boolean[] = [];
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => true, lost: () => {}, touring: active => tours.push(active) });
  t.after(() => arrivals.dispose());
  for (const id of ['results', 'abstract', 'method']) arrivals.add(id);
  arrivals.close();
  await until(() => tours.length === 2);
  assert.deepEqual(released, ['abstract', 'method', 'results']);
  assert.deepEqual(views, [2760, 5760]);
  assert.equal(document.querySelector('.vn-pen'), null);
  assert.equal(watching(scroller).length, 0);
  arrivals.dispose();
  assert.equal(watching(scroller).length, 0);
});

test('a highlight that arrives while the tour waits for another to be painted is drawn before the answer ends', async (t) => {
  const { until } = animations(t);
  const { scroller, at, painter, released } = paper();
  t.after(() => scroller.remove());
  at('first', 400);
  at('late', 600);
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => true, lost: () => {}, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('first');
  await until(() => released.includes('first'));
  // The next one is never painted, and while the tour waits for it the agent makes another.
  const boxesOf = painter.boxesOf;
  let asked = false;
  painter.boxesOf = (id: string) => {
    if (id !== 'unpainted') return boxesOf(id);
    if (!asked) {
      asked = true;
      arrivals.add('late');
    }
    return [];
  };
  arrivals.add('unpainted');
  // The answer is still going: only the tour itself can draw the late one now.
  await until(() => released.includes('late'), 4000);
  assert.deepEqual(released, ['first', 'unpainted', 'late']);
});


test('a distant highlight starts moving from the current view instead of cutting across the paper', async t => {
  const { until } = animations(t);
  const { scroller, at, painter, views, grow } = paper();
  t.after(() => scroller.remove());
  grow(10_000, 40_000);
  at('far', 30_000);
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => {}, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  await until(() => views.length >= 3);
  assert.ok(views[0] < 160, `the first frame jumped to ${views[0]}`);
  assert.ok(views.every((top, index) => index === 0 || Math.abs(top - views[index - 1]) <= 160));
});

test('a resize delivered before WebKit anchors the view does not stop the tour', async t => {
  const { advance, until } = animations(t);
  const { scroller, at, painter, released, grow } = paper();
  t.after(() => scroller.remove());
  at('far', 3000);
  let lost = 0;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => { lost += 1; }, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  await until(() => released.includes('far'));
  grow(1000, 300, { resizeFirst: true });
  await advance(50);
  assert.equal(lost, 0);
  assert.equal(scroller.scrollTop, 3060);
});

test('Follow resumes from the readers current position even before another highlight arrives', async t => {
  const { advance, until } = animations(t);
  const { scroller, at, painter, released, reader, views } = paper();
  t.after(() => scroller.remove());
  at('first', 400);
  at('last', 2400.4);
  let following = true;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => following, reduceMotion: () => false, lost: () => { following = false; arrivals.stop(); }, touring: () => {} });
  t.after(() => arrivals.dispose());
  arrivals.add('first');
  await until(() => released.includes('first'));
  reader(800);
  arrivals.add('last');
  await until(() => released.includes('last'));
  following = true;
  const resumed = views.length;
  arrivals.resume();
  await until(() => scroller.scrollTop === 2160);
  assert.ok(views.slice(resumed).every((top, index, list) => Math.abs(top - (index ? list[index - 1] : 800)) <= 160));
  arrivals.close();
  await advance(1200);
  assert.equal(scroller.scrollTop, 2160);
});

test('explicit Follow can glide back to the last saved mark and leaves it in sight', async t => {
  const { until } = animations(t);
  fastFrames(t);
  const { scroller, at, painter, views, reader, released } = paper();
  t.after(() => scroller.remove());
  at('last', 1700);
  reader(5000);
  let following = false;
  let canFollow = false;
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => following, reduceMotion: () => false,
    lost: () => { following = false; arrivals.stop(); }, touring: () => {},
    available: available => { canFollow = available; },
  });
  t.after(() => arrivals.dispose());
  arrivals.add('last');
  arrivals.close();
  await until(() => released.includes('last'));
  assert.equal(canFollow, true);
  const resumed = views.length;
  following = true;
  arrivals.resume();
  await until(() => !canFollow);
  assert.equal(scroller.scrollTop, 1460);
  assert.ok(views.slice(resumed).every((top, index, list) => {
    const previous = index ? list[index - 1] : 5000;
    return top <= previous && previous - top <= 160;
  }), 'Only an explicit Follow brings an earlier highlight back into view');
  reader(700);
  assert.equal(canFollow, false, 'scrolling after completion does not resurrect Follow');
});

test('a long tour crosses the whole paper without skipping over a delayed frame', async t => {
  const { until } = animations(t);
  const requestFrame = globalThis.requestAnimationFrame;
  let frames = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => requestFrame(now => {
    frames += 1;
    callback(now + (frames >= 5 ? 2000 : 0));
  }));
  const { scroller, at, painter, views, grow } = paper();
  t.after(() => scroller.remove());
  grow(10_000, 20_000);
  at('far', 20_000);
  let ended = false;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => {}, touring: active => { ended = !active; } });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  arrivals.close();
  await until(() => ended);
  assert.equal(scroller.scrollTop, 19_760);
  assert.ok(views.every((top, index) => Math.abs(top - (index ? views[index - 1] : 0)) <= 160), 'every movement remains within a fifth of the viewport');
});

function fastFrames(t: TestContext, stepMs = 16) {
  const scheduled = new Map<number, ReturnType<typeof setTimeout>>();
  let next = 0;
  let now = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++next;
    scheduled.set(id, setTimeout(() => {
      scheduled.delete(id);
      now += stepMs;
      callback(now);
    }, 1));
    return id;
  });
  t.mock.method(globalThis, 'cancelAnimationFrame', (id: number) => {
    clearTimeout(scheduled.get(id));
    scheduled.delete(id);
  });
  t.after(() => { for (const timer of scheduled.values()) clearTimeout(timer); });
}

test('fractional layout changes near the end of a glide never step up a pixel', async t => {
  const { until } = animations(t);
  fastFrames(t, 1000 / 165);
  const { scroller, at, painter, views, blocks } = paper();
  t.after(() => scroller.remove());
  at('method', 620);
  const line = blocks.get('method')!;
  const rect = line.getBoundingClientRect;
  let shift = 0;
  // The target moves by less than a pixel per frame as the layout settles.
  line.getBoundingClientRect = () => {
    const box = rect();
    return new window.DOMRect(box.left, box.top - shift, box.width, box.height);
  };
  scroller.addEventListener('scroll', () => {
    if (scroller.scrollTop > 375) shift += .75;
  });
  let ended = false;
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => true, reduceMotion: () => false,
    lost() {}, touring(active) { ended = !active; },
  });
  t.after(() => arrivals.dispose());
  arrivals.add('method');
  arrivals.close();
  await until(() => ended);
  assert.ok(shift > 0);
  assert.ok(views.every((top, i) => !i || top >= views[i - 1]));
});

test('the last scroll step settles at the nearest physical pixel even below 100% zoom', async t => {
  const { until } = animations(t);
  fastFrames(t);
  for (const zoom of [.8, .4]) {
    const { scroller, at, painter, views, released } = paper(zoom);
    t.after(() => scroller.remove());
    at('far', 2400.6);
    let ended = false;
    const arrivals = createArrivals({
      painter: () => painter, scroller, following: () => true,
      reduceMotion: () => false, lost() {}, touring(active) { ended = !active; },
    });
    t.after(() => arrivals.dispose());
    arrivals.add('far');
    arrivals.close();
    await until(() => ended || views.length > 500, 6000);
    assert.deepEqual(released, ['far'], `the mark at ${zoom}x must not wait for an impossible scroll offset`);
    assert.ok(ended);
    assert.ok(Math.abs(Math.max(...views) - 2160.6) <= .5 / zoom);
    assert.equal(scroller.scrollTop, Math.max(...views));
    arrivals.dispose();
  }
});

test('a hundred-screen glide slows down before reaching the last passage after its easing clock ends', async t => {
  const { until } = animations(t);
  fastFrames(t);
  const { scroller, at, painter, views, grow, reader } = paper();
  t.after(() => scroller.remove());
  grow(10_000, 90_000);
  at('far', 80_400);
  reader(160);
  let ended = false;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => true, reduceMotion: () => false, lost: () => {}, touring: active => { ended = !active; } });
  t.after(() => arrivals.dispose());
  arrivals.add('far');
  arrivals.close();
  await until(() => ended);
  assert.equal(scroller.scrollTop, 80_160);
  const tail = views.slice(-12);
  const speeds = tail.slice(1).map((top, index) => top - tail[index]);
  assert.ok(speeds.slice(-4).every(speed => speed <= 8), `the final frames still moved ${speeds.slice(-4).join(', ')} pixels`);
  assert.ok(speeds[0] > speeds.at(-2)!, 'the capped tail decelerates before its final frame');
});

test('opening a document without a running annotation tour does not measure its scroll height', () => {
  const scroller = document.createElement('div');
  let reads = 0;
  Object.defineProperty(scroller, 'scrollHeight', { get() { reads++; return 10_000; } });
  const arrivals = createArrivals({ painter: () => null, scroller, following: () => true, reduceMotion: () => false, lost() {}, touring() {} });
  assert.equal(reads, 0);
  arrivals.dispose();
});

test('the stroke stays in the text without a floating pointer while gathering, marking or scrolling', async t => {
  const { until } = animations(t);
  fastFrames(t);
  const { scroller, at, painter, released, views } = paper();
  t.after(() => scroller.remove());
  at('first', 180);
  at('next', 4000);
  let follows = true;
  const arrivals = createArrivals({ painter: () => painter, scroller, following: () => follows, reduceMotion: () => false, lost() {}, touring() {} });
  t.after(() => arrivals.dispose());
  const stage = [...document.body.children];
  arrivals.add('first');
  assert.equal(document.querySelector('.vn-pen'), null);
  await until(() => Boolean(scroller.querySelector('.vn-ink')));
  assert.equal(scroller.querySelector('.vn-ink')?.getAttribute('aria-hidden'), 'true');
  assert.deepEqual([...document.body.children], stage);
  await until(() => released.includes('first'));
  arrivals.add('next');
  await until(() => views.length >= 5);
  assert.deepEqual([...document.body.children], stage);
  assert.equal(document.querySelector('.vn-pen'), null);
  follows = false;
  arrivals.stop();
  assert.equal(document.querySelector('.vn-pen'), null);
  const position = scroller.scrollTop;
  await until(() => released.includes('next'));
  assert.equal(scroller.scrollTop, position);
});

test('a passage taller than the viewport draws in view before releasing the full highlight', async t => {
  const { until } = animations(t);
  const { scroller, at, painter, released, views } = paper();
  t.after(() => scroller.remove());
  at('long', 140);
  const longMark = {
    ...painter,
    boxesOf(id: string) {
      const first = painter.boxesOf(id)[0];
      return Array.from({ length: 28 }, (_, line) => ({
        ...first, box: { ...first.box, top: line * 32, bottom: line * 32 + 24 },
      }));
    },
  };
  const arrivals = createArrivals({
    painter: () => longMark, scroller, following: () => true,
    reduceMotion: () => false, lost() {}, touring() {},
  });
  t.after(() => arrivals.dispose());
  arrivals.add('long');
  await until(() => scroller.querySelectorAll('.vn-ink').length > 0);
  const visible = scroller.querySelectorAll('.vn-ink').length;
  assert.ok(visible > 0 && visible < 28, 'the rest waits for its own viewport');
  await until(() => scroller.querySelectorAll('.vn-ink').length === 28);
  assert.equal(document.querySelector('.vn-pen'), null);
  assert.ok(Math.max(...views) > 400, 'the last lines have entered the viewport');
  assert.equal(released.length, 0);
  await until(() => released.includes('long'));
  assert.equal(document.querySelector('.vn-pen'), null);
});

test('a rewrap during a stroke releases the live band and removes stale ink', async t => {
  const { until } = animations(t);
  const { scroller, at, painter, released, blocks, grow } = paper();
  t.after(() => scroller.remove());
  at('moving', 180);
  const arrivals = createArrivals({
    painter: () => painter, scroller, following: () => true,
    reduceMotion: () => false, lost() {}, touring() {},
  });
  t.after(() => arrivals.dispose());
  arrivals.add('moving');
  await until(() => Boolean(scroller.querySelector('.vn-ink')));
  Object.defineProperty(blocks.get('moving')!, 'offsetWidth', { value: 320 });
  grow(204, 48);
  await until(() => released.includes('moving'), 200);
  assert.equal(scroller.querySelector('.vn-ink'), null);
});

test('the ink clears a focused dock at 125% zoom in a short reader', async t => {
  const { until } = animations(t);
  fastFrames(t);
  // A 1130 × 325 window leaves 233px for the paper. The focused dock is
  // 40px high with a 20px bottom inset, even when scrolling would hide it.
  const { scroller, at, painter, released } = paper(1.25, 233);
  const dock = document.createElement('div');
  dock.className = 'pdf-dock-root';
  Object.defineProperties(dock, { offsetTop: { value: 173 }, offsetHeight: { value: 40 } });
  scroller.after(dock);
  t.after(() => { dock.remove(); scroller.remove(); });
  at('paragraph', 1100);
  const paragraph = {
    ...painter,
    boxesOf(id: string) {
      const first = painter.boxesOf(id)[0];
      return Array.from({ length: 5 }, (_, i) => ({
        ...first, box: { ...first.box, top: i * 28, bottom: (i + 1) * 28 },
      }));
    },
  };
  const arrivals = createArrivals({
    painter: () => paragraph, scroller, following: () => true,
    reduceMotion: () => false, lost() {}, touring() {},
  });
  t.after(() => arrivals.dispose());
  arrivals.add('paragraph');
  await until(() => Boolean(scroller.querySelector('.vn-ink')));
  const lines = scroller.querySelectorAll('.vn-ink').length;
  const lastEdge = 1100 - scroller.scrollTop + lines * 28;
  assert.ok(lastEdge < dock.offsetTop);
  await until(() => released.includes('paragraph'));
  assert.ok(1100 - scroller.scrollTop + 5 * 28 < dock.offsetTop);
});

for (const viewport of [52, 92, 108]) {
  test(`a ${viewport}px reader animates only if a full line fits above the dock`, async t => {
    const { stroked: strokes, until } = animations(t);
    fastFrames(t);
    // At 2×, a 188 × 170 window leaves 92px for the paper, or 52px
    // when the tools are open. At 108px one line fits with a tighter inset.
    const { scroller, at, painter, released, views, blocks } = paper(2, viewport);
    const dock = document.createElement('div');
    dock.className = 'pdf-dock-root';
    Object.defineProperties(dock, { offsetTop: { value: viewport - 60 }, offsetHeight: { value: 40 } });
    scroller.after(dock);
    t.after(() => { dock.remove(); scroller.remove(); });
    at('line', 1100);
    const line = {
      ...painter,
      boxesOf(id: string) {
        return painter.boxesOf(id).map(box => ({ ...box, box: { ...box.box, bottom: 28 } }));
      },
    };
    const arrivals = createArrivals({
      painter: () => line, scroller, following: () => true,
      reduceMotion: () => false, lost() {}, touring() {},
    });
    t.after(() => arrivals.dispose());
    arrivals.add('line');
    await until(() => released.includes('line'));
    assert.equal(document.querySelector('.vn-pen'), null);
    if (viewport === 108) {
      assert.ok(strokes.includes(blocks.get('line')!));
      assert.ok(1100 - scroller.scrollTop + 28 + 16 <= dock.offsetTop);
    } else {
      assert.equal(strokes.length, 0, 'the ink should stay above the dock');
      assert.equal(views.length, 0, 'skip the scroll to an unreachable line');
    }
  });
}
