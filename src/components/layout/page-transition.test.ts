import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, lazy, useState } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { AnimatePresence } from 'framer-motion';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadPageTransition } from '../../../tests/dom/component-modules.ts';

type Navigation = { direction: number; lateral: boolean; historyDirection: number; still?: boolean };

async function transition(t: TestContext, navigation: Navigation, overReader?: boolean) {
  const { PageTransition, PageTransitionCustomProvider, useAfterPageArrival, close } = await loadPageTransition();
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  t.mock.method(window, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextId, callback); return nextId; });
  t.mock.method(window, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
  t.mock.method(globalThis, 'requestAnimationFrame', window.requestAnimationFrame);
  t.mock.method(globalThis, 'cancelAnimationFrame', window.cancelAnimationFrame);
  let load: () => Promise<void> = async () => {};
  function Profile() {
    const afterArrival = useAfterPageArrival();
    const [loaded, setLoaded] = useState(false);
    load = async () => {
      const arrival = afterArrival();
      if (arrival) await arrival;
      setLoaded(true);
    };
    return createElement('output', null, loaded ? 'Author details' : 'Waiting for details');
  }
  const view = render(createElement(MemoryRouter, { initialEntries: ['/explorer/author/A123'] },
    createElement(PageTransitionCustomProvider, { value: navigation }, createElement(PageTransition, { overReader }, createElement(Profile)))));
  t.after(async () => { cleanup(); await close(); });
  const page = view.container.querySelector<HTMLElement>('.page-transition');
  assert.ok(page);
  const animations: { playState: AnimationPlayState }[] = [];
  Object.defineProperty(page, 'getAnimations', { value: () => animations, configurable: true });
  return {
    page, animations, load: () => load(),
    details: () => view.container.querySelector('output')?.textContent,
    frame() {
      const due = [...frames.values()];
      frames.clear();
      act(() => due.forEach(callback => callback(performance.now())));
    },
  };
}

test('opening an author outside the reader starts its entrance on the first frame', async t => {
  const view = await transition(t, { direction: 1, lateral: false, historyDirection: 1 });
  assert.equal(view.page.dataset.pageMotion, 'enter');
  assert.equal(view.page.dataset.live, undefined);
  view.frame();
  assert.equal(view.page.dataset.live, undefined);
  view.frame();
  assert.equal(view.page.dataset.live, 'enter');
});

test('a cold institution starts its entrance when its content commits', async t => {
  const { PageTransition, PageTransitionCustomProvider, close } = await loadPageTransition();
  t.after(async () => { cleanup(); await close(); });
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  t.mock.method(window, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextId, callback); return nextId; });
  t.mock.method(window, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
  t.mock.method(globalThis, 'requestAnimationFrame', window.requestAnimationFrame);
  t.mock.method(globalThis, 'cancelAnimationFrame', window.cancelAnimationFrame);
  const frame = () => act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach(callback => callback(performance.now()));
  });
  function Institution() { return createElement('h1', null, 'Cold University'); }
  let releaseChunk!: (module: { default: typeof Institution }) => void;
  const chunk = new Promise<{ default: typeof Institution }>(resolve => { releaseChunk = resolve; });
  const ColdInstitution = lazy(() => chunk);
  const view = render(createElement(MemoryRouter, null,
    createElement(PageTransitionCustomProvider, { value: { direction: 1, historyDirection: 1, lateral: false } },
      createElement(PageTransition, { overReader: true }, createElement(ColdInstitution)))));
  assert.ok(view.container.querySelector('.route-fallback'));
  assert.ok(view.queryByRole('heading', { name: 'Cold University' }) === null);
  frame();
  // Let any entrance on the empty shell finish before the chunk arrives.
  const pendingPage = view.container.querySelector<HTMLElement>('.page-transition');
  if (pendingPage) {
    Object.defineProperty(pendingPage, 'getAnimations', { configurable: true, value: () => [] });
    fireEvent(pendingPage, new window.Event('webkitAnimationEnd', { bubbles: true }));
    frame();
  }
  await act(async () => { releaseChunk({ default: Institution }); await chunk; });
  const page = view.getByRole('heading', { name: 'Cold University' }).closest<HTMLElement>('.page-transition');
  assert.ok(page);
  assert.equal(page.dataset.pageMotion, 'enter', 'the content must not inherit an entrance already consumed by its fallback');
  assert.equal(page.dataset.live, undefined, 'the committed institution waits for its first painted frame');
  assert.equal(page.dataset.overReader, 'true');
  assert.ok(view.container.querySelector('.route-fallback') === null);
  frame();
  assert.equal(page.dataset.live, undefined);
  frame();
  assert.equal(page.dataset.live, 'enter');
  Object.defineProperty(page, 'getAnimations', { configurable: true, value: () => [] });
  fireEvent(page, new window.Event('webkitAnimationEnd', { bubbles: true }));
  frame();
  assert.equal(page.dataset.pageMotion, 'rest');
});

