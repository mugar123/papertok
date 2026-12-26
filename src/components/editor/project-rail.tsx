import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { File } from '@phosphor-icons/react/dist/csr/File';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { Folders } from '@phosphor-icons/react/dist/csr/Folders';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { AGENT_NAMES, AgentSessionContext, type AgentSessionValue } from '../../context/agent-session-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { NO_PROJECT_ID, type AgentDocument, type AgentProject } from '../../models/agent-bridge.ts';
import type { EditorProject, EditorScope } from '../../models/latex-editor.ts';
import { fileManagerName, showInFileManagerLabel, showProjectInFileManagerLabel, thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { finderSize, homeShort } from '../../utils/finder-format.ts';
import AgentProjectsWindow from '../agent/agent-projects-window.tsx';
import { ContextMenuReveal } from '../editor-projects/context-menu-reveal.tsx';
import { revealEditorProject } from '../editor-projects/use-editor-projects.ts';
import { Button } from '../ui/button.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { toastError } from '../ui/toast.ts';
import type { AgentToggle } from './agent-chat-button.tsx';
import { ProjectFiles } from './project-files.tsx';

type ProjectFile = EditorProject['files'][number];
/** What the projects window is opened on: every project, or this one's notes or documents. */
type WindowView = 'all' | 'notes' | 'documents';

/**
 * The editor's rail. Signed in to the Mac app it is the reader's project: the project the agent's
 * chats are in, then the paper's source, the project's documents and its chats on this paper, as
 * one index. Without an agent session it is the source's files alone. Its foot names the folder
 * that holds the source on this Mac and shows it in Finder.
 */
export function ProjectRail({ scope, project, open, unsaved, onOpen, agent }: {
  scope: EditorScope;
  project: EditorProject;
  open: string | null;
  unsaved: ReadonlySet<string>;
  onOpen: (file: ProjectFile) => void;
  agent: AgentToggle | null;
}) {
  const session = useContext(AgentSessionContext);
  const files = <ProjectFiles scope={scope} project={project} open={open} unsaved={unsaved} onOpen={onOpen} />;
  return (
    <>
      {session ? (
        <ProjectIndex session={session} agent={agent} paperKey={scope.paperKey} fileCount={project.files.length}>{files}</ProjectIndex>
      ) : (
        <>
          <div className="le-col-head">
            <span className="le-label">Files</span>
            <span className="le-col-count">{project.files.length}</span>
          </div>
          {files}
        </>
      )}
      <SourceFolder key={`${scope.uid}\n${scope.paperKey}\n${scope.sourceId ?? ''}`} scope={scope} />
    </>
  );
}

/** A section of the rail: its name and count fold what it lists, as a folder of the source does. */
function RailSection({ label, count, action, onAttention, children }: {
  label: ReactNode;
  count?: number;
  action?: ReactNode;
  /** The pointer or the focus came to the section. */
  onAttention?: () => void;
  children: ReactNode;
}) {
  // `instant`: folded from the keyboard, so it is there or gone at once.
  const [fold, setFold] = useState({ open: true, instant: true });
  const id = useId();
  return (
    <section
      className="le-rail-section"
      data-folder-instant={fold.instant || undefined}
      onPointerEnter={onAttention}
      // Focus that comes to the section, not one that moves inside it.
      onFocus={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onAttention?.(); }}
    >
      <div className="le-rail-section-head">
        <h3 className="le-rail-heading">
          <button type="button" className="le-rail-toggle" aria-expanded={fold.open} aria-controls={id} onClick={event => setFold(current => ({ open: !current.open, instant: event.detail === 0 }))}>
            <CaretRight size={10} weight="bold" className="le-rail-caret" aria-hidden="true" />
            <span className="le-label">{label}</span>
            {count !== undefined && <>{' '}<span className="le-col-count">{count}</span></>}
          </button>
        </h3>
        {action}
      </div>
      <div id={id} className="le-folder-fold" data-open={fold.open || undefined} inert={!fold.open}>
        <div className="le-folder-content">{children}</div>
      </div>
    </section>
  );
}

