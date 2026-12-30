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
    if (!route) return { ok: false, status: 404, headers: new Headers(), async json() { return {}; } } as Response;
    return { ok: route.ok ?? true, status: route.ok === false ? 500 : 200, headers: new Headers(), async json() { return route.body; } } as Response;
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

const imageClaims = (images: Array<{ filename: string; rank?: string }>) => ({
  claims: { P18: images.map(({ filename, rank = 'normal' }) => ({
    rank,
    mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { type: 'string', value: filename } },
  })) },
});
const commonsImage = (thumbnail: string) => ({ query: { pages: { 123: { imageinfo: [{ thumburl: thumbnail }] } } } });
const isCommonsFile = (filename: string) => (url: URL) => url.host === 'commons.wikimedia.org'
  && url.searchParams.get('titles') === `File:${filename}`;

const isWikidataOrcidSearch = (orcid: string) => (url: URL) => url.host === 'www.wikidata.org'
  && url.searchParams.get('srsearch')?.replace(/^haswbstatement:/, '').split('|').includes(`P496=${orcid}`) === true;

// Synthetic author records include the identity claims checked after the search index.
function authorEntity(qid: string, orcid: string, openalex: string, title = '', filename = '') {
  const claim = (value: unknown) => [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } } }];
  const data = wikidataEntity(qid, title ? { enwiki: title } : {});
  return { entities: { [qid]: { ...data.entities[qid], claims: {
    P31: claim({ id: 'Q5' }), ...(orcid ? { P496: claim(orcid) } : {}), ...(openalex ? { P10283: claim(openalex) } : {}),
    ...(filename ? imageClaims([{ filename }]).claims : {}),
  } } } };
}

function creditedCommons(filename: string, thumbnail: string) {
  return { query: { pages: { 123: { title: `File:${filename}`, imageinfo: [{ thumburl: thumbnail, extmetadata: {
    Artist: { value: '<a href="https://example.test">A. Photographer</a>' },
    LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
  } }] } } } };
}

test('a portrait loads when its author has both ORCID and OpenAlex identifiers', async (t) => {
  // Wikidata search responses for Finn Årup Nielsen, checked 2026-12-01.
  // Statement filters use a pipe for OR; separate filters with " OR " return no hits.
  const thumbnail = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8a/Fnielsen-IMG_1454.JPG/500px-Fnielsen-IMG_1454.JPG';
  stubWikiFetch(t, [
    { match: isWikidata({ srsearch: 'haswbstatement:P496=0000-0001-6128-3356|P10283=A5078821875' }), body: { query: { searchinfo: { totalhits: 1 }, search: [{ ns: 0, title: 'Q20980928', pageid: 23032696 }] } } },
    { match: isWikidata({ list: 'search' }), body: { query: { searchinfo: { totalhits: 0 }, search: [] } } },
    { match: isWikidata({ ids: 'Q20980928' }), body: authorEntity('Q20980928', '0000-0001-6128-3356', 'A5078821875', '', 'Fnielsen-IMG 1454.JPG') },
    { match: isCommonsFile('Fnielsen-IMG 1454.JPG'), body: creditedCommons('Fnielsen-IMG 1454.JPG', thumbnail) },
  ]);

  const result = await loadEntityWikiInfo({ entity: { id: 'A5078821875', orcid: '0000-0001-6128-3356' } });

  assert.equal(result?.thumbnail, thumbnail);
  assert.equal(result?.imageSourceUrl, 'https://commons.wikimedia.org/wiki/File:Fnielsen-IMG%201454.JPG');
});

test('an author with no Wikidata id is found by the one item stating its ORCID', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidataOrcidSearch('0000-0002-9322-3515'), body: { query: { search: [{ ns: 0, title: 'Q3572699' }], searchinfo: { totalhits: 1 } } } },
    { match: isWikidata({ ids: 'Q3572699' }), body: authorEntity('Q3572699', '0000-0002-9322-3515', 'A5086198262', 'Yoshua Bengio', 'Bengio portrait.jpg') },
    { match: isWikipediaTitle('en', 'Yoshua Bengio'), body: wikipediaPage({ title: 'Yoshua Bengio', extract: 'Yoshua Bengio is a Canadian computer scientist.', qid: 'Q3572699', thumbnail: 'https://upload.wikimedia.org/unrelated-page-image.jpg' }) },
    { match: isCommonsFile('Bengio portrait.jpg'), body: creditedCommons('Bengio portrait.jpg', 'https://upload.wikimedia.org/wikipedia/commons/bengio.jpg') },
  ]);

  const result = await loadEntityWikiInfo({
    entity: { id: 'https://openalex.org/A5086198262', display_name: 'Yoshua Bengio', ids: { orcid: 'https://orcid.org/0000-0002-9322-3515' } },
  });

  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.title, 'Yoshua Bengio');
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/bengio.jpg');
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

