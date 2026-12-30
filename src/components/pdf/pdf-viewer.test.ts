import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { toast, Toaster } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadPaperViewer } from '../../../tests/dom/component-modules.ts';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { paperLegacyAdapter } from '../../models/paper.ts';
import type { AgentSessionValue, AgentTurnPaper } from '../../context/agent-session-context.ts';
import { readerPlace } from './reader-place.ts';
import { buildHighlightId } from '../../services/user-highlight-service.ts';
import type { UserHighlight } from '../../services/user-highlight-service.ts';
import type { EditorReaderPdfBuild } from '../../models/latex-editor.ts';
import { readerAgentSession, renderMacReader, renderOriginalPaper, setupMacReader, setupNativeReader } from '../../../tests/dom/render-reader.ts';

test('reopening a paper shows its cached text in the first commit without restoring history', async t => {
  const { reopen } = await renderOriginalPaper(t);
  await screen.findByRole('region', { name: 'Paper text' });
  reopen();
  assert.ok(screen.getByRole('region', { name: 'Paper text' }));
  assert.ok(screen.getByText('A passage for listening and reading.'));
});

test('Back to a byline link at the top can restore focus before the rest of the paper mounts', async t => {
  setupMacReader(t);
  window.history.replaceState({ idx: 4 }, '', '/feed');
  t.after(() => {
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
  });
  const paragraphs = Array.from({ length: 60 }, (_, i) => `<p class="ltx_p">Body paragraph ${i}.</p>`).join('');
  const fullText = `<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section class="ltx_section">${paragraphs}</section></article></body></html>`;
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper', abstract: '', authors: ['Ada Example'] });
  paper.institutions = [{ id: 'https://openalex.org/I99001', displayName: 'Source Institute' }];
  const { reopen } = await renderOriginalPaper(t, undefined, undefined, { paper, fullText });
  const institution = () => screen.findByRole('link', { name: 'Source Institute' });
  const initial = await institution();
  await screen.findByText('Body paragraph 59.');
  fireEvent.click(initial);
  const firstReturn = reopen();
  const restored = await institution();
  assert.ok(document.activeElement === restored);
  assert.ok(screen.getByText('Body paragraph 0.'));
  assert.ok(!screen.queryByText('Body paragraph 59.'));
  await screen.findByText('Body paragraph 59.');

  screen.getByRole('region', { name: 'Paper text' }).scrollTop = 90;
  fireEvent.click(restored);
  firstReturn.unmount();
  reopen();
  assert.ok(!restored.isConnected);
  await institution();
  assert.ok(screen.getByText('Body paragraph 59.'), 'a scrolled paper has its full layout on return');
  assert.equal(screen.getByRole('region', { name: 'Paper text' }).scrollTop, 90);
});

test('a Mac reader logo starts alongside the document and can settle during opening', async t => {
  setupMacReader(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper', abstract: 'An abstract.', authors: ['Ada Example'] });
  paper.institutions = [{ id: 'https://openalex.org/I99001', displayName: 'Source Institute' }];
  const { institutionLogo, loadText, transition } = await renderOriginalPaper(t, undefined, undefined, {
    paper, deferText: true, deferInstitutionLogo: true,
  });
  await institutionLogo.requested(1000);
  assert.ok(screen.queryByRole('region', { name: 'Paper text' }) === null);
  await act(async () => { loadText(); });
  await act(async () => { t.mock.timers.tick(200); });
  assert.ok(screen.queryByRole('region', { name: 'Paper text' }) === null, 'the logo can still join the first paint');
  await act(async () => { institutionLogo.answer({ id: 'https://openalex.org/I99001' }); });
  t.mock.timers.reset();
  await screen.findByRole('region', { name: 'Paper text' });
  assert.ok(screen.getByText('A passage for listening and reading.'));
  assert.ok(screen.getByRole('link', { name: 'Source Institute' }));
  transition({ direction: 0, lateral: false, historyDirection: 0 });
  assert.ok(screen.getByRole('region', { name: 'Paper text' }));
});

test('on the web, author portrait preparation never holds back readable paper text', async t => {
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper',
    authors: [{ id: 'A99002', name: 'Ada Researcher', affiliation: 'Source Institute' }], pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
  const { authorPortrait } = await renderOriginalPaper(t, undefined, undefined, { paper, deferPortrait: true });
  await authorPortrait.requested(1000);
  assert.ok(await screen.findByRole('region', { name: 'Paper text' }));
  assert.ok(screen.getByText('A passage for listening and reading.'));
  assert.equal(document.querySelector('.ft-author-photo img'), null, 'the pending portrait leaves initials while text is usable');
  await act(async () => { authorPortrait.answer({ status: 'not-found', portrait: null }); });
  assert.ok(screen.getByRole('region', { name: 'Paper text' }));
});

test('the Mac reader gives a portrait a head start and releases the text before a slow reply', async t => {
  setupMacReader(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper',
    authors: [{ id: 'A99002', name: 'Ada Researcher', affiliation: 'Source Institute' }], pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
  const { authorPortrait } = await renderOriginalPaper(t, undefined, undefined, { paper, deferPortrait: true });
  await authorPortrait.requested(1000);
  await act(async () => { t.mock.timers.tick(200); });
  assert.ok(screen.queryByRole('region', { name: 'Paper text' }) === null, 'a quick portrait can still arrive with the text');
  await act(async () => { t.mock.timers.tick(200); });
  t.mock.timers.reset();
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.ok(document.querySelector('.ft-author-photo img') === null);
  await act(async () => { authorPortrait.answer({ status: 'not-found', portrait: null }); });
  assert.ok(screen.getByRole('region', { name: 'Paper text' }) === text);
  assert.ok(screen.getByText('A passage for listening and reading.'));
  assert.equal(document.querySelector('.ft-author-photo img'), null, 'an author without a portrait keeps initials');
});

test('the Mac reader links a plain affiliation in place without waiting for the lookup or its logo', async t => {
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  setupMacReader(t);
  const paper = paperLegacyAdapter({ id: '2611.00003', title: 'A paper', abstract: 'An abstract.',
    authors: [{ id: 'A99002', name: 'Ada Researcher', affiliation: 'Source Institute' }] });
  paper.openAlexId = 'W99003';
  const { institutions, institutionRequests, institutionLogo } = await renderOriginalPaper(t, undefined, undefined, {
    paper, deferWorkLookup: true, deferInstitutionLogo: true,
  });
  await institutions.requested(1000);
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.ok(screen.getByText('Source Institute'));
  assert.equal(screen.queryByRole('link', { name: 'Source Institute' }), null);
  text.scrollTop = 90;
  await act(async () => { institutions.answer({ results: [{ id: 'https://openalex.org/W99003', authorships: [{
    author: { id: 'https://openalex.org/A99002', display_name: 'Ada Researcher' },
    institutions: [{ id: 'https://openalex.org/I99001', display_name: 'Source Institute' }],
  }] }] }); });
  await institutionLogo.requested(1000);
  const link = screen.getByRole('link', { name: 'Source Institute' });
  assert.equal(link.getAttribute('href'), '/explorer/institution/I99001?name=Source%20Institute');
  assert.equal(screen.getByRole('region', { name: 'Paper text' }), text);
  assert.equal(text.scrollTop, 90);
  assert.equal(institutionRequests(), 1);
  await act(async () => { institutionLogo.answer({ id: 'https://openalex.org/I99001' }); });
  assert.equal(screen.getByRole('link', { name: 'Source Institute' }), link);
});

test('a previously enriched reader reveals its recovered institutions with the text and shares them with its summary', async t => {
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper', abstract: 'An abstract.', authors: ['Ada Example'] });
  paper.openAlexId = 'W99001';
  paper.sources.enrichedBy = ['openalex'];
  const { institutions, institutionRequests, reopen } = await renderOriginalPaper(t, undefined, undefined, { paper, deferWorkLookup: true });
  await institutions.requested(1000);
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null, 'the first header waits for the bounded metadata lookup');
  institutions.answer({ results: [{ id: 'https://openalex.org/W99001', title: 'A provider title', authorships: [{ author: { display_name: 'Ada Example' }, institutions: [{ id: 'https://openalex.org/I99001', display_name: 'Source Institute' }] }] }] });
  await screen.findByRole('region', { name: 'Paper text' });
  assert.ok(screen.getByText('Source Institute'));
  assert.ok(screen.getByRole('heading', { name: 'A paper' }));
  assert.equal(screen.queryByText('A provider title'), null);
  fireEvent.click(screen.getByRole('button', { name: 'AI summary' }));
  await waitFor(() => assert.ok(document.querySelector('.rd-doc-byline')?.textContent?.includes('Source Institute')));
  assert.equal(institutionRequests(), 1, 'the embedded reader reuses its parent’s evidence');
  reopen();
  assert.ok(screen.getByRole('region', { name: 'Paper text' }), 'cached text and institutions return in the first commit');
  assert.ok(screen.getByText('Source Institute'));
  assert.equal(institutionRequests(), 1);
});

test('a slow institution lookup releases readable text and adds the verified link without remounting it', async t => {
  const paper = paperLegacyAdapter({ id: '2611.00002', title: 'A slow lookup', abstract: 'An abstract.', authors: ['Ada Example'] });
  paper.openAlexId = 'W99002';
  paper.sources.enrichedBy = ['openalex'];
  const { institutions, institutionRequests, transition } = await renderOriginalPaper(t, undefined, undefined, { paper, deferWorkLookup: true });
  await institutions.requested(1000);
  const text = await screen.findByRole('region', { name: 'Paper text' }, { timeout: 2500 });
  const header = text.querySelector('.ft-head')!;
  const passage = screen.getByText('A passage for listening and reading.');
  assert.equal(screen.queryByText('Late Institute'), null);
  await act(async () => { institutions.answer({ results: [{ id: 'https://openalex.org/W99002', authorships: [{ author: { display_name: 'Ada Example' }, institutions: [{ id: 'https://openalex.org/I99001', display_name: 'Late Institute' }] }] }] }); });
  transition({ direction: 0, lateral: false, historyDirection: 0 });
  assert.equal(screen.getByRole('region', { name: 'Paper text' }), text);
  assert.equal(text.querySelector('.ft-head'), header);
  assert.equal(screen.getByText('A passage for listening and reading.'), passage);
  assert.equal(screen.getByRole('link', { name: /Late Institute/ }).getAttribute('href'), '/explorer/institution/I99001?name=Late%20Institute');
  assert.equal(institutionRequests(), 1);
});

function readerAnimations(t: TestContext) {
  // The test advances the animation by hand. A slow assertion must not trigger the fallback for a suspended window.
  t.mock.method(window, 'setTimeout', () => 0);
  const animations: Array<{ element: HTMLElement; frames: Keyframe[]; animation: Animation; finish: () => void }> = [];
  const priorAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
  const priorAnimations = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getAnimations');
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: function (this: HTMLElement, frames: Keyframe[]) {
    let resolveFinished: ((animation: Animation) => void) | undefined;
    let rejectFinished: ((error: DOMException) => void) | undefined;
    let finished: Promise<Animation> | undefined;
    let playState: AnimationPlayState = 'running';
    const animation = {
      get playState() { return playState; },
      get finished() {
        return finished ??= new Promise<Animation>((resolve, reject) => {
          resolveFinished = resolve; rejectFinished = reject;
        });
      },
      pause() { playState = 'paused'; },
      play() { playState = 'running'; },
      cancel() { playState = 'idle'; rejectFinished?.(new DOMException('Animation cancelled', 'AbortError')); },
    } as Animation;
    const finish = () => { playState = 'finished'; resolveFinished?.(animation); };
    animations.push({ element: this, frames, animation, finish });
    return animation;
  } });
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value: function (this: HTMLElement) {
    return animations.filter(item => item.element === this && item.animation.playState !== 'idle').map(item => item.animation);
  } });
  t.after(() => {
    if (priorAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', priorAnimate);
    else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    if (priorAnimations) Object.defineProperty(HTMLElement.prototype, 'getAnimations', priorAnimations);
    else Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations');
  });
  return animations;
}

test('the reader over an agent card closes to that card with a single X', async t => {
  const prior = window.history.state;
  t.after(() => window.history.replaceState(prior, ''));
  window.history.replaceState({ usr: { fromReader: true, fromAgent: true } }, '');
  let closed = 0;
  await renderMacReader(t, () => { closed++; }, undefined, { onReturnToFeed: () => assert.fail('left for the feed') });
  assert.ok(!screen.queryByRole('button', { name: 'Back' }));
  assert.ok(!screen.queryByRole('button', { name: 'Close to feed' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.equal(closed, 1));
});

test('a citation keeps its separate Back and Close to feed actions', async t => {
  let left = false;
  await renderMacReader(t, undefined, undefined, { onReturnToFeed: () => { left = true; } });
  assert.ok(screen.getByRole('button', { name: 'Back' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close to feed' }));
  assert.ok(left);
});

test('the window reader shares page motion, keeps its toolbar still and leaves from the visible frame', async t => {
  const readerToolbar = document.createElement('header');
  document.body.append(readerToolbar);
  t.after(() => readerToolbar.remove());
  const animations = readerAnimations(t);
  let closed = 0;
  await renderMacReader(t, () => { closed++; }, undefined, { readerToolbar });
  const dialog = screen.getByRole('dialog', { name: 'Paper viewer' });
  assert.equal(dialog.dataset.pageLayer, 'enter');
  assert.equal(animations.some(({ element }) => element === dialog || readerToolbar.contains(element)), false);
  const close = within(readerToolbar).getByRole('button', { name: 'Close paper' });
  const entrance = {
    animationName: 'pageEnterTravel', playState: 'running', finished: Promise.resolve(),
    commitStyles() { dialog.style.transform = 'translateX(19px)'; },
  };
  Object.defineProperty(dialog, 'getAnimations', { configurable: true, value: () => dialog.dataset.pageLayer === 'enter' ? [entrance] : [] });
  fireEvent.click(close);
  assert.equal(dialog.style.transform, 'translateX(19px)');
  assert.equal(dialog.dataset.pageLayer, 'leave');
  await waitFor(() => assert.equal(closed, 1));
});

test('a Mac reader animates its first opening and keeps its exit mounted when that opening is interrupted', async t => {
  const animations = readerAnimations(t);
  let closed = 0;
  await renderMacReader(t, () => { closed += 1; });
  const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
  const opening = animations.find(item => item.element === dialog);
  assert.ok(opening, 'the first mounted reader owns an actual browser animation');
  assert.deepEqual(opening.frames.map(frame => frame.opacity), [0, 1]);
  assert.equal(animations.some(item => item.element.classList.contains('pdf-topbar')), false, 'reduced motion keeps the toolbar still');
  await waitFor(() => assert.equal(opening.animation.playState, 'running'));
  dialog.style.opacity = '0.42'; // The browser's current frame when the reader closes mid-entry.
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  const closing = animations.filter(item => item.element === dialog).at(-1);
  assert.ok(closing && closing !== opening);
  assert.deepEqual(closing.frames.map(frame => frame.opacity), [0.42, 0], 'closing continues from the visible frame');
  assert.equal(opening.animation.playState, 'idle', 'the interrupted opening is cancelled');
  assert.equal(closed, 0, 'the owner keeps the reader until the exit finishes');
  await waitFor(() => assert.equal(closing.animation.playState, 'running'));
  act(() => closing.finish());
  await waitFor(() => assert.equal(closed, 1));
});

test('text arriving after the reader opened is uncovered by its loading sheet and never faded itself', async t => {
  const animations = readerAnimations(t);
  const matchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...matchMedia(query), matches: false }));
  setupMacReader(t);
  const { loadText } = await renderOriginalPaper(t, undefined, undefined, { deferText: true });
  const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null);
  const opening = animations.find(item => item.element === dialog);
  assert.ok(opening);
  await waitFor(() => assert.equal(opening.animation.playState, 'running'));
  const toolbar = animations.find(item => item.element.classList.contains('pdf-topbar'));
  assert.ok(toolbar, 'ordinary motion moves the toolbar without transforming the document');
  await act(async () => { opening.finish(); await opening.animation.finished; });
  assert.equal(toolbar.animation.playState, 'running', 'the page is covered before the toolbar has arrived');
  await act(async () => { toolbar.finish(); await toolbar.animation.finished; });
  assert.equal(opening.animation.playState, 'idle', 'the completed surface releases its animation layer');
  const sheet = screen.getByText('Loading paper...').closest<HTMLElement>('.pdf-loading');
  assert.ok(sheet);
  act(() => { loadText(); });
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.ok(sheet.isConnected, 'the sheet is still over the text when it mounts');
  const leave = await waitFor(() => {
    const found = animations.find(item => item.element === sheet);
    assert.ok(found, 'the sheet leaves once a frame has painted the text');
    return found;
  });
  assert.deepEqual(leave.frames.map(frame => frame.opacity), [1, 0]);
  assert.equal(animations.some(item => item.element === text || text.contains(item.element)), false, 'the text is never composited at partial opacity');
  await act(async () => { leave.finish(); await leave.animation.finished; });
  await waitFor(() => assert.equal(sheet.isConnected, false));
  assert.equal(animations.filter(item => item.element === dialog).length, 1, 'loading text does not replay the whole popup');
});

test('a viewer open, or closed on its own, is not let go by the next paper (app.tsx, openPdf)', async t => {
  let closed = 0;
  const releaseRef: { current: (() => void) | null } = { current: null };
  await renderOriginalPaper(t, () => { closed++; }, releaseRef);
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  await waitFor(() => assert.equal(releaseRef.current, null, 'open, nothing can take it over'));
  // Its own close steps back off its history entry: let go meanwhile, that step could land on the
  // entry of the paper opened next and close it.
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.ok(closed > 0));
  assert.equal(releaseRef.current, null);
});

