import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadAuthorYearChart } from '../../../tests/dom/component-modules.ts';

// Five papers three years ago, none the year after, three last year, one so
// far this year. OpenAlex reports nothing earlier, so the older slots are unknown.
const THIS_YEAR = new Date().getFullYear();
const COUNTS = [
  { year: THIS_YEAR - 3, works_count: 5 },
  { year: THIS_YEAR - 1, works_count: 3 },
  { year: THIS_YEAR, works_count: 1 },
];
type Choice = [year: number | null, byKeyboard: boolean];

async function renderChart(t: TestContext, selectedYear: number | null = null) {
  const { AuthorYearChart, close } = await loadAuthorYearChart();
  t.after(async () => { cleanup(); await close(); });
  const choices: Choice[] = [];
  const element = (year: number | null) => createElement(AuthorYearChart, {
    counts: COUNTS, selectedYear: year, onSelectYear: (...choice: Choice) => { choices.push(choice); },
  });
  const { rerender } = render(element(selectedYear));
  return { choices, choose: (year: number | null) => rerender(element(year)) };
}

const bar = (year: number) => screen.getByRole('button', { name: new RegExp(`^${year},`) });

test('a year with papers asks for its list, and pressing the chosen year lifts it', async t => {
  const { choices, choose } = await renderChart(t);

  fireEvent.click(bar(THIS_YEAR - 1), { detail: 1 });
  assert.deepEqual(choices, [[THIS_YEAR - 1, false]]);

  choose(THIS_YEAR - 1);
  assert.equal(bar(THIS_YEAR - 1).getAttribute('aria-pressed'), 'true');
  assert.equal(bar(THIS_YEAR - 3).getAttribute('aria-pressed'), 'false');
  fireEvent.click(bar(THIS_YEAR - 1), { detail: 1 });
  assert.deepEqual(choices[1], [null, false]);
});

test('a year with no papers cannot be chosen, and a year before the first reported one is not offered', async t => {
  const { choices } = await renderChart(t);

  const empty = bar(THIS_YEAR - 2);
  assert.equal(empty.getAttribute('aria-label'), `${THIS_YEAR - 2}, 0 papers`);
  assert.equal(empty.getAttribute('aria-disabled'), 'true');
  fireEvent.click(empty, { detail: 1 });
  assert.deepEqual(choices, []);
  assert.equal(screen.queryByRole('button', { name: new RegExp(`^${THIS_YEAR - 4},`) }), null);
  assert.equal(bar(THIS_YEAR).getAttribute('aria-label'), `${THIS_YEAR}, 1 paper so far`);
});

test('the arrow keys move between the years with papers, and Tab comes back to the one last focused', async t => {
  await renderChart(t);
  const tabStops = () => screen.getAllByRole('button').filter(button => button.tabIndex === 0);

  assert.deepEqual(tabStops(), [bar(THIS_YEAR)]);
  bar(THIS_YEAR).focus();
  fireEvent.keyDown(bar(THIS_YEAR), { key: 'ArrowLeft' });
  assert.equal(document.activeElement, bar(THIS_YEAR - 1));
  // The year with no papers is passed over.
  fireEvent.keyDown(bar(THIS_YEAR - 1), { key: 'ArrowLeft' });
  assert.equal(document.activeElement, bar(THIS_YEAR - 3));
  fireEvent.keyDown(bar(THIS_YEAR - 3), { key: 'ArrowLeft' });
  assert.equal(document.activeElement, bar(THIS_YEAR - 3));
  assert.deepEqual(tabStops(), [bar(THIS_YEAR - 3)]);
  fireEvent.keyDown(bar(THIS_YEAR - 3), { key: 'End' });
  assert.equal(document.activeElement, bar(THIS_YEAR));
});

test('Escape lifts the chosen year and is not left for the page to handle', async t => {
  const { choices } = await renderChart(t, THIS_YEAR - 3);

  bar(THIS_YEAR - 3).focus();
  const leftToThePage = fireEvent.keyDown(bar(THIS_YEAR - 3), { key: 'Escape' });
  assert.deepEqual(choices, [[null, true]]);
  assert.equal(leftToThePage, false);
});

test('Escape with no year chosen is left to the page', async t => {
  const { choices } = await renderChart(t);

  bar(THIS_YEAR).focus();
  assert.equal(fireEvent.keyDown(bar(THIS_YEAR), { key: 'Escape' }), true);
  assert.deepEqual(choices, []);
});

test('leaving keyboard focus on the chart clears data-instant so external pointer clears transition smoothly', async t => {
  await renderChart(t, THIS_YEAR - 1);
  const figure = screen.getByRole('figure', { name: /Papers per year/ });

  bar(THIS_YEAR - 1).focus();
  fireEvent.keyDown(bar(THIS_YEAR - 1), { key: 'ArrowLeft' });
  assert.equal(figure.hasAttribute('data-instant'), true);

  fireEvent.blur(bar(THIS_YEAR - 3), { relatedTarget: document.body });
  assert.equal(figure.hasAttribute('data-instant'), false);
});

test('external instant prop keeps data-instant on the chart even after blur and clears when unset', async t => {
  const { AuthorYearChart, close } = await loadAuthorYearChart();
  t.after(async () => { cleanup(); await close(); });
  const view = render(createElement(AuthorYearChart, { counts: COUNTS, selectedYear: THIS_YEAR - 1, onSelectYear() {}, instant: true }));
  const figure = screen.getByRole('figure', { name: /Papers per year/ });
  bar(THIS_YEAR - 1).focus();
  fireEvent.keyDown(bar(THIS_YEAR - 1), { key: 'ArrowLeft' });
  fireEvent.blur(bar(THIS_YEAR - 3), { relatedTarget: document.body });
  assert.equal(figure.hasAttribute('data-instant'), true);

  view.rerender(createElement(AuthorYearChart, { counts: COUNTS, selectedYear: THIS_YEAR - 1, onSelectYear() {}, instant: false }));
  assert.equal(figure.hasAttribute('data-instant'), false);
});
