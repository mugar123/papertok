import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FullText } from '../../utils/full-text.ts';
import type { ReconstructSource } from './reconstruct-action.tsx';
import type { PdfDocumentLike, PdfPageLike } from './pdf-reconstruction.ts';
import { loadReconstructAction } from '../../../tests/dom/component-modules.ts';

// Synthetic: a whole full text, short enough to pass to an agent.
const doc: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2401.00001v1', abstract: [],
  body: [{ t: 'p', children: [{ t: 'text', text: 'We study graphs.' }] }], references: [], notes: [], conversionErrors: 0,
};
const prepared = { project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction' }, figures: [], notice: 'Project ready.' };

/** The offer, against a Mac app whose preparation answers when `finish` is called. */
async function offer(t: TestContext) {
  let finish = () => {};
  mockDesktop(async (command: string) => {
    if (command === 'editor_set_account') return undefined;
    if (command === 'editor_prepare_reconstruction') return new Promise((resolve) => { finish = () => resolve(prepared); });
    throw `No stand-in for ${command}`;
  });
  const { ReconstructAction, latexEditor, close } = await loadReconstructAction();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const sent: string[] = [];
  const ready: (string | null)[] = [];
  const element = (blocked: string | null) => createElement(ReconstructAction, {
    scope: { uid: 'reader', paperKey: 'arxiv:2401.00001' },
    source: { title: 'A paper', doc, textFailed: false, blocked, agentName: 'Claude Code', send: prompt => sent.push(prompt), onRetryText() {}, onReadPaper() {} },
    onPrepared: (_result, notAsked) => ready.push(notAsked),
  });
  const view = render(element(null));
  fireEvent.click(screen.getByRole('button', { name: 'Create LaTeX with my agent' }));
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Create LaTeX' })); });
  return { view, element, sent, ready, finish: () => act(async () => { finish(); }) };
}

test('an editor closed while the project is prepared neither shows it nor asks the agent', async t => {
  const { view, sent, ready, finish } = await offer(t);
  view.unmount();
  await finish();
  assert.deepEqual(sent, []);
  assert.deepEqual(ready, []);
});

test('an agent that became busy while the project was prepared is not asked, and the editor says why', async t => {
  const { view, element, sent, ready, finish } = await offer(t);
  view.rerender(element('Your agent is answering. Try again when it has finished.'));
  await finish();
  assert.deepEqual(sent, []);
  assert.deepEqual(ready, ['Your agent is answering. Try again when it has finished.']);
});

test('a ready agent is asked once the project is prepared', async t => {
  const { sent, ready, finish } = await offer(t);
  await finish();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /source-material\.md/);
  assert.deepEqual(ready, [null]);
});

const settled = () => new Promise(resolve => setTimeout(resolve, 30));

/** Synthetic: a PDF of blank pages. Page `held` waits until `release` is called. */
function blankPdf(numPages: number, held?: number) {
  let release = () => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const pdf: PdfDocumentLike = {
    numPages,
    getData: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    getPage: async (page) => {
      if (page === held) await wait;
      return {
        getViewport: () => ({ width: 600, height: 800 }),
        getTextContent: async () => ({ items: [] }),
        render: () => ({ promise: Promise.resolve() }) as ReturnType<NonNullable<PdfPageLike['render']>>,
      };
    },
  };
  return { pdf, release: () => act(async () => { release(); await settled(); }) };
}

/** The offer for a paper with no full text, whose PDF the viewer has or can load. */
async function offerPdf(t: TestContext, pdf: ReconstructSource['pdf'], more: Partial<ReconstructSource> = {}) {
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ fillRect() {} }));
  t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', (done: (blob: Blob) => void) => done(new Blob(['png'])));
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  mockDesktop(async (command, args) => {
    calls.push({ command, args });
    if (command === 'editor_begin_pdf_reconstruction') return { sessionId: 's1' };
    if (command !== 'editor_finish_pdf_reconstruction') return undefined;
    const begun = calls.find(call => call.command === 'editor_begin_pdf_reconstruction')?.args.input as { totalPages: number; pageStart: number; pageEnd: number };
    return {
      project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'reconstruction', reconstructionKind: 'pdf' }, figures: [], notice: 'Check it.',
      pdf: { totalPages: begun.totalPages, pageStart: begun.pageStart, pageEnd: begun.pageEnd, scannedLikely: true },
    };
  });
  const { ReconstructAction, latexEditor, close } = await loadReconstructAction();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const sent: string[] = [];
  const ready: (string | null)[] = [];
  const view = render(createElement(ReconstructAction, {
    scope: { uid: 'reader', paperKey: 'doi:10.1000/pdf' },
    source: { title: 'A paper', doc: null, textFailed: false, pdf, blocked: null, agentName: 'Claude Code', send: prompt => sent.push(prompt), onRetryText() {}, onReadPaper() {}, ...more },
    onPrepared: (_result, notAsked) => ready.push(notAsked),
  }));
  const open = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create LaTeX from PDF' }));
    return screen.findByRole('dialog', { name: 'Rebuild this paper from its PDF?' });
  };
  const start = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create LaTeX' })); await settled(); });
  const named = (command: string) => calls.filter(call => call.command === command);
  return { view, open, start, named, sent, ready };
}

