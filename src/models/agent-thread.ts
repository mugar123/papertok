import { AI_EXPLANATION_LEVEL_IDS, type ReadingLevel } from '../utils/user-settings.ts';
import type { AgentPassage } from './reader-passage.ts';
import { MAX_QUOTE_LENGTH, MAX_SUMMARY_OCCURRENCE } from './reader-passage.ts';
import { AGENT_PROMPT_MAX_CHARS } from './agent-bridge.ts';
import type { AgentFailureCode, AgentId, AgentNoteLocation, AgentTurnEvent } from './agent-bridge.ts';
import type { EditorPublicationCode } from './latex-editor.ts';
import { isEditorPublicationCode } from './latex-editor.ts';

// What the agent panel draws and what a thread stores as its `messages`
// (models/agent-bridge.ts leaves their shape to the panel). A reply is built
// from a turn's events by `applyTurnEvent` and read back from disk by
// `readStoredMessages`, which trusts nothing in the file.

export type AgentToolState = 'running' | 'done' | 'failed' | 'stopped';

export interface AgentTextPart {
  type: 'text';
  /** Markdown, as the agent wrote it. */
  text: string;
}

/** What a tool said of a paper, for its row in an answer. What it did not say is left out. */
export interface AgentPaperFacts {
  authors?: string[];
  year?: number;
  citations?: number;
}

export interface AgentToolPart {
  type: 'tool';
  id: string;
  server: string;
  tool: string;
  input?: unknown;
  state: AgentToolState;
  result?: unknown;
  summary?: string;
  paperFields?: Record<string, string>;
  /** By paper key, once the result itself is no longer kept. */
  paperFacts?: Record<string, AgentPaperFacts>;
  startedAt: number;
  /** How long the call took, once it has answered. */
  ms?: number;
  /** The reader undid what this call wrote. */
  undone?: true;
  /** The list or feed Undo deleted, as it was, so the reader can have it back. */
  removed?: Record<string, unknown>;
}

export type AgentPart = AgentTextPart | AgentToolPart;

/**
 * Why a reply did not finish: the bridge's code, or one of the two the webview
 * adds before the agent is launched. `session_expired` is PaperTok refusing
 * the reader's own session; `bridge_error` is the app failing to start the turn.
 */
export interface AgentTurnFailure {
  code: Exclude<AgentFailureCode, 'stopped'> | 'session_expired' | 'bridge_error';
  /** For `usage_limit`, when the agent said. */
  resetsAt?: string;
}

export interface AgentUserMessage {
  role: 'user';
  id: string;
  /** A damaged passage cannot be retried as a regular prompt with write access. */
  passage?: AgentPassage | null;
  text: string;
  at: string;
}

/**
 * What became of the version a reply offered for the Reader (services/agent-session.ts): the one
 * record the chat asks again from, marks the history with and tells the agent on its next turn.
 * `asking` until the reader answers; `adding` once Add to Reader is pressed, `added` once the Reader
 * shows the build, `undone` after a successful Undo, `kept` in the chat (with why, when it had been refused), `withdrawn` by another
 * prompt in the chat, `failed` with why and, when LaTeX said something, what. `paperKey` and
 * `arxivId`: the paper the prompt was sent beside, whose source the version goes into, and the id
 * its source can be fetched by. `pdfOnly`: the build it records has no Reader text and is shown as its PDF.
 * `unplacedHighlights`: how many of the reader's highlights that build left out for want of a place in
 * the source, present only above zero.
 */
export interface ReaderOutcome {
  state: 'asking' | 'adding' | 'added' | 'undone' | 'kept' | 'withdrawn' | 'failed';
  paperKey: string;
  arxivId?: string;
  code?: EditorPublicationCode;
  detail?: string;
  buildId?: string;
  pdfOnly?: true;
  /** Changed passages shown only in the PDF of an otherwise readable version. */
  pdfOnlyPassages?: number;
  unplacedHighlights?: number;
}

export interface AgentReplyMessage {
  role: 'agent';
  id: string;
  agent: AgentId;
  at: string;
  status: 'running' | 'completed' | 'stopped' | 'failed';
  parts: AgentPart[];
  failure?: AgentTurnFailure;
  /** The turn ran with PaperTok's public tools only: the account could not be reached. */
  accountActions?: 'unavailable';
  readerOutcome?: ReaderOutcome;
  /** A null build identifies Original. A null base means a damaged record. Older replies omit it. */
  readerBase?: { buildId: string | null; title: string; latestBuildId?: string } | null;
  /** The paper the answer was asked beside: a version it prepared belongs to that paper. */
  paperKey?: string;
  /** The project the source tools could edit. Null means Original. Older replies may lack this record. */
  sourceId?: string | null;
  /** A shortened exchange may no longer include its source write in the tool history. */
  sourceWriteAttempted?: true;
  /** Valid only on the current Mac while this answer is in memory. */
  noteLocation?: AgentNoteLocation;
}

