import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { AgentPassage } from '../../models/reader-passage.ts';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { buildHighlightId } from '../../services/user-highlight-service.ts';
import { loadPaperReader } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { toast } from 'sonner';
import { MemoryRouter } from 'react-router-dom';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';

const paragraphs = ['Saved opening words.', 'passage. Middle of the passage.', 'Saved closing words.', 'An unmarked paragraph.'];
const saved = { id: 'saved', paperId: 'fixture', level: 'university', language: 'en', sectionId: 'intro',
  paragraphIndex: 0, endParagraphIndex: 2, quote: paragraphs[0], endQuote: paragraphs[2], kind: 'user' };
const section = { id: 'intro', heading: 'Introduction', paragraphs };

async function signedSummary(t: TestContext, sections = [section]) {
  const sdk = import.meta.resolve('firebase/firestore');
  const firestore = `
    export * from ${JSON.stringify(sdk + '?original')};
    import { Timestamp } from ${JSON.stringify(sdk + '?original')};
    export const doc = (_, ...parts) => parts.join('/');
    export const collection = doc, query = value => value;
    export const changes = [], notes = [], transaction = {};
    export const updateDoc = async (id, value) => changes.push([id, value.color]);
    export const deleteDoc = async id => {
      if (navigator.onLine === false) throw new Error('Offline');
      changes.push([id, 'delete']);
    };
    export const setDoc = async (id, value) => {
      if (transaction.refuseWrite) throw new Error('Write refused');
      changes.push([id, value.quote, value.endQuote]);
      notes.push(value);
    };
    export const getDoc = async () => ({exists: () => true, data: () => ({sections: ${JSON.stringify(sections)}})});
    let snapshot, rows;
    export const publish = (id, { id: ignored, ...value }, fullText = 0) => {
      rows = [{id, data: () => value}, ...Array.from({ length: fullText }, (_, index) => ({
        id: 'full-' + index, data: () => ({ ...value, level: 'full-text', sectionId: 'b' + index }),
      }))];
      snapshot({ metadata: {}, docs: rows });
    };
    export const runTransaction = async (_, update) => {
      if (transaction.refuseWrite) throw new Error('Write refused');
      let removal, staged;
      const result = await update({
        get: async id => {
          await transaction.read;
          const row = (transaction.remote ?? rows).find(item => item.id === id);
          return { exists: () => !!row, data: () => row?.data() };
        },
        set: (id, value) => { staged = { id, value }; },
        delete: id => { removal = id; },
      });
      if (staged) {
        const { id, value } = staged;
        const committed = { ...value, createdAt: new Timestamp(10 + notes.length, 0) };
        rows = [...rows.filter(row => row.id !== id), { id, data: () => committed }];
        await setDoc(id, committed);
        await transaction.acknowledge;
      }
      if (removal) {
        await deleteDoc(removal);
        rows = rows.filter(row => row.id !== removal);
      }
      return result;
    };
    export const onSnapshot = (_, options, receive) => {
      snapshot = receive;
      publish('saved', ${JSON.stringify(saved)});
      return () => { snapshot = undefined; };
    };
  `;
  const fixtureUrl = 'data:text/javascript,' + encodeURIComponent(firestore);
  const { changes, notes, publish, transaction } = await import(fixtureUrl) as {
    transaction: { read?: Promise<void>; acknowledge?: Promise<void>; refuseWrite?: boolean; remote?: { id: string; data: () => Record<string, unknown> }[] };
    changes: string[][]; notes: Record<string, unknown>[]; publish: (id: string, value: Record<string, unknown>, fullText?: number) => void;
  };
  changes.length = notes.length = 0;
  delete transaction.read;
  delete transaction.acknowledge;
  delete transaction.refuseWrite;
  delete transaction.remote;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: fixtureUrl, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  // OpenAlex captures fetch when the reader module loads.
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname;
    requests.push(path);
    if (path === '/openalex/works') return Response.json({ results: [] });
    return Response.json({ remainingUses: 1, dailyLimit: 10, resetAt: '2026-12-19T00:00:00Z' });
  });
  const app = await loadPaperReader();
  const { firebase, close } = app;
  t.after(async () => { cleanup(); await close(); });
  const user = { uid: 'reader', getIdToken: async () => 'fixture-token' };
  firebase.auth.currentUser = user;
  const writes: string[] = [];
  mockDesktop(() => null);
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { DOMRect: window.DOMRect, Text: window.Text, CSS: window.CSS, HTMLAnchorElement: window.HTMLAnchorElement, NodeFilter: window.NodeFilter });
  t.after(() => {
    for (const key of ['DOMRect', 'Text', 'paperTokDesktop', 'CSS', 'HTMLAnchorElement', 'NodeFilter']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
  });
  Object.assign(window.Range.prototype, { getClientRects: () => [new window.DOMRect(10, 20, 80, 16)], getBoundingClientRect: () => new window.DOMRect() });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { writes.push(text); } } });
  const paper = { id: 'fixture', doi: '10.1234/fixture', title: 'Test summary', arxivId: '2611.00001', authors: [{ name: 'A. Reader', affiliation: 'Fixture institute' }] };

  return { ...app, user, writes, changes, notes, publish, requests, paper, transaction };
}

test('the Mac summary opens the card dialog over Notes and shares its Zotero action with the dock', async t => {
  const { Reader, AuthContext, AnalyticsContext, user, paper } = await signedSummary(t);
  const worker = stubWorker();
  const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => {
    worker.stop();
    toast.dismiss();
    if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  });
  worker.hold('/openalex/works').answer({ results: [] });
  worker.hold('/resources/full-text').answer({ source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001',
    document: '<html lang="en"><body><article class="ltx_document"><section><p class="ltx_p">The published text.</p></section></article></body></html>' });
  worker.hold('/zotero/status').answer({ connected: true, username: 'fixture', sentAt: null });
  const send = worker.hold('/zotero/send');
  const article = paperLegacyAdapter({ ...paper, year: 2026 });
  const details = {
    about: createElement('p', null, 'Review status unknown'),
    links: createElement('a', { href: 'https://doi.org/10.1234/fixture' }, 'DOI'),
    isRead: false, shareUrl: '', notInterested() {}, toggleRead() {},
  };
  const card = { paper: article, menu: { snapshot: () => details, subscribe: () => () => {} } };
  render(createElement(MemoryRouter, null, createElement(AuthContext.Provider, { value: { user, readingPreferences: { aiExplanationLevel: 'university' } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent() {} } },
      createElement(Reader, { paper, card, onClose() {} })))));
  await screen.findByText(paragraphs[3]);
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  const notes = await screen.findByRole('complementary', { name: 'Notes' });
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }), { detail: 1 });
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*Test summary/ });
  assert.ok(within(dialog).getByText('Review status unknown'));
  assert.ok(await within(dialog).findByText('1 min read'));
  assert.equal(within(dialog).getByRole('link', { name: 'DOI' }).getAttribute('href'), 'https://doi.org/10.1234/fixture');
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Cite' }));
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Send to Zotero' }));
  await send.requested();
  await act(async () => send.answer({ sentAt: '2026-11-23T12:00:00Z', highlights: 0 }));
  assert.ok(await within(dialog).findByRole('button', { name: 'Send to Zotero again' }));
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === more));
  assert.ok(screen.getByRole('button', { name: /^Send to Zotero again/ }));
  assert.ok(screen.getByRole('complementary', { name: 'Notes' }) === notes);
});

