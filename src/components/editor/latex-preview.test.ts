import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadLatexPreview } from '../../../tests/dom/component-modules.ts';

test('beside the source the preview offers the PDF, a project file and the build’s errors, and no notes of its own', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  render(createElement(LatexPreview, { view: 'pdf', onViewChange() {}, building: false, file: null, errorsAt() {}, build: null }));
  assert.deepEqual(screen.getAllByRole('tab').map(tab => tab.textContent), ['PDF', 'File', 'Errors']);
});

test('retrying a figure moves focus to the File tab before the button disappears', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  let retries = 0;
  render(createElement(LatexPreview, {
    view: 'file', onViewChange() {}, building: false, build: null, errorsAt() {},
    file: { path: 'image.png', state: 'failed', message: 'Cannot open the image.' },
    onRetryFile: () => { retries++; },
  }));
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry);
  assert.equal(retries, 1);
  assert.equal(document.activeElement, screen.getByRole('tab', { name: 'File' }));
});

test('a project image can be enlarged and dismissed without reloading the file', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const file = { path: 'figures/response.png', state: 'image' as const, url: 'blob:figure' };
  render(createElement(LatexPreview, {
    view: 'file', onViewChange() {}, building: false, build: null, errorsAt() {}, file, shownFile: file,
  }));
  const original = screen.getByRole('img', { name: 'Project file figures/response.png' });
  const enlarge = screen.getByRole('button', { name: 'Enlarge image' });
  enlarge.focus();
  fireEvent.click(enlarge);
  const dialog = await screen.findByRole('dialog', { name: file.path });
  assert.equal(dialog.querySelector('img')?.getAttribute('src'), file.url);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  // During the close transition the focus guard is active. Avoid
  // constructing a diff of two live React trees while focus returns.
  await waitFor(() => assert.ok(document.activeElement === enlarge, 'focus returns to Enlarge image'));
  assert.equal(original.isConnected, true);
});

type Outcome = { pdfUrl: string | null; success: boolean; log: string | null; errors: { message: string; path?: string; line?: number }[]; stale: boolean; sourceChanged?: boolean; buildId: string | null };
const outcome = (fields: Partial<Outcome>): Outcome => ({ pdfUrl: null, success: true, log: '', errors: [], stale: false, buildId: null, ...fields });

test('the Errors tab shows the whole TeX log at once, under a line saying what the build did', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const log = 'This is pdfTeX, Version 3.141592653\n(./main.tex)\nOutput written on main.pdf (3 pages, 41202 bytes).';
  render(createElement(LatexPreview, { view: 'log', onViewChange() {}, building: false, file: null, errorsAt() {}, build: outcome({ log }) }));
  assert.equal(screen.getByRole('region', { name: 'TeX log' }).textContent, log);
  assert.ok(screen.getByText('Built without errors.'));
  assert.ok(screen.getByRole('button', { name: 'Copy log' }));
  assert.equal(document.querySelector('details'), null);
});

test('Copy log reports the result in the notifications and leaves the TeX log available to copy by hand', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    await close();
  });
  const log = '! Missing $ inserted.';
  render(createElement(LatexPreview, { view: 'log', onViewChange() {}, building: false, file: null, errorsAt() {}, build: outcome({ log }) }));
  const copy = screen.getByRole('button', { name: 'Copy log' });
  let copied = '';
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    async writeText(text: string) { copied = text; },
  } });
  fireEvent.click(copy);
  await waitFor(() => assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Log copied')));
  assert.equal(copied, log);
  assert.equal(screen.queryByText('Log copied'), null);
  Reflect.deleteProperty(navigator, 'clipboard');
  fireEvent.click(copy);
  await waitFor(() => assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Could not copy the log' && notice.type === 'error')));
  assert.equal(screen.getByRole('region', { name: 'TeX log' }).textContent, log);
});

