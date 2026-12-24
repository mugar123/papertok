import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { EditorHistory } from '../../models/latex-editor.ts';
import { loadHistoryDialog } from '../../../tests/dom/component-modules.ts';

const version = (id: string, createdAt: string, current: boolean): EditorHistory['versions'][number] => ({
  id, createdAt, reason: current ? 'saved' : 'before restore', files: [{ path: 'main.tex', size: 10, hash: id }], totalBytes: 10, initial: false, current,
});

async function history(t: TestContext, blocked: string | null, restoreError?: string) {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  let versions = [version('v1', '2026-12-01T10:00:00Z', false), version('v2', '2026-12-02T10:00:00Z', true)];
  const restored: string[] = [];
  render(createElement(HistoryDialog, {
    open: true,
    onOpenChange() {},
    blocked,
    load: async () => ({ versions, retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 } }),
    async restore(chosen) {
      if (restoreError) throw new Error(restoreError);
      restored.push(chosen.id);
      // Restoring keeps the project as it was as a version of its own.
      versions = [...versions.map(item => ({ ...item, current: false })), version('v3', '2026-12-02T11:00:00Z', true)];
    },
  }));
  await screen.findByText(/keeps the newest 40 versions/);
  return { restored };
}

/** The rows of the versions' list, newest first. */
const rows = () => within(screen.getByRole('region', { name: 'Versions' })).getAllByRole('button');

test('the newest earlier version is on view with its Restore; the current one has none, and a restored one stays listed', async t => {
  const { restored } = await history(t, null);
  assert.equal(rows().length, 2);
  assert.equal(rows()[1].getAttribute('aria-current'), 'true', 'the earlier version is the one on view');
  assert.ok(screen.getByRole('button', { name: /^Restore the version of/ }));
  fireEvent.click(rows()[0]);
  assert.equal(screen.queryByRole('button', { name: /^Restore the version of/ }), null, 'the current source cannot be restored');
  assert.equal(screen.queryByText(/stays in this list/), null, 'and nothing is said about restoring it');
  fireEvent.click(rows()[1]);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Restore the version of/ })); });
  assert.deepEqual(restored, ['v1']);
  await waitFor(() => assert.equal(rows().length, 3, 'the project as it was is a version of its own'));
  assert.equal(rows()[2].getAttribute('aria-current'), 'true', 'the restored version stays on view');
  assert.ok(toast.getToasts().some(notice => 'title' in notice && String(notice.title).startsWith('Restored the version of ') && notice.description === 'The previous version stays in this list.'));
  assert.equal(screen.queryByText(/^Restored the version of /), null);
});

test('a failed restore keeps the chosen version available to try again and shows one notification', async t => {
  const { restored } = await history(t, null, 'The disk is full.');
  const restore = screen.getByRole('button', { name: /^Restore the version of/ });
  await act(async () => { fireEvent.click(restore); });
  assert.deepEqual(restored, []);
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && notice.title === 'The disk is full.'));
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(restore.getAttribute('aria-disabled'), 'false');
  assert.equal(rows()[1].getAttribute('aria-current'), 'true');
});

test('a restore that finishes after the editor closes leaves no notice on the next paper', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  let finish = () => {};
  const view = render(createElement(HistoryDialog, {
    open: true, onOpenChange() {}, blocked: null,
    load: async () => ({ versions: [version('v1', '2026-12-01T10:00:00Z', false)], retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 } }),
    restore: () => new Promise<void>(resolve => { finish = resolve; }),
  }));
  fireEvent.click(await screen.findByRole('button', { name: /^Restore the version of/ }));
  view.unmount();
  await act(async () => { finish(); });
  assert.equal(toast.getToasts().length, 0);
});

test('restoring the version the history opened on keeps it on view, with focus on its Restore', async t => {
  const { restored } = await history(t, null);
  const restore = screen.getByRole('button', { name: /^Restore the version of/ });
  act(() => { restore.focus(); });
  await act(async () => { fireEvent.click(restore); });
  assert.deepEqual(restored, ['v1']);
  await waitFor(() => assert.equal(rows().length, 3));
  assert.equal(rows()[2].getAttribute('aria-current'), 'true', 'not the source as it was before the restore, whose Restore would undo it');
  assert.equal(document.activeElement, screen.getByRole('button', { name: /^Restore the version of/ }));
  assert.equal(restore.isConnected, true, 'the same button, so focus never left it');
});

test('a version shows its files against the source as it is now: other content, a file gone, a file added since', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  render(createElement(HistoryDialog, {
    open: true, onOpenChange() {}, blocked: null, restore: async () => {},
    load: async () => ({
      versions: [
        { ...version('old', '2026-12-01T10:00:00Z', false), files: [{ path: 'main.tex', size: 10, hash: 'a1' }, { path: 'refs.bib', size: 40, hash: 'b1' }, { path: 'notes.tex', size: 9, hash: 'c1' }, { path: 'draft.tex', size: 7, hash: 'd1' }], totalBytes: 66 },
        { ...version('now', '2026-12-02T10:00:00Z', true), files: [{ path: 'main.tex', size: 14, hash: 'a2' }, { path: 'refs.bib', size: 40, hash: 'b1' }, { path: 'notes.tex', size: 9, hash: 'c2' }, { path: 'figure.png', size: 900, hash: 'e1' }], totalBytes: 963 },
      ],
      retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 },
    }),
  }));
  const files = within(await screen.findByRole('region', { name: 'Files in this version' }));
  const row = (path: string) => files.getByText(path).closest('li')?.textContent;
  assert.equal(row('main.tex'), 'main.texDiffers10 B');
  assert.equal(row('refs.bib'), 'refs.bib40 B');
  assert.equal(row('notes.tex'), 'notes.texDiffers9 B', 'an edit that kept the file’s size is told too');
  assert.equal(row('draft.tex'), 'draft.texNot in the source now7 B');
  assert.equal(row('figure.png'), 'figure.pngAdded since');
  assert.ok(screen.getByText('Restoring removes the file added since. The source as it is now stays in this list.'));
  assert.ok(screen.getByText('4 files differ from the source now.'));
});

