import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFollowEntity, type FollowInput } from '../../utils/following.ts';
import { createElement, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { compile } from 'tailwindcss';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadReaderInstitution } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

test('desktop uses the institution mark for a ROR affiliation without a verified image', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(null, { status: 404 });
  });
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); await close(); localStorage.clear(); });
  const view = render(createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: null } },
      createElement(FollowingContext.Provider, { value: { loading: false, isFollowing: () => false, isFollowPending: () => false } },
        createElement(ReaderInstitution, { institution: { id: '01abcde34', displayName: 'Example Institute' }, loadLogo: true })))));
  const chip = view.getByRole('link', { name: /Example Institute/ });
  assert.equal(chip.textContent, 'Example Institute');
  assert.ok(chip.querySelector('svg'));
  assert.equal(chip.querySelector('img'), null);
  assert.ok(requests.every(url => url.includes('api.ror.org')));
});

test('a revealed institution keeps initials until its final logo is decoded and shares it with its preview', async t => {
  const observers = new Map<Element, () => void>();
  const originalObserver = globalThis.IntersectionObserver;
  t.after(() => { globalThis.IntersectionObserver = originalObserver; });
  globalThis.IntersectionObserver = class extends IntersectionObserver {
    callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback) { super(callback); this.callback = callback; }
    override observe(target: Element) {
      observers.set(target, () => this.callback([{ target, isIntersecting: true, intersectionRatio: 1, time: 0,
        boundingClientRect: target.getBoundingClientRect(), intersectionRect: target.getBoundingClientRect(), rootBounds: null }], this));
    }
  };
  let requests = 0;
  const thumbnail = 'https://upload.wikimedia.org/wikipedia/commons/Institute.png';
  const NativeImage = globalThis.Image;
  const images: FallbackImage[] = [];
  class FallbackImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 256;
    naturalHeight = 256;
    source = '';
    set src(value: string) { this.source = value; if (value) images.push(this); }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: FallbackImage });
  t.after(() => { Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); });
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({ id: 'https://openalex.org/I990000101', display_name: 'Example Institute', works_count: 7,
      homepage_url: 'https://example.org', image_thumbnail_url: thumbnail, display_name_acronyms: ['EI'] });
  });
  localStorage.clear();
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); await close(); localStorage.clear(); });
  const view = render(createElement(AuthContext.Provider, { value: { user: null } },
    createElement(FollowingContext.Provider, { value: { loading: false, isFollowing: () => false, isFollowPending: () => false } },
      createElement(ReaderInstitution, { institution: { id: 'I990000101', displayName: 'Example Institute' }, loadLogo: false }))));
  const chip = view.getByRole('link', { name: /Example Institute/ });
  assert.equal(requests, 0, 'mounting beyond the prewarm limit does not fetch offscreen metadata');
  assert.equal(chip.getAttribute('href'), '/explorer/institution/I990000101?name=Example%20Institute');
  await act(async () => { observers.get(chip)!(); });
  await waitFor(() => assert.equal(images.length, 1));
  assert.match(images[0].source, /institution-logo/);
  assert.equal(chip.querySelector('img'), null);
  assert.equal(requests, 1);
  await act(async () => { images[0].onerror?.(); });
  assert.equal(chip.querySelector('span')?.textContent, 'EI');
  await waitFor(() => assert.equal(images.length, 2));
  assert.equal(images[1].source, thumbnail);
  assert.equal(chip.querySelector('img'), null, 'the fallback does not appear before decoding');
  await act(async () => { images[1].onload?.(); });
  await waitFor(() => assert.equal(chip.querySelector('img')?.src, thumbnail));
  assert.equal(chip.querySelector('img')?.style.display, '');
  assert.equal(chip.querySelector('span.ft-institution-logo'), null, 'the decoded fallback replaces initials');
  await act(async () => { chip.focus(); });
  await view.findByText('7 works');
  const previewLogo = document.querySelector<HTMLImageElement>('.ft-author-card .ft-institution-photo');
  assert.equal(previewLogo?.src, chip.querySelector('img')?.src, 'the chip and preview show the same final image');
  view.unmount();
  const restored = render(createElement(ReaderInstitution, { institution: { id: 'I990000101', displayName: 'Example Institute' }, loadLogo: false }));
  const restoredChip = restored.getByRole('link', { name: /Example Institute/ });
  assert.equal(restoredChip.querySelector('img')?.src, thumbnail, 'a remounted institution uses its cached logo on the first render');
  assert.equal(restoredChip.querySelector('img')?.style.display, '');
  assert.equal(restoredChip.querySelector('span.ft-institution-logo'), null);
  assert.equal(requests, 1, 'restoring a cached institution does not request its metadata again');
  restored.unmount();
  const uncached = render(createElement(ReaderInstitution, { institution: { id: 'I990000104', displayName: 'Offscreen Institute' }, loadLogo: false }));
  assert.equal(uncached.getByRole('link', { name: /Offscreen Institute/ }).querySelector('img'), null);
  assert.equal(requests, 1, 'an uncached institution still waits for visibility beyond the prewarm limit');
});

