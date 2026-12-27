import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadMenus } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

async function openMenu(t: TestContext, kind: 'context' | 'dropdown', platform: 'macos' | 'windows') {
  mockDesktop(() => null);
  Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
  // Base UI's context menu reads these globals, and jsdom refuses Node's own AbortSignal.
  const { AbortController } = globalThis;
  Object.assign(globalThis, { AbortController: window.AbortController, DOMRect: window.DOMRect });
  const app = await loadMenus();
  t.after(async () => {
    cleanup();
    Object.assign(globalThis, { AbortController });
    for (const name of ['DOMRect', 'paperTokDesktop']) Reflect.deleteProperty(globalThis, name);
    await app.close();
  });
  const calls: string[] = [];
  const [Menu, Trigger, Content, Item] = kind === 'context'
    ? [app.ContextMenu, app.ContextMenuTrigger, app.ContextMenuContent, app.ContextMenuItem]
    : [app.DropdownMenu, app.DropdownMenuTrigger, app.DropdownMenuContent, app.DropdownMenuItem];
  render(createElement(Menu, null,
    createElement(Trigger, null, 'Paper'),
    createElement(Content, null,
      createElement(Item, { 'aria-keyshortcuts': 'Shift+Meta+R', onClick: () => { calls.push('rename'); } }, 'Rename'),
      createElement(Item, { 'aria-keyshortcuts': 'Alt+Meta+C', onClick: () => { calls.push('cite'); } }, 'Cite'))));
  const trigger = screen.getByText('Paper');
  if (kind === 'context') fireEvent.contextMenu(trigger, { button: 2 });
  else fireEvent.click(trigger);
  const menu = await screen.findByRole('menu');
  await waitFor(() => assert.ok(menu.contains(document.activeElement)));
  const press = (init: KeyboardEventInit) => fireEvent.keyDown(document.activeElement!, init);
  return { calls, press, rename: screen.getByRole('menuitem', { name: 'Rename' }) };
}

for (const kind of ['context', 'dropdown'] as const) {
  test(`a ${kind} menu item shows, announces and runs its Control shortcut on Windows`, async t => {
    const { calls, press, rename } = await openMenu(t, kind, 'windows');
    assert.equal(rename.getAttribute('aria-keyshortcuts'), 'Control+Shift+R');
    assert.equal(rename.querySelector('kbd')?.textContent, 'Ctrl+Shift+R');
    press({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true });
    assert.deepEqual(calls, []);
    press({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true });
    assert.deepEqual(calls, ['rename']);
  });

  test(`a ${kind} menu item runs with Ctrl+Alt on Windows but not while AltGr types a character`, async t => {
    const { calls, press } = await openMenu(t, kind, 'windows');
    press({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true, modifierAltGraph: true });
    assert.deepEqual(calls, []);
    press({ key: 'c', code: 'KeyC', ctrlKey: true, altKey: true });
    assert.deepEqual(calls, ['cite']);
  });

  test(`a ${kind} menu item keeps its Command shortcut on macOS`, async t => {
    const { calls, press, rename } = await openMenu(t, kind, 'macos');
    assert.equal(rename.getAttribute('aria-keyshortcuts'), 'Shift+Meta+R');
    assert.equal(rename.querySelector('kbd')?.textContent, '⇧⌘R');
    press({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true });
    assert.deepEqual(calls, []);
    press({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true });
    assert.deepEqual(calls, ['rename']);
  });
}
