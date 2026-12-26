import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { act, cleanup, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { useOutlineActive, useOutlineIndex } from './use-outline.ts';

afterEach(() => { cleanup(); document.body.replaceChildren(); });

test('the outline follows its own reader and measures logarithmically many headings while scrolling', async t => {
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: window.CSS });
  t.after(() => Reflect.deleteProperty(globalThis, 'CSS'));
  const parked = document.createElement('div');
  const duplicate = document.createElement('h2');
  duplicate.id = 'section-900';
  duplicate.getBoundingClientRect = () => new window.DOMRect(0, -100, 100, 30);
  parked.append(duplicate);
  const scroll = document.createElement('div');
  Object.defineProperty(scroll, 'clientHeight', { value: 400 });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 600, 400);
  const current = document.createElement('article');
  current.dataset.readerCurrent = '';
  const staged = document.createElement('article');
  staged.dataset.readerStaged = '';
  staged.append(duplicate.cloneNode());
  scroll.append(current, staged);
  let reads = 0;
  const items = Array.from({ length: 1024 }, (_, index) => {
    const heading = document.createElement('h2');
    heading.id = `section-${index}`;
    heading.tabIndex = -1;
    heading.getBoundingClientRect = () => {
      reads += 1;
      return new window.DOMRect(0, index * 100 + 200 - scroll.scrollTop, 100, 30);
    };
    current.append(heading);
    return { target: heading.id, title: `Section ${index}`, depth: 0 };
  });
  document.body.append(parked, scroll);
  const view = renderHook(() => {
    const outline = useOutlineActive(items, scroll);
    return { current: useOutlineIndex(outline), goTo: outline.goTo };
  });
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  assert.equal(view.result.current.current, -1, 'no section has crossed the reading line');
  reads = 0;
  scroll.scrollTop = 600;
  fireEvent.scroll(scroll);
  await waitFor(() => assert.equal(view.result.current.current, 5));
  assert.ok(reads <= 11, `1024 headings needed ${reads} measurements`);
  scroll.scrollTop = 50_150;
  fireEvent.scroll(scroll);
  await waitFor(() => assert.equal(view.result.current.current, 500));
  view.result.current.goTo('section-900');
  assert.equal(document.activeElement, current.children[900], 'the outline link opens the heading in the displayed version');
  view.unmount();
  reads = 0;
  fireEvent.scroll(scroll);
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  assert.equal(reads, 0, 'an unmounted reader does no scroll work');
});

test('missing headings preserve outline indices and replacing the reader resets the observed headings', async () => {
  const scroll = document.createElement('div');
  Object.defineProperty(scroll, 'clientHeight', { value: 400 });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 600, 400);
  const heading = document.createElement('h2');
  heading.id = 'present';
  heading.getBoundingClientRect = () => new window.DOMRect(0, 80, 100, 30);
  scroll.append(heading);
  document.body.append(scroll);
  const items = [
    { target: 'missing', title: 'Absent', depth: 0 },
    { target: 'present', title: 'Present', depth: 0 },
  ];
  const view = renderHook<number, { root: HTMLElement | null }>(({ root }) => useOutlineIndex(useOutlineActive(items, root)), {
    initialProps: { root: scroll },
  });
  await waitFor(() => assert.equal(view.result.current, 1));
  view.rerender({ root: null });
  await waitFor(() => assert.equal(view.result.current, -1));
});

