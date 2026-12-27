import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useRef } from 'react';
import { createPortal } from 'react-dom';
import { fireEvent, render } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { PageLeavingProvider } from '../../hooks/use-page-arrival.ts';
import { runPaperShortcut, usePaperShortcuts } from './paper-shortcuts.ts';

function papers(t: TestContext) {
  mockDesktop(() => null);
  const root = document.body.appendChild(document.createElement('main'));
  const calls: string[] = [];
  function paper(name: string, parent: HTMLElement, layer: string) {
    const slot = parent.appendChild(document.createElement('div'));
    slot.className = layer;
    const owner = slot.appendChild(document.createElement('article'));
    owner.tabIndex = 0;
    const onKey = (event: KeyboardEvent) => runPaperShortcut(event, owner, { organize: () => { calls.push(name); } });
    window.addEventListener('keydown', onKey);
    t.after(() => window.removeEventListener('keydown', onKey));
    return owner;
  }
  t.after(() => {
    root.remove();
    delete document.documentElement.dataset.sidebar;
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const organize = (node: HTMLElement) => fireEvent.keyDown(node, { key: 'S', metaKey: true, shiftKey: true });
  return { root, paper, calls, organize };
}

test('the card covering most of the viewport gets the command even when focus has not caught up', t => {
  const { root, paper, calls, organize } = papers(t);
  Object.defineProperty(root, 'clientHeight', { value: 700 });
  const first = paper('first', root, 'feed-snap-item');
  const second = paper('second', root, 'feed-snap-item');
  first.focus();
  organize(first);
  root.scrollTop = 500;
  organize(first);
  second.focus();
  root.scrollTop = 125;
  organize(second);
  assert.deepEqual(calls, ['first', 'second', 'first']);
});

test('the similar feed and reader take priority over a paper opened in Search', t => {
  const { root, paper, calls, organize } = papers(t);
  const search = paper('search', root, 'paper-overlay');
  search.parentElement!.setAttribute('data-open', '');
  organize(search);
  const similar = paper('similar', root, 'similar-layer');
  similar.parentElement!.setAttribute('data-open', '');
  organize(similar);
  const reader = paper('reader', root, 'pdf-overlay');
  reader.parentElement!.setAttribute('data-open', '');
  similar.parentElement!.setAttribute('inert', '');
  organize(reader);
  document.documentElement.dataset.sidebar = 'overlay';
  assert.ok(organize(document.body));
  assert.deepEqual(calls, ['search', 'similar', 'reader']);
});

test('a portalled card stops taking commands as soon as its route starts leaving', t => {
  const { root, organize, calls } = papers(t);
  let leaving = false;
  function Card() {
    const ref = useRef<HTMLElement>(null);
    usePaperShortcuts(ref, true, { organize: () => { calls.push('organize'); } });
    return createPortal(createElement('article', { ref }), document.body);
  }
  const view = render(createElement(PageLeavingProvider, { value: () => leaving }, createElement(Card)), { container: root });
  t.after(() => view.unmount());
  organize(document.body);
  leaving = true;
  assert.ok(organize(document.body));
  assert.deepEqual(calls, ['organize']);
});

test('in the Windows app a paper command runs with Ctrl+Shift+S and not with Meta+Shift+S', t => {
  const { root, calls } = papers(t);
  Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform: 'windows' });
  function Card() {
    const ref = useRef<HTMLElement>(null);
    usePaperShortcuts(ref, true, { organize: () => { calls.push('organize'); } });
    return createElement('article', { ref });
  }
  const view = render(createElement(Card), { container: root });
  t.after(() => view.unmount());
  assert.equal(fireEvent.keyDown(document.body, { key: 'S', metaKey: true, shiftKey: true }), true);
  assert.deepEqual(calls, []);
  assert.equal(fireEvent.keyDown(document.body, { key: 'S', ctrlKey: true, shiftKey: true }), false);
  assert.deepEqual(calls, ['organize']);
});
