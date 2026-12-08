import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { dribblingFetch, settleWithin, withStubbedFetch } from '../src/test-support/deadline-harness.ts';
import { handleAuthorPortrait } from './author-portrait.ts';
import type { AuthorPortrait } from './author-portrait.ts';
import type { WorkerEnv } from './env.ts';
import { trackErrors } from './error-tracking.ts';
import { MAX_LIMIT, reserveRequestQuota } from './request-quota-ledger.ts';
import { inMemoryQuotaLedger } from './test-support/quota-ledger.ts';
import { encodeFields } from './firestore-admin.ts';

const ORCID = '0000-0002-1825-0097';
const PROFILE = 'https://people.university.edu/jane';
const PHOTO = 'https://people.university.edu/jane.png';
const AVATAR = 'https://avatars.githubusercontent.com/u/123?v=4';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABQCAIAAAAm3eQSAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAvUlEQVRoge2SwQ0AQRCCLPHeVkL5VwaZrIkFADF8Pb3oBEygekV2od5ddAImUL0iu1DvLjoBE6hekV2odxedgAlUr8gu1LuLTsAEqldkF+rdRSdgAtUrsgv17qITMIHqFdmFenfRCZhA9YrsQr276ARMoHpFdqHeXXQCJlC9IrtQ7y46AROoXpFdqHcXnYAJVK/ILtS7i07ABKpXZBfq3UUnYALVK7IL9e6iEzCB6hXZhXp30QmYQPWKvHyhH98sqUtZvNqWAAAAAElFTkSuQmCC', 'base64');
type Answer = { portrait: AuthorPortrait | null; status: string; reason?: string; code?: string };
type CacheGlobals = { caches?: { default: { match: (key: Request) => Promise<Response | undefined>; put: (key: Request, response: Response) => Promise<void> } } };

function request(query = `orcid=${ORCID}`, method = 'GET') {
  return new Request(`https://api.papertok.app/author-portrait?${query}`, { method, headers: { origin: 'https://papertok.app', 'cf-connecting-ip': '203.0.113.12' } });
}
function environment(overrides: WorkerEnv = {}): WorkerEnv {
  return { AUTHOR_PORTRAIT_ORCID_MODE: 'public-noncommercial', AUTHOR_PORTRAIT_ALLOWED_HOSTS: 'people.university.edu', PDF_RATE_LIMIT_SECRET: 'portrait-test-caller-key-with-32-characters', REQUEST_QUOTA_LEDGER: inMemoryQuotaLedger().binding, ...overrides };
}
function orcidRecord(urls = [PROFILE]) {
  return {
    'orcid-identifier': { path: ORCID },
    person: {
      name: { visibility: 'public', 'given-names': { value: 'Jane' }, 'family-name': { value: 'Doe' } },
      'researcher-urls': { 'researcher-url': urls.map(url => ({ visibility: 'public', url: { value: url } })) },
    },
    'activities-summary': { employments: { 'affiliation-group': [{ summaries: [{ 'employment-summary': {
      visibility: 'public', organization: { 'disambiguated-organization': { 'disambiguation-source': 'ROR', 'disambiguated-organization-identifier': 'https://ror.org/012345678' } },
    } }] }] } },
  };
}
function person(overrides: Record<string, unknown> = {}) {
  return {
    '@type': 'Person', name: 'Jane Doe', sameAs: [`https://orcid.org/${ORCID}`], url: PROFILE,
    image: { '@type': 'ImageObject', contentUrl: PHOTO, caption: 'Portrait of Jane Doe', license: 'https://creativecommons.org/licenses/by/4.0/', creditText: 'Jane Doe, photograph by University Studio' },
    ...overrides,
  };
}
function page(data: unknown = person()) {
  return new Response(`<html><script type="application/ld+json">${JSON.stringify(data)}</script></html>`, { headers: { 'content-type': 'text/html' } });
}
function upstream(options: { record?: ReturnType<typeof orcidRecord>; person?: unknown; responses?: Record<string, () => Response> } = {}) {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, options: init });
    const custom = options.responses?.[url];
    if (custom) return custom();
    if (url.startsWith('https://pub.orcid.org/') || url.startsWith('https://api.orcid.org/')) {
      const data = options.record ?? orcidRecord();
      const section = new URL(url).pathname.split('/').at(-1);
      if (section === 'person') return Response.json({ ...data.person, path: `/${data['orcid-identifier'].path}/person` });
      if (section === 'employments' || section === 'educations' || section === 'works') {
        const activities: Record<string, unknown> = data['activities-summary'];
        const activity = activities[section];
        return Response.json({ ...(activity && typeof activity === 'object' ? activity : {}), path: `/${data['orcid-identifier'].path}/${section}` });
      }
      return Response.json(data);
    }
    if (url === PROFILE) return page(options.person ?? person());
    if (url === PHOTO || url === AVATAR) return new Response(PNG, { headers: { 'content-type': 'image/png' } });
    if (url === 'https://api.github.com/users/jane-doe') return Response.json({ login: 'jane-doe', html_url: 'https://github.com/jane-doe', avatar_url: AVATAR, type: 'User', blog: PROFILE });
    if (url.startsWith('https://api.openalex.org/authors/A123')) return Response.json({ id: 'https://openalex.org/A123', orcid: `https://orcid.org/${ORCID}` });
    throw new Error(`Unexpected upstream: ${url}`);
  };
  return { fetcher, calls };
}
async function fixture<T>(fetcher: typeof fetch, run: () => Promise<T>) {
  const globals = globalThis as CacheGlobals;
  const original = globals.caches;
  // Entries expire after their s-maxage, as at the edge.
  const stored = new Map<string, { response: Response; expires: number }>();
  globals.caches = { default: {
    match: async key => { const entry = stored.get(key.url); return entry && entry.expires > Date.now() ? entry.response.clone() : undefined; },
    put: async (key, response) => {
      const seconds = Number(/s-maxage=(\d+)/.exec(response.headers.get('cache-control') || '')?.[1] || 0);
      stored.set(key.url, { response, expires: Date.now() + seconds * 1000 });
    },
  } };
  try { return await withStubbedFetch(fetcher, run); }
  finally { if (original) globals.caches = original; else delete globals.caches; }
}