test('a text mounting in parts has its later headings followed once filled, and going to one fills it first', async t => {
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (id: string) => id } });
  t.after(() => Reflect.deleteProperty(globalThis, 'CSS'));
  const scroll = document.createElement('div');
  Object.defineProperty(scroll, 'clientHeight', { value: 400 });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 600, 400);
  const heading = (id: string, top: number) => {
    const element = document.createElement('h2');
    element.id = id;
    element.tabIndex = -1;
    element.getBoundingClientRect = () => new window.DOMRect(0, top - scroll.scrollTop, 100, 30);
    return element;
  };
  scroll.append(heading('first', 50));
  document.body.append(scroll);
  const items = [{ target: 'first', title: 'First', depth: 0 }, { target: 'later', title: 'Later', depth: 0 }];
  const later = heading('later', 2000);
  const fill = () => { if (!later.isConnected) scroll.append(later); };
  const view = renderHook<{ index: number; goTo: (id: string) => void }, { filled: boolean }>(({ filled }) => {
    const outline = useOutlineActive(items, scroll, filled, fill);
    return { index: useOutlineIndex(outline), goTo: outline.goTo };
  }, { initialProps: { filled: false } });
  await waitFor(() => assert.equal(view.result.current.index, 0));
  fill();
  view.rerender({ filled: true });
  scroll.scrollTop = 1950;
  fireEvent.scroll(scroll);
  await waitFor(() => assert.equal(view.result.current.index, 1, 'a heading mounted after the first part is followed'));
  later.remove();
  view.result.current.goTo('later');
  assert.equal(document.activeElement, later, 'going to a heading not mounted yet mounts it first');
});

test('the Mac outline keeps the chosen short section at the bottom until the reader scrolls away', async t => {
  Object.assign(globalThis, { paperTokDesktop: {}, CSS: { escape: (id: string) => id } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); Reflect.deleteProperty(globalThis, 'CSS'); });
  const scroll = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 1800 } });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 720, 500);
  const items = ['Intro', 'Analysis', 'Conclusion', 'References'].map((title, i) => {
    const heading = scroll.appendChild(document.createElement('h2'));
    heading.id = title;
    heading.tabIndex = -1;
    heading.getBoundingClientRect = () => new window.DOMRect(0, [180, 810, 1540, 1680][i] - scroll.scrollTop, 400, 40);
    return { title, target: title, depth: 0 };
  });
  const moves: ScrollToOptions[] = [];
  scroll.scrollTo = (options?: ScrollToOptions | number) => {
    if (!options || typeof options === 'number') return;
    moves.push(options);
    if (options.top !== undefined) scroll.scrollTop = options.top;
    fireEvent.scroll(scroll);
  };
  const view = renderHook(() => {
    const outline = useOutlineActive(items, scroll);
    return { current: useOutlineIndex(outline), goTo: outline.goTo };
  });
  await waitFor(() => assert.equal(view.result.current.current, 0));
  act(() => view.result.current.goTo('Conclusion'));
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  assert.equal(view.result.current.current, 2);
  assert.equal(document.activeElement, scroll.children[2]);
  assert.deepEqual(moves, [{ top: 1300, behavior: 'instant' }], 'reduced motion goes straight to the section');
  scroll.scrollTop = 850;
  fireEvent.scroll(scroll);
  await waitFor(() => assert.equal(view.result.current.current, 1));
  scroll.scrollTop = 1300;
  fireEvent.scroll(scroll);
  await waitFor(() => assert.equal(view.result.current.current, 3));
});

test('an instant outline jump lays out the heading and the groups of blocks beside it, and only those, before it lands', async t => {
  Object.assign(globalThis, { paperTokDesktop: {}, CSS: { escape: (id: string) => id } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); Reflect.deleteProperty(globalThis, 'CSS'); });
  const scroll = document.body.appendChild(document.createElement('div'));
  // A low window, which two groups of eight blocks reach past on each side.
  Object.defineProperties(scroll, { clientHeight: { value: 256 }, scrollHeight: { value: 9000 } });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 720, 256);
  const group = `<div class="ft-group">${'<p class="ft-p"></p>'.repeat(8)}</div>`;
  scroll.innerHTML = `${group.repeat(5)}<h2 id="later" tabindex="-1"></h2>${group.repeat(5)}`;
  const heading = scroll.querySelector<HTMLElement>('h2')!;
  const near = () => [...scroll.children].flatMap((child, index) => child.hasAttribute('data-near') ? [index] : []);
  let laidOut: number[] = [];
  heading.getBoundingClientRect = () => new window.DOMRect(0, 4000 - scroll.scrollTop, 400, 40);
  scroll.scrollTo = options => { laidOut = near(); if (typeof options === 'object') scroll.scrollTop = options.top ?? 0; };
  const items = [{ title: 'Later', target: 'later', depth: 0 }];
  const view = renderHook(() => useOutlineActive(items, scroll));
  act(() => view.result.current.goTo('later'));
  assert.deepEqual(laidOut, [3, 4, 5, 6, 7]);
  assert.equal(scroll.scrollTop, 4000);
  await waitFor(() => assert.deepEqual(near(), [], 'they are skipped again once out of view'));
});

