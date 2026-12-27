import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadOverleafAccount } from '../../../tests/dom/component-modules.ts';

/** The Mac app's Overleaf commands over a session the test changes, as the sign-in window would. */
async function overleafApp(t: TestContext, session: { connected: boolean; windowOpen: boolean; projects?: () => Promise<unknown>; logout?: () => Promise<void>; unreadable?: boolean }) {
  const calls: string[] = [];
  mockDesktop(async (command: string) => {
    calls.push(command);
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_overleaf_account':
        if (session.unreadable) throw 'The Overleaf session on this Mac could not be read.';
        return { connected: session.connected, name: session.connected ? 'Ada Lovelace' : null, email: session.connected ? 'ada@example.org' : null, signingIn: session.windowOpen && !session.connected };
      case 'editor_overleaf_status': return { connected: session.connected, name: null, email: null, projectId: null, projectName: null, readOnly: false };
      case 'editor_overleaf_login': session.windowOpen = true; return undefined;
      case 'editor_overleaf_cancel_login': session.windowOpen = false; return undefined;
      case 'editor_overleaf_logout': await session.logout?.(); session.connected = false; return undefined;
      case 'editor_overleaf_projects': return session.projects ? session.projects() : [{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }];
      default: throw `No stand-in for ${command}`;
    }
  });
  const loaded = await loadOverleafAccount();
  await loaded.latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    toast.dismiss();
    await loaded.close();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const show = (open: boolean) => render(createElement(loaded.OverleafDialog, { open, onOpenChange() {}, scope: { uid: 'reader', paperKey: 'arxiv:1' }, project: null, onProject() {} }));
  return { calls, open: () => show(true), mountClosed: () => show(false), reopen: (view: ReturnType<typeof show>) => {
    const props = { onOpenChange() {}, scope: { uid: 'reader', paperKey: 'arxiv:1' }, project: null, onProject() {} };
    view.rerender(createElement(loaded.OverleafDialog, { ...props, open: false }));
    view.rerender(createElement(loaded.OverleafDialog, { ...props, open: true }));
  }, signOut: () => loaded.signOutOfOverleaf('reader'), accountChanged: () => loaded.forgetSettingsAnswers('reader') };
}

/** Time passes between two visits to the dialog: a listing is asked for again once it is a few seconds old. */
function laterVisits(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'] });
  return () => t.mock.timers.tick(60_000);
}

/** The dialog asks the sign-in window once a second; this is how long a test waits for its answer. */
const NEXT_ANSWER = { timeout: 4000 };
const notices = (text: string) => toast.getToasts().filter(notice => 'title' in notice && notice.title === text);