test('validates canonical identifiers and access configuration before any network request', async () => {
  const { fetcher, calls } = upstream();
  await fixture(fetcher, async () => {
    for (const query of ['', 'authorId=Jane', `orcid=${ORCID}&url=https://localhost`, 'orcid=0000-0002-1825-0098', `orcid=${ORCID}&orcid=${ORCID}`]) {
      assert.equal((await handleAuthorPortrait(request(query), environment())).status, 400);
    }
    assert.equal((await handleAuthorPortrait(request(undefined, 'POST'), environment())).status, 405);
    assert.equal((await handleAuthorPortrait(new Request(`https://api.papertok.app/author-portrait?orcid=${ORCID}`, { headers: { origin: 'https://untrusted.org' } }), environment())).status, 403);
    for (const env of [{}, { AUTHOR_PORTRAIT_ORCID_MODE: 'member' }]) {
      assert.deepEqual(await (await handleAuthorPortrait(request(), env)).json(), { portrait: null, status: 'not-configured' });
    }
  });
  assert.deepEqual(calls, []);
});

test('returns an explicitly licensed portrait tied to the exact ORCID with provenance and measured dimensions', async () => {
  const { fetcher, calls } = upstream();
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  const answer = await response.json<Answer>();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://papertok.app');
  assert.equal(answer.status, 'found');
  assert.deepEqual({ ...answer.portrait, checkedAt: 'checked' }, {
    imageUrl: PHOTO, source: 'personal', sourceUrl: PROFILE, credit: 'Jane Doe, photograph by University Studio',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', usageBasis: 'explicit-license', checkedAt: 'checked', width: 64, height: 80, identityEvidence: 'orcid',
  });
  assert.ok(Number.isFinite(Date.parse(answer.portrait!.checkedAt)));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.options?.redirect === 'manual'));
});

test('finds an ORCID-confirmed portrait when the unrelated publication history makes the full record oversized', async () => {
  const data = orcidRecord();
  const record = {
    ...data,
    'activities-summary': { ...data['activities-summary'], works: { group: Array.from({ length: 700 }, (_, index) => ({
      'work-summary': [{ visibility: 'public', 'put-code': index, title: { title: { value: 'A detailed account of published scientific research '.repeat(20) } } }],
    })) } },
  };
  const { fetcher, calls } = upstream({ record });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal(response.status, 200);
  assert.equal((await response.json<Answer>()).portrait?.imageUrl, PHOTO);
  assert.deepEqual(calls.map(call => call.url), [`https://pub.orcid.org/v3.0/${ORCID}/person`, PROFILE, PHOTO]);
});