test('a viewer held under a page opened from it is let go by the next paper (app.tsx, openPdf)', async t => {
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  t.after(() => { window.history.replaceState(null, '', '/'); });
  let closed = 0;
  const releaseRef: { current: (() => void) | null } = { current: null };
  await renderMacReader(t, () => { closed++; }, releaseRef, { direction: 1 });
  await waitFor(() => assert.equal(releaseRef.current, null, 'open, nothing can take it over'));
  // A cited paper's page, opened from the reader, covers it: the viewer holds under it.
  window.history.pushState({ key: 'cited', idx: 1, usr: { fromReader: true } }, '', '/paper/cited');
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.equal(typeof releaseRef.current, 'function', 'held, it can be let go'));
  const before = closed;
  act(() => releaseRef.current?.());
  assert.ok(closed > before, 'letting it go closes it');
});

test('the window reader keeps its controls painted but inert while a profile covers and uncovers them', async t => {
  const readerToolbar = document.createElement('header');
  document.body.append(readerToolbar);
  window.history.replaceState({ key: 'feed', idx: 0 }, '', '/feed');
  t.after(() => { readerToolbar.remove(); window.history.replaceState(null, '', '/'); });
  let unpark: (() => void) | undefined;
  const { transition } = await renderMacReader(t, undefined, undefined, {
    readerToolbar, direction: 1, onPark: uncover => { unpark = uncover; return true; },
  });
  const close = within(readerToolbar).getByRole('button', { name: 'Close paper' });
  const bar = close.closest<HTMLElement>('.pdf-topbar');
  assert.ok(bar);
  const dialog = screen.getByRole('dialog', { name: 'Paper viewer' });
  let finishCover!: () => void;
  const finished = new Promise<void>(resolve => { finishCover = resolve; });
  Object.defineProperty(dialog, 'getAnimations', { configurable: true, value: () => [{ finished }] });
  window.history.pushState({ key: 'author', idx: 1, usr: { fromReader: true } }, '', '/explorer/author/A1');
  fireEvent.click(close);
  assert.equal(bar.hidden, false);
  assert.ok(bar.hasAttribute('inert'));
  finishCover();
  await waitFor(() => assert.ok(unpark && bar.hidden));

  const profile = document.createElement('div');
  profile.className = 'page-transition';
  Object.assign(profile.dataset, { overReader: '', leaveDirection: '-1', pageMotion: 'leave' });
  document.body.append(profile);
  t.after(() => profile.remove());
  window.history.replaceState({ key: 'feed', idx: 0 }, '', '/feed');
  act(() => unpark?.());
  transition({ direction: -1, lateral: false, historyDirection: -1 });
  assert.equal(bar.hidden, false);
  assert.ok(bar.hasAttribute('inert'));
  fireEvent.animationEnd(profile);
  await waitFor(() => assert.ok(!bar.hasAttribute('inert')));
  assert.equal(within(readerToolbar).getByRole('button', { name: 'Close paper' }), close);
});

test('a viewer parked under a page and uncovered by Back wakes once that page has slid off it', async t => {
  for (const pathname of ['/paper/cited', '/lists/agent_4f2a']) await t.test(pathname, async t => {
    window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
    t.after(() => { window.history.replaceState(null, '', '/'); });
    let unpark: (() => void) | undefined;
    const { transition } = await renderMacReader(t, undefined, undefined, { direction: 1, onPark: (uncover) => { unpark = uncover; return true; } });
    const originalText = await screen.findByRole('region', { name: 'Paper text' });
    const close = screen.getByRole('button', { name: 'Close paper' });
    originalText.closest('.ft-scroll')!.scrollTop = 480;
    // A page opened from the reader covers it: the viewer holds under it, then parks.
    window.history.pushState({ key: 'cited', idx: 1, usr: { fromReader: true } }, '', pathname);
    fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
    await waitFor(() => assert.ok(unpark, 'parked'));
    await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null));
    assert.equal(close.tabIndex, -1, 'Tab skips the toolbar behind the page');
    assert.equal(originalText.tabIndex, -1, 'Tab skips the text behind the page');
    const link = document.createElement('a');
    link.href = '#late-reference';
    originalText.append(link);
    await waitFor(() => assert.equal(link.tabIndex, -1, 'a link arriving while parked stays out of reach'));
    // Back, in the app's order: the window steps back to the reader's entry, which uncovers the viewer
    // (desktop-navigation.ts), then the router follows, and the page over it slides off
    // (page-transition.css).
    const left = document.createElement('div');
    left.className = 'page-transition';
    Object.assign(left.dataset, { overReader: '', leaveDirection: '-1', pageMotion: 'leave' });
    document.body.append(left);
    t.after(() => left.remove());
    window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
    act(() => unpark?.());
    transition({ direction: -1, lateral: false, historyDirection: -1 });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null, 'not awake while the page slides');
    link.focus();
    assert.ok(!originalText.contains(document.activeElement), 'a stale focus request cannot enter the reader during Back');
    act(() => { left.dispatchEvent(new window.Event('animationend', { bubbles: true })); });
    await screen.findByRole('dialog', { name: 'Paper viewer' }, { timeout: 1000 });
    assert.equal(screen.getByRole('region', { name: 'Paper text' }), originalText, 'Back uncovers the original text without mounting it again');
    assert.equal(originalText.closest('.ft-scroll')?.scrollTop, 480);
    assert.equal(originalText.tabIndex, 0);
    assert.equal(close.tabIndex, 0);
    assert.equal(link.getAttribute('tabindex'), null);
    link.focus();
    assert.equal(document.activeElement, link);
  });
});

/** The fixture paper with 130 inline formulas, enough for the reader to lay it out as a math-heavy document. */
const mathHeavyText = '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p><p class="ltx_p">'
  + '<math><mi>x</mi></math> '.repeat(130) + '</p></section></article></body></html>';

/** Parks a math-heavy Mac reader under a page opened from it, then uncovers it by Back; `check` runs parked and while the page slides off. */
async function parkMathHeavyReader(t: TestContext, check: (moment: string) => void, before?: () => Promise<void>) {
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  t.after(() => { window.history.replaceState(null, '', '/'); });
  let unpark: (() => void) | undefined;
  const { transition } = await renderMacReader(t, undefined, undefined, { direction: 1, fullText: mathHeavyText, onPark: (uncover) => { unpark = uncover; return true; } });
  await before?.();
  window.history.pushState({ key: 'author', idx: 1, usr: { fromReader: true } }, '', '/explorer/author/A99002');
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.ok(unpark, 'parked'));
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null));
  check('parked');
  const left = document.createElement('div');
  left.className = 'page-transition';
  Object.assign(left.dataset, { overReader: '', leaveDirection: '-1', pageMotion: 'leave' });
  document.body.append(left);
  t.after(() => left.remove());
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  act(() => unpark?.());
  transition({ direction: -1, lateral: false, historyDirection: -1 });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null, 'still uncovering');
  check('uncovering');
}

test('a math-heavy paper keeps its text under the page opened from it and through Back', async t => {
  await parkMathHeavyReader(t, moment => {
    const layouts = [...document.querySelectorAll('.ft-version-layout')];
    assert.ok(layouts.length > 0, `laid out as a math-heavy document (${moment})`);
    for (const layout of layouts) assert.equal(layout.hasAttribute('data-reader-covered'), false, `the text stays laid out (${moment})`);
    assert.equal(document.querySelector<HTMLElement>('.ft-version-reserve')?.hidden, true, `no reserve stands in for it (${moment})`);
  });
});

function assertVisibleViewerFocus() {
  const focused = document.activeElement;
  assert.ok(focused instanceof HTMLElement && focused !== document.body, 'focus is not dropped');
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }).contains(focused), 'focus stays in the viewer');
  assert.equal(focused.closest('[hidden], [inert], [aria-hidden="true"]'), null, 'on a control that can be seen');
}

test('focus in a math-heavy text is handed to a control in sight when the PDF covers it', async t => {
  const { first } = await renderMacReader(t, undefined, undefined, { fullText: mathHeavyText, pdf: 'ready' });
  assert.ok(document.querySelector('.ft-version-layout'), 'laid out as a math-heavy document');
  const originalIndex = first.tabIndex;
  first.focus();
  assert.equal(document.activeElement, first);
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  assert.ok(first.closest('.ft-scroll[inert]'));
  assert.equal(first.tabIndex, originalIndex, 'a covered article keeps its links and passages intact inside the inert scroller');
  assertVisibleViewerFocus();
});

test('the reader exports the open paper, including from PDF, and leaves selections and dialogs alone', async t => {
  t.after(() => { window.localStorage.clear(); });
  const paper = paperLegacyAdapter({ id: '2611.00001', doi: '10.1234/reader', title: 'A paper', pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
  const { first, writes } = await renderMacReader(t, undefined, undefined, { paper, pdf: 'ready' });
  const downloads: string[] = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) { downloads.push(this.download); });
  const bib = { key: '∫', code: 'KeyB', metaKey: true, altKey: true };
  const copyDoi = { key: 'ç', code: 'KeyC', metaKey: true, altKey: true };
  const selection = window.getSelection()!;
  selection.selectAllChildren(first);
  assert.ok(fireEvent.keyDown(first, bib));
  assert.ok(fireEvent.keyDown(first, copyDoi));
  selection.removeAllRanges();
  fireEvent.keyDown(first, bib);
  fireEvent.keyDown(first, { key: 'P', metaKey: true, shiftKey: true });
  const pages = await screen.findByRole('document', { name: 'PDF: A paper' });
  fireEvent.keyDown(pages, { key: '®', code: 'KeyR', metaKey: true, altKey: true });
  fireEvent.keyDown(pages, copyDoi);
  fireEvent.keyDown(pages, { key: 'i', metaKey: true });
  const info = await screen.findByRole('dialog', { name: /About this paper/ });
  fireEvent.keyDown(info, bib);
  assert.deepEqual(downloads, ['papertok-paper.bib', 'papertok-paper.ris']);
  assert.deepEqual(writes, ['10.1234/reader']);
});

test('the active reader accepts its view and information shortcuts without opening a menu', async t => {
  t.after(() => { window.localStorage.clear(); });
  const { first, writes } = await renderMacReader(t, undefined, undefined, { pdf: 'ready', fromProject: true });
  fireEvent.keyDown(first, { key: 'C', metaKey: true, shiftKey: true });
  assert.match(new URL(writes[0]).pathname, /^\/paper\//);
  fireEvent.keyDown(first, { key: 'P', metaKey: true, shiftKey: true });
  const pages = await screen.findByRole('document', { name: 'PDF: A paper' });
  fireEvent.keyDown(pages, { key: 'T', metaKey: true, shiftKey: true });
  const text = await screen.findByRole('region', { name: 'Paper text' });
  fireEvent.keyDown(text, { key: 'i', metaKey: true });
  const info = await screen.findByRole('dialog', { name: /About this paper/ });
  fireEvent.keyDown(info, { key: 'P', metaKey: true, shiftKey: true });
  assert.equal(text.closest('[data-under-pdf]'), null);
  fireEvent.keyDown(info, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: /About this paper/ })));
  assert.ok(screen.getByRole('region', { name: 'Paper text' }) === text);
  assert.equal(screen.queryByRole('document', { name: 'PDF: A paper' }), null);
});

test('the PDF view has a zoom control and takes ⌘+ and ⌘0; the text view has no control and ignores them', async t => {
  t.after(() => { window.localStorage.clear(); });
  const { first } = await renderMacReader(t, undefined, undefined, { pdf: 'ready' });
  const text = screen.getByRole('region', { name: 'Paper text' });
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null, 'the text has no zoom');
  fireEvent.keyDown(first, { key: '=', metaKey: true });
  fireEvent.keyDown(text, { key: '=', metaKey: true });

  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper' });
  const figure = () => within(screen.getByRole('group', { name: 'PDF zoom' })).getByRole('button', { name: /, fit to width$/ });
  assert.equal(figure().textContent, '100%', 'the text’s ⌘+ zoomed nothing');
  fireEvent.keyDown(pages, { key: '=', metaKey: true });
  const zoomed = figure().textContent;
  assert.notEqual(zoomed, '100%');
  fireEvent.keyDown(pages, { key: '0', metaKey: true });
  assert.equal(figure().textContent, '100%');
  // The keys are the PDF view's from anywhere in the bar, the Text / PDF switch among it.
  const pdfSwitch = screen.getByRole('button', { name: 'PDF' });
  pdfSwitch.focus();
  fireEvent.keyDown(pdfSwitch, { key: '=', metaKey: true });
  assert.equal(figure().textContent, zoomed, 'the switch takes ⌘= for the PDF on view');

  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null);
  // Under the text the PDF is out of reach, and keeps the zoom it had.
  fireEvent.keyDown(text, { key: '=', metaKey: true });
  fireEvent.keyDown(pages, { key: '=', metaKey: true });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Text' }), { key: '=', metaKey: true });
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  assert.equal(figure().textContent, zoomed);
});

test('the zoom control that goes with the PDF view hands its focus to the text that replaces it', async t => {
  t.after(() => { window.localStorage.clear(); });
  await renderMacReader(t, undefined, undefined, { pdf: 'ready' });
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  await screen.findByRole('document', { name: 'PDF: A paper' });
  const zoomIn = within(screen.getByRole('group', { name: 'PDF zoom' })).getByRole('button', { name: 'Zoom in' });
  zoomIn.focus();
  assert.ok(document.activeElement === zoomIn);
  // A pointer press on the switch leaves the focus where it was, in the control that then goes.
  // The dock is in the stage, so the stage's own hand-on gives the focus to the text now shown.
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  assert.equal(screen.queryByRole('group', { name: 'PDF zoom' }), null);
  await waitFor(() => assert.ok(document.activeElement === screen.getByRole('region', { name: 'Paper text' }), 'the focus goes to the text'));
});

test('a paper parked while Listen covers its text stays covered', async t => {
  await parkMathHeavyReader(t, moment => {
    const layouts = [...document.querySelectorAll('.ft-version-layout')];
    assert.ok(layouts.length > 0, `laid out as a math-heavy document (${moment})`);
    for (const layout of layouts) assert.equal(layout.hasAttribute('data-reader-covered'), true, `Listen still covers the text (${moment})`);
  }, async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Listen' }));
    await waitFor(() => assert.ok(document.querySelector('.ft-version-layout[data-reader-covered]'), 'Listen covers the text'));
  });
});

test('switching between Paper, Listen and AI summary keeps the viewer and the paper mounted', async t => {
  let closed = 0;
  await renderOriginalPaper(t, () => { closed++; });
  const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
  const stage = dialog.querySelector('.pdf-stage');
  assert.ok(stage);
  assert.equal(stage.hasAttribute('inert'), false, 'the viewer opens on the paper');
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.equal(text.tabIndex, 0);
  fireEvent.click(await screen.findByRole('button', { name: 'Listen' }));
  assert.equal(text.tabIndex, -1, 'the covered paper itself is not a keyboard stop under Listen');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.equal(text.tabIndex, 0, 'the paper becomes a keyboard stop again when shown');
  fireEvent.click(screen.getByRole('button', { name: 'AI summary' }));
  await waitFor(() => assert.ok(dialog.querySelector('.rd--embedded')));
  assert.ok(stage.hasAttribute('inert'), 'the paper waits behind the AI summary');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.equal(screen.getByRole('dialog', { name: 'Paper viewer' }), dialog, 'the same viewer stays mounted');
  assert.equal(dialog.querySelector('.pdf-stage'), stage, 'the original paper stays mounted');
  assert.equal(stage.hasAttribute('inert'), false);
  assert.equal(dialog.querySelector('.rd--embedded'), null, 'the AI summary goes at once');
  assert.equal(closed, 0);
});

