import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createRef } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useReaderLoadingExit, useReaderMotion, useReaderTabSwitch } from './use-reader-motion.ts';

function setup(t: TestContext, reduced = false) {
  const animations: { element: HTMLElement; frames: Keyframe[]; options?: number | KeyframeAnimationOptions; cancelled: boolean; paused: boolean }[] = [];
  const pending = new Promise<Animation>(() => {});
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, writable: true, value: function(this: HTMLElement, frames: Keyframe[], options?: number | KeyframeAnimationOptions) {
    const entry = { element: this, frames, options, cancelled: false, paused: false };
    animations.push(entry);
    return { finished: pending, pause() { entry.paused = true; }, play() { entry.paused = false; }, cancel: () => { entry.cancelled = true; } };
  } });
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: reduced, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  t.after(() => { cleanup(); Reflect.deleteProperty(HTMLElement.prototype, 'animate'); });
  return animations;
}

type TabProps = { view: string; instant?: boolean; cold?: boolean };
function tabs(t: TestContext, initial: TabProps) {
  const stage = createRef<HTMLDivElement>();
  const root = document.createElement('div');
  stage.current = root;
  document.body.append(root);
  const source = document.createElement('section');
  source.className = 'le-pane';
  source.textContent = 'Editable source';
  const preview = document.createElement('div');
  preview.className = 'pdf-pages';
  preview.textContent = 'Editor preview';
  source.append(preview);
  const paper = document.createElement('div');
  paper.className = 'ft-scroll';
  paper.textContent = 'Readable paper';
  root.append(paper);
  const show = (props: TabProps) => {
    source.hidden = props.view !== 'source';
    if (props.cold) source.remove();
    else if (!source.isConnected) root.prepend(source);
  };
  show(initial);
  const hook = renderHook(({ view, instant = false }: TabProps) => useReaderTabSwitch(stage, view, instant, true), { initialProps: initial });
  t.after(() => root.remove());
  return {
    rerender(props: TabProps) { show(props); hook.rerender(props); },
    unmount() { hook.unmount(); root.remove(); },
  };
}

test('Reader and Editor stay readable during pointer switches and an interrupted switch cancels its motion', t => {
  const animations = setup(t);
  const view = tabs(t, { view: 'paper' });
  assert.equal(animations.length, 0, 'the reader opening owns its own entrance');
  view.rerender({ view: 'source' });
  assert.equal(animations.length, 1);
  assert.equal(animations[0].element.className, 'le-pane');
  assert.ok(animations[0].paused, 'mounting the editor cannot spend its entrance before the first frame');
  assert.ok(Number(animations[0].frames[0].opacity) > 0.9, 'there is no opaque veil or blank first frame');
  assert.equal(animations[0].frames.at(-1)?.opacity, 1);
  view.rerender({ view: 'paper' });
  assert.equal(animations[0].cancelled, true);
  assert.equal(animations.length, 1, 'returning to a long paper does not composite its text');
  view.unmount();
});

test('keyboard switches are immediate and reduced motion never moves either surface', t => {
  const animations = setup(t, true);
  const view = tabs(t, { view: 'paper' });
  view.rerender({ view: 'source', instant: true });
  assert.equal(animations.length, 0);
  view.rerender({ view: 'paper' });
  view.rerender({ view: 'source' });
  assert.equal(animations.length, 1);
  assert.ok(animations[0].frames.every(frame => frame.translate === undefined && frame.transform === undefined));
});

test('a cold editor reveals when mounted, and leaving first cancels its pending entrance', async t => {
  const animations = setup(t);
  const view = tabs(t, { view: 'paper', cold: true });
  view.rerender({ view: 'source', cold: true });
  assert.equal(animations.length, 0);
  await act(async () => { view.rerender({ view: 'source' }); });
  assert.equal(animations.length, 1);
  view.rerender({ view: 'paper', cold: true });
  view.rerender({ view: 'source', cold: true });
  view.rerender({ view: 'paper', cold: true, instant: true });
  const count = animations.length;
  await act(async () => { view.rerender({ view: 'paper', instant: true }); });
  assert.equal(animations.length, count, 'late editor mounting cannot animate a hidden tab');
});

