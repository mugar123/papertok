import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { toast, Toaster } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { readerAgentSession, renderMacReader, renderOriginalPaper, setupMacReader, setupNativeReader } from '../../../tests/dom/render-reader.ts';
import { buildHighlightId, highlightColor } from '../../services/user-highlight-service.ts';
import type { UserHighlight } from '../../services/user-highlight-service.ts';

type Stored = [string, Omit<UserHighlight, 'id'>];
type Transaction = { saved: Stored[]; removed: string[]; remote?: Stored; read?: Promise<void>; unanswered?: boolean; publish: (...row: Stored) => void };
const saveKey = { key: 'Enter', metaKey: true };
const NOTE_NOT_SAVED = 'Could not save your note. Check your connection and try again.';
const HIGHLIGHT_NOT_SAVED = 'Could not save your highlight. Check your connection and try again.';

async function mac(t: TestContext, mounting: Parameters<typeof renderMacReader>[3] = {}) {
  const reader = await renderMacReader(t, undefined, undefined, { desktopMenu: true, ...mounting });
  const { transaction } = await import(reader.firestore) as { transaction: Transaction };
  return { ...reader, transaction };
}

/** A highlight of `quote` in `block`, as the account holds it. */
function savedPassage(block: HTMLElement, quote = 'passage') {
  const row = {
    paperId: '2611.00001', paperTitle: 'A paper', language: 'en', level: 'full-text', sectionId: block.dataset.passage!,
    paragraphIndex: 0, quote, kind: 'user' as const,
  };
  return [buildHighlightId(row), row] as const;
}

/** The paper with two highlights in its first paragraph: “passage”, which has a note, and “listening”. */
async function twoHighlights(t: TestContext) {
  const row = { paperId: '2611.00001', paperTitle: 'A paper', language: 'en', level: 'full-text', sectionId: 'b1', paragraphIndex: 0, kind: 'user' as const };
  const rows = [{ ...row, quote: 'passage', note: 'Old.' }, { ...row, quote: 'listening' }].map((item): Stored => [buildHighlightId(item), item]);
  const { firestore } = setupMacReader(t, rows.map(([id, item]) => ({ ...item, id })));
  mockDesktop(() => null);
  const { reopen } = await renderOriginalPaper(t, undefined, undefined, { desktopMenu: true });
  await screen.findByText('A passage for listening and reading.');
  const { transaction } = await import(firestore) as { transaction: Transaction };
  return { rows, transaction, firestore, reopen };
}

/** My version of the paper, in Spanish. Its first paragraph has a teal highlight with a note, made on Original. */
async function myVersion(t: TestContext) {
  const row = { paperTitle: 'A paper', paperId: '2611.00001', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0, quote: 'A passage for listening and reading.', note: 'My personal note.', color: 'teal' as const, kind: 'user' as const };
  const id = buildHighlightId(row);
  const { firestore } = setupMacReader(t, [{ ...row, id }]);
  const { native, emit } = setupNativeReader(t);
  native.sourceToken = 'a'.repeat(64);
  native.annotations = [{ id, quote: row.quote, note: row.note, color: row.color, status: 'applied', passageToken: native.sourceToken }];
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', desktopMenu: true, agentSession: readerAgentSession() });
  const block = (await screen.findByText(native.text)).closest<HTMLElement>('[data-passage]')!;
  await waitFor(() => assert.ok(block.querySelector('.vn-band[data-color="teal"]')));
  const { transaction } = await import(firestore) as { transaction: Transaction };
  transaction.remote = [id, row];
  return { native, emit, id, block, other: screen.getByText(/An unchanged English paragraph/), transaction };
}

/**
 * Keeps the account from answering. `expire` ends the reader's wait for the first `count` saves, all
 * of them if it is left out, and `answer` lets what was held reach the account.
 */
function holdAnswers(t: TestContext, transaction: Transaction) {
  const waits: (() => void)[] = [];
  let release!: () => void;
  const timer = window.setTimeout.bind(window);
  t.mock.method(window, 'setTimeout', (callback: () => void, delay?: number) => {
    if (delay !== 10_000) return timer(callback, delay);
    waits.push(callback);
    return -1;
  });
  t.after(() => { toast.dismiss(); });
  return {
    hold() { transaction.read = new Promise<void>(resolve => { release = resolve; }); },
    expire: (count = waits.length) => act(async () => { for (const giveUp of waits.splice(0, count)) giveUp(); }),
    answer: () => act(async () => { release(); }),
  };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const noteField = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
const noteShown = () => Boolean(screen.queryByRole('textbox', { name: 'Note' }));
/** Opens Notes, or closes it. */
const openNotes = () => fireEvent.click(button(/Notes/));

/** Opens a new note from the menu of some words of `block`, “passage” in the first paragraph. */
async function addNote(block: HTMLElement, from = 2, to = 9) {
  block.focus();
  window.getSelection()!.setBaseAndExtent(block.firstChild!, from, block.firstChild!, to);
  fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  return noteField();
}

/** Opens the field of a card, with the focus in it. */
async function openField(action: 'Add note' | 'Edit note' | 'Continue note', quote = 'passage') {
  fireEvent.click(await screen.findByRole('button', { name: `${action} on “${quote}”` }));
  const field = await noteField();
  await waitFor(() => assert.ok(document.activeElement === field));
  return field;
}

/** Highlights “passage” in the first paragraph from its menu. */
async function highlightWords(block: HTMLElement) {
  block.focus();
  window.getSelection()!.setBaseAndExtent(block.firstChild!, 2, block.firstChild!, 9);
  fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
}

/** A click in the text. */
function press(block: HTMLElement, at?: { clientX: number; clientY: number }) {
  const point = { button: 0, ...at };
  fireEvent.pointerDown(block, point);
  fireEvent.mouseDown(block, point);
  fireEvent.mouseUp(block, point);
  fireEvent.click(block, point);
}

/** Words of `block` selected with the mouse. */
function drag(block: HTMLElement, from: number, to: number) {
  fireEvent.pointerDown(block, { button: 0 });
  fireEvent.mouseDown(block, { button: 0 });
  window.getSelection()!.setBaseAndExtent(block.firstChild!, from, block.firstChild!, to);
  fireEvent.mouseUp(block, { button: 0 });
  fireEvent.click(block, { button: 0 });
}

/** Moves the end of the passage being noted `letters` further, with its handle. */
function stretch(t: TestContext, letters: number) {
  const selection = window.getSelection()!;
  Object.assign(window.Range.prototype, { getBoundingClientRect(this: Range) { return this.getClientRects()[0]; } });
  Object.assign(selection, { modify: () => { selection.extend(selection.focusNode!, selection.focusOffset + letters); } });
  t.after(() => {
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
    Reflect.deleteProperty(selection, 'modify');
  });
  fireEvent.keyDown(button('Extend selection end'), { key: 'ArrowRight' });
}

const write = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const save = async () => fireEvent.keyDown(await noteField(), saveKey);
const rest = () => act(() => new Promise<void>(resolve => { window.setTimeout(resolve, 20); }));
/** What the field says about its note, or null. */
const said = (field: HTMLElement) => document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent ?? null;
/** What a card in Notes says: whose it is, the words of its note and what went wrong with it. */
function cardSays(quote = 'passage') {
  const card = button(quote).closest('.vn-item')!;
  const text = (part: string) => card.querySelector(part)?.textContent ?? null;
  return { by: text('.vn-by'), note: text('.vn-note'), failed: text('.vn-unsaved') };
}
/** What the notices say of notes and highlights. The editor these tests leave out has one of its own. */
const notices = () => toast.getToasts().flatMap(item => 'title' in item && typeof item.title === 'string' && /note|highlight|saved/i.test(item.title) ? [item.title] : []);
/** The notice on screen that says `title`. It needs a Toaster. */
const noticeOf = async (title: string) => (await screen.findByText(title, { selector: '[data-sonner-toast] *' })).closest<HTMLElement>('[data-sonner-toast]')!;

test('a note written from the text menu shows its math as it will read and is saved with ⌘↩', async t => {
  const fullText = '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p><p class="ltx_p">The rate <math alttext="r^{2}"><msup><mi>r</mi><mn>2</mn></msup></math> falls.</p></section></article></body></html>';
  const { first, transaction } = await mac(t, { fullText });
  const rate = document.querySelectorAll<HTMLElement>('p[data-passage]')[2];
  rate.focus();
  window.getSelection()!.selectAllChildren(rate);
  fireEvent.keyDown(rate, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  const field = await noteField();
  await waitFor(() => assert.ok(document.activeElement === field));
  assert.ok(screen.getByRole('button', { name: 'Close notes' }));
  assert.ok(first.isConnected);

  // The passage's formula goes into the note as TeX, between dollar signs, and previews as math.
  fireEvent.change(field, { target: { value: 'Falls as ', selectionStart: 9 } });
  field.setSelectionRange(9, 9);
  fireEvent.click(await screen.findByRole('button', { name: 'Insert r^{2}' }));
  assert.equal(field.value, 'Falls as $r^{2}$');
  await waitFor(() => assert.ok(document.querySelector('.vn-compose-preview .katex')));

  // Enter is a new line, not a save.
  fireEvent.keyDown(field, { key: 'Enter' });
  await act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));
  assert.equal(transaction.saved.length, 0);
  fireEvent.keyDown(field, saveKey);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'Falls as $r^{2}$');
  await waitFor(() => assert.ok(!noteShown()));
  assert.ok(screen.getByRole('button', { name: /^Edit note on/ }));
});

