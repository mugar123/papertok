import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement, useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadAgentPanel } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import type { AgentSessionValue, AgentTurnPaper } from '../../context/agent-session-context.ts';
import type { AgentThread, AgentTurnEvent, AgentTurnRequest } from '../../models/agent-bridge.ts';
import type { AgentSessionDeps } from '../../services/agent-session.ts';
import { createAgentSession } from '../../services/agent-session.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { agentPaperKey } from '../../utils/agent-paper-markdown.ts';
import { getPaperKey } from '../../utils/public-navigation.ts';
import type { PassageDraft } from './passage-prompt.tsx';
import type { FullText } from '../../utils/full-text.ts';
import { saveReaderPlace } from '../pdf/reader-place.ts';

let app: Awaited<ReturnType<typeof loadAgentPanel>>;
before(async () => {
  app = await loadAgentPanel();
});
after(async () => app.close());
afterEach(cleanup);

const attention = paperLegacyAdapter({ id: '1706.03762', title: 'Attention Is All You Need' });
const residual = paperLegacyAdapter({ id: '1512.03385', title: 'Deep Residual Learning' });

/** A session as the provider hands it, with Claude Code ready; it records what the panel asks of it. */
function fakeSession(patch: Partial<AgentSessionValue> = {}) {
  const calls: string[] = [];
  const session: AgentSessionValue = {
    agents: { status: 'ready', list: [{ id: 'claude', state: 'ready' }] },
    settings: { panelWidth: 400, defaultAgent: null, enabledAgents: { claude: true, codex: true, antigravity: true }, models: {}, permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true }, binaryOverrides: {}, lastProjectId: 'none' },
    agent: 'claude',
    projects: [{ id: 'none', name: 'No project', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', editable: false }],
    projectId: 'none',
    threads: [],
    chat: { id: 'c1', title: '', messages: [] },
    running: false,
    editingPaperKey: null,
    runningElsewhere: null,
    announcement: { text: '', n: 0 },
    readerOffer: null,
    answerReaderOffer(replyId, choice) { calls.push(`answerReaderOffer ${replyId} ${choice}`); },
    askAgentAboutOffer(replyId) { calls.push(`askAgentAboutOffer ${replyId}`); },
    cancelReaderOffer(replyId) { calls.push(`cancelReaderOffer ${replyId}`); },
    readerChanges: [],
    reportReaderSelection() {},
    reportReaderChange() {},
    reportReaderShowFailure() {},
    updateReaderChange() {},
    attachReaderChanges: () => () => {},
    readerOfferShown() {},
    goToReaderChange(changeId, withPointer) { calls.push(`goToReaderChange ${changeId} ${withPointer ? 'pointer' : 'keys'}`); },
    undoReaderChange(changeId, withPointer) { calls.push(`undoReaderChange ${changeId} ${withPointer ? 'pointer' : 'keys'}`); },
    send(prompt) { calls.push(`send ${prompt}`); },
    stop() { calls.push('stop'); },
    newChat() { calls.push('newChat'); },
    showBeside(paperKey) { calls.push(`showBeside ${paperKey}`); },
    openChat: (threadId) => { calls.push(`openChat ${threadId}`); return Promise.resolve(); },
    openChatIn: () => Promise.resolve(),
    readThreads: () => Promise.resolve([]),
    readChat: () => Promise.resolve(null),
    renameChat: () => Promise.resolve(),
    chooseProject() {},
    createProject: () => Promise.reject(new Error('unused')),
    renameProject: () => Promise.resolve(),
    deleteProject: () => Promise.resolve(),
    readProjectNotes: () => Promise.resolve(''),
    saveProjectNotes: () => Promise.resolve(),
    revealProject: () => Promise.resolve(),
    listProjectDocuments: () => Promise.reject(new Error('unused')),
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

function panel(session: AgentSessionValue, open: boolean, paper = attention, leave: { passageDraft?: PassageDraft; onLeaveTo?: () => void; onOpenCard?: () => void; uncovered?: number; showingEditedSource?: boolean; editedPdfOnly?: boolean; readerAnnotations?: AgentTurnPaper['readerAnnotations']; readerVisible?: boolean; readerNoticesVisible?: boolean; doc?: FullText | null; instant?: boolean; onMoved?: () => void } = {}, from = app) {
  const feed = { getPositiveExampleIds: () => [], getInterestRunSignals: () => ({ viewedIds: [] }), getRecommendationProfileSnapshot: () => ({ ready: false }) };
  return createElement(from.AuthContext.Provider, { value: { user: null } },
    createElement(from.FeedContext.Provider, { value: feed },
      createElement(from.CustomFeedsContext.Provider, { value: { feeds: [], deleteFeed: () => Promise.resolve() } },
        createElement(from.LanguageProvider, null,
          createElement(from.Panel, { id: 'agent', open, instant: true, arrive: false, session, paper, doc: null, abstractShown: true, onClose() {}, onLeaveTo() {}, onOpenCard() {}, ...leave })))));
}

test('a passage asks a read-only question, saves its own highlight, and keeps translation scoped to the paper', () => {
  const { session, calls } = fakeSession();
  const events: string[] = [];
  const passageDraft: PassageDraft = {
    scope: 'paper:original:chat', paused: false,
    quote: 'The detectors reported similar strains.',
    section: 'Observation',
    ask: text => { events.push(text || 'explain'); return true; },
    locate: () => { events.push('locate'); },
    highlight: () => { events.push('highlight'); },
    dismiss: () => { events.push('dismiss'); },
  };
  render(panel(session, true, attention, { passageDraft }));
  const action = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  assert.ok(screen.getByText(passageDraft.quote));
  action('Go to passage in Observation');
  action('Explain');
  action('Highlight');
  fireEvent.change(screen.getByRole('textbox', { name: 'Message to your agent' }), { target: { value: 'Compare the two strains.' } });
  action('Send');
  assert.deepEqual(events, ['locate', 'explain', 'highlight', 'Compare the two strains.']);
  assert.deepEqual(calls.filter(call => call.startsWith('send ')), []);
  action('Translate to Spanish');
  assert.equal(events.at(-1), 'dismiss');
  assert.deepEqual(calls.filter(call => call.startsWith('send ')), ['send Translate this paper into Spanish.']);
});

test('a passage draft waits through a hidden panel and cannot follow an unrelated conversation', () => {
  const { session, calls } = fakeSession();
  const passageDraft: PassageDraft = {
    scope: 'paper:original:chat', paused: false, quote: 'An excerpt.', section: 'Methods',
    ask: () => assert.fail('an unrelated question was sent'), locate() {}, highlight() {}, dismiss() {},
  };
  const form = (open: boolean, draft?: PassageDraft) => panel(session, open, attention, { passageDraft: draft });
  const view = render(form(true, passageDraft));
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  fireEvent.change(field(), { target: { value: 'Could you explain this?' } });
  view.rerender(form(false, passageDraft));
  view.rerender(form(true, { ...passageDraft, paused: true }));
  assert.equal(field().value, 'Could you explain this?');
  assert.ok(screen.getByText('An excerpt.'));
  assert.equal(screen.queryByRole('button', { name: 'Explain' }), null);
  view.rerender(form(true, passageDraft));
  assert.equal(field().value, 'Could you explain this?');
  view.rerender(form(true, { ...passageDraft, scope: 'paper:original:chat:2', quote: 'Another excerpt.' }));
  assert.equal(field().value, '', 'the question must not follow a different passage');
  fireEvent.change(field(), { target: { value: 'Why?' } });
  view.rerender(form(true));
  assert.equal(field().value, '');
  fireEvent.keyDown(field(), { key: 'Enter' });
  assert.deepEqual(calls.filter(call => call.startsWith('send ')), []);
  view.rerender(form(true, passageDraft));
  assert.equal(field().value, 'Could you explain this?');
  view.rerender(form(true, { ...passageDraft, scope: 'paper:original:chat:2', quote: 'Another excerpt.' }));
  assert.equal(field().value, 'Why?');
});

test('the composer keeps a plain message apart from drafts on other chats and editions', () => {
  const { session, calls } = fakeSession();
  const passageDraft: PassageDraft = {
    scope: 'paper:original:chat', paused: false, quote: 'An excerpt.', section: 'Methods',
    ask: () => assert.fail('an unrelated question was sent'), locate() {}, highlight() {}, dismiss() {},
  };
  const form = (thread: string, draft?: PassageDraft, edited = false) => panel(
    { ...session, chat: { ...session.chat, id: thread } }, true, attention,
    { passageDraft: draft, showingEditedSource: edited },
  );
  const view = render(form('a', passageDraft));
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  const type = (value: string) => fireEvent.change(field(), { target: { value } });
  type('Could you explain this?');
  view.rerender(form('b'));
  assert.equal(field().value, '');
  type('Check the abstract.');
  view.rerender(form('a', passageDraft));
  assert.equal(field().value, 'Could you explain this?');
  view.rerender(form('b'));
  assert.equal(field().value, 'Check the abstract.');
  view.rerender(form('b', undefined, true));
  assert.equal(field().value, '');
  type('Read my edit.');
  view.rerender(form('a', { ...passageDraft, scope: 'new selection' }));
  assert.equal(field().value, '', 'do not transfer an unquoted question to a different chat');
  view.rerender(form('b', undefined, true));
  assert.equal(field().value, 'Read my edit.');
  view.rerender(form('b', { ...passageDraft, scope: 'my edit' }, true));
  assert.equal(field().value, 'Read my edit.', 'attaching a selection on the same thread keeps typed text');
  assert.deepEqual(calls.filter(call => call.startsWith('send ')), []);
});

test('passage shortcuts keep an unfinished question and only Remove passage detaches it', () => {
  const { session, calls } = fakeSession();
  const events: string[] = [];
  const passageDraft: PassageDraft = {
    scope: 'paper:edited:chat', paused: false, quote: 'An excerpt.', section: 'Methods',
    ask: (prompt, keep) => { events.push((prompt || 'explain') + (keep ? ' keep' : '')); return true; },
    locate() {},
    highlight: keep => { events.push(keep ? 'highlight keep' : 'highlight'); },
    dismiss: () => { events.push('dismiss'); },
  };
  const form = (draft?: PassageDraft) => panel(session, true, attention, { passageDraft: draft });
  const view = render(form(passageDraft));
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  const action = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.change(field(), { target: { value: 'Could you check this?' } });
  action('Highlight');
  action('Explain');
  action('Translate to Spanish');
  assert.equal(field().value, 'Could you check this?');
  assert.deepEqual(events, ['highlight keep', 'explain keep']);
  assert.deepEqual(calls.filter(call => call.startsWith('send ')), ['send Translate this paper into Spanish.']);
  action('Remove passage');
  view.rerender(form());
  assert.equal(events.at(-1), 'dismiss');
  assert.equal(field().value, 'Could you check this?');
  fireEvent.change(field(), { target: { value: '' } });
  view.rerender(form(passageDraft));
  assert.equal(field().value, '');
  fireEvent.change(field(), { target: { value: 'Send this once.' } });
  action('Send');
  assert.equal(events.at(-1), 'Send this once.');
  view.rerender(form());
  view.rerender(form(passageDraft));
  assert.equal(field().value, '', 'the sent question must not come back');
});

test('the composer distinguishes original reference text from permission to access Editor source', () => {
  const { session } = fakeSession();
  const original = paperLegacyAdapter({ id: '1706.03762', title: 'Attention Is All You Need', summary: 'The original abstract.' });
  const view = render(panel(session, true, original));
  assert.ok(screen.getByText('Original abstract'));
  assert.equal(screen.queryByText('Next message: Editor access enabled'), null);
  assert.equal(screen.queryByText('Abstract only'), null);
  assert.equal(screen.queryByText('Original full text'), null, 'permission alone does not supply original text');

  const disabled = { ...session, settings: { ...session.settings, permissions: { ...session.settings.permissions, editPaperSource: false } } };
  view.rerender(panel({ ...disabled, running: true }, true, original));
  assert.ok(screen.getByText('Original abstract'));
  assert.equal(screen.queryByText('Next message: Editor access disabled'), null);
  assert.equal(screen.queryByText('Next message: Editor access enabled'), null);
  assert.ok(screen.getByRole('button', { name: 'Stop' }), 'a new-message setting does not claim that the active turn stopped');

  view.rerender(panel(session, true, attention));
  assert.ok(screen.getByText('No original text'));
  assert.equal(screen.queryByText('Next message: Editor access enabled'), null);
  const doc: FullText = { source: 'arxiv', sourceUrl: 'https://arxiv.org/html/1706.03762', abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Original full-text passage.' }] }], references: [], notes: [], conversionErrors: 0 };
  view.rerender(panel(session, true, original, { doc }));
  assert.ok(screen.getByText('Original full text'));
  assert.equal(screen.queryByText('Next message: Editor access enabled'), null);
  view.rerender(panel(session, true, original, { doc: { ...doc, body: [{ t: 'p', children: [{ t: 'text', text: 'word '.repeat(250_000) }] }] } }));
  assert.ok(screen.getByText('Original excerpt'), 'a reference cut to fit the agent’s file limit is identified as an excerpt');
  view.rerender(panel(session, true, original, { showingEditedSource: true }));
  assert.ok(screen.getByText('My version'));
});

for (const translatedBody of [false, true]) {
  test(`the selected version sends its edited title with ${translatedBody ? 'a translated' : 'an unchanged'} body`, () => {
    const sent: Array<AgentTurnPaper | null> = [];
    const { session } = fakeSession({ send: (_prompt, context) => { sent.push(context); } });
    const original = paperLegacyAdapter({ id: '1706.03762', title: 'A small paper' });
    const paragraph = translatedBody ? 'La prueba pasó.' : 'The test passed.';
    const doc: FullText = {
      source: 'editor', sourceUrl: 'papertok-editor://build', abstract: [], references: [], notes: [], conversionErrors: 0,
      title: { t: 'heading', level: 1, children: [{ t: 'text', text: 'Un artículo' }] },
      body: [{ t: 'p', children: [{ t: 'text', text: paragraph }] }],
      passages: { title: true, abstract: [], body: ['b0'] },
    };
    render(panel(session, true, original, { doc, showingEditedSource: true }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Message to your agent' }), { target: { value: 'What title does the selected version’s file give?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    assert.equal(sent[0]?.file.markdown.split('\n')[0], '# Un artículo');
    assert.ok(sent[0]?.file.markdown.includes(paragraph));
    assert.equal(sent[0]?.title, 'A small paper');
  });
}

test('a chat beside edited native text sends that version rather than the original abstract', () => {
  const sent: Array<AgentTurnPaper | null> = [];
  const { session } = fakeSession({ send: (_prompt, context) => { sent.push(context); } });
  const original = paperLegacyAdapter({ id: '1706.03762', title: 'Attention Is All You Need', summary: 'The original abstract.' });
  const doc: FullText = { source: 'editor', sourceUrl: 'papertok-editor://build', abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Este es el párrafo traducido.' }] }], references: [], notes: [], conversionErrors: 0 };
  const view = render(panel(session, true, original, { doc, showingEditedSource: true, readerAnnotations: 'ready' }));
  const ask = () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message to your agent' }), { target: { value: 'Explain my edited result.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  };
  ask();
  assert.equal(sent[0]?.displayedContent, 'edited-local');
  assert.equal(sent[0]?.readerAnnotations, 'ready');
  assert.equal(sent[0]?.file.fullText, true);
  assert.equal(sent[0]?.file.scope, 'full');
  assert.ok(sent[0]?.file.markdown.includes('Este es el párrafo traducido.'));
  assert.equal(sent[0]?.file.markdown.includes('The original abstract.'), false);
  assert.equal(sent[0]?.file.markdown.includes('full text was not available'), false);
  view.rerender(panel(session, true, original, { readerAnnotations: 'unavailable' }));
  ask();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.displayedContent, undefined);
  assert.equal(sent[1]?.readerAnnotations, 'unavailable');
});

test('a chat beside My version shown as a PDF says so and sends the original’s text', () => {
  const sent: Array<AgentTurnPaper | null> = [];
  const { session } = fakeSession({ send: (_prompt, context) => { sent.push(context); } });
  const original = paperLegacyAdapter({ id: '1706.03762', title: 'Attention Is All You Need', summary: 'The original abstract.' });
  const doc: FullText = { source: 'arxiv', sourceUrl: 'https://arxiv.org/html/1706.03762', abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Original full-text passage.' }] }], references: [], notes: [], conversionErrors: 0 };
  const view = render(panel(session, true, original, { doc, showingEditedSource: true, editedPdfOnly: true }));
  const ask = () => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Message to your agent' }), { target: { value: 'What did my edit change?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  };
  ask();
  assert.equal(sent[0]?.displayedContent, 'edited-pdf');
  assert.equal(sent[0]?.file.scope, 'full');
  assert.ok(sent[0]?.file.markdown.includes('Original full-text passage.'));
  // The line under the field names what the agent is given, not the version on screen.
  assert.equal(screen.queryByText('My version'), null);
  // Back to a My version with text, the same panel says the file is that version.
  view.rerender(panel(session, true, original, { doc, showingEditedSource: true, editedPdfOnly: false }));
  assert.ok(screen.getByText('My version'));
  ask();
  assert.equal(sent[1]?.displayedContent, 'edited-local');
  // Under Original, a stale flag says nothing about the version on screen.
  view.rerender(panel(session, true, original, { doc, editedPdfOnly: true }));
  ask();
  assert.equal(sent[2]?.displayedContent, undefined);
});

test('each time the panel opens it tells the session which paper it is beside, and a paper that changes under the open panel does not', () => {
  const { session, calls } = fakeSession();
  const view = render(panel(session, false));
  assert.deepEqual(calls, [], 'a closed panel asks for nothing');

  view.rerender(panel(session, true));
  assert.deepEqual(calls, [`showBeside ${agentPaperKey(attention)}`]);

  // The decision belongs to the opening: the chat on screen is not replaced under the reader.
  view.rerender(panel(session, true, residual));
  assert.equal(calls.length, 1);

  view.rerender(panel(session, false, residual));
  view.rerender(panel(session, true, residual));
  assert.deepEqual(calls.slice(1), [`showBeside ${agentPaperKey(residual)}`]);
});

test('while an answer runs in another chat the composer says so, does not send, and leads to that chat', () => {
  const { session, calls } = fakeSession({
    running: true,
    runningElsewhere: 't1',
    threads: [{ id: 't1', title: 'Summarise this paper', agent: 'claude', updatedAt: '2026-11-26T14:02:00Z' }],
  });
  const view = render(panel(session, true));
  calls.length = 0;

  const field = screen.getByRole('textbox', { name: 'Message to your agent' });
  const note = screen.getByText('Claude Code is answering in another chat. You can ask here when it ends.');
  assert.equal(note.id, field.getAttribute('aria-describedby'));
  fireEvent.change(field, { target: { value: 'And this one?' } });
  const send = screen.getByRole('button', { name: 'Send' });
  assert.equal(send.getAttribute('aria-disabled'), 'true');
  assert.equal(send.title, 'Claude Code is answering in another chat');
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(calls, [], 'one answer at a time');
  assert.equal((field as HTMLTextAreaElement).value, 'And this one?', 'the draft waits');

  // A suggestion cannot go either: it waits in the field with the rest.
  fireEvent.click(screen.getByRole('button', { name: 'Find five similar papers' }));
  assert.deepEqual(calls, []);
  assert.equal((field as HTMLTextAreaElement).value, 'Find five similar papers');

  // The answer is not this chat's: + and the history stay in reach, and there is nothing here to stop.
  assert.notEqual(screen.getByRole('button', { name: 'New chat' }).getAttribute('aria-disabled'), 'true');
  assert.notEqual(screen.getByRole('button', { name: 'Chat history' }).getAttribute('aria-disabled'), 'true');
  assert.equal(screen.queryByRole('button', { name: 'Stop' }), null);

  // A mouse press in WebKit leaves a button without focus: the press itself takes focus to the field.
  const show = screen.getByRole('button', { name: 'Show that chat' });
  field.blur();
  assert.equal(document.activeElement, document.body);
  fireEvent.click(show);
  assert.deepEqual(calls, ['openChat t1']);
  assert.equal(document.activeElement, field);

  // The line leaves when that answer ends: focus resting on its button goes to the field.
  show.focus();
  view.rerender(panel({ ...session, running: false, runningElsewhere: null }, true));
  assert.equal(screen.queryByRole('button', { name: 'Show that chat' }), null);
  assert.equal(document.activeElement, screen.getByRole('textbox', { name: 'Message to your agent' }));
  assert.notEqual(screen.getByRole('button', { name: 'Send' }).getAttribute('aria-disabled'), 'true');
});

test('the history marks a chat whose version waits for an answer, in words', () => {
  const { session, calls } = fakeSession({
    running: true,
    runningElsewhere: 't2',
    threads: [
      { id: 't1', title: 'Translate section 3', agent: 'claude', updatedAt: '2026-11-26T14:02:00Z', pendingReaderOffer: true },
      { id: 't2', title: 'Explain the method', agent: 'claude', updatedAt: '2026-11-26T14:01:00Z', pendingReaderOffer: true },
      { id: 't3', title: 'Summarise this paper', agent: 'claude', updatedAt: '2026-11-26T14:00:00Z' },
    ],
  });
  render(panel(session, true));
  fireEvent.click(screen.getByRole('button', { name: 'Chat history' }));
  // An answer still running is said first; the mark is text, so it is read with the chat's name.
  assert.equal(screen.getByRole('menuitem', { name: /Translate section 3/ }).textContent, 'Translate section 3Version ready');
  assert.equal(screen.getByRole('menuitem', { name: /Explain the method/ }).textContent, 'Explain the methodAnswering');
  assert.notEqual(screen.getByRole('menuitem', { name: /Summarise this paper/ }).textContent?.includes('Version ready'), true);
  fireEvent.click(screen.getByRole('menuitem', { name: /Translate section 3/ }));
  assert.ok(calls.includes('openChat t1'));
});

// A chat whose answer names a paper and a list, and made that list.
const foundKey = Buffer.from('doi:10.1000/chat').toString('base64url');
const answered: AgentSessionValue['chat'] = { id: 'c1', title: 'Find papers on attention', messages: [
  { role: 'user', id: 'q1', at: '', text: 'Find papers on attention' },
  { role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [
    { type: 'text', text: `Read [A found paper](https://papertok.app/paper/${foundKey}) from [Attention reading](https://papertok.app/lists/agent_4f2a).` },
    { type: 'tool', id: 'w1', server: 'papertok', tool: 'create_list', state: 'done', startedAt: 0, ms: 900, result: { list: { id: 'agent_4f2a', name: 'Attention reading', paperCount: 3, url: 'https://papertok.app/lists/agent_4f2a' } } },
  ] },
] };

/** What the panel hands the viewer as a link in the chat leaves the paper, for a page or for a paper's card. */
function leaves() {
  const left: Array<{ path: string; chat: { id: string; project: string; top: number; control: { name: string; nth: number } | null }; state?: { openedWrite?: { kind: string; id: string; name?: string } } }> = [];
  const note = (...handed: unknown[]) => { left.push({ path: handed[0] as string, chat: handed[1] as typeof left[number]['chat'], state: handed[2] as typeof left[number]['state'] }); };
  const cards: typeof left = [];
  const onOpenCard = (...handed: unknown[]) => { cards.push({ path: handed[0] as string, chat: handed[1] as typeof left[number]['chat'] }); };
  return { left, cards, handlers: { onLeaveTo: note, onOpenCard } };
}

test('a list named in the chat, or made by it, leaves for the list’s page with the chat’s place', () => {
  const { session } = fakeSession({ chat: answered });
  const { left, cards, handlers } = leaves();
  render(panel(session, true, attention, handlers));
  const link = screen.getByRole('link', { name: 'List: Attention reading' });
  const button = within(screen.getByRole('group', { name: 'Attention reading' })).getByRole('button', { name: 'Attention reading' });
  fireEvent.click(link, { detail: 0 });
  fireEvent.click(button);
  assert.deepEqual(left.map(leave => leave.path), ['/lists/agent_4f2a', '/lists/agent_4f2a']);
  assert.deepEqual(left.map(leave => [leave.chat.id, leave.chat.project]), [['c1', 'none'], ['c1', 'none']]);
  assert.deepEqual(left.map(leave => leave.chat.control), [{ name: 'List: Attention reading', nth: 0 }, { name: 'Attention reading', nth: 0 }], 'each press is noted by what it says');
  assert.equal(left[0].state, undefined, 'a link carries no seed');
  assert.deepEqual([left[1].state?.openedWrite?.kind, left[1].state?.openedWrite?.id, left[1].state?.openedWrite?.name], ['list', 'agent_4f2a', 'Attention reading']);
  assert.equal(cards.length, 0);
});

test('profiles and public lists leave with a return target and never seed a private write or a paper lookup', () => {
  const targets = [
    ['Author', 'Kip S. Thorne', '/explorer/author/A321'],
    ['Institution', 'Caltech', '/public/entity/institution/I321'],
    ['Journal', 'Physical Review Letters', '/explorer/source/S321'],
    ['Project', 'Calibration', '/explorer/project/ligo'],
    ['Topic', 'Gravitation', '/explorer/topic/T321'],
    ['Shared list', 'References', '/public/list/0123456789abcdef0123456789abcdef'],
  ];
  const text = targets.map(([, title, path]) => `- [${title}](https://papertok.app${path})`).join('\n');
  const { session } = fakeSession({ chat: { ...answered, messages: [answered.messages[0], {
    role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text }],
  }] } });
  const { left, cards, handlers } = leaves();
  render(panel(session, true, attention, handlers));
  for (const [kind, title, path] of targets) {
    const name = `${kind}: ${title}`;
    const link = screen.getByRole('link', { name });
    fireEvent.focus(link);
    fireEvent.click(link, { detail: 0 });
    assert.equal(left.at(-1)?.path, path);
    assert.deepEqual(left.at(-1)?.chat.control, { name, nth: 0 });
    assert.equal(left.at(-1)?.state, undefined);
  }
  assert.equal(cards.length, 0);
  assert.equal(left.length, targets.length);
});

test('a chat link to the current paper keeps the conversation open and confirms it once', t => {
  const key = getPaperKey(attention);
  assert.ok(key);
  const text = `[Attention](https://papertok.app/paper/${key})`;
  const { session } = fakeSession({ chat: { ...answered, messages: [answered.messages[0], {
    role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text }],
  }] } });
  const { cards, left, handlers } = leaves();
  render(panel(session, true, attention, handlers));
  const link = screen.getByRole('link', { name: 'Paper: Attention' });
  link.focus();
  fireEvent.click(link, { detail: 0 });
  fireEvent.click(link, { detail: 1 });
  const notices = toast.getToasts().filter(notice => 'title' in notice && notice.title === 'Already open in the reader');
  t.after(() => { for (const notice of notices) toast.dismiss(notice.id); });
  assert.equal(notices.length, 1);
  assert.ok(document.activeElement === link);
  assert.ok(!link.hasAttribute('aria-busy'));
  assert.equal(cards.length + left.length, 0);
});

test('a paper named in the chat leaves for that paper’s card once it is found, and a paper nobody finds leaves nothing', async (t) => {
  // The Worker's client keeps the `fetch` it finds as it loads: stubbed first, then the panel loaded again.
  const worker = stubWorker();
  t.after(worker.stop);
  const lookup = worker.hold('/openalex/works/doi:10.1000/chat');
  const stubbed = await loadAgentPanel();
  t.after(() => stubbed.close());
  const { session } = fakeSession({ chat: answered });
  const { left, cards, handlers } = leaves();
  render(panel(session, true, attention, handlers, stubbed));
  const link = screen.getByRole('link', { name: 'Paper: A found paper' });
  fireEvent.focus(link);
  await lookup.requested(1000);
  assert.equal(link.getAttribute('aria-busy'), null, 'focus prepares the paper without opening it');
  assert.equal(cards.length, 0);
  fireEvent.click(link, { detail: 0 });
  assert.equal(link.getAttribute('aria-busy'), 'true');
  assert.equal(cards.length, 0, 'the reader stays in the paper while the other one is looked up');
  lookup.refuse(404, 'NOT_FOUND');
  await waitFor(() => assert.equal(link.getAttribute('aria-busy'), null));
  assert.equal(cards.length, 0, 'a paper that cannot be found opens nothing');

  lookup.answer({ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/chat', title: 'A found paper' });
  fireEvent.click(link, { detail: 0 });
  await waitFor(() => assert.equal(cards.length, 1));
  assert.equal(cards[0].path, `/paper/${foundKey}`, 'the paper’s card, not the paper in this reader');
  assert.equal(cards[0].chat.id, 'c1');
  assert.equal(left.length, 0);
});

test('a pending paper lookup remembers the pressed result when a sentence replaces its card', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const lookup = worker.hold('/openalex/works/doi:10.1000/chat');
  const stubbed = await loadAgentPanel();
  t.after(() => stubbed.close());
  const { cards, handlers } = leaves();
  const paper = '[A found paper](https://papertok.app/paper/doi:10.1000/chat)';
  const draw = (suffix: string) => {
    const text = paper + '\n\n' + paper + suffix;
    const { session } = fakeSession({ running: true, chat: { ...answered, messages: [answered.messages[0], {
      role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'running', parts: [{ type: 'text', text }],
    }] } });
    return panel(session, true, attention, handlers, stubbed);
  };
  const view = render(draw(''));
  const name = 'Paper: A found paper';
  const second = () => screen.getAllByRole('link', { name })[1];
  const card = second();
  card.focus();
  fireEvent.click(card, { detail: 0 });
  await lookup.requested();
  assert.equal(card.getAttribute('aria-busy'), 'true');
  view.rerender(draw(' is relevant.'));
  assert.ok(!card.isConnected && second().closest('p'));
  assert.ok(document.activeElement === second());
  screen.getByRole('log').scrollTop = 87;
  lookup.answer({ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/chat', title: 'A found paper' });
  await waitFor(() => assert.equal(cards.length, 1));
  assert.equal(cards[0].path, `/paper/${foundKey}`);
  assert.deepEqual(cards[0].chat.control, { name, nth: 1 });
  assert.equal(cards[0].chat.top, 87, 'the current scroll offset travels with the original control');
});

test('closing the chat cancels a pending link even when that chat opens again before the answer', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const lookup = worker.hold('/openalex/works/doi:10.1000/chat');
  const stubbed = await loadAgentPanel();
  t.after(() => stubbed.close());
  const { session } = fakeSession({ chat: answered });
  const { cards, handlers } = leaves();
  const draw = (open: boolean) => panel(session, open, attention, handlers, stubbed);
  const view = render(draw(true));
  const link = () => screen.getByRole('link', { name: 'Paper: A found paper' });
  fireEvent.click(link(), { detail: 0 });
  await lookup.requested();
  assert.equal(link().getAttribute('aria-busy'), 'true');
  view.rerender(draw(false));
  view.rerender(draw(true));
  assert.equal(link().getAttribute('aria-busy'), null);
  await act(async () => {
    lookup.answer({ id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/chat', title: 'A found paper' });
  });
  assert.equal(cards.length, 0);
  fireEvent.click(link(), { detail: 0 });
  await waitFor(() => assert.equal(cards.length, 1));
  assert.equal(cards[0].path, `/paper/${foundKey}`);
});

test('back on the paper, the chat that was left is there with focus on the link that was pressed', (t) => {
  t.after(() => window.history.replaceState(null, ''));
  const { session } = fakeSession({ chat: answered });
  const { left, handlers } = leaves();
  render(panel(session, true, attention, handlers));
  fireEvent.click(screen.getByRole('link', { name: 'List: Attention reading' }), { detail: 0 });
  // What the viewer does with it (pdf-viewer.tsx, leaveTo), on the history entry the reader sits on.
  saveReaderPlace(null, attention.id, -1, left[0].chat);
  cleanup();

  render(panel(session, true, attention));
  assert.equal(document.activeElement, screen.getByRole('link', { name: 'List: Attention reading' }));

  // Opened beside another paper, the same history entry gives its panel nothing to return to.
  cleanup();
  render(panel(session, true, residual));
  assert.equal(document.activeElement, screen.getByRole('textbox', { name: 'Message to your agent' }));
});

test('each time Back uncovers the viewer that waited under the page, focus returns to the link pressed in the chat', (t) => {
  t.after(() => window.history.replaceState(null, ''));
  const { session } = fakeSession({ chat: answered });
  const { left, handlers } = leaves();
  // `uncovered` counts the times Back has uncovered the viewer, panel and all (pdf-viewer.tsx).
  const view = render(panel(session, true, attention, { ...handlers, uncovered: 0 }));
  const link = screen.getByRole('link', { name: 'List: Attention reading' });
  fireEvent.click(link, { detail: 0 });
  saveReaderPlace(null, attention.id, -1, left[0].chat);
  link.blur();
  view.rerender(panel(session, true, attention, { ...handlers, uncovered: 1 }));
  assert.ok(document.activeElement === link, 'focus is back on the link');
  // Back during the page's travel uncovers the viewer in the commit that parks it: only the count tells.
  link.blur();
  view.rerender(panel(session, true, attention, { ...handlers, uncovered: 2 }));
  assert.ok(document.activeElement === link, 'focus is back on the link again');
});

test('back on the paper with another chat on screen, the panel asks the session for the chat that was left', async (t) => {
  t.after(() => window.history.replaceState(null, ''));
  const field = () => screen.getByRole('textbox', { name: 'Message to your agent' });
  const place = { id: 'c1', project: 'thesis', top: 0, control: { name: 'List: Attention reading', nth: 0 } };

  // The chat comes: focus follows it to the link that was pressed.
  window.history.replaceState(null, '');
  saveReaderPlace(null, attention.id, -1, place);
  const asked: string[] = [];
  let answer = () => {};
  const { session } = fakeSession({
    chat: { id: 'c2', title: '', messages: [] },
    openChatIn: (projectId, threadId) => { asked.push(`${projectId} ${threadId}`); return new Promise<void>((resolve) => { answer = resolve; }); },
  });
  const view = render(panel(session, true));
  assert.deepEqual(asked, ['thesis c1']);
  assert.equal(document.activeElement, field(), 'until that chat is here, focus is on the message field');
  view.rerender(panel({ ...session, chat: answered }, true));
  await act(async () => { answer(); });
  assert.equal(document.activeElement, screen.getByRole('link', { name: 'List: Attention reading' }));
  cleanup();

  // The chat does not come (deleted, or its project is busy): opened later by hand, it is a chat like any other.
  const { session: without } = fakeSession({ chat: { id: 'c2', title: '', messages: [] } });
  const later = render(panel(without, true));
  await act(async () => {});
  later.rerender(panel({ ...without, chat: answered }, true));
  assert.equal(document.activeElement, field(), 'focus is not taken from the reader');
});

// The tests above hand the panel a session that records what it is asked. These two run the
// account's real session over a bridge that keeps chats in memory, since what they check is
// what the panel and the session do between them when the reader comes back to a paper.
const settings: AgentSessionValue['settings'] = { panelWidth: 400, defaultAgent: null, enabledAgents: { claude: true, codex: true, antigravity: true }, models: {}, permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true }, binaryOverrides: {}, lastProjectId: 'none' };

function realSession() {
  const turns: Array<{ request: AgentTurnRequest; emit: (event: AgentTurnEvent) => void }> = [];
  const written = new Map<string, { projectId: string; thread: AgentThread }>();
  const notices: string[] = [];
  const project = (id: string, name: string, editable: boolean) => ({ id, name, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', editable });
  const folder = { directory: '/Users/ada/thesis', documents: [] };
  const unused = () => Promise.reject(new Error('unused'));
  const bridge: AgentSessionDeps['bridge'] = {
    snapshot: () => Promise.resolve({ agents: [{ id: 'claude', state: 'ready' }] }),
    startTurn: (request, emit) => { turns.push({ request, emit }); return Promise.resolve({ turnId: `turn-${turns.length}` }); },
    stopTurn: () => Promise.resolve(null),
    answerAnnotation: () => Promise.resolve(true),
    deleteAccount: () => Promise.resolve(null),
    listProjects: () => Promise.resolve([project('none', 'No project', false), project('thesis', 'Thesis', true)]),
    createProject: unused,
    renameProject: unused,
    deleteProject: () => Promise.resolve(null),
    revealProject: () => Promise.resolve(null),
    readProjectNotes: () => Promise.resolve(''),
    writeProjectNotes: () => Promise.resolve(null),
    listProjectDocuments: () => Promise.resolve(folder),
    addProjectDocuments: unused,
    removeProjectDocument: unused,
    listThreads: ({ projectId }) => Promise.resolve([...written.values()].filter(entry => entry.projectId === projectId).map(({ thread: { id, title, agent, updatedAt } }) => ({ id, title, agent, updatedAt }))),
    renameThread: unused,
    readThread: ({ projectId, threadId }) => Promise.resolve(written.get(threadId)?.projectId === projectId ? written.get(threadId)?.thread ?? null : null),
    writeThread: ({ projectId, thread }) => { written.set(thread.id, { projectId, thread: structuredClone(thread) }); return Promise.resolve(null); },
    deleteThread: () => Promise.resolve(null),
  };
  let current = settings;
  let ids = 0;
  const session = createAgentSession('ada', {
    bridge,
    flushReaderAnnotations: () => Promise.resolve(),
    requestAccess: () => Promise.resolve({ state: 'account', mcp: { url: 'https://api.papertok.app/mcp', token: 'ptka1.a.b' } }),
    readSettings: () => current,
    saveSettings: (patch) => { current = { ...current, ...patch, enabledAgents: { ...current.enabledAgents, ...patch.enabledAgents }, models: { ...current.models, ...patch.models }, permissions: { ...current.permissions, ...patch.permissions } }; },
    onListsWritten() {},
    notify: (message) => { notices.push(message); },
    // These chats offer nothing for the Reader.
    readerVersion: { show: () => Promise.reject(new Error('unused')), selected: () => Promise.resolve(null), available: () => Promise.resolve({ canAdd: false, reason: 'no_source' }), add: () => Promise.reject(new Error('unused')), previewPdfPassages: () => Promise.resolve(null), warm: () => Promise.resolve(), onProgress: () => () => {}, cancel: () => Promise.resolve() },
    newId: () => `id-${ids += 1}`,
  });
  /** Asks beside `paper` in the chat on screen and waits for the agent to be launched. */
  const ask = async (prompt: string, paper: typeof attention) => {
    const before = turns.length;
    const key = agentPaperKey(paper);
    session.send(prompt, { key, publicKey: key, title: paper.title, file: { markdown: `# ${paper.title}`, fullText: true, scope: 'full' } });
    await waitFor(() => assert.equal(turns.length, before + 1));
    return turns[before].emit;
  };
  /** The panel beside `paper`, open, drawn from the session as its provider would hand it. */
  function Beside({ paper }: { paper: typeof attention }) {
    const state = useSyncExternalStore(session.subscribe, session.getState);
    return panel({ ...session, ...state, settings, agent: 'claude', removeList: () => Promise.resolve({}), restoreList: () => Promise.resolve(), setPanelWidth() {} }, true, paper);
  }
  return { session, notices, ask, Beside };
}

const pause = () => act(() => new Promise(resolve => setTimeout(resolve, 20)));
const LINKED = 'They are in [Attention reading](https://papertok.app/lists/agent_4f2a).';
const pressed = { name: 'List: Attention reading', nth: 0 };

test('back on a paper, the chat that was left stays on screen though the panel opened beside the chat’s own paper meanwhile', async (t) => {
  t.after(() => window.history.replaceState(null, ''));
  const h = realSession();
  h.session.start();
  await pause();
  // A chat started beside one paper, picked from the history beside another, where its link is pressed.
  h.session.showBeside(agentPaperKey(residual));
  const emit = await h.ask('Find papers like this one', residual);
  emit({ type: 'text_delta', text: LINKED });
  emit({ type: 'completed' });
  await pause();
  const left = h.session.getState().chat.id;
  h.session.showBeside(agentPaperKey(attention));
  await h.session.openChat(left);
  window.history.replaceState(null, '');
  saveReaderPlace(null, attention.id, -1, { id: left, project: 'none', top: 0, control: pressed });
  // From the page the link opened, the reader opens the chat's own paper and its panel: the chat stays there.
  h.session.showBeside(agentPaperKey(residual));
  assert.equal(h.session.getState().chat.id, left);

  // Back to the first paper, whose panel opens with the place.
  render(createElement(h.Beside, { paper: attention }));
  await pause();
  assert.equal(h.session.getState().chat.id, left);
  assert.equal(document.activeElement, screen.getByRole('link', { name: 'List: Attention reading' }));
  assert.deepEqual(h.notices, []);
});

test('back on a paper while an answer runs in another project, the chat that was left comes when that answer ends', async (t) => {
  t.after(() => window.history.replaceState(null, ''));
  const h = realSession();
  h.session.start();
  await pause();
  h.session.showBeside(agentPaperKey(attention));
  const first = await h.ask('Find papers on attention', attention);
  first({ type: 'text_delta', text: LINKED });
  first({ type: 'completed' });
  await pause();
  const left = h.session.getState().chat.id;
  window.history.replaceState(null, '');
  saveReaderPlace(null, attention.id, -1, { id: left, project: 'none', top: 0, control: pressed });
  // On the page the link opened, another paper's panel is moved to a project and asked there.
  h.session.showBeside(agentPaperKey(residual));
  h.session.chooseProject('thesis');
  const second = await h.ask('And this one?', residual);

  render(createElement(h.Beside, { paper: attention }));
  await pause();
  assert.equal(h.session.getState().projectId, 'thesis', 'the project cannot change while the answer runs');
  assert.deepEqual(h.session.getState().chat.messages, []);
  assert.ok(screen.getByText('Claude Code is answering in another chat. You can ask here when it ends.'));

  second({ type: 'completed' });
  await pause();
  await pause();
  assert.equal(h.session.getState().projectId, 'none');
  assert.equal(h.session.getState().chat.id, left);
  assert.equal(document.activeElement, screen.getByRole('link', { name: 'List: Attention reading' }));
  assert.deepEqual(h.notices, []);
});

test('a version offered for the Reader is asked in the chat, under the answer that wrote it, beside its own paper only', async () => {
  const offer = {
    kind: 'translation' as const, title: 'Spanish translation of section 3', markdown: 'Hola.', expectedRootFile: 'main.tex', edits: [], replyId: 'r1',
    paperKey: agentPaperKey(attention), chatId: 'chat-1', projectId: 'none', agent: 'codex' as const, status: 'asking' as const,
  };
  const chat = {
    id: 'chat-1', title: 'Translate section 3',
    messages: [
      { role: 'user' as const, id: 'u1', text: 'Translate section 3 into Spanish.', at: '2026-12-03T10:00:00Z' },
      { role: 'agent' as const, id: 'r1', agent: 'codex' as const, at: '2026-12-03T10:00:05Z', status: 'completed' as const, parts: [{ type: 'text' as const, text: 'Hola.' }] },
    ],
  };
  const { session, calls } = fakeSession({ chat, readerOffer: offer });
  const field = () => screen.getByRole('textbox', { name: 'Message to your agent' });
  const view = render(panel(session, true));
  field().focus();
  const log = screen.getByRole('log', { name: 'Conversation' });
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(log.contains(card) && card.closest('.ag-turn')?.textContent?.includes('Hola.'), 'under the answer, in the conversation');
  assert.equal(screen.queryByRole('alertdialog'), null);
  assert.equal(document.activeElement, field(), 'the message field keeps the focus');
  fireEvent.click(screen.getByRole('button', { name: 'Add to Reader' }));
  assert.ok(calls.includes('answerReaderOffer r1 reader'));

  // While the Reader is out of sight, and beside another paper, the question folds away.
  const folded = () => within(card).getAllByRole('button').every(button => button.closest('[inert]'));
  view.rerender(panel(session, true, attention, { readerVisible: false }));
  assert.ok(folded());
  view.rerender(panel(session, true, attention, { readerVisible: true }));
  assert.equal(folded(), false);
  view.rerender(panel(session, true, residual));
  assert.ok(folded());

  // An offer from another chat is not this one's to ask.
  cleanup();
  render(panel({ ...session, readerOffer: { ...offer, chatId: 'chat-2' } }, true));
  assert.equal(screen.queryByRole('group', { name: 'Spanish translation of section 3' }), null);

  // A not_shown offer stays out of chat while the Reader notice is visible, and falls back to the chat card on tabs where Reader notices are hidden (such as Editor).
  cleanup();
  const notShown = { ...offer, status: 'failed' as const, failure: { code: 'not_shown' as const }, error: 'It is in My version, but the Reader has not shown it. Try again to show it.' };
  const retryView = render(panel({ ...session, readerOffer: notShown }, true, attention, { readerVisible: true, readerNoticesVisible: true }));
  assert.equal(screen.queryByRole('group', { name: 'Spanish translation of section 3' }), null);
  retryView.rerender(panel({ ...session, readerOffer: notShown }, true, attention, { readerVisible: true, readerNoticesVisible: false }));
  assert.ok(screen.getByRole('group', { name: 'Spanish translation of section 3' }));
});

test('the card tells the session it shows the offer only while it is on screen', () => {
  const offer = {
    kind: 'translation' as const, title: 'Spanish translation of section 3', markdown: 'Hola.', expectedRootFile: 'main.tex', edits: [], replyId: 'r1',
    paperKey: agentPaperKey(attention), chatId: 'chat-1', projectId: 'none', agent: 'codex' as const, status: 'asking' as const,
  };
  const chat = {
    id: 'chat-1', title: 'Translate section 3',
    messages: [
      { role: 'user' as const, id: 'u1', text: 'Translate section 3 into Spanish.', at: '2026-12-03T10:00:00Z' },
      { role: 'agent' as const, id: 'r1', agent: 'codex' as const, at: '2026-12-03T10:00:05Z', status: 'completed' as const, parts: [{ type: 'text' as const, text: 'Hola.' }] },
    ],
  };
  const shown: string[] = [];
  const { session } = fakeSession({ chat, readerOffer: offer, readerOfferShown: (replyId, where) => { shown.push(`${where} ${replyId}`); } });
  // In a Reader parked under a page, or closed, the card is not in sight: the session is told nothing.
  const view = render(panel(session, true, attention, { readerVisible: false }));
  view.rerender(panel(session, false));
  view.rerender(panel(session, true, residual));
  assert.deepEqual(shown, []);
  view.rerender(panel(session, true));
  assert.deepEqual(shown, ['card r1']);
});

test('a change to My version is confirmed beside its paper only, and its Go to change and Undo reach the session', () => {
  const chat = {
    id: 'chat-1', title: 'Translate section 3',
    messages: [
      { role: 'user' as const, id: 'u1', text: 'Translate section 3 into Spanish.', at: '2026-12-03T10:00:00Z' },
      { role: 'agent' as const, id: 'r1', agent: 'codex' as const, at: '2026-12-03T10:00:05Z', status: 'completed' as const, parts: [{ type: 'text' as const, text: 'Hola.' }] },
    ],
  };
  const translated = {
    changeId: 'change-1', paperKey: agentPaperKey(attention), chatId: 'chat-1', replyId: 'r1', buildId: 'build-1',
    title: 'Spanish translation of section 3', kind: 'translation' as const, author: 'codex' as const, status: 'ready' as const, canUndo: true,
  };
  const elsewhere = { ...translated, changeId: 'change-2', paperKey: agentPaperKey(residual), replyId: null, title: 'Notes on another paper', kind: 'notes' as const };
  const { session, calls } = fakeSession({ chat, readerChanges: [translated, elsewhere] });
  render(panel(session, true));
  const card = screen.getByRole('group', { name: 'Spanish translation of section 3' });
  assert.ok(card.closest('.ag-turn')?.textContent?.includes('Hola.'), 'under the answer that wrote it');
  assert.equal(screen.queryByRole('group', { name: 'Notes on another paper' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Go to change' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  assert.deepEqual(calls.filter(call => call.includes('ReaderChange')), ['goToReaderChange change-1 pointer', 'undoReaderChange change-1 keys']);
});

/** The panel where the viewer puts it, in its stage, as wide as `shown`; its edge takes the pointer. */
function edgeInStage(session: AgentSessionValue, open = true, shown = 400) {
  const view = render(createElement('div', { className: 'pdf-stage', 'data-agent-open': '' }, panel(session, open)));
  const handle = screen.getByRole('separator', { name: 'Agent chat width' });
  Object.assign(handle, { setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => true });
  const aside = handle.closest('aside');
  assert.ok(aside);
  Object.defineProperty(aside, 'getBoundingClientRect', { configurable: true, value: () => ({ left: 0, top: 0, right: shown, bottom: 600, width: shown, height: 600, x: 0, y: 0, toJSON() {} }) });
  const stage = handle.closest<HTMLElement>('.pdf-stage');
  assert.ok(stage);
  return { view, handle, stage };
}
const drawn = () => act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));

test('a drag of the panel\'s edge sets the width on the stage at every frame, follows one pointer, and keeps where it is let go', async () => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  const { handle, stage } = edgeInStage(session);
  fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 400 });
  assert.ok(stage.hasAttribute('data-agent-resizing'), 'the stage keeps the resize arrows while the edge moves');
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 450 });
  await drawn();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '450px', 'the panel and the paper beside it follow before the edge is let go');
  assert.deepEqual(widths, [], 'nothing is kept while it moves');

  // A second pointer neither starts a drag nor moves this one.
  fireEvent.pointerDown(handle, { pointerId: 2, isPrimary: false, button: 0, clientX: 300 });
  fireEvent.pointerMove(handle, { pointerId: 2, isPrimary: false, clientX: 330 });
  await drawn();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '450px');

  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 430 });
  fireEvent.pointerUp(handle, { pointerId: 1, isPrimary: true, clientX: 430 });
  assert.deepEqual(widths, [430], 'the width it is let go at is kept, once');
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '430px');
  assert.equal(stage.hasAttribute('data-agent-resizing'), false);
});

