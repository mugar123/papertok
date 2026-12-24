import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { fullTextQuery } from './full-text-service.ts';

test('asks the Worker by every identifier the paper has, and not at all without one', () => {
  assert.equal(
    fullTextQuery({ arxivId: 'arxiv:1706.03762v7', pmcid: 'PMC1762328', doi: '10.1371/journal.pone.0000001' })?.toString(),
    'arxiv_id=1706.03762&fulltext_id=PMC1762328&doi=10.1371%2Fjournal.pone.0000001',
  );
  assert.equal(fullTextQuery({ doi: '10.1101/2024.01.01.000001' })?.toString(), 'doi=10.1101%2F2024.01.01.000001');
  assert.equal(fullTextQuery({ arxivId: 'not an id', title: 'A paper' }), null);
  assert.equal(fullTextQuery(null), null);
});

test('a text it has already answered is read back without a wait, and nothing before it was asked', async t => {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  // The answer is parsed as a document, by the browser's own parser.
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  const service = await loadFullTextService();
  t.after(service.close);
  const paper = { arxivId: '2611.00001' };
  assert.equal(service.recentFullText(paper), undefined);
  const asked = service.getFullText(paper);
  await route.requested();
  route.answer({
    source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001',
    document: '<html lang="en"><body><article class="ltx_document"><h1>Original</h1><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">Earlier work.</p></section></article></body></html>',
  });
  const { doc } = await asked;
  assert.ok(doc, 'the answer parses into a text');
  assert.equal(service.recentFullText(paper), doc);
  assert.equal(service.recentFullText({ arxivId: '2611.00002' }), undefined, 'another paper is not answered by it');
});

test('concurrent readers share a download and one reader can cancel without cancelling the other', async t => {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  const workerFetch = globalThis.fetch;
  let requests = 0;
  let transport: AbortSignal | null | undefined;
  globalThis.fetch = (input, init) => { requests += 1; transport = init?.signal; return workerFetch(input, init); };
  const service = await loadFullTextService();
  t.after(service.close);
  const paper = { arxivId: '2611.00003' };
  const first = new AbortController();
  const abandoned = service.getFullText(paper, first.signal);
  const kept = service.getFullText(paper);
  await route.requested();
  assert.equal(requests, 1);
  first.abort();
  assert.deepEqual(await abandoned, { doc: null, failed: true });
  assert.equal(transport?.aborted, false, 'another reader still needs this request');
  route.answer({
    source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00003',
    document: '<html><body><article class="ltx_document"><section><h2 class="ltx_title">Findings</h2><p class="ltx_p">A shared result.</p></section></article></body></html>',
  });
  const result = await kept;
  assert.equal(result.failed, false);
  assert.ok(result.doc);
  assert.equal(service.recentFullText(paper), result.doc);
  assert.equal((await service.getFullText(paper)).doc, result.doc);
  assert.equal(requests, 1, 'a completed document needs no second download');
});

test('the last cancellation stops the download, drops a late answer and allows an immediate retry', async t => {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  const worker = stubWorker();
  t.after(worker.stop);
  const oldRoute = worker.hold('/resources/full-text');
  const workerFetch = globalThis.fetch;
  const signals: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = (input, init) => { signals.push(init?.signal); return workerFetch(input, init); };
  const service = await loadFullTextService();
  t.after(service.close);
  const paper = { arxivId: '2611.00004' };
  const controller = new AbortController();
  const abandoned = service.getFullText(paper, controller.signal);
  await oldRoute.requested();
  controller.abort();
  assert.deepEqual(await abandoned, { doc: null, failed: true });
  assert.equal(signals[0]?.aborted, true);
  const nextRoute = worker.hold('/resources/full-text');
  const retry = service.getFullText(paper);
  await nextRoute.requested();
  oldRoute.answer({ document: null });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.recentFullText(paper), undefined, 'an abandoned answer cannot enter the cache');
  const joined = service.getFullText(paper);
  assert.equal(signals.length, 2, 'the old completion cannot remove the new pending request');
  nextRoute.answer({ document: null });
  assert.deepEqual(await retry, { doc: null, failed: false });
  assert.deepEqual(await joined, { doc: null, failed: false });
});

test('a failed shared request is retried and an already cancelled reader starts no download', async t => {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  const service = await loadFullTextService();
  t.after(service.close);
  const paper = { arxivId: '2611.00005' };
  assert.deepEqual(await service.getFullText(paper, AbortSignal.abort()), { doc: null, failed: true });
  route.refuse(503, 'UNAVAILABLE');
  assert.deepEqual(await service.getFullText(paper), { doc: null, failed: true });
  assert.equal(service.recentFullText(paper), undefined);
  route.answer({ document: null });
  assert.deepEqual(await service.getFullText(paper), { doc: null, failed: false });
  assert.equal(service.recentFullText(paper), null, 'confirmed absence is distinct from a failed lookup');
});

/** The full-text service against a held Worker route, counting the requests that reach it. */
async function sourceService(t: TestContext) {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const worker = stubWorker();
  t.after(worker.stop);
  const workerFetch = globalThis.fetch;
  const counted = { requests: 0 };
  globalThis.fetch = (input, init) => { counted.requests += 1; return workerFetch(input, init); };
  const service = await loadFullTextService();
  t.after(service.close);
  /** Starts `ask`, and answers the request it makes with `body`. */
  const answered = async <T>(ask: () => Promise<T>, body: unknown) => {
    const route = worker.hold('/resources/full-text');
    const result = ask();
    await route.requested();
    route.answer(body);
    return result;
  };
  return { service, worker, counted, answered };
}

