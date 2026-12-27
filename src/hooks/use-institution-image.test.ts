import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { loadInstitutionImages } from '../../tests/dom/component-modules.ts';
import type { InstitutionImageEntity } from '../services/institution-image-service.ts';

// Synthetic images expose their decoded dimensions; no image or metadata requests leave the test.
async function setup(t: TestContext, logo?: string) {
  const service = await loadInstitutionImages();
  const { useInstitutionImage } = service;
  const probes: ImageProbe[] = [];
  const NativeImage = globalThis.Image;
  class ImageProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 256;
    naturalHeight = 256;
    source = '';
    set src(value: string) { this.source = value; if (value) probes.push(this); }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageProbe });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => !logo ? Response.json({ claims: {} })
    : new URL(String(input)).hostname === 'www.wikidata.org'
      ? Response.json({ claims: { P154: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Logo.png' } } }] } })
      : Response.json({ query: { pages: { '1': { imageinfo: [{ thumburl: logo }] } } } }));
  function Logo({ entity, pixels, settledFor }: { entity?: InstitutionImageEntity; pixels: number; settledFor?: string }) {
    const { image, onError } = useInstitutionImage(entity, pixels, { settledFor });
    return image ? createElement('img', { src: image.url, alt: 'Institution logo', 'data-ready': image.ready, onError }) : null;
  }
  t.after(async () => { cleanup(); Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); await service.close(); });
  return { Logo, probes, service };
}

test('a reader keeps initials while a 48px favicon advances to a larger linked image', async t => {
  const { Logo, probes, service } = await setup(t);
  const entity = { homepage_url: 'https://quality.example.edu', image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Quality.png' };
  const view = render(createElement(Logo, { entity, pixels: 144 }));
  assert.equal(view.queryByRole('img'), null);
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  assert.equal(view.queryByRole('img'), null, 'the decoded favicon stays offscreen while a better candidate loads');
  assert.equal(probes.length, 2);
  assert.equal(probes[1].source, entity.image_thumbnail_url);
  await act(async () => { probes[1].onload?.(); });
  assert.equal(view.getByRole('img').getAttribute('src'), entity.image_thumbnail_url);
  assert.equal(view.getByRole('img').dataset.ready, 'true');
  assert.equal(service.institutionImageSources(entity).image?.width, 256);
});

test('a display-size change keeps the image already chosen for the current opening', async t => {
  const { Logo, probes } = await setup(t);
  const entity = { homepage_url: 'https://resize.example.edu', image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Resize.png' };
  const view = render(createElement(Logo, { entity, pixels: 28 }));
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  assert.equal(probes.length, 1);
  view.rerender(createElement(Logo, { entity, pixels: 144 }));
  await act(async () => {});
  assert.match(view.getByRole('img').getAttribute('src') ?? '', /institution-logo/);
  assert.equal(probes.length, 1);
});

test('a late image cannot replace the institution selected after it started', async t => {
  const { Logo, probes } = await setup(t);
  const oldEntity = { image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Old.png' };
  const currentEntity = { homepage_url: 'https://current.example.edu' };
  const view = render(createElement(Logo, { entity: oldEntity, pixels: 144 }));
  await waitFor(() => assert.equal(probes.length, 1));
  view.rerender(createElement(Logo, { entity: currentEntity, pixels: 144 }));
  await act(async () => { probes[0].onload?.(); });
  assert.equal(view.queryByRole('img'), null);
  await act(async () => { probes[1].onload?.(); });
  assert.match(view.getByRole('img').getAttribute('src') ?? '', /current\.example\.edu/);
  assert.equal(view.getByRole('img').dataset.ready, 'true');
});

test('unmounting discards the subscriber while a second consumer can finish its shared image', async t => {
  const { Logo, probes } = await setup(t);
  const entity = { homepage_url: 'https://shared.example.edu', image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Shared.png' };
  const first = render(createElement(Logo, { entity, pixels: 144 }));
  await act(async () => { probes[0].onerror?.(); });
  await waitFor(() => assert.equal(probes.length, 2));
  first.unmount();
  const second = render(createElement(Logo, { entity, pixels: 144 }));
  assert.equal(second.queryByRole('img'), null);
  await act(async () => { probes[1].onload?.(); });
  assert.equal(second.getByRole('img').getAttribute('src'), entity.image_thumbnail_url);
  assert.equal(second.getByRole('img').dataset.ready, 'true');
  assert.equal(probes.length, 2);
});

test('a consumer opened again after five minutes shows its undersized image at once and looks for a larger one behind it', async t => {
  const { Logo, probes } = await setup(t);
  const entity = { homepage_url: 'https://later.example.edu', image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Later.png' };
  const first = render(createElement(Logo, { entity, pixels: 144, settledFor: 'I1' }));
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  await act(async () => { probes[1].onerror?.(); });
  const icon = first.getByRole('img').getAttribute('src');
  assert.notEqual(icon, entity.image_thumbnail_url);
  first.unmount();
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  const returned = render(createElement(Logo, { entity, pixels: 144, settledFor: 'I1' }));
  assert.equal(returned.getByRole('img').getAttribute('src'), icon, 'the image it had is there from the first render');
  await waitFor(() => assert.equal(probes.length, 3));
  assert.equal(probes[2].source, entity.image_thumbnail_url, 'the linked image that failed is asked for again');
  await act(async () => { probes[2].onload?.(); });
  assert.equal(returned.getByRole('img').getAttribute('src'), icon, 'this opening keeps the image it shows');
  returned.unmount();
  assert.equal(render(createElement(Logo, { entity, pixels: 144, settledFor: 'I1' })).getByRole('img').getAttribute('src'), entity.image_thumbnail_url);
});

test('remounting an undersized final icon reuses its completed selection', async t => {
  const { Logo, probes } = await setup(t);
  const entity = { homepage_url: 'https://alone.example.edu' };
  const view = render(createElement(Logo, { entity, pixels: 144 }));
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  const url = view.getByRole('img').getAttribute('src');
  view.unmount();
  const returned = render(createElement(Logo, { entity, pixels: 144 }));
  assert.equal(returned.getByRole('img').getAttribute('src'), url);
  assert.equal(returned.getByRole('img').dataset.ready, 'true');
  assert.equal(probes.length, 1);
});

test('late Nvidia metadata keeps the current image and reopening completes the larger fallback', async t => {
  const { Logo, probes } = await setup(t);
  // Recorded OpenAlex Q182477/P154 metadata and synthetic decoded dimensions.
  const homepage = { homepage_url: 'https://www.nvidia.com/en-us/' };
  const logo = 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a4/NVIDIA_logo.svg/500px-NVIDIA_logo.svg.png';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url.hostname);
    return url.hostname === 'www.wikidata.org'
      ? Response.json({ claims: { P154: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'NVIDIA logo.svg' } } }] } })
      : Response.json({ query: { pages: { '50349606': { title: 'File:NVIDIA logo.svg', imageinfo: [{ thumburl: logo, thumbwidth: 480, thumbheight: 88 }] } } } });
  });
  const view = render(createElement(Logo, { entity: homepage, pixels: 144, settledFor: 'I1' }));
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  const favicon = view.getByRole('img');
  const enriched = { ...homepage, ids: { wikidata: 'https://www.wikidata.org/wiki/Q182477' } };
  view.rerender(createElement(Logo, { entity: enriched, pixels: 144, settledFor: 'I1' }));
  assert.equal(view.getByRole('img'), favicon, 'metadata keeps the same mounted favicon element');
  assert.equal(probes.length, 1);
  view.unmount();
  const returned = render(createElement(Logo, { entity: enriched, pixels: 144, settledFor: 'I1' }));
  assert.equal(returned.queryByRole('img'), null);
  await waitFor(() => assert.equal(probes.length, 2));
  assert.equal(probes[1].source, favicon.getAttribute('src'));
  probes[1].naturalWidth = probes[1].naturalHeight = 48;
  await act(async () => { probes[1].onload?.(); });
  assert.equal(returned.queryByRole('img'), null, 'the smaller favicon never appears in the new opening');
  await waitFor(() => assert.equal(probes.length, 3));
  assert.equal(probes[2].source, logo);
  probes[2].naturalWidth = 500;
  probes[2].naturalHeight = 92;
  await act(async () => { probes[2].onload?.(); });
  assert.equal(returned.getByRole('img').getAttribute('src'), logo);
  assert.equal(returned.getByRole('img').dataset.ready, 'true');
  assert.deepEqual(requests, ['www.wikidata.org', 'commons.wikimedia.org']);
});