test('a summary offers the saved highlight menu and leaves unselected text and drafts alone', async t => {
  const { Reader, AuthContext, AnalyticsContext, DesktopPageMenu, DesktopNavigationContext, user, writes, changes, notes, publish, paper } = await signedSummary(t);
  for (const embedded of [true, false]) {
    render(createElement(MemoryRouter, null, createElement(AuthContext.Provider, { value: { user, readingPreferences: { aiExplanationLevel: 'university' } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent() {} } },
        createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
          createElement(DesktopPageMenu, null, createElement(Reader, { paper, embedded, onClose() {} })))))));
    const plain = await screen.findByText(paragraphs[3]);
    const paragraph = plain.closest<HTMLElement>('[data-passage]')!;
    const mark = document.querySelector<HTMLElement>('mark[data-highlight-id="saved"]');
    assert.ok(mark);
    const selection = window.getSelection()!;
    selection.selectAllChildren(plain);
    for (const gesture of [{ button: 2 }, { button: 0, ctrlKey: true }]) {
      fireEvent.mouseUp(mark, gesture);
      assert.ok(!screen.queryByLabelText('Note (optional)'));
      assert.ok(!screen.queryByText('Copy text'));
    }
    fireEvent.mouseDown(mark, { button: 0, ctrlKey: true });
    assert.equal(fireEvent.contextMenu(mark, { button: 0, ctrlKey: true }), false);
    fireEvent.mouseUp(mark, { button: 0 });
    fireEvent.click(mark, { button: 0, detail: 1 });
    const menu = await screen.findByRole('menu', { name: 'Highlight actions' });
    assert.ok(within(menu).getByRole('menuitem', { name: 'Show in Notes' }));
    assert.equal(within(menu).queryByRole('menuitem', { name: 'Copy note' }), null);
    assert.equal(within(menu).getByRole('menuitem', { name: 'Delete highlight' }).getAttribute('aria-keyshortcuts'), null);
    fireEvent.keyDown(menu, { key: 'c', metaKey: true });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
    assert.equal(writes.at(-1), paragraphs.slice(0, 3).join('\n\n'));
    fireEvent.contextMenu(mark, { button: 2 });
    fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'o', metaKey: true });
    const panel = await screen.findByRole('complementary', { name: 'Notes' });
    const quote = within(panel).getByRole('button', { name: /^Saved opening words/ });
    fireEvent.keyDown(quote, { key: 'F10', shiftKey: true });
    fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'c', metaKey: true });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
    assert.equal(writes.at(-1), paragraphs.slice(0, 3).join('\n\n'));
    fireEvent.keyDown(quote, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Go to passage' }));
    await waitFor(() => assert.equal(document.activeElement === mark.closest('[data-passage]'), true));
    fireEvent.click(within(panel).getByRole('button', { name: 'Close notes' }));
    fireEvent.contextMenu(mark, { button: 2 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Change colour…' }));
    const teal = await screen.findByLabelText('Teal');
    fireEvent.click(teal);
    await waitFor(() => assert.ok(!screen.queryByText('Copy text')));
    assert.deepEqual(changes.at(-1), ['saved', 'teal']);

    fireEvent.contextMenu(plain, { button: 0, ctrlKey: true });
    fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
    assert.equal(screen.queryByRole('menu'), null);
    assert.equal(screen.queryByLabelText('Note (optional)'), null);
    assert.equal(selection.toString(), '');
    selection.selectAllChildren(plain);
    fireEvent.mouseDown(plain, { button: 2, clientX: 25, clientY: 23 });
    fireEvent.contextMenu(plain, { button: 2, clientX: 25, clientY: 23 });
    const selected = await screen.findByRole('menu', { name: 'Text actions' });
    assert.ok(within(selected).getByRole('menuitem', { name: 'Copy selected text' }));
    assert.equal(selection.toString(), paragraphs[3]);
    fireEvent.keyDown(selected, { key: 'Escape' });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
    fireEvent.mouseDown(plain, { button: 0 });
    selection.selectAllChildren(plain);
    fireEvent.mouseUp(plain, { button: 0 });
    await screen.findByLabelText('Note (optional)');
    assert.equal(fireEvent.contextMenu(mark, { button: 2, clientX: 12, clientY: 360 }), false);
    const other = await screen.findByRole('menu', { name: 'Highlight actions' });
    fireEvent.keyDown(other, { key: 'Escape' });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
    const again = screen.getByText(paragraphs[3]);
    fireEvent.mouseDown(again, { button: 0 });
    selection.selectAllChildren(again);
    fireEvent.mouseUp(again, { button: 0 });
    const field = await screen.findByLabelText<HTMLTextAreaElement>('Note (optional)');
    fireEvent.change(field, { target: { value: 'Keep this draft' } });
    for (const target of [mark, document.querySelectorAll('.rd-p')[1]]) {
      fireEvent.mouseDown(target, { button: 0, ctrlKey: true });
      fireEvent.contextMenu(target, { button: 0, ctrlKey: true });
      fireEvent.mouseUp(target, { button: 0, ctrlKey: true });
      assert.equal(screen.getByLabelText<HTMLTextAreaElement>('Note (optional)').value, 'Keep this draft');
      assert.ok(!screen.queryByText('Copy text'));
    }
    fireEvent.click(screen.getByLabelText('Copy selected text'));
    assert.equal(writes.at(-1), paragraphs[3]);
    fireEvent.keyDown(field, { key: 'Escape' });
    const scroll = paragraph.closest<HTMLElement>('.rd-scroll')!;
    t.mock.method(scroll, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 400, 300));
    fireEvent.keyDown(paragraph, { key: 'Enter' });
    const handle = await screen.findByRole('button', { name: 'Extend selection start' });
    handle.focus();
    fireEvent.keyDown(handle, { key: 'Escape' });
    await waitFor(() => assert.equal(screen.queryByLabelText('Note (optional)'), null));
    assert.equal(document.activeElement, paragraph);
    assert.ok(paragraph.isConnected);
    assert.equal(fireEvent.contextMenu(mark, { button: 2 }), false);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
    await waitFor(() => assert.deepEqual(changes.at(-1), ['saved', 'delete']));
    assert.ok(!document.querySelector('mark[data-highlight-id="saved"]'));
    if (embedded) {
      const blocks = document.querySelectorAll<HTMLParagraphElement>('.rd-p');
      // Both ends of this paragraph read "passage.". Select the second one.
      const repeated = blocks[1];
      const tail = repeated.querySelector('[data-start]')!.firstChild!;
      const position = paragraphs[1].lastIndexOf('passage.');
      selection.setBaseAndExtent(tail, position, tail, paragraphs[1].length);
      fireEvent.mouseDown(repeated, { button: 0 });
      fireEvent.mouseUp(repeated, { button: 0 });
      await screen.findByLabelText('Note (optional)');
      assert.equal(Number(repeated.querySelector<HTMLElement>('.rd-mark--pending')?.dataset.start), position);
      fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Compare the second occurrence.' } });
      fireEvent.keyDown(screen.getByLabelText('Note (optional)'), { key: 'Enter' });
      await waitFor(() => assert.equal(Number(repeated.querySelector<HTMLElement>('mark:not(.rd-mark--pending)')?.dataset.start), position));
      const same = repeated.querySelector('mark')!;
      selection.selectAllChildren(same);
      fireEvent.mouseDown(same, { button: 0 });
      fireEvent.mouseUp(same, { button: 0 });
      await screen.findByLabelText('Note (optional)');
      fireEvent.click(screen.getByRole('radio', { name: 'Violet' }));
      const before = notes.length;
      act(() => publish(changes.at(-1)![0], notes.at(-1)!));
      fireEvent.contextMenu(repeated.querySelector('.rd-mark--pending')!, { button: 2 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
      await waitFor(() => assert.equal(notes.length, before + 1));
      assert.equal(notes.at(-1)?.occurrence, 1);
      assert.equal(notes.at(-1)?.note, 'Compare the second occurrence.');
      assert.equal(notes.at(-1)?.color, 'violet');
      act(() => publish(changes.at(-1)![0], notes.at(-1)!));
      fireEvent.contextMenu(repeated.querySelector('mark')!, { button: 2 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
      await waitFor(() => assert.equal(repeated.querySelector('mark'), null));
      for (const size of [1, 7]) {
        for (const shortStart of [true, false]) {
          const first = blocks[1];
          const last = blocks[3];
          const opening = shortStart ? paragraphs[1].slice(-size) : paragraphs[1];
          const ending = paragraphs[3].slice(0, size);
          const range = document.createRange();
          const startNode = first.querySelector('[data-start]')!.firstChild!;
          const endNode = last.querySelector('[data-start]')!.firstChild!;
          range.setStart(startNode, paragraphs[1].length - opening.length);
          range.setEnd(endNode, ending.length);
          selection.removeAllRanges();
          selection.addRange(range);
          fireEvent.mouseDown(last, { button: 0 });
          fireEvent.mouseUp(last, { button: 0 });
          const editor = await screen.findByLabelText<HTMLTextAreaElement>('Note (optional)');
          const expected = [opening, paragraphs[2], ending].join('\n\n');
          const dialog = editor.closest('[role="dialog"]')!;
          assert.equal(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent, expected);
          const firstMark = first.querySelector<HTMLElement>('.rd-mark--pending');
          assert.equal(firstMark?.textContent, opening);
          assert.equal(Number(firstMark?.dataset.start), paragraphs[1].length - opening.length);
          assert.equal(last.querySelector('.rd-mark--pending')?.textContent, ending);
          fireEvent.click(screen.getByLabelText('Copy selected text'));
          assert.equal(writes.at(-1), expected);
          const save = screen.getByLabelText<HTMLButtonElement>('Save highlight');
          assert.equal(save.disabled, shortStart);
          if (shortStart) {
            assert.match(document.getElementById(editor.getAttribute('aria-describedby')!)!.textContent, /first paragraph/);
            fireEvent.keyDown(editor, { key: 'Escape' });
          } else {
            fireEvent.click(save);
            await waitFor(() => assert.deepEqual(changes.at(-1)?.slice(1), [opening, ending]));
            act(() => publish(changes.at(-1)![0], notes.at(-1)!));
            const savedMark = last.querySelector<HTMLElement>('mark[data-highlight-id]')!;
            assert.equal(savedMark.textContent, ending);
            fireEvent.contextMenu(savedMark, { button: 2 });
            fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
            await waitFor(() => assert.ok(!savedMark.isConnected));
          }
        }
      }
    }
    cleanup();
  }
});

test('the standalone summary repairs an already enriched paper before displaying its byline', async t => {
  const worker = stubWorker();
  const institutions = worker.hold('/openalex/works');
  worker.hold('/openalex/institutions/I99020').answer({ id: 'https://openalex.org/I99020' });
  const { Reader, AuthContext, AnalyticsContext, close } = await loadPaperReader();
  t.after(async () => { cleanup(); await close(); worker.stop(); });
  const paper: Paper = {
    id: 'openalex:W99020', title: 'Saved summary paper', abstract: '', authors: ['Ada Example'],
    sources: { primary: 'arxiv', enrichedBy: ['openalex'] },
  };
  render(createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: null, readingPreferences: { aiExplanationLevel: 'university' } } },
      createElement(AnalyticsContext.Provider, { value: { trackEvent() {} } },
        createElement(Reader, { paper, embedded: false, onClose() {} })))));
  await institutions.requested(1000);
  assert.equal(document.querySelector('.rd-doc-byline'), null);
  await act(async () => { institutions.answer({ results: [{
    id: 'https://openalex.org/W99020', authorships: [{ author: { display_name: 'Ada Example' }, institutions: [{ id: 'https://openalex.org/I99020', display_name: 'Summary Institute' }] }],
  }] }); });
  assert.ok(await screen.findByText('Summary Institute'));
  assert.ok(screen.getByRole('heading', { name: 'Saved summary paper' }));
});

