import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

const paper = paperLegacyAdapter({
  id: '2611.00024', title: 'Optical signals', abstract: 'A series of weak pulses.', year: 2026,
  authors: Array.from({ length: 12 }, (_, index) => ({ name: `Author ${index + 1}`, id: `https://openalex.org/A${index + 1}` })),
});
const LAYOUT = { url: 'https://arxiv.org/html/2611.00024/layout.png', caption: 'Figure 1. Layout' };
const PULSES = { url: 'https://arxiv.org/html/2611.00024/pulses.png', caption: 'Figure 2. Pulses' };

/**
 * A desktop card, on screen from the start: in the feed, on the paper's own
 * page, or in Search, which hands one card paper after paper. A `narrow` one
 * shows no column beside its abstract. The pictures of `stalled` figures wait
 * for the test.
 */
async function card(t: TestContext, article = paper, {
  on = 'feed', publicMode = false, narrow = false, stalled = [] as (typeof LAYOUT)[],
} = {}) {
  const { IntersectionObserver: RealObserver, Image: RealImage } = globalThis;
  let cross!: (ratio: number) => void;
  globalThis.IntersectionObserver = class extends RealObserver {
    constructor(callback: IntersectionObserverCallback) {
      super(callback);
      this.observe = target => {
        if (!target.matches('.pc')) return;
        const rect = target.getBoundingClientRect();
        cross = intersectionRatio => callback([{ target, isIntersecting: intersectionRatio > 0, intersectionRatio, time: performance.now(),
          boundingClientRect: rect, intersectionRect: rect, rootBounds: null }], this);
      };
    }
  };
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  Object.assign(globalThis, { Image: class {
    src = '';
    naturalWidth = 300;
    naturalHeight = 200;
    decode() { return stalled.some(({ url }) => url === this.src) ? released : Promise.resolve(); }
  } });
  t.mock.method(window.Element.prototype, 'getClientRects', function boxes(this: Element) {
    return narrow && this.matches('.dpc-side') ? [] : [this.getBoundingClientRect()];
  });
  mockDesktop(() => null);
  const worker = stubWorker();
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, auth, close } = await loadPaperCard();
  t.after(async () => {
    t.mock.timers.reset();
    cleanup();
    worker.stop();
    Object.assign(globalThis, { IntersectionObserver: RealObserver, Image: RealImage });
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  const tree = (shown: typeof paper) => {
    const content = createElement(MemoryRouter, null,
      createElement(AuthContext.Provider, { value: { user: null, institution: null } },
        createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
          createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
            createElement(LanguageProvider, null,
              createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
                createElement(PaperCard, { paper: shown, publicMode, titleAs: on === 'page' ? 'h1' : 'h2', analyticsSurface: on })))))));
    return on === 'feed'
      ? createElement('div', { className: 'feed-container', tabIndex: -1 }, createElement('div', { className: 'feed-snap-item' }, content))
      : content;
  };
  const view = render(tree(article));
  /** Puts this much of the card on screen. */
  const show = (ratio: number) => act(() => cross(ratio));
  show(1);
  const route = worker.hold('/resources/figures');
  return {
    show,
    /** Hands the card another paper, or more about the same one. */
    hand: (next: typeof paper) => view.rerender(tree(next)),
    async answer(...figures: (typeof LAYOUT)[]) {
      await route.requested();
      await act(async () => { route.answer({ figures }); await new Promise(setImmediate); });
    },
    /** Stops the clock once the figures are asked for. Returns what moves it on, in ms. */
    async stopClock() {
      await route.requested();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      return (ms: number) => act(() => { t.mock.timers.tick(ms); });
    },
    release: () => act(async () => { release(); await new Promise(setImmediate); }),
    /** The names of the figures it shows. */
    figures: () => screen.queryAllByRole('button', { name: /^Enlarge / }).length
      ? within(screen.getByRole('group', { name: /^Figure/ })).getAllByText(/^Fig\. /).map(label => label.textContent) : [],
    /** The part of the card beside the abstract, or none on a card of one column. */
    column: () => document.querySelector('.dpc')!.getAttribute('data-figures'),
    /** Whether the authors are on their way out, where nothing can be pressed. */
    leaving: () => document.querySelector('.dpc-authors-room')?.hasAttribute('inert') ?? false,
    /** Whether the figures are still coming in. */
    changing: () => document.querySelector('.dpc')!.hasAttribute('data-changing'),
    worker,
    auth,
  };
}

/** Longer than figures take to come in. */
const settled = () => act(() => new Promise<void>(resolve => { setTimeout(resolve, 350); }));

