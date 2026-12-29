import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import worker from './index.ts';
import { routeForLog } from './router.ts';
import { fakeIdToken } from '../src/test-support/firebase-id-token.ts';
import { PAPER_STORE_PING_CRON, reserveFeedRequest } from './paper-store.ts';
import { resetAccessTokenCache } from './firebase-service-account.ts';
import { testD1 } from './test-support/sqlite-d1.ts';
import type { WorkerEnv } from './env.ts';
import type { TestGlobals, TestNamespace } from './test-types.ts';
import type { runEmailNotificationSchedule } from './email-notifications.ts';
type ScheduleSummary = Awaited<ReturnType<typeof runEmailNotificationSchedule>>;

const ORIGIN = 'http://localhost:5173';
const request = (path: string, method = 'GET', origin = ORIGIN) => new Request(`https://api.papertok.test${path}`, {
  method,
  headers: origin ? { origin } : {},
});

for (const path of ['/missing', '/share/paper/missing', '/account/delete', '/related', '/notifications/unsubscribe', '/notifications/opt-in', '/author-portrait', '/author-portrait/photo']) {
  test(`OPTIONS ${path} runs before route access checks`, async () => {
    const response = await worker.fetch(request(path, 'OPTIONS'), {});
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(response.headers.get('vary'), 'Origin');
    assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE, OPTIONS');
    assert.equal(response.headers.get('access-control-allow-headers'), 'authorization, content-type');
    assert.equal(response.headers.get('access-control-max-age'), '86400');
  });
}

