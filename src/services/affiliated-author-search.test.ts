import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { OpenAlexAuthor } from './adapters/open-alex-types.ts';
import type { Paper } from '../models/paper.ts';
import { openAlexClient } from './open-alex-client.ts';
import { searchAuthors } from './open-alex-service.ts';
import { searchEntities } from './entity-search-service.ts';
import { normalizeRorInstitution, searchRorCandidates, searchRorInstitutions } from './ror-service.ts';
import {
  affiliatedNameScore,
  findAffiliatedAuthors,
  findInstitutionInQuery,
  preferAffiliatedAuthorPapers,
  preferAffiliatedAuthors,
} from './affiliated-author-search.ts';
import { withStubbedFetch } from '../test-support/deadline-harness.ts';
import { deferred } from '../test-support/deferred.ts';

// Captured from ROR and OpenAlex on 2026-11-26; the file's `_note` says how
// each page was cut.
const fixture = JSON.parse(readFileSync(new URL('./affiliated-author-search.fixture.json', import.meta.url), 'utf8')) as {
  ror: Record<string, Array<Parameters<typeof normalizeRorInstitution>[0]>>;
  openalex: Record<string, OpenAlexAuthor[]>;
  autocomplete: Record<string, { count: number; results: Array<Pick<OpenAlexAuthor, 'id' | 'display_name'>> }>;
};
const rorPage = (query: string) => fixture.ror[query].map(normalizeRorInstitution).filter(institution => institution !== null);

const SALAMANCA = '02f40zc51';
const person = (id: string, display_name: string): OpenAlexAuthor => ({ id: `https://openalex.org/${id}`, display_name });
const LOPEZ_DIAZ = 'https://openalex.org/A5041699958';
const LOPEZ_FERNANDEZ = 'https://openalex.org/A5101849695';
const LOPEZ_MESONERO = 'https://openalex.org/A5032958577';
const LOPEZ_URRUTIA = 'https://openalex.org/A5023249755';

/** ROR answers each query with the captured page for `pageFor(query)`. */
function rorFetch(pageFor: (query: string) => string, asked: string[] = []) {
  return (async (input: RequestInfo | URL) => {
    const query = new URL(String(input)).searchParams.get('query')!;
    asked.push(query);
    return Response.json({ items: fixture.ror[pageFor(query)] });
  }) as typeof fetch;
}

/**
 * OpenAlex as captured: author searches by search text and ROR filter. The
 * autocomplete counts (`meta.count`) captured on 2026-11-26: "luis lopez" 11
 * at the three USAL, "luiz lopez" 0 and "lopez" 597 at Salamanca, answered
 * with no rows here, as more than a page; the fixture's `autocomplete`
 * answers (Stanford) come with their rows. Other counts a test passes are
 * synthetic and say so.
 */
const CAPTURED_COUNTS = { 'luis lopez': 11 };
function openAlexAnswer(requests: URL[], extraCounts: Record<string, number> = {}, pages: Record<string, string | OpenAlexAuthor[]> = {}, index: OpenAlexAuthor[] = [], failures: Record<string, Error> = {}) {
  const counts: Record<string, number> = { ...CAPTURED_COUNTS, ...extraCounts };
  return async (raw: string | URL) => {
    const url = new URL(raw);
    requests.push(url);
    // The whole query in the author index, as the palette asks it (synthetic).
    if (!url.searchParams.has('filter')) return Response.json({ meta: { count: index.length }, results: index });
    const rors = url.searchParams.get('filter')!.replace('affiliations.institution.ror:', '');
    if (url.pathname === '/autocomplete/authors') {
      const captured = fixture.autocomplete[`${url.searchParams.get('q')} @ ${rors}`];
      if (captured) return Response.json({ meta: { count: captured.count }, results: captured.results });
      const fail = failures[url.searchParams.get('q')!];
      if (fail) throw fail;
      return Response.json({ meta: { count: counts[url.searchParams.get('q')!] ?? 0 }, results: [] });
    }
    const key = `${url.searchParams.get('search')} @ ${rors}`;
    const answer = pages[key] || key;
    const page = typeof answer === 'string' ? fixture.openalex[answer] : answer;
    assert.ok(page, `no captured page for ${url}`);
    return Response.json({ meta: { count: page.length }, results: page });
  };
}

