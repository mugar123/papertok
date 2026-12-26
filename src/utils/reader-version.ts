import { AGENT_READER_OFFER_TOOL, AGENT_READER_SERVER } from '../models/agent-bridge.ts';
import type { AgentPart, AgentReplyMessage, AgentToolPart } from '../models/agent-thread.ts';
import { bareToolName, toolAnswer } from './agent-tools.ts';

const KINDS = ['translation', 'explanation', 'rewrite'] as const;

/** What the chat shows of an offered version, whichever PaperTok prepared it. */
export interface OfferedVersion {
  kind: typeof KINDS[number];
  title: string;
  /** Display only. */
  section?: string;
  /** The text the answer also showed in chat. An explanation always has it; a translation has none. */
  markdown?: string;
}

/** A version the reader can add: the Mac app holds its source under `stagingId`. */
export interface ReaderVersion extends OfferedVersion {
  stagingId: string;
  /** `unavailable`: the staged source did not convert, so the version would be a PDF without Reader text. */
  readerText: 'available' | 'unavailable';
}

const READER_VERSION_MAX_BYTES = 400_000;
const encoder = new TextEncoder();
const hasControl = (value: string) => Array.from(value).some(character => {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127;
});

function line(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || Array.from(text).length > 120 || hasControl(text)) return undefined;
  return text;
}

const acceptedOffer = (part: AgentPart): part is AgentToolPart => part.type === 'tool' && part.server === AGENT_READER_SERVER
  && bareToolName(part.tool) === AGENT_READER_OFFER_TOOL && part.state === 'done' && toolAnswer(part.result)?.status === 'offered';
// The Mac app reads a null `markdown` as none, and accepts the offer.
const offeredMarkdown = ({ input }: AgentToolPart): unknown => (input !== null && typeof input === 'object' && 'markdown' in input ? input.markdown ?? undefined : undefined);

/** The native tool validates this input before accepting it; no surrounding prose belongs to it. */
export function readerVersionText(part: AgentPart | undefined): string | null {
  if (!part || !acceptedOffer(part)) return null;
  const markdown = offeredMarkdown(part);
  return typeof markdown === 'string' && markdown.trim().length > 0 && !markdown.includes('\0')
    && encoder.encode(markdown).length <= READER_VERSION_MAX_BYTES ? markdown : null;
}

/**
 * The version a finished answer offered, to name it in the chat and to its agent. Chats keep offers
 * of earlier versions of PaperTok, which can still be named but not added (`offeredReaderVersion`).
 */
export function offeredVersion(reply: AgentReplyMessage): OfferedVersion | null {
  const offer = reply.status === 'completed' ? reply.parts.find(acceptedOffer) : undefined;
  if (!offer) return null;
  const answer = toolAnswer(offer.result);
  const kind = KINDS.find(candidate => candidate === answer?.kind);
  const title = line(answer?.title);
  const section = line(answer?.section);
  const markdown = readerVersionText(offer);
  if (!kind || !title || (markdown === null && (kind === 'explanation' || offeredMarkdown(offer) !== undefined))) return null;
  return { kind, title, ...(section ? { section } : {}), ...(markdown !== null ? { markdown } : {}) };
}

/** The version a finished answer offered, when the Mac app staged its source: the only kind that can be added. */
export function offeredReaderVersion(reply: AgentReplyMessage): ReaderVersion | null {
  const version = offeredVersion(reply);
  const answer = version && toolAnswer(reply.parts.find(acceptedOffer)?.result);
  if (!version || !answer) return null;
  const { stagingId, readerText } = answer;
  if (typeof stagingId !== 'string' || !/^[a-f0-9]{64}$/.test(stagingId) || (readerText !== 'available' && readerText !== 'unavailable')) return null;
  return { ...version, stagingId, readerText };
}

/** The answer still asks about a version an earlier PaperTok prepared, which can no longer be added. */
export function hasExpiredOffer(reply: AgentReplyMessage): boolean {
  const { state, code } = reply.readerOutcome ?? {};
  return (state === 'asking' || state === 'adding' || (state === 'failed' && code !== 'not_shown' && code !== 'already_added'))
    && offeredVersion(reply) !== null && offeredReaderVersion(reply) === null;
}
