import type { ReactNode } from 'react';
import { useContext, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { toast } from 'sonner';
import { useAuth } from '../../context/auth-context.tsx';
import { AGENT_NAMES, type AgentSessionValue, AgentSessionContext } from '../../context/agent-session-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useLanguage } from '../../context/language-context.tsx';
import type { AgentId, AgentProject, AgentStatus, AgentUsageWindow } from '../../models/agent-bridge.ts';
import { agentBridge } from '../../services/agent-bridge.ts';
import { fileManagerName, showInFileManagerLabel, thisComputer } from '../../services/desktop.ts';
import { openExternalUrl } from '../../services/desktop-links.ts';
import { AGENT_SITES, agentStateLabel, agentUsageView, agentVersionLine, usagePercentText, usageResetText, usageWindowName } from '../../utils/agent-display.ts';
import { type AgentPermissions, saveAgentBinaryOverride, saveAgentSettings } from '../../utils/agent-settings.ts';
import { copyText } from '../../utils/clipboard.ts';
import { NewProjectDialog } from '../agent/agent-project-dialogs.tsx';
import AgentProjectsWindow, { ProjectMenuItems } from '../agent/agent-projects-window.tsx';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Switch } from '../ui/switch.tsx';
import { toastError } from '../ui/toast.ts';
import { AgentPathDialog, ProjectDeleteDialog, ProjectRenameDialog } from './agent-settings-dialogs.tsx';
import { AgentStateLabel } from './agent-state-label.tsx';
import { RowAction, SectionHeading, SettingsSwitch } from './settings-section.tsx';
import './agents-settings-page.css';

// Settings › Agents, in the Mac app only (settings-pages.ts): the agents the
// bridge found on this Mac, the usage they report, what they may do in the
// account, and the account's projects. The agents and projects come from the
// account's agent session (context/agent-session-provider.tsx); the
// permissions and paths are this account's settings on this Mac
// (utils/agent-settings.ts). No email or account id is shown: the bridge
// never carries one.

const AGENT_ORDER = Object.keys(AGENT_NAMES) as AgentId[];

const PERMISSIONS: Array<{ key: keyof AgentPermissions; label: string; hint: string }> = [
  { key: 'readAccount', label: 'Read your lists and feeds', hint: 'Your agent can see the papers in your lists and the feeds you made.' },
  { key: 'createLists', label: 'Create private lists', hint: 'It can add a private list to your library. You can undo each one from the chat.' },
  { key: 'createFeeds', label: 'Create feeds', hint: 'It can add a feed to your bar. You can undo each one from the chat.' },
  { key: 'annotatePaper', label: 'Highlight and annotate the open paper', hint: 'It can highlight passages and add notes to the paper you have open. You can undo them from the chat.' },
  { key: 'editPaperSource', label: 'Edit the open paper', hint: 'Your agent can propose changes to Reader text for you to save to My version. It can also edit LaTeX files and build a PDF. Live LaTeX edits reach your Overleaf collaborators.' },
];

type OpenDialog =
  | { kind: 'path'; agent: AgentId }
  | { kind: 'rename'; project: AgentProject }
  | { kind: 'delete'; project: AgentProject; index: number };

/** What a finished check found, in one sentence for the live region. */
function checkSummary(list: AgentStatus[]) {
  if (list.length === 0) return `No agent found on ${thisComputer()}.`;
  return list.map(status => `${AGENT_NAMES[status.id]}: ${agentStateLabel(status, false).text.toLowerCase()}.`).join(' ');
}

