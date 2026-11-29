import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { loadPaperByline } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

test('name-only reader authors link to profiles with the source paper for disambiguation', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({
      id: '2611.27611',
      title: 'Cosmological Correlators with Triple Massive Exchanges',
      authors: ['Shuntaro Aoki', 'Lucas Pinol', 'Zhehan Qin', 'Fumiya Sano', 'Masahide Yamaguchi', 'Yuhang Zhu'],
    });
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getAllByRole('link').length, 6);
    const lucas = view.getByRole('link', { name: /Lucas Pinol/ });
    assert.equal(lucas.getAttribute('href'), '/explorer/author/Lucas%20Pinol?arxivId=2611.27611');
    assert.equal(lucas.getAttribute('target'), '_blank');
    lucas.focus();
    assert.equal(document.activeElement, lucas);
  } finally {
    cleanup();
    await close();
  }
});

test('an ORCID author keeps their identity and the DOI of the paper in their profile link', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({
      id: 'doi:10.1234/example', doi: '10.1234/example', title: 'A paper',
      authors: [{ name: 'Lucas Pinol', orcid: 'https://orcid.org/0000-0002-2218-5929' }],
    });
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getByRole('link', { name: /Lucas Pinol/ }).getAttribute('href'),
      '/explorer/author/0000-0002-2218-5929?name=Lucas%20Pinol&paper=doi%3A10.1234%2Fexample');
  } finally {
    cleanup();
    await close();
  }
});

test('the reader shows the paper institutions with an id as links to their pages, five before "more"', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = {
      ...paperLegacyAdapter({ id: '2611.27611', title: 'A paper', authors: [{ name: 'Lucas Pinol', affiliation: 'Tel Aviv University' }] }),
      institutions: [
        { id: 'https://openalex.org/I16391192', ror: 'https://ror.org/04mhzgx49', displayName: 'Tel Aviv University' },
        { displayName: 'An institution without an id' },
        ...[1, 2, 3, 4, 5].map(n => ({ ror: `https://ror.org/0abcde${n}2${n}`, displayName: `Institute ${n}` })),
      ],
    };
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getByRole('link', { name: /Tel Aviv University/ }).getAttribute('href'),
      '/explorer/institution/I16391192?name=Tel%20Aviv%20University');
    assert.equal(view.queryByText('An institution without an id'), null);
    assert.equal(view.queryByRole('link', { name: /Institute 5/ }), null);
    view.getByRole('button', { name: '+1 more' }).click();
    assert.ok(await view.findByRole('link', { name: /Institute 5/ }));
  } finally {
    cleanup();
    await close();
  }
});

test('without an institution id the reader lists the places the authors give', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({ id: '2611.27611', title: 'A paper', authors: [{ name: 'Lucas Pinol', affiliation: 'CNRS' }] });
    const view = render(createElement(PaperByline, { paper }));
    assert.ok(view.getByText('CNRS'));
    assert.equal(view.queryByRole('list', { name: 'Institutions' }), null);
  } finally {
    cleanup();
    await close();
  }
});

test('expanding a large institution list keeps automatic logo lookups capped at five', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (/\/institutions\/I900\d+$/.test(url.pathname)) requests.push(url.pathname);
    return Response.json({ id: url.pathname.split('/').at(-1), display_name: 'Institute', works_count: 1, ids: {} });
  });
  localStorage.clear();
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = {
      ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
      institutions: Array.from({ length: 100 }, (_, index) => ({ id: `https://openalex.org/I${900000 + index}`, displayName: `Institution ${index}` })),
    };
    const view = render(createElement(PaperByline, { paper }));
    await waitFor(() => assert.equal(requests.length, 5));
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '+95 more' })); });
    assert.equal(view.getAllByRole('link').length, 100);
    assert.equal(view.getByRole('link', { name: /Institution 99/ }).getAttribute('href'), '/explorer/institution/I900099?name=Institution%2099');
    assert.equal(requests.length, 5, 'expanded names do not fetch more institution profiles');
    fireEvent.click(view.getByRole('button', { name: 'Show fewer' }));
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '+95 more' })); });
    assert.equal(requests.length, 5, 'reopening the list does not restart profile requests');
  } finally {
    cleanup();
    await close();
    localStorage.clear();
  }
});
