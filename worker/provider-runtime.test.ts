import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkerEnv } from './env.ts';
import type { TestGlobals } from './test-types.ts';
import { reserveInternalCall } from './provider-runtime.ts';
import { handleRelated, handleSemanticScholar } from './semantic-scholar.ts';
import { inMemoryQuotaLedger } from './test-support/quota-ledger.ts';

for (const preceding of ['/enrich/s2', '/sources/s2', '/related']) {
  test(`a cold related-paper request after ${preceding} respects the provider's rolling second`, async t => {
    let clock = 10_999;
    t.mock.method(Date, 'now', () => clock);
    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms = 0) => {
      clock += ms;
      return realSetTimeout(callback, 0);
    });
    const env: WorkerEnv = { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding };
    const originalCaches = (globalThis as TestGlobals).caches;
    (globalThis as TestGlobals).caches = {
      default: { match: async () => null, put: async () => {} },
    };
    let lastSent = -Infinity;
    const sentAt: number[] = [];
    t.mock.method(globalThis, 'fetch', () => {
      const now = Date.now();
      sentAt.push(now);
      if (now - lastSent < 1000) return Promise.resolve(new Response('Too Many Requests', { status: 429 }));
      lastSent = now;
      return Promise.resolve(Response.json({ recommendedPapers: [{ title: 'Related paper' }] }));
    });
    const related = (id: string) => handleRelated(new Request(`https://api.papertok.test/related?paper_id=ARXIV:${id}`), env, { uid: 'reader' });
    try {
      if (preceding === '/enrich/s2') {
        assert.equal(await reserveInternalCall(preceding, env), true);
        assert.equal((await fetch('https://api.semanticscholar.org/graph/v1/paper/batch')).status, 200);
      } else {
        const first = preceding === '/related' ? await related('2611.12345')
          : await handleSemanticScholar(new Request('https://api.papertok.test/sources/s2?q=robots'), env);
        assert.equal(first.status, 200);
      }
      clock += 1;
      const response = await related('2611.32683');
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { recommendedPapers: [{ title: 'Related paper' }] });
      assert.equal(sentAt.length, 2, 'one provider request per operation, with no retry needed');
      assert.ok(sentAt[1] - sentAt[0] >= 1000, 'requests in adjacent clock seconds must still be a second apart');
      assert.ok(sentAt[1] - sentAt[0] <= 2500, 'the existing queue budget still bounds the wait');
    } finally {
      if (originalCaches === undefined) delete (globalThis as TestGlobals).caches;
      else (globalThis as TestGlobals).caches = originalCaches;
    }
  });
}