test('each build state says what happened, and a located error opens its place in the source', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const error = { message: 'Undefined control sequence.', path: 'sections/intro.tex', line: 12 };
  const opened: unknown[] = [];
  const view = (build: Outcome | null, building = false) => createElement(LatexPreview, {
    view: 'log', onViewChange() {}, building, file: null, errorsAt: (at?: unknown) => { opened.push(at); }, build,
  });
  const { rerender } = render(view(outcome({ success: false, log: '! Undefined control sequence.', errors: [error] })));
  assert.ok(screen.getByText('The build failed with 1 error.'));
  screen.getByRole('button', { name: 'sections/intro.tex:12', description: error.message }).click();
  assert.deepEqual(opened, [error]);

  rerender(view(outcome({ success: false, log: 'No pages of output.' })));
  assert.ok(screen.getByText('The build failed, and TeX named no error. The end of the log says why.'));
  rerender(view(outcome({ log: '! Missing $ inserted.', errors: [{ message: 'Missing $ inserted.', line: 4 }, { message: 'Emergency stop.' }] })));
  assert.ok(screen.getByText('The PDF was built, but TeX reported 2 errors.'));
  assert.ok(screen.getByText('No line given'));
  rerender(view(outcome({ log: 'Output written on main.pdf (1 page).' }), true));
  assert.ok(screen.getByText('Building. The log below is from the last build.'));
  rerender(view(outcome({ success: false })));
  assert.ok(screen.getByText('TeX wrote no log.'));
  assert.equal(screen.queryByRole('button', { name: 'Copy log' }), null);
  rerender(view(null, true));
  assert.ok(screen.getByRole('heading', { name: 'Building the PDF' }));
  rerender(view(null));
  assert.ok(screen.getByRole('heading', { name: 'No build yet' }));
});

test('a first build says so where the PDF will be, and no build says how to make one', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const view = (building: boolean) => createElement(LatexPreview, { view: 'pdf', onViewChange() {}, building, file: null, errorsAt() {}, build: null });
  const { rerender } = render(view(true));
  const building = screen.getAllByRole('status').find(status => status.textContent?.startsWith('Building the PDF…'));
  assert.equal(building?.textContent, 'Building the PDF…TeX is running on this Mac.');
  assert.equal(screen.queryByRole('heading', { name: 'No PDF built yet' }), null);
  rerender(view(false));
  assert.ok(screen.getByRole('heading', { name: 'No PDF built yet' }));
  assert.equal(screen.queryAllByRole('status').some(status => status.textContent?.startsWith('Building the PDF')), false);
});

test('a built PDF offers Open in Reader beside the tabs, outside the tab list, while the PDF tab is open', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const opened: string[] = [];
  const view = (shown: 'pdf' | 'log', fields: Partial<Outcome> = {}) => createElement(LatexPreview, {
    view: shown, onViewChange() {}, building: false, file: null, errorsAt() {},
    build: outcome({ pdfUrl: 'data:application/pdf;base64,bm90IGEgcGRm', buildId: 'build-1', ...fields }),
    onOpenInReader: (buildId: string) => { opened.push(buildId); },
  });
  const { rerender } = render(view('pdf'));
  assert.deepEqual(screen.getAllByRole('tab').map(tab => tab.textContent), ['PDF', 'File', 'Errors']);
  screen.getByRole('button', { name: 'Open in Reader' }).click();
  assert.deepEqual(opened, ['build-1']);

  // After a failed build the PDF shown is the earlier one, and the action says which it opens.
  rerender(view('pdf', { stale: true, success: false }));
  const describedBy = screen.getByRole('button', { name: 'Open in Reader' }).getAttribute('aria-describedby');
  assert.equal(describedBy && document.getElementById(describedBy)?.textContent, 'The last build failed. This is the PDF from the build before it.');

  rerender(view('log'));
  assert.equal(screen.queryByRole('button', { name: 'Open in Reader' }), null);
});

test('a built PDF has its zoom before Open in Reader, on the PDF tab only', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const view = (shown: 'pdf' | 'log', pdfUrl: string | null = 'data:application/pdf;base64,bm90IGEgcGRm') => createElement(LatexPreview, {
    view: shown, onViewChange() {}, building: false, file: null, errorsAt() {},
    build: outcome({ pdfUrl, buildId: 'build-1' }), onOpenInReader() {},
  });
  const { rerender } = render(view('pdf'));
  const zoom = screen.getByRole('group', { name: 'PDF zoom' });
  assert.ok(screen.getByRole('button', { name: 'Zoom out' }));
  assert.ok(screen.getByRole('button', { name: 'Zoom in' }));
  const open = screen.getByRole('button', { name: 'Open in Reader' });
  assert.ok(zoom.compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING, 'Open in Reader comes after the zoom');
  assert.equal(screen.getAllByRole('tab').every(tab => !zoom.contains(tab)), true, 'outside the tab list');

  rerender(view('log'));
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null, 'the log has no zoom');
  rerender(view('pdf', null));
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null, 'nor has a build that made no PDF');
});

test('a built PDF the preview cannot open says so with Try again, instead of loading for ever', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  render(createElement(LatexPreview, {
    view: 'pdf', onViewChange() {}, building: false, file: null, errorsAt() {},
    build: { pdfUrl: 'data:application/pdf;base64,bm90IGEgcGRm', success: true, log: '', errors: [], stale: false, buildId: null },
  }));
  assert.ok(await screen.findByRole('heading', { name: 'The PDF could not be opened' }, { timeout: 5000 }));
  assert.ok(screen.getByRole('button', { name: 'Try again' }));
});