test('an ORCID-linked Wikidata portrait is available without an English biography', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidataOrcidSearch('0000-0002-2218-5929'), body: { query: { search: [{ title: 'Q900001' }] } } },
    { match: isWikidata({ ids: 'Q900001' }), body: authorEntity('Q900001', '0000-0002-2218-5929', '', '', 'Researcher portrait.jpg') },
        { match: isCommonsFile('Researcher portrait.jpg'), body: creditedCommons('Researcher portrait.jpg', 'https://upload.wikimedia.org/wikipedia/commons/portrait.jpg') },
  ]);
  assert.deepEqual(await loadEntityWikiInfo({ entity: { orcid: '0000-0002-2218-5929' } }), {
    source: 'commons',
    thumbnail: 'https://upload.wikimedia.org/wikipedia/commons/portrait.jpg',
    imageSourceUrl: 'https://commons.wikimedia.org/wiki/File:Researcher%20portrait.jpg',
    imageCredit: 'A. Photographer · CC BY-SA 4.0 · Cropped',
    imageLicenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
  });
});

test('an institution logo comes from Wikidata P154, served from the Commons thumbnail host', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q21708200', property: 'P154' }), body: { claims: { P154: imageClaims([{ filename: 'OpenAI logo.svg' }]).claims.P18 } } },
    { match: isCommonsFile('OpenAI logo.svg'), body: commonsImage('https://thumb.wikimedia.org/wikipedia/commons/thumb/a/af/OpenAI_logo.svg/500px-OpenAI_logo.svg.png?utm_source=commons.wikimedia.org') },
  ]);
  assert.equal((await fetchWikidataLogo('Q21708200'))?.thumbnail, 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/af/OpenAI_logo.svg/500px-OpenAI_logo.svg.png');
});

test('desktop fetches logo, crest and seal claims in one call and prefers compact P94/P158 emblems over wide or retired P154 logos', async (t) => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: { invoke: () => null } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const claim = (filename: string, qualifiers?: Record<string, unknown>) => [{
    rank: 'normal',
    mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { type: 'string', value: filename } },
    ...(qualifiers ? { qualifiers } : {}),
  }];
  const sizedCommons = (filename: string, thumbnail: string, thumbwidth: number, thumbheight: number) => ({
    query: { pages: { 123: { title: `File:${filename}`, imageinfo: [{ thumburl: thumbnail, thumbwidth, thumbheight }] } } },
  });

  // Wide 4.75:1 wordmark upgrades to a 1:1 P158 seal using a single Wikidata claims call.
  const wideRequests = stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q41506' }), body: { claims: { P154: claim('Stanford wordmark.svg'), P158: claim('Stanford seal.svg') } } },
    { match: isCommonsFile('Stanford wordmark.svg'), body: sizedCommons('Stanford wordmark.svg', 'https://upload.wikimedia.org/wikipedia/commons/wordmark.png', 480, 101) },
    { match: isCommonsFile('Stanford seal.svg'), body: sizedCommons('Stanford seal.svg', 'https://upload.wikimedia.org/wikipedia/commons/seal.png', 480, 480) },
  ]);
  const stanford = await fetchWikidataLogo('Q41506');
  assert.equal(stanford?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/seal.png');
  assert.equal(wideRequests.filter(url => url.includes('www.wikidata.org')).length, 1);

  // Compact P154 skips Commons lookups for P94/P158.
  const compactRequests = stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q49108' }), body: { claims: { P154: claim('MIT logo.svg'), P158: claim('MIT seal.svg') } } },
    { match: isCommonsFile('MIT logo.svg'), body: sizedCommons('MIT logo.svg', 'https://upload.wikimedia.org/wikipedia/commons/mit.png', 480, 269) },
  ]);
  const mit = await fetchWikidataLogo('Q49108');
  assert.equal(mit?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/mit.png');
  assert.equal(compactRequests.length, 2);

  // Ended P154 falls back to a current P158 seal.
  stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q168756' }), body: { claims: {
      P154: claim('Old logo.svg', { P582: [{ datavalue: { value: { time: '+2020-01-01T00:00:00Z' } } }] }),
      P158: claim('Berkeley seal.svg'),
    } } },
    { match: isCommonsFile('Berkeley seal.svg'), body: sizedCommons('Berkeley seal.svg', 'https://upload.wikimedia.org/wikipedia/commons/berkeley-seal.png', 480, 480) },
  ]);
  const berkeley = await fetchWikidataLogo('Q168756');
  assert.equal(berkeley?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/berkeley-seal.png');

  // An institution with no logo, crest or seal claims makes a single Wikidata request and returns null.
  const emptyRequests = stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q565400' }), body: { claims: {} } },
  ]);
  assert.equal(await fetchWikidataLogo('Q565400'), null);
  assert.equal(emptyRequests.length, 1);

  // A transient Commons error on P158 keeps the wide P154 as incomplete instead of finalizing it.
  stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q999001' }), body: { claims: { P154: claim('Wide.svg'), P158: claim('Seal.svg') } } },
    { match: isCommonsFile('Wide.svg'), body: sizedCommons('Wide.svg', 'https://upload.wikimedia.org/wikipedia/commons/wide.png', 480, 96) },
    { match: isCommonsFile('Seal.svg'), ok: false, body: {} },
  ]);
  const degraded = await fetchWikidataLogo('Q999001');
  assert.equal(degraded?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/wide.png');
  assert.equal(degraded?.incomplete, true);

  // Without P154, a transient Commons error on P158 rejects so the miss is not cached.
  stubWikiFetch(t, [
    { match: isWikidata({ action: 'wbgetclaims', entity: 'Q999002' }), body: { claims: { P158: claim('Seal.svg') } } },
    { match: isCommonsFile('Seal.svg'), ok: false, body: {} },
  ]);
  await assert.rejects(fetchWikidataLogo('Q999002'), /500/);
});

