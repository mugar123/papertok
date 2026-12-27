import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { readerAgentSession, renderMacReader, renderOriginalPaper, setupMacReader } from '../../../tests/dom/render-reader.ts';

test('Text and PDF share one moving chip and a keyboard switch lands at once', async t => {
  // jsdom has no layout pass. Deliver the first observation of this switcher
  // after mount, when the desktop reader first learns its dimensions.
  const original = globalThis.ResizeObserver;
  t.after(() => { globalThis.ResizeObserver = original; });
  let measure: (() => void) | undefined;
  globalThis.ResizeObserver = class extends original {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      this.observe = target => {
        if (target.matches('[aria-label="Paper view"]')) measure = () => callback([], this);
      };
    }
  };
  const pos = (element: HTMLElement) => element.closest('[aria-label="Paper view"]') ? element.textContent : '';
  t.mock.getter(HTMLElement.prototype, 'offsetWidth', function (this: HTMLElement) {
    return pos(this) === 'PDF' ? 64 : pos(this) === 'Text' ? 68 : 0;
  });
  t.mock.getter(HTMLElement.prototype, 'offsetLeft', function (this: HTMLElement) {
    return pos(this) === 'PDF' ? 76 : 4;
  });
  await renderMacReader(t, undefined, undefined, { pdf: 'ready' });
  const switcher = screen.getByRole('group', { name: 'Paper view' });
  const chip = switcher.querySelector<HTMLElement>('.rd-reading-chip');
  assert.ok(chip);
  assert.ok(measure);
  assert.equal(switcher.hasAttribute('data-placed'), false);
  act(measure);
  await waitFor(() => assert.ok(switcher.hasAttribute('data-placed')));
  assert.equal(chip.style.transform, 'translateX(4px) scaleX(0.68)');
  fireEvent.click(within(switcher).getByRole('button', { name: 'PDF' }), { detail: 1 });
  assert.equal(chip.style.transform, 'translateX(76px) scaleX(0.64)');
  assert.equal(chip.hasAttribute('data-instant'), false);
  fireEvent.click(within(switcher).getByRole('button', { name: 'Text' }), { detail: 0 });
  assert.equal(chip.style.transform, 'translateX(4px) scaleX(0.68)');
  assert.ok(chip.hasAttribute('data-instant'));
  assert.equal(switcher.querySelector('.rd-reading-chip'), chip);
});

test('About this paper stays in the web reader’s options and Back returns to the command', async t => {
  await renderOriginalPaper(t);
  await screen.findByRole('region', { name: 'Paper text' });
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('button', { name: /^About this paper/ }));
  const back = await screen.findByRole('button', { name: 'Back to paper options' });
  assert.ok(screen.getByText('1 min read'));
  assert.equal(screen.queryByRole('tab', { name: 'Cite' }), null);
  fireEvent.click(back);
  const command = await screen.findByRole('button', { name: /^About this paper/ });
  await waitFor(() => assert.ok(document.activeElement === command));
});

test('a reader opened from the editor library has the same About and Cite tabs without a feed card', async t => {
  const paper = {
    ...paperLegacyAdapter({
      id: '2611.00003', title: 'A project paper', authors: ['Ada Example'], year: 2026, categories: ['math.AC'],
      pdfUrl: 'https://arxiv.org/pdf/2611.00003', doi: '10.1234/qa1',
    }),
    openCopy: null,
  };
  paper.openAlexId = 'W99003';
  paper.sources.enrichedBy = ['openalex'];
  setupMacReader(t);
  const { institutions } = await renderOriginalPaper(t, undefined, undefined, { paper, initialView: 'editor', fromProject: true, deferWorkLookup: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Paper' }));
  await institutions.requested(1000);
  institutions.answer({ results: [{ id: 'https://openalex.org/W99003', authorships: [{ author: { display_name: 'Ada Example' }, institutions: [{ id: 'https://openalex.org/I99001', display_name: 'Source Institute' }] }] }] });
  await screen.findByRole('link', { name: 'Source Institute' });
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*A project paper/ });
  assert.equal(within(dialog).getByRole('link', { name: 'DOI' }).getAttribute('href'), 'https://doi.org/10.1234/qa1');
  const panel = within(dialog).getByRole('tabpanel', { name: 'About' });
  assert.ok(within(panel).getByRole('heading', { name: 'Status' }));
  assert.ok(within(panel).getByText('Open access'));
  assert.ok(within(panel).getByRole('button', { name: /Commutative Algebra/ }));
  assert.ok(within(panel).getByRole('button', { name: 'Source Institute' }));
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Cite' }));
  const cite = await within(dialog).findByRole('tabpanel', { name: 'Cite' });
  assert.match(cite.textContent ?? '', /10\.1234\/qa1/);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === more));
});

