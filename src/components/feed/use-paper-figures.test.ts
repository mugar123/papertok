import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';

const PAPER = paperLegacyAdapter({ id: '2611.00024', title: 'Optical signals', abstract: 'A series of weak pulses.' });
const NEXT = paperLegacyAdapter({ id: '2611.00025', title: 'Detector noise', abstract: 'A survey of its sources.' });
const JOURNAL = paperLegacyAdapter({ id: 'W2104549677', doi: '10.1038/nature15393', title: 'Genetic variation', abstract: 'A reference.' });
const LAYOUT = { url: 'https://arxiv.org/html/2611.00024/layout.png', caption: 'Layout' };
const PULSES = { url: 'https://arxiv.org/html/2611.00024/pulses.png', caption: 'Pulses' };
const NOISE = { url: 'https://arxiv.org/html/2611.00024/noise.png', caption: 'Noise' };

/** Cards in the feed that say which figures they have. The test decodes their pictures. */
async function feed(t: TestContext, ...papers: Paper[]) {
  const pictures = new Map<string, ((loaded: boolean) => void)[]>();
  const RealImage = globalThis.Image;
  Object.assign(globalThis, { Image: class {
    src = '';
    naturalWidth = 0;
    naturalHeight = 0;
    decode() {
      return new Promise<void>((resolve, reject) => {
        pictures.set(this.src, [...pictures.get(this.src) ?? [], loaded => {
          if (loaded) Object.assign(this, { naturalWidth: 300, naturalHeight: 200 });
          (loaded ? resolve : reject)();
        }]);
      });
    }
  } });
  const slots = new Map<Element, (ratio: number) => void>();
  const RealObserver = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class extends RealObserver {
    constructor(callback: IntersectionObserverCallback) {
      super(callback);
      this.observe = target => {
        const rect = target.getBoundingClientRect();
        slots.set(target, intersectionRatio => callback([{ target, isIntersecting: true, intersectionRatio, time: 0,
          boundingClientRect: rect, intersectionRect: rect, rootBounds: null }], this));
      };
    }
  };
  const worker = stubWorker();
  const route = worker.hold('/resources/figures');
  const asked: (string | null)[] = [];
  const { fetch } = globalThis;
  globalThis.fetch = (...request) => {
    asked.push(new URL(String(request[0])).searchParams.get('arxiv_id'));
    return fetch(...request);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    t.mock.timers.reset();
    worker.stop();
    Object.assign(globalThis, { Image: RealImage, IntersectionObserver: RealObserver });
    await app.close();
  });
  const { usePaperFigures } = await app.load<typeof import('./use-paper-figures.ts')>('/src/components/feed/use-paper-figures');
  function Card({ paper, visible }: { paper: Paper; visible: boolean }) {
    const node = useRef<HTMLDivElement>(null);
    const figures = usePaperFigures(paper, node, visible);
    return createElement('div', { className: 'feed-snap-item' }, createElement('div', { ref: node },
      createElement('output', null, figures ? figures.map(figure => figure.caption).join(', ') || 'none' : 'waiting')));
  }
  const tree = (on?: number) => createElement('div', { className: 'feed-container' },
    papers.map((paper, index) => createElement(Card, { key: paper.id, paper, visible: index === on })));
  let view = render(tree());
  const settle = () => act(async () => { await new Promise(setImmediate); });
  return {
    asked,
    route,
    /** Turns to a card, or to a place with none of them. */
    show: (index?: number) => view.rerender(tree(index)),
    /** Says how much of a card is on the next screen down. */
    near: (index: number, ratio = 1) => act(() => slots.get(document.querySelectorAll('.feed-snap-item')[index])!(ratio)),
    /** Takes the cards out and brings them back. */
    remount() { view.unmount(); view = render(tree()); },
    shown: (index = 0) => screen.getAllByRole('status')[index].textContent,
    async wait(ms: number) { act(() => { t.mock.timers.tick(ms); }); await settle(); },
    async answer(...figures: typeof LAYOUT[]) { route.answer({ figures }); await settle(); },
    async refuse() { route.refuse(503, 'UNAVAILABLE'); await settle(); },
    async decode({ url }: typeof LAYOUT, loaded = true) { pictures.get(url)!.forEach(done => done(loaded)); await settle(); },
  };
}

test('a card asks for its figures once it stays on screen and shows them when every picture is decoded', async t => {
  const { asked, show, shown, wait, answer, decode } = await feed(t, PAPER);
  show(0);
  await wait(150);
  show();
  await wait(5_000);
  assert.deepEqual(asked, [], 'paging past a paper asks for nothing');
  show(0);
  await wait(1_000);
  assert.deepEqual(asked, ['2611.00024']);
  await answer(LAYOUT, PULSES);
  await decode(LAYOUT);
  await wait(200);
  assert.equal(shown(), 'waiting');
  await decode(PULSES);
  assert.equal(shown(), 'Layout, Pulses');
});

