import type { Paper } from '../models/paper.ts';
import { readingMinutes } from '../utils/full-text.ts';
import { fullTextQuery, getFullText } from './full-text-service.ts';

/**
 * A paper's reading time comes from its full text, which is a document to fetch and parse. It is
 * asked for once per paper and kept for the session, so About this paper can ask as soon as the
 * reader shows interest and find the answer already there when it opens. `null` is a paper with
 * no text to time; a lookup that failed is forgotten, to be asked again.
 */
const known = new Map<string, number | null>();
const asking = new Map<string, Promise<number | null | undefined>>();

/** The minutes if they are known, `null` if the paper has no text, `undefined` if nobody has asked yet. */
export function knownReadingMinutes(paper: Pick<Paper, 'id'>) {
  return known.get(paper.id);
}

/** `undefined` when the lookup could not tell. `load` is the full-text lookup, replaced in tests. */
export function askReadingMinutes(paper: Partial<Paper> & Pick<Paper, 'id'>, load: typeof getFullText = getFullText) {
  if (known.has(paper.id)) return Promise.resolve(known.get(paper.id));
  const pending = asking.get(paper.id);
  if (pending) return pending;
  if (!fullTextQuery(paper)) {
    known.set(paper.id, null);
    return Promise.resolve(null);
  }
  // A lookup that throws is one that could not tell, like one that says so.
  const request = load(paper).then(({ doc, failed }) => {
    if (failed) return undefined;
    const minutes = doc ? readingMinutes(doc) : null;
    known.set(paper.id, minutes);
    return minutes;
  }, () => undefined).finally(() => { asking.delete(paper.id); });
  asking.set(paper.id, request);
  return request;
}
