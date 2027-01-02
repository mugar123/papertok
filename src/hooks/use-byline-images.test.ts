import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { loadBylineImages } from '../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../tests/dom/desktop.ts';
import type { Paper } from '../models/paper.ts';

// Synthetic records: an author with a licensed portrait and an institution with a linked logo.
const logo = 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Institute.png/480px-Institute.png';
const portrait = {
  imageUrl: 'https://images.example.org/ada.jpg', source: 'institutional', sourceUrl: 'https://example.org/people/ada',
  credit: 'Example University', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', usageBasis: 'explicit-license',
  identityEvidence: 'declared-profile', checkedAt: '2026-12-01T10:00:00Z', width: 400, height: 400,
};
const paper: Paper = {
  id: 'byline-images', title: 'A paper', abstract: '', sources: { primary: 'arxiv', enrichedBy: [] }, categories: ['cs.AI'], primaryCategory: 'cs.AI',
  authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010' }],
  institutions: [{ id: 'https://openalex.org/I99010', displayName: 'Work Institute' }],
};
const upload = { ...portrait, imageUrl: 'https://api.papertok.app/author-portrait/photo?v=1', source: 'author', sourceUrl: 'https://orcid.org/0000-0002-1825-0097',
  credit: 'Photo provided by the author', licenseUrl: undefined, usageBasis: 'author-permission', identityEvidence: 'authenticated-orcid' };
type Text = object | null | undefined;

async function setup(t: TestContext, homepage?: string) {
  localStorage.clear();
  const held = { images: true, portrait: false, size: 480, upload: false, unverified: false };
  const images: ImageProbe[] = [];
  const answers: Array<() => void> = [];
  const NativeImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  class ImageProbe {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = held.size;
    naturalHeight = held.size;
    source = '';
    set src(value: string) {
      this.source = value;
      if (!value) return;
      images.push(this);
      if (!held.images) queueMicrotask(() => this.onload?.());
    }
    decode() { return Promise.resolve(); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: ImageProbe });
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('99404')) return Promise.resolve(Response.json({ error: 'Not found' }, { status: 404 }));
    if (url.pathname.startsWith('/openalex/authors/')) return Promise.resolve(Response.json({ id: 'https://openalex.org/A99010', display_name: 'Ada Example', ids: {} }));
    if (url.pathname.startsWith('/openalex/institutions/')) return Promise.resolve(Response.json({
      id: 'https://openalex.org/I99010', display_name: 'Work Institute', works_count: 1, image_thumbnail_url: logo, homepage_url: homepage,
    }));
    if (url.pathname === '/author-portrait' && held.unverified) return Promise.resolve(Response.json({ status: 'not-found', reason: 'identity-unverified', portrait: null }));
    if (url.pathname === '/author-portrait') {
      if (held.portrait) return new Promise<Response>(resolve => { answers.push(() => resolve(Response.json({ status: 'found', portrait: held.upload ? upload : portrait }))); });
      return Promise.resolve(Response.json({ status: 'found', portrait: held.upload ? upload : portrait }));
    }
    return Promise.resolve(Response.json({ query: { search: [] } }));
  });
  const api = await loadBylineImages();
  t.after(async () => {
    cleanup();
    localStorage.clear();
    if (NativeImage) Object.defineProperty(globalThis, 'Image', NativeImage);
    else Reflect.deleteProperty(globalThis, 'Image');
    await api.close();
  });
  const open = (value: Paper, text: Text, identified = true) => renderHook((props: { text: Text; identified: boolean }) => api.useBylineImages(value, props.text, props.identified), { initialProps: { text, identified } });
  return { ...api, open, held, images, answers };
}

