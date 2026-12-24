import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadAboutPaperDialog } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

test('citation copy uses Notifications, keeps the button available and ignores the previous format', async t => {
  const { AboutPaperDialog, close } = await loadAboutPaperDialog();
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    await close();
  });
  const paper = { ...paperLegacyAdapter({ id: 'citation', title: 'Le papier cité', authors: [] }), language: 'fr' };
  render(createElement(AboutPaperDialog, {
    open: true, instant: true, onOpenChange: () => {}, paper, accent: 'teal',
    links: null, about: null, zotero: null, finalFocus: { current: null },
  }));
  assert.equal(screen.getByText('Le papier cité').closest('[lang]')?.getAttribute('lang'), 'fr');
  assert.equal(screen.getByText('About this paper:').closest('[lang]')?.getAttribute('lang'), 'en');
  fireEvent.click(screen.getByRole('tab', { name: 'Cite' }));
  const copy = screen.getByRole('button', { name: 'Copy BibTeX' });
  const preview = screen.getByRole('group', { name: 'BibTeX entry' });
  assert.ok(copy.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(preview.querySelector('.pc-record-key')?.textContent, 'title');
  assert.match(preview.textContent ?? '', /^@article\{[^,]+,\n {2}title = \{Le papier cité\}\n\}$/);
  const notices = () => toast.getToasts().map(item => 'title' in item && item.title);
  await act(async () => { fireEvent.click(copy); });
  assert.deepEqual(notices(), ['Could not copy the citation.']);
  assert.equal(screen.queryByRole('alert'), null);

  const writes: string[] = [];
  let finish!: () => void;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => {
      writes.push(value);
      if (writes.length === 2) await new Promise<void>(resolve => { finish = resolve; });
    },
  } });
  copy.focus();
  await act(async () => { fireEvent.click(copy); });
  assert.deepEqual(notices(), ['BibTeX copied']);
  assert.equal(screen.queryByRole('status'), null);
  assert.ok(document.activeElement === copy);
  assert.equal(copy.textContent, 'Copy BibTeX');
  assert.equal(writes[0], screen.getByRole('group', { name: 'BibTeX entry' }).textContent);

  toast.dismiss();
  fireEvent.click(copy);
  fireEvent.click(screen.getByRole('button', { name: 'RIS' }));
  await act(async () => finish());
  assert.deepEqual(notices(), []);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy RIS' })); });
  assert.deepEqual(notices(), ['RIS copied']);
  assert.equal(writes.at(-1), screen.getByRole('group', { name: 'RIS entry' }).textContent);
  const ris = screen.getByRole('group', { name: 'RIS entry' });
  assert.equal(ris.querySelector('.pc-record-key')?.textContent, 'TY');
  assert.equal(ris.textContent, 'TY  - JOUR\nTI  - Le papier cité\nER  -');
});

async function citations(t: TestContext, zoteroDisabled: boolean | null = null) {
  mockDesktop(() => null);
  const { AboutPaperDialog, DesktopPageMenu, DesktopNavigationContext, close } = await loadAboutPaperDialog();
  const navigation = new DesktopNavigation(history);
  const paper = paperLegacyAdapter({ id: 'citation', title: 'The cited paper', authors: [] });
  const writes: string[] = [];
  const sends = t.mock.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { writes.push(value); },
  } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect });
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    for (const key of ['paperTokDesktop', 'HTMLAnchorElement', 'DOMRect']) Reflect.deleteProperty(globalThis, key);
    await close();
  });
  const tree = (disabled: boolean | null) => createElement(DesktopNavigationContext, { value: navigation },
    createElement(DesktopPageMenu, null, createElement(AboutPaperDialog, {
      open: true, instant: true, onOpenChange: () => {}, paper, accent: 'teal',
      links: null, about: null, finalFocus: { current: null },
      zotero: disabled === null ? null : {
        label: disabled ? 'Zotero' : 'Send to Zotero', hint: disabled ? 'Checking' : 'Add to library', disabled, Icon: () => null, onSelect: sends,
      },
    })));
  const view = render(tree(zoteroDisabled));
  fireEvent.click(screen.getByRole('tab', { name: 'Cite' }));
  return { writes, sends, updateZotero: (disabled: boolean | null) => view.rerender(tree(disabled)) };
}

