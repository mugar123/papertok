import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { toast, Toaster } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadEditedReader } from '../../../tests/dom/component-modules.ts';
import type { FullText } from '../../utils/full-text.ts';
import type { EditorPublicationCode } from '../../models/latex-editor.ts';
import type { ReaderOffer } from '../../services/agent-session.ts';
import { offerPresentation } from '../../services/agent-session.ts';

const doc: FullText = {
  source: 'editor', sourceUrl: 'papertok-editor://b1', lang: 'en', abstract: [],
  body: [{ t: 'p', children: [{ t: 'text', text: 'My edited paragraph.' }] }],
  references: [], notes: [], conversionErrors: 0,
};
const version = { buildId: 'b1', builtAt: '2026-12-02T10:00:00Z', sourceRevision: 's1', stale: false, newer: false, doc };

test('automatic build failures do not show a Reader notice or retry over the current document', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  const view = render(createElement(EditedReader, {
    version, onShowNewest() {}, onShown: id => shown.push(id),
    liveBuild: { status: 'failed', error: 'The changes could not be compiled.' },
  }));
  assert.equal(screen.queryByRole('alert') === null, true);
  assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  view.rerender(createElement(EditedReader, {
    version: { ...version, stale: true }, onShowNewest() {},
    liveBuild: { status: 'failed', error: 'The changes could not be compiled.' },
  }));
  assert.equal(screen.queryByRole('status'), null, 'failure does not become a stale-source notice');
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  assert.deepEqual(shown, ['b1']);
});

test('loading is announced until native text is ready, then only that build is reported shown', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  const element = (loading: boolean) => createElement(EditedReader, {
    version: { ...version, doc: loading ? null : doc }, loading, onShowNewest() {}, onShown: id => shown.push(id),
  });
  const view = render(element(true));
  assert.equal(screen.getByRole('status').textContent, 'Preparing your latest changes…');
  assert.ok(screen.getByRole('status').classList.contains('visually-hidden'));
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  assert.deepEqual(shown, []);
  view.rerender(element(false));
  assert.equal(screen.queryByRole('status'), null);
  assert.deepEqual(shown, ['b1']);
  assert.ok(screen.getByText('You are reading your edited version. The published original is unchanged.'));
});

test('parked status is out of reach and does not report a new document shown until uncovered', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  const element = (parked: boolean, buildId = 'b1') => createElement(EditedReader, {
    version: { ...version, buildId, newer: true }, parked, onShowNewest() {}, onShown: id => shown.push(id),
  });
  const view = render(element(false));
  const status = screen.getByRole('complementary', { name: 'Editor updates' });
  view.rerender(element(true, 'b2'));
  assert.equal(view.container.querySelector('.le-reader-status'), status, 'the status stays mounted');
  assert.equal(status.hidden, true);
  assert.equal(screen.queryByRole('complementary', { name: 'Editor updates' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Show the newest' }), null);
  assert.deepEqual(shown, ['b1']);
  view.rerender(element(false, 'b2'));
  assert.equal(status.hidden, false);
  assert.deepEqual(shown, ['b1', 'b2']);
});

test('preparing the first edited document announces progress without calling the visible original My version', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  render(createElement(EditedReader, {
    version: null, loading: true, onShowNewest() {}, onShown: id => shown.push(id),
  }));
  assert.equal(screen.getByRole('status').textContent, 'Preparing your latest changes…');
  assert.equal(screen.queryByText('You are reading your edited version. The published original is unchanged.'), null);
  assert.deepEqual(shown, []);
});

test('automatic builds announce progress and retain the last shown document silently on failure', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  const element = (status: 'waiting' | 'building' | 'failed') => createElement(EditedReader, {
    version, onShowNewest() {}, onShown: id => shown.push(id),
    liveBuild: { status, error: status === 'failed' ? 'Undefined control sequence' : null },
  });
  const view = render(element('waiting'));
  assert.equal(screen.getByRole('status').textContent, 'Preparing your latest changes…');
  assert.ok(screen.getByRole('status').classList.contains('visually-hidden'));
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  view.rerender(element('building'));
  assert.equal(screen.getByRole('status').textContent, 'Preparing your latest changes…');
  assert.ok(screen.getByRole('status').classList.contains('visually-hidden'));
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  view.rerender(element('failed'));
  assert.equal(screen.queryByRole('alert') === null, true);
  assert.equal(screen.queryByRole('button', { name: 'Try again' }) === null, true);
  assert.equal(view.container.querySelector('.le-reader-notice') === null, true);
  assert.deepEqual(shown, ['b1']);
});

test('updating hides stale and newer notices until ready, while annotation actions remain visible', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const props = { version: { ...version, stale: true, newer: true }, onShowNewest() {}, onOpenEditor() {} };
  const view = render(createElement(EditedReader, { ...props, loading: true }));
  assert.equal(view.container.querySelector('.le-reader-notice'), null);
  assert.equal(screen.queryByText('A newer version is ready.'), null);
  assert.equal(screen.queryByText('New source edits.'), null);
  assert.equal(screen.queryByRole('button', { name: 'Show the newest' }), null);
  view.rerender(createElement(EditedReader, { ...props, loading: true, annotationWarning: { title: 'One highlight needs a new location.' } }));
  assert.ok(screen.getByText('One highlight needs a new location.').closest('.le-reader-notice'));
  assert.ok(screen.getByRole('button', { name: 'Review highlights' }));
  view.rerender(createElement(EditedReader, props));
  assert.ok(screen.getByText('A newer version is ready.').closest('.le-reader-notice'));
  assert.ok(screen.getByRole('button', { name: 'Show the newest' }));
});