test('keyboard focus opens an institution preview and follows only its canonical identity', async t => {
  let answer!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { answer = resolve; }));
  localStorage.clear();
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); localStorage.clear(); });
  const toggled: FollowInput[] = [];
  const following = (loading: boolean, followed = false) => ({ loading, isFollowing: () => followed,
    isFollowPending: () => false, toggleFollow: async (entity: FollowInput) => { toggled.push(entity); return true; } });
  const tree = (loading: boolean, followed = false) => createElement(AuthContext.Provider, { value: { user: { uid: 'preview-reader' } } },
    createElement(FollowingContext.Provider, { value: following(loading, followed) },
      createElement(ReaderInstitution, { institution: { id: 'I990000102', displayName: 'Example University' }, loadLogo: false })));
  const view = render(tree(true));
  const chip = view.getByRole('link', { name: /Example University/ });
  await act(async () => { chip.focus(); });
  assert.ok(await view.findByText('Loading institution'));
  const button = view.getByRole('button', { name: 'Follow Example University' });
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  button.focus();
  assert.equal(document.activeElement, button, 'pending follow state retains keyboard focus');
  fireEvent.click(button);
  assert.equal(toggled.length, 0);
  await act(async () => { answer(Response.json({ id: 'https://openalex.org/I990000102', display_name: 'Example University',
    works_count: 42, geo: { city: 'Oxford', country: 'United Kingdom' } })); });
  assert.ok(await view.findByText('42 works'));
  assert.ok(view.getByText('Oxford, United Kingdom'));
  view.rerender(tree(false));
  fireEvent.click(view.getByRole('button', { name: 'Follow Example University' }));
  await waitFor(() => assert.equal(toggled.length, 1));
  assert.equal(toggled[0].type, 'institution');
  assert.equal(toggled[0].id, 'I990000102');
  assert.equal(toggled[0].displayName, 'Example University');
  await waitFor(() => assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Following Example University']));
  assert.equal(view.queryByRole('status'), null, 'the preview does not announce a second success');
  view.rerender(tree(false, true));
  assert.equal(view.getByRole('button', { name: 'Following Example University' }).getAttribute('aria-pressed'), 'true');
});

test('the institution preview sends an unfollow error to Notifications without replacing the profile', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'https://openalex.org/I990000105', display_name: 'Example College', works_count: 77,
  }));
  t.mock.method(console, 'error', () => {});
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); localStorage.clear(); });
  const following = { isFollowing: () => true, isFollowPending: () => false, toggleFollow: async () => { throw new Error('offline'); } };
  const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'reader' } } },
    createElement(FollowingContext.Provider, { value: following },
      createElement(ReaderInstitution, { institution: { id: 'I990000105', displayName: 'Example College' }, loadLogo: false }))));
  await act(async () => { view.getByRole('link', { name: /Example College/ }).focus(); });
  await view.findByText('77 works');
  fireEvent.click(view.getByRole('button', { name: 'Following Example College' }));
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not unfollow Example College. Try again.')));
  assert.ok(view.getByText('77 works'));
  assert.equal(view.queryByRole('alert'), null);
});

