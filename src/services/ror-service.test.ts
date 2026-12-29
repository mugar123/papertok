import test from 'node:test';
import assert from 'node:assert/strict';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import {
  dribblingFetch,
  settleWithin,
  withStubbedFetch,
} from '../test-support/deadline-harness.ts';
import {
  getRorInstitution,
  matchRorAffiliation,
  mergeInstitutionWithRor,
  normalizeRorId,
  normalizeRorInstitution,
  searchRorCandidates,
  searchRorInstitutions,
} from './ror-service.ts';

const ROR_RECORD = {
  id: 'https://ror.org/02f40zc51',
  names: [
    { value: 'USAL', types: ['acronym'] },
    { value: 'Universidad de Salamanca', lang: 'es', types: ['ror_display', 'label'] },
    { value: 'University of Salamanca', lang: 'en', types: ['label'] },
  ],
  domains: ['usal.es'],
  established: 1134,
  links: [
    { type: 'website', value: 'https://www.usal.es' },
    { type: 'wikipedia', value: 'https://en.wikipedia.org/wiki/University_of_Salamanca' },
  ],
  locations: [{ geonames_details: { name: 'Salamanca', country_name: 'Spain', country_code: 'ES', lat: 40.9, lng: -5.6 } }],
  relationships: [{ id: 'https://ror.org/04rxrdv16', label: 'Centro de Investigación del Cáncer', type: 'child' }],
  status: 'active',
  types: ['education', 'funder'],
};

test('normalizes ROR v2 institutional metadata', () => {
  const institution = normalizeRorInstitution(ROR_RECORD);
  assert.equal(institution!.display_name, 'Universidad de Salamanca');
  assert.deepEqual(institution!.localized_names, {
    en: 'University of Salamanca',
  });
  assert.equal(institution!.domains![0], 'usal.es');
  assert.equal(institution!.geo!.city, 'Salamanca');
  assert.equal(institution!.relationships![0].rorId, '04rxrdv16');
  assert.equal(institution!.rorVerified, true);
});

test('desktop resolves the current institutional identity from ROR, including when OpenAlex is unavailable', t => {
  // Synthetic v2 records, including a merger and an ambiguous historical mapping.
  const record = (all: string[], preferred: string | null = null) => normalizeRorInstitution({
    ...ROR_RECORD, external_ids: [{ type: 'wikidata', all, preferred }],
  });
  assert.equal(record(['Q120'])?.ids, undefined);
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  assert.equal(record(['Q120'])?.ids?.wikidata, 'Q120');
  assert.equal(record(['Q120', 'Q220'])?.ids, undefined);
  assert.equal(record(['Q120', 'Q220'], 'not an id')?.ids, undefined);
  assert.equal(record(['Q120', 'Q220'], 'Q320')?.ids, undefined);
  const current = record(['Q120', 'Q220'], 'Q220');
  assert.equal(current?.ids?.wikidata, 'Q220');
  const legacy = { ...current, id: 'https://openalex.org/I120', ids: {
    wikidata: 'Q120', wikipedia: 'https://en.wikipedia.org/wiki/University_of_Salamanca',
  } };
  assert.deepEqual(mergeInstitutionWithRor(legacy, current)?.ids, { ...legacy.ids, wikidata: 'Q220' });
  const unrelated = { ...legacy, ror: 'https://ror.org/04rxrdv16', display_name: 'Other institution' };
  assert.deepEqual(mergeInstitutionWithRor(unrelated, current), unrelated);
});

// ROR guarda los enlaces tal como los declaró la institución, y una parte de
// ellos sigue registrada en claro. El Explorer pasa `homepage_url` por
// `safeExternalUrl` y solo pinta la fila si sobrevive, así que ahí el enlace no
// quedaba muerto: «Web oficial» desaparecía sin dejar rastro.
test('sube a HTTPS los enlaces que ROR entrega en claro', () => {
  const institution = normalizeRorInstitution({
    ...ROR_RECORD,
    links: [
      { type: 'website', value: 'http://www.usal.es' },
      { type: 'wikipedia', value: 'http://es.wikipedia.org/wiki/Universidad_de_Salamanca' },
    ],
  });

  assert.equal(institution!.homepage_url, 'https://www.usal.es/');
  assert.equal(institution!.wikipedia_url, 'https://es.wikipedia.org/wiki/Universidad_de_Salamanca');
});

