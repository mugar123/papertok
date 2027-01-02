import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { loadAuthorPortraitEditor } from '../../../tests/dom/component-modules.ts';

const orcid = '0000-0001-6128-3356';

test('only the connected production ORCID exposes the photo editor', async t => {
  const { AuthorPortraitEditor, AuthContext, close } = await loadAuthorPortraitEditor();
  t.after(async () => { cleanup(); await close(); });
  const component = createElement(AuthorPortraitEditor, { identity: { orcid }, name: 'Researcher' });
  const view = render(createElement(AuthContext.Provider, { value: { user: null, orcid: null } }, component));
  assert.equal(view.queryByRole('button', { name: 'Edit your photo' }), null);
  view.rerender(createElement(AuthContext.Provider, { value: { user: { uid: 'qa' }, orcid: { id: orcid, host: 'sandbox.orcid.org' } } }, component));
  assert.equal(view.queryByRole('button', { name: 'Edit your photo' }), null);
  view.rerender(createElement(AuthContext.Provider, { value: { user: { uid: 'qa' }, orcid: { id: '0000-0002-1825-0097', host: 'orcid.org' } } }, component));
  assert.equal(view.queryByRole('button', { name: 'Edit your photo' }), null);
  view.rerender(createElement(AuthContext.Provider, { value: { user: { uid: 'qa' }, orcid: { id: orcid, host: 'orcid.org' } } }, component));
  assert.ok(view.getByRole('button', { name: 'Edit your photo' }));
});

test('photo editor requires a valid image, explains publication and restores focus', async t => {
  const { AuthorPortraitEditor, AuthContext, close } = await loadAuthorPortraitEditor();
  t.after(async () => { cleanup(); await close(); });
  const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'qa' }, orcid: { id: orcid, host: 'orcid.org' } } },
    createElement(AuthorPortraitEditor, { identity: { orcid }, name: 'Researcher' })));
  const trigger = view.getByRole('button', { name: 'Edit your photo' });
  trigger.focus(); fireEvent.click(trigger);
  assert.ok(await view.findByRole('dialog', { name: 'Profile photo' }));
  assert.ok(view.getByText(/It will appear publicly/));
  assert.equal(view.getByRole('button', { name: 'Publish photo' }).hasAttribute('disabled'), true);
  const field = view.getByLabelText('Choose photo');
  fireEvent.change(field, { target: { files: [new File(['bad'], 'paper.txt', { type: 'text/plain' })] } });
  assert.match(view.getByRole('alert').textContent ?? '', /PNG, JPEG or WebP/);
  assert.equal(view.getByRole('button', { name: 'Publish photo' }).hasAttribute('disabled'), true);
  fireEvent.click(view.getByRole('button', { name: 'Close' }));
  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
  await waitFor(() => assert.equal(document.activeElement, trigger));
});

