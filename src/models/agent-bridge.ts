/**
 * The contract between the Mac app's webview and its Rust side for "your own
 * agent": the reader's locally installed AI agent (Claude Code, Codex,
 * Antigravity) answering in a panel beside the paper. Rust launches the
 * agent's own binary, with the reader's own sign-in, and streams what it says
 * back; the webview never sees a credential of the agent's provider.
 *
 * The Rust structs in `src-tauri/src/agent/` serialise to exactly these
 * shapes (serde, `camelCase` fields, `snake_case` tags). Change both sides
 * together.
 */

import type { EditorReaderAnnotationPlacement, EditorReaderSource } from './latex-editor.ts';

/** A transient choice of source range. Only a confirmed Reader note supplies the remaining fields. */
export type AgentNoteLocation = Omit<EditorReaderAnnotationPlacement, 'id' | 'expectedAnnotationsRevision'>;

/** The native prompt limit (src-tauri/src/agent/validate.rs, PROMPT_CHARS). */
export const AGENT_PROMPT_MAX_CHARS = 32_000;

export type AgentId = 'claude' | 'codex' | 'antigravity';

/** Whether an agent can be asked. `checking` is only ever a webview state. */
export type AgentState = 'checking' | 'ready' | 'signed_out' | 'not_installed' | 'error';

/**
 * One window of the plan's allowance, as the agent itself reports it.
 * `usedPercent` is 0 to 100. `resetsAt` is an ISO instant, absent when the
 * agent did not say.
 */
export interface AgentUsageWindow {
  /** A stable name for the window: `session`, `weekly`, or the agent's own id for it. */
  kind: string;
  /** The window's length in minutes, when the agent says. */
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
}

export interface AgentStatus {
  id: AgentId;
  state: AgentState;
  /** The binary's own version string. */
  version?: string;
  /** The plan the agent says it is signed in with (`max`, `pro`, `team`…). Never an email or account id. */
  plan?: string;
  /** The binary that was found, or the override that was tried. */
  binaryPath?: string;
  /** True when `binaryPath` came from the reader's own setting. */
  binaryOverridden?: boolean;
  /**
   * The plan's usage windows. `null` means this agent does not report usage,
   * which is not zero usage. Absent while unknown (signed out, not installed).
   */
  usage?: AgentUsageWindow[] | null;
  /** For `signed_out`: the agent's own command that signs in, to show and copy. */
  signInCommand?: string;
  /** For `error`: a short stable code. */
  errorCode?: string;
  /** The models the reader can pick, in the agent's own order. Absent while unknown. */
  models?: AgentModel[];
}

/** A model an agent offers; `id` is what a turn passes as `model`. */
export interface AgentModel {
  id: string;
  name: string;
  /** The one the agent answers with when the turn names none. */
  isDefault?: boolean;
}

export interface AgentsSnapshot {
  agents: AgentStatus[];
}

/** Paths the reader set by hand, by agent. An absent agent is found automatically. */
export type AgentBinaryOverrides = Partial<Record<AgentId, string>>;

/** The paper open beside the panel, written into the project's folder for the agent to read. */
export interface AgentPaperContext {
  /** The paper's key as in `/paper/<key>`. */
  key: string;
  title: string;
  /** Source identifier supplied by the paper provider, when available. */
  arxivId?: string;
  /** True when `markdown` is the paper's full text; false when it is the abstract alone. */
  fullText: boolean;
  /** The text as Markdown, with its section headings. */
  markdown: string;
  /**
   * The LaTeX generated from the complete text of a paper shown as Original, which Rust stages when
   * the agent opens the paper and it has no source of its own, or one the Reader cannot show as text.
   */
  readerSource?: AgentReaderSource;
  /** The local LaTeX project shown by Editor for this saved Reader build. */
  sourceId?: string;
}

/** `expectedBase` is the saved version the new one would replace. */
export interface AgentReaderSource extends EditorReaderSource {
  expectedBase: { saved: string } | { original: string | null };
}

/** PaperTok's MCP server for this turn. Rust accepts only PaperTok's own API origin. */
export interface AgentMcpAccess {
  url: string;
  /** An agent token from `POST /mcp/token`. Absent: the public tools only. */
  token?: string;
}

export interface AgentTurnRequest {
  /** The account whose project folders are used. */
  uid: string;
  projectId: string;
  threadId: string;
  agent: AgentId;
  /** A model the agent offers, or absent for its default. */
  model?: string;
  prompt: string;
  /** Appended to the agent's own system prompt. */
  instructions: string;
  mcp: AgentMcpAccess;
  paper?: AgentPaperContext;
  /** The agent's own session id from this thread's last completed turn. */
  resumeSessionId?: string;
  binaryOverrides?: AgentBinaryOverrides;
  /** The agent may highlight and annotate the open paper; the paper must carry its full text. */
  annotations?: boolean;
  /** A passage question may request a location suggestion, with no permission to edit. */
  noteQuote?: string;
  /** Bounded tools to edit a private copy of this paper's LaTeX, which reaches the Reader only when the reader accepts it. */
  editor?: boolean;
}

