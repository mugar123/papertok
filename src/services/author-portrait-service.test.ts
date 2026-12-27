import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { waitFor } from '@testing-library/react';
import { loadAuthorPortraits } from '../../tests/dom/component-modules.ts';
import type { AuthorPortrait } from '../models/author-portrait.ts';

const orcid = '0000-0002-1825-0097';
const identity = { id: 'A42', orcid };
// Synthetic provider payloads preserve the public identity, license and provenance fields.
const personal: AuthorPortrait = { imageUrl: 'https://example.edu/photo.jpg', source: 'personal', sourceUrl: 'https://example.edu/profile',
  credit: 'Portrait photographer', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', usageBasis: 'explicit-license',
  checkedAt: '2026-12-01T10:00:00Z', width: 400, height: 500, identityEvidence: 'orcid' };
const uploaded: AuthorPortrait = { ...personal, imageUrl: 'https://api.papertok.app/author-portrait/photo?v=1', source: 'author',
  sourceUrl: `https://orcid.org/${orcid}`, licenseUrl: null, usageBasis: 'author-permission', identityEvidence: 'authenticated-orcid' };
const claim = (value: unknown) => [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } } }];
function wikiPortrait(url: URL) {
  if (url.hostname === 'commons.wikimedia.org') return Response.json({ query: { pages: { 1: { title: 'File:Portrait.jpg', imageinfo: [{
    thumburl: 'https://upload.wikimedia.org/wikipedia/commons/Portrait.jpg', extmetadata: { Artist: { value: 'Commons photographer' },
      LicenseShortName: { value: 'CC BY 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' } },
  }] } } } });
  if (url.searchParams.get('list') === 'search') return Response.json({ query: { search: [{ title: 'Q42' }] } });
  return Response.json({ entities: { Q42: { id: 'Q42', sitelinks: {}, claims: { P31: claim({ id: 'Q5' }), P496: claim(orcid), P10283: claim('A42'),
    P18: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Portrait.jpg' } } }],
  } } } });
}
async function setup(t: TestContext) {
  localStorage.clear();
  const imageOptions = { hold: false, failed: new Set<string>(), decode: () => Promise.resolve() };
  const images: ImageProbe[] = [];
  const decoded: string[] = [];
  const NativeImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  class ImageProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width = 0;
    height = 0;
    naturalWidth = 480;
    naturalHeight = 480;
    referrerPolicy = '';
    fetchPriority = '';
    source = '';
    set src(value: string) {
      this.source = value;
      if (!value) return;
      images.push(this);
      if (!imageOptions.hold) queueMicrotask(() => { if (imageOptions.failed.has(value)) this.onerror?.(); else this.onload?.(); });
    }
    async decode() { decoded.push(this.source); await imageOptions.decode(); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageProbe });
  const requests: URL[] = [];
  const responses: { external: (url: URL, signal?: AbortSignal | null) => Promise<Response>; wiki: (url: URL) => Promise<Response>; profile: (url: URL) => Promise<Response> } = {
    external: () => Promise.resolve(Response.json({ status: 'not-found', portrait: null })),
    wiki: () => Promise.resolve(Response.json({ query: { search: [] } })),
    profile: url => Promise.resolve(Response.json({ id: `https://openalex.org/${url.pathname.split('/').at(-1)}`, display_name: 'Researcher' })),
  };
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url);
    return url.pathname === '/author-portrait' ? responses.external(url, options?.signal)
      : url.pathname.includes('/authors/') ? responses.profile(url) : responses.wiki(url);
  });
  const api = await loadAuthorPortraits();
  t.after(async () => {
    if (NativeImage) Object.defineProperty(globalThis, 'Image', NativeImage);
    else Reflect.deleteProperty(globalThis, 'Image');
    localStorage.clear();
    await api.close();
  });
  return { api, requests, responses, images, decoded, imageOptions, state: () => api.portraitSnapshot(api.authorPortraitKey(identity)) };
}