test('newer source and annotation status keep their actions available', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  let newest = 0;
  const opened: boolean[] = [];
  const props = { onShowNewest: () => { newest++; }, onOpenEditor: (pointer: boolean) => opened.push(pointer) };
  const view = render(createElement(EditedReader, { ...props, version: { ...version, stale: true } }));
  assert.equal(screen.getByRole('status').textContent, 'New source edits.');
  view.rerender(createElement(EditedReader, { ...props, version: { ...version, newer: true } }));
  assert.equal(screen.getByRole('status').textContent, 'A newer version is ready.');
  fireEvent.click(screen.getByRole('button', { name: 'Show the newest' }));
  assert.equal(newest, 1);
  view.rerender(createElement(EditedReader, { ...props, version, annotationWarning: { title: 'One highlight needs a new location.' } }));
  assert.equal(screen.getByRole('status').textContent, 'One highlight needs a new location.');
  fireEvent.click(screen.getByRole('button', { name: 'Review highlights' }));
  assert.deepEqual(opened, [false]);
});


test('highlights that could not be loaded offer Try again, which keeps its focus and words while it runs, and are announced again if it fails', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  let retries = 0;
  const opened: boolean[] = [];
  const element = (retrying: boolean) => createElement(EditedReader, {
    version, onShowNewest() {}, onOpenEditor: pointer => opened.push(pointer),
    annotationWarning: { title: 'Highlights could not be loaded', detail: 'Editor did not receive your highlights from the Reader.', retrying, onRetry: () => { retries++; } },
  });
  const view = render(element(false));
  const said = screen.getByRole('alert');
  assert.ok(within(said).getByText('Highlights could not be loaded'));
  assert.ok(within(said).getByText('Editor did not receive your highlights from the Reader.'));
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry, { detail: 0 });
  assert.equal(retries, 1);
  view.rerender(element(true));
  assert.equal(retry.textContent, 'Trying again…');
  assert.equal(document.activeElement, retry);
  assert.equal(screen.queryByRole('alert'), null);
  assert.ok(screen.getByText('Highlights could not be loaded'), 'the notice keeps its words');
  fireEvent.click(retry, { detail: 0 });
  assert.equal(retries, 1, 'a second press while it runs asks nothing more');
  view.rerender(element(false));
  assert.notEqual(screen.getByRole('alert'), said, 'a new alert, so the failure is announced again');
  assert.equal(document.activeElement, retry);
  fireEvent.click(screen.getByRole('button', { name: 'Open Editor' }), { detail: 1 });
  assert.deepEqual(opened, [true]);
});

test('newest version reports pointer and keyboard activation to the Reader', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const pointer: boolean[] = [];
  render(createElement(EditedReader, { version: { ...version, newer: true }, onShowNewest: value => pointer.push(value) }));
  const button = screen.getByRole('button', { name: 'Show the newest' });
  fireEvent.click(button, { detail: 0 });
  fireEvent.click(button, { detail: 1 });
  assert.deepEqual(pointer, [false, true]);
});

test('automatic build failures retain actionable newer-version and annotation controls', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const actions: string[] = [];
  render(createElement(EditedReader, {
    version: { ...version, stale: true, newer: true }, 
    onShowNewest: () => actions.push('newest'), onOpenEditor: () => actions.push('annotations'),
    liveBuild: { status: 'failed', error: 'The changes could not be compiled.' },
    annotationWarning: { title: 'One highlight needs a new location.' },
  }));
  assert.equal(screen.queryByRole('alert') === null, true);
  assert.deepEqual(screen.getAllByRole('status').map(status => status.textContent), ['A newer version is ready.', 'One highlight needs a new location.']);
  fireEvent.click(screen.getByRole('button', { name: 'Show the newest' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review highlights' }));
  assert.deepEqual(actions, ['newest', 'annotations']);
});

/** An update the test settles: each call is kept with how it was pressed and its signal. */
function updates() {
  const calls: Array<{ withPointer: boolean; signal: AbortSignal; resolve: () => void; reject: (error: Error) => void }> = [];
  const onUpdateReader = (withPointer: boolean, signal: AbortSignal) => new Promise<void>((resolve, reject) => { calls.push({ withPointer, signal, resolve, reject }); });
  return { calls, onUpdateReader };
}

test('a source with changes the Reader does not show offers Update Reader, waits while it runs and clears once clean', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  const element = (stale: boolean) => createElement(EditedReader, { version: { ...version, stale }, onShowNewest() {}, onUpdateReader, updateKey: 'u1:p1' });
  const view = render(element(true));
  const notice = view.container.querySelector('.le-reader-notice');
  assert.equal(screen.getByRole('status').textContent, 'New source edits.');
  const button = screen.getByRole('button', { name: 'Update Reader' });
  fireEvent.click(button, { detail: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].withPointer, true);
  assert.equal(button.textContent, 'Updating Reader…');
  // Work under way draws its ellipsis as dots that move; it is read as written.
  assert.equal(button.querySelector('.working-dots')?.getAttribute('aria-hidden'), 'true');
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(notice?.getAttribute('aria-busy'), 'true');
  fireEvent.click(button, { detail: 1 });
  assert.equal(calls.length, 1, 'a second press while it runs asks nothing more');

  await act(async () => { calls[0].resolve(); });
  assert.equal(calls[0].signal.aborted, false);
  view.rerender(element(false));
  assert.equal(view.container.querySelector('.le-reader-notice'), null, 'a clean source has nothing to say');
  assert.equal(screen.queryByRole('status'), null);
});

test('two presses in one frame, before the button can wait, ask for one update', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  render(createElement(EditedReader, { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader }));
  const button = screen.getByRole('button', { name: 'Update Reader' });
  act(() => {
    button.click();
    button.click();
  });
  assert.equal(calls.length, 1);
});