test('the zoom and its keys go with a built PDF that could not be opened, and the focus goes to the PDF tab', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); window.localStorage.clear(); await close(); });
  render(createElement(LatexPreview, {
    view: 'pdf', onViewChange() {}, building: false, file: null, errorsAt() {},
    build: outcome({ pdfUrl: 'data:application/pdf;base64,bm90IGEgcGRm', buildId: 'build-1' }), onOpenInReader() {},
  }));
  const tab = screen.getByRole('tab', { name: 'PDF' });
  const figure = () => screen.getByRole('button', { name: /, fit to width$/ });
  // While the pages are on their way, the keys are the preview's, from its tabs too.
  fireEvent.keyDown(tab, { key: '=', metaKey: true });
  const zoomed = figure().textContent;
  assert.notEqual(zoomed, '100%');
  fireEvent.keyDown(tab, { key: '0', metaKey: true });
  assert.equal(figure().textContent, '100%');
  screen.getByRole('button', { name: 'Zoom in' }).focus();

  assert.ok(await screen.findByRole('heading', { name: 'The PDF could not be opened' }, { timeout: 5000 }));
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null, 'no zoom over a PDF that is not there');
  await waitFor(() => assert.ok(document.activeElement === tab, 'the focus goes to the PDF tab'));
  const press = fireEvent.keyDown(tab, { key: '=', metaKey: true });
  assert.equal(press, true, 'the key is left to the app');
});

test('a restored PDF reports unavailable logs and changed source without inventing a failed build', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  const props = { onViewChange() {}, building: false, file: null, errorsAt() {}, onOpenInReader() {},
    build: outcome({ pdfUrl: 'data:application/pdf;base64,JVBERi0=', log: null, sourceChanged: true, buildId: 'saved-build' }),
  };
  const { rerender } = render(createElement(LatexPreview, { ...props, view: 'log' }));
  assert.ok(screen.getByText('Saved PDF available.'));
  assert.ok(screen.getByText('The log for this saved PDF is not kept between visits. Build again to see a new log.'));
  assert.equal(screen.queryByText('Built without errors.'), null);
  assert.equal(screen.queryByText('TeX wrote no log.'), null);
  rerender(createElement(LatexPreview, { ...props, view: 'pdf' }));
  const describedBy = screen.getByRole('button', { name: 'Open in Reader' }).getAttribute('aria-describedby');
  assert.equal(describedBy && document.getElementById(describedBy)?.textContent, 'The source has changed since this PDF was built. Build again to include your latest edits.');
  assert.equal(screen.queryByText('The last build failed. This is the PDF from the build before it.'), null);
});

test('the Errors tab offers retry after a saved PDF read fails instead of claiming no build exists', async t => {
  const { LatexPreview, close } = await loadLatexPreview();
  t.after(async () => { cleanup(); await close(); });
  let attempts = 0;
  render(createElement(LatexPreview, {
    view: 'log', onViewChange() {}, building: false, file: null, errorsAt() {}, build: null,
    restore: { state: 'failed', message: 'The disk cannot be read.', retry: () => { attempts++; } },
  }));
  assert.ok(screen.getByRole('heading', { name: 'The saved PDF could not be opened' }));
  assert.match(screen.getByRole('alert').textContent ?? '', /The saved PDF could not be opened.*The disk cannot be read.*Try again/);
  assert.equal(screen.queryByRole('heading', { name: 'No build yet' }), null);
  screen.getByRole('button', { name: 'Try again' }).click();
  assert.equal(attempts, 1);
});