test('a card shows the formulas of its words as math, and as they read when it cannot set them', async t => {
  const fullText = '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p><p class="ltx_p">The rate <math alttext="r^{2}"><msup><mi>r</mi><mn>2</mn></msup></math> and its <math alttext="\\drift{q}"><mi>q</mi></math> fall.</p><p class="ltx_p">Then <math alttext="&lt;E&gt;=0"><mi>E</mi></math> holds.</p></section></article></body></html>';
  const { first, transaction } = await mac(t, { fullText });
  const rate = document.querySelectorAll<HTMLElement>('p[data-passage]')[2];
  const card = (quote: string) => screen.getByRole('button', { name: `Add note on “${quote}”` }).closest('.vn-item')!.querySelector('.vn-quote')!;
  const set = (quote: string) => Array.from(card(quote).querySelectorAll('annotation'), tex => tex.textContent.trim());
  // The selection stopped inside the formula, whose highlight covers all of it.
  act(() => transaction.publish(...savedPassage(rate, 'The rate r')));
  openNotes();
  await waitFor(() => assert.deepEqual(set('The rate r'), ['r^{2}']));
  assert.ok(screen.getByRole('button', { name: 'The rate r2' }), 'named by what it shows');

  act(() => transaction.publish(...savedPassage(rate, 'and its q fall.')));
  assert.equal(card('and its q fall.').textContent, 'and its q fall.');
  // Its angle brackets are not markup.
  act(() => transaction.publish(...savedPassage(document.querySelectorAll<HTMLElement>('p[data-passage]')[3], 'Then E holds.')));
  assert.deepEqual(set('Then E holds.'), ['<E>=0']);

  // Over several paragraphs, the words where it starts and where it ends.
  const across = { ...savedPassage(first, 'reading.')[1], endSectionId: rate.dataset.passage!, endQuote: 'The rate r2' };
  act(() => transaction.publish(buildHighlightId(across), across));
  await waitFor(() => assert.deepEqual(set('reading.'), ['r^{2}']));
  assert.match(card('reading.').textContent, /^reading\. … The rate /);
});

test('a card in Notes adds, edits and removes its note; Escape keeps what was typed and Cancel drops it', async t => {
  const { first, transaction } = await mac(t);
  act(() => transaction.publish(...savedPassage(first)));
  openNotes();
  let field = await openField('Add note');
  assert.ok(button('Save note').hasAttribute('disabled'));
  write(field, 'Compare the baseline.');
  // Escape closes the field, not the paper, and what was typed stays in the card.
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.ok(!noteShown());
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'Compare the baseline.', failed: null });
  assert.ok(document.activeElement === button('Continue note on “passage”'));
  field = await openField('Continue note');
  assert.equal(field.value, 'Compare the baseline.');
  fireEvent.click(button('Cancel'));
  assert.ok(!noteShown());
  assert.deepEqual(cardSays(), { by: 'Your highlight', note: null, failed: null });
  field = await openField('Add note');
  assert.equal(field.value, '');

  write(field, 'Compare the baseline.');
  await save();
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'Compare the baseline.');
  act(() => transaction.publish(...transaction.saved[0]));
  assert.ok(document.activeElement === button('Edit note on “passage”'));
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'Compare the baseline.', failed: null });

  field = await openField('Edit note');
  assert.equal(field.value, 'Compare the baseline.');
  write(field, '');
  fireEvent.click(button('Remove note'));
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][0], transaction.saved[0][0]);
  assert.equal(transaction.saved[1][1].note ?? '', '');
  assert.ok(button('Add note on “passage”'));
});

test('a note on the agent’s highlight starts empty and keeps the agent’s words under it', async t => {
  const { first, transaction } = await mac(t);
  const row = { ...savedPassage(first)[1], kind: 'agent' as const, note: 'Check the result.' };
  act(() => transaction.publish(buildHighlightId(row), row));
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'Add note on “passage”' }));
  const field = await noteField();
  assert.equal(field.value, '');
  fireEvent.change(field, { target: { value: 'My take.' } });
  fireEvent.keyDown(field, saveKey);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'My take.\n\nFrom your agent\nCheck the result.');
  assert.equal(transaction.saved[0][1].kind, 'user');
});

test('New note writes on the words or the highlight that are taken next', async t => {
  const { first, second, transaction } = await mac(t);
  act(() => transaction.publish(...savedPassage(first)));
  openNotes();
  const text = screen.getByRole('region', { name: 'Paper text' });
  const tool = await screen.findByRole('button', { name: 'New note' });
  fireEvent.click(tool);
  assert.equal(tool.getAttribute('aria-pressed'), 'true');
  assert.equal(text.dataset.noteTool, '');
  assert.ok(screen.getByText('Select text or click a highlight to write a note. Press Escape to cancel.'));
  // Escape puts it down and leaves the paper open.
  fireEvent.keyDown(tool, { key: 'Escape' });
  assert.equal(tool.getAttribute('aria-pressed'), 'false');
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));

  // Words selected with it on get their note.
  fireEvent.click(tool);
  fireEvent.pointerDown(second, { button: 0 });
  fireEvent.mouseDown(second, { button: 0 });
  window.getSelection()!.setBaseAndExtent(second.firstChild!, 3, second.firstChild!, 12);
  fireEvent.mouseUp(second, { button: 0 });
  fireEvent.click(second, { button: 0 });
  const field = await noteField();
  assert.equal(tool.getAttribute('aria-pressed'), 'false');
  assert.ok(screen.getByText('New note', { selector: '.vn-by' }));
  assert.ok(window.getSelection()!.isCollapsed);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.ok(!field.isConnected));

  // A click on a highlight writes on it.
  fireEvent.click(tool);
  press(first, { clientX: 30, clientY: 28 });
  const written = await noteField();
  assert.equal(tool.getAttribute('aria-pressed'), 'false');
  assert.ok(written.closest('.vn-item')?.querySelector('.vn-goto'), 'the field is in the highlight’s own card');
  assert.equal(transaction.saved.length, 0);
});

test('Enter on another paragraph acts on that one while a note keeps being written', async t => {
  const { first, second, transaction } = await mac(t);
  first.focus();
  fireEvent.keyDown(first, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  fireEvent.change(await noteField(), { target: { value: 'Half written' } });
  second.focus();
  fireEvent.keyDown(second, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, second.textContent);
  assert.equal(transaction.saved[0][1].note ?? '', '');
  const field = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  assert.equal(field.value, 'Half written');
  fireEvent.keyDown(field, saveKey);
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].quote, first.textContent);
  assert.equal(transaction.saved[1][1].note, 'Half written');
});

test('Enter on a paragraph goes to the tool in hand, with no menu', async t => {
  const { first, second, transaction } = await mac(t);
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));
  first.focus();
  fireEvent.keyDown(first, { key: 'Enter' });
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, first.textContent);
  assert.ok(!screen.queryByRole('menu'));

  fireEvent.click(screen.getByRole('button', { name: 'New note' }));
  second.focus();
  fireEvent.keyDown(second, { key: 'Enter' });
  const field = await noteField();
  assert.ok(!screen.queryByRole('menu'));
  fireEvent.change(field, { target: { value: 'Unrelated.' } });
  fireEvent.keyDown(field, saveKey);
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].quote, second.textContent);
  assert.equal(transaction.saved[1][1].note, 'Unrelated.');
});

test('Ask AI on a highlight hands its words to the chat, with no Highlight offered', async t => {
  const { first, transaction } = await mac(t, { agentSession: readerAgentSession() });
  act(() => transaction.publish(...savedPassage(first)));
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'Ask AI about “passage”' }));
  const chips = await screen.findByRole('list', { name: 'Suggestions' });
  assert.ok(within(chips).getByRole('button', { name: 'Explain' }));
  assert.ok(!within(chips).queryByRole('button', { name: 'Highlight' }));
  assert.ok(screen.getByRole('button', { name: /^Go to passage in/ }));
});

test('Ask AI about a highlight the text on screen does not have says so, and the focus stays in the popover', async t => {
  const { first, transaction } = await mac(t, { agentSession: readerAgentSession() });
  t.after(() => { toast.dismiss(); });
  act(() => transaction.publish(...savedPassage(first, 'words that are gone')));
  openNotes();
  const quote = await screen.findByRole('button', { name: 'words that are gone' });
  quote.focus();
  fireEvent.keyDown(quote, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: /colou?r/i }));
  const actions = await screen.findByRole('dialog', { name: 'Highlight actions' });
  const ask = within(actions).getByRole('button', { name: 'Ask AI' });
  ask.focus();
  fireEvent.click(ask);
  assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'This passage is not in the text on screen.'));
  await rest();
  assert.ok(document.activeElement === ask, document.activeElement?.outerHTML.slice(0, 120));
  fireEvent.keyDown(ask, { key: 'Escape' });
  await waitFor(() => assert.ok(!actions.isConnected));
  await waitFor(() => assert.ok(document.activeElement === quote, document.activeElement?.outerHTML.slice(0, 120)));
});

test('Highlight on the words of the note being written saves the note, and the focus stays on its card', async t => {
  const { first, transaction } = await mac(t);
  write(await addNote(first), 'My take.');
  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  await openField('Continue note');
  fireEvent.keyDown(button('Extend selection end'), { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
  await waitFor(() => assert.deepEqual(transaction.saved.map(([, row]) => row.note), ['My take.']));
  await waitFor(() => assert.ok(document.activeElement === button('Edit note on “passage”'), document.activeElement?.outerHTML.slice(0, 120)));
});

test('Escape lets go of the words selected in the text, then of a note’s field, before it closes the paper', async t => {
  const { first, second } = await mac(t);
  await addNote(second, 3, 12);
  first.focus();
  window.getSelection()!.setBaseAndExtent(first.firstChild!, 2, first.firstChild!, 9);
  fireEvent.keyDown(first, { key: 'Escape' });
  assert.ok(window.getSelection()!.isCollapsed);
  assert.ok(noteShown());
  fireEvent.keyDown(first, { key: 'Escape' });
  await waitFor(() => assert.ok(!noteShown()));
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  fireEvent.keyDown(first, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: 'Paper viewer' })), { timeout: 3000 });
});