test('a text waits for the author photo and the institution logo of its byline, which then shows both from its first render', async t => {
  const { PaperByline, open, images } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, undefined);
  assert.equal(view.result.current, false, 'no text yet');
  await act(async () => view.rerender({ text: {}, identified: true }));
  assert.deepEqual(images.map(image => image.source).sort(), [portrait.imageUrl, logo].sort());
  assert.equal(view.result.current, false, 'both images are still downloading');
  assert.equal(open(paper, null, false).result.current, true, 'a paper without text holds nothing back');
  const retried = open(paper, null);
  retried.rerender({ text: undefined, identified: true });
  retried.rerender({ text: {}, identified: true });
  assert.equal(retried.result.current, false, 'a text that arrives at the second attempt waits like any other');
  await act(async () => { images[0].onload?.(); });
  assert.equal(view.result.current, false, 'one image is not all of them');
  await act(async () => { images[1].onload?.(); });
  assert.equal(view.result.current, true);
  assert.equal(retried.result.current, true);
  const byline = render(createElement(PaperByline, { paper }));
  assert.equal(byline.getByRole('link', { name: /Ada Example/ }).querySelector('img')?.getAttribute('src'), portrait.imageUrl);
  assert.equal(byline.getByRole('link', { name: /Work Institute/ }).querySelector('img')?.getAttribute('src'), logo);
});

test('an opening whose images are already prepared is ready on the render that brings its text', async t => {
  const { open, held } = await setup(t);
  held.images = false;
  const first = open(paper, {});
  await waitFor(() => assert.equal(first.result.current, true));
  first.unmount();
  assert.equal(open(paper, {}).result.current, true, 'a reopened paper does not wait again');
  const later = open(paper, undefined);
  later.rerender({ text: {}, identified: true });
  assert.equal(later.result.current, true, 'nor does one whose text arrives after its images');
  const unidentified = open(paper, {}, false);
  assert.equal(unidentified.result.current, false, 'an author who can still gain an identity can still gain a portrait');
  unidentified.rerender({ text: {}, identified: true });
  assert.equal(unidentified.result.current, true);
});

test('the Mac reader waits for the third visible author while portraits four to six are still pending', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { open, held, answers, images, warmAuthorPortraits } = await setup(t);
  const more = [4, 5, 6].map(n => ({ name: `Author ${n}`, id: `https://openalex.org/A9901${n}` }));
  const record = { ...paper, authors: ['First Author', '', 'Second Author', ...paper.authors, ...more], institutions: [] };
  held.portrait = true;
  const pending = warmAuthorPortraits({ authors: more });
  try {
    await waitFor(() => assert.equal(answers.length, 3));
    held.portrait = false;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = open(record, {});
    await act(async () => {});
    assert.deepEqual(images.map(image => image.source), [portrait.imageUrl]);
    assert.equal(first.result.current, false, 'the unnamed entry does not count towards the three visible authors');
    await act(async () => { images[0].onload?.(); });
    assert.equal(first.result.current, true);
    first.unmount();
    assert.equal(open(record, {}).result.current, true, 'the visible portraits are cached on reopening');
  } finally {
    held.images = false;
    // The remaining portraits share the same image even if an assertion failed before its load.
    images.forEach(image => image.onload?.());
    answers.splice(0).forEach(answer => answer());
    await pending;
  }
});

test('a paper opened again after its images are due for another look shows them at once', async t => {
  const { PaperByline, open, held } = await setup(t);
  held.images = false;
  held.size = 48;
  const first = open(paper, {});
  await waitFor(() => assert.equal(first.result.current, true));
  first.unmount();
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(open(paper, {}).result.current, true, 'the portrait answer and the small logo are both past their five minutes');
  const byline = render(createElement(PaperByline, { paper }));
  assert.equal(byline.getByRole('link', { name: /Ada Example/ }).querySelector('img')?.getAttribute('src'), portrait.imageUrl);
  assert.equal(byline.getByRole('link', { name: /Work Institute/ }).querySelector('img')?.getAttribute('src'), logo);
});

test('an upload past its minute is waited for again, whether its text is there at once or arrives later', async t => {
  const { open, held, answers, warmAuthorPortraits } = await setup(t);
  held.images = false;
  held.upload = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = open(paper, {});
  await act(async () => {});
  assert.equal(first.result.current, true);
  first.unmount();
  const later = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => later);
  held.portrait = true;
  const atOnce = open(paper, {});
  assert.equal(atOnce.result.current, false, 'the upload is withdrawn until the permission is read again');
  await act(async () => {});
  assert.equal(answers.length, 1);
  atOnce.unmount();
  void warmAuthorPortraits(paper);
  const fetched = open(paper, undefined);
  fetched.rerender({ text: {}, identified: true });
  assert.equal(fetched.result.current, false, 'the reading started by the opening is still pending when the text arrives');
  await act(async () => { answers.splice(0).forEach(answer => answer()); });
  assert.equal(fetched.result.current, true);
});

