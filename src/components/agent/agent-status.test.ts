import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStatus } from '../../models/agent-bridge.ts';
import type { AgentReplyMessage, AgentTurnFailure } from '../../models/agent-thread.ts';
import { readStoredMessages } from '../../models/agent-thread.ts';
import { storableMessages } from '../../services/agent-session.ts';
import { agentAvailability, turnFailureView } from './agent-status.ts';

const claude: AgentStatus = { id: 'claude', state: 'ready', plan: 'max' };
const codexOut: AgentStatus = { id: 'codex', state: 'signed_out', signInCommand: 'codex login' };
const failed = (failure: AgentTurnFailure, parts: AgentReplyMessage['parts'] = []): AgentReplyMessage =>
  ({ role: 'agent', id: 'r1', agent: 'claude', at: '2026-11-26T14:02:00.000Z', status: 'failed', failure, parts });
const at = (iso: string) => iso.slice(11, 16);

test('a ready agent can be asked', () => {
  assert.equal(agentAvailability({ status: 'ready', list: [claude, codexOut] }, 'claude'), null);
});

test('a signed-out agent shows its own sign-in command and locks the message field', () => {
  const view = agentAvailability({ status: 'ready', list: [claude, codexOut] }, 'codex');
  assert.equal(view?.title, 'Codex is signed out');
  assert.equal(`${view?.body}${view?.command}${view?.after}`, 'Run codex login in Terminal, then check again. PaperTok never asks for your password.');
  assert.deepEqual(view?.actions.map(action => action.label), ['Check again', 'Copy command']);
  assert.equal(view?.lock, 'Sign in to Codex to ask about this paper');
});

test('a signed-out agent with no known command offers no copy', () => {
  const view = agentAvailability({ status: 'ready', list: [{ id: 'antigravity', state: 'signed_out' }] }, 'antigravity');
  assert.equal(view?.command, undefined);
  assert.deepEqual(view?.actions.map(action => action.label), ['Check again']);
});

test('no agent to ask is told apart from still looking and from a failed look', () => {
  assert.equal(agentAvailability({ status: 'ready', list: [] }, null)?.title, 'No agent on this Mac yet');
  assert.equal(agentAvailability({ status: 'ready', list: [{ id: 'claude', state: 'not_installed' }] }, 'claude')?.title, 'No agent on this Mac yet');
  const looking = agentAvailability({ status: 'checking', list: [] }, null);
  assert.equal(looking?.title, '');
  assert.equal(looking?.lock, 'Looking for your agents…');
  assert.equal(agentAvailability({ status: 'failed', list: [] }, null)?.title, 'PaperTok could not look for your agents');
});

test('a usage limit gives the reset time and the agent that can answer meanwhile', () => {
  const view = turnFailureView(failed({ code: 'usage_limit', resetsAt: '2026-11-26T14:20:00Z' }), [claude, { id: 'codex', state: 'ready' }], at);
  assert.equal(view.title, 'You have used up your plan for now');
  assert.equal(view.body, 'Claude Code says your usage resets at 14:20. You can ask Codex until then.');
  assert.deepEqual(view.actions, [{ id: 'use', label: 'Use Codex', agent: 'codex' }, { id: 'retry', label: 'Try again' }]);

  const alone = turnFailureView(failed({ code: 'usage_limit' }), [claude, codexOut], at);
  assert.equal(alone.body, 'Claude Code says you have reached your plan’s limit.');
  assert.deepEqual(alone.actions, [{ id: 'retry', label: 'Try again' }]);
});

test('a failed answer makes no unsupported claim about account changes', () => {
  assert.equal(turnFailureView(failed({ code: 'agent_error' }), [claude], at).body, 'Claude Code stopped before it replied.');
  const wrote = failed({ code: 'agent_error' }, [{
    type: 'tool', id: 't1', server: 'papertok', tool: 'create_list', state: 'done', startedAt: 0,
    result: { list: { id: 'l1', name: 'A list', paperCount: 2, url: 'https://papertok.app/lists/l1' } },
  }]);
  assert.equal(turnFailureView(wrote, [claude], at).body, 'Claude Code stopped before it finished.');
});