test('a ready newer build is shown through the same update, with the key press reported as such', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  let legacy = 0;
  render(createElement(EditedReader, { version: { ...version, stale: true, newer: true }, onShowNewest: () => { legacy++; }, onUpdateReader }));
  assert.equal(screen.getByRole('status').textContent, 'A newer version is ready.');
  fireEvent.click(screen.getByRole('button', { name: 'Show the newest' }), { detail: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].withPointer, false);
  assert.equal(legacy, 0, 'the update owns it when it is given');
  assert.ok(screen.getByRole('button', { name: 'Showing the newest…' }));
});

test('a refused press says why, keeps the focus on its button with Try again, and can be dismissed', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  render(createElement(EditedReader, { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader }));
  const button = screen.getByRole('button', { name: 'Update Reader' });
  button.focus();
  fireEvent.click(button, { detail: 0 });
  await act(async () => { calls[0].reject(new Error('My version did not build. LaTeX stopped at: Undefined control sequence.')); });
  assert.equal(screen.getByRole('alert').textContent, 'My version did not build. LaTeX stopped at: Undefined control sequence.');
  assert.equal(button.textContent, 'Try again', 'the same button, so the focus stays on it');
  assert.equal(document.activeElement, button);
  assert.notEqual(button.getAttribute('aria-disabled'), 'true', 'it can be pressed again');

  fireEvent.click(button, { detail: 0 });
  assert.equal(calls.length, 2);
  assert.equal(screen.queryByRole('alert'), null, 'trying again replaces the refusal with the wait');
  await act(async () => { calls[1].reject(new Error('Still refused.')); });
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(button.textContent, 'Update Reader');
  assert.equal(document.activeElement, button);
});

