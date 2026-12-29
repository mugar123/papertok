import type { Paper } from '../models/paper.ts';
import type { OwnList } from '../utils/own-lists.ts';
import { collection, doc, documentId, getDoc, getDocs, query, where } from 'firebase/firestore';
import { auth, db } from './firebase.ts';
import { patientRead } from '../utils/bounded-read.ts';
import { documentIsAuthoritative } from '../utils/cache-authority.ts';
import { decodeFirestoreDocId, encodeFirestoreDocId } from '../utils/firestore-doc-id.ts';
import { listPaperNeedsRead, paperFromMetadataDoc } from '../utils/list-paper-copies.ts';
import { answeredIds, planMetadataRequests } from '../utils/list-paper-metadata-plan.ts';
import { OWN_LISTS_FRESH_MS, ownListsAreFresh, ownListsCache, readListPapers, rememberListPapers, rememberSavedAnswers, reviseOwnLists, savedAnswered } from '../utils/profile-session-caches.ts';

/** The most `savedPapers` copies one prefetch asks for: two `in` reads. The page reads the rest. */
const PREFETCH_PAPERS = 60;
/** One attempt each: a prefetch that does not answer leaves the page to read as it does today. */
const READ_MS = 8000;

type SavedCopies = { papers: Record<string, Partial<Paper>>; answered: string[] };

export interface OwnListPrefetchDeps {
  /** The list's document, null when the server says there is none; rejects when it could not be asked. */
  readList: (uid: string, listId: string) => Promise<OwnList | null>;
  /** The `savedPapers` copies of these papers, and the ids the server answered for. */
  readSavedCopies: (uid: string, paperIds: string[]) => Promise<SavedCopies>;
  /** The account signed in now. */
  currentUid: () => string | null | undefined;
}

const firestoreDeps: OwnListPrefetchDeps = {
  readList: async (uid, listId) => {
    const snapshot = await patientRead(() => getDoc(doc(db, 'users', uid, 'lists', listId)), {
      attempts: 1, ms: READ_MS, label: 'list prefetch', isAnswer: documentIsAuthoritative,
    });
    if (!documentIsAuthoritative(snapshot)) throw new Error('The list was answered only by the local cache.');
    return snapshot.exists() ? { id: snapshot.id, ...snapshot.data() } : null;
  },
  readSavedCopies: async (uid, paperIds) => {
    const papers: Record<string, Partial<Paper>> = {};
    const answered: string[] = [];
    const { requests } = planMetadataRequests({ missingIds: paperIds });
    await Promise.all(requests.filter(request => request.source === 'saved').map(async (request) => {
      const snapshot = await patientRead(() => getDocs(query(
        collection(db, 'users', uid, 'savedPapers'),
        where(documentId(), 'in', request.paperIds.map(encodeFirestoreDocId)),
      )), { attempts: 1, ms: READ_MS, label: 'list papers prefetch' });
      snapshot.forEach((item) => {
        const paperId = decodeFirestoreDocId(item.id);
        papers[paperId] = paperFromMetadataDoc('saved', paperId, item.data());
      });
      answered.push(...answeredIds(request.paperIds, snapshot.docs.map(item => decodeFirestoreDocId(item.id)), snapshot.metadata.fromCache));
    }));
    return { papers, answered };
  },
  currentUid: () => auth.currentUser?.uid,
};

/** The account's lists with `list` in place of the one with its id, or added after them. */
function withList(lists: OwnList[], list: OwnList) {
  return lists.some(held => held.id === list.id)
    ? lists.map(held => (held.id === list.id ? list : held))
    : [...lists, list];
}

const inFlight = new Map<string, Promise<void>>();
/** When each list's last prefetch answered, so a pointer passing over it again reads nothing. */
const answeredAt = new Map<string, number>();

/**
 * Reads one of the account's lists and the saved copies of its first papers
 * into the session caches the lists page starts from (`ownListsCache`,
 * `listPapersCache`), so opening it paints the list at once instead of a wait.
 * For a list the reader is about to open: one the agent just wrote (`fresh`),
 * or one the pointer or the keyboard reached.
 *
 * Only an answer from the server goes in: a list the server does not hold, a
 * failed read or a cache-only answer changes nothing, and the page reads as
 * it always has. An answer that lands after the account changed is dropped.
 * Calls for the same list share one read while it runs, and a list read in the
 * last OWN_LISTS_FRESH_MS is not read again. A `fresh` call follows a write the
 * agent just made, so it reads after a read already running, which may have
 * been asked before that write, and it reads even a list read a moment ago.
 */
export function prefetchOwnList(uid: string, listId: string, { fresh = false, deps = firestoreDeps, now = Date.now }: { fresh?: boolean; deps?: OwnListPrefetchDeps; now?: () => number } = {}): Promise<void> {
  const key = `${uid}\n${listId}`;
  const running = inFlight.get(key);
  if (running) return fresh ? running.then(() => prefetchOwnList(uid, listId, { fresh, deps, now })) : running;
  const read = answeredAt.get(key);
  if (!fresh && read !== undefined && now() - read < OWN_LISTS_FRESH_MS) return Promise.resolve();
  const work = (async () => {
    const recent = !fresh && ownListsAreFresh(uid, now()) ? ownListsCache.get(uid)?.find(list => list.id === listId) : undefined;
    const list = recent ?? await deps.readList(uid, listId);
    if (!list || deps.currentUid() !== uid) return;
    answeredAt.set(key, now());
    // A session with no copy of the lists keeps none: the page reads them all.
    const held = ownListsCache.get(uid);
    if (held && !recent) reviseOwnLists(uid, withList(held, list));
    const copies = readListPapers(uid) ?? {};
    const wanted = (list.paperIds ?? [])
      .filter((paperId): paperId is string => typeof paperId === 'string' && paperId !== '')
      .filter(paperId => listPaperNeedsRead([copies[paperId]], savedAnswered(uid, paperId)))
      .slice(0, PREFETCH_PAPERS);
    if (wanted.length === 0) return;
    const { papers, answered } = await deps.readSavedCopies(uid, wanted);
    if (deps.currentUid() !== uid) return;
    if (Object.keys(papers).length > 0) rememberListPapers(uid, papers, 'saved');
    rememberSavedAnswers(uid, answered);
  })().catch(() => undefined).finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}