test('a portrait whose image does not load, or that is not found, is decided at once', async t => {
  const { open, images, held } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, {});
  await act(async () => {});
  assert.equal(images.length, 2);
  // The Worker can answer with an upload replaced less than a minute ago, whose image is gone.
  await act(async () => {
    images.find(image => image.source === portrait.imageUrl)?.onerror?.();
    images.find(image => image.source === logo)?.onload?.();
  });
  assert.equal(view.result.current, true);
  held.images = false;
  held.unverified = true;
  const unverified = { ...paper, id: 'unverified', authors: [{ name: 'Grace Example', id: 'https://openalex.org/A99011' }] };
  const other = open(unverified, {});
  await act(async () => {});
  assert.equal(other.result.current, true);
});

test('records that cannot be read are waited for once', async t => {
  const { open, held } = await setup(t);
  held.images = false;
  const unlisted = { ...paper, id: 'unlisted', authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99404' }],
    institutions: [{ id: 'https://openalex.org/I99404', displayName: 'Work Institute' }] };
  const first = open(unlisted, {});
  assert.equal(first.result.current, false);
  await waitFor(() => assert.equal(first.result.current, true));
  first.unmount();
  assert.equal(open(unlisted, {}).result.current, true);
});

test('a late portrait and logo join the Mac byline independently without replacing its links', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { open, images, PaperByline } = await setup(t, 'https://institute.example.org');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, {});
  await act(async () => {});
  assert.equal(images.length, 2);
  await act(async () => { t.mock.timers.tick(400); });
  assert.equal(view.result.current, true, 'the reader can show the first paragraph while both images are pending');
  const byline = render(createElement(MemoryRouter, null, createElement(PaperByline, { paper })));
  const author = byline.getByRole('link', { name: /Ada Example/ });
  const institution = byline.getByRole('link', { name: /Work Institute/ });
  assert.equal(author.querySelector('img'), null);
  assert.equal(institution.querySelector('img'), null);
  await act(async () => { images.find(image => image.source === portrait.imageUrl)?.onload?.(); });
  assert.equal(author.querySelector('img')?.src, portrait.imageUrl);
  assert.equal(institution.querySelector('img'), null);
  const icon = images.find(image => image.source.includes('/institution-logo?'));
  assert.ok(icon);
  await act(async () => { icon.onload?.(); });
  assert.equal(institution.querySelector('img')?.src, icon.source);
  assert.equal(images.length, 2, 'the visible byline joined the outstanding downloads');
  assert.equal(open(paper, {}).result.current, true, 'reopening uses the completed downloads immediately');
});

test('time spent fetching the paper counts toward the wait for Mac portraits', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { open, held } = await setup(t);
  held.portrait = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, undefined, false);
  await act(async () => { t.mock.timers.tick(1000); });
  view.rerender({ text: {}, identified: false });
  assert.equal(view.result.current, false, 'the author identity is still undecided');
  view.rerender({ text: {}, identified: true });
  assert.equal(view.result.current, true, 'the paper is ready on the same render, even with no portrait yet');
});

test('a later retry of the paper text on Mac does not restart the wait for its portrait', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { open, held } = await setup(t);
  held.portrait = true;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, undefined);
  view.rerender({ text: null, identified: true });
  assert.equal(view.result.current, true, 'the fallback is available immediately');
  await act(async () => { t.mock.timers.tick(1000); });
  view.rerender({ text: undefined, identified: true });
  view.rerender({ text: {}, identified: true });
  assert.equal(view.result.current, true, 'the retry uses the original opening time');
});

test('a text stops waiting for an image that does not arrive, and a paper without text or without images does not wait', async t => {
  const { open, held } = await setup(t);
  held.images = false;
  held.portrait = true;
  assert.equal(open({ ...paper, id: 'names-only', authors: ['Ada Example'], institutions: [] }, {}).result.current, true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open(paper, {});
  await act(async () => {});
  assert.equal(view.result.current, false, 'the portrait lookup has not answered');
  await act(async () => { t.mock.timers.tick(9000); });
  assert.equal(view.result.current, true);
  view.rerender({ text: undefined, identified: true });
  view.rerender({ text: {}, identified: true });
  assert.equal(view.result.current, true, 'a text asked for again does not hide a paper already shown');
});