test('a drag of the panel\'s edge that is called off leaves the width it had', async () => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  const { handle, stage } = edgeInStage(session);
  stage.style.setProperty('--agent-user-w', '400px');
  fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 400 });
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 455 });
  await drawn();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '455px');
  fireEvent.pointerCancel(handle, { pointerId: 1, isPrimary: true });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '400px');
  assert.deepEqual(widths, []);
  assert.equal(stage.hasAttribute('data-agent-resizing'), false);
});

test('a key on the panel\'s edge sets the width on the stage at once and keeps it', () => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  const { handle, stage } = edgeInStage(session);
  handle.focus();
  // A 1024px window lets the panel take 45% of it: 460px.
  fireEvent.keyDown(handle, { key: 'End' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '460px');
  assert.deepEqual(widths, [460]);
  assert.equal(document.activeElement, handle, 'the edge keeps the focus');
});

test('a short panel reveals the composer and conversation without moving the reading position inside the log', () => {
  const { session } = fakeSession();
  const view = render(panel(session, false));
  const aside = document.getElementById('agent');
  const field = aside?.querySelector<HTMLTextAreaElement>('.ag-input');
  const log = aside?.querySelector<HTMLElement>('.ag-log');
  assert.ok(aside && field && log);
  let height = 52;
  Object.defineProperties(aside, { clientHeight: { get: () => height }, scrollHeight: { value: 210 } });
  const shown: string[] = [];
  field.scrollIntoView = () => { shown.push('message'); };
  log.scrollIntoView = () => { shown.push('log'); };
  view.rerender(panel(session, true));
  assert.ok(document.activeElement === field);
  assert.deepEqual(shown, ['message']);

  log.scrollTop = 73;
  log.focus({ preventScroll: true });
  assert.deepEqual(shown, ['message', 'log']);
  assert.equal(log.scrollTop, 73);
  height = 420;
  field.focus();
  assert.equal(shown.length, 2, 'ordinary windows need no additional scroll');
  height = 92;
  window.dispatchEvent(new window.Event('resize'));
  assert.deepEqual(shown, ['message', 'log', 'message']);
});

