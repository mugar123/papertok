import '../../../tests/dom/dom-environment.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, renderHook } from '@testing-library/react';
import type { Paper } from '../../models/paper.ts';
import { clearUserScopedStorage } from '../../utils/user-scoped-storage.ts';
import { desktopReadingKey } from '../../utils/desktop-reading-cache.ts';
import { openedPapers, recordOpening, subscribeOpenings } from '../../utils/opened-papers.ts';
import { deleteConfirmedAccount } from '../settings/delete-confirmed-account.ts';

const one = 'reader/a';
const two = 'reader%2Fa';
const example = { id: 'W13', title: 'Optical signals', doi: '10.5555/signals', arxivId: '2301.00212' };
const titles = (uid = one) => [...openedPapers(uid).values()].reverse().map(item => item.title);

test.beforeEach(() => {
  mockDesktop(() => {});
  clearUserScopedStorage(one);
  clearUserScopedStorage(two);
});

test.afterEach(() => {
  localStorage.clear();
  Reflect.deleteProperty(globalThis, 'paperTokDesktop');
});

test('a card mounted before sign-in belongs only to the first restored account', async t => {
  const app = await startAppModules();
  t.after(async () => { cleanup(); await app.close(); });
  const { auth } = await app.firebase();
  const { usePaperOpening } = await app.load<typeof import('./recent-papers.ts')>('/src/components/layout/recent-papers');
  const history = await app.load<typeof import('../../utils/opened-papers.ts')>('/src/utils/opened-papers');
  const paper: Paper = { ...example, authors: [], abstract: '', sources: { primary: 'arxiv', enrichedBy: [] } };
  type Opening = { uid?: string; active: boolean; article: Paper };
  const initialProps: Opening = { active: false, article: paper };
  const view = renderHook(({ uid, active, article }: Opening) =>
    usePaperOpening(uid, article, active), { initialProps });
  auth.currentUser = { uid: one, getIdToken: async () => '' };
  view.rerender({ uid: one, active: false, article: paper });
  assert.equal(history.openedPapers(one).size, 0);
  view.rerender({ uid: one, active: true, article: paper });
  assert.equal(history.openedPapers(one).size, 1);
  auth.currentUser = { uid: two, getIdToken: async () => '' };
  view.rerender({ uid: two, active: true, article: { ...paper, id: 'W14' } });
  assert.equal(history.openedPapers(two).size, 0);
});

test('recent papers keep four distinct openings, newest first even within one clock tick', t => {
  t.mock.method(Date, 'now', () => 123456);
  for (const id of ['a', 'b', 'c', 'd', 'e']) recordOpening(one, { doi: '10.5555/' + id, title: id });
  recordOpening(one, { doi: 'https://doi.org/10.5555/C', title: 'c newest' });
  assert.deepEqual(titles(), ['c newest', 'e', 'd', 'b']);
  assert.deepEqual(titles(two), []);
  assert.deepEqual(titles(), ['c newest', 'e', 'd', 'b'], 'the disk copy has the same order');
});

test('the same paper reached by a preprint, DOI or OpenAlex stays together after a reload', () => {
  recordOpening(one, example);
  recordOpening(one, { id: 'openalex:W13', title: 'Signal reprint' });
  recordOpening(one, { id: 'arxiv:2301.00212v3', title: 'Signal preprint' });
  assert.deepEqual(titles(), ['Signal preprint']);
  titles(two);
  recordOpening(one, { doi: '10.5555/SIGNALS', title: 'Signal journal version' });
  assert.deepEqual(titles(), ['Signal journal version']);
  recordOpening(one, { id: 'W654', title: 'Signal journal version' });
  assert.equal(openedPapers(one).size, 2, 'identical titles alone do not identify a paper');
});

test('opening the reader from a card keeps its session copy without duplicating writes or sharing it with another account', t => {
  const article = { ...example, id: '2301.00212', openAlexId: 'W13', abstract: 'Session only' };
  const changed = t.mock.fn();
  t.after(subscribeOpenings(changed));
  recordOpening(one, article);
  recordOpening(one, { ...article });
  assert.equal(changed.mock.callCount(), 1);
  const identity = 'doi:10.5555/signals';
  assert.equal(openedPapers(one).get(identity)?.paper, article);
  assert.equal(openedPapers(two).size, 0);
  assert.equal(openedPapers(one).get(identity)?.paper, undefined);
  recordOpening(one, { id: 'W13', title: 'Reopened from OpenAlex' });
  assert.deepEqual(titles(), ['Reopened from OpenAlex']);
});

test('history stores a bounded shortcut without private data and ignores malformed or untitled papers', () => {
  recordOpening(one, { id: 'unroutable', title: 'No route' });
  recordOpening(one, { id: 'W56', title: 'Untitled paper' });
  recordOpening(one, { id: 'W56', title: '' });
  recordOpening(one, { id: 'W56', title: 'W56' });
  recordOpening(one, { id: 'W56', title: 'x'.repeat(5000) });
  recordOpening(one, { ...example, abstract: 'PRIVATE', pdfUrl: 'https://example.test/PRIVATE', raw: { note: 'PRIVATE' } });
  assert.deepEqual(titles(), [example.title]);
  const raw = localStorage.getItem(desktopReadingKey(one, 'opened'));
  assert.ok(raw && !raw.includes('PRIVATE'));
  titles(two);
  localStorage.setItem(desktopReadingKey(one, 'opened'), JSON.stringify([
    ['https://example.test/external', { title: 'Untrusted', aliases: [] }],
    ['openalex:W33', { title: 99, aliases: [] }],
    ['openalex:W34', { title: 'Untrusted', aliases: ['invalid'] }],
  ]));
  assert.deepEqual(titles(), []);
});

test('sign-out and account deletion remove device and in-memory openings for that UID only', async () => {
  recordOpening(one, example);
  recordOpening(two, { id: 'W17', title: 'Other paper' });
  assert.deepEqual(titles(), [example.title]);
  clearUserScopedStorage(one);
  assert.deepEqual(titles(), []);
  assert.deepEqual(titles(two), ['Other paper']);
  recordOpening(one, example);
  await deleteConfirmedAccount({
    reauthenticate: async () => one, onSignedIn() {}, deleteAccount: async () => {},
    onDeleted() {}, storage: localStorage, deleteAgentFiles: async () => {},
  });
  assert.deepEqual(titles(), []);
  assert.equal(localStorage.getItem(desktopReadingKey(one, 'opened')), null);
  assert.deepEqual(titles(two), ['Other paper']);
});

test('the active sidebar updates even when a write fails and the last disk copy is removed', t => {
  recordOpening(one, example);
  const updated = t.mock.fn();
  const unsubscribe = subscribeOpenings(updated);
  t.after(unsubscribe);
  t.mock.method(Object.getPrototypeOf(localStorage), 'setItem', () => { throw new Error('Storage full'); });
  recordOpening(one, { id: 'W37', title: 'Waveguide' });
  assert.equal(updated.mock.callCount(), 1);
  assert.deepEqual(titles(), ['Waveguide', example.title]);
  assert.equal(localStorage.getItem(desktopReadingKey(one, 'opened')), null);
});

test('visitors and web sessions leave no desktop opening history', () => {
  recordOpening('', example);
  Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  recordOpening(one, example);
  assert.deepEqual(titles(''), []);
  assert.deepEqual(titles(), []);
  assert.equal(localStorage.length, 0);
});