test('a stalled animation is released and a late mount cannot animate after the deadline', async t => {
  const animations = setup(t);
  const timers: (() => void)[] = [];
  t.mock.method(window, 'setTimeout', (callback: TimerHandler) => { if (typeof callback === 'function') timers.push(() => callback()); return timers.length; });
  t.mock.method(window, 'clearTimeout', () => {});
  const view = tabs(t, { view: 'paper' });
  view.rerender({ view: 'source' });
  act(() => { timers.at(-1)?.(); });
  assert.equal(animations[0].paused, false, 'a stalled frame releases the entrance');
  act(() => { timers.at(-1)?.(); });
  assert.equal(animations[0].cancelled, true);
  view.rerender({ view: 'paper', cold: true });
  view.rerender({ view: 'source', cold: true });
  act(() => { timers.at(-1)?.(); });
  const count = animations.length;
  await act(async () => { view.rerender({ view: 'source' }); });
  assert.equal(animations.length, count);
});


test('returning from Listen uncovers readable text without compositing it', t => {
  const animations = setup(t);
  const view = tabs(t, { view: 'listen' });
  view.rerender({ view: 'paper' });
  assert.equal(animations.length, 0);
});

test('a standalone reader moves only its own toolbar and can reverse from the visible frame', t => {
  const animations = setup(t);
  const popup = document.createElement('div');
  const pane = document.createElement('div');
  pane.className = 'pdf-topbar';
  const content = document.createElement('div');
  content.className = 'ft-scroll';
  popup.append(pane, content);
  document.body.append(popup);
  t.after(() => popup.remove());
  const hook = renderHook(({ open }) => useReaderMotion(open, popup, true), { initialProps: { open: true } });
  assert.deepEqual(animations.map(a => a.element), [popup, pane]);
  assert.ok(animations.every(a => a.paused), 'the standalone toolbar waits for the first paint');
  assert.equal(animations[0].options && typeof animations[0].options === 'object' ? animations[0].options.duration : null, 79);
  assert.equal(animations[1].frames[0].transform, 'translateY(12px)');
  assert.equal(animations[1].frames[1].transform, 'none');
  assert.equal(animations[1].options && typeof animations[1].options === 'object' ? animations[1].options.duration : null, 220);
  assert.equal(animations[1].options && typeof animations[1].options === 'object' ? animations[1].options.easing : null, 'cubic-bezier(0.33, 1, 0.68, 1)');
  pane.style.transform = 'translateY(6px)';
  popup.style.opacity = '0.75';
  hook.rerender({ open: false });
  assert.ok(animations[0].cancelled && animations[1].cancelled);
  assert.equal(animations[2].frames[0].opacity, 0.75);
  assert.equal(animations[3].frames[0].transform, 'translateY(6px)');
  assert.equal(animations[3].frames[1].transform, 'translateY(12px)');
  assert.ok(animations.every(a => a.element !== content));
  hook.unmount();
  assert.ok(animations.every(a => a.cancelled));
});

test('restoring a reader skips its entrance and reduced motion leaves the panel still', t => {
  const animations = setup(t, true);
  const popup = document.createElement('div');
  const panel = document.createElement('div');
  panel.className = 'pdf-topbar';
  popup.append(panel);
  const hook = renderHook(({ enter }) => useReaderMotion(true, popup, true, enter), { initialProps: { enter: false } });
  assert.equal(animations.length, 0);
  hook.rerender({ enter: true });
  assert.deepEqual(animations.map(a => a.element), [popup]);
  assert.deepEqual(animations[0].frames.map(frame => frame.opacity), [0, 1]);
  assert.equal(animations[0].options && typeof animations[0].options === 'object' ? animations[0].options.duration : null, 120);
});

