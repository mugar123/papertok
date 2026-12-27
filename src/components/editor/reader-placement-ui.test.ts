import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { loadPlacementIndicator } from '../../../tests/dom/component-modules.ts';

const checking = (text: string) => ({ state: 'checking' as const, text });

/** The indicator alone, shown with each state the test gives it; the clock is the test's from here on. */
async function indicator(t: TestContext, first: ReturnType<typeof checking>, props: { still?: boolean; trying?: boolean } = {}) {
  const { PlacementIndicator, close } = await loadPlacementIndicator();
  t.after(async () => {
    cleanup();
    await close();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const element = (summary: Parameters<typeof PlacementIndicator>[0]['summary'], more = props) => createElement(PlacementIndicator, { summary, ...more, onOpen() {}, onRetry() {} });
  const view = render(element(first));
  return {
    show: (summary: Parameters<typeof element>[0], more?: typeof props) => view.rerender(element(summary, more)),
    pass: (ms: number) => act(() => t.mock.timers.tick(ms)),
    said: () => screen.getByRole('status').textContent,
    leaving: () => view.container.querySelector('.le-placement[data-leaving]'),
    arrived: () => view.container.querySelector('.le-placement[data-arrived]'),
  };
}

test('a step of the wait that is over at once never shows, and the words that leave are the ones on screen', async t => {
  const { show, pass, said, leaving } = await indicator(t, checking('Waiting for your account…'));
  pass(5000);
  show(checking('Loading highlights…'));
  assert.equal(said(), 'Waiting for your account…');
  show(null);
  assert.equal(said(), '', 'the live region says nothing more');
  assert.equal(leaving()?.textContent, 'Waiting for your account…');
  assert.equal(leaving()?.getAttribute('aria-hidden'), 'true');
});

test('a step’s words show once it has lasted, counted from its own start', async t => {
  const { show, pass, said, leaving } = await indicator(t, checking('Checking highlights…'));
  show(checking('Waiting for your account…'));
  pass(200);
  assert.equal(said(), 'Checking highlights…');
  // The account answers before its wait ever showed; the next step starts its own count.
  show(checking('Loading highlights…'));
  pass(150);
  assert.equal(said(), 'Checking highlights…', 'the new step has stood 150ms, not the 350ms since the first change');
  pass(200);
  assert.equal(said(), 'Loading highlights…');
  show(null);
  assert.equal(leaving()?.textContent, 'Loading highlights…');
});

test('a wait that was over before it could be read ends at once, as it always did', async t => {
  const { show, pass, said, leaving, arrived } = await indicator(t, checking('Checking highlights…'));
  pass(200);
  show(null);
  assert.equal(leaving(), null, 'words that were barely there are not drawn out as they go');

  show(checking('Checking highlights…'));
  pass(200);
  show({ state: 'failed', text: 'Highlights could not be loaded', retry: true });
  assert.equal(said(), 'Highlights could not be loaded');
  assert.equal(arrived(), null, 'nor does what follows them arrive');
});

test('what follows a wait arrives in its place', async t => {
  const { show, pass, arrived } = await indicator(t, checking('Waiting for your account…'));
  pass(5000);
  show({ state: 'failed', text: 'Highlights could not be loaded', retry: true });
  assert.equal(arrived()?.textContent, 'Highlights could not be loaded');
});

test('no words stay to leave while the editor is out of sight', async t => {
  const { show, pass, leaving } = await indicator(t, checking('Waiting for your account…'), { still: true });
  pass(5000);
  show(null);
  assert.equal(leaving(), null);
});

test('a wait that came into sight a moment before it ended goes at once', async t => {
  const { show, pass, leaving } = await indicator(t, checking('Waiting for your account…'), { still: true });
  pass(5000);
  show(checking('Waiting for your account…'), { still: false });
  pass(100);
  show(null, { still: false });
  assert.equal(leaving(), null, 'the reader saw the words for a moment only');
});

test('no words stay to leave at the end of a Try again', async t => {
  const { show, pass, leaving } = await indicator(t, checking('Waiting for your account…'), { trying: true });
  pass(5000);
  show(null, { trying: false });
  assert.equal(leaving(), null);
});