// The standalone summary loads the chat bundle on demand. Wait for its
// composer separately from checking the actions on the answer.
function waitForAgentInput() {
  return screen.findByRole('textbox', { name: 'Message to your agent' }, { timeout: 5000 });
}

/** Ask AI takes the passage to the chat; nothing is sent until the reader asks. */
async function explainFromChat(sent: readonly unknown[]) {
  const before = sent.length;
  fireEvent.click(await screen.findByRole('button', { name: 'Ask AI' }), { detail: 1 });
  const chips = await screen.findByRole('list', { name: 'Suggestions' }, { timeout: 5000 });
  assert.equal(sent.length, before);
  fireEvent.click(within(chips).getByRole('button', { name: 'Explain' }));
  await waitFor(() => assert.equal(sent.length, before + 1));
}

async function summaryChat(t: TestContext, sections = [section]) {
  const summary = await signedSummary(t, sections);
  const {
    Reader, AuthContext, AnalyticsContext, DesktopPageMenu, DesktopNavigationContext, AgentSessionContext,
    CustomFeedsContext, FeedContext, LanguageContext, user, paper,
  } = summary;
  const sent: Parameters<AgentSessionValue['send']>[] = [];
  const opened: string[] = [];
  const chat = { id: 'chat', title: 'The result', messages: [] } satisfies AgentSessionValue['chat'];
  const session = {
    agents: { status: 'ready', list: [{ id: 'codex', state: 'ready' }] },
    settings: { panelWidth: 400, enabledAgents: { codex: true }, models: {} },
    agent: 'codex', projects: [], projectId: 'none', threads: [], running: false, runningElsewhere: null,
    announcement: { text: '', n: 0 }, readerOffer: null, readerChanges: [],
    showBeside(key: string) { opened.push(key); },
    send(...args: Parameters<AgentSessionValue['send']>) { sent.push(args); },
  };
  const nav = new DesktopNavigation(history);
  const tree = (messages: AgentSessionValue['chat']['messages'] = []) => createElement(MemoryRouter, null,
    createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AuthContext, { value: { user, readingPreferences: { aiExplanationLevel: 'university' } } },
        createElement(AnalyticsContext, { value: { trackEvent() {} } },
          createElement(FeedContext, { value: {} }, createElement(CustomFeedsContext, { value: { feeds: [] } },
            createElement(AgentSessionContext, { value: { ...session, chat: { ...chat, messages } } },
              createElement(DesktopNavigationContext, { value: nav },
                createElement(DesktopPageMenu, null, createElement(Reader, { paper, embedded: false, onClose() {} }))))))))));
  const view = render(tree());
  const plain = await screen.findByText(paragraphs[3]);
  const paragraph = plain.closest<HTMLElement>('[data-passage]')!;
  const scroll = paragraph.closest<HTMLElement>('.rd-scroll')!;
  t.mock.method(scroll, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 400, 300));
  return { ...summary, sent, opened, view, paragraph, tree };
}