test('finds the institution a query ends with by its ROR acronym, label or English name', () => {
  const usal = rorPage('Luis lopez USAL');
  const salamanca = rorPage('Luiz Lopez University of salamanca');
  const cases: Array<[string, typeof usal, string, string[]]> = [
    // "USAL" is the acronym of three universities on ROR's page.
    ['Luis lopez USAL', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['luis lópez usal', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['López, Luis (USAL)', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['Luis López at USAL', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['Luiz Lopez University of salamanca', salamanca, 'luiz lopez', [SALAMANCA]],
    ['Luis lopez Universidad de Salamanca', salamanca, 'luis lopez', [SALAMANCA]],
    // An acronym typed capitalised, as a name is.
    ['Luis López Usal', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    // Initials go: "authorSearchValues" drops them from display names too.
    ['Luis A. López USAL', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['L. Lopez-Diaz USAL', usal, 'lopez diaz', ['029efta16', '05qfavd56', SALAMANCA]],
    // Given names that are also articles elsewhere.
    ['Des Higgins USAL', usal, 'des higgins', ['029efta16', '05qfavd56', SALAMANCA]],
    ['El Mehdi Benali USAL', usal, 'el mehdi benali', ['029efta16', '05qfavd56', SALAMANCA]],
    ['Luis López de la Universidad de Salamanca', salamanca, 'luis lopez', [SALAMANCA]],
    // Korean given names that are a phrase word or an article elsewhere.
    ['In So Kweon USAL', usal, 'in so kweon', ['029efta16', '05qfavd56', SALAMANCA]],
    ['Il-Doo Kim USAL', usal, 'il doo kim', ['029efta16', '05qfavd56', SALAMANCA]],
    // A surname that is also a connector.
    ['Abhijit De USAL', usal, 'abhijit de', ['029efta16', '05qfavd56', SALAMANCA]],
    // A title before the name is not part of it.
    ['Dr. Luis López USAL', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
    ['Prof. Luis Lopez USAL', usal, 'luis lopez', ['029efta16', '05qfavd56', SALAMANCA]],
  ];
  for (const [query, page, name, rors] of cases) {
    const found = findInstitutionInQuery(query, page);
    assert.equal(found?.name, name, query);
    assert.deepEqual(found.institutions.map(institution => institution._rorId).sort(), [...rors].sort(), query);
  }
});

test('leaves alone queries that are not a person plus an institution', () => {
  const salamanca = rorPage('Universidad de Salamanca');
  const usal = rorPage('Luis lopez USAL');
  for (const [query, page] of [
    ['Universidad de Salamanca', salamanca],
    ['University of Salamanca', salamanca],
    // A surname alone is as likely a place or a topic.
    ['Lopez USAL', usal],
    // Titles and topics that end with the institution.
    ['Los orígenes de la Universidad de Salamanca', salamanca],
    ['Machine learning for USAL', usal],
    // A phrase word is a given name only as the first word.
    ['Learning in context USAL', usal],
    ['Hospital Clinico USAL', usal],
    ['COVID 19 USAL', usal],
    // At the start the acronym is most often a word of a topic.
    ['USAL Luis Lopez', usal],
    ['usal luis lopez', usal],
    // Full names whose surname ROR lists as an acronym.
    ['Jun Ho Kim', rorPage('Jun Ho Kim')],
    ['Hui Min Sun', rorPage('Hui Min Sun')],
    ['Raj Kumar Das', rorPage('Raj Kumar Das')],
    ['raj kumar das', rorPage('Raj Kumar Das')],
    // A country, though ROR lists USA as five organisations' acronym.
    ['Luis lopez USA', rorPage('Luis lopez USA')],
  ] as const) {
    assert.equal(findInstitutionInQuery(query, page), null, query);
  }
});

test('scores a name in order above the same words in another order, and one letter off below both', () => {
  const author = { display_name: 'Luis Lopez-Diaz' };
  const inOrder = affiliatedNameScore('luis lopez', author);
  const reversed = affiliatedNameScore('lopez luis', author);
  const oneOff = affiliatedNameScore('luiz lopez', author);
  assert.ok(inOrder > reversed, `${inOrder} > ${reversed}`);
  assert.ok(oneOff > 0, 'Luiz is Luis one letter off');
  assert.ok(inOrder > oneOff, `${inOrder} > ${oneOff}`);
  assert.ok(affiliatedNameScore('luis lopez', { display_name: 'Luis López' }) > inOrder, 'the exact name comes first');
  for (const display_name of ['Carolina López', 'L. López', 'Luis Vecino', 'Luiz Vázquez-Suárez']) {
    assert.equal(affiliatedNameScore('luiz lopez', { display_name }), 0, display_name);
  }
  // Two letters off in one word is another name.
  assert.equal(affiliatedNameScore('luxx lopez', author), 0);
});

test('"Luis lopez USAL" finds the Luis López of Salamanca with one ROR request, one count and one search', async t => {
  const requests: URL[] = [];
  const asked: string[] = [];
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests));

  const found = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL', asked), () => findAffiliatedAuthors('Luis lopez USAL'));

  assert.deepEqual(asked, ['Luis lopez USAL']);
  assert.deepEqual(requests.map(url => url.pathname), ['/autocomplete/authors', '/authors']);
  assert.equal(requests[1].searchParams.get('search'), 'luis lopez');
  assert.match(requests[1].searchParams.get('filter')!, /^affiliations\.institution\.ror:/);
  // The four whose name starts "Luis López", those Salamanca still lists
  // first and the more cited first among them.
  assert.deepEqual(found!.authors.slice(0, 4).map(author => author.id), [LOPEZ_DIAZ, LOPEZ_FERNANDEZ, LOPEZ_MESONERO, LOPEZ_URRUTIA]);
  const names = found!.authors.map(author => author.display_name);
  for (const other of ['Carolina López', 'Judith López', 'L. López', 'Luis Vecino', 'Victor del Carmen Avendaño Porras']) {
    assert.ok(!names.includes(other), other);
  }
  // Ten rows; the one whose words are out of order is the eleventh match.
  assert.equal(found!.authors.length, 10);
  assert.ok(names.includes('José Luís López-Campos'));
  assert.ok(!names.includes('Genaro Luis García López'), 'words out of order rank below every name in order');
  assert.equal(found!.authors[0].institution, 'Universidad de Salamanca');
  assert.equal(found!.authors[0].works_count, 195);
  assert.equal(found!.authors[0].orcid, undefined);
  assert.equal(found!.authors[0].affiliationQuery, 'Luis lopez USAL');
});

test('"Luiz Lopez University of salamanca" finds Luis López-Díaz through the words someone there has', async t => {
  const requests: URL[] = [];
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { luiz: 14, lopez: 597 }));

  const found = await withStubbedFetch(rorFetch(() => 'Luiz Lopez University of salamanca'), () => findAffiliatedAuthors('Luiz Lopez University of salamanca'));

  assert.deepEqual(found!.authors.slice(0, 3).map(author => author.id), [LOPEZ_DIAZ, LOPEZ_FERNANDEZ, LOPEZ_MESONERO]);
  assert.ok(!found!.authors.some(author => author.display_name === 'Luiz Vázquez-Suárez'));
  const searches = requests.filter(url => url.pathname === '/authors').map(url => url.searchParams.get('search'));
  // Nobody there is called "luiz lopez", so its ten-unit search is not
  // asked, and of the two words the commoner one is.
  assert.deepEqual(searches, ['lopez']);
  assert.equal(requests.filter(url => url.pathname === '/autocomplete/authors').length, 3);
});

test('a word nobody at the institution has costs its count and no search', async t => {
  const requests: URL[] = [];
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { lopez: 597 }));

  const found = await withStubbedFetch(rorFetch(() => 'Luiz Lopez University of salamanca'), () => findAffiliatedAuthors('Luiz Lopez University of Salamanca'));

  assert.equal(found!.authors[0].id, LOPEZ_DIAZ);
  const searches = requests.filter(url => url.pathname === '/authors').map(url => url.searchParams.get('search'));
  assert.deepEqual(searches, ['lopez']);
});

test('an acronym typed in lowercase counts only when the whole query names no author', async t => {
  const requests: URL[] = [];
  const unnamed = t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests));
  const found = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => findAffiliatedAuthors('luis lópez usal'));
  assert.equal(found!.authors[0].id, LOPEZ_DIAZ);
  assert.deepEqual(requests.map(url => url.pathname), ['/authors', '/autocomplete/authors', '/authors']);
  assert.equal(requests[0].searchParams.has('filter'), false, 'the whole query, as the palette asks it');

  // A lowercase acronym after a capitalised name counts the same way.
  requests.length = 0;
  const mixed = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => findAffiliatedAuthors('Luis lopez usal'));
  assert.equal(mixed!.authors[0].id, LOPEZ_DIAZ);

  // "ana maria lima" ends with LIMA, two laboratories' acronym, and is a name.
  requests.length = 0;
  // Restored first: a second mock of the same method would outlive the test.
  unnamed.mock.restore();
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, {}, {}, [person('A7', 'Ana Maria Lima')]));
  const lima = await withStubbedFetch(rorFetch(() => 'ana maria lima'), () => findAffiliatedAuthors('ana maria lima'));
  assert.equal(lima, null);
  assert.equal(requests.length, 1, 'no affiliated search');
});