test('in the Mac app the Editor tab takes the AI summary’s place and leaves the paper’s contents out of reach behind it', async t => {
  await renderMacReader(t);
  assert.equal(screen.queryByRole('button', { name: 'AI summary' }), null);
  const stage = screen.getByRole('dialog', { name: 'Paper viewer' }).querySelector('.pdf-stage');
  assert.ok(stage);
  assert.ok(screen.getByRole('navigation', { name: 'Contents' }), 'the paper offers its contents');
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
  assert.equal(stage.getAttribute('data-covered'), 'source');
  assert.ok(stage.querySelector('.ft-scroll')?.hasAttribute('inert'), 'the scroller itself stays out of Tab even if it is restored by a closing dialog');
  assert.equal(screen.queryByRole('navigation', { name: 'Contents' }), null, 'no contents link is a keyboard stop behind the editor');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.ok(screen.getByRole('navigation', { name: 'Contents' }), 'the contents come back with the paper');
  assert.equal(screen.getByRole('region', { name: 'Paper text' }).hasAttribute('inert'), false);
});

test('a paper opened from the editor’s projects opens on the Editor tab, with the paper behind it', async t => {
  setupMacReader(t);
  await renderOriginalPaper(t, undefined, undefined, { initialView: 'editor' });
  const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-pressed'), 'true'));
  assert.equal(dialog.querySelector('.pdf-stage')?.getAttribute('data-covered'), 'source');
  const editor = await screen.findByRole('region', { name: 'Editor' });
  assert.ok(editor.hasAttribute('data-instant'), 'opened on the editor, it is there at once, under no fade');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.equal(dialog.querySelector('.pdf-stage')?.hasAttribute('data-covered'), false, 'the paper is one press away');
});

test('Escape in the Editor Find field returns to the source before a second Escape closes the paper', async t => {
  setupMacReader(t);
  Object.assign(globalThis, { Window: window.Window });
  t.after(() => Reflect.deleteProperty(globalThis, 'Window'));
  setupNativeReader(t, true);
  let closed = false;
  await renderOriginalPaper(t, () => { closed = true; }, undefined, { editorAccount: 'reader', initialView: 'editor' });
  const content = await waitFor(() => {
    const source = screen.getByRole('region', { name: 'Editor' }).querySelector<HTMLElement>('.cm-content');
    assert.ok(source);
    return source;
  });
  const editor = screen.getByRole('region', { name: 'Editor' });
  content.focus();
  fireEvent.keyDown(content, { key: 'f', code: 'KeyF', keyCode: 70, ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }) });
  const find = await within(editor).findByRole('textbox', { name: 'Find' });
  assert.ok(document.activeElement === find);
  fireEvent.keyDown(find, { key: 'Escape', code: 'Escape', keyCode: 27 });
  await waitFor(() => assert.equal(within(editor).queryByRole('textbox', { name: 'Find' }), null));
  assert.ok(document.activeElement === content);
  assert.equal(closed, false);
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  fireEvent.keyDown(content, { key: 'Escape', code: 'Escape', keyCode: 27 });
  await waitFor(() => assert.equal(closed, true));
});

test('a native read failure stays visible in Editor and retries before opening Paper', async t => {
  setupMacReader(t);
  Object.assign(globalThis, { Window: window.Window });
  t.after(() => Reflect.deleteProperty(globalThis, 'Window'));
  const { native, emit } = setupNativeReader(t, true);
  native.ready = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', initialView: 'editor' });
  await waitFor(() => assert.ok(document.querySelector('.cm-editor')));
  const editor = screen.getByRole('region', { name: 'Editor' });
  // The production stylesheet hides Paper errors beneath Editor; a DOM-only assertion misses it.
  const stylesApp = await startAppModules();
  t.after(() => stylesApp.close());
  const [viewerStyle, editorStyle] = await Promise.all([
    stylesApp.load<{ default: string }>('/src/components/pdf/pdf-viewer.css?inline'),
    stylesApp.load<{ default: string }>('/src/components/editor/latex-editor.css?inline'),
  ]);
  const styles = document.createElement('style');
  styles.textContent = viewerStyle.default + editorStyle.default;
  document.head.append(styles);
  t.after(() => styles.remove());
  native.ready = true;
  native.documentError = new Error('The saved document cannot be read.');
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  const failure = await within(editor).findByText('The saved document cannot be read.');
  assert.ok(failure.closest('[role="alert"]'));
  assert.notEqual(getComputedStyle(failure).visibility, 'hidden');
  assert.equal(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-pressed'), 'true');
  const retry = within(editor).getByRole('button', { name: 'Try opening again' });
  native.documentError = null;
  fireEvent.click(retry, { detail: 0 });
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true'));
  assert.equal(screen.queryByText('The saved document cannot be read.'), null);
  assert.ok(screen.getByText(native.text));
});

test('Review highlights stays available on Original and opens the pending passage in its source project', async t => {
  const highlight: UserHighlight = {
    id: 'h1', paperTitle: 'A paper', paperId: '2611.00001', level: 'full-text', language: 'en', sectionId: 'b1',
    paragraphIndex: 0, quote: 'A passage for listening and reading.', color: 'teal', kind: 'user',
  };
  setupMacReader(t, [highlight]);
  const { native } = setupNativeReader(t, true);
  native.annotations = [{ id: highlight.id, quote: highlight.quote, color: 'teal', status: 'unmatched' }];
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText(native.text);
  await screen.findByRole('button', { name: 'Review highlights' });
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Original' }).getAttribute('aria-pressed'), 'true'));
  fireEvent.click(screen.getByRole('button', { name: 'Review highlights' }));
  const places = await screen.findByRole('dialog', { name: 'Highlights to place' });
  assert.ok(within(places).getByText(highlight.quote));
});

test('opening Editor from a failed highlights notice keeps the technical error out of the dialog', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t, true);
  const internal = "Cannot read properties of null (reading 'project')";
  Object.defineProperty(native, 'annotations', { get: () => { throw new TypeError(internal); } });
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  fireEvent.click(await screen.findByRole('button', { name: 'Open Editor' }), { detail: 0 });
  const dialog = await screen.findByRole('dialog', { name: 'Highlights could not be loaded' });
  assert.ok(within(dialog).getByRole('button', { name: 'Try again' }));
  assert.ok(!dialog.textContent?.includes(internal));
});

test('a failed highlights load keeps its notice and keyboard focus until the retry succeeds', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t, true);
  const internal = "Cannot read properties of null (reading 'project')";
  let broken = true;
  Object.defineProperty(native, 'annotations', { get: () => { if (broken) throw new TypeError(internal); return []; } });
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText(native.text);
  const title = await screen.findByText('Highlights could not be loaded');
  assert.ok(title.closest('[role="alert"]'));
  assert.ok(screen.getByText('Editor did not receive your highlights from the Reader.'));
  assert.ok(screen.queryByText(internal) === null);

  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  fireEvent.click(retry, { detail: 0 });
  assert.equal(retry.textContent, 'Trying again…');
  assert.ok(document.activeElement === retry);
  await waitFor(() => assert.equal(retry.textContent, 'Try again'));
  assert.ok(document.activeElement === retry, 'a second failure leaves the focus on the same button');
  assert.ok(screen.getByText('Highlights could not be loaded').closest('[role="alert"]'));

  broken = false;
  fireEvent.click(retry, { detail: 0 });
  await waitFor(() => assert.ok(screen.queryByText('Highlights could not be loaded') === null));
  assert.ok(!retry.isConnected);
  assert.ok(document.activeElement !== document.body, 'the focus is handed on when the notice leaves');
});

test('My version renders native text and retains its article through the other tabs', async t => {
  setupMacReader(t);
  setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  const translated = await screen.findByText('Un párrafo traducido para escuchar y leer.');
  assert.equal(translated.lang, 'es');
  assert.ok(screen.getByText('native formatting').closest('strong'), 'the selected version renders native rich text');
  assert.equal(document.querySelector('canvas'), null, 'My version does not render a PDF');
  assert.equal(screen.getByRole('button', { name: 'Listen' }).hasAttribute('disabled'), false);
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  assert.equal(screen.queryByText('Un párrafo traducido para escuchar y leer.'), null);
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  const version = await screen.findByText('Un párrafo traducido para escuchar y leer.');
  const article = version.closest('article');
  assert.ok(article);
  fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
  assert.ok(version.isConnected, 'the article stays mounted behind Editor');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.equal(screen.getByText('Un párrafo traducido para escuchar y leer.').closest('article'), article);
  assert.equal(version.closest('[inert], [hidden]'), null);
});

test('My version offers its exact PDF while retaining native text, reading position and Listen', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  let rejectPdf = () => {};
  native.pdfGate = new Promise<void>(resolve => { rejectPdf = resolve; });
  native.pdfError = new Error('The saved PDF could not be read.');
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText(native.text);
  const text = screen.getByRole('region', { name: 'Paper text' });
  text.scrollTop = 320;
  assert.deepEqual(native.pdfReads, [], 'native text remains the default without a PDF read');
  native.buildId = 'newer-unselected';
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  await waitFor(() => assert.deepEqual(native.pdfReads, ['b1'], 'PDF belongs to the displayed build, not the latest'));
  assert.ok(text.isConnected, 'the native article keeps its reading position while PDF is visible');
  assert.ok(text.closest('[data-under-pdf][aria-hidden="true"]'), 'it lies under the PDF, out of reach');
  assert.equal(screen.getByRole('button', { name: 'Listen' }).hasAttribute('disabled'), false);
  assert.equal(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-pressed'), 'false');
  await screen.findByText('Loading your version’s PDF…');
  await act(async () => { rejectPdf(); });
  const pdfError = await screen.findByText('The saved PDF could not be read.');
  assert.equal(screen.queryByRole('link', { name: /Open the full PDF/ }), null, 'failure never offers the original PDF as My version');
  fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
  assert.ok(pdfError.closest('[hidden]'), 'PDF status is hidden beneath Listen');
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  assert.equal(pdfError.closest('[hidden]'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  assert.equal(screen.getByRole('region', { name: 'Paper text' }), text);
  assert.equal(text.scrollTop, 320);
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  await act(async () => emit('editor-reader-opened', { buildId: native.buildId }));
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed'), 'true'));
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true');
});

test('My version outline follows every converted heading and switches back to the original outline', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.headings = ['1. Introducción', '2. Model', ...Array.from({ length: 23 }, (_, index) => `${index + 3}. Result ${index + 1}`)];
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText(native.text);
  const contents = screen.getByRole('navigation', { name: 'Contents' });
  assert.equal(contents.querySelectorAll('.ft-rail-tick').length, 25);
  for (const heading of native.headings) {
    const link = within(contents).getByRole('link', { name: heading });
    const target = document.getElementById(link.getAttribute('href')!.slice(1));
    assert.equal(target?.textContent?.trim(), heading);
  }
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  assert.equal(screen.queryByRole('link', { name: '1. Introducción' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  await screen.findByText(native.text);
  assert.equal(screen.getByRole('navigation', { name: 'Contents' }).querySelectorAll('.ft-rail-tick').length, 25);
});

test('choosing a newer My version keeps Original visible until the new native document is ready', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  const olderText = native.text;
  await screen.findByText(olderText);
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  let release = () => {};
  native.documentGate = new Promise<void>(resolve => { release = resolve; });
  native.buildId = 'b2';
  native.text = 'Una traducción nueva que todavía se está preparando.';
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  assert.ok(screen.getByText('A passage for listening and reading.'));
  assert.equal(screen.queryByText(olderText), null, 'the cached version never replaces Original');
  await screen.findByText('Preparing your latest changes…');
  assert.equal(screen.getByRole('button', { name: 'Original' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByText(olderText), null);
  assert.equal(screen.queryByText(native.text), null);
  await act(async () => { release(); });
  await screen.findByText(native.text);
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByText('A passage for listening and reading.'), null);
  assert.equal(screen.queryByText(olderText), null);
});

test('Original cancels a pending My version even while Original is still pressed', async t => {
  for (const activation of ['pointer', 'keyboard'] as const) await t.test(activation, async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
    await screen.findByText(native.text);
    fireEvent.click(screen.getByRole('button', { name: 'Original' }));
    await screen.findByText('A passage for listening and reading.');
    let release = () => {};
    native.documentGate = new Promise<void>(resolve => { release = resolve; });
    native.buildId = 'pending-translation';
    native.text = 'Esta traducción pendiente no debe reemplazar el original.';
    fireEvent.click(screen.getByRole('button', { name: 'My version' }));
    await screen.findByText('Preparing your latest changes…');
    const original = screen.getByRole('button', { name: 'Original' });
    assert.equal(original.getAttribute('aria-pressed'), 'true');
    if (activation === 'pointer') fireEvent.pointerDown(original, { pointerType: 'mouse' });
    else fireEvent.keyDown(original, { key: 'Enter' });
    fireEvent.click(original, { detail: activation === 'pointer' ? 1 : 0 });
    await act(async () => { release(); });
    await waitFor(() => assert.equal(screen.queryByText('Preparing your latest changes…'), null));
    assert.ok(screen.queryByText('A passage for listening and reading.') !== null);
    assert.equal(screen.queryByText(native.text), null);
    assert.equal(original.getAttribute('aria-pressed'), 'true');
    assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'false');
  });
});

test('Listen remains available for the native Original text when PDF is selected', async t => {
  setupMacReader(t);
  setupNativeReader(t);
  const { worker } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText('Un párrafo traducido para escuchar y leer.');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  assert.equal(screen.getByRole('button', { name: 'Listen' }).hasAttribute('disabled'), false);
  worker.hold('/tts/papers').answer({ papersLeft: 1, dailyPapers: 3, paperOpen: true });
  const request = worker.hold('/tts/paragraph');
  request.refuse(503, 'unavailable');
  const requestedText: string[] = [];
  const workerFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/tts/paragraph') && typeof init?.body === 'string') requestedText.push(init.body);
    return workerFetch(input, init);
  };
  fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
  await screen.findByRole('button', { name: 'Play' });
  await request.requested();
  assert.ok(requestedText.some(text => text.includes('A passage for listening and reading.')));
  assert.ok(requestedText.every(text => !text.includes('traducido')));
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.getByRole('button', { name: 'Original' }).getAttribute('aria-pressed'), 'true');
});

test('Text and PDF keep each other: the PDF stays loaded under the text, and the text laid out under the PDF', async t => {
  setupMacReader(t);
  setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByText('Un párrafo traducido para escuchar y leer.');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  const text = screen.getByRole('region', { name: 'Paper text' });
  text.scrollTop = 320;
  const passage = screen.getByText('A passage for listening and reading.').closest<HTMLElement>('[data-passage]')!;
  const hint = passage.getAttribute('aria-describedby');
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper' });
  pages.scrollTop = 640;
  assert.ok(text.isConnected);
  assert.ok(text.closest('[data-under-pdf][aria-hidden="true"]'), 'the text is out of reach under the PDF');
  // A long paper has thousands of passages: none is rewritten for a change of view.
  assert.equal(passage.getAttribute('aria-describedby'), hint, 'its passages are left as they were');
  assert.ok(hint && document.getElementById(hint), 'and what describes them is still in the page');
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  assert.equal(screen.getByRole('region', { name: 'Paper text' }), text);
  assert.equal(text.scrollTop, 320, 'at the line that was read');
  assert.ok(pages.isConnected, 'the PDF is not let go');
  assert.ok(pages.closest('[hidden]'), 'it is out of sight under the text');
  assert.ok(pages.closest('[inert]'), 'and out of reach');
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  assert.equal(screen.getByRole('document', { name: 'PDF: A paper' }), pages, 'the same pages, not loaded again');
  assert.equal(pages.scrollTop, 640);
});

