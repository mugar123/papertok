import test from 'node:test';
import assert from 'node:assert/strict';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import { papersToBibTeX } from '../utils/reading-library.ts';
import {
  cachedCitationGraphPages,
  combineCitationGraphPages,
  storeCitationGraphPage,
  citationGraphExportPapers,
  getCitationGraph,
  getCitationGraphDoi,
  hydrateCitationGraphPaper,
  mapCitationGraphPayload,
} from './citation-graph-service.ts';

test('requires a valid DOI before requesting a citation graph', () => {
  assert.equal(getCitationGraphDoi({ doi: 'https://doi.org/10.1000/TEST' }), '10.1000/test');
  assert.equal(getCitationGraphDoi({ arxivId: '2607.12345' }), '');
  assert.equal(getCitationGraphDoi({ doi: 'not-a-doi' }), '');
});

test('maps graph payloads to stable PaperTok papers and preserves counts', () => {
  const graph = mapCitationGraphPayload({
    references: [{ id: '10.1000/ref', doi: '10.1000/ref', title: 'Référence', language: 'fr', year: 2020 }],
    citations: [{ id: '10.1000/cite', doi: '10.1000/cite', title: 'Citation', year: 2025 }],
    counts: { references: 42, citations: 7 },
    source: 'opencitations+openalex',
    partial: true,
    degraded: true,
  });
  assert.equal(graph.references[0].title, 'Référence');
  assert.equal(graph.references[0].language, 'fr');
  assert.equal(graph.citations[0].language, undefined);
  assert.equal(graph.citations[0].doi, '10.1000/cite');
  assert.deepEqual(graph.counts, { references: 42, citations: 7 });
  assert.equal(graph.partial, true);
  assert.equal(graph.degraded, true);
});

test('desktop graph rows retain their OpenAlex alias beside the DOI, with the web mapping unchanged', t => {
  const row = { id: '10.1000/a', doi: '10.1000/a', openAlexId: 'W42', title: 'A' };
  const payload = { references: [row], citations: [{ ...row, openAlexId: 'unknown' }] };
  const web = mapCitationGraphPayload(payload);
  assert.equal(web.references[0].openAlexId, undefined);
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const desktop = mapCitationGraphPayload(payload);
  assert.deepEqual(desktop.references[0], { ...web.references[0], openAlexId: 'W42' });
  assert.equal(desktop.citations[0].openAlexId, undefined);
});

test('a payload that never mentions degradation is not treated as degraded', () => {
  const graph = mapCitationGraphPayload({ counts: { references: 3, citations: 0 } });
  assert.equal(graph.degraded, false);
  assert.equal(graph.partial, false);
});

test('hydrates a graph paper before display while retaining its stable identity', async () => {
  const paper = mapCitationGraphPayload({
    references: [{
      id: 'graph-record',
      doi: '10.1000/ref',
      title: 'Reference',
      abstract: 'Resumen no disponible.',
      openAccess: false,
    }],
  }).references[0];
  const hydrated = await hydrateCitationGraphPaper(paper, {
    fetchPapersByDois: async () => ([{
      id: 'W123',
      doi: 'https://doi.org/10.1000/ref',
      abstract: 'A sourced OpenAlex abstract.',
      journal: 'Journal of Tests',
      openAccess: false,
      sources: { primary: 'openalex', enrichedBy: [] as string[] },
    }] as import('../models/paper.ts').Paper[]),
    findOpenAccessCopy: async () => null,
  });

  assert.equal(hydrated.id, 'graph-record');
  assert.equal(hydrated.abstract, 'A sourced OpenAlex abstract.');
  assert.equal(hydrated.journal, 'Journal of Tests');
  assert.equal(hydrated.openAccess, false);
  assert.equal(hydrated.citationMetadataResolved, true);
  assert.deepEqual(hydrated.sources.enrichedBy, ['openalex']);
});