test('uses the member API only when explicitly selected and never forwards its token to linked sites', async () => {
  const { fetcher, calls } = upstream();
  const result = await fixture(fetcher, () => handleAuthorPortrait(request(), environment({ AUTHOR_PORTRAIT_ORCID_MODE: 'member', AUTHOR_PORTRAIT_ORCID_TOKEN: 'test-member-token' })));
  assert.equal((await result.json<Answer>()).status, 'found');
  assert.equal(calls[0].url, `https://api.orcid.org/v3.0/${ORCID}/person`);
  assert.equal(new Headers(calls[0].options?.headers).get('authorization'), 'Bearer test-member-token');
  assert.ok(calls.slice(1).every(call => !new Headers(call.options?.headers).has('authorization')));
});

test('does not use private researcher links or a different record returned for the requested ORCID', async () => {
  const hidden = orcidRecord();
  hidden.person['researcher-urls']['researcher-url'][0].visibility = 'limited';
  const first = upstream({ record: hidden });
  const unavailable = await fixture(first.fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await unavailable.json<Answer>()).reason, 'no-declared-profile');
  assert.equal(first.calls.length, 1);
  const mismatch = upstream({ record: { ...orcidRecord(), 'orcid-identifier': { path: '0000-0001-5109-3700' } } });
  assert.equal((await fixture(mismatch.fetcher, () => handleAuthorPortrait(request(), environment()))).status, 502);
});

test('requires identity evidence beyond a matching name, and accepts a declared profile with a matching ROR affiliation', async () => {
  for (const [affiliation, expected] of [[undefined, 'not-found'], [{ '@type': 'Organization', sameAs: 'https://ror.org/012345678', url: 'https://people.university.edu/' }, 'found']] as const) {
    const { fetcher } = upstream({ person: person({ sameAs: [], affiliation }) });
    const result = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    const answer = await result.json<Answer>();
    assert.equal(answer.status, expected);
    if (answer.portrait) { assert.equal(answer.portrait.identityEvidence, 'declared-profile'); assert.equal(answer.portrait.source, 'institutional'); }
  }
});

test('preserves institutional attribution for exact ORCID matches and reads education only after employment has no match', async () => {
  for (const education of [false, true]) {
    const data = orcidRecord();
    const record = education ? {
      ...data,
      'activities-summary': { employments: { 'affiliation-group': [] }, educations: { 'affiliation-group': [{ summaries: [{
        'education-summary': data['activities-summary'].employments['affiliation-group'][0].summaries[0]['employment-summary'],
      }] }] } },
    } : data;
    const { fetcher, calls } = upstream({ record, person: person({ affiliation: { '@type': 'Organization', sameAs: 'https://ror.org/012345678', url: 'https://people.university.edu/' } }) });
    const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    const answer = await response.json<Answer>();
    assert.equal(answer.portrait?.source, 'institutional');
    assert.equal(answer.portrait?.identityEvidence, 'orcid');
    assert.equal(calls.filter(call => call.url.endsWith('/employments')).length, 1);
    assert.equal(calls.filter(call => call.url.endsWith('/educations')).length, education ? 1 : 0);
    assert.ok(!calls.some(call => call.url.endsWith('/works')));
  }
});

test('keeps the two-publication identity fallback without downloading unrelated affiliations', async () => {
  const data = orcidRecord();
  const dois = ['10.1234/first', '10.1234/second'];
  for (const visibility of ['public', 'limited']) {
    const record = { ...data, 'activities-summary': { ...data['activities-summary'], works: { group: dois.map(value => ({
      'work-summary': [{ visibility, 'external-ids': { 'external-id': [{ 'external-id-type': 'doi', 'external-id-relationship': 'self', 'external-id-value': value }] } }],
    })) } } };
    const { fetcher, calls } = upstream({ record, person: person({ sameAs: [], subjectOf: dois.map(identifier => ({ identifier })) }) });
    const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    const answer = await response.json<Answer>();
    if (visibility === 'public') {
      assert.equal(answer.portrait?.source, 'personal');
      assert.equal(answer.portrait?.identityEvidence, 'declared-profile');
    } else assert.equal(answer.portrait, null);
    assert.equal(calls.filter(call => call.url.endsWith('/works')).length, 1);
    assert.ok(!calls.some(call => call.url.endsWith('/employments') || call.url.endsWith('/educations')));
  }
});