test('portrait parsing rejects unknown permissions, malformed URLs, absent credits and invalid provenance', async t => {
  const { api } = await setup(t);
  assert.deepEqual(api.parseAuthorPortrait(personal), personal);
  assert.deepEqual(api.parseAuthorPortrait(uploaded), uploaded);
  const commons = { ...personal, source: 'commons', identityEvidence: 'wikidata', licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/fr/deed.en' };
  assert.deepEqual(api.parseAuthorPortrait(commons), commons, 'Commons jurisdiction and translated deed URLs retain their verified license');
  const commonsPublicDomain = { ...commons, licenseUrl: null, usageBasis: 'public-domain' };
  assert.deepEqual(api.parseAuthorPortrait(commonsPublicDomain), commonsPublicDomain, 'Commons public-domain portraits without a license URL are accepted');
  for (const invalid of [null, {}, { ...personal, usageBasis: 'public-on-the-internet' }, { ...personal, licenseUrl: null },
    { ...personal, usageBasis: 'public-domain', licenseUrl: null },
    { ...commonsPublicDomain, licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' },
    { ...commonsPublicDomain, identityEvidence: 'orcid' },
    { ...personal, licenseUrl: 'https://example.org/unknown-license' }, { ...personal, imageUrl: 'javascript:alert(1)' },
    { ...personal, sourceUrl: 'https://user:password@example.org/' }, { ...personal, credit: '' }, { ...personal, width: 0 },
    { ...personal, identityEvidence: 'authenticated-orcid' }, { ...personal, checkedAt: 'unknown' },
    { ...uploaded, usageBasis: 'explicit-license' }, { ...uploaded, identityEvidence: 'orcid' },
    { ...uploaded, licenseUrl: 'javascript:alert(1)' }]) assert.equal(api.parseAuthorPortrait(invalid), null);
});

test('keys normalize verified identifier spellings and reject contradictory or invalid supplied identifiers', async t => {
  const { api, requests } = await setup(t);
  assert.equal(api.authorPortraitKey({ id: 'https://openalex.org/A42', orcid: `https://orcid.org/${orcid}`, ids: { wikidata: 'https://www.wikidata.org/entity/Q42' } }),
    api.authorPortraitKey({ ...identity, ids: { wikidata: 'Q42' } }));
  assert.notEqual(api.authorPortraitKey(identity), api.authorPortraitKey({ orcid }));
  for (const invalid of [{}, { id: 'I42', orcid }, { id: 'A0', orcid }, { id: 'A42', orcid: '0000-0002-1825-0098' },
    { ...identity, ids: { orcid: '0000-0001-6128-3356' } }, { ...identity, ids: { wikidata: 'not-an-identifier' } }]) {
    assert.equal(api.authorPortraitKey(invalid), '');
    await api.loadAuthorPortrait(invalid);
  }
  assert.equal(requests.length, 0);
});

test('concurrent consumers share one fetch and a settled portrait is available synchronously', async t => {
  const { api, responses, requests, state } = await setup(t);
  let finish!: (response: Response) => void;
  responses.external = () => new Promise(resolve => { finish = resolve; });
  const first = api.loadAuthorPortrait(identity);
  const second = api.loadAuthorPortrait(identity);
  assert.equal(first, second);
  assert.equal(state().status, 'loading');
  finish(Response.json({ status: 'found', portrait: personal }));
  await first;
  assert.equal(state().status, 'ready');
  assert.deepEqual(state().portrait, personal);
  await api.loadAuthorPortrait(identity);
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 1);
});

test('parallel sources publish only their final preferred portrait, including a later author upload', async t => {
  const { api, responses, state } = await setup(t);
  const versions: string[] = [];
  const unsubscribe = api.subscribePortrait(api.authorPortraitKey(identity), () => {
    const source = state().portrait?.source;
    if (source) versions.push(source);
  });
  let finishCommons!: (response: Response) => void;
  responses.wiki = url => url.hostname === 'commons.wikimedia.org' ? new Promise(resolve => { finishCommons = resolve; }) : Promise.resolve(wikiPortrait(url));
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  const loading = api.loadAuthorPortrait(identity);
  await waitFor(() => assert.ok(finishCommons));
  assert.equal(state().portrait, null, 'the provisional external image is not published');
  finishCommons(wikiPortrait(new URL('https://commons.wikimedia.org/w/api.php')));
  await loading;
  assert.equal(state().portrait?.source, 'commons');
  assert.deepEqual(versions, ['commons']);
  unsubscribe();
  api.invalidateAuthorPortrait(identity);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().portrait?.source, 'author');
});

