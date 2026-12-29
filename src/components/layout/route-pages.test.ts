import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, type ReactElement, type ReactNode, useState } from 'react';
import { BrowserRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import type { RouteVisit } from '../../hooks/use-kept-routes.ts';
import { routePageKey } from '../../utils/route-metadata.ts';

type Keep = (route: string, holder: string, open: boolean) => void;
type SameVisitFn = (prev: RouteVisit, next: RouteVisit, navigationType: 'POP' | 'PUSH' | 'REPLACE') => boolean;
type Pages = (props: { route: string; sameVisit?: boolean; kept: string[]; keep: Keep; custom: unknown; children: ReactElement }) => ReactElement;

async function shell(t: TestContext, path?: string) {
  const app = await startAppModules();
  t.after(async () => { cleanup(); await app.close(); window.history.replaceState(null, ''); });
  const { default: Pages } = await app.load<{ default: Pages }>('/src/components/layout/route-pages');
  const { useKeptRoutes } = await app.load<{ useKeptRoutes: (route: string, sameVisit?: boolean) => { kept: string[]; keep: Keep } }>('/src/hooks/use-kept-routes');
  const { useKeepPage } = await app.load<{ useKeepPage: (open: boolean) => void }>('/src/hooks/use-keep-page');
  // A page with a map the reader can open and zoom, as a paper's page has.
  function MapPage({ name }: { name: string }) {
    const [zoom, setZoom] = useState(0);
    useKeepPage(zoom > 0);
    return createElement('div', null,
      createElement('button', { onClick: () => setZoom(value => value + 80) }, `${name} at ${zoom}`),
      createElement('button', { onClick: () => setZoom(0) }, `Close ${name}`));
  }
  function Shell({ route, sameVisit = false, pageKey }: { route: string; sameVisit?: boolean; pageKey?: string }) {
    const { kept, keep } = useKeptRoutes(route, sameVisit);
    return createElement(Pages, { route, sameVisit, kept, keep, custom: {}, children: createElement(MapPage, { key: pageKey ?? path ?? route, name: route }) });
  }
  const visit = (route: string, idx: number, sameVisit = false, pageKey?: string) => {
    window.history.replaceState({ idx }, '');
    return createElement(Shell, { route, sameVisit, pageKey });
  };
  const view = render(visit('paper', 0));
  return {
    go: (route: string, idx: number, sameVisit = false, pageKey?: string) => { view.rerender(visit(route, idx, sameVisit, pageKey)); },
    press: (name: string | RegExp) => { fireEvent.click(view.getByRole('button', { name })); },
    page: (name: RegExp) => view.queryByRole('button', { name })?.textContent,
    node: (name: RegExp) => view.getByRole('button', { name }),
  };
}

test('Back walks through every page left with something open, each as it was', async t => {
  // One path for all of them, as when one search leads to another.
  const { go, press, page, node } = await shell(t, '/search');
  press(/^paper at/); press(/^paper at/);
  const map = node(/^paper at/);
  go('author', 1);
  await waitFor(() => assert.equal(page(/^paper at/), undefined));
  press(/^author at/);
  go('institution', 2);
  await waitFor(() => assert.equal(page(/^author at/), undefined));
  assert.equal(page(/^institution at/), 'institution at 0');
  go('author', 1);
  await waitFor(() => assert.equal(page(/^author at/), 'author at 80'));
  go('paper', 0);
  await waitFor(() => assert.equal(page(/^paper at/), 'paper at 160'));
  assert.ok(node(/^paper at/) === map);
});

test('a page left with nothing open, or gone back past, is let go', async t => {
  const { go, press, page, node } = await shell(t);
  press(/^paper at/); press('Close paper');
  const closed = node(/^paper at/);
  go('author', 1);
  await waitFor(() => assert.equal(closed.isConnected, false));
  press(/^author at/);
  const author = node(/^author at/);
  go('paper', 0);
  await waitFor(() => assert.equal(author.isConnected, false));
  assert.equal(page(/^paper at/), 'paper at 0');
});

test('a chain of pages keeps only the last few', async t => {
  const { go, press, node } = await shell(t);
  const left: HTMLElement[] = [];
  for (let idx = 0; idx < 6; idx += 1) {
    const name = idx === 0 ? 'paper' : `visit ${idx}`;
    if (idx > 0) go(name, idx);
    await waitFor(() => assert.ok(node(new RegExp(`^${name} at`))));
    press(new RegExp(`^${name} at`));
    left.push(node(new RegExp(`^${name} at`)));
  }
  go('end', 6);
  await waitFor(() => assert.deepEqual(left.map(button => button.isConnected), [false, false, true, true, true, true]));
});

test('an in-place replace at the same history index keeps the mounted page and lets it close cleanly', async t => {
  const { go, press, page, node } = await shell(t, '/search');
  press(/^paper at/);
  const before = node(/^paper at/);
  // Replace at idx 0 (like Clear search rewriting the query while a paper is open).
  go('replaced', 0, true);
  assert.equal(page(/^replaced at/), 'replaced at 80');
  assert.ok(node(/^replaced at/) === before, 'replace must not remount the visible page');
  // Navigating away to another page and back still restores the renamed kept visit.
  go('author', 1, false, '/author');
  await waitFor(() => assert.equal(page(/^replaced at/), undefined));
  go('replaced', 0, false, '/search');
  await waitFor(() => assert.equal(page(/^replaced at/), 'replaced at 80'));
  assert.ok(node(/^replaced at/) === before);
  // Closing under the renamed key releases the page on the next navigation.
  press('Close replaced');
  go('author', 1, false, '/author');
  await waitFor(() => assert.equal(before.isConnected, false));
});

test('isSamePageVisit releases same-commit closes, avoids replace retention leaks, and prevents Back duplicates', async t => {
  mockDesktop(() => null);
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    await app.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/');
  });
  const { default: Pages } = await app.load<{ default: Pages }>('/src/components/layout/route-pages');
  const { isSamePageVisit, useKeptRoutes } = await app.load<{
    isSamePageVisit: SameVisitFn;
    useKeptRoutes: (route: string, sameVisit?: boolean) => { kept: string[]; keep: Keep };
  }>('/src/hooks/use-kept-routes');
  const { useKeepPage } = await app.load<{ useKeepPage: (open: boolean) => void }>('/src/hooks/use-keep-page');

  let keptCount = 0;
  function SearchMock() {
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    useKeepPage(open);
    return createElement('div', null,
      createElement('button', { onClick: () => setOpen(true) }, open ? 'Paper open' : 'Open paper'),
      createElement('button', {
        onClick: () => {
          // Switching a Search tab closes the open paper in the same commit as pushing the new scope.
          setOpen(false);
          void navigate('/search?q=signals&scope=institutions');
        },
      }, 'Switch tab'),
      createElement('button', { onClick: () => void navigate('/search') }, 'Sidebar search'),
      createElement('button', { onClick: () => void navigate('/search?q=signals', { replace: true }) }, 'Type signals'),
      createElement('button', { onClick: () => void navigate('/author/A1') }, 'Open author'),
      createElement('button', { onClick: () => void navigate(-1) }, 'Go back'));
  }
  function ListMock({ name }: { name: string }) {
    const navigate = useNavigate();
    const [open, setOpen] = useState(false);
    useKeepPage(open);
    return createElement('div', null,
      createElement('button', { onClick: () => setOpen(true) }, `${name} ${open ? 'open' : 'closed'}`),
      createElement('button', { onClick: () => void navigate('/lists', { replace: true }) }, 'Replace with lists'),
      createElement('button', { onClick: () => void navigate('/author/A1') }, 'Leave list'));
  }
  function AuthorMock() {
    const navigate = useNavigate();
    return createElement('button', { onClick: () => void navigate(-1) }, 'Back from author');
  }
  function AppHarness() {
    const location = useLocation();
    const navigationType = useNavigationType();
    const pageKey = routePageKey(location.pathname);
    const currentVisit: RouteVisit = {
      key: location.key,
      pathname: location.pathname,
      search: location.search,
      pageKey,
      hasPaper: Boolean((location.state as { paper?: unknown } | null)?.paper),
    };
    const [visit, setVisit] = useState({ current: currentVisit, sameVisit: false });
    const sameVisit = visit.current.key !== currentVisit.key
      ? isSamePageVisit(visit.current, currentVisit, navigationType)
      : visit.sameVisit;
    if (visit.current.key !== currentVisit.key) setVisit({ current: currentVisit, sameVisit });
    const { kept, keep } = useKeptRoutes(location.key, sameVisit);
    keptCount = kept.length;
    return createElement(Pages, {
      route: location.key, sameVisit, kept, keep, custom: {},
      children: createElement(Routes, { location, key: pageKey },
        createElement(Route, { path: '/search', element: createElement(SearchMock) }),
        createElement(Route, { path: '/lists/:id', element: createElement(ListMock, { name: 'folder' }) }),
        createElement(Route, { path: '/lists', element: createElement(ListMock, { name: 'root' }) }),
        createElement(Route, { path: '/author/:id', element: createElement(AuthorMock) })),
    });
  }

  // 1. Tab switch that closes the paper in the same commit keeps the page mounted and drops retention immediately.
  window.history.replaceState({ idx: 0 }, '', '/search?q=signals&scope=papers');
  const view = render(createElement(BrowserRouter, { useTransitions: false }, createElement(AppHarness)));
  const firstSearchButton = view.getByRole('button', { name: 'Open paper' });
  fireEvent.click(firstSearchButton);
  await waitFor(() => assert.equal(keptCount, 1));
  fireEvent.click(view.getByRole('button', { name: 'Switch tab' }));
  await waitFor(() => assert.equal(keptCount, 0));
  assert.ok(view.getByRole('button', { name: 'Open paper' }) === firstSearchButton, 'tab switch must reuse the same Search mount');
  fireEvent.click(view.getByRole('button', { name: 'Open author' }));
  await waitFor(() => assert.equal(firstSearchButton.isConnected, false, 'leaving after closing paper must unmount Search'));

  // 2. Search with paper -> /search -> replace to same q -> open paper -> Back must not duplicate the first visit.
  fireEvent.click(view.getByRole('button', { name: 'Back from author' }));
  const searchOne = await view.findByRole('button', { name: 'Open paper' });
  fireEvent.click(searchOne);
  await waitFor(() => assert.equal(keptCount, 1));
  fireEvent.click(view.getByRole('button', { name: 'Sidebar search' }));
  const searchTwo = await waitFor(() => {
    const button = view.getByRole('button', { name: 'Open paper' });
    assert.notEqual(button, searchOne);
    return button;
  });
  fireEvent.click(view.getByRole('button', { name: 'Type signals' }));
  fireEvent.click(searchTwo);
  await waitFor(() => assert.equal(keptCount, 2));
  fireEvent.click(view.getByRole('button', { name: 'Go back' }));
  await waitFor(() => assert.ok(view.getByRole('button', { name: 'Paper open' }) === searchOne));
  assert.equal(keptCount, 1, 'Back must drop the newer visit instead of duplicating the earlier one');
  assert.equal(searchTwo.isConnected, false, 'the newer duplicate Search mount must unmount on Back');

  // 3. Replace across different pageKeys (/lists/1 -> /lists) must not inherit retention.
  cleanup();
  keptCount = 0;
  window.history.replaceState({ idx: 0 }, '', '/lists/list_1');
  const listsView = render(createElement(BrowserRouter, { useTransitions: false }, createElement(AppHarness)));
  fireEvent.click(listsView.getByRole('button', { name: 'folder closed' }));
  await waitFor(() => assert.equal(keptCount, 1));
  fireEvent.click(listsView.getByRole('button', { name: 'Replace with lists' }));
  const rootListBtn = await listsView.findByRole('button', { name: 'root closed' });
  await waitFor(() => assert.equal(keptCount, 0, 'replace onto a different page must not inherit retention'));
  fireEvent.click(listsView.getByRole('button', { name: 'Leave list' }));
  await waitFor(() => assert.equal(rootListBtn.isConnected, false));
});

