import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadAgentFollow } from '../../../tests/dom/component-modules.ts';

const matchMedia = window.matchMedia;
before(() => { window.matchMedia = query => ({ ...matchMedia(query), matches: false }); });
after(() => { window.matchMedia = matchMedia; });

test('Follow is hidden while the tour is followed and resumes only when offered after interruption', async (t) => {
  const { AgentFollow, close } = await loadAgentFollow();
  t.after(async () => { cleanup(); await close(); });
  let resumed = 0;
  const bar = (visible: boolean) => createElement(AgentFollow, {
    visible, agent: 'Codex', made: 3, onFollow: () => { resumed += 1; }, returnFocus: () => null,
  });
  const view = render(bar(false));
  assert.equal(screen.queryAllByRole('button', { name: 'Follow' }).length, 0);
  view.rerender(bar(true));
  fireEvent.click(screen.getByRole('button', { name: 'Follow' }));
  assert.equal(resumed, 1);
  const notice = screen.getByRole('button', { name: 'Follow' }).closest('.ag-follow');
  assert.ok(notice);
  view.rerender(bar(false));
  assert.ok(notice.hasAttribute('inert'), 'the leaving notice cannot take input');
  assert.equal(screen.queryAllByRole('button', { name: 'Follow' }).length, 0);
  await waitFor(() => assert.equal(notice.isConnected, false));
});

test('interrupting again during the exit keeps one usable Follow notice', async (t) => {
  const { AgentFollow, close } = await loadAgentFollow();
  t.after(async () => { cleanup(); await close(); });
  const bar = (visible: boolean) => createElement(AgentFollow, {
    visible, agent: 'Codex', made: 4, onFollow() {}, returnFocus: () => null,
  });
  const view = render(bar(true));
  const notice = document.querySelector('.ag-follow');
  assert.ok(notice);
  view.rerender(bar(false));
  assert.equal(notice.isConnected, true, 'the notice remains mounted for its exit');
  view.rerender(bar(true));
  assert.equal(document.querySelectorAll('.ag-follow').length, 1);
  assert.equal(document.querySelector('.ag-follow') === notice, true, 'the in-flight exit reverses in place');
  assert.equal(notice.hasAttribute('inert'), false);
  assert.ok(screen.getByRole('button', { name: 'Follow' }));
});

test('focus on Follow goes to the paper as the notice starts leaving, while focus elsewhere stays put', async (t) => {
  const { AgentFollow, close } = await loadAgentFollow();
  t.after(async () => { cleanup(); await close(); });
  const text = document.createElement('div');
  text.tabIndex = 0;
  document.body.append(text);
  t.after(() => text.remove());
  const bar = (visible: boolean) => createElement(AgentFollow, { visible, agent: 'Codex', made: 3, onFollow() {}, returnFocus: () => text });
  const { rerender } = render(bar(true));
  screen.getByRole('button', { name: 'Follow' }).focus();
  rerender(bar(false));
  assert.equal(document.activeElement === text, true, 'focus returns before the notice finishes leaving');
  await waitFor(() => assert.equal(document.querySelectorAll('.ag-follow').length, 0));

  // Focus elsewhere stays where it is.
  const other = document.createElement('button');
  document.body.append(other);
  t.after(() => other.remove());
  rerender(bar(true));
  other.focus();
  rerender(bar(false));
  assert.equal(document.activeElement === other, true, 'focus outside the notice is preserved');
  await waitFor(() => assert.equal(document.querySelectorAll('.ag-follow').length, 0));
});