test('merges ROR identity without losing OpenAlex metrics', () => {
  const ror = normalizeRorInstitution(ROR_RECORD);
  const merged = mergeInstitutionWithRor({
    id: 'https://openalex.org/I123',
    display_name: 'University of Salamanca',
    works_count: 120000,
    cited_by_count: 4500000,
    summary_stats: { h_index: 200 },
  }, ror);
  assert.equal(merged!.id, 'https://openalex.org/I123');
  assert.equal(merged!.display_name, 'Universidad de Salamanca');
  assert.equal(merged!.localized_names!.en, 'University of Salamanca');
  assert.equal(merged!.works_count, 120000);
  assert.equal(merged!.summary_stats!.h_index, 200);
  assert.equal(merged!._metadataSource, 'openalex+ror');
});

test('normalizes full and compact ROR identifiers', () => {
  assert.equal(normalizeRorId('https://ror.org/02F40ZC51'), '02f40zc51');
  assert.equal(normalizeRorId('02f40zc51'), '02f40zc51');
  assert.equal(normalizeRorId(' ror.org/02f40zc51/ '), '02f40zc51');
  assert.equal(normalizeRorId('not-ror'), '');
});

test('a follow with only an OpenAlex ID cannot request an unrelated ROR record', async () => {
  await withStubbedFetch(async () => { throw new Error('Unrelated registry lookup'); }, async () => {
    for (const id of ['I2012345678', 'https://openalex.org/I2012345678', 'https://another.test/02f40zc51', '02f40zc51x']) {
      assert.equal(await getRorInstitution(id), null, id);
    }
  });
});

test('quoted organization queries do not reuse a broader unquoted search page', async () => {
  const queries: string[] = [];
  await withStubbedFetch(async input => {
    const query = new URL(String(input)).searchParams.get('query')!;
    queries.push(query);
    return Response.json({ items: query.startsWith('"') ? [ROR_RECORD] : [] });
  }, async () => {
    assert.deepEqual(await searchRorCandidates('Exact Phrase University'), []);
    assert.equal((await searchRorCandidates('"Exact Phrase University"')).length, 1);
    assert.equal((await searchRorCandidates('"Exact Phrase University"')).length, 1);
  });
  assert.deepEqual(queries, ['Exact Phrase University', '"Exact Phrase University"']);
});

test('the affiliation matcher sends the whole string and returns ROR’s proposals as normalized records', async () => {
  const affiliation = 'Departamento de Física, Universidad de Salamanca, 37008 Salamanca, Spain';
  const requested: URL[] = [];
  // Synthetic, in the shape of ROR's `?affiliation=` response: one usable item and a record without an id.
  await withStubbedFetch(async input => {
    requested.push(new URL(String(input)));
    return Response.json({ number_of_results: 2, items: [
      { chosen: true, score: 1, matching_type: 'SINGLE SEARCH', substring: affiliation, organization: ROR_RECORD },
      { chosen: false, score: 0.8, matching_type: 'SINGLE SEARCH', substring: affiliation, organization: { ...ROR_RECORD, id: undefined } },
    ] });
  }, async () => {
    const matches = await matchRorAffiliation(affiliation);
    assert.deepEqual(matches.map(match => [match.display_name, match.geo!.city]), [['Universidad de Salamanca', 'Salamanca']]);
  });
  assert.equal(requested.length, 1);
  assert.equal(requested[0].origin + requested[0].pathname, 'https://api.ror.org/v2/organizations');
  assert.deepEqual([...requested[0].searchParams], [['affiliation', affiliation]]);
});

test('institution searches reuse the same query and keep names in different scripts separate', async () => {
  const records: Record<string, typeof ROR_RECORD> = {
    'Universidad de Salamanca': ROR_RECORD,
    北京大学: { ...ROR_RECORD, id: 'https://ror.org/02v51f717', names: [{ value: '北京大学', lang: 'zh', types: ['ror_display', 'label'] }] },
    'Московский университет': { ...ROR_RECORD, id: 'https://ror.org/010pmpe69', names: [{ value: 'Московский университет', lang: 'ru', types: ['ror_display', 'label'] }] },
  };
  const queries: string[] = [];
  await withStubbedFetch(async input => {
    const query = new URL(String(input)).searchParams.get('query')!;
    queries.push(query);
    return Response.json({ items: [records[query]] });
  }, async () => {
    for (const name of Object.keys(records)) {
      const first = await searchRorInstitutions(name, 5);
      assert.deepEqual(first.map(institution => institution.display_name), [name]);
      assert.deepEqual(await searchRorInstitutions(name, 5), first);
    }
  });
  assert.deepEqual(queries, Object.keys(records));
});

