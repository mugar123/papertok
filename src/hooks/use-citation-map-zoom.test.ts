import '../../tests/dom/dom-environment.ts';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { cleanup, renderHook, act, fireEvent } from '@testing-library/react';
import { CITATION_MAP_FITTED, citationMapFractionAt, citationMapScrollFor, citationMapSpan, type CitationMapView } from '../utils/citation-map.ts';
import { useCitationMapZoom } from './use-citation-map-zoom.ts';

function map(t: TestContext) {
  const box = { width: 720, height: 480 };
  const reserve = { x: 0, y: 0 };
  const scroller = document.createElement('div');
  document.body.append(scroller);
  t.after(() => { cleanup(); scroller.remove(); });
  const scrollRef = { current: scroller };
  const frames = new Map<number, FrameRequestCallback>();
  let time = performance.now();
  let id = 0;
  t.mock.method(performance, 'now', () => time);
  t.mock.method(globalThis, 'requestAnimationFrame', (run: FrameRequestCallback) => {
    id += 1;
    frames.set(id, run);
    return id;
  });
  t.mock.method(globalThis, 'cancelAnimationFrame', (key: number) => frames.delete(key));
  // A running zoom previews the view on the plot it had and lays the plot out
  // once at the end, so the published view is where the map is in between.
  let view: CitationMapView = CITATION_MAP_FITTED;
  const initialProps: { enabled: boolean; reducedMotion: boolean; size: typeof box; home?: CitationMapView } = { enabled: true, reducedMotion: false, size: box };
  const hook = renderHook(({ enabled, reducedMotion, size, home = CITATION_MAP_FITTED }) => useCitationMapZoom({
    enabled, box: size, reserve, scrollRef, resetKey: 'example', home, reducedMotion, onView(next) { view = next; },
  }), { initialProps });
  function tick(ms = 16) {
    time += ms;
    act(() => {
      const queued = Array.from(frames.values());
      frames.clear();
      queued.forEach(run => run(time));
    });
    return hook.result.current;
  }
  return { ...hook, tick, scroller, frames, box, shown: () => view };
}

test('the point under an off-centre double click stays under it throughout the zoom', (t) => {
  const { result, tick, scroller, frames, box, shown } = map(t);
  const x = 138;
  const y = 90;
  const fx = citationMapFractionAt(0, x, box.width, 'x');
  const fy = citationMapFractionAt(0, y, box.height, 'y');
  fireEvent.dblClick(scroller, { clientX: x, clientY: y });
  let prior = 1;
  let moving = false;
  for (let frame = 0; frame < 20; frame += 1) {
    tick();
    const zoom = shown();
    const width = Math.round(box.width * zoom.x);
    const height = Math.round(box.height * zoom.y);
    if (zoom.x > 1 && zoom.x < 2) moving = true;
    assert.equal(scroller.hasAttribute('data-tween'), zoom.x > 1 && zoom.x < 2);
    assert.ok(zoom.x >= prior && zoom.x <= 2);
    prior = zoom.x;
    assert.ok(Math.abs(citationMapFractionAt(zoom.left, x, width, 'x') - fx) * width < 1);
    assert.ok(Math.abs(citationMapFractionAt(zoom.top, y, height, 'y') - fy) * height < 1);
  }
  assert.ok(moving);
  assert.equal(prior, 2);
  assert.equal(frames.size, 0);
  const { size, zoom } = result.current;
  assert.equal(zoom.x, 2);
  assert.ok(Math.abs(citationMapFractionAt(scroller.scrollLeft, x, size.width, 'x') - fx) * size.width < 1);
  assert.ok(Math.abs(citationMapFractionAt(scroller.scrollTop, y, size.height, 'y') - fy) * size.height < 1);
  fireEvent.dblClick(scroller, { clientX: x, clientY: y, altKey: true });
  assert.equal(tick(400).zoom.x, 1);
  assert.deepEqual([scroller.scrollLeft, scroller.scrollTop], [0, 0]);
});

test('each press of the zoom control counts when a new one interrupts the motion', (t) => {
  const { result, tick, frames } = map(t);
  const step = 1.6;
  for (let i = 0; i < 3; i += 1) {
    act(() => result.current.zoomBy(step, true));
    tick(45);
  }
  for (let i = 0; i < 30; i += 1) tick();
  assert.ok(Math.abs(result.current.zoom.x - step ** 3) < 0.0001);
  assert.equal(frames.size, 0);
  act(() => result.current.zoomBy(step, true));
  tick(32);
  act(() => result.current.zoomBy(1 / step, true));
  assert.ok(Math.abs(tick(340).zoom.x - step ** 3) < 0.0001);
});

