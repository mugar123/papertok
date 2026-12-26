import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { loadInstitutionImages } from '../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import { paperLegacyAdapter } from '../models/paper.ts';

// Synthetic institution records and controllable image decoding; no provider calls.
async function setup(t: TestContext) {
  localStorage.clear();
  const requests: string[] = [];
  const records = new Map<string, object>();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    requests.push(String(input));
    const url = new URL(String(input));
    const id = url.pathname.split('/').at(-1);
    return Response.json(records.get(url.hostname) ?? records.get(id ?? '') ?? { id: `https://openalex.org/${id}`, homepage_url: `https://${id}.example.edu`, works_count: 1 });
  });
  const decoded: string[] = [];
  const images: ImageProbe[] = [];
  const outcomes = new Map<string, { width: number; height: number; fail?: boolean }>();
  let fail = false;
  let held = false;
  const NativeImage = globalThis.Image;
  class ImageProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    crossOrigin = '';
    referrerPolicy = '';
    decoding = '';
    fetchPriority = '';
    source = '';
    get naturalWidth() { return (outcomes.get(this.source) ?? outcomes.get(this.source.replace(/[?&]retry=\d+$/, '')))?.width ?? 256; }
    get naturalHeight() { return (outcomes.get(this.source) ?? outcomes.get(this.source.replace(/[?&]retry=\d+$/, '')))?.height ?? 256; }
    set src(value: string) {
      this.source = value;
      if (!value) return;
      images.push(this);
      const outcome = outcomes.get(value) ?? outcomes.get(value.replace(/[?&]retry=\d+$/, ''));
      if (!held) queueMicrotask(() => { if (fail || outcome?.fail) this.onerror?.(); else this.onload?.(); });
    }
    async decode() { decoded.push(this.source); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageProbe });
  const api = await loadInstitutionImages();
  t.after(async () => { cleanup(); Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); await api.close(); localStorage.clear(); });
  return { api, entities: api, requests, records, images, decoded, outcomes, failImages: (value: boolean) => { fail = value; }, holdImages: (value: boolean) => { held = value; } };
}

// A profile photograph is not evidence that it is the institution's logo.
// The same metadata is rendered at 20px in a byline and at 2x in the header.
async function desktopLogos(t: TestContext) {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const context = await setup(t);
  const entity = {
    homepage_url: 'https://www.example.fr',
    image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Headquarters.jpg',
    ids: { wikidata: 'Q98001008' },
  };
  const icon = context.api.institutionImageSources(entity).icon;
  context.outcomes.set(icon, { width: 192, height: 192 });
  return { ...context, entity, icon };
}

test('desktop never upgrades an institutional logo to a campus photograph, in either display order', async t => {
  const { api, entity, records, icon, decoded } = await desktopLogos(t);
  records.set('www.wikidata.org', { claims: {} });
  for (const size of [20, 176, 88]) assert.equal((await api.resolveInstitutionImage(entity, size))?.url, icon);
  assert.deepEqual(decoded, [icon]);
  const onlyPhoto = { image_thumbnail_url: entity.image_thumbnail_url };
  assert.equal(await api.resolveInstitutionImage(onlyPhoto, 176), null);
  assert.equal(await api.resolveInstitutionImage(onlyPhoto, 20), null);
});

test('desktop rejects tiny favicons (<48px) everywhere and keeps >=48px compact icons in larger or zoomed slots when no larger logo exists', async t => {
  const { api, entity, records, outcomes, icon, decoded } = await desktopLogos(t);
  records.set('www.wikidata.org', { claims: {} });

  // 16×16 favicon is refused at both compact and hero sizes (never falling back to campus photo).
  outcomes.set(icon, { width: 16, height: 16 });
  assert.equal(await api.resolveInstitutionImage(entity, 36), null);
  assert.equal(await api.resolveInstitutionImage(entity, 160), null);
  assert.equal(api.institutionImageSources(entity, 160).settled, true);
  assert.equal(api.institutionImageSources(entity, 160).settledImage, null);

  // 48×48 and 60×60 site icons work for compact rows, zoomed rows and Retina hero slots instead of disappearing.
  const medium = { homepage_url: 'https://www.medium.example.edu', image_thumbnail_url: entity.image_thumbnail_url };
  const mediumIcon = api.institutionImageSources(medium).icon;
  outcomes.set(mediumIcon, { width: 48, height: 48 });
  const [heroResult, compactResult] = await Promise.all([
    api.resolveInstitutionImage(medium, 160),
    api.resolveInstitutionImage(medium, 64),
  ]);
  assert.equal(heroResult?.url, mediumIcon);
  assert.equal(compactResult?.url, mediumIcon);
  assert.equal(api.institutionImageSources(medium, 160).settled, true);
  assert.equal(api.institutionImageSources(medium, 160).settledImage?.url, mediumIcon);
  assert.equal(api.institutionImageSources(medium, 64).settledImage?.url, mediumIcon);

  const lab = { homepage_url: 'https://www.iue.example.cn' };
  const labIcon = api.institutionImageSources(lab).icon;
  outcomes.set(labIcon, { width: 60, height: 60 });
  assert.equal((await api.resolveInstitutionImage(lab, 64))?.url, labIcon);
  assert.equal((await api.resolveInstitutionImage(lab, 128))?.url, labIcon);
  assert.equal((await api.resolveInstitutionImage(lab, 160))?.url, labIcon);
  assert.ok(!decoded.includes(entity.image_thumbnail_url));
});

