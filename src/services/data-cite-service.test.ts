import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dribblingFetch,
  settleWithin,
  withStubbedFetch,
} from '../test-support/deadline-harness.ts';
import { stubLocalStorage } from '../../tests/dom/local-storage.ts';
import { fetchJson, getRelatedResearchResources, mapDataCiteDirectRelations, mapDataCiteRecord } from './data-cite-service.ts';

test('maps a reverse DataCite dataset relationship to a paper DOI', () => {
  const resource = mapDataCiteRecord({
    id: '10.5281/zenodo.123',
    attributes: {
      doi: '10.5281/zenodo.123',
      titles: [{ title: 'Reusable measurements' }],
      types: { resourceTypeGeneral: 'Dataset', resourceType: 'Measurements' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/PAPER', relatedIdentifierType: 'DOI', relationType: 'IsSupplementTo' }],
      url: 'https://zenodo.org/records/123',
      downloadCount: 42,
    },
  }, 'https://doi.org/10.1000/paper');

  assert.equal(resource!.kind, 'dataset');
  assert.equal(resource!.title, 'Reusable measurements');
  assert.equal(resource!.downloadCount, 42);
});

test('does not map an unrelated DataCite record', () => {
  assert.equal(mapDataCiteRecord({
    id: '10.5281/zenodo.999',
    attributes: {
      doi: '10.5281/zenodo.999',
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/other', relationType: 'References' }],
    },
  }, '10.1000/paper'), null);
});

test('does not treat an ordinary dataset reference as an associated resource', () => {
  assert.equal(mapDataCiteRecord({
    id: '10.5281/zenodo.998',
    attributes: {
      doi: '10.5281/zenodo.998',
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/paper', relationType: 'References' }],
    },
  }, '10.1000/paper'), null);
});

test('rejects a reverse relation whose title is unrelated to the paper', () => {
  assert.equal(mapDataCiteRecord({
    id: '10.5281/zenodo.997',
    attributes: {
      doi: '10.5281/zenodo.997',
      titles: [{ title: 'Measurements of coastal erosion in Denmark' }],
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/paper', relationType: 'IsSupplementTo' }],
    },
  }, '10.1000/paper', 'Room-temperature superconductivity in a carbonaceous sulfur hydride'), null);
});

test('keeps a reverse relation with a meaningful title match', () => {
  const resource = mapDataCiteRecord({
    id: '10.5281/zenodo.996',
    attributes: {
      doi: '10.5281/zenodo.996',
      titles: [{ title: 'Supporting data for room-temperature superconductivity' }],
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/paper', relationType: 'IsSupplementTo' }],
    },
  }, '10.1000/paper', 'Room-temperature superconductivity in a carbonaceous sulfur hydride');

  assert.equal(resource!.kind, 'dataset');
});

test('maps direct version and software relations with safe links', () => {
  const resources = mapDataCiteDirectRelations({ attributes: { relatedIdentifiers: [
    { relatedIdentifier: '10.5281/zenodo.2', relatedIdentifierType: 'DOI', relationType: 'HasVersion' },
    { relatedIdentifier: 'https://github.com/example/tool', relatedIdentifierType: 'URL', relationType: 'IsDocumentedBy', resourceTypeGeneral: 'Software' },
    { relatedIdentifier: 'https://github.com/example/compiled-tool', relatedIdentifierType: 'URL', relationType: 'IsCompiledBy', resourceTypeGeneral: 'Software' },
    { relatedIdentifier: 'javascript:alert(1)', relatedIdentifierType: 'URL', relationType: 'IsDocumentedBy', resourceTypeGeneral: 'Software' },
  ] } }, '10.5281/zenodo.1');

  assert.equal(resources.length, 3);
  assert.deepEqual(resources.map(resource => resource.kind), ['version', 'software', 'software']);
  assert.equal(resources[0].url, 'https://doi.org/10.5281/zenodo.2');
});

// DataCite reexpide la `url` de depósito tal cual la registró el repositorio, y
// muchos repositorios institucionales la registraron en claro. La tarjeta pinta
// ese recurso con `href={safeExternalUrl(resource.url) || undefined}`, que solo
// deja pasar `https:`, así que una `url` en `http:` llegaba a la pantalla como
// un enlace sin `href`: con su icono de «abrir fuera» y mudo al pulsarlo.
test('sube a HTTPS los recursos que DataCite entrega en claro', () => {
  const resource = mapDataCiteRecord({
    id: '10.5281/zenodo.124',
    attributes: {
      doi: '10.5281/zenodo.124',
      titles: [{ title: 'Reusable measurements' }],
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: '10.1000/paper', relatedIdentifierType: 'DOI', relationType: 'IsSupplementTo' }],
      url: 'http://repositorio.example/records/124',
    },
  }, '10.1000/paper');

  assert.equal(resource!.url, 'https://repositorio.example/records/124');

  const [related] = mapDataCiteDirectRelations({ attributes: { relatedIdentifiers: [
    { relatedIdentifier: 'http://repositorio.example/software/1', relatedIdentifierType: 'URL', relationType: 'IsDocumentedBy', resourceTypeGeneral: 'Software' },
  ] } }, '10.5281/zenodo.1');

  assert.equal(related.url, 'https://repositorio.example/software/1');
});

