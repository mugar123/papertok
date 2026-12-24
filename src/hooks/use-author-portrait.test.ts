import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { loadAuthorPortraits } from '../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../models/paper.ts';

const identity = { id: 'A42', orcid: '0000-0002-1825-0097' };
const portrait = { imageUrl: 'https://api.papertok.app/author-portrait/photo?v=1', source: 'author',
  sourceUrl: `https://orcid.org/${identity.orcid}`, credit: 'Photo provided by the author',
  usageBasis: 'author-permission', identityEvidence: 'authenticated-orcid', checkedAt: '2026-12-01T10:00:00Z', width: 400, height: 400 };
async function setup(t: TestContext) {
  localStorage.clear();
  const imageOptions = { hold: false, decode: () => Promise.resolve() };
  const images: ImageProbe[] = [];
  const NativeImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  class ImageProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 480;
    naturalHeight = 480;
    source = '';
    set src(value: string) {
      this.source = value;
      if (!value) return;
      images.push(this);
      if (!imageOptions.hold) queueMicrotask(() => this.onload?.());
    }
    async decode() { await imageOptions.decode(); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageProbe });
  const responses: { external: (url: URL) => Promise<Response> } = { external: () => Promise.resolve(Response.json({ status: 'found', portrait })) };
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/author-portrait') { requests.push(url.href); return responses.external(url); }
    if (url.pathname.includes('/authors/')) return Promise.resolve(Response.json({ id: `https://openalex.org/${url.pathname.split('/').at(-1)}`, display_name: 'Ada Researcher' }));
    return Promise.resolve(Response.json({ query: { search: [] } }));
  });
  const api = await loadAuthorPortraits();
  t.after(async () => {
    cleanup();
    localStorage.clear();
    if (NativeImage) Object.defineProperty(globalThis, 'Image', NativeImage);
    else Reflect.deleteProperty(globalThis, 'Image');
    await api.close();
  });
  return { api, responses, requests, images, imageOptions };
}

test('a remounted consumer reads the shared ready portrait in its first snapshot', async t => {
  const { api, requests } = await setup(t);
  await api.loadAuthorPortrait(identity);
  const view = renderHook(() => api.useAuthorPortrait(identity));
  assert.equal(view.result.current.status, 'ready');
  assert.equal(view.result.current.portrait?.imageUrl, portrait.imageUrl);
  view.unmount();
  const returned = renderHook(() => api.useAuthorPortrait(identity));
  assert.equal(returned.result.current.status, 'ready');
  assert.equal(requests.length, 1);
});

test('a late response for the old identity cannot replace the hook current identity', async t => {
  const { api, responses } = await setup(t);
  let finishOld!: (response: Response) => void;
  responses.external = url => url.searchParams.get('authorId') === 'A42' ? new Promise(resolve => { finishOld = resolve; })
    : Promise.resolve(Response.json({ status: 'not-found', portrait: null }));
  const view = renderHook(({ value }) => api.useAuthorPortrait(value), { initialProps: { value: identity } });
  view.rerender({ value: { id: 'A43', orcid: '0000-0001-6128-3356' } });
  await act(async () => { await api.loadAuthorPortrait({ id: 'A43', orcid: '0000-0001-6128-3356' }); });
  assert.equal(view.result.current.status, 'missing');
  await act(async () => { finishOld(Response.json({ status: 'found', portrait })); await api.loadAuthorPortrait(identity); });
  assert.equal(view.result.current.status, 'missing');
  assert.equal(view.result.current.portrait, null);
});

test('an unmounted hook leaves the shared request available to a second consumer', async t => {
  const { api, responses, requests } = await setup(t);
  let finish!: (response: Response) => void;
  responses.external = () => new Promise(resolve => { finish = resolve; });
  const first = renderHook(() => api.useAuthorPortrait(identity));
  const second = renderHook(() => api.useAuthorPortrait(identity));
  first.unmount();
  await act(async () => { finish(Response.json({ status: 'found', portrait })); await api.loadAuthorPortrait(identity); });
  assert.equal(second.result.current.status, 'ready');
  assert.equal(requests.length, 1);
});