test('a card takes its first four figures', async t => {
  const { show, shown, wait, answer, decode } = await feed(t, PAPER);
  const listed = Array.from({ length: 6 }, (_, index) => ({ url: `https://arxiv.org/html/2611.00024/x${index + 1}.png`, caption: `${index + 1}` }));
  show(0);
  await wait(1_000);
  await answer(...listed);
  for (const figure of listed.slice(0, 4)) await decode(figure);
  assert.equal(shown(), '1, 2, 3, 4');
});

test('the next paper is prepared in advance, after the one on screen has its answer', async t => {
  const { asked, near, show, shown, wait, answer, decode } = await feed(t, PAPER, NEXT);
  show(0);
  near(1);
  await wait(5_000);
  assert.deepEqual(asked, ['2611.00024']);
  await answer(LAYOUT);
  assert.deepEqual(asked, ['2611.00024', '2611.00025']);
  await decode(LAYOUT);
  assert.equal(shown(1), 'Layout');
  show(1);
  assert.equal(shown(1), 'Layout');
});

test('a paper that is next only for a moment asks for nothing', async t => {
  const { asked, near, show, wait } = await feed(t, JOURNAL, PAPER);
  show(0);
  near(1);
  await wait(400);
  near(1, 0);
  await wait(5_000);
  assert.deepEqual(asked, []);
});

test('nothing is asked in advance while the route fails, and a paper without an answer asks again on its next turn', async t => {
  const { asked, route, near, show, shown, wait, answer, refuse, decode } = await feed(t, PAPER, NEXT);
  show(0);
  near(1);
  await wait(5_000);
  await refuse();
  await wait(5_000);
  assert.deepEqual(asked, ['2611.00024']);
  assert.equal(shown(0), 'waiting', 'no answer is not a paper without figures');
  route.wait();
  show();
  show(0);
  await wait(1_000);
  assert.deepEqual(asked, ['2611.00024', '2611.00024']);
  await answer(LAYOUT);
  await decode(LAYOUT);
  assert.equal(shown(0), 'Layout');
});

test('a connection that saves data prepares nothing in advance', async t => {
  const { asked, near, show, wait } = await feed(t, PAPER);
  Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } });
  t.after(() => { Reflect.deleteProperty(navigator, 'connection'); });
  near(0);
  await wait(5_000);
  assert.deepEqual(asked, []);
  show(0);
  await wait(1_000);
  assert.deepEqual(asked, ['2611.00024']);
});

test('a paper outside arXiv has no figures and asks for none', async t => {
  const { asked, show, shown, wait } = await feed(t, JOURNAL);
  assert.equal(shown(), 'none');
  show(0);
  await wait(5_000);
  assert.deepEqual(asked, []);
});

test('a paper known to have no figures says so as soon as it comes back', async t => {
  const { asked, remount, show, shown, wait, answer } = await feed(t, PAPER);
  assert.equal(shown(), 'waiting');
  show(0);
  await wait(1_000);
  await answer();
  assert.equal(shown(), 'none');
  remount();
  assert.equal(shown(), 'none');
  assert.deepEqual(asked, ['2611.00024']);
});

test('a picture that fails stops holding the others, and a paper with none left has none to show until it is tried again', async t => {
  const { near, remount, show, shown, wait, answer, decode } = await feed(t, PAPER, NEXT);
  show(0);
  await wait(1_000);
  await answer(LAYOUT, PULSES);
  await decode(LAYOUT, false);
  assert.equal(shown(0), 'waiting');
  await decode(PULSES);
  assert.equal(shown(0), 'Pulses');
  near(1);
  await wait(1_000);
  await decode(LAYOUT, false);
  await decode(PULSES, false);
  assert.equal(shown(1), 'none');
  remount();
  show(1);
  await wait(1_000);
  await decode(LAYOUT);
  await decode(PULSES);
  assert.equal(shown(1), 'Layout, Pulses');
});

test('stalled pictures hold the others only for a moment, and each joins them when it comes', async t => {
  const { show, shown, wait, answer, decode } = await feed(t, PAPER);
  show(0);
  await wait(1_000);
  await answer(LAYOUT, PULSES, NOISE);
  await decode(PULSES);
  assert.equal(shown(), 'waiting');
  await wait(5_000);
  assert.equal(shown(), 'Pulses');
  await decode(LAYOUT);
  await wait(5_000);
  show();
  assert.equal(shown(), 'Layout, Pulses', 'one that never answers does not hold the one that came');
});

