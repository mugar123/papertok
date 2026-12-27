import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import katex from 'katex';
import ScientificText from './scientific-text.ts';
import { loadKatex } from '../utils/katex-loader.ts';

/**
 * A card re-renders many times while it arrives on screen and again whenever
 * the queue behind it is re-ranked. None of those renders change its words,
 * so none of them should run KaTeX again (measured 2026-09-22: every formula
 * on every re-rendered card, in the middle of the snap).
 */
test('a formula is rendered by KaTeX once per session, however many times its text is rendered', async () => {
  await loadKatex();
  const original = katex.renderToString;
  const calls = [];
  katex.renderToString = (source, options) => { calls.push(source); return original.call(katex, source, options); };
  try {
    // Formulas no other test renders, so the module cache starts cold for them.
    const text = 'The bound $\\alpha_{4242} \\le \\beta_{4242}$ holds when $\\gamma_{4242} > 0$.';
    const first = renderToStaticMarkup(React.createElement(ScientificText, null, text));
    assert.equal((first.match(/class="katex"/g) || []).length, 2);
    assert.equal(calls.length, 2, 'the first render pays for each formula once');
    const second = renderToStaticMarkup(React.createElement(ScientificText, null, text));
    assert.equal(second, first, 'the same words paint the same markup');
    assert.equal(calls.length, 2, 'a second render of the same text does not render the formulas again');
  } finally {
    katex.renderToString = original;
  }
});

test('a formula KaTeX rejects stays visible as its source, and is not retried on every render', async () => {
  await loadKatex();
  const original = katex.renderToString;
  let calls = 0;
  katex.renderToString = (source, options) => { calls += 1; return original.call(katex, source, options); };
  try {
    const text = 'Broken: $\\notARealCommand_{4242}$ here.';
    const first = renderToStaticMarkup(React.createElement(ScientificText, null, text));
    assert.match(first, /\$\\notARealCommand_\{4242\}\$/, 'the raw source stays on the page');
    assert.equal(calls, 1);
    renderToStaticMarkup(React.createElement(ScientificText, null, text));
    assert.equal(calls, 1, 'the failure is remembered too');
  } finally {
    katex.renderToString = original;
  }
});

test('a note preserves line breaks, literal markup and prices around inline and display math', async () => {
  await loadKatex();
  const text = '<draft>  60% & \\%\n$5–$10 for $x^2$. Then\n$$\\int_0^1 x\\,dx$$';
  const html = renderToStaticMarkup(React.createElement(ScientificText, { source: 'note' }, text));
  assert.ok(html.includes('&lt;draft&gt;  60% &amp; \\%\n$5–$10 for '));
  assert.equal((html.match(/<math /g) ?? []).length, 2);
  assert.ok(html.includes('encoding="application/x-tex">x^2</annotation>'));
  assert.ok(html.includes('encoding="application/x-tex">\\int_0^1 x\\,dx</annotation>'));
  assert.equal((html.match(/display="block"/g) ?? []).length, 1);
});

test('unclosed or invalid note formulas remain text without hiding valid math or enabling links', async () => {
  await loadKatex();
  const text = '\\[unfinished\n$\\notARealCommand$ then \\(\\alpha_2\\). $\\href{https://example.org}{link}$ <img src="local">';
  const html = renderToStaticMarkup(React.createElement(ScientificText, { source: 'note' }, text));
  assert.ok(html.includes('\\[unfinished\n'));
  assert.ok(html.includes('$\\notARealCommand$'));
  assert.ok(html.includes('encoding="application/x-tex">\\alpha_2</annotation>'));
  assert.doesNotMatch(html, /<(?:a|img)\b/);
});

test('a note bounds TeX dimensions independently of the public formula cache', async () => {
  await loadKatex();
  const text = '$\\rule{250em}{0.2em}$';
  const note = () => renderToStaticMarkup(React.createElement(ScientificText, { source: 'note' }, text));
  const bounded = note();
  assert.ok(bounded.includes('<math '));
  assert.doesNotMatch(bounded, /width:250em/);
  assert.match(renderToStaticMarkup(React.createElement(ScientificText, null, text)), /width:250em/);
  assert.equal(note(), bounded);
});

test('a numeric expression with a space before its closing dollar keeps the next formula separate', async () => {
  await loadKatex();
  const text = '$1 + 2 = 3 $ then $x + y$ and $1-2$. Cost $5, measure $2 x $ then $y$.';
  const html = renderToStaticMarkup(React.createElement(ScientificText, { source: 'note' }, text));
  assert.match(html, /encoding="application\/x-tex">1 \+ 2 = 3\s*<\/annotation>/);
  assert.ok(html.includes('encoding="application/x-tex">x + y</annotation>'));
  assert.ok(html.includes('encoding="application/x-tex">1-2</annotation>'));
  assert.ok(html.includes('Cost $5, measure '));
  assert.match(html, /encoding="application\/x-tex">2 x\s*<\/annotation>/);
  assert.ok(html.includes('encoding="application/x-tex">y</annotation>'));
});

test('ScientificText is memoised', () => {
  assert.equal(ScientificText.$$typeof, Symbol.for('react.memo'), 'a card re-rendering for its own reasons must not re-walk the text');
});