test('confirmed absence is missing while malformed responses remain unavailable and do not retry', async t => {
  const { api, responses, requests, state } = await setup(t);
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'missing');
  api.invalidateAuthorPortrait(identity);
  responses.external = async () => Response.json({ status: 'found', portrait: { ...personal, usageBasis: 'unknown' } });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'unavailable');
  assert.equal(state().error?.code, 'INVALID_PORTRAIT_RESPONSE');
  await api.loadAuthorPortrait(identity);
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 2);
});

test('a failed preferred image falls back to the other verified portrait without another request', async t => {
  const { api, responses, requests, state } = await setup(t);
  responses.wiki = async url => wikiPortrait(url);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().portrait?.source, 'commons');
  const calls = requests.length;
  api.recordPortraitImage(state().portrait!.imageUrl, 'failed');
  assert.deepEqual(state().portrait, personal);
  assert.equal(requests.length, calls);
  api.recordPortraitImage(personal.imageUrl, 'failed');
  assert.equal(state().portrait, null);
  assert.equal(state().status, 'unavailable');
  assert.equal(requests.length, calls);
});

test('a pending joint identity check cannot briefly publish a portrait before reporting a conflict', async t => {
  const { api, responses, state } = await setup(t);
  let finish!: (response: Response) => void;
  let commonsReturned = false;
  responses.external = () => new Promise(resolve => { finish = resolve; });
  responses.wiki = async url => { if (url.hostname === 'commons.wikimedia.org') commonsReturned = true; return wikiPortrait(url); };
  const seen: string[] = [];
  const stop = api.subscribePortrait(api.authorPortraitKey(identity), () => {
    const url = state().portrait?.imageUrl; if (url) seen.push(url);
  });
  const loading = api.loadAuthorPortrait(identity);
  await waitFor(() => assert.ok(commonsReturned));
  assert.equal(state().portrait, null);
  finish(Response.json({ code: 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH' }, { status: 400 }));
  await loading;
  assert.equal(state().portrait, null);
  assert.deepEqual(seen, []);
  stop();
});

test('an HTTP refusal preserves its code and cannot be retried by repeated hovers', async t => {
  const { api, responses, requests, state } = await setup(t);
  responses.external = async () => Response.json({ code: 'ORIGIN_NOT_ALLOWED' }, { status: 403 });
  await api.loadAuthorPortrait(identity);
  await Promise.all(Array.from({ length: 5 }, () => api.loadAuthorPortrait(identity)));
  assert.equal(state().status, 'unavailable');
  assert.equal(state().error?.code, 'ORIGIN_NOT_ALLOWED');
  assert.equal(state().error?.status, 403);
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 1);
});

test('external transient failures get only two attempts within one deadline', async t => {
  const { api, responses, requests, state } = await setup(t);
  responses.external = async () => Response.json({ code: 'PROVIDER_UNAVAILABLE' }, { status: 503 });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'unavailable');
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 2);
  await api.loadAuthorPortrait(identity);
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 2);
});

for (const source of ['external', 'wiki'] as const) test(`${source} Retry-After beyond the deadline prevents retry and controls subsequent cooldown`, async t => {
  const { api, responses, requests, state } = await setup(t);
  responses[source] = async () => Response.json({}, { status: 429, headers: { 'retry-after': '120' } });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'unavailable');
  assert.equal(state().error?.retryAfterMs, 120_000);
  const initialRequests = requests.length;
  let now = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => now);
  await api.loadAuthorPortrait(identity);
  assert.equal(requests.length, initialRequests);
  now += 90_000;
  await api.loadAuthorPortrait(identity);
  assert.ok(requests.length > initialRequests);
});

test('external Retry-After within the deadline is observed before the single retry', async t => {
  const { api, responses, state } = await setup(t);
  const attempts: number[] = [];
  responses.external = async () => {
    attempts.push(Date.now());
    return attempts.length === 1 ? Response.json({}, { status: 429, headers: { 'retry-after': '0.3' } }) : Response.json({ status: 'found', portrait: personal });
  };
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'ready');
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1] - attempts[0] >= 290);
});