test('a topic before an acronym costs three counts and the search of the commoner word that may hold a name', async t => {
  const requests: URL[] = [];
  // Counts and page captured for the nine institutions ROR gave this query
  // live (0, 2 and 64), applied to the three the fixture keeps.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { 'deep learning': 0, learning: 2, deep: 64 }, {
    'deep @ 02yyma482|04mtcj695|047m6hg73': 'deep @ nine MIT acronym institutions',
  }));
  const found = await withStubbedFetch(rorFetch(() => 'deep learning MIT'), () => findAffiliatedAuthors('deep learning MIT'));
  assert.deepEqual(found!.authors, []);
  assert.deepEqual(requests.map(url => url.searchParams.get('q') ?? `search=${url.searchParams.get('search')}`),
    ['deep learning', 'learning', 'deep', 'search=deep']);
});

test('a topic whose few holders are all shown costs three counts and no search', async t => {
  const requests: URL[] = [];
  // Captured: at Stanford "machine learning" counts Justin Johnson and Hui
  // Lan, "learning" and "machine" five each, none called that.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests));
  const found = await withStubbedFetch(rorFetch(() => 'machine learning Stanford University'), () => findAffiliatedAuthors('machine learning Stanford University'));
  assert.deepEqual(found!.authors, []);
  assert.deepEqual(requests.map(url => url.pathname), Array(3).fill('/autocomplete/authors'));
});