/** My version on screen with its text and no PDF; `compiles` are the compiler's answers, given when the test calls them. */
async function versionWithoutPdf(t: TestContext) {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.hasPdf = false;
  const compiles: ((answer: EditorReaderPdfBuild) => void)[] = [];
  native.compile = () => new Promise(resolve => { compiles.push(resolve); });
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByText(native.text);
  const answer = async (build: EditorReaderPdfBuild) => {
    await waitFor(() => assert.ok(compiles.length));
    await act(async () => { compiles.shift()!(build); });
  };
  const choosePdf = () => { fireEvent.click(screen.getByRole('button', { name: 'PDF' })); };
  return { native, emit, compiles, answer, choosePdf, panel: () => screen.getByRole('group', { name: 'PDF of My version' }) };
}

test('My version prepares its PDF when PDF is chosen, and Cancel goes back to the text with the focus in sight', async t => {
  const { native, compiles, choosePdf, panel } = await versionWithoutPdf(t);
  assert.equal(compiles.length, 0, 'nothing is prepared behind the text');
  choosePdf();
  const cancel = within(panel()).getByRole('button', { name: 'Cancel' });
  assert.equal(within(panel()).getByRole('status').textContent, 'Preparing your version’s PDF…');
  await waitFor(() => assert.equal(compiles.length, 1));
  cancel.focus();
  await act(async () => { cancel.click(); });
  await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed'), 'true'));
  assert.equal(native.cancelledRequests.length, 1);
  assert.equal(screen.queryByText('Preparing your version’s PDF…'), null);
  assert.equal(document.querySelector('.pdf-view-layer [role="alert"]'), null, 'a cancelled PDF is no error');
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'My version' }));
  choosePdf();
  await waitFor(() => assert.equal(compiles.length, 2));
});

test('a PDF that cannot be prepared is announced with its reason and tried again, keeping the focus in the panel', async t => {
  const { native, answer, compiles, choosePdf, panel } = await versionWithoutPdf(t);
  // The saved text cannot be read again, so there is nothing to print instead.
  native.documentError = new Error('The saved document is incomplete.');
  choosePdf();
  within(panel()).getByRole('button', { name: 'Cancel' }).focus();
  await answer({ status: 'failed', reason: 'build_failed', detail: './my-version.tex:12: Undefined control sequence. l.12 \\foo' });
  const alert = await within(panel()).findByRole('alert');
  assert.match(alert.textContent ?? '', /could not be prepared.*LaTeX stopped at my-version\.tex, line 12: Undefined control sequence\. You can still read its text\./);
  assert.equal(document.activeElement, panel(), 'Cancel left with the focus, which stays in the panel');
  const again = within(alert).getByRole('button', { name: 'Try again' });
  again.focus();
  await act(async () => { again.click(); });
  assert.equal(within(panel()).queryByRole('alert'), null);
  assert.ok(within(panel()).getByRole('status'));
  assert.equal(document.activeElement, panel());
  await waitFor(() => assert.equal(compiles.length, 1));
  native.hasPdf = true;
  await answer({ status: 'attached' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(document.activeElement, panel(), 'the pages arrive around the focus');
  assert.deepEqual(native.pdfReads, ['b1']);
});

test('a PDF that arrives leaves the focus where the reader has it, and stays under the text when they went back to it', async t => {
  const { native, emit, compiles, answer, choosePdf } = await versionWithoutPdf(t);
  choosePdf();
  await waitFor(() => assert.equal(compiles.length, 1));
  const text = screen.getByRole('button', { name: 'Text' });
  fireEvent.click(text);
  text.focus();
  native.hasPdf = true;
  act(() => emit('editor-reader-pdf-attached', { buildId: 'b1' }));
  await answer({ status: 'attached' });
  assert.equal(text.getAttribute('aria-pressed'), 'true');
  assert.equal(document.activeElement, text);
  assert.deepEqual(native.cancelledRequests, []);
  assert.deepEqual(native.pdfReads, []);
  const pdf = screen.getByRole('button', { name: 'PDF' });
  pdf.focus();
  choosePdf();
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(document.activeElement, pdf);
  assert.equal(compiles.length, 0, 'the compiled PDF is the one shown');
});

test('Original PDF pages and fallback links are retained but unreachable under Listen and Editor', async t => {
  for (const pdf of ['ready', 'failed'] as const) await t.test(pdf, async t => {
    setupMacReader(t);
    setupNativeReader(t);
    const { worker } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf });
    await screen.findByText('Un párrafo traducido para escuchar y leer.');
    fireEvent.click(screen.getByRole('button', { name: 'Original' }));
    await screen.findByText('A passage for listening and reading.');
    fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
    const role = pdf === 'ready' ? 'document' : 'link';
    const name = pdf === 'ready' ? 'PDF: A paper' : /Open the full PDF/;
    const surface = await screen.findByRole(role, { name });
    surface.scrollTop = 320;
    assert.equal(surface.closest('[hidden], [inert]'), null);
    worker.hold('/tts/papers').answer({ papersLeft: 1, dailyPapers: 3, paperOpen: true });
    worker.hold('/tts/paragraph').refuse(503, 'unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
    await screen.findByRole('button', { name: 'Play' });
    assert.ok(surface.isConnected, 'the PDF state survives Listen');
    assert.ok(surface.closest('[hidden]'), 'PDF pages and hand-off links are hidden under Listen');
    assert.ok(surface.closest('[inert]'), 'PDF pages and hand-off links cannot receive keyboard focus');
    assert.equal(screen.queryByRole(role, { name }), null);
    fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
    assert.equal(screen.getByRole(role, { name }), surface);
    assert.equal(surface.scrollTop, 320);
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    assert.ok(surface.closest('[hidden]'));
    assert.ok(surface.closest('[inert]'));
    fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
    assert.equal(screen.getByRole(role, { name }), surface);
  });
});

test('a turn editing My version does not start watching Original for changes to compile', async t => {
  setupMacReader(t);
  const { native, source } = setupNativeReader(t);
  const session = readerAgentSession();
  session.running = true;
  session.editingPaperKey = 'YXJ4aXY6MjYxMS4wMDAwMQ';
  session.editingSourceId = 'c'.repeat(64);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  assert.equal(source.inspections, 0);
});

function layOutPassage(t: TestContext, top = 100) {
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    if (this.matches('.ft-scroll')) return new window.DOMRect(0, 0, 500, 700);
    if (this.matches('[data-passage]')) return new window.DOMRect(0, top, 500, 100);
    return bounds.call(this);
  });
}

test('an automatic revision reveals after a previous keyboard version switch was instant', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  const session = readerAgentSession();
  session.running = true;
  session.editingPaperKey = 'YXJ4aXY6MjYxMS4wMDAwMQ';
  layOutPassage(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  const original = screen.getByRole('button', { name: 'Original' });
  fireEvent.keyDown(original, { key: 'Shift' });
  fireEvent.click(original, { detail: 0 });
  await screen.findByText('A passage for listening and reading.');
  const edited = screen.getByRole('button', { name: 'My version' });
  fireEvent.keyDown(edited, { key: 'Shift' });
  fireEvent.click(edited, { detail: 0 });
  const previous = await screen.findByText(native.text);
  assert.equal(previous.getAttribute('data-revision-reveal'), null, 'keyboard selection is instant');
  native.buildId = 'b2';
  native.text = 'Una revisión automática después del cambio de teclado.';
  act(() => emit('editor-project-changed', { sourceWrite: true }));
  const next = await screen.findByText(native.text, {}, { timeout: 2000 });
  assert.equal(next.getAttribute('data-revision-reveal'), 'fade', 'automatic updates restore the reduced-motion reveal');
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true');
});

test('agent source access preserves My version unless it explicitly requests Editor for this paper and account', async t => {
  setupMacReader(t);
  const native = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  const version = await screen.findByText('Un párrafo traducido para escuchar y leer.');
  const editorTab = screen.getByRole('button', { name: 'Editor' });
  const readerTab = screen.getByRole('button', { name: 'Paper' });

  for (const payload of [
    {}, { showEditor: true }, { sourceId: null, showEditor: false },
    { sourceId: null, showEditor: true, uid: 'another-reader' },
    { sourceId: null, showEditor: true, paperKey: 'arxiv:another-paper' },
  ]) {
    act(() => native.emit('editor-project-opened', payload));
    assert.equal(readerTab.getAttribute('aria-pressed'), 'true');
    assert.equal(editorTab.getAttribute('aria-pressed'), 'false');
    assert.equal(version.closest('[inert], [hidden]'), null);
  }
  act(() => native.emit('editor-project-opened', { sourceId: null, showEditor: true }));
  assert.equal(editorTab.getAttribute('aria-pressed'), 'true');
  assert.equal(version.closest('.pdf-stage')?.getAttribute('data-covered'), 'source');
  assert.equal(version.closest('.ft-scroll')?.getAttribute('tabindex'), '-1', 'the covered article is not a keyboard stop');

  await act(async () => native.emit('editor-reader-opened', { buildId: 'b1' }));
  await waitFor(() => assert.equal(readerTab.getAttribute('aria-pressed'), 'true'));
  assert.equal(screen.getByText('Un párrafo traducido para escuchar y leer.'), version);
  assert.equal(version.closest('[inert], [hidden]'), null, 'the agent can return to the same native article');
});

test('editor history closes when the native Reader opens a translation and when an institution covers the Reader', async t => {
  for (const destination of ['Paper', 'institution']) await t.test(destination, async t => {
    setupMacReader(t);
    Object.assign(globalThis, { Window: window.Window });
    t.after(() => Reflect.deleteProperty(globalThis, 'Window'));
    const { emit } = setupNativeReader(t, true);
    const session = readerAgentSession();
    session.running = true;
    session.editingPaperKey = 'YXJ4aXY6MjYxMS4wMDAwMQ';
    window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
    t.after(() => { window.history.replaceState(null, '', '/'); });
    let uncover: (() => void) | undefined;
    const { closeReader } = await renderOriginalPaper(t, undefined, undefined, {
      direction: 1, editorAccount: 'reader', agentSession: session,
      onPark: unpark => { uncover = unpark; return true; },
    });
    const translation = await screen.findByText('Un párrafo traducido para escuchar y leer.');
    // With onPark the article can render a frame before the Reader opens.
    await screen.findByRole('dialog', { name: 'Paper viewer' });
    const paperTab = screen.getByRole('button', { name: 'Paper' });
    const editorTab = screen.getByRole('button', { name: 'Editor' });
    fireEvent.click(editorTab);
    // The bar holds Version history while the project opens; it can be pressed once it is open.
    const trigger = await waitFor(() => {
      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Version history' });
      assert.equal(button.disabled, false);
      return button;
    });
    act(() => { trigger.focus(); });
    fireEvent.click(trigger, { detail: 0 });
    const history = await screen.findByRole('dialog', { name: 'Version history' });
    await waitFor(() => assert.ok(history.contains(document.activeElement)));

    if (destination === 'institution') {
      window.history.pushState({ key: 'institution', idx: 1, usr: { fromReader: true } }, '', '/explorer/institution/I99001');
      closeReader();
      await waitFor(() => assert.ok(uncover, 'the route parked its Reader'));
    } else {
      await act(async () => emit('editor-reader-opened', { buildId: 'b1' }));
      await waitFor(() => assert.equal(paperTab.getAttribute('aria-pressed'), 'true'));
    }
    await waitFor(() => assert.equal(history.isConnected, false, 'the previous Editor released its portalled dialog'));
    assert.equal(trigger.isConnected, true, 'the editor workspace remains mounted');
    assert.ok(trigger.closest('[inert]'), 'background editor controls are out of the tab order');
    if (destination === 'institution') {
      await act(async () => emit('editor-reader-opened', { buildId: 'b1' }));
      await waitFor(() => assert.equal(paperTab.getAttribute('aria-pressed'), 'true', 'the native publication reached the retained reader'));
      assert.equal(screen.queryByRole('dialog', { name: 'Version history' }), null);
      assert.equal(trigger.closest('.pdf-overlay')?.contains(document.activeElement), false, 'the parked reader cannot take focus');
      window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
      act(() => uncover?.());
      await screen.findByRole('dialog', { name: 'Paper viewer' });
    } else {
      await waitFor(() => assert.ok(document.activeElement === paperTab, 'the active tab receives focus'));
    }
    assert.ok(translation.isConnected);
    fireEvent.click(editorTab);
    assert.equal(screen.queryByRole('dialog', { name: 'Version history' }), null, 'returning does not reopen history');
    act(() => { trigger.focus(); });
    fireEvent.click(trigger);
    const reopened = await screen.findByRole('dialog', { name: 'Version history' });
    await waitFor(() => assert.ok(reopened.contains(document.activeElement)));
    fireEvent.keyDown(reopened, { key: 'Escape' });
    await waitFor(() => assert.ok(!reopened.isConnected && document.activeElement === trigger, 'Escape returns focus to the history button'));
  });
});

test('agent source access from Original keeps the paper visible unless navigation is explicit', async t => {
  setupMacReader(t);
  const native = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText('Un párrafo traducido para escuchar y leer.');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByRole('region', { name: 'Paper text' });
  act(() => native.emit('editor-project-opened', { sourceId: 'c'.repeat(64), showEditor: true }));
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByText('A passage for listening and reading.'));
  act(() => native.emit('editor-project-opened', { sourceId: null, showEditor: true }));
  assert.equal(screen.getByRole('button', { name: 'Editor' }).getAttribute('aria-pressed'), 'true');
});

test('an agent edit updates the native Reader from Original and keeps Listen on the selected revision', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession();
  session.running = true;
  session.editingPaperKey = 'YXJ4aXY6MjYxMS4wMDAwMQ';
  class Utterance {
    text: string;
    lang = '';
    voice: SpeechSynthesisVoice | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    constructor(text: string) { this.text = text; }
  }
  const spoken: Utterance[] = [];
  const voices: SpeechSynthesisVoice[] = ['en-US', 'es-ES'].map(lang => ({ lang, localService: true, default: lang === 'en-US', name: lang, voiceURI: `local:${lang}` }));
  const priorSpeech = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
  const priorUtterance = Object.getOwnPropertyDescriptor(globalThis, 'SpeechSynthesisUtterance');
  let cancelled = 0;
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
    getVoices: () => voices, speak: (utterance: Utterance) => spoken.push(utterance), cancel: () => { cancelled++; },
  } });
  Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', { configurable: true, value: Utterance });
  t.after(() => {
    if (priorSpeech) Object.defineProperty(window, 'speechSynthesis', priorSpeech);
    else Reflect.deleteProperty(window, 'speechSynthesis');
    if (priorUtterance) Object.defineProperty(globalThis, 'SpeechSynthesisUtterance', priorUtterance);
    else Reflect.deleteProperty(globalThis, 'SpeechSynthesisUtterance');
  });
  const { worker } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText('A passage for listening and reading.');
  let finishDocument = () => {};
  native.documentGate = new Promise(resolve => { finishDocument = () => resolve(); });
  native.buildId = 'translated';
  native.ready = true;
  act(() => emit('editor-project-changed', { sourceWrite: true }));
  await screen.findByText('Preparing your latest changes…');
  assert.ok(screen.getByText('A passage for listening and reading.'));
  assert.equal(screen.queryByText('You are reading your edited version. The published original is unchanged.'), null);
  await act(async () => { finishDocument(); });
  await screen.findByText(native.text, {}, { timeout: 2000 });
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true');
  assert.equal(document.querySelector('canvas'), null);

  const audioRequests: { url: string; body: string }[] = [];
  const workerFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/tts/')) audioRequests.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
    return workerFetch(input, init);
  };
  native.pdfGate = new Promise<void>(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  await waitFor(() => assert.deepEqual(native.pdfReads, ['translated']));
  fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Play' }));
  assert.equal(spoken[0]?.text, 'Introduction.');
  assert.equal(spoken[0]?.voice, voices[0]);
  act(() => { spoken[0].onstart?.(); spoken[0].onend?.(); });
  assert.equal(spoken[1]?.text, native.text);
  assert.equal(spoken[1]?.voice, voices[1]);
  assert.equal(spoken[1]?.lang, 'es');
  const old = spoken[1];
  const cancelledBefore = cancelled;
  native.buildId = 'b2';
  native.text = 'El primer párrafo tiene una nueva traducción.';
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.ok(cancelled > cancelledBefore));
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-pressed'), 'true');
  act(() => { old.onstart?.(); old.onend?.(); });
  assert.equal(spoken.length, 2, 'the cancelled revision cannot continue speaking');
  fireEvent.click(screen.getByRole('button', { name: 'Play' }));
  act(() => { spoken[2].onstart?.(); spoken[2].onend?.(); });
  assert.equal(spoken[3]?.text, native.text);
  assert.equal(audioRequests.length, 0, 'private text never touches quota, cache or provider endpoints');
  assert.equal(screen.queryByRole('button', { name: 'Download the audio' }), null);

  worker.hold('/tts/papers').answer({ papersLeft: 1, dailyPapers: 3, paperOpen: true });
  worker.hold('/tts/paragraph').refuse(503, 'unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await waitFor(() => assert.ok(audioRequests.some(request => request.url.includes('/tts/paragraph'))));
  assert.ok(audioRequests.some(request => request.body.includes('A passage for listening and reading.')));
  assert.ok(audioRequests.every(request => !request.body.includes('traducción') && !request.body.includes('traducido')));
});