test('Back during a cold institution load does not reveal the abandoned page', async t => {
  const { PageTransition, PageTransitionCustomProvider, close } = await loadPageTransition();
  t.after(async () => { cleanup(); await close(); });
  function Institution() { return createElement('h1', null, 'Abandoned University'); }
  let releaseChunk!: (module: { default: typeof Institution }) => void;
  const chunk = new Promise<{ default: typeof Institution }>(resolve => { releaseChunk = resolve; });
  const ColdInstitution = lazy(() => chunk);
  let navigate: ReturnType<typeof useNavigate> = () => {};
  function Navigation() {
    navigate = useNavigate();
    const location = useLocation();
    const direction = useNavigationType() === 'PUSH' ? 1 : -1;
    const custom = { direction, historyDirection: direction, lateral: false };
    return createElement(PageTransitionCustomProvider, { value: custom },
      createElement(AnimatePresence, { mode: 'sync', initial: false, custom },
        createElement(Routes, { location, key: location.pathname },
          createElement(Route, { path: '/reader', element: createElement(PageTransition, null, createElement('h1', null, 'Paper reader')) }),
          createElement(Route, { path: '/explorer/institution/I1', element: createElement(PageTransition, { overReader: true }, createElement(ColdInstitution)) }))));
  }
  const view = render(createElement(MemoryRouter, { initialEntries: ['/reader'] }, createElement(Navigation)));
  act(() => { void navigate('/explorer/institution/I1'); });
  assert.ok(view.container.querySelector('.route-fallback'));
  act(() => { void navigate(-1); });
  await act(async () => { releaseChunk({ default: Institution }); await chunk; });
  assert.ok(view.getByRole('heading', { name: 'Paper reader' }));
  assert.ok(view.queryByRole('heading', { name: 'Abandoned University', hidden: true }) === null);
  assert.ok(view.container.querySelector('.route-fallback') === null);
});

test('cached author details wait through a paused and then running entrance', async t => {
  const view = await transition(t, { direction: 1, lateral: false, historyDirection: 1 }, true);
  view.animations.push({ playState: 'paused' });
  let loaded: Promise<void> = Promise.resolve();
  act(() => { loaded = view.load(); });
  assert.equal(view.details(), 'Waiting for details');
  view.frame();
  assert.equal(view.details(), 'Waiting for details');
  // JSDOM exposes WebKit animation styles without AnimationEvent, so React listens to this event.
  fireEvent(view.page, new window.Event('webkitAnimationEnd', { bubbles: true }));
  view.frame();
  assert.equal(view.page.dataset.pageMotion, 'enter', 'an ended fade cannot settle an entrance that is still paused');
  view.animations[0].playState = 'running';
  view.frame();
  assert.equal(view.details(), 'Waiting for details');
  view.animations[0].playState = 'finished';
  await act(async () => { view.frame(); await loaded; });
  assert.equal(view.details(), 'Author details');
});

test('a new author waits for its first frame even before animations have been resolved', async t => {
  const view = await transition(t, { direction: 1, lateral: false, historyDirection: 1 });
  let loaded: Promise<void> = Promise.resolve();
  act(() => { loaded = view.load(); });
  assert.equal(view.details(), 'Waiting for details');
  await act(async () => { view.frame(); view.frame(); await loaded; });
  assert.equal(view.details(), 'Author details');
});

