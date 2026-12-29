import test from 'node:test';
import assert from 'node:assert/strict';
import { findInstitutionAccess, findInstitutionServices, knownInstitutionServices } from './institution-access-service.ts';

const API = 'https://api.test';
const HOUR = 60 * 60 * 1000;

// The cache is module state that outlives each test, so every test asks about
// its own DOI or domain.
function institution(domain: string, extra = {}) {
  return { domain, rorId: null, name: domain, acronym: null, entityId: null, verifiedAt: null, ...extra };
}

/** A Worker that answers the given responses in turn, recording each URL. */
function worker(...responses: (Error | { status: number; body: unknown })[]) {
  const urls: (string | URL)[] = [];
  return {
    urls,
    request: async (url: string | URL) => {
      urls.push(url);
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (next instanceof Error) throw next;
      return new Response(JSON.stringify(next!.body), { status: next!.status });
    },
  };
}

const ENTITLED = {
  status: 200,
  body: { status: 'entitled', collection: '  Elsevier ScienceDirect  ', url: 'https://eu01.alma.exlibrisgroup.com/resolve?id=1' },
};

test('asks the Worker with the DOI, the domain and the ids it has, and normalizes the answer', async () => {
  const api = worker(ENTITLED);
  const access = await findInstitutionAccess('https://doi.org/10.1000/ASK', institution('ask.es', { entityId: 'https://idp.ask.es/entity', rorId: '  ' }), { ...api, apiBase: API });

  assert.deepEqual(access, {
    status: 'entitled',
    collection: 'Elsevier ScienceDirect',
    url: 'https://eu01.alma.exlibrisgroup.com/resolve?id=1',
  });
  const url = new URL(api.urls[0]);
  assert.equal(url.origin + url.pathname, 'https://api.test/access');
  assert.equal(url.searchParams.get('doi'), '10.1000/ask');
  assert.equal(url.searchParams.get('domain'), 'ask.es');
  assert.equal(url.searchParams.get('entityId'), 'https://idp.ask.es/entity');
  assert.equal(url.searchParams.has('rorId'), false);
});

test('an entitlement without a link the browser may open is no answer, and an unknown status is refused', async () => {
  const insecure = worker({ status: 200, body: { status: 'entitled', collection: '', url: 'javascript:alert(1)' } });
  assert.equal(await findInstitutionAccess('10.1000/badurl', institution('badurl.es'), { ...insecure, apiBase: API }), null);
  const plain = worker({ status: 200, body: { status: 'entitled', collection: null, url: 'http://resolver.example/x' } });
  assert.equal(await findInstitutionAccess('10.1000/plain', institution('badurl.es'), { ...plain, apiBase: API }), null);

  const odd = worker({ status: 200, body: { status: 'maybe' } });
  assert.equal(await findInstitutionAccess('10.1000/odd', institution('badurl.es'), { ...odd, apiBase: API }), null);
});

test('keeps a definite answer for a week and an unknown one for six hours', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const definite = worker({ status: 200, body: { status: 'not-entitled', collection: null, url: null } });
  const unknown = worker({ status: 200, body: { status: 'unknown', collection: null, url: null } });
  const domain = institution('tiers.es');

  await findInstitutionAccess('10.1000/definite', domain, { ...definite, apiBase: API });
  await findInstitutionAccess('10.1000/unknown', domain, { ...unknown, apiBase: API });

  t.mock.timers.tick(6 * HOUR - 1);
  await findInstitutionAccess('10.1000/definite', domain, { ...definite, apiBase: API });
  await findInstitutionAccess('10.1000/unknown', domain, { ...unknown, apiBase: API });
  assert.equal(definite.urls.length, 1);
  assert.equal(unknown.urls.length, 1);

  t.mock.timers.tick(1);
  assert.deepEqual(
    await findInstitutionAccess('10.1000/unknown', domain, { ...unknown, apiBase: API }),
    { status: 'unknown', collection: null, url: null },
  );
  assert.equal(unknown.urls.length, 2);

  t.mock.timers.tick(7 * 24 * HOUR - 6 * HOUR - 1);
  await findInstitutionAccess('10.1000/definite', domain, { ...definite, apiBase: API });
  assert.equal(definite.urls.length, 1);
  t.mock.timers.tick(1);
  await findInstitutionAccess('10.1000/definite', domain, { ...definite, apiBase: API });
  assert.equal(definite.urls.length, 2);
});

