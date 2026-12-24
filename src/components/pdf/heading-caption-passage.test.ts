import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { loadFullTextArticle } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import type { FullText, Inline } from '../../utils/full-text.ts';
import { annotationRange, highlightedText, passageFromRange } from './passage-range.ts';

test('highlights starting and ending in headings and figure captions restore both endpoints', async (t) => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(close);
  const { CSS, NodeFilter } = document.defaultView!;
  Object.assign(globalThis, { CSS, NodeFilter });
  t.after(() => { Reflect.deleteProperty(globalThis, 'CSS'); Reflect.deleteProperty(globalThis, 'NodeFilter'); });
  const text = (value: string): Inline[] => [{ t: 'text', text: value }];
  const doc: FullText = {
    source: 'europepmc', sourceUrl: '', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'heading', level: 2, id: 'results', label: '2', children: text('Main results') },
      { t: 'p', children: text('Intermediate observations.') },
      { t: 'figure', label: 'Figure 1.', images: [{ src: '/chart.png', alt: 'Sample chart' }], caption: [
        { t: 'em', children: text('Measured response') }, ...text(' per trial.'),
      ] },
      { t: 'heading', level: 3, id: 'discussion', children: text('Discussion points') },
      { t: 'figure', images: [{ src: '/detail.png' }], caption: [] },
    ],
  };
  const paper = paperLegacyAdapter({ id: 'heading-caption', title: 'Results', abstract: '' });
  const { container, unmount } = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, { doc, paper })));
  t.after(unmount);

  const headingLabel = container.querySelector('#ft-results .ft-label')!.firstChild!;
  const captionLabel = container.querySelector('figcaption .ft-label')!.firstChild!;
  const emphasis = container.querySelector('figcaption em')!.firstChild!;
  const subsection = container.querySelector('#ft-discussion')!.lastChild!;
  const restored = container.cloneNode(true) as HTMLElement;
  for (const sample of [
    { start: headingLabel, end: emphasis, offset: 8, sectionId: 'b0', quote: '2 Main results',
      endSectionId: 'b2', endQuote: 'Figure 1. Measured', copied: '2 Main results\n\nIntermediate observations.\n\nFigure 1. Measured' },
    { start: captionLabel, end: subsection, offset: 10, sectionId: 'b2', quote: 'Figure 1. Measured response per trial.',
      endSectionId: 'b3', endQuote: 'Discussion', copied: 'Figure 1. Measured response per trial.\n\nDiscussion' },
  ]) {
    const range = document.createRange();
    range.setStart(sample.start, 0);
    range.setEnd(sample.end, sample.offset);
    Object.assign(range, { getClientRects: () => [new window.DOMRect(0, 0, 40, 20)] });
    const passage = passageFromRange(container, range);
    assert.ok(passage);
    assert.equal(passage.sectionId, sample.sectionId);
    assert.equal(passage.quote, sample.quote);
    assert.equal(passage.endSectionId, sample.endSectionId);
    assert.equal(passage.endQuote, sample.endQuote);
    const reopened = annotationRange(restored, passage);
    assert.ok(reopened);
    assert.equal(reopened.startContainer.isEqualNode(sample.start), true);
    assert.equal(reopened.startOffset, 0);
    assert.equal(reopened.endContainer.isEqualNode(sample.end), true);
    assert.equal(reopened.endOffset, sample.offset);
    assert.equal(highlightedText(restored, passage), sample.copied);
  }
  assert.equal(container.querySelector('.ft-figure button')!.closest('[data-passage]'), null);
  assert.equal(container.querySelectorAll('.ft-figure')[1].querySelector('[data-passage]'), null);
});