test('opened or closed with the pointer, the panel keeps its look until a frame is drawn, then says it has moved', async () => {
  const { session } = fakeSession();
  let moved = 0;
  const onMoved = () => { moved += 1; };
  const view = render(panel(session, false, attention, { instant: false, onMoved }));
  const aside = document.getElementById('agent');
  assert.ok(aside);
  view.rerender(panel(session, true, attention, { instant: false, onMoved }));
  assert.equal(aside.dataset.hold, 'hidden', 'drawn first as it was, so its slide starts from there');
  await waitFor(() => assert.equal(aside.dataset.hold, undefined));
  await waitFor(() => assert.equal(moved, 1));

  view.rerender(panel(session, false, attention, { instant: false, onMoved }));
  assert.equal(aside.dataset.hold, 'open');
  await waitFor(() => assert.equal(moved, 2));
  assert.equal(aside.dataset.hold, undefined);

  // The shortcut shows it at once: no look is kept, and it has moved once drawn.
  view.rerender(panel(session, true, attention, { instant: true, onMoved }));
  assert.equal(aside.dataset.hold, undefined);
  await waitFor(() => assert.equal(moved, 3));
});

test('closed while it is still sliding open, the panel turns around where it stands', async () => {
  const { session } = fakeSession();
  const view = render(panel(session, false, attention, { instant: false }));
  const aside = document.getElementById('agent');
  assert.ok(aside);
  // A slide that is still running.
  Object.defineProperty(aside, 'getAnimations', { configurable: true, value: () => [{ finished: new Promise(() => {}) }] });
  view.rerender(panel(session, true, attention, { instant: false }));
  await waitFor(() => assert.equal(aside.dataset.hold, undefined));
  view.rerender(panel(session, false, attention, { instant: false }));
  assert.equal(aside.dataset.hold, undefined, 'it is not put back where it started');
});