test('a pinch takes over from the painted frame and keyboard and reduced motion skip easing', (t) => {
  const { result, tick, frames, scroller, rerender, box, shown } = map(t);
  act(() => result.current.zoomBy(2, true));
  tick(60);
  const inFlight = shown().x;
  assert.ok(inFlight > 1 && inFlight < 2);
  fireEvent.wheel(scroller, { ctrlKey: true, deltaY: 4, clientX: 187, clientY: 121 });
  // The preview stays until the plot is laid out at the pinched scale.
  assert.ok(scroller.hasAttribute('data-tween'));
  const pinched = tick().zoom.x;
  assert.ok(pinched > 1 && pinched < inFlight);
  assert.equal(scroller.hasAttribute('data-tween'), false);
  assert.equal(frames.size, 0);
  fireEvent.keyDown(scroller, { key: '0', metaKey: true });
  assert.equal(tick().zoom.x, 1);
  fireEvent.keyDown(scroller, { key: '+', metaKey: true });
  const step = tick().zoom.x;
  assert.ok(step > 1);
  assert.equal(frames.size, 0);
  rerender({ enabled: true, reducedMotion: true, size: box });
  act(() => result.current.zoomBy(2, true));
  assert.equal(tick().zoom.x, step * 2);
  assert.equal(frames.size, 0);
});

test('a wheel or scroll key interrupts zoom at the current scale and leaves the pan to the browser', (t) => {
  const { result, tick, scroller, shown } = map(t);
  for (const pan of [
    () => fireEvent.wheel(scroller, { deltaY: 72 }),
    () => fireEvent.keyDown(scroller, { key: 'ArrowDown' }),
    () => fireEvent.keyDown(scroller, { key: 'PageUp' }),
  ]) {
    const before = shown().x;
    act(() => result.current.zoomBy(1.6, true));
    tick(60);
    const scale = shown().x;
    assert.ok(scale > before && scale < before * 1.6);
    assert.ok(scroller.hasAttribute('data-zooming'));
    assert.equal(pan(), true);
    assert.equal(scroller.hasAttribute('data-zooming'), false);
    assert.equal(tick(350).zoom.x, scale);
    assert.equal(scroller.hasAttribute('data-tween'), false);
  }
});

test('a press released outside the map before a drag cannot pan it on re-entry', (t) => {
  const { scroller } = map(t);
  Object.defineProperty(scroller, 'scrollWidth', { value: 1200 });
  scroller.setPointerCapture = () => {};
  scroller.scrollLeft = 200;
  const mouse = { pointerType: 'mouse', pointerId: 1 };
  fireEvent.pointerDown(scroller, { ...mouse, buttons: 1, clientX: 2 });
  fireEvent.pointerMove(scroller, { ...mouse, buttons: 1, clientX: 1 });
  fireEvent.pointerUp(document.body, { ...mouse, clientX: -1 });
  fireEvent.pointerMove(scroller, { ...mouse, buttons: 0, clientX: 35 });
  assert.equal(scroller.scrollLeft, 200);
  assert.ok(!scroller.hasAttribute('data-dragging'));
});

test('losing capture stops a drag without a glide, while a normal release keeps its momentum', (t) => {
  const { scroller, tick } = map(t);
  Object.defineProperty(scroller, 'scrollWidth', { value: 1200 });
  scroller.setPointerCapture = () => {};
  const mouse = { pointerType: 'mouse', pointerId: 1, buttons: 1 };
  fireEvent.pointerDown(scroller, { ...mouse, clientX: 150 });
  fireEvent.pointerMove(scroller, { ...mouse, clientX: 120 });
  assert.equal(scroller.scrollLeft, 30);
  fireEvent.lostPointerCapture(scroller, mouse);
  fireEvent.pointerMove(scroller, { ...mouse, clientX: 85 });
  tick();
  assert.equal(scroller.scrollLeft, 30);
  assert.ok(!scroller.hasAttribute('data-dragging'));
  fireEvent.pointerDown(scroller, { ...mouse, clientX: 150 });
  fireEvent.pointerMove(scroller, { ...mouse, clientX: 120 });
  fireEvent.pointerUp(scroller, { ...mouse, buttons: 0, clientX: 120 });
  fireEvent.lostPointerCapture(scroller, mouse);
  assert.equal(scroller.scrollLeft, 60);
  tick();
  assert.ok(scroller.scrollLeft > 60);
});

