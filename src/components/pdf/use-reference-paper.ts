import type { Paper } from '../../models/paper.ts';
import { useCallback, useEffect, useState } from 'react';
import type { Reference } from '../../utils/full-text.ts';
import { loadPaperByIdentity } from '../../services/paper-lookup.ts';
import { findCitedPaper } from '../../services/paper-search-service.ts';
import { doiPathId } from '../../utils/open-alex-work.ts';
import { referenceSearchTitle } from '../../utils/full-text.ts';
import { getPaperKey, parsePaperKey } from '../../utils/public-navigation.ts';

type Lookup = { key: string; paper: Paper | null; failed: boolean };

const MAX_CACHED = 200;
type Entry = { request: Promise<Paper | null>; paper?: Paper | null };
const cache = new Map<string, Entry>();

export function cachedReferencePaper(key: string) {
  return cache.get(key)?.paper;
}

function remember(key: string, entry: Entry) {
  if (!cache.has(key) && cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
}

export function loadReferencePaper(key: string, { retryMissing = false } = {}) {
  const cached = cache.get(key);
  if (cached && !(retryMissing && cached.paper === null)) return cached.request;
  const identity = parsePaperKey(key);
  const entry: Entry = { request: identity ? loadPaperByIdentity(identity) : Promise.resolve(null) };
  entry.request.then(
    paper => { entry.paper = paper; },
    () => { if (cache.get(key) === entry) cache.delete(key); },
  );
  remember(key, entry);
  return entry.request;
}

// Only direct work lookups are free. Title searches, arXiv enrichment and
// DOIs that need a filter wait for the reader to open the link.
export function prefetchReferencePaper(key: string) {
  const identity = parsePaperKey(key);
  if (identity?.type === 'openalex' || identity?.type === 'pmid' || (identity?.type === 'doi' && doiPathId(identity.value))) {
    void loadReferencePaper(key).catch(() => undefined);
  }
}

export function useReferencePaper(key: string | null, open = true) {
  const [result, setResult] = useState<Lookup | null>(null);
  // A failed lookup leaves the cache, so asking again fetches again.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key || !open) return undefined;
    let active = true;
    loadReferencePaper(key).then(
      (paper) => { if (active) setResult({ key, paper, failed: false }); },
      () => { if (active) setResult({ key, paper: null, failed: true }); },
    );
    return () => { active = false; };
  }, [key, open, attempt]);
  if (result && (result.key !== key || (!open && result.failed))) setResult(null);
  const current = result?.key === key ? result : null;
  const retry = useCallback(() => {
    setResult(null);
    setAttempt(count => count + 1);
  }, []);
  const cached = key ? cachedReferencePaper(key) : undefined;
  return { key, paper: cached ?? current?.paper ?? null, loading: Boolean(key) && cached === undefined && !current, failed: current?.failed ?? false, retry };
}

type CitedKey = { request: Promise<string | null>; key?: string | null };
const citedKeys = new Map<string, CitedKey>();

// The key of the paper an entry cites by title alone (findCitedPaper), asked once a session.
const citedId = (reference: Reference, title: string) => [title, reference.year ?? '', reference.authors[0] ?? ''].join('\n');

function citedKey(reference: Reference, title: string) {
  const id = citedId(reference, title);
  const known = citedKeys.get(id);
  if (known) return known;
  const entry: CitedKey = { request: findCitedPaper({ ...reference, title }).then(paper => {
    if (!paper) return null;
    const key = getPaperKey(paper);
    // An arXiv record still needs its own categories and source.
    if (key && parsePaperKey(key)?.type !== 'arxiv' && (!cache.has(key) || cachedReferencePaper(key) === null)) {
      remember(key, { paper, request: Promise.resolve(paper) });
    }
    return key;
  }) };
  entry.request.then(
    key => { entry.key = key; },
    () => { if (citedKeys.get(id) === entry) citedKeys.delete(id); },
  );
  if (citedKeys.size >= MAX_CACHED) citedKeys.delete(citedKeys.keys().next().value!);
  citedKeys.set(id, entry);
  return entry;
}

/**
 * The key of the paper a reference names: its own identifier's (`known`), or, for an entry with
 * a title and no identifier, the key of the paper that title is found to cite. `byTitle` says
 * the second is being asked or was, `resolving` that its answer is still to come.
 */
export function useCitedPaperKey(known: string | null, reference: Reference | null, open = true) {
  const title = !known && reference ? referenceSearchTitle(reference) : '';
  const [result, setResult] = useState<{ reference: Reference; key: string | null; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!reference || !title || !open) return undefined;
    let active = true;
    citedKey(reference, title).request.then(
      (key) => { if (active) setResult({ reference, key, failed: false }); },
      () => { if (active) setResult({ reference, key: null, failed: true }); },
    );
    return () => { active = false; };
  }, [reference, title, open, attempt]);
  if (result && (result.reference !== reference || (!open && result.failed))) setResult(null);
  const current = result?.reference === reference ? result : null;
  const retry = useCallback(() => {
    setResult(null);
    setAttempt(count => count + 1);
  }, []);
  const remembered = reference && title ? citedKeys.get(citedId(reference, title))?.key : undefined;
  const found = remembered !== undefined ? remembered : current?.key ?? null;
  return { key: known ?? found, byTitle: Boolean(title), resolving: Boolean(title) && remembered === undefined && !current, failed: current?.failed ?? false, retry };
}
