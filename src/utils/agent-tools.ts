import type { AgentAnnotationStatus, AgentAnnotationTool } from '../models/agent-bridge.ts';
import { AGENT_READER_OFFER_TOOL, AGENT_READER_PREPARE_TOOL, AGENT_READER_SERVER, AGENT_READER_TRANSLATE_TOOL, AGENT_READER_TRANSLATION_STATUS_TOOL } from '../models/agent-bridge.ts';
import type { AgentMessage, AgentPaperFacts, AgentPart, AgentReplyMessage, AgentTextPart, AgentToolPart } from '../models/agent-thread.ts';
import { readPaperFacts } from '../models/agent-thread.ts';
import { readAgentLink } from './agent-links.ts';
import { areaForCategory, areaKeyForCategory, areaKeyForOpenAlexTopic } from './area-accent.ts';
import { encodePaperKey } from './public-navigation.ts';

// Reading what a PaperTok tool answered. The answer crossed an AI agent on its
// way here, so every field is checked before the panel acts on it.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The tool's structured answer as an object, or null. An agent relays an MCP
 * result as the object itself, as its `structuredContent`, or as text blocks
 * holding the JSON; all three read the same.
 */
export function toolAnswer(result: unknown): Record<string, unknown> | null {
  if (typeof result === 'string') {
    const parsed = parseJson(result);
    return isRecord(parsed) ? parsed : null;
  }
  if (Array.isArray(result)) {
    for (const block of result) {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
      const parsed = parseJson(block.text);
      if (isRecord(parsed)) return parsed;
    }
    return null;
  }
  if (!isRecord(result)) return null;
  if (isRecord(result.structuredContent)) return result.structuredContent;
  if (Array.isArray(result.content)) return toolAnswer(result.content);
  return result;
}

/** The tool's own name, without the `mcp__server__` prefix some agents give it. */
export const bareToolName = (tool: string) => tool.split('__').at(-1) ?? tool;

/** A list or feed the agent wrote to the reader's account. */
export interface AgentWrite {
  kind: 'list' | 'feed';
  id: string;
  /** Absent when the tool did not return it. */
  name?: string;
  /** The page inside the app, as a router path. */
  path: string;
  /** How many papers the list now holds. */
  paperCount?: number;
  /** This call made it: deleting it undoes the call. */
  created: boolean;
}

const WRITE_TOOLS: Record<string, AgentWrite['kind']> = { create_list: 'list', add_papers_to_list: 'list', create_feed: 'feed' };
const MAX_NAME_LENGTH = 200;
/**
 * The server every adapter names PaperTok's own MCP server with
 * (src-tauri/src/agent/adapter.rs, MCP_SERVER). An adapter renames another
 * server that is called this, so a tool of the same name elsewhere is never taken for PaperTok's.
 */
const PAPERTOK_SERVER = 'papertok';

/**
 * What a finished write tool made, or null: the call failed, is not one of
 * PaperTok's writes, or its answer names no list or feed with a page of PaperTok's.
 */
export function agentWrite(part: Pick<AgentToolPart, 'server' | 'tool' | 'state' | 'result'>): AgentWrite | null {
  const tool = bareToolName(part.tool);
  const kind = WRITE_TOOLS[tool];
  if (!kind || part.server !== PAPERTOK_SERVER || part.state !== 'done') return null;
  const answer = toolAnswer(part.result);
  const made = answer?.[kind];
  if (!isRecord(made)) return null;
  const link = readAgentLink(made.url);
  if (!link || link.kind !== kind || link.id !== made.id) return null;
  const write: AgentWrite = { kind, id: link.id, path: link.path, created: tool !== 'add_papers_to_list' && answer?.existing !== true };
  if (typeof made.name === 'string' && made.name.trim() && made.name.length <= MAX_NAME_LENGTH) write.name = made.name.trim();
  if (kind === 'list' && typeof made.paperCount === 'number' && Number.isInteger(made.paperCount) && made.paperCount >= 0) write.paperCount = made.paperCount;
  return write;
}