test('invalidation aborts pending subscribers and old uploads cannot overwrite a replacement', async t => {
  const { api, responses, state } = await setup(t);
  let finishOld!: (response: Response) => void;
  let oldSignal: AbortSignal | null | undefined;
  responses.external = (_url, signal) => { oldSignal = signal; return new Promise(resolve => { finishOld = resolve; }); };
  const original = api.loadAuthorPortrait(identity);
  api.invalidateAuthorPortrait(identity);
  assert.equal(oldSignal?.aborted, true);
  const replacement = { ...uploaded, imageUrl: 'https://api.papertok.app/author-portrait/photo?v=2' };
  responses.external = async () => Response.json({ status: 'found', portrait: replacement });
  await api.loadAuthorPortrait(identity);
  finishOld(Response.json({ status: 'found', portrait: uploaded }));
  await original;
  assert.equal(state().portrait?.imageUrl, replacement.imageUrl);
});

test('combined invalidation refreshes subscribed ID-only and ORCID-only consumers without trusting aliases', async t => {
  const { api, responses, requests } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  const variants = [{ id: 'A42' }, { orcid }, identity];
  await Promise.all(variants.map(value => api.loadAuthorPortrait(value)));
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 3, 'each set of identity claims is independently checked');
  api.invalidateAuthorPortrait({ ...identity, ids: { orcid: '0000-0001-6128-3356' } });
  assert.ok(variants.every(value => api.portraitSnapshot(api.authorPortraitKey(value)).portrait?.source === 'author'), 'a conflicting descriptor cannot invalidate either identity');
  const stops = variants.map(value => api.subscribePortrait(api.authorPortraitKey(value), () => {}));
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  api.invalidateAuthorPortrait(identity);
  await Promise.all(variants.map(value => api.loadAuthorPortrait(value)));
  assert.ok(variants.every(value => api.portraitSnapshot(api.authorPortraitKey(value)).status === 'missing'));
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 6);
  stops.forEach(stop => stop());
});

test('unsubscribed consumers receive no later update while shared loading still completes', async t => {
  const { api, responses, state } = await setup(t);
  let finish!: (response: Response) => void;
  responses.external = () => new Promise(resolve => { finish = resolve; });
  let updates = 0;
  const stop = api.subscribePortrait(api.authorPortraitKey(identity), () => { updates++; });
  const loading = api.loadAuthorPortrait(identity);
  assert.equal(updates, 1);
  stop();
  finish(Response.json({ status: 'found', portrait: personal }));
  await loading;
  assert.equal(updates, 1);
  assert.equal(state().status, 'ready');
});

test('an expired upload is removed when a fresh lookup confirms that no portrait remains', async t => {
  const { api, responses, state } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  await api.loadAuthorPortrait(identity);
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'missing');
  assert.equal(state().portrait, null);
});

test('a later Commons result cannot replace an author-supplied photo', async t => {
  const { api, responses, state } = await setup(t);
  let finishCommons!: (response: Response) => void;
  responses.wiki = url => url.hostname === 'commons.wikimedia.org' ? new Promise(resolve => { finishCommons = resolve; }) : Promise.resolve(wikiPortrait(url));
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  const loading = api.loadAuthorPortrait(identity);
  await waitFor(() => assert.ok(finishCommons));
  assert.equal(state().portrait, null, 'even the preferred upload waits for identity evidence to settle');
  finishCommons(wikiPortrait(new URL('https://commons.wikimedia.org/w/api.php')));
  await loading;
  assert.equal(state().portrait?.source, 'author');
});