test('leaving the map cancels both a running animation and a pending pinch', (t) => {
  const { result, tick, frames, scroller, rerender, unmount, box } = map(t);
  act(() => result.current.zoomBy(2, true));
  tick();
  rerender({ enabled: false, reducedMotion: false, size: box });
  assert.equal(frames.size, 0);
  rerender({ enabled: true, reducedMotion: false, size: box });
  assert.equal(result.current.zoom.x, 1);
  fireEvent.wheel(scroller, { metaKey: true, deltaY: -120, clientX: 120, clientY: 150 });
  unmount();
  assert.equal(frames.size, 0);
});

test('a twofold Chromium trackpad pinch doubles the map and its inverse fits it again', (t) => {
  const { tick, scroller } = map(t);
  const event = { ctrlKey: true, clientX: 230, clientY: 117 };
  const pinch = 69.31470412015915;
  for (let i = 0; i < 8; i += 1) fireEvent.wheel(scroller, { ...event, deltaY: -pinch / 8 });
  assert.equal(Math.round(tick().zoom.x * 100), 200);
  fireEvent.wheel(scroller, { ...event, deltaY: pinch });
  assert.equal(tick().zoom.x, 1);
  assert.deepEqual([scroller.scrollLeft, scroller.scrollTop], [0, 0]);
});

test('resizing during and after a zoom keeps the same year and citation count in the centre', (t) => {
  const { box, tick, scroller, result, rerender, shown, frames } = map(t);
  const x = citationMapFractionAt(0, box.width / 2, box.width, 'x');
  const y = citationMapFractionAt(0, box.height / 2, box.height, 'y');
  act(() => result.current.zoomBy(2, true));
  tick(96);
  for (const size of [{ width: 440, height: 310 }, { width: 1110, height: 570 }, box]) {
    rerender({ enabled: true, reducedMotion: false, size });
    // A zoom still running keeps its preview through the resize.
    assert.equal(scroller.hasAttribute('data-tween'), frames.size > 0);
    const checkCentre = (width: number, height: number, left: number, top: number) => {
      assert.ok(Math.abs(citationMapFractionAt(left, size.width / 2, width, 'x') - x) * width < 1);
      assert.ok(Math.abs(citationMapFractionAt(top, size.height / 2, height, 'y') - y) * height < 1);
    };
    const view = shown();
    checkCentre(Math.round(size.width * view.x), Math.round(size.height * view.y), view.left, view.top);
    tick(280);
    checkCentre(result.current.size.width, result.current.size.height, scroller.scrollLeft, scroller.scrollTop);
  }
  assert.equal(result.current.zoom.x, 2);
});

test('a native scroll clamp before ResizeObserver does not count as a pan', (t) => {
  const { box, tick, scroller, result, rerender } = map(t);
  act(() => result.current.zoomBy(2, false));
  tick();
  const left = scroller.scrollLeft;
  const top = scroller.scrollTop;
  const size = { width: box.width * 2, height: box.height * 2 };
  Object.defineProperties(scroller, { clientWidth: { value: size.width }, clientHeight: { value: size.height } });
  // The new viewport fills the old plot until the observer delivers its size.
  scroller.scrollLeft = 0;
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  rerender({ enabled: true, reducedMotion: false, size });
  rerender({ enabled: true, reducedMotion: false, size: box });
  assert.ok(Math.abs(scroller.scrollLeft - left) < 1);
  assert.ok(Math.abs(scroller.scrollTop - top) < 1);
});

test('enabling reduced motion finishes a running zoom without waiting for another gesture', (t) => {
  const { tick, scroller, rerender, frames, box, shown } = map(t);
  fireEvent.dblClick(scroller, { clientX: 153, clientY: 117 });
  tick(60);
  const changing = shown();
  assert.ok(changing.x > 1 && changing.x < 2);
  rerender({ enabled: true, reducedMotion: true, size: box });
  assert.equal(tick().zoom.x, 2);
  assert.equal(frames.size, 0);
});

const CITATIONS_VIEW: CitationMapView = { x: 4, y: 3, left: 2160, top: 900 };

/** Where a fraction of the plot stands in the view, as the reader sees it: the plot's own place with the preview's transform on it. */
function onScreen(scroller: HTMLElement, plotWidth: number, fraction: number) {
  const span = citationMapSpan(plotWidth, 'x');
  const place = span.start + fraction * span.length;
  const preview = (name: string, rest: number) => (scroller.hasAttribute('data-tween') ? parseFloat(scroller.style.getPropertyValue(name)) : rest);
  return preview('--map-dx', 0) + place * preview('--map-x', 1) - scroller.scrollLeft;
}