test('the agent receives the native text of the selected My version and the original after switching', async t => {
  setupMacReader(t);
  setupNativeReader(t);
  const session = readerAgentSession();
  const turns: (AgentTurnPaper | null)[] = [];
  session.send = (_prompt, paper) => turns.push(paper);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText('Un párrafo traducido para escuchar y leer.');
  fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
  const input = await screen.findByRole('textbox', { name: 'Message to your agent' });
  fireEvent.change(input, { target: { value: 'Explain the opening paragraph.' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns[0]?.displayedContent, 'edited-local');
  assert.equal(turns[0]?.file.fullText, true);
  assert.ok(turns[0]?.file.markdown.includes('Un párrafo traducido para escuchar y leer.'));
  assert.ok(!turns[0]?.file.markdown.includes('A passage for listening and reading.'));
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  fireEvent.change(input, { target: { value: 'Explain the published paragraph.' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns[1]?.displayedContent, undefined);
  assert.ok(turns[1]?.file.markdown.includes('A passage for listening and reading.'));
  assert.ok(!turns[1]?.file.markdown.includes('Un párrafo traducido para escuchar y leer.'));
});

test('closing chat after leaving Editor restores focus to the visible paper’s chat button', async t => {
  for (const shown of ['Original', 'My version'] as const) await t.test(shown, async t => {
    setupMacReader(t);
    setupNativeReader(t);
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: readerAgentSession() });
    await screen.findByText('Un párrafo traducido para escuchar y leer.');
    if (shown === 'Original') {
      fireEvent.click(screen.getByRole('button', { name: 'Original' }));
      await screen.findByRole('region', { name: 'Paper text' });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Editor' }));
    const editor = await screen.findByRole('region', { name: 'Editor' });
    const editorTrigger = within(editor).getByRole('button', { name: 'Agent chat' });
    fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
    assert.ok(editor.isConnected && editor.hasAttribute('hidden'), 'the visited editor and its chat trigger remain mounted but hidden');

    const visibleTrigger = document.querySelector<HTMLButtonElement>('.pdf-dock-agent');
    assert.ok(visibleTrigger);
    assert.notEqual(visibleTrigger, editorTrigger);
    assert.equal(visibleTrigger.closest('[hidden], [inert]'), null);
    fireEvent.click(visibleTrigger);
    const input = await screen.findByRole('textbox', { name: 'Message to your agent' });
    await waitFor(() => assert.equal(document.activeElement === input, true, 'opening chat focuses its message field'));
    const close = screen.getByRole('button', { name: 'Close agent chat' });
    close.focus();
    fireEvent.click(close);

    await waitFor(() => assert.equal(document.activeElement === visibleTrigger, true, 'focus must return to the visible paper, not the retained Editor'));
    assert.equal(visibleTrigger.getAttribute('aria-pressed'), 'false');
  });
});

test('a right click on unselected text offers paper actions without inferring a passage', async t => {
  const { first } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, agentSession: readerAgentSession() });
  assert.equal(fireEvent.contextMenu(first, { button: 2, clientX: 26, clientY: 23 }), false);
  const menu = within(await screen.findByRole('menu', { name: 'Reader actions' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Copy title' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Open chat' }));
  assert.equal(menu.queryByRole('menuitem', { name: /paragraph|highlight|note|explain|translate/i }), null);
  assert.ok(!screen.queryByRole('textbox', { name: 'Note' }));
  assert.equal(window.getSelection()?.toString(), '');
});

/** In the Mac app a selection becomes a passage, with its note field in Notes, through its menu's Add note. */
async function addNote(block: HTMLElement) {
  block.focus();
  window.getSelection()!.setBaseAndExtent(block.firstChild!, 2, block.firstChild!, 9);
  fireEvent.keyDown(block, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Add note…' }));
  return screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
}
const saveKey = { key: 'Enter', metaKey: true };

test('a right click outside the passage being noted opens the paper menu in one press', async t => {
  const { first, second } = await renderMacReader(t, undefined, undefined, { desktopMenu: true, agentSession: readerAgentSession() });
  await addNote(first);
  const point = { button: 2, clientX: 24, clientY: 224 };
  fireEvent.pointerDown(second, point);
  fireEvent.mouseDown(second, point);
  assert.equal(fireEvent.contextMenu(second, point), false);
  const menu = within(await screen.findByRole('menu', { name: 'Reader actions' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Copy title' }));
  assert.ok(!menu.queryByRole('menuitem', { name: 'Explain selection' }));
  // Nothing written in it yet, the field goes; its card leaves with it, and the focus is where the press was.
  await waitFor(() => assert.ok(!screen.queryByRole('textbox', { name: 'Note', hidden: true })));
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.ok(document.activeElement === second, document.activeElement?.outerHTML.slice(0, 120));
});

async function selectedText(t: TestContext) {
  const { first, firestore } = await renderMacReader(t, undefined, undefined, { desktopMenu: true });
  type Stored = [string, Omit<UserHighlight, 'id'>];
  const { transaction } = await import(firestore) as { transaction: {
    saved: Stored[]; remote?: Stored; read?: Promise<void>; publish: (...row: Stored) => void;
  } };
  first.focus();
  window.getSelection()!.setBaseAndExtent(first.firstChild!, 2, first.firstChild!, 9);
  return { first, transaction };
}

/** Lets the reader's wait for the answer to `submit` run out. */
async function giveUpOn(t: TestContext, submit: () => void) {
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
}
const notSaved = () => toast.getToasts().some(item => 'title' in item && /^Could not save/.test(String(item.title)));

test('a late full-text Highlight keeps the note begun on it since', async t => {
  const { first, transaction } = await selectedText(t);
  let release!: () => void;
  transaction.read = new Promise<void>(resolve => { release = resolve; });
  fireEvent.keyDown(first, { key: 'F10', shiftKey: true });
  const command = await screen.findByRole('menuitem', { name: 'Highlight' });
  await giveUpOn(t, () => fireEvent.click(command));
  assert.ok(notSaved());
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Add note on “passage”' }));
  const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  assert.match(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent, /^Could not save your highlight/);
  assert.ok(!notSaved());
  fireEvent.change(field, { target: { value: 'Compare this passage.' } });
  await act(async () => { release(); });
  assert.equal(transaction.saved.length, 1);
  act(() => transaction.publish(...transaction.saved[0]));
  assert.ok(field.isConnected, 'the late highlight must not dismiss the edited note');
  assert.equal(field.value, 'Compare this passage.');
  assert.equal(field.getAttribute('aria-describedby'), null);
  fireEvent.keyDown(field, saveKey);
  await waitFor(() => assert.equal(transaction.saved.length, 2));
  const [id, entry] = transaction.saved[1];
  assert.equal(id, transaction.saved[0][0]);
  assert.equal(entry.note, 'Compare this passage.');
  await waitFor(() => assert.ok(!field.isConnected));
});

test('a late full-text save puts its highlight over the words and leaves nothing to try again', async t => {
  const { first, transaction } = await selectedText(t);
  let release!: () => void;
  transaction.read = new Promise<void>(resolve => { release = resolve; });
  const field = await addNote(first);
  fireEvent.change(field, { target: { value: 'Compare the conclusion.' } });
  await giveUpOn(t, () => fireEvent.keyDown(field, saveKey));
  const retry = screen.getByRole('button', { name: 'Try again to save “passage”' });
  await act(async () => { release(); });
  act(() => transaction.publish(...transaction.saved[0]));
  assert.ok(!retry.isConnected);
  assert.equal(transaction.saved.length, 1);
  assert.equal(transaction.saved[0][1].note, 'Compare the conclusion.');
  assert.ok(screen.getByRole('button', { name: 'Edit note on “passage”' }));
  await waitFor(() => {
    const band = first.querySelector<HTMLElement>('.vn-band[data-color="yellow"]');
    assert.ok(band?.style.clipPath.startsWith('path('), 'the saved highlight covers the selected words');
  });
});

/** A highlight of “passage” made on another device, whose note the listener has yet to deliver. */
function writtenElsewhere(block: HTMLElement) {
  const row = {
    paperId: '2611.00001', paperTitle: 'A paper', language: 'en', level: 'full-text', sectionId: block.dataset.passage!,
    paragraphIndex: 0, quote: 'passage', kind: 'user' as const, note: 'Written on another device.',
  };
  return [buildHighlightId(row), row] as const;
}

test('a note on a full-text selection waits after a conflict and is saved over the note that was there', async t => {
  const { first, transaction } = await selectedText(t);
  const field = await addNote(first);
  fireEvent.change(field, { target: { value: 'Compare this passage.' } });
  const [id, row] = writtenElsewhere(first);
  transaction.remote = [id, row];
  fireEvent.keyDown(field, saveKey);
  const retry = await screen.findByRole('button', { name: 'Try again to save “passage”' });
  assert.equal(transaction.saved.length, 0);
  assert.ok(screen.getByText('Compare this passage.'));
  act(() => transaction.publish(id, row));
  fireEvent.click(retry);
  await waitFor(() => assert.equal(transaction.saved.length, 1));
  assert.equal(transaction.saved[0][1].note, 'Compare this passage.\n\nWritten on another device.');
});

test('Highlight on a full-text selection protects a note the listener has yet to deliver', async t => {
  const { first, transaction } = await selectedText(t);
  fireEvent.keyDown(first, { key: 'F10', shiftKey: true });
  const command = await screen.findByRole('menuitem', { name: 'Highlight' });
  const [id, row] = writtenElsewhere(first);
  transaction.remote = [id, row];
  fireEvent.click(command);
  await waitFor(() => assert.ok(notSaved()));
  // The words are highlighted once it is delivered: there is nothing left to save.
  act(() => transaction.publish(id, row));
  await waitFor(() => assert.ok(!notSaved()));
  assert.equal(transaction.saved.length, 0);
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  assert.ok(await screen.findByText('Written on another device.'));
  assert.ok(!screen.queryByRole('button', { name: /^Try again to save/ }));
});

test('a right click on the passage being noted keeps its words and handles, and what is written is kept', async t => {
  const { first, second, writes } = await renderMacReader(t, undefined, undefined, { desktopMenu: true });
  const text = first.textContent.slice(2, 9);
  await addNote(first);
  const open = async (target = first) => {
    const point = { button: 2, clientX: 30, clientY: 23 };
    fireEvent.pointerDown(target, point);
    fireEvent.mouseDown(target, point);
    fireEvent.contextMenu(target, point);
    const menu = await screen.findByRole('menu', { name: 'Passage actions' });
    assert.ok(screen.getByRole('button', { name: 'Extend selection start', hidden: true }));
    assert.ok(screen.getByRole('button', { name: 'Extend selection end', hidden: true }));
    assert.ok(!within(menu).queryByRole('menuitem', { name: /translate/i }));
    return menu;
  };
  fireEvent.keyDown(await open(), { key: 'Escape' });
  await screen.findByRole('textbox', { name: 'Note' });
  const start = screen.getByRole('button', { name: 'Extend selection start' });
  start.focus();
  fireEvent.keyDown(start, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Passage actions' }), { key: 'Escape' });
  await screen.findByRole('textbox', { name: 'Note' });
  await act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));
  assert.equal(document.activeElement === start, true);
  fireEvent.click(within(await open(start)).getByRole('menuitem', { name: 'Copy selected text' }));
  await waitFor(() => assert.deepEqual(writes, [text]));
  await screen.findByRole('textbox', { name: 'Note' });
  fireEvent.click(within(await open()).getByRole('menuitem', { name: 'Add note…' }));
  const draft = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  fireEvent.change(draft, { target: { value: 'Keep this draft.' } });
  // Elsewhere, the paper's own menu: what is written stays in Notes with its passage.
  fireEvent.mouseDown(second, { button: 0, ctrlKey: true });
  fireEvent.contextMenu(second, { button: 0, ctrlKey: true });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Reader actions' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.equal(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' }).value, 'Keep this draft.');
  assert.ok(screen.getByRole('button', { name: 'Extend selection start' }));
  const handle = screen.getByRole('button', { name: 'Extend selection end' });
  handle.focus();
  fireEvent.keyDown(handle, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('textbox', { name: 'Note' })));
  assert.ok(document.activeElement === first);
  assert.ok(screen.getByRole('dialog', { name: 'Paper viewer' }));
  // The same words noted again bring back what was written.
  assert.equal((await addNote(first)).value, 'Keep this draft.');
});

test('a Mac selection stays a selection when it is let go, and Add note makes a passage of it', async t => {
  const { first, second } = await renderMacReader(t, undefined, undefined, { desktopMenu: true });
  const selection = window.getSelection()!;
  const note = () => screen.queryByRole('textbox', { name: 'Note' });
  const handles = () => [...document.querySelectorAll('.vn-handle')];
  const frame = () => act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));

  // Drawn and let go of: the words stay selected, with no handles and no editor.
  fireEvent.pointerDown(first, { button: 0 });
  fireEvent.mouseDown(first, { button: 0 });
  selection.setBaseAndExtent(first.firstChild!, 2, first.firstChild!, 9);
  document.dispatchEvent(new window.Event('selectionchange'));
  fireEvent.mouseUp(first, { button: 0 });
  fireEvent.click(first, { button: 0 });
  await frame();
  assert.equal(selection.toString(), first.textContent.slice(2, 9));
  assert.equal(handles().length, 0);
  assert.ok(!note());

  // A third click takes the whole paragraph, and it too stays a selection.
  fireEvent.pointerDown(second, { button: 0 });
  assert.equal(fireEvent.mouseDown(second, { button: 0, detail: 3 }), false);
  fireEvent.mouseUp(second, { button: 0, detail: 3 });
  fireEvent.click(second, { button: 0, detail: 3 });
  await frame();
  assert.equal(selection.toString(), second.textContent);
  assert.ok(!note());

  // Add note makes a passage of the selection: the editor, and the handles that adjust it.
  assert.ok(await addNote(first));
  assert.ok(screen.getByRole('button', { name: 'Extend selection start' }));
  assert.ok(screen.getByRole('button', { name: 'Extend selection end' }));
  assert.ok(selection.isCollapsed);

  // A plain click in the text with an empty note field closes it and selects nothing.
  fireEvent.pointerDown(first, { button: 0 });
  fireEvent.mouseDown(first, { button: 0 });
  fireEvent.mouseUp(first, { button: 0 });
  fireEvent.click(first, { button: 0 });
  await waitFor(() => assert.ok(!note()));
  assert.equal(handles().length, 0);
});