test('a name nobody there might hold after a fruitless search asks no second search', async t => {
  const requests: URL[] = [];
  // Synthetic: more than a page share the whole phrase, the search finds none
  // of them called that, and each word alone counts no one.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { 'deep learning': 12, deep: 0, learning: 0 }, {
    'deep learning @ 02yyma482|04mtcj695|047m6hg73': [],
  }));
  const found = await withStubbedFetch(rorFetch(() => 'deep learning MIT'), () => findAffiliatedAuthors('deep learning MIT'));
  assert.deepEqual(found!.authors, []);
  assert.deepEqual(requests.map(url => url.searchParams.get('q') ?? `search=${url.searchParams.get('search')}`),
    ['deep learning', 'search=deep learning', 'learning', 'deep']);
});

test('the fallback after a fruitless search searches the commoner word', async t => {
  const requests: URL[] = [];
  // Synthetic counts: the phrase and both words exceed a page.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { 'deep learning': 12, deep: 64, learning: 20 }, {
    'deep learning @ 02yyma482|04mtcj695|047m6hg73': [],
    'deep @ 02yyma482|04mtcj695|047m6hg73': 'deep @ nine MIT acronym institutions',
  }));
  await withStubbedFetch(rorFetch(() => 'deep learning MIT'), () => findAffiliatedAuthors('deep learning MIT'));
  assert.deepEqual(requests.filter(url => url.pathname === '/authors').map(url => url.searchParams.get('search')),
    ['deep learning', 'deep']);
});