test('signing in through the Overleaf window shows the account and its projects', async t => {
  const session = { connected: false, windowOpen: false };
  const { open } = await overleafApp(t, session);
  open();
  const signIn = await screen.findByRole('button', { name: 'Sign in' });
  signIn.focus();
  fireEvent.click(signIn);
  assert.ok(document.activeElement === await screen.findByRole('button', { name: 'Show window' }), 'the keyboard stays on the button that was pressed');
  session.connected = true;
  await screen.findByText('Ada Lovelace', undefined, NEXT_ANSWER);
  assert.equal(notices('Signed in to Overleaf as ada@example.org.').length, 1);
  assert.equal(screen.getByRole('status').textContent, '');
  assert.ok(screen.getByText('ada@example.org'));
  assert.ok(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
  assert.equal(screen.queryByRole('button', { name: 'Show window' }), null);
});

test('closing the Overleaf window ends the wait and says why', async t => {
  const session = { connected: false, windowOpen: false };
  const { open } = await overleafApp(t, session);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  await screen.findByRole('button', { name: 'Show window' });
  session.windowOpen = false;
  await waitFor(() => assert.equal(notices('The sign-in window was closed before you signed in.').length, 1), NEXT_ANSWER);
  assert.ok(screen.getByRole('button', { name: 'Sign in' }), 'the reader can start again');
});

test('a sign-in left open is picked up when the dialog opens, and can be cancelled', async t => {
  const session = { connected: false, windowOpen: true };
  const { calls, open } = await overleafApp(t, session);
  open();
  const cancel = await screen.findByRole('button', { name: 'Cancel' });
  cancel.focus();
  fireEvent.click(cancel);
  assert.ok(document.activeElement === await screen.findByRole('button', { name: 'Sign in' }), 'the keyboard moves to Sign in, not out of the dialog');
  assert.equal(session.windowOpen, false, 'the window was closed');
  assert.ok(!calls.includes('editor_overleaf_login'), 'no second sign-in was started');
});

test('projects that did not load can be asked for again', async t => {
  let asked = 0;
  const session = { connected: true, windowOpen: false, projects: () => (asked++ ? Promise.resolve([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'readAndWrite' }]) : Promise.reject('Overleaf did not return your projects.')) };
  const { open } = await overleafApp(t, session);
  open();
  assert.equal((await screen.findByRole('alert')).textContent, 'Overleaf did not return your projects.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  assert.ok(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
  assert.equal(screen.queryByRole('alert'), null);
});

test('choosing the chosen project again takes the choice back, with the pointer or Space', async t => {
  const { open } = await overleafApp(t, { connected: true, windowOpen: false });
  open();
  const project = await screen.findByRole<HTMLInputElement>('radio', { name: /Thesis, chapter 3/ });
  const link = screen.getByRole('button', { name: 'Link and open' });
  fireEvent.click(project);
  assert.equal(project.checked, true);
  assert.equal(link.getAttribute('aria-disabled'), 'false', 'a chosen project can be linked');
  fireEvent.click(project);
  assert.equal(project.checked, false, 'a second click clears it');
  assert.equal(link.getAttribute('aria-disabled'), 'true', 'nothing is chosen to link');
  assert.equal(screen.getByRole('status').textContent, 'No project chosen.', 'the foot says so, for a reader who cannot see the row');
  fireEvent.click(project);
  assert.equal(project.checked, true, 'and it can be chosen again');
  assert.equal(screen.getByRole('status').textContent, '');
  assert.equal(fireEvent.keyUp(project, { key: ' ' }), false, 'Space is taken, so the engine does not check it again');
  assert.equal(project.checked, false, 'Space clears it too');
});

test('the dialog opens with the projects this window already listed, and lists them again behind them', async t => {
  let answer = (): Promise<unknown> => Promise.resolve([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]);
  let asked = 0;
  const later = laterVisits(t);
  const { open } = await overleafApp(t, { connected: true, windowOpen: false, projects: () => { asked += 1; return answer(); } });
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  cleanup();

  // Overleaf takes its time over the second listing.
  later();
  let arrive: (list: unknown) => void = () => undefined;
  answer = () => new Promise((resolve) => { arrive = resolve; });
  open();
  const kept = await screen.findByRole<HTMLInputElement>('radio', { name: /Thesis, chapter 3/ });
  assert.equal(asked, 2, 'the list on screen is the one already read, while Overleaf is asked again');
  assert.equal(screen.queryByText('Loading your Overleaf projects…'), null);
  fireEvent.click(kept);
  assert.equal(screen.getByRole('button', { name: 'Link and open' }).getAttribute('aria-disabled'), 'false');

  arrive([{ id: 'p2', name: 'Survey draft', accessLevel: 'readAndWrite' }]);
  await screen.findByRole('radio', { name: /Survey draft/ });
  assert.equal(screen.queryByRole('radio', { name: /Thesis, chapter 3/ }), null, 'the new listing replaces the old one');
  assert.equal(screen.getByRole('button', { name: 'Link and open' }).getAttribute('aria-disabled'), 'true', 'a project that is gone is no longer chosen');
  assert.equal(screen.getByRole('status').textContent, 'The project you chose is no longer in your Overleaf account.');
});

test('a project chosen on an earlier visit is not chosen, nor missed, on the next', async t => {
  let answer: unknown[] = [{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }];
  const later = laterVisits(t);
  const { open, reopen } = await overleafApp(t, { connected: true, windowOpen: false, projects: async () => answer });
  const view = open();
  fireEvent.click(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
  later();
  answer = [{ id: 'p2', name: 'Survey draft', accessLevel: 'owner' }];
  reopen(view);
  await screen.findByRole('radio', { name: /Survey draft/ });
  assert.equal(screen.getByRole('status').textContent, '', 'nothing is said about a choice from another visit');
  assert.equal(screen.getByRole('button', { name: 'Link and open' }).getAttribute('aria-disabled'), 'true');
});

test('a listing read a moment ago serves the dialog without asking Overleaf again', async t => {
  let asked = 0;
  const { open } = await overleafApp(t, { connected: true, windowOpen: false, projects: async () => { asked += 1; return [{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]; } });
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  cleanup();
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  await screen.findByRole('button', { name: 'Link and open' });
  assert.equal(asked, 1);
});

test('a listing read again keeps each row where the reader saw it, with new projects after them', async t => {
  const first = [{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }, { id: 'p2', name: 'Survey draft', accessLevel: 'owner' }];
  let answer: unknown[] = first;
  const later = laterVisits(t);
  const { open } = await overleafApp(t, { connected: true, windowOpen: false, projects: async () => answer });
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  cleanup();

  // The reader edited the survey on Overleaf and started a poster: Overleaf now lists both first.
  later();
  answer = [{ id: 'p3', name: 'Poster', accessLevel: 'owner' }, first[1], first[0]];
  open();
  await screen.findByRole('radio', { name: /Poster/ });
  assert.deepEqual(screen.getAllByRole('radio').map(radio => radio.closest('label')?.textContent), ['Thesis, chapter 3Owner', 'Survey draftOwner', 'PosterOwner']);
});

test('a list that cannot be read again gives way to the reason, not to the old list', async t => {
  let answer = (): Promise<unknown> => Promise.resolve([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]);
  const later = laterVisits(t);
  const { open } = await overleafApp(t, { connected: true, windowOpen: false, projects: () => answer() });
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  cleanup();

  later();
  answer = () => Promise.reject('Overleaf did not return your projects.');
  open();
  assert.equal((await screen.findByRole('alert')).textContent, 'Overleaf did not return your projects.');
  assert.equal(screen.queryByRole('radio'), null);
  cleanup();

  // The failed listing left nothing behind: the next visit waits for Overleaf.
  let arrive: (list: unknown) => void = () => undefined;
  answer = () => new Promise((resolve) => { arrive = resolve; });
  open();
  await screen.findByText('Loading your Overleaf projects…');
  assert.equal(screen.queryByRole('radio'), null);
  arrive([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]);
  assert.ok(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
});

test('after an Overleaf sign-out the next account is not shown the last one’s projects', async t => {
  const session = { connected: true, windowOpen: false, projects: (): Promise<unknown> => Promise.resolve([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]) };
  const { open, signOut } = await overleafApp(t, session);
  open();
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  cleanup();

  await signOut();
  // Someone signs in through the Overleaf window; their projects have not arrived yet.
  session.connected = true;
  session.projects = () => new Promise(() => undefined);
  open();
  await screen.findByText('Loading your Overleaf projects…');
  assert.equal(screen.queryByRole('radio'), null);
});

test('an account on its way out of Overleaf offers no project to link', async t => {
  let leave: () => void = () => undefined;
  const session = { connected: true, windowOpen: false, logout: () => new Promise<void>((resolve) => { leave = resolve; }) };
  const { open } = await overleafApp(t, session);
  open();
  fireEvent.click(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await screen.findByRole('button', { name: 'Signing out…' });
  assert.equal(screen.queryByRole('radio'), null);
  assert.equal(screen.queryByRole('button', { name: 'Link and open' }), null);
  leave();
  await screen.findByRole('button', { name: 'Sign in' });
});

test('a list read for an account that left PaperTok meanwhile is not kept, and is asked for again', async t => {
  const arrivals: ((list: unknown) => void)[] = [];
  const { open, accountChanged } = await overleafApp(t, { connected: true, windowOpen: false, projects: () => new Promise((resolve) => { arrivals.push(resolve); }) });
  open();
  await screen.findByRole('button', { name: 'Sign out' });
  await waitFor(() => assert.equal(arrivals.length, 1));
  // The account signs out of PaperTok and back in, and opens the dialog while Overleaf still answers the first read.
  cleanup();
  accountChanged();
  open();
  await screen.findByText('Loading your Overleaf projects…');
  assert.equal(arrivals.length, 1);
  arrivals[0]?.([{ id: 'p0', name: 'Read before the change', accessLevel: 'owner' }]);
  await waitFor(() => assert.equal(arrivals.length, 2));
  assert.equal(screen.queryByRole('radio'), null);
  arrivals[1]?.([{ id: 'p1', name: 'Thesis, chapter 3', accessLevel: 'owner' }]);
  assert.ok(await screen.findByRole('radio', { name: /Thesis, chapter 3/ }));
});

test('choosing a project does not say an earlier sign-in again', async t => {
  const session = { connected: false, windowOpen: false };
  const { open } = await overleafApp(t, session);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  session.connected = true;
  const project = await screen.findByRole('radio', { name: /Thesis, chapter 3/ }, NEXT_ANSWER);
  assert.equal(notices('Signed in to Overleaf as ada@example.org.').length, 1);
  fireEvent.click(project);
  fireEvent.click(project);
  assert.equal(screen.getByRole('status').textContent, 'No project chosen.');
  fireEvent.click(project);
  assert.equal(screen.getByRole('status').textContent, '');
});

test('choosing a project leaves an error about the account in place', async t => {
  const { open } = await overleafApp(t, { connected: true, windowOpen: false, logout: () => Promise.reject('Overleaf did not answer.') });
  open();
  const project = await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await waitFor(() => assert.equal(notices('Overleaf did not answer.').length, 1));
  assert.equal(screen.queryByRole('alert'), null);
  fireEvent.click(project);
  assert.equal(notices('Overleaf did not answer.').length, 1);
});

test('a double-click chooses a project once: its second click does not take the choice back', async t => {
  const { open } = await overleafApp(t, { connected: true, windowOpen: false });
  open();
  const project = await screen.findByRole<HTMLInputElement>('radio', { name: /Thesis, chapter 3/ });
  fireEvent.click(project, { detail: 1 });
  fireEvent.click(project, { detail: 2 });
  assert.equal(project.checked, true);
  assert.equal(screen.getByRole('button', { name: 'Link and open' }).getAttribute('aria-disabled'), 'false');
  // On the chosen project it is one click too: the choice is taken back and stays so.
  fireEvent.click(project, { detail: 1 });
  fireEvent.click(project, { detail: 2 });
  assert.equal(project.checked, false);
});

test('signing out of Overleaf says so and offers Sign in again', async t => {
  const session = { connected: true, windowOpen: false };
  const { open } = await overleafApp(t, session);
  open();
  const signOut = await screen.findByRole('button', { name: 'Sign out' });
  await screen.findByRole('radio', { name: /Thesis, chapter 3/ });
  signOut.focus();
  fireEvent.click(signOut);
  assert.ok(document.activeElement === await screen.findByRole('button', { name: 'Sign in' }), 'the keyboard stays on the account button');
  assert.equal(notices('Signed out of Overleaf.').length, 1);
  assert.equal(screen.queryByText('Signed out of Overleaf.'), null);
  assert.equal(screen.queryByRole('radio'), null, 'the signed-out account lists no projects');
});

test('an account that could not be read says why and still offers Sign in', async t => {
  const session = { connected: false, windowOpen: false, unreadable: true };
  const { open } = await overleafApp(t, session);
  open();
  assert.equal((await screen.findByRole('alert')).textContent, 'The Overleaf session on this Mac could not be read.');
  assert.ok(screen.getByRole('button', { name: 'Sign in' }));
});

test('the dialog mounted closed under the editor asks the Mac app nothing', async t => {
  const { calls, mountClosed } = await overleafApp(t, { connected: true, windowOpen: false });
  mountClosed();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(calls.filter(command => command.startsWith('editor_overleaf')), []);
});
