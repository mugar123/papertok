import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { loadAboutFollows } from '../../../tests/dom/component-modules.ts';

const paper = { id: 'W1', title: 'A paper', institutions: [{ id: 'I114027177', displayName: 'University of Oxford' }] };

test('a Follow control says nothing either way while the account’s follows are still loading', async t => {
  const { AboutFollows, AuthContext, FollowingContext, close } = await loadAboutFollows();
  t.after(async () => { cleanup(); await close(); });
  const following = (loading: boolean, followed: boolean) => ({
    loading, isFollowing: () => followed, isFollowPending: () => false, toggleFollow: async () => !followed,
  });
  const tree = (value: ReturnType<typeof following>) => createElement(AuthContext.Provider, { value: { user: { uid: 'reader' } } },
    createElement(FollowingContext.Provider, { value }, createElement(AboutFollows, { paper, onAuthRequired() {}, onOpen() {} })));

  // The first render, while the follow list has not answered: an account that
  // follows Oxford must not be offered "Follow" as if it did not.
  const view = render(tree(following(true, false)));
  const control = screen.getByRole('button', { name: /^Follow.* University of Oxford/ });
  assert.equal(control.getAttribute('aria-disabled'), 'true', 'a press cannot act on an unknown state');

  view.rerender(tree(following(false, true)));
  const known = screen.getByRole('button', { name: 'Follow University of Oxford' });
  assert.equal(known.getAttribute('aria-pressed'), 'true');
  assert.equal(known.getAttribute('aria-disabled'), null);
});

test('a refused follow in About this paper uses Notifications and leaves the control focused', async t => {
  const { AboutFollows, AuthContext, FollowingContext, close } = await loadAboutFollows();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  t.mock.method(console, 'error', () => {});
  let attempts = 0;
  const value = {
    isFollowing: () => false, isFollowPending: () => false,
    toggleFollow: async () => {
      if (++attempts === 1) throw new Error('offline');
      return true;
    },
  };
  render(createElement(AuthContext.Provider, { value: { user: { uid: 'reader' } } },
    createElement(FollowingContext.Provider, { value }, createElement(AboutFollows, { paper, onAuthRequired() {}, onOpen() {} }))));
  const control = screen.getByRole('button', { name: 'Follow University of Oxford' });
  control.focus();
  fireEvent.click(control);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not follow University of Oxford. Try again.')));
  assert.equal(document.activeElement, control);
  assert.equal(screen.queryByRole('alert'), null);
  fireEvent.click(control);
  await waitFor(() => assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Following University of Oxford']));
  assert.equal(screen.queryByRole('status'), null, 'the toast is the only success announcement');
});