test('a confirmed identifier mismatch discards a portrait offered by another source', async t => {
  const { api, responses, state } = await setup(t);
  const seen: string[] = [];
  const stop = api.subscribePortrait(api.authorPortraitKey(identity), () => {
    if (state().portrait) seen.push(state().portrait!.imageUrl);
  });
  responses.wiki = async url => wikiPortrait(url);
  responses.external = async () => Response.json({ code: 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH' }, { status: 400 });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().portrait, null);
  assert.equal(state().status, 'unavailable');
  assert.equal(state().error?.code, 'AUTHOR_PORTRAIT_IDENTITY_MISMATCH');
  assert.deepEqual(seen, [], 'a photo arriving after the mismatch must never be published');
  stop();
});

test('an expired upload is hidden during an outage even when Retry-After prevents a fresh request', async t => {
  const { api, responses, requests, state } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  responses.wiki = async () => Response.json({}, { status: 429, headers: { 'retry-after': '120' } });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().portrait?.source, 'author');
  const count = requests.length;
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(state().portrait, null, 'a newly mounted reader cannot reuse the expired upload');
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'unavailable');
  assert.equal(state().portrait, null);
  assert.equal(requests.length, count, 'clearing stale permission does not bypass Retry-After');
});

test('a later author upload supersedes a cached external portrait after five minutes', async t => {
  const { api, responses, state } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  await api.loadAuthorPortrait(identity);
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  await api.loadAuthorPortrait(identity);
  assert.equal(state().portrait?.source, 'author');
});


test('idle warming decodes only six cached portraits and never looks up an unknown author', async t => {
  const { api, responses, requests, images, decoded } = await setup(t);
  const paper = { authors: Array.from({ length: 8 }, (_, index) => ({ id: `A98000000${index}`, name: `Researcher ${index}` })) };
  await api.warmAuthorPortraits(paper, { cachedOnly: true });
  assert.deepEqual(requests, []);
  assert.equal(images.length, 0);
  responses.external = async url => Response.json({ status: 'found', portrait: { ...personal, imageUrl: `https://example.edu/${url.searchParams.get('authorId')}.jpg` } });
  await Promise.all(paper.authors.map(author => api.loadAuthorPortrait(author)));
  requests.length = 0;
  const dpr = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => { if (dpr) Object.defineProperty(globalThis, 'devicePixelRatio', dpr); else Reflect.deleteProperty(globalThis, 'devicePixelRatio'); });
  await Promise.all([api.warmAuthorPortraits(paper, { cachedOnly: true }), api.warmAuthorPortraits(paper, { cachedOnly: true })]);
  assert.equal(requests.length, 0, 'cached warming does not request author profiles or portrait sources');
  assert.deepEqual(decoded.sort(), Array.from({ length: 6 }, (_, index) => `https://example.edu/A98000000${index}.jpg`));
  assert.ok(images.every(image => image.width === 96 && image.height === 96 && image.referrerPolicy === 'no-referrer' && image.fetchPriority === 'low'));
  await api.warmAuthorPortraits(paper, { cachedOnly: true });
  assert.equal(decoded.length, 6, 'repeated warming reuses decoded images');
});

test('opening warms the settled profile identity once and only decodes its final portrait', async t => {
  const { api, responses, requests, images, decoded } = await setup(t);
  let finishProfile!: (response: Response) => void;
  responses.profile = () => new Promise(resolve => { finishProfile = resolve; });
  responses.wiki = async url => wikiPortrait(url);
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  const paper = { authors: [{ ...identity, name: 'Researcher' }] };
  const first = api.warmAuthorPortraits(paper);
  const second = api.warmAuthorPortraits(paper);
  await waitFor(() => assert.ok(finishProfile));
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 0, 'portrait identity waits for the profile claims');
  assert.equal(images.length, 0);
  finishProfile(Response.json({ id: 'https://openalex.org/A42', display_name: 'Researcher', ids: { orcid: `https://orcid.org/${orcid}`, wikidata: 'https://www.wikidata.org/entity/Q42' } }));
  await Promise.all([first, second]);
  assert.equal(requests.filter(url => url.pathname.includes('/authors/')).length, 1);
  assert.equal(requests.filter(url => url.pathname === '/author-portrait').length, 1);
  assert.deepEqual(decoded, [uploaded.imageUrl]);
  assert.equal(api.portraitSnapshot(api.authorPortraitKey({ ...identity, ids: { orcid, wikidata: 'Q42' } })).portrait?.source, 'author');
  assert.equal(api.portraitSnapshot(api.authorPortraitKey(identity)).portrait, null, 'the less-specific identity did not get a provisional portrait');
});