for (const elapsed of [1000, 6000]) {
  test(`a summary journal link closes before navigation and records a bounce only for a short visit (${elapsed} ms)`, async (t) => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    const { Viewer, AuthContext, AnalyticsContext, FeedContext, LanguageContext, firebase, close } = await loadPaperViewer();
    const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
    Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
    const worker = stubWorker();
    worker.hold('/resources/full-text').answer({
      source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001',
      document: '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p></section></article></body></html>',
    });
    worker.hold('/ai/usage');
    const card = { about: null, links: null, isRead: false, shareUrl: '', notInterested() {}, toggleRead() {} };
    const menu = { snapshot: () => card, subscribe: () => () => {} };
    try {
      firebase.auth.currentUser = { uid: 'reader', getIdToken: async () => 'test-token' };
      let closed = 0;
      const bounced: string[] = [];
      const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper', venueId: 'S123', sourceName: 'Test Journal', abstract: 'An abstract.', authors: [{ name: 'A. Reader', affiliation: 'Fixture institute' }], pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
      const Location = () => createElement('output', { 'aria-label': 'Current path' }, useLocation().pathname);
      render(createElement(MemoryRouter, { initialEntries: ['/feed'] }, createElement(Location), createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, readingPreferences: { aiExplanationLevel: 'university' } } },
        createElement(AnalyticsContext.Provider, { value: { consent: 'anonymous', trackEvent: async () => true } },
          createElement(FeedContext.Provider, { value: { trackPdfBounce: async (paper: { id: string }) => { bounced.push(paper.id); } } },
            createElement(Viewer, { paper, menu, onClose: () => { closed += 1; } })))))));
      const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
      fireEvent.click(await screen.findByRole('button', { name: 'AI summary' }));
      const journal = await screen.findByRole('link', { name: 'Test Journal' });
      now += elapsed;
      fireEvent.click(journal, { ctrlKey: true });
      assert.deepEqual(bounced, [], 'opening another tab is not a bounce');
      assert.equal(closed, 0, 'opening another tab does not close the viewer');
      assert.equal(screen.getByLabelText('Current path').textContent, '/feed');
      let finishExit = () => {};
      const exit = new Promise<void>(resolve => { finishExit = resolve; });
      Object.defineProperty(dialog, 'getAnimations', { configurable: true, value: () => [{ finished: exit }] });
      fireEvent.click(journal);
      assert.deepEqual(bounced, elapsed < 5000 ? ['2611.00001'] : [], 'only a short visit records a bounce');
      assert.equal(closed, 0, 'the parent is not told to unmount during the exit');
      assert.ok(dialog.hasAttribute('data-closed'), 'the dialog starts its close lifecycle');
      assert.equal(screen.getByLabelText('Current path').textContent, '/feed', 'navigation waits for the exit');
      await act(async () => { finishExit(); });
      await waitFor(() => assert.equal(closed, 1));
      assert.deepEqual(bounced, elapsed < 5000 ? ['2611.00001'] : [], 'exit completion does not record another bounce');
      await waitFor(() => assert.equal(screen.getByLabelText('Current path').textContent, '/explorer/source/S123'));
    } finally {
      cleanup();
      worker.stop();
      if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
      else Reflect.deleteProperty(globalThis, 'DOMParser');
      await close();
    }
  });
}

test('an agent link changes the page before the reader closes, and Back restores the chat beside it', async t => {
  for (const [kind, path] of [['List', '/lists/agent_4f2a'], ['Feed', '/feeds/agent_4f2a']] as const) await t.test(kind, async t => {
  // Storage left by earlier tests can hold OpenAlex identities for this paper; its text would wait for records this test does not stub.
  localStorage.clear();
  // The clock stands still: every close in this test comes within the five seconds of a bounce.
  t.mock.method(Date, 'now', () => 100_000);
  const bounced: string[] = [];
  const worker = stubWorker();
  worker.hold('/resources/full-text').answer({
    source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001',
    document: '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p></section></article></body></html>',
  });
  worker.hold('/ai/usage');
  worker.hold('/openalex/works').answer({ results: [] });
  // No stored highlights, as in renderMacReader.
  const sdk = import.meta.resolve('firebase/firestore');
  const emptyHighlights = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const collection = () => ({}), query = value => value;
    export const onSnapshot = (_, options, receive) => {
      receive({ metadata: {}, docs: [] });
      return () => {};
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: emptyHighlights, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.assign(globalThis, { paperTokDesktop: {}, DOMParser: window.DOMParser, CSS: window.CSS });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const { Viewer, AuthContext, AnalyticsContext, FeedContext, LanguageContext, AgentSessionContext, CustomFeedsContext, firebase, close } = await loadPaperViewer();
  t.after(async () => {
    cleanup();
    worker.stop();
    window.history.replaceState(null, '');
    for (const key of ['paperTokDesktop', 'CSS']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
    await close();
  });
  firebase.auth.currentUser = { uid: 'reader', getIdToken: async () => 'test-token' };
  // The session as its provider hands it: one chat, whose answer names a list.
  const session = readerAgentSession({ id: 'c1', title: 'Find papers on attention', messages: [
      { role: 'user', id: 'q1', at: '', text: 'Find papers on attention' },
      { role: 'agent', id: 'a1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text: `They are in [Attention reading](https://papertok.app${path}).` }] },
    ] });
  const card = { about: null, links: null, isRead: false, shareUrl: '', notInterested() {}, toggleRead() {} };
  const menu = { snapshot: () => card, subscribe: () => () => {} };
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'A paper', abstract: 'An abstract.', authors: [{ name: 'A. Reader', affiliation: 'Fixture institute' }], pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
  function Page() {
    const location = useLocation();
    return createElement('output', { 'aria-label': 'Current page', 'data-motion': location.state?.pageMotion }, `${location.pathname}${location.state?.fromReader === true ? ' from the reader' : ''}`);
  }
  const reader = () => createElement(MemoryRouter, { initialEntries: ['/feed'] }, createElement(Page), createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, readingPreferences: { aiExplanationLevel: 'university' } } },
    createElement(AnalyticsContext.Provider, { value: { consent: 'anonymous', trackEvent: async () => true } },
      createElement(FeedContext.Provider, { value: { trackPdfBounce: async (left: { id: string }) => { bounced.push(left.id); }, getPositiveExampleIds: () => [], getInterestRunSignals: () => ({ viewedIds: [] }), getRecommendationProfileSnapshot: () => ({ ready: false }) } },
        createElement(CustomFeedsContext.Provider, { value: { feeds: [], deleteFeed: () => Promise.resolve() } },
          createElement(AgentSessionContext.Provider, { value: session },
            createElement(Viewer, { paper, menu, onClose() {} }))))))));

  render(reader());
  const dialog = await screen.findByRole('dialog', { name: 'Paper viewer' });
  // In the Mac app the text comes after the work lookup answers: on a loaded machine that took more than the default second.
  const text = await screen.findByRole('region', { name: 'Paper text' }, { timeout: 2500 });
  const stage = dialog.querySelector('.pdf-stage');
  assert.ok(stage);
  assert.equal(stage.hasAttribute('data-agent-open'), false, 'a paper opens without the chat');
  fireEvent.click(await screen.findByRole('button', { name: 'Agent chat' }));
  const link = await screen.findByRole('link', { name: `${kind}: Attention reading` });
  // jsdom lays nothing out: the reader is 480px into the text.
  Object.defineProperty(text.closest('.ft-scroll'), 'scrollTop', { configurable: true, value: 480 });
  fireEvent.click(link, { detail: 0 });
  assert.equal(screen.getByLabelText('Current page').textContent, `${path} from the reader`, 'the destination mounts in the click commit, before any reader fade');
  assert.equal(screen.getByLabelText('Current page').getAttribute('data-motion'), null, 'the destination travels over the reader');
  assert.equal(dialog.hasAttribute('data-closed'), false, 'the reader stays under the arriving page');
  // Stand in for the history layer closing the reader once the page covers it.
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  const place = readerPlace(window.history.state, paper.id);
  assert.deepEqual([place?.top, place?.link, place?.chat?.id, place?.chat?.project], [480, -1, 'c1', 'none'], 'the paper’s place and the chat’s are noted on the reader’s history entry');
  cleanup();

  // Back: the paper is opened again on the history entry it was left on.
  render(reader());
  const reopened = await screen.findByRole('dialog', { name: 'Paper viewer' });
  assert.ok(reopened.querySelector('.pdf-stage')?.hasAttribute('data-agent-open'), 'the chat is beside the paper from its first frame');
  const pressed = await screen.findByRole('link', { name: `${kind}: Attention reading` });
  await waitFor(() => assert.equal(document.activeElement, pressed, 'focus is back on the link that was pressed'));
  // The reader was already in this paper: leaving it again at once is not a bounce.
  assert.deepEqual(bounced, ['2611.00001'], 'the first leave, within five seconds of opening the paper, was one');
  bounced.length = 0;
  fireEvent.click(pressed, { detail: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.ok(reopened.hasAttribute('data-closed')));
  assert.deepEqual(bounced, []);
  });
});


test('My version uses the Reader note controls and the canonical annotation on its translated passage', async t => {
  const original: UserHighlight = { id: 'h1', paperTitle: 'A paper', paperId: '2611.00001', level: 'full-text', language: 'en', sectionId: 'b1', paragraphIndex: 0, quote: 'A passage for listening and reading.', note: 'My personal note.', color: 'teal', kind: 'user' };
  const { writes, firestore } = setupMacReader(t, [original]);
  const { native } = setupNativeReader(t);
  native.sourceToken = 'a'.repeat(64);
  native.annotations = [{ id: original.id, quote: original.quote, note: original.note ?? undefined, color: 'teal', status: 'applied', passageToken: native.sourceToken }];
  const agentSession = readerAgentSession();
  const readers: Parameters<typeof agentSession.attachReader>[0][] = [];
  agentSession.attachReader = reader => { readers.push(reader); return () => {}; };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', desktopMenu: true, agentSession });
  const translated = await screen.findByText(native.text);
  const block = translated.closest<HTMLElement>('[data-passage]')!;
  assert.equal(block.dataset.passage, 'e:b1:b1');
  assert.equal(translated.closest('mark'), null, 'immutable source markup does not own the highlight color');
  await waitFor(() => assert.ok(block.querySelector('.vn-band[data-color="teal"]'), 'the existing Reader painter owns the current saved color'));
  let answer: Awaited<ReturnType<(typeof readers)[number]['annotate']>> | undefined;
  await act(async () => { answer = await readers.at(-1)?.annotate({ requestId: 'native-note', tool: 'add_note', quote: native.text, note: 'An agent must not overwrite this note.' }); });
  assert.equal(answer?.status, 'already_highlighted');
  assert.equal(answer?.id, original.id, 'the translated selection resolves to the existing user-owned annotation');
  fireEvent.click(screen.getByRole('button', { name: /Notes/ }));
  await screen.findByText('My personal note.');
  assert.equal(document.querySelector('.ft-notes'), null, 'a personal note is not a scientific footnote');
  const quote = screen.getByRole('button', { name: original.quote });
  assert.equal(quote.getAttribute('title'), null);
  assert.equal(screen.queryByRole('button', { name: /Actions for highlight/ }), null);
  fireEvent.contextMenu(quote, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Highlight actions' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy highlight' }));
  await waitFor(() => assert.deepEqual(writes, [native.text]));
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  quote.focus();
  fireEvent.keyDown(quote, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'e', metaKey: true });
  assert.ok(await screen.findByRole('button', { name: 'Delete highlight' }));
  assert.ok(screen.getByRole('button', { name: 'Copy text' }));
  fireEvent.keyDown(screen.getByRole('dialog', { name: 'Highlight actions' }), { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Highlight actions' }), null));
  await waitFor(() => assert.ok(document.activeElement === quote));
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const originalText = await screen.findByText(original.quote, { selector: 'p' });
  await waitFor(() => assert.ok(originalText.querySelector('.vn-band[data-color="teal"]')));
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  await screen.findByText(native.text);
  const { transaction } = await import(firestore) as { transaction: {
    removed: string[]; publish: (id: string, value: Omit<UserHighlight, 'id'>) => void;
  } };
  fireEvent.contextMenu(screen.getByRole('button', { name: original.quote }), { button: 2 });
  const remove = await screen.findByRole('menuitem', { name: 'Delete highlight' });
  const { id, ...fields } = original;
  act(() => transaction.publish(id, { ...fields, note: 'Edited while the menu was open.' }));
  fireEvent.click(remove);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'type' in item && item.type === 'error')));
  assert.deepEqual(transaction.removed, []);
  assert.ok(screen.getByText('Edited while the menu was open.'));
  toast.dismiss();
  fireEvent.click(screen.getByRole('button', { name: `Delete highlight “${original.quote}”` }));
  await waitFor(() => assert.deepEqual(transaction.removed, [id]));
  await waitFor(() => assert.ok(screen.queryByText('Edited while the menu was open.') === null, 'the note leaves with its card'));
});


test('Update Reader preserves the current passage during compilation and reveals only the updated ink', async t => {
  for (const keyboard of [false, true]) await t.test(keyboard ? 'keyboard' : 'pointer', async t => {
    setupMacReader(t);
    const { native, source } = setupNativeReader(t);
    source.revision = 'source:b2';
    const matchMedia = window.matchMedia.bind(window);
    t.mock.method(window, 'matchMedia', (query: string) => ({ ...matchMedia(query), matches: false }));
    layOutPassage(t);
    let finish = () => {};
    const compiling = new Promise<void>(resolve => { finish = resolve; });
    source.compile = async () => {
      await compiling;
      native.buildId = 'b2';
      native.text = 'El pasaje de la revisión guardada.';
    };
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
    const previous = await screen.findByText(native.text);
    const action = await screen.findByRole('button', { name: 'Update Reader' });
    action.focus();
    fireEvent.click(action, { detail: keyboard ? 0 : 1 });
    assert.ok(screen.getByRole('button', { name: 'Updating Reader…' }));
    assert.equal(previous.closest('[hidden], [inert]'), null);
    await act(async () => { finish(); });
    const next = await screen.findByText('El pasaje de la revisión guardada.');
    assert.equal(next.getAttribute('data-revision-reveal'), keyboard ? null : 'sweep');
    assert.equal(screen.getByText('native formatting').closest('[data-revision-reveal]'), null);
    await waitFor(() => assert.equal(screen.queryByRole('button', { name: /Updating Reader|Update Reader/ }), null));
    assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
    assert.ok(document.activeElement === screen.getByRole('button', { name: 'My version' }), 'focus returns to the visible version');
    assert.equal(screen.queryByRole('alert'), null);
  });
});

/** What the session offered for the test paper, as the Reader's notice is given it. */
const readerOfferHere = { kind: 'translation' as const, title: 'Translated passage', markdown: 'Un pasaje', stagingId: 'a'.repeat(64), readerText: 'available' as const,
  replyId: 'reply-1', chatId: 'c1', projectId: 'none', paperKey: 'YXJ4aXY6MjYxMS4wMDAwMQ', agent: 'claude' as const, status: 'asking' as const };

test('keyboard Add to Reader waits for native text and commits it without a revision animation', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  const session = readerAgentSession();
  session.readerOffer = { ...readerOfferHere, markdown: 'Translated passage', status: 'adding', withPointer: false };
  const reports: Parameters<AgentSessionValue['reportReaderChange']>[0][] = [];
  session.reportReaderChange = report => { reports.push(report); };
  layOutPassage(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  let release = () => {};
  native.documentGate = new Promise<void>(resolve => { release = resolve; });
  native.buildId = 'b2';
  native.text = 'El pasaje aceptado con el teclado.';
  native.publication = { changeId: 'change-2', kind: 'source', previousBuildId: 'b1', canUndo: true };
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  assert.equal(screen.queryByText(native.text), null);
  assert.equal(reports.length, 0, 'a successful native publication is not yet a visible Reader change');
  await act(async () => { release(); });
  const next = await screen.findByText(native.text);
  assert.equal(next.getAttribute('data-revision-reveal'), null);
  await waitFor(() => assert.ok(reports.some(report => report.changeId === 'change-2')));
});

test('a published version the Reader cannot read reaches the session, so the offer stops waiting', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  const session = readerAgentSession();
  session.readerOffer = { ...readerOfferHere, status: 'adding', buildId: 'b2', withPointer: true };
  const failures: Parameters<AgentSessionValue['reportReaderShowFailure']>[0][] = [];
  session.reportReaderShowFailure = failure => { failures.push(failure); };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  assert.deepEqual(failures, [], 'a build the Reader shows is no failure');
  native.documentError = new Error('The saved document cannot be read.');
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  assert.deepEqual(failures, [{ paperKey: 'YXJ4aXY6MjYxMS4wMDAwMQ', buildId: 'b2', error: 'The saved document cannot be read.' }]);
});

test('a standalone My version error keeps a focused retry in the Reader corner and can be dismissed', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.ready = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText('A passage for listening and reading.');
  native.ready = true;
  native.documentError = new Error('The saved document cannot be read.');
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  const failure = await screen.findByText(native.documentError.message);
  assert.ok(failure.closest('.le-reader-status [role="alert"]'));
  assert.equal(document.querySelector('.pdf-text-failed'), null);
  const retry = screen.getByRole('button', { name: 'Try again' });
  retry.focus();
  let release = () => {};
  native.documentGate = new Promise<void>(resolve => { release = resolve; });
  native.documentError = null;
  fireEvent.click(retry);
  await waitFor(() => assert.equal(retry.getAttribute('aria-busy'), 'true'));
  assert.equal(retry.textContent, 'Trying again…');
  assert.equal(document.activeElement, retry);
  await act(async () => { release(); });
  await screen.findByText(native.text);
  assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
  native.documentError = new Error('The new document cannot be read.');
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await screen.findByText(native.documentError.message);
  const dismiss = screen.getByRole('button', { name: 'Dismiss' });
  dismiss.focus();
  fireEvent.click(dismiss);
  assert.equal(screen.queryByText(native.documentError.message), null);
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'My version' }));
  assert.ok(screen.getByText(native.text));
});

