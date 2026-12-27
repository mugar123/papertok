import type { RefObject } from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ChatsCircle } from '@phosphor-icons/react/dist/csr/ChatsCircle';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { File } from '@phosphor-icons/react/dist/csr/File';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { FilePlus } from '@phosphor-icons/react/dist/csr/FilePlus';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { FolderDashed } from '@phosphor-icons/react/dist/csr/FolderDashed';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { FolderPlus } from '@phosphor-icons/react/dist/csr/FolderPlus';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import type { AgentDocument, AgentProject, AgentProjectDocuments, AgentThreadSummary } from '../../models/agent-bridge.ts';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { openedWriteState } from '../../utils/agent-open-seed.ts';
import { paperAccents, removedWrites } from '../../utils/agent-tools.ts';
import { fileManagerName, showInFileManagerLabel, showProjectInFileManagerLabel, thisComputer, trashName } from '../../services/desktop.ts';
import { copyText } from '../../utils/clipboard.ts';
import { finderSize, homeShort } from '../../utils/finder-format.ts';
import { Button } from '../ui/button.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Label } from '../ui/label.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import { Textarea } from '../ui/textarea.tsx';
import { actionStart, toastError, toastForAccount } from '../ui/toast.ts';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import { AgentTranscript } from './agent-log.tsx';
import AgentLogo from './agent-logo.tsx';
import { NAME_MAX, NewProjectDialog } from './agent-project-dialogs.tsx';
import AgentTitleField from './agent-title-field.tsx';
import './agent-projects-window.css';

// As much as a chat sends with its instructions (utils/agent-instructions.ts).
const NOTES_MAX = 8000;
const NOTES_SAVE_MS = 700;
// The bridge takes a chat title of at most 200 characters; the panel's header asks for fewer.
const CHAT_TITLE_MAX = 120;
/** Under this a list that is still being read shows nothing, so a quick answer does not flash a line. */
const LOADING_AFTER_MS = 320;
const BUSY = 'Stop the answer first';

type Tab = 'chats' | 'notes' | 'documents';

export function ProjectMenuItems({ project, onOpen, onReveal, onRename, onDelete }: {
  project: AgentProject;
  onOpen: () => void;
  onReveal?: () => void;
  onRename: () => void;
  onDelete?: () => void;
}) {
  return <>
    <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={onOpen}><Folder size={15} />Open project</ContextMenuItem>
    {onReveal && <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={onReveal}><FolderOpen size={15} />{showInFileManagerLabel()}</ContextMenuItem>}
    <ContextMenuCopy value={project.name}>Copy project name</ContextMenuCopy>
    {project.editable && <ContextMenuItem aria-keyshortcuts="Meta+E" onClick={onRename}><PencilSimple size={15} />Rename project</ContextMenuItem>}
    {project.editable && onDelete && <ContextMenuItem aria-keyshortcuts="Meta+Backspace" onClick={onDelete}><Trash size={15} />Delete project…</ContextMenuItem>}
  </>;
}

/**
 * What a project's folder holds, read for the project on view. `key` is the
 * project, or the chat when one is read; an answer for another key than the
 * one on view is not shown. A change of `refresh` reads the folder again,
 * keeping the last answer on screen until the new one arrives.
 */