export default function AgentsSettingsPage() {
  const session = useContext(AgentSessionContext);
  const uid = useAuth().user?.uid ?? null;
  const [announcement, setAnnouncement] = useState('');
  const [asked, setAsked] = useState(false);
  const [lastStatus, setLastStatus] = useState(session?.agents.status);
  const status = session?.agents.status;
  // A check the reader asked for says what it found once it ends.
  if (status !== lastStatus) {
    setLastStatus(status);
    if (asked && lastStatus === 'checking' && status !== 'checking' && session) {
      setAsked(false);
      setAnnouncement(status === 'failed' ? 'PaperTok could not look for your agents.' : checkSummary(session.agents.list));
    }
  }
  const checkAgain = () => {
    if (!session || session.agents.status === 'checking') return;
    setAsked(true);
    setAnnouncement('Checking your agents…');
    session.checkAgents();
  };

  const unreachable = !session || !uid || (session.agents.status === 'failed' && session.agents.list.length === 0);

  return (
    <>
      <div className="visually-hidden" role="status">{announcement}</div>
      {unreachable ? <BridgeUnreachable onRetry={session ? checkAgain : undefined} /> : (
        <>
          <AgentsSection session={session} uid={uid} onCheck={checkAgain} />
          <UsageSection session={session} />
        </>
      )}
      <PermissionsSection uid={uid} permissions={session?.settings.permissions ?? null} />
      {session && uid && <ProjectsSection session={session} uid={uid} />}
    </>
  );
}

/** The page's state when the bridge to the agents did not answer (design.md, Status Screens). */
function BridgeUnreachable({ onRetry }: { onRetry?: () => void }) {
  return (
    <section className="settings-section" aria-labelledby="settings-agents-heading">
      <SectionHeading id="settings-agents-heading" title="Agents" />
      <EmptyState
        className="settings-list agent-settings-status"
        as="h3"
        icon
        art={<WarningCircle />}
        title="PaperTok could not look for your agents"
        actions={onRetry && <Button variant="outline" onClick={onRetry}><ArrowClockwise size={15} aria-hidden="true" />Check again</Button>}
      >
        Nothing was checked on {thisComputer()}. Check again in a moment, or restart PaperTok if it keeps happening.
      </EmptyState>
    </section>
  );
}

function AgentsSection({ session, uid, onCheck }: { session: AgentSessionValue; uid: string; onCheck: () => void }) {
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const checking = session.agents.status === 'checking';
  const { settings } = session;
  // A new path is checked at once, and what the check finds is announced.
  const saveOverride = (agent: AgentId, path: string | null) => {
    saveAgentBinaryOverride(uid, agent, path);
    onCheck();
  };
  return (
    <section className="settings-section" aria-labelledby="settings-agents-heading">
      <div className="agent-settings-heading">
        <SectionHeading id="settings-agents-heading" title="Agents" description={`The agents PaperTok found on ${thisComputer()}. They run here, with your own plan.`} />
        <RowAction
          Icon={ArrowClockwise}
          label="Check again for agents"
          text="Check again"
          disabled={checking}
          focusableWhenDisabled
          aria-busy={checking || undefined}
          onClick={onCheck}
        />
      </div>
      <ul className="settings-list">
        {AGENT_ORDER.map(id => (
          <AgentRow
            key={id}
            id={id}
            status={session.agents.list.find(entry => entry.id === id)}
            checking={checking}
            enabled={settings.enabledAgents[id]}
            isDefault={settings.defaultAgent === id}
            override={settings.binaryOverrides[id]}
            onEnable={enabled => saveAgentSettings(uid, { enabledAgents: { [id]: enabled } })}
            onMakeDefault={() => {
              saveAgentSettings(uid, { defaultAgent: id });
              toast.success(`${AGENT_NAMES[id]} starts your new chats`);
            }}
            onSetPath={() => setDialog({ kind: 'path', agent: id })}
            onClearPath={() => saveOverride(id, null)}
          />
        ))}
      </ul>
      {dialog?.kind === 'path' && (
        <AgentPathDialog
          agentName={AGENT_NAMES[dialog.agent]}
          initial={settings.binaryOverrides[dialog.agent] ?? session.agents.list.find(entry => entry.id === dialog.agent)?.binaryPath ?? ''}
          onSave={path => saveOverride(dialog.agent, path)}
          onClosed={() => setDialog(null)}
        />
      )}
    </section>
  );
}