/** A source mutation attempted through the scoped editor tools, with a receipt only when saved. */
export function editorSourceWrite(part: Pick<AgentToolPart, 'server' | 'tool' | 'state' | 'result'>): { saved: false } | { saved: true; path: string; revision: string } | null {
  if (part.server !== AGENT_READER_SERVER || !['editor_write_file', 'editor_replace_text'].includes(bareToolName(part.tool))) return null;
  const answer = toolAnswer(part.result);
  if (part.state !== 'done' || answer?.status !== 'saved' || typeof answer.path !== 'string'
    || !answer.path || answer.path.length > 1024 || typeof answer.revision !== 'string' || !/^[a-f0-9]{64}$/.test(answer.revision)) return { saved: false };
  return { saved: true, path: answer.path, revision: answer.revision };
}

/**
 * What a stored chat keeps of a call's answer: for a write, the fields
 * `agentWrite` reads, so its card and its Undo work after a reload; for any
 * source edit, its saved-file receipt; for the Reader's prepare and offer
 * calls, the whole answer, which rebuilds the offered version when the chat
 * opens again (utils/reader-version.ts). Translation rows need only their status and counts.
 */
export function storedToolResult(part: Pick<AgentToolPart, 'server' | 'tool' | 'state' | 'result'>): Record<string, unknown> | undefined {
  const tool = bareToolName(part.tool);
  if (part.server === AGENT_READER_SERVER && (tool === AGENT_READER_PREPARE_TOOL || tool === AGENT_READER_OFFER_TOOL)) return toolAnswer(part.result) ?? undefined;
  if (part.server === AGENT_READER_SERVER && (tool === AGENT_READER_TRANSLATE_TOOL || tool === AGENT_READER_TRANSLATION_STATUS_TOOL)) {
    const answer = toolAnswer(part.result);
    if (!answer) return undefined;
    return Object.fromEntries(Object.entries(answer).filter(([key]) => ['status', 'units', 'unitsDone', 'translated', 'kept'].includes(key)));
  }
  const source = editorSourceWrite(part);
  if (source?.saved) return { status: 'saved', path: source.path, revision: source.revision };
  const annotation = agentAnnotation(part);
  // What the row needs after a reload; the agent's own quote and note stay in the call's input.
  if (annotation) {
    const kept: Record<string, unknown> = { status: annotation.status };
    for (const field of ['id', 'section', 'text', 'message'] as const) if (annotation[field]) kept[field] = annotation[field];
    return kept;
  }
  const write = agentWrite(part);
  const answer = toolAnswer(part.result);
  const made = write && answer?.[write.kind];
  if (!write || !answer || !isRecord(made)) return undefined;
  const kept: Record<string, unknown> = { id: made.id, url: made.url };
  if (write.name !== undefined) kept.name = made.name;
  if (write.paperCount !== undefined) kept.paperCount = write.paperCount;
  return { [write.kind]: kept, ...(answer.existing === true ? { existing: true } : {}) };
}

const ANNOTATION_TOOLS: readonly AgentAnnotationTool[] = ['highlight_passage', 'add_note'];
const EDITOR_TOOLS: Record<string, string> = {
  editor_open: 'source opened',
  editor_read_file: 'file read',
  editor_write_file: 'file saved',
  editor_replace_text: 'text replaced',
  editor_build: 'PDF built',
  editor_show_in_reader: 'PDF selected for Reader',
};
const ANNOTATION_STATUSES: readonly AgentAnnotationStatus[] = ['highlighted', 'quote_not_found', 'outside_text', 'ambiguous', 'too_short', 'too_long', 'already_highlighted', 'limit_reached', 'paper_full', 'paper_closed', 'not_full_text', 'offline', 'disabled', 'not_ready', 'stopped', 'not_saved'];
/** What Rust answers on its own (src-tauri/src/agent/annotations.rs): bad arguments, a call that waited too long. */
const SERVER_STATUSES = ['invalid_arguments', 'unavailable', 'turn_ended', 'no_answer'] as const;
const ANNOTATION_TEXT_LENGTH = 400;
const ANNOTATION_ID = /^h[0-9a-f]{8}[0-9a-z]+$/;

