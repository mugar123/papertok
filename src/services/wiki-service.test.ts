import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getEntityWikiInfo,
  getEntityWikiInfoByIdentity,
  fetchWikidataLogo,
  loadEntityWikiInfo,
  mapWikipediaSearchResponse,
  resolveEntityWikiIdentity,
  wikidataIdFromOpenAlexIds,
} from './wiki-service.ts';

// Shapes copied from real answers (2026-09-24): wbgetentities keys entities by
// QID ("-1" when a title is unknown), and the query API keys pages by pageid
// ("-1" when missing) and carries `pageprops.wikibase_item` after a redirect.
function wikidataEntity(qid: string, sitelinks: ArrayLike<unknown>|{ [s: string]: unknown; }) {
  return {
    entities: {
      [qid]: {
        type: 'item',
        id: qid,
        sitelinks: Object.fromEntries(Object.entries(sitelinks)
          .map(([site, title]) => [site, { site, title, badges: [] }])),
      },
    },
    success: 1,
  };
}

function wikipediaPage({ title, extract, qid, lang = 'en', thumbnail = null, pageid = 101 }: { title: string; extract?: string; qid?: string; lang?: string; thumbnail?: string | null; pageid?: number }) {
  return {
    batchcomplete: '',
    query: {
      pages: {
        [pageid]: {
          pageid,
          ns: 0,
          title,
          extract,
          ...(thumbnail ? { thumbnail: { source: thumbnail, width: 480, height: 300 } } : {}),
          contentmodel: 'wikitext',
          pagelanguage: lang,
          fullurl: `https://${lang}.wikipedia.org/wiki/${title.replace(/ /g, '_')}`,
          pageprops: { wikibase_item: qid },
        },
      },
    },
  };
}

// Answers by host + the parameter that identifies the question, and records
// every URL asked, so a test can prove which requests never happened.
function stubWikiFetch(t: import('node:test').TestContext, routes: { match: (url: URL) => boolean; body?: unknown; ok?: boolean }[]) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requested: string[] = [];
  globalThis.fetch = async (url) => {
    const requestUrl = new URL(url as string | URL);
    requested.push(requestUrl.toString());
    const route = routes.find(candidate => candidate.match(requestUrl));
    if (!route) return { ok: false, status: 404, async json() { return {}; } } as Response;
    return { ok: route.ok ?? true, status: route.ok === false ? 500 : 200, async json() { return route.body; } } as Response;
  };
  return requested;
}

const isWikidata = (params: ArrayLike<unknown>|{ [s: string]: unknown; }) => (url: { host: string; searchParams: { get: (arg0: string) => unknown; }; }) => url.host === 'www.wikidata.org'
  && Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
const isWikipediaTitle = (lang: string, title: string) => (url: URL) => url.host === `${lang}.wikipedia.org`
  && url.searchParams.get('titles') === title;
const isWikipediaSearch = (lang: string) => (url: URL) => url.host === `${lang}.wikipedia.org`
  && url.searchParams.get('generator') === 'search';

test('reads the Wikidata id OpenAlex gives in any of its three spellings', () => {
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'https://www.wikidata.org/wiki/Q16909647' }), 'Q16909647');
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'https://www.wikidata.org/entity/Q180445' }), 'Q180445');
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'http://www.wikidata.org/entity/Q162555' }), 'Q162555');
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'Q34433' }), 'Q34433');
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'https://example.org/Q1' }), '');
  assert.equal(wikidataIdFromOpenAlexIds({ wikidata: 'not an id' }), '');
  assert.equal(wikidataIdFromOpenAlexIds(null), '');
});

test('an OpenAlex entity is identified by its Wikidata id, a topic by its English article', () => {
  assert.deepEqual(
    resolveEntityWikiIdentity({ id: 'https://openalex.org/C2779256057', ids: { wikidata: 'https://www.wikidata.org/wiki/Q16909647' } }),
    { qid: 'Q16909647', enwikiTitle: '' },
  );
  assert.deepEqual(
    resolveEntityWikiIdentity({ id: 'https://openalex.org/T10336', ids: { wikipedia: 'https://en.wikipedia.org/wiki/Cancer_stem_cell' } }),
    { qid: '', enwikiTitle: 'Cancer stem cell' },
  );
  assert.deepEqual(
    resolveEntityWikiIdentity({ ids: { wikipedia: 'http://en.wikipedia.org/wiki/Schr%C3%B6dinger_equation' } }),
    { qid: '', enwikiTitle: 'Schrödinger equation' },
  );
  // A non-English article is not an identity the resolver can use.
  assert.equal(resolveEntityWikiIdentity({ ids: { wikipedia: 'https://fr.wikipedia.org/wiki/Cancer' } }), null);
  assert.equal(resolveEntityWikiIdentity({ id: 'https://openalex.org/I1', ids: {} }), null);
  assert.equal(resolveEntityWikiIdentity(null), null);
});