test('Escape lets go of the words a guest selected before it closes the paper', async t => {
  const { changeAccount } = await mac(t);
  changeAccount(null);
  const text = screen.getByText('A passage for listening and reading.');
  window.getSelection()!.setBaseAndExtent(text.firstChild!, 2, text.firstChild!, 9);
  fireEvent.keyDown(text, { key: 'Escape' });
  assert.ok(window.getSelection()!.isCollapsed);
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  fireEvent.keyDown(text, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: 'Paper viewer' })), { timeout: 3000 });
});

test('what is written in a note stays in its card whatever the reader does next, until it is discarded', async t => {
  const { first, second, transaction, reopen } = await mac(t, { agentSession: readerAgentSession() });
  act(() => transaction.publish(...savedPassage(second, 'unrelated')));
  write(await addNote(first), 'Half written.');
  assert.ok(button('Notes 2') && screen.getByRole('tab', { name: 'Notes 2' }), 'its card counts as one of the list’s');
  /** The reader turns to something else: the card has the words, and gives them back. */
  const keeps = async (over: string, leave: () => unknown) => {
    await leave();
    await waitFor(() => assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'Half written.', failed: null }, over));
    assert.equal((await openField('Continue note')).value, 'Half written.', over);
  };
  await keeps('another note', () => openField('Add note', 'unrelated'));
  await keeps('the highlighter', () => {
    fireEvent.click(button('New highlight'));
    fireEvent.click(button('New highlight'));
  });
  await keeps('the AI notes', () => {
    fireEvent.click(screen.getByRole('tab', { name: /^AI/ }));
    fireEvent.click(screen.getByRole('tab', { name: /^Notes/ }));
  });
  await keeps('Notes closed', () => {
    openNotes();
    openNotes();
  });
  await keeps('the chat', async () => {
    fireEvent.click(button('Ask AI about “unrelated”'));
    await screen.findByRole('list', { name: 'Suggestions' });
    openNotes();
  });
  await keeps('the paper closed', async () => {
    reopen();
    await screen.findByText('A passage for listening and reading.');
    openNotes();
  });

  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  fireEvent.click(button('Discard unsaved note “passage”'));
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
  assert.equal((await addNote(screen.getByText('A passage for listening and reading.'))).value, '');
  assert.equal(transaction.saved.length, 0);
});

test('the words of a card that is not saved are marked in its colour when the reader goes to them, another note being written or not', async t => {
  const { first, second, transaction } = await mac(t);
  act(() => transaction.publish(...savedPassage(second, 'unrelated')));
  fireEvent.click(await screen.findByRole('radio', { name: 'Teal', hidden: true }));
  write(await addNote(first), 'Half written.');
  const mark = () => first.querySelector<HTMLElement>('.vn-band:not([data-leaving])')?.dataset.color;
  const current = () => Array.from(document.querySelectorAll('#viewer-notes li[aria-current]'), card => card.querySelector('.vn-quote-text')!.textContent);
  await waitFor(() => assert.equal(mark(), 'pending'));
  assert.equal(document.documentElement.dataset.passageColor, 'teal');
  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  await waitFor(() => assert.equal(mark(), undefined));
  fireEvent.click(button('passage'));
  await waitFor(() => assert.equal(mark(), 'teal'));
  assert.deepEqual(current(), ['passage']);
  assert.ok(!noteShown());
  press(second);
  await waitFor(() => assert.equal(mark(), undefined));

  // With a field open on other words, the reader can look at these and come back to it.
  await openField('Add note', 'unrelated');
  assert.deepEqual(current(), ['unrelated']);
  fireEvent.click(button('passage'));
  await waitFor(() => assert.equal(mark(), 'teal'));
  assert.deepEqual(current(), ['passage']);
  assert.ok(noteShown());
  // A card is the current one from the moment its field opens.
  fireEvent.click(button('unrelated'));
  await openField('Continue note');
  assert.deepEqual(current(), ['passage']);

  // A double click on the words it marked goes on with the note, as does New note's click.
  const again: [string, () => unknown][] = [
    ['a double click', () => fireEvent.doubleClick(first, { button: 0, clientX: 30, clientY: 28 })],
    ['New note', () => {
      fireEvent.click(button('New note'));
      press(first, { clientX: 30, clientY: 28 });
    }],
  ];
  for (const [way, write] of again) {
    fireEvent.keyDown(await noteField(), { key: 'Escape' });
    fireEvent.click(button('passage'));
    await waitFor(() => assert.equal(mark(), 'teal'));
    assert.ok(!noteShown());
    write();
    const field = await noteField();
    assert.equal(field.value, 'Half written.', way);
    await waitFor(() => assert.ok(document.activeElement === field));
  }
  // Begun in the text, it goes back to the text.
  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  assert.ok(document.activeElement === first, document.activeElement?.outerHTML.slice(0, 120));
});

test('a note the account refuses stays in its card, and over a click in the text and Escape', async t => {
  const { first, second, transaction } = await mac(t);
  write(await addNote(first), 'Compare this passage.');
  // The account holds a note this window has not received, so the write is refused.
  const [id, row] = savedPassage(first);
  transaction.remote = [id, { ...row, note: 'Written on another device.' }];
  await save();
  const kept = { by: 'Unsaved note', note: 'Compare this passage.', failed: NOTE_NOT_SAVED };
  await waitFor(() => assert.deepEqual(cardSays(), kept));
  press(second);
  assert.deepEqual(cardSays(), kept);
  const field = await openField('Continue note');
  assert.equal(said(field), NOTE_NOT_SAVED);
  press(second);
  await rest();
  assert.ok(field.isConnected && !field.closest('[inert]'));
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.deepEqual(cardSays(), kept);
  assert.equal((await addNote(first)).value, 'Compare this passage.', 'the same words noted again are the same note');
});

test('a note given up on waits in its card without moving the reader, and is saved again from there', async t => {
  const { first, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'First.', failed: null });
  assert.ok(document.activeElement === first);
  await answers.expire();
  const failed = { by: 'Unsaved note', note: 'First.', failed: NOTE_NOT_SAVED };
  assert.deepEqual(cardSays(), failed);
  const announced = () => screen.getAllByRole('status').some(item => item.textContent === NOTE_NOT_SAVED);
  assert.ok(announced());
  await rest();
  assert.ok(!noteShown());
  assert.ok(document.activeElement === first);
  assert.deepEqual(notices(), [], 'its card is on screen and says it');

  // Tried again while its first answer is still to come, it waits for that one: it is not sent twice.
  const retry = async () => {
    const again = button('Try again to save “passage”');
    again.focus();
    fireEvent.click(again);
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'First.', failed: null });
    assert.ok(!announced());
    assert.ok(document.activeElement === button('Edit note on “passage”'));
  };
  await retry();
  await answers.expire();
  assert.deepEqual(cardSays(), failed);
  assert.ok(announced());
  await retry();
  await answers.answer();
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'First.', failed: null });
  assert.equal(transaction.saved.length, 1);
});

test('an edit given up on is saved once it lands, with what was typed since over the agent’s words', async t => {
  const { first, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  const [id, row] = savedPassage(first);
  act(() => transaction.publish(id, { ...row, kind: 'agent', note: 'Check the result.' }));
  openNotes();
  const giveUpOn = async (note: string) => {
    write(await noteField(), note);
    answers.hold();
    await save();
    await answers.expire();
    assert.deepEqual(cardSays(), { by: 'Unsaved note', note, failed: NOTE_NOT_SAVED });
  };
  await openField('Add note');
  await giveUpOn('My take.');
  const field = await openField('Continue note');
  assert.equal(said(field), NOTE_NOT_SAVED);
  write(field, 'My take, revised.');
  await answers.answer();
  // The agent's words were kept under the note that landed, and stay under what is saved over it.
  const whole = 'My take, revised.\n\nFrom your agent\nCheck the result.';
  assert.equal(field.value, whole);
  assert.equal(said(field), null);
  act(() => transaction.publish(...transaction.saved[0]));
  assert.equal(said(field), null, 'the note that landed is not a change from another device');
  await save();
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].note, whole);
  act(() => transaction.publish(...transaction.saved[1]));

  // With nothing typed since, there is nothing left to save.
  await openField('Edit note');
  await giveUpOn('Shorter.');
  await answers.answer();
  assert.equal(transaction.saved[2][1].note, 'Shorter.');
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'Shorter.', failed: null });
});