test('a cached P154 candidate appears in the first render at a larger display size', async t => {
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/CachedLogo.png';
  const { Logo, probes, service } = await setup(t, logo);
  const entity = { ids: { wikidata: 'Q42' } };
  const cached = service.resolveInstitutionImage(entity, 88);
  await waitFor(() => assert.equal(probes.length, 1));
  assert.equal(probes[0].source, logo);
  probes[0].onload?.();
  await cached;
  const view = render(createElement(Logo, { entity, pixels: 176 }));
  assert.equal(view.getByRole('img').getAttribute('src'), logo);
  assert.equal(view.getByRole('img').dataset.ready, 'true');
  assert.equal(probes.length, 1);
});

test('a reader keeps initials until the P154 fallback to a cached thumbnail finishes decoding', async t => {
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/ReaderLogo.png';
  const { Logo, probes, service } = await setup(t, logo);
  const entity = { image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Campus.png', ids: { wikidata: 'Q42' } };
  const cached = service.resolveInstitutionImage(entity, 28, { cachedOnly: true });
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  probes[0].onload?.();
  await cached;
  const view = render(createElement(Logo, { entity, pixels: 176, settledFor: 'I1' }));
  assert.equal(view.queryByRole('img'), null, 'a generic thumbnail still needs the P154 fallback check');
  await waitFor(() => assert.equal(probes.length, 2));
  assert.equal(probes[1].source, logo);
  assert.equal(view.queryByRole('img'), null);
  let finishDecode!: () => void;
  t.mock.method(probes[1], 'decode', () => new Promise<void>(resolve => { finishDecode = resolve; }));
  await act(async () => { probes[1].onload?.(); });
  assert.equal(view.queryByRole('img'), null, 'a successful download still waits for decoding');
  await act(async () => { finishDecode(); });
  assert.equal(view.getByRole('img').getAttribute('src'), logo);
  assert.equal(view.getByRole('img').dataset.ready, 'true');
});

test('a reader keeps its chosen fallback through late metadata and retries after a displayed image fails', async t => {
  const { Logo, probes } = await setup(t);
  const entity = { homepage_url: 'https://settled.example.edu' };
  const view = render(createElement(Logo, { entity, pixels: 176, settledFor: 'I1' }));
  assert.equal(view.queryByRole('img'), null);
  await waitFor(() => assert.equal(probes.length, 1));
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  await act(async () => { probes[0].onload?.(); });
  const finalUrl = view.getByRole('img').getAttribute('src');
  const enriched = { ...entity, image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Late.png', ids: { wikidata: 'Q42' } };
  view.rerender(createElement(Logo, { entity: enriched, pixels: 176, settledFor: 'I1' }));
  assert.equal(view.getByRole('img').getAttribute('src'), finalUrl, 'late metadata cannot replace a displayed final image');
  assert.equal(probes.length, 1);
  fireEvent.error(view.getByRole('img'));
  assert.equal(view.queryByRole('img'), null);
  await waitFor(() => assert.equal(probes.length, 2));
  assert.equal(probes[1].source, enriched.image_thumbnail_url);
  await act(async () => { probes[1].onload?.(); });
  assert.equal(view.getByRole('img').getAttribute('src'), enriched.image_thumbnail_url);
  assert.equal(probes.length, 2, 'recovery does not retry the failed visible URL');
});

test('a reader with no image can recover from late metadata and ignores an old institution response', async t => {
  const { Logo, probes } = await setup(t);
  const view = render(createElement(Logo, { entity: {}, pixels: 176, settledFor: 'I1' }));
  await act(async () => {});
  assert.equal(view.queryByRole('img'), null);
  const old = { image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/OldReader.png' };
  view.rerender(createElement(Logo, { entity: old, pixels: 176, settledFor: 'I1' }));
  await waitFor(() => assert.equal(probes.length, 1));
  const current = { image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/CurrentReader.png' };
  view.rerender(createElement(Logo, { entity: current, pixels: 176, settledFor: 'I2' }));
  await waitFor(() => assert.equal(probes.length, 2));
  await act(async () => { probes[0].onload?.(); });
  assert.equal(view.queryByRole('img'), null);
  await act(async () => { probes[1].onload?.(); });
  assert.equal(view.getByRole('img').getAttribute('src'), current.image_thumbnail_url);
});

test('a reader completes a cached-only low-resolution icon through the full fallback chain', async t => {
  const { Logo, probes, service } = await setup(t);
  const entity = { homepage_url: 'https://partial.example.edu', ids: { wikidata: 'Q42' } };
  const logo = 'https://upload.wikimedia.org/wikipedia/commons/Complete.png';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requests.push(url.hostname);
    return url.hostname === 'www.wikidata.org'
      ? Response.json({ claims: { P154: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Complete.png' } } }] } })
      : Response.json({ query: { pages: { '1': { imageinfo: [{ thumburl: logo }] } } } });
  });
  const cached = service.resolveInstitutionImage(entity, 176, { cachedOnly: true });
  probes[0].naturalWidth = probes[0].naturalHeight = 48;
  probes[0].onload?.();
  await cached;
  assert.equal(requests.length, 0);
  const view = render(createElement(Logo, { entity, pixels: 176, settledFor: 'I1' }));
  assert.equal(view.queryByRole('img'), null, 'the prefetched icon is too small to be the final reader image');
  await waitFor(() => assert.equal(probes.length, 2));
  assert.equal(probes[1].source, logo);
  await act(async () => { probes[1].onload?.(); });
  assert.equal(view.getByRole('img').getAttribute('src'), logo);
  assert.equal(view.getByRole('img').dataset.ready, 'true');
  assert.deepEqual(requests, ['www.wikidata.org', 'commons.wikimedia.org']);
});

test('a reader that mounts before its profile loads displays an already-cached image when metadata arrives', async t => {
  const { Logo, probes, service } = await setup(t);
  const entity = { homepage_url: 'https://preloaded.example.edu' };
  const preload = service.resolveInstitutionImage(entity, 176);
  await waitFor(() => assert.equal(probes.length, 1));
  probes[0].onload?.();
  await preload;

  const view = render(createElement(Logo, { entity: undefined, pixels: 176, settledFor: 'I1' }));
  assert.equal(view.queryByRole('img'), null);
  view.rerender(createElement(Logo, { entity, pixels: 176, settledFor: 'I1' }));
  await waitFor(() => assert.match(view.getByRole('img').getAttribute('src') ?? '', /preloaded\.example\.edu/));
  assert.equal(probes.length, 1, 'hydrating from cache does not decode the image a second time');
});
