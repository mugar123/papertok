import { useContext, useState, type ReactNode, type Ref } from 'react';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { Play } from '@phosphor-icons/react/dist/csr/Play';
import { SidebarSimple } from '@phosphor-icons/react/dist/csr/SidebarSimple';
import { UsersThree } from '@phosphor-icons/react/dist/csr/UsersThree';
import { AgentSessionContext } from '../../context/agent-session-context.ts';
import { desktopShortcut, platformKeys } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { Working } from '../ui/working.tsx';
import { AgentChatButton, type AgentToggle } from './agent-chat-button.tsx';
import type { OverleafLive } from './use-overleaf-live.ts';

/** What the bar's controls act on once the project is open (latex-editor-pane.tsx, Workspace). */
type EditorBarProject = {
  /** The rail: whether it is shown, its column's id, and the button that folds it. */
  rail: { open: boolean; id: string; button: Ref<HTMLButtonElement>; toggle: (withPointer: boolean) => void };
  /** What the source asks of the reader: the highlights' state and a save to try again. */
  actions: ReactNode;
  /** Live editing with the linked Overleaf project; null when no project is linked. */
  live: Pick<OverleafLive, 'state' | 'label'> | null;
  /** The pointer or the keyboard reached the Overleaf button, before any press. */
  reachOverleaf: () => void;
  openOverleaf?: () => void;
  openHistory: (instant: boolean) => void;
  exporting: boolean;
  runExport: () => void;
  building: boolean;
  runBuild: () => void;
};

/**
 * The Editor's bar, the same while the project opens (`project` null) and once it is open, so no
 * control moves or appears when the project arrives. Until then the controls that act on the
 * project are there, named and disabled; the agent's chat works from the start.
 */
export function EditorBar({ agent, agentRef, title, meta, project }: {
  agent: AgentToggle | null;
  agentRef?: Ref<HTMLButtonElement>;
  title: string;
  /** The running head's mono line under the paper's name; nothing draws no line. */
  meta: ReactNode;
  project: EditorBarProject | null;
}) {
  // With an agent session the rail holds the project, not the source's files alone (project-rail.tsx).
  const rail = useContext(AgentSessionContext) ? 'project' : 'files';
  const railOpen = project?.rail.open ?? true;
  const opening = project === null;
  const building = project?.building ?? false;
  // Keep a busy action focused until the reader leaves it. A background
  // operation, for example a build from the source, stays out of the tab order.
  const [focusedAction, setFocusedAction] = useState<'build' | 'export' | null>(null);
  return (
    <header className="le-bar">
      {/* What opens at the editor's left leads the bar: the agent's chat, whose column is on that
          side, then the rail. */}
      <div className="le-bar-start">
        {agent && <AgentChatButton agent={agent} ref={agentRef} />}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={rail === 'project' ? 'Project' : 'Files'}
          ref={project?.rail.button}
          aria-expanded={project ? railOpen : undefined}
          aria-controls={project?.rail.id}
          title={`${railOpen ? 'Hide' : 'Show'} ${rail}`}
          disabled={opening}
          onClick={event => project?.rail.toggle(event.detail > 0)}
        >
          <SidebarSimple size={17} weight={railOpen ? 'fill' : 'regular'} aria-hidden="true" />
          <span className="le-rail-button-label">{rail === 'project' ? 'Project' : 'Files'}</span>
        </Button>
      </div>
      {/* The running head: the paper, then what the project is and whether it is saved. The open
          file is named over the source itself (the source column's head). */}
      <div className="le-bar-title">
        <span className="le-bar-paper" title={title}>{title}</span>
        {meta && <span className="le-bar-meta">{meta}</span>}
      </div>
      {/* What the source asks of the reader, the utilities and the build wrap as one group, under
          the running head, when the bar is too narrow for one line. */}
      <div className="le-bar-end">
        <div className="le-bar-actions">{project?.actions}</div>
        <div className="le-bar-tools">
          {(!project || project.openOverleaf) && <Button variant="ghost" size="sm" disabled={opening} onPointerEnter={() => project?.reachOverleaf()} onFocus={() => project?.reachOverleaf()} onClick={() => project?.openOverleaf?.()} aria-describedby={project?.live ? 'le-live-state' : undefined}>
            <UsersThree size={15} aria-hidden="true" />
            Overleaf
          </Button>}
          {project?.live && (
            <span id="le-live-state" className="le-live" data-state={project.live.state}>
              {project.live.state === 'live' ? 'Live' : project.live.state === 'sending' ? 'Sending edits' : project.live.label}
            </span>
          )}
          <Button variant="ghost" size="icon-sm" disabled={opening} onClick={event => project?.openHistory(event.detail === 0)} aria-label="Version history" title="Version history">
            <ClockCounterClockwise size={16} aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={() => project?.runExport()}
            onFocus={() => setFocusedAction('export')} onBlur={() => setFocusedAction(null)}
            disabled={!project || project.exporting} focusableWhenDisabled={focusedAction === 'export'}
            aria-busy={project?.exporting || undefined} aria-label="Export project as .zip" title="Export project as .zip, with figures and other files">
            <DownloadSimple size={16} aria-hidden="true" />
          </Button>
        </div>
        {/* The build ends the bar, over the preview it fills. */}
        {/* Both labels share one place, so the button keeps its width while it builds. */}
        <Button size="sm" className="le-bar-build" onClick={() => project?.runBuild()}
          onFocus={() => setFocusedAction('build')} onBlur={() => setFocusedAction(null)}
          disabled={opening || building} focusableWhenDisabled={focusedAction === 'build'}
          aria-busy={building || undefined} data-building={building || undefined} aria-keyshortcuts={platformKeys('Meta+Enter')} title={`Build PDF (${desktopShortcut('⌘↩')})`}>
          <Play size={14} weight="fill" aria-hidden="true" />
          <span className="le-build-words">
            <span data-shown={!building || undefined} aria-hidden={building || undefined}>Build PDF</span>
            <span data-shown={building || undefined} aria-hidden={!building || undefined}><Working>Building…</Working></span>
          </span>
        </Button>
      </div>
    </header>
  );
}