/** The value of a fact in the Overview box, or null when the box leaves it out. */
const fact = (label: string) => screen.queryByText(label, { selector: 'dt' })?.nextElementSibling?.textContent ?? null;

test('the Overview says what is known about a paper and leaves out the rest', async t => {
  await card(t);
  assert.equal(fact('Published'), '2026');
  assert.equal(fact('Source'), 'arXiv');
  for (const unknown of ['Citations', 'Venue', 'Study type', 'Registered trial', 'Audio', "Why it's here"]) assert.equal(fact(unknown), null);
  assert.ok(!screen.queryByText(/citation/));
});

test('a confirmed zero is not a missing count', async t => {
  await card(t, { ...paper, citationCount: 0, citationCountKnown: true });
  assert.equal(fact('Citations'), '0');
});

const JOURNAL = 'Optics Letters';
const venueLinks = () => screen.queryAllByRole('link', { name: JOURNAL }).map(link => link.getAttribute('href'));

test('a journal without a page is named and leads nowhere', async t => {
  await card(t, { ...paper, journal: JOURNAL });
  assert.equal(fact('Venue'), JOURNAL);
  assert.equal(fact('Source'), null);
  assert.deepEqual(venueLinks(), []);
});

for (const [reader, publicMode, page] of [['a reader', false, '/explorer/source/S4210180466'], ['a visitor', true, '/public/entity/source/S4210180466']] as const) {
  test(`a journal with a page is a link to it for ${reader}`, async t => {
    await card(t, { ...paper, journal: JOURNAL, venueId: 'S4210180466' }, { on: 'page', publicMode });
    assert.equal(fact('Venue'), JOURNAL);
    assert.deepEqual([...new Set(venueLinks())], [page]);
  });
}

test('two fingers anywhere over an open abstract move its words and leave the feed where it is', async t => {
  await card(t);
  const paged = t.mock.fn();
  window.addEventListener('wheel', paged);
  t.after(() => window.removeEventListener('wheel', paged));
  const region = screen.getByRole('group', { name: 'Abstract' });
  const toggle = screen.getByRole('button', { name: 'Read full abstract' });
  assert.ok(fireEvent.wheel(toggle, { deltaY: 90 }));
  assert.equal(paged.mock.callCount(), 1);
  assert.equal(region.scrollTop, 0);
  fireEvent.click(toggle);
  assert.equal(fireEvent.wheel(toggle, { deltaY: 90 }), false);
  assert.equal(region.scrollTop, 90);
  assert.ok(fireEvent.wheel(toggle, { deltaY: 90, ctrlKey: true }), 'a pinch still zooms');
  assert.equal(region.scrollTop, 90);
  assert.equal(paged.mock.callCount(), 2);
  fireEvent.click(toggle);
  assert.ok(fireEvent.wheel(toggle, { deltaY: 90 }));
});

for (const [place, on] of [['in the feed', 'feed'], ['on a page of its own', 'page']] as const) {
  test(`figures that come after their card take the place of its author list ${place}`, async t => {
    const { answer, figures, column, leaving, changing, stopClock } = await card(t, paper, { on });
    assert.ok(screen.getByRole('heading', { name: /^Authors/ }));
    assert.equal(column(), 'expected', 'their column is there from the start');
    fireEvent.click(screen.getByRole('button', { name: 'Read full abstract' }));
    const wait = await stopClock();
    await answer(LAYOUT, PULSES);
    wait(1);
    assert.ok(leaving() && changing());
    assert.ok(screen.getByRole('heading', { name: /^Authors/ }), 'the authors fade before they go');
    assert.deepEqual(figures(), ['Fig. 1', 'Fig. 2'], 'with the figures already in their place');
    wait(1000);
    assert.ok(!screen.queryByRole('heading', { name: /^Authors/ }));
    assert.ok(!changing());
    assert.deepEqual(figures(), ['Fig. 1', 'Fig. 2']);
  });
}

test('late figures push the Overview down from where it was, and leave it in use', async t => {
  const { answer, stopClock } = await card(t, { ...paper, journal: JOURNAL, venueId: 'S4210180466' });
  const real = window.Element.prototype.getBoundingClientRect;
  t.mock.method(window.Element.prototype, 'getBoundingClientRect', function place(this: Element) {
    if (!this.matches('.dpc-overview')) return real.call(this);
    return { ...real.call(this), top: this.previousElementSibling ? 540 : 120 };
  });
  const overview = document.querySelector<HTMLElement>('.dpc-overview')!;
  const venue = within(overview).getByRole('link', { name: JOURNAL });
  venue.focus();
  const wait = await stopClock();
  await answer(LAYOUT);
  wait(1000);
  assert.equal(overview.style.getPropertyValue('--dpc-from'), '', 'a reader in the column holds the figures');
  venue.blur();
  wait(400);
  assert.equal(overview.style.getPropertyValue('--dpc-from'), '-420px');
  assert.ok(overview.isConnected && !overview.closest('[inert]'), 'the same box, which can be pressed all along');
  wait(1000);
  assert.ok(overview.isConnected && venue.isConnected);
});