test('Back restores scroll position on a kept page whose location key changed via replace', async t => {
  const app = await startAppModules();
  const scrollCalls: number[] = [];
  let currentY = 0;
  const realScrollTo = window.scrollTo;
  const realScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => currentY });
  window.scrollTo = (arg?: ScrollToOptions | number, y?: number) => {
    const top = typeof arg === 'object' && arg !== null ? (arg.top ?? 0) : (y ?? 0);
    currentY = top;
    scrollCalls.push(top);
  };
  t.after(async () => {
    cleanup();
    await app.close();
    window.scrollTo = realScrollTo;
    if (realScrollY) Object.defineProperty(window, 'scrollY', realScrollY);
    window.history.replaceState(null, '', '/');
  });

  const { default: Pages } = await app.load<{ default: Pages }>('/src/components/layout/route-pages');
  const { default: PageTransition } = await app.load<{ default: (props: { children?: ReactNode }) => ReactElement }>('/src/components/layout/page-transition');
  const { PageTransitionCustomProvider } = await app.load<{ PageTransitionCustomProvider: (props: { value: unknown; children?: ReactNode }) => ReactElement }>('/src/hooks/use-page-transition-custom');
  const { isSamePageVisit, useKeptRoutes } = await app.load<{
    isSamePageVisit: SameVisitFn;
    useKeptRoutes: (route: string, sameVisit?: boolean) => { kept: string[]; keep: Keep };
  }>('/src/hooks/use-kept-routes');
  const { useKeepPage } = await app.load<{ useKeepPage: (open: boolean) => void }>('/src/hooks/use-keep-page');

  function SearchMock() {
    const navigate = useNavigate();
    useKeepPage(true);
    return createElement('div', null,
      createElement('button', { onClick: () => void navigate('/search?q=signals', { replace: true }) }, 'Type search'),
      createElement('button', { onClick: () => void navigate('/author/A1') }, 'Open author'));
  }
  function AuthorMock() {
    const navigate = useNavigate();
    return createElement('button', { onClick: () => void navigate(-1) }, 'Go back');
  }
  function AppHarness() {
    const location = useLocation();
    const navigationType = useNavigationType();
    const pageKey = routePageKey(location.pathname);
    const currentVisit: RouteVisit = { key: location.key, pathname: location.pathname, search: location.search, pageKey };
    const [visit, setVisit] = useState({ current: currentVisit, sameVisit: false });
    const sameVisit = visit.current.key !== currentVisit.key
      ? isSamePageVisit(visit.current, currentVisit, navigationType)
      : visit.sameVisit;
    if (visit.current.key !== currentVisit.key) setVisit({ current: currentVisit, sameVisit });
    const { kept, keep } = useKeptRoutes(location.key, sameVisit);
    const custom = { key: location.key, direction: 0 };
    return createElement(PageTransitionCustomProvider, { value: custom },
      createElement(Pages, {
        route: location.key, sameVisit, kept, keep, custom,
        children: createElement(Routes, { location, key: pageKey },
          createElement(Route, { path: '/search', element: createElement(PageTransition, null, createElement(SearchMock)) }),
          createElement(Route, { path: '/author/:id', element: createElement(PageTransition, null, createElement(AuthorMock)) })),
      }));
  }

  window.history.replaceState({ idx: 0 }, '', '/search');
  const view = render(createElement(BrowserRouter, { useTransitions: false }, createElement(AppHarness)));
  fireEvent.click(view.getByRole('button', { name: 'Type search' }));
  await act(async () => {
    currentY = 800;
    fireEvent.scroll(window);
  });
  fireEvent.click(view.getByRole('button', { name: 'Open author' }));
  await waitFor(() => assert.ok(view.getByRole('button', { name: 'Go back' })));
  scrollCalls.length = 0;
  currentY = 0;
  fireEvent.click(view.getByRole('button', { name: 'Go back' }));
  await waitFor(() => assert.ok(scrollCalls.includes(800), `expected scrollTo(800), got ${JSON.stringify(scrollCalls)}`));
});
