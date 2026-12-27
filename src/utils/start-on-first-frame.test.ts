import assert from 'node:assert/strict';
import test from 'node:test';
import { startOnFirstFrame } from './start-on-first-frame.ts';

function frames(t: test.TestContext) {
  const queued = new Map<number, FrameRequestCallback>();
  let last = 0;
  const { requestAnimationFrame: request, cancelAnimationFrame: cancel } = globalThis;
  globalThis.requestAnimationFrame = (callback) => { queued.set(++last, callback); return last; };
  globalThis.cancelAnimationFrame = (id) => { queued.delete(id); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { globalThis.requestAnimationFrame = request; globalThis.cancelAnimationFrame = cancel; });
  return { next() { const due = [...queued.values()]; queued.clear(); due.forEach(callback => callback(0)); } };
}

const element = (live?: string) => ({ dataset: live === undefined ? {} : { live } }) as HTMLElement;

test('a phase stays paused through the first rendering frame before it starts', t => {
  const frame = frames(t);
  const page = element('enter');
  startOnFirstFrame(() => page, 'leave');
  assert.equal(page.dataset.live, 'enter', 'the phase before it stays until the frame');
  frame.next();
  assert.equal(page.dataset.live, 'enter', 'other work in this frame must not spend the animation before paint');
  t.mock.timers.tick(500);
  assert.equal(page.dataset.live, 'enter', 'a delayed first paint must not be bypassed by the initial no-frame timer');
  frame.next();
  assert.equal(page.dataset.live, 'leave');
});

test('a handover called off before its frame leaves the element as it was', t => {
  const frame = frames(t);
  const reader = element();
  const stop = startOnFirstFrame(() => reader, 'hold');
  stop();
  frame.next();
  t.mock.timers.tick(1000);
  assert.equal(reader.dataset.live, undefined);
});

test('a window that stops painting does not keep the handover held for good', t => {
  frames(t);
  const tray = element();
  startOnFirstFrame(() => tray, 'hold');
  assert.equal(tray.dataset.live, undefined);
  t.mock.timers.tick(1000);
  assert.equal(tray.dataset.live, 'hold');
});

test('a window suspended between its first and second frame releases the handover', t => {
  const frame = frames(t);
  const page = element();
  startOnFirstFrame(() => page, 'reveal');
  frame.next();
  assert.equal(page.dataset.live, undefined);
  t.mock.timers.tick(2000);
  assert.equal(page.dataset.live, 'reveal');
});

test('cancelling between rendering frames cannot start an obsolete phase', t => {
  const frame = frames(t);
  const reader = element();
  const stop = startOnFirstFrame(() => reader, 'hold');
  frame.next();
  stop();
  startOnFirstFrame(() => reader, 'reveal');
  frame.next();
  assert.equal(reader.dataset.live, undefined);
  frame.next();
  assert.equal(reader.dataset.live, 'reveal');
  t.mock.timers.tick(1000);
  assert.equal(reader.dataset.live, 'reveal');
});