/** One call of the reader's tools as the panel shows it: what was asked, and what became of it. */
export interface AgentAnnotation {
  status: AgentAnnotationStatus | typeof SERVER_STATUSES[number] | 'running';
  /** The highlight, for `highlighted` (and `already_highlighted`: the reader's own). */
  id?: string;
  section?: string;
  /** The words highlighted, as the page shows them. */
  text?: string;
  message?: string;
  /** What the agent asked for: its quote, colour and note. */
  quote?: string;
  color?: string;
  note?: boolean;
}

const shortText = (value: unknown) => (typeof value === 'string' && value.trim() && value.length <= ANNOTATION_TEXT_LENGTH ? value : undefined);

/**
 * A call of the reader's tools (models/agent-bridge.ts, AGENT_READER_SERVER), or null for any
 * other call. Its answer came back through the agent, so each field is checked here too.
 */
export function agentAnnotation(part: Pick<AgentToolPart, 'server' | 'tool' | 'state' | 'result' | 'input'>): AgentAnnotation | null {
  const tool = bareToolName(part.tool);
  if (part.server !== AGENT_READER_SERVER || !ANNOTATION_TOOLS.some(candidate => candidate === tool)) return null;
  const input = isRecord(part.input) ? part.input : {};
  const asked = {
    ...(typeof input.quote === 'string' ? { quote: input.quote.slice(0, ANNOTATION_TEXT_LENGTH) } : {}),
    ...(typeof input.color === 'string' ? { color: input.color } : {}),
    note: tool === 'add_note' || (typeof input.note === 'string' && input.note.trim().length > 0),
  };
  if (part.state === 'running') return { status: 'running', ...asked };
  const answer = toolAnswer(part.result);
  const status = [...ANNOTATION_STATUSES, ...SERVER_STATUSES].find(candidate => candidate === answer?.status);
  if (!answer || !status) return { status: 'no_answer', ...asked };
  const id = typeof answer.id === 'string' && ANNOTATION_ID.test(answer.id) ? answer.id : undefined;
  const section = shortText(answer.section);
  const text = shortText(answer.text);
  const message = shortText(answer.message);
  return { status, ...(id ? { id } : {}), ...(section ? { section } : {}), ...(text ? { text } : {}), ...(message ? { message } : {}), ...asked };
}

/**
 * The highlights a run of calls made that can still be undone, each once (a passage highlighted
 * and then given a note is one highlight answered by two calls), with the calls that made each.
 */
export function undoableHighlights(parts: AgentToolPart[]): Map<string, string[]> {
  const made = new Map<string, string[]>();
  for (const part of parts) {
    const annotation = agentAnnotation(part);
    if (part.undone || annotation?.status !== 'highlighted' || !annotation.id) continue;
    made.set(annotation.id, [...made.get(annotation.id) ?? [], part.id]);
  }
  return made;
}

/**
 * What a run of calls in a reply is doing, so the panel can show it as one
 * line: PaperTok's paper lookups, reads of the reader's lists and feeds, the
 * highlights or source edits in the open paper, or the agent's own tools (any server
 * other than PaperTok's).
 */
export type AgentToolKind = 'papers' | 'account' | 'files' | 'annotations' | 'editor';

const GROUPED_TOOLS: Record<string, AgentToolKind> = {
  search_papers: 'papers',
  get_paper: 'papers',
  find_open_access: 'papers',
  find_similar_papers: 'papers',
  get_citation_graph: 'papers',
  list_my_lists: 'account',
  get_list: 'account',
  list_my_feeds: 'account',
};

/**
 * The group a call joins, or null when it stands alone: PaperTok's writes keep
 * their own row and card, and so does a PaperTok tool this panel does not know.
 */
export function toolGroupKind(part: Pick<AgentToolPart, 'server' | 'tool'>): AgentToolKind | null {
  const tool = bareToolName(part.tool);
  if (part.server === AGENT_READER_SERVER) {
    if (ANNOTATION_TOOLS.some(candidate => candidate === tool)) return 'annotations';
    return Object.hasOwn(EDITOR_TOOLS, tool) ? 'editor' : null;
  }
  if (part.server !== PAPERTOK_SERVER) return 'files';
  return GROUPED_TOOLS[tool] ?? null;
}