test('desktop draws a low-resolution logo at the size its pixels allow on the current display', async t => {
  const { api, entity, records, icon, outcomes } = await desktopLogos(t);
  const density = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  const setDensity = (value: number) => Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value });
  t.after(() => { if (density) Object.defineProperty(globalThis, 'devicePixelRatio', density); else Reflect.deleteProperty(globalThis, 'devicePixelRatio'); });
  setDensity(2);
  records.set('www.wikidata.org', { claims: {} });

  // Berkeley College's only icon is a 48px favicon: 48 CSS pixels on a Retina display doubled every source pixel.
  outcomes.set(icon, { width: 48, height: 48 });
  const berkeley = await api.resolveInstitutionImage(entity, 160);
  assert.equal(berkeley?.url, icon, 'the small logo is kept');
  assert.equal(api.sharpLogoSize(berkeley), 30);
  setDensity(1);
  assert.equal(api.sharpLogoSize(berkeley), 60, 'the same pixels cover twice the size at 1x');
  setDensity(2);
  assert.equal(api.sharpLogoSize({ url: icon, icon: false, width: 60, height: 40 }), 37.5, 'a small Commons logo is limited too, by its longest side');
  assert.ok(api.sharpLogoSize({ url: icon, icon: true, width: 128, height: 128 })! >= 80, 'a 128px logo still fills the 80px plate');
  assert.equal(api.sharpLogoSize(null), undefined);
  assert.equal(api.sharpLogoSize({ url: icon, icon: true }), undefined, 'unknown dimensions set no limit');

  Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  assert.equal(api.sharpLogoSize(berkeley), undefined, 'the web keeps its own sizing');
});

test('desktop prefers a sharp square site icon over a wide Wikidata wordmark, and keeps the wordmark when the icon is tiny', async t => {
  const { api, records, outcomes } = await desktopLogos(t);
  const wordmark = 'https://upload.wikimedia.org/wikipedia/commons/WideWordmark.png';
  const file = (name: string) => ({ snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: name } });
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: file('WideWordmark.svg') }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': {
    title: 'File:WideWordmark.svg', imageinfo: [{ thumburl: wordmark, thumbwidth: 480, thumbheight: 96 }],
  } } } });
  outcomes.set(wordmark, { width: 480, height: 96 });

  const withSharpIcon = { homepage_url: 'https://sharp.example.edu', ids: { wikidata: 'Q98001051' } };
  const sharpIcon = api.institutionImageSources(withSharpIcon).icon;
  outcomes.set(sharpIcon, { width: 192, height: 192 });
  assert.equal((await api.resolveInstitutionImage(withSharpIcon, 160))?.url, sharpIcon);

  const withTinyIcon = { homepage_url: 'https://tiny.example.edu', ids: { wikidata: 'Q98001052' } };
  const tinyIcon = api.institutionImageSources(withTinyIcon).icon;
  outcomes.set(tinyIcon, { width: 16, height: 16 });
  assert.equal((await api.resolveInstitutionImage(withTinyIcon, 160))?.url, wordmark);
});

test('desktop keeps a compact 48px icon for small slots and a wide Wikidata wordmark for hero slots in either open order', async t => {
  const { api, records, outcomes } = await desktopLogos(t);
  const wordmark = 'https://upload.wikimedia.org/wikipedia/commons/CMUWordmark.png';
  const file = (name: string) => ({ snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: name } });
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: file('CMUWordmark.svg') }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': {
    title: 'File:CMUWordmark.svg', imageinfo: [{ thumburl: wordmark, thumbwidth: 480, thumbheight: 43 }],
  } } } });
  outcomes.set(wordmark, { width: 480, height: 43 });

  // Order 1: small row (72px) -> hero (160px) -> small row (72px) must still return the 48px compact icon.
  const firstOrder = { homepage_url: 'https://cmu-first.example.edu', ids: { wikidata: 'Q98001053' } };
  const firstIcon = api.institutionImageSources(firstOrder).icon;
  outcomes.set(firstIcon, { width: 48, height: 48 });
  assert.equal((await api.resolveInstitutionImage(firstOrder, 72))?.url, firstIcon);
  assert.equal((await api.resolveInstitutionImage(firstOrder, 160))?.url, wordmark);
  assert.equal((await api.resolveInstitutionImage(firstOrder, 72))?.url, firstIcon);
  assert.equal(api.institutionImageSources(firstOrder, 72).settledImage?.url, firstIcon);
  assert.equal(api.institutionImageSources(firstOrder, 160).settledImage?.url, wordmark);

  // Order 2: hero (160px) -> small row (72px) selects the exact same images.
  const secondOrder = { homepage_url: 'https://cmu-second.example.edu', ids: { wikidata: 'Q98001054' } };
  const secondIcon = api.institutionImageSources(secondOrder).icon;
  outcomes.set(secondIcon, { width: 48, height: 48 });
  assert.equal((await api.resolveInstitutionImage(secondOrder, 160))?.url, wordmark);
  assert.equal((await api.resolveInstitutionImage(secondOrder, 72))?.url, secondIcon);
  assert.equal(api.institutionImageSources(secondOrder, 72).settledImage?.url, secondIcon);
});

