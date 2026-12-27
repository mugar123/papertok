import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { toast } from 'sonner';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { AgentSessionValue, AgentTurnPaper } from '../../context/agent-session-context.ts';
import type { UserHighlight } from '../../services/user-highlight-service.ts';
import { readerAgentSession, renderMacReader, renderOriginalPaper, setupMacReader, setupNativeReader } from '../../../tests/dom/render-reader.ts';

test('a prompt typed as the paper opens waits for its text before sending', async t => {
  setupMacReader(t);
  const session = readerAgentSession();
  const turns: AgentTurnPaper[] = [];
  session.send = (_, paper) => { if (paper) turns.push(paper); };
  const { loadText } = await renderOriginalPaper(t, undefined, undefined, { deferText: true, agentSession: session });
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  fireEvent.keyDown(window, { key: 'j', metaKey: true });
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  assert.equal(input.readOnly, false);
  fireEvent.change(input, { target: { value: 'Translate the introduction.' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns.length, 0);
  assert.equal(input.value, 'Translate the introduction.');
  act(() => { loadText(); });
  await screen.findByText('A passage for listening and reading.');
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns.length, 1);
  assert.equal(turns[0]?.file.fullText, true);
  assert.ok(turns[0]?.file.markdown.includes('A passage for listening and reading.'));
});

test('chat waits for the selected text and Editor opens its own LaTeX source', async t => {
  setupMacReader(t);
  Object.assign(globalThis, { Window: window.Window });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'Window');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const buildId = 'c'.repeat(64);
  const build = {
    source: 'reader', buildId, rootFile: 'papertok-reader-text', sourceRevision: 'd'.repeat(64),
    currentSourceRevision: 'd'.repeat(64), builtAt: '', textAvailable: true, hasPdf: true, stale: false,
  };
  const saved = 'Esta es la traducción guardada.';
  const requests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const desktop = mockDesktop(async (command, args) => {
    requests.push(command);
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_reader_latest': return build;
      case 'editor_reader_selected': return build;
      case 'editor_reader_pdf': return { ...build, pdfBase64: btoa('%PDF-1.6') };
      case 'editor_prepare_reader_source':
        assert.equal(args.buildId, buildId);
        return { id: buildId, rootFile: 'my-version.tex', source: 'version', files: [{ path: 'my-version.tex', size: 125, kind: 'text' }] };
      case 'editor_read':
        assert.equal(args.sourceId, buildId);
        return { path: args.path, content: '\\documentclass{article}\n' + saved, revision: 'r0' };
      case 'editor_detect_languages': return [];
      case 'editor_annotations_read': return { annotations: [], revision: 'a0' };
      case 'editor_folder': return '/tmp';
      case 'editor_reader_annotations_sync': case 'editor_reader_annotations_read':
        return { project: null, hasVerifiedSnapshot: true, revision: buildId, annotations: [] };
      case 'editor_reader_document':
        if (args.buildId) assert.equal(args.buildId, buildId);
        await gate;
        return { ...build, native: {
          source: 'editor', sourceUrl: `papertok-editor://${buildId}`, abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: saved }] }],
          notes: [], references: [], conversionErrors: 0, explicitBreaks: true,
        } };
      default: throw new Error(`Unexpected desktop command ${command}`);
    }
  });
  const session = readerAgentSession();
  const turns: AgentTurnPaper[] = [];
  session.send = (_, paper) => { if (paper) turns.push(paper); };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  fireEvent.keyDown(window, { key: 'j', metaKey: true });
  const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message to your agent' });
  fireEvent.change(input, { target: { value: 'Explain my translation.' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns.length, 0);
  assert.equal(input.value, 'Explain my translation.');
  const openSource = (sourceId: string | null) => {
    act(() => { desktop.emit('editor-project-opened', { uid: 'reader', paperKey: 'YXJ4aXY6MjYxMS4wMDAwMQ', sourceId, showEditor: true }); });
  };
  openSource(null);
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true', 'the source is unknown while the version loads');
  await act(async () => { release(); });
  await screen.findByText(saved);
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns[0]?.displayedContent, 'edited-local');
  assert.ok(turns[0]?.file.markdown.includes(saved));
  assert.equal(turns[0]?.sourceId, buildId);
  assert.ok(!turns[0]?.file.markdown.includes('A passage for listening and reading.'));
  for (const other of [null, 'e'.repeat(64)]) {
    openSource(other);
    assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true', 'an older request cannot open a different project');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
  await screen.findByRole('textbox', { name: 'LaTeX source, my-version.tex' });
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  openSource(buildId);
  assert.equal(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('button', { name: 'Reader text' }), null);
  assert.equal(screen.queryByRole('button', { name: 'LaTeX source' }), null);
  assert.ok(!requests.includes('editor_open'));
  assert.ok(!requests.includes('editor_show_in_reader'));
});