test('an update ends when it no longer applies, and nothing it answers afterwards is shown', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  for (const [why, change] of [
    ['another paper', { updateKey: 'u1:p2' }],
    ['a parked Reader', { parked: true }],
    ['the original shown', { version: null }],
  ] as const) {
    const { calls, onUpdateReader } = updates();
    const props = { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader, updateKey: 'u1:p1' };
    const view = render(createElement(EditedReader, props));
    fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
    view.rerender(createElement(EditedReader, { ...props, ...change }));
    assert.equal(calls[0].signal.aborted, true, why);
    // Back where it was asked, the Reader offers the update again and shows nothing of the old one,
    // even when its answer comes after that.
    view.rerender(createElement(EditedReader, props));
    await act(async () => { calls[0].reject(new Error('Too late.')); });
    assert.equal(screen.queryByRole('alert'), null, why);
    assert.equal(screen.queryByRole('button', { name: 'Updating Reader…' }), null, why);
    assert.ok(screen.getByRole('button', { name: 'Update Reader' }), why);
    cleanup();
  }
  const { calls, onUpdateReader } = updates();
  const view = render(createElement(EditedReader, { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  view.rerender(createElement(EditedReader, { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader, annotationWarning: { title: 'A new note.' } }));
  assert.equal(calls[0].signal.aborted, false, 'another render alone does not end it');
  view.unmount();
  assert.equal(calls[0].signal.aborted, true, 'leaving the Reader ends it');
});

test('a new build does not end the update that may have shown it, but its answer for the older build is not shown', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  const props = { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader, updateKey: 'u1:p1' };
  const view = render(createElement(EditedReader, props));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  // The update shows its build before it settles: it is not aborted, and the wait is over.
  view.rerender(createElement(EditedReader, { ...props, version: { ...version, buildId: 'b2' } }));
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(screen.queryByRole('button', { name: 'Updating Reader…' }), null);
  await act(async () => { calls[0].reject(new Error('A refusal about the older build.')); });
  assert.equal(screen.queryByRole('alert'), null);

  // A build that came another way while an update ran: a press for it takes the older one's place.
  const second = updates();
  const again = { ...props, onUpdateReader: second.onUpdateReader };
  view.rerender(createElement(EditedReader, { ...again, version: { ...version, buildId: 'b3', stale: true } }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  view.rerender(createElement(EditedReader, { ...again, version: { ...version, buildId: 'b4', stale: true } }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  assert.equal(second.calls.length, 2);
  assert.equal(second.calls[0].signal.aborted, true, 'the update for the older build gives way');
  assert.equal(second.calls[1].signal.aborted, false);
});

test('nothing is offered while changes are still being made or after the app could not build them, but the reader’s own update stays', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  const stale = { ...version, stale: true };
  const view = render(createElement(EditedReader, { version: stale, onShowNewest() {}, onUpdateReader, editing: true }));
  assert.equal(view.container.querySelector('.le-reader-notice'), null, 'the agent is still editing');
  view.rerender(createElement(EditedReader, { version: stale, onShowNewest() {}, onUpdateReader, liveBuild: { status: 'building', error: null } }));
  assert.equal(view.container.querySelector('.le-reader-notice'), null, 'a build is running');
  view.rerender(createElement(EditedReader, { version: stale, onShowNewest() {}, onUpdateReader, liveBuild: { status: 'failed', error: 'Undefined control sequence' } }));
  assert.equal(view.container.querySelector('.le-reader-notice'), null, 'the app’s own build failed');
  assert.equal(screen.queryByRole('alert'), null);

  view.rerender(createElement(EditedReader, { version: stale, onShowNewest() {}, onUpdateReader }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  view.rerender(createElement(EditedReader, { version: stale, onShowNewest() {}, onUpdateReader, editing: true, liveBuild: { status: 'building', error: null } }));
  assert.ok(screen.getByRole('button', { name: 'Updating Reader…' }), 'the press the reader made is still answered');
  assert.equal(calls[0].signal.aborted, false);
});

test('a notice that leaves with the focus hands it to the Reader, and leaves other focus alone', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const text = document.createElement('div');
  text.tabIndex = 0;
  document.body.append(text);
  t.after(() => text.remove());
  const { calls, onUpdateReader } = updates();
  const element = (stale: boolean) => createElement(EditedReader, { version: { ...version, stale }, onShowNewest() {}, onUpdateReader, returnFocus: () => text });
  const view = render(element(true));
  const button = screen.getByRole('button', { name: 'Update Reader' });
  button.focus();
  fireEvent.click(button, { detail: 0 });
  await act(async () => { calls[0].resolve(); });
  view.rerender(element(false));
  assert.equal(document.activeElement, text, 'the focus goes back to the paper');

  const field = document.createElement('input');
  document.body.append(field);
  t.after(() => field.remove());
  view.rerender(element(true));
  field.focus();
  view.rerender(element(false));
  assert.equal(document.activeElement, field);
});

/** An offer the agent made for the Reader, as the notice is given it; each answer is recorded. */
function offered(patch: { status?: 'asking' | 'adding' | 'failed'; label?: string; canCancel?: boolean; failure?: EditorPublicationCode; restored?: boolean } = {}) {
  const answers: string[] = [];
  // A translation's text is its prepared passages, so its answer does not show it: Discard drops it.
  const offer = {
    agent: 'Claude Code', kind: 'translation' as const, status: 'asking' as const, inChat: false, ...patch,
    onAdd: (withPointer: boolean) => { answers.push(withPointer ? 'add with pointer' : 'add with keys'); },
    onKeep: () => { answers.push('keep'); },
    onCancel: () => { answers.push('cancel'); },
    onShowChat: () => { answers.push('show chat'); },
  };
  return { offer, answers };
}

test('an offer waiting while the chat is closed is asked in the Reader', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { offer, answers } = offered();
  // No My version yet: the question hangs from the Reader all the same, first of its notices.
  const view = render(createElement(EditedReader, { version: null, onShowNewest() {}, offer, annotationWarning: { title: 'One highlight needs a new location.' } }));
  const notices = view.container.querySelectorAll('.le-reader-notice');
  assert.equal(notices.length, 2);
  const notice = within(notices[0] as HTMLElement);
  // The session says once that it was asked, and where (agent-session.ts): the notice's sentence is not said again.
  const sentence = notice.getByText('Claude Code’s translation is ready.');
  assert.equal(sentence.closest('[role="status"], [role="alert"], [aria-live]') === null, true);
  const add = notice.getByRole('button', { name: 'Add to Reader' });
  const keep = notice.getByRole('button', { name: 'Discard' });
  fireEvent.click(add, { detail: 1 });
  fireEvent.click(add, { detail: 0 });
  fireEvent.click(keep, { detail: 1 });
  assert.deepEqual(answers, ['add with pointer', 'add with keys', 'keep']);

  // While it is added, the same button says so and neither action can be pressed; Discard is Cancel.
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, status: 'adding' } }));
  assert.equal(screen.getByRole('button', { name: 'Adding…' }), add, 'the same button, so focus stays on it');
  assert.equal(screen.getByRole('button', { name: 'Cancel' }), keep, 'the same button, so focus stays on it');
  assert.equal(add.getAttribute('aria-disabled'), 'true');
  assert.equal(add.getAttribute('aria-busy'), 'true');
  assert.equal(keep.getAttribute('aria-disabled'), 'true');
  assert.equal(view.container.querySelector('.le-reader-notice')?.getAttribute('aria-busy'), 'true');
  fireEvent.click(add, { detail: 1 });
  fireEvent.click(keep, { detail: 1 });
  assert.equal(answers.length, 3);
  // Named by its stage; Cancel can be pressed while the session says it can still stop it.
  keep.focus();
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, status: 'adding', label: 'Building the PDF…', canCancel: true } }));
  assert.equal(add.textContent, 'Building the PDF…');
  assert.equal(add.querySelector('.working-dots')?.getAttribute('aria-hidden'), 'true');
  assert.equal(keep.getAttribute('aria-disabled') === 'true', false);
  fireEvent.click(keep, { detail: 1 });
  assert.deepEqual(answers.slice(3), ['cancel']);
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, status: 'adding', label: 'Cancelling…', canCancel: false } }));
  assert.equal(add.textContent, 'Cancelling…');
  assert.equal(keep.getAttribute('aria-disabled'), 'true');
  // Cancelled, the question is back, with the focus still on Discard.
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer }));
  assert.equal(screen.getByRole('button', { name: 'Discard' }), keep);
  assert.equal(document.activeElement, keep);
  assert.equal(screen.getByRole('button', { name: 'Add to Reader' }), add);

  // Covered or closed with the Reader, it is out of reach.
  view.rerender(createElement(EditedReader, { version: null, parked: true, onShowNewest() {}, offer }));
  assert.equal(screen.queryByRole('button', { name: 'Add to Reader' }), null);
  assert.equal(screen.queryByRole('complementary', { name: 'Editor updates' }), null);
});

