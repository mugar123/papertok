import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ComponentType } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

test('a web portrait keeps its original image and the account fallback appears only without a photo', async t => {
  const app = await startAppModules();
  t.after(async () => { cleanup(); await app.close(); });
  const { default: Photo } = await app.load<typeof import('./profile-photo.tsx')>('/src/components/profile/profile-photo');
  const user = { uid: 'profile', email: 'alex@example.org', displayName: null, photoURL: null, providerData: [] };
  type AccountAvatar = ComponentType<{ user: typeof user; photo: string | null; size?: number }>;
  const { default: Avatar } = await app.load<{ default: AccountAvatar }>('/src/components/layout/account-avatar');
  const view = render(createElement(Photo, { src: '/portrait.png' }));
  assert.equal(view.container.querySelector('img')?.hasAttribute('data-profile-photo'), false);
  view.rerender(createElement(Avatar, { user, photo: '/portrait.png' }));
  assert.equal(view.container.firstElementChild?.tagName, 'IMG');
  assert.equal(view.container.textContent, '');
  view.rerender(createElement(Avatar, { user, photo: 'https://lh3.googleusercontent.com/a/avatar=s96-c', size: 56 }));
  const large = view.container.querySelector('img')!;
  assert.equal(large.getAttribute('src'), 'https://lh3.googleusercontent.com/a/avatar=s192-c');
  assert.equal(large.getAttribute('width'), '56');
  assert.equal(large.getAttribute('height'), '56');
  view.rerender(createElement(Avatar, { user, photo: 'https://lh3.googleusercontent.com/a/avatar=s96-c', size: 26 }));
  assert.equal(view.container.querySelector('img')?.getAttribute('src'), 'https://lh3.googleusercontent.com/a/avatar=s96-c');
  view.rerender(createElement(Avatar, { user, photo: null }));
  assert.equal(view.container.textContent, 'A');
});

test('a late portrait fades once, a cached return stays visible and a stale decode cannot reveal a replacement', async t => {
  mockDesktop(() => null);
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const app = await startAppModules();
  t.after(async () => { cleanup(); await app.close(); });
  const { default: Photo } = await app.load<typeof import('./profile-photo.tsx')>('/src/components/profile/profile-photo');
  const photo = (src?: string) => createElement(Photo, { src });
  let reduced = false;
  const media = window.matchMedia;
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...media(query), matches: reduced }));
  let loaded = false;
  t.mock.getter(window.HTMLImageElement.prototype, 'complete', () => loaded);
  t.mock.getter(window.HTMLImageElement.prototype, 'naturalWidth', () => loaded ? 120 : 0);

  const view = render(photo());
  view.rerender(photo('/first.jpg'));
  const first = view.container.querySelector('img')!;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  first.decode = () => pending;
  loaded = true;
  fireEvent.load(first);
  assert.equal(first.hasAttribute('data-ready'), false);

  loaded = false;
  view.rerender(photo('/second.jpg'));
  const second = view.container.querySelector('img')!;
  finish();
  await pending;
  assert.equal(first.hasAttribute('data-ready'), false);
  assert.equal(second.hasAttribute('data-ready'), false);
  fireEvent.error(second);
  assert.equal(second.hasAttribute('data-ready'), false);

  loaded = true;
  view.rerender(photo('/final.jpg'));
  const final = view.container.querySelector('img')!;
  assert.equal(final.dataset.ready, 'arrive');
  fireEvent(final, new window.Event('webkitAnimationEnd', { bubbles: true }));
  assert.equal(final.dataset.ready, 'settled');
  view.unmount();
  const restored = render(photo('/final.jpg'));
  assert.equal(restored.container.querySelector('img')?.dataset.ready, 'settled');
  reduced = true;
  restored.rerender(photo('/another.jpg'));
  assert.equal(restored.container.querySelector('img')?.dataset.ready, 'settled');
});
