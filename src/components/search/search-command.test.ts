import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadFollowSurfaces } from '../../../tests/dom/component-modules.ts';

test('a refused Follow uses Notifications and leaves the search result and focus in the palette', async t => {
  // Synthetic OpenAlex author search response.
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    results: [{ id: 'https://openalex.org/A104', display_name: 'Ada Lovelace', works_count: 7 }],
  }));
  t.mock.method(console, 'error', () => {});
  const { SearchCommand, AuthContext, AnalyticsContext, FeedContext, FollowingContext, close } = await loadFollowSurfaces();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); localStorage.clear(); });
  let attempts = 0;
  const value = {
    isFollowing: () => false, isFollowPending: () => false,
    toggleFollow: async () => {
      if (++attempts === 1) throw new Error('offline');
      return true;
    },
  };
  render(createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: { uid: 'reader' } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent: async () => {} } },
        createElement(FeedContext.Provider, { value: { papers: [] } },
          createElement(FollowingContext.Provider, { value },
            createElement(SearchCommand, { open: true, onOpenChange() {} })))))));
  // The web has no journals section, so it offers no journal to try.
  assert.ok(await screen.findByText('Human Brain Project'));
  assert.ok(!screen.queryByText('Nature'));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  const field = screen.getByRole<HTMLInputElement>('combobox');
  fireEvent.change(field, { target: { value: 'Ada Lovelace' } });
  const grid = screen.getByRole('grid', { name: 'Search results' });
  const status = screen.getByRole('status');
  assert.equal(grid.getAttribute('aria-busy'), 'true');
  assert.equal(status.textContent, 'Searching authors…');
  assert.equal(field.getAttribute('aria-activedescendant'), null);
  const control = await screen.findByRole('button', { name: 'Follow' });
  assert.equal(grid.getAttribute('aria-busy'), 'false');
  assert.equal(status.textContent, '1 result available.');
  assert.equal(grid.contains(status), false);
  const authors = within(grid).getByRole('rowgroup', { name: 'Authors · 1' });
  const [name, action] = within(authors).getAllByRole('gridcell');
  assert.equal(name.textContent, 'Ada Lovelace');
  assert.equal(within(action).getByRole('button'), control);
  assert.ok(!within(grid).queryByRole('row', { selected: true }));
  field.focus();
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  assert.equal(field.getAttribute('aria-activedescendant'), within(authors).getByRole('row', { selected: true }).id);
  assert.ok(screen.getByRole('tab', { name: 'Authors 1 result' }));
  field.setSelectionRange(0, 3);
  fireEvent.keyDown(field, { key: 'ArrowRight' });
  assert.equal(document.activeElement, field);
  field.setSelectionRange(field.value.length, field.value.length);
  fireEvent.keyDown(field, { key: 'ArrowRight' });
  assert.equal(document.activeElement, control);
  fireEvent.click(control);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not follow Ada Lovelace. Try again.')));
  assert.equal(screen.queryByText('Could not follow Ada Lovelace. Try again.'), null);
  assert.ok(screen.getByText('Ada Lovelace'));
  assert.equal(document.activeElement, control);
  const unrelated = toast.error('An unrelated error', { duration: Infinity });
  await act(async () => { fireEvent.click(control); });
  assert.equal(attempts, 2);
  assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [[item.title, item.type]] : []), [
    ['An unrelated error', 'error'],
    ['Following Ada Lovelace', 'success'],
  ]);
  assert.equal(toast.getToasts()[0].id, unrelated);
  assert.equal(document.activeElement, control);
});