test('the same paper asked twice at once costs one request', async () => {
  const api = worker(ENTITLED);
  const [first, second] = await Promise.all([
    findInstitutionAccess('10.1000/shared', institution('shared.es'), { ...api, apiBase: API }),
    findInstitutionAccess('10.1000/SHARED', institution('shared.es'), { ...api, apiBase: API }),
  ]);
  assert.equal(api.urls.length, 1);
  assert.equal(first!.status, 'entitled');
  assert.equal(second, first);
});

test('a domain the Worker does not support is not asked about again this session', async () => {
  const api = worker({ status: 404, body: { code: 'INSTITUTION_NOT_SUPPORTED' } });
  assert.equal(await findInstitutionAccess('10.1000/one', institution('nowhere.es'), { ...api, apiBase: API }), null);
  assert.equal(await findInstitutionAccess('10.1000/two', institution('nowhere.es'), { ...api, apiBase: API }), null);
  assert.equal(api.urls.length, 1);
});

test('failures are answered with null and asked again next time', async () => {
  const domain = institution('flaky.es');
  const failures = [
    { status: 502, body: { code: 'ACCESS_LOOKUP_UNAVAILABLE' } },
    { status: 401, body: { code: 'AUTH_REQUIRED' } },
    { status: 404, body: { code: 'NOT_FOUND' } },
    new TypeError('Failed to fetch'),
  ];
  for (const [index, failure] of failures.entries()) {
    const doi = `10.1000/flaky-${index}`;
    const api = worker(failure, ENTITLED);
    assert.equal(await findInstitutionAccess(doi, domain, { ...api, apiBase: API }), null);
    assert.equal((await findInstitutionAccess(doi, domain, { ...api, apiBase: API }))!.status, 'entitled');
    assert.equal(api.urls.length, 2);
  }
});

test('says nothing without a DOI, an institution or a Worker to ask', async () => {
  const api = worker(ENTITLED);
  assert.equal(await findInstitutionAccess('', institution('input.es'), { ...api, apiBase: API }), null);
  assert.equal(await findInstitutionAccess('arXiv:2401.00001', institution('input.es'), { ...api, apiBase: API }), null);
  assert.equal(await findInstitutionAccess('10.1000/input', null, { ...api, apiBase: API }), null);
  assert.equal(await findInstitutionAccess('10.1000/input', institution('input.es'), { ...api, apiBase: '' }), null);
  assert.equal(api.urls.length, 0);
});

const SERVICES = {
  status: 200,
  body: {
    services: [
      { id: 'sciencedirect', name: ' ScienceDirect ', publisher: 'Elsevier', url: 'https://www.sciencedirect.com/', monogram: 'SD', color: '#FF6C00', collection: 'Elsevier Freedom Collection' },
      { id: 'wiley', name: 'Wiley Online Library', publisher: '', url: 'javascript:alert(1)', monogram: 'TOOLONG', color: 'orange', collection: 'ProQuest Central', ownPlatform: false },
      { id: 'ieee', name: 'IEEE Xplore', publisher: 'IEEE', url: 'http://ieeexplore.ieee.org/', monogram: '', color: '#12345', collection: '  ' },
      { id: '', name: 'No id' },
      { id: 'noname', name: '   ' },
      'not a service',
    ],
    partial: false,
    unchecked: 3,
  },
};

function servicesAnswer(partial: boolean, unchecked?: string|number) {
  return { status: 200, body: { services: [{ id: 'jstor', name: 'JSTOR', publisher: 'ITHAKA', url: null, monogram: 'JS', color: '#990000', collection: null }], partial, unchecked } };
}

test('an unchecked count is a non-negative integer, zero when missing or malformed', async () => {
  for (const [index, [raw, expected]] of [[undefined, 0], [-2, 0], [1.5, 0], ['4', 0], [0, 0], [5, 5]].entries()) {
    const api = worker(servicesAnswer(false, raw));
    assert.equal((await findInstitutionServices(institution(`count-${index}.es`), { ...api, apiBase: API }))!.unchecked, expected);
  }
});