test('a version says in one sentence how much of it differs from the source now', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  const files = (main: string) => [{ path: 'main.tex', size: 10, hash: main }, { path: 'refs.bib', size: 40, hash: 'b1' }];
  render(createElement(HistoryDialog, {
    open: true, onOpenChange() {}, blocked: null, restore: async () => {},
    load: async () => ({
      versions: [
        { ...version('now', '2026-12-02T10:00:00Z', true), files: files('a2') },
        { ...version('same', '2026-12-01T09:00:00Z', false), files: files('a2') },
        { ...version('older', '2026-12-01T08:00:00Z', false), files: files('a1') },
      ],
      retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 },
    }),
  }));
  await screen.findByText('The same as the source now.');
  assert.equal(screen.getByText('2 files, 10 B').parentElement?.textContent?.endsWith(' 2 files, 10 B'), true, 'what it is and what it holds are separate words');
  fireEvent.click(rows()[2]);
  assert.ok(screen.getByText('1 file differs from the source now.'));
  fireEvent.click(rows()[0]);
  assert.equal(screen.queryByText(/the source now\.$/), null, 'the current source is not compared with itself');
});

test('a restore is refused, and says why, while the editor still has edits to save', async t => {
  const { restored } = await history(t, 'Your latest edits are still being saved. Restore once the bar says Saved.');
  assert.ok(screen.getByText('Your latest edits are still being saved. Restore once the bar says Saved.'));
  const button = screen.getByRole('button', { name: /^Restore the version of/ });
  assert.equal(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true', true);
  fireEvent.click(button);
  assert.deepEqual(restored, []);
  // What a version holds can still be read: its files scroll from the keyboard.
  assert.equal(screen.getByRole('region', { name: 'Files in this version' }).tabIndex, 0);
});

test('versions are listed under their day, with the current one stamped and sizes in plain units', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  render(createElement(HistoryDialog, {
    open: true, onOpenChange() {}, blocked: null, restore: async () => {},
    load: async () => ({
      versions: [
        { ...version('a', '2026-11-30T12:00:00Z', false), totalBytes: 3 * 1024 * 1024 + 300 * 1024 },
        version('b', '2026-12-01T12:00:00Z', false),
        version('c', '2026-12-01T12:30:00Z', true),
      ],
      retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 },
    }),
  }));
  await screen.findByText('This Mac keeps the newest 40 versions, up to 512 MB in all.');
  const versions = within(screen.getByRole('region', { name: 'Versions' }));
  assert.deepEqual(versions.getAllByRole('heading', { level: 3 }).map(heading => heading.textContent), ['Dec 1, 2026', 'Nov 30, 2026']);
  const [latest, earlier] = versions.getAllByRole('list');
  assert.equal(latest.querySelectorAll('li').length, 2, 'both versions of Dec 1 sit under that day');
  assert.ok(latest.querySelector('li')?.textContent?.includes('Current'), 'the newest is the current one');
  fireEvent.click(within(earlier).getByRole('button'));
  assert.ok(screen.getByText('1 file, 3.3 MB'));
});

test('a history that cannot be read says why, and Try again reads it', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  let reads = 0;
  render(createElement(HistoryDialog, {
    open: true, onOpenChange() {}, blocked: null, restore: async () => {},
    async load() {
      reads += 1;
      if (reads === 1) throw new Error('The history could not be opened on this Mac.');
      return { versions: [version('v1', '2026-12-01T12:00:00Z', true)], retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 } };
    },
  }));
  assert.equal((await screen.findByRole('alert')).textContent, 'The history could not be opened on this Mac.');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  await screen.findByText('Current');
  assert.equal(reads, 2);
  assert.equal(screen.queryByRole('alert'), null);
});

test('opened from the keyboard, the history comes and goes at once, and says the keyboard closed it', async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  const changes: [boolean, boolean][] = [];
  render(createElement(HistoryDialog, {
    open: true, instant: true, blocked: null, restore: async () => {},
    load: async () => ({ versions: [], retention: { recentLimit: 40, byteLimit: 512 * 1024 * 1024 } }),
    onOpenChange: (open, byPointer) => { changes.push([open, byPointer]); },
  }));
  const dialog = await screen.findByRole('dialog', { name: 'Version history' });
  assert.ok(dialog.hasAttribute('data-instant'), 'no arrival or leave plays for the keyboard');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  assert.deepEqual(changes, [[false, false]]);
});