test('Commons author portraits smaller than 128px on their shortest side are rejected', async (t) => {
  const smallCommons = (filename: string, thumbnail: string, thumbwidth: number, thumbheight: number) => ({
    query: { pages: { 123: { title: `File:${filename}`, imageinfo: [{
      thumburl: thumbnail, thumbwidth, thumbheight,
      extmetadata: {
        Artist: { value: 'A. Photographer' },
        LicenseShortName: { value: 'CC BY 4.0' },
        LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
      },
    }] } } },
  });
  stubWikiFetch(t, [
    { match: url => url.searchParams.get('srsearch') === 'haswbstatement:P10283=A910099', body: { query: { search: [{ title: 'Q910099' }] } } },
    { match: isWikidata({ ids: 'Q910099' }), body: authorEntity('Q910099', '', 'A910099', '', 'Tiny author.jpg') },
    { match: isCommonsFile('Tiny author.jpg'), body: smallCommons('Tiny author.jpg', 'https://upload.wikimedia.org/wikipedia/commons/tiny.jpg', 96, 120) },
  ]);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A910099' } }), null);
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

test('an OpenAlex-only author uses its exact identifier and retains the photo credit', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: url => url.searchParams.get('srsearch') === 'haswbstatement:P10283=A910001', body: { query: { search: [{ title: 'Q910001' }] } } },
    { match: isWikidata({ ids: 'Q910001' }), body: authorEntity('Q910001', '', 'A910001', '', 'Exact author.jpg') },
    { match: isCommonsFile('Exact author.jpg'), body: creditedCommons('Exact author.jpg', 'https://upload.wikimedia.org/wikipedia/commons/exact.jpg') },
  ]);
  const result = await loadEntityWikiInfo({ entity: { id: 'A910001', display_name: 'Same name as someone else' } });
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/exact.jpg');
  assert.equal(result?.imageCredit, 'A. Photographer · CC BY-SA 4.0 · Cropped');
  assert.equal(requested.length, 3);
});

test('a stale identity search result and contradictory identifiers cannot supply a portrait', async (t) => {
  const requested = stubWikiFetch(t, [
    { match: url => url.searchParams.get('srsearch')?.includes('A910002') === true, body: { query: { search: [{ title: 'Q910002' }] } } },
    { match: isWikidata({ ids: 'Q910002' }), body: authorEntity('Q910002', '0000-0002-1825-0097', 'A999999', '', 'Other author.jpg') },
  ]);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A910002' } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A910002', orcid: '0000-0002-1825-0097' } }), null);
  assert.equal(requested.some(url => new URL(url).host === 'commons.wikimedia.org'), false);
});

test('an author biography cannot use its page thumbnail when no P18 portrait exists', async (t) => {
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q910003' }), body: authorEntity('Q910003', '', 'A910003', 'An author without a portrait') },
    { match: isWikipediaTitle('en', 'An author without a portrait'), body: wikipediaPage({ title: 'An author without a portrait', extract: 'The biography is available.', qid: 'Q910003', thumbnail: 'https://upload.wikimedia.org/university-building.jpg' }) },
  ]);
  const result = await loadEntityWikiInfo({ entity: { id: 'A910003', ids: { wikidata: 'Q910003' } } });
  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.extract, 'The biography is available.');
  assert.equal(result.thumbnail, null);
});