test('the sheet a first build showed stays until its PDF is drawn; a build beside a PDF shows none at once', async t => {
  const { loadLatexPreviewPages } = await import('../../../tests/dom/component-modules.ts');
  const { pdfLayout } = await import('../../../tests/dom/pdf-layout.ts');
  const { act, waitFor } = await import('@testing-library/react');
  const { LatexPreview, pdf, close } = await loadLatexPreviewPages();
  pdf.reset();
  const layout = pdfLayout(t);
  t.after(async () => { cleanup(); await close(); });
  const view = (building: boolean, pdfUrl: string | null) => createElement(LatexPreview, {
    view: 'pdf', onViewChange() {}, building, file: null, errorsAt() {}, build: pdfUrl ? outcome({ pdfUrl, buildId: pdfUrl }) : null,
  });
  // 'still': there at once. 'waits': there only once the first moments have passed. null: no cover.
  const cover = () => { const sheet = document.querySelector('.le-wait[data-cover]'); return sheet ? (sheet.hasAttribute('data-still') ? 'still' : 'waits') : null; };
  const { rerender } = render(view(true, null));
  assert.ok(document.querySelector('.le-wait[data-soon]'), 'the build shows its sheet');
  rerender(view(false, 'blob:first'));
  assert.equal(cover(), 'still', 'the sheet is handed to the PDF the build made');
  await waitFor(() => assert.ok(document.querySelector('.pdf-page')));
  layout.resize(600);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(cover(), null, 'drawn, the pages are on view'));

  const scroller = document.querySelector('.pdf-pages')!;
  scroller.scrollTop = 137;
  rerender(view(true, 'blob:first'));
  assert.equal(document.querySelectorAll('.le-wait').length, 0, 'a build beside a PDF keeps the PDF on view');
  rerender(view(false, 'blob:second'));
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(cover(), null, 'its PDF is drawn over the pages on view');
  assert.equal(document.querySelector('.pdf-pages'), scroller);
  assert.equal(scroller.scrollTop, 137, 'at the place the reader was');
  assert.ok(document.querySelector('.pdf-page-canvas.is-drawn'), 'the last build’s page stays until the new one is drawn');
});

test('Petri stays until a project PDF is drawn, then the ready canvas replaces the retained image', async t => {
  const { loadLatexPreviewPages } = await import('../../../tests/dom/component-modules.ts');
  const { pdfLayout } = await import('../../../tests/dom/pdf-layout.ts');
  const { act, waitFor } = await import('@testing-library/react');
  const { LatexPreview, pdf, close } = await loadLatexPreviewPages();
  pdf.reset();
  const layout = pdfLayout(t);
  t.after(async () => { cleanup(); await close(); });
  const file = { path: 'figure.pdf', state: 'pdf' as const, url: 'blob:figure' };
  const ready: string[] = [];
  const shownFile = { path: 'old.png', state: 'image' as const, url: 'blob:old-image' };
  const props = { shownFile, view: 'file' as const, onViewChange() {}, building: false, file, errorsAt() {}, build: null, onFileReady: (url: string) => { ready.push(url); } };
  const { rerender } = render(createElement(LatexPreview, props));
  const announcement = screen.getByText('Opening figure.pdf...');
  assert.ok(announcement.classList.contains('visually-hidden'));
  assert.ok(document.querySelector('.petri-loader'));
  await waitFor(() => assert.ok(document.querySelector('.pdf-page')));
  layout.resize(600);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  assert.deepEqual(ready, []);
  assert.ok(screen.getByRole('img', { name: 'Project file old.png' }));
  assert.equal(screen.getByRole('tabpanel').getAttribute('aria-busy'), 'true');
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.deepEqual(ready, ['blob:figure']));
  const canvas = document.querySelector('.pdf-page-canvas');
  assert.equal(canvas?.classList.contains('is-drawn'), true);
  rerender(createElement(LatexPreview, { ...props, shownFile: file }));
  assert.equal(document.querySelector('.pdf-page-canvas'), canvas, 'ready pages keep the canvas that was drawn');
  assert.equal(screen.queryByRole('img', { name: 'Project file old.png' }), null);
  assert.equal(screen.getByRole('tabpanel').getAttribute('aria-busy'), 'false');
  assert.equal(screen.getByText('figure.pdf loaded.'), announcement);
  assert.equal(document.querySelector('.petri-loader'), null);
});

test('after a build whose PDF could not be opened, the next build’s PDF is opened and drawn', async t => {
  const { loadLatexPreviewPages } = await import('../../../tests/dom/component-modules.ts');
  const { pdfLayout } = await import('../../../tests/dom/pdf-layout.ts');
  const { act, waitFor } = await import('@testing-library/react');
  const { LatexPreview, pdf, close } = await loadLatexPreviewPages();
  pdf.reset();
  const layout = pdfLayout(t);
  t.after(async () => { cleanup(); await close(); });
  const view = (pdfUrl: string) => createElement(LatexPreview, {
    view: 'pdf', onViewChange() {}, building: false, file: null, errorsAt() {}, build: outcome({ pdfUrl, buildId: pdfUrl }),
  });
  pdf.settings.failLoading = true;
  const { rerender } = render(view('blob:broken'));
  assert.ok(await screen.findByRole('heading', { name: 'The PDF could not be opened' }));
  pdf.settings.failLoading = false;
  rerender(view('blob:fixed'));
  await waitFor(() => assert.ok(document.querySelector('.pdf-page')));
  assert.equal(screen.queryByRole('heading', { name: 'The PDF could not be opened' }), null);
  layout.resize(600);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.ok(document.querySelector('.pdf-page-canvas.is-drawn')));
});
