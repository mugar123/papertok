import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderApp } from '../../../tests/dom/render-app.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
// After render-app, which makes the jsdom browser these queries read.
import { screen, within } from '@testing-library/react';
import { HELP_SECTIONS } from './help-guide.ts';

test('desktop Help describes the controls in the feed, reader, explorer and sidebar', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const app = await startAppModules();
  t.after(app.close);
  const { HELP_SECTIONS: sections } = await app.load<typeof import('./help-guide.ts')>('/src/components/help/help-guide');
  const entries = sections.flatMap(section => section.entries);
  const what = (id: string) => entries.find(entry => entry.id === id)?.what ?? '';
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
  assert.match(what('figures'), /Pause stops them on every card/);
  assert.match(what('authors'), /name under the title.*lists them all/);
  assert.match(what('venue'), /link when PaperTok has a page for that journal/);
  assert.match(what('follow'), /Following to see Unfollow/);
  assert.match(what('following'), /journals/);
  assert.match(what('edit-follows'), /Journals.*this device.*weekly email/);
  assert.match(sections.find(section => section.id === 'explorer')?.intro ?? '', /journal.*linked name on a card or in the Reader/);
  const webFollows = HELP_SECTIONS.flatMap(section => section.entries).find(entry => entry.id === 'edit-follows');
  assert.ok(webFollows);
  assert.doesNotMatch(webFollows.what, /Journals|this device/);
  assert.match(what('filters'), /Clear all/);
  assert.doesNotMatch(what('filters'), /Reset|Show … papers/);
  assert.match(what('about'), /Open access.*University access.*Closed access/);
  assert.match(what('viewer-notes'), /Notes.*Undo/);
  assert.match(sections.find(section => section.id === 'viewer')?.intro ?? '', /My version/);
  assert.match(sections.find(section => section.id === 'settings')?.intro ?? '', /bottom of the sidebar/);
});

// A visitor with no session opens /help: the route is public, so the app does
// not send them to the welcome, and every sign-in requirement is on the page.
test('a visitor without an account sees the Help page at /help, with every account requirement shown', async () => {
  const app = await renderApp('/help');
  try {
    await screen.findByRole('heading', { level: 1, name: 'Help' });
    assert.equal(window.location.pathname, '/help');
    assert.equal(screen.queryByRole('button', { name: /sign in/i }), null);

    for (const section of HELP_SECTIONS) {
      const heading = screen.getByRole('heading', { level: 2, name: section.title });
      const region = heading.closest('section');
      assert.ok(region, `${section.title} is a section`);
      const rows = within(region).getAllByRole('listitem');
      assert.equal(rows.length, section.entries.length, `${section.title} lists every control`);
      const sectionNote = within(region).queryByText(/Every control in this section needs you to be signed in./) !== null;
      assert.equal(sectionNote, Boolean(section.signedInOnly), `${section.title}: the section says it needs an account`);
      section.entries.forEach((entry, index) => {
        const row = rows[index];
        assert.ok(within(row).getByRole('heading', { level: 3, name: entry.name }), entry.name);
        const rowStamp = within(row).queryByText('Account needed') !== null;
        assert.equal(rowStamp, entry.needsAccount && !section.signedInOnly, `${entry.id}: its own account stamp`);
      });
    }
  } finally {
    await app.stop();
  }
});

test('the welcome page has a Help link a visitor can reach, opening in a new tab so the answers so far are kept', async () => {
  const app = await renderApp('/onboarding');
  try {
    const link = await screen.findByRole('link', { name: 'Help (opens in a new tab)' });
    assert.equal(link.getAttribute('href'), '/help');
    assert.equal(link.getAttribute('target'), '_blank');
  } finally {
    await app.stop();
  }
});
