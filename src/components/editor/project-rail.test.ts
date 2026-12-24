import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import { loadProjectRail } from '../../../tests/dom/component-modules.ts';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { AgentThreadSummary } from '../../models/agent-bridge.ts';
import type { EditorProject } from '../../models/latex-editor.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

const PAPER = 'arxiv:2401.00001';
const FOLDER = '/Users/ada/Library/Application Support/app.papertok.desktop/editor/aa11/bb22';
const project: EditorProject = {
  id: 'p1', rootFile: 'main.tex', source: 'arxiv',
  files: [{ path: 'main.tex', size: 120, kind: 'text' }, { path: 'refs.bib', size: 40, kind: 'text' }],
};
const chats: AgentThreadSummary[] = [
  { id: 't1', title: 'Check the bound in Lemma 2', agent: 'claude', updatedAt: '2026-11-25T10:00:00Z', paperKey: PAPER },
  { id: 't2', title: 'Tighten the abstract', agent: 'codex', updatedAt: '2026-11-24T10:00:00Z', paperKey: PAPER },
  { id: 't3', title: 'About another paper', agent: 'claude', updatedAt: '2026-11-23T10:00:00Z', paperKey: 'arxiv:2402.00002' },
];

let app: Awaited<ReturnType<typeof loadProjectRail>>;
/** What the rail asked of the Mac app, by command. */
let native: string[] = [];
let revealRefused = false;
before(async () => {
  mockDesktop((command: string) => {
    native.push(command);
    if (command === 'editor_folder') return Promise.resolve(FOLDER);
    if (command === 'editor_reveal') return revealRefused ? Promise.reject('The source folder could not be shown in Finder.') : Promise.resolve(null);
    return command === 'editor_set_account' ? Promise.resolve(null) : Promise.reject(`No stand-in for ${command}`);
  });
  app = await loadProjectRail();
  await app.latexEditor.setAccount('reader');
});
after(async () => {
  await app.close();
  Reflect.deleteProperty(globalThis, 'paperTokDesktop');
});
afterEach(() => {
  cleanup();
  native = [];
  revealRefused = false;
});

/** A session on the Thesis project, with nothing running; it records what the rail asks of it. */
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
    threads: chats,
    chat: { id: 't1', title: 'Check the bound in Lemma 2', messages: [] },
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
    showBeside(paperKey) { calls.push(`showBeside ${paperKey}`); },
    openChat: (threadId) => { calls.push(`openChat ${threadId}`); return Promise.resolve(); },
    openChatIn: (projectId, threadId) => { calls.push(`openChatIn ${projectId} ${threadId}`); return Promise.resolve(); },
    readThreads: () => Promise.resolve(chats),
    readChat: () => Promise.resolve(null),
    renameChat: () => Promise.resolve(),
    chooseProject(projectId) { calls.push(`chooseProject ${projectId}`); },
    createProject: () => Promise.reject(new Error('unused')),
    renameProject: () => Promise.resolve(),
    deleteProject: () => Promise.resolve(),
    readProjectNotes: () => Promise.resolve(''),
    saveProjectNotes: () => Promise.resolve(),
    revealProject: () => Promise.resolve(),
    listProjectDocuments: (projectId) => {
      calls.push(`listProjectDocuments ${projectId}`);
      return Promise.resolve({ directory: '/Users/ada/projects/thesis', documents: [
        { name: 'report.pdf', kind: 'file', bytes: 2_400_000, modifiedAt: '2026-11-25T10:00:00Z' },
        { name: 'related-work', kind: 'folder', bytes: 4_100_000, files: 12, modifiedAt: '2026-11-25T10:00:00Z' },
      ] });
    },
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

function mount(session: AgentSessionValue | null, agentOpen = false) {
  const toggles: boolean[] = [];
  const opened: string[] = [];
  const rail = createElement(app.ProjectRail, {
    scope: { uid: 'reader', paperKey: PAPER }, project, open: 'main.tex', unsaved: new Set<string>(),
    onOpen: file => { opened.push(file.path); },
    agent: session ? { id: 'agent', open: agentOpen, instant: false, onToggle: withPointer => { toggles.push(withPointer); } } : null,
  });
  const tree = (value: AgentSessionValue | null) => createElement(app.LanguageProvider, null, createElement(app.AgentSessionContext.Provider, { value }, rail));
  const view = render(tree(session));
  return { toggles, opened, setSession: (next: AgentSessionValue) => view.rerender(tree(next)) };
}