test('an author image without a reusable license remains unavailable', async (t) => {
  const file = creditedCommons('Restricted portrait.jpg', 'https://upload.wikimedia.org/wikipedia/commons/restricted.jpg');
  file.query.pages[123].imageinfo[0].extmetadata.LicenseUrl.value = 'https://creativecommons.org/licenses/by-nc/4.0/';
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q910004' }), body: authorEntity('Q910004', '', 'A910004', '', 'Restricted portrait.jpg') },
    { match: isCommonsFile('Restricted portrait.jpg'), body: file },
  ]);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A910004', ids: { wikidata: 'Q910004' } } }), null);
});

test('shared author lookups survive one consumer leaving and cache a confirmed miss briefly', async (t) => {
  let requests = 0;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    requests++;
    assert.ok(init.signal);
    await ready;
    return Response.json({ query: { search: [] } });
  });
  const controller = new AbortController();
  const entity = { id: 'A910005' };
  const leaving = loadEntityWikiInfo({ entity, signal: controller.signal });
  const remaining = loadEntityWikiInfo({ entity });
  controller.abort();
  await assert.rejects(leaving, { name: 'AbortError' });
  finish();
  assert.equal(await remaining, null);
  assert.equal(await loadEntityWikiInfo({ entity }), null);
  assert.equal(requests, 1);
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(await loadEntityWikiInfo({ entity }), null);
  assert.equal(requests, 2);
});

test('failed author lookups are retried instead of cached as missing photos', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', () => {
    attempts++;
    return Promise.resolve(attempts === 1 ? new Response('', { status: 503 }) : Response.json({ query: { search: [] } }));
  });
  const entity = { id: 'A910006' };
  assert.equal(await loadEntityWikiInfo({ entity }), null);
  assert.equal(await loadEntityWikiInfo({ entity }), null);
  assert.equal(attempts, 2);
});

test('a failed author photo preserves biography text and retries on a later visit', async (t) => {
  const photo = { match: isCommonsFile('Retry author.jpg'), ok: false, body: creditedCommons('Retry author.jpg', 'https://upload.wikimedia.org/wikipedia/commons/retried.jpg') };
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q910007' }), body: authorEntity('Q910007', '', 'A910007', 'Retry author', 'Retry author.jpg') },
    { match: isWikipediaTitle('en', 'Retry author'), body: wikipediaPage({ title: 'Retry author', extract: 'A verified author biography.', qid: 'Q910007', thumbnail: 'https://upload.wikimedia.org/unrelated.jpg' }) },
    photo,
  ]);
  const entity = { id: 'A910007', ids: { wikidata: 'Q910007' } };
  const first = await loadEntityWikiInfo({ entity });
  assert.ok(first?.source === 'wikipedia');
  assert.equal(first.extract, 'A verified author biography.');
  assert.equal(first.thumbnail, null);
  photo.ok = true;
  assert.equal((await loadEntityWikiInfo({ entity }))?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/retried.jpg');
});

test('a slow biography does not delay fetching the verified author portrait', async (t) => {
  let releaseBiography!: (response: Response) => void;
  const biography = new Promise<Response>(resolve => { releaseBiography = resolve; });
  let portraitRequested = false;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'www.wikidata.org') {
      return Promise.resolve(Response.json(authorEntity('Q910008', '', 'A910008', 'A slow biography', 'Concurrent portrait.jpg')));
    }
    if (url.hostname === 'en.wikipedia.org') return biography;
    portraitRequested = true;
    return Promise.resolve(Response.json(creditedCommons('Concurrent portrait.jpg', 'https://upload.wikimedia.org/wikipedia/commons/concurrent.jpg')));
  });
  const pending = loadEntityWikiInfo({ entity: { id: 'A910008', ids: { wikidata: 'Q910008' } } });
  await new Promise<void>(resolve => setImmediate(resolve));
  const requestedWhileBiographyPending = portraitRequested;
  releaseBiography(Response.json(wikipediaPage({ title: 'A slow biography', extract: 'The biography eventually arrives.', qid: 'Q910008' })));
  const result = await pending;

  assert.equal(requestedWhileBiographyPending, true);
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/concurrent.jpg');
  assert.ok(result?.source === 'wikipedia');
  assert.equal(result.extract, 'The biography eventually arrives.');
});

test('visible authors share at most three concurrent Wikimedia lookups', async (t) => {
  const releases: (() => void)[] = [];
  let active = 0;
  let highest = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    active++;
    highest = Math.max(highest, active);
    await new Promise<void>(resolve => { releases.push(resolve); });
    active--;
    return Response.json({ query: { search: [] } });
  });
  const calls = Array.from({ length: 5 }, (_, i) => loadEntityWikiInfo({ entity: { id: `A92000${i}` } }));
  assert.equal(releases.length, 3);
  releases.splice(0).forEach(release => release());
  await new Promise<void>(resolve => setImmediate(resolve));
  releases.splice(0).forEach(release => release());
  assert.deepEqual(await Promise.all(calls), [null, null, null, null, null]);
  assert.equal(highest, 3);
});