test('completed page data is released when an occluded window stops delivering animation frames', async t => {
  const view = await transition(t, { direction: 1, lateral: false, historyDirection: 1 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  view.animations.push({ playState: 'paused' });
  let loaded: Promise<void> = Promise.resolve();
  act(() => { loaded = view.load(); });
  assert.equal(view.details(), 'Waiting for details');
  await act(async () => {
    t.mock.timers.tick(1000);
    await loaded;
  });
  assert.equal(view.details(), 'Author details', 'ready data cannot depend indefinitely on another painted frame');
});

test('an initial or explicitly still page loads details without waiting for a frame', async t => {
  for (const still of [undefined, true]) {
    await t.test(still ? 'explicitly still' : 'first page', async t => {
      const view = await transition(t, { direction: 0, lateral: false, historyDirection: 0, still });
      assert.equal(view.page.dataset.pageMotion, 'rest');
      await act(async () => { await view.load(); });
      assert.equal(view.details(), 'Author details');
      view.frame();
      assert.equal(view.page.dataset.live, undefined);
    });
  }
});

test('nested entity visits animate each forward and backward step, including an interrupted return', async t => {
  const { PageTransition, PageTransitionCustomProvider, close } = await loadPageTransition();
  t.after(async () => { cleanup(); await close(); });
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  t.mock.method(window, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextId, callback); return nextId; });
  t.mock.method(window, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
  t.mock.method(globalThis, 'requestAnimationFrame', window.requestAnimationFrame);
  t.mock.method(globalThis, 'cancelAnimationFrame', window.cancelAnimationFrame);
  const frame = () => act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach(callback => callback(performance.now()));
  });
  let navigate: ReturnType<typeof useNavigate> = () => {};
  function Visit() {
    const location = useLocation();
    return createElement(PageTransition, { overReader: location.state?.fromReader === true },
      createElement('h1', null, location.pathname));
  }
  function Navigation() {
    navigate = useNavigate();
    const location = useLocation();
    const direction = useNavigationType() === 'PUSH' ? 1 : -1;
    const custom = { direction, lateral: false, historyDirection: direction };
    return createElement(PageTransitionCustomProvider, { value: custom },
      createElement(AnimatePresence, { mode: 'sync', initial: false, custom },
        createElement(Routes, { location, key: location.pathname },
          createElement(Route, { path: '*', element: createElement(Visit) }))));
  }
  const view = render(createElement(MemoryRouter, { initialEntries: ['/feed'] }, createElement(Navigation)));
  const paths = ['/explorer/author/A1', '/explorer/institution/I2', '/explorer/author/A3', '/explorer/institution/I4', '/explorer/project/P5'];
  const current = (path: string) => {
    const heading = [...view.container.querySelectorAll('h1')].find(node => node.textContent === path);
    const page = heading?.closest<HTMLElement>('.page-transition');
    assert.ok(page, `missing page ${path}`);
    return page;
  };
  const settle = () => {
    frame();
    frame();
    for (const page of view.container.querySelectorAll<HTMLElement>('.page-transition')) {
      Object.defineProperty(page, 'getAnimations', { configurable: true, value: () => [] });
      fireEvent(page, new window.Event('webkitAnimationEnd', { bubbles: true }));
    }
    frame();
  };
  settle();
  for (const [index, path] of paths.entries()) {
    act(() => { void navigate(path, index === 0 ? { state: { fromReader: true } } : undefined); });
    assert.equal(current(path).dataset.pageMotion, 'enter');
    assert.equal(current(path).dataset.live, undefined, 'each visit waits for its own first frame');
    settle();
    assert.equal(current(path).dataset.pageMotion, 'rest');
  }
  // Forward before the outgoing project has unmounted must restart its entrance.
  act(() => { void navigate(-1); });
  assert.equal(current(paths[3]).dataset.pageMotion, 'reveal');
  act(() => { void navigate(paths[4]); });
  assert.equal(current(paths[4]).dataset.pageMotion, 'enter');
  settle();
  for (const path of paths.slice(0, -1).reverse()) {
    act(() => { void navigate(-1); });
    assert.equal(current(path).dataset.pageMotion, 'reveal');
    assert.equal(current(path).dataset.live, undefined);
    settle();
    assert.equal(current(path).dataset.pageMotion, 'rest');
  }
});