test('a project distinguishes a repository copy from an old link without evidence of access', async t => {
  setupMacReader(t);
  const paper = {
    ...paperLegacyAdapter({ id: 'openalex:W99004', title: 'Une expérience', authors: ['Ada Example'], doi: '10.1234/qa1',
      pdfUrl: 'https://example.org/article.pdf', publicationType: 'article', publicationStatus: 'published' }),
    language: 'fr', workingPaper: true, openCopy: null,
  };
  const { changePaper } = await renderOriginalPaper(t, undefined, undefined, { paper, fromProject: true });
  fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*Une expérience/ });
  assert.equal(within(dialog).getByText('Une expérience').closest('[lang]')?.getAttribute('lang'), 'fr');
  const panel = within(dialog).getByRole('tabpanel', { name: 'About' });
  assert.ok(within(panel).getByText('Working paper'));
  assert.ok(!within(panel).queryByText(/Open (access|version)/));

  const resolved = { ...paper, openCopy: { accessSource: 'unpaywall', hostType: 'repository', version: 'submittedVersion' } as const };
  changePaper(resolved);
  const access = await within(panel).findByText('Open access');
  assert.match(access.title, /free copy/i);
  assert.ok(within(panel).getByText('Working paper'));
  assert.ok(!within(panel).queryByText('Open version'));
});

test('About this paper opens the card dialog over Notes and the PDF without moving the reader', async t => {
  const paper = paperLegacyAdapter({
    id: '2611.00001', title: 'A paper', year: 2026, categories: ['math.AC'], pdfUrl: 'https://arxiv.org/pdf/2611.00001',
  });
  const { writes } = await renderMacReader(t, undefined, undefined, { paper, pdf: 'ready', agentSession: readerAgentSession() });
  const text = screen.getByRole('region', { name: 'Paper text' });
  text.scrollTop = 320;
  fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
  const notes = await screen.findByRole('complementary', { name: 'Notes' });
  const more = screen.getByRole('button', { name: 'More actions' });
  more.focus();
  fireEvent.click(more);
  const command = await screen.findByRole('menuitem', { name: 'About this paper' });
  fireEvent.keyDown(command, { key: 'i', code: 'KeyI', metaKey: true });
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*A paper/ });
  await waitFor(() => assert.ok(dialog.contains(document.activeElement)));
  assert.ok(dialog.hasAttribute('data-instant'));
  const header = within(dialog).getByRole('group', { name: 'Paper title and links' });
  assert.equal(within(header).queryByText('Commutative Algebra'), null);
  assert.ok(within(dialog).getByText('2026'));
  assert.ok(within(dialog).getByText('1 min read'));
  assert.ok(within(dialog).getByRole('tab', { name: 'About', selected: true }));
  fireEvent.click(within(dialog).getByRole('tab', { name: 'Cite' }));
  assert.ok(within(header).getByText('Commutative Algebra'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'RIS' }));
  const entry = within(dialog).getByRole('group', { name: 'RIS entry' }).textContent;
  assert.match(entry ?? '', /A paper/);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Copy RIS' }));
  await waitFor(() => assert.equal(writes.at(-1), entry));
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === more));
  assert.ok(screen.getByRole('complementary', { name: 'Notes' }) === notes);
  assert.equal(text.scrollTop, 320);

  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const zoom = await screen.findByRole('group', { name: 'PDF zoom' });
  const chat = screen.getByRole('button', { name: 'Agent chat' });
  fireEvent.click(chat);
  assert.equal(chat.getAttribute('aria-pressed'), 'true');
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }), { detail: 1 });
  const reopened = await screen.findByRole('dialog', { name: /About this paper.*A paper/ });
  assert.ok(!reopened.hasAttribute('data-instant'));
  assert.ok(within(reopened).getByRole('tab', { name: 'About', selected: true }));
  fireEvent.keyDown(reopened, { key: 'j', metaKey: true });
  fireEvent.click(within(reopened).getByRole('button', { name: 'Close About this paper' }), { detail: 1 });
  await waitFor(() => assert.ok(document.activeElement === more));
  assert.equal(chat.getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByRole('group', { name: 'PDF zoom' }) === zoom);
  assert.equal(text.scrollTop, 320);
});

test('About this paper stays open when returning from a topic and belongs only to that reader', async t => {
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  t.after(() => { window.history.replaceState(null, '', '/'); });
  let unpark: (() => void) | undefined;
  const { transition, reopen, closeReader } = await renderMacReader(t, undefined, undefined, {
    direction: 1,
    onPark: uncover => { unpark = uncover; return true; },
  });
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper/ });
  const about = within(dialog).getByRole('tabpanel', { name: 'About' });
  about.scrollTop = 160;

  // The route owner closes the reader when the topic covers it.
  window.history.pushState({ key: 'topic', idx: 1, usr: { fromReader: true } }, '', '/explorer/topic/T100');
  closeReader();
  await waitFor(() => assert.ok(unpark, 'parked under the topic'));
  assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null);
  assert.equal(screen.queryByRole('dialog', { name: /About this paper/ }), null);

  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  act(() => unpark?.());
  transition({ direction: -1, lateral: false, historyDirection: -1 });
  const returned = await screen.findByRole('dialog', { name: /About this paper/ });
  await waitFor(() => assert.ok(returned.contains(document.activeElement)));
  assert.ok(within(returned).getByRole('tabpanel', { name: 'About' }) === about);
  assert.equal(about.scrollTop, 160);

  // Opening the paper anew starts without the dialog.
  reopen();
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  assert.equal(screen.queryByRole('dialog', { name: /About this paper/ }), null);
});