export type AgentMessage = AgentUserMessage | AgentReplyMessage;

/** Every agent the bridge knows, in the order the app lists them. */
export const AGENT_IDS: readonly AgentId[] = ['claude', 'codex', 'antigravity'];
const FAILURE_CODES: readonly AgentTurnFailure['code'][] = ['not_installed', 'signed_out', 'usage_limit', 'mcp_unavailable', 'timed_out', 'model_unsupported', 'agent_error', 'session_expired', 'bridge_error'];
const TOOL_STATES: readonly AgentToolState[] = ['running', 'done', 'failed', 'stopped'];
const REPLY_STATUSES: readonly AgentReplyMessage['status'][] = ['running', 'completed', 'stopped', 'failed'];
const OUTCOME_STATES: readonly ReaderOutcome['state'][] = ['asking', 'adding', 'added', 'undone', 'kept', 'withdrawn', 'failed'];
const TITLE_LENGTH = 60;
/** What a stored outcome keeps of what LaTeX said, in characters. */
export const READER_OUTCOME_DETAIL_CHARS = 2000;
/** The bridge refuses a longer paper key (src-tauri/src/agent/store.rs, PAPER_KEY_CHARS) or arXiv id (validate.rs). */
const PAPER_KEY_CHARS = 300;
const ARXIV_ID_CHARS = 256;
const BUILD_ID_CHARS = 128;

/** A reply whose turn is about to start, beside the paper `paperKey` names when there is one. */
export function startReply(id: string, agent: AgentId, at: string, paperKey?: string): AgentReplyMessage {
  return { role: 'agent', id, agent, at, status: 'running', parts: [], ...(paperKey ? { paperKey } : {}) };
}

const settleTools = (parts: AgentPart[]): AgentPart[] =>
  parts.map(part => (part.type === 'tool' && part.state === 'running' ? { ...part, state: 'stopped' as const } : part));

/** A reply that failed with `failure`, any call still running marked as stopped. */
export function failReply(reply: AgentReplyMessage, failure: AgentTurnFailure): AgentReplyMessage {
  return { ...reply, status: 'failed', failure, parts: settleTools(reply.parts) };
}

/**
 * The reply after one event of its turn. `now` is the clock a tool call's
 * duration is measured on. Once the turn has ended nothing changes the reply.
 */
export function applyTurnEvent(reply: AgentReplyMessage, event: AgentTurnEvent, now: number): AgentReplyMessage {
  if (reply.status !== 'running') return reply;
  switch (event.type) {
    // An annotation request also shows as the agent's own tool event; the open paper answers it.
    case 'started':
    case 'usage':
    case 'annotation_request':
    case 'note_location':
      return reply;
    case 'text_delta': {
      const last = reply.parts.at(-1);
      if (last?.type === 'text') return { ...reply, parts: [...reply.parts.slice(0, -1), { type: 'text', text: last.text + event.text }] };
      return { ...reply, parts: [...reply.parts, { type: 'text', text: event.text }] };
    }
    case 'tool_started': {
      if (reply.parts.some(part => part.type === 'tool' && part.id === event.id)) return reply;
      const tool: AgentToolPart = { type: 'tool', id: event.id, server: event.server, tool: event.tool, state: 'running', startedAt: now };
      if (event.input !== undefined) tool.input = event.input;
      return { ...reply, parts: [...reply.parts, tool] };
    }
    case 'tool_completed': {
      if (!reply.parts.some(part => part.type === 'tool' && part.id === event.id && part.state === 'running')) return reply;
      return {
        ...reply,
        parts: reply.parts.map((part) => {
          if (part.type !== 'tool' || part.id !== event.id) return part;
          const done: AgentToolPart = { ...part, state: event.ok ? 'done' : 'failed', ms: Math.max(0, now - part.startedAt) };
          if (event.result !== undefined) done.result = event.result;
          return done;
        }),
      };
    }
    case 'completed':
      return { ...reply, status: 'completed', parts: settleTools(reply.parts) };
    case 'failed':
      if (event.code === 'stopped') return { ...reply, status: 'stopped', parts: settleTools(reply.parts) };
      return failReply(reply, event.resetsAt ? { code: event.code, resetsAt: event.resetsAt } : { code: event.code });
  }
}