test('a version its answer shows is kept in the chat instead of discarded', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { offer, answers } = offered();
  render(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, kind: 'explanation', inChat: true } }));
  assert.equal(screen.queryByRole('button', { name: 'Discard' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Keep in chat' }), { detail: 1 });
  assert.deepEqual(answers, ['keep']);
});

test('the notice goes when the chat shows the card', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const held: ReaderOffer = {
    kind: 'translation', title: 'Spanish translation of section 3', markdown: 'El modelo.', expectedRootFile: 'main.tex', edits: [],
    replyId: 'r1', chatId: 'c1', projectId: 'none', paperKey: 'p1', agent: 'claude', status: 'asking',
  };
  const { offer } = offered();
  // The viewer passes the notice only where the offer is asked in the Reader (pdf-viewer.tsx).
  const element = (panelOpen: boolean, panelChatId = 'c1') => createElement(EditedReader, {
    version: { ...version, stale: true }, onShowNewest() {},
    offer: offerPresentation(held, { panelOpen, panelChatId, besidePaperKey: 'p1', readerPaperKey: 'p1' }) === 'notice' ? offer : undefined,
  });
  const view = render(element(false));
  assert.ok(screen.getByText('Claude Code’s translation is ready.'));
  view.rerender(element(true));
  assert.equal(screen.queryByText('Claude Code’s translation is ready.'), null);
  assert.equal(screen.queryByRole('button', { name: 'Add to Reader' }), null);
  assert.ok(screen.getByText('New source edits.'), 'the Reader’s other notices stay');
  view.rerender(element(true, 'c2'));
  assert.ok(screen.getByText('Claude Code’s translation is ready.'), 'another chat in the panel leaves it to the Reader');
});

test('a failed offer in the notice leads to the chat', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { offer, answers } = offered({ status: 'failed', failure: 'build_failed' });
  render(createElement(EditedReader, { version: null, onShowNewest() {}, offer }));
  assert.equal(screen.getByRole('alert').textContent, 'Claude Code’s translation could not be added. The paper did not compile with this change.');
  assert.equal(screen.queryByText('Claude Code’s translation is ready.'), null);
  assert.equal(screen.queryByRole('button', { name: 'Add to Reader' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Show in chat' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }), { detail: 1 });
  assert.deepEqual(answers, ['show chat', 'keep']);
});

test('a version in My version that the Reader has not shown says so, and Try again shows it', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const sentence = 'Claude Code’s translation is in My version, but the Reader has not shown it.';
  const { offer, answers } = offered({ status: 'failed', failure: 'not_shown' });
  const view = render(createElement(EditedReader, { version: null, onShowNewest() {}, offer }));
  assert.equal(screen.getByRole('alert').textContent, sentence);
  // It is in My version: nothing is left to discard, only the question to dismiss.
  assert.deepEqual(screen.getAllByRole('button').map(button => button.textContent), ['Try again', 'Dismiss']);
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry, { detail: 1 });
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, status: 'adding', label: 'Showing it…' } }));
  assert.equal(document.activeElement, retry);
  assert.equal(retry.textContent, 'Showing it…');
  assert.equal(retry.getAttribute('aria-busy'), 'true');
  assert.ok(screen.getByText(sentence), 'retrying keeps the failure sentence instead of flashing "is ready."');
  assert.equal(screen.queryByText('Claude Code’s translation is ready.'), null);
  fireEvent.click(retry);
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, inChat: true } }));
  assert.equal(document.activeElement, retry);
  assert.equal(retry.textContent, 'Try again');
  assert.equal(screen.getByRole('alert').textContent, sentence);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }), { detail: 1 });
  assert.deepEqual(answers, ['add with pointer', 'keep']);

  // A repeat after the paper changed is in My version too, with nothing to try again: the chat says more.
  view.rerender(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, failure: 'already_added' } }));
  assert.equal(screen.getByRole('alert').textContent, sentence);
  assert.deepEqual(screen.getAllByRole('button').map(button => button.textContent), ['Show in chat', 'Dismiss']);
  assert.equal(screen.getByRole('button', { name: 'Show in chat' }), retry, 'the same button, so focus stays on it');
  fireEvent.click(retry, { detail: 1 });
  assert.deepEqual(answers.slice(2), ['show chat']);
  cleanup();

  // Asked again from its chat, it was said when it happened: no alert as it appears.
  render(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, restored: true } }));
  assert.ok(screen.getByText(sentence));
  assert.equal(screen.queryByRole('alert'), null);
  assert.deepEqual(screen.getAllByRole('button').map(button => button.textContent), ['Try again', 'Dismiss']);
  cleanup();
  render(createElement(EditedReader, { version: null, onShowNewest() {}, offer: { ...offer, failure: 'build_failed', restored: true } }));
  assert.ok(screen.getByText('Claude Code’s translation could not be added. The paper did not compile with this change.'));
  assert.equal(screen.queryByRole('alert'), null);
});