test('a filter lays its view out at once and brings it in from the view it left', (t) => {
  const { result, tick, scroller, frames, box } = map(t);
  const at = 0.97;
  const before = onScreen(scroller, box.width, at);
  act(() => result.current.showSide(CITATIONS_VIEW, true));
  assert.equal(result.current.zoom.x, 4, 'nothing is left to regroup on arrival');
  assert.ok(Math.abs(onScreen(scroller, result.current.size.width, at) - before) < 1, 'the first paint is the map the reader pressed on');
  const landed = citationMapScrollFor(at, 0, box.width * 4, 'x') - CITATIONS_VIEW.left;
  let prior = before;
  // The layout holds up the first frame. The motion starts after it.
  tick(180);
  assert.ok(Math.abs(onScreen(scroller, result.current.size.width, at) - before) < 1);
  for (let frame = 0; frames.size && frame < 40; frame += 1) {
    tick();
    const now = onScreen(scroller, result.current.size.width, at);
    assert.ok(now <= prior + 1 && now >= landed - 1, `${prior} → ${now}: the papers it frames never leave the view on the way`);
    prior = now;
  }
  assert.equal(frames.size, 0);
  assert.equal(scroller.hasAttribute('data-tween'), false);
  assert.deepEqual([scroller.scrollLeft, scroller.scrollTop], [CITATIONS_VIEW.left, CITATIONS_VIEW.top]);
});

test('a second filter turns back from the painted view, and a pinch stops one there', (t) => {
  const { result, tick, scroller, shown } = map(t);
  act(() => result.current.showSide(CITATIONS_VIEW, true));
  for (let frame = 0; frame < 6; frame += 1) tick();
  const reached = shown().x;
  assert.ok(reached > 1.2 && reached < 3.8);
  act(() => result.current.showSide(CITATION_MAP_FITTED, true));
  tick();
  assert.equal(shown().x, reached);
  for (let frame = 0; frame < 30; frame += 1) tick();
  assert.equal(shown().x, 1);
  act(() => result.current.showSide(CITATIONS_VIEW, true));
  for (let frame = 0; frame < 6; frame += 1) tick();
  fireEvent.wheel(scroller, { ctrlKey: true, deltaY: 0, clientX: 300, clientY: 200 });
  tick();
  assert.equal(result.current.zoom.x, shown().x);
  assert.ok(result.current.zoom.x < 3.8);
  assert.equal(scroller.hasAttribute('data-tween'), false);
});

test('from the keyboard or with reduced motion a filter lands in the same render', (t) => {
  const { result, scroller, frames, rerender, box } = map(t);
  act(() => result.current.showSide(CITATIONS_VIEW, false));
  assert.equal(result.current.zoom.x, 4);
  assert.deepEqual([scroller.scrollLeft, scroller.scrollTop, frames.size], [CITATIONS_VIEW.left, CITATIONS_VIEW.top, 0]);
  rerender({ enabled: true, reducedMotion: true, size: box });
  act(() => result.current.showSide(CITATION_MAP_FITTED, true));
  assert.equal(result.current.zoom.x, 1);
  assert.deepEqual([scroller.scrollLeft, frames.size, scroller.hasAttribute('data-tween')], [0, 0, false]);
});

test('a map shown again opens on the side its filter shows', (t) => {
  const { result, scroller, rerender, box } = map(t);
  rerender({ enabled: false, reducedMotion: false, size: box });
  scroller.scrollLeft = 0;
  rerender({ enabled: true, reducedMotion: false, size: box, home: CITATIONS_VIEW });
  assert.equal(result.current.zoom.x, 4);
  assert.deepEqual([scroller.scrollLeft, scroller.scrollTop], [CITATIONS_VIEW.left, CITATIONS_VIEW.top]);
});

test('fitting the map with the pointer keeps the plot it shrinks until it arrives', (t) => {
  const { result, tick, shown } = map(t);
  act(() => result.current.showSide(CITATIONS_VIEW, false));
  act(() => result.current.flyTo(CITATION_MAP_FITTED, true));
  tick();
  tick();
  assert.ok(shown().x < 4);
  assert.equal(result.current.zoom.x, 4, 'its stars regroup once they are close, not as it starts');
  for (let frame = 0; frame < 30; frame += 1) tick();
  assert.equal(result.current.zoom.x, 1);
});