function useProjectRead<T>(key: string | null, read: (key: string) => Promise<T>, refresh?: unknown) {
  const [entry, setEntry] = useState<{ key: string; failed: boolean; value?: T } | null>(null);
  const [slow, setSlow] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // `replace` is called when an add, a removal or a rename settles, perhaps after the reader moved to another project.
  const onView = useRef(key);
  useLayoutEffect(() => { onView.current = key; }, [key]);
  useEffect(() => {
    if (key === null) return undefined;
    let current = true;
    const timer = window.setTimeout(() => { if (current) setSlow(key); }, LOADING_AFTER_MS);
    read(key).then(
      (value) => { if (current) setEntry({ key, failed: false, value }); },
      () => { if (current) setEntry({ key, failed: true }); },
    ).finally(() => window.clearTimeout(timer)).catch(() => undefined);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [key, read, attempt, refresh]);
  const mine = key !== null && entry?.key === key ? entry : null;
  return {
    status: mine ? (mine.failed ? 'failed' as const : 'ready' as const) : 'loading' as const,
    value: mine?.failed ? undefined : mine?.value,
    slow: !mine && slow === key,
    retry: () => {
      setEntry(null);
      setSlow(null);
      setAttempt(count => count + 1);
    },
    replace: (value: T) => { if (key !== null && key === onView.current) setEntry({ key, failed: false, value }); },
  };
}


function documentMeta(document: AgentDocument) {
  if (document.kind === 'file') return finderSize(document.bytes);
  // A folder too large to count in one listing: its totals are unknown, not zero.
  if (document.files === undefined || document.bytes === undefined) return 'Folder';
  return `${document.files.toLocaleString('en')} ${document.files === 1 ? 'file' : 'files'} · ${finderSize(document.bytes)}`;
}

function addedSentence(added: string[], folder: boolean, skipped: number) {
  const said = folder
    ? `Added the folder ${added[0] ?? ''}.`
    : added.length === 1 ? `Added ${added[0]}.` : `Added ${added.length.toLocaleString('en')} files.`;
  return skipped > 0 ? `${said} Hidden files and links were left out.` : said;
}

/**
 * The projects on this Mac, opened from the panel's project menu or from
 * Settings: each project's chats, the notes and the documents its chats give
 * the agent, and its folder. Beside the panel, picking a chat or New chat
 * moves the panel there and closes the window. From Settings no panel is on
 * screen, so a chat opens here to be read and none is started. The rest is
 * edited in place. Only the lists scroll.
 */
export default function AgentProjectsWindow({ session, locale, initialProjectId, initialTab = 'chats', finalFocus, onLeaveTo, onClosed }: {
  session: AgentSessionValue;
  locale: string;
  /** The project on view at first; the panel's when left out. */
  initialProjectId?: string;
  /** What of that project is on view at first: the editor's rail opens it on its notes or its documents. */
  initialTab?: Tab;
  /** The control that opened the window. */
  finalFocus: RefObject<HTMLElement | null>;
  /** Given where no chat panel is on screen (Settings or the title bar): leaves for the page of a paper, list or feed a chat links to. */
  onLeaveTo?: (path: string, state?: Record<string, unknown>) => void;
  /** The window has finished leaving. */
  onClosed: () => void;
}) {
  const { open, requestClose } = usePopupOpenOnMount();
  const menu = useDesktopMenu();
  const { projects } = session;
  const apart = onLeaveTo !== undefined;
  const [chosen, setChosen] = useState(initialProjectId ?? session.projectId);
  // A project deleted in Settings while it was on view gives way to the panel's.
  const project = projects.find(candidate => candidate.id === chosen) ?? projects.find(candidate => candidate.id === session.projectId) ?? projects[0];
  const viewed = project.id;
  // Narrow, the window shows one of the two: the project it was opened on, else the list.
  const [pane, setPane] = useState<'rail' | 'detail'>(initialProjectId ? 'detail' : 'rail');
  const [tab, setTab] = useState<Tab>(initialTab);
  const [renamingProject, setRenamingProject] = useState(false);
  const [naming, setNaming] = useState(false);
  // A transcript opened outside the Reader can link to a new route.
  // Wait for the dialog to release focus before showing that route.
  const [leavingTo, setLeavingTo] = useState<{ path: string; state?: Record<string, unknown> } | null>(null);
  const [reading, setReading] = useState<AgentThreadSummary | null>(null);
  const readFrom = useRef<string | null>(null);

  const live = viewed === session.projectId;
  // Only the panel's own chats wait for an answer; reading one waits for nothing. In the panel's
  // project that is the answer in the chat on screen, as in the panel. Another project waits for
  // any answer, since the panel cannot move there until it ends.
  const answeringHere = session.running && session.runningElsewhere === null;
  const elsewhereAgent = session.threads.find(thread => thread.id === session.runningElsewhere)?.agent;
  const busy = apart || !(live ? answeringHere : session.running)
    ? undefined
    : answeringHere ? BUSY : `${elsewhereAgent ? AGENT_NAMES[elsewhereAgent] : 'Your agent'} is answering in another chat`;
  // The panel's project is read again whenever the panel's own list changes, so a chat saved meanwhile appears.
  const read = useProjectRead(viewed, session.readThreads, live ? session.threads : null);
  // While a turn runs, the open chat's new title waits in memory for the save at the end of the turn.
  const openTitle = live ? session.chat.title : '';
  const chats = openTitle && read.value
    ? { ...read, value: read.value.map(thread => (thread.id === session.chat.id ? { ...thread, title: openTitle } : thread)) }
    : read;
  const documents = useProjectRead(project.editable ? viewed : null, session.listProjectDocuments);

  const rail = useRef<HTMLDivElement | null>(null);
  const detail = useRef<HTMLDivElement | null>(null);
  const viewedRow = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement | null>(null);
  const newProject = useRef<HTMLButtonElement | null>(null);
  // Where focus goes when New project closes: its button, or the new project's row.
  const nameReturn = useRef<HTMLElement | null>(null);
  const created = useRef(false);

  // Below 40rem the rail and the project take turns (agent-projects-window.css); focus follows the one shown.
  useLayoutEffect(() => {
    const hidden = (node: HTMLElement | null) => node !== null && window.getComputedStyle(node).display === 'none';
    const focused = document.activeElement;
    if (pane === 'detail' && rail.current?.contains(focused) && hidden(rail.current)) back.current?.focus();
    if (pane === 'rail' && detail.current?.contains(focused) && hidden(detail.current)) viewedRow.current?.focus();
  }, [pane]);
  // Back from a chat, focus returns to its row.
  useLayoutEffect(() => {
    if (reading || readFrom.current === null) return;
    const row = [...detail.current?.querySelectorAll<HTMLElement>('[data-chat]') ?? []].find(node => node.dataset.chat === readFrom.current);
    readFrom.current = null;
    row?.focus({ preventScroll: true });
  }, [reading]);
  useLayoutEffect(() => {
    if (!created.current) return;
    created.current = false;
    // Narrow, the new project is shown alone, and its way back holds the focus.
    nameReturn.current = rail.current && window.getComputedStyle(rail.current).display === 'none' ? back.current : viewedRow.current;
  }, [viewed]);

  // Narrow and opened on a project, the rail is not shown: focus starts on the way back to it.
  const firstFocus = () => (rail.current && window.getComputedStyle(rail.current).display === 'none' ? back.current : viewedRow.current);

  const view = (id: string) => {
    if (id !== viewed) {
      setChosen(id);
      setRenamingProject(false);
    }
    setReading(null);
    setPane('detail');
  };

  const openChat = (thread: AgentThreadSummary) => {
    if (apart) {
      setReading(thread);
      return;
    }
    if (busy) return;
    void session.openChatIn(viewed, thread.id);
    requestClose();
  };
  const newChat = () => {
    if (busy) return;
    if (live) session.newChat();
    else session.chooseProject(viewed);
    requestClose();
  };
  const renameChat = async (thread: AgentThreadSummary, title: string) => {
    const startedAt = actionStart();
    try {
      await session.renameChat(viewed, thread.id, title);
    } catch {
      toastError('The chat could not be renamed.', { startedAt });
      return;
    }
    if (!live && read.value) read.replace(read.value.map(entry => (entry.id === thread.id ? { ...entry, title } : entry)));
    toastForAccount(startedAt, 'Chat renamed', { type: 'success' });
  };
  const renameProject = async (name: string) => {
    const startedAt = actionStart();
    try {
      await session.renameProject(viewed, name);
      toastForAccount(startedAt, 'Project renamed', { type: 'success' });
    } catch {
      toastError('The project could not be renamed. Try another name.', { startedAt });
    }
  };

  const reveal = (id: string) => {
    const startedAt = actionStart();
    session.revealProject(id).catch(() => toastError(`The folder could not be shown in ${fileManagerName()}.`, { startedAt }));
  };
  const named = projects.filter(candidate => candidate.editable);
  const fixed = projects.filter(candidate => !candidate.editable);
  const row = (candidate: AgentProject) => {
    const on = candidate.id === viewed;
    const Icon = candidate.editable ? Folder : FolderDashed;
    return (
      <li key={candidate.id}>
        <button
          ref={on ? viewedRow : undefined}
          type="button"
          className="agp-rail-row"
          aria-current={on ? 'true' : undefined}
          {...menu('Project actions', (trigger, afterClose) => <ProjectMenuItems
            project={candidate}
            onOpen={() => afterClose(() => { trigger.focus({ preventScroll: true }); trigger.click(); })}
            onReveal={candidate.editable ? () => reveal(candidate.id) : undefined}
            onRename={() => afterClose(() => { view(candidate.id); setRenamingProject(true); })}
          />)}
          onClick={() => view(candidate.id)}
        >
          <Icon size={16} weight={on ? 'fill' : 'regular'} aria-hidden="true" />
          <span className="agp-rail-name">{candidate.name}</span>
          {!apart && candidate.id === session.projectId && (
            <>
              <span className="visually-hidden">, open in the chat panel</span>
              <span className="agp-meta" aria-hidden="true">Current</span>
            </>
          )}
        </button>
      </li>
    );
  };

  const directory = documents.value?.directory;
  const copyPath = useCopyNotice(directory);
  const chatCount = chats.status === 'ready' ? chats.value?.length : undefined;
  const documentCount = documents.status === 'ready' ? documents.value?.documents.length : undefined;
  const chatList = (
    <ChatList
      chats={chats}
      onRetry={read.retry}
      openId={live && !apart ? session.chat.id : null}
      busy={busy}
      startHint={apart ? 'Open a paper and choose this project in the agent chat to start one.' : 'Start one with New chat.'}
      locale={locale}
      onOpen={openChat}
      onRename={renameChat}
    />
  );

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }} onOpenChangeComplete={(next) => {
      if (next) return;
      onClosed();
      if (leavingTo) onLeaveTo?.(leavingTo.path, leavingTo.state);
    }}>
      <DialogContent className="agp" overlayClassName="ag-dialog-scrim" initialFocus={firstFocus} finalFocus={leavingTo ? false : finalFocus}>
        <header className="agp-head">
          <DialogTitle>Projects</DialogTitle>
          <DialogDescription className="agp-intro">
            Each project keeps its chats, your notes and your documents. Your agent reads the notes and documents in every chat of the project.
          </DialogDescription>
        </header>

        <div className="agp-body" data-pane={pane}>
          <div className="agp-rail" ref={rail}>
            <ul className="agp-rail-list" aria-label="Your projects">
              {named.map(row)}
              {fixed.length > 0 && named.length > 0 && <li className="agp-rail-rule" aria-hidden="true" />}
              {fixed.map(row)}
            </ul>
            <div className="agp-rail-foot">
              <Button
                ref={newProject}
                variant="outline"
                size="sm"
                onClick={() => {
                  nameReturn.current = newProject.current;
                  setNaming(true);
                }}
              >
                <Plus size={16} aria-hidden="true" />
                New project
              </Button>
            </div>
          </div>

          <section className="agp-detail" ref={detail} aria-label={project.name}>
            {reading && onLeaveTo ? (
              <ChatReading
                key={reading.id}
                projectId={viewed}
                thread={reading}
                session={session}
                when={new Date(reading.updatedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}
                onBack={() => {
                  readFrom.current = reading.id;
                  setReading(null);
                }}
                onLeaveTo={(path, state) => {
                  setLeavingTo({ path, state });
                  requestClose();
                }}
              />
            ) : (
              <>
                <div className="agp-detail-head">
                  <Button ref={back} variant="ghost" size="sm" className="agp-back" onClick={() => setPane('rail')}>
                    <ArrowLeft size={16} aria-hidden="true" />
                    All projects
                  </Button>
                  <div className="agp-name">
                    <h3 className="agp-name-heading">
                      {project.editable
                        ? (
                            <AgentTitleField
                              key={viewed}
                              value={project.name}
                              label="Rename project"
                              maxLength={NAME_MAX}
                              editing={renamingProject}
                              onEditingChange={next => setRenamingProject(next)}
                              onSave={renameProject}
                            />
                          )
                        : project.name}
                    </h3>
                    {project.editable && !renamingProject && (
                      <Button variant="ghost" size="icon-sm" aria-label="Rename project" title="Rename project" onClick={() => setRenamingProject(true)}>
                        <PencilSimple size={16} aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                  {project.editable && (
                    <p className="agp-path" title={directory}>
                      {directory ? homeShort(directory) : '\u00a0'}
                    </p>
                  )}
                  {(!apart || project.editable) && (
                  <div className="agp-actions">
                    {!apart && (
                      <Button size="sm" className="agp-primary" disabled={busy !== undefined} focusableWhenDisabled title={busy} onClick={newChat}>
                        <Plus size={16} aria-hidden="true" />
                        New chat
                      </Button>
                    )}
                    {project.editable && (
                      <div className="agp-utils">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => reveal(viewed)}
                        >
                          <FolderOpen size={16} aria-hidden="true" />
                          {showInFileManagerLabel()}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Copy path"
                          title="Copy path"
                          disabled={!directory}
                          focusableWhenDisabled
                          onClick={() => {
                            if (!directory) return;
                            void copyPath(() => copyText(directory), 'The path could not be copied. Select it and copy it by hand.', 'Path copied');
                          }}
                        >
                          <Copy size={16} aria-hidden="true" />
                        </Button>
                      </div>
                    )}
                  </div>
                  )}
                </div>

                {project.editable
                  ? (
                      <Tabs value={tab} onValueChange={next => setTab(next as Tab)} className="agp-tabs">
                        <TabsList className="agp-tablist" aria-label="Project contents">
                          <TabsTrigger value="chats">
                            Chats
                            {chatCount !== undefined && <span className="agp-count">{chatCount}</span>}
                          </TabsTrigger>
                          <TabsTrigger value="notes">Notes</TabsTrigger>
                          <TabsTrigger value="documents">
                            Documents
                            {documentCount !== undefined && <span className="agp-count">{documentCount}</span>}
                          </TabsTrigger>
                        </TabsList>
                        <TabsContent value="chats" className="agp-pane">{chatList}</TabsContent>
                        <TabsContent value="notes" className="agp-pane agp-pane-notes">
                          <ProjectNotes key={viewed} projectId={viewed} session={session} />
                        </TabsContent>
                        <TabsContent value="documents" className="agp-pane">
                          <ProjectDocuments
                            key={viewed}
                            projectId={viewed}
                            session={session}
                            listing={documents}
                            onReveal={() => reveal(viewed)}
                          />
                        </TabsContent>
                      </Tabs>
                    )
                  : <div className="agp-pane agp-pane-solo">{chatList}</div>}
              </>
            )}
          </section>
        </div>

        {/* Focus moves to the way back, which does not name the chat. */}
        <p className="visually-hidden" role="status">{reading && `Chat opened: ${reading.title}.`}</p>

        {naming && (
          <NewProjectDialog
            onCreate={async (name) => {
              const startedAt = actionStart();
              const made = await session.createProject(name);
              created.current = true;
              setChosen(made.id);
              setReading(null);
              setTab('chats');
              setPane('detail');
              toastForAccount(startedAt, `Created ${made.name}`, { type: 'success' });
            }}
            finalFocus={nameReturn}
            onClosed={() => setNaming(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ChatList({ chats, onRetry, openId, busy, startHint, locale, onOpen, onRename }: {
  chats: { status: 'loading' | 'failed' | 'ready'; value?: AgentThreadSummary[]; slow: boolean };
  onRetry: () => void;
  /** The panel's open chat, when this list is the panel's project. */
  openId: string | null;
  /** Why no chat can be opened now, when none can. */
  busy: string | undefined;
  /** How a first chat is started from where the window is. */
  startHint: string;
  locale: string;
  onOpen: (thread: AgentThreadSummary) => void;
  onRename: (thread: AgentThreadSummary, title: string) => Promise<void>;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const menu = useDesktopMenu();
  const pencils = useRef(new Map<string, HTMLButtonElement>());
  const refocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (renaming !== null || refocus.current === null) return;
    pencils.current.get(refocus.current)?.focus({ preventScroll: true });
    refocus.current = null;
  }, [renaming]);
  const when = (iso: string) => new Date(iso).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

  if (chats.status === 'loading') return chats.slow ? <p className="agp-loading" role="status">Loading</p> : null;
  if (chats.status === 'failed') {
    return (
      <div className="agp-failed">
        <p role="alert">The chats could not be read.</p>
        <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
      </div>
    );
  }
  const list = chats.value ?? [];
  if (list.length === 0) {
    return (
      <EmptyState className="agp-empty" icon art={<ChatsCircle aria-hidden="true" />} title="No chats in this project yet." as="h4">
        {startHint}
      </EmptyState>
    );
  }
  return (
    <ul className="agp-rows" aria-label="Chats">
      {list.map(thread => (
        <li key={thread.id} className="agp-row agp-chat" {...renaming !== thread.id && menu('Chat actions', (trigger, afterClose) => <>
          <ContextMenuItem aria-keyshortcuts="Meta+O" disabled={Boolean(busy)} title={busy} onClick={() => afterClose(() => trigger.querySelector<HTMLButtonElement>('[data-chat]')?.click())}>
            <ChatsCircle size={15} />Open chat
          </ContextMenuItem>
          {thread.title && <ContextMenuCopy value={thread.title}>Copy chat title</ContextMenuCopy>}
          <ContextMenuItem aria-keyshortcuts="Meta+E" onClick={() => afterClose(() => setRenaming(thread.id))}><PencilSimple size={15} />Rename chat</ContextMenuItem>
        </>)}>
          {renaming === thread.id
            ? (
                <div className="agp-chat-main">
                  <AgentLogo agent={thread.agent} size={14} />
                  <AgentTitleField
                    value={thread.title}
                    label="Rename chat"
                    maxLength={CHAT_TITLE_MAX}
                    editing
                    onEditingChange={(next, keyboard) => {
                      if (next) return;
                      if (keyboard) refocus.current = thread.id;
                      setRenaming(null);
                    }}
                    onSave={title => onRename(thread, title)}
                  />
                </div>
              )
            : (
                <button
                  type="button"
                  className="agp-chat-main"
                  data-chat={thread.id}
                  aria-disabled={busy ? true : undefined}
                  title={busy}
                  onClick={() => onOpen(thread)}
                >
                  <AgentLogo agent={thread.agent} size={14} />
                  <span className="agp-chat-title">{thread.title}</span>
                  <span className="visually-hidden">, </span>
                  <span className="agp-meta">{thread.id === openId ? 'Open' : when(thread.updatedAt)}</span>
                </button>
              )}
          <Button
            ref={(node: HTMLButtonElement | null) => {
              if (node) pencils.current.set(thread.id, node);
              else pencils.current.delete(thread.id);
            }}
            variant="ghost"
            size="icon-sm"
            className="agp-row-tool"
            aria-label={`Rename ${thread.title}`}
            title="Rename chat"
            onClick={() => setRenaming(thread.id)}
          >
            <PencilSimple size={16} aria-hidden="true" />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * One chat, read in the window where no panel is on screen to open it in
 * (Settings): the saved conversation, or the panel's own while it is the open
 * chat, which has what was said since the last save. A link in it leaves for
 * its page.
 */
function ChatReading({ projectId, thread, session, when, onBack, onLeaveTo }: {
  projectId: string;
  thread: AgentThreadSummary;
  session: AgentSessionValue;
  /** When the chat was last saved, as the window writes dates. */
  when: string;
  onBack: () => void;
  onLeaveTo: (path: string, state?: Record<string, unknown>) => void;
}) {
  const { readChat } = session;
  const isOpen = projectId === session.projectId && thread.id === session.chat.id;
  const read = useCallback((threadId: string) => readChat(projectId, threadId), [readChat, projectId]);
  // Read again when an answer running off the panel's screen ends: until then this chat may be the one the session holds.
  const stored = useProjectRead(isOpen ? null : thread.id, read, session.runningElsewhere);
  const messages = isOpen ? session.chat.messages : stored.value?.messages;
  const links = useMemo(() => ({
    accents: paperAccents(messages ?? []),
    opening: null,
    removed: removedWrites(messages ?? []),
    onOpen: (link: { path: string }) => onLeaveTo(link.path),
  }), [messages, onLeaveTo]);
  const back = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  return (
    <>
      <div className="agp-detail-head agp-reading-head">
        <Button ref={back} variant="ghost" size="sm" className="agp-reading-back" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden="true" />
          Chats
        </Button>
        <h3 className="agp-reading-title">
          <AgentLogo agent={thread.agent} size={16} />
          <span>{thread.title}</span>
        </h3>
        <p className="agp-meta">{when}</p>
      </div>
      <div className="agp-reading">
        {!isOpen && stored.status === 'loading' && stored.slow && <p className="agp-loading" role="status">Loading</p>}
        {!isOpen && stored.status === 'failed' && (
          <div className="agp-failed">
            <p role="alert">The chat could not be read.</p>
            <Button variant="outline" size="sm" onClick={stored.retry}>Retry</Button>
          </div>
        )}
        {!isOpen && stored.status === 'ready' && !stored.value && <p className="agp-reading-none" role="alert">That chat is no longer on {thisComputer()}.</p>}
        {messages && messages.length === 0 && <p className="agp-reading-none">This chat has nothing saved to show.</p>}
        {messages && messages.length > 0 && (
          <AgentTranscript messages={messages} links={links} onOpenWrite={write => onLeaveTo(write.path, openedWriteState(write))} />
        )}
      </div>
    </>
  );
}

/**
 * The notes the agent reads at the start of each chat in the project, saved
 * as they are written: 700ms after the last key, and at once when the tab,
 * the project or the window changes, which unmounts this.
 */
function ProjectNotes({ projectId, session }: { projectId: string; session: AgentSessionValue }) {
  const { readProjectNotes, saveProjectNotes } = session;
  const [text, setText] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const pending = useRef<string | null>(null);
  const timer = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const mounted = useRef(true);
  const fieldId = useId();
  const hintId = useId();

  useEffect(() => {
    let current = true;
    readProjectNotes(projectId).then(
      (notes) => { if (current) setText(notes); },
      () => { if (current) setReadFailed(true); },
    );
    return () => { current = false; };
  }, [readProjectNotes, projectId, attempt]);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const notes = pending.current;
    if (notes === null) return;
    pending.current = null;
    const startedAt = actionStart();
    if (mounted.current) setSaving('saving');
    chain.current = chain.current.then(() => saveProjectNotes(projectId, notes)).then(
      () => { if (mounted.current && pending.current === null) setSaving('saved'); },
      () => {
        pending.current ??= notes;
        if (mounted.current) setSaving('failed');
        // Saved on the way out (another tab, project or the window closing): nothing is left here to say it.
        else toastError('Your notes could not be saved', { startedAt, description: 'Open the project’s notes and try again.' });
      },
    );
  }, [saveProjectNotes, projectId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      flush();
    };
  }, [flush]);

  if (readFailed) {
    return (
      <div className="agp-failed">
        <p role="alert">The notes could not be read.</p>
        <Button variant="outline" size="sm" onClick={() => { setReadFailed(false); setAttempt(count => count + 1); }}>Retry</Button>
      </div>
    );
  }
  return (
    <div className="agp-notes">
      <Label htmlFor={fieldId}>Notes</Label>
      <p id={hintId} className="agp-hint">
        Your agent reads these notes at the start of every chat in this project. They stay on {thisComputer()} until a chat sends them to your agent.
      </p>
      <Textarea
        id={fieldId}
        className="agp-notes-field"
        value={text ?? ''}
        maxLength={NOTES_MAX}
        readOnly={text === null}
        aria-describedby={hintId}
        placeholder={text === null ? '' : 'What this project is about, what you have read, how you want answers.'}
        onChange={(event) => {
          setText(event.target.value);
          pending.current = event.target.value;
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(flush, NOTES_SAVE_MS);
        }}
        onBlur={flush}
      />
      <div className="agp-notes-status">
        <p role="status" className={saving === 'failed' ? 'agp-notes-failed' : 'agp-meta'}>
          {text === null ? 'Loading' : saving === 'saving' ? 'Saving…' : saving === 'saved' ? 'Saved' : saving === 'failed' ? 'Not saved.' : ''}
        </p>
        {saving === 'failed' && (
          <>
            <p className="visually-hidden" role="alert">Your notes were not saved.</p>
            <Button variant="outline" size="sm" onClick={flush}>Retry</Button>
          </>
        )}
      </div>
    </div>
  );
}

function ProjectDocuments({ projectId, session, listing, onReveal }: {
  projectId: string;
  session: AgentSessionValue;
  onReveal: () => void;
  listing: { status: 'loading' | 'failed' | 'ready'; value?: AgentProjectDocuments; slow: boolean; retry: () => void; replace: (value: AgentProjectDocuments) => void };
}) {
  const [adding, setAdding] = useState<'files' | 'folder' | null>(null);
  const menu = useDesktopMenu();
  const [removing, setRemoving] = useState<string | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const list = useRef<HTMLUListElement | null>(null);
  const addFiles = useRef<HTMLButtonElement | null>(null);
  // After a removal, focus goes to the row that took its place.
  const focusAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (focusAt.current === null) return;
    const tools = list.current?.querySelectorAll<HTMLButtonElement>('.agp-row-tool');
    const at = focusAt.current;
    focusAt.current = null;
    const next = tools?.[Math.min(at, tools.length - 1)];
    (next ?? addFiles.current)?.focus({ preventScroll: true });
  });

  const add = (folder: boolean) => {
    const startedAt = actionStart();
    setAdding(folder ? 'folder' : 'files');
    session.addProjectDocuments(projectId, folder).then((answer) => {
      if (answer.cancelled) return;
      listing.replace(answer);
      setFresh(new Set(answer.added));
      toastForAccount(startedAt, addedSentence(answer.added, folder, answer.skipped), { type: 'success' });
    }, (error: unknown) => {
      toastError(error === 'agent/too-large'
        ? 'That is too much to add at once. Add at most 1,000 files and 500 MB at a time.'
        : 'The files could not be added.', { startedAt });
    }).finally(() => setAdding(null)).catch(() => undefined);
  };
  const remove = (document: AgentDocument, index: number) => {
    const startedAt = actionStart();
    setRemoving(document.name);
    session.removeProjectDocument(projectId, document.name).then((answer) => {
      focusAt.current = index;
      listing.replace(answer);
      toastForAccount(startedAt, `Moved ${document.name} to the ${trashName()}`, { type: 'success' });
    }, () => toastError(`That document could not be moved to the ${trashName()}.`, { startedAt })).finally(() => setRemoving(null)).catch(() => undefined);
  };

  const documents = listing.value?.documents ?? [];
  return (
    <div className="agp-documents">
      <div className="agp-documents-actions">
        <Button ref={addFiles} variant="outline" size="sm" disabled={adding !== null} focusableWhenDisabled onClick={() => add(false)}>
          <FilePlus size={16} aria-hidden="true" />
          {adding === 'files' ? 'Adding…' : 'Add files…'}
        </Button>
        <Button variant="outline" size="sm" disabled={adding !== null} focusableWhenDisabled onClick={() => add(true)}>
          <FolderPlus size={16} aria-hidden="true" />
          {adding === 'folder' ? 'Adding…' : 'Add folder…'}
        </Button>
      </div>
      {listing.status === 'loading' && listing.slow && <p className="agp-loading" role="status">Loading</p>}
      {listing.status === 'failed' && (
        <div className="agp-failed">
          <p role="alert">The documents could not be read.</p>
          <Button variant="outline" size="sm" onClick={listing.retry}>Retry</Button>
        </div>
      )}
      {listing.status === 'ready' && documents.length === 0 && (
        <EmptyState className="agp-empty" icon art={<FileText aria-hidden="true" />} title="No documents yet." as="h4">
          Add files or a folder, and your agent can read them in every chat of this project.
        </EmptyState>
      )}
      {documents.length > 0 && (
        <ul className="agp-rows" aria-label="Documents" ref={list}>
          {documents.map((document, index) => {
            const Icon = document.kind === 'folder' ? Folder : /\.pdf$/i.test(document.name) ? FilePdf : /\.(md|txt|tex|rtf|docx?)$/i.test(document.name) ? FileText : File;
            return (
              <li key={document.name} className="agp-row agp-doc" data-new={fresh.has(document.name) ? '' : undefined}
                {...menu('Document actions', (trigger, afterClose) => <>
                  <ContextMenuCopy value={document.name}>{document.kind === 'folder' ? 'Copy folder name' : 'Copy file name'}</ContextMenuCopy>
                  <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={onReveal}><FolderOpen size={15} />{showProjectInFileManagerLabel()}</ContextMenuItem>
                  <ContextMenuItem aria-keyshortcuts="Meta+Backspace" disabled={removing === document.name}
                    onClick={() => afterClose(() => trigger.querySelector<HTMLButtonElement>('.agp-row-tool')?.click())}>
                    <Trash size={15} />Move to the {trashName()}
                  </ContextMenuItem>
                </>)}>
                <Icon size={16} className="agp-doc-icon" aria-hidden="true" />
                <span className="agp-doc-name" title={document.name}>{document.name}</span>
                <span className="visually-hidden">, </span>
                <span className="agp-meta">{documentMeta(document)}</span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="agp-row-tool"
                  aria-label={`Move ${document.name} to the ${trashName()}`}
                  title={`Move to the ${trashName()}`}
                  disabled={removing === document.name}
                  focusableWhenDisabled
                  onClick={() => remove(document, index)}
                >
                  <Trash size={16} aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {listing.status === 'ready' && (
        <p className="agp-footnote">PaperTok copies what you add into the project’s folder. Your originals stay where they are.</p>
      )}
    </div>
  );
}
