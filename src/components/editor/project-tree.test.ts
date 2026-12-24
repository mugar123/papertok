import assert from 'node:assert/strict';
import test from 'node:test';
import { ancestorFolders, projectTree } from './project-tree.ts';

test('a project tree lists folders before files, each level in natural name order', () => {
  const tree = projectTree(['main.tex', 'sections/s10.tex', 'figures/plot.pdf', 'sections/s2.tex', 'refs.bib']);
  assert.deepEqual(tree, [
    { kind: 'folder', name: 'figures', path: 'figures', children: [{ kind: 'file', name: 'plot.pdf', path: 'figures/plot.pdf' }] },
    { kind: 'folder', name: 'sections', path: 'sections', children: [
      { kind: 'file', name: 's2.tex', path: 'sections/s2.tex' },
      { kind: 'file', name: 's10.tex', path: 'sections/s10.tex' },
    ] },
    { kind: 'file', name: 'main.tex', path: 'main.tex' },
    { kind: 'file', name: 'refs.bib', path: 'refs.bib' },
  ]);
});

test('a project tree drops empty segments and repeated paths', () => {
  assert.deepEqual(projectTree(['/a//b.tex', 'a/b.tex', '', '/']), [
    { kind: 'folder', name: 'a', path: 'a', children: [{ kind: 'file', name: 'b.tex', path: 'a/b.tex' }] },
  ]);
});

test('a file\'s ancestor folders run from the outermost in', () => {
  assert.deepEqual(ancestorFolders('a/b/c.tex'), ['a', 'a/b']);
  assert.deepEqual(ancestorFolders('main.tex'), []);
});