test('desktop reader keeps crisp 48px icons at 2x Retina while rejecting sub-48px icons', async t => {
  const { api, records, outcomes } = await desktopLogos(t);
  const previousRatio = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => {
    if (previousRatio) Object.defineProperty(globalThis, 'devicePixelRatio', previousRatio);
    else Reflect.deleteProperty(globalThis, 'devicePixelRatio');
  });
  records.set('www.wikidata.org', { claims: {} });
  records.set('I98001055', { id: 'https://openalex.org/I98001055', homepage_url: 'https://reader48.example.edu', works_count: 1 });
  records.set('I98001056', { id: 'https://openalex.org/I98001056', homepage_url: 'https://reader32.example.edu', works_count: 1 });
  const icon48 = 'https://api.papertok.app/institution-logo?domain=reader48.example.edu&v=2';
  const icon32 = 'https://api.papertok.app/institution-logo?domain=reader32.example.edu&v=2';
  outcomes.set(icon48, { width: 48, height: 48 });
  outcomes.set(icon32, { width: 32, height: 32 });

  const paper = {
    institutions: [
      { id: 'I98001055', displayName: 'Sharp Reader Institute' },
      { id: 'I98001056', displayName: 'Tiny Reader Institute' },
    ],
  };
  await api.warmInstitutionImages(paper);
  assert.equal(api.institutionImagesPrepared(paper), true);
  const desktopReaderPixels = api.DESKTOP_READER_INSTITUTION_IMAGE_SIZE * 2;
  assert.equal(api.institutionImageSources(api.peekEntity('institution', 'I98001055'), desktopReaderPixels).settledImage?.url, icon48);
  assert.equal(api.institutionImageSources(api.peekEntity('institution', 'I98001056'), desktopReaderPixels).settledImage, null);
});

test('desktop retries an incomplete wide wordmark after a transient Commons emblem failure and upgrades to the seal', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  localStorage.clear();
  const wordmark = 'https://upload.wikimedia.org/wikipedia/commons/RetryWordmark.png';
  const seal = 'https://upload.wikimedia.org/wikipedia/commons/RetrySeal.png';
  const file = (name: string) => ({ snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: name } });
  let sealUnavailable = true;
  let sealRequests = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.wikidata.org') {
      return Response.json({ claims: {
        P154: [{ rank: 'normal', mainsnak: file('RetryWordmark.svg') }],
        P158: [{ rank: 'normal', mainsnak: file('RetrySeal.svg') }],
      } });
    }
    if (url.hostname === 'commons.wikimedia.org' && url.searchParams.get('titles') === 'File:RetryWordmark.svg') {
      return Response.json({ query: { pages: { '1': {
        title: 'File:RetryWordmark.svg', imageinfo: [{ thumburl: wordmark, thumbwidth: 480, thumbheight: 96 }],
      } } } });
    }
    if (url.hostname === 'commons.wikimedia.org' && url.searchParams.get('titles') === 'File:RetrySeal.svg') {
      sealRequests++;
      if (sealUnavailable) return new Response(null, { status: 503 });
      return Response.json({ query: { pages: { '2': {
        title: 'File:RetrySeal.svg', imageinfo: [{ thumburl: seal, thumbwidth: 480, thumbheight: 480 }],
      } } } });
    }
    return new Response(null, { status: 404 });
  });
  const NativeImage = globalThis.Image;
  const dims = new Map([[wordmark, { width: 480, height: 96 }], [seal, { width: 480, height: 480 }]]);
  class RetryProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    source = '';
    get naturalWidth() { return dims.get(this.source)?.width ?? 0; }
    get naturalHeight() { return dims.get(this.source)?.height ?? 0; }
    set src(value: string) {
      this.source = value;
      if (value) queueMicrotask(() => { if (dims.has(value)) this.onload?.(); else this.onerror?.(); });
    }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: RetryProbe });
  const api = await loadInstitutionImages();
  t.after(async () => { cleanup(); Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); await api.close(); localStorage.clear(); });

  const entity = { ids: { wikidata: 'Q98001057' } };
  const initial = await api.resolveInstitutionImage(entity, 160);
  assert.equal(initial?.url, wordmark);
  assert.equal(initial?.incomplete, true);
  assert.equal(sealRequests, 1);

  sealUnavailable = false;
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  const upgraded = await api.resolveInstitutionImage(entity, 160);
  assert.equal(upgraded?.url, seal);
  assert.equal(upgraded?.incomplete, undefined);
  assert.equal(sealRequests, 2);
});