test('a suspended native animation cannot keep the reader invisible', t => {
  const animations = setup(t);
  const timers: (() => void)[] = [];
  t.mock.method(window, 'setTimeout', (callback: TimerHandler) => { if (typeof callback === 'function') timers.push(() => callback()); return timers.length; });
  t.mock.method(window, 'clearTimeout', () => {});
  t.mock.method(globalThis, 'requestAnimationFrame', () => 1);
  t.mock.method(globalThis, 'cancelAnimationFrame', () => {});
  const popup = document.createElement('div');
  const toolbar = document.createElement('div');
  toolbar.className = 'pdf-topbar';
  popup.append(toolbar);
  document.body.append(popup);
  t.after(() => popup.remove());
  renderHook(() => useReaderMotion(true, popup, true));
  assert.deepEqual(animations.map(animation => animation.element), [popup, toolbar]);
  assert.deepEqual(animations[0].frames.map(frame => frame.opacity), [0, 1]);
  act(() => { timers.slice().forEach(callback => callback()); });
  assert.ok(animations.every(animation => !animation.cancelled), 'a delayed first paint still gets its full duration');
  act(() => { timers.slice().forEach(callback => callback()); });
  assert.ok(animations.every(animation => animation.cancelled), 'the visible base styles replace effects whose finished promise never settles');
});

function loadingSheet(t: TestContext) {
  const frames: FrameRequestCallback[] = [];
  const pending = new Map<number, () => void>();
  const collect = (callback: TimerHandler) => { if (typeof callback === 'function') pending.set(pending.size + 1000, () => callback()); return pending.size + 999; };
  const clear = (id?: number) => { pending.delete(id ?? 0); };
  t.mock.method(window, 'setTimeout', collect);
  t.mock.method(window, 'clearTimeout', clear);
  t.mock.method(globalThis, 'setTimeout', collect);
  t.mock.method(globalThis, 'clearTimeout', clear);
  const timers = { run: () => { for (const [id, callback] of [...pending]) { pending.delete(id); callback(); } } };
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  t.mock.method(globalThis, 'cancelAnimationFrame', () => {});
  const sheet = createRef<HTMLDivElement>();
  sheet.current = document.createElement('div');
  const petri = document.createElement('div');
  petri.className = 'petri';
  sheet.current.append(petri);
  document.body.append(sheet.current);
  t.after(() => sheet.current?.remove());
  const left = t.mock.fn();
  const hook = renderHook(({ leaving }: { leaving: boolean }) => useReaderLoadingExit(sheet, leaving, left), { initialProps: { leaving: false } });
  const paint = () => act(() => { frames.splice(0).forEach(callback => callback(0)); });
  return { sheet: sheet.current, petri, left, hook, paint, timers };
}

test('the loading sheet stays over the text until a frame has painted it, then fades from over it', t => {
  const animations = setup(t);
  const { sheet, petri, left, hook, paint, timers } = loadingSheet(t);
  assert.equal(animations.length, 0, 'nothing leaves while the text is awaited');
  hook.rerender({ leaving: true });
  paint();
  assert.equal(animations.length, 0, 'the frame that lays the text out is not the one the fade starts on');
  paint();
  assert.deepEqual(animations.map(animation => animation.element), [sheet, petri]);
  assert.deepEqual(animations[0].frames.map(frame => frame.opacity), [1, 0]);
  assert.equal(left.mock.callCount(), 0);
  // The fake animations never finish, as one suspended under an occluded native window does not.
  act(() => { timers.run(); });
  assert.ok(left.mock.callCount() > 0, 'the sheet is removed even so, so the text under it can be reached');
});

test('a text awaited again keeps the sheet, and reduced motion only fades it', t => {
  const animations = setup(t, true);
  const { sheet, left, hook, paint, timers } = loadingSheet(t);
  hook.rerender({ leaving: true });
  paint();
  paint();
  assert.deepEqual(animations.map(animation => animation.element), [sheet], 'Petri does not move under reduced motion');
  hook.rerender({ leaving: false });
  assert.equal(animations[0].cancelled, true, 'the sheet is opaque again while the text is awaited');
  act(() => { timers.run(); });
  assert.equal(left.mock.callCount(), 0, 'no timer left from the leave removes a sheet that is waiting again');
});