test('a paper with only a PDF offers it, and nothing is prepared before the reader confirms', async t => {
  const { open, named } = await offerPdf(t, { pdfUrl: 'https://relay.example/pdf' });
  const dialog = await open();
  assert.match(dialog.textContent ?? '', /Claude Code/);
  assert.match(dialog.textContent ?? '', /There is no page limit/);
  assert.match(dialog.textContent ?? '', /session quota/);
  assert.match(dialog.textContent ?? '', /can differ from the original PDF/);
  assert.match(dialog.textContent ?? '', /None supplied/);
  // The number of pages is not known until the PDF is open, so there is no range to choose.
  assert.equal(screen.queryByRole('radiogroup'), null);
  assert.equal(named('editor_begin_pdf_reconstruction').length, 0);
});

test('when the text failed to load, it can be asked for again beside the offer from the PDF', async t => {
  let retries = 0;
  await offerPdf(t, { pdfUrl: 'https://relay.example/pdf' }, { doc: undefined, textFailed: true, onRetryText: () => { retries++; } });
  fireEvent.click(screen.getByRole('button', { name: 'Load the text again' }));
  assert.equal(retries, 1);
});

test('all the pages of a long PDF are chosen from the start, and the finished project is handed to the agent', async t => {
  const { open, start, named, sent, ready } = await offerPdf(t, { existingDoc: blankPdf(40).pdf, pageCount: 40 }, { license: 'CC BY 4.0' });
  const dialog = await open();
  assert.match(dialog.textContent ?? '', /This PDF has 40 pages/);
  assert.match(dialog.textContent ?? '', /CC BY 4\.0/);
  assert.equal(screen.getByRole('radio', { name: 'All pages (1–40)' }).getAttribute('aria-checked'), 'true');
  await start();
  await waitFor(() => assert.equal(sent.length, 1));
  assert.equal((named('editor_begin_pdf_reconstruction')[0].args.input as { license?: string }).license, 'CC BY 4.0');
  assert.equal(named('editor_add_pdf_reconstruction_page').length, 40);
  assert.match(sent[0], /all 40 pages/);
  assert.match(sent[0], /editor_read_pdf_page/);
  assert.deepEqual(ready, [null]);
});

test('a range of pages is checked before anything starts, and only its pages are prepared', async t => {
  const { open, start, named, sent } = await offerPdf(t, { existingDoc: blankPdf(12).pdf, pageCount: 12 });
  await open();
  fireEvent.click(screen.getByRole('radio', { name: 'A range of pages' }));
  const from = screen.getByLabelText<HTMLInputElement>('From');
  const to = screen.getByLabelText<HTMLInputElement>('To');
  assert.deepEqual([from.value, to.value], ['1', '12']);
  for (const [first, last] of [['5', '4'], ['0', '3'], ['2', '13'], ['', '3'], ['1.5', '3']]) {
    fireEvent.change(from, { target: { value: first } });
    fireEvent.change(to, { target: { value: last } });
    await start();
    assert.match(screen.getByRole('alert').textContent ?? '', /from 1 to 12/, `${first}–${last}`);
    assert.equal(from.getAttribute('aria-invalid'), 'true');
    assert.equal(document.activeElement === from, true);
  }
  assert.equal(named('editor_begin_pdf_reconstruction').length, 0);
  fireEvent.change(from, { target: { value: '3' } });
  fireEvent.change(to, { target: { value: '4' } });
  assert.equal(screen.queryByRole('alert'), null);
  await start();
  await waitFor(() => assert.equal(sent.length, 1));
  assert.deepEqual(named('editor_add_pdf_reconstruction_page').map(call => (call.args.page as { pageNumber: number }).pageNumber), [3, 4]);
  assert.match(sent[0], /pages 3–4 of 12/);
});

test('preparing says which page it is on, stays open on Escape, and Cancel stops it without an error', async t => {
  const { pdf, release } = blankPdf(24, 6);
  const { open, start, named, sent, ready } = await offerPdf(t, { existingDoc: pdf, pageCount: 24 });
  const dialog = await open();
  await start();
  const bar = await screen.findByRole('progressbar', { name: 'Preparing the PDF' });
  await waitFor(() => assert.equal(bar.getAttribute('aria-valuenow'), '6'));
  assert.equal(bar.getAttribute('aria-valuemax'), '24');
  assert.match(dialog.textContent ?? '', /Preparing page 6 of 24…/);
  // Said about ten times over the whole run: pages 4 to 6 are one message.
  assert.equal(within(dialog).getByRole('status').textContent, 'Preparing page 4 of 24…');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  assert.ok(screen.getByRole('progressbar'));

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  await release();
  assert.equal(named('editor_cancel_pdf_reconstruction').length, 1);
  assert.equal(named('editor_finish_pdf_reconstruction').length, 0);
  assert.equal(screen.queryByRole('alert'), null);
  assert.deepEqual([sent, ready], [[], []]);
  // The offer is there again, with nothing left of the cancelled run.
  await open();
  assert.equal(screen.queryByRole('progressbar'), null);
});

test('closing the editor while a PDF is prepared stops the work', async t => {
  const { pdf, release } = blankPdf(3, 2);
  const { view, open, start, named, sent, ready } = await offerPdf(t, { existingDoc: pdf, pageCount: 3 });
  await open();
  await start();
  view.unmount();
  await release();
  assert.equal(named('editor_cancel_pdf_reconstruction').length, 1);
  assert.deepEqual([sent, ready], [[], []]);
});
