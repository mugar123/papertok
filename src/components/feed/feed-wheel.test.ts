import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { bindFeedWheel } from './feed-wheel.ts';

const PAGE = 700;

type Wheel = {
  deltaX?: number; momentum?: boolean; cancelable?: boolean; ctrlKey?: boolean; shiftKey?: boolean; target?: Element;
};

function setup(t: TestContext, { flag = true, reduce = false } = {}) {
  // Chromium marks the wheel events that follow a lift.
  if (flag) {
    Object.defineProperty(window.WheelEvent.prototype, 'momentum', { configurable: true, value: false });
    t.after(() => { Reflect.deleteProperty(window.WheelEvent.prototype, 'momentum'); });
  }
  const media = window.matchMedia;
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...media(query), matches: reduce }));
  const feed = document.createElement('div');
  document.body.append(feed);
  Object.defineProperty(feed, 'clientHeight', { value: PAGE });
  Object.defineProperty(feed, 'scrollHeight', { value: PAGE * 6 });
  feed.scrollTop = PAGE * 2;
  const frames: FrameRequestCallback[] = [];
  t.mock.method(globalThis, 'requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  t.mock.method(globalThis, 'cancelAnimationFrame', (id: number) => { delete frames[id - 1]; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const arrived = t.mock.fn();
  const gesture = bindFeedWheel(feed, arrived);
  t.after(() => { gesture.disconnect(); feed.remove(); });
  let now = 1000;
  function wheel(deltaY: number, { target = feed, momentum = false, ...init }: Wheel = {}) {
    now += 16;
    const event = new window.WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, 'timeStamp', { value: now });
    if (momentum) Object.defineProperty(event, 'momentum', { value: true });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  // Runs the landing a frame at a time and returns where each frame left the feed.
  function play(limit = 120) {
    const path: number[] = [];
    for (let count = 0; count < limit; count += 1) {
      const frame = frames.at(-1);
      if (!frame) break;
      frames.length -= 1;
      now += 16;
      frame(now);
      path.push(feed.scrollTop);
    }
    return path;
  }
  const drag = (delta: number, count: number, init?: Wheel) => {
    for (let index = 0; index < count; index += 1) wheel(delta, init);
  };
  const snap = () => feed.style.getPropertyValue('scroll-snap-type');
  // The wheel stops: whatever waits for that runs.
  const rest = () => t.mock.timers.runAll();
  return { feed, gesture, arrived, wheel, drag, play, snap, rest };
}

test('the paper follows the fingers and a flick lands on the next one', t => {
  const { feed, gesture, arrived, wheel, drag, play, snap } = setup(t);
  assert.equal(wheel(20), true);
  drag(20, 9);
  assert.equal(feed.scrollTop, PAGE * 2 + 200);
  assert.equal(snap(), 'none');
  assert.equal(gesture.busy, true);
  // The first momentum event is the drag's last step.
  assert.equal(wheel(20, { momentum: true }), true);
  assert.equal(feed.scrollTop, PAGE * 2 + 220);
  const path = play();
  assert.equal(path.at(-1), PAGE * 3);
  assert.ok(path.every((top, index) => top >= (path[index - 1] ?? PAGE * 2 + 220) && top <= PAGE * 3), 'never back, never past');
  assert.ok(path.length * 16 < 700, `landed in ${path.length * 16} ms`);
  assert.equal(snap(), '');
  assert.equal(gesture.busy, false);
  assert.equal(arrived.mock.callCount(), 1);
});

test('a paper dragged all the way arrives without a landing to wait for', t => {
  const { feed, arrived, drag, play, rest } = setup(t);
  drag(400, 3);
  assert.equal(feed.scrollTop, PAGE * 3);
  assert.equal(arrived.mock.callCount(), 0);
  rest();
  assert.deepEqual(play(), []);
  assert.equal(arrived.mock.callCount(), 1);
});

test('a faster lift leaves faster', t => {
  const { feed, wheel, drag, play } = setup(t);
  // The same 200 pixels, let go slowly and then quickly: how far the first frame carries.
  const first = (delta: number) => {
    const from = feed.scrollTop + 200;
    drag(delta, 200 / delta - 1);
    wheel(delta, { momentum: true });
    const carried = play(1)[0] - from;
    play();
    return carried;
  };
  const slow = first(5);
  const fast = first(50);
  assert.ok(slow > 0 && fast > slow * 1.5, `first frame: ${slow} px slow, ${fast} px fast`);
});

test('a flick back returns to the paper it started on', t => {
  const { feed, wheel, drag, play } = setup(t);
  drag(20, 10);
  drag(-10, 4);
  wheel(-10, { momentum: true });
  assert.equal(play().at(-1), PAGE * 2);
  assert.equal(feed.scrollTop, PAGE * 2);
});

test('a wheel that rests settles on the nearest paper', t => {
  const { feed, drag, play, rest, snap } = setup(t);
  drag(20, 10);
  rest();
  assert.equal(play().at(-1), PAGE * 2);
  assert.equal(snap(), '');
  drag(20, 20);
  rest();
  assert.equal(play().at(-1), PAGE * 3);
  assert.equal(feed.scrollTop, PAGE * 3);
});

test('momentum that begins after the wheel rested still carries the paper on', t => {
  const { wheel, drag, play, rest } = setup(t);
  drag(20, 10);
  rest();
  play(2);
  wheel(10, { momentum: true });
  assert.equal(play().at(-1), PAGE * 3);
});

