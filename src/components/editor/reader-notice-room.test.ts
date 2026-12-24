import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { giveRoom, roomFor, type Box } from './reader-notice-room.ts';

const box = (left: number, right: number, top: number, bottom: number): Box => ({ left, right, top, bottom });

test('a line a notice would cover at the top of the paper begins below it, and no further', () => {
  const notice = box(540, 810, 12, 50);
  // The end of a centred title, under the notice's left part.
  assert.equal(roomFor([notice], [box(233, 609, 34, 76)], 8), 24);
  // A fraction of a pixel short would leave the line's top under the notice's edge.
  assert.equal(roomFor([notice], [box(233, 609, 34.6, 76)], 8), 24);
});

test('lines clear of every notice need no room', () => {
  const notice = box(540, 810, 12, 50);
  assert.equal(roomFor([notice], [box(233, 520, 34, 76)], 8), 0, 'beside the notice');
  assert.equal(roomFor([notice], [box(233, 900, 58, 90)], 8), 0, 'already below it');
  assert.equal(roomFor([], [box(233, 900, 34, 76)], 8), 0, 'no notice shown');
  // A line above a lower notice is not under it.
  assert.equal(roomFor([box(540, 810, 125, 189)], [box(233, 900, 34, 76)], 8), 0);
});

test('room made for one notice that brings a line under the next makes room for that one too', () => {
  const update = box(500, 800, 12, 50);
  const highlights = box(500, 800, 58, 122);
  // Under the first notice only; 18px of room would put it under the second.
  assert.equal(roomFor([update, highlights], [box(600, 700, 40, 52)], 8), 90);
});

function scrollerWith(t: TestContext, anchors = false) {
  const scroller = document.createElement('div');
  const text = document.createElement('div');
  text.setAttribute('data-reader-current', '');
  scroller.append(text);
  document.body.append(scroller);
  t.after(() => scroller.remove());
  const room = () => Number.parseFloat(scroller.style.getPropertyValue('--le-room')) || 0;
  // Laid out 100px from the window's top, below the room it is given; an engine that anchors
  // scrolling keeps the text where it was on its own.
  text.getBoundingClientRect = () => {
    const top = 100 + (anchors ? 0 : room()) - scroller.scrollTop;
    return { top, bottom: top + 2000, left: 0, right: 800, width: 800, height: 2000, x: 0, y: top, toJSON() {} };
  };
  return { scroller, textTop: () => text.getBoundingClientRect().top };
}

test('once the reader has moved into the text, room comes and goes without moving it on screen', (t) => {
  const { scroller, textTop } = scrollerWith(t);
  scroller.scrollTop = 300;
  giveRoom(scroller, 24);
  assert.equal(textTop(), -200);
  assert.equal(scroller.scrollTop, 324);
  assert.ok(scroller.hasAttribute('data-notice-room'));
  giveRoom(scroller, 0);
  assert.equal(textTop(), -200);
  assert.equal(scroller.scrollTop, 300);
  assert.ok(!scroller.hasAttribute('data-notice-room'));
});

test('at the top of the paper the text moves down by the room and back up without it', (t) => {
  const { scroller, textTop } = scrollerWith(t);
  giveRoom(scroller, 24);
  assert.equal(scroller.scrollTop, 0);
  assert.equal(textTop(), 124);
  giveRoom(scroller, 0);
  assert.equal(textTop(), 100);
});

test('an engine that already kept the text in place is not corrected twice', (t) => {
  const { scroller, textTop } = scrollerWith(t, true);
  scroller.scrollTop = 300;
  giveRoom(scroller, 24);
  assert.equal(scroller.scrollTop, 300);
  assert.equal(textTop(), -200);
});