test('pictures that finish decoding after the reader left are there on the way back', async t => {
  const { show, shown, wait, answer, decode } = await feed(t, PAPER);
  show(0);
  await wait(1_000);
  await answer(LAYOUT);
  show();
  await decode(LAYOUT);
  assert.equal(shown(), 'Layout');
});

test('a stale stalled decode after cache eviction does not clobber a newer decode or overwrite decodedSets', async t => {
  const pictures = new Map<string, ((loaded: boolean) => void)[]>();
  const decodeCounts = new Map<string, number>();
  const RealImage = globalThis.Image;
  Object.assign(globalThis, { Image: class {
    src = '';
    naturalWidth = 0;
    naturalHeight = 0;
    decode() {
      decodeCounts.set(this.src, (decodeCounts.get(this.src) ?? 0) + 1);
      return new Promise<void>((resolve, reject) => {
        pictures.set(this.src, [...pictures.get(this.src) ?? [], loaded => {
          if (loaded) Object.assign(this, { naturalWidth: 300, naturalHeight: 200 });
          (loaded ? resolve : reject)();
        }]);
      });
    }
  } });
  const worker = stubWorker();
  const route = worker.hold('/resources/figures');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    t.mock.timers.reset();
    worker.stop();
    Object.assign(globalThis, { Image: RealImage });
    await app.close();
  });
  const { usePaperFigures } = await app.load<typeof import('./use-paper-figures.ts')>('/src/components/feed/use-paper-figures');
  function Standalone({ paper }: { paper: Paper }) {
    const node = useRef<HTMLDivElement>(null);
    const figures = usePaperFigures(paper, node, true);
    return createElement('div', { ref: node },
      createElement('output', null, figures ? figures.map(figure => figure.caption).join(', ') || 'none' : 'waiting'));
  }
  const settle = () => act(async () => { await new Promise(setImmediate); });
  const wait = async (ms: number) => { act(() => { t.mock.timers.tick(ms); }); await settle(); };
  const decodeNext = async (url: string, loaded = true) => {
    const next = pictures.get(url)?.shift();
    assert.ok(next, `expected pending decode for ${url}`);
    next(loaded);
    await settle();
  };

  // Run #1 for PAPER: LAYOUT decodes quickly, PULSES stalls past SET_WAIT_MS.
  const view = render(createElement(Standalone, { key: 'run-1', paper: PAPER }));
  await wait(0);
  route.answer({ figures: [LAYOUT, PULSES] });
  await settle();
  await decodeNext(LAYOUT.url, true);
  await wait(1_500);
  assert.equal(screen.getByRole('status').textContent, 'Layout');

  // Evict PAPER from the 128-entry decodedSets cache with 128 distinct papers.
  for (let i = 1; i <= 128; i += 1) {
    const id = `2611.${String(100 + i).padStart(5, '0')}`;
    const other = paperLegacyAdapter({ id, title: `Paper ${i}`, abstract: 'Abstract.' });
    const fig = { url: `https://arxiv.org/html/${id}/f.png`, caption: `F${i}` };
    route.wait();
    view.rerender(createElement(Standalone, { key: id, paper: other }));
    await wait(0);
    route.answer({ figures: [fig] });
    await settle();
    await decodeNext(fig.url, true);
  }

  // Run #2 for PAPER starts because PAPER was evicted from decodedSets.
  view.rerender(createElement(Standalone, { key: 'run-2', paper: PAPER }));
  await wait(0);
  assert.equal(screen.getByRole('status').textContent, 'waiting');
  assert.equal(decodeCounts.get(LAYOUT.url), 2);
  assert.equal(decodeCounts.get(PULSES.url), 2);

  // Stale stalled PULSES from run #1 now fails (finishing run #1 with only LAYOUT).
  // It must not write stale [Layout] into decodedSets or remove run #2 from `decoding`.
  await decodeNext(PULSES.url, false);
  assert.equal(screen.getByRole('status').textContent, 'waiting');

  // Mounting a second view of PAPER while run #2 is in flight must stay waiting
  // (proving decodedSets was not clobbered) and share run #2 (no 3rd decode).
  view.rerender(createElement('div', null,
    createElement(Standalone, { key: 'run-2', paper: PAPER }),
    createElement(Standalone, { key: 'run-2-peer', paper: PAPER }),
  ));
  await wait(0);
  assert.deepEqual(screen.getAllByRole('status').map(el => el.textContent), ['waiting', 'waiting']);
  assert.equal(decodeCounts.get(LAYOUT.url), 2);
  assert.equal(decodeCounts.get(PULSES.url), 2);

  // Completing run #2 delivers both figures cleanly to both views.
  await decodeNext(LAYOUT.url, true);
  await decodeNext(PULSES.url, true);
  assert.deepEqual(screen.getAllByRole('status').map(el => el.textContent), ['Layout, Pulses', 'Layout, Pulses']);
});