test('current Commons thumbnails and jurisdiction-specific licenses retain their credit', async (t) => {
  // Public Commons metadata for Fnielsen-IMG 1454.JPG, read 2026-12-01.
  const thumbnail = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8a/Fnielsen-IMG_1454.JPG/500px-Fnielsen-IMG_1454.JPG';
  const file = creditedCommons('Fnielsen-IMG 1454.JPG', thumbnail);
  const metadata = file.query.pages[123].imageinfo[0].extmetadata;
  metadata.Artist.value = '<a href="//commons.wikimedia.org/wiki/User:Rama">Rama</a>';
  metadata.LicenseShortName.value = 'CC BY-SA 3.0 fr';
  metadata.LicenseUrl.value = 'https://creativecommons.org/licenses/by-sa/3.0/fr/deed.en';
  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q930001' }), body: authorEntity('Q930001', '', 'A930001', '', 'Fnielsen-IMG 1454.JPG') },
    { match: isCommonsFile('Fnielsen-IMG 1454.JPG'), body: file },
  ]);
  const result = await loadEntityWikiInfo({ entity: { id: 'A930001', ids: { wikidata: 'Q930001' } } });
  assert.equal(result?.thumbnail, thumbnail);
  assert.equal(result?.imageCredit, 'Rama · CC BY-SA 3.0 fr · Cropped');
  assert.equal(result?.imageLicenseUrl, 'https://creativecommons.org/licenses/by-sa/3.0/fr/deed.en');
});

test('author lookups stop after two transient failures and remain retryable', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls <= 2 ? new Response('', { status: 503 }) : Response.json({ query: { search: [] } });
  });
  const entity = { id: 'A930002' };
  await assert.rejects(loadEntityWikiInfo({ entity }), /503/);
  assert.equal(calls, 2);
  assert.equal(await loadEntityWikiInfo({ entity }), null);
  assert.equal(calls, 3);
});

test('author lookup never retries before Retry-After when it exceeds the operation deadline', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('', { status: 429, headers: { 'retry-after': '120' } });
  });
  await assert.rejects(loadEntityWikiInfo({ entity: { id: 'A930003' } }), error => {
    assert.equal((error as Error & { retryAfterMs: number }).retryAfterMs, 120000);
    return /429/.test(String(error));
  });
  assert.equal(calls, 1);
});

test('invalid author payloads are not retried as provider outages', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ query: null }); });
  await assert.rejects(loadEntityWikiInfo({ entity: { id: 'A930004' } }), /Invalid Wikidata author search/);
  assert.equal(calls, 1);
});