test('without an agent session the rail is the source’s files, and its foot names the folder and shows it in Finder', async () => {
  const { opened } = mount(null);
  assert.ok(screen.getByText('Files'));
  assert.equal(screen.queryByRole('button', { name: /^Project:/ }), null);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Project files' })).getByRole('button', { name: /refs\.bib/ }));
  assert.deepEqual(opened, ['refs.bib']);
  assert.ok(await screen.findByText('~/Library/Application Support/app.papertok.desktop/editor/aa11/bb22'), 'the home folder is written as ~');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show in Finder' })); });
  assert.equal(native.filter(command => command === 'editor_reveal').length, 1);
});

test('a folder Finder would not show says so', async () => {
  revealRefused = true;
  mount(null);
  render(createElement(Toaster));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show in Finder' })); });
  assert.ok(await screen.findByText('The source folder could not be shown in Finder.'));
  toast.dismiss();
});

test('desktop menus act on the requested file, folder or chat and respect a running reply', async t => {
  const copied: string[] = [];
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  t.after(() => {
    cleanup();
    for (const name of ['DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    toast.dismiss();
  });
  const { session, calls } = fakeSession();
  const navigation = new DesktopNavigation(history);
  const opened: string[] = [];
  const rail = createElement(app.ProjectRail, {
    scope: { uid: 'reader', paperKey: PAPER },
    project: { ...project, files: [...project.files, { path: 'sections/results.tex', kind: 'text', size: 120 }] },
    open: 'main.tex', unsaved: new Set<string>(),
    onOpen: file => { opened.push(file.path); },
    agent: { id: 'agent', open: true, instant: false, onToggle() {} },
  });
  const tree = (running: boolean) => createElement(app.DesktopNavigationContext, { value: navigation },
    createElement(app.DesktopPageMenu, null, createElement(app.LanguageProvider, null,
      createElement(app.AgentSessionContext.Provider, { value: { ...session, running } }, rail))));
  const view = render(tree(false));
  const choose = async (name: string) => {
    fireEvent.click(await screen.findByRole('menuitem', { name }));
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  };
  const folder = screen.getByRole('button', { name: 'sections' });
  folder.focus();
  fireEvent.keyDown(folder, { key: 'F10', shiftKey: true });
  await choose('Expand folder');
  assert.equal(folder.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, folder);
  const file = screen.getByText('results.tex');
  fireEvent.contextMenu(file, { button: 2 });
  await choose('Copy relative path');
  assert.deepEqual(copied, ['sections/results.tex']);
  assert.deepEqual(opened, []);
  fireEvent.contextMenu(file, { button: 2 });
  await choose('Open file');
  assert.deepEqual(opened, ['sections/results.tex']);
  fireEvent.contextMenu(file, { button: 2 });
  await choose('Show in Finder');
  assert.equal(native.filter(command => command === 'editor_reveal').length, 1);
  const documentName = await screen.findByText('report.pdf');
  fireEvent.contextMenu(documentName, { button: 2 });
  await choose('Copy file name');
  assert.equal(copied.at(-1), 'report.pdf');
  const documentRow = documentName.closest('li')!;
  documentRow.focus();
  fireEvent.keyDown(documentRow, { key: 'F10', shiftKey: true });
  await choose('Manage documents…');
  const dialog = await screen.findByRole('dialog', { name: 'Projects' });
  assert.equal(within(dialog).getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Projects' }), null));
  assert.equal(document.activeElement, documentRow);
  const chat = screen.getByRole('button', { name: /Tighten the abstract/ });
  fireEvent.contextMenu(chat, { button: 0, ctrlKey: true });
  await choose('Open chat');
  assert.deepEqual(calls.filter(call => call.startsWith('openChat')), ['openChat t2']);
  view.rerender(tree(true));
  fireEvent.keyDown(chat, { key: 'ContextMenu' });
  assert.equal((await screen.findByRole('menuitem', { name: 'Open chat' })).getAttribute('aria-disabled'), 'true');
  await choose('Copy chat title');
  assert.equal(copied.at(-1), 'Tighten the abstract');
  assert.deepEqual(calls.filter(call => call.startsWith('openChat')), ['openChat t2']);
});

test('with a project the rail lists the source, the project’s documents and its chats on this paper alone', async () => {
  const { session } = fakeSession();
  mount(session);
  assert.ok(screen.getByRole('button', { name: 'Project: Thesis' }));
  const documents = (await screen.findByText('report.pdf')).closest('ul');
  assert.deepEqual([...documents?.querySelectorAll('li') ?? []].map(row => row.textContent), ['report.pdf2.4 MB', 'related-work12 files']);
  const chats = screen.getByRole('button', { name: 'Chats on this paper 2' });
  assert.equal(chats.textContent, 'Chats on this paper 2');
  assert.equal(screen.getByRole('button', { name: 'Documents 2' }).textContent, 'Documents 2');
  const section = chats.closest('section');
  assert.ok(section);
  assert.deepEqual(within(section).getAllByRole('listitem').map(row => row.textContent), ['Check the bound in Lemma 2Open', 'Tighten the abstractNov 24'], 'a chat started beside another paper is not listed, and the one on the panel says so');
  assert.ok(within(screen.getByRole('navigation', { name: 'Project files' })).getByRole('button', { name: /main\.tex/ }));
});

test('a chat of the rail opens on the agent’s panel, which is shown when it was closed', async () => {
  const { session, calls } = fakeSession();
  const { toggles } = mount(session);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Tighten the abstract/ }), { detail: 1 }); });
  assert.deepEqual(calls.filter(call => call.startsWith('openChat')), ['openChat t2']);
  assert.deepEqual(toggles, [true], 'the pointer opened it, so its arrival plays');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'New chat on this paper' })); });
  assert.equal(calls.includes('newChat'), true);
});