async function summaryWithComposer(t: TestContext, sections = [section]) {
  const summary = await summaryChat(t, sections);
  // Load the chat module before starting the timeouts for its controls.
  await act(async () => { await summary.AgentPanel.preload(); });
  return summary;
}

test('a summary attributes restored agent marks to AI until the reader adds a personal note', async t => {
  const { publish, changes } = await summaryChat(t);
  const passage = { ...saved, kind: 'agent', note: 'Check the result.', color: 'teal' };
  const id = buildHighlightId(passage);
  act(() => publish(id, passage));
  fireEvent.click(await screen.findByRole('button', { name: 'Note 1' }));
  assert.ok(await screen.findByText(/^AI · /));
  fireEvent.keyDown(screen.getByText(/^AI · /), { key: 'Escape' });
  const toggle = screen.getByRole('button', { name: 'AI highlights' });
  fireEvent.click(toggle);
  assert.ok(!screen.queryByRole('button', { name: 'Note 1' }));
  fireEvent.click(toggle);
  const mark = document.querySelector<HTMLElement>('mark.rd-mark--ai');
  assert.ok(mark);
  assert.equal(mark.dataset.color, 'teal');
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Show in Notes' }));
  const panel = within(await screen.findByRole('complementary', { name: 'Notes' }));
  fireEvent.click(panel.getByRole('tab', { name: 'AI 1' }));
  await panel.findByRole('tab', { name: 'AI 1', selected: true });

  act(() => publish(id, { ...passage, note: undefined }));
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Show in Notes' }));
  await waitFor(() => assert.ok(document.activeElement?.classList.contains('vn-goto')));
  assert.ok(panel.getByRole('tab', { name: 'AI 1', selected: true }));
  assert.ok(panel.getByText('AI highlight'));

  act(() => publish(id, { ...passage, kind: 'user', note: 'My note.\n\nFrom your agent\nCheck the result.' }));
  assert.ok(panel.getByRole('tab', { name: 'AI 0', selected: true }));
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByRole('button', { name: 'Note 1' }));
  assert.ok(await screen.findByText(/^Yours · /));
  assert.deepEqual(changes, []);
});

test('a summary selection ending at the next paragraph break copies and explains both selected paragraphs', async t => {
  const { sent, writes } = await summaryChat(t);
  const blocks = document.querySelectorAll('.rd-p');
  const first = blocks[0].querySelector('[data-start]')!.firstChild!;
  const after = blocks[2].querySelector('[data-start]')!.firstChild!;
  fireEvent.mouseDown(blocks[0], { button: 0 });
  window.getSelection()!.setBaseAndExtent(first, 0, after, 0);
  fireEvent.mouseUp(blocks[2], { button: 0 });
  await screen.findByLabelText('Note (optional)');
  const last = blocks[1].querySelector('.rd-mark--pending');
  assert.equal(last?.textContent, paragraphs[1]);
  assert.equal(blocks[2].querySelector('.rd-mark--pending'), null);
  const expected = paragraphs.slice(0, 2).join('\n\n');
  for (const name of ['Copy selected text', 'Explain selection']) {
    fireEvent.mouseDown(last, { button: 2 });
    fireEvent.contextMenu(last, { button: 2 });
    fireEvent.click(await screen.findByRole('menuitem', { name }));
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  }
  assert.deepEqual(writes, [expected]);
  await waitFor(() => assert.equal(sent.length, 1));
  const passage = sent[0][2]?.passage;
  assert.equal(passage?.text, expected);
  assert.equal(passage?.endQuote, paragraphs[1]);
  assert.deepEqual(passage?.summary, { level: 'university', paragraphIndex: 0, endParagraphIndex: 1 });
});

test('Copy, Explain and Add note agree on a summary selection that keeps a literal font command', async t => {
  const quote = '\\textbf{$10}';
  const extra = 'cost $5 and ' + quote + ' rebate for every buyer';
  const { sent, writes, view, tree, notes } = await summaryWithComposer(t, [{ ...section, paragraphs: [...paragraphs, extra] }]);
  const paragraph = document.querySelectorAll('.rd-p')[4];
  const run = [...paragraph.querySelectorAll('[data-start]')].find(node => node.textContent.includes(quote))!;
  const offset = run.textContent.indexOf(quote);
  fireEvent.mouseDown(run, { button: 0 });
  window.getSelection()!.setBaseAndExtent(run.firstChild!, offset, run.firstChild!, offset + quote.length);
  fireEvent.mouseUp(run, { button: 0 });
  await screen.findByLabelText('Note (optional)');
  assert.equal(paragraph.querySelector('.rd-mark--pending')?.textContent, quote);
  fireEvent.click(screen.getByLabelText('Copy selected text'));
  assert.equal(writes.at(-1), quote);
  await explainFromChat(sent);
  const [prompt, context, options] = sent[0];
  const passage = options?.passage;
  assert.ok(context && passage);
  assert.equal(passage.text ?? passage.quote, quote);
  view.rerender(tree([
    { role: 'user', id: 'question', text: prompt, passage, at: '' },
    { role: 'agent', id: 'response', status: 'completed', agent: 'codex', at: '', paperKey: context.key,
      parts: [{ type: 'text', text: 'The rebate applies to each buyer.' }] },
  ]));
  await waitForAgentInput();
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  await waitFor(() => assert.equal(notes.at(-1)?.quote, quote));
  assert.equal(paragraph.querySelector('mark')?.textContent, quote);
});

