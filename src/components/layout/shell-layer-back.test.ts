import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useRef, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadShellLayers } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { type Paper, paperLegacyAdapter } from '../../models/paper.ts';

const paper = (name: string) => paperLegacyAdapter({ id: name, title: name, doi: `10.1234/${name}`, year: 2011, citationCount: 5 });

const end = (element: Element, animationName: string) => act(() => {
  fireEvent(element, Object.assign(new window.Event('animationend', { bubbles: true }), { animationName }));
});

/**
 * Search with a paper open, its citation graph over it and a paper of the graph's over that,
 * in the Mac app's shell and with the app's own stylesheets.
 */
async function shell(t: TestContext, { reducedMotion = false } = {}) {
  mockDesktop(() => null);
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { CSS: window.CSS, HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  Object.assign(document.documentElement.dataset, { platform: 'macos', shell: 'sidebar' });
  const { RoutePages, PageTransition, PaperOverlay, Sheet, RelatedCardLayer, PageTransitionCustomProvider, useKeptRoutes, contexts, auth, styles, close } = await loadShellLayers();
  const { LanguageContext, AnalyticsContext, TitlebarSlotContext, ToolbarSlotContext } = contexts;
  t.after(async () => {
    cleanup();
    document.head.replaceChildren();
    for (const name of ['platform', 'shell']) Reflect.deleteProperty(document.documentElement.dataset, name);
    Reflect.deleteProperty(document, 'fonts');
    for (const key of ['paperTokDesktop', 'CSS', 'HTMLAnchorElement', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
    await close();
    window.history.replaceState(null, '');
  });
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: [paper('B')] })));
  for (const css of styles) {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    // jsdom answers no media feature: with less motion asked for, those blocks apply outright.
    for (const rule of reducedMotion ? style.sheet!.cssRules : []) {
      if (rule instanceof window.CSSMediaRule && rule.media.mediaText.includes('prefers-reduced-motion: reduce')) rule.media.mediaText = 'all';
    }
  }
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };

  function SearchPage() {
    const [overlay, setOverlay] = useState(false);
    const [graph, setGraph] = useState(false);
    const [selected, setSelected] = useState<Paper | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const returnFocus = useRef(null);
    return createElement('div', null,
      createElement('button', { onClick: () => setOverlay(true) }, 'Open result'),
      createElement(PaperOverlay, { open: overlay, onClose: () => setOverlay(false) },
        createElement('button', { onClick: () => setGraph(true) }, 'Connections'),
        graph && createElement(Sheet, {
          paper: paper('A'), pointerOpen: true, returnFocus, detailOpen, onClose: () => setGraph(false),
          onSelectPaper(item) { setSelected(item); setDetailOpen(true); },
          detail: selected ? (covered, instant, graphOpen) => createElement(RelatedCardLayer, {
            open: detailOpen && graphOpen, covered, instant, returnFocus,
            onClose: () => setDetailOpen(false), onClosed: () => setSelected(null),
          }, createElement('h2', null, selected.title)) : undefined,
        })));
  }
  function Shell({ route, direction }: { route: string; direction: number }) {
    const { kept, keep } = useKeptRoutes(route);
    const [titlebar, setTitlebar] = useState<HTMLElement | null>(null);
    const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
    const custom = { direction, lateral: false, historyDirection: direction, exploration: true };
    return createElement(TitlebarSlotContext, { value: titlebar }, createElement(ToolbarSlotContext, { value: toolbar },
      createElement('header', null, createElement('span', { ref: setTitlebar }), createElement('span', { ref: setToolbar })),
      createElement(PageTransitionCustomProvider, { value: custom },
        createElement('div', { id: 'main-content' },
          createElement(RoutePages, { route, kept, keep, custom },
            createElement(PageTransition, { key: route }, route === 'search' ? createElement(SearchPage) : createElement('h1', null, route)))))));
  }
  const visit = (route: string, index: number, direction: number) => {
    window.history.replaceState({ idx: index }, '');
    return createElement(MemoryRouter, null, createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => {} } },
        createElement(Shell, { route, direction }))));
  };
  const view = render(visit('search', 0, 0));
  const press = (button: string | HTMLElement) => {
    const target = typeof button === 'string' ? screen.getByRole('button', { name: button }) : button;
    // Only a pointer gives the graph its motion, and only a pointer's click has a `detail`.
    fireEvent.pointerDown(target);
    fireEvent.click(target, { detail: 1 });
  };
  press('Open result');
  press('Connections');
  const graph = await screen.findByRole('dialog', { name: 'Citation graph' });
  press(await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ }));
  press(await within(graph).findByRole('button', { name: 'Open paper' }));
  const card = await screen.findByRole('dialog', { name: 'Related paper' });
  const overlay = document.querySelector<HTMLElement>('.paper-overlay')!;
  const author = () => screen.getByRole('heading', { name: 'Author', hidden: true }).closest<HTMLElement>('.page-transition')!;
  return {
    graph, card, overlay, press,
    async openAuthor() {
      view.rerender(visit('Author', 1, 1));
      end(author(), 'pageEnterTravel');
      // The layers hear that their page was hidden when React gets to it.
      await waitFor(() => assert.ok([overlay, graph, card].every(layer => layer.hasAttribute('inert'))));
    },
    back() {
      view.rerender(visit('search', 0, -1));
      assert.equal(author().dataset.pageMotion, 'leave');
      return author();
    },
    /** Back from the page itself, with its layers still open. */
    leave() {
      const leaving = screen.getByRole('button', { name: 'Open result', hidden: true }).closest<HTMLElement>('.page-transition')!;
      view.rerender(visit('Feed', -1, -1));
      assert.equal(leaving.dataset.pageMotion, 'leave');
      return leaving;
    },
  };
}