test('reuses evidence sections across profile candidates and does not accept a mismatched section identity', async () => {
  const affiliated = person({ sameAs: [], affiliation: { '@type': 'Organization', sameAs: 'https://ror.org/012345678', url: 'https://people.university.edu/' } });
  const { fetcher, calls } = upstream({ person: [person({ ...affiliated, image: undefined }), affiliated] });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await response.json<Answer>()).portrait?.source, 'institutional');
  assert.equal(calls.filter(call => call.url.endsWith('/employments')).length, 1);
  const mismatch = upstream({ person: affiliated, responses: { [`https://pub.orcid.org/v3.0/${ORCID}/employments`]: () => Response.json({
    ...orcidRecord()['activities-summary'].employments, path: '/0000-0001-5109-3700/employments',
  }) } });
  const rejected = await fixture(mismatch.fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await rejected.json<Answer>()).status, 'unavailable');
  assert.ok(!mismatch.calls.some(call => call.url === PHOTO));
});

test('does not inherit a page license, accept a noncommercial license, or mistake a logo for a portrait', async () => {
  const cases = [
    { ...person().image, license: undefined },
    { ...person().image, license: 'https://creativecommons.org/licenses/by-nc/4.0/' },
    { ...person().image, caption: 'University logo' },
    { ...person().image, creditText: undefined },
  ];
  for (const image of cases) {
    const { fetcher, calls } = upstream({ person: { '@graph': [person({ image }), { '@type': 'WebPage', license: 'https://creativecommons.org/licenses/by/4.0/' }] } });
    const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    assert.equal((await response.json<Answer>()).portrait, null);
    assert.ok(!calls.some(call => call.url === PHOTO));
  }
});

test('rejects user-controlled hosts, IPs, credentials, ports and cross-host redirects before fetching their targets', async () => {
  for (const url of ['https://127.0.0.1/a', 'https://[::1]/a', 'https://2130706433/a', 'https://localhost/a', 'http://people.university.edu/a', 'https://user:pass@people.university.edu/a', 'https://people.university.edu:8443/a', 'https://attacker.org/a', 'https://people.university.edu./a']) {
    const { fetcher, calls } = upstream({ record: orcidRecord([url]) });
    const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    assert.equal((await response.json<Answer>()).portrait, null);
    assert.equal(calls.length, 1);
  }
  const { fetcher, calls } = upstream({ responses: { [PROFILE]: () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }) } });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await response.json<Answer>()).status, 'unavailable');
  assert.equal(calls.length, 2);
});

test('allows bounded same-host redirects and rejects an image whose content type does not match its bytes', async () => {
  const options = { responses: { [PROFILE]: () => new Response(null, { status: 301, headers: { location: '/jane-new' } }), 'https://people.university.edu/jane-new': () => page(), [PHOTO]: () => new Response(PNG, { headers: { 'content-type': 'image/jpeg' } }) } };
  const { fetcher } = upstream(options);
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await response.json<Answer>()).portrait, null);
});

test('looks up GitHub only from a declared account and keeps an avatar unconfirmed without photo rights', async () => {
  const { fetcher, calls } = upstream({ record: orcidRecord(['https://github.com/jane-doe']), responses: { 'https://api.github.com/users/jane-doe': () => Response.json({ type: 'User', html_url: 'https://github.com/jane-doe', avatar_url: AVATAR, blog: '' }) } });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.deepEqual(await response.json(), { portrait: null, status: 'not-found', reason: 'avatar-unconfirmed' });
  assert.equal(calls.length, 2);
  assert.ok(!calls.some(call => call.url === AVATAR));
});

test('accepts a GitHub avatar only when the verified linked profile explicitly licenses that same portrait', async () => {
  const { fetcher, calls } = upstream({ record: orcidRecord(['https://github.com/jane-doe']), person: person({ image: { ...person().image, contentUrl: AVATAR } }) });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  const answer = await response.json<Answer>();
  assert.equal(answer.portrait?.source, 'github');
  assert.equal(answer.portrait?.imageUrl, AVATAR);
  assert.equal(calls.length, 4);
});