test('a decoded author photo remains visible on the first byline render after returning', async t => {
  const { api } = await setup(t);
  const paper = paperLegacyAdapter({ id: 'doi:10.1234/decoded', title: 'Decoded photo', authors: [{ ...identity, name: 'Ada Researcher' }] });
  await api.warmAuthorPortraits(paper);
  const view = render(createElement(api.PaperByline, { paper }));
  const image = view.container.querySelector('.ft-author-photo img');
  assert.ok(image);
  assert.equal(image.getAttribute('data-loaded'), 'true', 'the warmed final portrait is visible in the first commit');
  view.unmount();
  const returned = render(createElement(api.PaperByline, { paper }));
  assert.equal(returned.container.querySelector('.ft-author-photo img')?.getAttribute('data-loaded'), 'true');
});

test('a failed author photo keeps initials across repeated preview remounts during its cooldown', async t => {
  const { api, requests } = await setup(t);
  const paper = paperLegacyAdapter({ id: 'doi:10.1234/failed-photo', title: 'Failed photo', authors: [{ ...identity, name: 'Ada Researcher' }] });
  await api.warmAuthorPortraits(paper);
  const view = render(createElement(api.PaperByline, { paper }));
  const image = view.container.querySelector('.ft-author-photo img');
  assert.ok(image);
  fireEvent.error(image);
  view.unmount();
  const returned = render(createElement(api.PaperByline, { paper }));
  assert.equal(returned.container.querySelector('.ft-author-photo img'), null);
  assert.equal(returned.container.querySelector('.ft-author-photo')?.textContent, 'AR');
  assert.equal(requests.length, 1);
});

test('mounted consumers revalidate uploads after one minute and pause network refresh while hidden', async t => {
  const { api, responses, requests } = await setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await api.loadAuthorPortrait(identity);
  const view = renderHook(() => api.useAuthorPortrait(identity));
  const second = renderHook(() => api.useAuthorPortrait(identity));
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  await act(async () => { t.mock.timers.tick(60_001); });
  assert.equal(view.result.current.status, 'missing');
  assert.equal(second.result.current.status, 'missing');
  assert.equal(requests.length, 2, 'two mounted consumers make one revalidation request');
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  t.after(() => {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
    else Reflect.deleteProperty(document, 'visibilityState');
  });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => { t.mock.timers.tick(300_001); });
  assert.equal(requests.length, 2);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
  assert.equal(requests.length, 3);
  view.unmount(); second.unmount();
});