/** The reader's tools (src-tauri/src/agent/annotations.rs, SERVER). */
export const AGENT_READER_SERVER = 'papertok_reader';
export type AgentAnnotationTool = 'highlight_passage' | 'add_note';
/**
 * Offers the staged source as a version of the open paper that the reader may add to the Reader.
 * The call changes nothing: the panel asks once the answer has ended (utils/reader-version.ts).
 */
export const AGENT_READER_OFFER_TOOL = 'offer_reader_version';
/** Rewrites the whole staged paper in parts; the second reports how many are done. */
export const AGENT_READER_TRANSFORM_TOOL = 'transform_paper';
export const AGENT_READER_TRANSFORM_STATUS_TOOL = 'transform_status';

/** What the agent asked of the reader's tools: a passage of the open paper, by its words. */
export interface AgentAnnotationRequest {
  requestId: string;
  tool: AgentAnnotationTool;
  quote: string;
  occurrence?: number;
  section?: string;
  color?: string;
  note?: string;
  /** Where the agent says the passage is printed, from the numbered lines an answer gave it. */
  pdfLines?: { first: number; last: number };
}

export type AgentAnnotationStatus =
  | 'highlighted'
  | 'quote_not_found'
  /** The words are in the paper file, in a part the viewer has no passage for: the title, an abstract it does not show, a footnote, the references. */
  | 'outside_text'
  | 'ambiguous'
  | 'too_short'
  | 'too_long'
  | 'already_highlighted'
  | 'limit_reached'
  | 'paper_full'
  | 'paper_closed'
  | 'not_full_text'
  | 'offline'
  | 'disabled'
  /** The reader's saved highlights have not been read yet, so a passage cannot be checked against them. */
  | 'not_ready'
  /** The reader stopped the answer. */
  | 'stopped'
  /** The reader's account did not keep the highlight, so it was taken off the page again. */
  | 'not_saved';

/** The webview's answer to one call, which the agent reads back. Rust keeps only these fields. */
export interface AgentAnnotationAnswer {
  status: AgentAnnotationStatus;
  /** The highlight's id, for `highlighted` and `already_highlighted`. */
  id?: string;
  /** The heading of the section the passage is in. */
  section?: string;
  /** The words highlighted, as the page shows them. */
  text?: string;
  /** What the agent should do next, for a refusal. */
  message?: string;
  matches?: number;
  candidates?: Array<{ occurrence: number; section?: string; text: string }>;
  /** Lines of the PDF near a highlight whose place on the page is not clear, each with its number. */
  pdfLines?: string[];
}

export type AgentFailureCode =
  | 'not_installed'
  | 'signed_out'
  | 'usage_limit'
  | 'mcp_unavailable'
  | 'stopped'
  | 'timed_out'
  /** The agent cannot answer with the model the turn named. */
  | 'model_unsupported'
  | 'agent_error';

/** What a turn sends over its channel, in order. Exactly one `completed` or `failed` ends it. */
export type AgentTurnEvent =
  | { type: 'started' }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_started'; id: string; server: string; tool: string; input?: unknown }
  | { type: 'tool_completed'; id: string; ok: boolean; /** The tool's structured answer, bounded by Rust. */ result?: unknown }
  | { type: 'usage'; usage: AgentUsageWindow[] }
  | ({ type: 'annotation_request' } & AgentAnnotationRequest)
  | ({ type: 'note_location' } & AgentNoteLocation)
  | { type: 'completed'; sessionId?: string }
  | { type: 'failed'; code: AgentFailureCode; /** For `usage_limit`. */ resetsAt?: string; /** Never shown raw: for logs. */ detail?: string };

export interface AgentProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** False for the fixed "No project", which cannot be renamed or deleted. */
  editable: boolean;
}

export interface AgentThreadSummary {
  id: string;
  title: string;
  agent: AgentId;
  updatedAt: string;
  /** The paper the thread was started beside, when there was one. */
  paperKey?: string;
  /**
   * Its last answer offered a version for the Reader that still waits for the reader's choice
   * (models/agent-thread.ts, `readerOutcome`). Written by the panel; absent when false.
   */
  pendingReaderOffer?: boolean;
}

/**
 * A thread as the webview keeps it. Rust stores it as JSON without reading
 * `messages`: their shape belongs to the panel.
 */
