import test from 'node:test';
import assert from 'node:assert/strict';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import {
  dribblingFetch,
  settleWithin,
  withStubbedFetch,
} from '../test-support/deadline-harness.ts';
import {
  fetchJson,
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

test('caches repeated institution searches in memory', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return ({
      ok: true,
      status: 200,
      json: async () => ({ items: [ROR_RECORD] }),
    } as Response);
  };

  try {
    const first = await searchRorInstitutions('Universidad de Salamanca', 5);
    const second = await searchRorInstitutions('Universidad de Salamanca', 5);

    assert.equal(fetchCount, 1);
    assert.equal(first[0].display_name, 'Universidad de Salamanca');
    assert.deepEqual(second, first);
  } finally {
    globalThis.fetch = originalFetch;
  }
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

test('searches in other scripts do not share one cache entry', async () => {
  const records: Record<string, typeof ROR_RECORD> = {
    北京大学: { ...ROR_RECORD, id: 'https://ror.org/02v51f717', names: [{ value: '北京大学', lang: 'zh', types: ['ror_display', 'label'] }] },
    'Московский университет': { ...ROR_RECORD, id: 'https://ror.org/010pmpe69', names: [{ value: 'Московский университет', lang: 'ru', types: ['ror_display', 'label'] }] },
  };
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async (input) => {
    fetchCount += 1;
    const query = new URL(String(input)).searchParams.get('query')!;
    return ({ ok: true, status: 200, json: async () => ({ items: [records[query]] }) } as Response);
  };

  try {
    // Both queries used to normalise to the same empty key, and to nothing
    // the relevance filter could keep.
    const chinese = await searchRorInstitutions('北京大学', 5);
    const russian = await searchRorInstitutions('Московский университет', 5);

    assert.equal(fetchCount, 2);
    assert.deepEqual(chinese.map(institution => institution.display_name), ['北京大学']);
    assert.deepEqual(russian.map(institution => institution.display_name), ['Московский университет']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the deadline covers a ROR body that never finishes', async () => {
  // Before the fix this cleared its timer as soon as the headers landed, so a
  // dribbling body waited for ever behind a seven-second deadline.
  await withStubbedFetch(dribblingFetch(), async () => {
    assert.equal(
      await settleWithin(1000, () => fetchJson('https://api.ror.org/v2/organizations?query=deadline', 50)),
      'TimeoutError',
    );
  });
});

test('a caller signal does not take the ROR deadline away with it', async () => {
  // `SearchPage` passes an abort signal on every keystroke. Under a `??` rule
  // that signal would have replaced the deadline and left the typeahead — the
  // busiest path this service has — unbounded again.
  const cancellation = new AbortController();
  await withStubbedFetch(dribblingFetch(), async () => {
    assert.equal(
      await settleWithin(1000, () => fetchJson(
        'https://api.ror.org/v2/organizations?query=deadline-with-signal',
        50,
        { signal: cancellation.signal },
      )),
      'TimeoutError',
    );
  });
});
