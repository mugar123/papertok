import { invoke } from './desktop.ts';
import { AGENT_IDS } from '../models/agent-thread.ts';
import type {
  AgentAnnotationAnswer,
  AgentAnnotationTool,
  AgentCommands,
  AgentDocument,
  AgentDocumentsAdded,
  AgentFailureCode,
  AgentModel,
  AgentProject,
  AgentProjectDocuments,
  AgentsSnapshot,
  AgentState,
  AgentStatus,
  AgentThread,
  AgentThreadSummary,
  AgentTurnEvent,
  AgentTurnRequest,
  AgentUsageWindow,
} from '../models/agent-bridge.ts';
import { isAgentModelId } from '../models/agent-bridge.ts';

// The webview's side of the bridge to the reader's own agent (models/agent-bridge.ts).
// Everything Rust answers is checked here before the app holds it: a turn's
// events relay what an AI agent wrote, and a thread is a file on disk.

const AGENT_STATES: readonly Exclude<AgentState, 'checking'>[] = ['ready', 'signed_out', 'not_installed', 'error'];
const FAILURE_CODES: readonly AgentFailureCode[] = ['not_installed', 'signed_out', 'usage_limit', 'mcp_unavailable', 'stopped', 'timed_out', 'model_unsupported', 'agent_error'];

const MAX_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 200;
const MAX_PATH_LENGTH = 1024;
const MAX_DELTA_LENGTH = 200_000;
const MAX_USAGE_WINDOWS = 8;
const MAX_MODELS = 24;
const MAX_MODEL_NAME_LENGTH = 64;
const MAX_LISTED = 500;
const MAX_MESSAGES = 2000;
/** The reader's tools' own bounds (src-tauri/src/agent/annotations.rs, QUOTE_CHARS and NOTE_CHARS). */
const MAX_QUOTE_LENGTH = 2000;
const MAX_NOTE_LENGTH = 1200;
const ANNOTATION_TOOLS: readonly AgentAnnotationTool[] = ['highlight_passage', 'add_note'];