test('Enter on a paragraph opens its menu, and Explain selection asks about exactly that paragraph', async t => {
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => { turns.push(args); };
  const { first, second } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, agentSession });
  first.focus();
  fireEvent.keyDown(first, { key: 'Enter' });
  const menu = await screen.findByRole('menu', { name: 'Passage actions' });
  for (const name of ['Copy selected text', 'Ask AI about this…', 'Highlight', 'Add note…']) assert.ok(within(menu).getByRole('menuitem', { name }));
  assert.equal(window.getSelection()?.toString(), first.textContent);
  assert.equal(turns.length, 0);
  assert.equal(screen.queryByRole('tab', { name: 'Ask AI' }), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Explain selection' }), { detail: 1 });
  await waitFor(() => assert.equal(turns.length, 1));
  assert.ok(turns[0][0].includes('Explain this passage'));
  assert.equal(turns[0][2]?.passage?.quote, first.textContent);
  assert.equal(turns[0][2]?.passage?.buildId, null);
  assert.ok(turns[0][1]?.file.markdown.includes(second.textContent));
  assert.equal(screen.getByRole('button', { name: 'Agent chat' }).getAttribute('aria-pressed'), 'true');
  const input = await screen.findByRole('textbox', { name: 'Message to your agent' });
  await waitFor(() => assert.ok(document.activeElement === input));
  second.focus();
  fireEvent.keyDown(second, { key: 'Enter' });
  const again = await screen.findByRole('menu', { name: 'Passage actions' });
  fireEvent.click(within(again).getByRole('menuitem', { name: 'Explain selection' }), { detail: 1 });
  await waitFor(() => assert.equal(turns.length, 2));
  assert.equal(turns[1][2]?.passage?.quote, second.textContent);
  await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await waitFor(() => assert.ok(document.activeElement === input, document.activeElement?.outerHTML.slice(0, 180)));
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Agent chat' }).getAttribute('aria-pressed'), 'false'));
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
});

test('Ask AI about this opens the chat with the words attached and sends nothing until asked', async t => {
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => { turns.push(args); };
  const { first } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, agentSession });
  first.focus();
  const text = first.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 2, text, 9);
  fireEvent.keyDown(first, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Ask AI about this…' }), { detail: 1 });
  const input = await screen.findByRole('textbox', { name: 'Message to your agent' });
  await waitFor(() => assert.ok(document.activeElement === input));
  assert.ok(screen.getByRole('button', { name: /^Go to passage in/, description: 'passage' }));
  assert.equal(turns.length, 0);
  fireEvent.change(input, { target: { value: 'Why does it matter?' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => assert.equal(turns.length, 1));
  assert.equal(turns[0][0], 'Why does it matter?');
  assert.equal(turns[0][2]?.passage?.quote, 'passage');
});

test('the passage menu explains the selected words and respects keyboard invocation', async t => {
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => { turns.push(args); };
  const { first } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, agentSession });
  first.focus();
  const text = first.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 2, text, 9);
  fireEvent.keyDown(first, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Passage actions' });
  assert.equal(turns.length, 0);
  assert.ok(screen.getByRole('menuitem', { name: 'Copy selected text' }));
  assert.ok(screen.getByRole('menuitem', { name: 'Highlight' }));
  assert.equal(screen.queryByRole('menuitem', { name: /translate/i }), null);
  fireEvent.keyDown(menu, { key: 'j', metaKey: true });
  await waitFor(() => assert.equal(turns.length, 1));
  assert.equal(turns[0][2]?.passage?.quote, 'passage');
  assert.equal(screen.queryByRole('menu'), null);
});

async function selectPdfLine(pdf: HTMLElement, words: string) {
  const layer = await waitFor(() => {
    const first = pdf.querySelector('.textLayer');
    assert.ok(first);
    return first;
  });
  // The fixture has no layout for PDF.js to draw into. Give its real selection layer one line.
  const line = document.createElement('span');
  line.textContent = words;
  layer.replaceChildren(line);
  pdf.focus();
  window.getSelection()!.setBaseAndExtent(line.firstChild!, words.length, line.firstChild!, 0);
  return line;
}