test('a concept reads its English article, found by identity and never by search', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q11190' }), body: wikidataEntity('Q11190', { enwiki: 'Medicine', eswiki: 'Medicina' }) },
    { match: isWikipediaTitle('en', 'Medicine'), body: wikipediaPage({ title: 'Medicine', extract: 'Medicine is the science of health.', qid: 'Q11190', thumbnail: 'https://upload.wikimedia.org/medicine.jpg' }) },
    { match: isWikipediaSearch('en'), body: wikipediaPage({ title: 'Medicine (song)', extract: 'Medicine is a song by Shakira.', qid: 'Q17040952' }) },
  ]);

  const result = await getEntityWikiInfoByIdentity({ qid: 'Q11190' });

  assert.deepEqual(result, {
    source: 'wikipedia',
    title: 'Medicine',
    extract: 'Medicine is the science of health.',
    thumbnail: 'https://upload.wikimedia.org/medicine.jpg',
    url: 'https://en.wikipedia.org/wiki/Medicine',
    language: 'en',
  });
  assert.equal(requested.some(url => url.includes('generator=search')), false);
});

test('an item without an English article gives no box', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q7654321' }), body: wikidataEntity('Q7654321', { eswiki: 'Solo en español' }) },
  ]);

  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q7654321' }), null);
  assert.equal(requested.some(url => url.includes('wikipedia.org')), false);
});

test('a topic known only by its English article is resolved through Wikidata', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ sites: 'enwiki', titles: 'Cancer stem cell' }), body: wikidataEntity('Q1638475', { enwiki: 'Cancer stem cell', eswiki: 'Célula madre cancerosa' }) },
    { match: isWikipediaTitle('en', 'Cancer stem cell'), body: wikipediaPage({ title: 'Cancer stem cell', extract: 'Cancer stem cells are cancer cells that possess characteristics of normal stem cells.', qid: 'Q1638475' }) },
  ]);

  const result = await getEntityWikiInfoByIdentity({ enwikiTitle: 'Cancer stem cell' });

  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Cancer stem cell');
  assert.equal(result?.language, 'en');
});

test('a page that turns out to describe something else is refused', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q424242' }), body: wikidataEntity('Q424242', { enwiki: 'Something' }) },
    // The title now redirects to another item: the photo and the text would be
    // someone else's.
    { match: isWikipediaTitle('en', 'Something'), body: wikipediaPage({ title: 'Something else', extract: 'An article about something else.', qid: 'Q999' }) },
  ]);

  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q424242' }), null);
});

test('an unknown title, a missing page or a failed call give no box', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ sites: 'enwiki', titles: 'Nothing here' }), body: { entities: { '-1': { site: 'enwiki', title: 'Nothing here', missing: '' } }, success: 1 } },
    { match: isWikidata({ ids: 'Q515151' }), body: wikidataEntity('Q515151', { enwiki: 'Gone' }) },
    { match: isWikipediaTitle('en', 'Gone'), body: { batchcomplete: '', query: { pages: { '-1': { ns: 0, title: 'Gone', missing: '' } } } } },
    { match: isWikidata({ ids: 'Q616161' }), ok: false, body: {} },
  ]);

  assert.equal(await getEntityWikiInfoByIdentity({ enwikiTitle: 'Nothing here' }), null);
  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q515151' }), null);
  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q616161' }), null);
});

test('the Explorer\'s loader resolves an OpenAlex concept by identity, not by the first search hit', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q16909648' }), body: wikidataEntity('Q16909648', { enwiki: 'Tumor progression' }) },
    { match: isWikipediaTitle('en', 'Tumor progression'), body: wikipediaPage({ title: 'Tumor progression', extract: 'Tumor progression is the third and last phase in tumor development.', qid: 'Q16909648' }) },
    { match: isWikipediaSearch('en'), body: wikipediaPage({ title: 'Allan Balmain', extract: 'Allan Balmain FRS is a distinguished professor of cancer genetics.', qid: 'Q20031714', thumbnail: 'https://upload.wikimedia.org/balmain.jpg' }) },
  ]);

  const result = await loadEntityWikiInfo({
    entity: { id: 'https://openalex.org/C2779256057', display_name: 'Tumor progression', ids: { wikidata: 'https://www.wikidata.org/wiki/Q16909648' } },
    title: 'Tumor progression',
  });

  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Tumor progression');
  assert.equal(result?.language, 'en');
  assert.equal(requested.some(url => url.includes('generator=search')), false);
});

