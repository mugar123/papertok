import { AGENT_READER_OFFER_TOOL, AGENT_READER_PREPARE_TOOL, AGENT_READER_SERVER } from '../models/agent-bridge.ts';
import type { AgentMessage, AgentPart, AgentReplyMessage, AgentToolPart } from '../models/agent-thread.ts';
import type { EditorPlannedReplacement } from '../models/latex-editor.ts';
import { bareToolName, toolAnswer } from './agent-tools.ts';

interface VersionText {
  title: string;
  /** Display only. The exact source plan chooses the location. */
  section?: string;
  expectedRootFile: string;
  readerBase?: NonNullable<AgentReplyMessage['readerBase']>;
}
export interface ReaderVersionInsertion {
  path: string;
  expectedRevision: string;
  oldText: string;
  side: 'before' | 'after';
  level: number;
}
/**
 * `markdown` is the text the answer also showed in chat. An explanation always has it; a
 * translation has none (its passages are the version), and a rewrite may have it.
 */
export type ReaderVersion = VersionText & (
  | { kind: 'translation' | 'rewrite'; edits: EditorPlannedReplacement[]; markdown?: string }
  | { kind: 'explanation'; insertion: ReaderVersionInsertion; markdown: string }
);

const READER_VERSION_MAX_BYTES = 400_000;
/** What one version can hold, in all the answers that prepared it (src-tauri/src/agent/annotations.rs). */
const PLAN_MAX_PASSAGES = 1_024;
const PLAN_MAX_BYTES = 1_200_000;
/** The end of the last prepared passage, as the next answer is told it. */
const PLAN_ENDING_CHARS = 120;
/**
 * Refusals that end a version: the Mac app keeps none of its passages for a later answer. A chain
 * that still counts passages the Mac app dropped is safe: it continues a version only when the
 * count it is sent matches the passages it kept, and otherwise refuses the next passage or offer
 * with `plan_lost`, so a version is never offered without its first passages.
 */
const PLAN_ENDS = new Set(['preparation_failed', 'preparation_limit', 'stale_revision', 'reader_unsupported']);
const encoder = new TextEncoder();
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hasControl = (value: string) => Array.from(value).some(character => {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127;
});
const path = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024
  && !value.startsWith('/') && !value.includes('\\') && !hasControl(value) && value.split('/').every(part => part && part !== '.' && part !== '..');

function line(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || Array.from(text).length > 120 || hasControl(text)) return undefined;
  return text;
}

function replacement(value: unknown): EditorPlannedReplacement | null {
  if (!record(value)) return null;
  // `restart` starts another version with this passage (annotations.rs); the editor measures the replacement without it.
  const { restart, ...fields } = value;
  if ((restart !== undefined && typeof restart !== 'boolean') || Object.keys(fields).some(key => !['path', 'expectedRevision', 'oldText', 'newText'].includes(key))) return null;
  const { path: file, expectedRevision, oldText, newText } = fields;
  if (!path(file) || !revision(expectedRevision) || typeof oldText !== 'string' || !oldText
    || typeof newText !== 'string' || oldText.includes('\0') || newText.includes('\0')
    || encoder.encode(JSON.stringify(fields)).length > 24 * 1024) return null;
  return { path: file, expectedRevision, oldText, newText };
}

function insertion(value: unknown): ReaderVersionInsertion | null {
  if (!record(value) || Object.keys(value).some(key => !['path', 'expectedRevision', 'oldText', 'side', 'level'].includes(key))) return null;
  const { path: file, expectedRevision, oldText, side, level } = value;
  if (!path(file) || !revision(expectedRevision) || typeof oldText !== 'string' || !oldText || oldText.includes('\0')
    || encoder.encode(JSON.stringify(value)).length > 24 * 1024 || (side !== 'before' && side !== 'after')
    || typeof level !== 'number' || !Number.isInteger(level) || level < 0 || level > 5) return null;
  return { path: file, expectedRevision, oldText, side, level };
}