test('a note changed on another device while it is edited is kept with the edit, and not taken off for the old one', async t => {
  const { first, transaction } = await mac(t);
  const [id, row] = savedPassage(first);
  const change = async (note: string, theirs: string) => {
    write(await openField('Edit note'), note);
    transaction.remote = [id, { ...row, note: theirs }];
    await save();
    await waitFor(() => assert.match(cardSays().failed ?? '', /^Could not (save|remove) your note\. /));
    act(() => transaction.publish(...transaction.remote!));
  };
  act(() => transaction.publish(id, { ...row, note: 'Old.' }));
  openNotes();
  await change('Mine.', 'Theirs.');
  const field = await openField('Continue note');
  assert.equal(field.value, 'Mine.');
  assert.equal(said(field), 'This note changed on another device. Saving adds yours to it.');
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.equal(transaction.saved.length, 0);
  fireEvent.click(button('Try again to save “passage”'));
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'Mine.\n\nTheirs.');
  act(() => transaction.publish(...transaction.saved[0]));

  // The note to take off is no longer the one there.
  await change('', 'Theirs, again.');
  assert.deepEqual(cardSays().by, 'Your note');
  fireEvent.click(button('Try again to save “passage”'));
  await waitFor(() => assert.deepEqual(cardSays(), { by: 'Your note', note: 'Theirs, again.', failed: null }));
  assert.equal(transaction.saved.length, 1);

  // A field that was opened and left does not keep the note it had then.
  write(await openField('Edit note'), '');
  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  act(() => transaction.publish(id, { ...row, note: 'Theirs, once more.' }));
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'Theirs, once more.', failed: null });
  // Nor does one with nothing written in it.
  const untouched = await openField('Edit note');
  assert.equal(untouched.value, 'Theirs, once more.');
  act(() => transaction.publish(id, { ...row, note: 'Theirs, at last.' }));
  assert.deepEqual([untouched.value, said(untouched)], ['Theirs, at last.', null]);
  // Nor one left with the very note that came, typed over another.
  write(untouched, 'Mine.');
  act(() => transaction.publish(id, { ...row, note: 'Theirs.' }));
  write(untouched, 'Theirs.');
  fireEvent.keyDown(untouched, { key: 'Escape' });
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'Theirs.', failed: null });
  // One taken off or changed meanwhile is not there to remove.
  const emptied = await openField('Edit note');
  write(emptied, '');
  assert.ok(button('Remove note'));
  for (const note of [undefined, 'Theirs, again.']) {
    act(() => transaction.publish(id, { ...row, note }));
    assert.ok(within(emptied.form!).getByRole('button', { name: /^Save/ }).hasAttribute('disabled'));
  }
});

test('words highlighted again, in another colour, keep the note another device wrote on them', async t => {
  /** “passage”, highlighted in teal, with a note that another device changes after `meanwhile`. */
  const changed = async (t: TestContext, meanwhile: (block: HTMLElement, transaction: Transaction) => Promise<unknown>) => {
    const { first, transaction } = await mac(t);
    const [id, row] = savedPassage(first);
    act(() => transaction.publish(id, { ...row, note: 'Old.', color: 'teal' }));
    openNotes();
    await meanwhile(first, transaction);
    act(() => transaction.publish(id, { ...row, note: 'Theirs.', color: 'teal' }));
    return { first, transaction };
  };
  const saved = (transaction: Transaction) => transaction.saved.map(([, row]) => [row.note, highlightColor(row)]);
  for (const refused of [false, true]) await t.test(refused ? 'refused, over a note being written' : 'over a note being written', async t => {
    const { first, transaction } = await changed(t, async () => write(await openField('Edit note'), 'Mine.'));
    const field = await noteField();
    const theirs = 'This note changed on another device. Saving adds yours to it.';
    assert.equal(said(field), theirs);
    const { remote } = transaction;
    if (refused) delete transaction.remote;
    await highlightWords(first);
    if (refused) {
      await waitFor(() => assert.ok(!document.querySelector('.vn-band[data-color="yellow"]')));
      transaction.remote = remote;
    } else {
      await waitFor(() => assert.deepEqual(saved(transaction), [['Theirs.', 'yellow']]));
      act(() => transaction.publish(...transaction.saved[0]));
    }
    assert.deepEqual([field.value, said(field)], ['Mine.', theirs]);
    await save();
    await waitFor(() => assert.deepEqual(saved(transaction).at(-1), ['Mine.\n\nTheirs.', 'yellow']));
  });
  await t.test('refused and tried again', async t => {
    const { transaction } = await changed(t, async (block, transaction) => {
      delete transaction.remote;
      await highlightWords(block);
      await waitFor(() => assert.deepEqual(cardSays(), { by: 'Your note', note: 'Old.', failed: HIGHLIGHT_NOT_SAVED }));
    });
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'Theirs.', failed: HIGHLIGHT_NOT_SAVED });
    const field = await openField('Edit note');
    assert.deepEqual([field.value, said(field)], ['Theirs.', HIGHLIGHT_NOT_SAVED]);
    fireEvent.keyDown(field, { key: 'Escape' });
    fireEvent.click(button('Try again to save “passage”'));
    await waitFor(() => assert.deepEqual(saved(transaction), [['Theirs.', 'yellow']]));
  });
  await t.test('refused, as an edit of its note was', async t => {
    const { first, transaction } = await mac(t);
    const [id, row] = savedPassage(first);
    act(() => transaction.publish(id, { ...row, note: 'Old.', color: 'teal' }));
    openNotes();
    delete transaction.remote;
    write(await openField('Edit note'), 'New.');
    await save();
    await waitFor(() => assert.equal(cardSays().failed, NOTE_NOT_SAVED));
    await highlightWords(first);
    await waitFor(() => assert.equal(cardSays().failed, HIGHLIGHT_NOT_SAVED));
    // Once it has that colour, only the edit is still to be saved.
    act(() => transaction.publish(id, { ...row, note: 'Theirs.' }));
    assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'New.', failed: null });
  });
  await t.test('refused, and its note taken off on the other device', async t => {
    const { first, transaction } = await mac(t);
    const [id, row] = savedPassage(first);
    act(() => transaction.publish(id, { ...row, note: 'Old.', color: 'teal' }));
    openNotes();
    delete transaction.remote;
    await highlightWords(first);
    await waitFor(() => assert.equal(cardSays().failed, HIGHLIGHT_NOT_SAVED));
    act(() => transaction.publish(id, row));
    assert.deepEqual(cardSays(), { by: 'Your highlight', note: null, failed: null });
  });
  await t.test('refused, as taking its note off was, which the other device did', async t => {
    const { first, transaction } = await mac(t);
    const [id, row] = savedPassage(first);
    act(() => transaction.publish(id, { ...row, note: 'Old.', color: 'teal' }));
    openNotes();
    const answers = holdAnswers(t, transaction);
    answers.hold();
    await highlightWords(first);
    await answers.expire();
    const field = await openField('Edit note');
    write(field, '');
    // The highlight has not been answered, so nothing else is sent for these words.
    await save();
    await waitFor(() => assert.match(said(field) ?? '', /^Could not remove your note\. /));
    act(() => transaction.publish(id, { ...row, color: 'teal' }));
    await answers.answer();
    assert.equal(said(field), HIGHLIGHT_NOT_SAVED);
    fireEvent.click(button('Highlight'));
    await waitFor(() => assert.deepEqual(saved(transaction), [[undefined, 'yellow']]));
  });
});

test('a highlight given up on says nothing if its words were highlighted again meanwhile', async t => {
  const { first, transaction, firestore, reopen } = await mac(t);
  const answers = holdAnswers(t, transaction);
  answers.hold();
  await highlightWords(first);
  cleanup();
  reopen();
  const { transaction: account } = await import(firestore) as { transaction: Transaction };
  act(() => account.publish(...savedPassage(first)));
  await answers.expire();
  openNotes();
  assert.deepEqual(cardSays(), { by: 'Your highlight', note: null, failed: null });
});

test('a new note given up on keeps what is typed after it, and saves over itself once it lands', async t => {
  const { first, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  await answers.expire();
  write(await openField('Continue note'), 'First. And more.');
  // With the reader back in the text, the paper's shortcuts are theirs, and the field waits under the PDF.
  first.focus();
  fireEvent.keyDown(first, { key: 'p', metaKey: true, shiftKey: true });
  assert.equal(button('PDF').getAttribute('aria-pressed'), 'true');
  assert.ok(!noteShown());
  fireEvent.click(button('Text'));
  const field = await noteField();
  await rest();
  assert.ok(document.activeElement !== field, 'it is back without taking the focus');
  assert.equal(field.value, 'First. And more.');
  await answers.answer();
  assert.ok(field.isConnected, 'the field stays as its passage gets the highlight');
  assert.equal(field.value, 'First. And more.');
  assert.equal(said(field), null);
  act(() => transaction.publish(...transaction.saved[0]));
  assert.equal(said(field), null);
  await save();
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].note, 'First. And more.');
});

test('a note opened again while it saves keeps what is typed in it when the save fails', async t => {
  const { first, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  const [id, row] = savedPassage(first);
  act(() => transaction.publish(id, { ...row, note: 'Old.' }));
  openNotes();
  write(await openField('Edit note'), 'New.');
  answers.hold();
  await save();
  const field = await openField('Edit note');
  assert.equal(field.value, 'New.');
  write(field, 'New. And more.');
  // A second save waits for the first to be answered.
  assert.ok(button('Save').hasAttribute('disabled'));
  await answers.expire();
  assert.ok(field.isConnected);
  assert.equal(field.value, 'New. And more.');
  assert.equal(said(field), NOTE_NOT_SAVED);
  assert.ok(!button('Save').hasAttribute('disabled'));
  // The field is the reader's until it closes, also with the note that another device wrote meanwhile.
  act(() => transaction.publish(id, { ...row, note: 'New. And more.' }));
  // Without what was typed since, the note that was sent is there, and not the one it was to replace.
  fireEvent.click(button('Cancel'));
  assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'New.', failed: NOTE_NOT_SAVED });
});

test('a field emptied and left changes nothing that was saved, or sent and refused', async t => {
  const { rows: [passage], transaction } = await twoHighlights(t);
  openNotes();
  write(await openField('Edit note'), '');
  fireEvent.keyDown(await noteField(), { key: 'Escape' });
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'Old.', failed: null });

  write(await openField('Edit note'), 'New.');
  await save();
  const refused = { by: 'Unsaved note', note: 'New.', failed: NOTE_NOT_SAVED };
  await waitFor(() => assert.deepEqual(cardSays(), refused));
  write(await openField('Continue note'), '');
  // Asked for again in the text, it is the same field, as it was.
  assert.equal((await addNote(screen.getByText('A passage for listening and reading.'))).value, '');
  await openField('Add note', 'listening');
  assert.deepEqual(cardSays(), refused);
  transaction.remote = passage;
  fireEvent.click(button('Try again to save “passage”'));
  await waitFor(() => assert.deepEqual(transaction.saved.map(([, row]) => row.note), ['New.']));
});