test('an upload expiring while hidden is concealed on render and revalidated when the document returns', async t => {
  const { api, responses, requests } = await setup(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await api.loadAuthorPortrait(identity);
  const view = renderHook(() => api.useAuthorPortrait(identity));
  const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
  t.after(() => {
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
    else Reflect.deleteProperty(document, 'visibilityState');
  });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  await act(async () => { t.mock.timers.tick(60_001); });
  view.rerender();
  assert.equal(view.result.current.portrait, null);
  assert.equal(requests.length, 1);
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
  assert.equal(view.result.current.status, 'missing');
  assert.equal(requests.length, 2);
});


test('reader hooks keep initials until decode settles and reuse the image after remount', async t => {
  const { api, images, imageOptions } = await setup(t);
  let finishDecode!: () => void;
  imageOptions.decode = () => new Promise(resolve => { finishDecode = resolve; });
  const first = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  const second = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  await waitFor(() => assert.ok(finishDecode));
  assert.equal(first.result.current.portrait, null);
  const pendingPortrait = second.result.current.portrait;
  assert.equal(pendingPortrait, null);
  assert.equal(images.length, 1, 'both readers share the selected image decode');
  first.unmount();
  await act(async () => { finishDecode(); await api.loadAuthorPortrait(identity, { pixels: 96 }); });
  assert.equal(second.result.current.portrait?.imageUrl, portrait.imageUrl);
  second.unmount();
  const returned = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  assert.equal(returned.result.current.portrait?.imageUrl, portrait.imageUrl);
  assert.equal(images.length, 1);
});

test('a reader keeps a decoded portrait in place while its answer is renewed', async t => {
  const { api, responses, requests } = await setup(t);
  const licensed = { ...portrait, source: 'institutional', sourceUrl: 'https://example.org/people/ada', credit: 'Example University',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', usageBasis: 'explicit-license', identityEvidence: 'declared-profile' };
  responses.external = () => Promise.resolve(Response.json({ status: 'found', portrait: licensed }));
  const first = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  await waitFor(() => assert.equal(first.result.current.portrait?.imageUrl, licensed.imageUrl));
  first.unmount();
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  let answer!: (response: Response) => void;
  responses.external = () => new Promise(resolve => { answer = resolve; });
  const returned = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  await waitFor(() => assert.equal(requests.length, 2));
  assert.equal(returned.result.current.status, 'loading');
  assert.equal(returned.result.current.portrait?.imageUrl, licensed.imageUrl);
  await act(async () => { answer(Response.json({ status: 'found', portrait: licensed })); });
  await waitFor(() => assert.equal(returned.result.current.status, 'ready'));
  assert.equal(returned.result.current.portrait?.imageUrl, licensed.imageUrl);
});

test('reader hooks discard a pending decode when their author identity changes', async t => {
  const { api, responses, images, imageOptions } = await setup(t);
  imageOptions.hold = true;
  const view = renderHook(({ value }) => api.useAuthorPortrait(value, true, 96), { initialProps: { value: identity } });
  await waitFor(() => assert.equal(images.length, 1));
  const next = { id: 'A43', orcid: '0000-0001-6128-3356' };
  responses.external = async () => Response.json({ status: 'not-found', portrait: null });
  view.rerender({ value: next });
  await act(async () => { await api.loadAuthorPortrait(next); });
  assert.equal(view.result.current.status, 'missing');
  await act(async () => { images[0].onload?.(); await api.loadAuthorPortrait(identity, { pixels: 96 }); });
  assert.equal(view.result.current.portrait, null);
  assert.equal(view.result.current.status, 'missing');
});

test('an explicitly replaced upload is decoded before appearing in a mounted reader', async t => {
  const { api, responses, images, imageOptions } = await setup(t);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  const view = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  assert.equal(view.result.current.portrait?.imageUrl, portrait.imageUrl);
  imageOptions.hold = true;
  const replacement = { ...portrait, imageUrl: 'https://api.papertok.app/author-portrait/photo?v=2' };
  responses.external = async () => Response.json({ status: 'found', portrait: replacement });
  await act(async () => { api.invalidateAuthorPortrait(identity); await api.loadAuthorPortrait(identity); });
  await waitFor(() => assert.equal(images.length, 2));
  const pendingPortrait = view.result.current.portrait;
  assert.equal(pendingPortrait, null);
  await act(async () => { images[1].onload?.(); await api.loadAuthorPortrait(identity, { pixels: 96 }); });
  assert.equal(view.result.current.portrait?.imageUrl, replacement.imageUrl);
});

test('a mounted reader retries a failed image after thirty seconds', async t => {
  const { api, requests, images } = await setup(t);
  await api.loadAuthorPortrait(identity, { pixels: 96 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const view = renderHook(() => api.useAuthorPortrait(identity, true, 96));
  await act(async () => { api.recordPortraitImage(portrait.imageUrl, 'failed'); });
  const failedPortrait = view.result.current.portrait;
  assert.equal(failedPortrait, null);
  await act(async () => { t.mock.timers.tick(29_999); });
  assert.equal(requests.length, 1);
  await act(async () => { t.mock.timers.tick(2); await api.loadAuthorPortrait(identity, { pixels: 96 }); });
  assert.equal(requests.length, 2);
  assert.equal(images.length, 2);
  assert.equal(view.result.current.portrait?.imageUrl, portrait.imageUrl);
});