const readerTool = (part: AgentPart, tool: string): part is AgentToolPart => part.type === 'tool' && part.server === AGENT_READER_SERVER && bareToolName(part.tool) === tool;
const acceptedOffer = (part: AgentPart): part is AgentToolPart => readerTool(part, AGENT_READER_OFFER_TOOL)
  && part.state === 'done' && toolAnswer(part.result)?.status === 'offered';
// Every call that answered `prepared` counts, finished or not: one that did not finish fails the plan.
const preparation = (part: AgentPart): part is AgentToolPart => readerTool(part, AGENT_READER_PREPARE_TOOL) && toolAnswer(part.result)?.status === 'prepared';
// An explanation holds no passages, so its offer ends none: the Mac app then says the earlier ones are lost.
const endsPlan = (part: AgentPart) => (acceptedOffer(part) && toolAnswer(part.result)?.kind !== 'explanation')
  || (readerTool(part, AGENT_READER_PREPARE_TOOL) && PLAN_ENDS.has(String(toolAnswer(part.result)?.status)));

/** The reply prepared passages of a version that it neither offered nor ended: a later answer can continue it. */
export const leavesVersionUnfinished = (reply: AgentReplyMessage) => reply.parts.some(preparation) && !reply.parts.some(endsPlan);

/**
 * The passages of a version of the paper `paperKey` names, in order, when the reply at `at` holds
 * `parts` of it: those it prepared, after those earlier replies beside that paper prepared, back
 * to its first passage. The Mac app keeps a version for each chat and paper, so a reply beside
 * another paper holds none of it. Each answer numbers on from the passages the Mac app kept for
 * it, and starts again from 1 when they were not kept. A reply that prepared nothing passes them
 * on, as the Mac app does; one whose offer was accepted, or whose preparation ended its version,
 * ended the earlier ones. Null when the numbering does not run 1, 2, 3… to the last passage, a
 * passage did not finish or its arguments cannot be read, or the passages exceed what one
 * version holds. A reply saved without its paper counts as beside it.
 */
function planPassages(messages: readonly AgentMessage[], at: number, parts: readonly AgentPart[], paperKey: string | undefined, base: AgentReplyMessage['readerBase']): { part: AgentToolPart; edit: EditorPlannedReplacement }[] | null {
  const passages: { part: AgentToolPart; edit: EditorPlannedReplacement }[] = [];
  // The index the passages taken so far start at; null before any is taken.
  let first: number | null = null;
  const take = (run: AgentToolPart[]) => {
    const start = toolAnswer(run[0].result)?.index;
    if (typeof start !== 'number' || (first !== null && start + run.length !== first)) return false;
    const edits = run.map((part, offset) => (part.state === 'done' && toolAnswer(part.result)?.index === start + offset ? replacement(part.input) : null));
    if (edits.some(edit => edit === null)) return false;
    passages.unshift(...run.map((part, offset) => ({ part, edit: edits[offset] as EditorPlannedReplacement })));
    first = start;
    return true;
  };
  const own = parts.filter(preparation);
  if (own.length > 0 && !take(own)) return null;
  for (let index = at - 1; index >= 0 && first !== 1; index -= 1) {
    const message = messages[index];
    if (message.role !== 'agent' || (paperKey && message.paperKey && message.paperKey !== paperKey)) continue;
    const run = message.parts.filter(preparation);
    // A reply that offered or ended a version holds none of this one.
    if (message.parts.some(endsPlan)) return first === null ? [] : null;
    if (run.length > 0 && (message.readerBase === null || message.readerBase?.buildId !== base?.buildId
      || message.readerBase?.latestBuildId !== base?.latestBuildId || !take(run))) return null;
  }
  if (first !== null && first !== 1) return null;
  let bytes = 0;
  for (const { edit } of passages) bytes += encoder.encode(edit.oldText + edit.newText).length;
  return passages.length <= PLAN_MAX_PASSAGES && bytes <= PLAN_MAX_BYTES ? passages : null;
}