test('an open panel is not toggled shut by choosing a chat', async () => {
  const { session } = fakeSession();
  const { toggles } = mount(session, true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Tighten the abstract/ })); });
  assert.deepEqual(toggles, []);
});

test('while the chat on the panel is being answered, another chat cannot be opened from the rail', async () => {
  const { session, calls } = fakeSession({ running: true });
  mount(session);
  const row = screen.getByRole('button', { name: /Tighten the abstract/ });
  assert.equal(row.getAttribute('aria-disabled'), 'true');
  assert.equal(row.getAttribute('title'), 'Stop the answer first');
  fireEvent.click(row);
  assert.deepEqual(calls.filter(call => call.startsWith('openChat')), []);
});

test('the picker opens the Projects window on the project’s notes, and looking moves nothing', async () => {
  const { session, calls } = fakeSession();
  const { toggles } = mount(session);
  fireEvent.click(screen.getByRole('button', { name: 'Project: Thesis' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Project notes…' }));
  const notes = await screen.findByRole('dialog', { name: 'Projects' });
  assert.equal(within(notes).getByRole('tab', { name: 'Notes' }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(calls.filter(call => /^(showBeside|openChat|newChat|chooseProject)/.test(call)), [], 'the chat on the panel is as it was');
  assert.deepEqual(toggles, [], 'and the panel stays closed');
});

test('a chat picked in that window is shown on the panel, which the rail first puts beside this paper', async () => {
  const { session, calls } = fakeSession();
  const { toggles } = mount(session);
  fireEvent.click(screen.getByRole('button', { name: 'Project: Thesis' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'All projects…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Projects' });
  await act(async () => { fireEvent.click(await within(dialog).findByRole('button', { name: /^About another paper/ })); });
  assert.deepEqual(calls.filter(call => /^(showBeside|openChatIn)/.test(call)), [`showBeside ${PAPER}`, 'openChatIn thesis t3'], 'beside the paper before the pick, so the session keeps the pick on the panel');
  assert.deepEqual(toggles, [false], 'the panel is there at once, without its travel');
});

test('focus returns to the picker when the window is closed, and goes to the panel’s message field after a pick', async () => {
  const { session } = fakeSession();
  mount(session, true);
  // The panel as the viewer mounts it: its header's buttons come before its message field.
  const panel = document.createElement('aside');
  panel.id = 'agent';
  panel.innerHTML = '<button type="button">Project</button><textarea aria-label="Message"></textarea>';
  document.body.append(panel);
  try {
    const picker = screen.getByRole('button', { name: 'Project: Thesis' });
    const openAll = async () => {
      fireEvent.click(picker);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'All projects…' }));
      return screen.findByRole('dialog', { name: 'Projects' });
    };
    const gone = () => waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Projects' }), null));
    fireEvent.keyDown(await openAll(), { key: 'Escape' });
    await gone();
    assert.equal(document.activeElement, picker);
    const dialog = await openAll();
    await act(async () => { fireEvent.click(await within(dialog).findByRole('button', { name: /^About another paper/ })); });
    await gone();
    assert.equal(document.activeElement, panel.querySelector('textarea'));
  } finally {
    panel.remove();
  }
});

test('with the panel already open, a pick leaves the panel and the paper it is beside as they are', async () => {
  const { session, calls } = fakeSession();
  const { toggles } = mount(session, true);
  fireEvent.click(screen.getByRole('button', { name: 'Project: Thesis' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'All projects…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Projects' });
  await act(async () => { fireEvent.click(await within(dialog).findByRole('button', { name: /^About another paper/ })); });
  assert.deepEqual(calls.filter(call => /^(showBeside|openChatIn)/.test(call)), ['openChatIn thesis t3']);
  assert.deepEqual(toggles, []);
});

test('the + of Documents opens the Projects window on the project’s documents', async () => {
  const { session } = fakeSession();
  mount(session, true);
  await screen.findByText('report.pdf');
  fireEvent.click(screen.getByRole('button', { name: 'Add or remove documents' }));
  const dialog = await screen.findByRole('dialog', { name: 'Projects' });
  assert.equal(within(dialog).getByRole('tab', { name: /^Documents/ }).getAttribute('aria-selected'), 'true');
});

test('the documents are read again when the reader comes to them, and a list that cannot be read again says it may be old', async () => {
  let reads = 0;
  const { session } = fakeSession({
    listProjectDocuments: () => {
      reads += 1;
      return reads === 1
        ? Promise.resolve({ directory: '/x', documents: [{ name: 'report.pdf', kind: 'file', bytes: 2_400_000, modifiedAt: '2026-11-25T10:00:00Z' }] })
        : reads === 2 ? Promise.resolve({ directory: '/x', documents: [{ name: 'added-by-the-agent.md', kind: 'file', bytes: 900, modifiedAt: '2026-11-26T10:00:00Z' }] })
          : Promise.reject(new Error('no'));
    },
  });
  mount(session);
  await screen.findByText('report.pdf');
  const section = screen.getByRole('button', { name: /^Documents/ }).closest('section');
  assert.ok(section);
  await act(async () => { fireEvent.pointerEnter(section); });
  assert.ok(await screen.findByText('added-by-the-agent.md'));
  assert.equal(screen.queryByText('report.pdf'), null);
  await act(async () => { fireEvent.pointerEnter(section); });
  assert.equal((await screen.findByRole('status')).textContent?.startsWith('The documents could not be read again. This list may be out of date.'), true);
  assert.ok(screen.getByText('added-by-the-agent.md'), 'the last list read stays');
});

test('the documents are read again when an answer starts or ends, and when focus comes to the section but not as it moves inside it', async () => {
  const { session, calls } = fakeSession();
  const { setSession } = mount(session);
  await screen.findByText('report.pdf');
  const reads = () => calls.filter(call => call.startsWith('listProjectDocuments')).length;
  assert.equal(reads(), 1);
  await act(async () => { setSession({ ...session, running: true, runningElsewhere: 't9' }); });
  assert.equal(reads(), 2, 'the agent works in the project’s folder');
  await act(async () => { setSession(session); });
  assert.equal(reads(), 3);
  const toggle = screen.getByRole('button', { name: /^Documents/ });
  const add = screen.getByRole('button', { name: 'Add or remove documents' });
  await act(async () => { fireEvent.focus(toggle, { relatedTarget: document.body }); });
  assert.equal(reads(), 4);
  await act(async () => { fireEvent.focus(add, { relatedTarget: toggle }); });
  assert.equal(reads(), 4, 'Tab from the section’s name to its button reads nothing');
});

test('with no project the rail reads no documents and says how to keep some with the paper', async () => {
  const { session, calls } = fakeSession({ projectId: 'none' });
  mount(session);
  assert.ok(screen.getByRole('button', { name: 'Project: No project' }));
  assert.ok(screen.getByText(/Choose a project above to keep documents and notes with this paper/));
  assert.deepEqual(calls.filter(call => call.startsWith('listProjectDocuments')), []);
});

test('documents that cannot be read say so, and Try again reads them', async () => {
  let reads = 0;
  const { session } = fakeSession({
    listProjectDocuments: () => {
      reads += 1;
      return reads === 1 ? Promise.reject(new Error('no')) : Promise.resolve({ directory: '/x', documents: [] });
    },
  });
  mount(session);
  assert.equal((await screen.findByRole('alert')).textContent?.startsWith('The documents could not be read.'), true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  assert.ok(await screen.findByText(/^No documents yet\./));
  assert.equal(screen.queryByRole('alert'), null);
});

test('a section folds under its name', async () => {
  const { session } = fakeSession();
  mount(session);
  await screen.findByText('report.pdf');
  const toggle = screen.getByRole('button', { name: /^Documents/ });
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  const fold = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
  assert.equal(fold?.hasAttribute('inert'), true, 'what is folded away is out of reach');
});