const animation = (element: Element) => window.getComputedStyle(element).animationName;
const level = (element: Element) => Number(window.getComputedStyle(element).zIndex);

test("Back from an author of a graph's paper slides that page off the layers it came from", async t => {
  const { graph, card, overlay, press, openAuthor, back } = await shell(t);
  await openAuthor();
  const leaving = back();
  assert.match(animation(leaving), /pageLeaveOverReader/);
  for (const layer of [overlay, graph, card]) {
    assert.ok(layer.isConnected, 'the layer is the one left, not a new one');
    assert.ok(level(layer) < level(leaving), 'the page leaving is over the layer');
    assert.doesNotMatch(animation(layer), /pageEnterTravel|pageCover/, 'the layer does not arrive again');
  }
  assert.ok(level(overlay) < level(graph), 'the graph stays over the paper it was opened from');
  end(leaving, 'pageLeaveOverReader');
  await waitFor(() => assert.ok(!leaving.isConnected));

  press('Back to citations');
  await waitFor(() => assert.equal(card.dataset.pageLayer, 'leave'));
  await waitFor(() => assert.ok(!card.isConnected));
  press('Back from Citation graph');
  await waitFor(() => assert.equal(graph.dataset.pageLayer, 'leave'));
  await waitFor(() => assert.ok(!graph.isConnected));
  assert.ok(overlay.isConnected && !overlay.hasAttribute('inert'));
});

test('with Reduce Motion the same Back fades the page over the layers', async t => {
  const { graph, card, overlay, openAuthor, back } = await shell(t, { reducedMotion: true });
  await openAuthor();
  const leaving = back();
  assert.match(animation(leaving), /pageFadeOut/);
  assert.doesNotMatch(animation(leaving), /pageLeaveOverReader/);
  for (const layer of [overlay, graph, card]) {
    assert.ok(level(layer) < level(leaving));
    assert.doesNotMatch(animation(layer), /pageEnterTravel|pageCover/);
  }
});

test('the layers of the page that Back leaves go with it, on top', async t => {
  const { graph, overlay, leave } = await shell(t);
  const leaving = leave();
  for (const layer of [overlay, graph]) assert.ok(level(layer) > level(leaving));
});

test('a second Back before the page is gone leaves the graph open', async t => {
  const { graph, card, press, openAuthor, back } = await shell(t);
  await openAuthor();
  const leaving = back();
  press(await screen.findByRole('button', { name: 'Back to citations' }));
  end(leaving, 'pageLeaveOverReader');
  await waitFor(() => assert.ok(!leaving.isConnected && !card.isConnected));
  assert.ok(graph.isConnected && !graph.hasAttribute('inert'));
});