test('a summary selection that includes heading text keeps native Copy and offers no partial passage actions', async t => {
  const { writes } = await summaryChat(t, [section, { id: 'later', heading: 'Results', paragraphs: ['A final result.'] }]);
  const first = screen.getByText(paragraphs[2]);
  const last = screen.getByText(paragraphs[3]);
  const heading = document.querySelectorAll('.rd-section-title')[1];
  const selection = window.getSelection()!;
  fireEvent.mouseDown(first, { button: 0 });
  selection.setBaseAndExtent(first, 0, heading.firstChild!, 3);
  const expected = selection.toString();
  fireEvent.mouseUp(heading, { button: 0 });
  assert.equal(selection.toString(), expected);
  assert.equal(screen.queryByLabelText('Note (optional)'), null);
  fireEvent.mouseDown(last, { button: 2, clientX: 25, clientY: 23 });
  fireEvent.contextMenu(last, { button: 2, clientX: 25, clientY: 23 });
  const menu = await screen.findByRole('menu', { name: 'Text actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Explain selection' }), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy selected text' }));
  await waitFor(() => assert.deepEqual(writes, [expected]));
});

test('a summary selection leaves a later formatted note with the same words intact', async t => {
  const opening = 'An earlier sample measurement';
  const text = opening + ', then a different \\textbf{sample measurement}.';
  const { changes, notes, publish } = await summaryChat(t, [{ ...section, paragraphs: [...paragraphs, text] }]);
  const original = {
    paperId: 'fixture', paperTitle: 'Test summary', language: 'en', level: 'university', sectionId: 'intro',
    paragraphIndex: 4, quote: '\\textbf{sample measurement}', kind: 'user', note: 'About the second measurement.',
  };
  const id = buildHighlightId(original);
  act(() => publish(id, original));
  const paragraph = document.querySelectorAll('.rd-p')[4];
  const mark = paragraph.querySelector('mark')!;
  const first = paragraph.querySelector('[data-start]')!;
  const last = first.textContent.length < opening.length ? mark : first;
  fireEvent.mouseDown(first, { button: 0 });
  window.getSelection()!.setBaseAndExtent(first.firstChild!, 0, last.firstChild!, opening.length - Number(last.getAttribute('data-start')));
  fireEvent.mouseUp(last, { button: 0 });
  fireEvent.click(await screen.findByRole('button', { name: 'Save highlight' }));
  await waitFor(() => assert.equal(notes.length, 1));
  assert.equal(notes[0].quote, opening);
  assert.ok(!notes[0].note);
  assert.ok(!changes.some(([key, action]) => key === id && action === 'delete'));
  assert.deepEqual([...paragraph.querySelectorAll('mark')].map(run => run.dataset.start), ['0', '48']);
});

test('highlighting the first repeated phrase in a saved summary mark keeps its location and note', async t => {
  const text = 'The control group improved and the control group persisted.';
  const { changes, notes, publish } = await summaryChat(t, [{ ...section, paragraphs: [...paragraphs, text] }]);
  const original = {
    paperId: 'fixture', paperTitle: 'Test summary', language: 'en', level: 'university', sectionId: 'intro',
    paragraphIndex: 4, quote: 'The control group improved', kind: 'user', note: 'Compare the controls.',
  };
  const id = buildHighlightId(original);
  act(() => publish(id, original));
  const mark = screen.getByText(original.quote, { selector: 'mark' });
  const paragraph = mark.closest('p')!;
  fireEvent.mouseDown(mark, { button: 0 });
  window.getSelection()!.setBaseAndExtent(mark.firstChild!, 4, mark.firstChild!, 17);
  fireEvent.mouseUp(mark, { button: 0 });
  await screen.findByLabelText('Note (optional)');
  const pending = paragraph.querySelector('.rd-mark--pending')!;
  assert.equal(pending.textContent, 'control group');
  fireEvent.contextMenu(pending, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
  await waitFor(() => assert.equal(notes.length, 1));
  assert.equal(notes[0].quote, 'control group');
  assert.equal(notes[0].note, original.note);
  await waitFor(() => assert.deepEqual(changes.at(-1), [id, 'delete']));
  assert.deepEqual([...paragraph.querySelectorAll('mark')].map(run => run.dataset.start), ['4']);
});

test('Ask AI on a summary passage opens the chat with it attached and waits for the question', async t => {
  const { paragraph, sent, opened } = await summaryWithComposer(t);
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: 'Ask AI' }));
  const input = await waitForAgentInput();
  await waitFor(() => assert.ok(input === document.activeElement));
  assert.ok(opened[0]);
  assert.equal(sent.length, 0);
  assert.equal(input.textContent, '');
  assert.ok(screen.getByRole('button', { name: /^Go to passage in/, description: paragraphs[3] }));
  assert.ok(!screen.queryByLabelText('Note (optional)'), 'the selection’s own box has closed');
  fireEvent.change(input, { target: { value: 'Compared with what?' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0][0], 'Compared with what?');
  assert.equal(sent[0][2]?.passage?.quote, paragraphs[3]);
  assert.ok(!screen.queryByRole('button', { name: /^Go to passage in/ }), 'the passage goes with the question');
});