/** The app's stylesheet in the document. jsdom applies it as with no motion preference, so Reduce Motion swaps the queries. */
async function pageStyles(t: TestContext, reduceMotion: boolean) {
  const app = await startAppModules();
  t.after(() => app.close());
  const sheets = await Promise.all(['/src/styles/variables.css?inline', '/src/components/layout/page-transition.css?inline',
    '/src/components/pdf/pdf-viewer.css?inline', '/src/components/reader/paper-reader.css?inline']
    .map(path => app.load<{ default: string }>(path)));
  const css = sheets.map(sheet => sheet.default).join('');
  const style = document.createElement('style');
  style.textContent = reduceMotion
    ? css.replaceAll('(prefers-reduced-motion: no-preference)', 'not all').replaceAll('(prefers-reduced-motion: reduce)', 'all')
    : css;
  document.head.append(style);
  t.after(() => style.remove());
}

const seconds = (value: string) => value.split(', ').map(part => Number.parseFloat(part));

for (const [preference, reduceMotion, expected] of [
  ['full motion', false, {
    enter: { names: 'pageEnterTravel, pageCover', longest: 0.22 }, hold: { names: 'pageDim', longest: 0.22 },
    leave: { names: 'pageLeaveOverReader', longest: 0.22 }, reveal: { names: 'pageUncover', longest: 0.22 },
  }],
  ['Reduce Motion', true, {
    enter: { names: 'pageCover', longest: 0.12 }, hold: { names: 'pageDim', longest: 0.12 },
    leave: { names: 'pageFadeOut', longest: 0.12 }, reveal: { names: 'pageUncover', longest: 0.12 },
  }],
] as const) test(`a page opened from the reader arrives and goes Back with the motion of one opened from the feed (${preference})`, async t => {
  const { PageTransition, PageTransitionCustomProvider, close } = await loadPageTransition();
  t.after(async () => { cleanup(); await close(); });
  await pageStyles(t, reduceMotion);
  for (const source of ['feed', 'reader'] as const) await t.test(source, () => {
    let navigate: ReturnType<typeof useNavigate> = () => {};
    function Visit() {
      const location = useLocation();
      return createElement(PageTransition, { overReader: source === 'reader' && location.pathname !== '/feed' }, createElement('h1', null, location.pathname));
    }
    function Navigation() {
      navigate = useNavigate();
      const location = useLocation();
      const direction = useNavigationType() === 'PUSH' ? 1 : -1;
      const custom = { direction, historyDirection: direction, lateral: false, exploration: true, overReader: source === 'reader' && direction === 1 };
      return createElement(PageTransitionCustomProvider, { value: custom },
        createElement(AnimatePresence, { mode: 'sync', initial: false, custom },
          createElement(Routes, { location, key: location.pathname }, createElement(Route, { path: '*', element: createElement(Visit) }))));
    }
    const view = render(createElement(MemoryRouter, { initialEntries: ['/feed'] }, createElement(Navigation)));
    const pageAt = (motion: string) => view.container.querySelector<HTMLElement>(`.page-transition[data-page-motion="${motion}"]`);
    const motionOf = (motion: string) => {
      const page = pageAt(motion);
      assert.ok(page, `a page runs ${motion}`);
      const { animationName, animationDuration } = getComputedStyle(page);
      return { names: animationName, longest: Math.max(...seconds(animationDuration)) };
    };
    act(() => { void navigate('/explorer/author/A1'); });
    assert.deepEqual(motionOf('enter'), expected.enter);
    if (source === 'reader') {
      // The feed already dimmed when the reader opened. No second animationend will release it.
      assert.equal(view.queryByText('/feed'), null, 'the reader replaces the feed under the profile without another exit event');
    } else {
      assert.deepEqual(motionOf('hold'), expected.hold);
    }
    act(() => { void navigate(-1); });
    // One animation: the reader below wakes on the first one that ends (pdf-viewer.tsx).
    assert.deepEqual({ leave: motionOf('leave'), reveal: motionOf('reveal') }, { leave: expected.leave, reveal: expected.reveal });
    cleanup();
  });
});