test('desktop caches confirmed-missing Wikidata logos briefly so repeated mounts do not repeat queries', async t => {
  const { api, records, requests, outcomes } = await desktopLogos(t);
  records.set('www.wikidata.org', { claims: {} });
  const entity = { homepage_url: 'https://nologo.example.edu', ids: { wikidata: 'Q98001058' } };
  outcomes.set(api.institutionImageSources(entity).icon, { width: 0, height: 0, fail: true });

  for (let mount = 0; mount < 3; mount++) {
    assert.equal(await api.resolveInstitutionImage(entity, 160), null);
  }
  const wikidataRequests = requests.filter(url => url.includes('www.wikidata.org'));
  assert.equal(wikidataRequests.length, 1, 'three mounts of an institution without a logo share one Wikidata lookup');

  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(await api.resolveInstitutionImage(entity, 160), null);
  assert.equal(requests.filter(url => url.includes('www.wikidata.org')).length, 2, 'confirmed miss retries after five minutes');
});

test('desktop keeps a valid 48px icon settled in small slots after a hero retry expires, without clearing the hero retry', async t => {
  const { api, records, requests, outcomes } = await desktopLogos(t);
  records.set('www.wikidata.org', { claims: {} });
  const entity = { homepage_url: 'https://small-settled.example.edu', ids: { wikidata: 'Q98001059' } };
  const icon = api.institutionImageSources(entity).icon;
  outcomes.set(icon, { width: 48, height: 48 });

  assert.equal((await api.resolveInstitutionImage(entity, 160))?.url, icon);
  assert.equal(requests.filter(url => url.includes('www.wikidata.org')).length, 1);

  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);

  // Small 52px chip still treats the 48px icon as adequate and settled without repeating Wikidata.
  const smallSources = api.institutionImageSources(entity, 52);
  assert.equal(smallSources.due, false);
  assert.equal(smallSources.settled, true);
  assert.equal(smallSources.settledImage?.url, icon);
  assert.equal((await api.resolveInstitutionImage(entity, 52))?.url, icon);
  assert.equal(requests.filter(url => url.includes('www.wikidata.org')).length, 1);

  // Hero (160px) still sees retry due and retries Wikidata.
  assert.equal(api.institutionImageSources(entity, 160).due, true);
  assert.equal((await api.resolveInstitutionImage(entity, 160))?.url, icon);
  assert.equal(requests.filter(url => url.includes('www.wikidata.org')).length, 2);
});

test('desktop clears incomplete on a 2.4:1 compact Wikidata logo once retry confirms no emblem exists', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  localStorage.clear();
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/Aspect24.png';
  const file = (name: string) => ({ snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: name } });
  let sealFailing = true;
  let wikidataRequests = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.wikidata.org') {
      wikidataRequests++;
      return Response.json({ claims: {
        P154: [{ rank: 'normal', mainsnak: file('Aspect24.svg') }],
        ...(sealFailing ? { P158: [{ rank: 'normal', mainsnak: file('MissingSeal.svg') }] } : {}),
      } });
    }
    if (url.hostname === 'commons.wikimedia.org' && url.searchParams.get('titles') === 'File:Aspect24.svg') {
      return Response.json({ query: { pages: { '1': {
        title: 'File:Aspect24.svg', imageinfo: [{ thumburl: logo, thumbwidth: 480, thumbheight: 200 }],
      } } } });
    }
    if (url.hostname === 'commons.wikimedia.org' && url.searchParams.get('titles') === 'File:MissingSeal.svg') {
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 404 });
  });
  const NativeImage = globalThis.Image;
  class AspectProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 480;
    naturalHeight = 200;
    set src(value: string) { if (value) queueMicrotask(() => this.onload?.()); }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: AspectProbe });
  const api = await loadInstitutionImages();
  t.after(async () => { cleanup(); Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); await api.close(); localStorage.clear(); });

  const entity = { ids: { wikidata: 'Q98001060' } };
  const first = await api.resolveInstitutionImage(entity, 160);
  assert.equal(first?.url, logo);
  assert.equal(first?.incomplete, true);
  assert.equal(wikidataRequests, 1);

  sealFailing = false;
  let now = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => now);
  const settled = await api.resolveInstitutionImage(entity, 160);
  assert.equal(settled?.url, logo);
  assert.equal(settled?.incomplete, undefined);
  assert.equal(wikidataRequests, 2);

  // Subsequent five-minute intervals must not keep re-querying Wikidata once confirmed complete.
  now += 301_000;
  assert.equal(api.institutionImageSources(entity, 160).due, false);
  assert.equal((await api.resolveInstitutionImage(entity, 160))?.url, logo);
  assert.equal(wikidataRequests, 2);
});