test('a PDF selection keeps Copy and Escape, then explains only the matching passage in Original', async t => {
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => { turns.push(args); };
  const { first, writes } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, pdf: 'ready', agentSession });
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pdf = await screen.findByRole('document', { name: 'PDF: A paper' });
  const words = 'passage for\nlistening';
  const line = await selectPdfLine(pdf, words);
  const point = { button: 2, clientX: 26, clientY: 23 };
  fireEvent.mouseDown(line, point);
  fireEvent.contextMenu(line, point);
  const menu = await screen.findByRole('menu');
  assert.ok(within(menu).queryByRole('menuitem', { name: 'Explain selection' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: /Zoom|Translate|Open chat/ }), null);
  fireEvent.keyDown(menu, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.equal(window.getSelection()?.toString(), words);
  assert.equal(window.getSelection()?.anchorOffset, words.length);
  fireEvent.keyDown(pdf, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'c', metaKey: true });
  await waitFor(() => assert.deepEqual(writes, [words]));
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.equal(window.getSelection()?.toString(), words);
  assert.equal(turns.length, 0);
  fireEvent.keyDown(pdf, { key: 'ContextMenu' });
  const stale = await screen.findByRole('menu');
  window.getSelection()!.setBaseAndExtent(line.firstChild!, 0, line.firstChild!, 7);
  fireEvent.keyDown(stale, { key: 'j', metaKey: true });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.equal(turns.length, 0, 'a command cannot explain an earlier selection');
  window.getSelection()!.setBaseAndExtent(line.firstChild!, 0, line.firstChild!, words.length);
  fireEvent.keyDown(pdf, { key: 'ContextMenu' });
  const vanished = await screen.findByRole('menu');
  const id = first.dataset.passage!;
  delete first.dataset.passage;
  fireEvent.keyDown(vanished, { key: 'j', metaKey: true });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.equal(turns.length, 0, 'the Reader must still have the matching passage');
  first.dataset.passage = id;
  fireEvent.keyDown(pdf, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'j', metaKey: true });
  await waitFor(() => assert.equal(turns.length, 1));
  assert.deepEqual(turns[0][2]?.passage, { sectionId: first.dataset.passage, quote: 'passage for listening', buildId: null });
  assert.ok(screen.getByRole('region', { name: 'Paper text' }));
  const field = await screen.findByRole('textbox', { name: 'Message to your agent' });
  await waitFor(() => assert.ok(document.activeElement === field));
});

test('the PDF selection menu never guesses a passage or takes over zoom outside the selection', async t => {
  const agentSession = readerAgentSession();
  const fullText = '<article class="ltx_document"><section class="ltx_section"><p class="ltx_p">The same wording is repeated.</p><p class="ltx_p">The same wording appears twice.</p></section></article>';
  setupMacReader(t);
  mockDesktop(() => null);
  await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true, pdf: 'ready', agentSession, fullText });
  await screen.findByText('The same wording is repeated.');
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pdf = await screen.findByRole('document', { name: 'PDF: A paper' });
  for (const words of ['The same wording', 'A different passage entirely.', 'The same wording is repeated?']) {
    await selectPdfLine(pdf, words);
    fireEvent.keyDown(pdf, { key: 'F10', shiftKey: true });
    const menu = await screen.findByRole('menu');
    assert.ok(within(menu).getByRole('menuitem', { name: 'Copy selected text' }));
    assert.equal(within(menu).queryByRole('menuitem', { name: 'Explain selection' }), null);
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  }
  const line = await selectPdfLine(pdf, 'The same wording is repeated.');
  const outside = { button: 2, clientX: 300, clientY: 23 };
  fireEvent.mouseDown(line, outside);
  fireEvent.contextMenu(line, outside);
  const menu = within(await screen.findByRole('menu', { name: 'PDF actions' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Zoom in' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Show text' }));
  assert.equal(menu.queryByRole('menuitem', { name: 'Explain selection' }), null);
});

test('a My version PDF selection saves its answer beside the edited words', async t => {
  const { firestore } = setupMacReader(t);
  const { native } = setupNativeReader(t);
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => {
    turns.push(args);
    agentSession.chat = answeredSelection(args[2]?.passage).chat;
  };
  await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true, pdf: 'ready', editorAccount: 'reader', agentSession });
  const paragraph = await screen.findByText(native.text);
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pdf = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  const words = 'párrafo traducido para escuchar';
  const line = await selectPdfLine(pdf, words);
  const point = { button: 0, clientX: 26, clientY: 23 };
  fireEvent.mouseDown(line, { ...point, detail: 1 });
  fireEvent.mouseDown(line, { ...point, detail: 2 });
  fireEvent.doubleClick(line, { ...point, detail: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Explain selection' }), { detail: 1 });
  await waitFor(() => assert.equal(turns.length, 1));
  assert.equal(turns[0][1]?.displayedContent, 'edited-local');
  assert.deepEqual(turns[0][2]?.passage, { sectionId: paragraph.dataset.passage, quote: words, buildId: native.buildId });
  const { transaction } = await import(firestore) as { transaction: { saved: [string, Omit<UserHighlight, 'id'>][] } };
  const save = await screen.findByRole('button', { name: 'Add note' });
  assert.equal(transaction.saved.length, 0);
  fireEvent.click(save);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  const [, note] = transaction.saved[0];
  assert.equal(note.sectionId, paragraph.dataset.passage);
  assert.equal(note.quote, words);
  assert.equal(note.note, 'An explanation.');
});