test('overlapping DataCite lookups share requests and a later visit retries an incomplete answer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01') });
  const doi = '10.1000/recovery';
  const stored = stubLocalStorage(t);
  let calls = 0;
  let stage = 'outage';
  // Synthetic direct and reverse responses for the same DOI.
  await withStubbedFetch(async url => {
    calls++;
    const reverse = new URL(String(url)).searchParams.has('query');
    if (stage === 'malformed' && !reverse) return Response.json(null);
    if (stage === 'missing attributes' && !reverse) return Response.json({ data: { id: doi } });
    if (stage === 'outage' || (stage === 'partial' && reverse)) return new Response(null, { status: 503 });
    if (reverse) return Response.json({ data: [{ id: '10.1000/data', attributes: {
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: doi, relationType: 'IsSupplementTo' }],
    } }] });
    return Response.json({ data: { attributes: { relatedIdentifiers: [
      { relatedIdentifier: '10.1000/version', relatedIdentifierType: 'DOI', relationType: 'HasVersion' },
    ] } } });
  }, async () => {
    const resources = async () => (await getRelatedResearchResources(doi)).map(resource => resource.doi);
    assert.deepEqual(await Promise.all([resources(), resources()]), [[], []]);
    assert.equal(calls, 2, 'the two cards should share one direct and one reverse lookup');
    stage = 'partial';
    assert.deepEqual(await resources(), []);
    assert.equal(calls, 2, 'revisiting the card during an outage should not send the same requests');
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual(await resources(), ['10.1000/version']);
    stage = 'malformed';
    assert.deepEqual(await resources(), ['10.1000/version']);
    assert.equal(calls, 4, 'keep showing the partial answer until the retry window opens');
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual(await resources(), ['10.1000/data']);
    stage = 'missing attributes';
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual(await resources(), ['10.1000/data']);
    assert.equal(stored.size, 0, 'incomplete responses must not survive a reload');
    stage = 'healthy';
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual(await resources(), ['10.1000/data', '10.1000/version']);
    assert.equal(stored.size, 1, 'a complete answer can survive a reload');
    t.mock.timers.tick(24 * 60 * 60_000);
    assert.deepEqual(await resources(), ['10.1000/data', '10.1000/version']);
    assert.equal(calls, 10, 'a complete answer is still cached the next day');
  });
});

test('a malformed or missing reverse response cannot hide a later successful lookup', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01') });
  const doi = '10.1000/reverse-recovery';
  const replies = [
    new Response(null, { status: 404 }),
    Response.json({ data: {} }),
    Response.json({ data: [{ id: '10.1000/related', attributes: {
      types: { resourceTypeGeneral: 'Dataset' },
      relatedIdentifiers: [{ relatedIdentifier: doi, relationType: 'IsSupplementTo' }],
    } }] }),
  ];
  await withStubbedFetch(async url => new URL(String(url)).searchParams.has('query')
    ? replies.shift()!
    : new Response(null, { status: 404 }), async () => {
    assert.deepEqual(await getRelatedResearchResources(doi), []);
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual(await getRelatedResearchResources(doi), []);
    t.mock.timers.tick(2 * 60_000);
    assert.deepEqual((await getRelatedResearchResources(doi)).map(resource => resource.doi), ['10.1000/related']);
  });
});

test('a DOI missing from DataCite with no reverse matches keeps its negative cache', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01') });
  const doi = '10.1000/no-resources';
  let calls = 0;
  await withStubbedFetch(async url => {
    calls++;
    return new URL(String(url)).searchParams.has('query')
      ? Response.json({ data: [] })
      : new Response(null, { status: 404 });
  }, async () => {
    assert.deepEqual(await getRelatedResearchResources(doi), []);
    t.mock.timers.tick(60 * 60_000);
    assert.deepEqual(await getRelatedResearchResources(doi), []);
    assert.equal(calls, 2);
  });
});

test('the deadline covers a DataCite body that never finishes', async () => {
  // Before the fix the timer was cleared as soon as the headers landed, so the
  // `response.json()` on the next line ran with nothing bounding it.
  await withStubbedFetch(dribblingFetch(), async () => {
    assert.equal(
      await settleWithin(1000, () => fetchJson('https://api.datacite.org/dois?query=deadline', 50)),
      'TimeoutError',
    );
  });
});

test('bounds DataCite memory cache to 500 entries using LRU eviction', async t => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: undefined });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const counts = new Map<string, number>();
  await withStubbedFetch(async url => {
    const parsed = new URL(String(url));
    if (parsed.searchParams.has('query')) return Response.json({ data: [] });
    const doi = decodeURIComponent(parsed.pathname.split('/').pop()!);
    counts.set(doi, (counts.get(doi) ?? 0) + 1);
    return new Response(null, { status: 404 });
  }, async () => {
    const doi = (index: number) => `10.1000/evict-${index}`;
    for (let i = 0; i < 500; i += 1) await getRelatedResearchResources(doi(i));
    assert.deepEqual(await getRelatedResearchResources(doi(0)), []);
    assert.equal(counts.get(doi(0)), 1);

    await getRelatedResearchResources(doi(500));
    assert.deepEqual(await getRelatedResearchResources(doi(0)), []);
    assert.equal(counts.get(doi(0)), 1, 'recently accessed entry stays cached');

    await getRelatedResearchResources(doi(1));
    assert.equal(counts.get(doi(1)), 2, 'least recently used entry was evicted');
  });
});
