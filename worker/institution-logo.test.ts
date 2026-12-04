import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { WorkerEnv } from './env.ts';
import type { LedgerTransaction } from './ledger-storage.ts';
import type { TestGlobals, TestNamespace } from './test-types.ts';
import { RequestQuotaLedger } from './request-quota-ledger.ts';
import reportApi from './index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function harness(t: TestContext, answer: () => Response = () => new Response(PNG, { headers: { 'content-type': 'image/png' } })) {
  const values = new Map<string, unknown>();
  let pending = Promise.resolve();
  const transaction: LedgerTransaction = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    put: (key, value) => values.set(key, value),
    delete: key => values.delete(key),
  };
  const ledger = new RequestQuotaLedger({ storage: {
    transaction: <T>(callback: (tx: LedgerTransaction) => Promise<T>) => {
      const result = pending.then(() => callback(transaction));
      pending = result.then(() => undefined, () => undefined);
      return result;
    },
    getAlarm: async () => null,
    setAlarm: async () => undefined,
    deleteAll: async () => values.clear(),
  } });
  const namespace: TestNamespace = { idFromName: name => name, get: () => ({ fetch: (url, init) => ledger.fetch(new Request(String(url), init)) }) };
  const env: WorkerEnv = {
    REQUEST_QUOTA_LEDGER: namespace as Env['REQUEST_QUOTA_LEDGER'],
    PDF_RATE_LIMIT_SECRET: 'test-only-logo-rate-limit-key-32-bytes',
  };
  const stored = new Map<string, Response>();
  const globals = globalThis as TestGlobals;
  const previousCaches = globals.caches;
  globals.caches = { default: {
    match: async (key: Request) => stored.get(key.url)?.clone(),
    put: async (key: Request, response: Response) => { stored.set(key.url, response); },
  } };
  t.after(() => {
    if (previousCaches) globals.caches = previousCaches;
    else delete globals.caches;
  });
  const upstream: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    upstream.push(String(input));
    return answer();
  });
  const ask = (domain: string, headers: Record<string, string> = { origin: 'https://papertok.app' }) => reportApi.fetch(
    new Request(`https://api.papertok.app/institution-logo?domain=${encodeURIComponent(domain)}`, { headers: { 'cf-connecting-ip': '192.0.2.1', ...headers } }), env,
  );
  return { ask, upstream };
}

test('an institution logo is fetched once from the favicon service and then served from the cache', async t => {
  const h = harness(t);
  const first = await h.ask('www.CMU.edu');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/png');
  assert.equal(first.headers.get('access-control-allow-origin'), 'https://papertok.app');
  assert.deepEqual(h.upstream, ['https://www.google.com/s2/favicons?domain=cmu.edu&sz=128']);
  assert.equal((await h.ask('cmu.edu')).status, 200);
  assert.equal(h.upstream.length, 1);
});

test('a domain without an icon answers 404 and is not asked again', async t => {
  const h = harness(t, () => new Response(PNG, { status: 404, headers: { 'content-type': 'image/png' } }));
  assert.equal((await h.ask('no-icon.example.org')).status, 404);
  assert.equal((await h.ask('no-icon.example.org')).status, 404);
  assert.equal(h.upstream.length, 1);
});

test('only a hostname from an allowed origin is fetched', async t => {
  const h = harness(t);
  for (const domain of ['http://evil.example/x', '127.0.0.1', 'localhost', 'a b.com', '']) {
    assert.equal((await h.ask(domain)).status, 400, domain);
  }
  assert.equal((await h.ask('cmu.edu', {})).status, 403);
  assert.equal((await h.ask('cmu.edu', { origin: 'https://evil.example' })).status, 403);
  assert.equal(h.upstream.length, 0);
});

for (const failure of [
  { status: 429, type: 'text/plain', body: 'Rate limited' },
  { status: 403, type: 'text/plain', body: 'Forbidden' },
  { status: 503, type: 'text/plain', body: 'Unavailable' },
  { status: 200, type: 'text/html', body: '<html>Unavailable</html>' },
  { status: 200, type: 'image/png', body: new Uint8Array(100_001) },
]) {
  test(`an upstream ${failure.status} ${failure.type} failure is not cached as a missing icon`, async t => {
    let recovered = false;
    const h = harness(t, () => recovered
      ? new Response(PNG, { headers: { 'content-type': 'image/png' } })
      : new Response(failure.body, { status: failure.status, headers: { 'content-type': failure.type, 'retry-after': '30' } }));
    const first = await h.ask('cmu.edu');
    assert.equal(first.status, 502);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.equal(first.headers.get('retry-after'), '30');
    recovered = true;
    const next = await h.ask('cmu.edu');
    assert.equal(next.status, 200);
    assert.deepEqual(new Uint8Array(await next.arrayBuffer()), PNG);
    assert.equal(h.upstream.length, 2);
    assert.equal((await h.ask('cmu.edu')).status, 200);
    assert.equal(h.upstream.length, 2, 'the recovered icon is cached');
  });
}
