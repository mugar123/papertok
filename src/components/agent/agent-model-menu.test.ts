import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadAgentModelMenu } from '../../../tests/dom/component-modules.ts';
import type { AgentId, AgentStatus } from '../../models/agent-bridge.ts';

const claude: AgentStatus = { id: 'claude', state: 'ready', models: [
  { id: 'opus', name: 'Opus 5.5', isDefault: true },
  { id: 'sonnet', name: 'Sonnet 5' },
] };
const codex: AgentStatus = { id: 'codex', state: 'ready', models: [{ id: 'sol', name: 'GPT-6.1-Sol' }] };
const antigravity: AgentStatus = { id: 'antigravity', state: 'not_installed' };

let app: Awaited<ReturnType<typeof loadAgentModelMenu>>;
before(async () => {
  app = await loadAgentModelMenu();
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
});
after(async () => {
  Reflect.deleteProperty(globalThis, 'DOMRect');
  await app.close();
});
afterEach(cleanup);

// A row's meta follows its name after a visually hidden comma; the DOM test library drops the space browsers keep.
const named = (name: string, meta: string) => new RegExp(`^${name}, ?${meta}$`);

function openMenu(enabled: AgentStatus[], current: AgentId | null, pickedModels: Partial<Record<AgentId, string>> = {}) {
  const chosen: [AgentId, string][] = [];
  render(createElement(app.AgentModelMenu, {
    enabled, current, pickedModels, label: 'Sonnet 5', disabled: false, title: 'Model',
    onChoose: (agent: AgentId, model: string) => { chosen.push([agent, model]); },
  }));
  fireEvent.click(screen.getByRole('button', { name: current ? `Model: Sonnet 5, ${current === 'claude' ? 'Claude Code' : 'Codex'}` : 'Model: Sonnet 5' }));
  return chosen;
}

test('the answering agent lists its models with the picked one checked, and other agents open their own', async () => {
  const chosen = openMenu([claude, codex, antigravity], 'claude', { claude: 'sonnet', codex: 'sol' });
  await screen.findByRole('menu', { name: 'Model: Sonnet 5, Claude Code' });
  assert.equal(screen.getByRole('menuitemradio', { name: 'Sonnet 5' }).getAttribute('aria-checked'), 'true');
  assert.equal(screen.getByRole('menuitemradio', { name: 'Opus 5.5' }).getAttribute('aria-checked'), 'false');
  assert.equal(screen.getByRole('menuitemradio', { name: named('Default', 'Opus 5.5') }).getAttribute('aria-checked'), 'false');

  const codexRow = screen.getByRole('menuitem', { name: named('Codex', 'GPT-6.1-Sol') });
  assert.equal(codexRow.getAttribute('aria-haspopup'), 'menu');
  assert.equal(screen.getByRole('menuitem', { name: named('Antigravity', 'Not installed') }).getAttribute('aria-disabled'), 'true');
  assert.equal(screen.queryByRole('menuitemradio', { name: 'GPT-6.1-Sol' }), null, 'another agent\'s models wait in its own menu');

  fireEvent.click(codexRow);
  await screen.findByRole('menu', { name: named('Codex', 'GPT-6.1-Sol') });
  const sol = screen.getByRole('menuitemradio', { name: 'GPT-6.1-Sol' });
  assert.equal(sol.getAttribute('aria-checked'), 'false', 'no row of another agent is checked');
  fireEvent.click(sol);
  assert.deepEqual(chosen, [['codex', 'sol']]);
});

test('a single agent has no submenu, and a named model waits for the agent to be ready', async () => {
  openMenu([{ ...claude, state: 'signed_out' }], 'claude');
  await screen.findByRole('menu');
  assert.equal(screen.queryAllByRole('menuitem').length, 0);
  assert.equal(screen.getByRole('menuitemradio', { name: named('Default', 'Opus 5.5') }).getAttribute('aria-checked'), 'true');
  assert.equal(screen.getByRole('menuitemradio', { name: named('Default', 'Opus 5.5') }).getAttribute('aria-disabled'), null);
  assert.equal(screen.getByRole('menuitemradio', { name: 'Sonnet 5' }).getAttribute('aria-disabled'), 'true');
});

test('with no answering agent, every agent the reader turned on is a submenu', async () => {
  openMenu([claude, codex], null);
  await screen.findByRole('menu');
  assert.deepEqual(screen.getAllByRole('menuitem').map(row => row.textContent), ['Claude Code, Opus 5.5', 'Codex']);
  assert.equal(screen.queryAllByRole('menuitemradio').length, 0);
});