/** A thread's title: its first prompt on one line, cut at a word. */
export function threadTitle(prompt: string) {
  const line = prompt.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_LENGTH) return line;
  const cut = line.slice(0, TITLE_LENGTH);
  const atWord = cut.lastIndexOf(' ');
  return `${(atWord > TITLE_LENGTH / 2 ? cut.slice(0, atWord) : cut).trimEnd()}…`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function readPaperFacts({ authors, year, citations }: Record<string, unknown>): AgentPaperFacts {
  return {
    ...(Array.isArray(authors) ? { authors: authors.filter((name): name is string => typeof name === 'string' && name.length > 0).slice(0, 3) } : {}),
    ...(typeof year === 'number' && Number.isInteger(year) ? { year } : {}),
    ...(typeof citations === 'number' && Number.isInteger(citations) && citations >= 0 ? { citations } : {}),
  };
}

function readPart(value: unknown): AgentPart | null {
  if (!isRecord(value)) return null;
  if (value.type === 'text') return typeof value.text === 'string' ? { type: 'text', text: value.text } : null;
  if (value.type !== 'tool' || typeof value.id !== 'string' || typeof value.tool !== 'string') return null;
  const state = TOOL_STATES.find(candidate => candidate === value.state);
  if (!state) return null;
  const tool: AgentToolPart = {
    type: 'tool',
    id: value.id,
    server: typeof value.server === 'string' ? value.server : '',
    tool: value.tool,
    // A call still running in the file was cut off when the app closed.
    state: state === 'running' ? 'stopped' : state,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : 0,
  };
  if (value.input !== undefined) tool.input = value.input;
  if (value.result !== undefined) tool.result = value.result;
  if (typeof value.summary === 'string' && value.summary.length <= 160) tool.summary = value.summary;
  if (isRecord(value.paperFields)) {
    tool.paperFields = Object.fromEntries(Object.entries(value.paperFields).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  }
  if (isRecord(value.paperFacts)) {
    tool.paperFacts = Object.fromEntries(Object.entries(value.paperFacts).flatMap(([key, facts]) => (isRecord(facts) ? [[key, readPaperFacts(facts)]] : [])));
  }
  if (typeof value.ms === 'number' && Number.isFinite(value.ms)) tool.ms = value.ms;
  if (value.undone === true) tool.undone = true;
  if (value.undone === true && isRecord(value.removed)) tool.removed = value.removed;
  return tool;
}

const boundedText = (value: unknown, chars: number): value is string => typeof value === 'string' && value.length > 0 && Array.from(value).length <= chars;

/** A stored outcome, whole or not at all: a state, reason or field this app cannot read is no record. */
function readOutcome(value: unknown): ReaderOutcome | null {
  if (!isRecord(value)) return null;
  const state = OUTCOME_STATES.find(candidate => candidate === value.state);
  const { paperKey, arxivId, code, detail, buildId, pdfOnly, pdfOnlyPassages, unplacedHighlights } = value;
  if (!state
    || !boundedText(paperKey, PAPER_KEY_CHARS)
    || (arxivId !== undefined && (!boundedText(arxivId, ARXIV_ID_CHARS) || arxivId.includes('\0')))
    || (code !== undefined && !isEditorPublicationCode(code))
    || (code === undefined && state === 'failed')
    || (detail !== undefined && !boundedText(detail, READER_OUTCOME_DETAIL_CHARS))
    || (buildId !== undefined && !boundedText(buildId, BUILD_ID_CHARS))
    || (pdfOnly !== undefined && pdfOnly !== true)
    || (pdfOnlyPassages !== undefined && (pdfOnly || typeof pdfOnlyPassages !== 'number' || !Number.isSafeInteger(pdfOnlyPassages) || pdfOnlyPassages < 0))
    || (unplacedHighlights !== undefined && (typeof unplacedHighlights !== 'number' || !Number.isSafeInteger(unplacedHighlights) || unplacedHighlights < 1))) return null;
  return {
    state,
    paperKey,
    ...(arxivId !== undefined ? { arxivId } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(buildId !== undefined ? { buildId } : {}),
    ...(pdfOnly === true ? { pdfOnly } : {}),
    ...(typeof pdfOnlyPassages === 'number' ? { pdfOnlyPassages } : {}),
    ...(typeof unplacedHighlights === 'number' ? { unplacedHighlights } : {}),
  };
}

function readPassage(value: unknown): AgentPassage | undefined {
  if (!isRecord(value)) return;
  const { buildId, sectionId, quote, occurrence, endSectionId, endQuote, text } = value;
  if (!boundedText(sectionId, 40) || !boundedText(quote, MAX_QUOTE_LENGTH)
    || (occurrence !== undefined && (typeof occurrence !== 'number' || !Number.isSafeInteger(occurrence) || occurrence < 0))
    || (buildId !== null && (typeof buildId !== 'string' || !/^[a-f0-9]{64}$/.test(buildId)))
    || (text !== undefined && !boundedText(text, AGENT_PROMPT_MAX_CHARS))) return;
  const passage: AgentPassage = { buildId, sectionId, quote };
  if (occurrence !== undefined) passage.occurrence = occurrence;
  if (text !== undefined) passage.text = text;
  if (value.summary !== undefined) {
    if (!isRecord(value.summary) || buildId !== null || endSectionId !== undefined
      || (occurrence !== undefined && occurrence > MAX_SUMMARY_OCCURRENCE)) return;
    const { level, paragraphIndex, endParagraphIndex } = value.summary;
    if (!AI_EXPLANATION_LEVEL_IDS.has(level) || typeof paragraphIndex !== 'number'
      || !Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex > 100) return;
    passage.summary = { level: level as ReadingLevel, paragraphIndex };
    if (endParagraphIndex !== undefined || endQuote !== undefined) {
      if (occurrence || typeof endParagraphIndex !== 'number' || !Number.isInteger(endParagraphIndex)
        || endParagraphIndex <= paragraphIndex || endParagraphIndex > 100
        || !boundedText(endQuote, MAX_QUOTE_LENGTH) || !text) return;
      passage.summary.endParagraphIndex = endParagraphIndex;
      passage.endQuote = endQuote;
    }
  } else if (endSectionId !== undefined || endQuote !== undefined) {
    if (!boundedText(endSectionId, 40) || !boundedText(endQuote, MAX_QUOTE_LENGTH) || !text) return;
    passage.endSectionId = endSectionId;
    passage.endQuote = endQuote;
  }
  return passage;
}

function readBase(base: unknown): AgentReplyMessage['readerBase'] {
  if (!isRecord(base) || (base.buildId !== null && (typeof base.buildId !== 'string' || !/^[a-f0-9]{64}$/.test(base.buildId)))
    || (base.latestBuildId !== undefined && (base.buildId !== null || typeof base.latestBuildId !== 'string' || !/^[a-f0-9]{64}$/.test(base.latestBuildId)))
    || typeof base.title !== 'string' || Array.from(base.title).length > 1_000 || base.title.includes('\0')) return null;
  return { buildId: base.buildId, title: base.title, ...(base.latestBuildId && { latestBuildId: base.latestBuildId }) };
}

function readMessage(value: unknown): AgentMessage | null {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.at !== 'string') return null;
  if (value.role === 'user') {
    if (typeof value.text !== 'string') return null;
    const passage = Object.hasOwn(value, 'passage') ? readPassage(value.passage) ?? null : undefined;
    return { role: 'user', id: value.id, text: value.text, at: value.at, ...(passage !== undefined && { passage }) };
  }
  if (value.role !== 'agent' || !Array.isArray(value.parts)) return null;
  const agent = AGENT_IDS.find(candidate => candidate === value.agent);
  const status = REPLY_STATUSES.find(candidate => candidate === value.status);
  if (!agent || !status) return null;
  const reply: AgentReplyMessage = {
    role: 'agent',
    id: value.id,
    agent,
    at: value.at,
    // A reply still running in the file was cut off when the app closed.
    status: status === 'running' ? 'stopped' : status,
    parts: value.parts.map(readPart).filter(part => part !== null),
  };
  if (reply.status === 'failed') {
    const failure = isRecord(value.failure) ? value.failure : {};
    const code = FAILURE_CODES.find(candidate => candidate === failure.code) ?? 'agent_error';
    reply.failure = typeof failure.resetsAt === 'string' ? { code, resetsAt: failure.resetsAt } : { code };
  }
  if (value.accountActions === 'unavailable') reply.accountActions = 'unavailable';
  if (boundedText(value.paperKey, PAPER_KEY_CHARS)) reply.paperKey = value.paperKey;
  if (value.sourceId === null || (typeof value.sourceId === 'string' && /^[a-f0-9]{64}$/.test(value.sourceId))) reply.sourceId = value.sourceId;
  if (value.sourceWriteAttempted === true) reply.sourceWriteAttempted = true;
  if (value.readerBase !== undefined) reply.readerBase = readBase(value.readerBase);
  const outcome = readOutcome(value.readerOutcome);
  if (outcome) reply.readerOutcome = outcome;
  return reply;
}

/** A stored thread's messages, without the entries that are not messages. */
export function readStoredMessages(messages: unknown[]): AgentMessage[] {
  return messages.map(readMessage).filter(message => message !== null);
}