test('the notice hands focus on when it leaves', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const text = document.createElement('div');
  text.tabIndex = 0;
  document.body.append(text);
  t.after(() => text.remove());
  const { offer } = offered();
  const element = (status: 'asking' | 'adding' | 'failed' | null) => createElement(EditedReader, {
    version: null, onShowNewest() {}, returnFocus: () => text, offer: status ? { ...offer, status } : undefined,
  });
  // Pressed, refused and answered: the button keeps its place, and then the focus goes to the paper.
  const view = render(element('asking'));
  const add = screen.getByRole('button', { name: 'Add to Reader' });
  add.focus();
  view.rerender(element('adding'));
  assert.equal(document.activeElement, add);
  view.rerender(element('failed'));
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Show in chat' }));
  view.rerender(element(null));
  assert.equal(document.activeElement, text);

  // From Discard as well; focus elsewhere is left alone.
  view.rerender(element('asking'));
  screen.getByRole('button', { name: 'Discard' }).focus();
  view.rerender(element(null));
  assert.equal(document.activeElement, text);
  const field = document.createElement('input');
  document.body.append(field);
  t.after(() => field.remove());
  view.rerender(element('asking'));
  field.focus();
  view.rerender(element(null));
  assert.equal(document.activeElement, field);
});

test('a pending update and an annotation notice are both in reach, each with its own action', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { onUpdateReader } = updates();
  const opened: boolean[] = [];
  render(createElement(EditedReader, {
    version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader, annotationWarning: { title: 'One highlight needs a new location.' }, onOpenEditor: pointer => opened.push(pointer),
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 1 });
  assert.ok(screen.getByRole('button', { name: 'Updating Reader…' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review highlights' }), { detail: 1 });
  assert.deepEqual(opened, [true]);
});

const pdfOnlyNotice = () => toast.getToasts().find(shown => 'title' in shown && shown.title === 'My version is shown as a PDF.'
  && shown.description === 'Reader text is unavailable.');

test('Sonner says why My version is a PDF once per build and pauses its timer on hover', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  render(createElement(Toaster, { position: 'top-right' }));
  const pdfOnly = { ...version, doc: null, pdfOnly: true };
  const withText = { ...version, pdfOnly: false };
  const left: string[] = [];
  const element = (shown: typeof withText | typeof pdfOnly, pdfOnlySaid = false) => createElement(EditedReader, {
    version: shown, onShowNewest() {}, pdfOnlySaid, onPdfOnlySaid: () => left.push(shown.buildId),
  });
  const view = render(element(pdfOnly));
  act(() => { t.mock.timers.tick(1); });
  const first = screen.getByText('My version is shown as a PDF.');
  const stack = first.closest<HTMLElement>('[data-sonner-toaster]');
  assert.ok(stack?.closest('[aria-live="polite"]'));
  assert.ok(stack);
  assert.ok(within(stack).getByText('Reader text is unavailable.'));
  assert.equal(within(stack).queryByRole('button'), null);
  assert.equal(view.container.querySelector('.le-reader-notice'), null, 'the Reader has no duplicate notice');
  view.rerender(element({ ...pdfOnly }));
  assert.equal(screen.getByText('My version is shown as a PDF.'), first);

  act(() => { t.mock.timers.tick(2_000); });
  fireEvent.mouseEnter(stack);
  act(() => { t.mock.timers.tick(60_000); });
  assert.ok(first.isConnected);
  assert.deepEqual(left, []);
  fireEvent.mouseLeave(stack);
  act(() => { t.mock.timers.tick(3_998); });
  assert.deepEqual(left, [], 'still visible until six seconds have elapsed outside the stack');
  act(() => { t.mock.timers.tick(2); });
  assert.deepEqual(left, ['b1']);
  act(() => { t.mock.timers.tick(1_000); });
  assert.equal(first.isConnected, false);
  assert.match(screen.getByRole('complementary', { name: 'Editor updates' }).textContent, /as a PDF\. Reader text is unavailable/,
    'what it said can still be read');

  view.rerender(element({ ...pdfOnly }));
  assert.equal(pdfOnlyNotice(), undefined, 'it is not said again for that version');
  view.rerender(element({ ...pdfOnly, buildId: 'b2' }));
  assert.ok(pdfOnlyNotice(), 'another version without Reader text says it');
  view.rerender(element({ ...pdfOnly, buildId: 'b2' }, true));
  assert.equal(pdfOnlyNotice(), undefined, 'unless it was said before this Reader was shown again');
  view.rerender(element(withText));
  assert.equal(pdfOnlyNotice(), undefined, 'a version with text says nothing of the kind');
});

test('parking the Reader withdraws an unfinished PDF notice without claiming it was read', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const pdfOnly = { ...version, doc: null, pdfOnly: true };
  const said: string[] = [];
  const element = (parked: boolean, updateKey = 'paper-1') => createElement(EditedReader, {
    version: pdfOnly, parked, updateKey, onShowNewest() {}, onPdfOnlySaid: () => said.push(updateKey),
  });
  const view = render(element(true));
  assert.equal(pdfOnlyNotice(), undefined);
  view.rerender(element(false));
  const first = pdfOnlyNotice();
  assert.ok(first && 'onDismiss' in first);
  view.rerender(element(true));
  assert.equal(pdfOnlyNotice(), undefined);
  view.rerender(element(false, 'paper-2'));
  assert.ok(pdfOnlyNotice());
  first.onDismiss?.(first);
  assert.deepEqual(said, [], 'the old toast can finish leaving after the next paper opens');
  view.unmount();
  assert.equal(pdfOnlyNotice(), undefined);
});

test('a narrow Reader keeps Try again below an expanded Sonner stack, then holds it still in focus', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  // jsdom has no layout. The stage begins 20px below the stack. Each toast wraps to 56px.
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    if (this.matches('.pdf-stage')) return new window.DOMRect(0, 80, 330, 540);
    if (this.matches('.le-reader-status')) return new window.DOMRect(16, 88, 298, 72);
    if (this.matches('[data-sonner-toaster]')) return new window.DOMRect(8, 60, 314, 0);
    if (this.matches('[data-sonner-toast]')) return new window.DOMRect(8, 60, 314, 56);
    return new window.DOMRect();
  });
  const calls: boolean[] = [];
  render(createElement(Toaster, { position: 'top-right', gap: 10 }));
  render(createElement('div', { className: 'pdf-stage', 'data-agent-open': '' }, createElement(EditedReader, {
    version: null, onShowNewest() {},
    readerError: { message: 'My version did not open.', retrying: false, onRetry: pointer => calls.push(pointer), onDismiss() {} },
  })));
  const controls = screen.getByRole('complementary', { name: 'Editor updates' });
  const retry = within(controls).getByRole('button', { name: 'Try again' });
  const top = () => 80 + (Number.parseFloat(controls.style.getPropertyValue('--le-toast-room')) || 0);
  toast.error('The note could not be saved.', { duration: Infinity, action: { label: 'Save again', onClick() {} } });
  toast('Text copied', { duration: Infinity });
  const stack = (await screen.findByText('Text copied')).closest<HTMLElement>('[data-sonner-toaster]');
  assert.ok(stack);
  await waitFor(() => assert.ok(top() > 60 + 56 + 10));
  const collapsed = top();
  fireEvent.mouseEnter(stack);
  await waitFor(() => assert.ok(top() > 60 + 56 + 10 + 56));
  assert.ok(within(stack).getByRole('button', { name: 'Save again' }));
  const expanded = top();
  assert.ok(expanded > collapsed);
  retry.focus();
  fireEvent.mouseLeave(stack);
  await waitFor(() => assert.ok(stack.querySelector('[data-expanded="false"]')));
  assert.equal(top(), expanded);
  act(() => { toast.dismiss(); });
  await waitFor(() => assert.ok(!stack.isConnected));
  assert.equal(top(), expanded);
  assert.equal(document.activeElement, retry);
  fireEvent.click(retry, { detail: 0 });
  assert.deepEqual(calls, [false]);
  const dismiss = within(controls).getByRole('button', { name: 'Dismiss' });
  dismiss.focus();
  assert.equal(top(), expanded, 'tabbing between recovery controls keeps their position');
  dismiss.blur();
  await waitFor(() => assert.equal(top(), 80));
});