test('decoding waits for the selected image and falls back without displaying the failed candidate', async t => {
  const { api, responses, imageOptions, decoded, state } = await setup(t);
  responses.wiki = async url => wikiPortrait(url);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  imageOptions.failed.add('https://upload.wikimedia.org/wikipedia/commons/Portrait.jpg');
  let finishDecode!: () => void;
  imageOptions.decode = () => new Promise(resolve => { finishDecode = resolve; });
  const loading = api.loadAuthorPortrait(identity, { pixels: 96 });
  await waitFor(() => assert.ok(finishDecode));
  assert.equal(state().portrait?.source, 'personal');
  assert.equal(api.portraitImageStatus(personal.imageUrl), undefined, 'onload alone does not publish decoded readiness');
  finishDecode();
  await loading;
  assert.deepEqual(decoded, [personal.imageUrl]);
  assert.equal(api.portraitImageStatus(personal.imageUrl), 'ready');
});

test('a stale decode cannot restore an invalidated upload or clear a replacement', async t => {
  const { api, responses, images, imageOptions, state } = await setup(t);
  imageOptions.hold = true;
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  const original = api.loadAuthorPortrait(identity, { pixels: 96 });
  await waitFor(() => assert.equal(images.length, 1));
  api.invalidateAuthorPortrait(identity);
  const replacement = { ...uploaded, imageUrl: 'https://api.papertok.app/author-portrait/photo?v=2' };
  responses.external = async () => Response.json({ status: 'found', portrait: replacement });
  const current = api.loadAuthorPortrait(identity, { pixels: 96 });
  await waitFor(() => assert.equal(images.length, 2));
  images[1].onload?.();
  await current;
  images[0].onload?.();
  await original;
  assert.equal(state().portrait?.imageUrl, replacement.imageUrl);
  assert.equal(api.portraitImageStatus(replacement.imageUrl), 'ready');
  assert.equal(api.portraitImageStatus(uploaded.imageUrl), undefined);
});

test('a failed image retries after its cooldown and a missing portrait after the negative cache expires', async t => {
  const { api, responses, imageOptions, images, state } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  imageOptions.failed.add(personal.imageUrl);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(state().status, 'unavailable');
  assert.ok(state().refreshAt! <= Date.now() + 30_000);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(images.length, 1, 'repeated mounting cannot bypass the image cooldown');
  let now = Date.now() + 30_001;
  t.mock.method(Date, 'now', () => now);
  imageOptions.failed.clear();
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(images.length, 2);
  assert.equal(api.portraitImageStatus(personal.imageUrl), 'ready');
  api.invalidateAuthorPortrait(identity);
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(state().status, 'missing');
  responses.external = async () => Response.json({ status: 'found', portrait: uploaded });
  now += 300_001;
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(state().portrait?.source, 'author');
  assert.equal(api.portraitImageStatus(uploaded.imageUrl), 'ready');
});


test('warming keeps the paper ORCID and otherwise accepts the verified profile top-level ORCID', async t => {
  const { api, responses, requests } = await setup(t);
  responses.profile = async url => Response.json({ id: `https://openalex.org/${url.pathname.split('/').at(-1)}`, orcid: `https://orcid.org/${orcid}` });
  await api.warmAuthorPortraits({ authors: [{ id: 'A981234001', name: 'Profile ORCID' }, { id: 'A981234002', name: 'Paper ORCID', orcid: '0000-0001-6128-3356' }] });
  const identities = requests.filter(url => url.pathname === '/author-portrait').map(url => [url.searchParams.get('authorId'), url.searchParams.get('orcid')]);
  assert.deepEqual(identities, [['A981234001', orcid], ['A981234002', '0000-0001-6128-3356']]);
});

test('an image failure cannot shorten a provider Retry-After deadline', async t => {
  const { api, responses, requests, imageOptions, state } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  responses.wiki = async () => Response.json({}, { status: 429, headers: { 'retry-after': '120' } });
  imageOptions.failed.add(personal.imageUrl);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  const count = requests.length;
  const now = Date.now();
  assert.ok(state().refreshAt! >= now + 119_000);
  t.mock.method(Date, 'now', () => now + 31_000);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.equal(requests.length, count);
});