test('desktop re-decodes an undersized site icon under a fresh retry URL so a briefly cached Worker fallback can recover', async t => {
  const { api, outcomes } = await desktopLogos(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const entity = { homepage_url: 'https://onlinelibrary.wiley.com' };
  const icon = api.institutionImageSources(entity).icon;
  // Keep the base icon URL pinned at 48px to simulate Chromium's in-document memory cache.
  outcomes.set(icon, { width: 48, height: 48 });

  assert.equal((await api.resolveInstitutionImage(entity, 160))?.url, icon);
  const retryAt = now + 300_000;
  outcomes.set(`${icon}&retry=${retryAt}`, { width: 256, height: 256 });

  // After 5 minutes, the due retry requests a distinct retry URL and receives the 256px icon.
  now += 301_000;
  const recovered = await api.resolveInstitutionImage(entity, 160);
  assert.equal(recovered?.url, `${icon}&retry=${retryAt}`);
  assert.equal(recovered?.width, 256);
  assert.equal(api.institutionImageSources(entity, 160).due, false);
});

test('desktop waits for the current logo before publishing it to the cache, regardless of render size', async t => {
  const { api, records, entity, holdImages, images, requests } = await desktopLogos(t);
  const file = (name: string) => ({ snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: name } });
  const date = (year: number) => [{ datavalue: { value: { time: '+' + year + '-01-01T00:00:00Z' } } }];
  const url = 'https://upload.wikimedia.org/wikipedia/commons/Current.svg';
  records.set('www.wikidata.org', { claims: { P154: [
    { rank: 'preferred', mainsnak: file('Former.svg'), qualifiers: { P582: date(2008) } },
    { rank: 'preferred', mainsnak: file('Future.svg'), qualifiers: { P580: date(2999) } },
    { rank: 'normal', mainsnak: file('Current.svg') },
  ] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { title: 'File:Current.svg', imageinfo: [{ thumburl: url }] } } } });
  await api.resolveInstitutionImage(entity, 20, { cachedOnly: true });
  assert.equal(requests.length, 0, 'warming must not start a provider search');
  assert.equal(api.institutionImageSources(entity, 20).settledImage, null);
  holdImages(true);
  const small = api.resolveInstitutionImage(entity, 20);
  const large = api.resolveInstitutionImage(entity, 176);
  await waitFor(() => assert.ok(images.some(item => item.source === url)));
  assert.equal(api.institutionImageSources(entity, 20).settledImage, null);
  assert.equal(new URL(requests.at(-1)!).searchParams.get('titles'), 'File:Current.svg');
  images.find(item => item.source === url)!.onload?.();
  for (const result of await Promise.all([small, large])) assert.equal(result?.url, url);
  assert.equal(api.institutionImageSources(entity, 176).settledImage?.url, url);
  assert.equal(requests.length, 2, 'one shared lookup and one Commons record');
});

test('a saved desktop profile cannot bypass the current ROR identity in a reader or a compact row', async t => {
  const { api, records, requests } = await desktopLogos(t);
  const id = 'I98001038';
  const rid = '01abcde34';
  const ror = 'https://ror.org/' + rid;
  const data = { id, ror, ids: { wikidata: 'Q123' } };
  localStorage.setItem('papertok_openalex_cache_v1', JSON.stringify({
    ['entity:institution:' + id]: { savedAt: Date.now(), data },
  }));
  records.set(rid, {
    id: ror, names: [{ value: 'Example Institute', types: ['ror_display'] }],
    external_ids: [{ type: 'wikidata', all: ['Q123', 'Q456'], preferred: 'Q456' }],
  });
  assert.equal(api.peekEntity('institution', id), null, 'a pre-upgrade record needs checking before it can supply a logo');
  assert.equal((await api.getEntityById('institution', id))?.ids?.wikidata, 'Q456');
  assert.equal(api.peekEntity('institution', id)?.ids?.wikidata, 'Q456');
  assert.deepEqual(requests, ['https://api.ror.org/v2/organizations/' + rid]);
});

test('desktop retains the neutral fallback if only a photograph or a different Commons file is available', async t => {
  const { api, entity, records, decoded } = await desktopLogos(t);
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'preferred', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Institution.svg' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': {
    title: 'File:Other.svg', imageinfo: [{ thumburl: 'https://upload.wikimedia.org/wikipedia/commons/Other.svg' }],
  } } } });
  assert.equal(await api.resolveInstitutionImage({ ...entity, homepage_url: null }, 28), null);
  assert.deepEqual(decoded, []);
});