type TranslationLine =
  | { state: 'running'; sentence: string; percent: number }
  | { state: 'done' | 'failed' | 'stopped'; sentence: string };

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A pending poll leaves the last answer in place. The turn can also end between polls. */
function translationLine(start: AgentToolPart, poll: AgentToolPart | undefined, status: AgentReplyMessage['status']): TranslationLine {
  const failed = { state: 'failed' as const, sentence: 'Translation failed' };
  const stopped = { state: 'stopped' as const, sentence: 'Translation stopped' };
  const running = { state: 'running' as const, sentence: 'Translating the paper', percent: 0 };
  if (start.state === 'running') return running;
  if (start.state === 'stopped') return status === 'failed' ? failed : stopped;
  const job = toolAnswer(start.result);
  const latest = toolAnswer(poll?.result);
  if (start.state === 'failed' || job?.status !== 'started' || !count(job.units) || !job.units) return failed;
  if (poll && (poll.state === 'failed' || latest?.units !== job.units)) return failed;
  if (latest?.status === 'done') {
    const { translated, kept } = latest;
    if (!count(translated) || !count(kept) || translated + kept !== job.units) return failed;
    const done = `Translated ${translated} ${translated === 1 ? 'paragraph' : 'paragraphs'}.`;
    return { state: 'done', sentence: kept ? `${done} ${kept} stayed in the original language.` : done };
  }
  if (status === 'failed' || latest?.status === 'failed') return failed;
  if (status !== 'running') return stopped;
  if (!poll) return running;
  if (latest?.status !== 'running' || !count(latest.unitsDone) || latest.unitsDone > job.units) return failed;
  return { ...running, percent: Math.floor(100 * latest.unitsDone / job.units) };
}

type AgentReplyBlock =
  | { type: 'text'; index: number; part: AgentTextPart }
  | { type: 'tool'; part: AgentToolPart }
  | ({ type: 'translation'; id: string } & TranslationLine)
  | { type: 'group'; kind: AgentToolKind; parts: [AgentToolPart, ...AgentToolPart[]] };

/**
 * A reply's parts as the panel draws them: consecutive calls of one kind
 * become a group, even a group of one. Text and a call that stands alone end
 * the group before them.
 */
export function replyBlocks(parts: AgentPart[], status: AgentReplyMessage['status']): AgentReplyBlock[] {
  const blocks: AgentReplyBlock[] = [];
  let translation: { index: number; start: AgentToolPart; poll?: AgentToolPart } | undefined;
  parts.forEach((part, index) => {
    if (part.type === 'text') {
      blocks.push({ type: 'text', index, part });
      return;
    }
    if (part.server === AGENT_READER_SERVER) {
      const name = bareToolName(part.tool);
      if (name === AGENT_READER_PREPARE_TOOL && /^translation-\d+$/.test(part.id)) return;
      if (name === AGENT_READER_TRANSLATE_TOOL || name === AGENT_READER_TRANSLATION_STATUS_TOOL) {
        // Even a refused poll before the first start belongs to the one row for this answer.
        if (!translation) {
          translation = { index: blocks.length, start: part };
          blocks.push({ type: 'tool', part });
        } else if (name === AGENT_READER_TRANSLATE_TOOL) {
          // A corrected start replaces a refusal. A busy refusal cannot replace a running job.
          if (toolAnswer(translation.start.result)?.status !== 'started') translation = { index: translation.index, start: part };
        } else if (part.state === 'done' || part.state === 'failed') translation.poll = part;
        return;
      }
    }
    const kind = toolGroupKind(part);
    const last = blocks.at(-1);
    if (!kind) blocks.push({ type: 'tool', part });
    else if (last?.type === 'group' && last.kind === kind) last.parts.push(part);
    else blocks.push({ type: 'group', kind, parts: [part] });
  });
  if (translation) {
    const { index, start, poll } = translation;
    blocks[index] = { type: 'translation', id: start.id, ...translationLine(start, poll, status) };
  }
  return blocks;
}

type ToolGroupState = 'running' | 'done' | 'failed' | 'stopped';