test('merges only confirmed open-access metadata and never invents an abstract', async () => {
  const paper = {
    id: '10.1000/ref',
    doi: '10.1000/ref',
    title: 'Reference',
    abstract: 'No abstract available.',
    openAccess: false,
    sources: { primary: 'opencitations', enrichedBy: [] as string[] },
  };
  const hydrated = await hydrateCitationGraphPaper(paper as import('../models/paper.ts').Paper, {
    fetchPapersByDois: async () => ([{
      doi: '10.1000/ref',
      abstract: 'Resumen no disponible.',
      openAccess: false,
    }] as import('../models/paper.ts').Paper[]),
    findOpenAccessCopy: async () => ({
      pdfUrl: 'https://repository.example/ref.pdf',
      accessSource: 'unpaywall',
      license: 'cc-by',
    } as NonNullable<Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof hydrateCitationGraphPaper>[1]>['findOpenAccessCopy']>>>>),
  });

  assert.equal(hydrated.abstract, 'No abstract available.');
  assert.equal(hydrated.openAccess, true);
  assert.equal(hydrated.openAccessPdfUrl, 'https://repository.example/ref.pdf');
  assert.equal(hydrated.accessSource, 'unpaywall');
  assert.deepEqual(hydrated.sources.enrichedBy, ['openalex', 'unpaywall']);
});

/**
 * StrictMode mounts a component, tears it down and mounts it again, so the
 * sheet asks for the same neighbourhood twice within the same millisecond —
 * observed against the deployed Worker, two identical requests at t=27319.
 *
 * `/citation-graph` reserves nine OpenAlex calls per request, so serving that
 * pair upstream twice is not free, and the second view must still be handed the
 * answer: the run that started the request is the one StrictMode tears down.
 */
function jsonResponse(payload: { references: { id: string; doi: string; title: string; year: number; }[]; citations: never[]; counts: { references: number; citations: number; }; source: string; }) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

const GRAPH_PAYLOAD = {
  references: [{ id: '10.1000/ref', doi: '10.1000/ref', title: 'Reference', year: 2019 }],
  citations: [],
  counts: { references: 12, citations: 0 },
  source: 'opencitations',
};

test('two views asking for the same neighbourhood share one request', async () => {
  let calls = 0;
  const workerFetch = async () => {
    calls += 1;
    await new Promise(resolve => { setTimeout(resolve, 0); });
    return jsonResponse(GRAPH_PAYLOAD);
  };
  const paper = { doi: '10.1000/shared-flight' };
  const dependencies = { authenticatedWorkerFetch: workerFetch, apiBase: 'https://worker.example' };

  const [first, second] = await Promise.all([
    getCitationGraph(paper, 8, dependencies),
    getCitationGraph(paper, 8, dependencies),
  ]);

  assert.equal(calls, 1, 'the neighbourhood was fetched twice');
  assert.equal(first, second, 'the second view got a different object');
  assert.equal(first!.counts.references, 12);
});

test('a neighbourhood that failed is asked for again', async () => {
  let calls = 0;
  const workerFetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error('network down');
    return jsonResponse(GRAPH_PAYLOAD);
  };
  const paper = { doi: '10.1000/retry-me' };
  const dependencies = { authenticatedWorkerFetch: workerFetch, apiBase: 'https://worker.example' };

  await assert.rejects(getCitationGraph(paper, 8, dependencies));
  const recovered = await getCitationGraph(paper, 8, dependencies);

  assert.equal(calls, 2, 'the failure was remembered instead of retried');
  assert.equal(recovered!.counts.references, 12);
});

test('exports every neighbour as BibTeX and leaves an unknown year out', () => {
  const graph = mapCitationGraphPayload({
    references: [{ id: '10.1000/ref', doi: '10.1000/ref', title: 'Dated reference', year: 2020, published: '2020-03-01' }],
    citations: [{ id: '10.1000/cite', doi: '10.1000/cite', title: 'Undated citation' }],
  });
  const [dated, undated] = papersToBibTeX(citationGraphExportPapers(graph)).split('\n\n');
  assert.match(dated, /title = \{Dated reference\}/);
  assert.match(dated, /year = \{2020\}/);
  assert.match(undated, /title = \{Undated citation\}/);
  assert.doesNotMatch(undated, /year =/);
});

test('desktop pages carry the provider cursor and keep each neighbour once across pages', async () => {
  const paper = { doi: '10.1000/paged' };
  const urls: URL[] = [];
  const fetchPage = async (url: string | URL) => {
    urls.push(new URL(url));
    const ids = urls.length === 1 ? ['one', 'two'] : ['two', 'three'];
    return Response.json({
      nextPage: urls.length === 1 ? { page: 2, cursor: 'a+b=' } : null,
      citations: ids.map(id => ({ title: id, doi: `10.1000/${id}` })),
    });
  };
  const deps = { authenticatedWorkerFetch: fetchPage, apiBase: 'https://worker.example' };
  const first = await getCitationGraph(paper, { page: 1 }, deps);
  assert.deepEqual(first?.nextPage, { page: 2, cursor: 'a+b=' });
  const second = await getCitationGraph(paper, first.nextPage, deps);
  assert.ok(second);
  const combined = combineCitationGraphPages([first, second]);
  assert.ok(combined);
  assert.deepEqual(combined.citations.map(item => item.title), ['one', 'two', 'three']);
  assert.equal(combined.nextPage, null);
  assert.equal(urls[1].searchParams.get('cursor'), 'a+b=');
  assert.equal(urls[1].searchParams.get('page'), '2');
});


