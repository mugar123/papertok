import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test, type TestContext } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadAgentProjectsWindow } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { AgentProjectDocuments, AgentThreadSummary } from '../../models/agent-bridge.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

let app: Awaited<ReturnType<typeof loadAgentProjectsWindow>>;
before(async () => {
  app = await loadAgentProjectsWindow();
});
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); });

const thesisChats: AgentThreadSummary[] = [
  { id: 't1', title: 'Where attention came from', agent: 'claude', updatedAt: '2026-11-25T10:00:00Z' },
  { id: 't2', title: 'Five similar papers', agent: 'codex', updatedAt: '2026-11-24T10:00:00Z' },
];
const looseChats: AgentThreadSummary[] = [{ id: 'n1', title: 'A question about entropy', agent: 'claude', updatedAt: '2026-11-20T10:00:00Z' }];
const listing: AgentProjectDocuments = {
  directory: '/Users/ada/Library/Application Support/app.papertok/agent/u/projects/thesis',
  documents: [{ name: 'report.pdf', kind: 'file', bytes: 2_400_000, modifiedAt: '2026-11-25T10:00:00Z' }],
};

/** A session as the provider hands it, on Thesis, with nothing running; it records what the window asks of it. */
function fakeSession(patch: Partial<AgentSessionValue> = {}) {
  const calls: string[] = [];
  const session: AgentSessionValue = {
    agents: { status: 'ready', list: [] },
    settings: { panelWidth: 400, defaultAgent: null, enabledAgents: { claude: true, codex: true, antigravity: true }, models: {}, permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true }, binaryOverrides: {}, lastProjectId: 'thesis' },
    agent: 'claude',
    projects: [
      { id: 'none', name: 'No project', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', editable: false },
      { id: 'thesis', name: 'Thesis', createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z', editable: true },
    ],
    projectId: 'thesis',
    threads: thesisChats,
    chat: { id: 't1', title: 'Where attention came from', messages: [] },
    running: false,
    editingPaperKey: null,
    runningElsewhere: null,
    announcement: { text: '', n: 0 },
    readerOffer: null,
    answerReaderOffer() {},
    askAgentAboutOffer() {},
    cancelReaderOffer() {},
    readerChanges: [],
    reportReaderSelection() {},
    reportReaderChange() {},
    reportReaderShowFailure() {},
    updateReaderChange() {},
    attachReaderChanges: () => () => {},
    readerOfferShown() {},
    goToReaderChange() {},
    undoReaderChange() {},
    send() {},
    stop() {},
    newChat() { calls.push('newChat'); },
    showBeside() {},
    openChat: () => Promise.resolve(),
    openChatIn: (projectId, threadId) => { calls.push(`openChatIn ${projectId} ${threadId}`); return Promise.resolve(); },
    readThreads: projectId => Promise.resolve(projectId === 'none' ? looseChats : thesisChats),
    readChat: (projectId, threadId) => { calls.push(`readChat ${projectId} ${threadId}`); return Promise.resolve(null); },
    renameChat: (projectId, threadId, title) => { calls.push(`renameChat ${projectId} ${threadId} ${title}`); return Promise.resolve(); },
    chooseProject(projectId) { calls.push(`chooseProject ${projectId}`); },
    createProject: () => Promise.reject(new Error('unused')),
    renameProject: (projectId, name) => { calls.push(`renameProject ${projectId} ${name}`); return Promise.resolve(); },
    deleteProject: () => Promise.resolve(),
    readProjectNotes: () => Promise.resolve('Prefer primary sources.'),
    saveProjectNotes: () => Promise.resolve(),
    revealProject: () => Promise.resolve(),
    listProjectDocuments: () => Promise.resolve(listing),
    addProjectDocuments: () => Promise.reject(new Error('unused')),
    removeProjectDocument: () => Promise.reject(new Error('unused')),
    chooseAgent() {},
    chooseModel() {},
    checkAgents() {},
    markUndone() {},
    markHighlightsUndone() {},
    removeList: () => Promise.resolve({}), markRestored: () => {}, redoAnnotations: () => Promise.resolve(null), restoreList: () => Promise.resolve(),
    setPanelWidth() {},
    attachReader: () => () => {},
    undoAnnotations: () => Promise.resolve({ removed: [] }),
    revealAnnotation: () => null,
    ...patch,
  };
  return { session, calls };
}

/** Opens the window and lets it arrive: it opens on the frame after it mounts, and reads its project's folder. */
async function openWindow(session: AgentSessionValue) {
  let closed = 0;
  render(createElement(app.ProjectsWindow, { session, locale: 'en', finalFocus: { current: null }, onClosed: () => { closed += 1; } }));
  await act(() => new Promise(resolve => setTimeout(resolve, 40)));
  return { dialog: screen.getByRole('dialog', { name: 'Projects' }), closed: () => closed };
}

function desktop(t: TestContext, child: ReactNode) {
  const copied: string[] = [];
  mockDesktop(() => {});
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  t.after(() => {
    cleanup();
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
  });
  render(createElement(app.DesktopNavigationContext, { value: new DesktopNavigation(history) }, createElement(app.DesktopPageMenu, null, child)));
  return copied;
}

const menuClosed = () => waitFor(() => assert.equal(screen.queryByRole('menu'), null));

test('project and chat menus support Control-click and keyboard rename while an answer blocks opening the chat', async t => {
  const { session, calls } = fakeSession({ running: true, revealProject: async id => { calls.push(id); } });
  const copied = desktop(t, createElement(app.ProjectsWindow, { session, locale: 'en', finalFocus: { current: null }, onClosed() {} }));
  const dialog = await screen.findByRole('dialog', { name: 'Projects' });
  const rail = within(dialog).getByRole('button', { name: 'Thesis, open in the chat panel' });
  fireEvent.contextMenu(rail, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Show in Finder' }));
  await menuClosed();
  assert.deepEqual(calls, ['thesis']);
  const chat = await within(dialog).findByRole('button', { name: /^Five similar papers/ });
  chat.focus();
  fireEvent.click(chat, { detail: 1, ctrlKey: true });
  const menu = await screen.findByRole('menu', { name: 'Chat actions' });
  assert.ok(dialog.contains(menu));
  assert.equal(within(menu).getByRole('menuitem', { name: 'Open chat' }).getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(menu, { key: 'o', metaKey: true });
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await menuClosed();
  assert.deepEqual(copied, ['Five similar papers']);
  assert.equal(document.activeElement, chat);
  fireEvent.keyDown(chat, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'e', metaKey: true });
  await menuClosed();
  const input = screen.getByRole('textbox', { name: 'Rename chat' });
  assert.equal(document.activeElement, input);
  fireEvent.change(input, { target: { value: 'Recommended' } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  assert.deepEqual(calls, ['thesis', 'renameChat thesis t2 Recommended']);
});

test('renaming from the rail edits the requested project without switching the chat panel', async t => {
  const { session, calls } = fakeSession();
  const draft = { ...session.projects[1], id: 'draft', name: 'Draft' };
  desktop(t, createElement(app.ProjectsWindow, {
    session: { ...session, projects: [...session.projects, draft] }, locale: 'en', finalFocus: { current: null }, onClosed() {},
  }));
  const row = await screen.findByRole('button', { name: 'Draft' });
  fireEvent.contextMenu(row, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename project' }));
  await menuClosed();
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename project' });
  assert.equal(document.activeElement, field);
  assert.equal(field.value, 'Draft');
  fireEvent.change(field, { target: { value: 'Survey' } });
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
  assert.deepEqual(calls, ['renameProject draft Survey']);
});

test('document menus copy the file name and move only the project copy to the Trash', async t => {
  let finish!: (value: AgentProjectDocuments) => void;
  const removing = new Promise<AgentProjectDocuments>(resolve => { finish = resolve; });
  const { session, calls } = fakeSession({ removeProjectDocument: (id, name) => {
    calls.push(id + '/' + name);
    return removing;
  } });
  const copied = desktop(t, createElement(app.ProjectsWindow, { session, locale: 'en', finalFocus: { current: null }, onClosed() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: /^Documents/ }));
  const file = await screen.findByText('report.pdf');
  fireEvent.contextMenu(file, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy file name' }));
  await menuClosed();
  assert.deepEqual(copied, ['report.pdf']);
  const trash = screen.getByRole('button', { name: 'Move report.pdf to the Trash' });
  trash.focus();
  fireEvent.keyDown(trash, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Document actions' }), { key: 'Backspace', metaKey: true });
  await menuClosed();
  fireEvent.contextMenu(file, { button: 2 });
  const move = await screen.findByRole('menuitem', { name: 'Move to the Trash' });
  assert.equal(move.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(move, { key: 'Backspace', metaKey: true });
  fireEvent.keyDown(move, { key: 'Escape' });
  await menuClosed();
  await act(async () => { finish({ ...listing, documents: [] }); });
  assert.deepEqual(calls, ['thesis/report.pdf']);
  assert.equal(screen.queryByText('report.pdf'), null);
  assert.equal(document.activeElement, screen.getByRole('button', { name: /Add files/ }));
});

test('Settings project menus protect the fixed project and keep the deletion confirmation', async t => {
  const { session, calls } = fakeSession({ deleteProject: async id => { calls.push(id); } });
  const copied = desktop(t, createElement(MemoryRouter, null,
    createElement(app.AuthContext, { value: { user: { uid: 'ada' } } },
      createElement(app.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
        createElement(app.AgentSessionContext, { value: session }, createElement(app.AgentsSettingsPage))))));
  fireEvent.contextMenu(screen.getByRole('heading', { name: 'No project' }), { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Project actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: /Delete|Rename/ }), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy project name' }));
  await menuClosed();
  assert.deepEqual(copied, ['No project']);
  const button = screen.getByRole('button', { name: 'Delete Thesis' });
  fireEvent.contextMenu(screen.getByRole('heading', { name: 'Thesis' }), { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Backspace', metaKey: true });
  const confirm = await screen.findByRole('alertdialog', { name: 'Delete “Thesis”?' });
  assert.deepEqual(calls, []);
  fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.ok(document.activeElement === button));
  assert.deepEqual(calls, []);
});

test('an editable project shows its folder, its chats, notes and documents as tabs, and No project its chats alone', async () => {
  const { session } = fakeSession();
  const { dialog } = await openWindow(session);
  const thesisRow = within(dialog).getByRole('button', { name: 'Thesis, open in the chat panel' });
  assert.equal(thesisRow.getAttribute('aria-current'), 'true');
  assert.ok(within(dialog).getByText('~/Library/Application Support/app.papertok/agent/u/projects/thesis'));

  const tabs = within(dialog).getAllByRole('tab').map(tab => tab.textContent);
  assert.deepEqual(tabs, ['Chats2', 'Notes', 'Documents1']);
  const chats = within(dialog).getByRole('list', { name: 'Chats' });
  assert.deepEqual(within(chats).getAllByRole('button', { name: /^Rename / }).map(button => button.getAttribute('aria-label')), ['Rename Where attention came from', 'Rename Five similar papers']);
  assert.ok(within(chats).getByText('Open'), 'the panel’s open chat says so');

  fireEvent.click(within(dialog).getByRole('button', { name: 'No project' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.equal(within(dialog).queryByRole('tablist'), null);
  assert.equal(within(dialog).queryByRole('button', { name: /^Rename project/ }), null, 'No project keeps its name');
  assert.equal(within(dialog).queryByText(/^~\//), null);
  assert.deepEqual(within(within(dialog).getByRole('list', { name: 'Chats' })).getAllByText(/entropy/).map(node => node.textContent), ['A question about entropy']);
});

test('a chat of another project opens there and the window closes', async () => {
  const { session, calls } = fakeSession();
  const view = await openWindow(session);
  fireEvent.click(within(view.dialog).getByRole('button', { name: 'No project' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  fireEvent.click(within(view.dialog).getByRole('button', { name: /^A question about entropy/ }));
  assert.deepEqual(calls, ['openChatIn none n1']);
  await act(() => new Promise(resolve => setTimeout(resolve, 200)));
  assert.equal(view.closed(), 1);
});

test('while a turn runs no chat opens, but a chat can still be renamed', async () => {
  const { session, calls } = fakeSession({ running: true });
  const { dialog } = await openWindow(session);
  const row = within(dialog).getByRole('button', { name: /^Five similar papers/ });
  assert.equal(row.getAttribute('aria-disabled'), 'true');
  assert.equal(row.title, 'Stop the answer first');
  fireEvent.click(row);
  assert.equal(within(dialog).getByRole('button', { name: 'New chat' }).getAttribute('aria-disabled'), 'true');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Rename Five similar papers' }));
  const input = within(dialog).getByRole('textbox', { name: 'Rename chat' });
  fireEvent.change(input, { target: { value: 'Similar papers, shortlist' } });
  await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
  assert.deepEqual(calls, ['renameChat thesis t2 Similar papers, shortlist']);
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Chat renamed'));
  assert.ok(document.activeElement === within(dialog).getByRole('button', { name: 'Rename Five similar papers' }), 'focus goes back to the row’s pencil');
});

test('while an answer runs in a chat off the panel’s screen, the panel’s project opens chats and starts one, and another project says why it waits', async () => {
  const { session, calls } = fakeSession({ running: true, runningElsewhere: 't2' });
  const { dialog } = await openWindow(session);
  const answering = within(dialog).getByRole('button', { name: /^Five similar papers/ });
  assert.equal(answering.getAttribute('aria-disabled'), null);
  assert.equal(answering.title, '');
  assert.notEqual(within(dialog).getByRole('button', { name: 'New chat' }).getAttribute('aria-disabled'), 'true');
  fireEvent.click(answering);
  assert.deepEqual(calls, ['openChatIn thesis t2']);

  // The panel cannot move to another project until that answer ends.
  const other = fakeSession({ running: true, runningElsewhere: 't2' });
  cleanup();
  const elsewhere = await openWindow(other.session);
  fireEvent.click(within(elsewhere.dialog).getByRole('button', { name: 'No project' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  const row = within(elsewhere.dialog).getByRole('button', { name: /^A question about entropy/ });
  assert.equal(row.getAttribute('aria-disabled'), 'true');
  assert.equal(row.title, 'Codex is answering in another chat');
  fireEvent.click(row);
  const start = within(elsewhere.dialog).getByRole('button', { name: 'New chat' });
  assert.equal(start.getAttribute('aria-disabled'), 'true');
  assert.equal(start.title, 'Codex is answering in another chat');
  assert.deepEqual(other.calls, []);
});

test('Escape in the project’s name field cancels the rename and leaves the window open', async () => {
  const { session, calls } = fakeSession();
  const view = await openWindow(session);
  fireEvent.click(within(view.dialog).getByRole('button', { name: 'Rename project' }));
  const input = within(view.dialog).getByRole('textbox', { name: 'Rename project' });
  fireEvent.change(input, { target: { value: 'Dissertation' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  await act(() => new Promise(resolve => setTimeout(resolve, 40)));
  assert.ok(screen.getByRole('dialog', { name: 'Projects' }));
  assert.equal(view.closed(), 0);
  assert.deepEqual(calls, []);
  assert.ok(within(view.dialog).getByRole('button', { name: 'Rename project: Thesis' }));
});

test('copying a project path reports success or a manual fallback in the notifications', async t => {
  const { session } = fakeSession();
  const { dialog } = await openWindow(session);
  const copy = within(dialog).getByRole('button', { name: 'Copy path' });
  let copied = '';
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    async writeText(text: string) { copied = text; },
  } });
  t.after(() => { Reflect.deleteProperty(navigator, 'clipboard'); });
  await act(async () => { fireEvent.click(copy); });
  assert.equal(copied, listing.directory);
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Path copied'));
  Reflect.deleteProperty(navigator, 'clipboard');
  await act(async () => { fireEvent.click(copy); });
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && notice.title === 'The path could not be copied. Select it and copy it by hand.'));
  assert.ok(within(dialog).getByText('~/Library/Application Support/app.papertok/agent/u/projects/thesis'));
});

test('a folder added to the documents is listed and announced, and one too large is refused in words', async () => {
  const added = { ...listing, documents: [...listing.documents, { name: 'Thesis', kind: 'folder' as const, bytes: 8_100_000, files: 12, modifiedAt: '2026-11-26T10:00:00Z' }], cancelled: false, added: ['Thesis'], skipped: 2 };
  let answer: () => Promise<typeof added> = () => Promise.resolve(added);
  const { session } = fakeSession({ addProjectDocuments: () => answer() });
  const { dialog } = await openWindow(session);
  fireEvent.click(within(dialog).getByRole('tab', { name: /^Documents/ }));
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add folder…' })); });
  const rows = within(dialog).getByRole('list', { name: 'Documents' });
  assert.ok(within(rows).getByText('12 files · 8.1 MB'));
  assert.ok(within(rows).getByRole('button', { name: 'Move Thesis to the Trash' }));
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Added the folder Thesis. Hidden files and links were left out.'));
  assert.equal(within(dialog).queryByText(/Added the folder/), null);

  answer = () => Promise.reject('agent/too-large');
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add files…' })); });
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && notice.title === 'That is too much to add at once. Add at most 1,000 files and 500 MB at a time.'));
  assert.equal(within(dialog).queryByRole('alert'), null);
});

test('documents added to a project the reader has left do not blank the project on view', async () => {
  const lab: AgentProjectDocuments = { directory: '/Users/ada/lab', documents: [{ name: 'protocol.md', kind: 'file', bytes: 1200, modifiedAt: '2026-11-25T10:00:00Z' }] };
  let finish = () => {};
  const { session } = fakeSession({
    projects: [...fakeSession().session.projects, { id: 'lab', name: 'Lab', createdAt: '2026-11-21T00:00:00Z', updatedAt: '2026-11-21T00:00:00Z', editable: true }],
    listProjectDocuments: projectId => Promise.resolve(projectId === 'lab' ? lab : listing),
    addProjectDocuments: () => new Promise((resolve) => {
      finish = () => resolve({ ...listing, cancelled: false, added: ['notes.md'], skipped: 0, documents: [...listing.documents, { name: 'notes.md', kind: 'file', bytes: 900, modifiedAt: '2026-11-26T10:00:00Z' }] });
    }),
  });
  const { dialog } = await openWindow(session);
  fireEvent.click(within(dialog).getByRole('tab', { name: /^Documents/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Add files…' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Lab' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.ok(within(within(dialog).getByRole('list', { name: 'Documents' })).getByText('protocol.md'));

  await act(async () => { finish(); });
  const rows = within(dialog).getByRole('list', { name: 'Documents' });
  assert.deepEqual(within(rows).getAllByRole('button', { name: /to the Trash$/ }).map(button => button.getAttribute('aria-label')), ['Move protocol.md to the Trash']);
  assert.equal(within(dialog).getByRole('tab', { name: /^Documents/ }).textContent, 'Documents1');
});

test('the chats of the panel’s project that cannot be read say so and can be read again', async () => {
  let refuse = true;
  const { session } = fakeSession({ readThreads: () => (refuse ? Promise.reject(new Error('agent/storage-failed')) : Promise.resolve(thesisChats)) });
  const { dialog } = await openWindow(session);
  assert.ok(within(dialog).getByText('The chats could not be read.'));
  assert.equal(within(dialog).queryByText('No chats in this project yet.'), null);

  refuse = false;
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' })); });
  const chats = within(dialog).getByRole('list', { name: 'Chats' });
  assert.equal(within(chats).getAllByRole('button', { name: /^Rename / }).length, 2);
  assert.equal(within(dialog).queryByText('The chats could not be read.'), null);
});

test('the open chat’s row shows the title it was given while its turn runs', async () => {
  const { session } = fakeSession({ running: true, chat: { id: 't1', title: 'Attention, origins', messages: [] } });
  const { dialog } = await openWindow(session);
  const chats = within(dialog).getByRole('list', { name: 'Chats' });
  assert.ok(within(chats).getByRole('button', { name: 'Rename Attention, origins' }));
});

/** The chat `n1` as it is stored: a question, and an answer that made a list and names a paper. */
const storedChat = {
  id: 'n1',
  title: 'A question about entropy',
  messages: [
    { role: 'user' as const, id: 'm1', text: 'What is entropy here?', at: '2026-11-20T10:00:00Z' },
    {
      role: 'agent' as const,
      id: 'm2',
      agent: 'claude' as const,
      at: '2026-11-20T10:00:05Z',
      status: 'completed' as const,
      parts: [
        { type: 'text' as const, text: 'It counts the microstates. See [Attention Is All You Need](https://papertok.app/paper/arxiv:1706.03762).' },
        {
          type: 'tool' as const, id: 'c1', server: 'papertok', tool: 'create_list', state: 'done' as const, startedAt: 1, ms: 300,
          result: JSON.stringify({ list: { id: 'abc123', url: 'https://papertok.app/lists/abc123', name: 'Entropy reading', paperCount: 2 } }),
        },
      ],
    },
  ],
};

/** The window as Settings opens it: on one project, with no chat panel on screen. */
async function openFromSettings(session: AgentSessionValue, initialProjectId: string) {
  const left: Array<[string, Record<string, unknown> | undefined]> = [];
  render(createElement(app.ProjectsWindow, { session, locale: 'en', initialProjectId, finalFocus: { current: null }, onLeaveTo: (path, state) => { left.push([path, state]); }, onClosed() {} }));
  await act(() => new Promise(resolve => setTimeout(resolve, 40)));
  return { dialog: screen.getByRole('dialog', { name: 'Projects' }), left };
}

test('chat menus in Settings open conversations and their lists without allowing Undo', async t => {
  const { session } = fakeSession({ running: true, readChat: async () => storedChat });
  const left: string[] = [];
  desktop(t, createElement(app.ProjectsWindow, {
    session, locale: 'en', initialProjectId: 'none', finalFocus: { current: null },
    onLeaveTo: path => { left.push(path); }, onClosed() {},
  }));
  const chat = await screen.findByRole('button', { name: /^A question about entropy/ });
  fireEvent.click(chat, { detail: 1, ctrlKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open chat' }));
  const card = await screen.findByRole('group', { name: 'Entropy reading' });
  fireEvent.contextMenu(card, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'List actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: /Undo/ }), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Open list' }));
  await menuClosed();
  await waitFor(() => assert.deepEqual(left, ['/lists/abc123']));
  assert.ok(!screen.queryByRole('dialog', { name: 'Projects' }));
});

test('opened from Settings on a project, a chat opens in the window to be read and the panel does not move', async () => {
  const { session, calls } = fakeSession({ running: true, readChat: (projectId, threadId) => { calls.push(`readChat ${projectId} ${threadId}`); return Promise.resolve(storedChat); } });
  const { dialog, left } = await openFromSettings(session, 'none');
  assert.equal(within(dialog).getByRole('button', { name: 'No project' }).getAttribute('aria-current'), 'true', 'it opens on the project asked for, not the panel’s');
  assert.equal(within(dialog).queryByRole('button', { name: 'New chat' }), null);
  assert.equal(within(dialog).queryByText('Current'), null);

  const row = within(dialog).getByRole('button', { name: /^A question about entropy/ });
  assert.equal(row.getAttribute('aria-disabled'), null, 'reading a chat does not wait for the panel’s answer');
  fireEvent.click(row);
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.deepEqual(calls, ['readChat none n1']);
  assert.ok(document.activeElement === within(dialog).getByRole('button', { name: 'Chats' }));
  assert.ok(within(dialog).getByText('Chat opened: A question about entropy.'), 'the chat is named for a screen reader, since focus is on the way back');
  assert.ok(within(dialog).getByRole('heading', { name: 'A question about entropy' }));
  const conversation = within(dialog).getByRole('group', { name: 'Conversation' });
  assert.ok(within(conversation).getByText('What is entropy here?'));
  assert.ok(within(conversation).getByText(/It counts the microstates/));
  assert.equal(within(conversation).queryByRole('button', { name: /^Undo/ }), null, 'nothing is undone from a chat that is only read');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Chats' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.equal(within(dialog).queryByRole('group', { name: 'Conversation' }), null);
  assert.ok(document.activeElement === within(dialog).getByRole('button', { name: /^A question about entropy/ }), 'focus goes back to the chat’s row');
  assert.deepEqual(calls, ['readChat none n1'], 'the panel was never asked to open or start a chat');
  assert.deepEqual(left, []);
});

for (const item of ['list', 'paper']) {
  test(`leaving an archived chat for a ${item} closes Projects before navigation`, async () => {
    const { session } = fakeSession({ readChat: async () => storedChat });
    const { dialog, left } = await openFromSettings(session, 'none');
    fireEvent.click(within(dialog).getByRole('button', { name: /^A question about entropy/ }));
    const conversation = await within(dialog).findByRole('group', { name: 'Conversation' });
    fireEvent.click(item === 'list'
      ? within(within(conversation).getByRole('group', { name: 'Entropy reading' })).getByRole('button', { name: 'Entropy reading' })
      : within(conversation).getByRole('link', { name: /Attention Is All You Need/ }));
    await waitFor(() => assert.equal(left.length, 1));
    assert.ok(!screen.queryByRole('dialog', { name: 'Projects' }));
    if (item === 'list') {
      assert.equal(left[0][0], '/lists/abc123');
      const opened = left[0][1]?.openedWrite as { kind?: string; id?: string; name?: string } | undefined;
      assert.deepEqual([opened?.kind, opened?.id, opened?.name], ['list', 'abc123', 'Entropy reading'], 'the list’s page is told what the chat made');
    } else {
      assert.match(left[0][0], /^\/paper\//);
    }
  });
}

test('a chat that is no longer on this Mac, or cannot be read, says so in the window', async () => {
  let fail = true;
  const { session } = fakeSession({ readChat: () => (fail ? Promise.reject(new Error('refused')) : Promise.resolve(null)) });
  const { dialog } = await openFromSettings(session, 'none');
  fireEvent.click(within(dialog).getByRole('button', { name: /^A question about entropy/ }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.ok(within(dialog).getByText('The chat could not be read.'));
  fail = false;
  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));
  assert.ok(within(dialog).getByText('That chat is no longer on this Mac.'));
});