test('the note the account has, typed again over an edit it refused, leaves nothing that failed or is to be saved', async t => {
  for (const close of ['Escape', 'Save'] as const) await t.test(close, async t => {
    const { transaction } = await twoHighlights(t);
    openNotes();
    write(await openField('Edit note'), 'New.');
    await save();
    await waitFor(() => assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'New.', failed: NOTE_NOT_SAVED }));
    const field = await openField('Continue note');
    assert.equal(said(field), NOTE_NOT_SAVED);
    write(field, 'Old.');
    assert.equal(said(field), null);
    fireEvent.keyDown(field, close === 'Save' ? saveKey : { key: 'Escape' });
    assert.ok(!noteShown());
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'Old.', failed: null });
    assert.ok(!screen.queryByRole('button', { name: 'Try again to save “passage”' }));
    assert.equal(transaction.saved.length, 0);
  });
});

test('a save refused at once leaves the note given up on before it in the card', async t => {
  const refusals: [string, (block: HTMLElement) => unknown, string][] = [
    ['another note', () => save(), NOTE_NOT_SAVED],
    ['a highlight on its words', highlightWords, HIGHLIGHT_NOT_SAVED],
  ];
  for (const [what, send, message] of refusals) await t.test(what, async t => {
    const { first, transaction } = await mac(t);
    const answers = holdAnswers(t, transaction);
    write(await addNote(first), 'Sent.');
    answers.hold();
    await save();
    const field = await openField('Edit note');
    write(field, 'Another.');
    await answers.expire();
    assert.equal(said(field), NOTE_NOT_SAVED);
    // The first save has not been answered, so nothing else is sent for these words.
    await send(first);
    await waitFor(() => assert.equal(said(field), message));
    assert.deepEqual([(await noteField()).value, transaction.saved.length], ['Another.', 0]);
    fireEvent.click(button('Cancel'));
    assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'Sent.', failed: message });
  });
});

test('a save that fails, or lands late, leaves the note being written then alone', async t => {
  const { first, second, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  let other = await addNote(second, 3, 12);
  await waitFor(() => assert.ok(document.activeElement === other));
  write(other, 'Second.');
  const undisturbed = () => {
    assert.ok(document.activeElement === other);
    assert.equal(other.value, 'Second.');
    // A card that came in over the field would push it down under the reader's hands.
    assert.ok(other.compareDocumentPosition(button('passage')) & Node.DOCUMENT_POSITION_FOLLOWING);
  };
  await answers.expire();
  await rest();
  undisturbed();
  assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'First.', failed: NOTE_NOT_SAVED });

  // What was typed in its card since is still there once it lands.
  write(await openField('Continue note'), 'First. And more.');
  other = await openField('Continue note', 'unrelated');
  await answers.answer();
  await rest();
  undisturbed();
  assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'First. And more.', failed: null });
});

test('a note that fails out of sight of Notes is said in a notice, which tries it again from there', async t => {
  const leaving: [string, () => unknown][] = [
    ['over the PDF', () => fireEvent.click(button('PDF'))],
    ['in the chat', async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Agent chat' })[0]);
      (await screen.findByRole('textbox', { name: /Message|Ask/ })).focus();
    }],
    ['with Notes closed', () => openNotes()],
    ['in the AI notes', () => fireEvent.click(screen.getByRole('tab', { name: /^AI/ }))],
    ['in Listen', () => fireEvent.click(button('Listen'))],
  ];
  for (const [place, leave] of leaving) await t.test(place, async t => {
    const { first, transaction } = await mac(t, { agentSession: readerAgentSession() });
    render(createElement(Toaster));
    const answers = holdAnswers(t, transaction);
    write(await addNote(first), 'First.');
    answers.hold();
    await save();
    await leave();
    const focused = document.activeElement;
    await answers.expire();
    const notice = await noticeOf(NOTE_NOT_SAVED);
    await rest();
    assert.ok(document.activeElement === focused, 'the reader is not taken anywhere');
    assert.ok(!noteShown());
    fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    await answers.answer();
    assert.deepEqual(transaction.saved.map(([, row]) => row.note), ['First.']);
    await waitFor(() => assert.deepEqual(notices(), []));
  });
});

test('the notice of a note not saved tries what was sent, also if its field was opened again and emptied', async t => {
  const { first, transaction } = await mac(t);
  render(createElement(Toaster));
  const answers = holdAnswers(t, transaction);
  const [id, row] = savedPassage(first);
  transaction.remote = [id, { ...row, note: 'Written on another device.' }];
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  write(await openField('Edit note'), '');
  fireEvent.click(button('PDF'));
  await answers.answer();
  const notice = await noticeOf(NOTE_NOT_SAVED);
  delete transaction.remote;
  fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  await waitFor(() => assert.deepEqual(transaction.saved.map(([, saved]) => saved.note), ['First.']));
});

test('the notice of a note not saved goes once its card is on screen, and does not come back once it is closed', async t => {
  const failed = { by: 'Unsaved note', note: 'First.', failed: NOTE_NOT_SAVED };
  /** Gives up on a new note over the PDF. */
  const failOverPdf = async (t: TestContext) => {
    const { first, transaction } = await mac(t, { agentSession: readerAgentSession() });
    render(createElement(Toaster));
    const answers = holdAnswers(t, transaction);
    write(await addNote(first), 'First.');
    answers.hold();
    await save();
    fireEvent.click(button('PDF'));
    await answers.expire();
    return noticeOf(NOTE_NOT_SAVED);
  };
  await t.test('on screen', async t => {
    await failOverPdf(t);
    const text = button('Text');
    text.focus();
    fireEvent.click(text);
    await waitFor(() => assert.deepEqual(cardSays(), failed));
    assert.deepEqual(notices(), []);
    await rest();
    assert.ok(!noteShown());
    assert.ok(document.activeElement === text);
    fireEvent.click(button('PDF'));
    await rest();
    assert.deepEqual(notices(), []);
  });
  await t.test('closed', async t => {
    const notice = await failOverPdf(t);
    fireEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
    await waitFor(() => assert.ok(!notice.isConnected));
    // The chat takes the place of Notes.
    fireEvent.click(screen.getAllByRole('button', { name: 'Agent chat' })[0]);
    fireEvent.click(button('Text'));
    await rest();
    assert.deepEqual(notices(), []);
    openNotes();
    assert.deepEqual(cardSays(), failed);
  });
});

test('the notice of a note not saved waits for a reference opened since to close', async t => {
  const fullText = '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p><p class="ltx_p">As shown before <cite class="ltx_cite">[<a href="#bib.bib1" class="ltx_ref">1</a>]</cite>.</p></section><section id="bib" class="ltx_bibliography"><h2 class="ltx_title ltx_title_bibliography">References</h2><ul class="ltx_biblist"><li id="bib.bib1" class="ltx_bibitem"><span class="ltx_tag ltx_tag_bibitem">[1]</span><span class="ltx_bibblock">E. Tulving (2002) Episodic memory.</span></li></ul></section></article></body></html>';
  const { first, transaction } = await mac(t, { fullText });
  render(createElement(Toaster));
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  openNotes();
  fireEvent.click(document.querySelector('a[data-cites]')!);
  const close = await screen.findByRole('button', { name: 'Close reference' });
  await answers.expire();
  await rest();
  assert.deepEqual(notices(), []);
  fireEvent.click(close);
  await noticeOf(NOTE_NOT_SAVED);
});

test('a note that fails under a page opened from the paper is said once Back uncovers it, and each time it fails after', async t => {
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  t.after(() => { window.history.replaceState(null, '', '/'); });
  let unpark: (() => void) | undefined;
  const { first, transaction, transition } = await mac(t, { direction: 1, onPark: uncover => { unpark = uncover; return true; } });
  render(createElement(Toaster));
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  openNotes();
  window.history.pushState({ key: 'author', idx: 1, usr: { fromReader: true } }, '', '/explorer/author/A99002');
  fireEvent.click(button('Close paper'));
  await waitFor(() => assert.ok(unpark, 'parked'));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: 'Paper viewer' })));
  await answers.expire();
  await rest();
  assert.deepEqual(notices(), [], 'not over the page on top');
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  act(() => unpark?.());
  transition({ direction: -1, lateral: false, historyDirection: -1 });
  await screen.findByRole('dialog', { name: 'Paper viewer' }, { timeout: 3000 });
  fireEvent.click(within(await noticeOf(NOTE_NOT_SAVED)).getByRole('button', { name: 'Try again' }));
  await waitFor(() => assert.deepEqual(notices(), []));
  await answers.expire();
  await waitFor(() => assert.deepEqual(notices(), [NOTE_NOT_SAVED]));
});

test('a note that fails once its paper is closed is said when the reader opens it again, once', async t => {
  const { first, transaction, reopen } = await mac(t);
  const answers = holdAnswers(t, transaction);
  write(await addNote(first), 'First.');
  answers.hold();
  await save();
  cleanup();
  await answers.expire();
  assert.deepEqual(notices(), []);
  const raised = t.mock.method(toast, 'error');
  reopen();
  render(createElement(Toaster));
  await noticeOf(NOTE_NOT_SAVED);
  await rest();
  assert.equal(raised.mock.calls.filter(call => call.arguments[0] === NOTE_NOT_SAVED).length, 1);
  openNotes();
  assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'First.', failed: NOTE_NOT_SAVED });
});

test('highlights that fail out of sight of Notes share a notice, which tries them all again', async t => {
  const { first, second, transaction } = await mac(t);
  render(createElement(Toaster));
  const answers = holdAnswers(t, transaction);
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));
  answers.hold();
  drag(first, 2, 9);
  drag(second, 3, 12);
  fireEvent.click(button('PDF'));
  await answers.expire(1);
  await noticeOf(HIGHLIGHT_NOT_SAVED);
  await answers.expire();
  const notice = await noticeOf('2 notes and highlights could not be saved. Check your connection and try again.');
  await waitFor(() => assert.equal(notices().length, 1));
  fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
  await answers.answer();
  assert.deepEqual(transaction.saved.map(([, row]) => row.quote), ['passage', 'unrelated']);
  await waitFor(() => assert.deepEqual(notices(), []));
});