test('an edge drag that keeps nothing gives the stage back the width kept, which a wider window shows again', async () => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  // 640px kept, of which a narrow window shows 450px.
  const { view, handle, stage } = edgeInStage(session, true, 450);
  stage.style.setProperty('--agent-user-w', '640px');

  fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 450 });
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 420 });
  await drawn();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '420px');
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 450 });
  await drawn();
  fireEvent.pointerUp(handle, { pointerId: 1, isPrimary: true, clientX: 450 });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '640px', 'let go where it began: the 640px kept, not the 450px shown');
  assert.deepEqual(widths, []);

  // The panel goes while its edge is dragged.
  fireEvent.pointerDown(handle, { pointerId: 2, isPrimary: true, button: 0, clientX: 450 });
  fireEvent.pointerMove(handle, { pointerId: 2, isPrimary: true, clientX: 400 });
  await drawn();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '400px');
  view.unmount();
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '640px');
  assert.deepEqual(widths, []);
});

test('a key that asks for the width already shown writes nothing, so the width kept stays', t => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  // A 1000px window shows 450px of the panel at most.
  const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
  t.after(() => { if (width) Object.defineProperty(window, 'innerWidth', width); });
  const { handle, stage } = edgeInStage(session, true, 450);
  stage.style.setProperty('--agent-user-w', '640px');
  fireEvent.keyDown(handle, { key: 'End' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '640px');
  assert.deepEqual(widths, []);
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '434px', 'a step that changes the width still shows it and keeps it');
  assert.deepEqual(widths, [434]);
});