test('does not request affiliations once the exact-ORCID GitHub portrait is verified', async () => {
  const { fetcher, calls } = upstream({
    record: orcidRecord(['https://github.com/jane-doe']),
    person: person({
      affiliation: { '@type': 'Organization', sameAs: 'https://ror.org/012345678', url: 'https://people.university.edu/' },
      image: { ...person().image, contentUrl: AVATAR },
    }),
    responses: { [`https://pub.orcid.org/v3.0/${ORCID}/employments`]: () => new Response(null, { status: 503 }) },
  });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  const answer = await response.json<Answer>();
  assert.equal(answer.portrait?.source, 'github');
  assert.equal(answer.portrait?.identityEvidence, 'orcid');
  assert.equal(answer.portrait?.imageUrl, AVATAR);
  assert.ok(!calls.some(call => call.url.endsWith('/employments') || call.url.endsWith('/educations')));
});

test('classifies a known GitHub default avatar without exposing it as a photograph', async () => {
  const { fetcher } = upstream({ record: orcidRecord(['https://github.com/jane-doe']), responses: { 'https://api.github.com/users/jane-doe': () => Response.json({ type: 'User', html_url: 'https://github.com/jane-doe', avatar_url: 'https://github.com/identicons/jane-doe.png', blog: '' }) } });
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.deepEqual(await response.json(), { portrait: null, status: 'not-found', reason: 'default-avatar' });
});

test('preserves GitHub rate limits unless another verified profile supplies the portrait', async () => {
  for (const otherProfile of [false, true]) {
    const { fetcher } = upstream({
      record: orcidRecord(['https://github.com/jane-doe', ...(otherProfile ? [PROFILE] : [])]),
      responses: { 'https://api.github.com/users/jane-doe': () => new Response(null, { status: 429, headers: { 'retry-after': '600' } }) },
    });
    const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
    assert.equal(response.status, otherProfile ? 200 : 429);
    if (otherProfile) assert.equal((await response.json<Answer>()).portrait?.imageUrl, PHOTO);
    else assert.equal(response.headers.get('retry-after'), '600');
  }
});

test('caches canonical lookups without spending more quota and does not mix access modes', async () => {
  const { fetcher, calls } = upstream();
  const ledger = inMemoryQuotaLedger();
  const env = environment({ REQUEST_QUOTA_LEDGER: ledger.binding });
  await fixture(fetcher, async () => {
    assert.equal((await handleAuthorPortrait(request(), env)).status, 200);
    assert.equal((await handleAuthorPortrait(request(`orcid=https://orcid.org/${ORCID}`), env)).status, 200);
    assert.equal(calls.length, 3);
    assert.equal(ledger.calls.length, 1);
    assert.equal((await handleAuthorPortrait(request(), { ...env, AUTHOR_PORTRAIT_ORCID_MODE: 'member', AUTHOR_PORTRAIT_ORCID_TOKEN: 'test-member-token' })).status, 200);
    assert.equal(calls.length, 6);
  });
});