test('the opening reader and its visible byline publish a shared decoded portrait once', async t => {
  const { api, responses, decoded } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  await api.loadAuthorPortrait(identity);
  let ready = 0;
  const unsubscribe = api.subscribePortrait(api.authorPortraitKey(identity), () => {
    if (api.portraitImageStatus(personal.imageUrl, true) === 'ready') ready++;
  });
  t.after(unsubscribe);
  const show = () => api.loadAuthorPortrait(identity, { pixels: 96 });
  await Promise.all([show(), show()]);
  await show();
  assert.deepEqual(decoded, [personal.imageUrl]);
  assert.equal(ready, 1, 'reusing the same portrait does not make subscribers render again');
});

test('a previous native load does not bypass reader image decoding', async t => {
  const { api, responses, decoded } = await setup(t);
  responses.external = async () => Response.json({ status: 'found', portrait: personal });
  await api.loadAuthorPortrait(identity);
  api.recordPortraitImage(personal.imageUrl, 'ready');
  assert.equal(api.portraitImageStatus(personal.imageUrl, true), undefined);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  assert.deepEqual(decoded, [personal.imageUrl]);
  assert.equal(api.portraitImageStatus(personal.imageUrl, true), 'ready');
  api.recordPortraitImage(personal.imageUrl, 'ready');
  assert.equal(api.portraitImageStatus(personal.imageUrl, true), 'ready', 'the native reader load retains its earlier decoded status');
});

test('public-domain Commons portraits load without a license URL and keep their credit', async t => {
  const { api, responses, state } = await setup(t);
  responses.wiki = async url => {
    if (url.hostname === 'commons.wikimedia.org') {
      return Response.json({ query: { pages: { 1: { title: 'File:Portrait.jpg', imageinfo: [{
        thumburl: 'https://upload.wikimedia.org/wikipedia/commons/Portrait.jpg',
        extmetadata: {
          Artist: { value: 'NASA' },
          LicenseShortName: { value: 'Public domain' },
          License: { value: 'pd' },
          Copyrighted: { value: 'False' },
        },
      }] } } } });
    }
    return wikiPortrait(url);
  };
  await api.loadAuthorPortrait(identity);
  assert.equal(state().status, 'ready');
  assert.equal(state().portrait?.source, 'commons');
  assert.equal(state().portrait?.usageBasis, 'public-domain');
  assert.equal(state().portrait?.licenseUrl, null);
  assert.equal(state().portrait?.credit, 'NASA · Public domain · Cropped');
  assert.equal(state().portrait?.imageUrl, 'https://upload.wikimedia.org/wikipedia/commons/Portrait.jpg');
});

test('portrait parsing accepts declared-profile portraits and Gravatar while rejecting invalid combinations', async t => {
  const { api } = await setup(t);
  const base = {
    imageUrl: 'https://gravatar.com/avatar/abc?s=256&d=404',
    sourceUrl: `https://orcid.org/${orcid}`,
    credit: 'Gravatar',
    licenseUrl: null,
    usageBasis: 'declared-profile',
    checkedAt: '2026-12-13T00:00:00.000Z',
    width: 256,
    height: 256,
    identityEvidence: 'orcid',
  };
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'gravatar' })?.source, 'gravatar');
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'github', sourceUrl: 'https://github.com/jane', imageUrl: 'https://avatars.githubusercontent.com/u/1?v=4', credit: '@jane on GitHub' })?.source, 'github');
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'personal', sourceUrl: 'https://researcher.dev/', imageUrl: 'https://researcher.dev/me.jpg', identityEvidence: 'declared-profile' })?.source, 'personal');
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'gravatar', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' }), null);
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'gravatar', identityEvidence: 'declared-profile' }), null);
  assert.equal(api.parseAuthorPortrait({ ...base, source: 'commons', identityEvidence: 'wikidata' }), null);
});