const dismissed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));

test('switching citation formats keeps the controls and a single current, copyable entry', async t => {
  const { writes } = await citations(t);
  const bib = screen.getByRole('button', { name: 'BibTeX' });
  const ris = screen.getByRole('button', { name: 'RIS' });
  const copy = screen.getByRole('button', { name: 'Copy BibTeX' });
  const download = screen.getByRole('button', { name: 'Download .bib' });
  const block = bib.closest('.pc-record-code')!;
  assert.equal(block.hasAttribute('data-switch'), false);

  for (const button of [ris, bib, ris]) {
    fireEvent.click(button, { detail: 1 });
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(block.getAttribute('data-switch'), button === ris ? 'ris' : 'bibtex');
    assert.equal(block.querySelectorAll('pre').length, 1);
  }
  assert.equal(screen.getByRole('button', { name: 'Copy RIS' }), copy);
  assert.equal(screen.getByRole('button', { name: 'Download .ris' }), download);
  await act(async () => { fireEvent.click(copy); });
  assert.equal(writes[0], screen.getByRole('group', { name: 'RIS entry' }).textContent);

  fireEvent.click(bib, { detail: 0 });
  assert.equal(block.hasAttribute('data-switch'), false);
  assert.equal(screen.getByRole('button', { name: 'Copy BibTeX' }), copy);
  assert.equal(screen.getByRole('button', { name: 'Download .bib' }), download);
  assert.equal(block.querySelectorAll('pre').length, 1);
});

test('a citation menu targets the chosen format without changing the displayed entry or offering Zotero to guests', async t => {
  const { writes } = await citations(t);
  const ris = screen.getByRole('button', { name: 'RIS' });
  assert.equal(fireEvent.click(ris, { ctrlKey: true, detail: 1 }), false);
  const menu = await screen.findByRole('menu', { name: 'RIS citation' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy RIS' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: /Zotero/ }), null);
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await dismissed();
  assert.ok(screen.getByRole('group', { name: 'BibTeX entry' }));
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['RIS copied']);
  fireEvent.click(ris);
  const entry = screen.getByRole('group', { name: 'RIS entry' });
  assert.deepEqual(writes, [entry.textContent]);

  const files: Blob[] = [];
  const names: string[] = [];
  t.mock.method(URL, 'createObjectURL', (file: Blob) => { files.push(file); return 'blob:citation'; });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) { names.push(this.download); });
  entry.focus();
  fireEvent.keyDown(entry, { key: 'F10', shiftKey: true });
  const download = await screen.findByRole('menuitem', { name: 'Download .ris' });
  assert.equal(download.getAttribute('aria-keyshortcuts'), 'Meta+D');
  assert.equal(download.querySelector('kbd')?.textContent, '⌘D');
  fireEvent.keyDown(download, { key: 'd', metaKey: true });
  await dismissed();
  assert.deepEqual(names, ['papertok-paper.ris']);
  assert.equal(await files[0].text(), entry.textContent);
  await waitFor(() => assert.ok(document.activeElement === entry));
});

test('Zotero in a citation menu uses the paper’s current action and waits for permission', async t => {
  const { sends, updateZotero } = await citations(t, true);
  const shortcut = { key: 'Ω', code: 'KeyZ', altKey: true, metaKey: true };
  fireEvent.contextMenu(screen.getByRole('group', { name: 'BibTeX entry' }), { button: 2 });
  const waiting = await screen.findByRole('menuitem', { name: 'Zotero' });
  assert.equal(waiting.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(waiting, shortcut);
  assert.equal(sends.mock.callCount(), 0);
  fireEvent.keyDown(waiting, { key: 'Escape' });
  await dismissed();
  updateZotero(false);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Send to Zotero' }), { button: 2 });
  const send = await screen.findByRole('menuitem', { name: 'Send to Zotero' });
  assert.equal(send.getAttribute('aria-keyshortcuts'), 'Alt+Meta+Z');
  assert.equal(send.querySelector('kbd')?.textContent, '⌥⌘Z');
  fireEvent.keyDown(send, shortcut);
  await dismissed();
  assert.equal(sends.mock.callCount(), 1);
});