test('the Explorer\'s loader shows nothing for an OpenAlex entity without an identity', async (t) => {
  const requested = stubWikiFetch(t, []);

  const result = await loadEntityWikiInfo({
    entity: { id: 'https://openalex.org/I12345', display_name: 'Some Institute', ids: {} },
    title: 'Some Institute',
  });

  assert.equal(result, null);
  assert.deepEqual(requested, []);
});

const isWikidataOrcidSearch = (orcid: string) => (url: URL) => url.host === 'www.wikidata.org'
  && url.searchParams.get('srsearch') === `haswbstatement:P496=${orcid}`;

test('an author with no Wikidata id is found by the one item stating its ORCID', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidataOrcidSearch('0000-0002-9322-3515'), body: { query: { search: [{ ns: 0, title: 'Q3572699' }], searchinfo: { totalhits: 1 } } } },
    { match: isWikidata({ ids: 'Q3572699' }), body: wikidataEntity('Q3572699', { enwiki: 'Yoshua Bengio' }) },
    { match: isWikipediaTitle('en', 'Yoshua Bengio'), body: wikipediaPage({ title: 'Yoshua Bengio', extract: 'Yoshua Bengio is a Canadian computer scientist.', qid: 'Q3572699', thumbnail: 'https://upload.wikimedia.org/bengio.jpg' }) },
  ]);

  const result = await loadEntityWikiInfo({
    entity: { id: 'https://openalex.org/A5086198262', display_name: 'Yoshua Bengio', ids: { orcid: 'https://orcid.org/0000-0002-9322-3515' } },
  });

  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Yoshua Bengio');
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/bengio.jpg');
});

test('an ORCID that two items state, or none, gives nothing', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidataOrcidSearch('0000-0001-0000-0002'), body: { query: { search: [{ ns: 0, title: 'Q1' }, { ns: 0, title: 'Q2' }], searchinfo: { totalhits: 2 } } } },
    { match: isWikidataOrcidSearch('0000-0001-0000-0003'), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
  ]);

  assert.equal(await loadEntityWikiInfo({ entity: { ids: { orcid: 'https://orcid.org/0000-0001-0000-0002' } } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { ids: { orcid: '0000-0001-0000-0003' } } }), null);
  assert.equal(requested.some(url => url.includes('wbgetentities')), false);
});

test('the Explorer\'s loader keeps the exact-title search for a free-text topic', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikipediaSearch('en'), body: wikipediaPage({ title: 'Journal of Theory of Stuff', extract: 'A journal.', qid: 'Q1' }) },
  ]);

  const result = await loadEntityWikiInfo({
    entity: { id: 'q-theory-of-stuff', display_name: 'Theory of stuff', _queryTopic: true },
    title: 'Theory of stuff',
  });

  assert.equal(result, null);
  assert.equal(requested.length > 0 && requested.every(url => url.includes('generator=search')), true);
});

// The taxonomy's own topics carry no Wikidata id, so their curated labels are
// searched; a first hit that is some other article is a guess, and a missing
// box beats a wrong one (AGENTS.md, invariant 3; review of 2026-09-25).
test('the Explorer\'s loader keeps the exact-title search for a PaperTok topic too', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikipediaSearch('en'), body: wikipediaPage({ title: 'Matter', extract: 'Matter is any substance that has mass and takes up space.', qid: 'Q35758' }) },
  ]);

  const result = await loadEntityWikiInfo({
    entity: { id: 'cond-mat.soft', display_name: 'Soft Condensed Matter', _localTopic: true },
    title: 'Soft Condensed Matter',
  });

  assert.equal(result, null);
  assert.equal(requested.length > 0 && requested.every(url => url.includes('generator=search')), true);
});

test('maps an English Wikipedia search result', () => {
  const result = mapWikipediaSearchResponse({
    query: {
      pages: {
        12: {
          index: 1,
          title: 'General relativity',
          extract: 'General relativity is a theory of gravitation developed by Albert Einstein.',
          fullurl: 'https://en.wikipedia.org/wiki/General_relativity',
          thumbnail: { source: 'https://upload.wikimedia.org/example.jpg' },
        },
      },
    },
  });

  assert.deepEqual(result, {
    source: 'wikipedia',
    title: 'General relativity',
    extract: 'General relativity is a theory of gravitation developed by Albert Einstein.',
    thumbnail: 'https://upload.wikimedia.org/example.jpg',
    url: 'https://en.wikipedia.org/wiki/General_relativity',
    language: 'en',
  });
});

