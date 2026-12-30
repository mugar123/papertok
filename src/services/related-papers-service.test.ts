import test from 'node:test';
import assert from 'node:assert/strict';
import { clearRelatedPapersCache, getRelatedPapers, getSemanticScholarPaperId } from './related-papers-service.ts';
import { SemanticScholarAdapter } from './adapters/semantic-scholar-adapter.ts';
import { PaperBuilder } from './paper-builder.ts';
import { accessStatusForPaper } from '../utils/paper-status.ts';

test('prefers DOI and normalizes provider prefixes for related papers', () => {
  assert.equal(getSemanticScholarPaperId({ doi: 'https://doi.org/10.1000/TEST', arxivId: '1234.5' }), 'DOI:10.1000/TEST');
  assert.equal(getSemanticScholarPaperId({ arxivId: '2607.12345v2' }), 'ARXIV:2607.12345');
  assert.equal(getSemanticScholarPaperId({}), null);
});

test('asks for an arXiv paper by its arXiv id, not by the arXiv DOI Semantic Scholar cannot resolve', () => {
  assert.equal(getSemanticScholarPaperId({ doi: '10.48550/arxiv.2005.14165', arxivId: '2005.14165v4' }), 'ARXIV:2005.14165');
  assert.equal(getSemanticScholarPaperId({ doi: 'https://doi.org/10.48550/arXiv.2005.14165' }), 'ARXIV:2005.14165');
});

const WORKER = 'https://papertok-report-api.example';

test('loads recommendations for a normalized Semantic Scholar paper without external identifiers', async () => {
  clearRelatedPapersCache();
  // Synthetic provider records: neither paper has a DOI or arXiv identifier.
  const seedId = '0123456789abcdef0123456789abcdef01234567';
  const nextId = 'abcdef0123456789abcdef0123456789abcdef01';
  const seed = PaperBuilder.create(new SemanticScholarAdapter().mapToStandard({
    paperId: seedId, title: 'Seed paper', externalIds: {},
  }));
  const asked: string[] = [];
  const fetchWorker = async (url: string | URL) => {
    asked.push(new URL(url).searchParams.get('paper_id')!);
    return new Response(JSON.stringify({ recommendedPapers: [
      { paperId: seedId, title: 'Seed paper', externalIds: {} },
      { paperId: nextId, title: 'Related paper', externalIds: {} },
    ] }));
  };

  const related = await getRelatedPapers(seed, 8, { fetchWorker, apiBase: WORKER });

  assert.deepEqual(asked, [seedId]);
  assert.deepEqual(related.map(paper => paper.title), ['Related paper']);
  assert.equal(getSemanticScholarPaperId(related[0]), nextId);
});

test('a related paper is open on a true flag or a PDF link, and a false flag is not a paywall', async () => {
  clearRelatedPapersCache();
  // Synthetic records: no arXiv id, so the chip depends on the flag and the PDF alone.
  const record = (hex: string, title: string, extra: object) => ({ paperId: hex.repeat(40), title, externalIds: {}, ...extra });
  const fetchWorker = async () => new Response(JSON.stringify({ recommendedPapers: [
    record('a', 'Silent', {}),
    record('b', 'No open copy found', { isOpenAccess: false }),
    record('c', 'Open', { isOpenAccess: true }),
    record('d', 'Has a PDF', { openAccessPdf: { url: 'https://example.org/d.pdf' } }),
  ] }));

  const related = await getRelatedPapers({ id: 'arxiv:2607.12345', arxivId: '2607.12345' }, 8, { fetchWorker, apiBase: WORKER });
  const chip = Object.fromEntries(related.map(paper => [paper.title, accessStatusForPaper(paper)]));

  assert.deepEqual(chip, { Silent: null, 'No open copy found': null, Open: 'open', 'Has a PDF': 'open' });
});

test('does not interpret another provider id or a malformed hash as a Semantic Scholar id', () => {
  assert.equal(getSemanticScholarPaperId({
    id: '0123456789abcdef0123456789abcdef01234567',
    sources: { primary: 'openalex', enrichedBy: [] },
  }), null);
  assert.equal(getSemanticScholarPaperId({
    id: 'not-a-paper-hash', sources: { primary: 'semanticscholar', enrichedBy: [] },
  }), null);
});

function twentyRecommendations() {
  return new Response(JSON.stringify({
    recommendedPapers: Array.from({ length: 20 }, (_, index) => ({
      paperId: `s2-${index}`,
      title: `Paper ${index}`,
      externalIds: { ArXiv: `2601.${String(index).padStart(5, '0')}` },
      authors: [],
    })),
  }), { headers: { 'content-type': 'application/json' } });
}

