import type { FirestoreData, FirestoreWrite, QueryOptions } from '../firestore-admin.ts';
import assert from 'node:assert/strict';
import { decodeFields, FirestoreAdminError } from '../firestore-admin.ts';

export const PROJECT_ID = 'papertok-168df';

function pathFromName(name: string) {
  const marker = '/documents/';
  const index = String(name).indexOf(marker);
  return name.slice(index + marker.length);
}

export function memoryAdmin<Documents extends Record<string, FirestoreData>>(seed?: Documents) {
  const documents: Record<string, FirestoreData> = { ...seed };
  const commits: FirestoreWrite[][] = [];
  return {
    documents: documents as Documents & Record<string, FirestoreData>,
    commits,
    projectId: PROJECT_ID,
    name: (segments: string[]) => `projects/${PROJECT_ID}/databases/(default)/documents/${segments.join('/')}`,
    async getDocument<T extends object = FirestoreData, Meta extends boolean = false>(segments: string[], { withMeta }: { withMeta?: Meta } = {}) {
      const data = documents[segments.join('/')];
      return (data ? withMeta ? { data, updateTime: 'current' } : data : null) as (Meta extends true ? { data: T; updateTime?: string } : T) | null;
    },
    async runQuery<T extends object = FirestoreData>({
      parentSegments = [],
      collectionId,
      where: whereFilter,
      allDescendants = false,
      limit: pageSize,
    }: QueryOptions = {}) {
      const rows = [];
      for (const [key, data] of Object.entries(documents)) {
        const path = key.split('/');
        if (allDescendants) {
          if (path.length < 2 || path[path.length - 2] !== collectionId) continue;
        } else if (parentSegments.length > 0) {
          const prefix = `${parentSegments.join('/')}/${collectionId}/`;
          if (!key.startsWith(prefix)) continue;
          if (key.slice(prefix.length).includes('/')) continue;
        } else if (path[0] !== collectionId || path.length !== 2) {
          continue;
        }
        if (whereFilter?.field && data?.[whereFilter.field] !== whereFilter.value) continue;
        rows.push({ id: path[path.length - 1], data, path });
      }
      return rows.slice(0, pageSize) as Array<{ id: string; path: string[]; data: T }>;
    },
    async commit(writes: FirestoreWrite[]) {
      commits.push(writes);
      for (const write of writes) {
        if (write.delete) {
          delete documents[pathFromName(write.delete)];
          continue;
        }
        assert.ok(write.update?.name, 'A Firestore write must delete or update a document');
        const key = pathFromName(write.update.name);
        if (write.currentDocument?.exists === true && documents[key] == null) {
          throw new FirestoreAdminError('FIRESTORE_PRECONDITION_FAILED', 409, 'NOT_FOUND');
        }
        if (write.currentDocument?.exists === false && documents[key] != null) {
          throw new FirestoreAdminError('FIRESTORE_PRECONDITION_FAILED', 409, 'ALREADY_EXISTS');
        }
        const patch = decodeFields(write.update.fields);
        if (write.updateMask) {
          const next = { ...(documents[key] || {}) };
          for (const field of write.updateMask.fieldPaths) {
            if (field in patch) next[field] = patch[field];
            else delete next[field];
          }
          documents[key] = next;
        } else {
          documents[key] = patch;
        }
      }
    },
  };
}