test('late completion or failure after LRU eviction without remount does not reinsert the paper or displace newer entries', async t => {
  const pictures = new Map<string, ((loaded: boolean) => void)[]>();
  const decodeCounts = new Map<string, number>();
  const RealImage = globalThis.Image;
  Object.assign(globalThis, { Image: class {
    src = '';
    naturalWidth = 0;
    naturalHeight = 0;
    decode() {
      decodeCounts.set(this.src, (decodeCounts.get(this.src) ?? 0) + 1);
      return new Promise<void>((resolve, reject) => {
        pictures.set(this.src, [...pictures.get(this.src) ?? [], loaded => {
          if (loaded) Object.assign(this, { naturalWidth: 300, naturalHeight: 200 });
          (loaded ? resolve : reject)();
        }]);
      });
    }
  } });
  const worker = stubWorker();
  const route = worker.hold('/resources/figures');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    t.mock.timers.reset();
    worker.stop();
    Object.assign(globalThis, { Image: RealImage });
    await app.close();
  });
  const { usePaperFigures } = await app.load<typeof import('./use-paper-figures.ts')>('/src/components/feed/use-paper-figures');
  function Standalone({ paper }: { paper: Paper }) {
    const node = useRef<HTMLDivElement>(null);
    const figures = usePaperFigures(paper, node, true);
    return createElement('div', { ref: node },
      createElement('output', null, figures ? figures.map(figure => figure.caption).join(', ') || 'none' : 'waiting'));
  }
  const settle = () => act(async () => { await new Promise(setImmediate); });
  const wait = async (ms: number) => { act(() => { t.mock.timers.tick(ms); }); await settle(); };
  const decodeNext = async (url: string, loaded = true) => {
    const next = pictures.get(url)?.shift();
    assert.ok(next, `expected pending decode for ${url}`);
    next(loaded);
    await settle();
  };

  // Two papers publish early at SET_WAIT_MS while a second figure stays stalled.
  const NEXT_STALLED = { url: 'https://arxiv.org/html/2611.00025/stalled.png', caption: 'Stalled' };
  const view = render(createElement(Standalone, { key: 'late-ok', paper: PAPER }));
  await wait(0);
  route.answer({ figures: [LAYOUT, PULSES] });
  await settle();
  await decodeNext(LAYOUT.url, true);
  await wait(1_500);
  assert.equal(screen.getByRole('status').textContent, 'Layout');

  route.wait();
  view.rerender(createElement(Standalone, { key: 'late-fail', paper: NEXT }));
  await wait(0);
  route.answer({ figures: [NOISE, NEXT_STALLED] });
  await settle();
  await decodeNext(NOISE.url, true);
  await wait(1_500);
  assert.equal(screen.getByRole('status').textContent, 'Noise');

  // Evict both PAPER and NEXT with 128 newer papers (oldest remaining are P1 and P2).
  const newer: Array<{ paper: Paper; url: string; caption: string }> = [];
  for (let i = 1; i <= 128; i += 1) {
    const id = `2611.${String(300 + i).padStart(5, '0')}`;
    const other = paperLegacyAdapter({ id, title: `Newer ${i}`, abstract: 'Abstract.' });
    const fig = { url: `https://arxiv.org/html/${id}/f.png`, caption: `N${i}` };
    newer.push({ paper: other, url: fig.url, caption: fig.caption });
    route.wait();
    view.rerender(createElement(Standalone, { key: id, paper: other }));
    await wait(0);
    route.answer({ figures: [fig] });
    await settle();
    await decodeNext(fig.url, true);
  }

  // Without remounting PAPER or NEXT, settle their stalled images (one success, one failure).
  await decodeNext(PULSES.url, true);
  await decodeNext(NEXT_STALLED.url, false);

  // Neither P1 nor P2 was displaced from the 128-entry cache.
  view.rerender(createElement('div', null,
    createElement(Standalone, { key: 'check-n1', paper: newer[0].paper }),
    createElement(Standalone, { key: 'check-n2', paper: newer[1].paper }),
  ));
  assert.deepEqual(screen.getAllByRole('status').map(el => el.textContent), ['N1', 'N2']);
  assert.equal(decodeCounts.get(newer[0].url), 1);
  assert.equal(decodeCounts.get(newer[1].url), 1);

  // Neither evicted paper was reinserted into decodedSets.
  view.rerender(createElement('div', null,
    createElement(Standalone, { key: 'check-paper', paper: PAPER }),
    createElement(Standalone, { key: 'check-next', paper: NEXT }),
  ));
  assert.deepEqual(screen.getAllByRole('status').map(el => el.textContent), ['waiting', 'waiting']);
});