test('cached-only warming skips unknown profiles and decodes the first five known institution icons before the byline opens', async t => {
  const { api, entities, requests, decoded, images } = await setup(t);
  const paper = { institutions: Array.from({ length: 7 }, (_, index) => ({ id: `I98000000${index}`, displayName: `Institute ${index}` })) };
  await api.warmInstitutionImages(paper, { cachedOnly: true });
  assert.deepEqual(requests, []);
  assert.deepEqual(decoded, []);
  for (const institution of paper.institutions) await entities.getEntityById('institution', institution.id);
  requests.length = 0;
  await Promise.all([api.warmInstitutionImages(paper, { cachedOnly: true }), api.warmInstitutionImages(paper, { cachedOnly: true })]);
  assert.equal(requests.length, 0, 'warming known metadata makes no provider request');
  assert.deepEqual(decoded.sort(), Array.from({ length: 5 }, (_, index) => `https://api.papertok.app/institution-logo?domain=i98000000${index}.example.edu&v=2`));
  assert.ok(images.every(image => image.crossOrigin === 'anonymous' && image.referrerPolicy === 'no-referrer' && image.fetchPriority === 'low'));
  await api.warmInstitutionImages(paper, { cachedOnly: true });
  assert.equal(decoded.length, 5, 'already decoded images are reused');
  const { PaperByline } = api;
  const view = render(createElement(PaperByline, { paper: { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }), ...paper } }));
  const logos = view.container.querySelectorAll<HTMLImageElement>('.ft-institution img');
  assert.equal(logos.length, 2);
  assert.ok([...logos].every(image => image.style.display === ''), 'both initially shown logos are decoded before the first render');
  fireEvent.click(view.getByRole('button', { name: 'Show 5 more institutions' }));
  await view.findByRole('link', { name: /Institute 4/ });
  const revealedLogos = await waitFor(() => {
    const expanded = view.container.querySelectorAll<HTMLImageElement>('.ft-institution img');
    assert.equal(expanded.length, 7, 'expanded institutions reuse all cached profiles and decode their final images');
    return expanded;
  });
  assert.ok([...revealedLogos].every(image => image.style.display === ''), 'only decoded final images are mounted');
  assert.equal(decoded.length, 7, 'the remaining two logos load when their institutions are revealed');
  assert.equal(requests.length, 0, 'cached profiles need no new metadata requests');
});

test('cached-only warming never requests Wikidata metadata and a failed image remains retryable on open', async t => {
  const { api, entities, requests, records, images, decoded, failImages } = await setup(t);
  records.set('I980000010', { id: 'https://openalex.org/I980000010', works_count: 1, ids: { wikidata: 'https://www.wikidata.org/entity/Q980000010' } });
  await entities.getEntityById('institution', 'I980000010');
  requests.length = 0;
  await api.warmInstitutionImages({ institutions: [{ id: 'I980000010', displayName: 'No known image' }] }, { cachedOnly: true });
  assert.deepEqual(requests, []);
  assert.equal(images.length, 0);
  const paper = { institutions: [{ id: 'I980000011', displayName: 'Retry Institute' }] };
  failImages(true);
  await api.warmInstitutionImages(paper);
  assert.equal(requests.length, 1);
  assert.equal(decoded.length, 0);
  failImages(false);
  await api.warmInstitutionImages(paper);
  assert.equal(requests.length, 1, 'profile metadata uses the existing entity cache');
  assert.equal(images.length, 2);
  assert.deepEqual(decoded, ['https://api.papertok.app/institution-logo?domain=i980000011.example.edu&v=2']);
});

test('reader warming uses the same successful fallback as the institution page', async t => {
  const { api, entities, records, images } = await setup(t);
  const url = 'https://upload.wikimedia.org/wikipedia/commons/Institute.png';
  records.set('I980000012', { id: 'https://openalex.org/I980000012', works_count: 1, image_thumbnail_url: url });
  await api.warmInstitutionImages({ institutions: [{ id: 'I980000012', displayName: 'Fallback Institute' }] });
  assert.equal(images.length, 1);
  assert.equal(images[0].crossOrigin, '');
  const entity = entities.peekEntity('institution', 'I980000012');
  const sources = api.institutionImageSources(entity);
  assert.deepEqual(sources.image, { url, icon: false, ready: true, width: 256, height: 256 });
  const { PaperByline } = api;
  const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }), institutions: [{ id: 'I980000012', displayName: 'Fallback Institute' }] };
  const view = render(createElement(PaperByline, { paper }));
  const image = view.container.querySelector<HTMLImageElement>('.ft-institution img');
  assert.ok(image);
  assert.equal(image.getAttribute('src'), url);
  assert.equal(image.style.display, '');
});

for (const withIcon of [false, true]) test(`mounting during a pending ${withIcon ? 'site-icon fallback' : 'Wikidata logo'} download shares its metadata and decoded result`, async t => {
  const { api, records, images, requests, holdImages } = await setup(t);
  const thumbnail = 'https://upload.wikimedia.org/wikipedia/commons/Example.png';
  records.set('I98000999', {
    id: 'https://openalex.org/I98000999', works_count: 1,
    ...(withIcon && { homepage_url: 'https://example.edu' }),
    ids: { wikidata: 'https://www.wikidata.org/entity/Q98000999' },
  });
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Example.png' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { imageinfo: [{ thumburl: thumbnail }] } } } });
  holdImages(true);
  const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
    institutions: [{ id: 'I98000999', displayName: 'Example Institute' }] };
  const warming = api.warmInstitutionImages(paper);
  if (withIcon) {
    await waitFor(() => assert.equal(images.length, 1));
    images[0].onerror?.();
  }
  await waitFor(() => assert.equal(images.at(-1)?.source, thumbnail));
  assert.equal(requests.length, 3, 'one entity lookup and one Wikidata/Commons lookup');
  const view = render(createElement(api.PaperByline, { paper }));
  assert.equal(view.container.querySelector('.ft-institution img'), null, 'the pending candidate is not mounted');
  await act(async () => {});
  assert.equal(requests.length, 3, 'mounting and the icon error do not repeat resolved metadata');
  assert.ok(view.getByText('EI'), 'initials stay visible while the image itself is pending');
  await act(async () => { images.at(-1)?.onload?.(); await warming; });
  const ready = view.container.querySelector<HTMLImageElement>('.ft-institution img');
  assert.ok(ready);
  assert.equal(ready.getAttribute('src'), thumbnail);
  assert.equal(ready.style.display, '');
  assert.equal(view.queryByText('EI'), null);
  assert.equal(requests.length, 3);
});

