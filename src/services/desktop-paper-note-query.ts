import { collection, documentId, getDocs, limit, or, query, where } from 'firebase/firestore/lite';
import type { Paper } from '../models/paper.ts';
import { encodeInteractionDocId } from '../utils/interaction-doc-id.ts';
import { storedIdentityKeys } from '../utils/interaction-aliases.ts';
import { FIRESTORE_IN_FILTER_MAX } from '../utils/firestore-limits.ts';
import { planLibraryBatches } from '../utils/list-paper-metadata-plan.ts';
import { desktopDb } from './desktop-library-query.ts';

const MAX_ALIAS_MATCHES = 8;

export async function matchingDocuments(owner: string, paper: Partial<Paper>, id: string, identities: string[]) {
  const names = storedIdentityKeys([id, ...identities]);
  const aliases = [];
  for (const key of identities) {
    if (key.startsWith('doi:') || key.startsWith('arxiv:')) {
      const value = key.slice(key.indexOf(':') + 1);
      const isDoi = key.startsWith('doi:');
      const values = [...new Set([value, (isDoi ? paper.doi : paper.arxivId) || value])];
      aliases.push(where(isDoi ? 'paper.doi' : 'paper.arxivId', 'in', values));
    }
  }
  // Firestore cannot plan an OR across document names and indexed paper fields.
  const { batches, unfetchable } = planLibraryBatches(names.map(encodeInteractionDocId), FIRESTORE_IN_FILTER_MAX);
  if (unfetchable.length) throw new Error('Invalid interaction document name');

  const interactions = collection(desktopDb, 'users', owner, 'interactions');
  const ceiling = limit(MAX_ALIAS_MATCHES + 1);
  const queries = batches.map(batch => query(interactions, where(documentId(), 'in', batch), ceiling));
  if (aliases.length) queries.push(query(interactions, or(...aliases), ceiling));
  const snapshots = await Promise.all(queries.map(q => getDocs(q)));

  const docs = new Map(snapshots.flatMap(snapshot => snapshot.docs.map(doc => [doc.id, doc] as const)));
  if (docs.size > MAX_ALIAS_MATCHES) throw new Error('Too many interaction records match this paper');
  // Keep Firestore's UTF-8 document-name order when several aliases own a note.
  const encoder = new TextEncoder();
  return [...docs.values()].sort((a, b) => {
    const left = encoder.encode(a.id);
    const right = encoder.encode(b.id);
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] !== right[i]) return left[i] - right[i];
    }
    return left.length - right.length;
  });
}