/** The native tool validates this input before accepting it; no surrounding prose belongs to it. */
export function readerVersionText(part: AgentPart | undefined): string | null {
  if (!part || !acceptedOffer(part) || !record(part.input)) return null;
  const markdown = part.input.markdown;
  return typeof markdown === 'string' && markdown.trim().length > 0 && !markdown.includes('\0')
    && encoder.encode(markdown).length <= READER_VERSION_MAX_BYTES ? markdown : null;
}

/**
 * An accepted offer needs its explicit content and complete source plan. The plan is the
 * preparations the reader's tools answered `prepared`, in order, in this reply and in the earlier
 * replies of `messages` it continues (`planPassages`): one they refused for a reason the agent
 * can correct (`not_unique`, `invalid_arguments`, `busy`, `overlap`), or that never answered, is
 * not part of it, since the agent prepares that passage again before the offer is accepted.
 */
export function offeredReaderVersion(reply: AgentReplyMessage, messages: readonly AgentMessage[]): ReaderVersion | null {
  const at = messages.findIndex(message => message.id === reply.id);
  if (reply.status !== 'completed' || at === -1 || reply.readerBase === null) return null;
  const index = reply.parts.findIndex(acceptedOffer);
  const offer = reply.parts[index];
  if (offer?.type !== 'tool' || !record(offer.input)) return null;
  const markdown = readerVersionText(offer);
  if (offer.input.markdown !== undefined && markdown === null) return null;
  const answer = toolAnswer(offer.result);
  const title = line(answer?.title);
  if (!title || !path(answer?.expectedRootFile)) return null;
  const section = line(answer?.section);
  const base = {
    title, expectedRootFile: answer.expectedRootFile, ...(section ? { section } : {}),
    ...(reply.readerBase ? { readerBase: reply.readerBase } : {}),
  };
  const own = reply.parts.slice(0, index);
  if (answer.kind === 'explanation') {
    const target = insertion(answer.insertion);
    return target && markdown !== null && !own.some(preparation) && answer.preparedEdits === 0 ? { ...base, markdown, kind: 'explanation', insertion: target } : null;
  }
  if ((answer.kind !== 'translation' && answer.kind !== 'rewrite') || answer.insertion !== undefined) return null;
  const passages = planPassages(messages, at, own, reply.paperKey, reply.readerBase);
  if (!passages || passages.length === 0 || answer.preparedEdits !== passages.length) return null;
  return { ...base, ...(markdown !== null ? { markdown } : {}), kind: answer.kind, edits: passages.map(({ edit }) => edit) };
}

/** A version the chat's answers left unfinished: how many passages it holds, and where the last one ends in its file. */
export interface UnfinishedPlan {
  passages: number;
  path: string;
  /** The last words of the source the last passage replaces, on one line. */
  ending: string;
}

/**
 * The version of the paper `paperKey` names that the chat's last answers beside it prepared
 * without offering it, which its next answer beside that paper can continue: the Mac app keeps
 * its passages and is told how many the chat holds (`continuePlan`, models/agent-bridge.ts). Null
 * when no answer since the last version left one unfinished, or its passages cannot all be read back.
 */
export function unfinishedPlan(messages: readonly AgentMessage[], paperKey: string, base?: AgentReplyMessage['readerBase']): UnfinishedPlan | null {
  const passages = planPassages(messages, messages.length, [], paperKey, base);
  const last = passages?.at(-1)?.edit;
  if (!passages || !last) return null;
  const words = Array.from(last.oldText.replace(/\s+/g, ' ').trim()).filter(character => !hasControl(character));
  const ending = words.slice(-PLAN_ENDING_CHARS).join('');
  return { passages: passages.length, path: last.path, ending: words.length > PLAN_ENDING_CHARS ? `…${ending}` : ending };
}