test('a misspelt name whose words nobody there has asks no search', async t => {
  const requests: URL[] = [];
  // Synthetic: neither "luiz" nor "lopez" counts anyone.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { luiz: 0, lopez: 0 }));
  const found = await withStubbedFetch(rorFetch(() => 'Luiz Lopez University of salamanca'), () => findAffiliatedAuthors('Luiz Lopez University of salamanca'));
  assert.deepEqual(found!.authors, []);
  assert.ok(!requests.some(url => url.pathname === '/authors'));
});

test('a count that fails stops the fallback instead of reading as nobody', async t => {
  const requests: URL[] = [];
  const outage = new Error('OpenAlex rate limit is active');
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { luiz: 14 }, {}, [], { lopez: outage }));
  await assert.rejects(
    withStubbedFetch(rorFetch(() => 'Luiz Lopez University of salamanca'), () => findAffiliatedAuthors('Luiz Lopez University of salamanca')),
    error => error === outage,
  );
  assert.ok(!requests.some(url => url.pathname === '/authors'), 'no search for "luiz"');
});

test('no search is sent once the lookup has run out of time', async t => {
  const requests: URL[] = [];
  const answer = openAlexAnswer(requests);
  let skew = 0;
  const now = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => now() + skew);
  t.mock.method(openAlexClient, 'fetch', async (raw: string | URL) => {
    // The count answers just as the three seconds run out.
    if (new URL(raw).pathname === '/autocomplete/authors') skew += 3_100;
    return answer(raw);
  });
  await assert.rejects(
    withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => findAffiliatedAuthors('Luis lopez USAL')),
    { name: 'TimeoutError' },
  );
  assert.ok(!requests.some(url => url.pathname === '/authors'), 'the ten-unit search is not paid for nothing');
});

test('the whole-name check does not cancel the palette\'s own author search when it stops waiting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = deferred();
  let indexCalls = 0;
  const realFetch = openAlexClient.fetchImpl;
  t.after(() => { openAlexClient.fetchImpl = realFetch; });
  openAlexClient.fetchImpl = async (raw, init = {}) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === '/authors' && !url.searchParams.has('filter')) {
      indexCalls += 1;
      await answer.promise;
      init.signal?.throwIfAborted();
      return Response.json({ results: [{ id: 'https://openalex.org/A8', display_name: 'Maria Garcia Usal' }] });
    }
    return Response.json({ meta: { count: 0 }, results: [] });
  };
  const section = new AbortController();
  await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), async () => {
    // The section closes before the palette joins. Its lookup should still
    // supply the palette's answer when the index replies after the deadline.
    const lookup = findAffiliatedAuthors('maria garcia usal', { signal: section.signal });
    await t.waitFor(() => assert.equal(indexCalls, 1));
    section.abort(new DOMException('The section ran out of time', 'TimeoutError'));
    await assert.rejects(lookup, { code: 'aborted', cause: section.signal.reason });
    const joined = searchAuthors('maria garcia usal', { signal: new AbortController().signal, typeahead: true, throwOnError: true });
    t.mock.timers.tick(3_400);
    answer.resolve();
    assert.deepEqual((await joined).map(author => author.id), ['https://openalex.org/A8']);
    assert.equal(indexCalls, 1);
  });
});

test('changing the query cancels a palette request even after both affiliation checks join it', async t => {
  const query = new AbortController();
  const lookup = t.mock.method(openAlexClient, 'fetch');
  const answer = deferred();
  const requests: AbortSignal[] = [];
  const realFetch = openAlexClient.fetchImpl;
  t.after(() => { openAlexClient.fetchImpl = realFetch; });
  openAlexClient.fetchImpl = async (_raw, init) => {
    requests.push(init!.signal!);
    await answer.promise;
    init!.signal!.throwIfAborted();
    return Response.json({ results: [] });
  };
  await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), async () => {
    const text = 'julia garcia usal';
    const palette = searchEntities(text, { signal: query.signal, onUpdate() {} }).ask('authors');
    const papers = preferAffiliatedAuthorPapers(text, query.signal, async () => []);
    try {
      await t.waitFor(() => assert.equal(lookup.mock.callCount(), 3));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].aborted, false);
      query.abort();
      assert.equal(requests[0].aborted, true);
    } finally {
      answer.resolve();
      await Promise.all([palette, papers]);
    }
  });
});

