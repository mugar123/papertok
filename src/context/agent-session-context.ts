import { createContext } from 'react';
import type { AgentDocumentsAdded, AgentId, AgentProject, AgentProjectDocuments, AgentStatus, AgentThreadSummary } from '../models/agent-bridge.ts';
import type { ReadingLevel } from '../utils/user-settings.ts';
import type { AgentPassage } from '../models/reader-passage.ts';
import type { AgentMessage } from '../models/agent-thread.ts';
import type { ReaderOriginal } from '../services/reader-version-publish.ts';
import type { FullText } from '../utils/full-text.ts';
import type { PaperMarkdown } from '../utils/agent-paper-markdown.ts';
import type { AgentSettings } from '../utils/agent-settings.ts';
import type { AgentReader, AnnotationUndo, ReaderChange, ReaderChangeHandlers, ReaderChangeReport, ReaderOffer } from '../services/agent-session.ts';
import type { ReaderAnnotationsAvailability } from '../models/latex-editor.ts';

/** The names the app shows for each agent. */
export const AGENT_NAMES: Record<AgentId, string> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };

/** The paper open beside the panel when a prompt is sent. */
export interface AgentTurnPaper {
  /** What the bridge files the text under: the paper's public key, or its id when it has none. */
  key: string;
  /** The key of the paper's page in PaperTok, when it has one. */
  publicKey: string | null;
  title: string;
  arxivId?: string;
  /**
   * `edited-local`: the reader shows the edited document, and `file` contains that version’s text.
   * `edited-pdf`: the reader shows the edited version as its PDF, which has no Reader text, and
   * `file` contains the published original’s text.
   */
  displayedContent?: 'edited-local' | 'edited-pdf';
  summaryLevel?: ReadingLevel;
  readerAnnotations?: ReaderAnnotationsAvailability;
  /** Structured Reader full text currently displayed (absent for PDF-only papers). */
  doc?: FullText | null;
  /** Original published Reader full text, used as a complete base if My version has `pdf-only` gaps. */
  originalDoc?: FullText | null;
  /** The saved version a new edit of Original would replace. */
  latestBuildId?: string;
  /** Bind source tools to the edition selected when the message was sent. */
  sourceId?: string;
  file: PaperMarkdown;
}

export interface AgentChat {
  id: string;
  /** Empty until the reader or the first prompt names the chat. */
  title: string;
  messages: AgentMessage[];
}