test('a disallowed preflight still returns 204 without granting CORS', async () => {
  const response = await worker.fetch(request('/account/delete', 'OPTIONS', 'https://other.example'), {});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('the digest visit route rejects unsupported methods, foreign origins and unauthenticated writes', async () => {
  const path = '/notifications/visit';
  const foreign = await worker.fetch(request(path, 'POST', 'https://other.example'), {});
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);

  const wrongMethod = await worker.fetch(request(path), {});
  assert.equal(wrongMethod.status, 405);
  assert.deepEqual(await wrongMethod.json(), { code: 'EMAIL_METHOD_NOT_ALLOWED' });

  const anonymous = await worker.fetch(request(path, 'POST'), {});
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { code: 'EMAIL_AUTH_REQUIRED' });
  assert.equal(anonymous.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(anonymous.headers.get('cache-control'), 'no-store');
});

test('unknown paths preserve GET 404 and other-method 405 with allowed-origin CORS', async () => {
  for (const method of ['GET', 'POST', 'HEAD']) {
    const response = await worker.fetch(request('/missing', method), {});
    assert.equal(response.status, method === 'GET' ? 404 : 405);
    assert.deepEqual(await response.json(), { error: method === 'GET' ? 'Not found' : 'Method not allowed' });
    assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('the public configuration health route does not become origin-gated', async () => {
  const response = await worker.fetch(request('/health', 'GET', 'https://other.example'), {});
  assert.equal(response.status, 200);
  assert.equal((await response.json<{ ok: boolean }>()).ok, true);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('/health names the deployed version by id and tag only', async () => {
  const versionOf = async (env: WorkerEnv) => (await (await worker.fetch(request('/health'), env)).json<{ version: { id: string; tag: string | null } | null }>()).version;
  const metadata = { id: '0f6c2a51-6b0e-4f3d-9d6a-2c1e8f7b4a90', tag: 'd162b083', timestamp: '2026-10-16T09:00:00.000Z' };

  assert.deepEqual(await versionOf({ CF_VERSION_METADATA: metadata }), { id: metadata.id, tag: 'd162b083' });
  assert.deepEqual(await versionOf({ CF_VERSION_METADATA: { ...metadata, tag: '' } }), { id: metadata.id, tag: null });
  assert.equal(await versionOf({}), null);
});

async function warningsDuring(callback: () => Promise<void>) {
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    await callback();
  } finally {
    console.warn = originalWarn;
  }
  return warnings;
}

const failureLines = (warnings: unknown[][]) => warnings.map(args => {
  assert.equal(args.length, 1);
  const [line] = args;
  assert.ok(typeof line === 'string');
  return JSON.parse(line);
});

test('a relayed refusal leaves one log line with the route and status, without the id or the query', async () => {
  const originalFetch = globalThis.fetch;
  const originalCaches = (globalThis as TestGlobals).caches;
  globalThis.fetch = async () => new Response('{"error":"Rate limit exceeded"}', { status: 429 });
  (globalThis as TestGlobals).caches = { default: { match: async () => null, put: async () => undefined } };
  let response: Response | undefined;
  let warnings: unknown[][];
  try {
    warnings = await warningsDuring(async () => {
      // A lookup by id is counted against its caller, so it needs one.
      const lookup = request('/openalex/works/W2741809807?search=my+private+question');
      lookup.headers.set('cf-connecting-ip', '192.0.2.1');
      response = await worker.fetch(lookup, {
        PDF_RATE_LIMIT_SECRET: 'test-only-pdf-rate-limit-key-32-bytes',
        REQUEST_QUOTA_LEDGER: {
          idFromName: ((): unknown => 'quota-id') as TestNamespace['idFromName'],
          get: ((): Pick<DurableObjectStub, 'fetch'> => ({ fetch: async () => new Response(JSON.stringify({ accepted: true })) })) as TestNamespace['get'],
        } as WorkerEnv['REQUEST_QUOTA_LEDGER'],
      });
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCaches === undefined) delete (globalThis as TestGlobals).caches;
    else (globalThis as TestGlobals).caches = originalCaches;
  }

  assert.equal(response?.status, 429);
  assert.deepEqual(failureLines(warnings), [{ route: '/openalex/works', status: 429 }]);
});

test('an unsubscribe failure is logged without its token', async () => {
  const path = '/notifications/unsubscribe?token=abcdefghijklmnop0123';
  let response: Response | undefined;
  const warnings = await warningsDuring(async () => {
    response = await worker.fetch(request(path), {});
  });

  assert.equal(response?.status, 503);
  assert.deepEqual(failureLines(warnings), [{ route: '/notifications/unsubscribe', status: 503 }]);
});

test('an uncaught throw is logged as the 500 the reader gets, and still thrown', async () => {
  const path = '/notifications/unsubscribe?token=abcdefghijklmnop0123';
  const warnings = await warningsDuring(async () => {
    await assert.rejects(
      worker.fetch(request(path), {
        NOTIFICATION_STORE: { get: async () => { throw new Error('KV unavailable'); } } as KVNamespace & { get(): Promise<never> },
      }),
      /KV unavailable/,
    );
  });

  assert.deepEqual(failureLines(warnings), [{ route: '/notifications/unsubscribe', status: 500 }]);
});

test('answers below 500 other than 429 leave no log line', async () => {
  const statuses: number[] = [];
  const warnings = await warningsDuring(async () => {
    for (const path of ['/health', '/missing', '/openalex/secrets']) {
      statuses.push((await worker.fetch(request(path), {})).status);
    }
  });

  assert.deepEqual(statuses, [200, 404, 400]);
  assert.deepEqual(warnings, []);
});

test('the logged route keeps only the fixed part of the path', () => {
  const cases = {
    '/openalex/works/W2741809807': '/openalex/works',
    '/openalex/works/doi:10.1038/nature12373': '/openalex/works',
    '/openalex/W2741809807': '/openalex',
    '/share/paper/arxiv%3A2609.28470': '/share',
    '/share/list/x7Kq2mPz': '/share',
    '/notifications/unsubscribe': '/notifications/unsubscribe',
    '/sources/s2': '/sources/s2',
    '/citation-graph': '/citation-graph',
    '/health': '/health',
    '/health/openalex': '/health/openalex',
    '/health/openalex/budget': '/health/openalex/budget',
    '/10.1038/nature12373': '/',
    '/203.0.113.7': '/',
  };
  for (const [pathname, route] of Object.entries(cases)) {
    assert.equal(routeForLog(pathname), route, pathname);
  }
});

for (const method of ['GET', 'POST']) {
  test(`unsubscribe ${method} bypasses the notification Origin gate and stays HTML`, async () => {
    const response = await worker.fetch(request('/notifications/unsubscribe', method, 'https://other.example'), {
      NOTIFICATION_STORE: { get: async () => null } as KVNamespace & { get(): Promise<null> },
    });
    assert.equal(response.status, 400);
    assert.match(response.headers.get('content-type')!, /^text\/html/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.match(await response.text(), /<html lang="en">/);
  });
}

test('the ORCID routes refuse an Origin that is not ours and say when no ORCID client is set up', async () => {
  for (const path of ['/orcid/connect', '/orcid/complete', '/orcid/disconnect']) {
    const foreign = await worker.fetch(request(path, 'POST', 'https://other.example'), {});
    assert.equal(foreign.status, 403, path);
    assert.deepEqual(await foreign.json(), { code: 'ORIGIN_NOT_ALLOWED' });

    const unconfigured = await worker.fetch(request(path, 'POST'), {});
    assert.equal(unconfigured.status, 503, path);
    assert.deepEqual(await unconfigured.json(), { code: 'ORCID_NOT_CONFIGURED' });
    assert.equal(unconfigured.headers.get('cache-control'), 'no-store');
    assert.equal(unconfigured.headers.get('access-control-allow-origin'), ORIGIN);
  }
});

test('unsubscribe PUT still goes through the notification Origin gate', async () => {
  const response = await worker.fetch(request('/notifications/unsubscribe', 'PUT', 'https://other.example'), {});
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: 'EMAIL_ORIGIN_NOT_ALLOWED' });
});

for (const path of ['/related', '/citation-graph', '/sources/core', '/sources/physics', '/sources/scopus']) {
  test(`${path} requires identity before validating a query or reading the cache`, async () => {
    const response = await worker.fetch(request(path), { FIREBASE_WEB_API_KEY: 'test-key' });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { code: 'AUTH_REQUIRED' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
  });
}

test('the scheduled entry point passes the event time and keeps the job alive with waitUntil', async () => {
  const jobs: Promise<ScheduleSummary>[] = [];
  const saved: Array<{ key: string; value: ScheduleSummary }> = [];
  const scheduledTime = Date.parse('2026-10-13T07:20:00Z');
  await worker.scheduled({ scheduledTime }, {
    NOTIFICATION_STORE: { put: async (key: string, value: string) => saved.push({ key, value: JSON.parse(value) }) } as KVNamespace & { put(key: string, value: string): Promise<number> },
  }, { waitUntil: job => jobs.push(job) });
  assert.equal(jobs.length, 1);
  const [summary] = await Promise.all(jobs);
  assert.equal(summary.scheduledAt, '2026-10-13T07:20:00.000Z');
  assert.equal(summary.disabled, true);
  assert.equal(summary.sent, 0);
  assert.ok(saved.some(({ value }) => value.scheduledAt === '2026-10-13T07:20:00.000Z'));
});

// The paper store's D1 with its migrations, counting the statements it runs;
// `onStatement` runs as each one starts.
function countingPaperStore(onStatement = () => {}) {
  const { binding } = testD1();
  const store = { statements: 0 };
  const counted = <Result>(execute: () => Promise<Result>) => {
    store.statements += 1;
    onStatement();
    return execute();
  };
  const PAPER_STORE = {
    prepare(sql: string) {
      const statement = binding.prepare(sql);
      return { first: () => counted(() => statement.first()), all: () => counted(() => statement.all()), run: () => counted(() => statement.run()) };
    },
  } as unknown as D1Database;
  return { store, PAPER_STORE };
}

function consoleLines(t: TestContext) {
  const lines: unknown[][] = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, level, (...args: unknown[]) => { lines.push(args); });
  return lines;
}

const minute = { scheduledTime: Date.parse('2026-10-31T21:43:00Z'), cron: PAPER_STORE_PING_CRON };

test('configured photo cleanup uses the minute cron every ten minutes and leaves the paper ping running', async t => {
  resetAccessTokenCache();
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const key = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  assert.ok(key instanceof ArrayBuffer);
  const { store, PAPER_STORE } = countingPaperStore();
  let queries = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (input === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'test-token', expires_in: 3600 });
    assert.ok(input.endsWith('/documents:runQuery'));
    const body = JSON.parse(String(init?.body));
    assert.equal(body.structuredQuery.from[0].collectionId, 'authorPortraitUploads');
    queries++;
    return Response.json([]);
  });
  const env = { PAPER_STORE, AUTHOR_PORTRAITS: {} as R2Bucket,
    FIREBASE_PROJECT_ID: 'portrait-schedule-test', FIREBASE_SERVICE_ACCOUNT_EMAIL: 'worker@portrait-schedule-test.iam.gserviceaccount.com',
    FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${Buffer.from(key).toString('base64')}\n-----END PRIVATE KEY-----` };
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (job: Promise<unknown>) => { pending.push(job); } };
  await worker.scheduled(minute, env, context);
  assert.equal(queries, 0);
  await worker.scheduled({ ...minute, scheduledTime: Date.parse('2026-10-31T21:50:00Z') }, env, context);
  await Promise.all(pending);
  assert.equal(queries, 1);
  assert.equal(store.statements, 2);
  assert.equal(pending.length, 1);
});

test('portrait metadata routing preserves unconfigured, validation and method responses', async () => {
  const path = '/author-portrait?orcid=0000-0001-6128-3356';
  const response = await worker.fetch(request(path), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { portrait: null, status: 'not-configured' });
  assert.equal((await worker.fetch(request('/author-portrait?orcid=invalid'), {})).status, 400);
  assert.equal((await worker.fetch(request(path, 'POST'), {})).status, 405);
  assert.equal((await worker.fetch(request(path, 'GET', 'https://other.example'), {})).status, 403);
});

test('the minute cron runs one statement on the paper store, no other job and no log line', async t => {
  const lines = consoleLines(t);
  const { store, PAPER_STORE } = countingPaperStore();
  const notifications: string[] = [];
  const NOTIFICATION_STORE = Object.fromEntries(['get', 'put', 'list', 'delete'].map(method => [method, async () => {
    notifications.push(method);
    return method === 'list' ? { keys: [], list_complete: true } : null;
  }])) as unknown as KVNamespace;
  const harvests: unknown[] = [];
  const PAPER_HARVEST = { create: async (options: unknown) => { harvests.push(options); } } as unknown as WorkerEnv['PAPER_HARVEST'];
  const jobs: Promise<unknown>[] = [];
  await worker.scheduled(minute, { PAPER_STORE, NOTIFICATION_STORE, PAPER_HARVEST }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  assert.equal(store.statements, 1);
  assert.deepEqual(notifications, []);
  assert.deepEqual(harvests, []);
  assert.deepEqual(lines, []);
});

test('a paper store ping held past 2 s writes one line with its duration only', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T21:43:20Z') });
  const lines = consoleLines(t);
  const { PAPER_STORE } = countingPaperStore(() => t.mock.timers.tick(25_400));
  const jobs: Promise<unknown>[] = [];
  await worker.scheduled(minute, { PAPER_STORE }, { waitUntil: job => jobs.push(job) });
  await Promise.allSettled(jobs);
  assert.deepEqual(lines.map(args => args.map(arg => JSON.parse(String(arg)))), [[{ event: 'slow_paper_store_ping', totalMs: 25_400 }]]);
});

test('a paper store ping that fails fails the cron run instead of passing as a quiet minute', async t => {
  consoleLines(t);
  const PAPER_STORE = { prepare: () => ({ first: async () => { throw new Error('D1_ERROR: storage operation exceeded timeout'); } }) } as unknown as D1Database;
  const jobs: Promise<unknown>[] = [];
  await assert.rejects(worker.scheduled(minute, { PAPER_STORE }, { waitUntil: job => jobs.push(job) }), /D1_ERROR/);
  await Promise.allSettled(jobs);
});

function feedLedger(answer: () => Promise<Response> = async () => Response.json({ accepted: true })) {
  const calls: Array<{ periodKey: string; action: string; hint?: string }> = [];
  const binding = {
    idFromName: (name: string) => name,
    get: (name: string, options?: { locationHint?: string }) => ({
      fetch: async (_url: string, init: RequestInit) => {
        calls.push({ periodKey: name, action: (JSON.parse(String(init.body)) as { action: string }).action, hint: options?.locationHint });
        return answer();
      },
    }),
  } as unknown as WorkerEnv['REQUEST_QUOTA_LEDGER'];
  return { calls, binding };
}

test("the minute cron opens the next hour's feed ledger object in the hour's last minute, the object the hour's first page then reserves in", async t => {
  consoleLines(t);
  const ledger = feedLedger();
  const { PAPER_STORE } = countingPaperStore();
  const env = { PAPER_STORE, REQUEST_QUOTA_LEDGER: ledger.binding };
  const jobs: Promise<unknown>[] = [];
  const context = { waitUntil: (job: Promise<unknown>) => { jobs.push(job); } };
  await worker.scheduled(minute, env, context);
  await worker.scheduled({ ...minute, scheduledTime: Date.parse('2026-10-31T21:59:00Z') }, env, context);
  await Promise.all(jobs);
  assert.deepEqual(ledger.calls, [{ periodKey: 'store-feed:hour:2026-10-31T22', action: 'peek', hint: 'weur' }], 'one peek, only at :59, for 22:00-22:59');

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T22:00:05Z') });
  await reserveFeedRequest(env, 'reader-uid');
  assert.deepEqual(ledger.calls[1], { periodKey: 'store-feed:hour:2026-10-31T22', action: 'reserve', hint: 'weur' });
});

test("the minute cron at 23:59 on New Year's Eve opens the first hour of the next year", async t => {
  consoleLines(t);
  const ledger = feedLedger();
  const { PAPER_STORE } = countingPaperStore();
  const jobs: Promise<unknown>[] = [];
  await worker.scheduled({ ...minute, scheduledTime: Date.parse('2026-12-31T23:59:00Z') }, { PAPER_STORE, REQUEST_QUOTA_LEDGER: ledger.binding }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  assert.deepEqual(ledger.calls.map(call => call.periodKey), ['store-feed:hour:2027-01-01T00']);
});

test('a next-hour feed ledger that answers with an error code is logged, and the ping still runs', async t => {
  const lines = consoleLines(t);
  const ledger = feedLedger(async () => Response.json({ code: 'INVALID_REQUEST' }, { status: 400 }));
  const { store, PAPER_STORE } = countingPaperStore();
  const jobs: Promise<unknown>[] = [];
  await worker.scheduled({ ...minute, scheduledTime: Date.parse('2026-10-31T21:59:00Z') }, { PAPER_STORE, REQUEST_QUOTA_LEDGER: ledger.binding }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  assert.equal(store.statements, 1, 'the ping ran');
  assert.match(String(lines.at(-1)?.[0]), /Next hour feed quota ledger did not open/);
});

test('a next-hour feed ledger that cannot be opened leaves the minute cron and its ping running', async t => {
  const lines = consoleLines(t);
  const ledger = feedLedger(async () => { throw new Error('Durable Object reset'); });
  const { store, PAPER_STORE } = countingPaperStore();
  const jobs: Promise<unknown>[] = [];
  await worker.scheduled({ ...minute, scheduledTime: Date.parse('2026-10-31T21:59:00Z') }, { PAPER_STORE, REQUEST_QUOTA_LEDGER: ledger.binding }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  assert.equal(store.statements, 1, 'the ping ran');
  assert.equal(ledger.calls.length, 1);
  assert.match(String(lines.at(-1)?.[0]), /Next hour feed quota ledger did not open/);
});

// Cloudflare hands the handler the expression as wrangler.toml spells it, and
// the handler runs the email schedule for any expression it does not know: a
// respelled ping cron would run that schedule every minute.
test('wrangler.toml triggers the paper store ping by the expression the handler dispatches', () => {
  const config = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const crons = /^crons\s*=\s*(\[[^\]\n]*\])/m.exec(config)?.[1];
  assert.ok(crons, 'wrangler.toml lists [triggers] crons');
  assert.ok((JSON.parse(crons) as string[]).includes(PAPER_STORE_PING_CRON));
});

for (const path of ['/recommendations', '/store/feed', '/lists/attribute']) {
  test(`retired route ${path} does not call a provider`, async () => {
    const response = await worker.fetch(new Request(`https://worker.test${path}`), {});
    assert.equal(response.status, 404);
  });
}

test('a handled feed refusal exposes only its version id to allowed browser origins', async () => {
  const metadata = { id: 'bc13c637-c9af-4b4e-92a2-c4b3e9380a57', tag: 'private-tag', timestamp: '2026-10-31T14:31:34Z' };
  const env = { CF_VERSION_METADATA: metadata, FIREBASE_WEB_API_KEY: 'test' };
  const response = await worker.fetch(request('/store/papers', 'POST'), env);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('x-papertok-worker-version'), 'bc13c637-c9af-4b4e-92a2-c4b3e9380a57');
  assert.equal(response.headers.get('access-control-expose-headers'), 'retry-after, x-papertok-worker-version');
  assert.deepEqual(await response.json(), { code: 'AUTH_REQUIRED' });
  const old = await worker.fetch(request('/store/papers', 'POST'), { FIREBASE_WEB_API_KEY: 'test' });
  assert.equal(old.headers.get('x-papertok-worker-version'), null);
  const disallowed = await worker.fetch(request('/store/papers', 'POST', 'https://other.example'), env);
  assert.equal(disallowed.status, 403);
  assert.equal(disallowed.headers.get('access-control-allow-origin'), null);
  assert.equal(disallowed.headers.get('access-control-expose-headers'), null);
});

test('the welcome opt-in route refuses a foreign origin, and its errors keep their status and code, uncached', async t => {
  const path = '/notifications/opt-in';
  const foreign = await worker.fetch(request(path, 'POST', 'https://other.example'), {});
  assert.equal(foreign.status, 403);
  assert.deepEqual(await foreign.json(), { code: 'EMAIL_ORIGIN_NOT_ALLOWED' });
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);

  // A signed-in reader whose body names no consent.
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    users: [{ localId: 'reader', email: 'reader@example.com', emailVerified: true }],
  })));
  const NOTIFICATION_STORE = Object.fromEntries(['get', 'put', 'list', 'delete'].map(method => [method, async () => {
    throw new Error(`the refused request reached KV ${method}`);
  }])) as unknown as KVNamespace;
  const refused = await worker.fetch(new Request(`https://api.papertok.test${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: `Bearer ${fakeIdToken()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ interests: ['cs.LG'] }),
  }), { FIREBASE_WEB_API_KEY: 'firebase-web-key', NOTIFICATION_STORE });

  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { code: 'EMAIL_INVALID_REQUEST' });
  assert.equal(refused.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(refused.headers.get('cache-control'), 'no-store');
});