test('an offer its chat does not show hangs from the Reader before there is a My version, and gives way to the card', async t => {
  await t.test('asked', async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    native.ready = false;
    const session = readerAgentSession({ id: 'c1', title: 'Translate the passage', messages: [
      { role: 'user', id: 'q1', at: '', text: 'Translate the passage' },
      { role: 'agent', id: 'reply-1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text: 'Un pasaje' }] },
    ] });
    session.readerOffer = readerOfferHere;
    const answers: string[] = [];
    session.answerReaderOffer = (replyId, choice, withPointer) => { answers.push(`${choice} ${replyId} ${withPointer ? 'pointer' : 'keys'}`); };
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
    await screen.findByText('A passage for listening and reading.');
    const sentence = await screen.findByText('Claude Code’s translation is ready.');
    assert.ok(sentence.closest('.le-reader-notice'));
    assert.equal(screen.queryByRole('button', { name: 'My version' }), null, 'the paper has no My version');
    fireEvent.click(screen.getByRole('button', { name: 'Add to Reader' }), { detail: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Keep in chat' }), { detail: 0 });
    assert.deepEqual(answers, ['reader reply-1 pointer', 'chat reply-1 keys']);
    // The panel opened on its chat beside the paper: its card asks there, and the notice goes.
    fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
    await screen.findByRole('group', { name: 'Translated passage' });
    assert.equal(screen.queryByText('Claude Code’s translation is ready.'), null);
  });
  await t.test('answered with the focus on it', async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    native.ready = false;
    const session = readerAgentSession();
    session.readerOffer = readerOfferHere;
    const { transition } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
    await screen.findByText('Claude Code’s translation is ready.');
    await screen.findByRole('region', { name: 'Paper text' });
    screen.getByRole('button', { name: 'Keep in chat' }).focus();
    // Kept in the chat, the notice goes; with no version switch to take the focus, the paper's text does.
    session.readerOffer = null;
    transition({ direction: 0, lateral: false, historyDirection: 0 });
    assert.equal(screen.queryByText('Claude Code’s translation is ready.'), null);
    assert.ok(document.activeElement === screen.getByRole('region', { name: 'Paper text' }), 'the paper text takes focus from the notice');
  });
  await t.test('being added', async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    native.ready = false;
    const session = readerAgentSession();
    session.readerOffer = { ...readerOfferHere, status: 'adding', stage: 'converting' };
    const cancels: string[] = [];
    session.cancelReaderOffer = (replyId) => { cancels.push(replyId); };
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
    // The notice names the session's stage, and its Cancel stops this offer's publication.
    const primary = await screen.findByRole('button', { name: 'Preparing Reader text…' });
    assert.equal(primary.getAttribute('aria-busy'), 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }), { detail: 1 });
    assert.deepEqual(cancels, ['reply-1']);
  });
  await t.test('not added', async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    native.ready = false;
    const session = readerAgentSession({ id: 'c2', title: 'Another chat', messages: [] });
    session.readerOffer = { ...readerOfferHere, projectId: 'thesis', status: 'failed', failure: { code: 'build_failed' } };
    const asked: string[] = [];
    session.showBeside = paperKey => { asked.push(`beside ${paperKey}`); };
    session.openChatIn = (projectId, threadId) => { asked.push(`open ${projectId} ${threadId}`); return Promise.resolve(); };
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
    assert.equal((await screen.findByRole('alert')).textContent, 'Claude Code’s translation could not be added. The paper did not compile with this change.');
    const stage = document.querySelector('.pdf-stage');
    assert.equal(stage?.hasAttribute('data-agent-open'), false);
    fireEvent.click(screen.getByRole('button', { name: 'Show in chat' }), { detail: 1 });
    assert.deepEqual(asked.slice(0, 2), ['beside YXJ4aXY6MjYxMS4wMDAwMQ', 'open thesis c1']);
    assert.equal(stage?.hasAttribute('data-agent-open'), true, 'the panel opens');
    await waitFor(() => assert.equal(document.activeElement, screen.getByRole('textbox', { name: 'Message to your agent' })));
  });
});

/** The live regions a screen reader hears `text` from: those outside every inert part of the page. */
const heard = (text: string) => screen.queryAllByText(text).filter(element => element.closest('[role="status"]') !== null && element.closest('[inert]') === null);
const rerendered = { direction: 0, lateral: false, historyDirection: 0 };

test('the open agent chat leaves a saved version’s failure and retry in the Reader alone', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession({ id: 'c1', title: 'Translate the passage', messages: [
    { role: 'user', id: 'q1', at: '', text: 'Translate the passage' },
    { role: 'agent', id: 'reply-1', at: '', agent: 'claude', status: 'completed', parts: [{ type: 'text', text: 'Un pasaje' }] },
  ] });
  const failure = { ...readerOfferHere, status: 'failed' as const, failure: { code: 'not_shown' as const }, buildId: 'b1' };
  session.readerOffer = failure;
  const failures: string[] = [];
  session.reportReaderShowFailure = ({ buildId, error }) => { failures.push(buildId + ' ' + error); };
  const { transition } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText('A passage for listening and reading.');
  fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
  await screen.findByRole('textbox', { name: 'Message to your agent' });
  native.ready = true;
  native.documentError = new Error('Unreadable version.');
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await waitFor(() => assert.deepEqual(failures, ['b1 Unreadable version.']));
  assert.ok(!screen.queryByRole('group', { name: 'Translated passage' }));
  assert.equal(document.querySelector('.pdf-text-failed'), null);
  assert.equal(screen.queryByText('Unreadable version.'), null);
  const retry = screen.getByRole('button', { name: 'Try again' });
  assert.ok(retry.closest('.pdf-stage[data-agent-open] .le-reader-status'));
  retry.focus();
  session.answerReaderOffer = (replyId, choice) => {
    assert.equal(replyId, 'reply-1');
    session.readerOffer = choice === 'reader' ? { ...failure, status: 'adding', stage: 'showing' } : null;
  };
  fireEvent.click(retry);
  transition(rerendered);
  assert.equal(retry.getAttribute('aria-busy'), 'true');
  assert.equal(document.activeElement, retry);
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await waitFor(() => assert.deepEqual(failures, ['b1 Unreadable version.', 'b1 Unreadable version.']));
  session.readerOffer = failure;
  transition(rerendered);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  transition(rerendered);
  assert.equal(document.querySelector('.le-reader-notice'), null, 'the underlying error stays dismissed');
});

test('an offer asked in the Reader is announced by the Reader when the panel is closed', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession();
  session.readerOffer = readerOfferHere;
  const shown: string[] = [];
  session.readerOfferShown = (replyId, where) => { shown.push(`${where} ${replyId}`); };
  const { transition } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  const sentence = await screen.findByText('Claude Code’s translation is ready.');
  assert.equal(sentence.closest('[role="status"], [role="alert"], [aria-live]') === null, true, 'the notice shows the question; the session’s sentence is the one heard');
  // The notice on screen tells the session it shows the offer, which then says so.
  await waitFor(() => assert.deepEqual(shown, ['notice reply-1']));

  // The panel is closed, so its own live region is out of reach: the Reader says it, once.
  const asked = 'Claude Code finished a translation for the Reader. Add to Reader or Keep in chat, in the Reader.';
  session.announcement = { text: asked, n: 1, inReader: readerOfferHere.paperKey };
  transition(rerendered);
  const spoken = heard(asked);
  assert.equal(spoken.length, 1);
  assert.ok(spoken[0].closest('.visually-hidden'));
  assert.equal(spoken[0].closest('#viewer-agent') === null, true, 'not the panel’s');

  // With the panel open, the panel says what comes next, even what concerns this Reader, and the
  // Reader says nothing of it; closed again, neither repeats it.
  fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
  const added = 'Claude Code’s translation is in the Reader, in My version.';
  session.announcement = { text: added, n: 2, inReader: readerOfferHere.paperKey };
  transition(rerendered);
  const said = heard(added);
  assert.equal(said.length, 1);
  assert.ok(said[0].closest('#viewer-agent'));
  assert.equal(heard(asked).length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
  transition(rerendered);
  assert.equal(heard(added).length, 0);
});

test('a parked viewer\'s region carries no announcement text', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession();
  const shown: string[] = [];
  session.readerOfferShown = (replyId, where) => { shown.push(`${where} ${replyId}`); };
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  t.after(() => { window.history.replaceState(null, '', '/'); });
  let uncover: (() => void) | undefined;
  const { transition, closeReader } = await renderOriginalPaper(t, undefined, undefined, {
    direction: 1, editorAccount: 'reader', agentSession: session, onPark: (unpark) => { uncover = unpark; return true; },
  });
  await screen.findByText('A passage for listening and reading.');
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  const still = { direction: 1, lateral: false, historyDirection: 1 };

  // A page opened from the Reader parks it. The answer ends meanwhile, and a version is added.
  window.history.pushState({ key: 'institution', idx: 1, usr: { fromReader: true } }, '', '/explorer/institution/I99001');
  closeReader();
  await waitFor(() => assert.ok(uncover, 'parked'));
  session.readerOffer = readerOfferHere;
  const added = 'Claude Code’s translation is in the Reader, in My version.';
  session.announcement = { text: added, n: 1, inReader: readerOfferHere.paperKey };
  transition(still);
  await new Promise(resolve => setTimeout(resolve, 50));
  const inReader = (text: string) => screen.queryAllByText(text).filter(element => element.closest('#viewer-agent') === null);
  assert.equal(inReader(added).length, 0, 'the parked Reader’s region is given nothing to say');
  assert.deepEqual(shown, [], 'a parked Reader shows no offer, so it tells the session of none');

  // Back on screen, its notice shows the offer and says so; what was said while it was parked stays unsaid.
  window.history.replaceState({ key: 'feed', idx: 0, usr: null }, '', '/feed');
  act(() => uncover?.());
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  await waitFor(() => assert.deepEqual(shown, ['notice reply-1']));
  assert.equal(inReader(added).length, 0);
  const asked = 'Claude Code finished a translation for the Reader. Add to Reader or Keep in chat, in the Reader.';
  session.announcement = { text: asked, n: 2, inReader: readerOfferHere.paperKey };
  transition(still);
  assert.equal(heard(asked).length, 1);
});

test('adding from the Reader\'s notice is announced', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession();
  session.readerOffer = { ...readerOfferHere, status: 'adding' };
  const { transition } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByRole('button', { name: 'Adding…' });

  // Shown by the Reader, the offer and its notice go; the Reader still says where the version is.
  const added = 'Claude Code’s translation is in the Reader, in My version.';
  session.readerOffer = null;
  session.announcement = { text: added, n: 1, inReader: readerOfferHere.paperKey };
  transition(rerendered);
  assert.equal(screen.queryByRole('button', { name: 'Adding…' }), null);
  const spoken = heard(added);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].closest('#viewer-agent') === null, true, 'not the panel’s');

  // Said for another paper's Reader, it is not said here.
  session.announcement = { text: added, n: 2, inReader: 'ZG9pOjEwLjEwMDAvYg' };
  transition(rerendered);
  assert.equal(heard(added).length, 0);
});

test('the offer notice hands focus to a visible control when it leaves in the PDF view', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.ready = false;
  const session = readerAgentSession();
  session.readerOffer = readerOfferHere;
  const answers: string[] = [];
  session.answerReaderOffer = (replyId, choice) => { answers.push(`${choice} ${replyId}`); };
  const { transition } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText('A passage for listening and reading.');
  // The original's PDF over its text, which is out of reach under it.
  fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
  assert.equal(document.querySelector<HTMLElement>('.ft-scroll')?.getAttribute('aria-hidden'), 'true');
  const keep = await screen.findByRole('button', { name: 'Keep in chat' });
  keep.focus();
  fireEvent.click(keep, { detail: 0 });
  assert.deepEqual(answers, ['chat reply-1']);
  // Kept in the chat, the offer goes from the session, and the notice with it.
  session.readerOffer = null;
  transition({ direction: 0, lateral: false, historyDirection: 0 });
  assert.equal(screen.queryByRole('button', { name: 'Keep in chat' }), null);
  assertVisibleViewerFocus();
});

test('Go to change from Original shows the version switch before landing on the edited passage', async t => {
  for (const withPointer of [true, false]) await t.test(withPointer ? 'pointer' : 'keyboard', async t => {
    setupMacReader(t);
    const { native } = setupNativeReader(t);
    const { onOriginal, onEdited } = layOutVersionLabels(t);
    native.publication = { changeId: 'published-edit', kind: 'source', previousBuildId: null, canUndo: true };
    const session = readerAgentSession();
    const binding: { current: Parameters<AgentSessionValue['attachReaderChanges']>[0] | null } = { current: null };
    session.attachReaderChanges = next => { binding.current = next; return () => { binding.current = null; }; };
    const matchMedia = window.matchMedia.bind(window);
    t.mock.method(window, 'matchMedia', (query: string) => ({ ...matchMedia(query), matches: false }));
    layOutPassage(t, 300);
    await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
    await screen.findByText(native.text);
    fireEvent.click(screen.getByRole('button', { name: 'Original' }), { detail: 0 });
    const original = await screen.findByText('A passage for listening and reading.');
    const chip = screen.getByRole('group', { name: 'Which version' }).querySelector<HTMLElement>('.pdf-version-chip')!;
    assert.equal(chip.style.transform, onOriginal);
    const reader = binding.current;
    assert.ok(reader);
    let resume = () => {};
    native.documentGate = new Promise<void>(resolve => { resume = resolve; });
    let cancelled: Promise<string | null> | undefined;
    await act(async () => { cancelled = reader.reveal('published-edit', withPointer); });
    const outside = screen.getByRole('button', { name: 'Listen' });
    outside.focus();
    fireEvent.keyDown(outside, { key: 'Tab' });
    await act(async () => { resume(); });
    assert.equal(await cancelled, null);
    assert.equal(document.activeElement, outside);
    assert.ok(original.isConnected);
    assert.equal(chip.style.transform, onOriginal);
    let release = () => {};
    native.documentGate = new Promise<void>(resolve => { release = resolve; });
    let landing: Promise<string | null> | undefined;
    await act(async () => { landing = reader.reveal('published-edit', withPointer); });
    assert.ok(original.isConnected);
    assert.equal(chip.style.transform, onOriginal);
    const withPassage = chipAsTextArrives(t, chip, native.text);
    await act(async () => { release(); });
    const passage = await screen.findByText(native.text);
    assert.equal(passage.getAttribute('data-revision-reveal'), withPointer ? 'fade' : null);
    assert.equal(withPassage(), withPointer ? onOriginal : onEdited);
    await waitFor(() => assert.equal(chip.style.transform, onEdited));
    assert.equal(await landing, null);
    assert.equal(document.activeElement, passage);
    assert.equal(passage.hasAttribute('data-landed'), withPointer);
    native.documentError = new Error('The displayed build should not be read again.');
    let repeated: Promise<string | null> | undefined;
    await act(async () => { repeated = reader.reveal('published-edit', false); });
    assert.equal(await repeated, null);
    assert.equal(document.activeElement, passage);
    assert.equal(screen.queryByRole('alert'), null);
  });
});

test('Go to change opens a translated abstract hidden by the reading preference and focuses its passage', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.abstract = 'Este resumen se ha traducido.';
  native.publication = { changeId: 'translated-abstract', kind: 'source', previousBuildId: null, canUndo: true };
  const session = readerAgentSession();
  const binding: { current: Parameters<AgentSessionValue['attachReaderChanges']>[0] | null } = { current: null };
  session.attachReaderChanges = next => { binding.current = next; return () => { binding.current = null; }; };
  const changes: string[] = [];
  session.reportReaderChange = change => { changes.push(change.changeId); };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  await waitFor(() => assert.ok(changes.includes('translated-abstract')));
  assert.equal(screen.queryByText(native.abstract), null);
  const handlers = binding.current;
  assert.ok(handlers);
  let revealed: Promise<string | null> | undefined;
  await act(async () => { revealed = handlers.reveal('translated-abstract', false); });
  assert.equal(await revealed, null);
  assert.equal(document.activeElement?.textContent?.trim(), native.abstract);
  assert.equal(window.localStorage.getItem('papertok_reader_show_abstract'), null);
});