export interface AgentSessionValue {
  /** The agents found on this Mac; `checking` until the bridge has answered once. */
  agents: { status: 'checking' | 'ready' | 'failed'; list: AgentStatus[] };
  settings: AgentSettings;
  /** The agent the next prompt goes to, or null when none is turned on. */
  agent: AgentId | null;
  projects: AgentProject[];
  projectId: string;
  /** The chats of the current project, newest first. */
  threads: AgentThreadSummary[];
  chat: AgentChat;
  /** A turn is under way, one at a time for the account. It keeps running while the paper is closed. */
  running: boolean;
  /** The paper whose source this turn can edit, or null after Stop or during a read-only turn. */
  editingPaperKey: string | null;
  /** A turn on My version builds its own project. Only Original needs a post-turn source check. */
  editingSourceId?: string;
  /** The chat being answered while another is on screen, by its id: the reader opened the panel beside another paper mid-answer. Null otherwise. */
  runningElsewhere: string | null;
  /**
   * What to say once, politely, when a turn ends or a version is asked; `n` changes with each one.
   * `inReader`: what concerns the Reader on that paper, which says it while it is on screen with its
   * agent panel closed; the panel, open, says everything.
   */
  announcement: { text: string; n: number; inReader?: string };
  /**
   * A translation, explanation or rewrite the last answer offered for the Reader, waiting for the
   * reader's choice beside the paper it was written for; null when there is none.
   */
  readerOffer: ReaderOffer | null;
  /**
   * Adds the offered version to the Reader as part of My version (`reader`), or leaves everything as
   * it is (`chat`). `withPointer` is false for a key press, which the Reader answers at once.
   */
  answerReaderOffer(replyId: string, choice: 'reader' | 'chat', withPointer?: boolean, original?: ReaderOriginal): void;
  /** Asks the offered version being added to stop, while it is still built; it does nothing otherwise. */
  cancelReaderOffer(replyId: string): void;
  /**
   * After a version that did not compile, or that the paper's source moved past, asks the agent
   * beside `paper` for one that can work; the offer goes, as with any new prompt.
   */
  askAgentAboutOffer(replyId: string, paper: AgentTurnPaper | null): void;
  /**
   * Changes to My version the chat confirms beside the paper the panel is open beside, oldest
   * first: an accepted offer under its answer, any other change after the conversation.
   */
  readerChanges: readonly ReaderChange[];
  /** Native selection can change before the new document appears. */
  reportReaderSelection(paperKey: string, buildId: string | null): void;
  /** The Reader's document now shows a change to My version; a change reported again is refreshed. */
  reportReaderChange(report: ReaderChangeReport): void;
  /** The Reader could not show the build `buildId` of `paperKey`: an offer waiting for that build stops waiting. */
  reportReaderShowFailure(report: { paperKey: string; buildId: string; error: string }): void;
  /** What a change's owner says of it since: whether it can still be undone, or that it was undone. */
  updateReaderChange(changeId: string, said: { canUndo: boolean; reason?: string; undone?: boolean }): void;
  /** The Reader showing a paper answers the chat's Go to change and Undo for it until the returned function lets go. */
  attachReaderChanges(handlers: ReaderChangeHandlers): () => void;
  /**
   * The panel's card or a Reader's notice on screen shows the offer from `replyId`: the first time,
   * the session says where it can be answered and asks the reader to look.
   */
  readerOfferShown(replyId: string, where: 'card' | 'notice'): void;
  /** Shows a confirmed change in the Reader; why not is said on the change. */
  goToReaderChange(changeId: string, withPointer: boolean): void;
  /** Takes a confirmed change back through the Reader open on its paper. */
  undoReaderChange(changeId: string, withPointer: boolean): void;
  /**
   * Sends a prompt. With `retry`, asks the last prompt again in place of the reply that failed, or
   * after it when that reply saved source edits or prepared part of a version, to continue them.
   */
  send(prompt: string, paper: AgentTurnPaper | null, options?: { retry?: boolean; passage?: AgentPassage }): void;
  stop(): void;
  /** Does nothing while the chat on screen is being answered. */
  newChat(): void;
  /**
   * The panel was opened beside this paper (`agentPaperKey`): the chat on screen stays when it is
   * this paper's, and otherwise the reader gets an empty one in the same project. A chat still
   * being answered goes on as `runningElsewhere`. `returningTo`: the chat whose link the reader
   * left this paper by, when they are back from that page; it stays if it is the one on screen.
   */
  showBeside(paperKey: string, returningTo?: string): void;
  /** Opens a chat of the current project, the one in `runningElsewhere` included. Does nothing while the chat on screen is being answered. */
  openChat(threadId: string): Promise<void>;
  /** Opens a chat of any project, moving the panel to that project first, which no turn may be running for. */
  openChatIn(projectId: string, threadId: string): Promise<void>;
  /** A project's stored chats, newest first, without moving the panel. */
  readThreads(projectId: string): Promise<AgentThreadSummary[]>;
  /** A stored chat as it was last saved, without moving the panel. Null when it is no longer on this Mac. */
  readChat(projectId: string, threadId: string): Promise<AgentChat | null>;
  /** Gives a chat the reader's title. Rejects when it could not be saved, and the chat keeps its old title. */
  renameChat(projectId: string, threadId: string, title: string): Promise<void>;
  chooseProject(projectId: string): void;
  /** Makes a project and answers it, without moving the panel to it. */
  createProject(name: string): Promise<AgentProject>;
  renameProject(projectId: string, name: string): Promise<void>;
  /** Deletes a project's chats, notes and document copies on this Mac; the reader's original files stay where they are. Rejects with `AgentProjectBusyError` while one of its chats is being answered. */
  deleteProject(projectId: string): Promise<void>;
  readProjectNotes(projectId: string): Promise<string>;
  saveProjectNotes(projectId: string, notes: string): Promise<void>;
  /** Shows the project's folder in Finder. */
  revealProject(projectId: string): Promise<void>;
  listProjectDocuments(projectId: string): Promise<AgentProjectDocuments>;
  /** Opens the system picker for files, or for one folder, and copies what the reader picks into the project. */
  addProjectDocuments(projectId: string, folder: boolean): Promise<AgentDocumentsAdded>;
  /** Moves one document of the project to the Trash. */
  removeProjectDocument(projectId: string, name: string): Promise<AgentProjectDocuments>;
  chooseAgent(agent: AgentId): void;
  /** Sends the next prompts to `agent`, naming `model` (null: the agent's own default); the pick is kept for that agent. */
  chooseModel(agent: AgentId, model: string | null): void;
  /** Asks the bridge to look for the agents again. */
  checkAgents(): void;
  /** Records that the reader undid what a tool call wrote, with what was deleted (`removed`) when it can be made again. */
  markUndone(messageId: string, toolId: string, removed?: Record<string, unknown>): void;
  /** Records that what the reader had undone is back. */
  markRestored(messageId: string, toolId: string): void;
  /** Records that highlights left the paper, for every call in the chat that made or annotated one, in one save. */
  markHighlightsUndone(ids: string[]): void;
  /** Deletes one of the account's private lists, for the Undo of a list the agent made, and answers what it was. */
  removeList(listId: string): Promise<Record<string, unknown>>;
  /** Puts a list `removeList` deleted back, under the id it had. */
  restoreList(listId: string, removed: Record<string, unknown>): Promise<void>;
  setPanelWidth(width: number): void;
  /** The viewer showing a paper answers the reader's tools for it until the returned function lets go. */
  attachReader(reader: AgentReader): () => void;
  /** Removes those of the agent's highlights that are still its own from the open paper: the ids that went, and why any did not. */
  undoAnnotations(ids: string[]): Promise<AnnotationUndo>;
  /** Makes highlights the reader had undone again; null once they are back, else what to tell the reader. */
  redoAnnotations(ids: string[]): Promise<string | null>;
  /** Scrolls the open paper to a highlight; null when it did, else what to tell the reader. */
  revealAnnotation(id: string): string | null;
}

// Apart from the provider so Fast Refresh never re-creates it (see contexts.ts).
// Null outside the Mac app and while no account is signed in.
export const AgentSessionContext = createContext<AgentSessionValue | null>(null);