test('a cached missing author upgrades once affiliation ROR hints arrive for Wikidata verification', async t => {
  const { api, responses } = await setup(t);
  const target = { id: 'A990077' };
  responses.wiki = async url => {
    const action = url.searchParams.get('action');
    if (action === 'query' && url.searchParams.get('list') === 'search') return Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } });
    if (action === 'wbsearchentities') return Response.json({ search: [{ id: 'Q99077' }] });
    if (action === 'wbgetentities' && url.searchParams.get('ids') === 'Q99077') {
      return Response.json({ entities: { Q99077: {
        id: 'Q99077',
        labels: { en: { language: 'en', value: 'Jane Hinton' } },
        claims: {
          P31: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id: 'Q5' } } } }],
          P108: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id: 'Q180865' } } } }],
          P18: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Portrait.jpg' } } }],
        },
      } } });
    }
    if (action === 'wbgetentities' && url.searchParams.get('ids') === 'Q180865') {
      return Response.json({ entities: { Q180865: { id: 'Q180865', claims: { P6782: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: '03dbr7087' } } }] } } } });
    }
    if (url.hostname === 'commons.wikimedia.org') return wikiPortrait(url);
    return Response.json({});
  };

  await api.loadAuthorPortrait(target);
  assert.equal(api.portraitSnapshot(api.authorPortraitKey(target)).status, 'missing');

  await api.loadAuthorPortrait({
    ...target,
    display_name: 'Jane Hinton',
    last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }],
  });
  const upgraded = api.portraitSnapshot(api.authorPortraitKey(target));
  assert.equal(upgraded.status, 'ready');
  assert.equal(upgraded.portrait?.source, 'commons');

  // Invalidation resets hint tracking so a hint-less reload can upgrade again once hints arrive.
  api.invalidateAuthorPortrait(target);
  await api.loadAuthorPortrait(target);
  assert.equal(api.portraitSnapshot(api.authorPortraitKey(target)).status, 'missing');
  await api.loadAuthorPortrait({
    ...target,
    display_name: 'Jane Hinton',
    last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }],
  });
  assert.equal(api.portraitSnapshot(api.authorPortraitKey(target)).status, 'ready');
});

test('affiliation ROR hints arriving while a hint-less lookup is in flight trigger a follow-up upgrade', async t => {
  const { api, responses } = await setup(t);
  const target = { id: 'A990078' };
  let finishInitialSearch!: (response: Response) => void;
  let searchCalls = 0;
  responses.wiki = url => {
    const action = url.searchParams.get('action');
    if (action === 'query' && url.searchParams.get('list') === 'search') {
      if (++searchCalls === 1) return new Promise(resolve => { finishInitialSearch = resolve; });
      return Promise.resolve(Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } }));
    }
    if (action === 'wbsearchentities') return Promise.resolve(Response.json({ search: [{ id: 'Q99078' }] }));
    if (action === 'wbgetentities' && url.searchParams.get('ids') === 'Q99078') {
      return Promise.resolve(Response.json({ entities: { Q99078: {
        id: 'Q99078',
        labels: { en: { language: 'en', value: 'Jane Hinton' } },
        claims: {
          P31: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id: 'Q5' } } } }],
          P108: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: { id: 'Q180865' } } } }],
          P18: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Portrait.jpg' } } }],
        },
      } } }));
    }
    if (action === 'wbgetentities' && url.searchParams.get('ids') === 'Q180865') {
      return Promise.resolve(Response.json({ entities: { Q180865: { id: 'Q180865', claims: { P6782: [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value: '03dbr7087' } } }] } } } }));
    }
    if (url.hostname === 'commons.wikimedia.org') return Promise.resolve(wikiPortrait(url));
    return Promise.resolve(Response.json({}));
  };

  const initial = api.loadAuthorPortrait(target);
  await waitFor(() => assert.ok(finishInitialSearch));
  const hinted = api.loadAuthorPortrait({
    ...target,
    display_name: 'Jane Hinton',
    last_known_institutions: [{ ror: 'https://ror.org/03dbr7087' }],
  });
  finishInitialSearch(Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } }));
  await Promise.all([initial, hinted]);
  const settled = api.portraitSnapshot(api.authorPortraitKey(target));
  assert.equal(settled.status, 'ready');
  assert.equal(settled.portrait?.source, 'commons');
});