test('source Undo from Listen restores Original and removes the discarded My version', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.publication = { changeId: 'change-1', kind: 'source', previousBuildId: null, canUndo: true };
  const session = readerAgentSession();
  const binding: { current: Parameters<AgentSessionValue['attachReaderChanges']>[0] | null } = { current: null };
  session.attachReaderChanges = next => { binding.current = next; return () => { if (binding.current === next) binding.current = null; }; };
  const reports: Parameters<AgentSessionValue['reportReaderChange']>[0][] = [];
  session.reportReaderChange = report => { reports.push(report); };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: session });
  await screen.findByText(native.text);
  await waitFor(() => assert.ok(reports.some(report => report.changeId === 'change-1')));
  fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
  await waitFor(() => assert.ok(document.querySelector('.rd-podcast')));
  const active = binding.current;
  assert.ok(active);
  await act(async () => { assert.deepEqual(await active.undo('change-1', false), { undone: true }); });
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('button', { name: 'My version' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Paper' }));
  await screen.findByText('A passage for listening and reading.');
});

test('a later saved source change reaches Reader after annotation Undo was superseded', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', agentSession: readerAgentSession(), annotationUndo: 'superseded' });
  const previous = native.text;
  await screen.findByText(previous);
  native.buildId = 'after-supersession';
  native.text = 'A newer saved source change after the superseded undo.';
  act(() => emit('editor-project-changed', { sourceWrite: true }));
  const updated = await screen.findByText(native.text, {}, { timeout: 2000 });
  assert.ok(updated.closest('[data-passage]'));
  assert.equal(screen.queryByText(previous), null);
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
});

/** The version switch's labels laid out: Original 60px wide at 4px, My version 80px wide at 68px. */
function layOutVersionLabels(t: TestContext) {
  const labels: Record<string, { left: number; width: number }> = { original: { left: 4, width: 60 }, edited: { left: 68, width: 80 } };
  t.mock.getter(HTMLElement.prototype, 'offsetWidth', function (this: HTMLElement) { return labels[this.dataset.version ?? '']?.width ?? 0; });
  t.mock.getter(HTMLElement.prototype, 'offsetLeft', function (this: HTMLElement) { return labels[this.dataset.version ?? '']?.left ?? 0; });
  return { onOriginal: 'translateX(4px) scaleX(0.6)', onEdited: 'translateX(68px) scaleX(0.8)' };
}

/**
 * Where the version chip is as `text` enters the page. Mutations are delivered before the next frame
 * or timer, while a test that awaits the text can resume after the frames that slide the chip.
 */
function chipAsTextArrives(t: TestContext, chip: HTMLElement, text: string) {
  assert.equal(screen.queryByText(text), null);
  let place: string | null = null;
  const observer = new MutationObserver(() => {
    if (!screen.queryByText(text)) return;
    place = chip.style.transform;
    observer.disconnect();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  t.after(() => observer.disconnect());
  return () => place;
}

test('the version chip stays on Original until a first version’s text is painted, slides after a click and moves with the text from the keyboard', async t => {
  setupMacReader(t);
  const matchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (query: string) => ({ ...matchMedia(query), matches: false }));
  const { native, emit } = setupNativeReader(t);
  native.ready = false;
  const { onOriginal, onEdited } = layOutVersionLabels(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  await screen.findByText('A passage for listening and reading.');
  let release = () => {};
  native.documentGate = new Promise<void>((resolve) => { release = resolve; });
  native.ready = true;
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  const chip = (await screen.findByRole('group', { name: 'Which version' })).querySelector<HTMLElement>('.pdf-version-chip');
  assert.ok(chip);
  assert.equal(chip.style.transform, onOriginal, 'the switch appears with its chip on Original, whose text is on screen');
  const withEdited = chipAsTextArrives(t, chip, native.text);
  await act(async () => { release(); });
  await screen.findByText(native.text);
  assert.equal(withEdited(), onOriginal, 'the chip waits for the new text’s first painted frame');
  await waitFor(() => assert.equal(chip.style.transform, onEdited));
  const withOriginal = chipAsTextArrives(t, chip, 'A passage for listening and reading.');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }), { detail: 1 });
  await screen.findByText('A passage for listening and reading.');
  assert.equal(withOriginal(), onEdited, 'a click slides it from the first painted frame');
  await waitFor(() => assert.equal(chip.style.transform, onOriginal));
  const withKey = chipAsTextArrives(t, chip, native.text);
  fireEvent.click(screen.getByRole('button', { name: 'My version' }), { detail: 0 });
  await screen.findByText(native.text);
  assert.equal(withKey(), onEdited, 'a key places it with the text');
});

test('a paper reopened on My version places the version chip there without sliding', async t => {
  setupMacReader(t);
  setupNativeReader(t);
  const { onEdited } = layOutVersionLabels(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader' });
  const chip = (await screen.findByRole('group', { name: 'Which version' })).querySelector<HTMLElement>('.pdf-version-chip');
  assert.equal(chip?.style.transform, onEdited);
});

const pdfOnlyNotice = () => toast.getToasts().find(shown => 'title' in shown && shown.title === 'My version is shown as a PDF.'
  && shown.description === 'Reader text is unavailable.');

test('a PDF-only My version shows its PDF and no Text switch', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  const pages = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(pages.closest('[hidden], [inert]'), null, 'its PDF is on screen without choosing PDF');
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('group', { name: 'Paper view' }), null, 'there is no text to switch to');
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null);
  assert.equal(screen.queryByRole('navigation', { name: 'Contents' }), null, 'no outline without text');
  assert.equal(screen.queryByRole('button', { name: 'Notes' }), null, 'no notes without text');
  assert.equal(screen.queryByRole('document', { name: 'PDF: A paper' }), null, 'the Original’s PDF is not shown as My version');
  assert.ok(pdfOnlyNotice());
});

test('beside My version shown as a PDF the agent is given the Original\'s text, and told which it is', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  const session = readerAgentSession();
  const turns: (AgentTurnPaper | null)[] = [];
  session.send = (_prompt, paper) => turns.push(paper);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready', agentSession: session });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  fireEvent.click(screen.getByRole('button', { name: 'Agent chat' }));
  const input = await screen.findByRole('textbox', { name: 'Message to your agent' });
  fireEvent.change(input, { target: { value: 'What did my edit change?' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  assert.equal(turns[0]?.displayedContent, 'edited-pdf');
  assert.equal(turns[0]?.file.fullText, true);
  assert.ok(turns[0]?.file.markdown.includes('A passage for listening and reading.'));
});

test('a change shown as a PDF is confirmed to the chat once its PDF is read', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  native.publication = { changeId: 'change-1', kind: 'source', canUndo: true };
  const session = readerAgentSession();
  const reports: Parameters<AgentSessionValue['reportReaderChange']>[0][] = [];
  session.reportReaderChange = report => { reports.push(report); };
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready', agentSession: session });
  await waitFor(() => assert.ok(pdfOnlyNotice()));
  await waitFor(() => assert.ok(reports.length > 0));
  assert.ok(reports.every(report => report.changeId === 'change-1' && report.pdfOnly === true));
});

test('the Original\'s text is never shown as My version', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByText('A passage for listening and reading.'), null);
  assert.equal(document.querySelector('.ft-scroll'), null, 'no article is mounted, hidden or not');
});

test('the notice of My version shown as a PDF, once it has left, is not said again after a visit to Original', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  render(createElement(Toaster, { position: 'top-right' }));
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  const stack = (await screen.findByText('My version is shown as a PDF.')).closest<HTMLElement>('[data-sonner-toaster]');
  assert.ok(stack);
  fireEvent.mouseEnter(stack);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fireEvent.mouseLeave(stack);
  act(() => { t.mock.timers.tick(60_000); });
  act(() => { t.mock.timers.tick(60_000); });
  t.mock.timers.reset();
  assert.equal(pdfOnlyNotice(), undefined, 'it has left');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByRole('region', { name: 'Paper text' });
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(pdfOnlyNotice(), undefined);
});

test('switching to Original brings its text back', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.equal(text.closest('[hidden]'), null);
  assert.ok(within(text).getByText('A passage for listening and reading.'));
  assert.equal(screen.getByRole('button', { name: 'Text' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('document', { name: 'PDF: A paper: My version' }), null);
  assert.equal(pdfOnlyNotice(), undefined);
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(pages.closest('[hidden], [inert]'), null);
  assert.equal(screen.queryByRole('button', { name: 'Text' }), null);
  // Once read, the Original's text stays laid out under the PDF: it is not My version's text.
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null, 'no text is offered as My version');
  assert.ok(text.isConnected);
  assert.ok(text.closest('[data-under-pdf][aria-hidden="true"]'), 'the Original’s text is out of sight and out of reach');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  assert.equal(await screen.findByRole('region', { name: 'Paper text' }), text, 'the same article, not mounted again');
  assert.equal(screen.getByRole('button', { name: 'Original' }).getAttribute('aria-pressed'), 'true');
});

test('Listen says why it is unavailable', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  const listen = screen.getByRole('button', { name: 'Listen' });
  assert.equal(listen.getAttribute('aria-disabled'), 'true');
  assert.equal(listen.getAttribute('aria-description'), 'This version has no Reader text to read aloud.');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-description'), null, 'the Original’s text can be read aloud');
});

test('focus survives the Text switch going', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByText(native.text);
  const textView = screen.getByRole('button', { name: 'Text' });
  textView.focus();
  assert.equal(document.activeElement, textView);
  // The editor's Open in Reader shows a build whose template no longer converts.
  native.buildId = 'b2';
  native.textAvailable = false;
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(screen.queryByRole('button', { name: 'Text' }), null);
  assertVisibleViewerFocus();
});

test('an edit that stops the paper converting shows My version as its PDF, not as unreadable', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByText(native.text);
  native.buildId = 'b2';
  native.textAvailable = false;
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(pages.closest('[hidden], [inert]'), null);
  assert.ok(pdfOnlyNotice());
  assert.equal(screen.queryByText(/could not be read/), null);
  assert.equal(screen.queryByText(native.text), null, 'the earlier version’s text does not stay as My version');
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
});

test('Undo of notes on a paper without Reader text reopens My version as its PDF', async t => {
  setupMacReader(t);
  const { native, source } = setupNativeReader(t);
  native.textAvailable = false;
  const { annotationUndoGiven } = await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready', annotationUndo: 'rebuild' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  // The notes are restored and confirmed (use-reader-annotation-undo.test.ts); the viewer compiles them.
  source.compile = async () => { native.buildId = 'b2'; };
  const given = annotationUndoGiven?.current;
  assert.ok(given?.scope && given.savedSnapshot, 'the viewer gives its notes to Undo');
  await act(async () => {
    await given.rebuild({ scope: given.scope!, snapshot: given.savedSnapshot!, signal: new AbortController().signal, previousBuildId: 'b1', withPointer: false });
  });
  await waitFor(() => assert.deepEqual(native.pdfReads.at(-1), 'b2'));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(pages.closest('[hidden], [inert]'), null);
  assert.equal(screen.getByRole('button', { name: 'My version' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByText('This template has no Reader text.'), null);
});

test('a version without Reader text chosen from Listen leaves the Original on its text', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  await screen.findByText('A passage for listening and reading.');
  fireEvent.click(screen.getByRole('button', { name: 'Listen' }));
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-pressed'), 'true');
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  const pages = await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  await waitFor(() => assert.equal(pages.closest('[hidden], [inert]'), null, 'the PDF takes the place Listen had'));
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const text = await screen.findByRole('region', { name: 'Paper text' });
  assert.equal(screen.getByRole('button', { name: 'Paper' }).getAttribute('aria-pressed'), 'true', 'Listen does not come back by itself');
  assert.equal(screen.getByRole('button', { name: 'Listen' }).getAttribute('aria-pressed'), 'false');
  assert.equal(text.closest('[hidden]'), null);
  assert.equal(text.getAttribute('aria-hidden'), null, 'the text is read, not covered by Listen');
});

function renderStackedPassages(t: TestContext) {
  // Each passage is 100px tall, stacked from the top of the text and moved by its scroll.
  const bounds = HTMLElement.prototype.getBoundingClientRect;
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>('.ft-scroll');
    if (this === scroller) return new window.DOMRect(0, 0, 500, 700);
    if (scroller && this.matches('[data-passage]')) {
      const index = [...scroller.querySelectorAll('[data-passage]')].indexOf(this);
      return new window.DOMRect(0, index * 100 - scroller.scrollTop, 500, 100);
    }
    return bounds.call(this);
  });
  const paragraphs = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh'].map(word => `<p class="ltx_p">The ${word.toLowerCase()} paragraph of the published text.</p>`).join('');
  return renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready',
    fullText: `<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2>${paragraphs}</section></article></body></html>` });
}

test('the Original is read from the same passage after a My version without Reader text', async t => {
  setupMacReader(t);
  const { native } = setupNativeReader(t);
  native.textAvailable = false;
  await renderStackedPassages(t);
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const text = await screen.findByRole('region', { name: 'Paper text' });
  text.scrollTop = 450;
  const read = screen.getByText('The fourth paragraph of the published text.').closest<HTMLElement>('[data-passage]')!;
  const place = read.getBoundingClientRect().top;
  assert.ok(place < 8 && place + 100 > 8, 'the passage read is the one at the top of the text');
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const back = await screen.findByRole('region', { name: 'Paper text' });
  assert.equal(back, text, 'the text was kept under the PDF, not mounted again');
  const again = within(back).getByText('The fourth paragraph of the published text.').closest<HTMLElement>('[data-passage]')!;
  assert.equal(again.getBoundingClientRect().top, place, 'the same passage is at the same place');
});

test('the place read in the Original is not given to another version\'s text', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.textAvailable = false;
  await renderStackedPassages(t);
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  fireEvent.click(screen.getByRole('button', { name: 'Original' }));
  const text = await screen.findByRole('region', { name: 'Paper text' });
  text.scrollTop = 450;
  // Back under My version, shown as its PDF: the Original's text goes under it, and its place is kept for it.
  fireEvent.click(screen.getByRole('button', { name: 'My version' }));
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  // A new build of My version has Reader text: another document, which opens at its own top.
  native.textAvailable = true;
  native.buildId = 'b2';
  native.text = 'The text of a later build of My version.';
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await screen.findByText(native.text);
  assert.equal(screen.getByRole('region', { name: 'Paper text' }).scrollTop, 0);
});

test('focus in the text survives the text going', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByText(native.text);
  const text = screen.getByRole('region', { name: 'Paper text' });
  text.focus();
  assert.equal(document.activeElement, text);
  // The editor's Open in Reader shows a build whose template no longer converts.
  native.buildId = 'b2';
  native.textAvailable = false;
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  assert.equal(screen.queryByRole('region', { name: 'Paper text' }), null);
  assertVisibleViewerFocus();
});

test('when Reader text replaces a PDF-only view, focus leaves zoom for My version', async t => {
  setupMacReader(t);
  const { native, emit } = setupNativeReader(t);
  native.textAvailable = false;
  await renderOriginalPaper(t, undefined, undefined, { editorAccount: 'reader', pdf: 'ready' });
  await screen.findByRole('document', { name: 'PDF: A paper: My version' });
  const zoom = within(await screen.findByRole('group', { name: 'PDF zoom' })).getByRole('button', { name: 'Zoom in' });
  zoom.focus();
  assert.ok(document.activeElement === zoom);
  // A later version has Reader text, so the PDF and its controls go.
  native.buildId = 'b2';
  native.textAvailable = true;
  await act(async () => emit('editor-reader-opened', { buildId: 'b2' }));
  await screen.findByText(native.text);
  await waitFor(() => assert.ok(document.activeElement === screen.getByRole('button', { name: 'My version' })));
});

for (const desktop of [false, true]) {
  test(`DOI-only fallback link names ${desktop ? 'your browser on desktop' : 'a new tab on web'}`, async t => {
    if (desktop) setupMacReader(t);
    const paper = paperLegacyAdapter({
      id: desktop ? 'W99011' : 'W99010',
      title: 'Closed paper',
      doi: '10.1234/closed-example',
      authors: ['Ada Example'],
      abstract: 'An abstract.',
    });
    await renderOriginalPaper(t, undefined, undefined, { paper, fullText: '' });
    assert.ok(await screen.findByText('No open-access PDF is available.'));
    const link = screen.getByRole('link', {
      name: desktop ? 'Open original source in your browser →' : 'Open original source in a new tab →',
    });
    assert.equal(link.getAttribute('href'), 'https://doi.org/10.1234/closed-example');
  });
}