const GROUP_SENTENCES: Record<AgentToolKind, [running: string, done: string]> = {
  papers: ['Searching papers', 'Searched papers'],
  account: ['Reading your lists and feeds', 'Read your lists and feeds'],
  files: ['Reading files', 'Read files'],
  annotations: ['Highlighting the paper', 'Highlighted the paper'],
  editor: ['Using the editor', 'Used the editor'],
};

/**
 * A group's line: its state (running while any call runs, then failed if any
 * call failed, then stopped if any was cut off), the sentence and the count.
 */
export function toolGroupLine(kind: AgentToolKind, parts: AgentToolPart[]): { state: ToolGroupState; sentence: string; count: string } {
  const failed = parts.filter(part => part.state === 'failed').length;
  const state: ToolGroupState = parts.some(part => part.state === 'running') ? 'running'
    : failed > 0 ? 'failed'
      : parts.some(part => part.state === 'stopped') ? 'stopped'
        : 'done';
  const [running, done] = GROUP_SENTENCES[kind];
  if (kind === 'annotations') {
    // By highlight, not by call: a passage highlighted and then given a note is one highlight.
    // A refused passage is the agent's to correct, not a failure of the panel: it is counted apart.
    const made = new Set(parts.map(part => agentAnnotation(part)).filter(annotation => annotation?.status === 'highlighted').map(annotation => annotation?.id)).size;
    const refused = parts.filter(part => part.state !== 'running' && agentAnnotation(part)?.status !== 'highlighted').length;
    const settled = state === 'running' ? state : made === 0 && refused > 0 ? 'failed' : state === 'failed' ? 'done' : state;
    const notMade = refused > 0 ? `${refused} not made` : '';
    if (made === 0) return { state: settled, sentence: settled === 'running' ? running : 'Highlighted nothing', count: notMade };
    const count = [`${made} ${made === 1 ? 'highlight' : 'highlights'}`, notMade].filter(Boolean).join(' · ');
    return { state: settled, sentence: settled === 'running' ? running : done, count };
  }
  const calls = `${parts.length} ${parts.length === 1 ? 'call' : 'calls'}`;
  return { state, sentence: state === 'running' ? running : done, count: failed > 0 ? `${calls} · ${failed} failed` : calls };
}

/** The lists and feeds the reader undid in this thread, as `list:<id>` and `feed:<id>`. */
export function removedWrites(messages: AgentMessage[]): Set<string> {
  const removed = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'agent') continue;
    for (const part of message.parts) {
      const write = part.type === 'tool' && part.undone ? agentWrite(part) : null;
      if (write) removed.add(`${write.kind}:${write.id}`);
    }
  }
  return removed;
}

const COUNTED: Array<[field: string, one: string, many: string]> = [
  ['papers', 'paper', 'papers'],
  ['added', 'paper added', 'papers added'],
  ['references', 'reference', 'references'],
  ['citations', 'citation', 'citations'],
  ['lists', 'list', 'lists'],
  ['feeds', 'feed', 'feeds'],
];

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** A failed editor call's diagnostic, without copying its source files or other result fields. */
export function editorToolFailure(part: AgentToolPart): string | null {
  if (part.state !== 'failed' || toolGroupKind(part) !== 'editor') return null;
  const answer = toolAnswer(part.result);
  const content = isRecord(part.result) ? part.result.content : part.result;
  const fields: unknown[] = answer ? [answer.message, answer.error, answer.log]
    : Array.isArray(content) ? content.filter(block => isRecord(block) && block.type === 'text').map(block => block.text)
      : [content];
  const detail = fields.filter((field): field is string => typeof field === 'string' && field.trim().length > 0).join('\n\n');
  if (!detail) return 'No error details available.';
  // Compiler diagnostics finish at the end of the log; keep them when the preview is capped.
  return detail.length > 4000 || answer?.logTruncated === true
    ? `Earlier output omitted.\n${detail.slice(-4000)}` : detail;
}