test('skips disambiguation and empty Wikipedia results', () => {
  assert.equal(mapWikipediaSearchResponse({
    query: {
      pages: {
        1: {
          index: 1,
          title: 'Relativity',
          extract: 'Relativity may refer to several concepts.',
          pageprops: { disambiguation: '' },
        },
        2: {
          index: 2,
          title: 'Empty result',
          extract: '',
        },
      },
    },
  }), null);
});

test('rejects an approximate Wikipedia result for a free-text topic', () => {
  const data = {
    query: {
      pages: {
        7: {
          index: 1,
          title: 'Journal of Chemical Theory and Computation',
          extract: 'A scientific journal about theoretical chemistry.',
          fullurl: 'https://en.wikipedia.org/wiki/Journal_of_Chemical_Theory_and_Computation',
        },
      },
    },
  };

  assert.equal(mapWikipediaSearchResponse(data, {
    expectedTitle: 'Theory of computation',
    strictTitleMatch: true,
  }), null);
});

test('keeps an exact Wikipedia result for a free-text topic', () => {
  const result = mapWikipediaSearchResponse({
    query: {
      pages: {
        9: {
          index: 1,
          title: 'Theory of computation',
          extract: 'Theoretical computer science and mathematical logic.',
          fullurl: 'https://en.wikipedia.org/wiki/Theory_of_computation',
        },
      },
    },
  }, {
    expectedTitle: 'Theory of computation',
    strictTitleMatch: true,
  });

  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Theory of computation');
});

test('uses a canonical title for a major plural topic', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const requestedSearches: unknown[] = [];
  globalThis.fetch = async (url) => {
    const requestUrl = new URL(url as string | URL);
    requestedSearches.push(requestUrl.searchParams.get('gsrsearch'));
    const search = requestUrl.searchParams.get('gsrsearch');
    return ({
      ok: true,
      async json() {
        return search === 'Black hole'
          ? {
              query: {
                pages: {
                  11: {
                    index: 1,
                    title: 'Black hole',
                    extract: 'A black hole is a region of spacetime where gravity is extremely strong.',
                    fullurl: 'https://en.wikipedia.org/wiki/Black_hole',
                    thumbnail: { source: 'https://upload.wikimedia.org/black-hole.jpg' },
                  },
                },
              },
            }
          : { query: { pages: {} } };
      },
    } as Response);
  };

  const result = await getEntityWikiInfo({
    title: 'Black holes',
    strictTitleMatch: true,
  });

  assert.deepEqual(requestedSearches, ['Black holes', 'Black hole']);
  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Black hole');
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/black-hole.jpg');
});

const imageClaims = (images: Array<{ filename: string; rank?: string }>) => ({
  claims: { P18: images.map(({ filename, rank = 'normal' }) => ({
    rank,
    mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { type: 'string', value: filename } },
  })) },
});
const commonsImage = (thumbnail: string) => ({ query: { pages: { 123: { imageinfo: [{ thumburl: thumbnail }] } } } });
const isCommonsFile = (filename: string) => (url: URL) => url.host === 'commons.wikimedia.org'
  && url.searchParams.get('titles') === `File:${filename}`;

test('an ORCID-linked Wikidata portrait is available without an English biography', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidataOrcidSearch('0000-0002-2218-5929'), body: { query: { search: [{ title: 'Q900001' }] } } },
    { match: isWikidata({ ids: 'Q900001' }), body: wikidataEntity('Q900001', {}) },
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q900001', property: 'P18' }), body: imageClaims([{ filename: 'Researcher portrait.jpg' }]) },
    { match: isCommonsFile('Researcher portrait.jpg'), body: commonsImage('https://upload.wikimedia.org/wikipedia/commons/portrait.jpg') },
  ]);
  assert.deepEqual(await loadEntityWikiInfo({ entity: { orcid: '0000-0002-2218-5929' } }), {
    source: 'commons',
    thumbnail: 'https://upload.wikimedia.org/wikipedia/commons/portrait.jpg',
    imageSourceUrl: 'https://commons.wikimedia.org/wiki/File:Researcher%20portrait.jpg',
  });
});