test('a long desktop outline jump keeps focus on visible text and lands only after an uninterrupted trip', t => {
  const match = window.matchMedia;
  Object.assign(globalThis, { paperTokDesktop: {}, CSS: { escape: (id: string) => id } });
  window.matchMedia = query => ({ ...match(query), matches: false });
  t.after(() => {
    window.matchMedia = match;
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    Reflect.deleteProperty(globalThis, 'CSS');
  });
  const note = document.body.appendChild(document.createElement('button'));
  const scroll = document.body.appendChild(document.createElement('div'));
  scroll.tabIndex = 0;
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  let time = performance.now();
  t.mock.method(globalThis, 'requestAnimationFrame', (call: FrameRequestCallback) => { frames.set(++id, call); return id; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (frame: number) => frames.delete(frame));
  const advance = (count: number) => act(() => {
    for (let i = 0; i < count; i++) {
      time += 16;
      const current = [...frames.values()];
      frames.clear();
      current.forEach(frame => frame(time));
    }
  });
  Object.defineProperties(scroll, { clientHeight: { value: 500 }, scrollHeight: { value: 8000 } });
  const heading = scroll.appendChild(document.createElement('h2'));
  heading.id = 'later';
  heading.tabIndex = -1;
  heading.getBoundingClientRect = () => new window.DOMRect(0, 6200 - scroll.scrollTop, 400, 40);
  scroll.scrollTo = options => { if (typeof options === 'object') scroll.scrollTop = options.top ?? 0; };
  const items = [{ title: 'Later', target: heading.id, depth: 0 }];
  const view = renderHook(() => useOutlineActive(items, scroll));
  for (const interrupt of [
    () => fireEvent.keyDown(note, { key: 'Enter' }),
    () => fireEvent.pointerDown(note),
    () => fireEvent.keyDown(scroll, { key: 'Tab' }),
    () => fireEvent.wheel(scroll),
    () => note.focus(),
    () => scroll.setAttribute('inert', ''),
  ]) {
    act(() => view.result.current.goTo(heading.id));
    advance(8);
    assert.ok(scroll.scrollTop > 90 && scroll.scrollTop < 5700);
    assert.equal(document.activeElement, scroll, 'the destination is not visible yet');
    assert.equal(heading.hasAttribute('data-landed'), false, 'the landing should not play offscreen');
    act(() => { interrupt(); scroll.scrollTop = 90; });
    const focus = document.activeElement;
    advance(100);
    assert.equal(scroll.scrollTop, 90, 'the previous jump must not overwrite the new destination');
    assert.equal(document.activeElement, focus);
    assert.equal(heading.hasAttribute('data-landed'), false);
    scroll.removeAttribute('inert');
  }
  act(() => view.result.current.goTo(heading.id));
  advance(100);
  assert.equal(scroll.scrollTop, 6200);
  assert.equal(document.activeElement, heading);
  assert.equal(heading.getAttribute('data-landed'), '');
  window.matchMedia = query => ({ ...match(query), matches: true });
  assert.equal(heading.getAttribute('data-landed'), '', 'a preference change does not replay a landing');
  note.focus();
  assert.equal(heading.hasAttribute('data-landed'), false, 'no flash is left on the previous destination');
  act(() => view.result.current.goTo(heading.id));
  advance(100);
  assert.equal(heading.getAttribute('data-landed'), 'reduced');
  window.matchMedia = match;
  assert.equal(heading.getAttribute('data-landed'), 'reduced', 'a quiet landing cannot turn into a sweep');
});