test('asks the Worker for the library platforms and keeps only well-formed, safe values', async () => {
  const api = worker(SERVICES);
  const answer = await findInstitutionServices(institution('Lib.ES', { rorId: 'https://ror.org/02f40zc51' }), { ...api, apiBase: API });

  assert.deepEqual(answer, {
    services: [
      { id: 'sciencedirect', name: 'ScienceDirect', publisher: 'Elsevier', url: 'https://www.sciencedirect.com/', monogram: 'SD', color: '#ff6c00', collection: 'Elsevier Freedom Collection', ownPlatform: true },
      { id: 'wiley', name: 'Wiley Online Library', publisher: null, url: null, monogram: 'W', color: null, collection: 'ProQuest Central', ownPlatform: false },
      { id: 'ieee', name: 'IEEE Xplore', publisher: 'IEEE', url: null, monogram: 'I', color: null, collection: null, ownPlatform: true },
    ],
    partial: false,
    unchecked: 3,
  });
  const url = new URL(api.urls[0]);
  assert.equal(url.origin + url.pathname, 'https://api.test/institution/services');
  assert.equal(url.searchParams.get('domain'), 'lib.es');
  assert.equal(url.searchParams.get('rorId'), 'https://ror.org/02f40zc51');
  assert.equal(url.searchParams.has('entityId'), false);
});

test('keeps a complete platform list for a day and a partial one for an hour', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const complete = worker(servicesAnswer(false));
  const partial = worker(servicesAnswer(true));

  await findInstitutionServices(institution('complete.es'), { ...complete, apiBase: API });
  assert.equal((await findInstitutionServices(institution('partial.es'), { ...partial, apiBase: API }))!.partial, true);

  t.mock.timers.tick(HOUR - 1);
  await findInstitutionServices(institution('complete.es'), { ...complete, apiBase: API });
  await findInstitutionServices(institution('partial.es'), { ...partial, apiBase: API });
  assert.equal(complete.urls.length, 1);
  assert.equal(partial.urls.length, 1);

  t.mock.timers.tick(1);
  await findInstitutionServices(institution('partial.es'), { ...partial, apiBase: API });
  assert.equal(partial.urls.length, 2);

  t.mock.timers.tick(24 * HOUR - HOUR - 1);
  await findInstitutionServices(institution('complete.es'), { ...complete, apiBase: API });
  assert.equal(complete.urls.length, 1);
  t.mock.timers.tick(1);
  await findInstitutionServices(institution('complete.es'), { ...complete, apiBase: API });
  assert.equal(complete.urls.length, 2);
});

test('a partial list is served from memory within its hour; only a failure is asked again at once', async () => {
  const partial = worker(servicesAnswer(true), servicesAnswer(false));
  await findInstitutionServices(institution('retry.es'), { ...partial, apiBase: API });
  assert.equal((await findInstitutionServices(institution('retry.es'), { ...partial, apiBase: API }))!.partial, true);
  assert.equal(partial.urls.length, 1);

  const failing = worker({ status: 502, body: { code: 'ACCESS_LOOKUP_UNAVAILABLE' } }, servicesAnswer(false));
  assert.equal(await findInstitutionServices(institution('retry-fail.es'), { ...failing, apiBase: API }), null);
  assert.equal((await findInstitutionServices(institution('retry-fail.es'), { ...failing, apiBase: API }))!.partial, false);
  assert.equal(failing.urls.length, 2);
});

test('the same library asked twice at once costs one request', async () => {
  const api = worker(servicesAnswer(false));
  const [first, second] = await Promise.all([
    findInstitutionServices(institution('together.es'), { ...api, apiBase: API }),
    findInstitutionServices(institution('TOGETHER.es'), { ...api, apiBase: API }),
  ]);
  assert.equal(api.urls.length, 1);
  assert.equal(second, first);
});

test('an answer already in hand is there without waiting; one still to ask, a failure or nothing to ask about is not', async () => {
  // The dialog paints the list on its first frame from this, instead of
  // opening on "Checking" and doubling in height mid-animation.
  assert.equal(knownInstitutionServices(institution('known.es')), undefined);
  assert.equal(knownInstitutionServices(null), undefined);
  const answer = await findInstitutionServices(institution('known.es'), { ...worker(servicesAnswer(false)), apiBase: API });
  assert.equal(knownInstitutionServices(institution('KNOWN.es')), answer);

  await findInstitutionServices(institution('known-fail.es'), { ...worker({ status: 502, body: {} }), apiBase: API });
  assert.equal(knownInstitutionServices(institution('known-fail.es')), undefined);

  await findInstitutionServices(institution('known-unsupported.es'), {
    ...worker({ status: 404, body: { code: 'INSTITUTION_NOT_SUPPORTED' } }), apiBase: API,
  });
  assert.equal(knownInstitutionServices(institution('known-unsupported.es'))!.unsupported, true);
});