test('a whole-name check that runs out of time in the queue spends no search units', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hold = deferred();
  const calls = t.mock.method(openAlexClient, 'fetch');
  const sent: string[] = [];
  const realFetch = openAlexClient.fetchImpl;
  t.after(() => { openAlexClient.fetchImpl = realFetch; });
  openAlexClient.fetchImpl = async raw => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === '/hold') await hold.promise;
    else sent.push(url.href);
    return Response.json({ results: [] });
  };
  const busy = Array.from({ length: openAlexClient.maxConcurrent + 1 }, (_, i) =>
    openAlexClient.json('https://api.openalex.org/hold?i=' + i, { priority: true }));
  await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), async () => {
    try {
      const lookup = findAffiliatedAuthors('luisa garcia usal');
      await t.waitFor(() => assert.equal(calls.mock.callCount(), busy.length + 1));
      t.mock.timers.tick(3_400);
      await assert.rejects(lookup, { name: 'TimeoutError' });
    } finally {
      hold.resolve();
      await Promise.all(busy);
    }
    assert.deepEqual(sent, []);
  });
});

test('a query of two words, or one naming no institution, asks OpenAlex nothing', async t => {
  const requests: URL[] = [];
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests));
  const asked: string[] = [];

  await withStubbedFetch(rorFetch(() => 'Universidad de Salamanca', asked), async () => {
    assert.equal(await findAffiliatedAuthors('Wei Zhang'), null);
    assert.equal(await findAffiliatedAuthors('Attention is all you need'), null);
  });

  assert.deepEqual(asked, ['Attention is all you need']);
  assert.equal(requests.length, 0);
});

test('a slow ROR answer is asked once and kept when the author search stops waiting', async t => {
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer([]));
  const asked: string[] = [];
  const slow = (async (input: RequestInfo | URL) => {
    await new Promise(resolve => setTimeout(resolve, 2_000));
    return rorFetch(() => 'Luis lopez USAL', asked)(input);
  }) as typeof fetch;
  await withStubbedFetch(slow, async () => {
    await assert.rejects(findAffiliatedAuthors('Maria Perez USAL'), { name: 'TimeoutError' });
    // The institutions section, asking the same query, gets that one answer.
    const institutions = await searchRorCandidates('Maria Perez USAL');
    assert.ok(institutions.length > 0);
  });
  assert.deepEqual(asked, ['Maria Perez USAL']);
});

test('the institutions section and the author search share one ROR answer', async () => {
  const asked: string[] = [];
  await withStubbedFetch(rorFetch(() => 'Universidad de Salamanca', asked), async () => {
    const candidates = await searchRorCandidates('Raúl Muñoz Universidad de Salamanca');
    const institutions = await searchRorInstitutions('Raúl Muñoz Universidad de Salamanca', 20);
    assert.equal(candidates.length, 2);
    // The relevance filter still drops what the whole query does not match.
    assert.ok(institutions.length < candidates.length);
  });
  assert.equal(asked.length, 1);
});

test('the authors section keeps an exact name first, then the affiliated authors, then the rest', async t => {
  // The Salamanca page through the misspelt name: three Luis López match.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer([], { lopez: 597 }));
  const results = await withStubbedFetch(rorFetch(() => 'Luiz Lopez University of salamanca'), () => preferAffiliatedAuthors(
    'Luiz Lopez University of salamanca',
    new AbortController().signal,
    async () => [person('A2', 'Luiz Lopez University'), person('A1', 'Luiz Lopez University of Salamanca')],
  ));
  const ids = results.map(author => author.id);
  assert.equal(ids[0], 'https://openalex.org/A1');
  assert.deepEqual(ids.slice(1, 4), [LOPEZ_DIAZ, LOPEZ_FERNANDEZ, LOPEZ_MESONERO]);
  assert.equal(ids.at(-1), 'https://openalex.org/A2');
});