/** An answer from Rust that is not the shape the contract names. */
export class AgentBridgeError extends Error {
  constructor(command: string) {
    super(`${command} answered with an unexpected shape`);
    this.name = 'AgentBridgeError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const text = (value: unknown, max: number) => (typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined);
/** One line of text with no control characters: a label, a version, a command to show. */
const label = (value: unknown) => {
  const line = text(value, MAX_LABEL_LENGTH);
  if (!line) return undefined;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    if (code < 32 || code === 127) return undefined;
  }
  return line;
};
const instant = (value: unknown) => {
  const iso = text(value, 64);
  return iso && Number.isFinite(Date.parse(iso)) ? iso : undefined;
};

function parseUsageWindow(value: unknown): AgentUsageWindow | null {
  if (!isRecord(value)) return null;
  const kind = label(value.kind);
  const usedPercent = value.usedPercent;
  if (!kind || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null;
  const window: AgentUsageWindow = { kind, usedPercent: Math.min(100, Math.max(0, usedPercent)) };
  if (typeof value.windowMinutes === 'number' && Number.isFinite(value.windowMinutes) && value.windowMinutes > 0) window.windowMinutes = value.windowMinutes;
  const resetsAt = instant(value.resetsAt);
  if (resetsAt) window.resetsAt = resetsAt;
  return window;
}

function parseUsage(value: unknown): AgentUsageWindow[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, MAX_USAGE_WINDOWS).map(parseUsageWindow).filter(window => window !== null);
}

/** A model the bridge could pass on; one that is malformed or listed twice is left out. */
function parseModels(value: unknown): AgentModel[] {
  if (!Array.isArray(value)) return [];
  const models: AgentModel[] = [];
  for (const entry of value.slice(0, MAX_MODELS)) {
    if (!isRecord(entry) || !isAgentModelId(entry.id) || models.some(model => model.id === entry.id)) continue;
    const name = label(entry.name);
    if (!name || name.length > MAX_MODEL_NAME_LENGTH) continue;
    models.push({ id: entry.id, name, ...(entry.isDefault === true ? { isDefault: true } : {}) });
  }
  return models;
}

function parseAgentStatus(value: unknown): AgentStatus | null {
  if (!isRecord(value)) return null;
  const id = AGENT_IDS.find(candidate => candidate === value.id);
  const state = AGENT_STATES.find(candidate => candidate === value.state);
  if (!id || !state) return null;
  const status: AgentStatus = { id, state };
  const version = label(value.version);
  if (version) status.version = version;
  const plan = label(value.plan);
  if (plan) status.plan = plan;
  const binaryPath = text(value.binaryPath, MAX_PATH_LENGTH);
  if (binaryPath) status.binaryPath = binaryPath;
  if (value.binaryOverridden === true) status.binaryOverridden = true;
  // `null` says the agent reports no usage; a malformed list is left unknown.
  if (value.usage === null) status.usage = null;
  else if (value.usage !== undefined) {
    const usage = parseUsage(value.usage);
    if (usage) status.usage = usage;
  }
  const signInCommand = label(value.signInCommand);
  if (signInCommand) status.signInCommand = signInCommand;
  const errorCode = label(value.errorCode);
  if (errorCode) status.errorCode = errorCode;
  const models = parseModels(value.models);
  if (models.length > 0) status.models = models;
  return status;
}

/** The agents Rust found, one entry an agent; an entry it cannot read is left out. */
export function parseAgentsSnapshot(value: unknown): AgentsSnapshot | null {
  if (!isRecord(value) || !Array.isArray(value.agents)) return null;
  const agents: AgentStatus[] = [];
  for (const entry of value.agents) {
    const status = parseAgentStatus(entry);
    if (status && !agents.some(agent => agent.id === status.id)) agents.push(status);
  }
  return { agents };
}

/**
 * One event of a turn, or null for anything that is not one. A dropped event
 * is never drawn: the panel renders only what passed here.
 */
export function parseAgentTurnEvent(value: unknown): AgentTurnEvent | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'started':
      return { type: 'started' };
    case 'text_delta': {
      const delta = text(value.text, MAX_DELTA_LENGTH);
      return delta ? { type: 'text_delta', text: delta } : null;
    }
    case 'tool_started': {
      const id = text(value.id, MAX_ID_LENGTH);
      const tool = label(value.tool);
      if (!id || !tool) return null;
      const event: Extract<AgentTurnEvent, { type: 'tool_started' }> = { type: 'tool_started', id, server: label(value.server) ?? '', tool };
      if (value.input !== undefined) event.input = value.input;
      return event;
    }
    case 'tool_completed': {
      const id = text(value.id, MAX_ID_LENGTH);
      if (!id || typeof value.ok !== 'boolean') return null;
      const event: Extract<AgentTurnEvent, { type: 'tool_completed' }> = { type: 'tool_completed', id, ok: value.ok };
      if (value.result !== undefined) event.result = value.result;
      return event;
    }
    case 'usage': {
      const usage = parseUsage(value.usage);
      return usage ? { type: 'usage', usage } : null;
    }
    case 'note_location': {
      const path = text(value.path, 1024);
      const { expectedRevision, startUtf16, endUtf16 } = value;
      if (!path || path.includes('\0') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')
        || typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)
        || typeof startUtf16 !== 'number' || !Number.isSafeInteger(startUtf16) || startUtf16 < 0
        || typeof endUtf16 !== 'number' || !Number.isSafeInteger(endUtf16) || endUtf16 <= startUtf16 || endUtf16 > 32 * 1024 * 1024) return null;
      return { type: 'note_location', path, expectedRevision, startUtf16, endUtf16 };
    }
    case 'annotation_request': {
      // Rust checked the arguments; the words are still the agent's and are only ever looked for.
      // Rust bounds the quote and the note in characters (code points), and so does this.
      const chars = (field: unknown, max: number) => (typeof field === 'string' && field.length > 0 && Array.from(field).length <= max ? field : undefined);
      const requestId = text(value.requestId, MAX_ID_LENGTH);
      const tool = ANNOTATION_TOOLS.find(candidate => candidate === value.tool);
      const quote = chars(value.quote, MAX_QUOTE_LENGTH);
      if (!requestId || !tool || !quote) return null;
      const event: Extract<AgentTurnEvent, { type: 'annotation_request' }> = { type: 'annotation_request', requestId, tool, quote };
      if (typeof value.occurrence === 'number' && Number.isSafeInteger(value.occurrence) && value.occurrence >= 1) event.occurrence = value.occurrence;
      const section = text(value.section, MAX_LABEL_LENGTH);
      if (section) event.section = section;
      const color = text(value.color, MAX_LABEL_LENGTH);
      if (color) event.color = color;
      const note = chars(value.note, MAX_NOTE_LENGTH);
      if (note) event.note = note;
      const { pdfFirstLine: first, pdfLastLine: last } = value;
      if (typeof first === 'number' && typeof last === 'number' && Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first) event.pdfLines = { first, last };
      return event;
    }
    case 'completed': {
      const sessionId = text(value.sessionId, MAX_ID_LENGTH);
      return sessionId ? { type: 'completed', sessionId } : { type: 'completed' };
    }
    case 'failed': {
      const code = FAILURE_CODES.find(candidate => candidate === value.code);
      if (!code) return null;
      const event: Extract<AgentTurnEvent, { type: 'failed' }> = { type: 'failed', code };
      const resetsAt = instant(value.resetsAt);
      if (resetsAt) event.resetsAt = resetsAt;
      return event;
    }
    default:
      return null;
  }
}