test('publishing sends the cropped image only after permission and uses the signed-in token', async t => {
  const { AuthorPortraitEditor, AuthContext, firebase, close } = await loadAuthorPortraitEditor();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  const session = await firebase();
  session.auth.currentUser = { uid: 'qa-photo-owner', getIdToken: async () => 'local-test-token' };
  const originalBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async () => ({ width: 800, height: 400, close() {} });
  t.after(() => { if (originalBitmap) globalThis.createImageBitmap = originalBitmap; else Reflect.deleteProperty(globalThis, 'createImageBitmap'); });
  const draws: unknown[][] = [];
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage: (...args: unknown[]) => draws.push(args) }));
  t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', (callback: BlobCallback) => callback(new Blob(['encoded-raster'], { type: 'image/jpeg' })));
  const portrait = {
    imageUrl: 'https://api.papertok.app/author-portrait/photo?orcid=0000-0001-6128-3356&v=test',
    source: 'author', sourceUrl: `https://orcid.org/${orcid}`, credit: 'Researcher', licenseUrl: null,
    usageBasis: 'author-permission', checkedAt: '2026-12-01T12:00:00Z', width: 400, height: 400, identityEvidence: 'authenticated-orcid',
  };
  let submissions = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/author-portrait/photo') {
      submissions++;
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer local-test-token');
      assert.equal(url.searchParams.get('orcid'), orcid);
      assert.equal(url.searchParams.get('permission'), 'author-permission');
      assert.ok(init?.body instanceof Blob);
      assert.equal(init.body.type, 'image/jpeg');
      return Response.json({ portrait, status: 'found' });
    }
    if (url.pathname === '/author-portrait') return Response.json({ portrait, status: 'found' });
    if (url.hostname === 'www.wikidata.org') return Response.json({ query: { search: [] } });
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'qa-photo-owner' }, orcid: { id: orcid, host: 'orcid.org' } } },
    createElement(AuthorPortraitEditor, { identity: { orcid }, name: 'Researcher' })));
  fireEvent.click(view.getByRole('button', { name: 'Edit your photo' }));
  await view.findByRole('dialog');
  fireEvent.change(view.getByLabelText('Choose photo'), { target: { files: [new File(['image'], 'photo.jpg', { type: 'image/jpeg' })] } });
  await view.findByRole('img', { name: 'Preview of your cropped profile photo' });
  assert.deepEqual(draws.at(-1)?.slice(1), [200, 0, 400, 400, 0, 0, 400, 400]);
  assert.equal(submissions, 0);
  assert.equal(view.getByRole('button', { name: 'Publish photo' }).hasAttribute('disabled'), true);
  fireEvent.click(view.getByRole('checkbox', { name: /photo of me/ }));
  fireEvent.click(view.getByRole('button', { name: 'Publish photo' }));
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Your photo is now public.')));
  assert.ok(!view.queryByText('Your photo is now public.'));
  assert.equal(submissions, 1);
});

test('an owner can remove an upload even when the public portrait is unavailable', async t => {
  const { AuthorPortraitEditor, AuthContext, firebase, close } = await loadAuthorPortraitEditor();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  (await firebase()).auth.currentUser = { uid: 'qa-photo-owner', getIdToken: async () => 'local-test-token' };
  let removed = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/author-portrait/photo') {
      assert.equal(init?.method, 'DELETE');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer local-test-token');
      assert.equal(url.searchParams.get('orcid'), orcid);
      removed = true;
      return Response.json({ portrait: null, status: 'removed' });
    }
    if (url.pathname === '/author-portrait') return Response.json({ portrait: null, status: 'not-found' });
    return Response.json({ query: { search: [] } });
  });
  const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'qa-photo-owner' }, orcid: { id: orcid, host: 'orcid.org' } } },
    createElement(AuthorPortraitEditor, { identity: { orcid }, name: 'Researcher' })));
  fireEvent.click(view.getByRole('button', { name: 'Edit your photo' }));
  fireEvent.click(await view.findByRole('button', { name: 'Remove uploaded photo' }));
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Your uploaded photo was removed.')));
  assert.ok(!view.queryByText('Your uploaded photo was removed.'));
  assert.equal(removed, true);
});

for (const { response, message } of [
  { response: Response.json({}, { status: 503 }), message: 'Photo uploads are not available yet. Try again later.' },
  { response: new Response('Forbidden', { status: 403 }), message: 'Connect the ORCID for this author before changing their photo.' },
]) {
  test(`a refused photo removal (${response.status}) reports the service error in Sonner and keeps the retry available`, async t => {
    const { AuthorPortraitEditor, AuthContext, firebase, close } = await loadAuthorPortraitEditor();
    t.after(async () => { cleanup(); toast.dismiss(); await close(); });
    (await firebase()).auth.currentUser = { uid: 'qa-photo-owner', getIdToken: async () => 'local-token' };
    t.mock.method(globalThis, 'fetch', async () => response);
    const view = render(createElement(AuthContext.Provider, { value: { user: { uid: 'qa-photo-owner' }, orcid: { id: orcid, host: 'orcid.org' } } },
      createElement(AuthorPortraitEditor, { identity: { orcid }, name: 'Researcher' })));
    fireEvent.click(view.getByRole('button', { name: 'Edit your photo' }));
    const remove = await view.findByRole('button', { name: 'Remove uploaded photo' });
    fireEvent.click(remove);
    await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === message)));
    assert.ok(!view.queryByRole('alert'));
    assert.equal(remove.hasAttribute('disabled'), false);
  });
}