test('a library the Worker cannot check is said so, not asked again, and not reported as empty-handed', async () => {
  const api = worker({ status: 404, body: { code: 'INSTITUTION_NOT_SUPPORTED' } });
  const expected = { services: [], partial: false, unsupported: true };
  assert.deepEqual(await findInstitutionServices(institution('unchecked.es'), { ...api, apiBase: API }), expected);
  assert.deepEqual(await findInstitutionServices(institution('unchecked.es'), { ...api, apiBase: API }), expected);
  assert.equal(api.urls.length, 1);
});

test('a failed platform check is null and asked again next time', async () => {
  const failures = [
    { status: 502, body: { code: 'ACCESS_LOOKUP_UNAVAILABLE' } },
    { status: 401, body: { code: 'AUTH_REQUIRED' } },
    { status: 404, body: { code: 'NOT_FOUND' } },
    { status: 200, body: { services: 'none' } },
    new TypeError('Failed to fetch'),
  ];
  for (const [index, failure] of failures.entries()) {
    const domain = institution(`down-${index}.es`);
    const api = worker(failure, servicesAnswer(false));
    assert.equal(await findInstitutionServices(domain, { ...api, apiBase: API }), null);
    assert.equal((await findInstitutionServices(domain, { ...api, apiBase: API }))!.services.length, 1);
    assert.equal(api.urls.length, 2);
  }
});


const servicesRound = (ids: string[], remaining: number, partial = false, unchecked = 0) => ({
  status: 200, body: { services: ids.map(id => ({ id, name: id })), remaining, partial, unchecked },
});

test('asks again while the Worker reports entries remaining, and the last answer is the whole list', async () => {
  const api = worker(servicesRound(['nature'], 120, false, 2), servicesRound(['nature', 'economist'], 40, true, 1), servicesRound(['nature', 'economist', 'hbr'], 0));
  const library = institution('rounds.es');
  const answer = await findInstitutionServices(library, { ...api, apiBase: API });
  assert.deepEqual(answer!.services.map(service => service.id), ['nature', 'economist', 'hbr']);
  assert.equal(answer!.partial, false);
  assert.equal(answer!.unchecked, 0);
  assert.equal(api.urls.length, 3);
  assert.ok(api.urls.every(url => !new URL(url).searchParams.has('offset')));
  assert.equal(await findInstitutionServices(library, { ...api, apiBase: API }), answer);
  assert.equal(api.urls.length, 3);
});

test('a later request that fails keeps the earlier list as partial, for an hour', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const api = worker(servicesRound(['economist'], 36), { status: 502, body: {} }, servicesRound(['guardian'], 0));
  const library = institution('later-failure.es');
  const answer = await findInstitutionServices(library, { ...api, apiBase: API });
  assert.deepEqual(answer!.services.map(service => service.id), ['economist']);
  assert.equal(answer!.partial, true);
  t.mock.timers.tick(HOUR + 1);
  const retry = await findInstitutionServices(library, { ...api, apiBase: API });
  assert.equal(retry!.partial, false);
  assert.deepEqual(retry!.services.map(service => service.id), ['guardian']);
});

test('a Worker that still has entries remaining after ten requests leaves the list partial', async () => {
  const api = worker(servicesRound(['economist'], 1));
  const answer = await findInstitutionServices(institution('endless.es'), { ...api, apiBase: API });
  assert.equal(answer!.partial, true);
  assert.deepEqual(answer!.services.map(service => service.id), ['economist']);
  assert.equal(api.urls.length, 10);
});

test('a malformed remaining count ends the asking, as an older Worker\'s answer does', async () => {
  for (const [index, remaining] of [undefined, -1, 1.5, '36', {}].entries()) {
    const api = worker({ status: 200, body: { services: [{ id: 'economist', name: 'The Economist' }], remaining } });
    const answer = await findInstitutionServices(institution(`no-count-${index}.es`), { ...api, apiBase: API });
    assert.equal(answer!.partial, false);
    assert.deepEqual(answer!.services.map(service => service.id), ['economist']);
    assert.equal(api.urls.length, 1);
  }
});