test('a reader follows cached-only warming into its full Wikidata fallback instead of keeping initials', async t => {
  const { api, records, images, requests, holdImages } = await setup(t);
  const thumbnail = 'https://upload.wikimedia.org/wikipedia/commons/Example.png';
  records.set('I98000998', {
    id: 'https://openalex.org/I98000998', works_count: 1, homepage_url: 'https://example.edu',
    ids: { wikidata: 'https://www.wikidata.org/entity/Q98000998' },
  });
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Example.png' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { imageinfo: [{ thumburl: thumbnail }] } } } });
  await api.getEntityById('institution', 'I98000998');
  holdImages(true);
  const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
    institutions: [{ id: 'I98000998', displayName: 'Example Institute' }] };
  const cachedOnly = api.warmInstitutionImages(paper, { cachedOnly: true });
  await waitFor(() => assert.equal(images.length, 1));
  const full = api.warmInstitutionImages(paper);
  const view = render(createElement(api.PaperByline, { paper }));
  assert.equal(view.container.querySelector('.ft-institution img'), null, 'initials remain while the fallback chain runs');
  await act(async () => { images[0].onerror?.(); await cachedOnly; });
  await waitFor(() => assert.equal(images.length, 2));
  await waitFor(() => assert.equal(images.at(-1)?.source, thumbnail));
  assert.equal(images.length, 2, 'joining the full chain does not retry the failed site icon');
  assert.ok(view.getByText('EI'));
  await act(async () => { images.at(-1)?.onload?.(); await full; });
  const ready = view.container.querySelector<HTMLImageElement>('.ft-institution img');
  assert.ok(ready, 'the mounted reader receives the upgraded fallback');
  assert.equal(ready.getAttribute('src'), thumbnail);
  assert.equal(ready.style.display, '');
  assert.equal(view.queryByText('EI'), null);
  assert.equal(requests.length, 3, 'metadata is fetched only once through the upgrade');
});

test('reader warming uses its 88 CSS pixel target to select a larger linked image on a Retina display', async t => {
  const { api, records, images, outcomes } = await setup(t);
  const previousRatio = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio');
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => {
    if (previousRatio) Object.defineProperty(globalThis, 'devicePixelRatio', previousRatio);
    else Reflect.deleteProperty(globalThis, 'devicePixelRatio');
  });
  const linked = 'https://upload.wikimedia.org/wikipedia/commons/Retina.png';
  records.set('I98001001', { id: 'https://openalex.org/I98001001', works_count: 1,
    homepage_url: 'https://retina.example.edu', image_thumbnail_url: linked });
  outcomes.set('https://api.papertok.app/institution-logo?domain=retina.example.edu&v=2', { width: 96, height: 96 });
  await api.warmInstitutionImages({ institutions: [{ id: 'I98001001', displayName: 'Retina Institute' }] });
  assert.equal(images.length, 2);
  const result = api.institutionImageSources(api.peekEntity('institution', 'I98001001')).image;
  assert.equal(result?.url, linked, 'successful decoding alone must not accept an undersized favicon');
  assert.equal(result?.width, 256);
});