const sourceAnswer = (id: string) => ({
  source: 'arxiv', format: 'latexml', url: `https://arxiv.org/html/${id}v1`, license: 'CC BY 4.0',
  document: '<html><body><article class="ltx_document"><section><h2 class="ltx_title">Methods</h2><p class="ltx_p">We measured twice.</p></section></article></body></html>',
} as const);

test('a source document asked for first is the Worker’s answer, and the text comes from the same request', async t => {
  const { service, counted, answered } = await sourceService(t);
  const paper = { arxivId: '2611.00006' };
  const sent = sourceAnswer('2611.00006');
  assert.deepEqual(await answered(() => service.getFullTextSource(paper), sent), sent);
  assert.ok((await service.getFullText(paper)).doc);
  assert.deepEqual(await service.getFullTextSource(paper), sent);
  assert.equal(counted.requests, 1);
});

test('a text read without its source does not keep the source; asking for it fetches it once more and keeps it', async t => {
  const { service, counted, answered } = await sourceService(t);
  const paper = { arxivId: '2611.00008' };
  const sent = sourceAnswer('2611.00008');
  const { doc } = await answered(() => service.getFullText(paper), sent);
  assert.ok(doc);
  assert.deepEqual(await answered(() => service.getFullTextSource(paper), sent), sent);
  assert.equal(counted.requests, 2);
  assert.deepEqual(await service.getFullTextSource(paper), sent);
  assert.ok((await service.getFullText(paper)).doc);
  assert.equal(counted.requests, 2, 'from then on the paper’s entry holds both');
});

test('the text and its source asked for together share one request, which keeps both', async t => {
  const { service, worker, counted } = await sourceService(t);
  const paper = { arxivId: '2611.00009' };
  const sent = sourceAnswer('2611.00009');
  const route = worker.hold('/resources/full-text');
  const text = service.getFullText(paper);
  const source = service.getFullTextSource(paper);
  await route.requested();
  route.answer(sent);
  const { doc } = await text;
  assert.ok(doc);
  assert.deepEqual(await source, sent);
  assert.equal(service.recentFullText(paper), doc);
  assert.deepEqual(await service.getFullTextSource(paper), sent);
  assert.equal(counted.requests, 1);
});

test('a failed request keeps no source document', async t => {
  const { service, worker, counted, answered } = await sourceService(t);
  const paper = { arxivId: '2611.00010' };
  const sent = sourceAnswer('2611.00010');
  const route = worker.hold('/resources/full-text');
  route.refuse(503, 'UNAVAILABLE');
  assert.equal(await service.getFullTextSource(paper), null);
  assert.deepEqual(await answered(() => service.getFullTextSource(paper), sent), sent);
  assert.equal(counted.requests, 2);
});

test('a source document answered during a provider outage is asked for again', async t => {
  const { loadFullTextService } = await import('../../tests/dom/component-modules.ts');
  const { stubWorker } = await import('../../tests/dom/worker-stub.ts');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => { Reflect.deleteProperty(globalThis, 'DOMParser'); });
  const worker = stubWorker();
  t.after(worker.stop);
  const first = worker.hold('/resources/full-text');
  const service = await loadFullTextService();
  t.after(service.close);
  const paper = { arxivId: '2611.00007' };
  const sent = {
    source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00007v1',
    document: '<html><body><article class="ltx_document"><section><h2 class="ltx_title">Methods</h2><p class="ltx_p">We measured once.</p></section></article></body></html>',
  } as const;
  const asked = service.getFullTextSource(paper);
  await first.requested();
  first.answer({ ...sent, unavailable: true });
  assert.deepEqual(await asked, sent);
  assert.equal(service.recentFullText(paper), undefined);
  const second = worker.hold('/resources/full-text');
  const again = service.getFullTextSource(paper);
  await second.requested();
  second.answer({ source: null, format: null, url: null, document: null });
  assert.equal(await again, null);
});

test('large articles evict older parsed text while a recently reopened paper stays warm', async t => {
  const { service, answered, counted } = await sourceService(t);
  const papers = ['2611.00041', '2611.00042', '2611.00043'].map(arxivId => ({ arxivId }));
  const load = (paper: { arxivId: string }) => {
    const source = sourceAnswer(paper.arxivId);
    // Markup the reader drops can still make an article expensive to keep for later composition.
    const document = source.document.replace('<body>', '<body><!--' + 'x'.repeat(3_000_000) + '-->');
    return answered(() => service.getFullTextSource(paper), { ...source, document });
  };
  assert.ok(await load(papers[0]));
  assert.ok(await load(papers[1]));
  const first = await service.getFullText(papers[0]);
  assert.ok(first.doc);
  assert.ok(await load(papers[2]));
  assert.equal(service.recentFullText(papers[1]), undefined);
  assert.equal(service.recentFullText(papers[0]), first.doc);
  assert.ok(service.recentFullText(papers[2]));
  assert.equal(counted.requests, 3);
});