test('a list is kept in localStorage and known at once on the next page load; a malformed or expired one is not', async () => {
  const stored = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } },
  });
  try {
    const library = institution('persisted.es', { rorId: 'https://ror.org/02f40zc51' });
    const answer = await findInstitutionServices(library, { ...worker(servicesRound(['jstor'], 0)), apiBase: API });
    const [key] = stored.keys();
    assert.equal(key, 'papertok_institution_services:persisted.es||https://ror.org/02f40zc51');
    // The memory cache is this page's; the next page load reads what was stored.
    stored.set('papertok_institution_services:persisted-reload.es||', stored.get(key)!);
    assert.deepEqual(knownInstitutionServices(institution('persisted-reload.es')), answer);
    stored.set('papertok_institution_services:garbled.es||', '{"answer":{"services":"none"},"expiresAt":1e15}');
    assert.equal(knownInstitutionServices(institution('garbled.es')), undefined);
    stored.set('papertok_institution_services:expired.es||', JSON.stringify({ answer, expiresAt: 0 }));
    assert.equal(knownInstitutionServices(institution('expired.es')), undefined);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete (globalThis as Partial<typeof globalThis>).localStorage;
  }
});

test('journal rows retain separate ISSN identities while sharing the platform logo', async () => {
  const api = worker({ status: 200, body: { services: [
    { id: 'journal-1755-4330', name: 'Nature Chemistry', platformId: 'nature', url: 'https://library.example/journal/1755-4330' },
    { id: 'journal-1476-1122', name: 'Nature Materials', platformId: 'nature', url: 'https://library.example/journal/1476-1122' },
  ] } });
  const answer = await findInstitutionServices(institution('journal-editions.es'), { ...api, apiBase: API });
  assert.deepEqual(answer!.services.map(({ id, platformId, url }) => ({ id, platformId, url })), [
    { id: 'journal-1755-4330', platformId: 'nature', url: 'https://library.example/journal/1755-4330' },
    { id: 'journal-1476-1122', platformId: 'nature', url: 'https://library.example/journal/1476-1122' },
  ]);
});

test('bounds access answers, service answers and unsupported domains with LRU eviction', async t => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: undefined });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const domain = institution('evict-access.es');
  const accessCounts = new Map<string, number>();
  const accessApi = {
    apiBase: API,
    request: async (url: string | URL) => {
      const doi = new URL(url).searchParams.get('doi')!;
      accessCounts.set(doi, (accessCounts.get(doi) ?? 0) + 1);
      return new Response(JSON.stringify(ENTITLED.body), { status: 200 });
    },
  };
  for (let i = 0; i < 256; i += 1) await findInstitutionAccess(`10.1000/evict-${i}`, domain, accessApi);
  await findInstitutionAccess('10.1000/evict-0', domain, accessApi);
  await findInstitutionAccess('10.1000/evict-256', domain, accessApi);
  await findInstitutionAccess('10.1000/evict-0', domain, accessApi);
  await findInstitutionAccess('10.1000/evict-1', domain, accessApi);
  assert.equal(accessCounts.get('10.1000/evict-0'), 1);
  assert.equal(accessCounts.get('10.1000/evict-1'), 2);

  const serviceApi = worker(servicesAnswer(false));
  for (let i = 0; i < 256; i += 1) await findInstitutionServices(institution(`svc-evict-${i}.es`), { ...serviceApi, apiBase: API });
  assert.ok(knownInstitutionServices(institution('svc-evict-0.es')));
  await findInstitutionServices(institution('svc-evict-256.es'), { ...serviceApi, apiBase: API });
  assert.ok(knownInstitutionServices(institution('svc-evict-0.es')));
  assert.equal(knownInstitutionServices(institution('svc-evict-1.es')), undefined);

  const unsupportedCounts = new Map<string, number>();
  const unsupportedApi = {
    apiBase: API,
    request: async (url: string | URL) => {
      const dom = new URL(url).searchParams.get('domain')!;
      unsupportedCounts.set(dom, (unsupportedCounts.get(dom) ?? 0) + 1);
      return new Response(JSON.stringify({ code: 'INSTITUTION_NOT_SUPPORTED' }), { status: 404 });
    },
  };
  for (let i = 0; i < 256; i += 1) await findInstitutionAccess('10.1000/u', institution(`unsup-${i}.es`), unsupportedApi);
  assert.equal(await findInstitutionAccess('10.1000/u', institution('unsup-0.es'), unsupportedApi), null);
  await findInstitutionAccess('10.1000/u', institution('unsup-256.es'), unsupportedApi);
  assert.equal(await findInstitutionAccess('10.1000/u', institution('unsup-0.es'), unsupportedApi), null);
  assert.equal(await findInstitutionAccess('10.1000/u', institution('unsup-1.es'), unsupportedApi), null);
  assert.equal(unsupportedCounts.get('unsup-0.es'), 1);
  assert.equal(unsupportedCounts.get('unsup-1.es'), 2);
});