test('cancelling one institution search leaves the shared ROR response on its deadline', async t => {
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', () => timeout(50));
  const stalled = t.mock.fn(dribblingFetch());
  await withStubbedFetch(stalled, async () => {
    const caller = new AbortController();
    const cancelled = searchRorInstitutions('deadline', 5, { signal: caller.signal });
    const waiting = searchRorCandidates('deadline');
    caller.abort();
    assert.deepEqual(await Promise.all([
      settleWithin(1000, () => cancelled),
      settleWithin(1000, () => waiting),
    ]), ['AbortError', 'TimeoutError']);
    assert.equal(stalled.mock.callCount(), 1);
  });
});

test('bounds ROR search cache (50) and entity cache (500) with LRU eviction and negative caching', async t => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: undefined });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const searchCounts = new Map<string, number>();
  const entityCounts = new Map<string, number>();
  await withStubbedFetch(async input => {
    const url = new URL(String(input));
    const query = url.searchParams.get('query');
    if (query !== null) {
      const attempt = (searchCounts.get(query) ?? 0) + 1;
      searchCounts.set(query, attempt);
      const index = Number(query.split('-').pop());
      const rorId = `08${String(index).padStart(7, '0')}`;
      return Response.json({ items: [{
        ...ROR_RECORD,
        id: `https://ror.org/${rorId}`,
        names: [{ value: `${query} #${attempt}`, lang: 'en', types: ['ror_display', 'label'] }],
      }] });
    }
    const rorId = url.pathname.split('/').pop()!;
    const attempt = (entityCounts.get(rorId) ?? 0) + 1;
    entityCounts.set(rorId, attempt);
    if (rorId === '000000000') return new Response(null, { status: 404 });
    return Response.json({
      ...ROR_RECORD,
      id: `https://ror.org/${rorId}`,
      names: [{ value: `Entity ${rorId} #${attempt}`, lang: 'en', types: ['ror_display', 'label'] }],
    });
  }, async () => {
    for (let i = 0; i < 50; i += 1) await searchRorCandidates(`evict-ror-query-${i}`);
    const touchedSearch0 = await searchRorCandidates('evict-ror-query-0');
    assert.equal(touchedSearch0[0]?.display_name, 'evict-ror-query-0 #1');
    const addedSearch50 = await searchRorCandidates('evict-ror-query-50');
    assert.equal(addedSearch50[0]?.display_name, 'evict-ror-query-50 #1');
    const cachedSearch0 = await searchRorCandidates('evict-ror-query-0');
    const refetchedSearch1 = await searchRorCandidates('evict-ror-query-1');
    assert.equal(searchCounts.get('evict-ror-query-0'), 1);
    assert.deepEqual(cachedSearch0, touchedSearch0);
    assert.equal(searchCounts.get('evict-ror-query-1'), 2);
    assert.equal(refetchedSearch1[0]?.display_name, 'evict-ror-query-1 #2');

    const rorId = (index: number) => `0${String(index).padStart(8, '0')}`;
    for (let i = 0; i < 500; i += 1) await getRorInstitution(rorId(i));
    // Entry 0 is a cached negative (404 -> null); reading it must hit cache and refresh LRU.
    assert.equal(await getRorInstitution(rorId(0)), null);
    assert.equal(entityCounts.get(rorId(0)), 1);

    const addedEntity500 = await getRorInstitution(rorId(500));
    assert.equal(addedEntity500?.display_name, `Entity ${rorId(500)} #1`);
    assert.equal(await getRorInstitution(rorId(0)), null);
    assert.equal(entityCounts.get(rorId(0)), 1, 'recently read negative ROR entry stays cached');
    const refetchedEntity1 = await getRorInstitution(rorId(1));
    assert.equal(entityCounts.get(rorId(1)), 2, 'least recently used ROR entry was evicted');
    assert.equal(refetchedEntity1?.display_name, `Entity ${rorId(1)} #2`);
  });
});