function AgentRow({ id, status, checking, enabled, isDefault, override, onEnable, onMakeDefault, onSetPath, onClearPath }: {
  id: AgentId;
  status: AgentStatus | undefined;
  checking: boolean;
  enabled: boolean;
  isDefault: boolean;
  override: string | undefined;
  onEnable: (enabled: boolean) => void;
  onMakeDefault: () => void;
  onSetPath: () => void;
  onClearPath: () => void;
}) {
  const name = AGENT_NAMES[id];
  const headingId = useId();
  const switchId = useId();
  const pathButtonId = useId();
  // The pressed button leaves the row once its action is done: focus moves to a control that stays.
  const thenFocus = (targetId: string) => () => requestAnimationFrame(() => document.getElementById(targetId)?.focus());
  const state = agentStateLabel(status, checking);
  const version = agentVersionLine(status);
  const path = status?.binaryPath ?? override;
  const byHand = Boolean(override);
  // What the bridge says about the path it tried, while it has said something about one.
  const setByYou = status?.binaryPath ? status.binaryOverridden === true : byHand;
  const settled = !checking && status;
  return (
    <li className="settings-row agent-row">
      <div className="settings-row-content">
        <div className="settings-row-title-line">
          <h3 id={headingId}>{name}</h3>
          <AgentStateLabel text={state.text} className={`settings-status is-${state.tone}`} />
          {isDefault && enabled && <span className="settings-status">Default</span>}
        </div>
        {version && <p className="agent-meta">{version}</p>}
        {path && (
          <p className="agent-meta agent-path">
            <span className="agent-meta-quiet">Program</span> {path} <span className="agent-meta-quiet">· {setByYou ? 'set by you' : 'found automatically'}</span>
          </p>
        )}
        {settled && status.state === 'signed_out' && <SignInHint name={name} command={status.signInCommand} />}
        {settled && status.state === 'not_installed' && !byHand && <p>Not found on {thisComputer()}. Install it, then check again.</p>}
        {settled && status.state === 'not_installed' && byHand && <p>Nothing runs at the path you set. Change it, or let PaperTok find {name}.</p>}
        {settled && status.state === 'error' && (
          <p>
            PaperTok found {name} but could not run it{status.errorCode ? <>: <code className="agent-code">{status.errorCode}</code></> : null}.
            {byHand ? ' Check the path you set, or let PaperTok find it.' : ' Check again in a moment.'}
          </p>
        )}
        <div className="agent-row-tools">
          <Button id={pathButtonId} variant="ghost" size="sm" aria-label={`${byHand ? 'Change' : 'Set'} path for ${name}`} aria-haspopup="dialog" onClick={onSetPath}>
            {byHand ? 'Change path' : 'Set path'}
          </Button>
          {byHand && (
            <Button variant="ghost" size="sm" aria-label={`Find automatically: ${name}`} onClick={() => { onClearPath(); thenFocus(pathButtonId)(); }}>
              Find automatically
            </Button>
          )}
          {settled && status.state === 'not_installed' && !byHand && (
            <Button
              variant="outline"
              size="sm"
              render={<a href={AGENT_SITES[id]} target="_blank" rel="noopener noreferrer" />}
              nativeButton={false}
              onClick={(event) => { event.preventDefault(); openExternalUrl(AGENT_SITES[id]); }}
            >
              {name}’s site
              <ExternalLinkIcon size={14} aria-hidden="true" />
              <span className="visually-hidden"> (opens in your browser)</span>
            </Button>
          )}
        </div>
      </div>
      {/* The agent's own controls. Room is left in this group for one more. */}
      <div className="settings-row-action agent-row-actions">
        {!isDefault && enabled && (
          <Button variant="ghost" size="sm" aria-label={`Make default: ${name}`} onClick={() => { onMakeDefault(); thenFocus(switchId)(); }}>Make default</Button>
        )}
        <Switch id={switchId} className="settings-toggle" checked={enabled} aria-label={`Use ${name}`} onCheckedChange={onEnable} />
      </div>
    </li>
  );
}

function SignInHint({ name, command }: { name: string; command: string | undefined }) {
  if (!command) return <p>Sign in to {name} in Terminal, then check again. PaperTok never asks for your password.</p>;
  const copy = () => {
    copyText(command).then(
      () => toast.success('Command copied'),
      () => toastError('The command could not be copied', { description: 'Select it and copy it by hand.' }),
    );
  };
  return (
    <div className="agent-sign-in">
      <p>Run <code className="agent-code">{command}</code> in Terminal, then check again. PaperTok never asks for your password.</p>
      <Button variant="ghost" size="sm" aria-label={`Copy ${name}’s sign-in command`} onClick={copy}>
        <Copy size={14} aria-hidden="true" />Copy
      </Button>
    </div>
  );
}