/** The words after a tool's name in its row: what it is doing, or what it returned and how long it took. */
export function toolSummary(part: AgentToolPart): string {
  if (part.undone) return 'undone';
  if (part.state === 'running') return 'running';
  if (part.state === 'stopped') return 'stopped';
  const took = part.ms === undefined ? [] : [seconds(part.ms)];
  if (part.state === 'failed') return ['failed', ...took].join(' · ');
  if (toolGroupKind(part) === 'editor') return [EDITOR_TOOLS[bareToolName(part.tool)], ...took].join(' · ');
  if (part.summary) return part.summary;
  const answer = toolAnswer(part.result);
  const counts = answer
    ? COUNTED.flatMap(([field, one, many]) => {
        const list = answer[field];
        return Array.isArray(list) ? [`${list.length} ${list.length === 1 ? one : many}`] : [];
      })
    : [];
  return [...counts.slice(0, 2), ...took].join(' · ') || 'done';
}

const PAPER_LISTS = ['papers', 'added', 'references', 'citations'];

/** The papers a finished call returned. */
function toolPapers(part: AgentToolPart): Record<string, unknown>[] {
  const answer = toolAnswer(part.result);
  if (part.state !== 'done' || !answer) return [];
  const lists = PAPER_LISTS.flatMap(field => (Array.isArray(answer[field]) ? answer[field] as unknown[] : []));
  return [answer.paper, answer, ...lists].filter(isRecord);
}

/** Every key a link can name the paper by. */
function paperKeys(record: Record<string, unknown>): string[] {
  const external = isRecord(record.externalIds) ? record.externalIds : {};
  return [['', record.id ?? record.paperId], ['arxiv', record.arxivId ?? external.ArXiv],
    ['doi', record.doi ?? external.DOI], ['pmid', record.pmid], ['openreview', record.openReviewId]].flatMap(([type, value]) => {
    if (typeof value !== 'string') return [];
    const key = type ? encodePaperKey(type, value) : encodePaperKey(value);
    return key ? [key] : [];
  });
}

/** What a call said of each paper, by paper key, for the papers an answer recommends. */
export function toolPaperFacts(part: AgentToolPart): Record<string, AgentPaperFacts> {
  if (part.paperFacts) return part.paperFacts;
  const known = new Map<string, AgentPaperFacts>();
  for (const paper of toolPapers(part)) {
    const facts = readPaperFacts({
      authors: Array.isArray(paper.authors) ? paper.authors.map(author => (isRecord(author) ? author.name : author)) : undefined,
      year: paper.year,
      // An unknown count is not zero.
      citations: paper.citationCountKnown === true ? paper.citationCount : undefined,
    });
    if (Object.keys(facts).length) for (const key of paperKeys(paper)) if (!known.has(key)) known.set(key, facts);
  }
  return Object.fromEntries(known);
}

/** Canonical paper keys and their research fields, used to colour links after a reload. */
export function toolPaperFields(part: AgentToolPart): Record<string, string> {
  if (part.paperFields) return part.paperFields;
  const fields = new Map<string, string>();
  for (const record of toolPapers(part)) {
    const categories = Array.isArray(record.categories) ? record.categories.filter((c): c is string => typeof c === 'string') : [];
    const topic = isRecord(record.primaryTopic) ? record.primaryTopic : {};
    const fieldId = (ref: unknown) => {
      const id = isRecord(ref) ? ref.id : ref;
      return typeof id === 'string' || typeof id === 'number' ? id : undefined;
    };
    const area = areaKeyForCategory(record.primaryCategory)
      ?? categories.map(areaKeyForCategory).find(Boolean)
      ?? areaKeyForOpenAlexTopic({ field: fieldId(topic.field), subfield: fieldId(topic.subfield) });
    if (!area) continue;
    for (const key of paperKeys(record)) if (!fields.has(key)) fields.set(key, area);
  }
  return Object.fromEntries(fields);
}

export function paperAccents(messages: AgentMessage[]): Map<string, string> {
  const accents = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'agent') continue;
    for (const part of message.parts) {
      if (part.type !== 'tool' || part.state !== 'done') continue;
      for (const [key, field] of Object.entries(toolPaperFields(part))) {
        const area = areaForCategory(field);
        if (area && !accents.has(key)) accents.set(key, area.gradient);
      }
    }
  }
  return accents;
}