test('one drag never passes the next paper, in either direction or at either end', t => {
  const { feed, drag, wheel, play, rest } = setup(t);
  drag(400, 5);
  assert.equal(feed.scrollTop, PAGE * 3);
  drag(-400, 9);
  assert.equal(feed.scrollTop, PAGE);
  wheel(-400, { momentum: true });
  play();
  drag(-400, 9);
  assert.equal(feed.scrollTop, 0);
  rest();
  play();
  // The last paper: six fill the feed, so the fifth offset is its end.
  feed.scrollTop = PAGE * 5 - 100;
  drag(400, 3);
  assert.equal(feed.scrollTop, PAGE * 5);
});

test('fingers that pause and go on are still one drag', t => {
  const { feed, drag, play, rest } = setup(t);
  drag(20, 20);
  rest();
  play(2);
  drag(400, 6);
  assert.equal(feed.scrollTop, PAGE * 3);
});

test('the rest of the momentum and stray pixels at the lift do not move the paper again', t => {
  const { feed, wheel, drag, play } = setup(t);
  drag(20, 10);
  wheel(20, { momentum: true });
  play(3);
  const landing = feed.scrollTop;
  assert.equal(wheel(-2), true);
  assert.equal(wheel(18, { momentum: true }), true);
  assert.equal(feed.scrollTop, landing);
  assert.equal(play().at(-1), PAGE * 3);
  assert.equal(wheel(6, { momentum: true }), true);
  assert.equal(wheel(-1, { momentum: true }), true);
  assert.equal(feed.scrollTop, PAGE * 3);
});

test('a new drag takes a landing paper where it is', t => {
  const { feed, wheel, drag, play } = setup(t);
  drag(20, 10);
  wheel(20, { momentum: true });
  const caught = play(4).at(-1)!;
  assert.ok(caught > PAGE * 2 + 220 && caught < PAGE * 3);
  drag(-10, 3);
  assert.equal(feed.scrollTop, caught - 30);
  // The paper it was landing on is where this drag starts from.
  drag(400, 6);
  assert.equal(feed.scrollTop, PAGE * 4);
});

test('a scroll that starts elsewhere keeps the feed', t => {
  const { feed, wheel, drag, play, rest, snap } = setup(t);
  drag(20, 10);
  wheel(20, { momentum: true });
  play(2);
  feed.scrollTop = PAGE * 5;
  assert.deepEqual(play(), [PAGE * 5]);
  assert.equal(snap(), '');
  // A refresh sends the feed to the top under moving fingers.
  drag(-20, 3);
  feed.scrollTop = 0;
  wheel(30);
  assert.equal(feed.scrollTop, 30);
  // The fingers stop after it: nothing pulls the feed back.
  feed.scrollTop = PAGE * 4;
  rest();
  assert.deepEqual(play(), []);
  assert.equal(feed.scrollTop, PAGE * 4);
  assert.equal(snap(), '');
});

test('a key takes the feed from a landing without the feed having moved yet', t => {
  const { feed, gesture, arrived, wheel, drag, play, snap } = setup(t);
  drag(20, 10);
  wheel(20, { momentum: true });
  const caught = play(2).at(-1)!;
  gesture.release();
  assert.deepEqual(play(), []);
  assert.equal(feed.scrollTop, caught);
  assert.equal(snap(), '');
  assert.equal(gesture.busy, false);
  assert.equal(arrived.mock.callCount(), 0);
});

test('with Reduce Motion the paper is in place at the lift', t => {
  const { feed, wheel, drag, play, snap } = setup(t, { reduce: true });
  drag(20, 10);
  wheel(20, { momentum: true });
  assert.equal(feed.scrollTop, PAGE * 3);
  assert.deepEqual(play(), []);
  assert.equal(snap(), '');
});

test('wheels that belong elsewhere stay with the browser', t => {
  const { feed, wheel, snap } = setup(t);
  const panel = document.createElement('div');
  panel.style.overflowY = 'auto';
  Object.defineProperty(panel, 'clientHeight', { value: 200 });
  Object.defineProperty(panel, 'scrollHeight', { value: 500 });
  const line = document.createElement('p');
  panel.append(line);
  feed.append(panel);
  assert.equal(wheel(20, { target: line }), false, 'a panel that can still scroll');
  assert.equal(wheel(20, { ctrlKey: true }), false, 'a pinch');
  assert.equal(wheel(20, { shiftKey: true }), false, 'a sideways wheel');
  assert.equal(wheel(5, { deltaX: 30 }), false, 'a sideways swipe');
  assert.equal(wheel(20, { cancelable: false }), false, 'a gesture the browser already scrolls');
  assert.equal(wheel(20, { momentum: true, cancelable: false }), false);
  assert.equal(feed.scrollTop, PAGE * 2);
  assert.equal(snap(), '');
  // At its end the panel hands the wheel on, as the browser chains it.
  panel.scrollTop = 300;
  assert.equal(wheel(20, { target: line }), true);
  assert.equal(feed.scrollTop, PAGE * 2 + 20);
  // A sideways slip of the fingers does not end the drag.
  assert.equal(wheel(2, { deltaX: 9 }), true);
  assert.equal(feed.scrollTop, PAGE * 2 + 20);
  // The browser took the gesture: it needs its snap.
  wheel(20, { cancelable: false });
  assert.equal(snap(), '');
});

test('a panel that contains its overscroll keeps the wheel even with nothing to scroll', t => {
  const { feed, wheel } = setup(t);
  const panel = document.createElement('div');
  panel.style.overflowY = 'auto';
  panel.style.setProperty('overscroll-behavior-y', 'contain');
  feed.append(panel);
  assert.equal(wheel(20, { target: panel }), false);
  assert.equal(feed.scrollTop, PAGE * 2);
});

test('without the momentum flag the wheel stays with the browser', t => {
  const { feed, wheel } = setup(t, { flag: false });
  assert.equal(wheel(20), false);
  assert.equal(feed.scrollTop, PAGE * 2);
});