test('the Reader moves review controls only where the notification column overlaps them', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  render(createElement(Toaster, { position: 'top-right' }));
  const opened: boolean[] = [];
  const view = render(createElement('div', { className: 'pdf-stage', 'data-notes-open': '' }, createElement(EditedReader, {
    version, onShowNewest() {}, annotationWarning: { title: '1 highlight to place' }, onOpenEditor: pointer => opened.push(pointer),
  })));
  const stage = view.container.firstElementChild;
  assert.ok(stage);
  const controls = screen.getByRole('complementary', { name: 'Editor updates' });
  t.mock.method(stage, 'getBoundingClientRect', () => new window.DOMRect(0, 80, 1100, 540));
  t.mock.method(controls, 'getBoundingClientRect', () => new window.DOMRect(stage.hasAttribute('data-notes-open') ? 300 : 800, 92, 250, 48));
  toast('Saved', { duration: Infinity });
  const stack = (await screen.findByText('Saved')).closest<HTMLElement>('[data-sonner-toaster]');
  assert.ok(stack);
  t.mock.method(stack, 'getBoundingClientRect', () => new window.DOMRect(700, 60, 384, 0));
  stack.style.setProperty('--front-toast-height', '52px');
  stage.removeAttribute('data-notes-open');
  await waitFor(() => assert.ok(Number.parseFloat(controls.style.getPropertyValue('--le-toast-room')) > 32));
  stage.setAttribute('data-notes-open', '');
  await waitFor(() => assert.equal(controls.style.getPropertyValue('--le-toast-room'), ''));
  const review = within(controls).getByRole('button', { name: 'Review highlights' });
  stage.removeAttribute('data-notes-open');
  await waitFor(() => assert.ok(Number.parseFloat(controls.style.getPropertyValue('--le-toast-room')) > 32));
  fireEvent.pointerEnter(controls);
  const position = controls.style.getPropertyValue('--le-toast-room');
  act(() => { toast.dismiss(); });
  await waitFor(() => assert.ok(!stack.isConnected));
  assert.equal(controls.style.getPropertyValue('--le-toast-room'), position, 'the pointer stays over Review highlights');
  fireEvent.click(review, { detail: 1 });
  assert.deepEqual(opened, [true]);
  fireEvent.pointerLeave(controls);
  await waitFor(() => assert.equal(controls.style.getPropertyValue('--le-toast-room'), ''));
});