test('public-domain Commons portraits without a license URL are accepted, while copyrighted or malformed ones stay rejected', async t => {
  // Shaped after Commons extmetadata for Stephen Hawking.StarChild.jpg (read 2026-12-13).
  const pdThumbnail = 'https://upload.wikimedia.org/wikipedia/commons/e/eb/Stephen_Hawking.StarChild.jpg';
  const pdFile = {
    query: {
      pages: {
        123: {
          title: 'File:Stephen Hawking.StarChild.jpg',
          imageinfo: [{
            thumburl: pdThumbnail,
            extmetadata: {
              Artist: { value: '<a href="https://en.wikipedia.org/wiki/NASA">NASA</a>' },
              LicenseShortName: { value: 'Public domain' },
              License: { value: 'pd' },
              Copyrighted: { value: 'False' },
            },
          }],
        },
      },
    },
  };
  const copyrightedNoUrlFile = {
    query: {
      pages: {
        124: {
          title: 'File:Copyrighted no url.jpg',
          imageinfo: [{
            thumburl: 'https://upload.wikimedia.org/wikipedia/commons/copyrighted.jpg',
            extmetadata: {
              Artist: { value: 'A. Photographer' },
              LicenseShortName: { value: 'Public domain' },
              License: { value: 'pd' },
              Copyrighted: { value: 'True' },
            },
          }],
        },
      },
    },
  };
  const malformedUrlFile = creditedCommons('Malformed license.jpg', 'https://upload.wikimedia.org/wikipedia/commons/malformed.jpg');
  malformedUrlFile.query.pages[123].imageinfo[0].extmetadata.LicenseUrl.value = 'not a url';
  const nonPdLicenseFile = {
    query: { pages: { 125: { title: 'File:Non pd license.jpg', imageinfo: [{
      thumburl: 'https://upload.wikimedia.org/wikipedia/commons/non-pd.jpg',
      extmetadata: { Artist: { value: 'A. Photographer' }, LicenseShortName: { value: 'Public domain' }, License: { value: 'gfdl' }, Copyrighted: { value: 'False' } },
    }] } } },
  };
  const nonPdNameFile = {
    query: { pages: { 126: { title: 'File:Non pd name.jpg', imageinfo: [{
      thumburl: 'https://upload.wikimedia.org/wikipedia/commons/non-pd-name.jpg',
      extmetadata: { Artist: { value: 'A. Photographer' }, LicenseShortName: { value: 'No restrictions' }, License: { value: 'pd' }, Copyrighted: { value: 'False' } },
    }] } } },
  };
  const malformedLicenseFieldFile = {
    query: { pages: { 127: { title: 'File:Bad license field.jpg', imageinfo: [{
      thumburl: 'https://upload.wikimedia.org/wikipedia/commons/bad-license-field.jpg',
      extmetadata: { Artist: { value: 'NASA' }, LicenseShortName: { value: 'Public domain' }, License: { value: 'pd' }, Copyrighted: { value: 'False' }, LicenseUrl: { value: 123 } },
    }] } } },
  };

  stubWikiFetch(t, [
    { match: isWikidata({ ids: 'Q930010' }), body: authorEntity('Q930010', '', 'A930010', 'Stephen Hawking', 'Stephen Hawking.StarChild.jpg') },
    { match: isWikipediaTitle('en', 'Stephen Hawking'), body: wikipediaPage({ title: 'Stephen Hawking', extract: 'English theoretical physicist.', qid: 'Q930010' }) },
    { match: isCommonsFile('Stephen Hawking.StarChild.jpg'), body: pdFile },
    { match: isWikidata({ ids: 'Q930011' }), body: authorEntity('Q930011', '', 'A930011', '', 'Copyrighted no url.jpg') },
    { match: isCommonsFile('Copyrighted no url.jpg'), body: copyrightedNoUrlFile },
    { match: isWikidata({ ids: 'Q930012' }), body: authorEntity('Q930012', '', 'A930012', '', 'Malformed license.jpg') },
    { match: isCommonsFile('Malformed license.jpg'), body: malformedUrlFile },
    { match: isWikidata({ ids: 'Q930013' }), body: authorEntity('Q930013', '', 'A930013', '', 'Non pd license.jpg') },
    { match: isCommonsFile('Non pd license.jpg'), body: nonPdLicenseFile },
    { match: isWikidata({ ids: 'Q930014' }), body: authorEntity('Q930014', '', 'A930014', '', 'Non pd name.jpg') },
    { match: isCommonsFile('Non pd name.jpg'), body: nonPdNameFile },
    { match: isWikidata({ ids: 'Q930015' }), body: authorEntity('Q930015', '', 'A930015', '', 'Bad license field.jpg') },
    { match: isCommonsFile('Bad license field.jpg'), body: malformedLicenseFieldFile },
  ]);

  assert.deepEqual(await loadEntityWikiInfo({ entity: { id: 'A930010', ids: { wikidata: 'Q930010' } } }), {
    source: 'wikipedia',
    title: 'Stephen Hawking',
    extract: 'English theoretical physicist.',
    language: 'en',
    url: 'https://en.wikipedia.org/wiki/Stephen_Hawking',
    thumbnail: pdThumbnail,
    imageSourceUrl: 'https://commons.wikimedia.org/wiki/File:Stephen%20Hawking.StarChild.jpg',
    imageCredit: 'NASA · Public domain · Cropped',
    imagePublicDomain: true,
  });
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A930011', ids: { wikidata: 'Q930011' } } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A930012', ids: { wikidata: 'Q930012' } } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A930013', ids: { wikidata: 'Q930013' } } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A930014', ids: { wikidata: 'Q930014' } } }), null);
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A930015', ids: { wikidata: 'Q930015' } } }), null);
});

