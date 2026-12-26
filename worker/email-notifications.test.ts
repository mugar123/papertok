type DigestUpstream = { openAlex: { total: number; byQuery: Record<string, number> }; emailsTo: Record<string, { html: string; text: string; subject: string; headers: Record<string, string> }>; hosts: string[] };
import type { WorkerEnv } from './env.ts';
import type { DigestPaper, Follow, Subscription } from './email-notifications.ts';
import test, { type TestContext } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { fakeIdToken } from '../src/test-support/firebase-id-token.ts';
import type { TestGlobals } from './test-types.ts';
import assert from 'node:assert/strict';
import { dribblingFetch, settleWithin, withStubbedFetch } from '../src/test-support/deadline-harness.ts';
import { inMemoryQuotaLedger } from './test-support/quota-ledger.ts';
import { inMemorySubscriptionStores } from './test-support/email-subscriptions.ts';
import { settleOnMockedClock } from './test-support/mocked-clock.ts';
import { testD1 } from './test-support/sqlite-d1.ts';
import { readOpenAlexBudget, reserveOpenAlexBudget } from './provider-runtime.ts';
import { encodeFields } from './firestore-admin.ts';
import { DIGEST_CONSENT_FIRST_FOLLOW, DIGEST_CONSENT_FROM_SIGNUP } from '../src/utils/digest-consent.ts';
import {
  emailNotificationInternals,
  checkEmailProviderHealth,
  getEmailScheduleHealth,
  handleEmailNotificationRequest,
  handleEmailReactivationRequest,
  handleEmailUnsubscribe,
  endEmailSubscription,
  purgeEmailSubscription,
  runEmailNotificationSchedule,
} from './email-notifications.ts';

const {
  fetchDigestSource,
  fetchOpenAlexDigestPayload,
  fetchWithDeadline,
  buildDeliveryReservationId,
  buildProviderIdempotencyKey,
  buildResendIdempotencyKey,
  collectDigestPapers,
  configuredEmailProvider,
  sanitizeFollow,
  sanitizePreferences,
  topicSearchQuery,
  fetchOpenAlexUpdates,
  mergePapers,
  arxivCategoriesForFollow,
  parseArxivDigestFeed,
  selectDigestPapers,
  isSubscriptionDue,
  isSubscriptionCalendarDue,
  saveSubscription,
  startDigestOptIn,
  loadSubscriptionWithState,
  resendSendErrorCode,
  renderScientificHtml,
  renderDigest,
  digestFollowsForWindow,
  providerOutcomeDefinitelyRejected,
  deliveryLedgerPrefix,
  deliveryStatePrefix,
  scheduleHistoryPrefix,
  scheduleCursorKey,
  scheduleStatusKey,
} = emailNotificationInternals;

function stubFetch(response: Response|PromiseLike<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response;
  return () => { globalThis.fetch = original; };
}

function jsonResponse(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async <T>() => body as T,
    text: async () => JSON.stringify(body),
  } as Response;
}

function textResponse(status: number, body: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => body,
  } as Response;
}

function createMemoryKv(entries: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(entries).map(([key, value]) => [
    key,
    typeof value === 'string' ? value : JSON.stringify(value),
  ]));

  // Each key's expiry in seconds since the epoch, as KV lists it, and the
  // `expirationTtl` of its last write. Nothing expires here on its own.
  const expirations = new Map<string, number>();
  const ttls = new Map<string, number>();
  return {
    values,
    expirations,
    ttls,
    async get(key: string, type?: string | { type?: string }) {
      const value = values.get(key);
      if (value === undefined) return null;
      return (typeof type === 'string' ? type : type?.type) === 'json' ? JSON.parse(value) : value;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      values.set(key, String(value));
      if (options?.expirationTtl) {
        expirations.set(key, Math.floor(Date.now() / 1000) + options.expirationTtl);
        ttls.set(key, options.expirationTtl);
      } else {
        expirations.delete(key);
        ttls.delete(key);
      }
    },
    async delete(key: string) {
      values.delete(key);
      expirations.delete(key);
      ttls.delete(key);
    },
    async list({ prefix = '', cursor, limit = 1_000 }: { prefix?: string; cursor?: string; limit?: number } = {}) {
      const matchingKeys = [...values.keys()].filter(key => key.startsWith(prefix)).sort();
      const start = Math.max(0, Number(cursor) || 0);
      const end = Math.min(matchingKeys.length, start + limit);
      return {
        keys: matchingKeys.slice(start, end).map(name => ({ name, ...(expirations.has(name) ? { expiration: expirations.get(name) } : {}) })),
        list_complete: end >= matchingKeys.length,
        ...(end < matchingKeys.length ? { cursor: String(end) } : {}),
      };
    },
  } as KVNamespace & { values: typeof values; expirations: typeof expirations; ttls: typeof ttls };
}

function digestFollow(canonicalId = 'A1', displayName = 'Ada Author'): Follow {
  return {
    type: 'author' as const,
    canonicalId,
    displayName,
    externalIds: {},
    metadata: { categoryIds: [] },
  };
}

function digestPaper({
  id = 'backlog-paper',
  published = '2026-08-06',
  matches = [digestFollow()],
  citationCount = 4,
} = {}) {
  return {
    id,
    doi: '',
    title: `Strong paper ${id}`,
    authors: ['Ada Lovelace'],
    published,
    journal: 'PaperTok Journal',
    citationCount,
    openAccess: true,
    url: `https://example.com/${id}`,
    matches,
  };
}

function digestSubscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    uid: 'reader-1',
    email: 'reader@example.com',
    enabled: true,
    frequency: 'daily',
    maxPapers: 5,
    unsubscribeToken: 'unsubscribe-token',
    follows: [digestFollow()],
    previewItems: [],
    sentPaperKeys: [],
    ...overrides,
  };
}

// The readers' subscription objects that go with one KV namespace, so every
// env a test builds around the same KV reaches the same objects.
const subscriptionStores = new WeakMap<object, WorkerEnv['EMAIL_SUBSCRIPTIONS']>();
function subscriptionsFor(kv: object) {
  if (!subscriptionStores.has(kv)) subscriptionStores.set(kv, inMemorySubscriptionStores());
  return subscriptionStores.get(kv);
}

async function callSubscriptionObject(kv: object, uid: string, payload: unknown) {
  const stores = subscriptionsFor(kv)!;
  const response = await stores.get(stores.idFromName(uid)).fetch('https://papertok.internal/email-subscription', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return response.json<{ version: number; subscription: Subscription | null }>();
}

// The record a reader's object holds, as the Worker stored it.
async function storedRecordOf(kv: object, subscriptionKey: string) {
  const uid = subscriptionKey.replace('notification:subscription:', '');
  return (await callSubscriptionObject(kv, uid, { action: 'read' })).subscription;
}

// Replaces a reader's record in their object, as a save from elsewhere would.
async function replaceStoredRecord(kv: object, record: Subscription) {
  const { version } = await callSubscriptionObject(kv, record.uid!, { action: 'read' });
  await callSubscriptionObject(kv, record.uid!, { action: 'write', expectedVersion: version, subscription: record });
}

function emailEnvironment(kv: KVNamespace): WorkerEnv {
  return {
    NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
    RESEND_API_KEY: 're_test',
    RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
    REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding,
    // Tests run the KV emulation of the delivery ledger, which production must
    // never fall back to silently.
    EMAIL_DELIVERY_LEDGER_FALLBACK: 'kv',
  };
}

// What the sender reads: the reader's object and its delivery state.
function storedSubscriptionWithState(kv: KVNamespace, subscriptionKey: string) {
  return loadSubscriptionWithState({ NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, subscriptionKey);
}

test('sanitizes notification preferences and followed entities', () => {
  // The digest is weekly for everyone: a client that still asks for daily
  // emails is stored as weekly.
  assert.deepEqual(sanitizePreferences({ enabled: true, frequency: 'daily', maxPapers: 10 }), {
    enabled: true,
    frequency: 'weekly',
    maxPapers: 10,
    language: 'en',
  });
  assert.equal(sanitizePreferences({ enabled: true }).frequency, 'weekly');
  assert.equal(sanitizePreferences({ language: 'en' }).language, 'en');
  // A legacy Spanish preference from an old client is stored as English.
  assert.equal(sanitizePreferences({ language: 'es' }).language, 'en');
  assert.deepEqual(sanitizeFollow({
    type: 'institution' as const,
    canonicalId: 'https://ror.org/02f40zc51',
    displayName: 'Leiden University',
    externalIds: { ror: 'https://ror.org/02f40zc51' },
  }), {
    type: 'institution' as const,
    canonicalId: '02f40zc51',
    displayName: 'Leiden University',
    externalIds: { ror: '02f40zc51' },
    metadata: { categoryIds: [] },
  });
});

test('round-trips bounded query-topic metadata and rejects malformed query ids', () => {
  assert.deepEqual(sanitizeFollow({
    type: 'topic' as const,
    canonicalId: 'query-1234abcd',
    displayName: 'Spatial transcriptomics',
    metadata: {
      query: 'Spatial transcriptomics',
      source: 'pubmed',
      categoryIds: ['bio.gen'],
      ignored: 'not persisted',
    },
  }), {
    type: 'topic' as const,
    canonicalId: 'query-1234abcd',
    displayName: 'Spatial transcriptomics',
    externalIds: {},
    metadata: {
      query: 'Spatial transcriptomics',
      source: 'pubmed',
      categoryIds: ['bio.gen'],
    },
  });
  assert.equal(sanitizeFollow({
    type: 'topic' as const,
    canonicalId: 'query-not-valid',
    displayName: 'query-not-valid',
  }), null);
});

test('uses stored query metadata before legacy display names and never uses a query id', () => {
  assert.equal(topicSearchQuery({
    canonicalId: 'query-1234abcd',
    displayName: 'Legacy display',
    metadata: { query: 'Stored scientific query' },
  }), 'Stored scientific query');
  assert.equal(topicSearchQuery({
    canonicalId: 'legacy-topic',
    displayName: 'Legacy display',
    metadata: {},
  }), 'Legacy display');
  assert.equal(topicSearchQuery({
    canonicalId: 'query-1234abcd',
    displayName: 'query-1234abcd',
    metadata: {},
  }), '');
});

test('relevance-filters query-topic OpenAlex results before attaching a match', async () => {
  const follow = {
    type: 'topic' as const,
    canonicalId: 'query-1234abcd',
    displayName: 'Legacy display',
    externalIds: {},
    metadata: { query: 'Spatial transcriptomics', source: 'pubmed', categoryIds: [] },
  };
  const originalFetch = globalThis.fetch;
  let requestedSearch = '';
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requestedSearch = url.searchParams.get('search') || '';
    return jsonResponse(200, {
      results: [
        {
          id: 'https://openalex.org/W1',
          display_name: 'A tissue atlas',
          publication_date: '2026-08-01',
          authorships: [{ author: { display_name: 'Ada Lovelace' } }],
          primary_location: { landing_page_url: 'https://example.com/relevant' },
          concepts: [{ display_name: 'Spatial transcriptomics' }],
        },
        {
          id: 'https://openalex.org/W2',
          display_name: 'Spatial statistics for urban mobility',
          publication_date: '2026-08-01',
          authorships: [{ author: { display_name: 'Grace Hopper' } }],
          primary_location: { landing_page_url: 'https://example.com/unrelated' },
          concepts: [{ display_name: 'Urban planning' }],
        },
      ],
    });
  };

  try {
    const papers = await fetchOpenAlexUpdates(follow, {}, Date.parse('2026-08-03T07:00:00Z'));
    assert.equal(requestedSearch, 'Spatial transcriptomics');
    assert.deepEqual(papers.map(paper => paper!.id), ['W1']);
    assert.equal(papers[0]!.matches[0].canonicalId, 'query-1234abcd');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function invertedIndex(text: string) {
  const index: Record<string, number[]> = {};
  text.split(' ').forEach((word, position) => {
    (index[word] ||= []).push(position);
  });
  return index;
}

test('an OpenAlex work carries its field and a usable abstract into the digest', async () => {
  const abstract = 'Sparse models train faster with learned optimisers than with hand-tuned schedules.';
  const restore = stubFetch(jsonResponse(200, {
    results: [
      {
        id: 'https://openalex.org/WFIELD',
        type: 'article',
        display_name: 'Learned optimisers for sparse models',
        publication_date: '2026-08-01',
        authorships: [{ author: { display_name: 'Ada Lovelace' } }],
        primary_location: { landing_page_url: 'https://example.com/field' },
        primary_topic: {
          display_name: 'Stochastic Gradient Optimization Techniques',
          field: { id: 'https://openalex.org/fields/17', display_name: 'Computer Science' },
        },
        abstract_inverted_index: invertedIndex(abstract),
      },
      {
        // Chemistry (field 16) is read by its field, not by the topic's name
        // ("Polymer ..."). And an editorial's inverted index is its body, not
        // an abstract.
        id: 'https://openalex.org/WNAMED',
        type: 'editorial',
        display_name: 'Polymer membranes for water',
        publication_date: '2026-08-01',
        authorships: [{ author: { display_name: 'Grace Hopper' } }],
        primary_location: { landing_page_url: 'https://example.com/named' },
        primary_topic: {
          display_name: 'Polymer Membranes for Desalination',
          field: { id: 'https://openalex.org/fields/16', display_name: 'Chemistry' },
        },
        abstract_inverted_index: invertedIndex(abstract),
      },
    ],
  }));

  try {
    const papers = await fetchOpenAlexUpdates(digestFollow(), {}, Date.parse('2026-08-03T07:00:00Z'));
    const byId = Object.fromEntries(papers.map(paper => [paper!.id, paper]));
    assert.equal(byId.WFIELD!.area, 'cs');
    assert.equal(byId.WFIELD!.abstract, abstract);
    assert.equal(byId.WNAMED!.area, 'chem');
    assert.equal('abstract' in byId.WNAMED!, false);
  } finally {
    restore();
  }
});

test('the app may name a paper\'s field, but only one the digest knows', async () => {
  const kv = createMemoryKv();
  const request = new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      follows: [digestFollow()],
      previewItems: [
        { id: 'known', title: 'Known field', area: 'bio' },
        { id: 'unknown', title: 'Unknown field', area: 'astrology' },
        { id: 'injected', title: 'Injected field', area: '<b>bio</b>' },
      ],
    }),
  });

  await saveSubscription(request, { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, {
    uid: 'field-reader',
    email: 'reader@example.com',
    displayName: 'Reader',
  });

  const stored = await storedRecordOf(kv, 'notification:subscription:field-reader');
  assert.deepEqual(stored!.previewItems!.map(paper => paper.area), ['bio', undefined, undefined]);
});

test('merging two records of one paper keeps the field and the longer abstract', () => {
  const fresh = {
    id: 'W1',
    title: 'Paper',
    abstract: 'The abstract the source returned for this paper.',
    area: 'cs',
    matches: [],
  };
  // arXiv's summary and OpenAlex's rebuilt index rarely agree on length.
  const preview = { id: 'W1', title: 'Paper', abstract: 'A shorter abstract.', matches: [] };
  for (const order of [[fresh, preview], [preview, fresh]]) {
    const [merged] = mergePapers(order);
    assert.equal(merged.abstract, fresh.abstract);
    assert.equal(merged.area, 'cs');
  }
});

test('deduplicates digest papers while preserving every follow reason', () => {
  const papers = mergePapers([
    { id: 'one', doi: '10.1/same', title: 'Paper', matches: [{ type: 'author' as const, canonicalId: 'A1', displayName: 'Ada' }] },
    { id: 'two', doi: 'https://doi.org/10.1/SAME', title: 'Paper', citationCount: 8, matches: [{ type: 'topic' as const, canonicalId: 'T1', displayName: 'Physics' }] },
  ]);
  assert.equal(papers.length, 1);
  assert.equal(papers[0].citationCount, 8);
  assert.deepEqual(papers[0].matches!.map(match => match.type), ['author', 'topic']);
});

test('deduplicates newsletter records with different provider ids by title and author', () => {
  const papers = mergePapers([
    {
      id: 'openalex:W1',
      title: 'On the Origin of the Universe',
      authors: ['Francisco Anderson de Sousa Oliveira'],
      matches: [{ type: 'topic' as const, canonicalId: 'T1', displayName: 'Astrophysics' }],
    },
    {
      id: 'zenodo:1',
      title: 'On the Origin of the Universe',
      authors: ['Francisco Anderson de Sousa Oliveira'],
      citationCount: 4,
      matches: [{ type: 'institution' as const, canonicalId: 'I1', displayName: 'CERN' }],
    },
  ]);

  assert.equal(papers.length, 1);
  assert.equal(papers[0].id, 'openalex:W1');
  assert.equal(papers[0].citationCount, 4);
  assert.deepEqual(papers[0].matches!.map(match => match.type), ['topic', 'institution']);
});

test('treats the configured paper count as a maximum and does not backfill weak results', () => {
  const now = Date.parse('2026-07-28T07:00:00Z');
  const followedMatch = [{ type: 'topic' as const, canonicalId: 'T1', displayName: 'Astrophysics' }];
  const qualityPaper = {
    authors: ['Ada Lovelace'],
    published: '2026-07-28',
    url: 'https://example.com/paper',
    matches: followedMatch,
  };
  const selected = selectDigestPapers([
    { ...qualityPaper, id: 'one', title: 'First strong paper', citationCount: 3 },
    { ...qualityPaper, id: 'duplicate-provider', title: 'First strong paper', citationCount: 8 },
    { ...qualityPaper, id: 'two', title: 'Second strong paper', citationCount: 2 },
    { ...qualityPaper, id: 'future', title: 'Future metadata error', published: '2028-01-01', citationCount: 99 },
    { ...qualityPaper, id: 'missing-link', title: 'Incomplete paper', url: '', citationCount: 99 },
    { ...qualityPaper, id: 'unfollowed', title: 'Unrelated paper', matches: [], citationCount: 99 },
  ], { limit: 5, now });

  assert.deepEqual(selected.map(paper => paper.title), ['First strong paper', 'Second strong paper']);
});

test('only admits a bounded exploration paper with a strong scientific signal', () => {
  const now = Date.parse('2026-07-28T07:00:00Z');
  const base = {
    authors: ['Grace Hopper'],
    published: '2026-07-28',
    journal: 'Relevant Journal',
    url: 'https://example.com/discovery',
    matches: [],
  };
  assert.equal(selectDigestPapers([
    { ...base, id: 'strong', title: 'Strong discovery', citationCount: 12 },
    { ...base, id: 'weak', title: 'Weak discovery', citationCount: 0 },
  ], { limit: 1, now, exploration: true })[0].id, 'strong');
  assert.deepEqual(selectDigestPapers([
    { ...base, id: 'weak', title: 'Weak discovery', citationCount: 0 },
  ], { limit: 1, now, exploration: true }), []);
});

test('selects unsent preview backlog inside the rolling window despite a newer lastSentAt', async () => {
  const now = Date.parse('2026-08-09T07:00:00Z');
  const backlog = digestPaper({ id: 'weekend-backlog', published: '2026-08-06' });
  const restoreFetch = stubFetch(jsonResponse(200, { results: [] }));
  try {
    const result = await collectDigestPapers(digestSubscription({
      lastSentAt: '2026-08-08T07:00:00Z',
      previewItems: [backlog],
    }), { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding }, { now });

    assert.deepEqual(result.papers.map(paper => paper.id), ['weekend-backlog']);
  } finally {
    restoreFetch();
  }
});

test('excludes sent preview backlog throughout the rolling freshness window', async () => {
  const now = Date.parse('2026-08-09T07:00:00Z');
  const backlog = digestPaper({ id: 'already-sent', published: '2026-08-06' });
  const restoreFetch = stubFetch(jsonResponse(200, { results: [] }));
  try {
    const result = await collectDigestPapers(digestSubscription({
      lastSentAt: '2026-08-08T07:00:00Z',
      previewItems: [backlog],
      sentPaperKeys: ['id:already-sent'],
    }), { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding }, { now });

    assert.deepEqual(result.papers, []);
  } finally {
    restoreFetch();
  }
});

test('uses at most one strong exploration paper when followed selection is empty', async () => {
  const now = Date.parse('2026-08-09T07:00:00Z');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if ((url.searchParams.get('filter') || '').includes('author.id:A1')) {
      return jsonResponse(200, { results: [] });
    }
    return jsonResponse(200, {
      results: [
        {
          id: 'https://openalex.org/WEXPLORE',
          display_name: 'High quality exploration',
          publication_date: '2026-08-09',
          cited_by_count: 12,
          authorships: [{ author: { display_name: 'Grace Hopper' } }],
          primary_location: {
            source: { display_name: 'Discovery Journal' },
            landing_page_url: 'https://example.com/exploration',
          },
          open_access: { is_oa: true },
        },
      ],
    });
  };

  try {
    const result = await collectDigestPapers(digestSubscription(), { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding }, { now });
    assert.deepEqual(result.papers.map(paper => paper.id), ['WEXPLORE']);
    assert.equal(result.papers[0].matches!.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a digest that finds no arXiv seat of its own does not call arXiv and reads the topic from OpenAlex', async t => {
  const now = Date.parse('2026-08-09T07:00:00Z');
  // The digest waits for its seats on the clock; this one runs faster.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const hosts: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    hosts.push(new URL(String(input)).hostname);
    return jsonResponse(200, { results: [] });
  };
  // Every seat on the beat is taken.
  const env = {
    REQUEST_QUOTA_LEDGER: {
      idFromName: (name: string) => name,
      get: (name: string) => ({ fetch: async () => Response.json({ accepted: name.startsWith('openalex:'), scope: 'user' }) }),
    },
  } as unknown as WorkerEnv;
  const arxivTopic = { type: 'topic' as const, canonicalId: 'quant-ph', displayName: 'Quantum Physics', externalIds: {}, metadata: { categoryIds: ['quant-ph'] } };
  try {
    let settled = false;
    const pending = collectDigestPapers(digestSubscription({ follows: [arxivTopic] }), env, { now })
      .finally(() => { settled = true; });
    while (!settled) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(500);
    }
    const result = await pending;
    assert.equal(result.sourceReport.failureCodes.EMAIL_SOURCE_ARXIV_RATE_LIMITED, 1);
    assert.deepEqual([...new Set(hosts)], ['api.openalex.org']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('every subscription is due once on Monday, including one saved as daily', () => {
  const monday = new Date('2026-07-27T07:00:00Z');
  const laterMonday = new Date('2026-07-27T11:00:00Z');
  const tuesday = new Date('2026-07-28T07:00:00Z');
  const sunday = new Date('2026-08-02T07:00:00Z');
  const nextMonday = new Date('2026-08-03T07:00:00Z');
  const sentOnMonday = { enabled: true, frequency: 'weekly', lastSentAt: monday.toISOString() };
  assert.equal(isSubscriptionDue({ enabled: true, frequency: 'weekly' }, monday), true);
  assert.equal(isSubscriptionDue({ enabled: true, frequency: 'weekly' }, tuesday), false);
  assert.equal(isSubscriptionDue(sentOnMonday, laterMonday), false);
  assert.equal(isSubscriptionDue(sentOnMonday, nextMonday), true);
  // Daily was a choice until 2026-10; a subscription that stored it is weekly now.
  assert.equal(isSubscriptionDue({ enabled: true, frequency: 'daily' }, monday), true);
  assert.equal(isSubscriptionDue({ enabled: true, frequency: 'daily' }, tuesday), false);
  assert.equal(isSubscriptionDue({
    enabled: true,
    frequency: 'daily',
    lastSentAt: '2026-08-01T07:00:00Z',
  }, sunday), false);
});

test('maps native arXiv categories to their exact followed topics', () => {
  const galacticFollow = {
    type: 'topic' as const,
    canonicalId: 'astro-ph.GA',
    displayName: 'Astrofísica Galáctica',
    metadata: { categoryIds: ['astro-ph.GA'] },
  };
  const quantumFollow = {
    type: 'topic' as const,
    canonicalId: 'quant-ph',
    displayName: 'Física Cuántica',
    metadata: { categoryIds: ['quant-ph'] },
  };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
      <entry>
        <id>http://arxiv.org/abs/2607.26058v1</id>
        <title>The evolution of galaxy dust scaling relations</title>
        <published>2026-07-28T17:59:59Z</published>
        <updated>2026-07-28T17:59:59Z</updated>
        <link href="https://arxiv.org/abs/2607.26058v1" rel="alternate" type="text/html"/>
        <category term="astro-ph.GA"/>
        <author><name>Aswin P. Vijayan</name></author>
      </entry>
    </feed>`;

  assert.deepEqual(arxivCategoriesForFollow(galacticFollow), ['astro-ph.GA']);
  const papers = parseArxivDigestFeed(xml, [galacticFollow, quantumFollow]);
  assert.equal(papers.length, 1);
  assert.equal(papers[0]!.id, '2607.26058');
  assert.equal(papers[0]!.published, '2026-07-28T17:59:59Z');
  assert.equal(papers[0]!.matches[0].canonicalId, 'astro-ph.GA');
  assert.equal(papers[0]!.url, 'https://arxiv.org/abs/2607.26058v1');
});

// ENG-113. A Computer Science follow stored while the area still held the AI leaves.
test('a followed area reads its arXiv categories from the taxonomy, not from what the follow stored', () => {
  const stored = { type: 'topic' as const, canonicalId: 'cs', displayName: 'Computer Science', metadata: { categoryIds: ['cs.AI', 'cs.LG', 'cs.RO'] } };
  const categories = arxivCategoriesForFollow(stored);
  assert.equal(categories.includes('cs.RO'), true);
  assert.equal(categories.includes('cs.SE'), true);
  assert.deepEqual(categories.filter(id => ['cs.AI', 'cs.LG', 'cs.CV', 'cs.CL', 'cs.NE'].includes(id)), []);
  const leaf = { type: 'topic' as const, canonicalId: 'cs.LG', displayName: 'Machine Learning', metadata: { categoryIds: ['cs.LG'] } };
  assert.deepEqual(arxivCategoriesForFollow(leaf), ['cs.LG']);
});

test('an arXiv entry carries its primary field and its summary into the digest', () => {
  const follows = [
    { type: 'topic' as const, canonicalId: 'math-ph', displayName: 'Mathematical Physics', metadata: { categoryIds: ['math-ph'] } },
    { type: 'topic' as const, canonicalId: 'cs.LG', displayName: 'Machine Learning', metadata: { categoryIds: ['cs.LG'] } },
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
      <entry>
        <id>http://arxiv.org/abs/2608.00001v1</id>
        <title>Integrable spin chains</title>
        <summary>  Integrable spin chains admit
          exact solutions.  </summary>
        <published>2026-08-01T17:59:59Z</published>
        <link href="https://arxiv.org/abs/2608.00001v1" rel="alternate" type="text/html"/>
        <arxiv:primary_category term="math-ph"/>
        <category term="math-ph"/>
        <category term="math.MP"/>
        <author><name>Emmy Noether</name></author>
      </entry>
      <entry>
        <id>http://arxiv.org/abs/2608.00002v1</id>
        <title>Sparse optimisers</title>
        <published>2026-08-01T17:59:59Z</published>
        <link href="https://arxiv.org/abs/2608.00002v1" rel="alternate" type="text/html"/>
        <arxiv:primary_category term="cs.LG"/>
        <category term="stat.ML"/>
        <category term="cs.LG"/>
        <author><name>Alan Turing</name></author>
      </entry>
    </feed>`;

  const byId = Object.fromEntries(parseArxivDigestFeed(xml, follows).map(paper => [paper!.id, paper]));
  // math-ph is filed under physics, though its name starts with "math".
  assert.equal(byId['2608.00001']!.area, 'physics');
  assert.equal(byId['2608.00001']!.abstract, 'Integrable spin chains admit exact solutions.');
  // The primary category decides, not the cross-list that happens to come first.
  assert.equal(byId['2608.00002']!.area, 'ai');
  assert.equal('abstract' in byId['2608.00002']!, false);
});

test('scheduled digest fetches native arXiv follows before OpenAlex indexes them', async () => {
  const now = new Date('2026-08-03T07:00:00Z');
  const subscriptionKey = 'notification:subscription:arxiv-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: {
      uid: 'arxiv-reader',
      email: 'reader@example.com',
      displayName: 'Reader',
      enabled: true,
      frequency: 'daily',
      maxPapers: 5,
      unsubscribeToken: 'unsubscribe-token',
      lastSentAt: '2026-07-27T07:00:00Z',
      sentPaperKeys: [],
      follows: [{
        type: 'topic' as const,
        canonicalId: 'astro-ph.GA',
        displayName: 'Astrofísica Galáctica',
        externalIds: {},
        metadata: { categoryIds: ['astro-ph.GA'] },
      }],
      previewItems: [],
    },
  });
  const arxivXml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>http://arxiv.org/abs/2607.26058v1</id>
        <title>The evolution of galaxy dust scaling relations</title>
        <published>2026-07-28T17:59:59Z</published>
        <updated>2026-07-28T17:59:59Z</updated>
        <link href="https://arxiv.org/abs/2607.26058v1" rel="alternate" type="text/html"/>
        <category term="astro-ph.GA"/>
        <author><name>Aswin P. Vijayan</name></author>
      </entry>
    </feed>`;
  let arxivQuery = '';
  let resendPayload;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'export.arxiv.org') {
      arxivQuery = url.searchParams.get('search_query') || '';
      return textResponse(200, arxivXml);
    }
    if (url.hostname === 'api.openalex.org') return jsonResponse(200, { results: [] });
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      resendPayload = JSON.parse(options.body as string);
      return jsonResponse(201, { id: 'arxiv-email-id' });
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const result = await runEmailNotificationSchedule({
      NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
        RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
      EMAIL_DELIVERY_LEDGER_FALLBACK: 'kv',
    }, now.getTime());

    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.empty, 0);
    assert.equal(arxivQuery, 'cat:astro-ph.GA');
    assert.equal(resendPayload!.subject, 'Your papers for the week of 3 August');
    assert.equal(
      resendPayload!.html.includes('The evolution of galaxy dust scaling relations'),
      true,
    );
    const storedSubscription = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(storedSubscription!.lastSentAt, now.toISOString());
    assert.equal(storedSubscription!.sentPaperKeys!.includes('id:2607.26058'), true);
    const rawSubscription = await kv.get<Subscription>(subscriptionKey, 'json');
    const deliveryState = await kv.get<Subscription>(`${deliveryStatePrefix}arxiv-reader`, 'json');
    // The KV record moved into the object, so KV keeps only the index.
    assert.deepEqual(rawSubscription, { uid: 'arxiv-reader' });
    assert.equal(deliveryState!.lastSentAt, now.toISOString());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('scheduled digest fetches and emails papers from every followed entity type', async () => {
  const now = new Date('2026-08-10T07:00:00Z');
  const publicationDate = now.toISOString().slice(0, 10);
  const subscriptionKey = 'notification:subscription:user-1';
  const kv = createMemoryKv({
    [subscriptionKey]: {
      uid: 'user-1',
      email: 'reader@example.com',
      displayName: 'Reader',
      enabled: true,
      frequency: 'daily',
      maxPapers: 10,
      unsubscribeToken: 'unsubscribe-token',
      follows: [
        { type: 'author' as const, canonicalId: 'A1', displayName: 'Ada Author', externalIds: {}, metadata: { categoryIds: [] } },
        { type: 'institution' as const, canonicalId: 'I2', displayName: 'Research University', externalIds: {}, metadata: { categoryIds: [] } },
        { type: 'topic' as const, canonicalId: 'T3', displayName: 'Cosmology', externalIds: {}, metadata: { categoryIds: [] } },
        { type: 'project' as const, canonicalId: 'project-4', displayName: 'Discovery Project', externalIds: {}, metadata: { categoryIds: [] } },
      ],
      previewItems: [],
    },
  });
  const requests: string[] = [];
  let resendPayload!: { from: string; to: string[]; subject: string; html: string; };
  let idempotencyKey: string | null = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    requests.push(url.toString());

    if (url.hostname === 'api.openaire.eu') {
      return jsonResponse(200, { header: { numFound: 1 }, results: [{ pids: [{ scheme: 'doi', value: '10.1234/project-paper' }] }] });
    }

    if (url.hostname === 'api.openalex.org') {
      const filter = url.searchParams.get('filter') || '';
      const source = filter.includes('author.id:A1')
        ? 'Author'
        : filter.includes('institutions.id:I2')
          ? 'Institution'
          : filter.includes('topics.id:T3')
            ? 'Topic'
            : 'Project';
      return jsonResponse(200, {
        results: [{
          id: `https://openalex.org/W${source.length}`,
          doi: `https://doi.org/10.1234/${source.toLowerCase()}`,
          display_name: `${source} followed paper`,
          publication_date: publicationDate,
          cited_by_count: source.length,
          authorships: [{ author: { display_name: `${source} Researcher` } }],
          primary_location: {
            source: { display_name: 'PaperTok Journal' },
            landing_page_url: `https://example.com/${source.toLowerCase()}`,
          },
          open_access: { is_oa: true },
        }],
      });
    }

    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      resendPayload = JSON.parse(options.body as string);
      idempotencyKey = new Headers(options.headers).get('idempotency-key');
      return jsonResponse(201, { id: 'email-provider-id' });
    }

    throw new Error(`Unexpected request: ${url}`);
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.empty, 0);
    assert.equal(resendPayload.from, 'PaperTok <hello@papertok.app>');
    assert.deepEqual(resendPayload.to, ['reader@example.com']);
    assert.match(
      idempotencyKey!,
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // The most cited of the four leads the edition: Institution, 11 citations.
    assert.equal(resendPayload.subject, 'Your papers for the week of 10 August');
    assert.equal(
      resendPayload.html.includes('https://api.papertok.app/notifications/unsubscribe?token=unsubscribe-token'),
      true,
    );
    ['Author', 'Institution', 'Topic', 'Project'].forEach(source => {
      assert.equal(resendPayload.html.includes(`${source} followed paper`), true);
    });
    assert.equal(requests.filter(url => url.startsWith('https://api.openalex.org/works')).length, 5);
    const openAire = requests.filter(url => url.startsWith('https://api.openaire.eu/')).map(url => new URL(url));
    assert.equal(openAire.length, 1);
    assert.equal(openAire[0].pathname, '/graph/v3/research-products');
    assert.equal(openAire[0].searchParams.get('relProjectCode'), 'project-4');
    assert.equal(requests.filter(url => url.startsWith('https://api.resend.com/emails')).length, 1);

    const storedSubscription = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(storedSubscription!.lastSentAt, now.toISOString());
    assert.equal(storedSubscription!.lastCheckedAt, now.toISOString());
    assert.equal(storedSubscription!.sentPaperKeys!.includes('doi:10.1234/author'), true);
    assert.equal(
      [...kv.values.keys()].some(key => key.startsWith(deliveryLedgerPrefix)),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- One schedule run shares identical OpenAlex requests between readers ----

const DIGEST_RUN = new Date('2026-08-10T07:00:00.000Z');

function scheduledFollow(type: Follow['type'], canonicalId: string, displayName: string, metadata: Follow['metadata'] = {}): Follow {
  return { type, canonicalId, displayName, externalIds: {}, metadata: { categoryIds: [], ...metadata } };
}

function readerSubscription(uid: string, overrides: Partial<Subscription> = {}): Subscription {
  return digestSubscription({
    uid,
    email: `${uid}@example.com`,
    unsubscribeToken: `unsubscribe-${uid}`,
    ...overrides,
  });
}

function readersKv(readers: Record<string, Subscription>) {
  return createMemoryKv(Object.fromEntries(Object.entries(readers).map(([uid, overrides]) => [
    `notification:subscription:${uid}`,
    readerSubscription(uid, overrides),
  ])));
}

function recentOpenAlexWork(entityId: string, overrides = {}) {
  return {
    id: `https://openalex.org/W${entityId}`,
    display_name: `Recent paper for ${entityId}`,
    publication_date: '2026-08-09',
    cited_by_count: 2,
    authorships: [{ author: { display_name: `Researcher ${entityId}` } }],
    primary_location: {
      source: { display_name: 'PaperTok Journal' },
      landing_page_url: `https://example.com/${entityId}`,
    },
    open_access: { is_oa: true },
    ...overrides,
  };
}

// The question a digest's OpenAlex request asks: the exploration pick, a
// search string, or the last filter clause (the followed entity or DOI list).
function digestOpenAlexQuery(url: URL) {
  const filter = url.searchParams.get('filter') || '';
  if (filter.includes('is_retracted:false')) return 'exploration';
  const search = url.searchParams.get('search');
  return search ? `search:${search}` : filter.split(',').at(-1)!;
}

function answerWithOneRecentWork(url: URL, query: string | null) {
  if (!query) throw new Error(`Unexpected request: ${url}`);
  if (query === 'exploration') return jsonResponse(200, { results: [] });
  return jsonResponse(200, { results: [recentOpenAlexWork(query.split(':').at(-1)!)] });
}

// Counts every OpenAlex request by the question it asks, keeps each digest
// email by recipient, and hands every other request to `respond`.
async function withDigestUpstream<Result>(respond: (url: URL, query: string | null) => Response | PromiseLike<Response>, callback: (upstream: DigestUpstream) => Promise<Result>) {
  const upstream: DigestUpstream = { openAlex: { total: 0, byQuery: {} }, emailsTo: {}, hosts: [] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    upstream.hosts.push(url.hostname);
    if (url.hostname === 'api.resend.com') {
      const email = JSON.parse(options.body as string);
      upstream.emailsTo[email.to[0]] = email;
      return jsonResponse(201, { id: `digest-${email.to[0]}` });
    }
    if (url.hostname !== 'api.openalex.org') return respond(url, null);
    const query = digestOpenAlexQuery(url);
    upstream.openAlex.total += 1;
    upstream.openAlex.byQuery[query] = (upstream.openAlex.byQuery[query] || 0) + 1;
    return respond(url, query);
  };
  try {
    return await callback(upstream);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('one schedule run asks OpenAlex once for a query that several subscribers share', async () => {
  // Five daily readers whose follows overlap: three of them follow A1, three
  // follow T1, and all five have room for the exploration pick, whose URL
  // depends only on the run date. Every distinct question is worth one request
  // per run; what each reader sees is decided after the response arrives.
  const kv = readersKv({
    'reader-1': { follows: [scheduledFollow('author', 'A1', 'Ada Author'), scheduledFollow('topic', 'T1', 'Topic One')] },
    'reader-2': { follows: [scheduledFollow('author', 'A1', 'Ada Author'), scheduledFollow('topic', 'T2', 'Topic Two')] },
    'reader-3': { follows: [scheduledFollow('topic', 'T1', 'Topic One'), scheduledFollow('institution', 'I1', 'Institution One')] },
    'reader-4': { follows: [scheduledFollow('author', 'A2', 'Alan Author')] },
    'reader-5': { follows: [scheduledFollow('topic', 'T1', 'Topic One'), scheduledFollow('author', 'A1', 'Ada Author')] },
  });

  await withDigestUpstream(answerWithOneRecentWork, async (upstream: { openAlex: unknown; }) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

    assert.equal(summary.sent, 5);
    assert.equal(summary.failed, 0);
    assert.deepEqual(upstream.openAlex, {
      total: 6,
      byQuery: {
        'author.id:A1': 1,
        'author.id:A2': 1,
        'topics.id:T1': 1,
        'topics.id:T2': 1,
        'institutions.id:I1': 1,
        exploration: 1,
      },
    });
    // The questions are still counted per reader; only the HTTP calls behind
    // them are shared, and the source report says how many were made.
    assert.equal(summary.sources.bySource.openalex.attempted, 14);
    assert.equal(summary.sources.bySource.openalex.requestAttempts, 6);
    assert.equal(summary.sources.requestAttempts, 6);
  });
});

test('readers in one page share an OpenAlex request that is still in flight', async () => {
  // A slow answer keeps the first request open while the other two readers of
  // the page reach the same question, so only sharing the pending request --
  // not a cache of finished answers -- keeps this to one call.
  const kv = readersKv(Object.fromEntries(['reader-1', 'reader-2', 'reader-3'].map(uid => [
    uid,
    { follows: [scheduledFollow('author', 'A1', 'Ada Author')] },
  ])));
  const slowly = async (url: URL, query: string | null) => {
    if (query === 'author.id:A1') await new Promise(resolve => setTimeout(resolve, 25));
    return answerWithOneRecentWork(url, query);
  };

  await withDigestUpstream(slowly, async (upstream: { openAlex: { byQuery: unknown; }; }) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

    assert.equal(summary.sent, 3);
    assert.deepEqual(upstream.openAlex.byQuery, { 'author.id:A1': 1, exploration: 1 });
  });
});

test('a failed shared request is dropped so a later page asks again, and every HTTP attempt is counted', async () => {
  // OpenAlex refuses A1 twice. The first page's shared request spends both of
  // `fetchDigestSource`'s attempts on those refusals, so its three readers fail
  // together, as they would have failed alone. The failed entry is dropped, and
  // the second page's question goes upstream again and gets an answer.
  const kv = readersKv(Object.fromEntries(['reader-1', 'reader-2', 'reader-3', 'reader-4', 'reader-5'].map(uid => [
    uid,
    { follows: [scheduledFollow('author', 'A1', 'Ada Author')] },
  ])));
  let refusalsLeft = 2;
  const refusingTwice = (url: URL, query: string | null) => {
    if (query === 'author.id:A1' && refusalsLeft > 0) {
      refusalsLeft -= 1;
      return jsonResponse(503, {});
    }
    return answerWithOneRecentWork(url, query);
  };

  await withDigestUpstream(refusingTwice, async (upstream: { openAlex: { byQuery: unknown; }; }) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

    assert.equal(summary.failed, 3);
    assert.equal(summary.sent, 2);
    // The first page's attempt and its retry, the second page's single
    // attempt, and one exploration request for the two readers with papers.
    assert.deepEqual(upstream.openAlex.byQuery, { 'author.id:A1': 3, exploration: 1 });
    assert.deepEqual(summary.sources.bySource.openalex, {
      attempted: 7,
      succeeded: 4,
      failed: 3,
      requestAttempts: 4,
      retried: 1,
    });
    assert.equal(summary.sources.requestAttempts, 4);
    assert.equal(summary.sources.retried, 1);
  });
});

test('malformed shared OpenAlex payloads are dropped so a later page can recover', async (t) => {
  for (const [name, payload] of [
    ['null payload', null],
    ['missing results', {}],
    ['non-array results', { results: {} }],
  ] as Array<[string, unknown]>) {
    await t.test(name, async () => {
      const kv = readersKv(Object.fromEntries(['reader-1', 'reader-2', 'reader-3', 'reader-4', 'reader-5'].map(uid => [
        uid,
        { follows: [scheduledFollow('author', 'A1', 'Ada Author')] },
      ])));
      let malformed = true;
      const malformedThenHealthy = async (url: URL, query: string | null) => {
        if (query === 'author.id:A1' && malformed) {
          malformed = false;
          await new Promise(resolve => setTimeout(resolve, 25));
          return jsonResponse(200, payload);
        }
        return answerWithOneRecentWork(url, query);
      };

      await withDigestUpstream(malformedThenHealthy, async (upstream: { openAlex: { byQuery: unknown; }; }) => {
        const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

        assert.equal(summary.failed, 3);
        assert.equal(summary.sent, 2);
        assert.deepEqual(upstream.openAlex.byQuery, { 'author.id:A1': 2, exploration: 1 });
        assert.equal(summary.failureCodes.EMAIL_SOURCE_OPENALEX_INVALID_RESPONSE, 3);
        assert.equal(summary.sources.bySource.openalex.requestAttempts, 3);
        assert.equal(summary.sources.bySource.openalex.retried, 0);
      });
    });
  }
});

test('readers who share an OpenAlex answer keep their own sent history', async () => {
  const kv = readersKv({
    'reader-1': { follows: [scheduledFollow('author', 'A1', 'Ada Lovelace')] },
    'reader-2': { follows: [scheduledFollow('author', 'A1', 'Countess of Lovelace')] },
    // Already received the A1 paper, so only the T2 paper is new for this reader.
    'reader-3': {
      follows: [scheduledFollow('author', 'A1', 'Ada Lovelace'), scheduledFollow('topic', 'T2', 'Topic Two')],
      sentPaperKeys: ['id:wa1'],
    },
  });

  await withDigestUpstream(answerWithOneRecentWork, async (upstream: { emailsTo: { [x: string]: { html: string; }; }; openAlex: { byQuery: { [x: string]: unknown; }; }; }) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());
    const html = (uid: string) => upstream.emailsTo[`${uid}@example.com`].html;

    assert.equal(summary.sent, 3);
    assert.equal(upstream.openAlex.byQuery['author.id:A1'], 1);
    assert.match(html('reader-1'), /Recent paper for A1/);
    assert.match(html('reader-2'), /Recent paper for A1/);
    assert.match(html('reader-3'), /Recent paper for T2/);
    assert.doesNotMatch(html('reader-3'), /Recent paper for A1/);
  });
});

test('readers who share an OpenAlex search keep their own relevance filter', async () => {
  // The same search string, so one request. Only the first reader's topic
  // carries the category the second work declares, so only that reader may
  // receive it -- the filter runs per reader, after the answer is shared.
  const query = 'Spatial transcriptomics';
  const kv = readersKv({
    'reader-1': {
      follows: [scheduledFollow('topic', 'query-1234abcd', query, { query, categoryIds: ['genomics-lab'] })],
    },
    'reader-2': { follows: [scheduledFollow('topic', 'query-5678abcd', query, { query })] },
  });
  const searchAnswer = (url: URL, question: string | null) => {
    if (question !== `search:${query}`) return answerWithOneRecentWork(url, question);
    return jsonResponse(200, {
      results: [
        recentOpenAlexWork('PHRASE', { display_name: 'Spatial transcriptomics of the mouse brain' }),
        recentOpenAlexWork('CATEGORY', {
          display_name: 'A cell atlas of the developing heart',
          categories: ['genomics-lab'],
        }),
      ],
    });
  };

  await withDigestUpstream(searchAnswer, async (upstream: { emailsTo: { [x: string]: { html: string; }; }; openAlex: { byQuery: { [x: string]: unknown; }; }; }) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());
    const html = (uid: string) => upstream.emailsTo[`${uid}@example.com`].html;

    assert.equal(summary.sent, 2);
    assert.equal(upstream.openAlex.byQuery[`search:${query}`], 1);
    assert.match(html('reader-1'), /Spatial transcriptomics of the mouse brain/);
    assert.match(html('reader-1'), /A cell atlas of the developing heart/);
    assert.match(html('reader-2'), /Spatial transcriptomics of the mouse brain/);
    assert.doesNotMatch(html('reader-2'), /A cell atlas of the developing heart/);
  });
});

test('each schedule run starts without shared OpenAlex answers', async () => {
  // Same day, same question in both runs: a map that outlived the first run
  // would answer the second one from memory.
  const kv = readersKv({ 'reader-1': { follows: [scheduledFollow('author', 'A1', 'Ada Author')] } });

  await withDigestUpstream(answerWithOneRecentWork, async (upstream: { openAlex: { byQuery: unknown; }; }) => {
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());
    await kv.put('notification:subscription:reader-2', JSON.stringify(readerSubscription('reader-2', {
      follows: [scheduledFollow('author', 'A1', 'Ada Author')],
    })));
    const second = await runEmailNotificationSchedule(
      emailEnvironment(kv),
      DIGEST_RUN.getTime() + 20 * 60 * 1000,
    );

    assert.equal(first.sent, 1);
    assert.equal(second.sent, 1);
    assert.deepEqual(upstream.openAlex.byQuery, { 'author.id:A1': 2, exploration: 2 });
  });
});

test('readers who follow the same project share its OpenAlex lookup', async () => {
  // OpenAIRE is still asked once per reader -- the sharing covers OpenAlex
  // only -- but it returns the same DOIs, so the OpenAlex lookup is the same.
  const kv = readersKv({
    'reader-1': { follows: [scheduledFollow('project', 'project-4', 'Discovery Project')] },
    'reader-2': { follows: [scheduledFollow('project', 'project-4', 'Discovery Project')] },
  });
  const projectAnswer = (url: URL, query: string | null) => {
    if (url.hostname === 'api.openaire.eu') {
      return jsonResponse(200, { header: { numFound: 1 }, results: [{ pids: [{ scheme: 'doi', value: '10.1234/project-paper' }] }] });
    }
    if (query === 'doi:10.1234/project-paper') {
      return jsonResponse(200, { results: [recentOpenAlexWork('PROJECT')] });
    }
    return answerWithOneRecentWork(url, query);
  };

  await withDigestUpstream(projectAnswer, async (upstream) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

    assert.equal(summary.sent, 2);
    assert.equal(upstream.hosts.filter((host: string) => host === 'api.openaire.eu').length, 2);
    assert.deepEqual(upstream.openAlex.byQuery, { 'doi:10.1234/project-paper': 1, exploration: 1 });
  });
});

// A project's newest publications as Graph lists them, trimmed from its answer
// for TAILOR on 2026-10-23: a record with a DOI, its arXiv DOI and arXiv id,
// and a repository record with a handle only.
const TAILOR_ID = 'corda__h2020::b9871e3e08a9db98aaa42bf321ed0f1a';
const TAILOR_PUBLICATIONS = {
  header: { numFound: 1428, queryTime: 99, page: 1, pageSize: 10 },
  results: [
    { pids: [{ scheme: 'doi', value: '10.1145/3555174' }, { scheme: 'doi', value: '10.48550/arxiv.2203.10143' }, { scheme: 'arXiv', value: '2203.10143' }] },
    { pids: [{ scheme: 'handle', value: '11585/1031732' }] },
  ],
};

test("a followed project's digest asks Graph for its newest publications and looks their DOIs up in OpenAlex", async () => {
  const kv = readersKv({ 'reader-1': { follows: [scheduledFollow('project', TAILOR_ID, 'TAILOR')] } });
  const asked: URL[] = [];
  const respond = (url: URL, query: string | null) => {
    if (url.hostname === 'api.openaire.eu') {
      asked.push(url);
      return jsonResponse(200, TAILOR_PUBLICATIONS);
    }
    if (query === 'doi:10.1145/3555174|10.48550/arxiv.2203.10143') return jsonResponse(200, { results: [recentOpenAlexWork('PROJECT')] });
    return answerWithOneRecentWork(url, query);
  };

  await withDigestUpstream(respond, async (upstream) => {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

    assert.equal(summary.sent, 1);
    assert.equal(`${asked[0].origin}${asked[0].pathname}`, 'https://api.openaire.eu/graph/v3/research-products');
    assert.deepEqual(Object.fromEntries(asked[0].searchParams), {
      relProjectId: TAILOR_ID, type: 'publication', sortBy: 'publicationDate DESC', page: '1', pageSize: '10',
    });
    assert.deepEqual(upstream.openAlex.byQuery, { 'doi:10.1145/3555174|10.48550/arxiv.2203.10143': 1, exploration: 1 });
    assert.match(upstream.emailsTo['reader-1@example.com'].html, /Recent paper for PROJECT/);
  });
});

test('a project answer that is not a Graph page, or a rate limit, is an OpenAIRE failure in the digest report', async () => {
  const searchShaped = { response: { results: { result: [{ metadata: { 'oaf:entity': { 'oaf:result': { pid: [{ '@classname': 'doi', $: '10.1145/3555174' }] } } } }] } } };
  for (const [answer, code, attempts] of [
    [() => jsonResponse(200, searchShaped), 'EMAIL_SOURCE_OPENAIRE_INVALID_RESPONSE', 1],
    [() => jsonResponse(429, { message: 'Too many requests' }), 'EMAIL_SOURCE_OPENAIRE_RATE_LIMITED', 2],
  ] as const) {
    const kv = readersKv({ 'reader-1': { follows: [scheduledFollow('project', TAILOR_ID, 'TAILOR')] } });
    const respond = (url: URL, query: string | null) => (url.hostname === 'api.openaire.eu' ? answer() : answerWithOneRecentWork(url, query));

    await withDigestUpstream(respond, async (upstream) => {
      const summary = await runEmailNotificationSchedule(emailEnvironment(kv), DIGEST_RUN.getTime());

      assert.equal(summary.failureCodes[code], 1, code);
      assert.equal(summary.sources.bySource.openaire.requestAttempts, attempts, 'a rate limit is retried once, a malformed answer is not');
      assert.equal(Object.keys(upstream.openAlex.byQuery).some(query => query.startsWith('doi:')), false, 'no DOI is read from the answer');
    });
  }
});

test('the shared OpenAlex map stops growing at its limit and never keys on the API key', async () => {
  const requested: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    requested.push(String(input));
    return jsonResponse(200, { results: [] });
  };
  const requests = new Map();
  const first = new URL('https://api.openalex.org/works?filter=author.id:A1&api_key=secret-key');
  const second = new URL('https://api.openalex.org/works?filter=author.id:A2&api_key=secret-key');

  try {
    await fetchOpenAlexDigestPayload(first, null, requests, 1);
    await fetchOpenAlexDigestPayload(second, null, requests, 1);
    await fetchOpenAlexDigestPayload(second, null, requests, 1);
    await fetchOpenAlexDigestPayload(first, null, requests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Past the limit a question is asked unshared, every time, exactly as it was
  // before sharing existed; what is already shared stays shared.
  assert.equal(requests.size, 1);
  assert.equal(requested.filter(url => url.includes('author.id:A1')).length, 1);
  assert.equal(requested.filter(url => url.includes('author.id:A2')).length, 2);
  assert.equal([...requests.keys()].some(key => key.includes('secret-key')), false);
});

test('does not overwrite an enabled subscription when the client sends zero follows', async () => {
  const subscriptionKey = 'notification:subscription:user-1';
  const existing = {
    uid: 'user-1',
    email: 'reader@example.com',
    enabled: true,
    frequency: 'daily',
    maxPapers: 5,
    follows: [{ type: 'topic' as const, canonicalId: 'T1', displayName: 'Physics' }],
    previewItems: [],
    unsubscribeToken: 'existing-token',
  };
  const kv = createMemoryKv({ [subscriptionKey]: existing });
  const request = new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, frequency: 'daily', maxPapers: 5, follows: [] }),
  });

  await assert.rejects(
    () => saveSubscription(request, { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, {
      uid: 'user-1',
      email: 'reader@example.com',
      displayName: 'Reader',
    }),
    error => (error as Error & { code?: string; status?: number })?.code === 'EMAIL_FOLLOWS_REQUIRED' && (error as Error & { code?: string; status?: number })?.status === 409,
  );
  // Version 1 is the KV record moved into the object, unchanged.
  assert.deepEqual(await storedSubscriptionWithState(kv, subscriptionKey), { ...existing, version: 1 });
});

test('rejects oversized notification preference payloads before parsing them', async () => {
  const request = new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, padding: 'x'.repeat(100_000) }),
  });

  await assert.rejects(
    () => saveSubscription(request, { NOTIFICATION_STORE: createMemoryKv(), EMAIL_SUBSCRIPTIONS: inMemorySubscriptionStores() }, {
      uid: 'reader',
      email: 'reader@example.com',
      displayName: 'Reader',
    }),
    error => (error as Error & { code?: string; status?: number })?.code === 'EMAIL_REQUEST_TOO_LARGE' && (error as Error & { code?: string; status?: number })?.status === 413,
  );
});

const SYNC_READER = { uid: 'sync-reader', email: 'reader@example.com', displayName: 'Reader' };
const SYNC_READER_KEY = 'notification:subscription:sync-reader';

function preferencesPut(body: unknown) {
  return new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const SYNC_WITH_NEW_FOLLOW = {
  sync: true, enabled: true, maxPapers: 5,
  follows: [digestFollow(), digestFollow('A2', 'Grace Hopper')], previewItems: [],
};

async function unsubscribeWithLink(env: WorkerEnv, token: string | undefined) {
  const page = await handleEmailUnsubscribe(new Request(
    `https://example.com/notifications/unsubscribe?token=${token}`,
    { method: 'POST' },
  ), env);
  assert.equal(page.status, 200);
}

// The reader's objects, with `before` run ahead of the first call that `when` picks.
function interceptedStores(stores: WorkerEnv['EMAIL_SUBSCRIPTIONS'], when: (payload: { action?: string; migratable?: boolean }) => boolean, before: () => Promise<void>) {
  let done = false;
  return {
    idFromName: (name: string) => stores!.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        if (!done && when(JSON.parse(String(init.body)))) {
          done = true;
          await before();
        }
        return stores!.get(id).fetch(url, init);
      },
    }),
    get intercepted() { return done; },
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'] & { intercepted: boolean };
}

test('a subscribe from another tab during an unsubscribe keeps the reader on the schedule', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  const subscribe = { enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] };
  await saveSubscription(preferencesPut(subscribe), env, SYNC_READER);
  // The other tab's save lands after the object delete and before the index delete.
  const deleteIndex = kv.delete.bind(kv);
  let raced = false;
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY && !raced) {
      raced = true;
      await saveSubscription(preferencesPut(subscribe), env, SYNC_READER);
    }
    await deleteIndex(key);
  };

  await saveSubscription(preferencesPut({ ...subscribe, enabled: false }), env, SYNC_READER);

  assert.equal(raced, true);
  assert.equal((await storedRecordOf(kv, SYNC_READER_KEY))?.enabled, true);
  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid });
});

test('a background sync never brings back a digest the reader turned off', async () => {
  // A tab that loaded with the digest on still sends enabled: true.
  const staleTab = {
    sync: true,
    enabled: true,
    maxPapers: 5,
    follows: [digestFollow(), digestFollow('A2', 'Grace Hopper')],
    previewItems: [],
  };
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  await saveSubscription(preferencesPut({
    enabled: true,
    maxPapers: 5,
    follows: [digestFollow()],
    previewItems: [],
  }), env, SYNC_READER);
  await unsubscribeWithLink(env, (await storedSubscriptionWithState(kv, SYNC_READER_KEY))?.unsubscribeToken);

  const afterUnsubscribe = await saveSubscription(preferencesPut(staleTab), env, SYNC_READER);
  assert.equal(afterUnsubscribe.enabled, false);
  assert.equal(await storedSubscriptionWithState(kv, SYNC_READER_KEY), null);
  assert.equal(kv.values.size, 0, 'the sync stored a subscription or token');

  const disabled = digestSubscription({ uid: SYNC_READER.uid, enabled: false, maxPapers: 10 });
  const legacyKv = createMemoryKv({ [SYNC_READER_KEY]: disabled });
  const onDisabled = await saveSubscription(preferencesPut(staleTab), {
    NOTIFICATION_STORE: legacyKv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(legacyKv),
  }, SYNC_READER);
  assert.equal(onDisabled.enabled, false);
  assert.equal(onDisabled.maxPapers, 10);
  // Moving the record into the object leaves KV only the index, though nothing changed.
  assert.deepEqual(await legacyKv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid });
  // The disabled record's token has no index, and a sync must not add one.
  assert.deepEqual([...legacyKv.values.keys()], [SYNC_READER_KEY]);
});

test('a KV record unsubscribed by the old Worker while it moves into the object stays unsubscribed', async () => {
  const legacy = digestSubscription({ uid: SYNC_READER.uid });
  const kv = createMemoryKv({ [SYNC_READER_KEY]: legacy, [`notification:unsubscribe:${legacy.unsubscribeToken}`]: SYNC_READER.uid });
  // The old Worker's unsubscribe deletes the KV record after this one read it.
  const stores = interceptedStores(subscriptionsFor(kv), payload => payload.action === 'write', async () => {
    await kv.delete(SYNC_READER_KEY);
    await kv.delete(`notification:unsubscribe:${legacy.unsubscribeToken}`);
  });
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: stores };

  assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.equal(kv.values.size, 0);
});

test('a KV record without an unsubscribe token is deleted, not left beside the object', async () => {
  const kv = createMemoryKv({ [SYNC_READER_KEY]: digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: undefined }) });

  assert.equal(await storedSubscriptionWithState(kv, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

// Phase 1 keeps the KV record as the subscription; phase 2 makes the object the record.
function twoPhases(kv: ReturnType<typeof createMemoryKv>) {
  const phase1 = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  return { phase1, phase2: { ...phase1, EMAIL_SUBSCRIPTION_SOURCE: 'object' } };
}
const SUBSCRIBE_ONE_FOLLOW = { enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] };

test('phase 1 keeps the subscription in KV and an unsubscribe stays cancelled when phase 2 reads a stale KV copy', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const record = await kv.get<Subscription>(SYNC_READER_KEY, 'json');
  assert.equal(record?.email, SYNC_READER.email);
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.enabled, true);

  await unsubscribeWithLink(phase1, record?.unsubscribeToken);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  // Both of phase 2's reads of KV return the copy the unsubscribe deleted.
  await kv.put(SYNC_READER_KEY, JSON.stringify(record));
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
});

// A KV location that has not seen a record yet: reads of the key return nothing
// until `show` is called, while the key is already listed and its token indexed.
function cachedMissOf(kv: ReturnType<typeof createMemoryKv>, key: string) {
  const read = kv.get.bind(kv);
  let missing = true;
  kv.get = (async (name: string, options?: unknown) => (missing && name === key ? null : read(name, options as never))) as typeof kv.get;
  return { show: () => { missing = false; } };
}

for (const cancel of ['a save with the digest off', 'an unsubscribe link', 'an account deletion'] as const) {
  test(`phase 2 ${cancel} stays cancelled when it read a cached miss of a record phase 1 saved`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
    const token = (await kv.get<Subscription>(SYNC_READER_KEY, 'json'))!.unsubscribeToken;
    const miss = cachedMissOf(kv, SYNC_READER_KEY);

    if (cancel === 'a save with the digest off') {
      assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER)).enabled, false);
    } else if (cancel === 'an unsubscribe link') {
      await unsubscribeWithLink(phase2, token);
    } else {
      await purgeEmailSubscription(phase2, SYNC_READER.uid);
    }
    miss.show();

    assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null, 'a later read moved the record back in');
    assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  });
}

test('phase 1 unsubscribe link cancels a record its KV read has not seen yet, and a GET leaves the link usable', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await kv.get<Subscription>(SYNC_READER_KEY, 'json'))!.unsubscribeToken;
  const indexKey = `notification:unsubscribe:${token}`;
  const miss = cachedMissOf(kv, SYNC_READER_KEY);

  const confirm = await handleEmailUnsubscribe(new Request(`https://example.com/notifications/unsubscribe?token=${token}`), phase1);
  assert.equal(confirm.status, 200, 'the link read as invalid');
  assert.equal(kv.values.has(indexKey), true, 'the page spent a valid link');

  await unsubscribeWithLink(phase1, token);
  miss.show();
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.equal(kv.values.has(indexKey), false);
});

test('phase 1 sync that cannot read a record a save wrote is retried, not answered as off', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const saved = await kv.get<Subscription>(SYNC_READER_KEY, 'json');
  const miss = cachedMissOf(kv, SYNC_READER_KEY);

  await assert.rejects(
    saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase1, SYNC_READER),
    { code: 'EMAIL_UNAVAILABLE', status: 503 },
  );
  miss.show();
  assert.deepEqual(await kv.get<Subscription>(SYNC_READER_KEY, 'json'), saved, 'the sync changed the record');
  assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase1, SYNC_READER)).enabled, true);
});

test('phase 1 reads a missed record again with the shortest KV cache before treating it as unread', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY && !(options as { cacheTtl?: number } | undefined)?.cacheTtl ? null : read(name, options as never)
  )) as typeof kv.get;

  assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase1, SYNC_READER)).enabled, true);
});

test('phase 1 sync of a reader whose object was never reopened still answers that the digest is off', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase1, SYNC_READER)).enabled, false);
});

test('phase 1 counts a reader whose KV read returned nothing after a save as held, so the window is not clean', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  cachedMissOf(kv, SYNC_READER_KEY);
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    calls.push(new URL(String(input)).hostname);
    return jsonResponse(200, { results: [] });
  };
  try {
    const result = await runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' }, DIGEST_RUN.getTime());
    assert.deepEqual(result.failureCodes, { EMAIL_SUBSCRIPTION_HELD: 1 });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, []);
});

test('a reader who subscribes again in phase 1 is moved in at phase 2', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  await unsubscribeWithLink(phase1, (await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);

  const moved = await loadSubscriptionWithState(phase2, SYNC_READER_KEY);
  assert.equal(moved?.enabled, true);
  assert.equal(moved?.email, SYNC_READER.email);
});

test('an unsubscribe a phase 1 Worker handles after the reader moved leaves no subscription in the object', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken;
  assert.ok(token);

  await unsubscribeWithLink(phase1, token);

  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('rolling phase 2 back to phase 1 keeps what phase 2 saved, and phase 2 can start again', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), phase2, SYNC_READER);
  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid });

  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.maxPapers, 10);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 5 }), phase1, SYNC_READER);

  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.maxPapers, 5);
});

test('rolled back to phase 1 after phase 2 cancelled a moved reader, the record from before the move never answers for their new subscription', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const beforeMove = kv.values.get(SYNC_READER_KEY)!;
  const oldToken = (JSON.parse(beforeMove) as Subscription).unsubscribeToken!;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, oldToken);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
  // Back on phase 1 the reader subscribes again, where KV still caches the
  // record from before the move and the cancelled link's index.
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const current = kv.values.get(SYNC_READER_KEY)!;
  const token = (JSON.parse(current) as Subscription).unsubscribeToken!;
  const get = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY ? JSON.parse(beforeMove) : get(name, options as never)
  )) as typeof kv.get;
  kv.values.set(`notification:unsubscribe:${oldToken}`, SYNC_READER.uid);

  assert.notEqual((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.unsubscribeToken, oldToken, 'phase 1 read the cancelled subscription');
  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 400);
  assert.equal(kv.values.get(SYNC_READER_KEY), current, 'the old link cancelled the new subscription');
  await unsubscribeWithLink(phase1, token);
  kv.get = get;
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('a phase 1 Worker beside phase 2 reads a moved reader without moving them back, so a stale KV read in phase 2 keeps them', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);

  // The schedule of a phase 1 Worker that is still running reads the reader.
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.enabled, true);
  // Phase 2 elsewhere still reads the index from its KV cache.
  await kv.put(SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid }));

  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
});

test('the app turning the digest off in phase 1 after the reader moved also removes the unsubscribe link', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken;
  assert.ok(kv.values.has(`notification:unsubscribe:${token}`));

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase1, SYNC_READER);

  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

test('in phase 1 a stale KV copy read after an unsubscribe is not synced back, reopened or sent', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut({
    enabled: true, maxPapers: 5, follows: [scheduledFollow('author', 'A1', 'Ada Author')], previewItems: [],
  }), phase1, SYNC_READER);
  const record = await kv.get<Subscription>(SYNC_READER_KEY, 'json');
  await unsubscribeWithLink(phase1, record?.unsubscribeToken);
  // Another location still reads the record the unsubscribe deleted.
  const stale = JSON.stringify(record);
  kv.values.set(SYNC_READER_KEY, stale);

  const synced = await saveSubscription(preferencesPut(SYNC_WITH_NEW_FOLLOW), phase1, SYNC_READER);

  assert.equal(synced.enabled, false);
  assert.equal(kv.values.get(SYNC_READER_KEY), stale, 'the sync wrote the cancelled record back');
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null, 'the sync reopened the object');
  await withDigestUpstream(answerWithOneRecentWork, async (upstream) => {
    const summary = await runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' }, DIGEST_RUN.getTime());
    assert.equal(summary.sent, 0);
    assert.deepEqual(Object.keys(upstream.emailsTo), []);
  });
});

test('the phase 1 schedule keeps a subscriber whose KV read missed the record', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  // The schedule's location still caches a miss for the key the list returned.
  const baseGet = kv.get.bind(kv);
  kv.get = (async (key: string, options?: unknown) => (key === SYNC_READER_KEY ? null : baseGet(key, options as never))) as typeof kv.get;

  await runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' }, Date.parse('2026-08-10T08:00:00.000Z'));

  kv.get = baseGet;
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.enabled, true);
});

test('the schedule removes an index that points at no subscription', async () => {
  const kv = createMemoryKv({ [SYNC_READER_KEY]: { uid: SYNC_READER.uid } });
  // The reader's object was written, here by an unsubscribe.
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'write', expectedVersion: 0, subscription: null });

  await runEmailNotificationSchedule(emailEnvironment(kv), Date.parse('2026-08-10T08:00:00.000Z'));

  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
});

test('the phase 2 schedule keeps a record its stale KV read missed while the reader\'s object is still open', async () => {
  const legacy = digestSubscription({ uid: SYNC_READER.uid });
  const kv = createMemoryKv({ [SYNC_READER_KEY]: legacy });
  const baseGet = kv.get.bind(kv);
  kv.get = (async (key: string, options?: unknown) => (key === SYNC_READER_KEY ? null : baseGet(key, options as never))) as typeof kv.get;

  await runEmailNotificationSchedule(emailEnvironment(kv), Date.parse('2026-08-10T08:00:00.000Z'));

  kv.get = baseGet;
  assert.equal((await storedSubscriptionWithState(kv, SYNC_READER_KEY))?.unsubscribeToken, legacy.unsubscribeToken);
});

test('in phase 1 an unsubscribe that lands while a sync computes its write is not undone', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken;
  // The sync read the open object; the unsubscribe closes it before the sync reopens it.
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark', () => unsubscribeWithLink(phase1, token));

  const synced = await saveSubscription(preferencesPut(SYNC_WITH_NEW_FOLLOW), { ...phase1, EMAIL_SUBSCRIPTIONS: stores }, SYNC_READER);

  assert.ok(stores.intercepted);
  assert.equal(synced.enabled, false);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(SYNC_READER_KEY), false, 'the sync wrote the cancelled record back');
  assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false, 'the sync restored the unsubscribe link');
});

test('a phase 1 save that reads a cached full KV copy of a moved reader writes their object, not KV', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const full = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
  // The phase 1 isolate still reads the full record from its KV cache.
  kv.values.set(SYNC_READER_KEY, full);

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), phase1, SYNC_READER);
  // The mover's index write lands last.
  await kv.put(SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid }));

  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.maxPapers, 10);
});

test('in phase 1 a second POST from the same unsubscribe link that reads stale KV copies shows the unsubscribed page', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const record = kv.values.get(SYNC_READER_KEY)!;
  const token = (JSON.parse(record) as Subscription).unsubscribeToken;
  await unsubscribeWithLink(phase1, token);
  // The second request's location still caches the record and the token index.
  kv.values.set(SYNC_READER_KEY, record);
  kv.values.set(`notification:unsubscribe:${token}`, SYNC_READER.uid);

  await unsubscribeWithLink(phase1, token);
});

// A reader who unsubscribed and subscribed again, read where KV still caches
// the record from before the unsubscribe.
async function resubscribedOverStaleCopy(kv: ReturnType<typeof createMemoryKv>, phase1: WorkerEnv) {
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const before = kv.values.get(SYNC_READER_KEY)!;
  const oldToken = (JSON.parse(before) as Subscription).unsubscribeToken;
  await unsubscribeWithLink(phase1, oldToken);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const current = kv.values.get(SYNC_READER_KEY)!;
  const read = kv.get.bind(kv);
  let stale = true;
  kv.get = (async (name: string, options?: unknown) => (
    stale && name === SYNC_READER_KEY ? JSON.parse(before) : read(name, options as never)
  )) as typeof kv.get;
  return { current, token: (JSON.parse(current) as Subscription).unsubscribeToken, oldToken, show: () => { stale = false; } };
}

test('in phase 1 a link from before an earlier unsubscribe does not cancel the new subscription where KV caches the old record and link', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token, oldToken, show } = await resubscribedOverStaleCopy(kv, phase1);
  const oldIndexKey = `notification:unsubscribe:${oldToken}`;
  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;

  // Each request's location still caches the old link's index, which the unsubscribe deleted.
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink), phase1)).status, 400);
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 400);
  assert.equal(kv.values.get(SYNC_READER_KEY), current, 'the old link cancelled the new subscription');
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the old link removed the new one');

  await unsubscribeWithLink(phase1, token);
  show();
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

// The reader turns the digest off in the app and on again while a link's POST
// is between accepting its token and cancelling: `cancels` picks that call.
async function resubscribedDuringLink(env: WorkerEnv, kv: ReturnType<typeof createMemoryKv>, cancels: (payload: { action?: string; migratable?: boolean }) => boolean, init?: RequestInit) {
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
  const oldToken = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!.unsubscribeToken!;
  let token = '';
  const stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, cancels, async () => {
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), env, SYNC_READER);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
    token = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!.unsubscribeToken!;
  });
  const link = `https://example.com/notifications/unsubscribe?token=${oldToken}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST', ...init }), { ...env, EMAIL_SUBSCRIPTIONS: stores });
  assert.ok(stores.intercepted);
  assert.notEqual(token, oldToken);
  return { page, token, records: new Map(kv.values) };
}

const ONE_CLICK_POST = { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' };

for (const [name, init] of [['the page\'s', undefined], ['a mail client\'s one-click', ONE_CLICK_POST]] as const) {
  test(`in phase 1 a re-subscription that lands between an old link's check and ${name} POST is not cancelled`, async () => {
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    const { page, token, records } = await resubscribedDuringLink(phase1, kv, payload => payload.action === 'mark' && payload.migratable === false, init);

    assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.unsubscribeToken, token, 'the old link cancelled the new subscription');
    assert.ok(records.has(SYNC_READER_KEY), 'the old link deleted the new record');
    assert.equal(records.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the old link removed the new one');
    assert.equal(page.status, 400);

    await unsubscribeWithLink(phase1, token);
    assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
    assert.equal(kv.values.size, 0);
  });
}

test('a re-subscription that lands between an old link\'s check and its cancellation is not cancelled where the object is the record', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  const { page, token, records } = await resubscribedDuringLink(phase2, kv, payload => payload.action === 'write');

  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, token, 'the old link cancelled the new subscription');
  assert.deepEqual(JSON.parse(records.get(SYNC_READER_KEY)!), { uid: SYNC_READER.uid }, 'the old link took the reader off the schedule');
  assert.equal(records.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the old link removed the new one');
  assert.equal(page.status, 400);
});

test('a Settings re-subscription between a link\'s check and its close is kept where phase 2 has not moved the reader yet', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  // This location still caches a miss of the KV record, so phase 2 does not move the reader.
  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (name === SYNC_READER_KEY ? null : read(name, options as never))) as typeof kv.get;
  let newToken = '';
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, async () => {
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
    newToken = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!.unsubscribeToken!;
  });
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...phase2, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.notEqual(newToken, token);
  assert.equal(page.status, 400);
  kv.get = read;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, newToken, 'the link cancelled the new subscription');
});

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? 1 : 2}: a link that a Settings re-subscription overtakes after its close still removes the cancelled subscription's delivery state`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    // In phase 2, a reader not moved in yet, whose KV read returns an older record of the subscription.
    const { token, stateId, show } = await unmovedInPhase2(kv, phase1, 'older');
    if (source === 'kv') show();
    const stateKey = `${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`;
    kv.values.set(stateKey, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
    let closed = false;
    let newToken = '';
    const stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, (payload) => {
      if (payload.action === 'mark' && payload.migratable === false) closed = true;
      else if (closed && payload.action === 'read') return true;
      return false;
    }, async () => {
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
      newToken = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!.unsubscribeToken!;
    });
    const link = `https://example.com/notifications/unsubscribe?token=${token}`;
    const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...env, EMAIL_SUBSCRIPTIONS: stores });

    assert.ok(stores.intercepted);
    assert.equal(page.status, 400);
    assert.notEqual(newToken, token);
    assert.equal((await loadSubscriptionWithState(env, SYNC_READER_KEY))?.unsubscribeToken, newToken, 'the link cancelled the new subscription');
    assert.equal(kv.values.has(stateKey), false, 'the cancelled subscription\'s delivery state was left');
    assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false, 'the cancelled subscription\'s link was left');
    assert.equal(kv.values.get(`notification:unsubscribe:${newToken}`), SYNC_READER.uid, 'the link removed the new subscription\'s');
  });
}

test('a link of a subscription phase 2 saved still cancels it from phase 1, after the object held an earlier token', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const first = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  // Phase 2 moves the reader in, then Settings turns the digest off and on.
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, first);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
  const second = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!.unsubscribeToken!;
  assert.notEqual(second, first);

  await unsubscribeWithLink(phase1, second);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
});

// What a reader's KV and object hold, to show a request wrote nothing.
async function storedState(kv: ReturnType<typeof createMemoryKv>) {
  return { kv: new Map(kv.values), object: await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) };
}

test('in phase 1 a Settings save that reads a cached miss keeps the link of the subscription\'s earlier emails', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const miss = cachedMissOf(kv, SYNC_READER_KEY);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase1, SYNC_READER);
  miss.show();

  const saved = await loadSubscriptionWithState(phase1, SYNC_READER_KEY);
  assert.equal(saved?.maxPapers, 3);
  assert.equal(saved?.unsubscribeToken, token, 'the save gave the subscription a new link');
  await unsubscribeWithLink(phase1, token);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

// A reader phase 1 saved twice, whose phase 2 KV reads miss the last save or
// return the one before it, so phase 2 has not moved them in. `show` ends that.
async function unmovedInPhase2(kv: ReturnType<typeof createMemoryKv>, phase1: WorkerEnv, read: 'miss' | 'older') {
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const older = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 4 }), phase1, SYNC_READER);
  const current = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  const get = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY ? (read === 'miss' ? null : older) : get(name, options as never)
  )) as typeof kv.get;
  return { token: current.unsubscribeToken!, stateId: current.stateId!, show: () => { kv.get = get; } };
}

test('a phase 2 Settings save whose KV read returns an older record of the subscription keeps the link of its earlier emails', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { token, show } = await unmovedInPhase2(kv, phase1, 'older');

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER);
  show();

  const saved = await loadSubscriptionWithState(phase2, SYNC_READER_KEY);
  assert.equal(saved?.maxPapers, 3);
  assert.equal(saved?.unsubscribeToken, token, 'the save gave the subscription a new link');
  await unsubscribeWithLink(phase2, token);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
});

test('a phase 2 Settings save whose KV read returns an older record writes nothing where the object names no token', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await unmovedInPhase2(kv, phase1, 'older');
  // A Worker from before ENG-193 reopened the object without a token, so
  // nothing shows that the older record is the subscription it reopened.
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  const before = await storedState(kv);

  await assert.rejects(
    saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER),
    { code: 'EMAIL_UNAVAILABLE', status: 503 },
  );
  assert.deepEqual(await storedState(kv), before);
});

for (const read of ['miss', 'older'] as const) {
  test(`a phase 2 sync whose KV read ${read === 'miss' ? 'misses the record' : 'returns an older record'} of a reader not moved in yet writes nothing and is retried, not answered as off`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const { show } = await unmovedInPhase2(kv, phase1, read);
    const before = await storedState(kv);

    const sync = { ...SYNC_WITH_NEW_FOLLOW, maxPapers: 10 };
    await assert.rejects(
      saveSubscription(preferencesPut(sync), phase2, SYNC_READER),
      { code: 'EMAIL_UNAVAILABLE', status: 503 },
    );
    assert.deepEqual(await storedState(kv), before);
    show();
    const synced = await saveSubscription(preferencesPut(sync), phase2, SYNC_READER);
    assert.equal(synced.enabled, true);
    assert.equal(synced.maxPapers, 5, 'the sync replaced the stored size');
    assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.follows?.length, 2);
  });
}

test('a phase 2 Settings save whose KV read misses the record of a reader not moved in yet writes nothing and is retried, and keeps the subscription\'s link and delivery state once KV shows it', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { token, stateId, show } = await unmovedInPhase2(kv, phase1, 'miss');
  const before = await storedState(kv);

  await assert.rejects(
    saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER),
    { code: 'EMAIL_UNAVAILABLE', status: 503 },
  );
  assert.deepEqual(await storedState(kv), before, 'the save wrote over a record it could not read');
  show();
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER);

  const saved = await loadSubscriptionWithState(phase2, SYNC_READER_KEY);
  assert.equal(saved?.maxPapers, 3);
  assert.equal(saved?.unsubscribeToken, token, 'the save gave the subscription a new link');
  assert.equal(saved?.stateId, stateId, 'the save gave the subscription a new delivery state');
});

test('a Settings save of a brand-new subscriber, or of a reader whose object a cancellation closed, subscribes them with a new link in both phases', async () => {
  for (const source of ['kv', 'object'] as const) {
    const kv = createMemoryKv();
    const env = { ...twoPhases(kv).phase1, EMAIL_SUBSCRIPTION_SOURCE: source };
    // Never written: version 0.
    assert.equal((await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER)).enabled, true);
    const first = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!;
    await unsubscribeWithLink(env, first.unsubscribeToken);
    // Closed by that cancellation, while this location still caches its record.
    kv.values.set(SYNC_READER_KEY, JSON.stringify(first));

    assert.equal((await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER)).enabled, true, source);
    const second = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!;
    assert.notEqual(second.unsubscribeToken, first.unsubscribeToken, source);
    assert.notEqual(second.stateId, first.stateId, source);
  }
});

test('a phase 2 sync that changes nothing replaces the KV record a move left when its index write failed', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const write = kv.put.bind(kv);
  kv.put = async (key: string, value: string) => {
    if (key === SYNC_READER_KEY) throw new Error('KV PUT failed: 503');
    return write(key, value);
  };
  await assert.rejects(() => loadSubscriptionWithState(phase2, SYNC_READER_KEY), /KV PUT failed/);
  kv.put = write;

  assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase2, SYNC_READER)).enabled, true);

  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid });
});

// The ways a phase 1 save can reopen a reader's object and leave KV without
// its record (worker/README.md, the unresolved case).
const LOST_RECORDS = [
  'the KV write of a first save failed',
  'the object\'s answer to a first save was lost',
  'the KV record of the last save was lost',
  'the KV record of the last save was lost where the object names no token',
] as const;

// The reader's objects, losing the answer of the first reopening mark after it lands.
function losingReopenAnswer(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>) {
  let lost = false;
  return {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        const response = await stores.get(id).fetch(url, init);
        const payload = JSON.parse(String(init.body)) as { action?: string; migratable?: boolean };
        if (!lost && payload.action === 'mark' && payload.migratable === true) {
          lost = true;
          throw new Error('Durable Object answer lost');
        }
        return response;
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
}

// Leaves the reader's object reopened by a phase 1 save and KV holding nothing
// of theirs. Returns the token the object names, if any, and the lost record's.
async function lostRecordOf(kv: ReturnType<typeof createMemoryKv>, phase1: WorkerEnv, lost: typeof LOST_RECORDS[number]) {
  if (lost === 'the KV write of a first save failed') {
    const write = kv.put.bind(kv);
    kv.put = async (key: string, value: string) => {
      if (key === SYNC_READER_KEY) throw new Error('KV PUT failed: 503');
      return write(key, value);
    };
    await assert.rejects(saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER), /KV PUT failed/);
    kv.put = write;
  } else if (lost === 'the object\'s answer to a first save was lost') {
    const losing = { ...phase1, EMAIL_SUBSCRIPTIONS: losingReopenAnswer(phase1.EMAIL_SUBSCRIPTIONS!) };
    await assert.rejects(saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), losing, SYNC_READER), /answer lost/);
  } else {
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  }
  const { version, token } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) as { version: number; token?: string };
  if (lost === 'the KV record of the last save was lost where the object names no token') {
    // A Worker from before ENG-193 reopened the object without a token.
    await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  }
  // The record never landed, or its KV write was lost with the link's index.
  kv.values.clear();
  const named = (await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) as { version: number; token?: string }).token;
  return { token: named, recordToken: token! };
}

// worker/README.md: phase 1 cannot tell a lost record from a cached miss
// either, so a sync answers 503, but the reader's own save writes it again.
for (const lost of LOST_RECORDS) {
  test(`phase 1: a sync of a reader whose record was lost (${lost}) answers 503 and writes nothing, and their next save subscribes them again`, async () => {
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    const { token } = await lostRecordOf(kv, phase1, lost);
    const before = await storedState(kv);

    await assert.rejects(saveSubscription(preferencesPut(SYNC_WITH_NEW_FOLLOW), phase1, SYNC_READER), { code: 'EMAIL_UNAVAILABLE', status: 503 });
    assert.deepEqual(await storedState(kv), before, 'the sync subscribed the reader without the lost record');
    assert.equal((await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER)).enabled, true);

    const saved = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!;
    // Where the object names the subscription's token, the links of its emails keep working.
    if (token) assert.equal(saved.unsubscribeToken, token, 'the save gave the subscription a new link');
    await unsubscribeWithLink(phase1, saved.unsubscribeToken);
    assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  });
}

// worker/README.md, phase 2: a record that is really lost cannot be told from
// a cached miss, so its reader's saves keep answering 503 (unresolved).
for (const lost of LOST_RECORDS) {
  test(`phase 2: a save or sync of a reader whose record was lost (${lost}) answers 503 and writes nothing`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const { token, recordToken } = await lostRecordOf(kv, phase1, lost);
    const before = await storedState(kv);

    for (const body of [SUBSCRIBE_ONE_FOLLOW, { ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }, SYNC_WITH_NEW_FOLLOW]) {
      await assert.rejects(saveSubscription(preferencesPut(body), phase2, SYNC_READER), { code: 'EMAIL_UNAVAILABLE', status: 503 });
    }
    assert.deepEqual(await storedState(kv), before, 'a save subscribed the reader without the lost record');
    assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
    kv.values.set(`notification:unsubscribe:${recordToken}`, SYNC_READER.uid);
    const link = `https://example.com/notifications/unsubscribe?token=${recordToken}`;
    const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), phase2);
    // A link with the token the object names still cancels; without one, nothing proves the link.
    assert.equal(page.status, token ? 200 : 503);
  });
}

// The reader's objects, whose reads fail before they reach them.
function failingReads(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>) {
  return {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        if ((JSON.parse(String(init.body)) as { action?: string }).action === 'read') throw new Error('Durable Object read failed');
        return stores.get(id).fetch(url, init);
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
}

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? 1 : 2}: a save or sync whose KV read or object call fails answers with that error and writes nothing, even over a lost record`, async () => {
    for (const reader of ['subscribed', 'lost'] as const) {
      for (const failing of ['KV', 'object'] as const) {
        const kv = createMemoryKv();
        const { phase1 } = twoPhases(kv);
        await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
        if (reader === 'lost') kv.values.clear();
        const before = await storedState(kv);
        const get = kv.get.bind(kv);
        if (failing === 'KV') {
          kv.get = (async (name: string, options?: unknown) => {
            if (name === SYNC_READER_KEY) throw new Error('KV GET failed: 503');
            return get(name, options as never);
          }) as typeof kv.get;
        }
        const env = {
          ...phase1,
          EMAIL_SUBSCRIPTION_SOURCE: source,
          ...(failing === 'object' ? { EMAIL_SUBSCRIPTIONS: failingReads(phase1.EMAIL_SUBSCRIPTIONS!) } : {}),
        };

        for (const body of [SUBSCRIBE_ONE_FOLLOW, { ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }, SYNC_WITH_NEW_FOLLOW]) {
          await assert.rejects(saveSubscription(preferencesPut(body), env, SYNC_READER), /KV GET failed|Durable Object read failed/, `${reader}, ${failing}`);
        }
        kv.get = get;
        assert.deepEqual(await storedState(kv), before, `a save or sync wrote after its ${failing} read failed (${reader})`);
      }
    }
  });
}

test('phase 1: a save or sync whose second read of a missing record, with the shortest KV cache, fails answers with that error and writes nothing', async () => {
  for (const reader of ['lost', 'cached miss'] as const) {
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
    if (reader === 'lost') kv.values.clear();
    const before = await storedState(kv);
    const get = kv.get.bind(kv);
    // The first read misses the record; only the second, shortest-cache one fails.
    kv.get = (async (name: string, options?: unknown) => {
      if (name !== SYNC_READER_KEY) return get(name, options as never);
      if (typeof options === 'object' && options !== null && 'cacheTtl' in options) throw new Error('KV GET failed: 503');
      return null;
    }) as typeof kv.get;

    for (const body of [SUBSCRIBE_ONE_FOLLOW, { ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }, SYNC_WITH_NEW_FOLLOW]) {
      await assert.rejects(saveSubscription(preferencesPut(body), phase1, SYNC_READER), /KV GET failed/, reader);
    }
    kv.get = get;
    assert.deepEqual(await storedState(kv), before, `a save or sync wrote after that read failed (${reader})`);
  }
});

test('a save of a reader whose lost record a Settings switch-off cancelled subscribes them again with a new link', async () => {
  for (const source of ['kv', 'object'] as const) {
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    const env = { ...phase1, EMAIL_SUBSCRIPTION_SOURCE: source };
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
    const lost = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!;
    kv.values.clear();

    assert.equal((await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), env, SYNC_READER)).enabled, false);
    assert.equal((await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER)).enabled, true, source);

    assert.notEqual((await loadSubscriptionWithState(env, SYNC_READER_KEY))?.unsubscribeToken, lost.unsubscribeToken, source);
  }
});

for (const cancel of ['a save with the digest off', 'an unsubscribe link', 'an account deletion'] as const) {
  for (const read of ['miss', 'older'] as const) {
    test(`phase 2 ${cancel} of a reader not moved in yet (KV read: ${read}) leaves no link, record or delivery state the read named`, async () => {
      const kv = createMemoryKv();
      const { phase1, phase2 } = twoPhases(kv);
      const { token, stateId, show } = await unmovedInPhase2(kv, phase1, read);
      const stateKey = `${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`;
      kv.values.set(stateKey, JSON.stringify({ lastSentAt: '2026-08-03T07:00:00.000Z', sentPaperKeys: ['paper-1'] }));

      if (cancel === 'a save with the digest off') {
        await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
      } else if (cancel === 'an unsubscribe link') {
        await unsubscribeWithLink(phase2, token);
      } else {
        await purgeEmailSubscription(phase2, SYNC_READER.uid);
      }
      show();

      const object = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) as { subscription: Subscription | null; token?: string };
      assert.equal(object.subscription, null);
      assert.equal(object.token, undefined);
      assert.equal(kv.values.has(SYNC_READER_KEY), false);
      assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false, 'the cancelled subscription\'s link was left');
      // A read that missed the record cannot name its delivery state (worker/README.md, phase 2).
      if (read === 'older') assert.equal(kv.values.has(stateKey), false, 'the delivery state was left');
    });
  }
}

for (const cancel of ['a save with the digest off', 'an unsubscribe link', 'an account deletion'] as const) {
  test(`a phase 2 Settings save over an older KV copy of the same subscription keeps its delivery state, and ${cancel} afterwards removes it`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const { token, stateId, show } = await unmovedInPhase2(kv, phase1, 'older');
    const sentAt = '2026-08-03T07:00:00.000Z';
    kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({
      lastSentAt: sentAt,
      lastDelivery: { status: 'sent', kind: 'digest', at: sentAt, paperCount: 1, partial: false },
      sentPaperKeys: ['paper-1'],
    }));

    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER);
    show();

    const saved = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!;
    assert.equal(saved.maxPapers, 3);
    assert.deepEqual(saved.sentPaperKeys, ['paper-1']);
    assert.equal(isSubscriptionDue(saved, new Date('2026-08-03T09:00:00.000Z')), false, 'the save made that Monday\'s digest due again');
    if (cancel === 'a save with the digest off') {
      await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
    } else if (cancel === 'an unsubscribe link') {
      await unsubscribeWithLink(phase2, token);
    } else {
      await purgeEmailSubscription(phase2, SYNC_READER.uid);
    }

    assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
    assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state of the subscription was left');
  });
}

test('a phase 2 Settings save over an older KV copy of a subscription from before delivery states had an id keeps its delivery state too', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const token = 'legacy-token-000000000001';
  const older = { ...SYNC_READER, ...SUBSCRIBE_ONE_FOLLOW, unsubscribeToken: token, createdAt: '2026-08-01T00:00:00.000Z' };
  kv.values.set(SYNC_READER_KEY, JSON.stringify(older));
  kv.values.set(`notification:unsubscribe:${token}`, SYNC_READER.uid);
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 4 }), phase1, SYNC_READER);
  const get = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY ? older : get(name, options as never)
  )) as typeof kv.get;

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER);
  kv.get = get;

  assert.deepEqual((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.sentPaperKeys, ['paper-1']);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
  assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state of the subscription was left');
});

// While both versions run during the switch, a phase 1 save of the same
// subscription reopens the object just before a phase 2 write: the move or
// the save that read the KV record is refused, and the record it read is then
// an older copy of that subscription.
test('phase 2 Settings off whose move a phase 1 save refuses during the switch still removes the subscription\'s delivery state', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const { stateId } = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => {
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 2 }), phase1, SYNC_READER);
  });

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), { ...phase2, EMAIL_SUBSCRIPTIONS: stores }, SYNC_READER);

  assert.ok(stores.intercepted);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state of the subscription was left');
});

test('a phase 2 Settings save over an older KV copy keeps the subscription\'s delivery state when a phase 1 save refuses its write during the switch', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { token, stateId, show } = await unmovedInPhase2(kv, phase1, 'older');
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => {
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 2 }), phase1, SYNC_READER);
  });

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), { ...phase2, EMAIL_SUBSCRIPTIONS: stores }, SYNC_READER);
  show();

  assert.ok(stores.intercepted);
  const saved = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!;
  assert.equal(saved.maxPapers, 3);
  assert.equal(saved.unsubscribeToken, token);
  assert.deepEqual(saved.sentPaperKeys, ['paper-1']);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);
  assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state of the subscription was left');
});

test('a phase 2 Settings save over a stale KV copy of an earlier, cancelled subscription writes nothing, and never takes that subscription\'s delivery state', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const cancelled = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  await unsubscribeWithLink(phase1, cancelled.unsubscribeToken);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const { unsubscribeToken: token, stateId } = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${cancelled.stateId}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  const before = await storedState(kv);
  const get = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY ? cancelled : get(name, options as never)
  )) as typeof kv.get;

  await assert.rejects(
    saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER),
    { code: 'EMAIL_UNAVAILABLE', status: 503 },
  );
  assert.deepEqual(await storedState(kv), before);
  kv.get = get;
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase2, SYNC_READER);

  const saved = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!;
  assert.equal(saved.maxPapers, 3);
  assert.equal(saved.unsubscribeToken, token);
  assert.equal(saved.stateId, stateId);
  assert.equal(saved.sentPaperKeys, undefined, 'the subscription took the cancelled one\'s sent papers');
});

// Another request (the app's sync, the schedule) moves the reader into their
// object between this request's read of the object and its read of KV.
function movedInDuringFirstRead(kv: ReturnType<typeof createMemoryKv>, phase2: WorkerEnv) {
  const get = kv.get.bind(kv);
  let moved = false;
  kv.get = (async (name: string, options?: unknown) => {
    if (name === SYNC_READER_KEY && !moved) {
      moved = true;
      assert.ok(await loadSubscriptionWithState(phase2, SYNC_READER_KEY));
    }
    return get(name, options as never);
  }) as typeof kv.get;
  return { get moved() { return moved; } };
}

test('a phase 2 unsubscribe link still cancels when another request moves the reader in while it reads them', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken!;
  const race = movedInDuringFirstRead(kv, phase2);

  await unsubscribeWithLink(phase2, token);

  assert.ok(race.moved);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null, 'the page said unsubscribed and the subscription stayed');
  assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false);
});

test('a phase 2 link of an earlier, cancelled subscription gets the invalid-link page when another request moves the reader in while it reads them', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const oldToken = (JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken!;
  await unsubscribeWithLink(phase1, oldToken);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken!;
  // KV still returns the cancelled link's index.
  kv.values.set(`notification:unsubscribe:${oldToken}`, SYNC_READER.uid);
  const race = movedInDuringFirstRead(kv, phase2);

  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;
  const page = await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase2);

  assert.ok(race.moved);
  assert.equal(page.status, 400, 'the page said the earlier link unsubscribed the reader');
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, token);
  assert.equal(kv.values.has(`notification:unsubscribe:${oldToken}`), false);
});

test('phase 2 Settings off cancels a record another request moves in while it reads the reader, with its link and delivery state', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const { stateId } = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  const race = movedInDuringFirstRead(kv, phase2);

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), phase2, SYNC_READER);

  assert.ok(race.moved);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.deepEqual([...kv.values.keys()], [], 'the moved record\'s link or delivery state was left');
});

test('phase 2 Settings off of a reader not moved in yet removes both subscriptions\' links when a re-subscription lands between its close and its delete', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { token, stateId, show } = await unmovedInPhase2(kv, phase1, 'older');
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ sentPaperKeys: ['paper-1'] }));
  const stores = phase2.EMAIL_SUBSCRIPTIONS!;
  let closed = false;
  let resubscribed = '';
  const afterClose = {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        if (closed && !resubscribed) {
          await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
          resubscribed = (await storedRecordOf(kv, SYNC_READER_KEY))!.unsubscribeToken!;
        }
        const response = await stores.get(id).fetch(url, init);
        const payload = JSON.parse(String(init.body)) as { action?: string; migratable?: boolean };
        if (payload.action === 'mark' && payload.migratable === false && response.ok) closed = true;
        return response;
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), { ...phase2, EMAIL_SUBSCRIPTIONS: afterClose }, SYNC_READER);
  show();

  assert.ok(resubscribed && resubscribed !== token);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state of either subscription was left');
});

test('in phase 1 a link from before an earlier unsubscribe does not cancel a re-subscription a Worker from before tokens saved, where KV caches the old record and link', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token, oldToken, show } = await resubscribedOverStaleCopy(kv, phase1);
  // The re-subscription's reopen came from a Worker from before tokens were recorded there.
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  const oldIndexKey = `notification:unsubscribe:${oldToken}`;
  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;

  // Each request's location still caches the old link's index, which the unsubscribe deleted.
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink), phase1)).status, 400);
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 400);
  assert.equal(kv.values.get(SYNC_READER_KEY), current, 'the old link cancelled the new subscription');

  // The current link cannot be told apart while KV shows only the cancelled copy.
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  assert.equal((await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), phase1)).status, 503);
  assert.equal(kv.values.get(SYNC_READER_KEY), current);
  show();
  await unsubscribeWithLink(phase1, token);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('in phase 1 an earlier link over a cached miss changes nothing where the object holds no token, and is spent once KV catches up', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token, oldToken, show } = await resubscribedOverStaleCopy(kv, phase1);
  show();
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  // This location still caches the old link's index and a miss of the record.
  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (name === SYNC_READER_KEY ? null : read(name, options as never))) as typeof kv.get;
  const oldIndexKey = `notification:unsubscribe:${oldToken}`;
  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  const before = new Map(kv.values);
  const object = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });

  assert.equal((await handleEmailUnsubscribe(new Request(oldLink), phase1)).status, 503);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 503);
  assert.deepEqual(new Map(kv.values), before, 'the link changed KV');
  assert.deepEqual(await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }), object, 'the link changed the object');

  kv.get = read;
  kv.values.delete(oldIndexKey);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 400);
  assert.equal(kv.values.get(SYNC_READER_KEY), current);
  await unsubscribeWithLink(phase1, token);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('in phase 1 a link whose object holds no token is left to a retry when the object changes between its check and its close', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  // The object's last reopen came from a Worker from before tokens were recorded there.
  const reopenWithoutToken = async () => {
    const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
    await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  };
  await reopenWithoutToken();
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, reopenWithoutToken);
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...phase1, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.equal(page.status, 503);
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.unsubscribeToken, token, 'the link cancelled without a check');
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid);
  await unsubscribeWithLink(phase1, token);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('in phase 1 an earlier link is spent where the object holds no token and KV shows the new subscription\'s record', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token, oldToken, show } = await resubscribedOverStaleCopy(kv, phase1);
  show();
  // The re-subscription's reopen came from a Worker from before tokens were recorded there.
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  const object = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  const oldIndexKey = `notification:unsubscribe:${oldToken}`;
  const oldLink = `https://example.com/notifications/unsubscribe?token=${oldToken}`;

  // This location still caches the old link's index; the record it reads is the new one.
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink), phase1)).status, 400);
  kv.values.set(oldIndexKey, SYNC_READER.uid);
  assert.equal((await handleEmailUnsubscribe(new Request(oldLink, { method: 'POST' }), phase1)).status, 400);
  assert.equal(kv.values.get(SYNC_READER_KEY), current, 'the old link cancelled the new subscription');
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the old link removed the new one');
  assert.deepEqual(await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }), object, 'the old link changed the object');
});

test('in phase 1 a link checked against its token is left to a retry when a Worker from before ENG-193 subscribes the reader again before its close', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const newToken = 'beforeeng193resubscribe01';
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, async () => {
    // What such a Worker does for Settings off and on: marks that name no token, and a new record.
    const off = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: false });
    kv.values.delete(SYNC_READER_KEY);
    const on = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: off.version });
    kv.values.set(SYNC_READER_KEY, JSON.stringify({ ...digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: newToken }), version: on.version, revision: on.version }));
    kv.values.set(`notification:unsubscribe:${newToken}`, SYNC_READER.uid);
  });
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...phase1, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.equal(page.status, 503);
  assert.equal((JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken, newToken, 'the link cancelled the new subscription');
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the link lost its index before the retry');
  // The retry reads the new subscription's record, which names another token.
  assert.equal((await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), phase1)).status, 400);
  assert.equal((JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken, newToken);
});

test('a link of a reader phase 2 has not moved is left to a retry when a Worker from before ENG-193 subscribes them again before its close', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const newToken = 'beforeeng193resubscribe02';
  // This location caches a miss of the record, so phase 2 does not move the reader.
  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (name === SYNC_READER_KEY ? null : read(name, options as never))) as typeof kv.get;
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, async () => {
    const off = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: false });
    kv.values.delete(SYNC_READER_KEY);
    const on = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: off.version });
    kv.values.set(SYNC_READER_KEY, JSON.stringify({ ...digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: newToken }), version: on.version, revision: on.version }));
    kv.values.set(`notification:unsubscribe:${newToken}`, SYNC_READER.uid);
  });
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...phase2, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.equal(page.status, 503);
  kv.get = read;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, newToken, 'the link cancelled the new subscription');
});

test('in phase 1 a link whose object holds no token is proved by the shortest KV cache when the default read misses', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  // Reads with the default cache still miss the record; reads with the shortest cache see it.
  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY && typeof options !== 'object' ? null : read(name, options as never)
  )) as typeof kv.get;

  await unsubscribeWithLink(phase1, token);
  kv.get = read;
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('in phase 1 a link whose object holds no token is proved by the shortest KV cache when the default read returns the cancelled copy', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token } = await resubscribedOverStaleCopy(kv, phase1);
  const before = JSON.parse(current) as Subscription;
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  // The helper's stale view answers every read; keep it for default reads only.
  const stale = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY && typeof options === 'object' ? JSON.parse(kv.values.get(name) ?? 'null') : stale(name, options as never)
  )) as typeof kv.get;
  assert.equal(before.unsubscribeToken, token);

  await unsubscribeWithLink(phase1, token);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

test('a one-click unsubscribe still lands when a save of the same subscription moves the object between its check and its close', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, async () => {
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase1, SYNC_READER);
  });
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST', ...ONE_CLICK_POST }), { ...phase1, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.equal(page.status, 200);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
});

test('a link\'s second close, after a save of the same subscription, keeps a re-subscription that lands before it', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const token = (await loadSubscriptionWithState(phase1, SYNC_READER_KEY))!.unsubscribeToken!;
  const newToken = 'beforeeng193resubscribe03';
  // Before the first close, a save of the same subscription; before the
  // second, a Worker from before ENG-193 turns the digest off and on.
  const before = [
    async () => { await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 3 }), phase1, SYNC_READER); },
    async () => {
      const off = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: false });
      kv.values.delete(SYNC_READER_KEY);
      const on = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: off.version });
      kv.values.set(SYNC_READER_KEY, JSON.stringify({ ...digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: newToken }), version: on.version, revision: on.version }));
      kv.values.set(`notification:unsubscribe:${newToken}`, SYNC_READER.uid);
    },
  ];
  const stores = phase1.EMAIL_SUBSCRIPTIONS!;
  const closes = {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        const payload = JSON.parse(String(init.body)) as { action?: string; migratable?: boolean; token?: string };
        if (payload.action === 'mark' && payload.migratable === false && payload.token) await before.shift()?.();
        return stores.get(id).fetch(url, init);
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), { ...phase1, EMAIL_SUBSCRIPTIONS: closes });

  assert.equal(before.length, 0, 'the link did not close twice');
  assert.equal(page.status, 503);
  assert.equal((JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription).unsubscribeToken, newToken, 'the second close cancelled the new subscription');
});

test('the link of a subscription saved before phase 1 still cancels it', async () => {
  const kv = createMemoryKv({
    [SYNC_READER_KEY]: digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: 'beforephase1token0001' }),
    'notification:unsubscribe:beforephase1token0001': SYNC_READER.uid,
  });
  const { phase1 } = twoPhases(kv);
  const link = 'https://example.com/notifications/unsubscribe?token=beforephase1token0001';
  assert.equal((await handleEmailUnsubscribe(new Request(link), phase1)).status, 200);
  await unsubscribeWithLink(phase1, 'beforephase1token0001');
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(kv.values.has('notification:unsubscribe:beforephase1token0001'), false);
});

test('in phase 1 the link of a subscription whose object never learned its token waits while KV caches an older record, then cancels it', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, token, show } = await resubscribedOverStaleCopy(kv, phase1);
  // The object's last reopen came from a Worker from before tokens were recorded there.
  const { version } = await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' });
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'mark', migratable: true, expectedVersion: version });
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;

  assert.equal((await handleEmailUnsubscribe(new Request(link), phase1)).status, 503);
  assert.equal((await handleEmailUnsubscribe(new Request(link, { method: 'POST' }), phase1)).status, 503);
  assert.equal(kv.values.get(SYNC_READER_KEY), current);
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid);

  show();
  await unsubscribeWithLink(phase1, token);
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

test('in phase 1 the new unsubscribe link still works where KV caches the record from before an earlier unsubscribe', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { token, show } = await resubscribedOverStaleCopy(kv, phase1);
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;

  assert.equal((await handleEmailUnsubscribe(new Request(link), phase1)).status, 200);
  assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid, 'the link was deleted');
  await unsubscribeWithLink(phase1, token);

  show();
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false);
});

test('a phase 1 sync that reads the record from before an earlier unsubscribe does not write its token back', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const { current, show } = await resubscribedOverStaleCopy(kv, phase1);

  await assert.rejects(
    saveSubscription(preferencesPut(SYNC_WITH_NEW_FOLLOW), phase1, SYNC_READER),
    { code: 'EMAIL_UNAVAILABLE', status: 503 },
  );
  show();
  assert.equal(kv.values.get(SYNC_READER_KEY), current, 'the sync changed the record');
});

test('an unsubscribe that lands after a sync read the subscription stays unsubscribed', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] }), env, SYNC_READER);
  const token = (await storedSubscriptionWithState(kv, SYNC_READER_KEY))?.unsubscribeToken;
  // The sync reads the enabled subscription; the reader unsubscribes before
  // the sync gets to write.
  const stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', () => unsubscribeWithLink(env, token));

  const synced = await saveSubscription(preferencesPut(SYNC_WITH_NEW_FOLLOW), { ...env, EMAIL_SUBSCRIPTIONS: stores }, SYNC_READER);

  assert.ok(stores.intercepted);
  assert.equal(synced.enabled, false);
  assert.equal(await storedSubscriptionWithState(kv, SYNC_READER_KEY), null);
  assert.equal(kv.values.size, 0, 'the sync brought back the subscription or its token');
});

test('the KV copy an earlier Worker left never wins over the reader\'s object, however old it is', async () => {
  const kv = createMemoryKv();
  const expiring = new Map<string, number>();
  const basePut = kv.put.bind(kv);
  kv.put = async (key, value, options) => {
    if (options?.expirationTtl) expiring.set(key, options.expirationTtl);
    return basePut(key, value, options);
  };
  const env = emailEnvironment(kv);
  await saveSubscription(preferencesPut({
    enabled: true,
    maxPapers: 5,
    follows: [scheduledFollow('author', 'A1', 'Ada Author'), scheduledFollow('author', 'A2', 'Alan Author')],
    previewItems: [],
  }), env, SYNC_READER);
  const oldCopy = { ...(await storedSubscriptionWithState(kv, SYNC_READER_KEY))! };
  delete oldCopy.version;
  // The reader moves to a new address and stops following A2.
  await saveSubscription(preferencesPut({
    sync: true, enabled: true, maxPapers: 5, follows: [scheduledFollow('author', 'A1', 'Ada Author')], previewItems: [],
  }), env, { ...SYNC_READER, email: 'new@example.com' });
  // Thirty days pass with no sync, and KV drops whatever expired meanwhile.
  expiring.forEach((ttl, key) => { if (ttl <= 30 * 24 * 60 * 60) kv.values.delete(key); });
  // The record as an earlier Worker kept it in KV is still there.
  kv.values.set(SYNC_READER_KEY, JSON.stringify(oldCopy));

  await withDigestUpstream(answerWithOneRecentWork, async (upstream) => {
    const summary = await runEmailNotificationSchedule(env, DIGEST_RUN.getTime());

    assert.equal(summary.sent, 1);
    assert.deepEqual(Object.keys(upstream.emailsTo), ['new@example.com']);
    assert.equal(upstream.openAlex.byQuery['author.id:A2'], undefined, 'the digest asked for an author the reader unfollowed');
  });
});

test('an address changed while the digest is being reserved cancels the prepared draft, and the next window prepares it again', async () => {
  const kv = createMemoryKv();
  const env = emailEnvironment(kv);
  await saveSubscription(preferencesPut({
    enabled: true, maxPapers: 5, follows: [scheduledFollow('author', 'A1', 'Ada Author')], previewItems: [],
  }), env, SYNC_READER);
  // The new address lands between the draft's reservation and its send.
  const basePut = kv.put.bind(kv);
  let changed = false;
  kv.put = async (key, value, options) => {
    const written = await basePut(key, value, options);
    if (key.startsWith(deliveryLedgerPrefix) && !changed) {
      changed = true;
      await saveSubscription(preferencesPut({
        sync: true, enabled: true, maxPapers: 5, follows: [scheduledFollow('author', 'A1', 'Ada Author')], previewItems: [],
      }), env, { ...SYNC_READER, email: 'new@example.com' });
    }
    return written;
  };

  await withDigestUpstream(answerWithOneRecentWork, async (upstream) => {
    const cancelled = await runEmailNotificationSchedule(env, DIGEST_RUN.getTime());
    assert.ok(changed);
    assert.equal(cancelled.sent, 0);
    assert.deepEqual(upstream.emailsTo, {}, 'the draft went out after the address changed');

    const next = await runEmailNotificationSchedule(env, DIGEST_RUN.getTime() + 20 * 60 * 1000);
    assert.equal(next.sent, 1);
    assert.deepEqual(Object.keys(upstream.emailsTo), ['new@example.com']);
  });
});

test('a background sync refreshes follows and previews and keeps the stored settings', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  await saveSubscription(preferencesPut({
    enabled: true,
    maxPapers: 10,
    follows: [digestFollow()],
    previewItems: [],
  }), env, SYNC_READER);
  const before = await storedSubscriptionWithState(kv, SYNC_READER_KEY);
  assert.ok(before);

  // The tab loaded when the digest carried 3 papers; the reader has since
  // chosen 10 on another device.
  const saved = await saveSubscription(preferencesPut({
    sync: true,
    enabled: true,
    maxPapers: 3,
    follows: [digestFollow(), digestFollow('A2', 'Grace Hopper')],
    previewItems: [{ id: 'fresh-paper', title: 'A fresh paper' }],
  }), env, SYNC_READER);

  assert.equal(saved.enabled, true);
  assert.equal(saved.maxPapers, 10);
  const after = await storedSubscriptionWithState(kv, SYNC_READER_KEY);
  assert.ok(after);
  assert.equal(after.maxPapers, 10);
  assert.deepEqual(after.follows?.map(follow => follow.canonicalId), ['A1', 'A2']);
  assert.deepEqual(after.previewItems?.map(paper => paper.id), ['fresh-paper']);
  // The same subscription, so the links in emails already sent still work.
  assert.equal(after.unsubscribeToken, before.unsubscribeToken);
  assert.equal(after.stateId, before.stateId);
  assert.equal(await kv.get(`notification:unsubscribe:${before.unsubscribeToken}`), SYNC_READER.uid);

  // Deleting the account erases the subscription and its indexes.
  await purgeEmailSubscription(env, SYNC_READER.uid);
  assert.equal(await storedSubscriptionWithState(kv, SYNC_READER_KEY), null);
  assert.equal(kv.values.size, 0);
});

test('a background sync writes nothing unless follows, previews, name or address changed', async () => {
  const body = {
    enabled: true,
    maxPapers: 5,
    follows: [digestFollow()],
    previewItems: [{ id: 'paper-1', title: 'A paper', authors: [{ name: 'Ada Lovelace' }] }],
  };
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  await saveSubscription(preferencesPut(body), env, SYNC_READER);
  const puts: string[] = [];
  const basePut = kv.put.bind(kv);
  kv.put = async (key, value, options) => {
    puts.push(key);
    return basePut(key, value, options);
  };

  const unchanged = await saveSubscription(preferencesPut({ ...body, sync: true }), env, SYNC_READER);
  assert.equal(unchanged.enabled, true);
  assert.deepEqual(puts, []);

  await saveSubscription(
    preferencesPut({ ...body, sync: true }),
    env,
    { ...SYNC_READER, displayName: 'Reader Renamed' },
  );
  assert.equal((await storedSubscriptionWithState(kv, SYNC_READER_KEY))?.displayName, 'Reader Renamed');
});

test('a background sync restores an unsubscribe link whose first write failed', async () => {
  const body = { enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] };
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  const basePut = kv.put.bind(kv);
  kv.put = async (key, value, options) => {
    if (key.startsWith('notification:unsubscribe:')) throw new Error('KV write failed');
    return basePut(key, value, options);
  };
  await assert.rejects(() => saveSubscription(preferencesPut(body), env, SYNC_READER), /KV write failed/);
  kv.put = basePut;
  const stored = await storedSubscriptionWithState(kv, SYNC_READER_KEY);
  assert.ok(stored?.enabled, 'the opt-in stored the subscription');

  await saveSubscription(preferencesPut({ ...body, sync: true }), env, SYNC_READER);

  const unsubscribed = await handleEmailUnsubscribe(new Request(
    `https://example.com/notifications/unsubscribe?token=${stored.unsubscribeToken}`,
    { method: 'POST' },
  ), env);
  assert.equal(unsubscribed.status, 200);
  assert.equal(await kv.get(SYNC_READER_KEY), null);
});

test('unsubscribe GET confirms without mutating and POST removes the subscription', async () => {
  const token = 'valid-unsubscribe-token';
  const subscription = {
    uid: 'reader',
    email: 'reader@example.com',
    enabled: true,
    language: 'en',
    unsubscribeToken: token,
  };
  const kv = createMemoryKv({
    'notification:subscription:reader': subscription,
    [`notification:unsubscribe:${token}`]: 'reader',
  });
  const url = `https://example.com/notifications/unsubscribe?token=${token}`;

  const confirmation = await handleEmailUnsubscribe(new Request(url), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) });
  assert.equal(confirmation.status, 200);
  assert.match(await confirmation.text(), /Confirm unsubscribe/);
  assert.deepEqual(await storedSubscriptionWithState(kv, 'notification:subscription:reader'), { ...subscription, version: 1 });

  const result = await handleEmailUnsubscribe(new Request(url, { method: 'POST' }), {
    NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
  });
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Emails disabled/);
  assert.equal(await kv.get('notification:subscription:reader'), null);
  assert.equal(await kv.get(`notification:unsubscribe:${token}`), null);
});

test('a stale unsubscribe token cannot delete a newer subscription generation', async () => {
  const staleToken = 'stale-unsubscribe-token';
  const currentToken = 'current-unsubscribe-token';
  const kv = createMemoryKv({
    'notification:subscription:reader': {
      uid: 'reader',
      email: 'reader@example.com',
      enabled: true,
      language: 'en',
      unsubscribeToken: currentToken,
    },
    [`notification:unsubscribe:${staleToken}`]: 'reader',
  });

  const response = await handleEmailUnsubscribe(new Request(
    `https://example.com/notifications/unsubscribe?token=${staleToken}`,
    { method: 'POST' },
  ), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) });

  assert.equal(response.status, 400);
  assert.ok(await kv.get<Subscription>('notification:subscription:reader', 'json'));
  assert.equal(await kv.get(`notification:unsubscribe:${staleToken}`), null);
});

test('the unsubscribe confirmation is a plain form whose native button posts back to its own link', async () => {
  const token = 'form-unsubscribe-token';
  const kv = createMemoryKv({
    'notification:subscription:reader': {
      uid: 'reader',
      email: 'reader@example.com',
      enabled: true,
      language: 'en',
      unsubscribeToken: token,
    },
    [`notification:unsubscribe:${token}`]: 'reader',
  });
  const pageUrl = `https://example.com/notifications/unsubscribe?token=${token}`;
  const page = await (await handleEmailUnsubscribe(new Request(pageUrl), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) })).text();

  // What a browser without script submits, read from the markup.
  const [, formAttributes = '', formBody = ''] = page.match(/<form\b([^>]*)>([\s\S]*?)<\/form>/) || [];
  assert.match(formAttributes, /\bmethod="post"/);
  assert.match(formBody, /<button\b(?![^>]*\btype="(?:button|reset)")[^>]*>\s*Disable emails\s*<\/button>/);
  const action = new URL(formAttributes.match(/\baction="([^"]*)"/)?.[1].replaceAll('&amp;', '&') ?? '', pageUrl);
  assert.equal(action.href, pageUrl);

  const submitted = await handleEmailUnsubscribe(new Request(action, { method: 'POST' }), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) });
  assert.equal(submitted.status, 200);
  assert.match(await submitted.text(), /<h1[^>]*>Emails disabled<\/h1>/);
  assert.equal(await kv.get('notification:subscription:reader'), null);
});

test('an unusable unsubscribe link explains itself on a locked-down page with nothing to submit', async () => {
  // An already-used link: its token no longer resolves to a subscription.
  const response = await handleEmailUnsubscribe(
    new Request('https://example.com/notifications/unsubscribe?token=already-used-unsubscribe-token'),
    { NOTIFICATION_STORE: createMemoryKv(), EMAIL_SUBSCRIPTIONS: inMemorySubscriptionStores() },
  );

  assert.equal(response.status, 400);
  assert.match(response.headers.get('content-type') || '', /^text\/html/);
  const policy = response.headers.get('content-security-policy') || '';
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /script-src/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  // The token is in this page's URL; the way out must not carry it along.
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');

  const page = await response.text();
  assert.match(page, /<title>[^<]*Invalid unsubscribe link[^<]*<\/title>/);
  assert.match(page, /<h1[^>]*>Invalid unsubscribe link<\/h1>/);
  assert.doesNotMatch(page, /<form\b/);
  assert.match(page, /<a\b[^>]*\bhref="https:\/\/papertok\.app\//);
});

test('keeps delivery state separate and intact when notification preferences change', async () => {
  const subscriptionKey = 'notification:subscription:state-reader';
  const deliveryStateKey = `${deliveryStatePrefix}state-reader`;
  const deliveryState = {
    lastSentAt: '2026-08-08T07:00:00.000Z',
    sentPaperKeys: ['id:already-sent'],
    lastDelivery: { status: 'sent', at: '2026-08-08T07:00:00.000Z', paperCount: 1 },
  };
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({ uid: 'state-reader' }),
    [deliveryStateKey]: deliveryState,
  });
  const newerDeliveryState = {
    ...deliveryState,
    lastSentAt: '2026-08-09T07:00:00.000Z',
    sentPaperKeys: ['id:already-sent', 'id:newer-send'],
  };
  const basePut = kv.put.bind(kv);
  let injectedConcurrentDelivery = false;
  kv.put = async (key, value, options) => {
    if (!injectedConcurrentDelivery && key === subscriptionKey) {
      injectedConcurrentDelivery = true;
      await basePut(deliveryStateKey, JSON.stringify(newerDeliveryState));
    }
    return basePut(key, value, options);
  };
  const request = new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'weekly',
      maxPapers: 3,
      language: 'en',
      follows: [digestFollow()],
      previewItems: [],
    }),
  });

  await saveSubscription(request, { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, {
    uid: 'state-reader',
    email: 'reader@example.com',
    displayName: 'Reader',
  });

  const rawSubscription = await storedRecordOf(kv, subscriptionKey);
  assert.equal(rawSubscription!.frequency, 'weekly');
  assert.equal(rawSubscription!.lastSentAt, undefined);
  assert.equal(rawSubscription!.lastDelivery, undefined);
  assert.deepEqual(await kv.get(deliveryStateKey, 'json'), newerDeliveryState);
});

test('does not attach a completed send from an old subscription generation to a resubscription', async () => {
  const now = new Date('2026-08-10T07:00:00Z');
  const subscriptionKey = 'notification:subscription:resubscribed-reader';
  const oldStateKey = `${deliveryStatePrefix}resubscribed-reader:old-generation`;
  const newStateKey = `${deliveryStatePrefix}resubscribed-reader:new-generation`;
  const oldSubscription = digestSubscription({
    uid: 'resubscribed-reader',
    stateId: 'old-generation',
    updatedAt: '2026-08-08T12:00:00.000Z',
    previewItems: [digestPaper({ id: 'old-generation-paper', published: '2026-08-09' })],
  });
  const newSubscription = digestSubscription({
    uid: 'resubscribed-reader',
    stateId: 'new-generation',
    updatedAt: '2026-08-10T07:00:01.000Z',
    previewItems: [],
  });
  const kv = createMemoryKv({ [subscriptionKey]: oldSubscription });
  const basePut = kv.put.bind(kv);
  let resubscribedDuringOldStateWrite = false;
  kv.put = async (key, value, options) => {
    if (!resubscribedDuringOldStateWrite && key === oldStateKey) {
      resubscribedDuringOldStateWrite = true;
      await replaceStoredRecord(kv, newSubscription);
    }
    return basePut(key, value, options);
  };
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: 'old-generation-delivery' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.sent, 1);
    assert.equal(providerCalls, 1);
    assert.equal(resubscribedDuringOldStateWrite, true);
    assert.equal((await kv.get<Subscription>(oldStateKey, 'json'))!.lastDelivery!.status, 'sent');
    assert.equal(await kv.get(newStateKey, 'json'), null);
    const current = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(current!.stateId, 'new-generation');
    assert.equal(current!.lastSentAt, undefined);
    assert.deepEqual(current!.sentPaperKeys, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('rotates oversized follow sets so every follow can contribute to later digests', () => {
  const follows = Array.from({ length: 40 }, (_, index) => digestFollow(`A${index + 1}`));
  const first = digestFollowsForWindow(follows, Date.parse('2026-08-09T07:00:00.000Z'));
  const next = digestFollowsForWindow(follows, Date.parse('2026-08-10T07:00:00.000Z'));

  assert.equal(first.length, 24);
  assert.equal(next.length, 24);
  assert.notEqual(first[0].canonicalId, next[0].canonicalId);
  assert.equal(new Set([...first, ...next].map(follow => follow.canonicalId)).size > 24, true);
});

test('records subscriptions deferred by the cron processing budget', async () => {
  const now = new Date('2026-08-12T07:00:00.000Z');
  const kv = createMemoryKv(Object.fromEntries(Array.from({ length: 4 }, (_, index) => [
    `notification:subscription:deferred-${index}`,
    digestSubscription({ uid: `deferred-${index}`, enabled: false }),
  ])));
  const originalDateNow = Date.now;
  let calls = 0;
  Date.now = () => (calls++ === 0 ? 1_000 : 20 * 60 * 1000);

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.scanned, 0);
    assert.equal(result.processed, 0);
    assert.equal(result.deferred, 1);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.failureCodes, { EMAIL_SCHEDULE_TIME_BUDGET: 1 });
  } finally {
    Date.now = originalDateNow;
  }
});

test('resumes a deferred subscription scan from its persisted cursor', async () => {
  const now = new Date('2026-08-12T07:00:00.000Z');
  const kv = createMemoryKv(Object.fromEntries(Array.from({ length: 6 }, (_, index) => [
    `notification:subscription:cursor-${index}`,
    digestSubscription({ uid: `cursor-${index}`, enabled: false }),
  ])));
  const originalDateNow = Date.now;
  let calls = 0;
  Date.now = () => (calls++ < 2 ? 1_000 : 10 * 60 * 1000);

  try {
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());
    assert.equal(first.processed, 3);
    assert.equal(first.deferred, 1);
    assert.equal(await kv.get(scheduleCursorKey), '3');

    Date.now = originalDateNow;
    const second = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());
    assert.equal(second.processed, 3);
    assert.equal(second.deferred, 0);
    assert.equal(await kv.get(scheduleCursorKey), null);
  } finally {
    Date.now = originalDateNow;
  }
});

test('a Thursday window scans subscriptions for deferred digests', async () => {
  const kv = createMemoryKv({
    'notification:subscription:reader': digestSubscription({ uid: 'reader', enabled: true }),
  });
  const reads: string[] = [];
  const { get, list } = kv;
  kv.get = (async (key: string, type?: 'json') => {
    reads.push(key);
    return get(key, type!);
  }) as typeof kv.get;
  kv.list = (async (options) => {
    reads.push(`list:${options?.prefix}`);
    return list(options);
  });

  // 2026-08-06 is a Thursday.
  const summary = await runEmailNotificationSchedule(emailEnvironment(kv), Date.parse('2026-08-06T07:00:00.000Z'));

  assert.equal(reads.includes('list:notification:subscription:'), true);
  assert.equal(summary.scanned, 1);
  assert.equal(summary.sent, 0);
  assert.equal(summary.disabled, undefined);
  const stored = await kv.get<Awaited<ReturnType<typeof runEmailNotificationSchedule>>>(scheduleStatusKey, 'json');
  assert.equal(stored!.scheduledAt, '2026-08-06T07:00:00.000Z');
});

test('a zero-follow subscription already marked invalid is not written again by later windows', async () => {
  const subscriptionKey = 'notification:subscription:empty-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: {
      uid: 'empty-reader',
      email: 'reader@example.com',
      enabled: true,
      frequency: 'weekly',
      maxPapers: 5,
      follows: [],
      previewItems: [],
      unsubscribeToken: 'unsubscribe-token',
    },
  });
  const env = {
    NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
    RESEND_API_KEY: 're_test',
    RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
    EMAIL_DELIVERY_LEDGER_FALLBACK: 'kv',
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('No network call expected'); };
  try {
    await runEmailNotificationSchedule(env, Date.parse('2026-08-03T07:00:02Z'));
    const writes: string[] = [];
    const { put } = kv;
    kv.put = (async (key: string, value: string) => {
      writes.push(key);
      return put(key, value);
    }) as typeof kv.put;

    const later = await runEmailNotificationSchedule(env, Date.parse('2026-08-03T07:20:02Z'));

    assert.equal(later.invalid, 1);
    assert.deepEqual(writes.filter(key => key.startsWith('notification:delivery-state:')), []);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'invalid');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('marks a legacy enabled subscription with zero follows invalid without calling a provider', async () => {
  const now = new Date('2026-08-03T07:00:02Z');
  const subscriptionKey = 'notification:subscription:empty-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: {
      uid: 'empty-reader',
      email: 'reader@example.com',
      enabled: true,
      frequency: 'daily',
      maxPapers: 5,
      follows: [],
      previewItems: [],
      unsubscribeToken: 'unsubscribe-token',
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('No network call expected'); };

  try {
    const result = await runEmailNotificationSchedule({
      NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
        RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
      EMAIL_DELIVERY_LEDGER_FALLBACK: 'kv',
    }, now.getTime());

    assert.equal(result.sent, 0);
    assert.equal(result.empty, 0);
    assert.equal(result.invalid, 1);
    assert.equal(result.failed, 0);
    const storedSubscription = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(storedSubscription!.lastCheckedAt, now.toISOString());
    assert.equal(storedSubscription!.lastSentAt, undefined);
    assert.equal(storedSubscription!.lastDelivery!.status, 'invalid');
    assert.equal([...kv.values.keys()].some(key => key.startsWith(deliveryLedgerPrefix)), false);
    const storedOutcome = await kv.get<Awaited<ReturnType<typeof runEmailNotificationSchedule>>>(scheduleStatusKey, 'json');
    assert.equal(storedOutcome!.scheduledAt, now.toISOString());
    assert.equal(storedOutcome!.invalid, 1);
    assert.equal(storedOutcome!.failed, 0);
    assert.equal(
      [...kv.values.keys()].some(key => key.startsWith(scheduleHistoryPrefix)),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('counts all required source failures as failed rather than empty and never calls the provider', async () => {
  const now = new Date('2026-08-10T07:00:00Z');
  const subscriptionKey = 'notification:subscription:source-failure';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({ uid: 'source-failure' }),
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') providerCalls += 1;
    return jsonResponse(503, { message: 'temporarily unavailable' });
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.failed, 1);
    assert.equal(result.empty, 0);
    assert.equal(result.sent, 0);
    assert.equal(providerCalls, 0);
    assert.equal(result.failureCodes.EMAIL_DIGEST_SOURCES_UNAVAILABLE, 1);
    assert.equal(result.sources.requiredFailed, 1);
    assert.equal(result.sources.failed, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'failed');
    assert.equal(stored!.lastDelivery!.code, 'EMAIL_DIGEST_SOURCES_UNAVAILABLE');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('counts authoritative successful source responses with no papers as empty', async () => {
  const now = new Date('2026-08-10T07:20:00Z');
  const subscriptionKey = 'notification:subscription:authoritative-empty';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({ uid: 'authoritative-empty' }),
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') providerCalls += 1;
    return jsonResponse(200, { results: [] });
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.empty, 1);
    assert.equal(result.failed, 0);
    assert.equal(providerCalls, 0);
    assert.equal(result.sources.succeeded, 2);
    assert.equal(result.sources.failed, 0);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'empty');
    assert.equal(stored!.lastDelivery!.sources!.succeeded, 2);
    assert.equal(stored!.lastDelivery!.sources!.failed, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retries an empty weekly selection in a later cron window and sends when papers appear', async () => {
  const firstWindow = new Date('2026-08-10T07:00:00Z');
  const retryWindow = new Date('2026-08-10T11:00:00Z');
  const subscriptionKey = 'notification:subscription:empty-then-ready';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({ uid: 'empty-then-ready' }),
  });
  let papersAvailable = false;
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: 'retry-delivery' });
    }
    const filter = url.searchParams.get('filter') || '';
    if (papersAvailable && filter.includes('author.id:A1')) {
      return jsonResponse(200, {
        results: [{
          id: 'https://openalex.org/WRETRY',
          display_name: 'Paper discovered during the retry window',
          publication_date: '2026-08-09',
          cited_by_count: 2,
          authorships: [{ author: { display_name: 'Retry Researcher' } }],
          primary_location: {
            source: { display_name: 'PaperTok Journal' },
            landing_page_url: 'https://example.com/retry-paper',
          },
          open_access: { is_oa: true },
        }],
      });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime());
    papersAvailable = true;
    const retry = await runEmailNotificationSchedule(emailEnvironment(kv), retryWindow.getTime());

    assert.equal(first.empty, 1);
    assert.equal(first.sent, 0);
    assert.equal(retry.sent, 1);
    assert.equal(retry.empty, 0);
    assert.equal(providerCalls, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastSentAt, retryWindow.toISOString());
    assert.equal(stored!.lastDelivery!.status, 'sent');
    assert.equal(stored!.sentPaperKeys!.includes('id:wretry'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sends usable papers after a partial source failure and records the partial outcome', async () => {
  const now = new Date('2026-08-10T07:00:00Z');
  const subscriptionKey = 'notification:subscription:partial-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'partial-reader',
      follows: [digestFollow('A1', 'Unavailable Author'), digestFollow('A2', 'Available Author')],
    }),
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: 'partial-delivery' });
    }
    const filter = url.searchParams.get('filter') || '';
    if (filter.includes('author.id:A1')) return jsonResponse(503, {});
    if (filter.includes('author.id:A2')) {
      return jsonResponse(200, {
        results: [{
          id: 'https://openalex.org/WPARTIAL',
          display_name: 'Usable paper from the available source',
          publication_date: '2026-08-09',
          cited_by_count: 5,
          authorships: [{ author: { display_name: 'Available Researcher' } }],
          primary_location: {
            source: { display_name: 'PaperTok Journal' },
            landing_page_url: 'https://example.com/partial-paper',
          },
          open_access: { is_oa: true },
        }],
      });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.sent, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.partial, 1);
    assert.equal(providerCalls, 1);
    assert.equal(result.failureCodes.EMAIL_SOURCE_OPENALEX_UNAVAILABLE, 1);
    assert.equal(result.sources.failed, 1);
    assert.equal(result.sources.requiredFailed, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'sent');
    assert.equal(stored!.lastDelivery!.partial, true);
    assert.equal(stored!.lastDelivery!.sources!.requiredFailed, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uses a fresh idempotency key for each allowed email test window', () => {
  const subscription = { uid: 'user-123' };
  const first = buildResendIdempotencyKey(subscription, { test: true, now: Date.parse('2026-07-27T18:05:10Z') });
  const retry = buildResendIdempotencyKey(subscription, { test: true, now: Date.parse('2026-07-27T18:05:50Z') });
  const nextAttempt = buildResendIdempotencyKey(subscription, { test: true, now: Date.parse('2026-07-27T18:06:11Z') });
  assert.equal(first, retry);
  assert.notEqual(first, nextAttempt);
});

test('keeps scheduled digest idempotency stable for the UTC day', () => {
  const subscription = { uid: 'user-123' };
  const morning = buildResendIdempotencyKey(subscription, { now: Date.parse('2026-07-27T07:00:00Z') });
  const evening = buildResendIdempotencyKey(subscription, { now: Date.parse('2026-07-27T20:00:00Z') });
  assert.equal(morning, evening);
});

test('builds a deterministic UUID provider idempotency key per user and UTC day', async () => {
  const subscription = { uid: 'user-123' };
  const morning = await buildProviderIdempotencyKey(subscription, {
    now: Date.parse('2026-08-09T07:00:00Z'),
  });
  const retry = await buildProviderIdempotencyKey(subscription, {
    now: Date.parse('2026-08-09T11:00:00Z'),
  });
  const nextDay = await buildProviderIdempotencyKey(subscription, {
    now: Date.parse('2026-08-10T07:00:00Z'),
  });

  assert.equal(morning, retry);
  assert.notEqual(morning, nextDay);
  assert.match(morning, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('two cron windows cannot duplicate a successful weekly digest', async () => {
  const firstWindow = new Date('2026-08-10T07:00:00Z');
  const retryWindow = new Date('2026-08-10T07:20:00Z');
  const laterWindow = new Date('2026-08-10T11:00:00Z');
  const subscriptionKey = 'notification:subscription:concurrent-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'concurrent-reader',
      previewItems: [digestPaper({ id: 'concurrent-paper', published: '2026-08-08' })],
    }),
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 20));
      return jsonResponse(201, { id: 'single-delivery' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const [first, retry] = await Promise.all([
      runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime()),
      runEmailNotificationSchedule(emailEnvironment(kv), retryWindow.getTime()),
    ]);
    const later = await runEmailNotificationSchedule(emailEnvironment(kv), laterWindow.getTime());

    assert.equal(first.sent + retry.sent, 1);
    assert.equal(providerCalls, 1);
    assert.equal(later.sent, 0);
    assert.equal(later.skipped, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'sent');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retries one unknown provider outcome inside the idempotency window', async () => {
  const firstWindow = new Date('2026-08-10T07:00:00Z');
  const firstAttemptAt = new Date('2026-08-10T07:12:00Z');
  const retryWindow = new Date('2026-08-10T07:20:00Z');
  const subscriptionKey = 'notification:subscription:network-retry-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'network-retry-reader',
      previewItems: [digestPaper({ id: 'network-retry-paper', published: '2026-08-08' })],
    }),
  });
  const providerKeys: Array<string | null> = [];
  const providerBodies: unknown[] = [];
  let rejectSourceCalls = false;
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      const body = JSON.parse(options.body as string);
      providerBodies.push(body);
      providerKeys.push(new Headers(options.headers).get('idempotency-key'));
      if (providerKeys.length === 1) throw new TypeError('simulated response loss');
      return jsonResponse(201, { id: 'accepted-on-safe-retry' });
    }
    if (rejectSourceCalls) throw new Error('No source call expected while replaying a reserved delivery');
    return jsonResponse(200, { results: [] });
  };

  try {
    Date.now = () => firstAttemptAt.getTime();
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime());
    const changed = await kv.get<Subscription>(subscriptionKey, 'json');
    changed!.previewItems = [digestPaper({ id: 'different-paper', published: '2026-08-09' })];
    await kv.put(subscriptionKey, JSON.stringify(changed));
    rejectSourceCalls = true;
    Date.now = () => retryWindow.getTime();
    const retry = await runEmailNotificationSchedule(emailEnvironment(kv), retryWindow.getTime());

    assert.equal(first.failed, 1);
    assert.equal(retry.sent, 1);
    assert.equal(providerKeys.length, 2);
    assert.equal(providerKeys[0], providerKeys[1]);
    assert.deepEqual(providerBodies[0], providerBodies[1]);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'sent');
    assert.equal(stored!.lastSentAt, firstWindow.toISOString());
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
  }
});

const RETRY_KEY = 'notification:subscription:retry-reader';
const RETRY_TOKEN = 'retry-reader-unsubscribe-token';
type RetryChange = (env: WorkerEnv, kv: ReturnType<typeof createMemoryKv>) => Promise<unknown>;
const RETRY_READER = { uid: 'retry-reader', email: 'reader@example.com', displayName: '' };
const RETRY_NEW_FOLLOWS = { ...SUBSCRIBE_ONE_FOLLOW, follows: [digestFollow('A2', 'Bea Author')] };

// A digest whose first send loses Resend's answer, then its retry. `change` is
// confirmed right before the `target`-th storage call (KV or the reader's
// object) after the retry's reservation, unless the retry reaches Resend first.
// With `attempt` 'first', it is confirmed after the first send's reservation
// instead, and no retry runs.
async function retryWithChangeAt(source: 'object' | 'kv', target: number, change: RetryChange, attempt: 'first' | 'retry' = 'retry') {
  const kv = createMemoryKv({
    [RETRY_KEY]: digestSubscription({
      uid: 'retry-reader',
      unsubscribeToken: RETRY_TOKEN,
      previewItems: [digestPaper({ id: 'retry-guard-paper', published: '2026-08-08' })],
    }),
    [`notification:unsubscribe:${RETRY_TOKEN}`]: 'retry-reader',
  });
  const plain = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: source };
  let reserving = false;
  let armed = false;
  let seen = 0;
  let confirmed = false;
  let failure: unknown;
  const beforeStorageCall = async () => {
    if (!armed || seen++ !== target) return;
    armed = false;
    confirmed = true;
    await change(plain, kv).catch((error: unknown) => { failure = error; });
  };
  const baseGet = kv.get.bind(kv);
  const basePut = kv.put.bind(kv);
  const baseDelete = kv.delete.bind(kv);
  kv.get = (async (key: string, options?: unknown) => {
    await beforeStorageCall();
    return baseGet(key, options as never);
  }) as typeof kv.get;
  kv.put = async (key: string, value: string) => {
    await beforeStorageCall();
    await basePut(key, value);
    if (reserving && key.startsWith('notification:delivery-ledger:')) {
      reserving = false;
      armed = true;
    }
  };
  kv.delete = async (key: string) => {
    await beforeStorageCall();
    await baseDelete(key);
  };
  const stores = subscriptionsFor(kv)!;
  const env = {
    ...plain,
    EMAIL_SUBSCRIPTIONS: {
      idFromName: (name: string) => stores.idFromName(name),
      get: (id: DurableObjectId) => ({
        fetch: async (url: string, init: RequestInit) => {
          await beforeStorageCall();
          return stores.get(id).fetch(url, init);
        },
      }),
    } as WorkerEnv['EMAIL_SUBSCRIPTIONS'],
  };
  const recipients: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  globalThis.fetch = async (input, options = {}) => {
    if (new URL(String(input)).hostname !== 'api.resend.com') return jsonResponse(200, { results: [] });
    armed = false;
    recipients.push(JSON.parse(options.body as string).to[0]);
    if (recipients.length === 1) throw new TypeError('simulated response loss');
    return jsonResponse(201, { id: 'retried' });
  };

  try {
    Date.now = () => Date.parse('2026-08-10T07:12:00Z');
    reserving = attempt === 'first';
    const first = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:00:00Z'));
    if (attempt === 'retry') {
      assert.equal(first.failed, 1);
      reserving = true;
      Date.now = () => Date.parse('2026-08-10T07:20:00Z');
      await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:20:00Z'));
    }
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
  }
  assert.equal(reserving, false, 'the retry took no reservation');
  if (failure) throw failure;
  return { confirmed, recipients };
}

for (const source of ['object', 'kv'] as const) {
  const changes: Array<[string, RetryChange]> = [
    ['an unsubscribe', env => unsubscribeWithLink(env, RETRY_TOKEN)],
    ['a new address', async (env, kv) => {
      if (source === 'object') {
        await replaceStoredRecord(kv, { ...(await storedRecordOf(kv, RETRY_KEY))!, email: 'new-address@example.com' });
        return;
      }
      // A phase 1 save, and a KV read that still returns the record from before it.
      const before = kv.values.get(RETRY_KEY)!;
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, { uid: 'retry-reader', email: 'new-address@example.com', displayName: '' });
      kv.values.set(RETRY_KEY, before);
    }],
    // Same address, new follows: only the subscription version tells the draft is stale.
    ['new follows', env => saveSubscription(preferencesPut(RETRY_NEW_FOLLOWS), env, RETRY_READER)],
  ];
  if (source === 'kv') {
    changes.push(['new follows, with a KV read from before the save', async (env, kv) => {
      const before = kv.values.get(RETRY_KEY)!;
      await saveSubscription(preferencesPut(RETRY_NEW_FOLLOWS), env, RETRY_READER);
      kv.values.set(RETRY_KEY, before);
    }]);
  }
  for (const [change, confirm] of changes) {
    test(`with the subscription in ${source}, a retried digest is not sent when ${change} is confirmed before its call to Resend`, async () => {
      let passes = 0;
      for (let target = 0; ; target += 1) {
        const { confirmed, recipients } = await retryWithChangeAt(source, target, confirm);
        if (!confirmed) break;
        passes += 1;
        assert.deepEqual(recipients, ['reader@example.com'], `the retry reached Resend with ${change} confirmed before storage call ${target}`);
      }
      assert.ok(passes > 0);
    });
    test(`with the subscription in ${source}, a first digest is not sent when ${change} is confirmed before its call to Resend`, async () => {
      let passes = 0;
      for (let target = 0; ; target += 1) {
        const { confirmed, recipients } = await retryWithChangeAt(source, target, confirm, 'first');
        if (!confirmed) break;
        passes += 1;
        assert.deepEqual(recipients, [], `the first send reached Resend with ${change} confirmed before storage call ${target}`);
      }
      assert.ok(passes > 0);
    });
  }
}

test('phase 1 prepares no digest from a KV record behind the last save', async () => {
  const kv = createMemoryKv({
    [RETRY_KEY]: digestSubscription({
      uid: 'retry-reader',
      unsubscribeToken: RETRY_TOKEN,
      previewItems: [digestPaper({ id: 'retry-guard-paper', published: '2026-08-08' })],
    }),
    [`notification:unsubscribe:${RETRY_TOKEN}`]: 'retry-reader',
  });
  const env = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    calls.push(new URL(String(input)).hostname);
    return jsonResponse(200, { results: [] });
  };
  try {
    // A save that reopened the reader's object, and a KV put that never landed.
    const before = kv.values.get(RETRY_KEY)!;
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, { uid: 'retry-reader', email: 'reader@example.com', displayName: '' });
    kv.values.set(RETRY_KEY, before);
    calls.length = 0;
    const result = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:00:00Z'));
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.failureCodes, { EMAIL_SUBSCRIPTION_HELD: 1 });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(calls, []);
});

for (const [held, overrides, at] of [
  ['on a weekday its weekly digest is not due', { frequency: 'weekly' }, '2026-08-13T07:00:00Z'],
  ['whose KV record has the digest off', { enabled: false }, '2026-08-10T07:00:00Z'],
] as const) {
  test(`phase 1 counts a held reader ${held}, with no provider call`, async () => {
    const kv = createMemoryKv({
      [RETRY_KEY]: digestSubscription({ uid: 'retry-reader', unsubscribeToken: RETRY_TOKEN, ...overrides }),
      [`notification:unsubscribe:${RETRY_TOKEN}`]: 'retry-reader',
    });
    const env = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      calls.push(new URL(String(input)).hostname);
      return jsonResponse(200, { results: [] });
    };
    try {
      const before = kv.values.get(RETRY_KEY)!;
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, { uid: 'retry-reader', email: 'reader@example.com', displayName: '' });
      kv.values.set(RETRY_KEY, before);
      calls.length = 0;
      const result = await runEmailNotificationSchedule(env, Date.parse(at));
      assert.equal(result.skipped, 1);
      assert.deepEqual(result.failureCodes, { EMAIL_SUBSCRIPTION_HELD: 1 });
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.deepEqual(calls, []);
  });
}

test('a phase 1 sync that changes nothing writes again a KV record behind the last save, so the schedule reaches the reader', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  // A second save reopened the object, and its KV put never landed.
  const before = kv.values.get(SYNC_READER_KEY)!;
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  kv.values.set(SYNC_READER_KEY, before);

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true }), phase1, SYNC_READER);

  const written = await kv.get<Subscription>(SYNC_READER_KEY, 'json');
  assert.notEqual(kv.values.get(SYNC_READER_KEY), before, 'the sync left the record behind');
  assert.equal(written?.revision, written?.version);
  await withDigestUpstream(answerWithOneRecentWork, async () => {
    const summary = await runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' }, DIGEST_RUN.getTime());
    assert.equal(summary.failureCodes.EMAIL_SUBSCRIPTION_HELD, undefined);
    assert.equal(summary.sent, 1);
  });
});

test('a phase 1 sync that reads the KV record from before the last save keeps the settings that save chose', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  // The reader picks 10 papers; the sync after it reads the cached record from before.
  const before = kv.values.get(SYNC_READER_KEY)!;
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), phase1, SYNC_READER);
  kv.values.set(SYNC_READER_KEY, before);

  const answer = await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10, sync: true }), phase1, SYNC_READER);

  assert.equal(answer.maxPapers, 10);
  const written = await kv.get<Subscription>(SYNC_READER_KEY, 'json');
  assert.equal(written?.maxPapers, 10);
  assert.equal(written?.enabled, true);
});

test('phase 2 does not move a stale KV read from before the last phase 1 save of a new address', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const before = kv.values.get(SYNC_READER_KEY)!;
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, { ...SYNC_READER, email: 'new-address@example.com' });
  const saved = kv.values.get(SYNC_READER_KEY)!;
  // Phase 2's KV reads still return the record from before the save.
  kv.values.set(SYNC_READER_KEY, before);

  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null, 'the old address was moved into the object');
  // A later read that returns the saved record moves it.
  kv.values.set(SYNC_READER_KEY, saved);
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.email, 'new-address@example.com');
});

test('a retried draft without a version is not sent once a phase 1 save changed the follows it was prepared from', async () => {
  const subscriptionKey = 'notification:subscription:retry-reader';
  // A KV record no phase 1 save has written yet carries no version.
  const legacy = digestSubscription({
    uid: 'retry-reader',
    unsubscribeToken: 'retry-token',
    previewItems: [digestPaper({ id: 'retry-guard-paper', published: '2026-08-08' })],
  });
  const kv = createMemoryKv({ [subscriptionKey]: legacy, 'notification:unsubscribe:retry-token': 'retry-reader' });
  const env = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  let sends = 0;
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  globalThis.fetch = async (input) => {
    if (new URL(String(input)).hostname === 'api.resend.com') {
      sends += 1;
      if (sends === 1) throw new TypeError('simulated response loss');
      return jsonResponse(201, { id: 'must-not-be-sent' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    Date.now = () => new Date('2026-08-10T07:12:00Z').getTime();
    const first = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:00:00Z'));
    // What a phase 1 save of other follows writes to KV.
    await kv.put(subscriptionKey, JSON.stringify({ ...legacy, follows: [digestFollow('A2', 'Bea Author')], version: 1 }));
    Date.now = () => new Date('2026-08-10T07:20:00Z').getTime();
    const retry = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:20:00Z'));

    assert.equal(first.failed, 1);
    assert.equal(retry.sent, 0);
    assert.equal(sends, 1, 'the draft of the old follows reached Resend again');
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
  }
});

test('a retried draft is not sent once a phase 1 save computed from a stale KV read changed the follows', async () => {
  const subscriptionKey = 'notification:subscription:retry-reader';
  const legacy = JSON.stringify(digestSubscription({ uid: 'retry-reader', unsubscribeToken: 'retry-token' }));
  const kv = createMemoryKv({ [subscriptionKey]: legacy, 'notification:unsubscribe:retry-token': 'retry-reader' });
  const env = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  const reader = { uid: 'retry-reader', email: 'reader@example.com', displayName: '' };
  // Gives the saved record a paper to send, keeping what the save wrote.
  const withPaper = () => kv.values.set(subscriptionKey, JSON.stringify({
    ...JSON.parse(kv.values.get(subscriptionKey)!),
    previewItems: [digestPaper({ id: 'retry-guard-paper', published: '2026-08-08' })],
  }));
  let sends = 0;
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  globalThis.fetch = async (input) => {
    if (new URL(String(input)).hostname === 'api.resend.com') {
      sends += 1;
      if (sends === 1) throw new TypeError('simulated response loss');
      return jsonResponse(201, { id: 'must-not-be-sent' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, reader);
    withPaper();
    Date.now = () => new Date('2026-08-10T07:12:00Z').getTime();
    const first = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:00:00Z'));
    // A second save whose KV read still returns the record from before the first.
    kv.values.set(subscriptionKey, legacy);
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, follows: [digestFollow('A2', 'Bea Author')] }), env, reader);
    withPaper();
    Date.now = () => new Date('2026-08-10T07:20:00Z').getTime();
    const retry = await runEmailNotificationSchedule(env, Date.parse('2026-08-10T07:20:00Z'));

    assert.equal(first.failed, 1);
    assert.equal(retry.sent, 0);
    assert.equal(sends, 1, 'the draft of the follows the last save replaced reached Resend again');
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
  }
});

test('uses the final cron window only to replay a late uncertain provider response', async () => {
  const firstWindow = new Date('2026-08-10T13:20:00Z');
  const firstAttemptAt = new Date('2026-08-10T13:32:00Z');
  const retryWindow = new Date('2026-08-10T13:40:00Z');
  const subscriptionKey = 'notification:subscription:late-provider-retry';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'late-provider-retry',
      previewItems: [digestPaper({ id: 'late-retry-paper', published: '2026-08-09' })],
    }),
  });
  const providerBodies: unknown[] = [];
  let rejectSourceCalls = false;
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerBodies.push(JSON.parse(options.body as string));
      return providerBodies.length === 1
        ? jsonResponse(503, { message: 'upstream response uncertain' })
        : jsonResponse(201, { id: 'late-retry-delivery' });
    }
    if (rejectSourceCalls) throw new Error('No source call expected in the final retry-only window');
    return jsonResponse(200, { results: [] });
  };

  try {
    Date.now = () => firstAttemptAt.getTime();
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime());
    rejectSourceCalls = true;
    Date.now = () => retryWindow.getTime();
    const retry = await runEmailNotificationSchedule(emailEnvironment(kv), retryWindow.getTime());

    assert.equal(first.failed, 1);
    assert.equal(retry.sent, 1);
    assert.equal(providerBodies.length, 2);
    assert.deepEqual(providerBodies[0], providerBodies[1]);
  } finally {
    Date.now = originalDateNow;
    globalThis.fetch = originalFetch;
  }
});

test('does not start a new digest in the final recovery-only cron window', async () => {
  const now = new Date('2026-08-10T13:40:00Z');
  const subscriptionKey = 'notification:subscription:final-window-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'final-window-reader',
      previewItems: [digestPaper({ id: 'final-window-paper', published: '2026-08-09' })],
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('The recovery-only window must not query sources or contact the provider');
  };

  try {
    const result = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(result.sent, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.due, 0);
    assert.equal(result.skipped, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastSentAt, undefined);
    assert.equal(stored!.lastDelivery, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- A weekly digest whose sources failed this week may retry on Tuesday ----

const SCHEDULED_WORK = {
  id: 'https://openalex.org/WWEEKLY',
  display_name: 'A paper published before the outage',
  publication_date: '2026-07-26',
  cited_by_count: 2,
  authorships: [{ author: { display_name: 'Weekly Researcher' } }],
  primary_location: {
    source: { display_name: 'PaperTok Journal' },
    landing_page_url: 'https://example.com/weekly',
  },
  open_access: { is_oa: true },
};

// One reader following one author, run cron window by cron window. Each test
// switches OpenAlex on and off and scripts what Resend answers. `Date.now` is
// pinned to the window because reservation recovery measures age with it.
function digestScheduleHarness(subscription: Subscription = {}, dailyLimit = 290) {
  const subscriptionKey = 'notification:subscription:schedule-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({ uid: 'schedule-reader', frequency: 'weekly', ...subscription }),
  });
  const upstream = {
    sourcesUp: false,
    sourceRequests: 0,
    work: SCHEDULED_WORK,
    providerBodies: [] as Array<{ idempotencyKey: string | null; body: unknown }>,
    provider: () => jsonResponse(201, { id: 'scheduled-digest' }),
  };
  async function fetchUpstream(input: RequestInfo | URL, options: RequestInit = {}) {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      upstream.providerBodies.push({
        idempotencyKey: new Headers(options.headers).get('idempotency-key'),
        body: JSON.parse(options.body as string),
      });
      return upstream.provider();
    }
    if (url.hostname !== 'api.openalex.org') throw new Error(`Unexpected request: ${url}`);
    upstream.sourceRequests += 1;
    if (!upstream.sourcesUp) return jsonResponse(503, {});
    const followed = (url.searchParams.get('filter') || '').includes('author.id:A1');
    return jsonResponse(200, { results: followed ? [upstream.work] : [] });
  }
  async function run(isoWindow: string, clock?: TestContext) {
    const at = Date.parse(isoWindow);
    const originalFetch = globalThis.fetch;
    const originalDateNow = Date.now;
    clock?.mock.timers.enable({ apis: ['setTimeout'] });
    globalThis.fetch = fetchUpstream;
    Date.now = () => at;
    try {
      const scheduled = runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_DAILY_SEND_LIMIT: String(dailyLimit) }, at);
      return await (clock ? settleOnMockedClock(clock, scheduled) : scheduled);
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalDateNow;
      clock?.mock.timers.reset();
    }
  }
  return { upstream, run, state: () => storedSubscriptionWithState(kv, subscriptionKey), kv };
}

const CITATION_READER = { uid: 'citation-reader', email: 'citations@example.com', displayName: 'Reader' };
const CITATION_ORCID = '0000-0002-1825-0097';
const CONNECTED_AT = '2026-07-10T07:00:00.000Z';

function citingWork(id: number, title: string, date: string, author: { orcid?: string; observed_orcids?: string[] } = {}) {
  return {
    id: `https://openalex.org/W${id}`,
    title,
    publication_date: date,
    authorships: [{ author: { display_name: 'Another Researcher', ...author } }],
    primary_location: { landing_page_url: `https://example.com/papers/${id}` },
  };
}

let citationTestKey: string | undefined;
function citationSchedule(t: TestContext, {
  connectedAt = CONNECTED_AT,
  decisions = { connectedAt: CONNECTED_AT, mine: ['openalex:W14', 'doi:10.1234/self'], notMine: ['doi:10.1234/other', 'openalex:W13'] },
  follows = [] as Follow[],
  maxPapers = 5,
  lastSentAt = '2026-07-20T07:00:00.000Z',
  followed = () => Response.json({ results: [SCHEDULED_WORK] }),
  citing = (): Response | Promise<Response> => Response.json({ results: [
    citingWork(201, 'Old citation', '2026-07-20'),
    citingWork(202, 'Third newest citation', '2026-07-23'),
    citingWork(203, 'Primary iD self citation', '2026-07-27', { orcid: CITATION_ORCID }),
    citingWork(14, 'Marked mine self citation', '2026-07-27'),
    { ...citingWork(208, 'Marked mine by DOI self citation', '2026-07-27'), doi: 'https://doi.org/10.1234/self' },
    citingWork(204, 'Newest citation', '2026-07-27'),
    citingWork(205, 'Observed iD self citation', '2026-07-27', { observed_orcids: [`https://orcid.org/${CITATION_ORCID}`] }),
    citingWork(206, 'Second newest citation', '2026-07-25'),
    citingWork(207, 'Fourth citation', '2026-07-22'),
  ] }),
  send = () => Response.json({ id: 'citation-digest' }, { status: 201 }),
} = {}) {
  const { uid, email } = CITATION_READER;
  const subscriptionKey = `notification:subscription:${uid}`;
  const kv = createMemoryKv({ [subscriptionKey]: digestSubscription({ ...CITATION_READER, follows, lastSentAt, maxPapers }) });
  citationTestKey ??= generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const env: WorkerEnv = {
    ...emailEnvironment(kv),
    FIREBASE_PROJECT_ID: 'email-test',
    FIREBASE_SERVICE_ACCOUNT_EMAIL: 'email@test.iam.gserviceaccount.com',
    FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY: citationTestKey,
    OPENALEX_GLOBAL_DAILY_LIMIT: '100',
  };
  const filters: string[] = [];
  const emails: Array<{ to: string[]; text: string; html: string }> = [];
  let now = Date.parse('2026-07-27T07:00:00Z');
  let currentConnection = connectedAt;
  let profileUnavailable = false;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'test-access-token' });
    if (url.hostname === 'firestore.googleapis.com') {
      if (url.pathname.endsWith(`/users/${uid}/orcid/works`)) return Response.json({ fields: encodeFields(decisions) });
      assert.ok(url.pathname.endsWith(`/users/${uid}`));
      if (profileUnavailable) return Response.json({}, { status: 503 });
      return Response.json({ fields: encodeFields({ orcid: { id: CITATION_ORCID, host: 'orcid.org', connectedAt: currentConnection } }) });
    }
    if (url.hostname === 'api.resend.com') {
      const body = JSON.parse(String(init?.body)) as (typeof emails)[number];
      assert.deepEqual(body.to, [email]);
      emails.push(body);
      return send();
    }
    assert.equal(url.hostname, 'api.openalex.org');
    const filter = url.searchParams.get('filter') || '';
    filters.push(filter);
    if (filter === `author.orcid:${CITATION_ORCID}`) return Response.json({ results: [
      { id: 'https://openalex.org/W11', doi: 'https://doi.org/10.1234/mine' },
      { id: 'https://openalex.org/W12', doi: 'https://doi.org/10.1234/other' },
      { id: 'https://openalex.org/W13' },
    ] });
    if (filter.startsWith('cites:')) return citing();
    return filter.includes('author.id:A1') ? followed() : Response.json({ results: [] });
  });
  return {
    env, emails, filters,
    now: () => new Date(now).toISOString(),
    run: (window = now) => { now = window; return runEmailNotificationSchedule(env, now); },
    state: () => storedSubscriptionWithState(kv, subscriptionKey),
    setConnection: (value: string) => { currentConnection = value; },
    setProfileUnavailable: (value: boolean) => { profileUnavailable = value; },
  };
}

test('the scheduled digest sends a citation-only edition, newest first, with two metered requests', async t => {
  const h = citationSchedule(t);
  assert.equal((await h.run()).sent, 1);
  assert.deepEqual(h.filters, [
    `author.orcid:${CITATION_ORCID}`,
    'cites:W14|W11,from_publication_date:2026-07-21,to_publication_date:2026-07-27',
  ]);
  const [email] = h.emails;
  assert.match(email.html, /<h2[^>]*>Cited your work<\/h2>/);
  assert.match(email.text, /CITED YOUR WORK/);
  assert.match(email.text, /Newest citation[\s\S]+Second newest citation[\s\S]+Third newest citation/);
  assert.doesNotMatch(email.text, /Old citation|self citation|Fourth citation/);
  assert.equal((await h.state())?.lastDelivery?.paperCount, 3);
  assert.equal((await readOpenAlexBudget(h.env, h.now())).report?.tiers.exploration.used, 2);
});

test('decisions from an earlier ORCID connection do not affect the cite filter', async t => {
  const h = citationSchedule(t, { connectedAt: '2026-07-19T07:00:00.000Z' });
  assert.equal((await h.run()).sent, 1);
  assert.equal(h.filters[1], 'cites:W11|W12|W13,from_publication_date:2026-07-21,to_publication_date:2026-07-27');
});

test('citation papers share the email maximum and leave room for a followed story', async t => {
  const h = citationSchedule(t, { follows: [digestFollow()], maxPapers: 3 });
  assert.equal((await h.run()).sent, 1);
  assert.match(h.emails[0].text, /A paper published before the outage[\s\S]+CITED YOUR WORK[\s\S]+Newest citation[\s\S]+Second newest citation/);
  assert.doesNotMatch(h.emails[0].text, /Third newest citation/);
  assert.equal((await h.state())?.lastDelivery?.paperCount, 3);
});

test('a work marked mine by DOI can be resolved from the paper store outside the attributed page', async t => {
  const h = citationSchedule(t, {
    decisions: { connectedAt: CONNECTED_AT, mine: ['doi:10.1234/confirmed'], notMine: [] },
  });
  const { db, binding } = testD1();
  t.after(() => db.close());
  db.prepare('INSERT INTO works (id, paper, published, kept_until) VALUES (?, ?, ?, ?)')
    .run(1, JSON.stringify({ id: 'openalex:W15', doi: '10.1234/confirmed' }), '2025-01-01', '2027-01-01');
  db.prepare('INSERT INTO work_keys (key, work_id) VALUES (?, ?)').run('10.1234/confirmed', 1);
  h.env.PAPER_STORE = binding;
  assert.equal((await h.run()).sent, 1);
  assert.equal(h.filters[1], 'cites:W15|W11|W12|W13,from_publication_date:2026-07-21,to_publication_date:2026-07-27');
});

test('an exhausted OpenAlex budget prevents an upstream citation request', async t => {
  const h = citationSchedule(t);
  // The part of a day of 100 outside the harvest's, which closes before the
  // exploration tier's 60 while the harvest has spent nothing (ENG-225).
  await reserveOpenAlexBudget(h.env, '', { units: 55, tier: 'exploration', kind: 'list' }, h.now());
  assert.equal((await h.run()).empty, 1);
  assert.deepEqual(h.filters, []);
  assert.deepEqual(h.emails, []);
});

test('the citing-works call also requires an OpenAlex budget reservation', async t => {
  const h = citationSchedule(t);
  await reserveOpenAlexBudget(h.env, '', { units: 54, tier: 'exploration', kind: 'list' }, h.now());
  assert.equal((await h.run()).empty, 1);
  assert.deepEqual(h.filters, [`author.orcid:${CITATION_ORCID}`]);
  assert.deepEqual(h.emails, []);
});

test('a connected reader can save their email subscription with no follows or interests', async t => {
  const h = citationSchedule(t);
  const request = new Request('https://worker.example/notifications/preferences', {
    method: 'PUT',
    body: JSON.stringify({ enabled: true, follows: [], interests: [] }),
  });
  assert.equal((await saveSubscription(request, h.env, CITATION_READER)).enabled, true);
  assert.equal((await h.run()).sent, 1);
  assert.match(h.emails[0].text, /CITED YOUR WORK/);
});

test('a citing-works failure leaves the followed edition intact and spends no retry', async t => {
  const h = citationSchedule(t, { follows: [digestFollow()], citing: () => new Response(null, { status: 503 }) });
  assert.equal((await h.run()).sent, 1);
  assert.equal(h.filters.filter(filter => filter.startsWith('cites:')).length, 1);
  assert.match(h.emails[0].text, /A paper published before the outage/);
  assert.doesNotMatch(h.emails[0].text, /CITED YOUR WORK/);
  assert.equal((await readOpenAlexBudget(h.env, h.now())).report?.tiers.exploration.used, h.filters.length);
});

test('a timed-out citation lookup cannot be repeated by a later window that week', async t => {
  const h = citationSchedule(t, { citing: () => { throw new DOMException('Provider timed out', 'TimeoutError'); } });
  assert.equal((await h.run()).empty, 1);
  assert.equal((await h.run(Date.parse('2026-07-27T11:00:00Z'))).skipped, 1);
  assert.equal(h.filters.length, 2);
  assert.deepEqual(h.emails, []);
});

for (const initialStatus of [200, 503]) {
  test(`followed papers can retry after a completed citation lookup and a followed source returned ${initialStatus}`, async t => {
    let followsReady = false;
    const h = citationSchedule(t, {
      follows: [digestFollow()],
      citing: () => Response.json({ results: [] }),
      followed: () => Response.json({ results: followsReady ? [SCHEDULED_WORK] : [] }, { status: followsReady ? 200 : initialStatus }),
    });
    const initial = await h.run();
    const retryAt = initialStatus === 200 ? '2026-07-27T11:00:00Z' : '2026-07-27T07:40:00Z';
    assert.equal(initialStatus === 200 ? initial.empty : initial.failureCodes.EMAIL_DIGEST_SOURCES_UNAVAILABLE, 1);
    followsReady = true;
    assert.equal((await h.run(Date.parse(retryAt))).sent, 1);
    assert.equal(h.filters.filter(filter => filter.startsWith('cites:')).length, 1);
    assert.match(h.emails[0].text, /A paper published before the outage/);
    assert.doesNotMatch(h.emails[0].text, /CITED YOUR WORK/);
  });
}

for (const source of ['kv', 'object']) {
  test(`a next-day followed retry keeps the cutoff of an empty citation lookup in ${source} mode`, async t => {
    let followsReady = false;
    let citing: Response = Response.json({ results: [] });
    const h = citationSchedule(t, {
      follows: [digestFollow()],
      citing: () => citing,
      followed: () => Response.json({ results: followsReady ? [SCHEDULED_WORK] : [] }, { status: followsReady ? 200 : 503 }),
    });
    h.env.EMAIL_SUBSCRIPTION_SOURCE = source;
    assert.equal((await h.run()).failed, 1);
    followsReady = true;
    assert.equal((await h.run(Date.parse('2026-07-28T07:00:00Z'))).sent, 1);
    assert.equal(h.filters.filter(filter => filter.startsWith('cites:')).length, 1);

    citing = Response.json({ results: [
      citingWork(305, 'Tuesday citation after the failed Monday', '2026-07-28'),
    ] });
    assert.equal((await h.run(Date.parse('2026-08-03T07:00:00Z'))).sent, 1);
    assert.match(h.filters.filter(filter => filter.startsWith('cites:')).at(-1)!, /from_publication_date:2026-07-28,to_publication_date:2026-08-03$/);
    assert.match(h.emails.at(-1)!.text, /Tuesday citation after the failed Monday/);
  });
}

test('an ORCID-only subscription can recover from an unavailable profile read', async t => {
  const h = citationSchedule(t);
  h.setProfileUnavailable(true);
  assert.equal((await h.run()).failed, 1);
  assert.equal((await h.state())?.lastDelivery?.code, 'EMAIL_DIGEST_SOURCES_UNAVAILABLE');
  assert.deepEqual(h.filters, []);
  h.setProfileUnavailable(false);
  assert.equal((await h.run(Date.parse('2026-07-27T07:40:00Z'))).sent, 1);
  assert.match(h.emails[0].text, /CITED YOUR WORK/);
});

test('a held citation-only digest can send the next day without a second lookup', async t => {
  let rejected = true;
  const h = citationSchedule(t, { send: () => rejected
    ? Response.json({ name: 'daily_quota_exceeded' }, { status: 429 })
    : Response.json({ id: 'citation-digest' }, { status: 201 }) });
  assert.equal((await h.run()).failed, 1);
  rejected = false;
  h.setProfileUnavailable(true);
  assert.equal((await h.run(Date.parse('2026-07-28T07:00:00Z'))).failed, 1);
  assert.equal((await h.state())?.lastDelivery?.code, 'EMAIL_PROVIDER_LIMIT');
  h.setProfileUnavailable(false);
  assert.equal((await h.run(Date.parse('2026-07-28T07:20:00Z'))).sent, 1);
  assert.equal(h.filters.length, 2);
  assert.match(h.emails[1].text, /CITED YOUR WORK/);
});

test('a late citation digest leaves the delivery day for the next lookup', async t => {
  let rejectSend = true;
  const h = citationSchedule(t, {
    citing: () => Response.json({ results: [
      citingWork(301, 'Monday citation', '2026-07-27'),
      citingWork(302, 'Tuesday citation', '2026-07-28'),
    ] }),
    send: () => rejectSend
      ? Response.json({ name: 'daily_quota_exceeded' }, { status: 429 })
      : Response.json({ id: 'citation-digest' }, { status: 201 }),
  });
  assert.equal((await h.run()).failed, 1);
  rejectSend = false;
  assert.equal((await h.run(Date.parse('2026-07-28T07:00:00Z'))).sent, 1);
  assert.match(h.emails[1].text, /Monday citation/);
  assert.equal((await h.state())?.lastSentAt, '2026-07-28T07:00:00.000Z');

  const nextWeek = await h.run(Date.parse('2026-08-03T07:00:00Z'));
  assert.equal(h.filters[3], 'cites:W14|W11,from_publication_date:2026-07-28,to_publication_date:2026-08-03');
  assert.equal(nextWeek.sent, 1);
  assert.match(h.emails[2].text, /Tuesday citation/);
  assert.doesNotMatch(h.emails[2].text, /Monday citation/);
});

for (const source of ['kv', 'object']) {
  test(`concurrent cron runs leave the active citation edition alone in ${source} mode`, async t => {
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let finish!: (response: Response) => void;
    const citationResponse = new Promise<Response>(resolve => { finish = resolve; });
    const h = citationSchedule(t, { citing: () => {
      start();
      return citationResponse;
    } });
    h.env.EMAIL_SUBSCRIPTION_SOURCE = source;
    const first = h.run();
    await started;
    try {
      const contenders = await Promise.all([h.run(), h.run()]);
      assert.deepEqual(contenders.map(outcome => outcome.skipped), [1, 1]);
    } finally {
      finish(Response.json({ results: [citingWork(303, 'External citation', '2026-07-27')] }));
      await first;
    }
    assert.equal((await first).sent, 1);
    await h.run(Date.parse('2026-07-27T11:00:00Z'));
    assert.equal(h.filters.length, 2);
    assert.equal(h.emails.length, 1);
    assert.match(h.emails[0].text, /External citation/);
  });
}

test('an empty authorship list cannot establish an external citation', async t => {
  const h = citationSchedule(t, { citing: () => Response.json({ results: [
    { ...citingWork(304, 'Unverified citation', '2026-07-27'), authorships: [] },
  ] }) });
  assert.equal((await h.run()).sent, 0);
  assert.deepEqual(h.emails, []);
});

test('a changed ORCID keeps an uncertain citation delivery in the ledger without resending it', async t => {
  const h = citationSchedule(t, { send: () => { throw new DOMException('Response lost', 'TimeoutError'); } });
  assert.equal((await h.run()).failed, 1);
  h.setConnection('2026-07-27T07:10:00.000Z');
  await h.run(Date.parse('2026-07-27T07:20:00Z'));
  const recovered = await h.run(Date.parse('2026-07-27T07:40:00Z'));
  assert.equal(recovered.uncertain, 1);
  assert.equal(h.emails.length, 1);
  assert.equal(h.filters.length, 2);
  assert.equal((await h.state())?.lastDelivery?.status, 'uncertain');
});

function weeklySubscriptionState(lastDelivery: Subscription['lastDelivery'], extra: Partial<Subscription> = {}) {
  return { enabled: true, frequency: 'weekly', lastDelivery, ...extra };
}

test('a weekly digest whose sources failed late on Monday is retried on Tuesday', async () => {
  // A weekly reader is due on Monday, and a source failure is retried after 40
  // minutes. A failure at 13:00 has no Monday window left that may start a
  // delivery: 13:20 is too soon and 13:40 is recovery-only. The collection
  // failed before any delivery was reserved, so there is nothing to recover
  // either. OpenAlex is back at 13:20, so only the schedule stands between the
  // reader and this week's digest.
  const { upstream, run, state } = digestScheduleHarness();

  const failedMonday = await run('2026-07-27T13:00:00Z');
  const failure = (await state())!.lastDelivery;
  upstream.sourcesUp = true;
  const tooSoon = await run('2026-07-27T13:20:00Z');
  const recoveryOnly = await run('2026-07-27T13:40:00Z');
  const requestsOnMonday = upstream.sourceRequests;
  const tuesday = await run('2026-07-28T07:00:00Z');

  // Monday, as the schedule is designed: one failed attempt (both of its
  // OpenAlex requests refused), then two windows that may not start one.
  assert.equal(failedMonday.failed, 1);
  assert.equal(failure!.status, 'failed');
  assert.equal(failure!.code, 'EMAIL_DIGEST_SOURCES_UNAVAILABLE');
  assert.equal(requestsOnMonday, 2);
  assert.equal(tooSoon.sent + recoveryOnly.sent, 0);
  // Tuesday: the sources answer, so the week's digest goes out -- once.
  assert.deepEqual({
    tuesdaySent: tuesday.sent,
    tuesdaySkipped: tuesday.skipped,
    askedSourcesOnTuesday: upstream.sourceRequests > requestsOnMonday,
    emailsThisWeek: upstream.providerBodies.length,
  }, {
    tuesdaySent: 1,
    tuesdaySkipped: 0,
    askedSourcesOnTuesday: true,
    emailsThisWeek: 1,
  });
  assert.equal((await state())!.lastSentAt, '2026-07-28T07:00:00.000Z');
});

test('a Tuesday retry that fails on its sources again waits the usual 40 minutes', async () => {
  const { upstream, run } = digestScheduleHarness();

  await run('2026-07-27T13:00:00Z');
  const firstTuesday = await run('2026-07-28T07:00:00Z');
  upstream.sourcesUp = true;
  const requestsBefore = upstream.sourceRequests;
  const tooSoon = await run('2026-07-28T07:20:00Z');
  const askedTooSoon = upstream.sourceRequests > requestsBefore;
  const retried = await run('2026-07-28T07:40:00Z');

  assert.equal(firstTuesday.failed, 1);
  assert.equal(tooSoon.skipped, 1);
  assert.equal(askedTooSoon, false);
  assert.equal(retried.sent, 1);
  assert.equal(upstream.providerBodies.length, 1);
});

test('a weekly digest whose sources failed is not retried from Wednesday on', async () => {
  // Monday and Tuesday both fail on their sources. The sources are back on
  // Wednesday, but the retry does not reach it: the digest waits for Monday.
  const { upstream, run } = digestScheduleHarness();

  await run('2026-07-27T13:00:00Z');
  const tuesday = await run('2026-07-28T13:00:00Z');
  upstream.sourcesUp = true;
  const requestsBefore = upstream.sourceRequests;
  const wednesday = await run('2026-07-29T07:00:00Z');

  assert.equal(tuesday.failed, 1);
  assert.equal(wednesday.skipped, 1);
  assert.equal(upstream.sourceRequests, requestsBefore);
  assert.equal(upstream.providerBodies.length, 0);
  const failedTuesday = weeklySubscriptionState({
    status: 'failed',
    code: 'EMAIL_DIGEST_SOURCES_UNAVAILABLE',
    at: '2026-07-28T13:00:00.000Z',
  });
  for (const day of ['2026-07-29', '2026-07-30', '2026-07-31', '2026-08-01', '2026-08-02']) {
    assert.equal(isSubscriptionDue(failedTuesday, new Date(`${day}T07:00:00Z`)), false, day);
  }
  assert.equal(isSubscriptionDue(failedTuesday, new Date('2026-08-03T07:00:00Z')), true);
});

test('only definite non-deliveries start a new digest after Monday', () => {
  // Source collection and quota refusal have sent nothing. Other failures
  // might have delivered and can only recover their existing reservation.
  const tuesday = new Date('2026-07-28T07:00:00Z');
  const failedMonday = (code: string) => weeklySubscriptionState({
    status: 'failed',
    kind: 'digest',
    at: '2026-07-27T13:00:00.000Z',
    ...(code ? { code } : {}),
  });

  assert.equal(isSubscriptionDue(failedMonday('EMAIL_DIGEST_SOURCES_UNAVAILABLE'), tuesday), true);
  assert.equal(isSubscriptionDue(failedMonday('EMAIL_PROVIDER_LIMIT'), tuesday), true);
  assert.equal(isSubscriptionDue(failedMonday('EMAIL_PROVIDER_RATE_LIMIT'), tuesday), true);
  for (const code of [
    'EMAIL_SEND_OUTCOME_UNKNOWN',
    'EMAIL_SEND_FAILED',
    'EMAIL_PROVIDER_AUTH_FAILED',
    'EMAIL_SENDER_NOT_VERIFIED',
    'EMAIL_SCHEDULE_PROCESSING_FAILED',
    '',
  ]) {
    assert.equal(isSubscriptionDue(failedMonday(code), tuesday), false, code || 'no code');
  }
  // An authoritative empty selection is an answer, not a failure.
  assert.equal(isSubscriptionDue(weeklySubscriptionState({
    status: 'empty',
    code: 'EMAIL_DIGEST_SOURCES_UNAVAILABLE',
    at: '2026-07-27T13:00:00.000Z',
  }), tuesday), false);
});

test('the daily cap defers unsent weekly digests one UTC day at a time', async () => {
  const { upstream, run, kv } = digestScheduleHarness({}, 1);
  upstream.sourcesUp = true;
  for (const uid of ['schedule-reader-b', 'schedule-reader-c']) {
    kv.values.set(`notification:subscription:${uid}`, JSON.stringify(digestSubscription({ uid })));
  }

  const monday = await run('2026-07-27T07:00:00Z');
  const laterMonday = await run('2026-07-27T07:40:00Z');
  const tuesday = await run('2026-07-28T07:00:00Z');
  const wednesday = await run('2026-07-29T07:00:00Z');
  const thursday = await run('2026-07-30T07:00:00Z');

  assert.deepEqual([monday.sent, tuesday.sent, wednesday.sent, thursday.sent], [1, 1, 1, 0]);
  assert.deepEqual([monday.failureCodes.EMAIL_PROVIDER_LIMIT, tuesday.failureCodes.EMAIL_PROVIDER_LIMIT], [2, 1]);
  assert.equal(laterMonday.sent, 0);
  assert.equal(laterMonday.failureCodes.EMAIL_PROVIDER_LIMIT, undefined);
  assert.equal(upstream.providerBodies.length, 3);
  assert.equal(new Set(upstream.providerBodies.map(request => request.idempotencyKey)).size, 3);
  for (const uid of ['schedule-reader', 'schedule-reader-b', 'schedule-reader-c']) {
    const state = await storedSubscriptionWithState(kv, `notification:subscription:${uid}`);
    assert.equal(state!.lastDelivery!.status, 'sent');
  }
});

test('a quota-held digest sends its Monday papers on Tuesday even if sources fail and the papers age out', async () => {
  const { upstream, run, kv } = digestScheduleHarness({}, 1);
  upstream.sourcesUp = true;
  upstream.work = { ...SCHEDULED_WORK, publication_date: '2026-07-18' };
  kv.values.set('notification:subscription:schedule-reader-b', JSON.stringify(digestSubscription({ uid: 'schedule-reader-b' })));

  const monday = await run('2026-07-27T07:00:00Z');
  // Both readers are processed together, so either may take the one send.
  const readers = ['notification:subscription:schedule-reader', 'notification:subscription:schedule-reader-b'];
  const mondayStates = await Promise.all(readers.map(key => storedSubscriptionWithState(kv, key)));
  const heldKey = readers[mondayStates.findIndex(state => state?.heldDigest)];
  const held = mondayStates.find(state => state?.heldDigest);
  const requestsAfterMonday = upstream.sourceRequests;
  upstream.sourcesUp = false;
  const tuesday = await run('2026-07-28T07:00:00Z');
  const delivered = await storedSubscriptionWithState(kv, heldKey);

  assert.equal(monday.sent, 1);
  assert.equal(monday.failureCodes.EMAIL_PROVIDER_LIMIT, 1);
  assert.equal(held!.heldDigest!.papers[0].title, 'A paper published before the outage');
  assert.equal(tuesday.sent, 1);
  assert.equal(upstream.sourceRequests, requestsAfterMonday);
  assert.equal(upstream.providerBodies.length, 2);
  assert.equal(JSON.stringify(upstream.providerBodies[1].body).includes('A paper published before the outage'), true);
  assert.equal(delivered!.heldDigest, null);
});

test('a preview or label sync keeps held papers, while changing followed IDs clears them', async () => {
  const { upstream, run, kv } = digestScheduleHarness({ follows: [digestFollow(), digestFollow('A2', 'Second author')] });
  upstream.sourcesUp = true;
  upstream.provider = () => jsonResponse(429, { name: 'daily_quota_exceeded' });
  const key = 'notification:subscription:schedule-reader';
  await run('2026-07-27T07:00:00Z');

  const save = (follows: Follow[], previewItems: DigestPaper[]) => saveSubscription(
    new Request('https://example.com/notifications/preferences', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sync: true, enabled: true, follows, previewItems }),
    }),
    { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) },
    { uid: 'schedule-reader', email: 'reader@example.com', displayName: 'Reader' },
  );
  await save([
    digestFollow('A2', 'Renamed second author'),
    digestFollow('A1', 'Renamed first author'),
  ], [digestPaper({ id: 'new-preview' })]);
  assert.equal((await storedSubscriptionWithState(kv, key))!.heldDigest!.papers[0].title, 'A paper published before the outage');

  await save([digestFollow('A3', 'Other author')], []);
  assert.equal((await storedSubscriptionWithState(kv, key))!.heldDigest, null);
});

// ENG-113. A held selection is keyed by the categories a followed area has
// now, so the ids the follow stored when the area held other leaves do not
// decide whether it is reused.
test('a held digest follows an area by its current leaves, not by the ids the follow stored', async t => {
  const area = (categoryIds: string[]): Follow => ({ type: 'topic', canonicalId: 'cs', displayName: 'Computer Science', externalIds: {}, metadata: { categoryIds } });
  const { upstream, run, kv } = digestScheduleHarness({ follows: [digestFollow(), area(['cs.AI', 'cs.LG', 'cs.RO'])] });
  upstream.sourcesUp = true;
  upstream.provider = () => jsonResponse(429, { name: 'daily_quota_exceeded' });
  const key = 'notification:subscription:schedule-reader';
  // Advance the arXiv waits for the area's categories while the schedule holds Date.now fixed.
  await run('2026-07-27T07:00:00Z', t);
  assert.ok((await storedSubscriptionWithState(kv, key))!.heldDigest, 'the outage holds the selection');

  const save = (follows: Follow[]) => saveSubscription(
    new Request('https://example.com/notifications/preferences', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sync: true, enabled: true, follows, previewItems: [] }),
    }),
    { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) },
    { uid: 'schedule-reader', email: 'reader@example.com', displayName: 'Reader' },
  );
  await save([digestFollow(), area(['cs.RO', 'cs.CR'])]);
  assert.ok((await storedSubscriptionWithState(kv, key))!.heldDigest, 'other stored ids for the same area keep it');
});

test('a held Tuesday digest retries a short Resend rate limit after 40 minutes', async () => {
  const { upstream, run, kv } = digestScheduleHarness({}, 1);
  upstream.sourcesUp = true;
  kv.values.set('notification:subscription:schedule-reader-b', JSON.stringify(digestSubscription({ uid: 'schedule-reader-b' })));
  await run('2026-07-27T07:00:00Z');
  upstream.provider = () => jsonResponse(429, { name: 'rate_limit_exceeded' });
  const limited = await run('2026-07-28T07:00:00Z');
  const tooSoon = await run('2026-07-28T07:20:00Z');
  upstream.provider = () => jsonResponse(201, { id: 'tuesday-retry' });
  const retried = await run('2026-07-28T07:40:00Z');

  assert.equal(limited.failureCodes.EMAIL_PROVIDER_RATE_LIMIT, 1);
  assert.equal(tooSoon.sent, 0);
  assert.equal(retried.sent, 1);
  assert.equal(upstream.providerBodies.length, 3);
});

test('a Sunday-held edition goes out Monday and this week’s edition follows Tuesday', async () => {
  const { upstream, run, state } = digestScheduleHarness();
  upstream.sourcesUp = true;
  upstream.provider = () => jsonResponse(429, { name: 'daily_quota_exceeded' });
  for (const day of ['2026-07-27', '2026-07-28', '2026-07-29', '2026-07-30', '2026-07-31', '2026-08-01', '2026-08-02']) {
    const result = await run(`${day}T07:00:00Z`);
    assert.equal(result.failureCodes.EMAIL_PROVIDER_LIMIT, 1, day);
  }
  const requestsBeforeMonday = upstream.sourceRequests;
  upstream.work = {
    ...SCHEDULED_WORK,
    id: 'https://openalex.org/WNEW-WEEK',
    display_name: 'A new paper for the new week',
    publication_date: '2026-08-03',
  };
  upstream.provider = () => jsonResponse(201, { id: 'recovered' });

  const monday = await run('2026-08-03T07:00:00Z');
  const laterMonday = await run('2026-08-03T07:40:00Z');
  const tuesday = await run('2026-08-04T07:00:00Z');

  assert.equal(monday.sent, 1);
  assert.equal(laterMonday.sent, 0);
  assert.equal(tuesday.sent, 1);
  assert.equal(upstream.sourceRequests, requestsBeforeMonday + 2);
  const sentBodies = upstream.providerBodies.slice(-2).map(request => JSON.stringify(request.body));
  assert.equal(sentBodies[0].includes('A paper published before the outage'), true);
  assert.equal(sentBodies[1].includes('A new paper for the new week'), true);
  // The held edition keeps the week it was selected in.
  assert.deepEqual(
    upstream.providerBodies.slice(-2).map(request => (request.body as { subject: string }).subject),
    ['Your papers for the week of 27 July', 'Your papers for the week of 3 August'],
  );
  assert.equal((await state())!.owedCurrentWeek, false);
});

test('a short Resend rate limit retries on Monday after the failure interval', async () => {
  const { upstream, run } = digestScheduleHarness();
  upstream.sourcesUp = true;
  upstream.provider = () => jsonResponse(429, { name: 'rate_limit_exceeded' });

  const limited = await run('2026-07-27T07:00:00Z');
  const tooSoon = await run('2026-07-27T07:20:00Z');
  upstream.provider = () => jsonResponse(201, { id: 'sent-after-short-limit' });
  const retried = await run('2026-07-27T07:40:00Z');
  const tuesday = await run('2026-07-28T07:00:00Z');

  assert.equal(limited.failureCodes.EMAIL_PROVIDER_RATE_LIMIT, 1);
  assert.equal(limited.failureCodes.EMAIL_PROVIDER_LIMIT, undefined);
  assert.equal(tooSoon.sent, 0);
  assert.equal(retried.sent, 1);
  assert.equal(tuesday.sent, 0);
  assert.equal(upstream.providerBodies.length, 2);
});

test('a Monday send with an unknown outcome is reconciled on Tuesday, not resent', async () => {
  // The provider's answer is lost at 13:20, so the email may have gone out.
  // Tuesday's existing recovery reconciles the reservation as uncertain, and
  // the source-failure retry never fires for it.
  const { upstream, run, state } = digestScheduleHarness();
  upstream.sourcesUp = true;
  upstream.provider = () => {
    throw new TypeError('simulated response loss');
  };

  const monday = await run('2026-07-27T13:20:00Z');
  const failure = (await state())!.lastDelivery;
  upstream.provider = () => jsonResponse(201, { id: 'must-not-be-sent' });
  const requestsBefore = upstream.sourceRequests;
  const tuesday = await run('2026-07-28T07:00:00Z');
  const laterTuesday = await run('2026-07-28T07:40:00Z');

  assert.equal(monday.failed, 1);
  assert.equal(failure!.code, 'EMAIL_SEND_OUTCOME_UNKNOWN');
  assert.equal(tuesday.uncertain, 1);
  assert.equal(laterTuesday.sent + laterTuesday.uncertain, 0);
  assert.equal(upstream.sourceRequests, requestsBefore);
  assert.equal(upstream.providerBodies.length, 1);
  assert.equal((await state())!.lastDelivery!.status, 'uncertain');
});

test('a weekly digest sent this week is not sent again on Tuesday', async () => {
  // Monday's first attempt fails on its sources and the 40-minute retry sends.
  // A source failure from this week does not outrank a send from this week.
  const { upstream, run } = digestScheduleHarness();

  await run('2026-07-27T07:00:00Z');
  upstream.sourcesUp = true;
  const retried = await run('2026-07-27T07:40:00Z');
  const requestsBefore = upstream.sourceRequests;
  const tuesday = await run('2026-07-28T07:00:00Z');

  assert.equal(retried.sent, 1);
  assert.equal(tuesday.skipped, 1);
  assert.equal(upstream.sourceRequests, requestsBefore);
  assert.equal(upstream.providerBodies.length, 1);
  assert.equal(isSubscriptionDue(weeklySubscriptionState({
    status: 'failed',
    code: 'EMAIL_DIGEST_SOURCES_UNAVAILABLE',
    at: '2026-07-27T13:00:00.000Z',
  }, { lastSentAt: '2026-07-27T07:40:00.000Z' }), new Date('2026-07-28T07:00:00Z')), false);
});

test('a daily digest keeps its schedule around a Monday source failure', async () => {
  // Daily readers were already due again on Tuesday; none of this changes them.
  const { upstream, run } = digestScheduleHarness({ frequency: 'daily' });

  const monday = await run('2026-07-27T13:00:00Z');
  upstream.sourcesUp = true;
  const tooSoon = await run('2026-07-27T13:20:00Z');
  const tuesday = await run('2026-07-28T07:00:00Z');
  const laterTuesday = await run('2026-07-28T07:40:00Z');

  assert.equal(monday.failed, 1);
  assert.equal(tooSoon.skipped, 1);
  assert.equal(tuesday.sent, 1);
  assert.equal(laterTuesday.skipped, 1);
  assert.equal(upstream.providerBodies.length, 1);
});

test('a weekly source failure from an earlier week is not retried on Tuesday', () => {
  const tuesday = new Date('2026-07-28T07:00:00Z');
  const failedAt = (at: string) => weeklySubscriptionState({
    status: 'failed',
    code: 'EMAIL_DIGEST_SOURCES_UNAVAILABLE',
    at,
  }, { lastSentAt: '2026-07-13T07:00:00.000Z' });

  assert.equal(isSubscriptionDue(failedAt('2026-07-27T13:00:00.000Z'), tuesday), true);
  // Last week's Monday, and the Sunday just before this week began.
  assert.equal(isSubscriptionDue(failedAt('2026-07-20T13:00:00.000Z'), tuesday), false);
  assert.equal(isSubscriptionDue(failedAt('2026-07-26T13:00:00.000Z'), tuesday), false);
});

test('a weekly source failure stamped after now does not make Tuesday due', () => {
  // Checked on the calendar rule itself: `isSubscriptionDue` would refuse a
  // future failure anyway, because its 40-minute spacing sees negative time.
  const tuesday = new Date('2026-07-28T07:00:00Z');
  const failedAt = (at: string) => weeklySubscriptionState({
    status: 'failed',
    code: 'EMAIL_DIGEST_SOURCES_UNAVAILABLE',
    at,
  });

  assert.equal(isSubscriptionCalendarDue(failedAt('2026-07-27T13:00:00.000Z'), tuesday), true);
  assert.equal(isSubscriptionCalendarDue(failedAt('2026-07-28T07:00:00.001Z'), tuesday), false);
  assert.equal(isSubscriptionCalendarDue(failedAt('2026-07-29T07:00:00.000Z'), tuesday), false);
});

test('a Tuesday retry whose email provider fails keeps the existing duplicate protection', async () => {
  // Monday fails on its sources. Tuesday's retry reserves a delivery and the
  // provider's answer is lost. The next window replays the same reserved draft
  // under the same idempotency key without collecting papers again, and no
  // later window sends a second email.
  const { upstream, run, state } = digestScheduleHarness();

  await run('2026-07-27T13:00:00Z');
  upstream.sourcesUp = true;
  upstream.provider = () => {
    throw new TypeError('simulated response loss');
  };
  const tuesday = await run('2026-07-28T07:00:00Z');
  const failure = (await state())!.lastDelivery;
  upstream.provider = () => jsonResponse(201, { id: 'scheduled-digest' });
  const requestsBefore = upstream.sourceRequests;
  const replay = await run('2026-07-28T07:20:00Z');
  const afterwards = [
    await run('2026-07-28T07:40:00Z'),
    await run('2026-07-28T13:40:00Z'),
    await run('2026-07-29T07:00:00Z'),
  ];

  assert.equal(tuesday.failed, 1);
  assert.equal(failure!.code, 'EMAIL_SEND_OUTCOME_UNKNOWN');
  assert.equal(replay.sent, 1);
  assert.equal(upstream.sourceRequests, requestsBefore);
  assert.equal(upstream.providerBodies.length, 2);
  assert.equal(
    upstream.providerBodies[0].idempotencyKey,
    upstream.providerBodies[1].idempotencyKey,
  );
  assert.deepEqual(upstream.providerBodies[0], upstream.providerBodies[1]);
  assert.equal(afterwards.reduce((total, summary) => total + summary.sent + summary.uncertain, 0), 0);
  assert.equal((await state())!.lastSentAt, '2026-07-28T07:00:00.000Z');
});

test('a late Tuesday delivery with an unknown outcome is reconciled on Wednesday without repeating papers', async () => {
  const { upstream, run, state } = digestScheduleHarness();

  await run('2026-07-27T13:00:00Z');
  upstream.sourcesUp = true;
  upstream.provider = () => {
    throw new TypeError('simulated response loss');
  };
  const tuesday = await run('2026-07-28T13:20:00Z');
  const finalTuesday = await run('2026-07-28T13:40:00Z');
  const requestsBeforeRecovery = upstream.sourceRequests;
  upstream.provider = () => jsonResponse(201, { id: 'must-not-repeat' });
  const wednesday = await run('2026-07-29T07:00:00Z');
  const recovered = await state();
  const laterWednesday = await run('2026-07-29T07:40:00Z');

  assert.equal(tuesday.failed, 1);
  assert.equal(finalTuesday.failed, 1);
  assert.equal(wednesday.uncertain, 1);
  assert.equal(wednesday.sent, 0);
  assert.equal(upstream.sourceRequests, requestsBeforeRecovery);
  assert.equal(upstream.providerBodies.length, 2);
  assert.deepEqual(upstream.providerBodies[0], upstream.providerBodies[1]);
  assert.equal(recovered!.lastDelivery!.status, 'uncertain');
  assert.equal(recovered!.lastSentAt, '2026-07-28T13:20:00.000Z');
  assert.ok(recovered!.sentPaperKeys!.length > 0);
  assert.equal(laterWednesday.skipped, 1);

  // The same paper is still in next Monday's rolling publication window,
  // but the recovered identity history must prevent sending it again.
  const nextMonday = await run('2026-08-03T07:00:00Z');
  assert.equal(nextMonday.empty, 1);
  assert.equal(nextMonday.sent, 0);
  assert.equal(upstream.providerBodies.length, 2);
});

test('provider success followed by state reconciliation failure does not resend', async () => {
  const firstWindow = new Date('2026-08-10T11:00:00Z');
  const retryWindow = new Date('2026-08-11T07:00:00Z');
  const subscriptionKey = 'notification:subscription:reconcile-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'reconcile-reader',
      previewItems: [digestPaper({ id: 'reconcile-paper', published: '2026-08-08' })],
    }),
  });
  const basePut = kv.put.bind(kv);
  const stateKey = `${deliveryStatePrefix}reconcile-reader`;
  let rejectDeliveryStateWrites = true;
  kv.put = async (key, value, options) => {
    if (rejectDeliveryStateWrites && key === stateKey) {
      throw new Error('simulated delivery-state write failure');
    }
    return basePut(key, value, options);
  };
  let providerCalls = 0;
  let rejectSourceCalls = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: 'accepted-before-kv-failure' });
    }
    if (rejectSourceCalls) throw new Error('No source call expected during reconciliation');
    return jsonResponse(200, { results: [] });
  };

  try {
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime());
    rejectDeliveryStateWrites = false;
    rejectSourceCalls = true;
    const retry = await runEmailNotificationSchedule(emailEnvironment(kv), retryWindow.getTime());

    assert.equal(first.failed, 1);
    assert.equal(retry.reconciled, 1);
    assert.equal(providerCalls, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastDelivery!.status, 'reconciled');
    assert.equal(stored!.lastSentAt, firstWindow.toISOString());
    assert.equal(stored!.sentPaperKeys!.includes('id:reconcile-paper'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a settled Monday digest is not replayed on Tuesday and does not swallow the next one', async () => {
  const firstWindow = new Date('2026-08-10T08:00:00Z');
  const tuesdayWindow = new Date('2026-08-11T08:00:00Z');
  const secondWindow = new Date('2026-08-17T08:00:00Z');
  const subscriptionKey = 'notification:subscription:weekly-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'weekly-reader',
      previewItems: [digestPaper({ id: 'paper-week-one', published: '2026-08-09' })],
    }),
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: `delivery-${providerCalls}` });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const first = await runEmailNotificationSchedule(emailEnvironment(kv), firstWindow.getTime());
    // Tuesday looks back at Monday's ledger. A reservation the delivery state
    // already records must be left alone, not replayed as a reconciliation.
    const tuesday = await runEmailNotificationSchedule(emailEnvironment(kv), tuesdayWindow.getTime());
    const stored = await storedRecordOf(kv, subscriptionKey);
    stored!.previewItems = [digestPaper({ id: 'paper-week-two', published: '2026-08-16' })];
    await replaceStoredRecord(kv, stored!);
    const second = await runEmailNotificationSchedule(emailEnvironment(kv), secondWindow.getTime());

    assert.equal(first.sent, 1);
    assert.equal(tuesday.sent, 0);
    assert.equal(tuesday.reconciled, 0);
    assert.equal(second.sent, 1);
    assert.equal(second.reconciled, 0);
    assert.equal(providerCalls, 2);
    const state = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(state!.lastSentAt, secondWindow.toISOString());
    assert.equal(state!.lastDelivery!.status, 'sent');
    assert.equal(state!.sentPaperKeys!.includes('id:paper-week-two'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an expired reservation already reflected in delivery state does not replace today digest', async () => {
  const staleWindow = new Date('2026-08-09T07:00:00Z');
  const todayWindow = new Date('2026-08-10T08:00:00Z');
  const uid = 'stale-reservation-reader';
  const subscriptionKey = `notification:subscription:${uid}`;
  const subscription = digestSubscription({
    uid,
    previewItems: [digestPaper({ id: 'paper-today', published: '2026-08-10' })],
  });
  const staleReservationId = await buildDeliveryReservationId(subscription, {
    now: staleWindow.getTime(),
  });
  const kv = createMemoryKv({
    [subscriptionKey]: subscription,
    // Yesterday's reservation never committed, but its delivery is already
    // settled in the subscription state: replaying it would push lastSentAt
    // backwards and cost the reader today's digest.
    [`${deliveryLedgerPrefix}2026-08-09`]: {
      committed: 0,
      reserved: 1,
      reservations: {
        [staleReservationId]: {
          status: 'reserved',
          reservedAt: staleWindow.toISOString(),
          attempts: 2,
          draft: {
            provider: 'brevo',
            recipient: { email: 'reader@example.com', displayName: '' },
            content: { subject: 'Yesterday digest', html: '<p>y</p>', text: 'y' },
            unsubscribeUrl: 'https://worker.example/notifications/unsubscribe?token=unsubscribe-token',
            delivery: {
              kind: 'digest',
              sentAt: staleWindow.toISOString(),
              paperCount: 1,
              paperKeys: ['id:paper-yesterday'],
              partial: false,
              sources: {},
            },
          },
        },
      },
    },
    [`${deliveryStatePrefix}${uid}`]: {
      lastCheckedAt: staleWindow.toISOString(),
      lastSentAt: staleWindow.toISOString(),
      sentPaperKeys: ['id:paper-yesterday'],
      lastDelivery: { status: 'sent', kind: 'digest', at: staleWindow.toISOString(), paperCount: 1, partial: false },
    },
  });
  let providerCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      providerCalls += 1;
      return jsonResponse(201, { id: 'today-delivery' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), todayWindow.getTime());

    assert.equal(summary.sent, 1);
    assert.equal(summary.uncertain, 0);
    assert.equal(providerCalls, 1);
    const state = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(state!.lastSentAt, todayWindow.toISOString());
    assert.equal(state!.sentPaperKeys!.includes('id:paper-today'), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a pending Brevo draft is recorded as uncertain without sending it through Resend', async () => {
  const now = new Date('2026-08-10T08:00:00Z');
  const uid = 'migrated-reader';
  const subscription = digestSubscription({ uid });
  const reservationId = await buildDeliveryReservationId(subscription, { now: now.getTime() });
  const kv = createMemoryKv({
    [`notification:subscription:${uid}`]: subscription,
    [`${deliveryLedgerPrefix}2026-08-10`]: {
      committed: 0,
      reserved: 1,
      reservations: {
        [reservationId]: {
          status: 'reserved',
          reservedAt: '2026-08-10T07:50:00.000Z',
          attempts: 1,
          draft: {
            provider: 'brevo',
            recipient: { email: 'reader@example.com', displayName: '' },
            content: { subject: 'Earlier digest', html: '<p>paper</p>', text: 'paper' },
            unsubscribeUrl: 'https://api.papertok.app/notifications/unsubscribe?token=unsubscribe-token',
            delivery: {
              kind: 'digest',
              sentAt: now.toISOString(),
              paperCount: 1,
              paperKeys: ['id:earlier-paper'],
            },
          },
        },
      },
    },
  });
  const originalFetch = globalThis.fetch;
  const originalDateNow = Date.now;
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    throw new Error('No provider call expected for a Brevo reservation');
  };
  Date.now = () => now.getTime();
  try {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());
    assert.equal(summary.uncertain, 1);
    assert.equal(summary.sent, 0);
    assert.equal(providerCalls, 0);
    const ledger = await kv.get<{ reservations: Record<string, { status: string }> }>(`${deliveryLedgerPrefix}2026-08-10`, 'json');
    assert.equal(ledger!.reservations[reservationId].status, 'committed');
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalDateNow;
  }
});

test('reports the resend.dev recipient restriction instead of an invalid credential', () => {
  const code = resendSendErrorCode(403, {
    name: 'validation_error',
    message: 'You can only send testing emails to your own email address. Please verify a domain.',
  });
  assert.equal(code, 'EMAIL_TEST_RECIPIENT_RESTRICTED');
  assert.equal(resendSendErrorCode(403, { name: 'forbidden', message: 'Account suspended' }), 'EMAIL_PROVIDER_AUTH_FAILED');
  assert.equal(resendSendErrorCode(429, { name: 'rate_limit_exceeded' }), 'EMAIL_PROVIDER_RATE_LIMIT');
  assert.equal(resendSendErrorCode(429, { name: 'daily_quota_exceeded' }), 'EMAIL_PROVIDER_LIMIT');
  assert.equal(resendSendErrorCode(429, { name: 'monthly_quota_exceeded' }), 'EMAIL_PROVIDER_LIMIT');
  assert.equal(resendSendErrorCode(429, {}), 'EMAIL_PROVIDER_RATE_LIMIT');
});

test('retains uncertain provider outcomes but releases definitive request rejections', () => {
  assert.equal(providerOutcomeDefinitelyRejected(500), false);
  assert.equal(providerOutcomeDefinitelyRejected(503), false);
  assert.equal(providerOutcomeDefinitelyRejected(408), false);
  assert.equal(providerOutcomeDefinitelyRejected(409), false);
  assert.equal(providerOutcomeDefinitelyRejected(425), false);
  assert.equal(providerOutcomeDefinitelyRejected(400), true);
  assert.equal(providerOutcomeDefinitelyRejected(401), true);
  assert.equal(providerOutcomeDefinitelyRejected(422), true);
  assert.equal(providerOutcomeDefinitelyRejected(429), true);
});

test('requires a Resend key and sender for email delivery', () => {
  assert.equal(configuredEmailProvider({
    RESEND_API_KEY: 're_test',
    RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
  }), 'resend');
  assert.equal(configuredEmailProvider({ RESEND_API_KEY: 're_test' }), '');
  assert.equal(configuredEmailProvider({ RESEND_FROM_EMAIL: 'hello@papertok.app' }), '');
});

test('reports Resend as available only when the sender domain is verified', async () => {
  const restore = stubFetch(jsonResponse(200, {
    data: [
      { name: 'updates.papertok.app', status: 'verified' },
      { name: 'papertok.app', status: 'not_started', capabilities: { sending: 'enabled' } },
      { name: 'partial.example.com', status: 'partially_verified' },
      { name: 'disabled.example.com', status: 'not_started' },
    ],
  }));
  try {
    const health = await checkEmailProviderHealth({
      RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'Nico de PaperTok <noreply@updates.papertok.app>',
    });
    assert.equal(health.available, true);
    assert.equal(health.provider, 'resend');
    assert.equal('senderMode' in health && health.senderMode, 'verified-domain');

    const parentHealth = await checkEmailProviderHealth({
      RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'hello@papertok.app',
    });
    assert.equal(parentHealth.available, false);
    assert.equal(parentHealth.code, 'EMAIL_SENDER_NOT_VERIFIED');

    const inactiveHealth = await checkEmailProviderHealth({
      RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'PaperTok <hello@missing.example.com>',
    });
    assert.equal(inactiveHealth.available, false);
    assert.equal(inactiveHealth.code, 'EMAIL_SENDER_NOT_VERIFIED');

    const partialHealth = await checkEmailProviderHealth({
      RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'hello@partial.example.com',
    });
    assert.equal(partialHealth.available, false);
    assert.equal(partialHealth.code, 'EMAIL_SENDER_STATUS_UNKNOWN');
  } finally {
    restore();
  }
});

test('reports an unknown sender status for a restricted Resend key', async () => {
  const restore = stubFetch(jsonResponse(401, {
    statusCode: 401,
    name: 'restricted_api_key',
    message: 'This API key is restricted to only send emails.',
  }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_restricted_key', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.permissionLimited, true);
    assert.equal(health.code, 'EMAIL_SENDER_STATUS_UNKNOWN');
    assert.equal('senderMode' in health, false);
  } finally {
    restore();
  }
});

test('does not infer domain verification from a restricted key and custom sender', async () => {
  const restore = stubFetch(jsonResponse(401, { name: 'restricted_api_key', message: 'restricted' }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_x', RESEND_FROM_EMAIL: 'PaperTok <hi@papertok.io>' });
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_SENDER_STATUS_UNKNOWN');
  } finally {
    restore();
  }
});

test('still fails closed for a genuinely invalid Resend key', async () => {
  const restore = stubFetch(jsonResponse(401, {
    statusCode: 401,
    name: 'invalid_api_key',
    message: 'API key is invalid',
  }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_bad_key', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_PROVIDER_AUTH_FAILED');
  } finally {
    restore();
  }
});

test('fails closed for a bare 403 with no restricted marker (blocked or suspended key)', async () => {
  const restore = stubFetch(jsonResponse(403, { name: 'forbidden', message: 'Account suspended' }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_blocked', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_PROVIDER_AUTH_FAILED');
  } finally {
    restore();
  }
});

test('treats a restricted API key reported as 403 as inactive', async () => {
  const restore = stubFetch(jsonResponse(403, { name: 'restricted_api_key', message: 'This API key is restricted to only send emails.' }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_restricted', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_PROVIDER_AUTH_FAILED');
  } finally {
    restore();
  }
});

test('fails closed when a 401 body is not valid JSON', async () => {
  const restore = stubFetch({
    status: 401,
    ok: false,
    json: async () => { throw new Error('not json'); },
  } as Response & { json(): Promise<never> });
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_weird', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_PROVIDER_AUTH_FAILED');
  } finally {
    restore();
  }
});

test('marks a verified domain as available with a full-access key', async () => {
  const restore = stubFetch(jsonResponse(200, { data: [{ name: 'papertok.app', status: 'verified' }] }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_full', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, true);
    assert.equal('senderMode' in health && health.senderMode, 'verified-domain');
  } finally {
    restore();
  }
});

test('treats malformed Resend domain status as unavailable', async () => {
  const restore = stubFetch(jsonResponse(200, { data: null }));
  try {
    const health = await checkEmailProviderHealth({ RESEND_API_KEY: 're_full', RESEND_FROM_EMAIL: 'hello@papertok.app' });
    assert.equal(health.available, false);
    assert.equal(health.code, 'EMAIL_PROVIDER_UNAVAILABLE');
  } finally {
    restore();
  }
});

test('is not configured without an email provider key', async () => {
  const health = await checkEmailProviderHealth({});
  assert.equal(health.configured, false);
  assert.equal(health.available, false);
  assert.equal(health.code, 'EMAIL_NOT_CONFIGURED');
});

test('exposes a PII-free freshness summary for the latest newsletter schedule', async () => {
  const kv = createMemoryKv({
    [scheduleStatusKey]: {
      scheduledAt: '2026-08-09T07:00:00.000Z',
      completedAt: '2026-08-09T07:00:30.000Z',
      scanned: 3,
      processed: 2,
      deferred: 1,
      due: 2,
      sent: 1,
      empty: 0,
      invalid: 1,
      reconciled: 0,
      partial: 1,
      skipped: 1,
      failed: 0,
      failureCodes: { EMAIL_SOURCE_OPENALEX_UNAVAILABLE: 1 },
    },
  });

  const health = await getEmailScheduleHealth({ NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, Date.parse('2026-08-09T08:00:00.000Z'));

  assert.equal(health.available, true);
  assert.equal(health.fresh, true);
  assert.equal(health.sent, 1);
  assert.equal(health.processed, 2);
  assert.equal(health.deferred, 1);
  assert.equal(health.invalid, 1);
  assert.deepEqual(health.failureCodes, { EMAIL_SOURCE_OPENALEX_UNAVAILABLE: 1 });
  assert.equal(Object.hasOwn(health, 'email'), false);
  assert.equal(Object.hasOwn(health, 'uid'), false);
});

test('escapes paper metadata in email HTML', () => {
  const digest = renderDigest({ displayName: '<Nico>' }, [{
    title: '<script>alert(1)</script>',
    authors: ['Ada'],
    abstract: 'An abstract with <img src=x onerror=alert(1)> inside.',
    matches: [],
  }], 'https://example.com/unsubscribe', true);
  assert.equal(digest.html.includes('<script>alert(1)</script>'), false);
  assert.equal(digest.html.includes('<script'), false);
  assert.equal(digest.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), true);
  assert.equal(digest.html.includes('<img src=x'), false);
  assert.equal(digest.html.includes('<Nico>'), false);
});

const UNSUBSCRIBE_URL = 'https://example.com/unsubscribe';
const ON_A_MONDAY = { now: Date.parse('2026-08-10T07:00:00Z') };

function pageBody(html: string) {
  return html.slice(html.indexOf('<h1'));
}

function frontPagePaper(overrides: Partial<DigestPaper> = {}): DigestPaper {
  return {
    id: 'lead',
    title: 'Below-threshold surface-code memory',
    authors: ['A. Rivera', 'M. Okafor', 'L. Chen', 'P. Ito'],
    published: '2026-08-04',
    journal: 'arXiv',
    citationCount: 0,
    openAccess: true,
    url: 'https://example.com/lead',
    area: 'physics',
    abstract: 'Quantum error correction only pays off once adding qubits lowers the error rate.',
    matches: [{ type: 'topic' as const, canonicalId: 'quant-ph', displayName: 'Quantum Computing' }],
    ...overrides,
  };
}

function briefPaper(overrides: Partial<DigestPaper> = {}): DigestPaper {
  return frontPagePaper({
    id: 'brief',
    title: 'Sparse attention at scale',
    authors: ['J. Park'],
    published: '2026-08-03',
    journal: 'NeurIPS',
    citationCount: 4,
    openAccess: false,
    url: 'https://example.com/brief',
    area: 'cs',
    abstract: 'A brief keeps its abstract to itself.',
    matches: [{ type: 'topic' as const, canonicalId: 'cs.LG', displayName: 'Machine Learning' }],
    ...overrides,
  });
}

test('the weekly digest shows its count, lead paper and compact reading list', () => {
  const digest = renderDigest(
    { displayName: 'Nicolás Muñoz' },
    [frontPagePaper(), briefPaper()],
    UNSUBSCRIBE_URL,
    false,
    ON_A_MONDAY,
  );

  assert.match(digest.html, /^<!doctype html><html lang="en">/);
  assert.match(digest.html, /<h1[^>]*>2 new papers for you<\/h1>/);
  assert.equal(digest.html.includes('Monday, 10 August 2026'), true);
  assert.equal(digest.html.includes('Hi Nicolás,'), true);
  assert.match(digest.html, /<h3[^>]*><a [^>]*href="https:\/\/example\.com\/lead"[^>]*>Below-threshold surface-code memory<\/a><\/h3>/);
  assert.match(digest.html, /<h3[^>]*><a [^>]*href="https:\/\/example\.com\/brief"[^>]*>Sparse attention at scale<\/a><\/h3>/);
  // Only the lead story carries an excerpt of its abstract.
  assert.equal(digest.html.includes('Quantum error correction only pays off'), true);
  assert.equal(digest.html.includes('A brief keeps its abstract to itself.'), false);
  assert.equal(digest.html.includes('By A. Rivera, M. Okafor, L. Chen and others'), true);
  assert.equal(digest.html.includes('Welcome to your weekly selection of papers we think you might find interesting.'), true);
  assert.equal(
    digest.html.replace(/<[^>]+>/g, '').includes('About physics and computer science.'),
    true,
  );
  assert.match(digest.html, /<h2[^>]*>Start here<\/h2>/);
  assert.match(digest.html, /<h2[^>]*>More to read <span[^>]*>\(1\)<\/span><\/h2>/);
  assert.equal(digest.html.includes('PaperTok · Your weekly research update'), false);
  assert.equal(digest.html.includes(' · '), false);
  const page = pageBody(digest.html);
  assert.ok(page.indexOf('Below-threshold') < page.indexOf('More to read'));
  assert.ok(page.indexOf('More to read') < page.indexOf('Sparse attention at scale'));
  assert.equal(digest.html.includes(`href="${UNSUBSCRIBE_URL}"`), true);

  assert.match(digest.text, /^PAPERTOK\nMonday, 10 August 2026\n\nHi Nicolás,\n2 new papers for you\n/);
  assert.equal(digest.text.includes('Quantum error correction only pays off'), true);
  assert.equal(digest.text.includes('A brief keeps its abstract to itself.'), false);
  assert.equal(digest.text.includes(`Unsubscribe: ${UNSUBSCRIBE_URL}`), true);
});

test('the edition names known topics below the introduction without labels above papers', () => {
  const unknown = briefPaper({
    id: 'unknown',
    title: 'Annual report on photonic interconnects',
    url: 'https://example.com/unknown',
    area: undefined,
    matches: [{ type: 'project' as const, canonicalId: 'P1', displayName: 'QUANTERA' }],
  });
  const digest = renderDigest({}, [frontPagePaper(), unknown], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  assert.equal(digest.html.replace(/<[^>]+>/g, '').includes('About physics.'), true);
  const page = pageBody(digest.html);
  const beforeUnknownTitle = page.slice(
    page.indexOf('More to read'),
    page.indexOf('Annual report on photonic interconnects'),
  );
  assert.ok(beforeUnknownTitle.length > 0);
  assert.equal(beforeUnknownTitle.includes('You follow QUANTERA'), false);
  assert.doesNotMatch(beforeUnknownTitle, /Physics|Computer Science|Engineering/);

  assert.equal(digest.text.includes('About physics.'), true);
  assert.equal(digest.text.includes('You follow QUANTERA'), false);
});

test('a test email with no papers does not welcome the reader to a selection', () => {
  const digest = renderDigest({}, [], UNSUBSCRIBE_URL, true, ON_A_MONDAY);

  for (const output of [pageBody(digest.html), digest.text]) {
    assert.equal(output.includes('Welcome to your weekly selection'), false);
    assert.equal(output.includes("That's all for this edition."), false);
    assert.equal(output.includes('We have not found recent publications'), true);
  }
});

test('the discovery pick follows the briefs and says it is outside the follows', () => {
  const discovery = briefPaper({
    id: 'discovery',
    title: 'A single-dose mRNA vaccine',
    url: 'https://example.com/discovery',
    area: 'med',
    matches: [],
  });
  const digest = renderDigest({}, [frontPagePaper(), briefPaper(), discovery], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  const page = pageBody(digest.html);
  assert.ok(page.indexOf('Sparse attention at scale') < page.indexOf('Outside your follows'));
  assert.ok(page.indexOf('A single-dose mRNA vaccine') < page.indexOf('Outside your follows'));
  assert.equal(digest.text.includes('A single-dose mRNA vaccine\nJ. Park\nOutside your follows'), true);
});

test('a discovery that is the whole edition leads it and still says where it comes from', () => {
  const digest = renderDigest({}, [frontPagePaper({ matches: [] })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  assert.equal(digest.text.includes('By A. Rivera, M. Okafor, L. Chen and others\nOutside your follows'), true);
  assert.equal(digest.html.includes('More to read'), false);
});

test('the subject names the edition week, not a paper, and the preheader starts with the lead title', () => {
  const preheaderOf = (list: DigestPaper[]) => {
    const { html, subject } = renderDigest({}, list, UNSUBSCRIBE_URL, false, ON_A_MONDAY);
    assert.equal(subject, 'Your papers for the week of 10 August');
    return html.match(/mso-hide:all">([^<]*)</)![1];
  };
  const onAThursday = renderDigest({}, [frontPagePaper()], UNSUBSCRIBE_URL, false, { now: Date.parse('2026-08-13T07:00:00Z') });
  assert.equal(onAThursday.subject, 'Your papers for the week of 10 August');

  assert.equal(
    preheaderOf([frontPagePaper(), briefPaper()]),
    '2 new papers, starting with: Below-threshold surface-code memory',
  );
  assert.equal(preheaderOf([frontPagePaper({ title: 'High-Resolution ($2560^3$) Simulation' })]).includes('$'), false);
  const long = preheaderOf([frontPagePaper({ title: `${'x'.repeat(100)}${'𝔽'.repeat(10)}` })]);
  assert.equal(long, `1 new paper: ${'x'.repeat(100)}${'𝔽'.repeat(6)}…`);
  assert.equal(Array.from(long).length, 120);
});

test('the lead excerpt ends on a whole word and never inside a formula', () => {
  const abstract = 'word $x^{2}$ '.repeat(100).trim();
  const digest = renderDigest({}, [frontPagePaper({ abstract })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);
  const plainAbstract = 'word x^2 '.repeat(100).trim();
  const excerpt = digest.text.split('\n').find(line => line.startsWith('word'));

  assert.ok(excerpt!.endsWith('…'), excerpt);
  const kept = excerpt!.slice(0, -1);
  assert.ok(plainAbstract.startsWith(kept), excerpt);
  assert.equal(plainAbstract[kept.length], ' ');
  assert.ok(kept.length < plainAbstract.length);
  const leadHtml = digest.html.slice(digest.html.indexOf('<h2'), digest.html.indexOf('By A. Rivera'));
  assert.equal(leadHtml.includes('$'), false);
  assert.equal(leadHtml.split('<sup>').length, leadHtml.split('</sup>').length);
});

test('the digest shows LaTeX font wrappers and escaped percents as plain prose', () => {
  const digest = renderDigest({}, [frontPagePaper({
    title: 'A \\textbf{bold} and \\emph{careful} study of \\textit{p}-values at 5\\% with $x^{2}$',
    abstract: `${'\\emph{word} '.repeat(40)}rose 12\\% and 50% here`,
  })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  for (const part of [digest.html, digest.text]) {
    assert.equal(/\\(?:textbf|emph|textit)|\\%/.test(part), false, part);
  }
  assert.equal(digest.text.includes('A bold and careful study of p-values at 5% with x^2'), true);
  assert.equal(digest.html.includes('5% with'), true);
  assert.equal(digest.html.includes('x<sup>2</sup>'), true);
  const excerpt = digest.text.split('\n').find(line => line.startsWith('word'));
  assert.ok(excerpt!.endsWith('…'), excerpt);
  assert.equal(excerpt!.includes('\\'), false);
  const preheader = renderDigest({}, [frontPagePaper({ title: '\\textbf{Bold} 5\\% result' })], UNSUBSCRIBE_URL, false, ON_A_MONDAY)
    .html.match(/mso-hide:all">([^<]*)</)![1];
  assert.equal(preheader.endsWith('Bold 5% result'), true);
});

test('the digest keeps an amount written as an entity and still unwraps real math', () => {
  const digest = renderDigest({}, [frontPagePaper({
    title: 'Prices of &#36;5 and &#36;10 with $x^{2}$',
    abstract: 'It costs &#36;5 and &#x24;10 while $y_{1}$ holds.',
  })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  assert.equal(digest.text.includes('Prices of $5 and $10 with x^2'), true, digest.text);
  assert.equal(digest.text.includes('It costs $5 and $10 while y_1 holds.'), true, digest.text);
  assert.equal(digest.html.includes('x<sup>2</sup>'), true);
});

test('the digest keeps comparisons and escapes markup in titles and excerpts', () => {
  const digest = renderDigest({}, [frontPagePaper({
    title: 'Why a<b>c and p<q and r>s <script>x</script>',
    abstract: 'We show a<b>c, p<q and r>s and <script>x</script> hold.',
  })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  assert.equal(digest.html.includes('a&lt;b&gt;c'), true);
  assert.equal(digest.html.includes('p&lt;q and r&gt;s'), true);
  assert.equal(digest.html.includes('<script'), false);
  assert.equal(digest.html.includes('&lt;script&gt;x&lt;/script&gt;'), true);
  assert.equal(digest.text.includes('Why a<b>c and p<q and r>s'), true);
  assert.equal(digest.text.includes('We show a<b>c, p<q and r>s'), true);
});

test('a lead without an abstract goes straight from headline to byline', () => {
  const digest = renderDigest({}, [frontPagePaper({ abstract: undefined })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);
  assert.equal(digest.text.includes('Below-threshold surface-code memory\nBy A. Rivera'), true);
});

test('keeps the spaces around a formula in email HTML and text', () => {
  assert.equal(renderScientificHtml('A $x$ b').replace(/<[^>]+>/g, ''), 'A x b');
  const digest = renderDigest({}, [frontPagePaper({
    title: 'Density of $\\Omega_m$ at high redshift',
  })], UNSUBSCRIBE_URL, false, ON_A_MONDAY);
  assert.equal(digest.text.includes('Density of Ω_m at high redshift'), true);
  });

test('a full edition stays inside the delivery ledger draft limits', () => {
  // A reservation keeps the exact draft for one retry, cut at 120 000 / 40 000
  // characters; a template that outgrew them would retry a truncated email.
  const papers = Array.from({ length: 10 }, (_, index) => frontPagePaper({
    id: `paper-${index}`,
    title: `${'Title '.repeat(82)}${index}`,
    authors: Array.from({ length: 6 }, () => 'A'.repeat(120)),
    journal: 'J'.repeat(200),
    citationCount: 999,
    abstract: 'word '.repeat(120).trim(),
    url: `https://example.com/${'p'.repeat(200)}${index}`,
    matches: Array.from({ length: 4 }, (_, follow) => ({
      type: 'topic' as const,
      canonicalId: `T${follow}`,
      displayName: 'F'.repeat(200),
    })),
  }));
  const digest = renderDigest({ displayName: 'N'.repeat(160) }, papers, UNSUBSCRIBE_URL, false, ON_A_MONDAY);
  assert.ok(digest.html.length < 120_000, `${digest.html.length} characters of HTML`);
  assert.ok(digest.text.length < 40_000, `${digest.text.length} characters of text`);
});

test('renders common LaTeX in email-safe HTML without exposing delimiters', () => {
  const rendered = renderScientificHtml('High-Resolution ($2560^3$) with $\\Omega_m$');
  assert.equal(rendered.includes('$'), false);
  assert.equal(rendered.includes('2560<sup>3</sup>'), true);
  assert.equal(rendered.includes('Ω<sub>m</sub>'), true);

  const digest = renderDigest({ frequency: 'daily' }, [{
    title: 'High-Resolution ($2560^3$) Simulation',
    authors: ['Ada'],
    matches: [],
  }], 'https://example.com/unsubscribe', false);
  assert.equal(digest.html.includes('2560<sup>3</sup>'), true);
  assert.equal(digest.text.includes('$2560^3$'), false);
});

test('renders every digest label in English', () => {
  const digest = renderDigest({
    language: 'en',
    displayName: 'Nicolas',
  }, [{
    title: 'A new result',
    authors: [],
    citationCount: 2,
    matches: [{ displayName: 'Quantum Physics' }],
  }], 'https://example.com/unsubscribe', false, ON_A_MONDAY);

  assert.equal(digest.subject, 'Your papers for the week of 10 August');
  assert.equal(digest.html.includes('PaperTok'), true);
  assert.equal(digest.html.includes('Welcome to your weekly selection'), true);
  assert.equal(digest.html.includes('Authors unavailable'), true);
  assert.equal(digest.html.includes('Explore my feed'), true);
  assert.equal(digest.html.includes('Unsubscribe'), true);
  assert.equal(digest.html.includes('Porque sigues'), false);
  assert.equal(digest.text.includes('Hi Nicolas,'), true);
});

test('a subscription stored with legacy Spanish still gets an English digest', () => {
  const digest = renderDigest({
    frequency: 'daily',
    language: 'es',
    displayName: 'Nicolas',
  }, [{
    title: 'A new result',
    authors: [],
    citationCount: 1,
    matches: [{ displayName: 'Quantum Physics' }],
  }], 'https://example.com/unsubscribe', false, ON_A_MONDAY);

  assert.equal(digest.subject, 'Your papers for the week of 10 August');
  assert.match(digest.html, /^<!doctype html><html lang="en">/);
  assert.equal(digest.html.includes('Welcome to your weekly selection'), true);
  assert.equal(digest.text.includes('Hi Nicolas,'), true);
  for (const spanish of ['Porque sigues', 'novedad', 'Darme de baja', 'selección']) {
    assert.equal(digest.html.includes(spanish), false, spanish);
    assert.equal(digest.text.includes(spanish), false, spanish);
  }
});

test('the unsubscribe page is English even for legacy Spanish links and browsers', async () => {
  const token = 'legacy-spanish-unsubscribe-token';
  const kv = createMemoryKv({
    'notification:subscription:reader': {
      uid: 'reader',
      email: 'reader@example.com',
      enabled: true,
      language: 'es',
      unsubscribeToken: token,
    },
    [`notification:unsubscribe:${token}`]: 'reader',
  });
  // Links in emails sent before the change carried `&lang=es`.
  const url = `https://example.com/notifications/unsubscribe?token=${token}&lang=es`;
  const headers = { 'accept-language': 'es-ES,es;q=0.9' };

  const confirmation = await handleEmailUnsubscribe(new Request(url, { headers }), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) });
  assert.equal(confirmation.status, 200);
  const page = await confirmation.text();
  assert.match(page, /<html lang="en">/);
  assert.match(page, /Confirm unsubscribe/);
  assert.match(page, /Disable emails/);
  assert.doesNotMatch(page, /Confirmar baja|lang=es/);

  const invalid = await handleEmailUnsubscribe(
    new Request('https://example.com/notifications/unsubscribe?token=bad&lang=es', { headers }),
    { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) },
  );
  assert.equal(invalid.status, 400);
  const invalidPage = await invalid.text();
  assert.match(invalidPage, /<html lang="en">/);
  assert.match(invalidPage, /<h1[^>]*>Invalid unsubscribe link<\/h1>/);

  const unavailable = await handleEmailUnsubscribe(new Request(url, { headers }), {});
  assert.equal(unavailable.status, 503);
  const unavailablePage = await unavailable.text();
  assert.match(unavailablePage, /<html lang="en">/);
  assert.match(unavailablePage, /<h1[^>]*>Service unavailable<\/h1>/);
});

test('the test email is the same edition, says it is a test, and keeps its own subject', () => {
  const empty = renderDigest({ language: 'en' }, [], UNSUBSCRIBE_URL, true, ON_A_MONDAY);
  assert.equal(empty.subject, 'PaperTok: test email');
  assert.match(empty.html, /<h1[^>]*>Your email is ready<\/h1>/);
  assert.equal(empty.html.includes('Your PaperTok email works'), true);
  assert.equal(empty.html.includes('We have not found recent publications'), true);

  const withPaper = renderDigest({}, [frontPagePaper()], UNSUBSCRIBE_URL, true, ON_A_MONDAY);
  assert.equal(withPaper.subject, 'PaperTok: test email');
  assert.equal(withPaper.html.includes('Your PaperTok email works'), true);
  assert.match(withPaper.html, /<h3[^>]*><a [^>]*>Below-threshold surface-code memory<\/a><\/h3>/);
});

async function withIdentityCache<Result>(run: () => Promise<Result>): Promise<Result> {
  const original = (globalThis as TestGlobals).caches;
  const entries = new Map<string, Response>();
  (globalThis as TestGlobals).caches = { default: {
    match: async request => entries.get(String(request instanceof Request ? request.url : request))?.clone(),
    put: async (request, response) => { entries.set(String(request instanceof Request ? request.url : request), response.clone()); },
  } };
  try { return await run(); }
  finally {
    if (original === undefined) delete (globalThis as TestGlobals).caches;
    else (globalThis as TestGlobals).caches = original;
  }
}

function identityEnvironment(kv: KVNamespace) {
  return { ...emailEnvironment(kv), FIREBASE_WEB_API_KEY: 'firebase-web-key' };
}

function preferencesRequest() {
  return new Request('https://worker.example/notifications/preferences', {
    headers: { authorization: `Bearer ${fakeIdToken()}` },
  });
}

async function readPreferencesAs(account: { localId: string; email: string; emailVerified?: boolean; providerUserInfo?: { providerId: string; email: string; }[]|{ providerId: string; email: string; }[]; }) {
  const restore = stubFetch(jsonResponse(200, { users: [account] }));
  try {
    return await withIdentityCache(() => handleEmailNotificationRequest(
      preferencesRequest(),
      identityEnvironment(createMemoryKv()),
      '/notifications/preferences',
    ));
  } finally {
    restore();
  }
}

test('refuses to configure notifications for an address the account never proved', async () => {
  // FIREBASE_WEB_API_KEY is public, so a console that ever accepts password or
  // unverified-IdP sign-up would let anyone subscribe a stranger's inbox.
  await assert.rejects(
    () => readPreferencesAs({ localId: 'attacker', email: 'victim@example.com' }),
    error => (error as Error & { code?: string; status?: number }).code === 'EMAIL_ADDRESS_NOT_VERIFIED' && (error as Error & { code?: string; status?: number }).status === 403,
  );
  await assert.rejects(
    () => readPreferencesAs({
      localId: 'attacker',
      email: 'victim@example.com',
      emailVerified: false,
      providerUserInfo: [{ providerId: 'google.com', email: 'attacker@example.com' }],
    }),
    error => (error as Error & { code?: string; status?: number }).code === 'EMAIL_ADDRESS_NOT_VERIFIED' && (error as Error & { code?: string; status?: number }).status === 403,
  );
});

test('accepts a verified address or a federated provider that owns it', async () => {
  const verified = await readPreferencesAs({
    localId: 'reader',
    email: 'reader@example.com',
    emailVerified: true,
  });
  assert.equal(verified.preferences.email, 'reader@example.com');
  // With no stored subscription the reported language is English, never the old Spanish default.
  assert.equal(verified.preferences.language, 'en');

  // Firebase does not always mark federated sign-ins as verified, so the
  // provider that vouched for the address counts as proof of possession.
  const federated = await readPreferencesAs({
    localId: 'reader',
    email: 'Reader@Example.com',
    emailVerified: false,
    providerUserInfo: [{ providerId: 'github.com', email: 'reader@example.com' }],
  });
  assert.equal(federated.preferences.email, 'reader@example.com');
});

test('reports a subscription saved as daily as weekly', async () => {
  const kv = createMemoryKv({
    'notification:subscription:reader': digestSubscription({ uid: 'reader', frequency: 'daily' }),
  });
  const restore = stubFetch(jsonResponse(200, {
    users: [{ localId: 'reader', email: 'reader@example.com', emailVerified: true }],
  }));
  try {
    const { preferences } = await withIdentityCache(() => handleEmailNotificationRequest(
      preferencesRequest(),
      identityEnvironment(kv),
      '/notifications/preferences',
    ));
    assert.equal(preferences.enabled, true);
    assert.equal(preferences.frequency, 'weekly');
  } finally {
    restore();
  }
});

test('an older client that still asks for daily emails is subscribed weekly', async () => {
  const kv = createMemoryKv();
  const request = new Request('https://example.com/notifications/preferences', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      frequency: 'daily',
      maxPapers: 5,
      follows: [digestFollow()],
      previewItems: [],
    }),
  });

  const saved = await saveSubscription(request, { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, {
    uid: 'old-client',
    email: 'reader@example.com',
    displayName: 'Reader',
  });

  assert.equal(saved.frequency, 'weekly');
  assert.equal((await storedRecordOf(kv, 'notification:subscription:old-client'))!.frequency, 'weekly');
});

test('gives the identity lookup and both provider probes a deadline', async () => {
  const calls: { host: string; signal: AbortSignal|null|undefined; }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    calls.push({ host: url.hostname, signal: options.signal });
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      return jsonResponse(200, {
        users: [{ localId: 'reader', email: 'reader@example.com', emailVerified: true }],
      });
    }
    if (url.hostname === 'api.resend.com') {
      return jsonResponse(200, { data: [{ name: 'papertok.app', status: 'verified' }] });
    }
    return jsonResponse(200, { data: [] });
  };

  try {
    await withIdentityCache(() => handleEmailNotificationRequest(
      preferencesRequest(),
      identityEnvironment(createMemoryKv()),
      '/notifications/preferences',
    ));
    await checkEmailProviderHealth(emailEnvironment(createMemoryKv()));
    await checkEmailProviderHealth({ RESEND_API_KEY: 're_test-key', RESEND_FROM_EMAIL: 'hello@papertok.app' });

    assert.deepEqual(calls.map(call => call.host), [
      'identitytoolkit.googleapis.com',
      'api.resend.com',
      'api.resend.com',
    ]);
    // A hung identity or health upstream used to hold the subrequest open with
    // nothing to cut it, in front of every notification route.
    calls.forEach((call) => {
      assert.ok(call.signal instanceof AbortSignal, `${call.host} was called without a deadline`);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an Identity Toolkit outage on a notification route is a retryable 503, not a sign-out', async t => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('network connection lost');
  });

  await assert.rejects(
    () => withIdentityCache(() => handleEmailNotificationRequest(
      preferencesRequest(),
      identityEnvironment(createMemoryKv()),
      '/notifications/preferences',
    )),
    error => (error as { code?: string }).code === 'EMAIL_UNAVAILABLE' && (error as { status?: number }).status === 503,
  );
});

test('a Worker without the Firebase web key answers a notification route 503 EMAIL_NOT_CONFIGURED and asks nobody', async t => {
  const lookup = t.mock.method(globalThis, 'fetch', async () => jsonResponse(200, {
    users: [{ localId: 'reader', email: 'reader@example.com', emailVerified: true }],
  }));

  await assert.rejects(
    () => withIdentityCache(() => handleEmailNotificationRequest(
      preferencesRequest(),
      emailEnvironment(createMemoryKv()),
      '/notifications/preferences',
    )),
    error => (error as { code?: string }).code === 'EMAIL_NOT_CONFIGURED' && (error as { status?: number }).status === 503,
  );
  assert.equal(lookup.mock.callCount(), 0);
});

test('sends the Resend digest with one-click unsubscribe headers', async () => {
  const now = new Date('2026-08-10T08:00:00Z');
  const subscriptionKey = 'notification:subscription:resend-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'resend-reader',
      previewItems: [digestPaper({ id: 'resend-paper', published: '2026-08-09' })],
    }),
  });
  let payload;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com') {
      payload = JSON.parse(options.body as string);
      return jsonResponse(201, { id: 'resend-delivery' });
    }
    return jsonResponse(200, { results: [] });
  };

  try {
    const summary = await runEmailNotificationSchedule(emailEnvironment(kv), now.getTime());

    assert.equal(summary.sent, 1);
    const unsubscribeUrl = 'https://api.papertok.app/notifications/unsubscribe?token=unsubscribe-token';
    assert.equal(payload!.headers['List-Unsubscribe'], `<${unsubscribeUrl}>`);
    assert.equal(payload!.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.equal(payload!.from, 'PaperTok <hello@papertok.app>');
    assert.equal(payload!.text.includes(unsubscribeUrl), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refuses to run the schedule without an atomic delivery ledger', async () => {
  const now = new Date('2026-08-10T08:00:00Z');
  const subscriptionKey = 'notification:subscription:unprotected-reader';
  const kv = createMemoryKv({
    [subscriptionKey]: digestSubscription({
      uid: 'unprotected-reader',
      previewItems: [digestPaper({ id: 'unprotected-paper', published: '2026-08-09' })],
    }),
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('No delivery may be attempted without the delivery ledger binding');
  };

  try {
    // Without the Durable Object the daily limit degrades to a per-isolate lock
    // that cannot stop two isolates from sending twice: fail loud, not silently.
    const summary = await runEmailNotificationSchedule({
      NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv),
        RESEND_API_KEY: 're_test',
      RESEND_FROM_EMAIL: 'PaperTok <hello@papertok.app>',
    }, now.getTime());

    assert.equal(summary.disabled, true);
    assert.equal(summary.sent, 0);
    assert.equal(summary.scanned, 0);
    assert.equal(summary.failureCodes.EMAIL_DELIVERY_LEDGER_MISSING, 1);
    const stored = await storedSubscriptionWithState(kv, subscriptionKey);
    assert.equal(stored!.lastSentAt, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// --- F2 residue: the deadline must cover the body, not just the headers ------
// Both helpers below used to arm an `AbortController` and clear its timer in a
// `finally`. `fetch` resolves when the *headers* arrive, so the timer was gone
// before a single byte of the body had been read, and every caller reads the
// body afterwards. An upstream that answers its headers and then dribbles hung
// exactly as one that never answered at all. `AbortSignal.timeout` has no timer
// to clear: it stays armed through the read. The harness is the same one the
// client-side F2 sweep built, so both halves of the tree describe a stalled
// upstream the same way.

test('fetchDigestSource cuts a dribbling body, not only the headers', async () => {
  const outcome = await withStubbedFetch(dribblingFetch(), () => settleWithin(2_000, async () => {
    const response = await fetchDigestSource('https://upstream.example/', {}, {
      source: 'openalex',
      timeoutMs: 25,
    });
    await response.text();
  }));

  assert.equal(outcome, 'TimeoutError');
});

test('fetchWithDeadline cuts a dribbling body, not only the headers', async () => {
  // This is the helper behind the Identity Toolkit lookup that guards every
  // protected email route, both provider sends and both `/health/email` probes.
  const outcome = await withStubbedFetch(dribblingFetch(), () => settleWithin(2_000, async () => {
    const response = await fetchWithDeadline('https://upstream.example/', {}, 25);
    await response.json();
  }));

  assert.equal(outcome, 'TimeoutError');
});

test('fetchWithDeadline enforces its deadline even when the caller brings a signal', async () => {
  // The mutant this kills: `init.signal ?? deadline`. A caller signal here is a
  // *cancellation*, not a budget, and says nothing about how long the upstream
  // may take -- letting it replace the deadline would hand the next caller that
  // passes one an unbounded wait, which is the whole failure this helper exists
  // to remove.
  const caller = new AbortController(); // never fires
  const outcome = await withStubbedFetch(dribblingFetch(), () => settleWithin(2_000, async () => {
    const response = await fetchWithDeadline('https://upstream.example/', { signal: caller.signal }, 25);
    await response.text();
  }));

  assert.equal(outcome, 'TimeoutError');
});

test('fetchWithDeadline still tells a caller cancellation from its own deadline', async () => {
  // The guard on over-correcting: adding the deadline to a caller signal must
  // not relabel a hang-up as a timeout. `AbortSignal.any` keeps whichever fired
  // first as the reason.
  const caller = new AbortController();
  caller.abort(new DOMException('the caller gave up', 'AbortError'));
  const outcome = await withStubbedFetch(dribblingFetch(), () => settleWithin(2_000, async () => {
    const response = await fetchWithDeadline('https://upstream.example/', { signal: caller.signal }, 25);
    await response.text();
  }));

  assert.equal(outcome, 'AbortError');
});

test('a source that runs out of deadline is still reported as a TIMEOUT', async () => {
  // The subtle half of the fix. `AbortSignal.timeout` raises `TimeoutError`,
  // not `AbortError`, and the controller whose `.aborted` flag used to answer
  // this question is gone -- so a fix that stopped here would quietly recode
  // every real deadline as `_UNAVAILABLE` and lose the signal the digest report
  // publishes.
  const timingOut = async () => {
    throw new DOMException('the deadline passed', 'TimeoutError');
  };
  await withStubbedFetch(timingOut, () => assert.rejects(
    fetchDigestSource('https://upstream.example/', {}, { source: 'openalex', timeoutMs: 25 }),
    error => (error as Error & { code?: string; status?: number }).code === 'EMAIL_SOURCE_OPENALEX_TIMEOUT',
  ));
});

// POST /notifications/test for signed-in accounts, with Identity Toolkit,
// Resend and the paper sources as doubles. One author follow is an OpenAlex
// search and one arXiv topic is an arXiv query, so a test that reads its
// sources makes at least one call to each.
function testEmailHarness(t: TestContext) {
  const env: WorkerEnv = {
    ...identityEnvironment(createMemoryKv()),
    REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding,
  };
  const calls = { sources: 0, openAlex: 0, resend: 0 };
  let uid = 'tester';
  // The start of an odd three-second period, which is a seat a test email's
  // arXiv query may take: it takes it at once, and another query in the same
  // instant finds its next seat (6 s on) more than its wait away and falls
  // back to OpenAlex rather than sleeping for it in real time.
  let clock = Date.UTC(2026, 9, 26, 9, 0, 33);
  const globals = globalThis as TestGlobals;
  if (!globals.caches) {
    // The shared verifier remembers an identity in the Workers cache, which Node
    // lacks. One that never hits keeps every request asking the Identity Toolkit
    // double, so `setAccount` takes effect at once.
    globals.caches = { default: { match: async () => undefined, put: async () => undefined } };
    t.after(() => { delete globals.caches; });
  }
  let openAlexFailures = 0;
  let arxivDown = false;
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      return Response.json({ users: [{ localId: uid, email: `${uid}@example.com`, emailVerified: true }] });
    }
    if (url.hostname === 'api.resend.com') {
      calls.resend += 1;
      return Response.json({ id: `resend-${calls.resend}` });
    }
    calls.sources += 1;
    if (arxivDown && url.hostname === 'export.arxiv.org') return new Response('', { status: 503 });
    if (url.hostname === 'api.openalex.org') {
      calls.openAlex += 1;
      if (openAlexFailures > 0) {
        openAlexFailures -= 1;
        return new Response('', { status: 503 });
      }
    }
    return url.hostname === 'export.arxiv.org'
      ? new Response('<feed xmlns="http://www.w3.org/2005/Atom"></feed>')
      : Response.json({ results: [], meta: { count: 0 } });
  });
  const call = (method: string, pathname: string, body?: unknown) => handleEmailNotificationRequest(
    new Request(`https://api.papertok.app${pathname}`, {
      method,
      headers: { authorization: `Bearer ${fakeIdToken()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
    pathname,
  );
  const arxivTopic = { type: 'topic', canonicalId: 'quant-ph', displayName: 'Quantum Physics', externalIds: {}, metadata: { categoryIds: ['quant-ph'] } };
  return {
    env,
    calls,
    arxivTopic,
    setAccount: (value: string) => { uid = value; },
    advanceMinutes: (minutes: number) => { clock += minutes * 60_000; },
    failOpenAlexTimes: (times: number) => { openAlexFailures = times; },
    takeArxivDown: () => { arxivDown = true; },
    now: () => new Date(clock).toISOString(),
    subscribe: (follows: unknown[] = [digestFollow(), arxivTopic]) => call('PUT', '/notifications/preferences', { enabled: true, maxPapers: 5, follows, previewItems: [] }),
    unsubscribe: () => call('PUT', '/notifications/preferences', { enabled: false }),
    sendTest: async () => {
      const result = await call('POST', '/notifications/test');
      assert.ok('ok' in result);
      return result;
    },
  };
}

const refusedWith = (code: string, status: number) => (error: unknown) => {
  const { code: actual, status: actualStatus } = error as { code?: string; status?: number };
  assert.deepEqual({ code: actual, status: actualStatus }, { code, status });
  return true;
};

for (const source of ['kv', 'object']) {
  for (const pauseAtRead of [true, false]) {
    test(`reactivation withdrawal invalidates a pending grant and a visit from an earlier grant (${source}, ${pauseAtRead ? 'before read' : 'before write'})`, async t => {
      const identity = { uid: 'reader', email: 'reader@example.com', displayName: '' };
      const stores = inMemorySubscriptionStores();
      const env = { ...identityEnvironment(createMemoryKv()), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: source };
      t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: identity.uid, email: identity.email, emailVerified: true }] }));
      const settings = () => reactivationRequest('GET', '/notifications/reactivation', env);
      const withdraw = () => reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: false });
      const grant = (revision: number, target: WorkerEnv = env) => reactivationRequest('PUT', '/notifications/reactivation', target, { enabled: true, revision });
      const visit = (revision: number, target: WorkerEnv = env) => reactivationRequest('POST', '/notifications/visit', target, { revision });
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);

      assert.deepEqual(await settings(), { enabled: false, revision: 0 });
      const delayedGrant = interceptedStores(stores, payload => payload.action === (pauseAtRead ? 'read' : 'reactivation-on'), async () => {
        assert.deepEqual(await withdraw(), { enabled: false, revision: 1 });
      });
      await assert.rejects(() => grant(0, { ...env, EMAIL_SUBSCRIPTIONS: delayedGrant }), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
      await assert.rejects(() => visit(0), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
      assert.equal(stores.visitState(identity.uid).lastVisit, undefined);
      assert.deepEqual(await settings(), { enabled: false, revision: 1 });
      assert.deepEqual(await grant(1), { enabled: true, revision: 2 });

      const delayedVisit = interceptedStores(stores, payload => payload.action === (pauseAtRead ? 'read' : 'visit'), async () => {
        assert.deepEqual(await withdraw(), { enabled: false, revision: 3 });
        assert.deepEqual(await grant(3), { enabled: true, revision: 4 });
      });
      await assert.rejects(() => visit(2, { ...env, EMAIL_SUBSCRIPTIONS: delayedVisit }), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
      assert.equal(stores.visitState(identity.uid).lastVisit, undefined);
      await visit(4);
      assert.notEqual(stores.visitState(identity.uid).lastVisit, undefined);

      assert.deepEqual(await withdraw(), { enabled: false, revision: 5 });
      const replacedSubscription = interceptedStores(stores, payload => payload.action === 'read', async () => {
        await saveSubscription(preferencesPut({ enabled: false }), env, identity);
        await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
      });
      await assert.rejects(() => grant(5, { ...env, EMAIL_SUBSCRIPTIONS: replacedSubscription }), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
    });
  }

  test(`reactivation is opt-in, account scoped, hourly and expires after 30 days (${source})`, async t => {
    const uid = 'reader';
    const stores = inMemorySubscriptionStores();
    const env = { ...identityEnvironment(createMemoryKv()), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: source };
    let account = { localId: uid, email: 'reader@example.com', emailVerified: false };
    let clock = Date.UTC(2026, 10, 20, 10, 5);
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [account] }));
    const consent = (enabled: boolean, revision?: number) => reactivationRequest('PUT', '/notifications/reactivation', env, { enabled, revision });
    const visit = (revision = 1) => reactivationRequest('POST', '/notifications/visit', env, { revision });
    const state = () => stores.visitState(uid);

    await assert.rejects(() => consent(true, 0), refusedWith('EMAIL_ADDRESS_NOT_VERIFIED', 403));
    account.emailVerified = true;
    await assert.rejects(() => consent(true, 0), refusedWith('EMAIL_REACTIVATION_REQUIRES_DIGEST', 409));
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, { uid, email: account.email, displayName: '' });
    assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', env), { enabled: false, revision: 0 });
    await assert.rejects(() => visit(0), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
    assert.equal(state().lastVisit, undefined);
    assert.deepEqual(await consent(true, 0), { enabled: true, revision: 1 });
    assert.equal(state().lastVisit, undefined);

    account = { ...account, localId: 'different-reader' };
    await assert.rejects(() => reactivationRequest('POST', '/notifications/visit', env, { revision: 1, uid }), refusedWith('EMAIL_INVALID_REQUEST', 400));
    await assert.rejects(() => visit(), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
    assert.equal(state().lastVisit, undefined);
    account = { ...account, localId: uid };

    assert.deepEqual(await visit(), { ok: true });
    assert.deepEqual(state(), {
      lastVisit: Date.UTC(2026, 10, 20, 10),
      alarm: Date.UTC(2026, 11, 20, 10),
      alarmWrites: 1,
    });
    clock = Date.UTC(2026, 10, 20, 10, 59);
    await Promise.all([visit(), visit()]);
    assert.equal(state().alarmWrites, 1);
    clock = Date.UTC(2026, 10, 20, 11, 3);
    await Promise.all([visit(), visit()]);
    assert.equal(state().lastVisit, Date.UTC(2026, 10, 20, 11));
    assert.equal(state().alarmWrites, 2);

    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true, follows: [digestFollow('A2')] }), env, {
      uid, email: account.email, displayName: '',
    });
    assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', env), { enabled: true, revision: 1 });
    assert.equal(state().lastVisit, Date.UTC(2026, 10, 20, 11));

    clock = Date.UTC(2026, 11, 20, 10, 59);
    await stores.runAlarm(uid);
    assert.equal(state().lastVisit, Date.UTC(2026, 10, 20, 11));
    clock = Date.UTC(2026, 11, 20, 11);
    await stores.runAlarm(uid);
    assert.equal(state().lastVisit, undefined);
    assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', env), { enabled: true, revision: 1 });

    await visit();
    assert.notEqual(state().lastVisit, undefined);
    account.emailVerified = false;
    assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', env), { enabled: true, revision: 1 });
    await consent(false);
    assert.equal(state().lastVisit, undefined);
    assert.equal(state().alarm, null);
    account.emailVerified = true;
    await assert.rejects(() => visit(), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
    assert.equal(state().lastVisit, undefined);

    assert.deepEqual(await consent(true, 2), { enabled: true, revision: 3 });
    await visit(3);
    if (source === 'kv') {
      assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', {
        ...env, EMAIL_SUBSCRIPTION_SOURCE: 'object',
      }), { enabled: true, revision: 3 });
      assert.equal(state().lastVisit, Date.UTC(2026, 11, 20, 11));
    }
    const nextEmail = 'new-reader@example.com';
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, { uid, email: nextEmail, displayName: '' });
    account.email = nextEmail;
    assert.deepEqual(await reactivationRequest('GET', '/notifications/reactivation', env), { enabled: false, revision: 4 });
    assert.equal(state().lastVisit, undefined);
  });

  test(`a visit older than 30 days is absent and deleted on the next access, even after its alarm failed (${source})`, async t => {
    const uid = 'reader';
    const identity = { uid, email: 'reader@example.com', displayName: '' };
    const stores = inMemorySubscriptionStores();
    const env = { ...identityEnvironment(createMemoryKv()), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: source };
    let clock = Date.UTC(2026, 10, 20, 10, 5);
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: uid, email: identity.email, emailVerified: true }] }));
    const settings = () => reactivationRequest('GET', '/notifications/reactivation', env);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
    await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: true, revision: 0 });
    await reactivationRequest('POST', '/notifications/visit', env, { revision: 1 });
    assert.equal(stores.visitState(uid).lastVisit, Date.UTC(2026, 10, 20, 10));

    // Every retry of the alarm failed, so nothing is scheduled to remove the visit.
    stores.dropAlarm(uid);
    clock = Date.UTC(2026, 10, 25, 10);
    assert.deepEqual(await settings(), { enabled: true, revision: 1 });
    assert.deepEqual(stores.visitState(uid), { lastVisit: Date.UTC(2026, 10, 20, 10), alarm: Date.UTC(2026, 11, 20, 10), alarmWrites: 2 });

    stores.dropAlarm(uid);
    clock = Date.UTC(2026, 11, 21, 10);
    assert.deepEqual(await settings(), { enabled: true, revision: 1 });
    assert.deepEqual(stores.visitState(uid), { lastVisit: undefined, alarm: null, alarmWrites: 2 });
  });

  test(`a firing alarm before the visit expires schedules it again (${source})`, async t => {
    const uid = 'reader';
    const identity = { uid, email: 'reader@example.com', displayName: '' };
    const stores = inMemorySubscriptionStores();
    const env = { ...identityEnvironment(createMemoryKv()), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: source };
    let clock = Date.UTC(2026, 10, 20, 10, 5);
    t.mock.method(Date, 'now', () => clock);
    t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: uid, email: identity.email, emailVerified: true }] }));
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
    await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: true, revision: 0 });
    await reactivationRequest('POST', '/notifications/visit', env, { revision: 1 });

    clock = Date.UTC(2026, 11, 20, 9, 59);
    await stores.runAlarm(uid);
    assert.deepEqual(stores.visitState(uid), { lastVisit: Date.UTC(2026, 10, 20, 10), alarm: Date.UTC(2026, 11, 20, 10), alarmWrites: 2 });
    clock = Date.UTC(2026, 11, 20, 10);
    await stores.runAlarm(uid);
    assert.deepEqual(stores.visitState(uid), { lastVisit: undefined, alarm: null, alarmWrites: 2 });
  });

  for (const cancellation of ['settings', 'one-click', 'account deletion']) {
    test(`${cancellation} clears the visit and wins against an in-flight visit (${source})`, async t => {
      const uid = 'reader';
      const identity = { uid, email: 'reader@example.com', displayName: '' };
      const stores = inMemorySubscriptionStores();
      const env = { ...identityEnvironment(createMemoryKv()), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: source };
      t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: uid, email: identity.email, emailVerified: true }] }));
      const settings = () => reactivationRequest('GET', '/notifications/reactivation', env);
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
      await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: true, revision: 0 });
      await reactivationRequest('POST', '/notifications/visit', env, { revision: 1 });
      assert.notEqual(stores.visitState(uid).lastVisit, undefined);
      const token = (await loadSubscriptionWithState(env, `notification:subscription:${uid}`))?.unsubscribeToken;

      const intercepted = interceptedStores(stores, payload => payload.action === 'visit', async () => {
        if (cancellation === 'settings') await saveSubscription(preferencesPut({ enabled: false }), env, identity);
        else if (cancellation === 'account deletion') await purgeEmailSubscription(env, uid);
        else {
          const response = await handleEmailUnsubscribe(new Request(
            `https://api.papertok.app/notifications/unsubscribe?token=${token}`,
            { method: 'POST', ...ONE_CLICK_POST },
          ), env);
          assert.equal(response.status, 200);
        }
      });
      await assert.rejects(() => reactivationRequest('POST', '/notifications/visit', { ...env, EMAIL_SUBSCRIPTIONS: intercepted }, { revision: 1 }), refusedWith('EMAIL_REACTIVATION_CHANGED', 409));
      assert.equal(stores.visitState(uid).lastVisit, undefined);
      assert.equal(stores.visitState(uid).alarm, null);
      const cleared = await settings();
      assert.ok('enabled' in cleared && cleared.enabled === false);
      assert.ok(typeof cleared.revision === 'number' && cleared.revision > 1);
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
      assert.deepEqual(await settings(), cleared);
    });
  }
}

test('reactivation status reports stale KV as unavailable and recovers on retry', async t => {
  const identity = { uid: 'reader', email: 'reader@example.com', displayName: '' };
  const kv = createMemoryKv();
  const stores = inMemorySubscriptionStores();
  const env = { ...identityEnvironment(kv), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: identity.uid, email: identity.email, emailVerified: true }] }));
  const settings = (target: WorkerEnv = env) => reactivationRequest('GET', '/notifications/reactivation', target);
  const key = 'notification:subscription:reader';
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, identity);
  await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: true, revision: 0 });
  await reactivationRequest('POST', '/notifications/visit', env, { revision: 1 });
  const visitBefore = stores.visitState(identity.uid).lastVisit;
  assert.notEqual(visitBefore, undefined);
  const stale = kv.values.get(key);
  assert.ok(stale);
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, identity);
  const current = kv.values.get(key);
  assert.ok(current);
  kv.values.set(key, stale);
  await assert.rejects(settings, refusedWith('EMAIL_UNAVAILABLE', 503));
  const migrating = { ...env, EMAIL_SUBSCRIPTION_SOURCE: 'object' };
  await assert.rejects(() => settings(migrating), refusedWith('EMAIL_UNAVAILABLE', 503));
  assert.equal(stores.visitState(identity.uid).lastVisit, visitBefore);
  kv.values.set(key, current);
  assert.deepEqual(await settings(), { enabled: true, revision: 1 });
  kv.values.set(key, stale);
  assert.deepEqual(await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: false }), { enabled: false, revision: 2 });
  assert.equal(stores.visitState(identity.uid).lastVisit, undefined);
  assert.deepEqual(await reactivationRequest('PUT', '/notifications/reactivation', { ...env, NOTIFICATION_STORE: undefined }, { enabled: false }), { enabled: false, revision: 3 });
  kv.values.set(key, current);
  assert.deepEqual(await settings(migrating), { enabled: false, revision: 3 });
});

for (const source of ['kv', 'object']) {
  test(`a KV miss for a subscribed reader is an unavailable read, not an unsubscribe, and withdrawal still works (${source})`, async t => {
    const identity = { uid: 'reader', email: 'reader@example.com', displayName: '' };
    const kv = createMemoryKv();
    const stores = inMemorySubscriptionStores();
    // The reader subscribed and opted in while KV held the record (phase 1).
    const phase1 = { ...identityEnvironment(kv), EMAIL_SUBSCRIPTIONS: stores, EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
    const env = { ...phase1, EMAIL_SUBSCRIPTION_SOURCE: source };
    t.mock.method(globalThis, 'fetch', async () => Response.json({ users: [{ localId: identity.uid, email: identity.email, emailVerified: true }] }));
    const preferences = () => withIdentityCache(() => handleEmailNotificationRequest(preferencesRequest(), env, '/notifications/preferences'));
    const key = 'notification:subscription:reader';
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, identity);
    await reactivationRequest('PUT', '/notifications/reactivation', phase1, { enabled: true, revision: 0 });
    await reactivationRequest('POST', '/notifications/visit', phase1, { revision: 1 });
    const record = kv.values.get(key);
    assert.ok(record);

    // KV briefly returns null for the record the object says may still exist.
    kv.values.delete(key);
    await assert.rejects(preferences, refusedWith('EMAIL_UNAVAILABLE', 503));
    await assert.rejects(() => reactivationRequest('GET', '/notifications/reactivation', env), refusedWith('EMAIL_UNAVAILABLE', 503));
    kv.values.set(key, record);
    const read = await preferences();
    assert.ok('preferences' in read && read.preferences.enabled === true);

    kv.values.delete(key);
    assert.deepEqual(await reactivationRequest('PUT', '/notifications/reactivation', env, { enabled: false }), { enabled: false, revision: 2 });
    assert.equal(stores.visitState(identity.uid).lastVisit, undefined);
  });
}

function reactivationRequest(method: string, pathname: string, env: WorkerEnv, body?: unknown) {
  return handleEmailReactivationRequest(new Request(`https://api.papertok.app${pathname}`, {
    method,
    headers: { authorization: `Bearer ${fakeIdToken()}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, pathname);
}

test('unsubscribing and subscribing again does not give an account another test email in the same minute', async t => {
  // Unsubscribing deleted the delivery state that held `lastTestAt`, and the
  // new subscription's reservation was a new unit of the shared daily send
  // limit, so a loop could spend the digest's day (DeepSec 628b6b0740).
  const h = testEmailHarness(t);
  await h.subscribe();
  assert.equal((await h.sendTest()).ok, true);
  const sourcesAfterFirst = h.calls.sources;
  await h.unsubscribe();
  await h.subscribe();
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_RATE_LIMIT', 429));
  assert.equal(h.calls.resend, 1);
  assert.equal(h.calls.sources, sourcesAfterFirst);
});

test('concurrent test requests from one account read the sources once and send one email', async t => {
  const single = testEmailHarness(t);
  await single.subscribe();
  await single.sendTest();
  const oneFanOut = single.calls.sources;
  assert.ok(oneFanOut >= 2);
  t.mock.restoreAll();

  const h = testEmailHarness(t);
  await h.subscribe();
  const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => h.sendTest()));
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') refusedWith('EMAIL_TEST_RATE_LIMIT', 429)(outcome.reason);
  }
  assert.equal(h.calls.sources, oneFanOut);
  assert.equal(h.calls.resend, 1);
});

test('an account gets three test emails a UTC day, and a refused test reads no source', async t => {
  const h = testEmailHarness(t);
  await h.subscribe();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal((await h.sendTest()).ok, true);
    h.advanceMinutes(2);
  }
  const sourcesBefore = h.calls.sources;
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_DAILY_LIMIT', 429));
  assert.equal(h.calls.sources, sourcesBefore);
  assert.equal(h.calls.resend, 3);
});

test('all accounts together get twenty test emails a UTC day', async t => {
  const h = testEmailHarness(t);
  for (let account = 0; account < 20; account += 1) {
    h.setAccount(`reader-${account}`);
    await h.subscribe();
    assert.equal((await h.sendTest()).ok, true);
  }
  // In the same minute: the minute paces one account, so a burst across
  // accounts is refused by the day's limit and gets its code.
  h.setAccount('reader-20');
  await h.subscribe();
  const sourcesBefore = h.calls.sources;
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_DAILY_LIMIT', 429));
  assert.equal(h.calls.sources, sourcesBefore);
  assert.equal(h.calls.resend, 20);
});

test('a test email without its quota ledger fails closed before reading a source', async t => {
  const h = testEmailHarness(t);
  delete h.env.REQUEST_QUOTA_LEDGER;
  await h.subscribe();
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_UNAVAILABLE', 503));
  assert.equal(h.calls.sources, 0);
  assert.equal(h.calls.resend, 0);
});

// The OpenAlex calls a test email makes are counted in the day's OpenAlex ledger
// at the exploration tier, which closes at 60 % of the day's ceiling. With the
// ceiling at 100 units that is 60 units; a search is ten and a list one.
const searchedAuthor = digestFollow('0000-0002-1825-0097', 'Grace Hopper');

async function openAlexDay(h: ReturnType<typeof testEmailHarness>) {
  const { report } = await readOpenAlexBudget(h.env, h.now());
  assert.ok(report);
  return report;
}

test('a test email reserves each OpenAlex request in the day\'s ledger at the exploration tier', async t => {
  const h = testEmailHarness(t);
  await h.subscribe([digestFollow('A1'), searchedAuthor, h.arxivTopic]);
  await h.sendTest();
  assert.equal(h.calls.openAlex, 2);
  const day = await openAlexDay(h);
  assert.deepEqual(
    { used: day.used, exploration: day.tiers.exploration.used, feed: day.tiers.feed.used, search: day.kinds.search.used, list: day.kinds.list.used },
    { used: 11, exploration: 11, feed: 0, search: 10, list: 1 },
  );
});

test('a test email reserves a retried OpenAlex request again', async t => {
  const h = testEmailHarness(t);
  await h.subscribe([searchedAuthor]);
  h.failOpenAlexTimes(1);
  await h.sendTest();
  assert.equal(h.calls.openAlex, 2);
  assert.equal((await openAlexDay(h)).used, 20);
});

test('a test email the exploration tier refuses sends nothing and does not call OpenAlex', async t => {
  const h = testEmailHarness(t);
  h.env.OPENALEX_GLOBAL_DAILY_LIMIT = '100';
  await reserveOpenAlexBudget(h.env, '', { units: 55, tier: 'exploration', kind: 'list' }, h.now());
  await h.subscribe([searchedAuthor, h.arxivTopic]);
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_OPENALEX_BUDGET', 429));
  assert.equal(h.calls.openAlex, 0);
  assert.equal(h.calls.resend, 0);
  assert.equal((await openAlexDay(h)).used, 55);
});

test('a test email the exploration tier refuses fails whole when OpenAlex stands in for arXiv', async t => {
  const h = testEmailHarness(t);
  h.env.OPENALEX_GLOBAL_DAILY_LIMIT = '100';
  await reserveOpenAlexBudget(h.env, '', { units: 55, tier: 'exploration', kind: 'list' }, h.now());
  h.takeArxivDown();
  await h.subscribe([h.arxivTopic]);
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_OPENALEX_BUDGET', 429));
  assert.equal(h.calls.openAlex, 0);
  assert.equal(h.calls.resend, 0);
});

test('a test email stops asking the ledger and OpenAlex once the tier has refused it', async t => {
  // Five searches of ten units cannot fit under the tier's 60 with 55 spent, but
  // four one-unit lists after them would. The test fails whole on the first
  // refusal, so those lists must neither be billed nor sent: the day keeps its
  // 55 units for the readers who still need them, and only the searches that
  // had already asked can be counted as refused.
  const h = testEmailHarness(t);
  h.env.OPENALEX_GLOBAL_DAILY_LIMIT = '100';
  await reserveOpenAlexBudget(h.env, '', { units: 55, tier: 'exploration', kind: 'list' }, h.now());
  const namedAuthors = ['Grace Hopper', 'Alan Turing', 'Ada Lovelace', 'Kurt Godel', 'John Neumann']
    .map((name, index) => digestFollow(`0000-0002-1825-009${index}`, name));
  await h.subscribe([...namedAuthors, ...['A11', 'A12', 'A13', 'A14'].map(id => digestFollow(id))]);
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_OPENALEX_BUDGET', 429));
  assert.equal(h.calls.openAlex, 0);
  assert.equal(h.calls.resend, 0);
  const day = await openAlexDay(h);
  assert.equal(day.tiers.exploration.used, 55);
  assert.equal(day.used, 55);
  assert.ok(day.tiers.exploration.refused < 5 * 10, 'the last search asked the ledger after the first refusal');
});

test('test emails stop at the exploration tier and leave the feed its share of the day', async t => {
  const h = testEmailHarness(t);
  h.env.OPENALEX_GLOBAL_DAILY_LIMIT = '100';
  // Five searches of ten fit in the 55 of the day outside the harvest's part,
  // which closes before the tier's 60 while the harvest has spent nothing.
  for (let account = 0; account < 5; account += 1) {
    h.setAccount(`reader-${account}`);
    await h.subscribe([searchedAuthor]);
    await h.sendTest();
  }
  h.setAccount('reader-5');
  await h.subscribe([searchedAuthor]);
  await assert.rejects(h.sendTest(), refusedWith('EMAIL_TEST_OPENALEX_BUDGET', 429));
  assert.equal(h.calls.openAlex, 5);
  const harvest = await reserveOpenAlexBudget(h.env, '', { units: 30, tier: 'feed', kind: 'list' }, h.now());
  assert.equal(harvest.error, undefined);
  const day = await openAlexDay(h);
  assert.deepEqual(
    { used: day.used, exploration: day.tiers.exploration.used, feed: day.tiers.feed.used },
    { used: 80, exploration: 50, feed: 30 },
  );
});

const ledgerOutages = {
  'answers with an error': async () => new Response('', { status: 500 }),
  'cannot be reached': async (): Promise<Response> => { throw new Error('ledger unreachable'); },
};
for (const [outage, answer] of Object.entries(ledgerOutages)) {
  test(`a test email fails closed when the OpenAlex ledger ${outage}`, async t => {
    const h = testEmailHarness(t);
    const ledger = h.env.REQUEST_QUOTA_LEDGER!;
    h.env.REQUEST_QUOTA_LEDGER = {
      idFromName: (name: string) => ledger.idFromName(name),
      get: (id: unknown) => (String(id).startsWith('openalex:') ? { fetch: answer } : ledger.get(id as DurableObjectId)),
    } as unknown as WorkerEnv['REQUEST_QUOTA_LEDGER'];
    await h.subscribe([searchedAuthor, h.arxivTopic]);
    await assert.rejects(h.sendTest(), refusedWith('EMAIL_UNAVAILABLE', 503));
    assert.equal(h.calls.openAlex, 0);
    assert.equal(h.calls.resend, 0);
  });
}

test('notification authentication screens junk locally and reuses a verified identity for repeated requests', async () => {
  let lookups = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    lookups += 1;
    return new Response(JSON.stringify({ users: [{ localId: 'reader', email: 'reader@example.com', emailVerified: true, displayName: 'Reader' }] }));
  };
  try {
    await withIdentityCache(async () => {
      const env = identityEnvironment(createMemoryKv());
      await assert.rejects(() => handleEmailNotificationRequest(new Request('https://worker.example/notifications/preferences', {
        headers: { authorization: 'Bearer junk' },
      }), env, '/notifications/preferences'), error => (error as { code: string; status: number }).code === 'EMAIL_AUTH_REQUIRED' && (error as { status: number }).status === 401);
      assert.equal(lookups, 0);
      const request = preferencesRequest();
      const first = await handleEmailNotificationRequest(request, env, '/notifications/preferences');
      const second = await handleEmailNotificationRequest(request, env, '/notifications/preferences');
      assert.equal(first.preferences.email, 'reader@example.com');
      assert.equal(second.preferences.email, 'reader@example.com');
      assert.equal(lookups, 1);
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('a notification write asks Identity Toolkit again, so a deleted account cannot bring its subscription back', async () => {
  // Account deletion purges the subscription and then deletes the Auth account
  // (privacy.html: it deletes the email subscription). A settings read just
  // before it left the identity in the 60 s cache; a write must not be served
  // from there, as institution-link does not either.
  let deleted = false;
  const authorization = `Bearer ${fakeIdToken()}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => (deleted
    ? new Response(JSON.stringify({ error: { message: 'USER_NOT_FOUND' } }), { status: 400 })
    : new Response(JSON.stringify({ users: [{ localId: 'gone', email: 'gone@example.com', emailVerified: true, displayName: 'Gone' }] })));
  const kv = createMemoryKv({ 'notification:subscription:gone': digestSubscription({ uid: 'gone' }) });
  const env = identityEnvironment(kv);
  const refusedAs401 = (error: unknown) => (
    (error as { code?: string }).code === 'EMAIL_AUTH_REQUIRED' && (error as { status?: number }).status === 401
  );

  try {
    await withIdentityCache(async () => {
      const read = await handleEmailNotificationRequest(new Request('https://worker.example/notifications/preferences', {
        headers: { authorization },
      }), env, '/notifications/preferences');
      assert.equal(read.preferences.email, 'gone@example.com');
      await purgeEmailSubscription(env, 'gone');
      deleted = true;

      await assert.rejects(() => handleEmailNotificationRequest(new Request('https://worker.example/notifications/preferences', {
        method: 'PUT',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] }),
      }), env, '/notifications/preferences'), refusedAs401);
      await assert.rejects(() => handleEmailNotificationRequest(new Request('https://worker.example/notifications/test', {
        method: 'POST',
        headers: { authorization },
      }), env, '/notifications/test'), refusedAs401);
      assert.equal(await kv.get('notification:subscription:gone', 'json'), null);
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('phase 1: purging a deleted account removes a KV record its closed object hides, with its token and delivery state', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv), EMAIL_SUBSCRIPTION_SOURCE: 'kv' };
  await callSubscriptionObject(kv, 'hidden', { action: 'mark', migratable: false });
  // Saved by a Worker from before the object: revision 0, below the cancellation.
  kv.values.set('notification:subscription:hidden', JSON.stringify(digestSubscription({ uid: 'hidden', unsubscribeToken: 'tok-hidden', stateId: 's1' })));
  kv.values.set('notification:unsubscribe:tok-hidden', 'hidden');
  kv.values.set('notification:delivery-state:hidden:s1', JSON.stringify({ lastSentAt: '2026-11-02T07:00:00Z' }));

  await purgeEmailSubscription(env, 'hidden');

  assert.deepEqual([...kv.values.keys()], []);
});

test('phase 2: a KV read that fails while purging a deleted account still clears the subscription from its object', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv), EMAIL_SUBSCRIPTION_SOURCE: 'object' };
  await callSubscriptionObject(kv, 'moved', { action: 'write', expectedVersion: 0, subscription: digestSubscription({ uid: 'moved', unsubscribeToken: 'tok-moved' }) });
  kv.values.set('notification:subscription:moved', JSON.stringify({ uid: 'moved' }));
  kv.get = async () => { throw new Error('KV GET failed: 503'); };

  await assert.rejects(() => purgeEmailSubscription(env, 'moved'), /KV GET failed/);

  assert.equal((await callSubscriptionObject(kv, 'moved', { action: 'read' })).subscription, null);
});

test('phase 2: a purge retried after that KV read failed still removes the deleted account\'s link and delivery state', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
  const { stateId } = (await storedRecordOf(kv, SYNC_READER_KEY))!;
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ lastSentAt: '2026-11-02T07:00:00Z' }));
  const get = kv.get.bind(kv);
  kv.get = async () => { throw new Error('KV GET failed: 503'); };
  const keys = new Set<string>();

  await assert.rejects(() => purgeEmailSubscription(phase2, SYNC_READER.uid, keys), /KV GET failed/);
  kv.get = get;
  await purgeEmailSubscription(phase2, SYNC_READER.uid, keys);

  assert.deepEqual([...kv.values.keys()], []);
});

// The reader's objects, losing the answer of the first call `picked` chooses, after it lands.
function losingAnswer(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>, picked: (payload: { action?: string; migratable?: boolean; subscription?: unknown }) => boolean) {
  let lost = false;
  return {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        const response = await stores.get(id).fetch(url, init);
        if (!lost && picked(JSON.parse(String(init.body)))) {
          lost = true;
          throw new Error('Durable Object answer lost');
        }
        return response;
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
}

// The reader's objects, losing the answer of the first close after it lands.
function losingCloseAnswer(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>) {
  return losingAnswer(stores, payload => payload.action === 'mark' && payload.migratable === false);
}

test('phase 2: a purge retried after its close landed and the answer was lost still removes the link the object named', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const { show } = await unmovedInPhase2(kv, phase1, 'miss');
  const keys = new Set<string>();

  await assert.rejects(() => purgeEmailSubscription({ ...phase2, EMAIL_SUBSCRIPTIONS: losingCloseAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }, SYNC_READER.uid, keys), /answer lost/);
  await purgeEmailSubscription(phase2, SYNC_READER.uid, keys);
  show();

  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.deepEqual([...kv.values.keys()], [], 'the link index was left');
});

test('phase 1: a purge of a reader phase 2 moved, retried after its close landed and the answer was lost, still removes their link and delivery state', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const { stateId } = (await loadSubscriptionWithState(phase2, SYNC_READER_KEY))!;
  kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ lastSentAt: '2026-11-02T07:00:00Z' }));
  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid }, 'phase 2 did not move the reader');
  const keys = new Set<string>();

  await assert.rejects(() => purgeEmailSubscription({ ...phase1, EMAIL_SUBSCRIPTIONS: losingCloseAnswer(phase1.EMAIL_SUBSCRIPTIONS!) }, SYNC_READER.uid, keys), /answer lost/);
  await purgeEmailSubscription(phase1, SYNC_READER.uid, keys);

  assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
  assert.deepEqual([...kv.values.keys()], [], 'a link or delivery state was left');
});

test('phase 2: an unsubscribe link posted again after its first POST failed past the cancellation removes the link it left', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
  const token = (await storedRecordOf(kv, SYNC_READER_KEY))!.unsubscribeToken!;
  const indexKey = `notification:unsubscribe:${token}`;
  const remove = kv.delete.bind(kv);
  kv.delete = async (key: string) => {
    if (key === indexKey) throw new Error('KV DELETE failed: 503');
    return remove(key);
  };
  const link = `https://example.com/notifications/unsubscribe?token=${token}`;
  await assert.rejects(() => handleEmailUnsubscribe(new Request(link, { method: 'POST' }), phase2), /KV DELETE failed/);
  kv.delete = remove;

  await unsubscribeWithLink(phase2, token);

  assert.equal(await loadSubscriptionWithState(phase2, SYNC_READER_KEY), null);
  assert.equal(kv.values.has(indexKey), false);
});

// A subscriber whose delivery state holds an edition a sending limit held,
// with a selection key made of their email address.
async function subscriberWithHeldEdition(kv: ReturnType<typeof createMemoryKv>, env: WorkerEnv) {
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
  const { unsubscribeToken: token, stateId } = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!;
  const stateKey = `${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`;
  kv.values.set(stateKey, JSON.stringify({ heldDigest: { papers: [], selectedAt: '2026-08-10T06:00:00.000Z', selectionKey: JSON.stringify([SYNC_READER.email, 5, []]) } }));
  return { token: token!, stateKey, indexKey: `notification:unsubscribe:${token}` };
}

// The KV keys whose value holds the reader's email address.
function keysWithAddress(kv: ReturnType<typeof createMemoryKv>) {
  return [...kv.values].filter(([, value]) => value.includes(SYNC_READER.email)).map(([key]) => key);
}

// The cancellations whose KV keys the reader's object still lists for cleanup.
async function journalOf(kv: object) {
  return (await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) as { cleanup?: Array<{ at: number; token?: string }> }).cleanup ?? [];
}

function losingDeleteAnswer(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>) {
  return losingAnswer(stores, payload => payload.action === 'write' && payload.subscription === null);
}

const switchDigestOff = (env: WorkerEnv) => saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, enabled: false }), env, SYNC_READER);
const postLink = (env: WorkerEnv, token: string) => handleEmailUnsubscribe(new Request(`https://example.com/notifications/unsubscribe?token=${token}`, { method: 'POST' }), env);

for (const next of ['a new POST of its link', 'an account deletion purge that knows none of its keys'] as const) {
  test(`phase 2: after a cancellation whose answer was lost once the object had deleted the record, ${next} removes its delivery state and link`, async () => {
    const kv = createMemoryKv();
    const { phase2 } = twoPhases(kv);
    const { token, stateKey, indexKey } = await subscriberWithHeldEdition(kv, phase2);
    const losing = { ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) };
    await assert.rejects(next === 'a new POST of its link' ? postLink(losing, token) : switchDigestOff(losing), /answer lost/);
    assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null, 'the object kept the record');
    assert.deepEqual(keysWithAddress(kv), [stateKey]);

    if (next === 'a new POST of its link') await unsubscribeWithLink(phase2, token);
    else await purgeEmailSubscription(phase2, SYNC_READER.uid, new Set());

    assert.deepEqual(keysWithAddress(kv), [], 'the delivery state that holds the address was left');
    assert.equal(kv.values.has(indexKey), false, 'the link index was left');
    assert.deepEqual(await journalOf(kv), []);
  });
}

// A Settings retry and a cron window run the journal in deleteScheduleIndex.
for (const touch of ['a POST of its link', 'an account deletion purge', 'a Settings switch-off retry', 'the cron window'] as const) {
  test(`phase 2: ${touch} whose KV delete of a key the journal lists fails keeps the entry, and the next request that meets the reader removes it`, async () => {
    const kv = createMemoryKv();
    const { phase2 } = twoPhases(kv);
    const { token, stateKey, indexKey } = await subscriberWithHeldEdition(kv, phase2);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
    const remove = kv.delete.bind(kv);
    kv.delete = async (key: string) => {
      if (key === stateKey) throw new Error('KV DELETE failed: 503');
      return remove(key);
    };
    const keys = new Set<string>();
    const window = (at: string) => runEmailNotificationSchedule(emailEnvironment(kv), Date.parse(at));
    if (touch === 'the cron window') {
      // The window counts the reader as failed and goes on.
      assert.equal((await window('2026-08-10T07:40:00.000Z')).failed, 1);
    } else {
      const request = {
        'a POST of its link': () => postLink(phase2, token),
        'an account deletion purge': () => purgeEmailSubscription(phase2, SYNC_READER.uid, keys),
        'a Settings switch-off retry': () => switchDigestOff(phase2),
      }[touch];
      await assert.rejects(request(), /KV DELETE failed/);
    }
    kv.delete = remove;
    assert.equal((await journalOf(kv)).length, 1, 'the entry went before its delivery state');
    assert.equal(kv.values.has(stateKey), true);

    // The account deletion's sweep after the Auth delete, the app's next
    // retry of the switch-off, or the cron window that meets the schedule
    // index the switch-off left.
    if (touch === 'an account deletion purge') await purgeEmailSubscription(phase2, SYNC_READER.uid, keys);
    else if (touch === 'a Settings switch-off retry') await switchDigestOff(phase2);
    else await window('2026-08-10T08:00:00.000Z');

    assert.deepEqual([stateKey, indexKey, SYNC_READER_KEY].filter(key => kv.values.has(key)), []);
    assert.deepEqual(await journalOf(kv), []);
  });
}

test('phase 2: an acknowledgement removes only the entries it names, so a subscription made and cancelled before it is cleaned up by the next request', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  const first = await subscriberWithHeldEdition(kv, phase2);
  await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  let second: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  // Right before the link acknowledges the first entry, the reader subscribes
  // again and that subscription's cancellation loses its answer too.
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && 'ack' in payload, async () => {
    second = await subscriberWithHeldEdition(kv, phase2);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  });

  await unsubscribeWithLink({ ...phase2, EMAIL_SUBSCRIPTIONS: stores }, first.token);

  assert.ok(stores.intercepted);
  assert.deepEqual([first.stateKey, first.indexKey].filter(key => kv.values.has(key)), []);
  assert.equal((await journalOf(kv)).length, 1, 'the acknowledgement removed an entry it did not name');
  assert.deepEqual(keysWithAddress(kv), [second!.stateKey]);

  // The reader's app retries the switch-off.
  await switchDigestOff(phase2);

  assert.deepEqual(keysWithAddress(kv), []);
  assert.equal(kv.values.has(second!.indexKey), false);
  assert.deepEqual(await journalOf(kv), []);
});

test('phase 2: cleaning up after a lost cancellation never touches the delivery state or links of a subscription saved meanwhile', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  const first = await subscriberWithHeldEdition(kv, phase2);
  await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  let second: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  let reads = 0;
  // The retried switch-off reads the object to close it, to delete the record
  // and, third, to remove the schedule index; another tab subscribes again
  // right before that third read.
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && ++reads === 3, async () => {
    second = await subscriberWithHeldEdition(kv, phase2);
  });

  await switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.deepEqual([first.stateKey, first.indexKey].filter(key => kv.values.has(key)), []);
  assert.equal(kv.values.has(second!.stateKey), true, 'the cleanup deleted the delivery state of the current subscription');
  assert.equal(kv.values.get(second!.indexKey), SYNC_READER.uid, 'the cleanup deleted the link of the current subscription');
  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid });
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, second!.token);
  assert.deepEqual(await journalOf(kv), []);
});

test('a cancellation that completes leaves nothing in KV and nothing for its object to clean up, in both phases', async () => {
  for (const source of ['kv', 'object'] as const) {
    for (const cancel of ['link', 'Settings', 'account deletion'] as const) {
      const kv = createMemoryKv();
      const env = { ...twoPhases(kv).phase1, EMAIL_SUBSCRIPTION_SOURCE: source };
      const { token } = await subscriberWithHeldEdition(kv, env);

      if (cancel === 'link') await unsubscribeWithLink(env, token);
      else if (cancel === 'Settings') await switchDigestOff(env);
      else await purgeEmailSubscription(env, SYNC_READER.uid);

      assert.deepEqual([...kv.values.keys()], [], `${source}, ${cancel}`);
      assert.deepEqual(await journalOf(kv), [], `${source}, ${cancel}`);
    }
  }
});

// In phase 2 the reader subscribed with link A. A's cancellation lost its
// answer once the object had deleted the record, so its journal entry stays
// with A's delivery state, link and the schedule index. The reader then
// subscribed again with link B, which the object holds. `phase1` is the same
// state after a rollback, where only the configuration changed.
async function readerWithLeftover(kv: ReturnType<typeof createMemoryKv>) {
  const { phase1, phase2 } = twoPhases(kv);
  const a = await subscriberWithHeldEdition(kv, phase2);
  await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  const b = await subscriberWithHeldEdition(kv, phase2);
  assert.deepEqual((await journalOf(kv)).map(entry => entry.token), [a.token]);
  assert.equal((await storedRecordOf(kv, SYNC_READER_KEY))?.unsubscribeToken, b.token);
  return { phase1, phase2, a, b, leftovers: [a.stateKey, a.indexKey, b.stateKey, b.indexKey] };
}

// The reader's objects, refusing every acknowledgement of the cleanup journal before it lands.
function refusingAcknowledgements(stores: NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>) {
  return {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        if ('ack' in JSON.parse(String(init.body))) throw new Error('Durable Object refused');
        return stores.get(id).fetch(url, init);
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
}

// A cron window in either phase, over the objects `env` reaches.
function windowIn(kv: ReturnType<typeof createMemoryKv>, env: WorkerEnv, at: string) {
  return runEmailNotificationSchedule({ ...emailEnvironment(kv), EMAIL_SUBSCRIPTIONS: env.EMAIL_SUBSCRIPTIONS, EMAIL_SUBSCRIPTION_SOURCE: env.EMAIL_SUBSCRIPTION_SOURCE }, Date.parse(at));
}

test('after a rollback, a phase 1 POST of the current link also removes what a phase 2 cancellation whose answer was lost left, and the schedule key goes only once the journal is empty', async () => {
  const kv = createMemoryKv();
  const { phase1, b, leftovers } = await readerWithLeftover(kv);
  const remove = kv.delete.bind(kv);
  const entriesWhenKeyWent: number[] = [];
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) entriesWhenKeyWent.push((await journalOf(kv)).length);
    return remove(key);
  };

  assert.equal((await postLink(phase1, b.token)).status, 200);

  assert.deepEqual(leftovers.filter(key => kv.values.has(key)), []);
  assert.deepEqual(keysWithAddress(kv), []);
  assert.deepEqual(await journalOf(kv), []);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.notDeepEqual(entriesWhenKeyWent, []);
  assert.deepEqual(entriesWhenKeyWent.filter(entries => entries > 0), [], 'the schedule key went while the journal listed entries');
});

for (const cancel of ['Settings switch-off', 'link POST'] as const) {
  for (const next of ['a new POST of its link', 'an account deletion purge that knows none of its keys'] as const) {
    test(`after a rollback, a phase 1 ${cancel} whose mark answer is lost once it deleted the record the object held journals that record, and ${next} removes what both cancellations left`, async () => {
      const kv = createMemoryKv();
      const { phase1, a, b, leftovers } = await readerWithLeftover(kv);
      const losing = { ...phase1, EMAIL_SUBSCRIPTIONS: losingCloseAnswer(phase1.EMAIL_SUBSCRIPTIONS!) };
      await assert.rejects(cancel === 'link POST' ? postLink(losing, b.token) : switchDigestOff(losing), /answer lost/);
      assert.equal(await storedRecordOf(kv, SYNC_READER_KEY), null);
      assert.deepEqual((await journalOf(kv)).map(entry => entry.token), [a.token, b.token]);

      if (next === 'a new POST of its link') assert.equal((await postLink(phase1, b.token)).status, 200);
      else await purgeEmailSubscription(phase1, SYNC_READER.uid, new Set());

      assert.deepEqual(leftovers.filter(key => kv.values.has(key)), []);
      assert.deepEqual(keysWithAddress(kv), []);
      assert.deepEqual(await journalOf(kv), []);
    });
  }
}

for (const source of ['kv', 'object'] as const) {
  for (const fails of ['KV delete', 'acknowledgement'] as const) {
    for (const touch of ['a POST of the current link', 'a Settings switch-off', 'an account deletion purge', 'a cron window'] as const) {
      test(`phase ${source === 'kv' ? '1 after a rollback' : '2'}: ${touch} whose ${fails} for the cleanup journal fails keeps every entry and the schedule key, and the next window removes the entries`, async () => {
        const kv = createMemoryKv();
        const { phase1, phase2, a, b, leftovers } = await readerWithLeftover(kv);
        const env = source === 'kv' ? phase1 : phase2;
        if (touch === 'a cron window') {
          // B's cancellation lost its answer too, so only the schedule key leads back to the reader.
          const losing = source === 'kv' ? losingCloseAnswer(env.EMAIL_SUBSCRIPTIONS!) : losingDeleteAnswer(env.EMAIL_SUBSCRIPTIONS!);
          await assert.rejects(switchDigestOff({ ...env, EMAIL_SUBSCRIPTIONS: losing }), /answer lost/);
        }
        const remove = kv.delete.bind(kv);
        if (fails === 'KV delete') {
          kv.delete = async (key: string) => {
            if (key === a.stateKey) throw new Error('KV DELETE failed: 503');
            return remove(key);
          };
        }
        const failing = fails === 'KV delete' ? env : { ...env, EMAIL_SUBSCRIPTIONS: refusingAcknowledgements(env.EMAIL_SUBSCRIPTIONS!) };
        if (touch === 'a cron window') {
          assert.equal((await windowIn(kv, failing, '2026-08-10T07:40:00.000Z')).failed, 1);
        } else {
          const request = {
            'a POST of the current link': () => postLink(failing, b.token),
            'a Settings switch-off': () => switchDigestOff(failing),
            'an account deletion purge': () => purgeEmailSubscription(failing, SYNC_READER.uid, new Set()),
          }[touch];
          await assert.rejects(request(), fails === 'KV delete' ? /KV DELETE failed/ : /Durable Object refused/);
        }
        kv.delete = remove;
        assert.notDeepEqual(await journalOf(kv), [], 'an entry went before its keys');
        assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the schedule key went while the journal listed entries');
        if (fails === 'KV delete') assert.equal(kv.values.has(a.stateKey), true);

        await windowIn(kv, env, '2026-08-10T08:00:00.000Z');

        assert.deepEqual(leftovers.filter(key => kv.values.has(key)), []);
        assert.deepEqual(keysWithAddress(kv), []);
        assert.deepEqual(await journalOf(kv), []);
        // A phase 1 window never deletes the schedule key, since its read may
        // be a stale miss; a phase 2 window removes the index.
        assert.equal(kv.values.has(SYNC_READER_KEY), source === 'kv');
      });
    }
  }
}

test('phase 1 after a rollback: a Settings switch-off retried after its acknowledgement failed removes the entries, then the schedule key', async () => {
  const kv = createMemoryKv();
  const { phase1, leftovers } = await readerWithLeftover(kv);
  await assert.rejects(switchDigestOff({ ...phase1, EMAIL_SUBSCRIPTIONS: refusingAcknowledgements(phase1.EMAIL_SUBSCRIPTIONS!) }), /Durable Object refused/);
  assert.equal(kv.values.has(SYNC_READER_KEY), true);

  await switchDigestOff(phase1);

  assert.deepEqual([...leftovers, SYNC_READER_KEY].filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

for (const cancel of ['Settings switch-off', 'link POST'] as const) {
  test(`phase 1 after a rollback: a ${cancel} of a reader phase 2 moved, whose own journal entry comes only from its mark, keeps the schedule key when the acknowledgement fails`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const { token, stateKey, indexKey } = await subscriberWithHeldEdition(kv, phase2);
    assert.deepEqual(await journalOf(kv), []);
    const failing = { ...phase1, EMAIL_SUBSCRIPTIONS: refusingAcknowledgements(phase1.EMAIL_SUBSCRIPTIONS!) };

    await assert.rejects(cancel === 'link POST' ? postLink(failing, token) : switchDigestOff(failing), /Durable Object refused/);

    assert.deepEqual([stateKey, indexKey].filter(key => kv.values.has(key)), []);
    assert.deepEqual((await journalOf(kv)).map(entry => entry.token), [token]);
    assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the schedule key went while the journal listed the entry');
    await windowIn(kv, phase1, '2026-08-10T07:40:00.000Z');
    assert.deepEqual(await journalOf(kv), []);
  });
}

test('phase 1 after a rollback: cancelling a subscription saved in phase 1 keeps its schedule key while an earlier entry fails to go, and that key then reads as cancelled', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const a = await subscriberWithHeldEdition(kv, phase2);
  await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  // Phase 1 writes this subscription's record to KV, at the schedule key.
  const b = await subscriberWithHeldEdition(kv, phase1);
  assert.equal((await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken, b.token);

  await assert.rejects(switchDigestOff({ ...phase1, EMAIL_SUBSCRIPTIONS: refusingAcknowledgements(phase1.EMAIL_SUBSCRIPTIONS!) }), /Durable Object refused/);

  assert.deepEqual([b.stateKey, b.indexKey].filter(key => kv.values.has(key)), []);
  assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the schedule key went while the journal listed an entry');
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null, 'the record kept at the schedule key still reads as a subscription');
  await windowIn(kv, phase1, '2026-08-10T07:40:00.000Z');
  assert.deepEqual([a.stateKey, a.indexKey].filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

for (const cancel of ['Settings switch-off', 'link POST'] as const) {
  test(`phase 1 after a rollback: a ${cancel} of a subscription saved in phase 1, with an entry an earlier cancellation left, deletes that subscription's record at the schedule key once the journal is empty`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const a = await subscriberWithHeldEdition(kv, phase2);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
    // Phase 1 writes this subscription's record, with the address, at the schedule key.
    const b = await subscriberWithHeldEdition(kv, phase1);
    assert.equal((await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken, b.token);

    if (cancel === 'link POST') assert.equal((await postLink(phase1, b.token)).status, 200);
    else await switchDigestOff(phase1);

    assert.deepEqual([a.stateKey, a.indexKey, b.stateKey, b.indexKey, SYNC_READER_KEY].filter(key => kv.values.has(key)), []);
    assert.deepEqual(keysWithAddress(kv), [], 'the cancelled record stayed at the schedule key');
    assert.deepEqual(await journalOf(kv), []);
  });
}

test('phase 1 after a rollback: a switch-off that also cancels a subscription saved right after its close keeps the schedule key while the journal lists entries', async () => {
  const kv = createMemoryKv();
  const { phase1, a, b, leftovers } = await readerWithLeftover(kv);
  let closed = false;
  let saving = false;
  let saved: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  const stores = phase1.EMAIL_SUBSCRIPTIONS!;
  // The switch-off's acknowledgement is refused.
  const closing = {
    idFromName: (name: string) => stores.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (url: string, init: RequestInit) => {
        const payload = JSON.parse(String(init.body)) as { action?: string; migratable?: boolean; ack?: unknown };
        if (payload.ack) throw new Error('Durable Object refused');
        const response = await stores.get(id).fetch(url, init);
        if (payload.action === 'mark' && payload.migratable === false) closed = true;
        return response;
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
  // Another tab subscribes again between the close and the switch-off's next read of KV.
  const get = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => {
    if (closed && !saving && name === SYNC_READER_KEY) {
      saving = true;
      saved = await subscriberWithHeldEdition(kv, phase1);
    }
    return get(name, options as never);
  }) as typeof kv.get;

  await assert.rejects(switchDigestOff({ ...phase1, EMAIL_SUBSCRIPTIONS: closing }), /Durable Object refused/);
  kv.get = get;

  assert.ok(saved);
  assert.deepEqual([b.stateKey, b.indexKey, saved.stateKey, saved.indexKey].filter(key => kv.values.has(key)), []);
  assert.notDeepEqual(await journalOf(kv), []);
  assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the schedule key went while the journal listed entries');
  assert.equal(await loadSubscriptionWithState(phase1, SYNC_READER_KEY), null);
  await windowIn(kv, phase1, '2026-08-10T07:40:00.000Z');
  assert.deepEqual([...leftovers, a.stateKey].filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

test('phase 2: an entry that appears after a cancellation deleted the schedule index puts the index back, and the next window removes what it names', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  await subscriberWithHeldEdition(kv, phase2);
  let other: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  let indexDeleted = false;
  const remove = kv.delete.bind(kv);
  // Another tab subscribes again right before the index delete...
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY && !indexDeleted) {
      other = await subscriberWithHeldEdition(kv, phase2);
      indexDeleted = true;
    }
    return remove(key);
  };
  // ...and cancels that subscription, losing the answer, right after it.
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => indexDeleted && payload.action === 'read' && !('ack' in payload), async () => {
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  });

  await switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: stores });
  kv.delete = remove;

  assert.ok(stores.intercepted);
  assert.deepEqual((await journalOf(kv)).map(entry => entry.token), [other!.token]);
  assert.deepEqual(await kv.get(SYNC_READER_KEY, 'json'), { uid: SYNC_READER.uid }, 'the index stayed deleted while the journal listed an entry');
  await windowIn(kv, phase2, '2026-08-10T07:40:00.000Z');
  assert.deepEqual([other!.stateKey, other!.indexKey, SYNC_READER_KEY].filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

for (const cancel of ['Settings switch-off', 'link POST'] as const) {
  test(`phase 2: a ${cancel} keeps the schedule key when a phase 1 save during the switch reopens the object before the acknowledgement`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const { token } = await subscriberWithHeldEdition(kv, phase2);
    let saved: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
    // While two versions overlap, a phase 1 Worker subscribes the reader again
    // right before the cancellation acknowledges its journal entry, and writes
    // that subscription's record at the schedule key.
    const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && 'ack' in payload, async () => {
      saved = await subscriberWithHeldEdition(kv, phase1);
    });
    const env = { ...phase2, EMAIL_SUBSCRIPTIONS: stores };

    if (cancel === 'link POST') assert.equal((await postLink(env, token)).status, 200);
    else await switchDigestOff(env);

    assert.ok(stores.intercepted);
    assert.equal((await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken, saved!.token, 'the cancellation deleted the record of the save made meanwhile');
    assert.equal(kv.values.get(saved!.indexKey), SYNC_READER.uid);
    assert.equal(kv.values.has(saved!.stateKey), true);
    assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.unsubscribeToken, saved!.token);
  });
}

test('phase 1 after a rollback: an entry that appears before a cancellation acknowledges the journal stays, with the schedule key, for the next window', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2, b, leftovers } = await readerWithLeftover(kv);
  let other: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  // While two versions overlap, a phase 2 Worker subscribes the reader again
  // and loses the answer of that subscription's cancellation.
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && 'ack' in payload, async () => {
    other = await subscriberWithHeldEdition(kv, phase2);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  });

  assert.equal((await postLink({ ...phase1, EMAIL_SUBSCRIPTIONS: stores }, b.token)).status, 200);

  assert.ok(stores.intercepted);
  assert.deepEqual(leftovers.filter(key => kv.values.has(key)), []);
  assert.deepEqual((await journalOf(kv)).map(entry => entry.token), [other!.token], 'the acknowledgement removed an entry it did not name');
  assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the schedule key went while the journal listed an entry');
  await windowIn(kv, phase1, '2026-08-10T07:40:00.000Z');
  assert.deepEqual([other!.stateKey, other!.indexKey].filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

test('phase 1 after a rollback: removing what an earlier cancellation left never deletes a subscription saved meanwhile, nor its link and delivery state', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const a = await subscriberWithHeldEdition(kv, phase2);
  await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  let b: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  // Right before the switch-off acknowledges A's entry, another tab
  // subscribes again; phase 1 writes that record to the schedule key.
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && 'ack' in payload, async () => {
    b = await subscriberWithHeldEdition(kv, phase1);
  });

  await switchDigestOff({ ...phase1, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.deepEqual([a.stateKey, a.indexKey].filter(key => kv.values.has(key)), []);
  assert.equal((await kv.get<Subscription>(SYNC_READER_KEY, 'json'))?.unsubscribeToken, b!.token, 'the subscription saved meanwhile lost its record');
  assert.equal(kv.values.get(b!.indexKey), SYNC_READER.uid);
  assert.equal(kv.values.has(b!.stateKey), true);
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.unsubscribeToken, b!.token);
  assert.deepEqual(await journalOf(kv), []);
});

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? '1 after a rollback' : '2'}: a link whose token only the cleanup journal still names cancels nothing`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2, a, b } = await readerWithLeftover(kv);

    assert.equal((await postLink(source === 'kv' ? phase1 : phase2, a.token)).status, 400);

    assert.equal((await storedRecordOf(kv, SYNC_READER_KEY))?.unsubscribeToken, b.token);
    assert.equal(kv.values.get(b.indexKey), SYNC_READER.uid);
    assert.equal(kv.values.has(b.stateKey), true);
  });
}

test('after a rollback, a phase 1 link POST that finds the object cancelled by a request that failed removes what that request left', async () => {
  const kv = createMemoryKv();
  const { phase1, b, leftovers } = await readerWithLeftover(kv);
  // A Settings switch-off lands after the link's check and before its close, and loses its answer.
  const stores = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'mark' && payload.migratable === false, async () => {
    await assert.rejects(switchDigestOff({ ...phase1, EMAIL_SUBSCRIPTIONS: losingCloseAnswer(phase1.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  });

  assert.equal((await postLink({ ...phase1, EMAIL_SUBSCRIPTIONS: stores }, b.token)).status, 200);

  assert.ok(stores.intercepted);
  assert.deepEqual(leftovers.filter(key => kv.values.has(key)), []);
  assert.deepEqual(await journalOf(kv), []);
});

// Records how many entries the journal lists each time the schedule key is deleted.
function entriesWhenScheduleKeyGoes(kv: ReturnType<typeof createMemoryKv>) {
  const remove = kv.delete.bind(kv);
  const entries: number[] = [];
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) entries.push((await journalOf(kv)).length);
    return remove(key);
  };
  return { entries, restore: () => { kv.delete = remove; } };
}

for (const cancel of ['a Settings switch-off', 'an account deletion purge'] as const) {
  test(`phase 1 after a rollback: ${cancel} whose deleting write loses to a cancellation that lost its answer removes what both left, and the schedule key goes only once the journal is empty`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const a = await subscriberWithHeldEdition(kv, phase2);
    let b: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
    let reads = 0;
    // While two versions overlap, a phase 2 Worker subscribes the reader again
    // between this request's close and its next read of the object...
    const resubscribing = interceptedStores(phase1.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && ++reads === 2, async () => {
      b = await subscriberWithHeldEdition(kv, phase2);
    });
    // ...and cancels that subscription, losing the answer, right before this request's deleting write.
    const stores = interceptedStores(resubscribing, payload => payload.action === 'write', async () => {
      await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
    });
    const env = { ...phase1, EMAIL_SUBSCRIPTIONS: stores };
    const keyWent = entriesWhenScheduleKeyGoes(kv);

    if (cancel === 'a Settings switch-off') await switchDigestOff(env);
    else await purgeEmailSubscription(env, SYNC_READER.uid, new Set());
    keyWent.restore();

    assert.ok(resubscribing.intercepted && stores.intercepted);
    assert.deepEqual([a.stateKey, a.indexKey, b!.stateKey, b!.indexKey].filter(key => kv.values.has(key)), []);
    assert.deepEqual(keysWithAddress(kv), []);
    assert.deepEqual(await journalOf(kv), []);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
    assert.deepEqual(keyWent.entries.filter(entries => entries > 0), [], 'the schedule key went while the journal listed entries');
  });
}

test('phase 2: a Settings switch-off whose deleting write loses to cancellations that lost their answers removes what they left before it answers', async () => {
  const kv = createMemoryKv();
  const { phase2 } = twoPhases(kv);
  const a = await subscriberWithHeldEdition(kv, phase2);
  let b: Awaited<ReturnType<typeof subscriberWithHeldEdition>> | undefined;
  const losing = () => assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  // Right before this request's deleting write, another tab cancels A and
  // subscribes again with B, then cancels B; both cancellations lose their answers.
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => {
    await losing();
    b = await subscriberWithHeldEdition(kv, phase2);
    await losing();
  });

  await switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: stores });

  assert.ok(stores.intercepted);
  assert.deepEqual([a.stateKey, a.indexKey, b!.stateKey, b!.indexKey].filter(key => kv.values.has(key)), []);
  assert.deepEqual(keysWithAddress(kv), []);
  assert.deepEqual(await journalOf(kv), []);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

test('phase 2: an account deletion purge whose deleting write loses to a cancellation that lost its answer removes what the journal lists before the schedule key', async () => {
  const kv = createMemoryKv();
  const { phase2, leftovers } = await readerWithLeftover(kv);
  // Right before the purge's deleting write, another device cancels B and loses the answer.
  const stores = interceptedStores(phase2.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => {
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
  });
  const keyWent = entriesWhenScheduleKeyGoes(kv);

  await purgeEmailSubscription({ ...phase2, EMAIL_SUBSCRIPTIONS: stores }, SYNC_READER.uid, new Set());
  keyWent.restore();

  assert.ok(stores.intercepted);
  assert.deepEqual(await journalOf(kv), []);
  assert.deepEqual([...leftovers, SYNC_READER_KEY].filter(key => kv.values.has(key)), []);
  assert.deepEqual(keyWent.entries.filter(entries => entries > 0), [], 'the schedule key went while the journal listed entries');
});

// The KV operations and object requests of a reader's requests, in order,
// with each key named by what it holds.
function recordingOperations(kv: ReturnType<typeof createMemoryKv>) {
  const log: string[] = [];
  const name = (key: string) => (key === SYNC_READER_KEY ? 'subscription'
    : key.startsWith('notification:unsubscribe:') ? 'link'
      : key.startsWith(deliveryStatePrefix) ? 'delivery state'
        : key.startsWith(scheduleHistoryPrefix) ? 'schedule history'
          : key === scheduleCursorKey ? 'schedule cursor'
            : key === scheduleStatusKey ? 'schedule status' : key);
  const { get, put, delete: remove, list } = { get: kv.get.bind(kv), put: kv.put.bind(kv), delete: kv.delete.bind(kv), list: kv.list.bind(kv) };
  kv.get = (async (key: string, options?: unknown) => { log.push(`get ${name(key)}`); return get(key, options as never); }) as typeof kv.get;
  kv.put = async (key: string, value: string) => { log.push(`put ${name(key)}`); return put(key, value); };
  kv.delete = async (key: string) => { log.push(`delete ${name(key)}`); return remove(key); };
  kv.list = async (options?: { prefix?: string }) => { log.push(`list ${options?.prefix}`); return list(options); };
  const stores = subscriptionsFor(kv)!;
  const recorded = {
    idFromName: (uid: string) => stores.idFromName(uid),
    get: (id: DurableObjectId) => ({
      fetch: (url: string, init: RequestInit) => {
        const payload = JSON.parse(String(init.body)) as { action?: string; migratable?: boolean; ack?: unknown };
        log.push(`object ${payload.action}${payload.action === 'mark' ? (payload.migratable ? ' open' : ' close') : ''}${payload.ack ? ' ack' : ''}`);
        return stores.get(id).fetch(url, init);
      },
    }),
  } as WorkerEnv['EMAIL_SUBSCRIPTIONS'];
  return { log, env: { ...emailEnvironment(kv), EMAIL_SUBSCRIPTIONS: recorded, EMAIL_SUBSCRIPTION_SOURCE: 'kv' } };
}

// What each request of a phase 1 reader did at 73aa3ce2, before phase 1 took
// part in the cleanup journal: an empty journal must cost nothing more. A
// window since also verifies an active reader's unsubscribe link exists, reads
// whether the sweep that gives old unsubscribe links an expiry is done (it is,
// here), and renews no key that has months left.
const PHASE1_OPERATIONS = {
  'a save': ['get subscription', 'object read', 'get delivery state', 'object mark open', 'put subscription', 'put link'],
  'a Settings switch-off': [
    'get subscription', 'object read', 'object mark close', 'delete subscription', 'get subscription', 'object read',
    'delete delivery state', 'delete link', 'get subscription', 'delete subscription', 'object read',
  ],
  'a POST of the link': [
    'get link', 'get subscription', 'object read', 'get delivery state', 'object read',
    'get subscription', 'object read', 'object mark close', 'delete subscription', 'get subscription', 'object read',
    'delete delivery state', 'delete link', 'get subscription', 'delete subscription', 'object read',
  ],
  'an account deletion purge': [
    'get subscription', 'get subscription', 'object read', 'object mark close', 'delete subscription', 'get subscription', 'object read',
    'delete link', 'delete delivery state', 'delete subscription',
  ],
  'a cron window': [
    'get schedule cursor', 'list notification:subscription:', 'get subscription', 'object read', 'get delivery state', 'get link',
    'delete schedule cursor', 'get notification:schedule:link-expiry-sweep', 'put schedule status', 'put schedule history',
  ],
};

for (const [flow, expected] of Object.entries(PHASE1_OPERATIONS)) {
  test(`phase 1: ${flow} for a reader phase 2 never moved makes the same KV operations and object requests as before phase 1 took part in the cleanup journal`, async () => {
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
    const { unsubscribeToken, stateId } = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
    kv.values.set(`${deliveryStatePrefix}${SYNC_READER.uid}:${stateId}`, JSON.stringify({ lastSentAt: '2026-11-02T07:00:00.000Z' }));
    kv.values.set('notification:schedule:link-expiry-sweep', `done:${Date.parse('2026-11-05T07:00:00.000Z')}`);
    const { log, env } = recordingOperations(kv);

    if (flow === 'a save') await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
    else if (flow === 'a Settings switch-off') await switchDigestOff(env);
    else if (flow === 'a POST of the link') assert.equal((await postLink(env, unsubscribeToken!)).status, 200);
    else if (flow === 'an account deletion purge') await purgeEmailSubscription(env, SYNC_READER.uid, new Set());
    // A Thursday window: the reader is read and nothing is due.
    else await runEmailNotificationSchedule(env, Date.parse('2026-11-05T07:00:00.000Z'));

    assert.deepEqual(log, expected);
  });
}

// ENG-163 (Pablo, 2026-11-03): a reader whose digest is on and who follows
// nothing it covers gets the week's most cited papers of the leaves they
// chose, read from the paper store, instead of losing the digest.
const INTEREST_NOW = Date.parse('2026-08-10T07:00:00Z');

function interestCorpus(rows: Array<{ lane: string; id: string; published: string; citationCount?: number }>) {
  const { binding, db } = testD1();
  rows.forEach((row, index) => {
    const paper = {
      id: row.id,
      title: `Paper ${row.id}`,
      authors: [{ name: 'Ada Lovelace' }],
      published: row.published,
      landingPageUrl: `https://arxiv.org/abs/${row.id}`,
      primaryCategory: row.lane,
      categories: [row.lane],
      ...(row.citationCount === undefined ? {} : { citationCount: row.citationCount }),
    };
    db.prepare('INSERT INTO works (id, paper, published, kept_until) VALUES (?, ?, ?, ?)')
      .run(index + 1, JSON.stringify(paper), row.published, '2027-01-01T00:00:00.000Z');
    db.prepare('INSERT INTO work_lanes (lane, work_id, published) VALUES (?, ?, ?)').run(row.lane, index + 1, row.published);
  });
  return { PAPER_STORE: binding } as WorkerEnv;
}

test('a reader with no follows and chosen interests gets the most cited papers of the week in each, from the paper store', async () => {
  const env = interestCorpus([
    { lane: 'cs.LG', id: 'lg-cited', published: '2026-08-07T00:00:00.000Z', citationCount: 9 },
    { lane: 'cs.LG', id: 'lg-new', published: '2026-08-09T00:00:00.000Z', citationCount: 0 },
    { lane: 'cs.LG', id: 'lg-old', published: '2026-07-20T00:00:00.000Z', citationCount: 90 },
    { lane: 'quant-ph', id: 'qp-cited', published: '2026-08-08T00:00:00.000Z', citationCount: 3 },
    { lane: 'quant-ph', id: 'qp-sent', published: '2026-08-08T00:00:00.000Z', citationCount: 50 },
  ]);
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => { providerCalls += 1; return new Response('{}'); };
  try {
    const { papers } = await collectDigestPapers(digestSubscription({
      follows: [],
      interests: ['cs.LG', 'quant-ph'],
      maxPapers: 3,
      sentPaperKeys: ['id:qp-sent'],
    }), env, { now: INTEREST_NOW });
    assert.deepEqual(papers.map(paper => [paper.id, paper.interest]), [
      ['lg-cited', 'cs.LG'],
      ['qp-cited', 'quant-ph'],
      ['lg-new', 'cs.LG'],
    ], 'one leaf after another, most cited first, within the week, never a paper already sent');
    assert.equal(providerCalls, 0, 'no provider is asked');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a reader with follows keeps the follows digest whatever interests are stored', async () => {
  const backlog = digestPaper({ id: 'weekend-backlog', published: '2026-08-06' });
  const restoreFetch = stubFetch(jsonResponse(200, { results: [] }));
  try {
    const result = await collectDigestPapers(digestSubscription({
      lastSentAt: '2026-08-08T07:00:00Z',
      previewItems: [backlog],
      interests: ['cs.LG'],
    }), { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding }, { now: Date.parse('2026-08-09T07:00:00Z') });
    assert.deepEqual(result.papers.map(paper => [paper.id, paper.interest]), [['weekend-backlog', undefined]]);
  } finally {
    restoreFetch();
  }
});

test('a subscription with no follows is saved with the chosen leaves, and refused only with neither', async () => {
  const kv = createMemoryKv();
  const saved = await saveSubscription(preferencesPut({
    enabled: true, maxPapers: 5, follows: [], interests: ['quant-ph', 'cs.LG', 'not-a-leaf', 'cs.LG'],
  }), { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) }, SYNC_READER);
  assert.equal(saved.enabled, true);
  assert.deepEqual((await storedRecordOf(kv, SYNC_READER_KEY))?.interests, ['cs.LG', 'quant-ph']);

  await assert.rejects(
    () => saveSubscription(preferencesPut({ enabled: true, follows: [], interests: ['not-a-leaf'] }), { NOTIFICATION_STORE: createMemoryKv(), EMAIL_SUBSCRIPTIONS: inMemorySubscriptionStores() }, SYNC_READER),
    error => (error as { code?: string }).code === 'EMAIL_FOLLOWS_REQUIRED',
  );
});

test('a save that omits interests keeps the stored ones, and only an explicit list replaces them', async () => {
  const kv = createMemoryKv();
  const env = { NOTIFICATION_STORE: kv, EMAIL_SUBSCRIPTIONS: subscriptionsFor(kv) };
  await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [], interests: ['cs.LG'] }), env, SYNC_READER);

  // An older client, or one whose profile is not confirmed yet, sends no field.
  await saveSubscription(preferencesPut({ sync: true, enabled: true, maxPapers: 5, follows: [digestFollow()], previewItems: [] }), env, SYNC_READER);
  assert.deepEqual((await storedSubscriptionWithState(kv, SYNC_READER_KEY))?.interests, ['cs.LG']);
  await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [], previewItems: [] }), env, SYNC_READER);
  assert.deepEqual((await storedRecordOf(kv, SYNC_READER_KEY))?.interests, ['cs.LG']);

  await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [digestFollow()], interests: [] }), env, SYNC_READER);
  assert.deepEqual((await storedRecordOf(kv, SYNC_READER_KEY))?.interests, []);
});

test('an edition from interests says so, and tags each paper with its subject', () => {
  const interestPaper = (id: string, interest: string) => frontPagePaper({ id, title: `Paper ${id}`, url: `https://example.com/${id}`, matches: [], interest });
  const digest = renderDigest({}, [interestPaper('a', 'cs.LG'), interestPaper('b', 'quant-ph')], UNSUBSCRIBE_URL, false, ON_A_MONDAY);

  for (const output of [pageBody(digest.html), digest.text]) {
    assert.match(output, /From your interests|FROM YOUR INTERESTS/);
    assert.match(output, /in the subjects you chose/);
    assert.equal(output.includes('Machine Learning'), true);
    assert.equal(output.includes('Quantum Physics'), true);
    assert.equal(output.includes('Outside your follows'), false);
  }
});

// ENG-215: a yes to the weekly email on the welcome screen starts it when the
// account is created, through POST /notifications/opt-in. The subscription is
// written only while nothing has ever reached the reader's object (version 0),
// in both deploy phases.
const WELCOME_YES = { consent: DIGEST_CONSENT_FROM_SIGNUP, interests: ['cs.LG', 'stat.ML'] };
const DEPLOY_PHASES = ['phase1', 'phase2'] as const;

function optInPost(body: unknown) {
  return new Request('https://example.com/notifications/opt-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

// A KV that has stopped answering one index write: the next put of the reader's
// link index, or of their schedule key, waits until `release`, which resolves
// once it has landed. `held` resolves once it waits. Every other put goes
// through, those of a later Off or On included.
type HungIndex = 'link' | 'schedule';
const HUNG_INDEXES: HungIndex[] = ['link', 'schedule'];
function heldIndexPut(kv: ReturnType<typeof createMemoryKv>, hung: HungIndex) {
  const put = kv.put.bind(kv);
  let waiting: (() => void) | undefined;
  let open: () => void = () => {};
  let landing: Promise<void> | undefined;
  const held = new Promise<void>((resolve) => { waiting = resolve; });
  const released = new Promise<void>((resolve) => { open = resolve; });
  kv.put = async (key: string, value: string) => {
    const kind: HungIndex | undefined = key.startsWith('notification:unsubscribe:') ? 'link' : key === SYNC_READER_KEY ? 'schedule' : undefined;
    if (kind !== hung || !waiting) return put(key, value);
    const announce = waiting;
    waiting = undefined;
    announce();
    landing = released.then(() => put(key, value));
    return landing;
  };
  return {
    held,
    release: async () => {
      open();
      await landing;
    },
    restore: () => { kv.put = put; },
  };
}

// The first puts (`times`) of one of the reader's indexes fail, as when KV is
// briefly down; `attempted` lists the keys every put was made for.
function failingIndexPut(kv: ReturnType<typeof createMemoryKv>, failing: HungIndex, times = 1) {
  const put = kv.put.bind(kv);
  const attempted: string[] = [];
  let left = times;
  kv.put = async (key: string, value: string) => {
    attempted.push(key);
    if (left > 0 && (failing === 'link' ? key.startsWith('notification:unsubscribe:') : key === SYNC_READER_KEY)) {
      left -= 1;
      throw new Error('KV put failed');
    }
    await put(key, value);
  };
  return { attempted, restore: () => { kv.put = put; } };
}

// Each call brings an hour's allowance of its own, unless the test gives the ledger.
const optIn = (env: WorkerEnv, body: unknown = WELCOME_YES) => startDigestOptIn(optInPost(body), { REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding, ...env }, SYNC_READER);

// What the reader's object holds, beyond the record.
async function objectOf(kv: object) {
  return await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'read' }) as { version: number; subscription: Subscription | null; migratable: boolean; cancelledAt?: number };
}

// The object and every KV key, to show that a request wrote nothing.
async function everythingStored(kv: ReturnType<typeof createMemoryKv>) {
  return { object: await objectOf(kv), kv: [...kv.values] };
}

const linkIndexes = (kv: ReturnType<typeof createMemoryKv>) => [...kv.values.keys()].filter(key => key.startsWith('notification:unsubscribe:'));

for (const phase of DEPLOY_PHASES) {
  test(`${phase}: a welcome yes creates the subscription in the reader's object, with the verified address and the chosen leaves, and a second one changes nothing`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];

    const first = await optIn(env, { ...WELCOME_YES, interests: ['stat.ML', 'cs', 'cs.LG'], email: 'other@example.com', uid: 'other', displayName: 'Other' });

    assert.deepEqual(first, {
      outcome: 'created',
      preferences: { enabled: true, frequency: 'weekly', maxPapers: 5, language: 'en', email: SYNC_READER.email, lastSentAt: null, lastTestAt: null },
    });
    const created = await objectOf(kv);
    assert.equal(created.version, 1);
    const { unsubscribeToken, stateId, createdAt, updatedAt, ...stored } = created.subscription!;
    assert.deepEqual(stored, {
      enabled: true, frequency: 'weekly', maxPapers: 5, language: 'en',
      uid: SYNC_READER.uid, email: SYNC_READER.email, displayName: SYNC_READER.displayName,
      follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'],
      welcomeConsent: 'topics-from-signup-1',
    });
    assert.ok(unsubscribeToken && stateId && createdAt && updatedAt);
    // KV holds the two indexes and no copy of the record.
    assert.deepEqual([...kv.values].sort(), [
      [SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid })],
      [`notification:unsubscribe:${unsubscribeToken}`, SYNC_READER.uid],
    ]);
    assert.deepEqual(keysWithAddress(kv), []);
    assert.equal((await loadSubscriptionWithState(env, SYNC_READER_KEY))?.enabled, true);

    const second = await optIn(env);

    assert.deepEqual(second, { ...first, outcome: 'on' });
    assert.deepEqual(await objectOf(kv), created);
    assert.equal(kv.values.size, 2);
  });

  const decisions = {
    'a Settings save with the digest off, on a reader who never subscribed': async (env: WorkerEnv) => { await switchDigestOff(env); },
    'a Settings subscribe and then an unsubscribe': async (env: WorkerEnv) => {
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
      await switchDigestOff(env);
    },
    'the email link, after the welcome yes started it': async (env: WorkerEnv) => {
      assert.equal((await optIn(env)).outcome, 'created');
      await unsubscribeWithLink(env, (await loadSubscriptionWithState(env, SYNC_READER_KEY))!.unsubscribeToken);
    },
    'an account purge': async (env: WorkerEnv) => { await purgeEmailSubscription(env, SYNC_READER.uid); },
    "the app's shut-off, after the welcome yes started it": async (env: WorkerEnv) => {
      assert.equal((await optIn(env)).outcome, 'created');
      await saveSubscription(preferencesPut({ enabled: false, maxPapers: 5, language: 'en', follows: [], previewItems: [], interests: [] }), env, SYNC_READER);
    },
  };
  for (const [decision, decide] of Object.entries(decisions)) {
    test(`${phase}: after ${decision}, a welcome yes is declined and writes nothing`, async () => {
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];
      await decide(env);
      const before = await everythingStored(kv);
      assert.ok(before.object.version > 0);

      const answer = await optIn(env);

      assert.equal(answer.outcome, 'declined');
      assert.equal(answer.preferences.enabled, false);
      assert.deepEqual(await everythingStored(kv), before);
      assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
    });
  }

  test(`${phase}: a Settings switch-off that lands just before the welcome yes is written wins`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => { await switchDigestOff(env); });

    const answer = await optIn({ ...env, EMAIL_SUBSCRIPTIONS: stores });

    assert.ok(stores.intercepted);
    assert.equal(answer.outcome, 'declined');
    const object = await objectOf(kv);
    assert.deepEqual([object.subscription, object.migratable], [null, false]);
    assert.deepEqual(linkIndexes(kv), []);
    assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
  });

  test(`${phase}: a Settings subscribe that lands just before the welcome yes is written keeps its own settings, follows and link`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    let saved: Subscription | null | undefined;
    const stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'write', async () => {
      await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
      saved = await loadSubscriptionWithState(env, SYNC_READER_KEY);
    });

    const answer = await optIn({ ...env, EMAIL_SUBSCRIPTIONS: stores });

    assert.ok(stores.intercepted);
    assert.equal(answer.outcome, 'on');
    assert.equal(answer.preferences.maxPapers, 10);
    const kept = await loadSubscriptionWithState(env, SYNC_READER_KEY);
    assert.deepEqual(
      [kept?.maxPapers, kept?.follows, kept?.unsubscribeToken, kept?.welcomeConsent],
      [10, [digestFollow()], saved!.unsubscribeToken, undefined],
    );
    assert.deepEqual(linkIndexes(kv), [`notification:unsubscribe:${saved!.unsubscribeToken}`]);
  });

  // The Worker writes the indexes, so an Off can land while they are written or
  // between them and the object's answer. Either way the opt-in learns it from
  // the object and removes what it wrote.
  for (const moment of ['while its indexes are written', 'after its indexes are written and before the object confirms them'] as const) {
    test(`${phase}: a Settings switch-off that lands ${moment} leaves no subscription and nothing in KV`, async () => {
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];
      let token = '';
      let raced = false;
      let stores = env.EMAIL_SUBSCRIPTIONS;
      if (moment === 'while its indexes are written') {
        const put = kv.put.bind(kv);
        kv.put = async (key: string, value: string) => {
          if (key.startsWith('notification:unsubscribe:')) token = key.slice('notification:unsubscribe:'.length);
          if (!raced) {
            raced = true;
            await switchDigestOff(env);
          }
          await put(key, value);
        };
      } else {
        stores = interceptedStores(env.EMAIL_SUBSCRIPTIONS, (payload: { action?: string; token?: string }) => {
          if (payload.action === 'announce') token = String(payload.token);
          return payload.action === 'announce';
        }, async () => {
          raced = true;
          await switchDigestOff(env);
        });
      }

      const answer = await optIn({ ...env, EMAIL_SUBSCRIPTIONS: stores });

      assert.ok(raced && token);
      assert.equal(answer.outcome, 'declined');
      assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
      assert.equal((await objectOf(kv)).subscription, null);
      assert.deepEqual([...kv.values.keys()], [], 'the opt-in left a key for a subscription that was cancelled');
      // The link of the subscription that lasted an instant cancels nothing.
      const before = await everythingStored(kv);
      await postLink(env, token);
      assert.deepEqual(await everythingStored(kv), before);
      assert.equal((await optIn(env)).outcome, 'declined');
    });
  }

  // Round 3 of the outside verifier (ENG-215): KV stops answering an index
  // write of the welcome yes. Nothing of the reader's waits behind it, so an
  // Off and a new On in Settings are handled at once, and what lands afterwards
  // replaces nothing of the new subscription.
  for (const hung of HUNG_INDEXES) {
    test(`${phase}: a switch-off and a new subscribe in Settings are handled while the welcome yes's ${hung} index write hangs, and what lands later changes nothing`, async () => {
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];
      const { held, release } = heldIndexPut(kv, hung);

      const yes = optIn(env);
      await held;
      const welcomeToken = (await objectOf(kv)).subscription!.unsubscribeToken;
      // Both answer while the index write hangs.
      await switchDigestOff(env);
      await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
      const saved = await everythingStored(kv);
      await release();
      const answer = await yes;

      assert.deepEqual([answer.outcome, answer.preferences.maxPapers], ['on', 10]);
      const kept = await loadSubscriptionWithState(env, SYNC_READER_KEY);
      assert.deepEqual([kept?.enabled, kept?.maxPapers, kept?.follows, kept?.welcomeConsent], [true, 10, [digestFollow()], undefined]);
      assert.notEqual(kept!.unsubscribeToken, welcomeToken);
      // What landed late is the index the key already held, or a link the opt-in removed again.
      assert.deepEqual(await everythingStored(kv), saved);
      assert.deepEqual(linkIndexes(kv), [`notification:unsubscribe:${kept!.unsubscribeToken}`]);
      assert.equal((await optIn(env)).outcome, 'on');
    });

    // The hang itself: the put never answers while the request lives. The route
    // gives up at its own deadline, far below any platform limit, and whatever
    // the reader decided meanwhile stands when the put lands after all.
    for (const later of ['a switch-off', 'a switch-off and a new subscribe'] as const) {
      test(`${phase}: a welcome yes whose ${hung} index write never answers fails at its deadline, ${later} made meanwhile is handled at once, and the write that lands afterwards is harmless`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const kv = createMemoryKv();
        const env = twoPhases(kv)[phase];
        const { held, release } = heldIndexPut(kv, hung);

        const yes = optIn(env).then(answer => answer, (error: unknown) => error);
        await held;
        const welcomeToken = (await objectOf(kv)).subscription!.unsubscribeToken!;
        const welcomeLink = `notification:unsubscribe:${welcomeToken}`;
        await switchDigestOff(env);
        if (later !== 'a switch-off') await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
        const decided = await everythingStored(kv);
        assert.equal(Boolean(decided.object.subscription), later !== 'a switch-off');

        // Cloudflare ends a request's wait far later; ten seconds is already too long for the route.
        t.mock.timers.tick(10_000);
        assert.ok(refusedWith('EMAIL_UNAVAILABLE', 503)(await yes), 'the opt-in was still waiting for KV after ten seconds');
        assert.deepEqual(await everythingStored(kv), decided);

        // KV answers at last: the abandoned put lands after the reader's later decision.
        await release();

        assert.deepEqual(await objectOf(kv), decided.object);
        const reader = await loadSubscriptionWithState(env, SYNC_READER_KEY);
        assert.deepEqual(
          [reader?.enabled, reader?.maxPapers, reader?.unsubscribeToken],
          later === 'a switch-off' ? [undefined, undefined, undefined] : [true, 10, decided.object.subscription!.unsubscribeToken],
        );
        // A late link is all that lands of a link that hung: the route wrote
        // nothing after its deadline. A late schedule index holds no record.
        assert.equal(kv.values.has(welcomeLink), hung === 'link');
        assert.equal(
          kv.values.get(SYNC_READER_KEY),
          later === 'a switch-off' && hung === 'link' ? undefined : JSON.stringify({ uid: SYNC_READER.uid }),
        );
        // The link of the welcome yes cancels nothing, and its index goes when it is used.
        await postLink(env, welcomeToken);
        assert.deepEqual(await objectOf(kv), decided.object);
        assert.equal(kv.values.has(welcomeLink), false, 'the spent link kept its index');
        assert.equal((await optIn(env)).outcome, later === 'a switch-off' ? 'declined' : 'on');
      });
    }

    test(`${phase}: a welcome yes whose ${hung} index write never answers is completed and announced once by its retry, and the abandoned write changes nothing when it lands`, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];
      const { held, release, restore } = heldIndexPut(kv, hung);

      const yes = optIn(env).then(answer => answer, (error: unknown) => error);
      await held;
      assert.equal(await Promise.race([yes, Promise.resolve('waiting')]), 'waiting');
      t.mock.timers.tick(10_000);
      assert.ok(refusedWith('EMAIL_UNAVAILABLE', 503)(await yes));
      // Never the schedule index without the link.
      assert.deepEqual([...kv.values.keys()], hung === 'link' ? [] : linkIndexes(kv));
      assert.equal(kv.values.has(SYNC_READER_KEY), false);
      restore();

      assert.deepEqual([(await optIn(env)).outcome, (await optIn(env)).outcome], ['created', 'on']);
      const started = await everythingStored(kv);
      assert.equal(kv.values.size, 2);
      await release();
      assert.deepEqual(await everythingStored(kv), started);
    });
  }

  // The same through a sync of a reader the welcome yes subscribed: their record
  // is in the object, so a sync that finds the schedule index missing writes it.
  test(`${phase}: a switch-off and a new subscribe are handled while a sync's index write hangs, and the write that lands later changes nothing`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    assert.equal((await optIn(env)).outcome, 'created');
    await kv.delete(SYNC_READER_KEY);
    const { held, release } = heldIndexPut(kv, 'schedule');

    const sync = saveSubscription(preferencesPut({ sync: true, enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'] }), env, SYNC_READER);
    await held;
    await switchDigestOff(env);
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
    const saved = await everythingStored(kv);
    await release();
    await sync;

    assert.deepEqual(await everythingStored(kv), saved);
    const kept = await loadSubscriptionWithState(env, SYNC_READER_KEY);
    assert.deepEqual([kept?.enabled, kept?.maxPapers, kept?.follows], [true, 10, [digestFollow()]]);
    assert.deepEqual(linkIndexes(kv), [`notification:unsubscribe:${kept!.unsubscribeToken}`]);
  });

  test(`${phase}: a welcome yes whose index write fails is answered as a failure, and the retry that completes it is where the email starts`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const put = kv.put.bind(kv);
    let failed = false;
    kv.put = async (key: string, value: string) => {
      if (!failed && key === SYNC_READER_KEY) {
        failed = true;
        throw new Error('KV put failed');
      }
      await put(key, value);
    };

    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    kv.put = put;
    assert.equal(failed, true);
    assert.equal(kv.values.has(SYNC_READER_KEY), false, 'the index whose put failed exists anyway');

    // The first attempt was a failure to the app, so this one reports the start.
    assert.equal((await optIn(env)).outcome, 'created');

    const token = (await objectOf(kv)).subscription!.unsubscribeToken;
    assert.deepEqual([...kv.values].sort(), [
      [SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid })],
      [`notification:unsubscribe:${token}`, SYNC_READER.uid],
    ]);
    assert.equal((await optIn(env)).outcome, 'on');
    assert.equal((await objectOf(kv)).version, 1);
  });

  test(`${phase}: a switch-off that lands while a repeated welcome yes restores a missing index is answered as declined, and no index is left`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    assert.equal((await optIn(env)).outcome, 'created');
    // The link index was lost, so the repeated yes writes both indexes again.
    await kv.delete(linkIndexes(kv)[0]);
    const put = kv.put.bind(kv);
    let raced = false;
    kv.put = async (key: string, value: string) => {
      if (!raced) {
        raced = true;
        await switchDigestOff(env);
      }
      await put(key, value);
    };

    const answer = await optIn(env);

    assert.ok(raced);
    assert.deepEqual([answer.outcome, answer.preferences.enabled], ['declined', false]);
    assert.deepEqual([...kv.values.keys()], []);
    assert.equal((await objectOf(kv)).subscription, null);
  });

  const refusals: Array<[string, unknown, string, number]> = [
    ['no consent', { interests: ['cs.LG'] }, 'EMAIL_INVALID_REQUEST', 400],
    ['a consent the Worker does not know', { consent: 'topics-from-signup-2', interests: ['cs.LG'] }, 'EMAIL_INVALID_REQUEST', 400],
    ['a body that is not an object', ['topics-from-signup-1'], 'EMAIL_INVALID_REQUEST', 400],
    ['a topics yes with no leaf subject', { consent: DIGEST_CONSENT_FROM_SIGNUP, interests: ['cs', 'not-a-leaf'], follows: [digestFollow()] }, 'EMAIL_FOLLOWS_REQUIRED', 409],
    ['a first-follow yes with only a journal follow', { consent: DIGEST_CONSENT_FIRST_FOLLOW, interests: ['cs.LG'], follows: [{ ...digestFollow('S1', 'A Journal'), type: 'journal' }] }, 'EMAIL_FOLLOWS_REQUIRED', 409],
    ['a body over 96 KiB', JSON.stringify({ ...WELCOME_YES, padding: 'x'.repeat(96 * 1024) }), 'EMAIL_REQUEST_TOO_LARGE', 413],
  ];
  for (const [name, body, code, status] of refusals) {
    test(`${phase}: an opt-in with ${name} is refused with ${status} ${code} and decides nothing`, async () => {
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];

      await assert.rejects(optIn(env, body), refusedWith(code, status));

      assert.equal((await objectOf(kv)).version, 0);
      assert.equal(kv.values.size, 0);
      // The reader's own subscribe in Settings still works afterwards.
      assert.equal((await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER)).enabled, true);
    });
  }

  test(`${phase}: a first-follow yes with a digest follow creates the subscription with that follow, and answers on for a subscriber`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const legacyYes = { consent: DIGEST_CONSENT_FIRST_FOLLOW, follows: [digestFollow()], previewItems: [digestPaper()], interests: ['cs.LG'] };

    assert.equal((await optIn(env, legacyYes)).outcome, 'created');

    const record = (await objectOf(kv)).subscription!;
    assert.deepEqual(
      [record.follows, record.previewItems?.map(paper => paper.id), record.interests, record.welcomeConsent],
      [[digestFollow()], ['backlog-paper'], ['cs.LG'], 'first-follow-1'],
    );
    assert.equal((await optIn(env, legacyYes)).outcome, 'on');
    assert.equal((await objectOf(kv)).version, 1);
  });

  test(`${phase}: the Monday schedule sends a reader the welcome yes subscribed an edition from their subjects, and a Settings switch-off then leaves nothing`, async t => {
    // The yes is given the Friday before the run.
    t.mock.timers.enable({ apis: ['Date'], now: INTEREST_NOW - 3 * 24 * 60 * 60 * 1000 });
    const kv = createMemoryKv();
    const phaseEnv = twoPhases(kv)[phase];
    assert.equal((await optIn(phaseEnv, { consent: DIGEST_CONSENT_FROM_SIGNUP, interests: ['cs.LG'] })).outcome, 'created');
    const env = {
      ...emailEnvironment(kv),
      ...interestCorpus([{ lane: 'cs.LG', id: 'lg-cited', published: '2026-08-07T00:00:00.000Z', citationCount: 9 }]),
      EMAIL_SUBSCRIPTIONS: phaseEnv.EMAIL_SUBSCRIPTIONS,
      EMAIL_SUBSCRIPTION_SOURCE: phaseEnv.EMAIL_SUBSCRIPTION_SOURCE,
    };
    t.mock.timers.setTime(INTEREST_NOW);

    await withDigestUpstream(url => { throw new Error(`Unexpected request: ${url}`); }, async upstream => {
      const summary = await runEmailNotificationSchedule(env, INTEREST_NOW);

      assert.deepEqual([summary.scanned, summary.sent, summary.failed], [1, 1, 0]);
      const email = upstream.emailsTo[SYNC_READER.email];
      assert.match(email.text, /FROM YOUR INTERESTS/);
      assert.match(email.text, /Paper lg-cited/);
    });
    assert.ok((await loadSubscriptionWithState(env, SYNC_READER_KEY))?.lastSentAt);

    await switchDigestOff(phaseEnv);

    assert.equal((await objectOf(kv)).subscription, null);
    assert.deepEqual(await journalOf(kv), []);
    assert.deepEqual([...kv.values.keys()].filter(key => key.startsWith('notification:subscription:') || key.startsWith('notification:unsubscribe:') || key.startsWith(deliveryStatePrefix)), []);
  });
}

test('phase 1: a welcome yes answers from a KV record saved before phase 1 and never replaces it', async () => {
  for (const enabled of [true, false]) {
    const legacy = digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: 'legacy-token', enabled, maxPapers: 10 });
    const kv = createMemoryKv({ [SYNC_READER_KEY]: legacy, 'notification:unsubscribe:legacy-token': SYNC_READER.uid });
    const before = [...kv.values];

    const answer = await optIn(twoPhases(kv).phase1);

    assert.deepEqual([answer.outcome, answer.preferences.enabled, answer.preferences.maxPapers], [enabled ? 'on' : 'declined', enabled, 10]);
    assert.deepEqual([...kv.values], before);
    const object = await objectOf(kv);
    assert.deepEqual([object.version, object.subscription], [0, null]);
  }
});

test('phase 1: a welcome yes that reads a cached miss of a saved record is a retryable 503 and writes nothing', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
  const before = await everythingStored(kv);
  const miss = cachedMissOf(kv, SYNC_READER_KEY);

  await assert.rejects(optIn(phase1), refusedWith('EMAIL_UNAVAILABLE', 503));
  assert.deepEqual(await everythingStored(kv), before);

  miss.show();
  assert.equal((await optIn(phase1)).outcome, 'on');
  assert.deepEqual(await everythingStored(kv), before);
});

test('the opt-in route never uses the identity cache, takes the address only from the verified account, and refuses other methods', async () => {
  let account: Record<string, unknown> | null = { localId: 'welcome-reader', email: 'welcome@example.com', emailVerified: true, displayName: 'Welcome Reader' };
  let lookups = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    lookups += 1;
    return account
      ? new Response(JSON.stringify({ users: [account] }))
      : new Response(JSON.stringify({ error: { message: 'USER_NOT_FOUND' } }), { status: 400 });
  };
  const kv = createMemoryKv();
  const env = identityEnvironment(kv);
  const authorization = `Bearer ${fakeIdToken()}`;
  const call = (method: string, body?: unknown) => handleEmailNotificationRequest(new Request('https://worker.example/notifications/opt-in', {
    method,
    headers: { authorization, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, '/notifications/opt-in');
  const readSettings = () => handleEmailNotificationRequest(new Request('https://worker.example/notifications/preferences', { headers: { authorization } }), env, '/notifications/preferences');

  try {
    await withIdentityCache(async () => {
      await readSettings();
      await readSettings();
      assert.equal(lookups, 1, 'the settings read did not use the identity cache');

      await assert.rejects(call('GET'), refusedWith('EMAIL_METHOD_NOT_ALLOWED', 405));
      await assert.rejects(call('PUT', WELCOME_YES), refusedWith('EMAIL_METHOD_NOT_ALLOWED', 405));
      assert.equal(kv.values.size, 0);
      lookups = 0;

      const answer = await call('POST', { ...WELCOME_YES, email: 'victim@example.com', uid: 'victim', displayName: 'Victim' }) as Awaited<ReturnType<typeof startDigestOptIn>>;
      assert.equal(lookups, 1, 'the opt-in was served from the identity cache');
      assert.deepEqual([answer.outcome, answer.preferences.email], ['created', 'welcome@example.com']);
      const record = await storedRecordOf(kv, 'notification:subscription:welcome-reader');
      assert.deepEqual([record?.uid, record?.email, record?.displayName], ['welcome-reader', 'welcome@example.com', 'Welcome Reader']);
      assert.equal(await storedRecordOf(kv, 'notification:subscription:victim'), null);

      // An address the account never proved.
      account = { localId: 'unproven', email: 'victim@example.com' };
      await assert.rejects(call('POST', WELCOME_YES), refusedWith('EMAIL_ADDRESS_NOT_VERIFIED', 403));
      // Account deletion deleted the Auth account after its purge.
      account = null;
      await assert.rejects(call('POST', WELCOME_YES), refusedWith('EMAIL_AUTH_REQUIRED', 401));
      assert.equal(await storedRecordOf(kv, 'notification:subscription:unproven'), null);
    });
  } finally { globalThis.fetch = originalFetch; }
});

test('phase 1: a welcome yes never writes over a subscriber from before phase 1 whose KV read misses while their object holds reminder consent', async () => {
  const legacy = digestSubscription({ uid: SYNC_READER.uid, email: SYNC_READER.email, unsubscribeToken: 'legacy-token' });
  const kv = createMemoryKv({ [SYNC_READER_KEY]: legacy, 'notification:unsubscribe:legacy-token': SYNC_READER.uid });
  const { phase1 } = twoPhases(kv);
  // Reminder consent is stored at object version 0, beside a KV record no phase 1 save wrote.
  await callSubscriptionObject(kv, SYNC_READER.uid, { action: 'reactivation-on', expectedVersion: 0, expectedConsentRevision: 0, email: SYNC_READER.email, token: 'legacy-token' });
  const before = await everythingStored(kv);
  assert.deepEqual((before.object as { reactivation?: unknown }).reactivation, { email: SYNC_READER.email, token: 'legacy-token' });
  const miss = cachedMissOf(kv, SYNC_READER_KEY);

  await assert.rejects(optIn(phase1), refusedWith('EMAIL_UNAVAILABLE', 503));
  assert.deepEqual(await everythingStored(kv), before);

  miss.show();
  assert.equal((await optIn(phase1)).outcome, 'on');
  assert.deepEqual(await everythingStored(kv), before);
});

for (const phase of DEPLOY_PHASES) {
  test(`${phase}: a switch-off and a new subscribe in Settings between the welcome yes's write and its indexes keep that subscription's record, schedule key and link`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    let saved: Subscription | null | undefined;
    let keyAfterSave: string | undefined;
    const put = kv.put.bind(kv);
    let raced = false;
    kv.put = async (key: string, value: string) => {
      if (!raced) {
        raced = true;
        await switchDigestOff(env);
        await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
        saved = await loadSubscriptionWithState(env, SYNC_READER_KEY);
        keyAfterSave = kv.values.get(SYNC_READER_KEY);
      }
      await put(key, value);
    };

    const answer = await optIn(env);

    assert.ok(raced);
    assert.deepEqual([answer.outcome, answer.preferences.maxPapers], ['on', 10]);
    const kept = await loadSubscriptionWithState(env, SYNC_READER_KEY);
    assert.deepEqual([kept?.unsubscribeToken, kept?.maxPapers, kept?.welcomeConsent], [saved!.unsubscribeToken, 10, undefined]);
    assert.ok(keyAfterSave);
    assert.equal(kv.values.get(SYNC_READER_KEY), keyAfterSave, 'the opt-in wrote over the schedule key of the reader\'s own subscription');
    assert.deepEqual(linkIndexes(kv), [`notification:unsubscribe:${saved!.unsubscribeToken}`]);
  });

  test(`${phase}: the accepted welcome wording stays with the subscription through later saves and goes with it`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    assert.equal((await optIn(env)).outcome, 'created');
    const { unsubscribeToken } = (await objectOf(kv)).subscription!;

    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);
    await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, sync: true, follows: [digestFollow(), digestFollow('A2', 'Grace Hopper')] }), env, SYNC_READER);

    const record = (await objectOf(kv)).subscription!;
    assert.deepEqual(
      [record.welcomeConsent, record.maxPapers, record.follows?.length, record.unsubscribeToken],
      ['topics-from-signup-1', 10, 2, unsubscribeToken],
    );

    await switchDigestOff(env);
    assert.equal((await objectOf(kv)).subscription, null);
    assert.equal([...kv.values.values()].some(value => value.includes('topics-from-signup-1')), false);
  });
}

// The verifier's burst (ENG-215): 25 authenticated requests in a row were all
// served. One account now has ten an hour, reserved in the quota ledger.
test('one account may send ten welcome opt-ins an hour: the next is refused with 429 and decides nothing, and the hour after it is served again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T10:20:00Z') });
  const kv = createMemoryKv();
  const ledger = inMemoryQuotaLedger();
  const env = { ...twoPhases(kv).phase1, REQUEST_QUOTA_LEDGER: ledger.binding };
  const send = (body: unknown = WELCOME_YES, identity = SYNC_READER) => startDigestOptIn(optInPost(body), env, identity);

  // A body the route refuses is not counted.
  for (let index = 0; index < 12; index += 1) await assert.rejects(send({ interests: ['cs.LG'] }), refusedWith('EMAIL_INVALID_REQUEST', 400));
  assert.deepEqual(ledger.calls, []);

  const served: string[] = [];
  for (let index = 0; index < 10; index += 1) served.push((await send()).outcome);
  assert.deepEqual(served, ['created', ...Array.from({ length: 9 }, () => 'on')]);
  const before = await everythingStored(kv);

  for (let index = 0; index < 15; index += 1) await assert.rejects(send(), refusedWith('EMAIL_OPT_IN_RATE_LIMIT', 429));
  assert.deepEqual(await everythingStored(kv), before);

  // The limit is per account, and per hour.
  assert.equal((await send(WELCOME_YES, { uid: 'another-reader', email: 'another@example.com', displayName: '' })).outcome, 'created');
  t.mock.timers.setTime(Date.parse('2026-11-25T11:00:00Z'));
  assert.equal((await send()).outcome, 'on');
});

test('without the quota ledger a welcome opt-in is a retryable 503 and writes nothing', async () => {
  const kv = createMemoryKv();

  await assert.rejects(startDigestOptIn(optInPost(WELCOME_YES), twoPhases(kv).phase2, SYNC_READER), refusedWith('EMAIL_UNAVAILABLE', 503));

  assert.equal((await objectOf(kv)).version, 0);
  assert.equal(kv.values.size, 0);
});

// The security verifier's partial failure (ENG-215): the schedule index landed
// while the link index failed, so Monday's email went out with an unsubscribe
// link that answered 400. The link is written first, and the schedule index
// only once the link is there.
for (const phase of DEPLOY_PHASES) {
  test(`${phase}: a welcome yes whose link index write fails never writes the schedule index, so the schedule cannot reach a reader whose link does not work`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { attempted, restore } = failingIndexPut(kv, 'link');

    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));

    assert.equal(attempted.length, 1, 'a put was made after the link index failed');
    assert.ok(attempted[0].startsWith('notification:unsubscribe:'));
    assert.equal(kv.values.size, 0);
    // The schedule lists keys under this prefix: none, so no email.
    assert.deepEqual((await kv.list({ prefix: 'notification:subscription:' })).keys, []);
    restore();

    assert.equal((await optIn(env)).outcome, 'created');
    const token = (await objectOf(kv)).subscription!.unsubscribeToken;
    assert.deepEqual([...kv.values].sort(), [
      [SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid })],
      [`notification:unsubscribe:${token}`, SYNC_READER.uid],
    ]);
    await unsubscribeWithLink(env, token);
    assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
  });

  test(`${phase}: a welcome yes whose schedule index write fails leaves only the link, and the link already works`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { restore } = failingIndexPut(kv, 'schedule');

    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    restore();

    const token = (await objectOf(kv)).subscription!.unsubscribeToken;
    assert.deepEqual([...kv.values], [[`notification:unsubscribe:${token}`, SYNC_READER.uid]]);
    await unsubscribeWithLink(env, token);
    assert.equal((await objectOf(kv)).subscription, null);
    assert.equal((await optIn(env)).outcome, 'declined');
  });

  test(`${phase}: a sync whose link index write fails does not write the schedule index either, and the next sync writes both`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    assert.equal((await optIn(env)).outcome, 'created');
    // Both indexes are gone, so the sync writes both again.
    await Promise.all([...kv.values.keys()].map(key => kv.delete(key)));
    const { attempted, restore } = failingIndexPut(kv, 'link');

    await assert.rejects(saveSubscription(preferencesPut({ sync: true, enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'] }), env, SYNC_READER), /KV put failed/);

    assert.equal(attempted.includes(SYNC_READER_KEY), false, 'the schedule index was written without its link');
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
    restore();

    await saveSubscription(preferencesPut({ sync: true, enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'] }), env, SYNC_READER);
    const token = (await objectOf(kv)).subscription!.unsubscribeToken;
    assert.deepEqual([...kv.values.keys()].sort(), [SYNC_READER_KEY, `notification:unsubscribe:${token}`]);
  });

  test(`${phase}: a Settings save that keeps the subscription of a welcome yes not yet announced leaves its start for the retry to announce`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { restore } = failingIndexPut(kv, 'schedule');
    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    restore();
    const { unsubscribeToken } = (await objectOf(kv)).subscription!;

    // The reader changes a setting before the app retries the yes.
    await saveSubscription(preferencesPut({ enabled: true, maxPapers: 10, follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'] }), env, SYNC_READER);
    const saved = (await objectOf(kv)) as { version: number; subscription: Subscription | null; unannounced?: string };
    assert.deepEqual([saved.version, saved.subscription?.maxPapers, saved.unannounced], [2, 10, unsubscribeToken]);

    const answers = [await optIn(env), await optIn(env)];
    assert.deepEqual(answers.map(answer => [answer.outcome, answer.preferences.maxPapers]), [['created', 10], ['on', 10]]);
    assert.equal(((await objectOf(kv)) as { unannounced?: string }).unannounced, undefined);
  });

  // `created` is the reader's object's to say, once, whatever KV shows.
  for (const failing of ['notification:unsubscribe:', SYNC_READER_KEY]) {
    test(`${phase}: a welcome yes whose ${failing === SYNC_READER_KEY ? 'schedule' : 'link'} index failed is announced once, by the retry that completes it`, async () => {
      const kv = createMemoryKv();
      const env = twoPhases(kv)[phase];
      const put = kv.put.bind(kv);
      let failed = false;
      kv.put = async (key: string, value: string) => {
        if (!failed && key.startsWith(failing)) {
          failed = true;
          throw new Error('KV put failed');
        }
        await put(key, value);
      };

      await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
      kv.put = put;

      assert.deepEqual([(await optIn(env)).outcome, (await optIn(env)).outcome, (await optIn(env)).outcome], ['created', 'on', 'on']);
      assert.equal(kv.values.size, 2);
    });
  }

  test(`${phase}: a KV read that misses the schedule index of a started subscription does not announce it again`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    assert.equal((await optIn(env)).outcome, 'created');
    const record = (await objectOf(kv)).subscription;
    // Another location has not seen the key yet.
    const miss = cachedMissOf(kv, SYNC_READER_KEY);

    assert.deepEqual([(await optIn(env)).outcome, (await optIn(env)).outcome], ['on', 'on']);

    miss.show();
    assert.deepEqual((await objectOf(kv)).subscription, record);
    assert.equal(kv.values.size, 2);
  });

  test(`${phase}: two retries of a welcome yes whose index failed announce it once between them`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { restore } = failingIndexPut(kv, 'schedule');
    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    restore();

    // Both read the creation as unannounced before either has completed it.
    const answers = await Promise.all([optIn(env), optIn(env)]);

    assert.deepEqual(answers.map(answer => answer.outcome).sort(), ['created', 'on']);
    assert.equal((await optIn(env)).outcome, 'on');
  });

  test(`${phase}: a sync that restores the indexes of an unannounced welcome yes does not announce it, and the retry of the yes still does`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { restore } = failingIndexPut(kv, 'schedule');
    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    restore();

    // The reader's app opens and syncs before the yes is retried.
    await saveSubscription(preferencesPut({ sync: true, enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG', 'stat.ML'] }), env, SYNC_READER);
    assert.equal(kv.values.has(SYNC_READER_KEY), true, 'the sync did not restore the schedule index');

    assert.deepEqual([(await optIn(env)).outcome, (await optIn(env)).outcome], ['created', 'on']);
  });

  test(`${phase}: a welcome yes cancelled before it was announced is never announced`, async () => {
    const kv = createMemoryKv();
    const env = twoPhases(kv)[phase];
    const { restore } = failingIndexPut(kv, 'schedule');
    await assert.rejects(optIn(env), refusedWith('EMAIL_UNAVAILABLE', 503));
    restore();

    await switchDigestOff(env);
    assert.equal((await optIn(env)).outcome, 'declined');
    // The reader subscribes again in Settings: that is not the welcome's start.
    await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
    assert.equal((await optIn(env)).outcome, 'on');
    assert.equal(((await objectOf(kv)) as { unannounced?: string }).unannounced, undefined);
  });
}

test('the object announces the start of a welcome subscription once, and only while it holds that subscription', async () => {
  const kv = createMemoryKv();
  const stores = subscriptionsFor(kv)!;
  const asker = (uid: string) => async (payload: unknown) => {
    const response = await stores.get(stores.idFromName(uid)).fetch('https://papertok.internal/email-subscription', { method: 'POST', body: JSON.stringify(payload) });
    return { status: response.status, ...(await response.json<{ unannounced?: string; announced?: boolean; resident?: boolean }>()) };
  };
  const ask = asker('welcome-reader');
  const record = (unsubscribeToken: string, maxPapers = 5) => ({ uid: 'welcome-reader', unsubscribeToken, enabled: true, maxPapers });
  assert.equal((await ask({ action: 'read' })).resident, undefined);
  await ask({ action: 'write', expectedVersion: 0, subscription: record('tok-1'), welcome: true });
  assert.deepEqual([(await ask({ action: 'read' })).unannounced, (await ask({ action: 'read' })).resident], ['tok-1', true]);

  assert.equal((await ask({ action: 'announce' })).status, 400);
  assert.equal((await ask({ action: 'announce', token: 'tok-other' })).announced, false);
  // A save that keeps the subscription keeps its start unannounced.
  await ask({ action: 'write', expectedVersion: 1, subscription: record('tok-1', 10) });
  assert.equal((await ask({ action: 'read' })).unannounced, 'tok-1');

  assert.deepEqual([(await ask({ action: 'announce', token: 'tok-1' })).announced, (await ask({ action: 'announce', token: 'tok-1' })).announced], [true, false]);
  assert.equal((await ask({ action: 'read' })).unannounced, undefined);

  // A subscription Settings started is never one to announce, and the reader stays in the object.
  await ask({ action: 'write', expectedVersion: 2, subscription: null });
  assert.equal((await ask({ action: 'read' })).resident, true);
  await ask({ action: 'write', expectedVersion: 3, subscription: record('tok-2') });
  assert.equal((await ask({ action: 'announce', token: 'tok-2' })).announced, false);

  // A record another write put there (Settings in phase 2) does not make its reader a resident.
  const moved = asker('moved-reader');
  await moved({ action: 'write', expectedVersion: 0, subscription: { uid: 'moved-reader', unsubscribeToken: 'tok-5', enabled: true } });
  assert.deepEqual([(await moved({ action: 'read' })).resident, (await moved({ action: 'read' })).unannounced], [undefined, undefined]);

  // A start cancelled before it was announced has nothing to announce, however it was cancelled.
  for (const [uid, cancel] of [['deleted-reader', { action: 'write', expectedVersion: 1, subscription: null }], ['closed-reader', { action: 'mark', migratable: false }]] as const) {
    const other = asker(uid);
    await other({ action: 'write', expectedVersion: 0, subscription: { uid, unsubscribeToken: 'tok-9', enabled: true }, welcome: true });
    await other(cancel);
    assert.deepEqual([(await other({ action: 'announce', token: 'tok-9' })).announced, (await other({ action: 'read' })).unannounced], [false, undefined]);
  }
});

test('phase 1: a reader the welcome yes subscribed stays in their object when they subscribe again, so their schedule key never holds a record', async () => {
  const kv = createMemoryKv();
  const { phase1: env } = twoPhases(kv);
  assert.equal((await optIn(env)).outcome, 'created');
  await switchDigestOff(env);

  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 10 }), env, SYNC_READER);

  const { subscription } = await objectOf(kv);
  assert.deepEqual([subscription?.maxPapers, subscription?.email], [10, SYNC_READER.email]);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.deepEqual(keysWithAddress(kv), []);
  assert.equal((await loadSubscriptionWithState(env, SYNC_READER_KEY))?.maxPapers, 10);
  await unsubscribeWithLink(env, subscription!.unsubscribeToken);
  assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);

  // A reader whose record never lived in their object is still written to KV in phase 1.
  const other = { uid: 'kv-reader', email: 'kv-reader@example.com', displayName: '' };
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, other);
  assert.equal((await kv.get<Subscription>('notification:subscription:kv-reader', 'json'))?.email, other.email);
});

for (const phase of DEPLOY_PHASES) {
  test(`${phase}: the schedule removes the index a late write left for a reader whose object holds no subscription`, async () => {
    const kv = createMemoryKv();
    const phaseEnv = twoPhases(kv)[phase];
    assert.equal((await optIn(phaseEnv)).outcome, 'created');
    await switchDigestOff(phaseEnv);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
    // The abandoned put of the welcome yes lands after the Off.
    await kv.put(SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid }));
    const env = { ...emailEnvironment(kv), EMAIL_SUBSCRIPTIONS: phaseEnv.EMAIL_SUBSCRIPTIONS, EMAIL_SUBSCRIPTION_SOURCE: phaseEnv.EMAIL_SUBSCRIPTION_SOURCE };

    await withDigestUpstream((url) => { throw new Error(`Unexpected request: ${url}`); }, async () => {
      const summary = await runEmailNotificationSchedule(env, INTEREST_NOW);
      assert.deepEqual([summary.scanned, summary.sent, summary.failed], [1, 0, 0]);
    });

    assert.equal(kv.values.has(SYNC_READER_KEY), false, 'the index of a reader with no subscription stayed on the schedule');
    assert.equal((await objectOf(kv)).subscription, null);
  });
}

// The outside verifier's double fault (ENG-215, round 5): the welcome yes's
// schedule index lands after the reader turned the email off, and their new
// subscription in Settings fails to write its link index. The old index lets
// the schedule find the new subscription, so the email must not go out with a
// link that answers 400: it repairs the index first, or waits.
const LINK_TOKEN = /notifications\/unsubscribe\?token=([A-Za-z0-9]+)/;
for (const phase of DEPLOY_PHASES) {
  test(`${phase}: after a late schedule index and a new subscription whose link failed to write, the schedule sends only with a working unsubscribe link`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: INTEREST_NOW - 3 * 24 * 60 * 60 * 1000 });
    const kv = createMemoryKv();
    const phaseEnv = twoPhases(kv)[phase];
    const welcome = heldIndexPut(kv, 'schedule');
    const yes = optIn(phaseEnv, { consent: DIGEST_CONSENT_FROM_SIGNUP, interests: ['cs.LG'] }).then(answer => answer, (error: unknown) => error);
    await welcome.held;
    t.mock.timers.tick(10_000);
    assert.ok(refusedWith('EMAIL_UNAVAILABLE', 503)(await yes));
    await switchDigestOff(phaseEnv);
    // The welcome yes's schedule index lands after the Off.
    await welcome.release();
    welcome.restore();
    assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
    // The reader subscribes again in Settings, and the new link index fails to write.
    const brokenSave = failingIndexPut(kv, 'link');
    await assert.rejects(saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG'] }), phaseEnv, SYNC_READER), /KV put failed/);
    brokenSave.restore();
    const token = (await objectOf(kv)).subscription!.unsubscribeToken!;
    assert.equal(kv.values.has(`notification:unsubscribe:${token}`), false);
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: INTEREST_NOW });
    const env = {
      ...emailEnvironment(kv),
      ...interestCorpus([{ lane: 'cs.LG', id: 'lg-cited', published: '2026-08-07T00:00:00.000Z', citationCount: 9 }]),
      EMAIL_SUBSCRIPTIONS: phaseEnv.EMAIL_SUBSCRIPTIONS,
      EMAIL_SUBSCRIPTION_SOURCE: phaseEnv.EMAIL_SUBSCRIPTION_SOURCE,
    };

    await withDigestUpstream(url => { throw new Error(`Unexpected request: ${url}`); }, async (upstream) => {
      // KV cannot write the link index at the first window either: nothing is sent.
      const brokenSend = failingIndexPut(kv, 'link', 2);
      const postponed = await runEmailNotificationSchedule(env, INTEREST_NOW);
      brokenSend.restore();
      assert.deepEqual([postponed.sent, postponed.failed, postponed.failureCodes.EMAIL_UNSUBSCRIBE_LINK_UNAVAILABLE], [0, 1, 1]);
      assert.equal(upstream.emailsTo[SYNC_READER.email], undefined);

      // The window that retries a failure repairs the index and sends.
      t.mock.timers.setTime(INTEREST_NOW + 40 * 60 * 1000);
      const sent = await runEmailNotificationSchedule(env, INTEREST_NOW + 40 * 60 * 1000);
      assert.deepEqual([sent.sent, sent.failed], [1, 0]);
      const email = upstream.emailsTo[SYNC_READER.email];
      assert.equal(email.text.match(LINK_TOKEN)?.[1], token);
    });
    assert.equal(kv.values.get(`notification:unsubscribe:${token}`), SYNC_READER.uid);
    // The email's link unsubscribes the reader.
    await unsubscribeWithLink(env, token);
    assert.equal((await objectOf(kv)).subscription, null);
    assert.equal(await loadSubscriptionWithState(env, SYNC_READER_KEY), null);
  });
}

for (const change of ['a switch-off', 'a save that keeps the subscription'] as const) {
  test(`a send cancelled by ${change} after its draft ${change === 'a switch-off' ? 'removes the link index it had to write' : 'keeps the link index the subscription still uses'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: INTEREST_NOW });
    const kv = createMemoryKv();
    const { phase2: phaseEnv } = twoPhases(kv);
    await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG'] }), phaseEnv, SYNC_READER);
    const { unsubscribeToken } = (await objectOf(kv)).subscription!;
    const linkKey = `notification:unsubscribe:${unsubscribeToken}`;
    // Lost, so the last check has to write it.
    await kv.delete(linkKey);
    const env = {
      ...emailEnvironment(kv),
      ...interestCorpus([{ lane: 'cs.LG', id: 'lg-cited', published: '2026-08-07T00:00:00.000Z', citationCount: 9 }]),
      EMAIL_SUBSCRIPTION_SOURCE: phaseEnv.EMAIL_SUBSCRIPTION_SOURCE,
    };
    // The change lands between the last check's link write and its object read.
    const stores = interceptedStores(phaseEnv.EMAIL_SUBSCRIPTIONS, payload => payload.action === 'read' && kv.values.has(linkKey), async () => {
      if (change === 'a switch-off') await switchDigestOff(phaseEnv);
      else await saveSubscription(preferencesPut({ enabled: true, maxPapers: 10, follows: [], previewItems: [], interests: ['cs.LG'] }), phaseEnv, SYNC_READER);
    });

    await withDigestUpstream(url => { throw new Error(`Unexpected request: ${url}`); }, async (upstream) => {
      await runEmailNotificationSchedule({ ...env, EMAIL_SUBSCRIPTIONS: stores }, INTEREST_NOW);
      assert.equal(upstream.emailsTo[SYNC_READER.email], undefined);
    });

    assert.ok(stores.intercepted);
    if (change === 'a switch-off') {
      assert.equal(kv.values.has(linkKey), false, 'the index written for a cancelled subscription stayed');
    } else {
      assert.equal((await objectOf(kv)).subscription!.unsubscribeToken, unsubscribeToken);
      assert.equal(kv.values.get(linkKey), SYNC_READER.uid, 'the index of the subscription that is still on was removed');
    }
  });
}

test('every unsubscribe-link index is written with an expiry: by the opt-in, by a save and before each email', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: INTEREST_NOW - 3 * 24 * 60 * 60 * 1000 });
  const kv = createMemoryKv();
  const expiries: unknown[] = [];
  const put = kv.put.bind(kv);
  kv.put = async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key.startsWith('notification:unsubscribe:')) expiries.push(options?.expirationTtl);
    await put(key, value, options);
  };
  const { phase1: phaseEnv } = twoPhases(kv);
  assert.equal((await optIn(phaseEnv, { consent: DIGEST_CONSENT_FROM_SIGNUP, interests: ['cs.LG'] })).outcome, 'created');
  await switchDigestOff(phaseEnv);
  await saveSubscription(preferencesPut({ enabled: true, maxPapers: 5, follows: [], previewItems: [], interests: ['cs.LG'] }), phaseEnv, SYNC_READER);
  t.mock.timers.setTime(INTEREST_NOW);
  const env = {
    ...emailEnvironment(kv),
    ...interestCorpus([{ lane: 'cs.LG', id: 'lg-cited', published: '2026-08-07T00:00:00.000Z', citationCount: 9 }]),
    EMAIL_SUBSCRIPTIONS: phaseEnv.EMAIL_SUBSCRIPTIONS,
    EMAIL_SUBSCRIPTION_SOURCE: phaseEnv.EMAIL_SUBSCRIPTION_SOURCE,
  };
  await withDigestUpstream(url => { throw new Error(`Unexpected request: ${url}`); }, async () => {
    assert.equal((await runEmailNotificationSchedule(env, INTEREST_NOW)).sent, 1);
  });

  // 120 days, as privacy.html says.
  assert.deepEqual(expiries, [120 * 24 * 60 * 60, 120 * 24 * 60 * 60, 120 * 24 * 60 * 60]);
});

test('once the sign-in account is deleted its object is set to delete everything it holds 30 days later, and neither a second call nor a purge moves that day', async (t) => {
  const deletedAt = Date.parse('2026-11-25T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: deletedAt });
  const kv = createMemoryKv();
  const env = twoPhases(kv).phase1;
  const stores = subscriptionsFor(kv) as ReturnType<typeof inMemorySubscriptionStores>;
  assert.equal((await optIn(env)).outcome, 'created');

  // The purge alone, as before the Auth delete, which can still be refused: the object stays.
  await purgeEmailSubscription(env, SYNC_READER.uid);
  assert.equal(stores.visitState(SYNC_READER.uid).alarm, null);
  await endEmailSubscription(env, SYNC_READER.uid);
  const ends = deletedAt + 30 * 24 * 60 * 60 * 1000;
  assert.equal(stores.visitState(SYNC_READER.uid).alarm, ends);
  // Again a minute later, and the purge after the Auth delete, which closes the object again.
  t.mock.timers.setTime(deletedAt + 60_000);
  await endEmailSubscription(env, SYNC_READER.uid);
  await purgeEmailSubscription(env, SYNC_READER.uid);
  assert.equal(stores.visitState(SYNC_READER.uid).alarm, ends);
  const kept = await objectOf(kv) as { version: number; migratable: boolean; resident?: boolean };
  assert.deepEqual([kept.migratable, kept.resident], [false, true]);
  assert.ok(kept.version > 0);

  // An alarm that fires early changes nothing and is set again.
  t.mock.timers.setTime(ends - 60_000);
  await stores.runAlarm(SYNC_READER.uid);
  assert.deepEqual(await objectOf(kv), kept);
  assert.equal(stores.visitState(SYNC_READER.uid).alarm, ends);

  t.mock.timers.setTime(ends);
  await stores.runAlarm(SYNC_READER.uid);
  const ended = await objectOf(kv) as { version: number; subscription: unknown; migratable: boolean; cancelledAt: number; resident?: boolean };
  assert.deepEqual([ended.version, ended.subscription, ended.migratable, ended.cancelledAt, ended.resident], [0, null, true, 0, undefined]);
  assert.equal(stores.visitState(SYNC_READER.uid).alarm, null);
  assert.equal(kv.values.size, 0);
});

test('a deleted account\'s object waits for its cleanup journal before it ends, a day at a time and for at most 30 more days', async (t) => {
  const deletedAt = Date.parse('2026-11-25T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: deletedAt });
  const kv = createMemoryKv();
  const stores = subscriptionsFor(kv) as ReturnType<typeof inMemorySubscriptionStores>;
  const ask = (payload: unknown) => callSubscriptionObject(kv, 'journal-reader', payload) as Promise<{ version: number; cleanup?: Array<{ at: number }> }>;
  await ask({ action: 'write', expectedVersion: 0, subscription: { uid: 'journal-reader', unsubscribeToken: 'tok-1', stateId: 'state-1', enabled: true } });
  // A cancellation whose KV deletions have not been confirmed.
  const { cleanup } = await ask({ action: 'write', expectedVersion: 1, subscription: null });
  assert.equal(cleanup?.length, 1);
  await ask({ action: 'forget' });

  const ends = deletedAt + 30 * 24 * 60 * 60 * 1000;
  t.mock.timers.setTime(ends);
  await stores.runAlarm('journal-reader');
  assert.equal((await ask({ action: 'read' })).version, 2);
  assert.equal(stores.visitState('journal-reader').alarm, ends + 24 * 60 * 60 * 1000);

  await ask({ action: 'read', ack: cleanup.map(entry => entry.at) });
  t.mock.timers.setTime(ends + 24 * 60 * 60 * 1000);
  await stores.runAlarm('journal-reader');
  assert.deepEqual(await ask({ action: 'read' }), { version: 0, subscription: null, migratable: true, cancelledAt: 0, consentRevision: 0 });

  // An entry still pending 30 days after the end date does not hold the object any longer.
  await ask({ action: 'write', expectedVersion: 0, subscription: { uid: 'journal-reader', unsubscribeToken: 'tok-2', stateId: 'state-2', enabled: true } });
  await ask({ action: 'write', expectedVersion: 1, subscription: null });
  await ask({ action: 'forget' });
  const later = ends + 24 * 60 * 60 * 1000 + 30 * 24 * 60 * 60 * 1000;
  t.mock.timers.setTime(later + 29 * 24 * 60 * 60 * 1000);
  await stores.runAlarm('journal-reader');
  assert.equal((await ask({ action: 'read' })).version, 2);
  t.mock.timers.setTime(later + 30 * 24 * 60 * 60 * 1000);
  await stores.runAlarm('journal-reader');
  assert.equal((await ask({ action: 'read' })).version, 0);
});

// The security verifier's P3 (ENG-215, round 5): the opt-in's cleanup deletes
// keys it wrote a moment before, and KV refuses a second write to one key
// within a second.
for (const failures of [1, 2] as const) {
  test(`an opt-in cancelled before the object confirmed it answers declined when removing its link index fails ${failures === 1 ? 'once' : 'twice'}, and still removes its schedule index`, async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, 'warn', (...parts: unknown[]) => { warnings.push(parts.map(String).join(' ')); });
    const kv = createMemoryKv();
    const env = twoPhases(kv).phase1;
    let failing = 0;
    const remove = kv.delete.bind(kv);
    kv.delete = async (key: string) => {
      if (failing > 0 && key.startsWith('notification:unsubscribe:')) {
        failing -= 1;
        throw new Error(`KV DELETE failed: 429 Too Many Requests for ${key} of ${SYNC_READER.uid}`);
      }
      await remove(key);
    };
    // The Off lands as the opt-in writes its indexes, which then land after it.
    const put = kv.put.bind(kv);
    let raced = false;
    kv.put = async (key: string, value: string) => {
      if (!raced) {
        raced = true;
        await switchDigestOff(env);
        failing = failures;
      }
      await put(key, value);
    };

    const answer = await optIn(env);

    assert.ok(raced);
    assert.equal(answer.outcome, 'declined');
    assert.equal(kv.values.has(SYNC_READER_KEY), false, 'the schedule index stayed');
    // Retried once after a second; a second failure leaves the index to expire.
    assert.equal(linkIndexes(kv).length, failures === 1 ? 0 : 1);
    // The log says it failed and names neither the key, its token nor the account.
    assert.deepEqual(warnings, failures === 1 ? [] : ['Could not remove an index the opt-in wrote Error']);
  });
}

// The outside verifier's P2 (ENG-215, round 5). "Send test" saves first, which
// writes the link index, and KV refuses another write to that key within a second.
function refusingLinkWritesWithinASecond(kv: KVNamespace) {
  const put = kv.put.bind(kv) as (key: string, value: string, options?: unknown) => Promise<void>;
  const last = new Map<string, number>();
  const refusals = { count: 0, first: () => {} };
  kv.put = (async (key: string, value: string, options?: unknown) => {
    if (key.startsWith('notification:unsubscribe:')) {
      if (performance.now() - (last.get(key) ?? -Infinity) < 1_000) {
        refusals.count += 1;
        refusals.first();
        throw new Error('KV PUT failed: 429 Too Many Requests');
      }
      last.set(key, performance.now());
    }
    await put(key, value, options);
  }) as typeof kv.put;
  return refusals;
}

for (const source of ['kv', 'object']) {
  test(`a test email sent right after the save that wrote its link index waits out the second in which KV refuses that key (${source})`, async (t) => {
    const h = testEmailHarness(t);
    h.env.EMAIL_SUBSCRIPTION_SOURCE = source;
    const refusals = refusingLinkWritesWithinASecond(h.env.NOTIFICATION_STORE!);
    await h.subscribe();

    assert.equal((await h.sendTest()).ok, true);

    assert.deepEqual([refusals.count, h.calls.resend], [1, 1]);
  });

  for (const decision of ['an Off', 'an Off and a new On'] as const) {
    test(`${decision} saved while a test email waits for its link write cancels the email, and the link index written after it does not stay (${source})`, async (t) => {
      const h = testEmailHarness(t);
      h.env.EMAIL_SUBSCRIPTION_SOURCE = source;
      const kv = h.env.NOTIFICATION_STORE!;
      const links = async () => (await kv.list({ prefix: 'notification:unsubscribe:' })).keys.map(key => key.name);
      const refusals = refusingLinkWritesWithinASecond(kv);
      await h.subscribe();
      const [first] = await links();
      const refused = new Promise<void>((resolve) => { refusals.first = resolve; });

      const sending = h.sendTest().then(() => null, (error: unknown) => error);
      await refused;
      await h.unsubscribe();
      if (decision !== 'an Off') await h.subscribe();
      const decided = await links();
      assert.equal(decided.length, decision === 'an Off' ? 0 : 1);

      assert.ok(refusedWith('EMAIL_SUBSCRIPTION_REQUIRED', 409)(await sending));
      assert.equal(h.calls.resend, 0);
      assert.ok(first && !decided.includes(first));
      assert.deepEqual(await links(), decided);
    });
  }
}

// Every KV key that holds or points at a subscription expires unless the
// schedule renews it while the subscription is active.
const KEY_TTL_SECONDS = 120 * 24 * 60 * 60;
const RENEWAL_WINDOW = '2026-08-10T08:00:00.000Z';
const daysAfterWindow = (days: number) => Math.floor(Date.parse(RENEWAL_WINDOW) / 1000) + days * 24 * 60 * 60;

async function subscribedReader(kv: ReturnType<typeof createMemoryKv>, env: WorkerEnv) {
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), env, SYNC_READER);
  const token = (await loadSubscriptionWithState(env, SYNC_READER_KEY))!.unsubscribeToken!;
  return `notification:unsubscribe:${token}`;
}

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? 1 : 2}: a save writes the schedule key and the unsubscribe link with an expiry`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const linkKey = await subscribedReader(kv, source === 'kv' ? phase1 : phase2);
    assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
    assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
  });

  test(`phase ${source === 'kv' ? 1 : 2}: the schedule renews an active reader's keys once less than 90 days are left, not before`, async (t) => {
    t.after(stubFetch(jsonResponse(503, {})));
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    const linkKey = await subscribedReader(kv, env);
    const value = kv.values.get(SYNC_READER_KEY);
    for (const key of [SYNC_READER_KEY, linkKey]) kv.expirations.set(key, daysAfterWindow(91));
    await windowIn(kv, env, RENEWAL_WINDOW);
    assert.deepEqual([kv.expirations.get(SYNC_READER_KEY), kv.expirations.get(linkKey)], [daysAfterWindow(91), daysAfterWindow(91)]);

    for (const key of [SYNC_READER_KEY, linkKey]) kv.expirations.set(key, daysAfterWindow(89));
    await windowIn(kv, env, RENEWAL_WINDOW);
    for (const key of [SYNC_READER_KEY, linkKey]) {
      assert.notEqual(kv.expirations.get(key), daysAfterWindow(89));
      assert.equal(kv.ttls.get(key), KEY_TTL_SECONDS);
    }
    assert.equal(kv.values.get(SYNC_READER_KEY), value);
    assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
  });
}

test('phase 1: keys written before they expired get an expiry in the next window, and so do unsubscribe links that point at no subscription', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const orphan = 'notification:unsubscribe:from-an-older-worker';
  kv.values.set(orphan, 'gone-reader');
  for (const key of [SYNC_READER_KEY, linkKey]) {
    kv.expirations.delete(key);
    kv.ttls.delete(key);
  }
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  for (const key of [SYNC_READER_KEY, linkKey, orphan]) assert.equal(kv.ttls.get(key), KEY_TTL_SECONDS, key);
  assert.equal(kv.values.get(orphan), 'gone-reader');
  assert.equal(kv.values.get('notification:schedule:link-expiry-sweep'), `done:${Date.parse(RENEWAL_WINDOW)}`);
});

test('phase 1: a Settings save whose record write lands after an account deletion leaves a record that expires, and the schedule never renews it', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  await subscribedReader(kv, phase1);
  const write = kv.put.bind(kv);
  let deleted = false;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY && !deleted) {
      deleted = true;
      await purgeEmailSubscription(phase1, SYNC_READER.uid);
    }
    return write(key, value, options);
  }) as typeof kv.put;
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 6 }), phase1, SYNC_READER);
  kv.put = write;
  assert.equal(deleted, true);
  // The write in flight put the record, address included, back after the purge.
  assert.deepEqual(keysWithAddress(kv), [SYNC_READER_KEY]);
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);

  kv.expirations.set(SYNC_READER_KEY, daysAfterWindow(10));
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.equal(kv.expirations.get(SYNC_READER_KEY), daysAfterWindow(10));
});

test('phase 1: an unsubscribe that lands while the schedule renews a record has the record and its link deleted again', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  for (const key of [SYNC_READER_KEY, linkKey]) kv.expirations.set(key, daysAfterWindow(30));
  const write = kv.put.bind(kv);
  let unsubscribed = false;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY && !unsubscribed) {
      unsubscribed = true;
      assert.equal((await postLink(phase1, linkKey.replace('notification:unsubscribe:', ''))).status, 200);
      assert.equal(kv.values.has(SYNC_READER_KEY), false);
    }
    return write(key, value, options);
  }) as typeof kv.put;
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.equal(unsubscribed, true);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.equal(kv.values.has(linkKey), false);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('phase 1: the schedule index of a reader the welcome subscribed expires, is renewed while they stay subscribed, and is not once a cancellation kept it for its cleanup journal', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  assert.equal((await optIn(phase1)).outcome, 'created');
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);

  kv.expirations.set(SYNC_READER_KEY, daysAfterWindow(30));
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.notEqual(kv.expirations.get(SYNC_READER_KEY), daysAfterWindow(30));

  // Every KV delete fails, so the switch-off keeps the index for its journal.
  const remove = kv.delete.bind(kv);
  kv.delete = async () => { throw new Error('KV DELETE failed: 503'); };
  await switchDigestOff(phase1).catch(() => undefined);
  assert.notDeepEqual(await journalOf(kv), []);
  assert.equal(kv.values.has(SYNC_READER_KEY), true);
  kv.expirations.set(SYNC_READER_KEY, daysAfterWindow(30));
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  kv.delete = remove;
  assert.equal(kv.expirations.get(SYNC_READER_KEY), daysAfterWindow(30));
});

test('phase 1: when removing an index left for a welcome reader who switched off fails, the window still gives that index an expiry, and the next window removes it', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  assert.equal((await optIn(phase1)).outcome, 'created');
  await switchDigestOff(phase1);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  // An index write that landed after the switch-off, from a Worker before keys expired.
  kv.values.set(SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid }));
  kv.expirations.delete(SYNC_READER_KEY);
  kv.ttls.delete(SYNC_READER_KEY);

  const remove = kv.delete.bind(kv);
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) throw new Error('KV DELETE failed: 503');
    return remove(key);
  };
  const failed = await windowIn(kv, phase1, RENEWAL_WINDOW);
  kv.delete = remove;
  assert.equal(failed.failed, 1);
  // Renewal runs in `finally`, after the failed cleanup.
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);

  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
});

test('phase 1: a cancelled record a cached read returns without an expiry is deleted, not written back', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const copy = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await postLink(phase1, linkKey.replace('notification:unsubscribe:', ''))).status, 200);
  // The copy a Worker from before keys expired left, or a cached read returns.
  kv.values.set(SYNC_READER_KEY, copy);
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('phase 2: the schedule key of a moved reader that still holds the record is renewed as the index', async (t) => {
  t.after(stubFetch(jsonResponse(503, {})));
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await subscribedReader(kv, phase1);
  const record = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
  // The move's index write failed: the key still holds the record.
  kv.values.set(SYNC_READER_KEY, record);
  kv.expirations.set(SYNC_READER_KEY, daysAfterWindow(30));
  await windowIn(kv, phase2, RENEWAL_WINDOW);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('the schedule renews at most 60 readers a window, and the next window renews the rest', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const readers = Array.from({ length: 61 }, (_, index) => ({ uid: `reader-${String(index).padStart(2, '0')}`, email: `r${index}@example.com`, displayName: 'Reader' }));
  for (const reader of readers) await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, reader);
  const keys = readers.map(reader => `notification:subscription:${reader.uid}`);
  keys.forEach((key) => { kv.expirations.delete(key); kv.ttls.delete(key); });
  // A Thursday window: the readers are read and nothing is due.
  await windowIn(kv, phase1, '2026-11-05T07:00:00.000Z');
  assert.equal(keys.filter(key => kv.ttls.has(key)).length, 60);
  await windowIn(kv, phase1, '2026-11-05T07:20:00.000Z');
  assert.equal(keys.filter(key => kv.ttls.has(key)).length, 61);
});

test('the link sweep gives 100 links an expiry a window, then rests a month and starts again', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const links = Array.from({ length: 101 }, (_, index) => `notification:unsubscribe:old-${String(index).padStart(3, '0')}`);
  links.forEach(key => kv.values.set(key, 'gone-reader'));
  const sweep = 'notification:schedule:link-expiry-sweep';
  await windowIn(kv, phase1, RENEWAL_WINDOW);
  assert.equal(links.filter(key => kv.ttls.has(key)).length, 100);
  assert.equal(kv.values.get(sweep)?.startsWith('done:'), false);
  await windowIn(kv, phase1, '2026-08-10T08:20:00.000Z');
  assert.equal(links.filter(key => kv.ttls.has(key)).length, 101);
  assert.equal(kv.values.get(sweep), `done:${Date.parse('2026-08-10T08:20:00.000Z')}`);

  // A link a Worker from before this one writes after a rollback.
  kv.values.set('notification:unsubscribe:after-rollback', 'reader');
  await windowIn(kv, phase1, '2026-09-08T08:00:00.000Z');
  assert.equal(kv.ttls.has('notification:unsubscribe:after-rollback'), false);
  await windowIn(kv, phase1, '2026-09-10T08:00:00.000Z');
  assert.equal(kv.ttls.get('notification:unsubscribe:after-rollback'), KEY_TTL_SECONDS);

  // A cursor KV no longer accepts starts the sweep again.
  kv.values.set(sweep, 'stale-cursor');
  const list = kv.list.bind(kv);
  kv.list = (async (options: { prefix?: string; cursor?: string }) => {
    if (options?.cursor === 'stale-cursor') throw new Error('KV LIST failed: invalid cursor');
    return list(options);
  });
  await windowIn(kv, phase1, '2026-09-10T08:20:00.000Z');
  assert.equal(kv.values.has(sweep), false);
});

async function settleTickingTimers<T>(t: TestContext, run: Promise<T>) {
  let settled = false;
  const tracked = run.finally(() => { settled = true; });
  while (!settled) {
    await new Promise(resolve => { setImmediate(resolve); });
    t.mock.timers.tick(1000);
  }
  return tracked;
}

const QUIET_WINDOW = '2026-11-05T07:00:00.000Z';
const daysAfterQuietWindow = (days: number) => Math.floor(Date.parse(QUIET_WINDOW) / 1000) + days * 24 * 60 * 60;

test('phase 1 after a rollback: a moved subscriber keeps their schedule key as the index when it had no expiry', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const record = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
  // Stale KV record from before the move (or a failed move index write) without an expiry.
  kv.values.set(SYNC_READER_KEY, record);
  for (const key of [SYNC_READER_KEY, linkKey]) {
    kv.expirations.delete(key);
    kv.ttls.delete(key);
  }

  await windowIn(kv, phase1, QUIET_WINDOW);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
  assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
  assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
  assert.deepEqual(keysWithAddress(kv), []);
  assert.equal((await loadSubscriptionWithState(phase1, SYNC_READER_KEY))?.enabled, true);
});

test('phase 1 after a rollback: a moved subscriber with less than 90 days left is renewed as the index instead of starving', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const record = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
  kv.values.set(SYNC_READER_KEY, record);
  for (const key of [SYNC_READER_KEY, linkKey]) {
    kv.expirations.set(key, daysAfterQuietWindow(30));
    kv.ttls.delete(key);
  }

  await windowIn(kv, phase1, QUIET_WINDOW);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.notEqual(kv.expirations.get(SYNC_READER_KEY), daysAfterQuietWindow(30));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
  assert.notEqual(kv.expirations.get(linkKey), daysAfterQuietWindow(30));
  assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('phase 1 to phase 2 overlap: moving a subscriber into the object during a phase 1 renewal keeps both keys', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  for (const key of [SYNC_READER_KEY, linkKey]) kv.expirations.set(key, daysAfterQuietWindow(30));

  const write = kv.put.bind(kv);
  let moved = false;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY && !moved) {
      moved = true;
      assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
    }
    return write(key, value, options);
  }) as typeof kv.put;

  await windowIn(kv, phase1, QUIET_WINDOW);
  kv.put = write;
  assert.equal(moved, true);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
  assert.deepEqual(keysWithAddress(kv), []);
  assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
});

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? 1 : 2}: renewal writes the unsubscribe link before the schedule key, so a failed link write leaves the schedule key due in the next window`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    const linkKey = await subscribedReader(kv, env);
    for (const key of [SYNC_READER_KEY, linkKey]) kv.expirations.set(key, daysAfterQuietWindow(30));

    const write = kv.put.bind(kv);
    const order: string[] = [];
    let failLink = true;
    kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
      if (key === SYNC_READER_KEY || key === linkKey) order.push(key);
      if (key === linkKey && failLink) throw new Error('KV PUT failed: 503');
      return write(key, value, options);
    }) as typeof kv.put;

    await windowIn(kv, env, QUIET_WINDOW);
    assert.deepEqual(order, [linkKey]);
    assert.equal(kv.expirations.get(SYNC_READER_KEY), daysAfterQuietWindow(30));
    assert.equal(kv.expirations.get(linkKey), daysAfterQuietWindow(30));

    order.length = 0;
    failLink = false;
    await windowIn(kv, env, '2026-11-05T07:20:00.000Z');
    kv.put = write;
    assert.deepEqual(order, [linkKey, SYNC_READER_KEY]);
    assert.notEqual(kv.expirations.get(SYNC_READER_KEY), daysAfterQuietWindow(30));
    assert.notEqual(kv.expirations.get(linkKey), daysAfterQuietWindow(30));
    assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
    assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
  });

  test(`phase ${source === 'kv' ? 1 : 2}: renewal restores a missing unsubscribe link for a live subscriber, and still deletes it if a cancellation lands in between`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    const linkKey = await subscribedReader(kv, env);
    const token = linkKey.replace('notification:unsubscribe:', '');

    // Link expired or its earlier save write failed.
    kv.values.delete(linkKey);
    kv.expirations.delete(linkKey);
    kv.ttls.delete(linkKey);
    kv.expirations.set(SYNC_READER_KEY, daysAfterQuietWindow(30));

    await windowIn(kv, env, QUIET_WINDOW);
    assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
    assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);

    // If a cancellation lands after the missing link is restored, the post-write check deletes both keys.
    kv.values.delete(linkKey);
    kv.expirations.delete(linkKey);
    kv.expirations.set(SYNC_READER_KEY, daysAfterQuietWindow(30));
    const write = kv.put.bind(kv);
    let cancelled = false;
    kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
      if (key === SYNC_READER_KEY && !cancelled) {
        cancelled = true;
        assert.equal((await postLink(env, token)).status, 200);
      }
      return write(key, value, options);
    }) as typeof kv.put;

    await windowIn(kv, env, '2026-11-05T07:20:00.000Z');
    kv.put = write;
    assert.equal(cancelled, true);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
    assert.equal(kv.values.has(linkKey), false);
    assert.deepEqual(keysWithAddress(kv), []);
  });
}

test('phase 2: renewal does not write back a legacy tokenless record returned by a cached KV read after deletion', async () => {
  const tokenless = JSON.stringify(digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: undefined }));
  const kv = createMemoryKv({ [SYNC_READER_KEY]: tokenless });
  const { phase2 } = twoPhases(kv);
  const read = kv.get.bind(kv);
  const write = kv.put.bind(kv);
  const remove = kv.delete.bind(kv);
  let deleted = false;
  let rewroteScheduleKey = false;
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) deleted = true;
    return remove(key);
  };
  // Simulate KV's 30 s edge cache returning the just-deleted record.
  kv.get = (async (key: string, type?: string | { type?: string }) => {
    if (key === SYNC_READER_KEY && deleted) {
      return (typeof type === 'string' ? type : type?.type) === 'json' ? JSON.parse(tokenless) : tokenless;
    }
    return read(key, type as never);
  }) as typeof kv.get;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY) rewroteScheduleKey = true;
    return write(key, value, options);
  }) as typeof kv.put;

  await windowIn(kv, phase2, QUIET_WINDOW);
  assert.equal(deleted, true);
  assert.equal(rewroteScheduleKey, false);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('phase 2: renewal does not write back a cancelled reader record returned by a cached KV read after deletion', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await subscribedReader(kv, phase1);
  const copy = kv.values.get(SYNC_READER_KEY)!;
  await switchDigestOff(phase2);
  // Stale KV copy without an expiry, still listed and still cached after deleteScheduleIndex removes it.
  kv.values.set(SYNC_READER_KEY, copy);
  kv.expirations.delete(SYNC_READER_KEY);

  const read = kv.get.bind(kv);
  const write = kv.put.bind(kv);
  const remove = kv.delete.bind(kv);
  let deleted = false;
  let rewroteScheduleKey = false;
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) deleted = true;
    return remove(key);
  };
  kv.get = (async (key: string, type?: string | { type?: string }) => {
    if (key === SYNC_READER_KEY && deleted) {
      return (typeof type === 'string' ? type : type?.type) === 'json' ? JSON.parse(copy) : copy;
    }
    return read(key, type as never);
  }) as typeof kv.get;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY) rewroteScheduleKey = true;
    return write(key, value, options);
  }) as typeof kv.put;

  await windowIn(kv, phase2, QUIET_WINDOW);
  assert.equal(deleted, true);
  assert.equal(rewroteScheduleKey, false);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.deepEqual(keysWithAddress(kv), []);
});

test('phase 1: a legacy tokenless record without an expiry is deleted, never written back', async () => {
  const tokenless = JSON.stringify(digestSubscription({ uid: SYNC_READER.uid, unsubscribeToken: undefined }));
  const kv = createMemoryKv({ [SYNC_READER_KEY]: tokenless });
  const { phase1 } = twoPhases(kv);
  const write = kv.put.bind(kv);
  let rewroteScheduleKey = false;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY) rewroteScheduleKey = true;
    return write(key, value, options);
  }) as typeof kv.put;

  await windowIn(kv, phase1, QUIET_WINDOW);
  assert.equal(rewroteScheduleKey, false);
  assert.equal(kv.values.has(SYNC_READER_KEY), false);
  assert.deepEqual(keysWithAddress(kv), []);
});

for (const source of ['kv', 'object'] as const) {
  test(`phase ${source === 'kv' ? 1 : 2}: with cleanup pending on an unexpiring personal record, renewal writes only the uid index`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    await subscribedReader(kv, phase1);
    const personalCopy = kv.values.get(SYNC_READER_KEY)!;
    assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
    assert.equal((await journalOf(kv)).length, 1);

    // Put back a personal copy with no expiry; keep cleanup pending by adding a new
    // cleanup entry while the window acknowledges the first one.
    kv.values.set(SYNC_READER_KEY, personalCopy);
    kv.expirations.delete(SYNC_READER_KEY);
    const env = source === 'kv' ? phase1 : phase2;
    const baseStores = env.EMAIL_SUBSCRIPTIONS!;
    let injected = false;
    const stores = {
      idFromName: (uid: string) => baseStores.idFromName(uid),
      get: (id: DurableObjectId) => ({
        fetch: async (url: string, init?: RequestInit) => {
          const payload = init?.body ? JSON.parse(String(init.body)) as { action?: string; ack?: number[] } : null;
          if (!injected && payload?.action === 'read' && payload.ack?.length) {
            injected = true;
            // Resubscribe and cancel in the object before the ack lands so cleanup stays non-empty.
            await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, SYNC_READER);
            await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(baseStores) }), /answer lost/);
            kv.values.set(SYNC_READER_KEY, personalCopy);
            kv.expirations.delete(SYNC_READER_KEY);
          }
          return baseStores.get(id).fetch(url, init);
        },
      }),
    } as NonNullable<WorkerEnv['EMAIL_SUBSCRIPTIONS']>;

    await windowIn(kv, { ...env, EMAIL_SUBSCRIPTIONS: stores }, QUIET_WINDOW);
    assert.equal(injected, true);
    assert.equal((await journalOf(kv)).length, 1);
    assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
    assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
    assert.deepEqual(keysWithAddress(kv), []);
  });
}

test('the link sweep skips links renewed in the same run even when KV list still omits their expiry', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const orphan = 'notification:unsubscribe:orphan-without-expiry';
  kv.values.set(orphan, 'gone-reader');
  for (const key of [SYNC_READER_KEY, linkKey]) {
    kv.expirations.delete(key);
    kv.ttls.delete(key);
  }

  // Simulate KV list eventual consistency: linkKey still appears without an expiry
  // during the sweep right after renewal wrote it.
  const list = kv.list.bind(kv);
  kv.list = (async (options?: { prefix?: string; cursor?: string; limit?: number }) => {
    const result = await list(options);
    if (options?.prefix === 'notification:unsubscribe:') {
      return {
        ...result,
        keys: result.keys.map(entry => (entry.name === linkKey ? { name: entry.name } : entry)),
      };
    }
    return result;
  }) as typeof kv.list;

  const writes = new Map<string, number>();
  const write = kv.put.bind(kv);
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    writes.set(key, (writes.get(key) || 0) + 1);
    return write(key, value, options);
  }) as typeof kv.put;

  await windowIn(kv, phase1, QUIET_WINDOW);
  assert.equal(writes.get(linkKey), 1, 'sweep should not rewrite a link renewed in the same run');
  assert.equal(writes.get(orphan), 1);
  assert.equal(kv.ttls.get(orphan), KEY_TTL_SECONDS);
});

test('the link sweep bounds concurrency and retries a KV 429 once via kvWrite', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const links = Array.from({ length: 20 }, (_, index) => `notification:unsubscribe:batch-${String(index).padStart(2, '0')}`);
  links.forEach(key => kv.values.set(key, 'gone-reader'));

  const write = kv.put.bind(kv);
  let inFlight = 0;
  let maxInFlight = 0;
  let refused = 0;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key.startsWith('notification:unsubscribe:')) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise(resolve => { setImmediate(resolve); });
        if (key === links[3] && refused === 0) {
          refused += 1;
          throw new Error('KV PUT failed: 429 Too Many Requests');
        }
        return await write(key, value, options);
      } finally {
        inFlight -= 1;
      }
    }
    return write(key, value, options);
  }) as typeof kv.put;

  await settleTickingTimers(t, windowIn(kv, phase1, QUIET_WINDOW));
  assert.equal(refused, 1);
  assert.ok(maxInFlight <= 5, `expected bounded concurrency <= 5, got ${maxInFlight}`);
  assert.equal(links.filter(key => kv.ttls.get(key) === KEY_TTL_SECONDS).length, links.length);
  assert.equal(kv.values.get('notification:schedule:link-expiry-sweep'), `done:${Date.parse(QUIET_WINDOW)}`);
});

test('cancellations retry a KV 429 on the schedule-key delete in deleteScheduleIndex and purgeEmailSubscription', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failFirstDelete = (kv: ReturnType<typeof createMemoryKv>, targetKey: string) => {
    const remove = kv.delete.bind(kv);
    let refused = 0;
    kv.delete = async (key: string) => {
      if (key === targetKey && refused === 0) {
        refused += 1;
        throw new Error('KV DELETE failed: 429 Too Many Requests');
      }
      return remove(key);
    };
    return () => { kv.delete = remove; return refused; };
  };

  // 1. Phase 2 Settings switch-off -> deleteScheduleIndex (~1486)
  {
    const kv = createMemoryKv();
    const { phase2 } = twoPhases(kv);
    await subscribedReader(kv, phase2);
    const finish = failFirstDelete(kv, SYNC_READER_KEY);
    await settleTickingTimers(t, switchDigestOff(phase2));
    assert.equal(finish(), 1);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
  }

  // 2. Phase 1 Settings switch-off of a moved reader with cleanup journal -> deleteScheduleIndex indexKept (~1475)
  {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    await subscribedReader(kv, phase2);
    const finish = failFirstDelete(kv, SYNC_READER_KEY);
    await settleTickingTimers(t, switchDigestOff(phase1));
    assert.equal(finish(), 1);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
  }

  // 3. Phase 2 purgeEmailSubscription without journal (~1524)
  {
    const kv = createMemoryKv();
    const { phase2 } = twoPhases(kv);
    kv.values.set(SYNC_READER_KEY, JSON.stringify({ uid: SYNC_READER.uid }));
    const finish = failFirstDelete(kv, SYNC_READER_KEY);
    await settleTickingTimers(t, purgeEmailSubscription(phase2, SYNC_READER.uid));
    assert.equal(finish(), 1);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
  }

  // 4. Phase 2 purgeEmailSubscription with cleanup journal (~1527)
  {
    const kv = createMemoryKv();
    const { phase2 } = twoPhases(kv);
    await subscribedReader(kv, phase2);
    const finish = failFirstDelete(kv, SYNC_READER_KEY);
    await settleTickingTimers(t, purgeEmailSubscription(phase2, SYNC_READER.uid));
    assert.equal(finish(), 1);
    assert.equal(kv.values.has(SYNC_READER_KEY), false);
  }
});

test('recheck F1: phase 1 does not delete a fresh re-subscription saved after renewal reads the closed object', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const oldLinkKey = await subscribedReader(kv, phase1);
  const oldCopy = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await postLink(phase1, oldLinkKey.replace('notification:unsubscribe:', ''))).status, 200);
  // Legacy unexpiring cancelled copy listed in the cron window.
  kv.values.set(SYNC_READER_KEY, oldCopy);
  kv.expirations.delete(SYNC_READER_KEY);

  const read = kv.get.bind(kv);
  let resubscribed = false;
  kv.get = (async (name: string, options?: unknown) => {
    // Renewal's raw text read happens right after it reads the closed Durable Object.
    if (name === SYNC_READER_KEY && options === undefined && !resubscribed) {
      resubscribed = true;
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, SYNC_READER);
    }
    return read(name, options as never);
  }) as typeof kv.get;

  await windowIn(kv, phase1, QUIET_WINDOW);
  kv.get = read;
  assert.equal(resubscribed, true);
  assert.equal(kv.values.has(SYNC_READER_KEY), true);
  const record = JSON.parse(kv.values.get(SYNC_READER_KEY)!) as Subscription;
  assert.equal(record.enabled, true);
  assert.notEqual(kv.values.get(SYNC_READER_KEY), oldCopy);
  assert.equal(kv.values.get(`notification:unsubscribe:${record.unsubscribeToken}`), SYNC_READER.uid);
});

test('recheck F2a: phase 2 migration whose link write fails does not leave a fresh index over a missing link, and the next healthy window restores both', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  // Unexpiring legacy record whose unsubscribe link is missing before phase 2 migrates it.
  kv.expirations.delete(SYNC_READER_KEY);
  kv.ttls.delete(SYNC_READER_KEY);
  kv.values.delete(linkKey);
  kv.expirations.delete(linkKey);
  kv.ttls.delete(linkKey);

  const write = kv.put.bind(kv);
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === linkKey) throw new Error('KV PUT failed: 503');
    return write(key, value, options);
  }) as typeof kv.put;

  await settleTickingTimers(t, windowIn(kv, phase2, QUIET_WINDOW));
  kv.put = write;
  assert.equal(kv.values.has(linkKey), false);

  await windowIn(kv, phase2, '2026-11-05T07:20:00.000Z');
  assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
  assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
});

for (const source of ['kv', 'object'] as const) {
  test(`recheck F2b: phase ${source === 'kv' ? 1 : 2} restores a missing unsubscribe link in the next window even when the schedule key is fresh`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    const linkKey = await subscribedReader(kv, env);
    kv.values.delete(linkKey);
    kv.expirations.delete(linkKey);
    kv.ttls.delete(linkKey);
    kv.expirations.set(SYNC_READER_KEY, daysAfterQuietWindow(119));

    await windowIn(kv, env, QUIET_WINDOW);
    assert.equal(kv.values.get(linkKey), SYNC_READER.uid);
    assert.equal(kv.ttls.get(linkKey), KEY_TTL_SECONDS);
  });
}

test('recheck F3a: phase 2 renewal never writes a cached legacy record over a fresh index after cancellation and re-subscription', async () => {
  const kv = createMemoryKv();
  const { phase1, phase2 } = twoPhases(kv);
  await subscribedReader(kv, phase1);
  const legacyCopy = kv.values.get(SYNC_READER_KEY)!;
  // Advance the open object version in phase 1 so `legacyCopy` has an older revision
  // and readSubscriptionSlot leaves the object open without moving it.
  await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 6 }), phase1, { ...SYNC_READER, email: 'newer@example.com' });
  kv.values.set(SYNC_READER_KEY, legacyCopy);
  kv.expirations.delete(SYNC_READER_KEY);

  // Between renewal's DO read (open object) and its KV write, the reader cancels
  // and re-subscribes in phase 2, leaving a fresh `{"uid"}` index in KV while a
  // cached KV read still returns `legacyCopy`.
  const read = kv.get.bind(kv);
  let replaced = false;
  kv.get = (async (name: string, options?: unknown) => {
    if (name === SYNC_READER_KEY && options === undefined && !replaced) {
      replaced = true;
      await switchDigestOff(phase2);
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase2, { ...SYNC_READER, email: 'fresh@example.com' });
      return legacyCopy;
    }
    return read(name, options as never);
  }) as typeof kv.get;

  await windowIn(kv, phase2, QUIET_WINDOW);
  kv.get = read;
  assert.equal(replaced, true);
  assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
  assert.deepEqual(keysWithAddress(kv), []);
});

test('recheck F3b: phase 1 renewal never writes back a cached record whose revision is behind the object', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const oldLinkKey = await subscribedReader(kv, phase1);
  const oldCopy = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await postLink(phase1, oldLinkKey.replace('notification:unsubscribe:', ''))).status, 200);
  await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, { ...SYNC_READER, email: 'new@example.com' });
  const current = kv.values.get(SYNC_READER_KEY)!;
  kv.expirations.delete(SYNC_READER_KEY);

  const read = kv.get.bind(kv);
  kv.get = (async (name: string, options?: unknown) => (
    name === SYNC_READER_KEY && options === undefined ? oldCopy : read(name, options as never)
  )) as typeof kv.get;

  await windowIn(kv, phase1, QUIET_WINDOW);
  kv.get = read;
  assert.equal(kv.values.get(SYNC_READER_KEY), current);
});

test('recheck F4: the link sweep advances past a permanently failing link, logs the failure count without identifiers, and gives later pages an expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const links = Array.from({ length: 102 }, (_, index) => `notification:unsubscribe:old-${String(index).padStart(3, '0')}`);
  links.forEach(key => kv.values.set(key, `reader-${key.slice(-3)}`));
  const stuck = links[5];

  const write = kv.put.bind(kv);
  let inFlight = 0;
  let maxInFlight = 0;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key.startsWith('notification:unsubscribe:')) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise(resolve => { setImmediate(resolve); });
        if (key === stuck) throw new Error(`KV PUT failed: 503 for ${key}`);
        return await write(key, value, options);
      } finally {
        inFlight -= 1;
      }
    }
    return write(key, value, options);
  }) as typeof kv.put;

  await settleTickingTimers(t, windowIn(kv, phase1, QUIET_WINDOW));
  assert.ok(maxInFlight <= 5, `expected bounded concurrency <= 5, got ${maxInFlight}`);
  assert.equal(links.slice(0, 100).filter(key => kv.ttls.get(key) === KEY_TTL_SECONDS).length, 99);
  assert.equal(kv.ttls.has(stuck), false);
  const sweepKey = 'notification:schedule:link-expiry-sweep';
  assert.ok(kv.values.get(sweepKey) && !kv.values.get(sweepKey)!.startsWith('done:'), 'cursor should advance past the failed link');
  const failureWarning = warnings.find(args => args.includes(1) && String(args[0]).toLowerCase().includes('unsubscribe'));
  assert.ok(failureWarning, 'expected a fixed warning with the aggregate failure count');
  assert.equal(JSON.stringify(warnings).includes('old-005'), false);
  assert.equal(JSON.stringify(warnings).includes('reader-005'), false);

  await settleTickingTimers(t, windowIn(kv, phase1, '2026-11-05T07:20:00.000Z'));
  kv.put = write;
  assert.equal(kv.ttls.get(links[100]), KEY_TTL_SECONDS);
  assert.equal(kv.ttls.get(links[101]), KEY_TTL_SECONDS);
  assert.equal(kv.values.get(sweepKey), `done:${Date.parse('2026-11-05T07:20:00.000Z')}`);
});

test('recheck F5: the link sweep retries a KV 429 once on its cursor write and stale-cursor reset delete', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const sweepKey = 'notification:schedule:link-expiry-sweep';
  kv.values.set('notification:unsubscribe:old-cursor-test', 'gone-reader');

  const write = kv.put.bind(kv);
  let cursorRefused = 0;
  kv.put = (async (key: string, value: string, options?: { expirationTtl?: number }) => {
    if (key === sweepKey && cursorRefused === 0) {
      cursorRefused += 1;
      throw new Error('KV PUT failed: 429 Too Many Requests');
    }
    return write(key, value, options);
  }) as typeof kv.put;

  await settleTickingTimers(t, windowIn(kv, phase1, QUIET_WINDOW));
  kv.put = write;
  assert.equal(cursorRefused, 1);
  assert.equal(kv.values.get(sweepKey), `done:${Date.parse(QUIET_WINDOW)}`);

  kv.values.set(sweepKey, 'stale-cursor');
  const list = kv.list.bind(kv);
  kv.list = async (options?: { prefix?: string; cursor?: string }) => {
    if (options?.cursor === 'stale-cursor') throw new Error('KV LIST failed: invalid cursor');
    return list(options);
  };
  const remove = kv.delete.bind(kv);
  let deleteRefused = 0;
  kv.delete = async (key: string) => {
    if (key === sweepKey && deleteRefused === 0) {
      deleteRefused += 1;
      throw new Error('KV DELETE failed: 429 Too Many Requests');
    }
    return remove(key);
  };

  await settleTickingTimers(t, windowIn(kv, phase1, '2026-11-05T07:20:00.000Z'));
  kv.list = list;
  kv.delete = remove;
  assert.equal(deleteRefused, 1);
  assert.equal(kv.values.has(sweepKey), false);
});

test('recheck port: each renewal write or delete is attempted once without a 1 s retry', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const linkKey = await subscribedReader(kv, phase1);
  const value = kv.values.get(SYNC_READER_KEY);
  kv.expirations.set(SYNC_READER_KEY, daysAfterQuietWindow(30));

  const write = kv.put.bind(kv);
  let putAttempts = 0;
  kv.put = (async (key: string, next: string, options?: { expirationTtl?: number }) => {
    if (key === SYNC_READER_KEY) {
      putAttempts += 1;
      throw new Error('KV PUT failed: 429 Too Many Requests');
    }
    return write(key, next, options);
  }) as typeof kv.put;

  await windowIn(kv, phase1, QUIET_WINDOW);
  kv.put = write;
  assert.equal(putAttempts, 1);
  assert.equal(kv.values.get(SYNC_READER_KEY), value);
  assert.equal(kv.expirations.get(SYNC_READER_KEY), daysAfterQuietWindow(30));

  // A refused delete on an unexpiring cancelled copy is also attempted only once.
  const copy = kv.values.get(SYNC_READER_KEY)!;
  assert.equal((await postLink(phase1, linkKey.replace('notification:unsubscribe:', ''))).status, 200);
  kv.values.set(SYNC_READER_KEY, copy);
  kv.expirations.delete(SYNC_READER_KEY);
  const remove = kv.delete.bind(kv);
  let deleteAttempts = 0;
  kv.delete = async (key: string) => {
    if (key === SYNC_READER_KEY) {
      deleteAttempts += 1;
      throw new Error('KV DELETE failed: 429 Too Many Requests');
    }
    return remove(key);
  };
  await windowIn(kv, phase1, '2026-11-05T07:20:00.000Z');
  kv.delete = remove;
  assert.equal(deleteAttempts, 1);
});

for (const source of ['kv', 'object'] as const) {
  test(`recheck port: phase ${source === 'kv' ? 1 : 2} renewal runs in finally when journal cleanup fails and replaces an unexpiring personal copy with an expiring uid index`, async () => {
    const kv = createMemoryKv();
    const { phase1, phase2 } = twoPhases(kv);
    const env = source === 'kv' ? phase1 : phase2;
    await subscribedReader(kv, phase1);
    const personalCopy = kv.values.get(SYNC_READER_KEY)!;
    assert.equal((await loadSubscriptionWithState(phase2, SYNC_READER_KEY))?.enabled, true);
    await assert.rejects(switchDigestOff({ ...phase2, EMAIL_SUBSCRIPTIONS: losingDeleteAnswer(phase2.EMAIL_SUBSCRIPTIONS!) }), /answer lost/);
    kv.values.set(SYNC_READER_KEY, personalCopy);
    kv.expirations.delete(SYNC_READER_KEY);

    const summary = await windowIn(kv, { ...env, EMAIL_SUBSCRIPTIONS: refusingAcknowledgements(env.EMAIL_SUBSCRIPTIONS!) }, QUIET_WINDOW);
    assert.equal(summary.failed, 1);
    assert.notDeepEqual(await journalOf(kv), []);
    assert.equal(kv.values.get(SYNC_READER_KEY), JSON.stringify({ uid: SYNC_READER.uid }));
    assert.equal(kv.ttls.get(SYNC_READER_KEY), KEY_TTL_SECONDS);
    assert.deepEqual(keysWithAddress(kv), []);
  });
}

test('recheck port: fixed warnings with aggregate counts and no identifiers for disabled schedule, capped renewals, and behind records', async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });

  // 1. Disabled schedule (missing email provider while KV is configured).
  {
    const kv = createMemoryKv();
    await runEmailNotificationSchedule({ ...twoPhases(kv).phase1 }, Date.parse(QUIET_WINDOW));
    assert.ok(warnings.some(args => String(args[0]).startsWith('Email schedule disabled: subscription keys are not renewed')));
  }

  // 2. Capped renewals (62 unexpiring readers -> 2 deferred).
  {
    warnings.length = 0;
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    const readers = Array.from({ length: 62 }, (_, index) => ({ uid: `cap-reader-${String(index).padStart(2, '0')}`, email: `cap${index}@example.com`, displayName: 'Reader' }));
    for (const reader of readers) await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, reader);
    readers.forEach(reader => {
      const key = `notification:subscription:${reader.uid}`;
      kv.expirations.delete(key);
      kv.ttls.delete(key);
    });
    await windowIn(kv, phase1, QUIET_WINDOW);
    const capWarning = warnings.find(args => String(args[0]).includes('renewal cap') && args[1] === 2);
    assert.ok(capWarning, 'expected one aggregate warning with count 2 for capped renewals');
    assert.equal(JSON.stringify(warnings).includes('cap-reader-'), false);
    assert.equal(JSON.stringify(warnings).includes('@example.com'), false);
  }

  // 3. Records behind the object expiring within 30 days (2 readers -> single aggregate count 2).
  {
    warnings.length = 0;
    const kv = createMemoryKv();
    const { phase1 } = twoPhases(kv);
    const readers = [
      { uid: 'behind-reader-a', email: 'behinda@example.com', displayName: 'Reader A' },
      { uid: 'behind-reader-b', email: 'behindb@example.com', displayName: 'Reader B' },
    ];
    for (const reader of readers) {
      await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, reader);
      const key = `notification:subscription:${reader.uid}`;
      const older = kv.values.get(key)!;
      // Reopen the object to a newer version while KV still holds the older copy, expiring in 10 days.
      await saveSubscription(preferencesPut({ ...SUBSCRIBE_ONE_FOLLOW, maxPapers: 6 }), phase1, reader);
      kv.values.set(key, older);
      kv.expirations.set(key, daysAfterQuietWindow(10));
    }
    await windowIn(kv, phase1, QUIET_WINDOW);
    const behindWarnings = warnings.filter(args => String(args[0]).includes('behind its object'));
    assert.equal(behindWarnings.length, 1);
    assert.equal(behindWarnings[0][1], 2);
    assert.equal(JSON.stringify(warnings).includes('behind-reader-'), false);
    assert.equal(JSON.stringify(warnings).includes('@example.com'), false);
  }
});

test('restoring missing links never uses up the renewals of keys that are due', async () => {
  const kv = createMemoryKv();
  const { phase1 } = twoPhases(kv);
  const readers = Array.from({ length: 61 }, (_, index) => ({ uid: `reader-${String(index).padStart(2, '0')}`, email: `r${index}@example.com`, displayName: 'Reader' }));
  const due = { uid: 'reader-zz', email: 'due@example.com', displayName: 'Reader' };
  for (const reader of [...readers, due]) await saveSubscription(preferencesPut(SUBSCRIBE_ONE_FOLLOW), phase1, reader);
  // 61 readers whose keys have months left lost their unsubscribe links; the
  // last reader in list order has a key without an expiry, which is due.
  const linkOf = (uid: string) => [...kv.values.entries()].find(([key, value]) => key.startsWith('notification:unsubscribe:') && value === uid)![0];
  const links = readers.map(reader => linkOf(reader.uid));
  for (const [index, reader] of readers.entries()) {
    kv.expirations.set(`notification:subscription:${reader.uid}`, daysAfterQuietWindow(119));
    kv.values.delete(links[index]);
    kv.expirations.delete(links[index]);
    kv.ttls.delete(links[index]);
  }
  const dueKey = `notification:subscription:${due.uid}`;
  kv.expirations.delete(dueKey);
  kv.ttls.delete(dueKey);

  await windowIn(kv, phase1, QUIET_WINDOW);
  assert.equal(kv.ttls.get(dueKey), KEY_TTL_SECONDS, 'the due key is renewed in the same window');
  assert.equal(links.filter(key => kv.values.has(key)).length, 60, 'links have a cap of their own');
});
