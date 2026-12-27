import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, getFirestore, limit, query, startAfter, where } from 'firebase/firestore/lite';
import { settleWithin } from '../utils/async-timing.ts';
import { DEFAULT_READ_TIMEOUT_MS, ReadTimedOutError } from '../utils/bounded-read.ts';
import { decodeInteractionDocId } from '../utils/interaction-doc-id.ts';
import type { InteractionDocument } from '../utils/interaction-profile.ts';
import app from './firebase.ts';

// These one-shot reads can reach Firestore while the listen stream reconnects.
export const desktopDb = getFirestore(app);
if (import.meta.env?.MODE === 'emulators') connectFirestoreEmulator(desktopDb, '127.0.0.1', 8080);

export function readLinkedList(uid: string, id: string) {
  return getDoc(doc(desktopDb, 'users', uid, 'lists', id));
}

export async function readLaterRecords(uid: string, onPage: (rows: InteractionDocument[]) => void) {
  const pageSize = 200;
  // A snapshot cursor already uses Firestore's default document key order.
  const marked = query(collection(desktopDb, 'users', uid, 'interactions'), where('readLater', '==', true), limit(pageSize));
  const records: InteractionDocument[] = [];
  const deadline = performance.now() + 2 * DEFAULT_READ_TIMEOUT_MS;
  let page = marked;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new ReadTimedOutError('Read later');
    // Keep one deadline for the whole list. A slow page can use the time
    // left by faster ones, and the pages already returned stay readable.
    const result = await settleWithin(getDocs(page), remaining);
    if (result.status === 'timed_out') throw new ReadTimedOutError('Read later');
    if (result.status === 'rejected') throw result.reason;
    const { docs } = result.value;
    const rows = docs.map(item => ({ id: decodeInteractionDocId(item.id), data: item.data() }));
    records.push(...rows);
    if (docs.length < pageSize) return { records, fromCache: false };
    onPage(rows);
    page = query(marked, startAfter(docs[docs.length - 1]));
  }
}