test('deleting a highlight throws away the note that was not saved on it, once the account takes the delete', async t => {
  const { transaction, rows: [passage] } = await twoHighlights(t);
  openNotes();
  write(await openField('Edit note'), 'New.');
  await save();
  const unsaved = { by: 'Unsaved note', note: 'New.', failed: NOTE_NOT_SAVED };
  await waitFor(() => assert.deepEqual(cardSays(), unsaved));
  // A delete the account refuses gives back the highlight and what was written on it.
  fireEvent.click(button('Delete highlight “passage”'));
  await waitFor(() => assert.deepEqual(notices(), ['Could not delete this highlight. Check Notes for the latest version and try again.']));
  await waitFor(() => assert.deepEqual(cardSays(), unsaved));
  assert.deepEqual(transaction.removed, []);
  toast.dismiss();
  transaction.remote = passage;
  fireEvent.click(button('Delete highlight “passage”'));
  await waitFor(() => assert.deepEqual(transaction.removed, [passage[0]]));
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
  assert.equal((await addNote(screen.getByText('A passage for listening and reading.'))).value, '');
});

test('what was not saved is saved once its highlight arrives with it from another device, and only then', async t => {
  const { first, second, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  answers.hold();
  write(await addNote(first), 'First.');
  await save();
  fireEvent.click(button('New highlight'));
  drag(second, 3, 12);
  await answers.expire();
  const unsaved = { by: 'Unsaved note', note: 'First.', failed: NOTE_NOT_SAVED };
  assert.deepEqual([cardSays(), cardSays('unrelated')], [unsaved, { by: 'Unsaved highlight', note: null, failed: HIGHLIGHT_NOT_SAVED }]);
  const [id, row] = savedPassage(first);
  act(() => transaction.publish(id, { ...row, note: 'Theirs.' }));
  assert.deepEqual(cardSays(), unsaved);
  act(() => transaction.publish(id, { ...row, note: 'First.' }));
  assert.deepEqual(cardSays(), { by: 'Your note', note: 'First.', failed: null });
  const [other, highlight] = savedPassage(second, 'unrelated');
  act(() => transaction.publish(other, { ...highlight, color: 'violet' }));
  const field = await openField('Add note', 'unrelated');
  write(field, 'A thought.');
  assert.equal(said(field), HIGHLIGHT_NOT_SAVED, 'it is not in its colour');
  act(() => transaction.publish(other, highlight));
  assert.deepEqual([field.value, said(field)], ['A thought.', null]);
  fireEvent.click(button('Cancel'));
  assert.deepEqual(cardSays('unrelated'), { by: 'Your highlight', note: null, failed: null });
});

test('highlighting the words of a note that is not saved leaves the note to be saved on the highlight', async t => {
  const select = (block: HTMLElement) => window.getSelection()!.setBaseAndExtent(block.firstChild!, 2, block.firstChild!, 9);
  const ways: [string, (block: HTMLElement) => unknown][] = [
    ['with the highlighter', block => {
      fireEvent.click(button('New highlight'));
      drag(block, 2, 9);
    }],
    ['with New highlight, already selected', block => {
      select(block);
      fireEvent.click(button('New highlight'));
    }],
    ['from the menu, with the field of the note open', async block => {
      block.focus();
      select(block);
      fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Highlight' }));
    }],
  ];
  for (const [way, highlight] of ways) await t.test(way, async t => {
    const { first, transaction } = await mac(t);
    write(await addNote(first), 'My take.');
    await highlight(first);
    await waitFor(() => assert.equal(transaction.saved.length, 1));
    assert.equal(transaction.saved[0][1].note ?? '', '');
    act(() => transaction.publish(...transaction.saved[0]));
    if (noteShown()) fireEvent.keyDown(await noteField(), { key: 'Escape' });
    assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'My take.', failed: null });
    await openField('Continue note');
    await save();
    await waitFor(() => assert.equal(transaction.saved.length, 2));
    assert.deepEqual([transaction.saved[1][0], transaction.saved[1][1].note], [transaction.saved[0][0], 'My take.']);
  });
});

test('what the reader threw away is in Notes again if its save lands after all, and the app undoes nothing in the account', async t => {
  const lands = async (transaction: Transaction, answers: ReturnType<typeof holdAnswers>, card: ReturnType<typeof cardSays>) => {
    await answers.answer();
    act(() => transaction.publish(...transaction.saved[0]));
    await waitFor(() => assert.deepEqual(cardSays(), card));
    await rest();
    assert.deepEqual([transaction.saved.length, transaction.removed], [1, []]);
  };
  await t.test('a new note', async t => {
    const { first, transaction } = await mac(t);
    const answers = holdAnswers(t, transaction);
    write(await addNote(first), 'My take.');
    answers.hold();
    await save();
    await answers.expire();
    fireEvent.click(button('Discard unsaved note “passage”'));
    await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
    await lands(transaction, answers, { by: 'Your note', note: 'My take.', failed: null });
  });
  await t.test('a new note, its words highlighted since', async t => {
    const { first, transaction } = await mac(t);
    const answers = holdAnswers(t, transaction);
    write(await addNote(first), 'My take.');
    answers.hold();
    await save();
    await answers.expire();
    await openField('Continue note');
    fireEvent.click(button('Cancel'));
    // It is refused while the first save has no answer.
    await highlightWords(first);
    await waitFor(() => assert.deepEqual(cardSays(), { by: 'Unsaved highlight', note: null, failed: HIGHLIGHT_NOT_SAVED }));
    await lands(transaction, answers, { by: 'Your note', note: 'My take.', failed: null });
    assert.equal((await openField('Edit note')).value, 'My take.');
  });
  await t.test('an edit', async t => {
    const { rows: [passage], transaction } = await twoHighlights(t);
    const answers = holdAnswers(t, transaction);
    transaction.remote = passage;
    openNotes();
    write(await openField('Edit note'), 'New.');
    answers.hold();
    await save();
    await answers.expire();
    await openField('Continue note');
    fireEvent.click(button('Cancel'));
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'Old.', failed: null });
    // The note the reader went back to is no longer in the account: it is theirs to save there.
    await lands(transaction, answers, { by: 'Unsaved note', note: 'Old.', failed: null });
    await openField('Continue note');
    fireEvent.click(button('Cancel'));
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'New.', failed: null });
  });
  await t.test('an edit, with the note it replaced typed again', async t => {
    const { rows: [passage], transaction } = await twoHighlights(t);
    const answers = holdAnswers(t, transaction);
    transaction.remote = passage;
    openNotes();
    write(await openField('Edit note'), 'New.');
    answers.hold();
    await save();
    write(await openField('Edit note'), 'Old.');
    await answers.expire();
    await save();
    assert.deepEqual(cardSays(), { by: 'Your note', note: 'Old.', failed: null });
    await lands(transaction, answers, { by: 'Unsaved note', note: 'Old.', failed: null });
  });
  for (const when of ['with its paper closed', 'once its paper is open again'] as const) await t.test(`an edit, ${when}`, async t => {
    const { rows: [passage], transaction, firestore, reopen } = await twoHighlights(t);
    const answers = holdAnswers(t, transaction);
    transaction.remote = passage;
    openNotes();
    write(await openField('Edit note'), 'New.');
    answers.hold();
    await save();
    await answers.expire();
    await openField('Continue note');
    fireEvent.click(button('Cancel'));
    cleanup();
    if (when === 'with its paper closed') {
      await answers.answer();
      // It opens on the rows it had, where the edit has not landed yet.
      transaction.unanswered = true;
    }
    reopen();
    await screen.findByText('A passage for listening and reading.');
    openNotes();
    const { transaction: account } = await import(firestore) as { transaction: Transaction };
    account.remote = passage;
    await answers.answer();
    await rest();
    const [edit] = [...transaction.saved, ...account.saved];
    assert.equal(edit[1].note, 'New.');
    act(() => account.publish(...edit));
    assert.deepEqual(cardSays(), { by: 'Unsaved note', note: 'Old.', failed: null });
  });
});

test('leaving a note while its words are being stretched marks nothing more, and the next note marks its own', async t => {
  const { first, second } = await mac(t);
  const { AbortController } = globalThis;
  Object.assign(globalThis, { AbortController: window.AbortController });
  Object.assign(document, { elementFromPoint: () => first, caretPositionFromPoint: () => ({ offsetNode: first.firstChild, offset: 13 }) });
  t.after(() => {
    Object.assign(globalThis, { AbortController });
    for (const key of ['elementFromPoint', 'caretPositionFromPoint']) Reflect.deleteProperty(document, key);
  });
  const marked = () => Array.from(document.querySelectorAll('.vn-band'), band => band.closest('[data-passage]')!.textContent);
  const field = await addNote(first);
  fireEvent.mouseDown(button('Extend selection end'), { button: 0 });
  fireEvent.mouseMove(window, { clientX: 60, buttons: 1 });
  await rest();
  assert.ok(marked().length);
  fireEvent.keyDown(field, { key: 'Escape' });
  fireEvent.mouseUp(window, { button: 0, clientX: 60 });
  await waitFor(() => assert.deepEqual(marked(), []));
  await addNote(second, 3, 12);
  await waitFor(() => assert.ok(marked().length));
  await waitFor(() => assert.ok(marked().every(words => words === second.textContent), marked().join()));
});