test('an institution logo comes from Wikidata P154, served from the Commons thumbnail host', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q21708200', property: 'P154' }), body: { claims: { P154: imageClaims([{ filename: 'OpenAI logo.svg' }]).claims.P18 } } },
    { match: isCommonsFile('OpenAI logo.svg'), body: commonsImage('https://thumb.wikimedia.org/wikipedia/commons/thumb/a/af/OpenAI_logo.svg/500px-OpenAI_logo.svg.png?utm_source=commons.wikimedia.org') },
  ]);
  assert.equal((await fetchWikidataLogo('Q21708200'))?.thumbnail, 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/af/OpenAI_logo.svg/500px-OpenAI_logo.svg.png');
});

test('a biography without a picture gets the preferred Wikidata image and keeps its text', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q900002' }), body: wikidataEntity('Q900002', { enwiki: 'A researcher' }) },
    { match: isWikipediaTitle('en', 'A researcher'), body: wikipediaPage({ title: 'A researcher', extract: 'A verified biography.', qid: 'Q900002' }) },
    { match: isWikidata({ entity: 'Q900002', property: 'P18' }), body: imageClaims([
      { filename: 'Wrong person.jpg', rank: 'deprecated' },
      { filename: 'Earlier portrait.jpg' },
      { filename: 'Current portrait.jpg', rank: 'preferred' },
    ]) },
    { match: isCommonsFile('Current portrait.jpg'), body: commonsImage('https://upload.wikimedia.org/wikipedia/commons/current.jpg') },
  ]);
  assert.deepEqual(await getEntityWikiInfoByIdentity({ qid: 'Q900002' }), {
    source: 'wikipedia', title: 'A researcher', extract: 'A verified biography.', language: 'en',
    url: 'https://en.wikipedia.org/wiki/A_researcher',
    thumbnail: 'https://upload.wikimedia.org/wikipedia/commons/current.jpg',
    imageSourceUrl: 'https://commons.wikimedia.org/wiki/File:Current%20portrait.jpg',
  });
});

test('an existing Wikipedia picture needs no Commons lookup', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q900003' }), body: wikidataEntity('Q900003', { enwiki: 'Existing portrait' }) },
    { match: isWikipediaTitle('en', 'Existing portrait'), body: wikipediaPage({ title: 'Existing portrait', extract: 'A biography.', qid: 'Q900003', thumbnail: 'https://upload.wikimedia.org/existing.jpg' }) },
  ]);
  assert.equal((await getEntityWikiInfoByIdentity({ qid: 'Q900003' }))?.thumbnail, 'https://upload.wikimedia.org/existing.jpg');
  assert.equal(requested.length, 2);
});

test('a failed photo lookup preserves the biography and is retried on the next visit', async (t) => {
  const photo = { match: isCommonsFile('Retry.jpg'), ok: false, body: commonsImage('https://upload.wikimedia.org/retry.jpg') };
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q900004' }), body: wikidataEntity('Q900004', { enwiki: 'Retry portrait' }) },
    { match: isWikipediaTitle('en', 'Retry portrait'), body: wikipediaPage({ title: 'Retry portrait', extract: 'The biography remains available.', qid: 'Q900004' }) },
    { match: isWikidata({ entity: 'Q900004', property: 'P18' }), body: imageClaims([{ filename: 'Retry.jpg' }]) },
    photo,
  ]);
  const first = await getEntityWikiInfoByIdentity({ qid: 'Q900004' });
  assert.ok(first?.source === 'wikipedia');
  assert.equal(first.extract, 'The biography remains available.');
  assert.equal(first.thumbnail, null);
  photo.ok = true;
  assert.equal((await getEntityWikiInfoByIdentity({ qid: 'Q900004' }))?.thumbnail, 'https://upload.wikimedia.org/retry.jpg');
});

test('deprecated image claims never produce a portrait', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q900005' }), body: wikidataEntity('Q900005', {}) },
    { match: isWikidata({ entity: 'Q900005', property: 'P18' }), body: imageClaims([{ filename: 'Rejected.jpg', rank: 'deprecated' }]) },
  ]);
  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q900005' }), null);
  assert.equal(requested.some(url => new URL(url).host === 'commons.wikimedia.org'), false);
});

test('Commons thumbnails cannot point to an unrelated host', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q900006' }), body: wikidataEntity('Q900006', {}) },
    { match: isWikidata({ entity: 'Q900006', property: 'P18' }), body: imageClaims([{ filename: 'Portrait.jpg' }]) },
    { match: isCommonsFile('Portrait.jpg'), body: commonsImage('https://unrelated.example/portrait.jpg') },
  ]);
  assert.equal(await getEntityWikiInfoByIdentity({ qid: 'Q900006' }), null);
});