export function parseAgentProject(value: unknown): AgentProject | null {
  if (!isRecord(value)) return null;
  const id = text(value.id, MAX_ID_LENGTH);
  const name = label(value.name);
  const createdAt = instant(value.createdAt);
  const updatedAt = instant(value.updatedAt);
  if (!id || !name || !createdAt || !updatedAt || typeof value.editable !== 'boolean') return null;
  return { id, name, createdAt, updatedAt, editable: value.editable };
}

export function parseAgentThreadSummary(value: unknown): AgentThreadSummary | null {
  if (!isRecord(value)) return null;
  const id = text(value.id, MAX_ID_LENGTH);
  const title = label(value.title);
  const agent = AGENT_IDS.find(candidate => candidate === value.agent);
  const updatedAt = instant(value.updatedAt);
  if (!id || !title || !agent || !updatedAt) return null;
  const summary: AgentThreadSummary = { id, title, agent, updatedAt };
  const paperKey = text(value.paperKey, MAX_PATH_LENGTH);
  if (paperKey) summary.paperKey = paperKey;
  if (value.pendingReaderOffer === true) summary.pendingReaderOffer = true;
  return summary;
}

/** A stored thread with its envelope checked; its messages are the panel's to read (models/agent-thread.ts). */
export function parseAgentThread(value: unknown): AgentThread | null {
  const summary = parseAgentThreadSummary(value);
  if (!summary || !isRecord(value) || !Array.isArray(value.messages)) return null;
  const thread: AgentThread = { ...summary, messages: value.messages.slice(-MAX_MESSAGES) };
  const sessionId = text(value.sessionId, MAX_ID_LENGTH);
  if (sessionId) thread.sessionId = sessionId;
  return thread;
}

const listOf = <T>(parse: (value: unknown) => T | null) => (value: unknown): T[] | null =>
  (Array.isArray(value) ? value.slice(0, MAX_LISTED).map(parse).filter(item => item !== null) : null);

const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
// APFS allows 255 characters in a name (src-tauri/src/agent/validate.rs, document_name).
const MAX_FILE_NAME_CHARS = 255;
const fileName = (value: unknown) => {
  // Characters, not UTF-16 units: a name of 255 emoji is two units per character.
  const name = typeof value === 'string' && value.length > 0 && [...value].length <= MAX_FILE_NAME_CHARS ? value : undefined;
  if (!name || name === '.' || name === '..' || name.includes('/')) return undefined;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code < 32 || code === 127) return undefined;
  }
  return name;
};

export function parseAgentDocument(value: unknown): AgentDocument | null {
  if (!isRecord(value)) return null;
  const name = fileName(value.name);
  const bytes = count(value.bytes);
  const modifiedAt = instant(value.modifiedAt);
  // A name is one entry of the folder: never a path, and never `.` or `..` (fileName).
  if (!name || !modifiedAt) return null;
  if (value.kind === 'file') return bytes === undefined ? null : { name, kind: 'file', bytes, modifiedAt };
  if (value.kind !== 'folder') return null;
  // A folder's totals are known together or not at all.
  const files = count(value.files);
  return files === undefined || bytes === undefined ? { name, kind: 'folder', modifiedAt } : { name, kind: 'folder', bytes, files, modifiedAt };
}

export function parseAgentProjectDocuments(value: unknown): AgentProjectDocuments | null {
  if (!isRecord(value)) return null;
  const directory = text(value.directory, MAX_PATH_LENGTH);
  const documents = listOf(parseAgentDocument)(value.documents);
  if (!directory || !directory.startsWith('/') || !documents) return null;
  return { directory, documents };
}