test('a slow affiliated lookup leaves the plain authors in time', async t => {
  t.mock.method(openAlexClient, 'fetch', () => new Promise(() => {}));
  const plain = [person('A9', 'Luis López')];
  const started = Date.now();
  const results = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthors(
    'luis lopez usal', new AbortController().signal, async () => plain,
  ));
  assert.equal(results, plain);
  assert.ok(Date.now() - started < 4500, `answered after ${Date.now() - started} ms, inside the page's 5 s with 1.5 s of enrichment`);
});

test('the authors section survives either search failing alone', async t => {
  const outage = new Error('OpenAlex rate limit is active');
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer([]));
  await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), async () => {
    const affiliatedOnly = await preferAffiliatedAuthors('Luis lopez USAL', new AbortController().signal, async () => { throw outage; });
    assert.equal(affiliatedOnly[0].id, LOPEZ_DIAZ);
  });

  const plain = [person('A9', 'Wei Zhang')];
  await withStubbedFetch(async () => { throw new Error('ROR is down'); }, async () => {
    assert.equal(await preferAffiliatedAuthors('Wei Zhang Tsinghua University', new AbortController().signal, async () => plain), plain);
    await assert.rejects(
      preferAffiliatedAuthors('Wei Zhang Tsinghua University', new AbortController().signal, async () => { throw outage; }),
      error => error === outage,
    );
  });
});

// Synthetic works and papers: the order and the fallbacks are under test,
// not the work format.
const work = (id: string, title: string) => ({
  id: `https://openalex.org/${id}`, title, display_name: title, type: 'article', publication_year: 2020,
  authorships: [{ author: { id: LOPEZ_DIAZ, display_name: 'Luis Lopez-Diaz' } }],
});
const titled = (id: string, title: string) => ({ id: `openalex:${id}`, title, authors: [], abstract: '', sources: { primary: 'openalex', enrichedBy: [] } }) as Paper;

test('the papers section leads with the works of the author the query names', async t => {
  const requests: URL[] = [];
  // Synthetic: the captured page cut to Luis Lopez-Diaz, the only Luis López.
  const lopezDiaz = fixture.openalex['luis lopez @ 029efta16|05qfavd56|02f40zc51'].filter(author => author.id === LOPEZ_DIAZ);
  const answer = openAlexAnswer(requests, {}, { 'luis lopez @ 029efta16|05qfavd56|02f40zc51': lopezDiaz });
  t.mock.method(openAlexClient, 'fetch', async (raw: string | URL) => {
    const url = new URL(raw);
    if (url.pathname !== '/works') return answer(raw);
    requests.push(url);
    return Response.json({ meta: { count: 2 }, results: [work('W1', 'Micromagnetic simulations of ring magnets'), work('W2', 'Spin transfer torque in nanopillars')] });
  });

  const papers = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthorPapers(
    'Luis lopez USAL', new AbortController().signal, async () => [titled('W9', 'Luis López: a portrait')],
  ));

  assert.deepEqual(papers.map(paper => paper.title), ['Micromagnetic simulations of ring magnets', 'Spin transfer torque in nanopillars', 'Luis López: a portrait']);
  const works = requests.find(url => url.pathname === '/works')!;
  assert.equal(works.searchParams.get('filter'), 'authorships.author.id:A5041699958');
});

