import type { AgentId, AgentStatus } from '../../models/agent-bridge.ts';
import type { AgentReplyMessage } from '../../models/agent-thread.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import { thisComputer } from '../../services/desktop.ts';
import { editorSourceWrite } from '../../utils/agent-tools.ts';
import { leavesVersionUnfinished } from '../../utils/reader-version.ts';

// The panel's states, in words: why the reader cannot ask right now, or why
// the last answer did not finish. Each is a status screen (design.md): a
// glyph, a heading, one sentence and the way out as labelled buttons.

export type AgentStatusAction =
  | { id: 'check'; label: string }
  | { id: 'copy'; label: string }
  | { id: 'retry'; label: string }
  | { id: 'use'; label: string; agent: AgentId }
  /** Clears the reader's model pick for `agent`, so it answers with its own default. */
  | { id: 'default_model'; label: string; agent: AgentId };

export interface AgentStatusView {
  tone: 'neutral' | 'red';
  glyph: 'chat' | 'sign_in' | 'hourglass' | 'warning' | 'offline';
  title: string;
  /** The sentence, in two halves around `command` when there is one. */
  body: string;
  /** The agent's own sign-in command, shown between `body` and `after`. */
  command?: string;
  after?: string;
  actions: AgentStatusAction[];
  /** What the message field says while it cannot be used. */
  lock?: string;
}

const CHECK: AgentStatusAction = { id: 'check', label: 'Check again' };
const RETRY: AgentStatusAction = { id: 'retry', label: 'Try again' };

function signedOut(status: AgentStatus): AgentStatusView {
  const name = AGENT_NAMES[status.id];
  const password = 'PaperTok never asks for your password.';
  return {
    tone: 'neutral',
    glyph: 'sign_in',
    title: `${name} is signed out`,
    ...(status.signInCommand
      ? { body: 'Run ', command: status.signInCommand, after: ` in Terminal, then check again. ${password}` }
      : { body: `Sign in to ${name} in Terminal, then check again. ${password}` }),
    actions: status.signInCommand ? [CHECK, { id: 'copy', label: 'Copy command' }] : [CHECK],
    lock: `Sign in to ${name} to ask about this paper`,
  };
}

/**
 * Why the agent the next prompt would go to cannot be asked, or null when it
 * can. `agent` is the session's choice among the agents turned on.
 */
export function agentAvailability(agents: { status: 'checking' | 'ready' | 'failed'; list: AgentStatus[] }, agent: AgentId | null): AgentStatusView | null {
  const chosen = agents.list.find(status => status.id === agent);
  if (chosen?.state === 'ready') return null;
  if (chosen?.state === 'signed_out') return signedOut(chosen);
  if (chosen?.state === 'error') {
    const name = AGENT_NAMES[chosen.id];
    return {
      tone: 'red',
      glyph: 'warning',
      title: `${name} could not be checked`,
      body: 'PaperTok found it but could not tell whether it is ready. Check again in a moment.',
      actions: [CHECK],
      lock: `${name} is not ready`,
    };
  }
  if (agents.list.length === 0 && agents.status === 'checking') {
    return { tone: 'neutral', glyph: 'chat', title: '', body: '', actions: [], lock: 'Looking for your agents…' };
  }
  if (agents.list.length === 0 && agents.status === 'failed') {
    return {
      tone: 'red',
      glyph: 'warning',
      title: 'PaperTok could not look for your agents',
      body: `Nothing was checked on ${thisComputer()}. Check again in a moment.`,
      actions: [CHECK],
      lock: 'No agent to ask yet',
    };
  }
  return {
    tone: 'neutral',
    glyph: 'chat',
    title: `No agent on ${thisComputer()} yet`,
    body: 'Install Claude Code, Codex or Antigravity and sign in to it. PaperTok finds it on its own.',
    actions: [CHECK],
    lock: 'Set up an agent to ask about this paper',
  };
}

/**
 * Why a reply did not finish, and what the reader can do. `agents` are the
 * agents turned on, one of which may answer in its place; `time` writes an
 * instant for the reader.
 */
