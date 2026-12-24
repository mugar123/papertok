import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

const holdLongerThanLongPress = () => new Promise(resolve => setTimeout(resolve, 650));

test('while the account’s likes and saves load, Like and Save wait and ignore presses, the double tap and the hold; then they act', async t => {
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, close } = await loadPaperCard();
  const worker = stubWorker();
  t.after(async () => { cleanup(); worker.stop(); await close(); });
  const paper = paperLegacyAdapter({ id: '2611.00020', title: 'A saved paper' });
  const calls: string[] = [];
  const tree = (marksUnknown: boolean) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, institution: null } },
      createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(LanguageProvider, null,
            createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              // Saved and liked in storage, which the screen does not know yet.
              createElement(PaperCard, {
                paper, analyticsSurface: 'search', isLiked: false, isSaved: false, marksUnknown,
                onLike: () => { calls.push('like'); },
                onSaveToList: () => { calls.push('save'); },
                onPickList: () => { calls.push('pick'); },
              })))))));
  const view = render(tree(true));
  const like = () => document.querySelector('.pc-side-btn--like')!;
  const save = () => document.querySelector('.pc-side-btn--bookmark')!;
  const card = () => document.querySelector('.pc')!;
  const hold = async () => {
    fireEvent.pointerDown(save(), { pointerType: 'touch', clientX: 10, clientY: 10 });
    await act(holdLongerThanLongPress);
    fireEvent.pointerUp(save(), { pointerType: 'touch', clientX: 10, clientY: 10 });
    // The click that ends the hold, which is not a tap.
    fireEvent.click(save());
  };
  const doubleTap = () => { fireEvent.click(card()); fireEvent.click(card()); };
  // A tap as a browser delivers it, which is what tells a tap from the end of a hold.
  const tap = (control: Element) => {
    fireEvent.pointerDown(control, { pointerType: 'mouse' });
    fireEvent.pointerUp(control, { pointerType: 'mouse' });
    fireEvent.click(control);
  };

  // The first render, while the marks load.
  for (const control of [like(), save()]) {
    assert.equal(control.getAttribute('aria-disabled'), 'true');
    assert.equal(control.getAttribute('aria-busy'), 'true');
  }
  tap(like());
  tap(save());
  doubleTap();
  await hold();
  assert.deepEqual(calls, [], 'nothing acts on a state that is not known');

  // The wait has ended (the profile applied, failed or ran out of time):
  // the controls act on what they show, with nothing left in their way.
  view.rerender(tree(false));
  for (const control of [like(), save()]) {
    assert.equal(control.getAttribute('aria-disabled'), null);
    assert.equal(control.getAttribute('aria-busy'), null);
  }
  tap(save());
  doubleTap();
  await hold();
  assert.deepEqual(calls, ['save', 'like', 'pick']);
});

test('a hold made during the wait leaves the next key press on Save to act once the wait has ended', async t => {
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, close } = await loadPaperCard();
  const worker = stubWorker();
  t.after(async () => { cleanup(); worker.stop(); await close(); });
  const paper = paperLegacyAdapter({ id: '2611.00021', title: 'A paper' });
  const calls: string[] = [];
  const tree = (marksUnknown: boolean) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, institution: null } },
      createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(LanguageProvider, null,
            createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              createElement(PaperCard, {
                paper, analyticsSurface: 'search', isSaved: false, marksUnknown,
                onSaveToList: () => { calls.push('save'); },
                onPickList: () => { calls.push('pick'); },
              })))))));
  const view = render(tree(true));
  const save = () => document.querySelector('.pc-side-btn--bookmark')!;
  fireEvent.pointerDown(save(), { pointerType: 'touch', clientX: 10, clientY: 10 });
  await act(holdLongerThanLongPress);
  fireEvent.pointerUp(save(), { pointerType: 'touch', clientX: 10, clientY: 10 });
  fireEvent.click(save());

  view.rerender(tree(false));
  // Enter or Space on the focused button: a click with no pointer before it.
  fireEvent.click(save());
  assert.deepEqual(calls, ['save']);
});

test('the paper’s options leave out Mark as read while the marks load, and offer it once they have', async t => {
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, close } = await loadPaperCard();
  const worker = stubWorker();
  t.after(async () => { cleanup(); worker.stop(); await close(); });
  const paper = paperLegacyAdapter({ id: '2611.00022', title: 'A paper' });
  const tree = (marksUnknown: boolean) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, institution: null } },
      createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(LanguageProvider, null,
            createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              createElement(PaperCard, { paper, analyticsSurface: 'search', isRead: false, marksUnknown })))))));
  const view = render(tree(true));
  const readAction = () => document.querySelector('[data-action="read"]');
  await act(async () => { fireEvent.click(document.querySelector('.pc-side-btn--more')!); });
  assert.ok(document.querySelector('[data-action="about"]'), 'the options are open');
  // Compared as presence: a failing comparison of a DOM node would print the whole node.
  assert.equal(Boolean(readAction()), false);

  view.rerender(tree(false));
  assert.equal(readAction()?.textContent?.includes('Mark as read'), true);
});