test('resolves an OpenAlex author through the existing relay and rejects conflicting ORCID identities', async () => {
  const { fetcher } = upstream();
  await fixture(fetcher, async () => {
    const first = await handleAuthorPortrait(request('authorId=https://openalex.org/A123'), environment());
    assert.equal((await first.json<Answer>()).status, 'found');
    const conflict = await handleAuthorPortrait(request('authorId=A123&orcid=0000-0001-5109-3700'), environment());
    assert.equal(conflict.status, 400);
    assert.equal((await conflict.json<Answer>()).code, 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH');
  });
});

test('fails closed without shared quotas and preserves upstream refusal status and Retry-After', async () => {
  const { fetcher, calls } = upstream();
  const response = await fixture(fetcher, () => handleAuthorPortrait(request(), environment({ REQUEST_QUOTA_LEDGER: undefined })));
  assert.equal(response.status, 503);
  assert.equal(calls.length, 0);
  const refused = upstream({ responses: { [`https://pub.orcid.org/v3.0/${ORCID}/person`]: () => new Response(null, { status: 429, headers: { 'retry-after': '90' } }) } });
  const rateLimited = await fixture(refused.fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('retry-after'), '90');
});

test('bounds oversized upstream bodies and keeps the total deadline armed while a body stalls', async () => {
  const { fetcher } = upstream({ responses: { [PROFILE]: () => new Response('x'.repeat(512_001), { headers: { 'content-type': 'text/html' } }) } });
  const oversized = await fixture(fetcher, () => handleAuthorPortrait(request(), environment()));
  assert.equal((await oversized.json<Answer>()).status, 'unavailable');
  let response: Response | undefined;
  const result = await fixture(dribblingFetch(), () => settleWithin(500, async () => {
    response = await handleAuthorPortrait(request(), environment(), { timeoutMs: 20 });
  }));
  assert.equal(result, 'resolved');
  assert.equal(response?.status, 502);
});

let serviceAccountKey: Promise<string> | undefined;
async function uploadsEnvironment(overrides: WorkerEnv = {}) {
  serviceAccountKey ??= (async () => {
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const encoded = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey) as ArrayBuffer)).toString('base64');
    return `-----BEGIN PRIVATE KEY-----\n${encoded}\n-----END PRIVATE KEY-----`;
  })();
  return environment({
    AUTHOR_PORTRAITS: {} as WorkerEnv['AUTHOR_PORTRAITS'], FIREBASE_PROJECT_ID: 'portrait-test',
    FIREBASE_SERVICE_ACCOUNT_EMAIL: 'portrait-reader@portrait-test.iam.gserviceaccount.com', FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY: await serviceAccountKey,
    ...overrides,
  });
}
/** Firestore holding an uploaded claim for ORCID; anything else goes to the external upstream. */
function uploadedClaim(external = upstream()) {
  const claim = { ownerUid: 'researcher', orcid: ORCID, connectionAt: '2026-01-01', active: true, version: 'v1', width: 128, height: 128, checkedAt: '2026-01-02T00:00:00.000Z', credit: 'Jane Doe', permission: 'author-permission' };
  const state: { published: boolean; connected: boolean; claimReads: number; failure?: () => Response | Promise<Response> } = { published: false, connected: true, claimReads: 0 };
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'test-access-token', expires_in: 3600 });
    if (url.endsWith(`/authorPortraits/${ORCID}`)) {
      state.claimReads++;
      if (state.failure) return state.failure();
      return state.published ? Response.json({ fields: encodeFields(claim) }) : new Response(null, { status: 404 });
    }
    if (url.endsWith('/users/researcher')) return Response.json({ fields: encodeFields({ orcid: state.connected ? { id: ORCID, host: 'orcid.org', connectedAt: claim.connectionAt } : null }) });
    return external.fetcher(input, init);
  };
  return { state, fetcher };
}

test('author uploads work without external harvesting and take precedence over a previously cached external portrait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T10:00:00.000Z') });
  const env = await uploadsEnvironment();
  const external = upstream();
  const { state, fetcher } = uploadedClaim(external);
  await fixture(fetcher, async () => {
    const before = await handleAuthorPortrait(request(), env);
    assert.equal((await before.json<Answer>()).portrait?.source, 'personal');
    assert.equal(before.headers.get('cache-control'), 'no-store');
    state.published = true;
    t.mock.timers.tick(61_000);
    for (const settings of [env, { ...env, AUTHOR_PORTRAIT_ORCID_MODE: undefined }]) {
      const response = await handleAuthorPortrait(request(), settings);
      const answer = await response.json<Answer>();
      assert.equal(answer.portrait?.source, 'author');
      assert.equal(answer.portrait?.usageBasis, 'author-permission');
      assert.equal(answer.portrait?.identityEvidence, 'authenticated-orcid');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.ok(!JSON.stringify(answer).includes('ownerUid'));
    }
    assert.equal(external.calls.length, 3);
    state.connected = false;
    t.mock.timers.tick(61_000);
    const revoked = await handleAuthorPortrait(request(), { ...env, AUTHOR_PORTRAIT_ORCID_MODE: undefined });
    assert.equal((await revoked.json<Answer>()).portrait, null);
  });
});

