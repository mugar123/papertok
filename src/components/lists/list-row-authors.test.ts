import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { loadListRowAuthors } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

test('a row puts its authors\' names in the document when they are first unfolded, and keeps them', async (t) => {
  const { ListRowAuthors, close } = await loadListRowAuthors();
  t.after(async () => {
    cleanup();
    await close();
  });
  const paper = paperLegacyAdapter({
    id: '2407.21783',
    title: 'A paper written by three hundred people',
    authors: Array.from({ length: 300 }, (_, index) => ({ name: `Author ${index + 1}` })),
  });
  const view = render(createElement(MemoryRouter, null, createElement(ListRowAuthors, { paper })));
  const names = () => view.container.querySelectorAll('.list-row-authors-list li').length;
  const toggle = view.getByRole('button', { name: /^Authors: Author 1, Author 2/ });
  assert.equal(names(), 0, 'folded, none of the 300 names is in the document');
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(names(), 300);
  assert.ok(view.getByRole('link', { name: 'Author 300' }));
  fireEvent.click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(names(), 300, 'folded again, they wait for the next unfolding');
});
