import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import { passageClipboardText, passageFormulas, passageParts, selectedMathText } from './passage-clipboard.ts';

// An abstract as ScientificText renders it: the prose and each formula's KaTeX
// markup inside one `.scientific-text`.
function abstractWith(html: string) {
  const abstract = document.createElement('p');
  abstract.innerHTML = `<span class="scientific-text">${html}</span>`;
  return abstract.firstElementChild!;
}

test('a selection reaching a KaTeX formula outside the reader copies the formula as TeX', () => {
  const text = abstractWith(`measured with ${katex.renderToString('100\\theta_*=1.0411\\pm 0.0003')}. These results`);
  const range = document.createRange();
  range.setStart(text.firstChild!, 'measured '.length);
  range.setEnd(text.lastChild!, '. T'.length);
  assert.equal(selectedMathText(range), 'with $100\\theta_*=1.0411\\pm 0.0003$. T');
});

test('a selection that starts inside a display formula copies the whole formula', () => {
  const text = abstractWith(`Then ${katex.renderToString('E=mc^2', { displayMode: true })} follows.`);
  const glyphs = document.createTreeWalker(text.querySelector('.katex-html')!, window.NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  range.setStart(glyphs.nextNode()!, 0);
  range.setEnd(text.lastChild!, ' fol'.length);
  assert.equal(selectedMathText(range), '$$E=mc^2$$ fol');
});

test('a selection without a formula is left to the browser to copy', () => {
  const text = abstractWith('Plain words only.');
  const range = document.createRange();
  range.selectNodeContents(text);
  assert.equal(selectedMathText(range), null);
});

test('a selection across a title and its abstract keeps the browser copy, formula or not', () => {
  const card = document.createElement('article');
  card.innerHTML = '<h1><span class="scientific-text">A title</span></h1>'
    + `<p><span class="scientific-text">with ${katex.renderToString('x^2')} in it</span></p>`;
  const range = document.createRange();
  range.setStart(card.querySelector('h1 .scientific-text')!.firstChild!, 0);
  range.setEnd(card.querySelector('p .scientific-text')!.lastChild!, ' in'.length);
  assert.equal(selectedMathText(range), null);
});

test('a source line wrap copies as a space and the next paragraph starts on a new line', () => {
  const article = document.createElement('article');
  article.innerHTML = '<p>at any instant.\nColocation <em>systems</em> share resources.</p>\n<p>Next paragraph.</p>';
  const range = document.createRange();
  range.setStart(article.querySelector('p')!.firstChild!, 3);
  range.setEnd(article.querySelector('p:last-child')!.firstChild!, 4);
  assert.equal(passageClipboardText(range), 'any instant. Colocation systems share resources.\n\nNext');
});

test('multiline LaTeX copies verbatim from a partial selection in either formula rendering', () => {
  const article = document.createElement('article');
  const source = 'x % first term\n  + y';
  for (const rendered of [true, false]) {
    article.innerHTML = rendered ? '<span class="ft-math"><math><mi>x</mi></math></span>' : '<code class="ft-tex"></code>';
    const formula = article.firstElementChild!;
    if (rendered) formula.setAttribute('data-tex', source);
    else formula.textContent = source;
    const range = document.createRange();
    const glyph = (formula.querySelector('mi') ?? formula).firstChild!;
    range.setStart(glyph, 0);
    range.setEnd(glyph, 1);
    assert.equal(passageClipboardText(range), source);
  }
});

test('a passage offers its formulas as TeX, in reading order and once each', () => {
  const article = document.createElement('article');
  article.innerHTML = '<p>Before <span class="ft-math" data-tex="\\theta_*"><math><mi>θ</mi></math></span> and '
    + '<span class="note-math" data-tex="$\\alpha$">α</span>, not the <img class="ft-formula-image" alt="Formula"> nor <span class="ft-math"><math><mi>q</mi></math></span>, '
    + 'but <span class="ft-math" data-tex="<E>=0"><math><mi>E</mi></math></span>.</p>'
    + '<div class="ft-equation"><div class="ft-equation-body"><span class="ft-math" data-tex="E=mc^2"><math><mi>E</mi></math></span></div></div>'
    + '<p>Again <span class="ft-math" data-tex="\\theta_*"><math><mi>θ</mi></math></span> and <span class="ft-math" data-tex="z"><math><mi>z</mi></math></span>.</p>';
  const range = document.createRange();
  range.setStart(article.querySelector('p')!.firstChild!, 0);
  range.setEnd(article.querySelectorAll('p')[1].lastChild!.previousSibling!.previousSibling!, 1);
  assert.deepEqual(passageFormulas(range), [
    { tex: '\\theta_*', display: false },
    { tex: '\\alpha', display: false },
    { tex: '<E>=0', display: false },
    { tex: 'E=mc^2', display: true },
  ]);
  const within = document.createRange();
  within.selectNodeContents(article.querySelector('mi')!);
  assert.deepEqual(passageFormulas(within), [{ tex: '\\theta_*', display: false }]);
});

test('a passage in parts keeps each formula it reaches whole, as TeX and as it reads', () => {
  const article = document.createElement('article');
  article.innerHTML = '<p>Drawn <img class="ft-formula-image" alt="Formula"> at <span class="ft-math" data-tex="r^{2}"><math><semantics><msup><mi>r</mi><mn>2</mn></msup><annotation encoding="application/x-tex">r^{2}</annotation></semantics></math></span> fast.</p>'
    + '<div class="scientific-text">As <span class="katex"><span class="katex-mathml"><math><semantics><mi>θ</mi><annotation encoding="application/x-tex">\\theta</annotation></semantics></math></span><span class="katex-html">θ</span></span></div>';
  const range = document.createRange();
  range.setStart(article.querySelector('p')!.firstChild!, 0);
  range.setEnd(article.querySelector('mi')!.firstChild!, 1);
  assert.deepEqual(passageParts(range), ['Drawn ', { tex: '', glyphs: 'Formula' }, ' at ', { tex: 'r^{2}', glyphs: 'r2' }]);
  range.selectNodeContents(article.querySelector('.scientific-text')!);
  assert.deepEqual(passageParts(range), ['As ', { tex: '\\theta', glyphs: 'θ' }]);
});
