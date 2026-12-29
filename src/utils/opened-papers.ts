import type { Paper } from '../models/paper.ts';
import { isDesktop } from '../services/desktop.ts';
import { desktopReadingCache, desktopReadingKey } from './desktop-reading-cache.ts';
import { paperIdentities } from './interaction-aliases.ts';
import { isPlaceholderPaperTitle } from './paper-display-title.ts';
import { getPaperIdentity } from './public-navigation.ts';

// Only the four visible shortcuts belong on disk. A reference to the paper
// already on screen stays in this window until eviction or account change.
interface Shortcut { title: string; aliases: string[] }
interface Opening extends Shortcut { paper?: Partial<Paper> }
type Openings = ReadonlyMap<string, Opening>;
const empty: Openings = new Map();
const limit = 4;
const validId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && getPaperIdentity(id, undefined) === id;
const validTitle = (title: unknown, id: string): title is string =>
  typeof title === 'string' && title.length <= 2048 && !isPlaceholderPaperTitle(title, id);
const stored = desktopReadingCache<Shortcut>('opened', (value, id) => {
  if (!validId(id) || !value || typeof value !== 'object'
    || !('title' in value) || !validTitle(value.title, id)
    || !('aliases' in value) || !Array.isArray(value.aliases) || value.aliases.length > 8
    || !value.aliases.every(validId)) return null;
  return { title: value.title, aliases: value.aliases };
});

// Map insertion order records opening order even when two clicks have the
// same timestamp. Keep the current window usable if local storage is full.
let current: { uid: string; rows: Openings } | undefined;
const listeners = new Set<() => void>();

export function subscribeOpenings(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function openedPapers(uid: string): Openings {
  if (!uid || !isDesktop()) return empty;
  if (current?.uid !== uid) current = { uid, rows: new Map([...stored.read(uid)].slice(-limit)) };
  return current.rows;
}

export function recordOpening(uid: string, paper: Partial<Paper>) {
  if (!uid || !isDesktop()) return false;
  const openAlex = getPaperIdentity('openalex', paper.openAlexId);
  const id = getPaperIdentity(paper, undefined) || openAlex;
  if (!id || !validTitle(paper.title, paper.id ?? id)) return false;
  const aliases = new Set([id, openAlex, ...paperIdentities(paper), getPaperIdentity('pmid', paper.pmid),
    getPaperIdentity('openreview', paper.openReviewId)].filter(validId));
  const rows = new Map(openedPapers(uid));
  const latest = [...rows.keys()].at(-1) === id ? rows.get(id) : undefined;
  if (latest?.paper && latest.title === paper.title && [...aliases].every(alias => latest.aliases.includes(alias))) return true;
  for (const [key, earlier] of rows) {
    if (!aliases.has(key) && !earlier.aliases.some(alias => aliases.has(alias))) continue;
    rows.delete(key);
    // Keep the DOI and preprint connected if the next card has only one.
    for (const alias of earlier.aliases) aliases.add(alias);
  }
  rows.set(id, { title: paper.title, aliases: Array.from(aliases).slice(0, 8), paper });
  if (rows.size > limit) rows.delete(rows.keys().next().value!);
  current = { uid, rows };
  stored.replace(uid, new Map([...rows].map(([key, { title, aliases }]) => [key, { title, aliases }])));
  for (const listener of listeners) listener();
  return true;
}

export function forgetOpenings(uid: string, storage?: Pick<Storage, 'removeItem'> | null) {
  try {
    const target = storage === undefined ? globalThis.localStorage : storage;
    target?.removeItem(desktopReadingKey(uid, 'opened'));
  } catch {
    // Drop the session copy even when the device blocks storage.
  }
  if (current?.uid === uid) {
    current = { uid, rows: empty };
    for (const listener of listeners) listener();
  }
}
