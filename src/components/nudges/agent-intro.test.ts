import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { AgentStatus } from '../../models/agent-bridge.ts';
import { loadAgentIntro } from '../../../tests/dom/component-modules.ts';

let app: Awaited<ReturnType<typeof loadAgentIntro>>;
before(async () => { app = await loadAgentIntro(); });
after(async () => app.close());
afterEach(() => {
  cleanup();
  app.forgetAccountToasts(null);
  localStorage.clear();
  toast.dismiss();
});

const uid = 'reader';
const list: AgentStatus[] = [
  { id: 'claude', state: 'ready' },
  { id: 'codex', state: 'not_installed' },
  { id: 'antigravity', state: 'ready' },
];

function show(statuses: AgentStatus[] = list) {
  const { AgentIntro, AuthContext, AgentSessionContext } = app;
  app.forgetAccountToasts(uid);
  const events: string[] = [];
  const tree = (status: AgentSessionValue['agents']['status'], agents: AgentStatus[]) => {
    const session: Pick<AgentSessionValue, 'agents' | 'agent' | 'settings' | 'checkAgents'> = {
      agent: 'claude', agents: { status, list: agents }, settings: app.readAgentSettings(uid),
      checkAgents: () => events.push('checked'),
    };
    return createElement(AuthContext.Provider, { value: { user: { uid } } },
      createElement(AgentSessionContext.Provider, { value: session },
        createElement(AgentIntro, { open: true, onClose: () => events.push('closed'), onPresented() {} })));
  };
  const page = render(tree('ready', statuses));
  return { events, change: (...args: Parameters<typeof tree>) => page.rerender(tree(...args)) };
}

test('choosing a ready agent changes the default only on confirmation and preserves permissions and other accounts', async () => {
  app.saveAgentSettings(uid, { defaultAgent: 'claude', permissions: { editPaperSource: false }, enabledAgents: { codex: false } });
  app.saveAgentSettings('another', { defaultAgent: 'antigravity' });
  const { events } = show([list[0], { id: 'codex', state: 'ready' }, list[2]]);
  await screen.findByRole('dialog', { name: 'Connect your agent' });
  assert.equal(screen.getAllByRole('radio').length, 3);
  assert.ok(screen.getByRole('radio', { name: 'Claude Code', checked: true }));
  fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
  assert.ok(screen.getByRole('radio', { name: 'Codex', checked: true }));
  assert.equal(app.readAgentSettings(uid).defaultAgent, 'claude');
  assert.equal(app.readAgentSettings(uid).enabledAgents.codex, false);
  fireEvent.click(screen.getByRole('button', { name: 'Connect Codex' }));
  assert.equal(app.readAgentSettings(uid).defaultAgent, 'codex');
  assert.equal(app.readAgentSettings(uid).enabledAgents.codex, true);
  assert.equal(app.readAgentSettings(uid).permissions.editPaperSource, false);
  assert.equal(app.readAgentSettings('another').defaultAgent, 'antigravity');
  assert.deepEqual(events, ['closed']);
  assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Codex is your default agent'));
});

test('the setup keeps the selection and retry focus and never connects stale agents after a failed check', async () => {
  const { events, change } = show();
  fireEvent.click(await screen.findByRole('radio', { name: 'Codex' }));
  const site = screen.getByRole('link', { name: /Get Codex/ });
  assert.equal(site.getAttribute('target'), '_blank');
  assert.ok(site.getAttribute('href')?.startsWith('https://'));
  const check = screen.getByRole('button', { name: 'Check again' });
  check.focus();
  fireEvent.click(check);
  assert.deepEqual(events, ['checked']);
  change('checking', list);
  assert.ok(document.activeElement === check);
  fireEvent.click(check);
  assert.deepEqual(events, ['checked']);
  change('failed', [{ id: 'codex', state: 'ready' }]);
  assert.ok(document.activeElement === check);
  assert.ok(screen.getByRole('radio', { name: 'Codex', checked: true }));
  assert.equal(screen.queryAllByRole('button', { name: /Connect/ }).length, 0);
  assert.match(screen.getByRole('status').textContent ?? '', /couldn’t check Codex/);
  fireEvent.click(check);
  change('ready', [{ id: 'codex', state: 'ready' }, list[0], list[2]]);
  assert.ok(screen.getByRole('button', { name: 'Connect Codex' }));
  assert.match(screen.getByRole('status').textContent ?? '', /Codex is ready/);
  assert.ok(document.activeElement === check);
  fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
  assert.deepEqual(events, ['checked', 'checked', 'closed']);
  assert.equal(app.readAgentSettings(uid).defaultAgent, null);
});

test('the sign-in command belongs to the selected agent and clears when the state changes', async () => {
  const { change } = show([list[0], { id: 'codex', state: 'signed_out', signInCommand: 'codex login' }, list[2]]);
  fireEvent.click(await screen.findByRole('radio', { name: 'Antigravity' }));
  assert.ok(screen.getByText('Installed'));
  assert.match(screen.getByRole('status').textContent ?? '', /sign in on your first chat/);
  fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
  assert.ok(screen.getByText('codex login'));
  assert.ok(screen.getByRole('button', { name: 'Copy command' }));
  change('ready', [{ id: 'codex', state: 'error', errorCode: 'invalid_binary_override' }]);
  const status = screen.getByRole('status');
  await waitFor(() => assert.match(status.textContent ?? '', /Codex path in Settings/));
  assert.equal(status.title, 'invalid_binary_override');
  change('ready', [{ id: 'codex', state: 'error', errorCode: 'probe_failed' }]);
  assert.match(status.textContent ?? '', /couldn’t check Codex/);
  assert.equal(screen.queryAllByRole('button', { name: 'Copy command' }).length, 0);
  assert.ok(screen.getByRole('button', { name: 'Check again' }));
  assert.equal(app.readAgentSettings(uid).defaultAgent, null);
});