test('at 45% of a window the panel shows a fraction of a pixel past the widest step, which counts as no change', async t => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  // A 1002px window: 640px kept, 450.9px shown, 450px the widest whole width.
  const width = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1002 });
  t.after(() => { if (width) Object.defineProperty(window, 'innerWidth', width); });
  const { handle, stage } = edgeInStage(session, true, 450.9);
  stage.style.setProperty('--agent-user-w', '640px');

  fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 451 });
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 421 });
  await drawn();
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 451 });
  await drawn();
  fireEvent.pointerUp(handle, { pointerId: 1, isPrimary: true, clientX: 451 });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '640px', 'let go where it began');
  fireEvent.keyDown(handle, { key: 'End' });
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '640px', 'keys toward the widest it already shows');
  assert.deepEqual(widths, []);
});

test('a key pressed soon after a drag or a double click steps from the width they left', async () => {
  const widths: number[] = [];
  const { session } = fakeSession({ setPanelWidth(width) { widths.push(width); } });
  const { handle, stage } = edgeInStage(session);
  // Laid out at once, as a browser does: the panel is as wide as the stage says.
  const aside = handle.closest('aside');
  assert.ok(aside);
  Object.defineProperty(aside, 'getBoundingClientRect', { configurable: true, value: () => {
    const shown = Number.parseFloat(stage.style.getPropertyValue('--agent-user-w')) || 400;
    return { left: 0, top: 0, right: shown, bottom: 600, width: shown, height: 600, x: 0, y: 0, toJSON() {} };
  } });
  handle.focus();
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  fireEvent.pointerDown(handle, { pointerId: 1, isPrimary: true, button: 0, clientX: 416 });
  fireEvent.pointerMove(handle, { pointerId: 1, isPrimary: true, clientX: 440 });
  await drawn();
  fireEvent.pointerUp(handle, { pointerId: 1, isPrimary: true, clientX: 440 });
  fireEvent.keyDown(handle, { key: 'ArrowRight' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '456px', 'the right arrow widens from where the drag left the edge');
  fireEvent.doubleClick(handle);
  fireEvent.keyDown(handle, { key: 'ArrowLeft' });
  assert.equal(stage.style.getPropertyValue('--agent-user-w'), '384px', 'the left arrow narrows from where the double click left it');
  assert.deepEqual(widths, [416, 440, 456, 400, 384]);
});

test('the model menu shares the composer with Send and never submits a pending draft', async () => {
  const { session, calls } = fakeSession({
    agents: { status: 'ready', list: [{ id: 'claude', state: 'ready', models: [
      { id: 'opus', name: 'Opus 5.5', isDefault: true }, { id: 'sonnet', name: 'Sonnet 5' },
    ] }] },
    chooseModel(agent, model) { calls.push(`model ${agent} ${model}`); },
  });
  const view = render(panel(session, true));
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  const model = screen.getByRole('button', { name: 'Model: Opus 5.5, Claude Code' });
  const form = field.closest('form');
  assert.ok(form && form.contains(model));
  assert.ok(form.contains(screen.getByRole('button', { name: 'Send' })));
  assert.equal(model.getAttribute('type'), 'button');
  assert.ok(screen.getByRole('button', { name: 'Project: No project' }).closest('header'));
  assert.ok(screen.getByRole('button', { name: 'New chat' }).closest('header'));
  fireEvent.change(field, { target: { value: 'Compare the detectors.' } });
  fireEvent.click(model);
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Sonnet 5' }));
  assert.equal(field.value, 'Compare the detectors.');
  assert.deepEqual(calls.filter(call => /^(send|stop|model)/.test(call)), ['model claude sonnet']);
  view.rerender(panel({ ...session, running: true }, true));
  assert.ok(model.matches(':disabled, [aria-disabled="true"]'));
  assert.ok(form.contains(screen.getByRole('button', { name: 'Stop' })));
});

/** `chat` with every call in it undone, keeping `removed`, as the session marks it after Undo. */
function undoneIn(chat: AgentSessionValue['chat'], removed?: Record<string, unknown>): AgentSessionValue['chat'] {
  return { ...chat, messages: chat.messages.map(message => message.role !== 'agent' ? message
    : { ...message, parts: message.parts.map(part => part.type === 'tool' ? { ...part, undone: true, ...(removed ? { removed } : {}) } : part) }) };
}

test('Undo of a list the chat made keeps what it deleted, and Create again puts that list back under its id', async () => {
  const kept = { name: 'Attention reading', papers: ['1706.03762', '1512.03385', '1409.0473'] };
  const asked: unknown[][] = [];
  const { session } = fakeSession({
    chat: answered,
    removeList(id) { asked.push(['removeList', id]); return Promise.resolve(kept); },
    markUndone(messageId, toolId, removed) { asked.push(['markUndone', messageId, toolId, removed]); },
    restoreList(id, removed) { asked.push(['restoreList', id, removed]); return Promise.resolve(); },
    markRestored(messageId, toolId) { asked.push(['markRestored', messageId, toolId]); },
  });
  const view = render(panel(session, true));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo: remove the list Attention reading' })); });
  assert.deepEqual(asked, [['removeList', 'agent_4f2a'], ['markUndone', 'a1', 'w1', kept]]);
  await waitFor(() => assert.ok(screen.getByText('List removed.')));
  view.rerender(panel({ ...session, chat: undoneIn(answered, kept) }, true));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create the list Attention reading again' })); });
  assert.deepEqual(asked.slice(2), [['restoreList', 'agent_4f2a', kept], ['markRestored', 'a1', 'w1']]);
  await waitFor(() => assert.ok(screen.getByText('List created again.')));
});

const proteinFeed = { id: 'proteinfeed1', name: 'Protein structure', order: 'newest', ingredients: [{ kind: 'keyword', query: 'protein structure' }] } as const;
const feedMade: AgentSessionValue['chat'] = { id: 'c1', title: 'Make a feed', messages: [
  { role: 'user', id: 'q1', at: '', text: 'Make a feed on protein structure' },
  { role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [
    { type: 'text', text: 'Done.' },
    { type: 'tool', id: 'w1', server: 'papertok', tool: 'create_feed', state: 'done', startedAt: 0, ms: 900,
      result: { feed: { id: proteinFeed.id, name: proteinFeed.name, url: `https://papertok.app/feeds/${proteinFeed.id}` } } },
  ] },
] };

/** The panel beside an account whose feeds are `feeds`, recording what it deletes and creates; `refuse` is what creating throws. */
function feedsPanel(session: AgentSessionValue, refuse?: Error, loading = false) {
  const asked: unknown[][] = [];
  const store = {
    status: loading ? 'loading' : 'ready',
    feeds: loading ? [] : [proteinFeed],
    deleteFeed(id: string) { asked.push(['deleteFeed', id]); return Promise.resolve(); },
    createFeed(input: unknown, id: string) { asked.push(['createFeed', input, id]); return refuse ? Promise.reject(refuse) : Promise.resolve(); },
  };
  const feed = { getPositiveExampleIds: () => [], getInterestRunSignals: () => ({ viewedIds: [] }), getRecommendationProfileSnapshot: () => ({ ready: false }) };
  const draw = (current: AgentSessionValue) => createElement(app.AuthContext.Provider, { value: { user: null } },
    createElement(app.FeedContext.Provider, { value: feed },
      createElement(app.CustomFeedsContext.Provider, { value: store },
        createElement(app.LanguageProvider, null,
          createElement(app.Panel, { id: 'agent', open: true, instant: true, arrive: false, session: current, paper: attention, doc: null, abstractShown: true, onClose() {}, onLeaveTo() {}, onOpenCard() {} })))));
  const view = render(draw(session));
  return { asked, rerender: (current: AgentSessionValue) => view.rerender(draw(current)) };
}

/** A feed the chat made, undone with what it was, and the panel asked to create it again. */
async function feedUndoneThenAgain(refuse?: Error) {
  const marked: unknown[][] = [];
  const { session } = fakeSession({
    chat: feedMade,
    markUndone(messageId, toolId, removed) { marked.push(['markUndone', messageId, toolId, removed]); },
    markRestored(messageId, toolId) { marked.push(['markRestored', messageId, toolId]); },
  });
  const { asked, rerender } = feedsPanel(session, refuse);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo: remove the feed Protein structure' })); });
  assert.deepEqual(asked, [['deleteFeed', proteinFeed.id]]);
  assert.deepEqual(marked, [['markUndone', 'a1', 'w1', proteinFeed]], 'Undo keeps the feed as it was');
  rerender({ ...session, chat: undoneIn(feedMade, proteinFeed) });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create the feed Protein structure again' })); });
  assert.deepEqual(asked.slice(1), [['createFeed', proteinFeed, proteinFeed.id]], 'the same feed, under the id its links use');
  return marked.slice(1);
}

const refusals = (title: string) => toast.getToasts().filter(notice => 'title' in notice && notice.title === title);

test('Undo waits for the account’s feeds, so what it deletes can be created again', async () => {
  const marked: unknown[] = [];
  const { session } = fakeSession({ chat: feedMade, markUndone() { marked.push('undone'); } });
  const { asked } = feedsPanel(session, undefined, true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo: remove the feed Protein structure' })); });
  assert.deepEqual([asked, marked], [[], []]);
  await waitFor(() => assert.ok(refusals('The feed could not be removed').length));
});

test('Undo of a feed the chat made keeps it as it was, and Create again makes that feed under its id', async () => {
  const before = refusals('The feed could not be created again').length;
  assert.deepEqual(await feedUndoneThenAgain(), [['markRestored', 'a1', 'w1']]);
  await waitFor(() => assert.ok(screen.getByText('Feed created again.')));
  assert.equal(refusals('The feed could not be created again').length, before);
});

for (const [code, description] of [['taken', 'Another feed has its name now.'], ['feed-limit', 'Your account has no room for another feed.']] as const) {
  test(`a feed that cannot be made again because of ${code} says why and stays undone`, async () => {
    const before = refusals('The feed could not be created again').length;
    assert.deepEqual(await feedUndoneThenAgain(new app.CustomFeedError(code)), [], 'the chat does not mark it made again');
    await waitFor(() => assert.equal(refusals('The feed could not be created again').length, before + 1));
    const notice = refusals('The feed could not be created again').at(-1);
    assert.equal(notice && 'description' in notice ? notice.description : undefined, description);
    assert.ok(!screen.queryByText('Feed created again.'));
    assert.ok(screen.getByRole('button', { name: 'Create the feed Protein structure again' }), 'it can be asked for again');
  });
}