test('an abstract arrives where there was none, and takes the place of another at once', async t => {
  const { hand } = await card(t, { ...paper, abstract: '' }, { on: 'page' });
  const late = () => document.querySelector('.dpc-abstract')!.hasAttribute('data-late');
  assert.ok(!late());
  hand(paper);
  assert.ok(screen.getByText(paper.abstract));
  assert.ok(late());
  hand({ ...paper, abstract: 'A series of weak pulses, whole.' });
  assert.ok(screen.getByText('A series of weak pulses, whole.'));
  assert.ok(!late(), 'words being read do not fade');
});

/** Opens the only paper in the card's Connections. */
async function openConnection(t: TestContext, connection: object) {
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const borrowed = { CSS: window.CSS, HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect, matchMedia: window.matchMedia };
  Object.assign(globalThis, borrowed);
  const { worker, auth } = await card(t, { ...paper, doi: '10.1234/a' });
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  t.after(() => {
    Reflect.deleteProperty(document, 'fonts');
    for (const key of Object.keys(borrowed)) Reflect.deleteProperty(globalThis, key);
  });
  worker.hold('/citation-graph').answer({ references: [connection] });
  fireEvent.click(screen.getByRole('button', { name: 'Connections' }), { detail: 1 });
  fireEvent.click(await screen.findByRole('button', { name: /Detector noise$/ }, { timeout: 15_000 }));
  const open = await screen.findByRole('button', { name: 'Open paper' });
  return { open, layer: () => within(screen.getByRole('dialog', { name: 'Related paper' })) };
}
const CONNECTION = { id: 'W2', title: 'Detector noise', abstract: 'A survey of its sources.', year: 2011 };

test('a paper opened from Connections is whole under its skeleton, which then goes', async t => {
  const { open, layer } = await openConnection(t, { ...CONNECTION, doi: '10.1234/b' });
  fireEvent.click(open);
  const wait = layer().getByRole('status');
  await waitFor(() => assert.ok(layer().getByRole('heading', { name: CONNECTION.title })), { timeout: 15_000 });
  assert.ok(wait.isConnected, 'the same skeleton dissolves over the paper');
  assert.ok(!wait.hasAttribute('role') && !wait.textContent, 'and no longer says that it loads');
  await waitFor(() => assert.ok(!wait.isConnected));
  assert.ok(layer().getByRole('heading', { name: CONNECTION.title }));
});

