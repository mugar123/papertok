import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, StrictMode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesktopNavigationContext } from '../context/desktop-navigation-context.ts';
import { DesktopNavigation, DesktopOverlayTarget } from '../utils/desktop-navigation.ts';
import { useOverlayHistory, useOverlayState } from './use-overlay-history.ts';

test('Back before a restored overlay registers closes it without adding history or losing Forward', async t => {
  window.history.replaceState({ idx: 0, key: 'overlay-origin' }, '', '/explorer/institution/I1');
  const navigation = new DesktopNavigation(window.history);
  const disconnect = navigation.connect();
  navigation.route('overlay-origin', '/explorer/institution/I1', 'POP', true);
  window.addEventListener('popstate', navigation.pop, true);
  const target = new DesktopOverlayTarget<string>();
  function Owner() {
    const [paper, show, reopen] = useOverlayState(target);
    useOverlayHistory(paper !== null, () => show(null), 'pdf', reopen);
    return createElement('div', null,
      createElement('button', { onClick: () => show('Original paper') }, 'Open reader'),
      createElement('button', { onClick: () => show(null) }, 'Close reader'),
      createElement('output', null, paper ?? 'Closed'));
  }
  render(createElement(StrictMode, null, createElement(BrowserRouter, null,
    createElement(DesktopNavigationContext.Provider, { value: navigation }, createElement(Owner)))));
  t.after(() => {
    cleanup();
    window.removeEventListener('popstate', navigation.pop, true);
    disconnect();
  });
  fireEvent.click(screen.getByRole('button', { name: 'Open reader' }));
  await waitFor(() => assert.equal(window.history.state.idx, 1, 'StrictMode records one opening'));
  fireEvent.click(screen.getByRole('button', { name: 'Close reader' }));
  await waitFor(() => assert.equal(window.history.state.idx, 0));

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  const request = t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  const cancel = t.mock.method(globalThis, 'cancelAnimationFrame', (frame: number) => { frames.delete(frame); });
  act(() => { window.history.forward(); });
  await screen.findByText('Original paper');
  assert.equal(window.history.state.idx, 1);
  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.history.state.idx, 0));
  request.mock.restore();
  cancel.mock.restore();
  act(() => { for (const callback of frames.values()) callback(performance.now()); });
  assert.equal(window.history.state.idx, 0, 'the abandoned registration must not push another entry');
  assert.ok(screen.getByText('Closed'));

  act(() => { window.history.forward(); });
  await screen.findByText('Original paper');
  await waitFor(() => assert.equal(navigation.isRestoringLayer('pdf'), false));
  assert.equal(window.history.state.idx, 1, 'the original Forward entry survives');
});