export interface AgentThread extends AgentThreadSummary {
  /** The agent's own session id, for `resumeSessionId`. */
  sessionId?: string;
  messages: unknown[];
}

/** One entry at the top of a project's `documents/` folder. Hidden entries are not listed. */
export type AgentDocument =
  | { name: string; kind: 'file'; /** Bytes on disk. */ bytes: number; modifiedAt: string }
  | {
      name: string;
      kind: 'folder';
      /**
       * The total size and number of the files in it. Both are absent for a
       * folder the listing ran out of entries to count: unknown, not zero.
       */
      bytes?: number;
      files?: number;
      modifiedAt: string;
    };

export interface AgentProjectDocuments {
  /** The project's folder on this Mac: the agent's working directory, which holds `documents/`. */
  directory: string;
  documents: AgentDocument[];
}

export interface AgentDocumentsAdded extends AgentProjectDocuments {
  /** The reader closed the picker without choosing anything: nothing changed. */
  cancelled: boolean;
  /** The names the picked items took in `documents/`, after any renaming to avoid a clash. */
  added: string[];
  /** What was left out, among the picked items and inside picked folders: hidden entries, links and names with control characters. */
  skipped: number;
}

/**
 * The desktop commands, by name, with their arguments and answers. Every
 * command refuses a caller that is not the app's own window.
 *
 * `agent_start_turn` also streams events to the caller and
 * answers with the turn's id as soon as the agent is launched.
 */
export interface AgentCommands {
  agent_snapshot: { args: { binaryOverrides?: AgentBinaryOverrides; refresh?: boolean }; answer: AgentsSnapshot };
  agent_start_turn: { args: { request: AgentTurnRequest }; answer: { turnId: string } };
  agent_stop_turn: { args: { turnId: string }; answer: null };
  /** Answers an `annotation_request`; the agent reads the answer back. False when the call no longer waits for one (it gave up, or its turn ended). */
  agent_answer_annotation: { args: { requestId: string; answer: AgentAnnotationAnswer }; answer: boolean };
  /**
   * Stops the account's turns and removes PaperTok's folder for it on this Mac: its
   * projects, chats as PaperTok stores them, notes and paper copies. The agents keep
   * their own session transcripts elsewhere, which this does not touch.
   */
  agent_account_delete: { args: { uid: string }; answer: null };
  agent_projects_list: { args: { uid: string }; answer: AgentProject[] };
  agent_project_create: { args: { uid: string; name: string }; answer: AgentProject };
  agent_project_rename: { args: { uid: string; projectId: string; name: string }; answer: AgentProject };
  agent_project_delete: { args: { uid: string; projectId: string }; answer: null };
  agent_project_reveal: { args: { uid: string; projectId: string }; answer: null };
  agent_project_notes_read: { args: { uid: string; projectId: string }; answer: string };
  agent_project_notes_write: { args: { uid: string; projectId: string; notes: string }; answer: null };
  /** Refused with `agent/not-editable` for "No project", which has no documents. */
  agent_project_documents_list: { args: { uid: string; projectId: string }; answer: AgentProjectDocuments };
  /**
   * Opens the system picker as a sheet on the app's window, for files
   * (`folder: false`, several at once) or one folder, and copies what the
   * reader picks into the project's `documents/`. The webview never names a
   * path: Rust reads only what the picker returns. Refused with
   * `agent/too-large` past the import limits, and then nothing is copied.
   */
  agent_project_documents_add: { args: { uid: string; projectId: string; folder: boolean }; answer: AgentDocumentsAdded };
  /** Moves one entry of `documents/` to the Trash. `name` is an entry the listing returned. */
  agent_project_document_remove: { args: { uid: string; projectId: string; name: string }; answer: AgentProjectDocuments };
  agent_threads_list: { args: { uid: string; projectId: string }; answer: AgentThreadSummary[] };
  /** Changes a stored thread's title alone; its messages and `updatedAt` stay as they were. */
  agent_thread_rename: { args: { uid: string; projectId: string; threadId: string; title: string }; answer: AgentThreadSummary };
  agent_thread_read: { args: { uid: string; projectId: string; threadId: string }; answer: AgentThread | null };
  agent_thread_write: { args: { uid: string; projectId: string; thread: AgentThread }; answer: null };
  agent_thread_delete: { args: { uid: string; projectId: string; threadId: string }; answer: null };
}

/** The shape Rust accepts as a turn's `model` (src-tauri/src/agent/validate.rs): never one that reads as a flag. */
export function isAgentModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w.:-]{1,64}$/.test(value) && !value.startsWith('-');
}

/** The id of the fixed project a chat belongs to when the reader chose none. */
export const NO_PROJECT_ID = 'none';