function UsageSection({ session }: { session: AgentSessionValue }) {
  const { locale } = useLanguage();
  const now = new Date();
  const rows: ReactNode[] = [];
  for (const id of AGENT_ORDER) {
    const status = session.agents.list.find(entry => entry.id === id);
    if (!status) continue;
    const view = agentUsageView(status);
    if (view.kind === 'not_reported') {
      rows.push(
        <li key={id} className="settings-row agent-usage-row">
          <div className="settings-row-content"><h3>{AGENT_NAMES[id]}</h3></div>
          <p className="agent-usage-none">Not reported by this agent</p>
        </li>,
      );
    } else if (view.kind === 'windows') {
      view.windows.forEach(window => rows.push(
        <UsageRow key={`${id}:${window.kind}`} name={AGENT_NAMES[id]} window={window} reset={usageResetText(window.resetsAt, now, { locale })} />,
      ));
    }
  }
  return (
    <section className="settings-section" aria-labelledby="settings-agent-usage-heading">
      <SectionHeading id="settings-agent-usage-heading" title="Usage" description="What each agent reports about your plan. PaperTok does not count it." />
      <ul className="settings-list">
        {rows.length > 0 ? rows : (
          <li className="settings-row"><div className="settings-row-content"><p>No agent has reported its usage yet. A signed-in agent reports it when it is checked or answers.</p></div></li>
        )}
      </ul>
    </section>
  );
}

