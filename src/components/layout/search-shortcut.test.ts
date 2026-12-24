import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { searchShortcutTarget, shouldOpenSearchOnSlash } from './search-shortcut.ts';

const slash = (overrides = {}) => ({ key: '/', target: { closest: () => null }, ...overrides } as Parameters<typeof shouldOpenSearchOnSlash>[0]);
const docWith = (modal: boolean) => ({
  querySelector: (selector: string) => (modal && selector === '[aria-modal="true"]' ? { tagName: 'DIV' } as Element : null),
});

test('la barra abre el buscador cuando no hay nada modal delante', () => {
  assert.equal(shouldOpenSearchOnSlash(slash(), docWith(false)), true);
});

test('la barra NO abre el buscador con un diálogo modal abierto', () => {
  // El listener vive en `window`: la inercia del modal no filtra teclas, así
  // que sin esta puerta el lector abierto admitía la paleta, y elegir un
  // resultado navegaba de verdad dejando varada la entrada de useOverlayHistory.
  assert.equal(shouldOpenSearchOnSlash(slash(), docWith(true)), false);
});

test('reader shortcuts do not open Search behind the desktop toolbar', () => {
  const reader = { querySelector: (selector: string) => selector === '.pdf-overlay[data-open]' ? { tagName: 'DIV' } as Element : null };
  assert.equal(shouldOpenSearchOnSlash(slash(), reader), false);
  assert.equal(shouldOpenSearchOnSlash(slash({ key: 'k', metaKey: true }), reader), false);
});

test('escribir en un campo se sigue respetando', () => {
  const typing = slash({ target: { closest: (selector: string) => (selector.includes('input') ? { tagName: 'INPUT' } : null) } });
  assert.equal(shouldOpenSearchOnSlash(typing, docWith(false)), false);
});

test('una barra con modificador no es el atajo', () => {
  for (const mod of ['metaKey', 'ctrlKey', 'altKey']) {
    assert.equal(shouldOpenSearchOnSlash(slash({ [mod]: true }), docWith(false)), false, mod);
  }
});

test('cualquier otra tecla no es el atajo', () => {
  assert.equal(shouldOpenSearchOnSlash(slash({ key: 'k' }), docWith(false)), false);
});

test('⌘K y Ctrl+K abren el buscador, también desde un campo', () => {
  const field = { closest: (selector: string) => (selector.includes('input') ? { tagName: 'INPUT' } : null) };
  for (const mod of ['metaKey', 'ctrlKey']) {
    assert.equal(shouldOpenSearchOnSlash(slash({ key: 'k', [mod]: true }), docWith(false)), true, mod);
    assert.equal(shouldOpenSearchOnSlash(slash({ key: 'K', [mod]: true, target: field }), docWith(false)), true, mod);
    assert.equal(shouldOpenSearchOnSlash(slash({ key: 'k', [mod]: true }), docWith(true)), false, `${mod} con modal`);
    assert.equal(shouldOpenSearchOnSlash(slash({ key: 'k', [mod]: true, shiftKey: true }), docWith(false)), false, `${mod}+shift`);
  }
});

test('Command K opens quick search from the desktop toolbar and refocuses Search on its own page', () => {
  const cmdK = slash({ key: 'k', metaKey: true });
  assert.equal(searchShortcutTarget(cmdK, docWith(false), true), 'palette');
  assert.equal(searchShortcutTarget(cmdK, docWith(false), true, true), 'page');
  assert.equal(searchShortcutTarget(cmdK, docWith(false), false), 'palette');
  assert.equal(searchShortcutTarget(slash(), docWith(false), true), 'palette');
  assert.equal(searchShortcutTarget(cmdK, docWith(true), true), null);
  for (const flag of ['repeat', 'isComposing', 'defaultPrevented']) {
    assert.equal(searchShortcutTarget({ ...cmdK, key: 'k', [flag]: true }, docWith(false), true), null);
  }
});

test('Control K opens quick search on non-Apple keyboards and keeps the web palette', () => {
  const ctrlK = slash({ key: 'k', ctrlKey: true });
  assert.equal(searchShortcutTarget(ctrlK, docWith(false), true), 'palette');
  assert.equal(searchShortcutTarget(ctrlK, docWith(false), true, true), 'page');
  assert.equal(searchShortcutTarget(ctrlK, docWith(true), true), null);
  assert.equal(searchShortcutTarget(ctrlK, docWith(false), false), 'palette');
});

test('quick search can open above a desktop reader, with editing and menus protected', () => {
  const cmdK = slash({ key: 'k', metaKey: true });
  const reader = document.createElement('div');
  reader.dataset.shell = '';
  const doc = { querySelector: (selector: string) => selector === '.pdf-overlay[data-open]' ? reader : null };
  assert.equal(searchShortcutTarget(cmdK, doc, true), 'palette');
  assert.equal(searchShortcutTarget(cmdK, doc, true, true), 'palette');
  const stage = reader.appendChild(document.createElement('div'));
  stage.className = 'pdf-stage';
  stage.dataset.covered = 'listen';
  assert.equal(searchShortcutTarget(cmdK, doc, true), 'palette');
  stage.dataset.covered = 'source';
  assert.equal(searchShortcutTarget(cmdK, doc, true), null, 'the editor keeps its own commands');
  delete stage.dataset.covered;
  assert.equal(searchShortcutTarget(cmdK, doc, false), null);
  assert.equal(searchShortcutTarget(slash(), doc, true), null);
  const writing = slash({ key: 'k', metaKey: true, target: { closest: (query: string) => query.includes('textarea') } });
  assert.equal(searchShortcutTarget(writing, doc, true), null);
  const menu = { querySelector: (selector: string) => selector.includes('[role="menu"]') ? { tagName: 'DIV' } as Element : null };
  assert.equal(searchShortcutTarget(cmdK, menu, true), null);
  const similar = { querySelector: (selector: string) => selector === '.similar-layer[data-open]' ? reader : null };
  assert.equal(searchShortcutTarget(cmdK, similar, true, true), 'palette');
  assert.equal(searchShortcutTarget(cmdK, similar, false), null);
});