test('a My version PDF selection cannot send after the build changes or borrow text from Original', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  const agentSession = readerAgentSession();
  const turns: Parameters<AgentSessionValue['send']>[] = [];
  agentSession.send = (...args) => { turns.push(args); };
  await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true, pdf: 'ready', editorAccount: 'reader', agentSession });
  await screen.findByText(native.text);
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pdf = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  const line = await selectPdfLine(pdf, native.text);
  const point = { ctrlKey: true, button: 0, detail: 1, clientX: 26, clientY: 23 };
  fireEvent.mouseDown(line, point);
  fireEvent.click(line, point);
  const explain = await screen.findByRole('menuitem', { name: 'Explain selection' });
  native.buildId = 'b2';
  native.textAvailable = false;
  await act(async () => emit('editor-reader-opened', { buildId: native.buildId }));
  await waitFor(() => assert.ok(!pdf.isConnected));
  fireEvent.click(explain);
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.equal(turns.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  const next = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  await selectPdfLine(next, 'A passage for listening and reading.');
  fireEvent.keyDown(next, { key: 'F10', shiftKey: true });
  const menu = within(await screen.findByRole('menu'));
  assert.ok(menu.getByRole('menuitem', { name: 'Copy selected text' }));
  assert.equal(menu.queryByRole('menuitem', { name: 'Explain selection' }), null);
});

test('a double click on words already selected takes its word and opens no menu', async t => {
  const { first } = await renderMacReader(t, undefined, undefined, { desktopMenu: true });
  const selection = window.getSelection()!;
  const text = first.firstChild!;
  selection.setBaseAndExtent(text, 2, text, 13);
  const press = (detail: number, select: () => void) => {
    const point = { button: 0, detail, clientX: 30, clientY: 25 };
    fireEvent.pointerDown(first, point);
    fireEvent.mouseDown(first, point);
    select();
    fireEvent.mouseUp(first, point);
    fireEvent.click(first, point);
    if (detail === 2) fireEvent.doubleClick(first, point);
  };
  press(1, () => {});
  press(2, () => selection.setBaseAndExtent(text, 2, text, 9));
  await act(() => new Promise<void>(resolve => { window.setTimeout(resolve, 20); }));
  assert.ok(!screen.queryByRole('menu'));
  assert.equal(selection.toString(), 'passage');
});

test('a selection in the Reader title copies only the selected words', async t => {
  const { writes } = await renderMacReader(t, undefined, undefined, { desktopMenu: true });
  const title = screen.getByRole('heading', { name: 'A paper' });
  const text = document.createTreeWalker(title, NodeFilter.SHOW_TEXT).nextNode()!;
  window.getSelection()!.setBaseAndExtent(text, 2, text, 7);
  const point = { button: 2, clientX: 26, clientY: 23 };
  fireEvent.mouseDown(title, point);
  fireEvent.contextMenu(title, point);
  const menu = within(await screen.findByRole('menu'));
  const copy = menu.getByRole('menuitem', { name: 'Copy selected text' });
  assert.equal(menu.queryByRole('menuitem', { name: 'Copy title' }), null);
  fireEvent.click(copy);
  await waitFor(() => assert.deepEqual(writes, ['paper']));
});

const savedPassage: UserHighlight = {
  id: 'h1', paperTitle: 'A paper', paperId: '2611.00001', level: 'full-text', language: 'en', sectionId: 'b1',
  paragraphIndex: 0, quote: 'A passage for listening and reading.', note: 'An explanation.', color: 'teal', kind: 'ai',
};