function UsageRow({ name, window, reset }: { name: string; window: AgentUsageWindow; reset: string | null }) {
  const windowName = usageWindowName(window);
  const value = usagePercentText(window.usedPercent);
  return (
    <li className="settings-row agent-usage-row">
      <div className="settings-row-content"><h3>{name}</h3><p>{windowName}</p></div>
      <span className="agent-usage-value" aria-hidden="true">{value}</span>
      <div
        className="agent-meter"
        role="meter"
        aria-label={`${name}, ${windowName.toLowerCase()}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(window.usedPercent)}
        aria-valuetext={reset ? `${value} used, ${reset}` : `${value} used`}
      >
        {/* Static on arrival; a new value moves it from the left (agents-settings-page.css). */}
        <span style={{ transform: `scaleX(${window.usedPercent / 100})` }} />
      </div>
      <span className="agent-usage-reset" aria-hidden="true">{reset ?? ''}</span>
    </li>
  );
}

function PermissionsSection({ uid, permissions }: { uid: string | null; permissions: AgentPermissions | null }) {
  return (
    <section className="settings-section" aria-labelledby="settings-agent-permissions-heading">
      <SectionHeading
        id="settings-agent-permissions-heading"
        title="Permissions"
        description="What your agent may do in your PaperTok account. It can never publish or delete anything."
      />
      <div className="profile-fields">
        {PERMISSIONS.map(({ key, label, hint }) => (
          <SettingsSwitch
            key={key}
            label={label}
            hint={hint}
            checked={permissions?.[key] ?? false}
            disabled={!uid || !permissions}
            onCheckedChange={checked => saveAgentSettings(uid, { permissions: { [key]: checked } })}
          />
        ))}
      </div>
    </section>
  );
}

function ProjectsSection({ session, uid }: { session: AgentSessionValue; uid: string }) {
  const { locale } = useLanguage();
  const menu = useDesktopMenu();
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [naming, setNaming] = useState(false);
  // The project whose chats, notes and documents are open in the Projects window.
  const [viewing, setViewing] = useState<string | null>(null);
  const newProject = useRef<HTMLButtonElement | null>(null);
  // Where focus returns when the window closes: the button that opened it.
  const opener = useRef<HTMLElement | null>(null);
  // The project New project just made: its window opens once the naming dialog has left.
  const made = useRef<string | null>(null);
  const projects = session.projects;
  const created = (iso: string) => new Date(iso).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
  const reveal = (project: AgentProject) => {
    agentBridge.revealProject({ uid, projectId: project.id }).catch(() => toastError(`The folder could not be shown in ${fileManagerName()}`));
  };
  // After a deletion: Rename on the project that took its place, else on the one before, else the heading.
  const focusAfterDelete = (index: number) => () => {
    const renames = document.querySelectorAll<HTMLElement>('#settings-agent-projects [data-project-rename]');
    return renames[Math.min(index, renames.length - 1)] ?? document.getElementById('settings-agent-projects-heading');
  };
  return (
    <section className="settings-section" aria-labelledby="settings-agent-projects-heading">
      <div className="agent-settings-heading">
        <SectionHeading id="settings-agent-projects-heading" tabIndex={-1} title="Projects" description={`Each project keeps its chats, notes and documents in a folder on ${thisComputer()}.`} />
        <RowAction ref={newProject} Icon={Plus} label="New project" aria-haspopup="dialog" onClick={() => setNaming(true)} />
      </div>
      <ul className="settings-list" id="settings-agent-projects">
        {projects.map(project => (
          <li key={project.id} className="settings-row agent-project-row"
            {...menu('Project actions', (row, afterClose) => {
              // The dialog returns focus to its button after the menu has gone.
              const activate = (action: 'open' | 'rename' | 'delete') => afterClose(() => {
                const button = row.querySelector<HTMLButtonElement>(`[data-project-${action}]`);
                button?.focus({ preventScroll: true });
                button?.click();
              });
              return <ProjectMenuItems
                project={project}
                onOpen={() => activate('open')}
                onReveal={() => reveal(project)}
                onRename={() => activate('rename')}
                onDelete={() => activate('delete')}
              />;
            })}>
            <div className="settings-row-content">
              <h3>{project.name}</h3>
              {project.editable
                ? <p className="agent-meta">Created {created(project.createdAt)}</p>
                : <p>Chats you start without a project. It cannot be renamed or deleted.</p>}
            </div>
            <div className="settings-row-action agent-row-actions">
              <Button
                variant="outline"
                size="sm"
                data-project-open=""
                aria-label={`Open ${project.name}`}
                aria-haspopup="dialog"
                onClick={(event) => {
                  opener.current = event.currentTarget;
                  setViewing(project.id);
                }}
              >
                Open
              </Button>
              <Button variant="ghost" size="sm" aria-label={`${showInFileManagerLabel()}: ${project.name}`} onClick={() => reveal(project)}>
                <FolderOpen size={15} aria-hidden="true" />{showInFileManagerLabel()}
              </Button>
              {project.editable && (
                <>
                  <Button variant="ghost" size="icon-sm" data-project-rename="" aria-label={`Rename ${project.name}`} title="Rename" aria-haspopup="dialog" onClick={() => setDialog({ kind: 'rename', project })}>
                    <PencilSimple size={16} aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="icon-sm" data-project-delete="" className="agent-danger" aria-label={`Delete ${project.name}`} title="Delete" aria-haspopup="dialog" onClick={() => setDialog({ kind: 'delete', project, index: projects.filter(entry => entry.editable).indexOf(project) })}>
                    <Trash size={16} aria-hidden="true" />
                  </Button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
      {projects.every(project => !project.editable) && (
        <p className="agent-settings-note">No projects yet.</p>
      )}
      {naming && (
        <NewProjectDialog
          onCreate={async (name) => { made.current = (await session.createProject(name)).id; }}
          finalFocus={newProject}
          onClosed={() => {
            setNaming(false);
            if (made.current === null) return;
            opener.current = newProject.current;
            setViewing(made.current);
            made.current = null;
          }}
        />
      )}
      {viewing !== null && (
        <AgentProjectsWindow
          session={session}
          locale={locale}
          initialProjectId={viewing}
          finalFocus={opener}
          onLeaveTo={(path, state) => { void navigate(path, { state: { ...state, fromAgent: true } }); }}
          onClosed={() => setViewing(null)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <ProjectRenameDialog
          name={dialog.project.name}
          onRename={async (name) => {
            await session.renameProject(dialog.project.id, name);
            toast.success(`Renamed to ${name}`);
          }}
          onClosed={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ProjectDeleteDialog
          name={dialog.project.name}
          onDelete={async () => {
            await session.deleteProject(dialog.project.id);
            toast.success(`${dialog.project.name} deleted`);
          }}
          focusAfterDelete={focusAfterDelete(dialog.index)}
          onClosed={() => setDialog(null)}
        />
      )}
    </section>
  );
}