test('the hero upgrades a smaller reader cache and concurrent consumers share the upgrade', async t => {
  const { api, images, outcomes, holdImages } = await setup(t);
  const entity = { homepage_url: 'https://small.example.edu', image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Large.png' };
  const icon = api.institutionImageSources(entity).icon;
  outcomes.set(icon, { width: 48, height: 48 });
  assert.equal((await api.resolveInstitutionImage(entity, 28))?.url, icon);
  holdImages(true);
  const hero = api.resolveInstitutionImage(entity, 144);
  const secondHero = api.resolveInstitutionImage(entity, 144);
  await waitFor(() => assert.equal(images.length, 2));
  assert.equal(api.institutionImageSources(entity).image?.url, icon, 'the decoded fallback survives while the larger image is pending');
  images[1].onload?.();
  const results = await Promise.all([hero, secondHero]);
  assert.ok(results.every(image => image?.url === entity.image_thumbnail_url));
  assert.equal(images.length, 2, 'the cached favicon is not decoded again and the upgrade is shared');
  assert.equal((await api.resolveInstitutionImage(entity, 28))?.url, entity.image_thumbnail_url);
});

test('a failed linked image advances to Wikidata P154 after an undersized favicon', async t => {
  const { api, records, images, outcomes } = await setup(t);
  const linked = 'https://upload.wikimedia.org/wikipedia/commons/Broken.png';
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/Logo.png';
  const entity = { homepage_url: 'https://fallback.example.edu', image_thumbnail_url: linked, ids: { wikidata: 'Q98001002' } };
  outcomes.set(api.institutionImageSources(entity).icon, { width: 48, height: 48 });
  outcomes.set(linked, { width: 0, height: 0, fail: true });
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Logo.png' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { imageinfo: [{ thumburl: logo }] } } } });
  const result = await api.resolveInstitutionImage(entity, 144);
  assert.equal(result?.url, logo);
  assert.equal(result?.sourceUrl, 'https://commons.wikimedia.org/wiki/File:Logo.png');
  assert.equal(images.length, 3);
});

test('the best undersized fallback remains usable without repeating exhausted requests on load or remount', async t => {
  const { api, records, requests, images, outcomes } = await setup(t);
  const entity = { homepage_url: 'https://only-small.example.edu', ids: { wikidata: 'Q98001003' } };
  outcomes.set(api.institutionImageSources(entity).icon, { width: 48, height: 48 });
  records.set('www.wikidata.org', { claims: {} });
  const first = await api.resolveInstitutionImage(entity, 144);
  assert.equal(first?.ready, true);
  assert.equal(first?.width, 48);
  assert.equal(requests.length, 1);
  for (let index = 0; index < 3; index++) {
    assert.equal((await api.resolveInstitutionImage(entity, 144))?.url, first?.url);
  }
  assert.equal(images.length, 1);
  assert.equal(requests.length, 1);
});

test('an exhausted low-resolution candidate is retried after its short cache lifetime', async t => {
  const { api, records, requests, outcomes } = await setup(t);
  const entity = { homepage_url: 'https://retry-quality.example.edu', ids: { wikidata: 'Q98001004' } };
  outcomes.set(api.institutionImageSources(entity).icon, { width: 48, height: 48 });
  records.set('www.wikidata.org', { claims: {} });
  await api.resolveInstitutionImage(entity, 144);
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  await api.resolveInstitutionImage(entity, 144);
  assert.equal(requests.length, 2, 'missing better metadata stays retryable after the short cache expires');
});

test('reusing a small Wikidata image does not look it up or decode it a second time', async t => {
  const { api, records, requests, images, outcomes } = await setup(t);
  const entity = { ids: { wikidata: 'Q98001005' } };
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/SmallLogo.png';
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'SmallLogo.png' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { imageinfo: [{ thumburl: logo }] } } } });
  outcomes.set(logo, { width: 48, height: 48 });
  assert.equal((await api.resolveInstitutionImage(entity, 88))?.width, 48);
  assert.equal((await api.resolveInstitutionImage(entity, 144))?.url, logo);
  assert.equal(requests.length, 2, 'the existing Wikidata/Commons answer already exhausted this source');
  assert.equal(images.length, 1, 'a larger display reuses the already decoded candidate');
});

test('an adequate linked image ends resolution before Wikidata after an undersized site icon', async t => {
  const { api, images, outcomes, requests } = await setup(t);
  const linked = 'https://upload.wikimedia.org/wikipedia/commons/Institution.png';
  const entity = { homepage_url: 'https://source-order.example.edu', image_thumbnail_url: linked, ids: { wikidata: 'Q98001006' } };
  const icon = api.institutionImageSources(entity).icon;
  outcomes.set(icon, { width: 48, height: 48 });
  outcomes.set(linked, { width: 256, height: 192 });
  assert.equal((await api.resolveInstitutionImage(entity, 176))?.url, linked);
  assert.deepEqual(images.map(image => image.source), [icon, linked]);
  assert.deepEqual(requests, [], 'an adequate linked image does not need another provider lookup');
});

test('exhausting undersized sources keeps the largest decoded image rather than the last candidate', async t => {
  const { api, records, images, outcomes } = await setup(t);
  const linked = 'https://upload.wikimedia.org/wikipedia/commons/LargerLinked.png';
  const last = 'https://upload.wikimedia.org/wikipedia/commons/SmallerP154.png';
  const entity = { homepage_url: 'https://largest.example.edu', image_thumbnail_url: linked, ids: { wikidata: 'Q98001007' } };
  const icon = api.institutionImageSources(entity).icon;
  records.set('www.wikidata.org', { claims: { P154: [{ rank: 'normal', mainsnak: {
    snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'SmallerP154.png' },
  } }] } });
  records.set('commons.wikimedia.org', { query: { pages: { '1': { imageinfo: [{ thumburl: last }] } } } });
  outcomes.set(icon, { width: 48, height: 48 });
  outcomes.set(linked, { width: 96, height: 72 });
  outcomes.set(last, { width: 64, height: 64 });
  const result = await api.resolveInstitutionImage(entity, 176);
  assert.equal(result?.url, linked);
  assert.equal(result?.width, 96);
  assert.equal(result?.sourceUrl, undefined);
  assert.deepEqual(images.map(image => image.source), [icon, linked, last]);
});