test('asks the Worker once per paper and trims locally whatever limit each caller wants', async () => {
  clearRelatedPapersCache();
  const asked: URL[]|{ searchParams: { has: (arg0: string) => unknown; }; }[] = [];
  const fetchWorker = async (url: string|URL) => { asked.push(new URL(url)); return twentyRecommendations(); };
  const paper = { id: 'arxiv:2607.12345', arxivId: '2607.12345' };

  const forFeed = await getRelatedPapers(paper, 20, { fetchWorker, apiBase: WORKER });
  const forSheet = await getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER });

  assert.equal(asked.length, 1, 'the sheet must be served from the feed\'s entry');
  // `limit` no longer travels: on the Worker it was a second cache key for the
  // same list, and at one request a second a second miss is a refusal.
  assert.equal(asked[0].searchParams.has('limit'), false);
  assert.equal(forFeed.length, 20);
  assert.equal(forSheet.length, 8);
  assert.deepEqual(forSheet, forFeed.slice(0, 8));
});

test('shares one request between two callers that ask for the same paper at once', async () => {
  clearRelatedPapersCache();
  let calls = 0;
  const fetchWorker = async () => { calls += 1; return twentyRecommendations(); };
  const paper = { id: 'arxiv:2607.12345', arxivId: '2607.12345' };

  // The cache only fills once the answer is in, so two callers in the same tick
  // were two Worker calls and two provider calls in the same second -- at one
  // request a second, the second is a refusal by construction. It happens: the
  // feed asks on like, save, PDF-open and ten seconds of dwell, the sheet can
  // open in that same second, and StrictMode mounts the sheet twice in dev.
  const [forSheet, forSheetAgain] = await Promise.all([
    getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER }),
    getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER }),
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(forSheetAgain, forSheet);
});

test('shares one request between the feed asking for twenty and the sheet asking for eight, in the same tick', async () => {
  clearRelatedPapersCache();
  let calls = 0;
  const fetchWorker = async () => { calls += 1; return twentyRecommendations(); };
  const paper = { id: 'arxiv:2607.12345', arxivId: '2607.12345' };

  // The pairing the in-flight map exists for: `traverseAndExpandNetwork` seeds
  // from twenty on a like, and the sheet opens on eight in the same second.
  const [forFeed, forSheet] = await Promise.all([
    getRelatedPapers(paper, 20, { fetchWorker, apiBase: WORKER }),
    getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER }),
  ]);

  assert.equal(calls, 1);
  assert.equal(forFeed.length, 20);
  assert.equal(forSheet.length, 8);
  assert.deepEqual(forSheet, forFeed.slice(0, 8), 'each caller trims its own view of one shared answer');
});

test('does not remember a failed request as the paper\'s answer', async () => {
  clearRelatedPapersCache();
  let calls = 0;
  const fetchWorker = async () => {
    calls += 1;
    if (calls === 1) return new Response('{}', { status: 429 });
    return twentyRecommendations();
  };
  const paper = { id: 'arxiv:2607.12345', arxivId: '2607.12345' };

  await assert.rejects(() => getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER }), /429/);
  const related = await getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER });

  assert.equal(calls, 2, 'the failure must not stay in flight, or in the cache');
  assert.equal(related.length, 8);
});

test('gives the Worker eleven seconds before giving up, not eight', async t => {
  // The Worker's own upstream fetch can take up to 6 s, and the one-a-second
  // beat in front of it can add up to 2.5 s of sleep plus a couple of ledger
  // round trips -- 8 s stopped being a safe margin once that beat shipped.
  // Mock timers, not a real wait: a `fetchWorker` that only settles when the
  // abort signal fires stands in for a Worker call that is still in flight,
  // and the clock is advanced by hand rather than slept through for real.
  clearRelatedPapersCache();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paper = { id: 'arxiv:2607.12345', arxivId: '2607.12345' };
  const fetchWorker = (_url: string | URL, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(new Error('aborted')));
  });

  // `getRelatedPapers` chains several `.then`/`.finally` hops onto the abort
  // rejection before it reaches `pending`, so one microtask turn after a tick
  // is not enough to observe whether it has settled -- draining a generous
  // number of microtask turns is (a real timer would too, but `setTimeout` is
  // exactly what is mocked here, and `setImmediate` is not a browser global
  // this file's lint config allows).
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  // Observed through a flag and a microtask drain, never awaited directly: a
  // budget longer than the ticks below would leave `pending` unsettled for
  // ever, and `await assert.rejects(pending)` would then hang the whole suite
  // under `node --test`'s default of no timeout, rather than fail this test.
  let outcome = null;
  const pending = getRelatedPapers(paper, 8, { fetchWorker, apiBase: WORKER });
  pending.then(value => { outcome = { value }; }, error => { outcome = { error }; });

  await flush();
  t.mock.timers.tick(10_999);
  await flush();
  assert.equal(outcome, null, 'must still be waiting just under eleven seconds in');

  t.mock.timers.tick(1);
  await flush();
  assert.ok(outcome, 'must have settled once eleven seconds are up -- a longer budget would leave this null');
  assert.match(String((outcome as { error: Error }).error), /aborted/, 'must abort, not resolve');
});