test('retrying a partial page keeps later pages reached with the same cursor', () => {
  const partial = mapCitationGraphPayload({ degraded: true, nextPage: { page: 2, cursor: 'next' } });
  const second = mapCitationGraphPayload({ citations: [{ id: 'later', title: 'Later' }] });
  const recovered = mapCitationGraphPayload({ citations: [{ id: 'found', title: 'Found' }], nextPage: partial.nextPage });
  const repaired = storeCitationGraphPage([partial, second], 0, recovered);
  assert.deepEqual(combineCitationGraphPages(repaired)?.citations.map(paper => paper.title), ['Found', 'Later']);
  assert.equal(combineCitationGraphPages(repaired)?.degraded, false);
  const changed = storeCitationGraphPage(repaired, 0, { ...recovered, nextPage: { page: 2, cursor: 'changed' } });
  assert.equal(changed.length, 1);
  assert.equal(combineCitationGraphPages(changed)?.nextPage?.cursor, 'changed');
});

test('the pages already answered are read back in order, up to the first one missing', async () => {
  const paper = { doi: '10.1000/kept' };
  const deps = {
    apiBase: 'https://worker.example',
    authenticatedWorkerFetch: async (url: string | URL) => {
      const page = Number(new URL(url).searchParams.get('page') || 1);
      return Response.json({ nextPage: page < 4 ? { page: page + 1, cursor: `c${page + 1}` } : null, citations: [{ title: `P${page}`, doi: `10.1000/p${page}` }] });
    },
  };
  const kept = () => cachedCitationGraphPages(paper).map(graph => graph.citations[0]?.title);
  assert.deepEqual(kept(), []);
  await getCitationGraph(paper, { page: 1 }, deps);
  await getCitationGraph(paper, { page: 3, cursor: 'c3' }, deps);
  assert.deepEqual(kept(), ['P1']);
  await getCitationGraph(paper, { page: 2, cursor: 'c2' }, deps);
  assert.deepEqual(kept(), ['P1', 'P2', 'P3']);
  assert.deepEqual(cachedCitationGraphPages({ doi: '10.1000/other' }), []);
});

test('bounds the citation graph cache and evicts the least recently used entry', async () => {
  const counts = new Map<string, number>();
  const deps = {
    apiBase: 'https://worker.example',
    authenticatedWorkerFetch: async (url: string | URL) => {
      const doi = new URL(url).searchParams.get('doi')!;
      const attempt = (counts.get(doi) ?? 0) + 1;
      counts.set(doi, attempt);
      return jsonResponse({
        references: [{ id: doi, doi, title: `Ref ${doi} #${attempt}`, year: 2019 }],
        citations: [],
        counts: { references: attempt, citations: 0 },
        source: 'opencitations',
      });
    },
  };
  const paper = (index: number) => ({ doi: `10.1000/evict-${index}` });

  for (let i = 0; i < 64; i += 1) await getCitationGraph(paper(i), 8, deps);
  // Touch entry 0 so entry 1 becomes the least recently used.
  const touched0 = await getCitationGraph(paper(0), 8, deps);
  assert.equal(counts.get('10.1000/evict-0'), 1);
  assert.equal(touched0?.references[0]?.title, 'Ref 10.1000/evict-0 #1');

  const added64 = await getCitationGraph(paper(64), 8, deps);
  assert.equal(added64?.references[0]?.title, 'Ref 10.1000/evict-64 #1');

  const cached0 = await getCitationGraph(paper(0), 8, deps);
  assert.equal(counts.get('10.1000/evict-0'), 1, 'recently read entry stays cached');
  assert.equal(cached0, touched0);
  assert.equal(cached0?.references[0]?.title, 'Ref 10.1000/evict-0 #1');
  assert.equal(cached0?.counts.references, 1);

  const refetched1 = await getCitationGraph(paper(1), 8, deps);
  assert.equal(counts.get('10.1000/evict-1'), 2, 'least recently used entry was evicted');
  assert.equal(refetched1?.references[0]?.title, 'Ref 10.1000/evict-1 #2');
  assert.equal(refetched1?.counts.references, 2);
});