test('a paper from Connections with nothing to wait for opens without a skeleton', async t => {
  const { open, layer } = await openConnection(t, CONNECTION);
  // Its record is here before the next frame, which the test holds back.
  const frames: FrameRequestCallback[] = [];
  t.mock.method(globalThis, 'requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  await act(async () => { fireEvent.click(open); await Promise.resolve(); });
  assert.ok(layer().getByRole('heading', { name: CONNECTION.title }));
  assert.ok(!document.querySelector('.related-card-overlay [data-leaving]'));
});

test('a card that leaves the screen while its authors fade comes back with its figures', async t => {
  const { show, answer, figures, leaving, changing, stopClock } = await card(t);
  const wait = await stopClock();
  await answer(LAYOUT);
  wait(1);
  assert.ok(leaving());
  show(0);
  show(1);
  assert.ok(!leaving() && !changing());
  assert.deepEqual(figures(), ['Fig. 1']);
});

const authorRow = () => within(document.querySelector<HTMLElement>('.dpc-side')!).getAllByRole('link')[0];
const escape = () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); };
const deselect = () => { window.getSelection()!.removeAllRanges(); };
const inUse: [use: string, start: () => void, stop: () => void][] = [
  ['is on one of the authors', () => authorRow().focus(), () => authorRow().blur()],
  ['has the list of authors open', () => fireEvent.click(screen.getByRole('button', { name: 'Show all 12' })), escape],
  ['has a menu open', () => fireEvent.click(screen.getByRole('button', { name: 'More actions' })), escape],
  ['has selected from a name to the abstract', () => window.getSelection()!.setBaseAndExtent(authorRow(), 0, screen.getByText(paper.abstract), 0), deselect],
  ['has selected from the abstract to a name', () => window.getSelection()!.setBaseAndExtent(screen.getByText(paper.abstract), 0, authorRow(), 1), deselect],
];
for (const [use, start, stop] of inUse) {
  test(`late figures wait while the reader ${use}`, async t => {
    const { answer, figures } = await card(t);
    act(start);
    await answer(LAYOUT);
    await settled();
    assert.deepEqual(figures(), []);
    assert.ok(authorRow());
    act(stop);
    // Closing the list gives the focus back to its row, which is one of them.
    await waitFor(() => assert.ok(!document.querySelector('[aria-expanded="true"]')));
    act(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await waitFor(() => assert.deepEqual(figures(), ['Fig. 1']), { timeout: 5_000 });
  });
}

test('a card that shows no column has a button for late figures, and their box when it comes back', async t => {
  const { show, answer, figures, column } = await card(t, paper, { narrow: true });
  await answer(LAYOUT);
  fireEvent.click(await screen.findByRole('button', { name: 'View figures' }));
  assert.ok(await screen.findByRole('dialog', { name: 'Figure 1' }));
  assert.notEqual(column(), 'shown', 'the abstract keeps its lines');
  escape();
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  assert.deepEqual(figures(), []);
  show(0);
  assert.equal(column(), 'shown');
  assert.deepEqual(figures(), ['Fig. 1']);
});

test('a page that learns later that its paper is on arXiv gets its figures', async t => {
  const journal = { ...paper, id: 'W2104549677', doi: '10.1364/OL.24.000001', arxivId: undefined };
  const { hand, answer, figures, column } = await card(t, journal, { on: 'page' });
  assert.equal(column(), null);
  hand({ ...journal, arxivId: '2611.00024' });
  assert.equal(column(), null, 'nothing moves until they are here');
  await answer(LAYOUT);
  await waitFor(() => assert.deepEqual(figures(), ['Fig. 1']));
});

test('another paper in the same card starts with its abstract closed', async t => {
  const { hand } = await card(t, paper, { on: 'search' });
  fireEvent.click(screen.getByRole('button', { name: 'Read full abstract' }));
  hand({ ...paper, id: '2611.00025', arxivId: '2611.00025', title: 'Detector noise', abstract: 'A survey of its sources.' });
  assert.ok(screen.getByRole('button', { name: 'Read full abstract' }));
});

test("a page keeps the abstract open when the reader's library knows the paper by another id", async t => {
  const { hand } = await card(t, paper, { on: 'page' });
  fireEvent.click(screen.getByRole('button', { name: 'Read full abstract' }));
  hand({ ...paper, id: 'W2104549677' });
  assert.ok(screen.getByRole('button', { name: 'Show less' }));
});

test('a card on its way out keeps the figure the reader is leaving', async t => {
  const { show, answer, figures } = await card(t);
  await answer(LAYOUT, PULSES);
  await waitFor(() => assert.deepEqual(figures(), ['Fig. 1', 'Fig. 2']));
  fireEvent.click(screen.getByRole('button', { name: 'Figure 2' }));
  show(0.05);
  assert.ok(screen.getByRole('button', { name: 'Enlarge Figure 2' }));
  show(0);
  assert.ok(screen.getByRole('button', { name: 'Enlarge Figure 1' }));
});

test('late figures are in place when a card that left the screen comes back', async t => {
  const { show, answer, figures, changing, release } = await card(t, paper, { stalled: [LAYOUT] });
  await answer(LAYOUT);
  show(0);
  await release();
  assert.deepEqual(figures(), ['Fig. 1']);
  assert.ok(!changing(), 'with no change to watch');
});

test('a paper without figures gives up their column once it is off screen', async t => {
  const { show, answer, column } = await card(t);
  await answer();
  assert.equal(column(), 'expected', 'the abstract keeps its lines while the reader has them in front');
  show(0);
  assert.equal(column(), null);
  assert.ok(screen.getByRole('heading', { name: /^Authors/ }));
});

test('a paper with nobody to list there has no column for the figures it may have', async t => {
  const { column } = await card(t, { ...paper, authors: [] });
  assert.equal(column(), null);
});

test('a picture that comes late joins the others off screen', async t => {
  const { show, hand, answer, figures, release } = await card(t, paper, { stalled: [PULSES] });
  await answer(LAYOUT, PULSES);
  await waitFor(() => assert.deepEqual(figures(), ['Fig. 1']), { timeout: 5_000 });
  await release();
  hand({ ...paper, citationCount: 3, citationCountKnown: true });
  assert.deepEqual(figures(), ['Fig. 1']);
  show(0);
  assert.deepEqual(figures(), ['Fig. 1', 'Fig. 2']);
});