function rateLimited(retryAfter: string) {
  return new Response(JSON.stringify({ code: 'UPSTREAM_RATE_LIMITED' }), { status: 429, headers: { 'retry-after': retryAfter } });
}

const drainMicrotasks = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

test('waits out the Worker\'s two-second rate limit, so the first press loads (PAP-49)', async t => {
  clearRelatedPapersCache();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const fetchWorker = async () => {
    calls += 1;
    return calls === 1 ? rateLimited('2') : twentyRecommendations();
  };
  let outcome: { value?: unknown[]; error?: unknown } | null = null;
  getRelatedPapers({ id: 'arxiv:2607.12345', arxivId: '2607.12345' }, 20, { fetchWorker, apiBase: WORKER })
    .then(value => { outcome = { value }; }, error => { outcome = { error }; });

  await drainMicrotasks();
  t.mock.timers.tick(1_999);
  await drainMicrotasks();
  assert.equal(calls, 1, 'asks again only once the retry-after has passed');

  t.mock.timers.tick(1);
  await drainMicrotasks();
  assert.equal(calls, 2);
  assert.equal((outcome as { value?: unknown[] } | null)?.value?.length, 20);
});

test('does not wait out a refusal measured in minutes, and gives up after two short retries', async t => {
  clearRelatedPapersCache();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let minuteCalls = 0;
  await assert.rejects(() => getRelatedPapers({ id: 'arxiv:2607.11111', arxivId: '2607.11111' }, 8, {
    fetchWorker: async () => { minuteCalls += 1; return rateLimited('60'); },
    apiBase: WORKER,
  }), /429/);
  assert.equal(minuteCalls, 1);

  let busyCalls = 0;
  let outcome: { error?: unknown } | null = null;
  getRelatedPapers({ id: 'arxiv:2607.22222', arxivId: '2607.22222' }, 8, {
    fetchWorker: async () => { busyCalls += 1; return rateLimited('1'); },
    apiBase: WORKER,
  }).then(() => { outcome = {}; }, error => { outcome = { error }; });
  for (let i = 0; i < 4; i += 1) {
    await drainMicrotasks();
    t.mock.timers.tick(1_000);
  }
  await drainMicrotasks();
  assert.equal(busyCalls, 3, 'the first request and two retries, no more');
  assert.match(String((outcome as { error?: unknown } | null)?.error), /429/);
});

test('bounds the related papers cache to 128 entries using LRU eviction', async () => {
  clearRelatedPapersCache();
  const counts = new Map<string, number>();
  const fetchWorker = async (url: string | URL) => {
    const id = new URL(url).searchParams.get('paper_id')!;
    const attempt = (counts.get(id) ?? 0) + 1;
    counts.set(id, attempt);
    return new Response(JSON.stringify({
      recommendedPapers: Array.from({ length: 10 }, (_, index) => ({
        paperId: `${id}-${attempt}-${index}`,
        title: `${id} #${attempt} - ${index}`,
        externalIds: { ArXiv: `2601.${String(index).padStart(5, '0')}` },
        authors: [],
      })),
    }), { headers: { 'content-type': 'application/json' } });
  };
  const paper = (index: number) => ({ id: `arxiv:2607.${String(index).padStart(5, '0')}`, arxivId: `2607.${String(index).padStart(5, '0')}` });

  for (let i = 0; i < 128; i += 1) await getRelatedPapers(paper(i), 8, { fetchWorker, apiBase: WORKER });
  // Touch entry 0 so entry 1 becomes the oldest.
  const touched0 = await getRelatedPapers(paper(0), 8, { fetchWorker, apiBase: WORKER });
  assert.equal(counts.get('ARXIV:2607.00000'), 1);
  assert.equal(touched0.length, 8);
  assert.equal(touched0[0].title, 'ARXIV:2607.00000 #1 - 0');

  const added128 = await getRelatedPapers(paper(128), 8, { fetchWorker, apiBase: WORKER });
  assert.equal(added128[0].title, 'ARXIV:2607.00128 #1 - 0');

  const cached0 = await getRelatedPapers(paper(0), 8, { fetchWorker, apiBase: WORKER });
  assert.equal(counts.get('ARXIV:2607.00000'), 1, 'recently read paper stays cached');
  assert.deepEqual(cached0, touched0);

  const refetched1 = await getRelatedPapers(paper(1), 8, { fetchWorker, apiBase: WORKER });
  assert.equal(counts.get('ARXIV:2607.00001'), 2, 'least recently used paper was evicted');
  assert.equal(refetched1.length, 8);
  assert.equal(refetched1[0].title, 'ARXIV:2607.00001 #2 - 0');
});