export function parseAgentDocumentsAdded(value: unknown): AgentDocumentsAdded | null {
  const listing = parseAgentProjectDocuments(value);
  if (!listing || !isRecord(value) || typeof value.cancelled !== 'boolean' || !Array.isArray(value.added)) return null;
  const skipped = count(value.skipped);
  if (skipped === undefined) return null;
  const added = value.added.slice(0, MAX_LISTED).map(fileName).filter(name => name !== undefined);
  return { ...listing, cancelled: value.cancelled, added, skipped };
}

async function call<K extends keyof AgentCommands>(
  command: K,
  args: AgentCommands[K]['args'] & Record<string, unknown>,
  parse: (value: unknown) => AgentCommands[K]['answer'] | undefined,
  onEvent?: (message: unknown) => void,
): Promise<AgentCommands[K]['answer']> {
  const answer = parse(await invoke<unknown>(command, args, onEvent));
  if (answer === undefined) throw new AgentBridgeError(command);
  return answer;
}

const nothing = () => null;
const orRefuse = <T>(parse: (value: unknown) => T | null) => (value: unknown) => parse(value) ?? undefined;

type Uid = { uid: string };
type InProject = Uid & { projectId: string };

/** Every command of the bridge, by what it does. */
export const agentBridge = {
  snapshot: (args: AgentCommands['agent_snapshot']['args'] = {}) => call('agent_snapshot', args, orRefuse(parseAgentsSnapshot)),
  /**
   * Launches a turn and answers with its id. `onEvent` hears the turn's events
   * in order and nothing after the one that ends it.
   */
  startTurn(request: AgentTurnRequest, onEvent: (event: AgentTurnEvent) => void) {
    let ended = false;
    const receive = (message: unknown) => {
      if (ended) return;
      const event = parseAgentTurnEvent(message);
      if (!event) return;
      ended = event.type === 'completed' || event.type === 'failed';
      onEvent(event);
    };
    return call('agent_start_turn', { request }, (value) => {
      const turnId = isRecord(value) ? text(value.turnId, MAX_ID_LENGTH) : undefined;
      return turnId ? { turnId } : undefined;
    }, receive);
  },
  stopTurn: (turnId: string) => call('agent_stop_turn', { turnId }, nothing),
  answerAnnotation: (args: { requestId: string; answer: AgentAnnotationAnswer }) => call('agent_answer_annotation', args, value => (typeof value === 'boolean' ? value : undefined)),
  deleteAccount: (args: Uid) => call('agent_account_delete', args, nothing),
  listProjects: (args: Uid) => call('agent_projects_list', args, orRefuse(listOf(parseAgentProject))),
  createProject: (args: Uid & { name: string }) => call('agent_project_create', args, orRefuse(parseAgentProject)),
  renameProject: (args: InProject & { name: string }) => call('agent_project_rename', args, orRefuse(parseAgentProject)),
  deleteProject: (args: InProject) => call('agent_project_delete', args, nothing),
  revealProject: (args: InProject) => call('agent_project_reveal', args, nothing),
  readProjectNotes: (args: InProject) => call('agent_project_notes_read', args, value => (typeof value === 'string' ? value : undefined)),
  writeProjectNotes: (args: InProject & { notes: string }) => call('agent_project_notes_write', args, nothing),
  listProjectDocuments: (args: InProject) => call('agent_project_documents_list', args, orRefuse(parseAgentProjectDocuments)),
  /** Opens the system picker for files, or for one folder, and copies what the reader picks into the project. */
  addProjectDocuments: (args: InProject & { folder: boolean }) => call('agent_project_documents_add', args, orRefuse(parseAgentDocumentsAdded)),
  removeProjectDocument: (args: InProject & { name: string }) => call('agent_project_document_remove', args, orRefuse(parseAgentProjectDocuments)),
  listThreads: (args: InProject) => call('agent_threads_list', args, orRefuse(listOf(parseAgentThreadSummary))),
  renameThread: (args: InProject & { threadId: string; title: string }) => call('agent_thread_rename', args, orRefuse(parseAgentThreadSummary)),
  /** The thread, or null when the project has none by that id. */
  readThread: (args: InProject & { threadId: string }) => call('agent_thread_read', args, value => (value === null ? null : parseAgentThread(value) ?? undefined)),
  writeThread: (args: InProject & { thread: AgentThread }) => call('agent_thread_write', args, nothing),
  deleteThread: (args: InProject & { threadId: string }) => call('agent_thread_delete', args, nothing),
};