test('a version the app built before some highlights were placed says how many while it is on screen', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const element = (shown: typeof version, highlights: number, status: 'idle' | 'waiting' = 'idle') => createElement(EditedReader, {
    version: shown, onShowNewest() {}, liveBuild: { status, error: null, leftOut: { buildId: 'b1', highlights } },
  });
  const view = render(element(version, 2));
  const notice = screen.getByText('Built before 2 highlights were placed.');
  assert.equal(notice.getAttribute('role'), 'status');
  view.rerender(element(version, 1, 'waiting'));
  assert.ok(screen.getByText('Built before 1 highlight was placed.'), 'said while the next changes wait, since this build is still on screen');
  view.rerender(element({ ...version, buildId: 'b2' }, 1));
  assert.equal(screen.queryByText(/^Built before/), null, 'another build on screen is not said to lack them');
});

test('a version built without a highlight that still waits for a place says so once, with the way to place it', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const element = (annotationWarning: { title: string } | null) => createElement(EditedReader, {
    version, onShowNewest() {}, onOpenEditor() {}, annotationWarning, liveBuild: { status: 'idle', error: null, leftOut: { buildId: 'b1', highlights: 1 } },
  });
  const view = render(element({ title: '1 highlight to place' }));
  assert.deepEqual(screen.getAllByRole('status').map(node => node.textContent).filter(text => /highlight/.test(text ?? '')), ['1 highlight to place']);
  assert.ok(screen.getByRole('button', { name: 'Review highlights' }));
  // Placed in the editor, the highlight no longer waits: it is the version on screen that is behind.
  view.rerender(element(null));
  assert.ok(screen.getByText('Built before 1 highlight was placed.'));
  assert.equal(screen.queryByText(/still needs a place/), null, 'nothing is said to wait once it has its place');
});

test('a PDF-only version is reported shown once the Reader is uncovered', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const shown: string[] = [];
  const pdfOnly = { ...version, doc: null, pdfOnly: true };
  const element = (parked: boolean) => createElement(EditedReader, { version: pdfOnly, parked, onShowNewest() {}, onShown: id => shown.push(id) });
  const view = render(element(true));
  assert.deepEqual(shown, [], 'a parked Reader shows nothing');
  view.rerender(element(false));
  assert.deepEqual(shown, ['b1']);
});

test('beside the PDF notice, only the refusal has a Dismiss, described by its sentence', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  const stalePdfOnly = { ...version, doc: null, pdfOnly: true, stale: true };
  render(createElement(EditedReader, { version: stalePdfOnly, onShowNewest() {}, onUpdateReader }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 0 });
  await act(async () => { calls[0].reject(new Error('My version did not build.')); });
  assert.ok(pdfOnlyNotice());
  const description = (button: HTMLElement) => (button.getAttribute('aria-describedby') ?? '').split(/\s+/)
    .map(id => document.getElementById(id)?.textContent ?? '').join(' ').trim();
  assert.deepEqual(screen.getAllByRole('button', { name: 'Dismiss' }).map(description), ['My version did not build.']);
});

test('beside a refused update, each Dismiss is described by its own sentence', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const { calls, onUpdateReader } = updates();
  const { offer } = offered({ status: 'failed', failure: 'not_shown' });
  render(createElement(EditedReader, { version: { ...version, stale: true }, onShowNewest() {}, onUpdateReader, offer }));
  fireEvent.click(screen.getByRole('button', { name: 'Update Reader' }), { detail: 0 });
  await act(async () => { calls[0].reject(new Error('My version did not build.')); });
  const description = (button: HTMLElement) => (button.getAttribute('aria-describedby') ?? '').split(/\s+/)
    .map(id => document.getElementById(id)?.textContent ?? '').join(' ').trim();
  assert.deepEqual(screen.getAllByRole('button', { name: 'Dismiss' }).map(description), [
    'Claude Code’s translation is in My version, but the Reader has not shown it.',
    'My version did not build.',
  ]);
});

test('a version shown as its PDF is said to be the edited version', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const pdfOnly = { ...version, doc: null, pdfOnly: true };
  render(createElement(EditedReader, { version: pdfOnly, pdfOnlySaid: true, onShowNewest() {} }));
  assert.equal(pdfOnlyNotice(), undefined);
  assert.ok(screen.getByText('You are reading your edited version as a PDF. Reader text is unavailable. The published original is unchanged.'));
});

test('recovery waits for a verdict and announces text in place without moving focus', async t => {
  const { EditedReader, close } = await loadEditedReader();
  t.after(async () => { cleanup(); await close(); });
  const pending = { ...version, doc: null, pdfOnly: true, recovery: 'pending' as const };
  const view = render(createElement(EditedReader, { version: pending, onShowNewest() {} }));
  const status = screen.getByRole('status');
  const focus = document.activeElement;
  assert.equal(status.textContent, '');
  assert.doesNotMatch(view.container.textContent, /as a PDF/);
  const recovered = { ...version, pdfOnly: false, recovery: 'recovered' as const };
  view.rerender(createElement(EditedReader, { version: recovered, onShowNewest() {} }));
  assert.ok(screen.getByRole('status') === status);
  assert.equal(status.textContent, 'My version is now shown as Reader text.');
  assert.equal(document.activeElement, focus);
  view.rerender(createElement(EditedReader, { version: { ...pending, buildId: 'b2' }, onShowNewest() {} }));
  assert.equal(pdfOnlyNotice(), undefined);
  const refused = { ...version, buildId: 'b2', doc: null, pdfOnly: true };
  view.rerender(createElement(EditedReader, { version: refused, onShowNewest() {} }));
  assert.ok(pdfOnlyNotice());
  assert.equal(screen.queryByRole('status'), null, 'Sonner alone announces the PDF fallback');
  assert.equal(document.activeElement, focus);
});
