import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadSharePanel } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

const url = 'https://papertok.app/public/entity/author/A42';

async function share(t: TestContext) {
  const { SharePanel, close } = await loadSharePanel();
  const copies: string[] = [];
  const shared: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copies.push(value); },
  } });
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  render(createElement(SharePanel, {
    title: 'Ada Example', url, trigger: createElement('button', { type: 'button' }, 'Share'),
    onShared: method => shared.push(method),
  }));
  const trigger = screen.getByRole('button', { name: 'Share' });
  fireEvent.mouseDown(trigger);
  const menu = await screen.findByRole('menu', { name: 'Share' });
  const copy = within(menu).getByRole('menuitem', { name: 'Copy link' });
  return { copies, shared, copy, menu };
}

test('the Mac Share menu shows the link shortcut, copies once and records the existing share method', async t => {
  mockDesktop(() => null);
  const { copies, shared, copy, menu } = await share(t);
  assert.equal(copy.getAttribute('aria-keyshortcuts'), 'Shift+Meta+C');
  assert.equal(copy.querySelector('kbd')?.textContent, '⇧⌘C');
  const shortcut = { key: 'C', metaKey: true, shiftKey: true };
  fireEvent.keyDown(copy, { ...shortcut, repeat: true });
  assert.deepEqual(copies, []);
  fireEvent.keyDown(menu, shortcut);
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(copies, [url]);
  assert.deepEqual(shared, ['clipboard']);
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Link copied']);
});

test('the Windows Share menu announces the Control chord and copies with it alone', async t => {
  mockDesktop(() => null);
  Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform: 'windows' });
  const { copies, copy, menu } = await share(t);
  assert.equal(copy.getAttribute('aria-keyshortcuts'), 'Control+Shift+C');
  fireEvent.keyDown(menu, { key: 'C', metaKey: true, shiftKey: true });
  assert.deepEqual(copies, []);
  fireEvent.keyDown(menu, { key: 'C', ctrlKey: true, shiftKey: true });
  await waitFor(() => assert.deepEqual(copies, [url]));
});

test('the web Share menu leaves the Mac shortcut alone and still copies on click', async t => {
  const { copies, copy, menu } = await share(t);
  assert.equal(copy.getAttribute('aria-keyshortcuts'), null);
  assert.equal(copy.querySelector('kbd'), null);
  assert.equal(fireEvent.keyDown(menu, { key: 'C', metaKey: true, shiftKey: true }), true);
  assert.deepEqual(copies, []);
  fireEvent.click(copy);
  await waitFor(() => assert.deepEqual(copies, [url]));
});