test('the words of a highlight that was not saved can be adjusted before it is tried again', async t => {
  const { first, second, transaction } = await mac(t);
  const answers = holdAnswers(t, transaction);
  openNotes();
  fireEvent.click(await screen.findByRole('radio', { name: 'Teal' }));
  fireEvent.click(button('New highlight'));
  answers.hold();
  drag(first, 2, 9);
  // A thought begun on it before its answer comes keeps its field, with the focus in it.
  const field = await openField('Add note');
  write(field, 'Why?');
  await answers.expire();
  assert.ok(document.activeElement === field);
  assert.equal(field.value, 'Why?');
  assert.equal(said(field), HIGHLIGHT_NOT_SAVED);
  // The first save has not been answered, so the note is refused. Without it the highlight is still there.
  await save();
  await waitFor(() => assert.equal(said(field), NOTE_NOT_SAVED));
  // Emptied, the field speaks of the highlight, which is what its button tries.
  write(field, '');
  assert.equal(said(field), HIGHLIGHT_NOT_SAVED);
  assert.ok(button('Highlight'));
  write(field, 'Why?');
  fireEvent.click(button('Cancel'));
  assert.deepEqual(cardSays(), { by: 'Unsaved highlight', note: null, failed: HIGHLIGHT_NOT_SAVED });
  // Another ink since does not change the colour it was made in.
  fireEvent.click(screen.getByRole('radio', { name: 'Violet' }));

  // With nothing written, a press in the text puts its field away.
  await openField('Add note');
  press(second);
  assert.ok(!noteShown());
  assert.deepEqual(cardSays(), { by: 'Unsaved highlight', note: null, failed: HIGHLIGHT_NOT_SAVED });

  await openField('Add note');
  stretch(t, 4);
  await waitFor(() => assert.equal(cardSays('passage for').by, 'Unsaved highlight'));
  transaction.read = undefined;
  fireEvent.click(button('Highlight'));
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, 'passage for');
  assert.equal(transaction.saved[0][1].color, 'teal');
  assert.equal(transaction.saved[0][1].note ?? '', '');
  assert.ok(second.isConnected);
});

test('a note stretched onto words with a note of their own joins it', async t => {
  const { first, transaction } = await mac(t);
  write(await addNote(first, 2, 13), 'On all four words.');
  // With nothing written yet, there is nothing to throw away but the field.
  await addNote(first);
  stretch(t, 4);
  await waitFor(async () => assert.equal((await noteField()).value, 'On all four words.'));
  fireEvent.click(button('Cancel'));
  assert.equal(cardSays('passage for').note, 'On all four words.');
  write(await addNote(first), 'On one word.');
  assert.equal(cardSays('passage for').note, 'On all four words.');
  stretch(t, 4);
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
  const field = await noteField();
  assert.equal(field.value, 'On one word.\n\nOn all four words.');
  assert.ok(field.closest('.vn-item')!.contains(button('passage for')));
  await save();
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, 'passage for');
  assert.equal(transaction.saved[0][1].note, 'On one word.\n\nOn all four words.');
});

test('words stretched onto a card of its own leave it, and their own, as they were if they are thrown away or go on', async t => {
  const unsaved: [string, (transaction: Transaction, first: HTMLElement) => unknown, ReturnType<typeof cardSays>][] = [
    ['a note not saved', async (_, first) => {
      write(await addNote(first, 2, 13), 'On both words.');
      fireEvent.keyDown(await noteField(), { key: 'Escape' });
    }, { by: 'Unsaved note', note: 'On both words.', failed: null }],
    ['a highlight with a note', (transaction, first) => {
      const [id, row] = savedPassage(first, 'passage for');
      act(() => transaction.publish(id, { ...row, note: 'On both words.' }));
      openNotes();
    }, { by: 'Your note', note: 'On both words.', failed: null }],
  ];
  for (const [onto, make, card] of unsaved) await t.test(onto, async t => {
    const { first, transaction } = await mac(t);
    const answers = holdAnswers(t, transaction);
    await make(transaction, first);
    fireEvent.click(button('New highlight'));
    answers.hold();
    drag(first, 2, 9);
    await answers.expire();
    fireEvent.click(button('New highlight'));
    const highlight = { by: 'Unsaved highlight', note: null, failed: HIGHLIGHT_NOT_SAVED };
    const bothAsTheyWere = () => {
      assert.deepEqual(cardSays('passage for'), card);
      assert.deepEqual(cardSays(), highlight);
    };
    bothAsTheyWere();
    /** Writes on the highlight, and takes the words onto the card. */
    const stretchOnto = async (typed: string) => {
      const field = await openField('Add note');
      if (typed) write(field, typed);
      stretch(t, 4);
      await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
      return (await noteField()).value;
    };
    assert.equal(await stretchOnto(''), 'On both words.');
    fireEvent.keyDown(await noteField(), { key: 'Escape' });
    bothAsTheyWere();
    assert.equal(await stretchOnto('Why?'), 'Why?\n\nOn both words.');
    fireEvent.click(button('Cancel'));
    bothAsTheyWere();
  });

  await t.test('with their highlight saved meanwhile', async t => {
    const { first, transaction } = await mac(t);
    const answers = holdAnswers(t, transaction);
    write(await addNote(first, 2, 13), 'On both words.');
    fireEvent.keyDown(await noteField(), { key: 'Escape' });
    fireEvent.click(button('New highlight'));
    answers.hold();
    drag(first, 2, 9);
    await answers.expire();
    fireEvent.click(button('New highlight'));
    write(await openField('Add note'), 'Why?');
    stretch(t, 4);
    await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
    await answers.answer();
    act(() => transaction.publish(...transaction.saved[0]));
    assert.deepEqual(cardSays(), { by: 'Your highlight', note: null, failed: null });
    fireEvent.click(button('Cancel'));
    assert.deepEqual(cardSays(), { by: 'Your highlight', note: null, failed: null });
    assert.deepEqual(cardSays('passage for'), { by: 'Unsaved note', note: 'On both words.', failed: null });
  });

  await t.test('and on', async t => {
    const { first, transaction } = await mac(t);
    write(await addNote(first, 2, 13), 'On both words.');
    write(await addNote(first), 'Why?');
    stretch(t, 4);
    await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'passage' })));
    stretch(t, 10);
    await waitFor(() => assert.ok(button('passage for listening')));
    assert.equal((await noteField()).value, 'Why?');
    assert.deepEqual(cardSays('passage for'), { by: 'Unsaved note', note: 'On both words.', failed: null });
    await save();
    await waitFor(() => assert.deepEqual(transaction.saved.map(([, row]) => [row.quote, row.note]), [['passage for listening', 'Why?']]));
  });
});

test('in My version, a note on words highlighted on Original is that highlight’s own', async t => {
  const { native, id, block, transaction } = await myVersion(t);
  render(createElement(Toaster));
  const answers = holdAnswers(t, transaction);
  block.focus();
  window.getSelection()!.selectAllChildren(screen.getByText(native.text));
  fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  const field = await noteField();
  assert.equal(field.value, 'My personal note.');
  assert.ok(field.closest('.vn-item')!.contains(button('Delete highlight “A passage for listening and reading.”')));
  write(field, 'My note, changed.');
  answers.hold();
  await save();
  fireEvent.click(button('PDF'));
  await answers.expire();
  await noticeOf(NOTE_NOT_SAVED);
  // It landed after all, and there is nothing left to say.
  await answers.answer();
  await waitFor(() => assert.deepEqual(notices(), []));
  assert.deepEqual(transaction.saved.map(([saved, row]) => [saved, row.note, row.color]), [[id, 'My note, changed.', 'teal']]);
});

test('a note begun in My version is in Notes on Original too, and back', async t => {
  const { native, other } = await myVersion(t);
  write(await addNote(other, 3, 12), 'Three lines of thought.');
  const words = other.firstChild!.textContent!.slice(3, 12);
  fireEvent.click(button('Original'));
  await screen.findByText('A passage for listening and reading.', { selector: 'p' });
  await waitFor(() => assert.ok(button(words)));
  if (noteShown()) fireEvent.keyDown(await noteField(), { key: 'Escape' });
  assert.deepEqual(cardSays(words), { by: 'Unsaved note', note: 'Three lines of thought.', failed: null });
  fireEvent.click(button('My version'));
  await screen.findByText(native.text);
  assert.equal((await openField('Continue note', words)).value, 'Three lines of thought.');
});

test('a new version waits while the reader types in a note, and no longer', async t => {
  const { native, emit, other } = await myVersion(t);
  const field = await addNote(other, 3, 12);
  await waitFor(() => assert.ok(document.activeElement === field));
  write(field, 'Two words.');
  native.buildId = 'b2';
  native.text = 'La versión nueva del agente.';
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  await act(() => new Promise<void>(resolve => { window.setTimeout(resolve, 300); }));
  assert.ok(!screen.queryByText(native.text));
  assert.equal(field.value, 'Two words.');
  // Back in the text, the reader is reading: the version comes in, and the words stay in Notes.
  act(() => other.focus());
  await screen.findByText(native.text, undefined, { timeout: 4000 });
  assert.equal((await noteField()).value, 'Two words.');
});

test('a formula left broken is said in its field once the typing rests', async t => {
  const { first } = await mac(t);
  const field = await addNote(first);
  write(field, 'Falls as $x^{2$');
  assert.equal(said(field), null);
  await waitFor(() => assert.equal(said(field), 'Check the formula: } is missing.'), { timeout: 3000 });
  write(field, 'Falls as $x^{2}$');
  assert.equal(said(field), null);
});