test('a question typed with the selection is sent as written', async t => {
  const { paragraph, sent } = await summaryChat(t);
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  fireEvent.change(await screen.findByLabelText('Note (optional)'), { target: { value: 'Who pays the rebate?' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal(sent[0][0], 'Who pays the rebate?');
});

async function answeredSummary(t: TestContext) {
  const summary = await summaryWithComposer(t);
  const { sent, tree, view, paragraph } = summary;
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  await explainFromChat(sent);
  const [prompt, context, options] = sent[0];
  assert.ok(context && options?.passage);
  view.rerender(tree([
    { role: 'user', id: 'question', text: prompt, passage: options.passage, at: '' },
    { role: 'agent', id: 'response', status: 'completed', agent: 'codex', at: '', paperKey: context.key,
      parts: [{ type: 'text', text: 'A new note.' }] },
  ]));
  await waitForAgentInput();
  return summary;
}

test('a summary can recolour a pending AI note and retry Delete after its revision arrives', async t => {
  const { paragraph, changes, notes, transaction, publish } = await answeredSummary(t);
  for (const action of ['delete', 'violet']) {
    let release!: () => void;
    transaction.read = new Promise<void>(resolve => { release = resolve; });
    const start = changes.length;
    fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
    const mark = paragraph.querySelector('mark.rd-mark--ai')!;
    const id = mark.getAttribute('data-highlight-id')!;
    fireEvent.contextMenu(mark, { button: 2 });
    if (action === 'delete') {
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
      await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && /Check Notes.*try again/.test(String(item.title)))));
      assert.ok(mark.isConnected);
      assert.deepEqual(changes.slice(start), []);
    } else {
      fireEvent.click(await screen.findByRole('menuitem', { name: /Change colou?r/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Violet' }));
    }
    await act(async () => { release(); });
    if (action === 'delete') {
      assert.deepEqual(changes.slice(start), [[id, paragraphs[3], undefined]]);
      assert.ok(paragraph.querySelector('mark.rd-mark--ai'));
      act(() => publish(id, notes[0]));
      fireEvent.contextMenu(paragraph.querySelector('mark.rd-mark--ai')!, { button: 2 });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
    }
    await waitFor(() => assert.equal(changes.length, start + 2));
    assert.deepEqual(changes.slice(start), [[id, paragraphs[3], undefined], [id, action]]);
    if (action === 'delete') {
      act(() => publish('saved', saved));
      assert.equal(paragraph.querySelector('mark.rd-mark--ai'), null);
    }
  }
});

test('a summary can delete a confirmed AI note while still waiting for its save response', async t => {
  const { paragraph, changes, notes, transaction, publish } = await answeredSummary(t);
  let acknowledge!: () => void;
  transaction.acknowledge = new Promise<void>(resolve => { acknowledge = resolve; });
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  await waitFor(() => assert.equal(notes.length, 1));
  act(() => publish(changes[0][0], notes[0]));
  const mark = paragraph.querySelector('mark.rd-mark--ai')!;
  const id = mark.getAttribute('data-highlight-id')!;
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
  await waitFor(() => assert.ok(!mark.isConnected));
  assert.deepEqual(changes, [[id, paragraphs[3], undefined]]);
  await act(async () => { acknowledge(); });
  await waitFor(() => assert.deepEqual(changes, [[id, paragraphs[3], undefined], [id, 'delete']]));
  assert.equal(paragraph.querySelector('mark.rd-mark--ai'), null);
});

test('deleting a pending answer leaves a conflicting note from another device intact and visible', async t => {
  const { paragraph, changes, transaction, publish } = await answeredSummary(t);
  let release!: () => void;
  transaction.read = new Promise<void>(resolve => { release = resolve; });
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  const mark = paragraph.querySelector('mark.rd-mark--ai')!;
  const id = mark.getAttribute('data-highlight-id')!;
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.ok(mark.isConnected);
  act(() => publish(id, {
    paperId: 'fixture', level: 'university', language: 'en', sectionId: 'intro', paragraphIndex: 3,
    quote: paragraphs[3], kind: 'ai', note: 'Saved elsewhere.',
  }));
  await act(async () => { release(); });
  assert.deepEqual(changes, []);
  assert.ok(await screen.findByRole('button', { name: 'Replace AI note' }));
  assert.equal(paragraph.querySelector('mark.rd-mark--ai')?.getAttribute('data-highlight-id'), id);
});

test('a queued Delete keeps an AI note edited elsewhere after the save committed but before it answered', async t => {
  const { paragraph, changes, notes, transaction, publish } = await answeredSummary(t);
  let acknowledge!: () => void;
  transaction.acknowledge = new Promise<void>(resolve => { acknowledge = resolve; });
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  await waitFor(() => assert.equal(notes.length, 1));
  act(() => publish(changes[0][0], notes[0]));
  const mark = paragraph.querySelector('mark.rd-mark--ai')!;
  const id = mark.getAttribute('data-highlight-id')!;
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
  await waitFor(() => assert.ok(!mark.isConnected));
  assert.equal(notes[0].note, 'A new note.');
  act(() => publish(id, { ...notes[0], note: 'Changed on my other computer.' }));
  await act(async () => { acknowledge(); });
  assert.deepEqual(changes, [[id, paragraphs[3], undefined]]);
  assert.ok(await screen.findByRole('button', { name: 'Replace AI note' }));
  fireEvent.click(screen.getByRole('button', { name: /^Notes/ }));
  assert.ok(await screen.findByText('Changed on my other computer.'));
  toast.dismiss();
});

test('the Mac summary asks the local agent once for the selection and adds its answer beside that paragraph', async t => {
  const { paragraph, sent, opened, tree, view, notes, changes, publish, requests } = await summaryWithComposer(t);
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  assert.ok(await screen.findByRole('button', { name: 'Ask AI' }));
  const pending = paragraph.querySelector('.rd-mark--pending')!;
  fireEvent.mouseDown(pending, { button: 2 });
  fireEvent.contextMenu(pending, { button: 2 });
  const actions = await screen.findByRole('menu', { name: 'Passage actions' });
  assert.ok(within(actions).getByRole('menuitem', { name: 'Explain selection' }));
  assert.ok(screen.getByRole('button', { name: 'Extend selection end', hidden: true }));
  fireEvent.keyDown(actions, { key: 'Escape' });
  assert.ok(await screen.findByLabelText('Note (optional)'));
  assert.equal(paragraph.querySelector('.rd-mark--pending')?.textContent, paragraphs[3]);
  const end = screen.getByRole('button', { name: 'Extend selection end' });
  fireEvent.mouseDown(end, { button: 2 });
  fireEvent.contextMenu(end, { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Passage actions' }), { key: 'Escape' });
  await screen.findByLabelText('Note (optional)');
  fireEvent.keyDown(end, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Passage actions' }), { key: 'j', metaKey: true });
  await waitFor(() => assert.equal(sent.length, 1));
  assert.deepEqual(requests.filter(path => path.includes('/ai/') && !path.endsWith('/ai/quota')), []);
  const [prompt, context, options] = sent[0];
  assert.ok(context);
  assert.equal(opened[0], context.key);
  assert.equal(context.summaryLevel, 'university');
  assert.equal(context.file.fullText, false);
  assert.equal(context.file.scope, 'none');
  const passage = options?.passage;
  assert.ok(passage);
  assert.equal(passage.quote, paragraphs[3]);
  assert.deepEqual(passage.summary, { level: 'university', paragraphIndex: 3 });
  const reply = (selected: AgentPassage) => tree([
    { role: 'user', id: 'question', text: prompt, passage: selected, at: '2026-12-01T10:00:00Z' },
    { role: 'agent', id: 'response', status: 'completed', agent: 'codex', at: '2026-12-01T10:00:01Z', paperKey: context.key,
      parts: [{ type: 'text', text: 'It describes a point of comparison.' }] },
  ]);
  const input = await waitForAgentInput();
  await waitFor(() => assert.equal(input === document.activeElement, true));
  paragraph.focus();
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  await explainFromChat(sent);
  await waitFor(() => assert.equal(input === document.activeElement, true));
  view.rerender(reply({ ...passage, summary: undefined }));
  assert.equal(screen.queryByRole('button', { name: 'Add note' }), null);
  view.rerender(reply({ ...passage, summary: { level: 'researcher', paragraphIndex: 3 } }));
  assert.equal(screen.queryByRole('button', { name: 'Add note' }), null);
  view.rerender(reply({ ...passage, quote: 'An outdated summary.' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  assert.equal(notes.length, 0);
  view.rerender(reply(passage));
  act(() => publish('saved', saved, 199));
  const full = await screen.findByRole('button', { name: 'Add note', description: /200 notes and highlights/ });
  assert.equal(full.getAttribute('aria-disabled'), 'true');
  fireEvent.click(full);
  assert.equal(notes.length, 0);
  act(() => publish('saved', saved, 198));
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  const savedButton = await screen.findByRole('button', { name: 'View note' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'ai');
  assert.equal(notes[0].level, 'university');
  assert.equal(notes[0].paragraphIndex, 3);
  assert.equal(notes[0].note, 'It describes a point of comparison.');
  const mark = paragraph.querySelector('mark.rd-mark--ai')!;
  assert.equal(mark.getAttribute('data-color'), 'yellow');
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: /Change colou?r/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Violet' }));
  const id = mark.getAttribute('data-highlight-id')!;
  await waitFor(() => assert.deepEqual(changes.at(-1), [id, 'violet']));
  act(() => publish(id, { ...notes[0], note: 'An earlier answer.', color: 'violet' }, 199));
  fireEvent.click(await screen.findByRole('button', { name: 'Replace AI note' }));
  await waitFor(() => assert.equal(notes.length, 2));
  assert.equal(notes[1].note, 'It describes a point of comparison.');
  assert.equal(notes[1].color, 'violet');
  act(() => publish(id, notes[1], 199));
  await waitFor(() => assert.equal(paragraph.querySelector('mark.rd-mark--ai')?.getAttribute('data-color'), 'violet'));
  savedButton.focus();
  fireEvent.click(savedButton);
  const panel = await screen.findByRole('complementary', { name: 'Notes' });
  const entry = within(panel).getByRole('button', { name: /^An unmarked paragraph/ });
  await waitFor(() => assert.equal(entry === document.activeElement, true));
});

async function openNativeHighlight(paragraph: HTMLElement) {
  paragraph.focus();
  window.getSelection()!.selectAllChildren(screen.getByText(paragraphs[3]));
  fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
  return screen.findByRole('menuitem', { name: 'Highlight' });
}

test('Highlight uses the personal note that arrived while the summary menu was open', async t => {
  const { paragraph, publish, changes, notes } = await summaryChat(t);
  const command = await openNativeHighlight(paragraph);
  const remote = {
    paperId: 'fixture', paperTitle: 'Test summary', language: 'en', level: 'university', sectionId: 'intro',
    paragraphIndex: 3, quote: paragraphs[3], kind: 'user', note: 'Compare this result.', color: 'teal',
  };
  const id = buildHighlightId(remote);
  act(() => publish(id, remote));
  assert.equal(paragraph.querySelector('mark')?.dataset.highlightId, id);
  fireEvent.click(command);
  await waitFor(() => assert.equal(changes.length, 1));
  assert.equal(changes[0][0], id);
  assert.equal(notes[0]?.note, 'Compare this result.');
});

test('a summary Highlight refused after submission reopens the selected words for retry', async t => {
  const { paragraph, notes, transaction } = await summaryChat(t);
  t.mock.method(console, 'warn', () => {});
  transaction.refuseWrite = true;
  fireEvent.click(await openNativeHighlight(paragraph));
  const field = await screen.findByRole('textbox', { name: 'Note (optional)' });
  assert.equal(paragraph.querySelector('.rd-mark--pending')?.textContent, paragraphs[3]);
  assert.match(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent, /Could not save/);
  assert.equal(notes.length, 0);
  transaction.refuseWrite = false;
  fireEvent.click(screen.getByRole('button', { name: 'Save highlight' }));
  await waitFor(() => assert.equal(notes.length, 1));
  assert.equal(notes[0].quote, paragraphs[3]);
  assert.equal(paragraph.querySelector('.rd-mark--pending'), null);
});

async function retryAfterTimeout(t: TestContext, submit: () => void) {
  let expire: (() => void) | undefined;
  const timer = window.setTimeout.bind(window);
  const clock = t.mock.method(window, 'setTimeout', (callback: () => void, delay?: number) => {
    if (delay !== 10_000) return timer(callback, delay);
    expire = callback;
    return -1;
  });
  submit();
  await waitFor(() => assert.ok(expire));
  clock.mock.restore();
  await act(async () => { expire!(); });
  const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Note (optional)' });
  assert.match(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent, /Could not save/);
  return field;
}

test('a late summary Highlight keeps the note typed and submitted in the retry editor', async t => {
  const { paragraph, notes, changes, transaction, publish } = await summaryChat(t);
  let release!: () => void;
  transaction.read = new Promise<void>(resolve => { release = resolve; });
  const command = await openNativeHighlight(paragraph);
  const field = await retryAfterTimeout(t, () => fireEvent.click(command));
  fireEvent.change(field, { target: { value: 'Compare the conclusion.' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.equal(notes.length, 0);
  await act(async () => { release(); });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].note, undefined);
  act(() => publish(changes[0][0], notes[0]));
  assert.ok(field.isConnected, 'the late highlight must not dismiss the edited note');
  assert.equal(field.value, 'Compare the conclusion.');
  assert.equal(field.getAttribute('aria-describedby'), null);
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => assert.equal(notes.length, 2));
  assert.equal(changes[1][0], changes[0][0]);
  assert.equal(notes[1].note, 'Compare the conclusion.');
  assert.equal(paragraph.querySelector('.rd-mark--pending'), null);
});

test('a late summary save closes the untouched draft so Enter cannot append the same note twice', async t => {
  const { paragraph, notes, changes, transaction, publish } = await summaryChat(t);
  let release!: () => void;
  transaction.read = new Promise<void>(resolve => { release = resolve; });
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  const field = await screen.findByRole('textbox', { name: 'Note (optional)' });
  fireEvent.change(field, { target: { value: 'Compare the conclusion.' } });
  const retry = await retryAfterTimeout(t, () => fireEvent.keyDown(field, { key: 'Enter' }));
  assert.equal(retry.value, 'Compare the conclusion.');
  await act(async () => { release(); });
  act(() => publish(changes[0][0], notes[0]));
  if (retry.isConnected) await act(async () => { fireEvent.keyDown(retry, { key: 'Enter' }); });
  assert.deepEqual(notes.map(row => row.note), ['Compare the conclusion.']);
  assert.equal(retry.isConnected, false);
  assert.equal(paragraph.querySelector('.rd-mark--pending'), null);
});

test('Add note on a summary keeps the draft after a conflict and retries with the new note', async t => {
  const { paragraph, notes, transaction, publish } = await summaryChat(t);
  fireEvent.keyDown(paragraph, { key: 'Enter' });
  fireEvent.contextMenu(paragraph.querySelector('.rd-mark--pending')!, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  const field = await screen.findByLabelText('Note (optional)');
  fireEvent.change(field, { target: { value: 'Keep my draft.' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Violet' }));
  const remote = {
    paperId: 'fixture', paperTitle: 'Test summary', language: 'en', level: 'university', sectionId: 'intro',
    paragraphIndex: 3, quote: paragraphs[3], kind: 'user', note: 'Changed elsewhere.',
  };
  const id = buildHighlightId(remote);
  transaction.remote = [{ id, data: () => remote }];
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => assert.ok(notes.length || screen.queryByText(/Could not save/)));
  assert.equal(notes.length, 0);
  const draft = screen.getByLabelText<HTMLTextAreaElement>('Note (optional)');
  assert.equal(draft.value, 'Keep my draft.');
  assert.ok(screen.getByRole<HTMLInputElement>('radio', { name: 'Violet' }).checked);
  act(() => publish(id, remote));
  fireEvent.keyDown(draft, { key: 'Enter' });
  await waitFor(() => assert.equal(notes.length, 1));
  assert.equal(notes[0].note, 'Keep my draft.\n\nChanged elsewhere.');
  assert.equal(notes[0].color, 'violet');
});

test('Delete from a summary menu cannot remove a newer note that arrived while the menu was open', async t => {
  const { changes, publish } = await summaryChat(t);
  const mark = document.querySelector<HTMLElement>('mark[data-highlight-id="saved"]')!;
  fireEvent.contextMenu(mark, { button: 2 });
  const command = await screen.findByRole('menuitem', { name: 'Delete highlight' });
  act(() => publish('saved', { ...saved, note: 'Added while the menu was open.' }));
  fireEvent.click(command);
  await waitFor(() => assert.ok(changes.length || toast.getToasts().some(item => 'type' in item && item.type === 'error')));
  assert.deepEqual(changes, []);
  assert.ok(document.querySelector('mark[data-highlight-id="saved"]'));
  toast.dismiss();
});

test('Highlight on a painted summary selection protects a note the listener has yet to deliver', async t => {
  const { paragraph, notes, transaction, publish } = await summaryChat(t);
  const plain = screen.getByText(paragraphs[3]);
  fireEvent.mouseDown(plain, { button: 0 });
  window.getSelection()!.selectAllChildren(plain);
  fireEvent.mouseUp(plain, { button: 0 });
  await screen.findByLabelText('Note (optional)');
  fireEvent.click(screen.getByRole('radio', { name: 'Violet' }));
  fireEvent.contextMenu(paragraph.querySelector('.rd-mark--pending')!, { button: 2 });
  const command = await screen.findByRole('menuitem', { name: 'Highlight' });
  const remote = {
    paperId: 'fixture', paperTitle: 'Test summary', language: 'en', level: 'university', sectionId: 'intro',
    paragraphIndex: 3, quote: paragraphs[3], kind: 'user', note: 'Written on another device.',
  };
  const id = buildHighlightId(remote);
  transaction.remote = [{ id, data: () => remote }];
  fireEvent.click(command);
  await waitFor(() => assert.ok(notes.length || screen.queryByText(/Could not save/)));
  assert.equal(notes.length, 0);
  assert.ok(screen.getByRole<HTMLInputElement>('radio', { name: 'Violet' }).checked);
  act(() => publish(id, remote));
  fireEvent.click(screen.getByRole('button', { name: 'Save highlight' }));
  await waitFor(() => assert.equal(notes.length, 1));
  assert.equal(notes[0].note, remote.note);
  assert.equal(notes[0].color, 'violet');
});

test('a summary reports refused Delete and keyboard Highlight actions in the app and keeps the selected passage', async t => {
  const {
    Reader, AuthContext, AnalyticsContext, DesktopNavigationContext, DesktopPageMenu,
    AgentSessionContext, CustomFeedsContext, FeedContext, LanguageContext, user, paper,
  } = await signedSummary(t);
  const session = {
    agents: { status: 'ready', list: [] }, settings: { panelWidth: 400, enabledAgents: {}, models: {} },
    agent: 'codex', projects: [], projectId: 'none', threads: [], running: false, runningElsewhere: null,
    announcement: { text: '', n: 0 }, readerOffer: null, readerChanges: [],
    chat: { id: 'chat', title: 'The result', messages: [] },
  };
  render(createElement(MemoryRouter, null,
    createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AuthContext, { value: { user, readingPreferences: { aiExplanationLevel: 'university' } } },
        createElement(AnalyticsContext, { value: { trackEvent() {} } },
          createElement(FeedContext, { value: {} }, createElement(CustomFeedsContext, { value: { feeds: [] } },
            createElement(AgentSessionContext, { value: session },
              createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
                createElement(DesktopPageMenu, null, createElement(Reader, { paper, embedded: false, onClose() {} })))))))))));
  const plain = await screen.findByText(paragraphs[3]);
  const paragraph = plain.closest<HTMLElement>('[data-passage]')!;
  const mark = document.querySelector<HTMLElement>('mark[data-highlight-id="saved"]')!;
  const previous = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'onLine', previous);
    else Reflect.deleteProperty(navigator, 'onLine');
    toast.dismiss();
  });
  const errors = () => toast.getToasts().flatMap(item => 'type' in item && item.type === 'error' ? [item.title] : []);
  fireEvent.contextMenu(mark, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
  await waitFor(() => assert.ok(errors().includes('Could not delete. Check your connection and try again.')));
  assert.ok(document.querySelector('mark[data-highlight-id="saved"]'));
  paragraph.focus();
  window.getSelection()!.selectAllChildren(plain);
  fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
  await waitFor(() => assert.ok(errors().includes('Could not save. Check your connection and try again.')));
  assert.equal(window.getSelection()?.toString(), paragraphs[3]);
});

test('a summary selection across sections keeps all its words available to copy', async t => {
  const end = 'This is the conclusion.';
  const { Reader, AuthContext, AnalyticsContext, DesktopPageMenu, DesktopNavigationContext, user, writes, paper } =
    await signedSummary(t, [section, { id: 'later', heading: 'Results', paragraphs: [end] }]);
  render(createElement(MemoryRouter, null, createElement(AuthContext.Provider, { value: { user, readingPreferences: { aiExplanationLevel: 'university' } } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent() {} } },
      createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
        createElement(DesktopPageMenu, null, createElement(Reader, { paper, embedded: true, onClose() {} })))))));
  const last = await screen.findByText(end);
  const first = screen.getByText(paragraphs[2]);
  const selected = window.getSelection()!;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.childNodes.length);
  fireEvent.mouseDown(first, { button: 0 });
  selected.removeAllRanges();
  selected.addRange(range);
  assert.ok(selected.toString().includes(paragraphs[3]));
  fireEvent.mouseUp(last, { button: 0 });
  assert.equal(screen.queryByLabelText('Note (optional)') === null, true);
  assert.ok(selected.toString().includes(paragraphs[3]));
  fireEvent.mouseDown(last, { button: 2, clientX: 25, clientY: 23 });
  fireEvent.contextMenu(last, { button: 2, clientX: 25, clientY: 23 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy selected text' }));
  await waitFor(() => assert.equal(writes.length, 1));
  for (const text of [paragraphs[2], paragraphs[3], end]) assert.ok(writes[0].includes(text));
});
