import { useCallback, useContext, useId, useRef, useState } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { AGENT_NAMES, AgentSessionContext } from '../../context/agent-session-context.ts';
import { useAuth } from '../../context/auth-context.tsx';
import type { AgentId, AgentStatus } from '../../models/agent-bridge.ts';
import { desktopShortcut, thisComputer, yourComputer } from '../../services/desktop.ts';
import { openExternalUrl } from '../../services/desktop-links.ts';
import { AGENT_SITES, agentStateLabel, agentVersionLine } from '../../utils/agent-display.ts';
import { saveAgentSettings } from '../../utils/agent-settings.ts';
import { copyText } from '../../utils/clipboard.ts';
import AgentLogo from '../agent/agent-logo.tsx';
import Petri from '../onboarding/petri.tsx';
import { AgentStateLabel } from '../settings/agent-state-label.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.tsx';
import { toastForAccount } from '../ui/toast.ts';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import './agent-intro.css';

const agents: AgentId[] = ['codex', 'claude', 'antigravity'];
type Props = { open: boolean; onClose: () => void; onPresented: () => void };

export default function AgentIntro({ open, onClose, onPresented }: Props) {
  const title = useRef<HTMLHeadingElement>(null);
  const presented = useCallback((element: HTMLDivElement | null) => {
    if (open && element) onPresented();
  }, [open, onPresented]);

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent ref={presented} className="agent-intro" initialFocus={title}>
        <div className="agent-intro-head">
          <div>
            <DialogTitle ref={title} tabIndex={-1} className="agent-intro-title">Connect your agent</DialogTitle>
            <DialogDescription className="agent-intro-body">
              Ask about a passage or edit LaTeX with an agent on {yourComputer()}, using your own plan.
            </DialogDescription>
          </div>
          <Petri pose="key" className="agent-intro-petri" />
        </div>
        <AgentChoice onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}

function AgentChoice({ onClose }: { onClose: () => void }) {
  const session = useContext(AgentSessionContext);
  const uid = useAuth().user?.uid;
  const [picked, setPicked] = useState<AgentId | null>(null);
  const selected = picked ?? session?.settings.defaultAgent ?? session?.agent ?? 'codex';
  const name = AGENT_NAMES[selected];
  const list = session?.agents.list ?? [];
  const status = list.find(entry => entry.id === selected);
  const failed = session?.agents.status === 'failed';
  const checking = !session || session.agents.status === 'checking';
  const state = checking ? 'checking' : failed || !status ? 'unavailable' : status.state;
  const command = state === 'signed_out' ? status?.signInCommand : undefined;
  const copy = useCopyNotice(command);
  const hint = useId();
  const disabled = session?.settings.enabledAgents[selected] === false;
  const canCheck = session && !checking;

  function connect() {
    if (!uid || state !== 'ready') return;
    saveAgentSettings(uid, { defaultAgent: selected, enabledAgents: { [selected]: true } });
    onClose();
    toastForAccount(uid, `${name} is your default agent`, {
      type: 'success', description: `Press ${desktopShortcut('⌘J')} in a paper to start a chat.`,
    });
  }

  const check = () => { if (canCheck) session.checkAgents(); };
  const retry = state === 'checking' || state === 'unavailable' || state === 'error' || (state === 'signed_out' && !command);
  return (
    <>
      <RadioGroup className="agent-intro-list" aria-label="Agent for new chats" value={selected} onValueChange={(id: AgentId) => setPicked(id)}>
        {agents.map(id => (
          <AgentRow key={id} id={id} status={list.find(entry => entry.id === id)} failed={failed} checking={checking} />
        ))}
      </RadioGroup>
      <div className="agent-intro-detail">
        <p id={hint} role="status" title={state === 'error' ? status?.errorCode : undefined}>
          {state === 'ready' && selected === 'antigravity' && (disabled
            ? 'Turn on Antigravity for new chats. It may ask you to sign in.'
            : 'Antigravity may ask you to sign in on your first chat.')}
          {state === 'ready' && selected !== 'antigravity' && (
            <>
              <span className="visually-hidden">{name} is ready. </span>
              {disabled ? `This turns on ${name} for new chats on ${thisComputer()}.` : 'Change this in Settings › Agents.'}
            </>
          )}
          {state === 'checking' && `Looking for installed agents on ${thisComputer()}…`}
          {state === 'unavailable' && `PaperTok couldn’t check ${name}. Try again in a moment.`}
          {state === 'not_installed' && `Install ${name} and sign in, then check again.`}
          {state === 'signed_out' && (command ? <>Run <code>{command}</code> in Terminal, then check again.</> : `Sign in to ${name} in Terminal, then check again.`)}
          {state === 'error' && (status?.errorCode === 'invalid_binary_override'
            ? `Check the ${name} path in Settings › Agents.`
            : `PaperTok couldn’t check ${name}. Try again.`)}
        </p>
      </div>
      <div className="agent-intro-actions">
        <Button variant="ghost" onClick={onClose}>Not now</Button>
        <Button
          className="agent-intro-refresh"
          variant={retry ? 'default' : 'ghost'}
          size={retry ? 'default' : 'sm'}
          disabled={!canCheck}
          focusableWhenDisabled
          aria-describedby={retry ? hint : undefined}
          aria-label={checking ? 'Checking…' : 'Check again'}
          title={checking ? 'Checking…' : 'Check again'}
          onClick={check}
        >
          <ArrowClockwise size={16} aria-hidden="true" />
          <span>{checking ? 'Checking…' : 'Check again'}</span>
        </Button>
        {state === 'ready' ? (
          <Button aria-describedby={hint} onClick={connect}>Connect {name}</Button>
        ) : state === 'not_installed' ? (
          <Button
            role="link"
            aria-label={`Get ${name} (opens in your browser)`}
            render={<a href={AGENT_SITES[selected]} target="_blank" rel="noopener noreferrer" />}
            aria-describedby={hint}
            onClick={event => { event.preventDefault(); openExternalUrl(AGENT_SITES[selected]); }}
          >
            Get {name}<ExternalLinkIcon size={16} aria-hidden="true" />
          </Button>
        ) : command ? (
          <Button aria-describedby={hint} onClick={() => { void copy(() => copyText(command), 'Select the command and copy it by hand.', 'Command copied'); }}>
            <Copy size={16} aria-hidden="true" />Copy command
          </Button>
        ) : null}
      </div>
    </>
  );
}

function AgentRow({ id, status, checking, failed }: { id: AgentId; status?: AgentStatus; checking: boolean; failed: boolean }) {
  const description = useId();
  const label = !checking && (failed || !status) ? 'Not checked' : agentStateLabel(status, checking).text;
  const ready = !checking && !failed && status?.state === 'ready';
  const details = ready ? agentVersionLine(status) : '';
  return (
    <RadioGroupItem
      value={id}
      nativeButton
      render={<button type="button" className="agent-intro-row" />}
      aria-label={AGENT_NAMES[id]}
      aria-describedby={description}
      title={details || undefined}
    >
      <AgentLogo agent={id} size={22} />
      <span className="agent-intro-name">{AGENT_NAMES[id]}</span>
      <span id={description} className="agent-intro-state" data-ready={ready || undefined}>
        <AgentStateLabel text={label} />
        {details && <span className="visually-hidden"> {details}</span>}
      </span>
      <span className="agent-intro-radio" aria-hidden="true" />
    </RadioGroupItem>
  );
}