test('an unavailable institution profile keeps its page link and can be retried', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? new Response('', { status: 404 }) : Response.json({
    id: 'https://openalex.org/I990000103', display_name: 'Retry Institute', works_count: 13,
  }));
  localStorage.clear();
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); await close(); localStorage.clear(); });
  const view = render(createElement(AuthContext.Provider, { value: { user: null } },
    createElement(FollowingContext.Provider, { value: { loading: false, isFollowing: () => false, isFollowPending: () => false } },
      createElement(ReaderInstitution, { institution: { id: 'I990000103', displayName: 'Retry Institute' }, loadLogo: false }))));
  await act(async () => { view.getByRole('link', { name: /Retry Institute/ }).focus(); });
  assert.ok(await view.findByText('Could not load this profile.'));
  assert.equal(view.getAllByRole('link', { name: /Retry Institute/ }).length, 2);
  fireEvent.click(view.getByRole('button', { name: 'Try again' }));
  assert.ok(await view.findByText('13 works'));
  assert.equal(view.queryByText('Could not load this profile.'), null);
  assert.equal(requests, 2);
  assert.equal(view.queryByRole('button', { name: /Follow Retry Institute/ }), null, 'signed-out visitors receive no follow action');
});

test('a pending ROR institution follow keeps its identity when OpenAlex metadata arrives', async t => {
  let answer!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL) => new URL(String(input)).hostname === 'api.ror.org'
    ? Promise.resolve(new Response('', { status: 404 }))
    : new Promise<Response>(resolve => { answer = resolve; }));
  localStorage.clear();
  const { ReaderInstitution, AuthContext, FollowingContext, close } = await loadReaderInstitution();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); localStorage.clear(); });
  const toggled: FollowInput[] = [];
  let finishFollow!: (following: boolean) => void;
  function Preview() {
    const [pending, setPending] = useState<string | null>(null);
    const following = { loading: false, isFollowing: () => false,
      isFollowPending: (entity: FollowInput) => createFollowEntity(entity)?.canonicalId === pending,
      toggleFollow: (entity: FollowInput) => {
        toggled.push(entity);
        setPending(createFollowEntity(entity)!.canonicalId);
        return new Promise<boolean>(resolve => { finishFollow = resolve; }).finally(() => setPending(null));
      } };
    return createElement(AuthContext.Provider, { value: { user: { uid: 'preview-reader' } } },
      createElement(FollowingContext.Provider, { value: following },
        createElement(ReaderInstitution, { institution: { id: '04mhzgx49', displayName: 'Tel Aviv University' }, loadLogo: false })));
  }
  const view = render(createElement(Preview));
  await act(async () => { view.getByRole('link', { name: /Tel Aviv University/ }).focus(); });
  const button = await view.findByRole('button', { name: 'Follow Tel Aviv University' });
  fireEvent.click(button);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  // The card stretches the profile link under Follow. Include the button's
  // disabled utilities so this checks what receives a second pointer press.
  const app = await startAppModules();
  t.after(() => app.close());
  const byline = await app.load<{ default: string }>('/src/components/pdf/paper-byline.css?inline');
  const utilities = await compile('@tailwind utilities;');
  const style = document.createElement('style');
  style.textContent = utilities.build([...button.classList]) + byline.default;
  document.head.append(style);
  t.after(() => style.remove());
  assert.equal(getComputedStyle(button).pointerEvents, 'auto', 'the pending button shields the profile link from hover and clicks');
  assert.equal(toggled[0].id, '04mhzgx49');
  await act(async () => { answer(Response.json({ results: [{ id: 'https://openalex.org/I16391192',
    display_name: 'Tel Aviv University', ror: 'https://ror.org/04mhzgx49', works_count: 21 }] })); });
  assert.ok(await view.findByText('21 works'));
  assert.equal(button.getAttribute('aria-disabled'), 'true', 'metadata cannot replace the identity of the pending write');
  fireEvent.click(button);
  assert.equal(toggled.length, 1, 'a pending write cannot be submitted again under an OpenAlex identity');
  await act(async () => { finishFollow(true); });
  assert.notEqual(button.getAttribute('aria-disabled'), 'true');
});