for (const [preference, reduceMotion, expectedDuration] of [
  ['full motion', false, 0.22],
  ['Reduce Motion', true, 0.12],
] as const) test(`opening the desktop paper reader dims the page underneath and closing uncovers it (${preference})`, async t => {
  await pageStyles(t, reduceMotion);
  document.documentElement.dataset.platform = 'macos';
  t.after(() => { delete document.documentElement.dataset.platform; });

  const main = document.createElement('div');
  main.id = 'main-content';
  const rest = document.createElement('div');
  rest.className = 'page-transition';
  rest.dataset.pageMotion = 'rest';
  main.append(rest);

  const reader = document.createElement('div');
  reader.className = 'pdf-overlay';
  reader.dataset.shell = '';
  reader.dataset.slot = 'dialog-content';
  reader.dataset.pageLayer = 'enter';
  reader.dataset.open = '';
  document.body.append(main, reader);
  t.after(() => { main.remove(); reader.remove(); });

  assert.equal(getComputedStyle(reader).animationName, reduceMotion ? 'pageCover' : 'pageEnterTravel, pageCover');
  assert.equal(Math.max(...seconds(getComputedStyle(reader).animationDuration)), expectedDuration);
  assert.equal(getComputedStyle(rest).animationName, 'pageDim');
  assert.equal(Math.max(...seconds(getComputedStyle(rest).animationDuration)), expectedDuration);

  // Returning to a parked reader via Back does not dim the underlying route.
  delete reader.dataset.pageLayer;
  reader.dataset.arrival = 'reveal';
  assert.equal(getComputedStyle(reader).animationName, 'none');
  assert.equal(getComputedStyle(rest).animationName, 'none');

  // Closing the reader normally uncovers the page underneath.
  delete reader.dataset.arrival;
  delete reader.dataset.open;
  reader.dataset.closed = '';
  reader.dataset.pageLayer = 'leave';
  assert.equal(getComputedStyle(reader).animationName, reduceMotion ? 'pageFadeOut' : 'pageLeaveOverReader');
  assert.equal(Math.max(...seconds(getComputedStyle(reader).animationDuration)), expectedDuration);
  assert.equal(getComputedStyle(rest).animationName, 'pageUncover');
  assert.equal(Math.max(...seconds(getComputedStyle(rest).animationDuration)), expectedDuration);

  // Opening a non-shell desktop paper card uses the normalized opening motion.
  const card = document.createElement('div');
  card.className = 'paper-overlay';
  card.dataset.open = '';
  document.body.append(card);
  t.after(() => card.remove());
  assert.equal(getComputedStyle(card).animationName, reduceMotion ? 'pageCover' : 'pageEnterTravel, pageCover');
  assert.equal(Math.max(...seconds(getComputedStyle(card).animationDuration)), expectedDuration);
});

test('Back lets go of the page over the reader in the event that ends its slide', async t => {
  const { PageTransition, PageTransitionCustomProvider, close } = await loadPageTransition();
  t.after(async () => { cleanup(); await close(); });
  await pageStyles(t, false);
  const tree = (open: boolean) => {
    const custom = { direction: open ? 1 : -1, historyDirection: open ? 1 : -1, lateral: false, exploration: true };
    return createElement(MemoryRouter, null, createElement(PageTransitionCustomProvider, { value: custom },
      createElement(AnimatePresence, { mode: 'sync', custom }, open && createElement(PageTransition, { key: 'author', overReader: true }, createElement('h1', null, 'Ada Lovelace')))));
  };
  const view = render(tree(true));
  view.rerender(tree(false));
  const page = view.container.querySelector<HTMLElement>('.page-transition[data-page-motion="leave"]');
  assert.ok(page);
  t.mock.method(globalThis, 'requestAnimationFrame', () => 0);
  // jsdom has no AnimationEvent: React listens to this name, and reads the animation's from it.
  fireEvent(page, Object.assign(new window.Event('webkitAnimationEnd', { bubbles: true }), { animationName: getComputedStyle(page).animationName }));
  assert.equal(page.style.clipPath, 'inset(50%)', 'the page that slid off stops painting before the reader wakes');
});
