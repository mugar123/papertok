import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, Fragment } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';

const CAPTIONS = ['Figure 1. Optical layout', 'Figure 2. Measured pulses', 'Figure 3'];

/** One card's figures with their pictures decoded, on a screen that allows motion. */
async function figures(t: TestContext, { captions = CAPTIONS, reducedMotion = false, cards = 1 } = {}) {
  const matchMedia = window.matchMedia;
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...matchMedia(query), matches: reducedMotion }));
  t.mock.timers.enable({ apis: ['setInterval'] });
  // What the reader has in front of the figure. Nothing, unless a test covers it.
  const cover: { by: Element | null } = { by: null };
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => cover.by ?? document.querySelector('.dpc-view') });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(document, 'elementFromPoint');
    document.documentElement.removeAttribute('data-keyboard');
    await app.close();
  });
  const { default: DesktopFigures } = await app.load<typeof import('./desktop-figures.tsx')>('/src/components/feed/desktop-figures');
  const list = captions.map((caption, index) => ({ url: `/${index}.png`, caption, ratio: 1.5 }));
  const actions = document.body.appendChild(document.createElement('span'));
  t.after(() => actions.remove());
  const tree = (visible: boolean, onScreen = visible) => createElement(Fragment, null, Array.from({ length: cards }, (_, card) =>
    createElement(DesktopFigures, { key: card, figures: list, boxed: true, title: 'Optical signals', visible, onScreen, actions, heading: 'h3' })));
  const view = render(tree(true));
  return {
    cover, actions, container: view.container,
    show: (visible: boolean, onScreen?: boolean) => view.rerender(tree(visible, onScreen)),
    /** The end of a figure's turn. */
    turn: () => act(() => { t.mock.timers.runAll(); }),
    shown: () => screen.getAllByRole('button', { name: /^Enlarge / }).map(button => button.getAttribute('aria-label')!.slice('Enlarge '.length)),
  };
}

test('the figures of a card on screen follow one another and start over after the last', async t => {
  const { show, shown, turn } = await figures(t);
  assert.deepEqual(shown(), ['Figure 1']);
  for (const next of ['Figure 2', 'Figure 3', 'Figure 1', 'Figure 2']) {
    turn();
    assert.deepEqual(shown(), [next]);
  }
  show(false, true);
  turn();
  assert.deepEqual(shown(), ['Figure 2'], 'a card on its way out keeps the figure the reader is leaving');
  show(false);
  show(true);
  assert.deepEqual(shown(), ['Figure 1']);
});

test('a figure waits while the reader points at it or reaches it with the keyboard', async t => {
  const { container, shown, turn } = await figures(t);
  const stage = container.querySelector('.dpc-stage')!;
  fireEvent.pointerEnter(stage, { clientX: 100, clientY: 100 });
  fireEvent.pointerMove(stage, { clientX: 101, clientY: 102 });
  turn();
  assert.deepEqual(shown(), ['Figure 2'], 'a figure that slides under a still pointer is not one the reader pointed at');
  fireEvent.pointerMove(stage, { clientX: 140, clientY: 110 });
  turn();
  assert.deepEqual(shown(), ['Figure 2']);
  fireEvent.pointerLeave(stage);
  turn();
  assert.deepEqual(shown(), ['Figure 3']);

  document.documentElement.setAttribute('data-keyboard', '');
  const view = screen.getByRole('button', { name: /^Enlarge / });
  act(() => view.focus());
  turn();
  assert.deepEqual(shown(), ['Figure 3']);
  act(() => view.blur());
  turn();
  assert.deepEqual(shown(), ['Figure 1']);
});

test('nothing turns under a cover, in a moving feed or behind a hidden window', async t => {
  const { cover, container, shown, turn } = await figures(t);
  cover.by = document.body;
  turn();
  assert.deepEqual(shown(), ['Figure 1']);
  cover.by = null;
  container.className = 'feed-container--scrolling';
  turn();
  assert.deepEqual(shown(), ['Figure 1']);
  container.className = '';
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  turn();
  Reflect.deleteProperty(document, 'hidden');
  assert.deepEqual(shown(), ['Figure 1']);
  turn();
  assert.deepEqual(shown(), ['Figure 2']);
});

test('a chosen figure stays until its card leaves the screen', async t => {
  const { show, shown, turn } = await figures(t);
  const choices = within(screen.getByRole('group', { name: 'Choose a figure' }));
  fireEvent.click(choices.getByRole('button', { name: 'Figure 3' }), { detail: 1 });
  assert.deepEqual(shown(), ['Figure 3']);
  assert.equal(choices.getByRole('button', { name: 'Figure 3' }).getAttribute('aria-current'), 'true');
  turn();
  assert.deepEqual(shown(), ['Figure 3']);
  show(false);
  show(true);
  assert.deepEqual(shown(), ['Figure 1']);
  turn();
  assert.deepEqual(shown(), ['Figure 2']);
});

