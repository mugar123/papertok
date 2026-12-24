import type { AgentWrite } from './agent-tools.ts';

/**
 * What a list or feed's page may show before its own read answers, when the
 * reader opened it from the agent's chat: what the PaperTok tool that wrote it
 * answered (agent-tools.ts, `agentWrite`), carried in the navigation's state.
 * Only those fields: a page never shows a name or a count nobody gave it.
 */
export interface OpenedWrite { kind: AgentWrite['kind']; id: string; name?: string; paperCount?: number }

/**
 * How long after the press the page still reads the seed. History state stays
 * with its entry: Back to it later reads the list or feed as it is then, with
 * no name or count from an earlier answer, and no wait for a feed since undone.
 */
export const OPENED_WRITE_FRESH_MS = 10_000;

/** The navigation state that carries `write` to its page, stamped with the time of the press. */
export function openedWriteState(write: AgentWrite, now = Date.now()): { openedWrite: OpenedWrite & { at: number } } {
  return {
    openedWrite: {
      at: now,
      kind: write.kind,
      id: write.id,
      ...(write.name !== undefined ? { name: write.name } : {}),
      ...(write.paperCount !== undefined ? { paperCount: write.paperCount } : {}),
    },
  };
}

/**
 * The write the navigation `state` carries for the page of this `kind` and
 * `id`, or null, also once it is older than OPENED_WRITE_FRESH_MS. History
 * state outlives the code that wrote it, so each field is checked and a
 * malformed one left out.
 */
export function readOpenedWrite(state: unknown, kind: OpenedWrite['kind'], id: string | undefined, now = Date.now()): OpenedWrite | null {
  const seed = state && typeof state === 'object' ? (state as { openedWrite?: unknown }).openedWrite : undefined;
  if (!seed || typeof seed !== 'object' || id === undefined) return null;
  const { at, kind: seedKind, id: seedId, name, paperCount } = seed as Record<string, unknown>;
  if (seedKind !== kind || seedId !== id) return null;
  if (typeof at !== 'number' || !(now - at >= 0 && now - at <= OPENED_WRITE_FRESH_MS)) return null;
  return {
    kind,
    id,
    ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
    ...(typeof paperCount === 'number' && Number.isInteger(paperCount) && paperCount >= 0 ? { paperCount } : {}),
  };
}
