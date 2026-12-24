import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setCardsCovered, trackVisibleTime } from './visible-time.ts';

function view(hidden = false) {
  const visibility = Object.assign(new EventTarget(), { hidden });
  let time = 0;
  const reported: number[] = [];
  const tracker = trackVisibleTime(visibility, seconds => reported.push(seconds), () => time);
  return {
    tracker, reported,
    advance(milliseconds: number) { time += milliseconds; },
    hide(value: boolean) {
      visibility.hidden = value;
      visibility.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('a minute in a hidden tab adds no reading time', () => {
  const v = view();
  v.tracker.setInView(true);
  v.advance(2000);
  v.hide(true);
  v.advance(60_000);
  v.hide(false);
  v.advance(3000);
  v.tracker.setInView(false);
  assert.deepEqual(v.reported, [5]);
  v.tracker.stop();
  assert.deepEqual(v.reported, [5]);
});

test('a card first seen in a hidden tab starts timing only in the foreground', () => {
  const v = view(true);
  v.tracker.setInView(true);
  v.advance(30_000);
  v.hide(false);
  v.advance(1250);
  v.tracker.stop();
  assert.deepEqual(v.reported, [1.25]);
});

test('leaving the viewport while hidden flushes once and does not resume off screen', () => {
  const v = view();
  v.tracker.setInView(true);
  v.advance(2000);
  v.hide(true);
  v.advance(20_000);
  v.tracker.setInView(false);
  v.hide(false);
  v.advance(5000);
  v.tracker.stop();
  assert.deepEqual(v.reported, [2]);
});

test('time under the privacy dialog adds no reading time, and the stretch goes on once it closes', (t) => {
  t.after(() => setCardsCovered(false));
  const v = view();
  v.tracker.setInView(true);
  v.advance(2000);
  setCardsCovered(true);
  v.advance(30_000);
  assert.deepEqual(v.reported, [], 'the dialog does not end the stretch');
  setCardsCovered(false);
  v.advance(1000);
  v.tracker.setInView(false);
  assert.deepEqual(v.reported, [3]);
});

test('every card under the dialog waits for it to close, also one that comes into view under it', (t) => {
  t.after(() => setCardsCovered(false));
  const onScreen = view();
  onScreen.tracker.setInView(true);
  setCardsCovered(true);
  const arriving = view();
  arriving.tracker.setInView(true);
  for (const v of [onScreen, arriving]) {
    v.advance(10_000);
    v.hide(true);
    v.hide(false);
    v.advance(5000);
  }
  setCardsCovered(false);
  onScreen.advance(2500);
  arriving.advance(1500);
  onScreen.tracker.stop();
  arriving.tracker.stop();
  assert.deepEqual(onScreen.reported, [2.5]);
  assert.deepEqual(arriving.reported, [1.5]);
});

test('a card the dialog covered reports nothing while the feed it leaves with plays its exit', (t) => {
  t.after(() => setCardsCovered(false));
  const v = view();
  v.tracker.setInView(true);
  setCardsCovered(true);
  v.advance(20_000);
  setCardsCovered(false, { leaving: true });
  v.advance(300);
  v.tracker.stop();
  assert.deepEqual(v.reported, [], 'no skip and no dwell for a card the reader never saw');

  // Also through a tab switch, or a change of how much of it is in view, during the exit.
  const read = view();
  read.tracker.setInView(true);
  read.advance(4000);
  setCardsCovered(true);
  read.advance(20_000);
  setCardsCovered(false, { leaving: true });
  read.hide(true);
  read.hide(false);
  read.tracker.setInView(false);
  read.tracker.setInView(true);
  read.advance(300);
  read.tracker.stop();
  assert.deepEqual(read.reported, [4], 'a card read before the dialog keeps what it had, and nothing more');
});

test('after the feed left, the next cards count as usual, and a leaving card covered again counts once the dialog is answered', (t) => {
  t.after(() => setCardsCovered(false));
  const leaving = view();
  leaving.tracker.setInView(true);
  setCardsCovered(true);
  setCardsCovered(false, { leaving: true });
  const next = view();
  next.tracker.setInView(true);
  next.advance(1500);
  next.tracker.stop();
  assert.deepEqual(next.reported, [1.5], 'a card tracked after the feed left');

  // The reader comes back while the feed is still on screen, and the dialog opens over it again.
  setCardsCovered(true);
  leaving.advance(10_000);
  setCardsCovered(false);
  leaving.advance(2000);
  leaving.tracker.stop();
  assert.deepEqual(leaving.reported, [2]);
});

test('lifting a cover that is not there changes nothing', () => {
  const v = view();
  v.tracker.setInView(true);
  setCardsCovered(false, { leaving: true });
  v.advance(2000);
  v.tracker.stop();
  assert.deepEqual(v.reported, [2], 'navigating away without the dialog counts as it does on main');
});

test('returning to a card starts a separate interval and repeated observations do not reset it', () => {
  const v = view();
  v.tracker.setInView(true);
  v.advance(1000);
  v.tracker.setInView(true);
  v.advance(1000);
  v.tracker.setInView(false);
  v.advance(10_000);
  v.tracker.setInView(true);
  v.advance(3000);
  v.tracker.stop();
  v.hide(true);
  v.advance(10_000);
  v.hide(false);
  v.tracker.stop();
  assert.deepEqual(v.reported, [2, 3]);
});

function persistedView(t: TestContext, hidden = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const visibility = Object.assign(new EventTarget(), { hidden });
  const reported: number[] = [];
  const viewed: string[] = [];
  const tracker = trackVisibleTime(visibility, seconds => reported.push(seconds), Date.now, () => viewed.push('paper'));
  t.after(() => { tracker.stop(); setCardsCovered(false); });
  return {
    tracker, reported, viewed,
    advance: (milliseconds: number) => t.mock.timers.tick(milliseconds),
    hide(value: boolean) {
      visibility.hidden = value;
      visibility.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

test('a visible paper is remembered before shutdown without ending its dwell interval', t => {
  const v = persistedView(t);
  v.tracker.setInView(true);
  v.advance(100);
  assert.deepEqual(v.viewed, [], 'a tenth of a second is not yet a view');
  v.advance(1);
  assert.deepEqual(v.viewed, ['paper'], 'the view survives even if no cleanup runs');
  assert.deepEqual(v.reported, [], 'remembering the view does not report a skip or dwell');
  v.advance(1899);
  v.tracker.setInView(true);
  v.tracker.stop();
  assert.deepEqual(v.reported, [2]);
  assert.deepEqual(v.viewed, ['paper']);
});

test('remembering a view combines foreground stretches and excludes hidden time', t => {
  const v = persistedView(t, true);
  v.tracker.setInView(true);
  v.advance(60000);
  assert.deepEqual(v.viewed, []);
  v.hide(false);
  v.advance(60);
  v.hide(true);
  v.advance(60000);
  assert.deepEqual(v.viewed, []);
  v.hide(false);
  v.advance(40);
  assert.deepEqual(v.viewed, []);
  v.advance(1);
  assert.deepEqual(v.viewed, ['paper']);
  v.advance(99);
  v.tracker.stop();
  assert.deepEqual(v.reported, [0.2]);
});

test('covered and departing cards cannot become viewed while their timers wait', t => {
  const v = persistedView(t);
  setCardsCovered(true);
  v.tracker.setInView(true);
  v.advance(1000);
  assert.deepEqual(v.viewed, []);
  setCardsCovered(false);
  v.advance(60);
  setCardsCovered(true);
  v.advance(1000);
  assert.deepEqual(v.viewed, []);
  setCardsCovered(false, { leaving: true });
  v.advance(1000);
  assert.deepEqual(v.viewed, []);
  v.tracker.stop();
  assert.deepEqual(v.reported, [0.06]);
});

test('a view checkpoint is cancelled on exit and starts again on a new visit', t => {
  const v = persistedView(t);
  v.tracker.setInView(true);
  v.advance(100);
  v.tracker.setInView(false);
  v.advance(1000);
  assert.deepEqual(v.viewed, []);
  v.tracker.setInView(true);
  v.advance(101);
  assert.deepEqual(v.viewed, ['paper']);
  v.tracker.setInView(false);
  v.advance(1000);
  v.tracker.setInView(true);
  v.advance(50);
  v.tracker.stop();
  v.advance(1000);
  assert.deepEqual(v.viewed, ['paper'], 'a stopped tracker has no pending checkpoint');
  assert.deepEqual(v.reported, [0.1, 0.101, 0.05]);
});