function ProjectIndex({ session, agent, paperKey, fileCount, children }: {
  session: AgentSessionValue;
  agent: AgentToggle | null;
  paperKey: string;
  fileCount: number;
  /** The source's files. */
  children: ReactNode;
}) {
  const { locale } = useLanguage();
  const menu = useDesktopMenu();
  const { projects, projectId, chat } = session;
  const project = projects.find(candidate => candidate.id === projectId);
  const named = projects.filter(candidate => candidate.editable);
  // The projects window. Focus returns to the control that opened it, or to the picker when that
  // one has gone (the window moved the rail to another project). After a chat was picked or
  // started in it, focus goes to the message field of the agent's panel instead: the panel then
  // shows that chat and, in a narrow window, lies over the rail.
  const [projectsWindow, setProjectsWindow] = useState<WindowView | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const picker = useRef<HTMLButtonElement | null>(null);
  const picked = useRef(false);
  const panelId = agent?.id;
  const focusBack = useMemo(() => ({
    get current() {
      const panel = picked.current && panelId ? document.getElementById(panelId)?.querySelector<HTMLElement>('textarea') : null;
      return panel ?? (opener.current?.isConnected ? opener.current : picker.current);
    },
  }), [panelId]);
  // Counts the window's visits, so the documents are read again after one.
  const [visits, setVisits] = useState(0);
  const answeringHere = session.running && session.runningElsewhere === null;
  const elsewhereAgent = session.threads.find(thread => thread.id === session.runningElsewhere)?.agent;
  const busy = !session.running ? undefined
    : answeringHere ? 'Stop the answer first'
      : `${elsewhereAgent ? AGENT_NAMES[elsewhereAgent] : 'Your agent'} is answering in another chat`;
  const showChat = (withPointer: boolean) => { if (agent && !agent.open) agent.onToggle(withPointer); };
  const openChat = (id: string, withPointer: boolean) => {
    if (answeringHere) return;
    void session.openChat(id).then(() => showChat(withPointer));
  };
  const openWindow = (view: WindowView, from: HTMLElement | null) => {
    opener.current = from;
    picked.current = false;
    setProjectsWindow(view);
  };
  // The window is the agent's panel's: a chat picked or started in it is shown there. When the
  // rail is what opens the panel for it, the session is first told the panel is beside this paper
  // (showBeside), as the panel itself tells it on opening: said afterwards, it would put an empty
  // chat in place of one that was started beside another paper. An open panel is left as it is.
  const toPanel = () => {
    picked.current = true;
    if (!agent || agent.open) return;
    session.showBeside(paperKey);
    agent.onToggle(false);
  };
  const windowSession: AgentSessionValue = {
    ...session,
    openChatIn: (project, thread) => { toPanel(); return session.openChatIn(project, thread); },
    newChat: () => { toPanel(); session.newChat(); },
    chooseProject: (project) => { toPanel(); session.chooseProject(project); },
  };
  const chats = session.threads.filter(thread => thread.paperKey === paperKey);
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { month: 'short', day: 'numeric' });

  return (
    <>
      <div className="le-col-head le-rail-head">
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="le-rail-project" ref={picker} aria-label={`Project: ${project?.name ?? 'No project'}`} title="Project" />}>
            <Folder size={14} aria-hidden="true" />
            <span>{project?.name ?? 'No project'}</span>
            <CaretDown size={12} aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="le-rail-menu" positionerClassName="le-menu-positioner" aria-label="Project">
            <DropdownMenuRadioGroup value={projectId} onValueChange={(next: string) => session.chooseProject(next)}>
              {named.map(candidate => (
                <DropdownMenuRadioItem key={candidate.id} value={candidate.id} disabled={session.running} title={busy} closeOnClick>
                  <Folder size={16} aria-hidden="true" />
                  <span className="le-rail-menu-label">{candidate.name}</span>
                </DropdownMenuRadioItem>
              ))}
              {named.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuRadioItem value={NO_PROJECT_ID} disabled={session.running} title={busy} closeOnClick>
                <span className="le-rail-menu-label">No project</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            {project?.editable && (
              <DropdownMenuItem onClick={() => openWindow('notes', picker.current)}>
                <NotePencil size={16} aria-hidden="true" />
                Project notes…
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => openWindow('all', picker.current)}>
              <Folders size={16} aria-hidden="true" />
              All projects…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="le-rail-scroll">
        <RailSection label="Source" count={fileCount}>{children}</RailSection>
        {project?.editable ? (
          <ProjectDocuments key={project.id} session={session} project={project} visits={visits} onManage={from => openWindow('documents', from)} />
        ) : (
          <RailSection label="Documents">
            <p className="le-rail-note">These chats are in no project. Choose a project above to keep documents and notes with this paper.</p>
          </RailSection>
        )}
        <RailSection
          label={<>Chats <span className="le-rail-qualifier">on this paper</span></>}
          count={chats.length}
          action={agent && (
            <Button variant="ghost" size="icon-sm" className="le-rail-action" disabled={answeringHere} focusableWhenDisabled aria-label="New chat on this paper" title={answeringHere ? busy : 'New chat on this paper'} onClick={(event) => {
              session.newChat();
              showChat(event.detail > 0);
            }}>
              <Plus size={14} aria-hidden="true" />
            </Button>
          )}
        >
          {chats.length === 0 ? (
            <p className="le-rail-note">No chats on this paper{project?.editable ? ' in this project' : ''} yet.</p>
          ) : (
            <ul className="le-files-list">
              {chats.map(thread => (
                <li key={thread.id}>
                  <button
                    type="button"
                    className="le-file le-rail-row"
                    aria-disabled={answeringHere || undefined}
                    title={answeringHere ? busy : thread.title}
                    {...menu('Chat actions', () => <>
                      <ContextMenuItem aria-keyshortcuts="Meta+O" disabled={answeringHere} title={answeringHere ? busy : undefined} onClick={event => openChat(thread.id, event.detail > 0)}><ChatCircle size={15} />Open chat</ContextMenuItem>
                      {thread.title && <ContextMenuCopy value={thread.title}>Copy chat title</ContextMenuCopy>}
                    </>)}
                    onClick={event => openChat(thread.id, event.detail > 0)}
                  >
                    <span className="le-file-caret" aria-hidden="true" />
                    <ChatCircle size={15} aria-hidden="true" />
                    <span className="le-file-name">{thread.title || 'New chat'}</span>
                    <span className="le-rail-meta">{thread.id === chat.id ? 'Open' : thread.id === session.runningElsewhere ? 'Answering' : when(thread.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </RailSection>
      </div>
      {projectsWindow && (
        <AgentProjectsWindow
          session={windowSession}
          locale={locale}
          {...(projectsWindow === 'all' ? {} : { initialProjectId: projectId, initialTab: projectsWindow })}
          finalFocus={focusBack}
          onClosed={() => {
            setProjectsWindow(null);
            setVisits(count => count + 1);
          }}
        />
      )}
    </>
  );
}

const documentIcon = (document: AgentDocument) => (document.kind === 'folder' ? Folder : /\.pdf$/i.test(document.name) ? FilePdf : /\.(md|txt|tex|rtf|docx?)$/i.test(document.name) ? FileText : File);

/**
 * What the project's `documents/` folder holds, as the agent's chats in it are given: a list to
 * read. Adding and removing belong to the projects window, which the section's button opens on
 * its documents. Mounted per project (`key`), so one project's list is never shown for another.
 */
function ProjectDocuments({ session, project, visits, onManage }: {
  session: AgentSessionValue;
  project: AgentProject;
  visits: number;
  onManage: (from: HTMLElement) => void;
}) {
  const menu = useDesktopMenu();
  // The last list read stays on view while it is read again. The folder also changes from the
  // panel's own Projects window and from the agent, which works in it: it is read again when the
  // rail's window closes, when an answer starts or ends, and when the reader comes to the section.
  const [documents, setDocuments] = useState<AgentDocument[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [reads, setReads] = useState(0);
  const reading = useRef(false);
  const { listProjectDocuments, running } = session;
  useEffect(() => {
    let current = true;
    reading.current = true;
    void listProjectDocuments(project.id).then(
      (answer) => { if (current) { setDocuments(answer.documents); setFailed(false); } },
      () => { if (current) setFailed(true); },
    ).finally(() => { if (current) reading.current = false; });
    return () => { current = false; };
  }, [listProjectDocuments, project.id, visits, reads, running]);
  const readAgain = () => { if (!reading.current) setReads(count => count + 1); };

  return (
    <RailSection
      label="Documents"
      count={documents?.length}
      onAttention={readAgain}
      action={(
        <Button variant="ghost" size="icon-sm" className="le-rail-action" aria-label="Add or remove documents" title="Add or remove documents" aria-haspopup="dialog" onClick={event => onManage(event.currentTarget)}>
          <Plus size={14} aria-hidden="true" />
        </Button>
      )}
    >
      {failed && (
        <div className="le-rail-note" role={documents === null ? 'alert' : 'status'}>
          <p>{documents === null ? 'The documents could not be read.' : 'The documents could not be read again. This list may be out of date.'}</p>
          <Button variant="outline" size="sm" onClick={() => { setFailed(false); setReads(count => count + 1); }}>Try again</Button>
        </div>
      )}
      {documents?.length === 0 && <p className="le-rail-note">No documents yet. What you add here is given to your agent with every chat in this project.</p>}
      {documents !== null && documents.length > 0 && (
        <ul className="le-files-list">
          {documents.map((document) => {
            const Icon = documentIcon(document);
            const actions = menu('Document actions', trigger => <>
              <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => onManage(trigger)}><Folders size={15} />Manage documents…</ContextMenuItem>
              <ContextMenuCopy value={document.name}>{document.kind === 'folder' ? 'Copy folder name' : 'Copy file name'}</ContextMenuCopy>
              <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={() => {
                session.revealProject(project.id).catch(() => toastError(`The project folder could not be shown in ${fileManagerName()}.`));
              }}><FolderOpen size={15} />{showProjectInFileManagerLabel()}</ContextMenuItem>
            </>);
            return (
              <li key={document.name} className="le-file le-rail-row le-rail-row--still" title={document.name} tabIndex={actions && 0} {...actions}>
                <span className="le-file-caret" aria-hidden="true" />
                <Icon size={15} aria-hidden="true" />
                <span className="le-file-name">{document.name}</span>
                <span className="le-rail-meta">{document.kind === 'file' ? finderSize(document.bytes) : document.files === undefined ? 'Folder' : `${document.files.toLocaleString('en')} ${document.files === 1 ? 'file' : 'files'}`}</span>
              </li>
            );
          })}
        </ul>
      )}
    </RailSection>
  );
}

/** The rail's foot: where the source is kept on this Mac, and the way to it in Finder. */
function SourceFolder({ scope }: { scope: EditorScope }) {
  const menu = useDesktopMenu();
  const { uid, paperKey, sourceId } = scope;
  const [folder, setFolder] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    // Without its path the foot still opens the folder: the path is only what it says of it.
    latexEditor.folder({ uid, paperKey, sourceId }).then(path => { if (current) setFolder(path); }, () => undefined);
    return () => { current = false; };
  }, [uid, paperKey, sourceId]);
  return (
    <div className="le-rail-foot" {...menu('Source folder actions', () => <>
      <ContextMenuReveal scope={scope} />
      {folder && <ContextMenuCopy value={folder}>Copy folder path</ContextMenuCopy>}
    </>)}>
      <span className="le-label">On {thisComputer()}</span>
      {folder && <p className="le-rail-path" title={folder}>{homeShort(folder)}</p>}
      <Button variant="outline" size="sm" onClick={() => revealEditorProject(scope)}>
        <FolderOpen size={15} aria-hidden="true" />
        {showInFileManagerLabel()}
      </Button>
    </div>
  );
}