test('a saved highlight covering a link gets its own menu only over the painted words', async t => {
  setupMacReader(t, [savedPassage]);
  mockDesktop(() => null);
  const fullText = `<article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section">
    <h2 class="ltx_title ltx_title_section">Introduction</h2>
    <p class="ltx_p"><a href="https://example.test/">${savedPassage.quote} More details.</a></p></section></article>`;
  await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true, fullText });
  const region = await screen.findByRole('region', { name: 'Paper text' });
  t.mock.method(region, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 400, 300));
  const link = within(region).getByRole('link', { name: /More details/ });
  await waitFor(() => assert.ok(link.closest('.ft-p')?.querySelector('.vn-band')));
  assert.equal(fireEvent.click(link, { button: 0, detail: 1, clientX: 30, clientY: 23 }), true);
  assert.equal(fireEvent.mouseDown(link, { button: 0, detail: 2, clientX: 30, clientY: 23 }), true);
  fireEvent.mouseUp(link, { button: 0, detail: 2, clientX: 30, clientY: 23 });
  fireEvent.contextMenu(link, { button: 2, clientX: 30, clientY: 23 });
  const menu = await screen.findByRole('menu');
  assert.equal(menu.getAttribute('aria-label'), 'Highlight actions');
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy note' }));
  fireEvent.keyDown(menu, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  fireEvent.contextMenu(link, { button: 2, clientX: 220, clientY: 23 });
  assert.ok(await screen.findByRole('menu', { name: 'Link actions' }));
});

test('a right click on a saved highlight offers its own actions and can move focus to its note', async t => {
  setupMacReader(t, [savedPassage]);
  mockDesktop(() => null);
  await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true });
  const region = await screen.findByRole('region', { name: 'Paper text' });
  t.mock.method(region, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 400, 300));
  const first = within(region).getByText(savedPassage.quote);
  await waitFor(() => assert.ok(first.querySelector('.vn-band')));
  fireEvent.contextMenu(first, { button: 2, clientX: 30, clientY: 23 });
  const menu = within(await screen.findByRole('menu', { name: 'Highlight actions' }));
  for (const name of ['Copy highlight', 'Copy note', 'Change colour…', 'Delete highlight']) {
    assert.ok(menu.getByRole('menuitem', { name }));
  }
  fireEvent.click(menu.getByRole('menuitem', { name: 'Show in Notes' }));
  const note = await screen.findByRole('button', { name: savedPassage.quote });
  await waitFor(() => assert.equal(document.activeElement === note, true));
  fireEvent.keyDown(note, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Go to passage' }));
  await waitFor(() => assert.equal(document.activeElement === first, true));
});

function answeredSelection(passage: NonNullable<Parameters<AgentSessionValue['send']>[2]>['passage']) {
  return readerAgentSession({ id: 'c1', title: 'Explain this passage', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Explain this passage', passage },
    { role: 'agent', id: 'r1', at: '', agent: 'claude', status: 'completed', paperKey: 'YXJ4aXY6MjYxMS4wMDAwMQ',
      parts: [{ type: 'text', text: 'An explanation.' }] },
  ] });
}

test('View note hands focus to the note when the chat and notes cannot fit together', async t => {
  setupMacReader(t, [savedPassage]);
  const agentSession = answeredSelection({ sectionId: 'b1', quote: savedPassage.quote, buildId: null });
  const width = window.innerWidth;
  window.innerWidth = 740;
  t.after(() => { window.innerWidth = width; });
  await renderOriginalPaper(t, undefined, undefined, { agentSession });
  const chat = await screen.findByRole('button', { name: 'Agent chat' });
  fireEvent.click(chat);
  const view = await screen.findByRole('button', { name: 'View note' });
  view.focus();
  fireEvent.click(view);
  const note = await screen.findByRole('button', { name: savedPassage.quote });
  await waitFor(() => assert.equal(document.activeElement === note, true));
  assert.equal(chat.getAttribute('aria-pressed'), 'false');
});

test('a stored explanation cannot be saved on a passage whose middle paragraph changed', async t => {
  const passage = { sectionId: 'b1', quote: 'First.', endSectionId: 'b3', endQuote: 'Last.', text: 'First.\nOld.\nLast.', buildId: null };
  const fullText = '<article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">First.</p><p class="ltx_p">New.</p><p class="ltx_p">Last.</p></section></article>';
  setupMacReader(t);
  await renderOriginalPaper(t, undefined, undefined, { agentSession: answeredSelection(passage), fullText });
  const first = await screen.findByText('First.');
  assert.equal(first.dataset.passage, 'b1');
  assert.equal(screen.getByText('Last.').dataset.passage, 'b3');
  fireEvent.click(await screen.findByRole('button', { name: 'Agent chat' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Add note' }));
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'This passage has changed. Select it again to add a note.')));
  toast.dismiss();
});