test('namesakes tied on the name lead the papers section with their works together', async t => {
  const requests: URL[] = [];
  const answer = openAlexAnswer(requests);
  t.mock.method(openAlexClient, 'fetch', async (raw: string | URL) => {
    const url = new URL(raw);
    if (url.pathname !== '/works') return answer(raw);
    requests.push(url);
    return Response.json({ meta: { count: 201 }, results: [work('W1', 'Opportunities and challenges for spintronics'), work('W2', 'Vortex formation in narrow ferromagnetic rings')] });
  });
  // Captured: four "Luis López-…" start with the name at USAL.
  const papers = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthorPapers(
    'Luis lopez USAL', new AbortController().signal, async () => [titled('W9', 'Luis López: a portrait')],
  ));

  const works = requests.filter(url => url.pathname === '/works');
  assert.equal(works.length, 1);
  assert.equal(works[0].searchParams.get('filter'), 'authorships.author.id:A5041699958|A5101849695|A5032958577|A5023249755');
  assert.equal(works[0].searchParams.get('sort'), 'cited_by_count:desc');
  assert.deepEqual(papers.map(paper => paper.title), ['Opportunities and challenges for spintronics', 'Vortex formation in narrow ferromagnetic rings', 'Luis López: a portrait']);
});

test('names that hold the query inside tie whatever their length', async t => {
  const requests: URL[] = [];
  // Synthetic: two authors whose names hold "maria garcia"; the longer name scores half a point lower.
  const two = [person('A201', 'Ana Maria Garcia'), person('A202', 'Ana Maria Garcia Lopez')].map(author => ({ ...author, last_known_institutions: [] }));
  const answer = openAlexAnswer(requests, { 'maria garcia': 11 }, { 'maria garcia @ 029efta16|05qfavd56|02f40zc51': two });
  t.mock.method(openAlexClient, 'fetch', async (raw: string | URL) => {
    const url = new URL(raw);
    if (url.pathname !== '/works') return answer(raw);
    requests.push(url);
    return Response.json({ meta: { count: 1 }, results: [work('W1', 'A study of both')] });
  });
  await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthorPapers(
    'Maria Garcia USAL', new AbortController().signal, async () => [],
  ));
  const works = requests.filter(url => url.pathname === '/works');
  assert.equal(works.length, 1);
  assert.equal(works[0].searchParams.get('filter'), 'authorships.author.id:A201|A202');
});

test('more than five namesakes tied on the name add no works', async t => {
  const requests: URL[] = [];
  // Synthetic: six authors called exactly Luis López at USAL.
  const six = Array.from({ length: 6 }, (_, index) => ({ ...person(`A10${index}`, 'Luis López'), last_known_institutions: [] }));
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, {}, { 'luis lopez @ 029efta16|05qfavd56|02f40zc51': six }));
  const byTitle = [titled('W9', 'Luis López: a portrait')];
  const papers = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthorPapers(
    'Luis lopez USAL', new AbortController().signal, async () => byTitle,
  ));
  assert.equal(papers, byTitle);
  assert.ok(!requests.some(url => url.pathname === '/works'));
});

test('a name matched only out of order adds no works to the papers section', async t => {
  const requests: URL[] = [];
  // Synthetic: the captured page, cut to Luis Lopez-Diaz alone, and its
  // count answer the reversed words.
  t.mock.method(openAlexClient, 'fetch', openAlexAnswer(requests, { 'lopez luis': 11 }, {
    'lopez luis @ 029efta16|05qfavd56|02f40zc51': fixture.openalex['luis lopez @ 029efta16|05qfavd56|02f40zc51'].filter(author => author.id === LOPEZ_DIAZ),
  }));
  const byTitle = [titled('W9', 'Lopez Luis USAL')];
  const papers = await withStubbedFetch(rorFetch(() => 'Luis lopez USAL'), () => preferAffiliatedAuthorPapers(
    'lopez luis USAL', new AbortController().signal, async () => byTitle,
  ));
  assert.equal(papers, byTitle);
  assert.ok(!requests.some(url => url.pathname === '/works'));
});

test('without an author the papers section is the title search, failure included', async () => {
  const byTitle = [titled('W9', 'Attention Is All You Need')];
  const failure = new Error('Paper search timed out');
  await withStubbedFetch(rorFetch(() => 'Universidad de Salamanca'), async () => {
    assert.equal(await preferAffiliatedAuthorPapers('Attention is all you need', new AbortController().signal, async () => byTitle), byTitle);
    await assert.rejects(
      preferAffiliatedAuthorPapers('Attention is all you need', new AbortController().signal, async () => { throw failure; }),
      error => error === failure,
    );
  });
});