test('Pause stops the figures of every card, also the next time the app opens, and Play starts them again', async t => {
  const first = await figures(t, { cards: 2 });
  fireEvent.click(screen.getAllByRole('button', { name: 'Pause figures' })[0]);
  first.turn();
  assert.deepEqual(first.shown(), ['Figure 1', 'Figure 1']);
  assert.equal(screen.getAllByRole('button', { name: 'Play figures' }).length, 2);
  cleanup();
  t.mock.timers.reset();

  const reopened = await figures(t);
  reopened.turn();
  assert.deepEqual(reopened.shown(), ['Figure 1']);
  fireEvent.click(screen.getByRole('button', { name: 'Play figures' }));
  reopened.turn();
  assert.deepEqual(reopened.shown(), ['Figure 2']);
  fireEvent.click(within(screen.getByRole('group', { name: 'Choose a figure' })).getByRole('button', { name: 'Figure 1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Play figures' }));
  reopened.turn();
  assert.deepEqual(reopened.shown(), ['Figure 2'], 'Play also lets go of a chosen figure');
});

test('with Reduce Motion the figures change only by hand', async t => {
  const { shown, turn } = await figures(t, { reducedMotion: true });
  turn();
  assert.deepEqual(shown(), ['Figure 1']);
  assert.ok(!screen.queryByRole('button', { name: /(Pause|Play) figures/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Figure 2' }));
  assert.deepEqual(shown(), ['Figure 2']);
});

test('a single figure has nothing to follow it, and its label comes from the paper', async t => {
  const { shown, turn } = await figures(t, { captions: ['Fig. S2(b): Spectra'] });
  turn();
  assert.deepEqual(shown(), ['Figure S2(b)']);
  assert.ok(screen.getByRole('heading', { name: 'Figure' }));
  assert.ok(!screen.queryByRole('button', { name: /(Pause|Play) figures/ }));
  assert.ok(!screen.queryByRole('group', { name: 'Choose a figure' }));
});

test('a caption without a label leaves the number of the picture', async t => {
  const { shown, turn } = await figures(t, { captions: ['Figure 4. Setup', 'The setup in detail'] });
  turn();
  assert.deepEqual(shown(), ['Image 2']);
});

test('the arrow keys go through the figures without paging the feed', async t => {
  const { shown } = await figures(t);
  const paged = t.mock.fn();
  window.addEventListener('keydown', paged);
  t.after(() => window.removeEventListener('keydown', paged));
  const choices = within(screen.getByRole('group', { name: 'Choose a figure' }));
  const first = choices.getByRole('button', { name: 'Figure 1' });
  first.focus();
  assert.equal(fireEvent.keyDown(first, { key: 'ArrowRight' }), false);
  assert.deepEqual(shown(), ['Figure 2']);
  assert.ok(document.activeElement === choices.getByRole('button', { name: 'Figure 2' }));
  fireEvent.keyDown(document.activeElement, { key: 'ArrowLeft' });
  fireEvent.keyDown(document.activeElement, { key: 'ArrowLeft' });
  assert.deepEqual(shown(), ['Figure 3']);
  assert.ok(document.activeElement === choices.getByRole('button', { name: 'Figure 3' }));
  assert.equal(paged.mock.callCount(), 0);
  assert.ok(fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' }));
  assert.equal(paged.mock.callCount(), 1);
});

test('a figure the reader enlarged stays once it closes', async t => {
  const { shown, turn } = await figures(t);
  fireEvent.click(screen.getByRole('button', { name: 'Enlarge Figure 1' }));
  fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Figure 1' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
  turn();
  assert.deepEqual(shown(), ['Figure 1']);
});

test('an enlarged figure opens on the one shown, turns to the others and gives the focus back', async t => {
  const { actions, shown, turn } = await figures(t);
  turn();
  const view = screen.getByRole('button', { name: 'Enlarge Figure 2' });
  view.focus();
  fireEvent.click(view);
  const gallery = await screen.findByRole('dialog', { name: 'Figure 2' });
  assert.ok(within(gallery).getByRole('img', { name: 'Measured pulses' }));
  fireEvent.keyDown(gallery, { key: 'ArrowRight' });
  assert.ok(await screen.findByRole('dialog', { name: 'Figure 3' }));
  fireEvent.click(within(gallery).getByRole('button', { name: 'Next figure' }));
  assert.ok(await screen.findByRole('dialog', { name: 'Figure 1' }));
  fireEvent.keyDown(gallery, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog') && document.activeElement === view));
  assert.deepEqual(shown(), ['Figure 1']);
  turn();
  assert.deepEqual(shown(), ['Figure 1'], 'the figure the reader stopped at stays');

  // A small card has no room for the box and opens them from its header.
  const open = within(actions).getByRole('button', { name: 'View figures' });
  t.mock.method(open, 'getClientRects', () => [open.getBoundingClientRect()]);
  fireEvent.click(open);
  fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Figure 1' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog') && document.activeElement === open));
});