test('resolves a Wikidata author missing P496/P10283 via unique exact name and shared institution ROR', async (t) => {
  const makePerson = (qid: string, label: string, orgQids: string[], opts: { orcid?: string; filename?: string; wikiTitle?: string } = {}) => ({
    id: qid,
    labels: { en: { language: 'en', value: label } },
    aliases: {},
    claims: {
      P31: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id: 'Q5' } } } }],
      P108: orgQids.map(id => ({ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id } } } })),
      ...(opts.orcid ? { P496: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: opts.orcid } } }] } : {}),
      ...(opts.filename ? { P18: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: opts.filename } } }] } : {}),
    },
    sitelinks: opts.wikiTitle ? { enwiki: { title: opts.wikiTitle } } : {},
  });
  const org = (qid: string, ror: string) => ({
    id: qid,
    claims: { P6782: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: ror } } }] },
  });

  stubWikiFetch(t, [
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P10283=A940001' }), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
    { match: isWikidata({ action: 'wbsearchentities', search: 'Geoffrey Hinton' }), body: { search: [{ id: 'Q92894' }] } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q92894' }), body: { entities: { Q92894: makePerson('Q92894', 'Geoffrey Hinton', ['Q180865'], { filename: 'Geoffrey Hinton.jpg', wikiTitle: 'Geoffrey Hinton' }) } } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q180865' }), body: { entities: { Q180865: org('Q180865', '03dbr7087') } } },
    { match: isWikipediaTitle('en', 'Geoffrey Hinton'), body: wikipediaPage({ title: 'Geoffrey Hinton', extract: 'British-Canadian computer scientist.', qid: 'Q92894' }) },
    { match: isCommonsFile('Geoffrey Hinton.jpg'), body: creditedCommons('Geoffrey Hinton.jpg', 'https://upload.wikimedia.org/wikipedia/commons/hinton.jpg') },

    // Ambiguous: two different humans with same name and same ROR must fail closed.
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P10283=A940002' }), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
    { match: isWikidata({ action: 'wbsearchentities', search: 'Alex Smith' }), body: { search: [{ id: 'Q9401' }, { id: 'Q9402' }] } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q9401|Q9402' }), body: { entities: {
      Q9401: makePerson('Q9401', 'Alex Smith', ['Q180865'], { filename: 'Alex1.jpg' }),
      Q9402: makePerson('Q9402', 'Alex Smith', ['Q180865'], { filename: 'Alex2.jpg' }),
    } } },

    // Non-matching ROR must fail closed.
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P10283=A940003' }), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
    { match: isWikidata({ action: 'wbsearchentities', search: 'Morgan Lee' }), body: { search: [{ id: 'Q9403' }] } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q9403' }), body: { entities: { Q9403: makePerson('Q9403', 'Morgan Lee', ['Q999001'], { filename: 'Morgan.jpg' }) } } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q999001' }), body: { entities: { Q999001: org('Q999001', '099999999') } } },

    // Conflicting P496 ORCID on candidate must fail closed even when name and ROR match.
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P496=0000-0002-1825-0097|P10283=A940004' }), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
    { match: isWikidata({ action: 'wbsearchentities', search: 'Taylor Reed' }), body: { search: [{ id: 'Q9404' }] } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q9404' }), body: { entities: { Q9404: makePerson('Q9404', 'Taylor Reed', ['Q180865'], { orcid: '0000-0001-5109-3700', filename: 'Taylor.jpg' }) } } },

    // Ambiguous ORCID search (totalhits > 1) must fail closed without calling wbsearchentities.
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P496=0000-0002-9999-0001|P10283=A940005' }), body: { query: { search: [{ title: 'Q1' }, { title: 'Q2' }], searchinfo: { totalhits: 2 } } } },

    // Leading first-name initial must not be stripped into a shared surname collision.
    { match: isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P10283=A940006' }), body: { query: { search: [], searchinfo: { totalhits: 0 } } } },
    { match: isWikidata({ action: 'wbsearchentities', search: 'J. van der Berg' }), body: { search: [{ id: 'Q9406' }] } },
    { match: isWikidata({ action: 'wbgetentities', ids: 'Q9406' }), body: { entities: { Q9406: makePerson('Q9406', 'P. van der Berg', ['Q180865'], { filename: 'Other.jpg' }) } } },

    // Explicit ids.wikidata without P496/P10283 still verifies via exact name + ROR.
    { match: isWikidata({ ids: 'Q9407' }), body: { entities: { Q9407: makePerson('Q9407', 'Geoffrey Hinton', ['Q180865'], { filename: 'Geoffrey Hinton.jpg', wikiTitle: 'Geoffrey Hinton' }) } } },
  ]);

  const hinton = await loadEntityWikiInfo({
    entity: {
      id: 'A940001',
      display_name: 'Geoffrey E. Hinton',
      last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }],
    },
  });
  assert.equal(hinton?.source, 'wikipedia');
  assert.equal(hinton?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/hinton.jpg');
  assert.equal(hinton?.imageCredit, 'A. Photographer · CC BY-SA 4.0 · Cropped');

  assert.equal(await loadEntityWikiInfo({
    entity: { id: 'A940002', display_name: 'Alex Smith', last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  }), null);
  assert.equal(await loadEntityWikiInfo({
    entity: { id: 'A940003', display_name: 'Morgan Lee', last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  }), null);
  assert.equal(await loadEntityWikiInfo({
    entity: { id: 'A940004', display_name: 'Taylor Reed', orcid: '0000-0002-1825-0097', last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  }), null);
  assert.equal(await loadEntityWikiInfo({
    entity: { id: 'A940005', display_name: 'Duplicate Orcid', orcid: '0000-0002-9999-0001', last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  }), null);
  assert.equal(await loadEntityWikiInfo({
    entity: { id: 'A940006', display_name: 'J. van der Berg', last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  }), null);
  const directQid = await loadEntityWikiInfo({
    entity: { id: 'A940007', display_name: 'Geoffrey E. Hinton', ids: { wikidata: 'Q9407' }, last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }] },
  });
  assert.equal(directQid?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/hinton.jpg');
});

test('retries Wikidata author search when CirrusSearch responds with cirrussearch-too-busy-error', async (t) => {
  let attempts = 0;
  const isSearch = isWikidata({ action: 'query', list: 'search', srsearch: 'haswbstatement:P10283=A940099' });
  stubWikiFetch(t, [
    {
      match: url => isSearch(url) && ++attempts === 1,
      body: { error: { code: 'cirrussearch-too-busy-error', info: 'Search is currently too busy.' } },
    },
    {
      match: isSearch,
      body: { query: { search: [{ title: 'Q94099' }], searchinfo: { totalhits: 1 } } },
    },
    { match: isWikidata({ ids: 'Q94099' }), body: authorEntity('Q94099', '', 'A940099', '', 'Busy portrait.jpg') },
    { match: isCommonsFile('Busy portrait.jpg'), body: creditedCommons('Busy portrait.jpg', 'https://upload.wikimedia.org/wikipedia/commons/busy.jpg') },
  ]);

  const result = await loadEntityWikiInfo({ entity: { id: 'A940099' } });
  assert.equal(attempts, 2);
  assert.equal(result?.thumbnail, 'https://upload.wikimedia.org/wikipedia/commons/busy.jpg');
});

test('bounds entity (500) and author (200) wiki caches with LRU eviction and negative caching', async t => {
  const authorCounts = new Map<string, number>();
  const entityCounts = new Map<string, number>();
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.host === 'www.wikidata.org' && url.searchParams.get('list') === 'search') {
      const id = url.searchParams.get('srsearch')!.split('=')[1];
      authorCounts.set(id, (authorCounts.get(id) ?? 0) + 1);
      return Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } });
    }
    if (url.host === 'www.wikidata.org' && url.searchParams.get('action') === 'wbgetentities') {
      const qid = url.searchParams.get('ids')!;
      const attempt = (entityCounts.get(qid) ?? 0) + 1;
      entityCounts.set(qid, attempt);
      return Response.json(wikidataEntity(qid, { enwiki: `Article ${qid} #${attempt}` }));
    }
    if (url.host === 'en.wikipedia.org') {
      const title = url.searchParams.get('titles')!;
      const qid = title.match(/Q\d+/)![0];
      return Response.json(wikipediaPage({ title, extract: `Summary for ${title}.`, qid }));
    }
    return new Response('', { status: 404 });
  });

  // Author negative-cache bounding (200 entries)
  for (let i = 0; i < 200; i += 1) await loadEntityWikiInfo({ entity: { id: `A95${String(i).padStart(4, '0')}` } });
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A950000' } }), null);
  assert.equal(authorCounts.get('A950000'), 1);
  await loadEntityWikiInfo({ entity: { id: 'A950200' } });
  assert.equal(await loadEntityWikiInfo({ entity: { id: 'A950000' } }), null);
  assert.equal(authorCounts.get('A950000'), 1, 'recently read negative author miss stays cached');
  await loadEntityWikiInfo({ entity: { id: 'A950001' } });
  assert.equal(authorCounts.get('A950001'), 2, 'least recently used author entry was evicted');

  // Entity cache bounding (500 entries)
  for (let i = 0; i < 500; i += 1) await getEntityWikiInfoByIdentity({ qid: `Q95${String(i).padStart(4, '0')}`, textOnly: true });
  const touchedEntity0 = await getEntityWikiInfoByIdentity({ qid: 'Q950000', textOnly: true });
  assert.equal(entityCounts.get('Q950000'), 1);
  assert.ok(touchedEntity0?.source === 'wikipedia');
  assert.equal(touchedEntity0.title, 'Article Q950000 #1');
  assert.equal(touchedEntity0.extract, 'Summary for Article Q950000 #1.');

  const addedEntity500 = await getEntityWikiInfoByIdentity({ qid: 'Q950500', textOnly: true });
  assert.ok(addedEntity500?.source === 'wikipedia');
  assert.equal(addedEntity500.title, 'Article Q950500 #1');

  const cachedEntity0 = await getEntityWikiInfoByIdentity({ qid: 'Q950000', textOnly: true });
  assert.equal(entityCounts.get('Q950000'), 1, 'recently read entity entry stays cached');
  assert.deepEqual(cachedEntity0, touchedEntity0);

  const refetchedEntity1 = await getEntityWikiInfoByIdentity({ qid: 'Q950001', textOnly: true });
  assert.equal(entityCounts.get('Q950001'), 2, 'least recently used entity entry was evicted');
  assert.ok(refetchedEntity1?.source === 'wikipedia');
  assert.equal(refetchedEntity1.title, 'Article Q950001 #2');
  assert.equal(refetchedEntity1.extract, 'Summary for Article Q950001 #2.');
});