test('another account starts with no note, view or tool from the one before', async t => {
  const { first, changeAccount, firestore } = await mac(t);
  const store = await import(firestore) as { transaction: Transaction };
  act(() => store.transaction.publish(...savedPassage(first)));
  openNotes();
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Add note on “passage”' }));
    return noteField();
  };
  const field = await open();
  write(field, 'Only mine.');
  act(() => changeAccount('other'));
  act(() => store.transaction.publish(...savedPassage(first)));
  await screen.findByRole('button', { name: 'Add note on “passage”' });
  assert.ok(!noteShown());
  assert.equal((await open()).value, '');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Teal' }));
  fireEvent.click(screen.getByRole('button', { name: 'New highlight' }));
  // The tool brings the full list back when it is taken up, so the view is changed after it.
  fireEvent.click(screen.getByRole('tab', { name: /^AI/ }));
  act(() => changeAccount('reader'));
  assert.equal((await screen.findByRole('button', { name: 'New highlight' })).getAttribute('aria-pressed'), 'false');
  assert.equal(screen.getByRole('tab', { name: /^Notes/ }).getAttribute('aria-selected'), 'true');
  assert.ok(screen.getByRole<HTMLInputElement>('radio', { name: 'Yellow' }).checked);
});

test('New highlight in Notes highlights what the reader selects in the chosen colour until Escape puts it down', async t => {
  const { first, second, transaction } = await mac(t);
  const selection = window.getSelection()!;
  const text = screen.getByRole('region', { name: 'Paper text' });
  openNotes();
  const toggle = await screen.findByRole('button', { name: 'New highlight' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  const ink = within(screen.getByRole('group', { name: 'Highlight colour' }));
  fireEvent.click(ink.getByRole('radio', { name: 'Teal' }));
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(text.dataset.highlighter, 'teal');
  assert.ok(screen.getByText('Highlighter on. Drag over the text to highlight it. Press Escape to put it down.'));

  // Each stroke is saved as it is let go of, with no editor in between.
  drag(first, 2, 9);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, first.textContent.slice(2, 9));
  assert.equal(transaction.saved[0][1].color, 'teal');
  assert.equal(transaction.saved[0][1].note ?? '', '');
  assert.ok(selection.isCollapsed);
  assert.ok(!screen.queryByRole('textbox', { name: 'Note' }));
  // Let go of outside the text, the stroke has still marked what it selected. Each one is said.
  fireEvent.pointerDown(second, { button: 0 });
  fireEvent.mouseDown(second, { button: 0 });
  selection.setBaseAndExtent(second.firstChild!, 0, second.firstChild!, 6);
  fireEvent.mouseUp(document.body, { button: 0 });
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].quote, second.textContent.slice(0, 6));
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByText('2 passages highlighted.'));

  // Escape puts the highlighter down and leaves Notes and the paper open, from Notes as from the text.
  fireEvent.keyDown(toggle, { key: 'Escape' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(text.dataset.highlighter, undefined);
  assert.ok(screen.getByText('Highlighter off.'));
  assert.ok(screen.getByRole('button', { name: 'Close notes' }));
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  drag(second, 8, 14);
  await act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));
  assert.equal(transaction.saved.length, 2);
  assert.equal(selection.toString(), second.textContent.slice(8, 14));
  selection.removeAllRanges();
  fireEvent.click(toggle);
  first.focus();
  fireEvent.keyDown(first, { key: 'Escape' });
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));

  // Closing Notes puts it down too.
  fireEvent.click(toggle);
  assert.equal(text.dataset.highlighter, 'teal');
  fireEvent.click(screen.getByRole('button', { name: 'Close notes' }));
  assert.equal(text.dataset.highlighter, undefined);
});

test('New highlight marks words already selected, and turns the highlighter on without any', async t => {
  const { first, second, transaction } = await mac(t);
  openNotes();
  fireEvent.click(await screen.findByRole('radio', { name: 'Teal' }));
  const tool = button('New highlight');
  // Focused first: jsdom drops the selection when the focus moves.
  tool.focus();
  drag(first, 2, 9);
  fireEvent.click(tool);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, 'passage');
  assert.equal(transaction.saved[0][1].color, 'teal');
  assert.ok(window.getSelection()!.isCollapsed);
  assert.equal(tool.getAttribute('aria-pressed'), 'false');
  assert.ok(document.activeElement === tool, 'the reader stays in Notes');
  drag(second, 3, 12);
  assert.equal(window.getSelection()!.toString(), 'unrelated', 'the next selection is only that');
  press(second);
  window.getSelection()!.removeAllRanges();
  fireEvent.click(tool);
  assert.equal(tool.getAttribute('aria-pressed'), 'true');
  assert.equal(transaction.saved.length, 1);
});

test('words too long to save are not highlighted, and a note on them waits until they are shortened', async t => {
  const fullText = `<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p><p class="ltx_p">${'word '.repeat(2_100)}</p></section></article></body></html>`;
  const { transaction } = await mac(t, { fullText });
  t.after(() => { toast.dismiss(); });
  const long = document.querySelectorAll<HTMLElement>('p[data-passage]')[2];
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));
  for (const from of [0, 5]) drag(long, from, long.firstChild!.textContent!.length);
  await waitFor(() => assert.deepEqual(notices(), ['This selection is too long to highlight. Select a shorter passage.']));

  fireEvent.click(button('New note'));
  const field = await noteField();
  write(field, 'Too many words.');
  assert.equal(said(field), 'This selection is too long to save. Shorten it to highlight or add a note.');
  assert.ok(button('Save note').hasAttribute('disabled'));
  assert.equal(transaction.saved.length, 0);
  stretch(t, 40 - long.firstChild!.textContent!.length);
  await waitFor(() => assert.equal(said(field), null));
  await save();
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'Too many words.');
});

test('a tool taken over words that cannot be marked says so', async t => {
  const { transaction } = await mac(t);
  t.after(() => { toast.dismiss(); });
  const title = screen.getByText('A paper', { selector: '.ft-title, .ft-title *' });
  openNotes();
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));
  for (const from of [0, 2]) drag(title, from, 7);
  assert.deepEqual(notices(), ['You can’t highlight this part of the paper.']);
  assert.ok(window.getSelection()!.isCollapsed);
  const tool = button('New note');
  fireEvent.click(tool);
  drag(title, 0, 7);
  assert.deepEqual(notices(), ['You can’t add a note to this part of the paper.']);
  assert.equal(tool.getAttribute('aria-pressed'), 'true', 'the tool stays in hand');
  assert.ok(!noteShown());
  assert.equal(transaction.saved.length, 0);
});

test('with the highlighter on, a third click marks the paragraph in place of the word the second click took', async t => {
  const { first, second, transaction } = await mac(t);
  Object.assign(window, { __PAPERTOK_DOUBLE_CLICK_MS__: 60 });
  t.after(() => Reflect.deleteProperty(window, '__PAPERTOK_DOUBLE_CLICK_MS__'));
  const selection = window.getSelection()!;
  const press = (block: HTMLElement, detail: number) => {
    fireEvent.pointerDown(block, { button: 0 });
    fireEvent.mouseDown(block, { button: 0, detail });
  };
  const release = (block: HTMLElement, detail: number) => {
    fireEvent.mouseUp(block, { button: 0, detail });
    fireEvent.click(block, { button: 0, detail });
  };
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));

  // A double click marks its word, once no third click has followed.
  press(first, 2);
  selection.setBaseAndExtent(first.firstChild!, 2, first.firstChild!, 9);
  release(first, 2);
  assert.equal(transaction.saved.length, 0);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].quote, first.textContent.slice(2, 9));

  // A third click takes the paragraph, and the word is not marked under it.
  press(second, 2);
  selection.setBaseAndExtent(second.firstChild!, 0, second.firstChild!, 6);
  release(second, 2);
  press(second, 3);
  release(second, 3);
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  assert.equal(transaction.saved[1][1].quote, second.textContent);
  await act(() => new Promise<void>(resolve => { window.setTimeout(resolve, 150); }));
  assert.equal(transaction.saved.length, 2);
});

test('in a narrow window Notes steps aside for the highlighter, and Done highlighting puts it down', async t => {
  const { first, transaction } = await mac(t);
  const media = window.matchMedia;
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...media(query), matches: query === '(max-width: 719px)' || media(query).matches }));
  const text = screen.getByRole('region', { name: 'Paper text' });
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'New highlight' }));
  assert.equal(text.dataset.highlighter, 'yellow');
  assert.equal(document.getElementById('viewer-notes')?.hasAttribute('inert'), true, 'Notes no longer covers the text');
  assert.equal(document.activeElement, text);

  fireEvent.pointerDown(first, { button: 0 });
  fireEvent.mouseDown(first, { button: 0 });
  window.getSelection()!.setBaseAndExtent(first.firstChild!, 2, first.firstChild!, 9);
  fireEvent.mouseUp(first, { button: 0 });
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(text.dataset.highlighter, 'yellow');
  // A click on a highlight does not bring Notes back over the text while the tool is in hand.
  await waitFor(() => assert.ok(first.querySelector('.vn-band[data-color="yellow"]')));
  Object.assign(window, { __PAPERTOK_DOUBLE_CLICK_MS__: 5 });
  t.after(() => Reflect.deleteProperty(window, '__PAPERTOK_DOUBLE_CLICK_MS__'));
  const point = { button: 0, detail: 1, clientX: 30, clientY: 28 };
  fireEvent.pointerDown(first, point);
  fireEvent.mouseDown(first, point);
  fireEvent.mouseUp(first, point);
  fireEvent.click(first, point);
  await rest();
  assert.equal(text.dataset.highlighter, 'yellow');
  assert.equal(document.getElementById('viewer-notes')?.hasAttribute('inert'), true);

  const done = screen.getByRole('button', { name: 'Done highlighting' });
  done.focus();
  fireEvent.click(done);
  assert.equal(text.dataset.highlighter, undefined);
  assert.equal(screen.queryByRole('button', { name: 'Done highlighting' }), null);
  assert.equal(document.activeElement, text, 'the focus returns to the text and is not lost with the button');
});
