import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { render } from '@testing-library/react';
import { loadFullTextArticle } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { normalizeUserHighlight } from '../../services/user-highlight-service.ts';
import type { FullText, Inline } from '../../utils/full-text.ts';
import { annotationRange, highlightedText, passageFromRange } from './passage-range.ts';

test('table selections keep their caption, cell and row boundaries when saved and copied', async (t) => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(close);
  const { CSS, NodeFilter } = document.defaultView!;
  Object.assign(globalThis, { CSS, NodeFilter });
  t.after(() => { Reflect.deleteProperty(globalThis, 'CSS'); Reflect.deleteProperty(globalThis, 'NodeFilter'); });
  const text = (value: string): Inline[] => [{ t: 'text', text: value }];
  const doc: FullText = {
    source: 'arxiv', sourceUrl: '', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'table', label: 'Table 1.', caption: text('Model scores'), rows: [
        ['Model', 'Score'], ['Baseline', 'Same score'], ['Variant', 'Same score'],
      ].map((row, i) => row.map(value => ({ header: i === 0, rowSpan: 1, colSpan: 1, content: text(value) }))) },
      { t: 'p', children: text('Discussion continues.') },
    ],
  };
  const paper = paperLegacyAdapter({ id: 'table-test', title: 'Table test', abstract: '' });
  const { container, unmount } = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, { doc, paper })));
  t.after(unmount);
  const restored = container.cloneNode(true) as HTMLElement;
  const [label, caption] = container.querySelector('figcaption')!.childNodes;
  const cells = [...container.querySelectorAll('th, td')].map(cell => cell.firstChild!);
  const prose = container.querySelector('.ft-p')!.firstChild!;
  const geometry = Object.getOwnPropertyDescriptor(window.Range.prototype, 'getClientRects');
  Object.defineProperty(window.Range.prototype, 'getClientRects', {
    configurable: true, value: () => [new window.DOMRect(0, 0, 10, 10)],
  });
  t.after(() => {
    if (geometry) Object.defineProperty(window.Range.prototype, 'getClientRects', geometry);
    else Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
  });
  const cases = [
    { from: label.firstChild!, start: 0, to: caption, end: 5, quote: 'Table 1. Model', copied: 'Table 1. Model' },
    { from: caption, start: 6, to: cells[1], end: 5, quote: 'scores Model Score', copied: 'scores\n\nModel Score' },
    { from: cells[5], start: 0, to: cells[5], end: 10, quote: 'Same score', occurrence: 1, copied: 'Same score' },
    { from: cells[2], start: 4, to: cells[5], end: 4, quote: 'line Same score Variant Same', copied: 'line Same score\n\nVariant Same' },
    { from: cells[5], start: 7, to: prose, end: 10, quote: 'ore', occurrence: 3, endQuote: 'Discussion', copied: 'ore\n\nDiscussion' },
    { from: cells[4], start: 3, to: prose, end: 10, quote: 'iant Same score', endQuote: 'Discussion', copied: 'iant Same score\n\nDiscussion' },
  ];
  for (const sample of cases) {
    const range = document.createRange();
    range.setStart(sample.from, sample.start);
    range.setEnd(sample.to, sample.end);
    const passage = passageFromRange(container, range);
    assert.ok(passage, sample.quote);
    assert.equal(passage.sectionId, 'b0');
    assert.equal(passage.quote, sample.quote);
    assert.equal(passage.occurrence, sample.occurrence ?? 0);
    assert.equal(passage.endSectionId, sample.endQuote ? 'b1' : undefined);
    assert.equal(passage.endQuote, sample.endQuote);
    const stored = normalizeUserHighlight({ ...passage, paragraphIndex: 0, level: 'full-text', paperId: paper.id, note: 'Compare scores' });
    assert.ok(stored);
    assert.equal(stored.note, 'Compare scores');
    const reopened = annotationRange(restored, stored);
    assert.ok(reopened);
    assert.equal(reopened.startContainer.isEqualNode(sample.from), true);
    assert.equal(reopened.startOffset, sample.start);
    assert.equal(reopened.endContainer.isEqualNode(sample.to), true);
    assert.equal(reopened.endOffset, sample.end);
    if (sample.occurrence) assert.equal(reopened.startContainer.parentElement, restored.querySelector('tr:last-child td:last-child'));
    assert.equal(highlightedText(restored, stored), sample.copied);
  }
});
