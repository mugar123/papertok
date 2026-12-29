import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadProjectFiles } from '../../../tests/dom/component-modules.ts';
import type { EditorProject } from '../../models/latex-editor.ts';

test('arrows browse the visible files and enter or leave a folder without opening the documents', async t => {
  const { ProjectFiles, close } = await loadProjectFiles();
  t.after(async () => { cleanup(); await close(); });
  const project: EditorProject = {
    id: 'p', source: 'import', rootFile: 'main.tex',
    files: [
      { path: 'sections/intro.tex', kind: 'text', size: 10 },
      { path: 'main.tex', kind: 'text', size: 20 },
    ],
  };
  const opened: string[] = [];
  render(createElement(ProjectFiles, {
    scope: { uid: 'reader', paperKey: 'example' }, project, open: 'main.tex', unsaved: new Set<string>(),
    onOpen: file => { opened.push(file.path); },
  }));
  const folder = screen.getByRole('button', { name: 'sections' });
  const main = screen.getByRole('button', { name: /main.tex/ });
  const step = (key: string) => {
    const active = document.activeElement;
    assert.ok(active);
    fireEvent.keyDown(active, { key });
  };
  folder.focus();
  step('ArrowDown');
  assert.equal(document.activeElement, main);
  step('Home');
  step('ArrowRight');
  assert.equal(folder.getAttribute('aria-expanded'), 'true');
  step('ArrowRight');
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'intro.tex' }));
  step('ArrowLeft');
  assert.equal(document.activeElement, folder);
  step('ArrowLeft');
  assert.equal(folder.getAttribute('aria-expanded'), 'false');
  step('End');
  assert.equal(document.activeElement, main);
  step('ArrowUp');
  assert.equal(document.activeElement, folder);
  assert.deepEqual(opened, []);
});

test('a folder containing the selected file can close, retain its children, and reopen for a newly selected file', async t => {
  const { ProjectFiles, close } = await loadProjectFiles();
  t.after(async () => { cleanup(); await close(); });
  const project: EditorProject = {
    id: 'p', source: 'import', rootFile: 'sections/main.tex',
    files: [
      { path: 'sections/main.tex', kind: 'text', size: 20 },
      { path: 'sections/methods.tex', kind: 'text', size: 30 },
    ],
  };
  const props = { scope: { uid: 'reader', paperKey: 'example' }, project, open: 'sections/main.tex', unsaved: new Set<string>(), onOpen() {} };
  const view = render(createElement(ProjectFiles, props));
  const folder = screen.getByRole('button', { name: 'sections' });
  const child = screen.getByRole('button', { name: /main.tex/ });
  const fold = child.closest('.le-folder-fold');
  child.focus();
  fireEvent.click(folder, { detail: 1 });
  assert.equal(folder.getAttribute('aria-expanded'), 'false');
  assert.equal(fold?.hasAttribute('inert'), true);
  assert.equal(child.isConnected, true, 'the exit retains the original subtree');
  assert.equal(document.activeElement === folder, true);
  assert.equal(folder.parentElement?.hasAttribute('data-folder-instant'), false);
  fireEvent.click(folder, { detail: 1 });
  assert.equal(folder.getAttribute('aria-expanded'), 'true');
  assert.equal(fold?.hasAttribute('inert'), false);
  assert.equal(screen.getByRole('button', { name: /main.tex/ }) === child, true);
  fireEvent.click(folder, { detail: 0 });
  assert.equal(folder.parentElement?.hasAttribute('data-folder-instant'), true);
  view.rerender(createElement(ProjectFiles, { ...props, open: 'sections/methods.tex' }));
  assert.equal(folder.getAttribute('aria-expanded'), 'true', 'a new selection reveals its ancestors once');
  fireEvent.click(folder);
  assert.equal(folder.getAttribute('aria-expanded'), 'false');
});