test('repeated lookups of one uploaded photo share the edge copy for a minute and spend the read allowance only on a miss', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T10:00:00.000Z') });
  const ledger = inMemoryQuotaLedger();
  const env = await uploadsEnvironment({ AUTHOR_PORTRAIT_ORCID_MODE: undefined, REQUEST_QUOTA_LEDGER: ledger.binding });
  const { state, fetcher } = uploadedClaim();
  state.published = true;
  const readReservations = () => ledger.calls.filter(key => key.startsWith('author-portrait-read:')).length;
  await fixture(fetcher, async () => {
    // A refusal is not stored: the next request reads the photo.
    assert.equal((await handleAuthorPortrait(request(), { ...env, REQUEST_QUOTA_LEDGER: undefined })).status, 503);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await handleAuthorPortrait(request(), env);
      assert.equal((await response.json<Answer>()).portrait?.source, 'author');
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal(readReservations(), 1);
    assert.equal(state.claimReads, 1);
    state.published = false;
    assert.equal((await (await handleAuthorPortrait(request(), env)).json<Answer>()).portrait?.source, 'author');
    t.mock.timers.tick(61_000);
    assert.deepEqual(await (await handleAuthorPortrait(request(), env)).json(), { portrait: null, status: 'not-configured' });
    assert.equal(readReservations(), 2);
    assert.equal(state.claimReads, 2);
  });
});

test('a failed uploaded-photo lookup falls through to external discovery, is reported, and is not remembered as no photo', async () => {
  const env = await uploadsEnvironment({ POSTHOG_PROJECT_TOKEN: 'phc_test' });
  const external = upstream();
  const { state, fetcher } = uploadedClaim(external);
  state.failure = () => new Response(null, { status: 503 });
  const reports: Array<Promise<ArrayBuffer>> = [];
  const pending: Array<Promise<unknown>> = [];
  const context = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } };
  await fixture(async (input, init) => {
    if (!String(input).includes('posthog.com')) return fetcher(input, init);
    reports.push(new Response(init?.body).arrayBuffer());
    return new Response('{}');
  }, async () => {
    const discovered = await trackErrors(env, context, 'http', () => handleAuthorPortrait(request(), env));
    assert.equal(discovered.status, 200);
    assert.equal((await discovered.json<Answer>()).portrait?.source, 'personal');
    // The caller got a photo, so the report is the only trace of the failed read.
    await Promise.all(pending);
    const events = (await Promise.all(reports.map(async body => (JSON.parse(gunzipSync(Buffer.from(await body)).toString()) as { batch: Array<{ event: string; properties: Record<string, unknown> }> }).batch))).flat();
    assert.deepEqual(events.map(event => [event.event, event.properties.operation]), [['$exception', 'http']]);
    // Without discovery, the failure is still reported.
    assert.equal((await handleAuthorPortrait(request(), { ...env, AUTHOR_PORTRAIT_ORCID_MODE: undefined })).status, 502);
    state.failure = undefined;
    state.published = true;
    assert.equal((await (await handleAuthorPortrait(request(), env)).json<Answer>()).portrait?.source, 'author');
  });
});

test('a refused read allowance answers 429 and does not look for a photo elsewhere', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T10:00:00.000Z') });
  const ledger = inMemoryQuotaLedger();
  const env = await uploadsEnvironment({ REQUEST_QUOTA_LEDGER: ledger.binding });
  const external = upstream();
  const { state, fetcher } = uploadedClaim(external);
  // Other callers have already spent this minute's allowance.
  await reserveRequestQuota(ledger.binding, { periodKey: 'author-portrait-read:2026-12-07T10:00', subject: 'other callers', subjectLimit: MAX_LIMIT, globalLimit: MAX_LIMIT, amount: MAX_LIMIT });
  await fixture(fetcher, async () => {
    const refused = await handleAuthorPortrait(request(), env);
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('retry-after'), '60');
    assert.equal(state.claimReads, 0);
    assert.deepEqual(external.calls, []);
  });
});

test('a failure after the uploaded photo was read does not answer with a discovered photo instead', async () => {
  const env = await uploadsEnvironment();
  const { state, fetcher } = uploadedClaim(upstream());
  state.published = true;
  await fixture(fetcher, async () => {
    const edge = (globalThis as CacheGlobals).caches!.default;
    const put = edge.put;
    let failed = false;
    edge.put = async (key, response) => {
      if (failed) return put(key, response);
      failed = true;
      throw new Error('cache unavailable');
    };
    try { assert.equal((await handleAuthorPortrait(request(), env)).status, 502); }
    finally { edge.put = put; }
    assert.equal((await (await handleAuthorPortrait(request(), env)).json<Answer>()).portrait?.source, 'author');
  });
});
