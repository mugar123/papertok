import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

test('the browser rotates through 50 create-only slots and submits only writes that succeed', async t => {
  const firestoreAndWorker = `
    export const auth = { currentUser: { uid: 'alice', emailVerified: true } };
    export const db = {};
    export const doc = (_, ...parts) => parts.join('/');
    export const getDoc = async () => ({ data: () => undefined });
    export const serverTimestamp = () => 'server-time';
    export const writes = [];
    export const deletes = [];
    export const receipts = new Map();
    export const submissions = [];
    export async function setDoc(path, data) {
      writes.push(path);
      if (receipts.has(path)) throw new Error('slot is occupied');
      receipts.set(path, data);
    }
    export async function deleteDoc(path) { deletes.push(path); receipts.delete(path); }
    export const workerSourceUrl = path => 'https://worker.test' + path;
    export async function authenticatedWorkerFetch(url, options, _, uid) {
      submissions.push({ url, uid, ...JSON.parse(options.body) });
    }
  `;
  const url = 'data:text/javascript,' + encodeURIComponent(firestoreAndWorker);
  const firebase = new URL('firebase.ts', import.meta.url).href;
  const workerApi = new URL('worker-api-client.ts', import.meta.url).href;
  const stub = { url, shortCircuit: true };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'firebase/firestore') return stub;
      const resolved = next(specifier, context);
      return resolved.url === firebase || resolved.url === workerApi ? stub : resolved;
    },
  });
  t.after(() => { hooks.deregister(); });
  t.mock.method(Math, 'random', () => 0.98);
  t.mock.method(Date, 'now', () => Date.parse('2026-12-09T12:00:00Z'));
  const { submitAuthorSave } = await import('./author-metrics-service.ts');
  const { writes, deletes, receipts, submissions } = await import(url) as {
    writes: string[];
    deletes: string[];
    receipts: Map<string, { paperId: string; savedAt: string; expiresAt: Date }>;
    submissions: Array<{ url: string; uid: string; receipt: string; paperId: string }>;
  };

  for (let index = 0; index < 51; index += 1) submitAuthorSave('alice', `openalex:W${index + 1}`);
  await setImmediate();
  assert.equal(receipts.size, 50);
  assert.equal(submissions.length, 50);
  assert.equal(writes.length, 51);
  assert.equal(writes[0], 'users/alice/authorMetricReceipts/slot-49');
  assert.equal(writes[1], 'users/alice/authorMetricReceipts/slot-00');
  assert.equal(writes[50], 'users/alice/authorMetricReceipts/slot-49');
  assert.deepEqual(submissions[0], {
    url: 'https://worker.test/author-metrics/save', uid: 'alice', receipt: 'slot-49', paperId: 'openalex:W1',
  });
  assert.deepEqual(receipts.get(writes[0]), {
    paperId: 'openalex:W1', savedAt: 'server-time', expiresAt: new Date('2026-12-09T12:05:00Z'),
  });
  assert.deepEqual(deletes, []);
});