test('a failed answer that had begun says it stopped before it finished', () => {
  const begun = failed({ code: 'agent_error' }, [{ type: 'text', text: 'Let me look that up. ' }]);
  assert.equal(turnFailureView(begun, [claude], at).body, 'Claude Code stopped before it finished.');
});

test('a model the agent no longer offers says so and offers its default model', () => {
  const view = turnFailureView(failed({ code: 'model_unsupported' }), [claude], at, { modelPicked: true });
  assert.equal(view.title, 'The model you chose is not available');
  assert.equal(view.body, 'Claude Code cannot answer with that model. Switch back to its default model, then try again.');
  assert.deepEqual(view.actions, [{ id: 'default_model', label: 'Use the default model', agent: 'claude' }, { id: 'retry', label: 'Try again' }]);
});

test('an unavailable model the reader did not choose in PaperTok points to the agent’s own settings', () => {
  const view = turnFailureView(failed({ code: 'model_unsupported' }), [claude], at);
  assert.equal(view.title, 'Claude Code’s model is not available');
  assert.equal(view.body, 'Claude Code cannot answer with the model set in its own settings. Change it there, then try again.');
  assert.deepEqual(view.actions, [{ id: 'retry', label: 'Try again' }]);
});

test('each failure has its own words and a way out', () => {
  for (const [code, title] of [
    ['mcp_unavailable', 'PaperTok is not reachable'],
    ['session_expired', 'Sign in to PaperTok again'],
    ['timed_out', 'That answer took too long'],
    ['bridge_error', 'That answer did not start'],
    ['not_installed', 'Claude Code is not on this Mac'],
    ['signed_out', 'Claude Code is signed out'],
  ] as const) {
    const view = turnFailureView(failed({ code }), [claude], at);
    assert.equal(view.title, title);
    assert.ok(view.actions.length > 0, code);
  }
});


test('a timed-out source edit reports saved progress after the chat is reopened', () => {
  const reply = failed({ code: 'timed_out' }, [{
    type: 'tool', id: 'save-1', server: 'papertok_reader', tool: 'editor_replace_text',
    state: 'done', startedAt: 0, result: { status: 'saved', path: 'main.tex', revision: 'a'.repeat(64) },
  }]);
  const restored = readStoredMessages(storableMessages([reply]))[0];
  assert.ok(restored?.role === 'agent');
  const view = turnFailureView(restored, [claude], at);
  assert.equal(view.body, 'Claude Code did not finish in time. Its source edits were saved before it stopped.');
  assert.deepEqual(view.actions, [{ id: 'retry', label: 'Continue editing' }]);
});


test('an interrupted source call offers inspection without claiming that it was saved', () => {
  const reply = failed({ code: 'timed_out' }, [{
    type: 'tool', id: 'save-1', server: 'papertok_reader', tool: 'editor_replace_text',
    state: 'stopped', startedAt: 0,
  }]);
  const view = turnFailureView(reply, [claude], at);
  assert.equal(view.body, 'Claude Code did not finish in time.');
  assert.deepEqual(view.actions, [{ id: 'retry', label: 'Continue editing' }]);
});

test('an answer that stopped after rewriting the whole paper offers to go on with it', () => {
  const job = (id: string, tool: string, result: unknown): AgentReplyMessage['parts'][number] => ({ type: 'tool', id, server: 'papertok_reader', tool, state: 'done', startedAt: 0, result });
  const start = job('start', 'transform_paper', { status: 'started', units: 4 });
  const finished = turnFailureView(failed({ code: 'timed_out' }, [start, job('poll', 'transform_status', { status: 'done', units: 4, transformed: 4, kept: 0 })]), [claude], at);
  assert.ok(finished.body.endsWith('Its source edits were saved before it stopped.'), finished.body);
  assert.deepEqual(finished.actions, [{ id: 'retry', label: 'Continue editing' }]);
  // The parts are written together at the end, so one cut short saved nothing.
  const cutShort = turnFailureView(failed({ code: 'usage_limit' }, [start, job('poll', 'transform_status', { status: 'running', units: 4, unitsDone: 3 })]), [claude], at);
  assert.deepEqual(cutShort.actions, [{ id: 'retry', label: 'Try again' }]);
});