/**
 * What the panel says about a reply that failed. `modelPicked` says whether the reader
 * chose a model for that agent in PaperTok: without one, an unavailable model is the
 * one the agent's own settings name, and switching back to the default changes nothing.
 */
export function turnFailureView(reply: AgentReplyMessage, agents: AgentStatus[], time: (iso: string) => string, { modelPicked = false }: { modelPicked?: boolean } = {}): AgentStatusView {
  const name = AGENT_NAMES[reply.agent];
  const failure = reply.failure ?? { code: 'agent_error' as const };
  const edits = reply.parts.flatMap(part => part.type === 'tool' && !part.undone ? editorSourceWrite(part) ?? [] : []);
  const saved = edits.some(edit => edit.saved) ? ' Source edits were saved in Editor before it stopped.' : '';
  // Trying again continues what the answer saved or prepared (AgentSession.send, retry).
  const retry: AgentStatusAction = edits.length ? { id: 'retry', label: 'Continue editing' } : leavesVersionUnfinished(reply) ? { id: 'retry', label: 'Continue' } : RETRY;
  switch (failure.code) {
    case 'usage_limit': {
      const other = agents.find(status => status.id !== reply.agent && status.state === 'ready');
      const until = failure.resetsAt ? `${name} says your usage resets at ${time(failure.resetsAt)}.` : `${name} says you have reached your plan’s limit.`;
      return {
        tone: 'neutral',
        glyph: 'hourglass',
        title: 'You have used up your plan for now',
        body: other ? `${until} You can ask ${AGENT_NAMES[other.id]} until then.` : until,
        actions: other ? [{ id: 'use', label: `Use ${AGENT_NAMES[other.id]}`, agent: other.id }, retry] : [retry],
      };
    }
    case 'signed_out': {
      const command = agents.find(status => status.id === reply.agent)?.signInCommand;
      return signedOut({ id: reply.agent, state: 'signed_out', ...(command ? { signInCommand: command } : {}) });
    }
    case 'not_installed':
      return {
        tone: 'neutral',
        glyph: 'chat',
        title: `${name} is not on ${thisComputer()}`,
        body: 'PaperTok could not find it to start it. Install it, or check again if you moved it.',
        actions: [CHECK],
      };
    case 'mcp_unavailable':
      return {
        tone: 'red',
        glyph: 'offline',
        title: 'PaperTok is not reachable',
        body: `${name} could not reach PaperTok’s tools. Check your connection, then try again.`,
        actions: [retry],
      };
    case 'session_expired':
      return {
        tone: 'red',
        glyph: 'sign_in',
        title: 'Sign in to PaperTok again',
        body: `PaperTok could not confirm your account, so ${name} was not started. Sign in again, then try again.`,
        actions: [retry],
      };
    case 'model_unsupported':
      return modelPicked
        ? {
          tone: 'neutral',
          glyph: 'warning',
          title: 'The model you chose is not available',
          body: `${name} cannot answer with that model. Switch back to its default model, then try again.${saved}`,
          actions: [{ id: 'default_model', label: 'Use the default model', agent: reply.agent }, retry],
        }
        : {
          tone: 'neutral',
          glyph: 'warning',
          title: `${name}’s model is not available`,
          body: `${name} cannot answer with the model set in its own settings. Change it there, then try again.${saved}`,
          actions: [retry],
        };
    case 'timed_out':
      return { tone: 'red', glyph: 'warning', title: 'That answer took too long', body: `${name} did not finish in time.${saved}`, actions: [retry] };
    case 'bridge_error':
      return { tone: 'red', glyph: 'warning', title: 'That answer did not start', body: `PaperTok could not start ${name}.${saved}`, actions: [retry] };
    case 'agent_error': {
      const begun = reply.parts.some(part => part.type === 'tool' || part.text.trim() !== '');
      return { tone: 'red', glyph: 'warning', title: 'That answer did not finish', body: `${name} stopped before it ${begun ? 'finished' : 'replied'}.${saved}`, actions: [retry] };
    }
  }
}
