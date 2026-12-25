import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderApp } from '../../../tests/dom/render-app.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
// After render-app, which makes the jsdom browser these queries read.
import { screen, waitFor } from '@testing-library/react';

const COPY = { id: 'copy', doi: '10.1000/abc', title: 'Optical signals', abstract: 'A series of weak pulses.', authors: [{ name: 'Ada Long' }] };
const RECORD = { id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1000/abc', title: 'Optical signals', display_name: 'Optical signals',
  type: 'article', publication_year: 2015, publication_date: '2015-03-02', cited_by_count: 26, authorships: [{ author: { display_name: 'Ada Long' }, institutions: [] }] };

// A reader who has not asked for less motion. Framer Motion reads this once per
// process, so these tests have a file of their own.
window.matchMedia = media => ({
  matches: false, media, onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
});

for (const answers of [true, false]) {
  test(`a paper that opens with its copy stays whole when its provider ${answers ? 'answers' : 'fails'}`, async t => {
    mockDesktop(() => null);
    Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
    t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); Reflect.deleteProperty(document, 'fonts'); });
    const app = await renderApp('/paper/ZG9pOjEwLjEwMDAvYWJj', { paper: COPY });
    try {
      const provider = app.worker.hold('/openalex/works/doi:10.1000/abc');
      const heading = await screen.findByRole('heading', { level: 1, name: COPY.title }, { timeout: 15_000 });
      const page = heading.closest<HTMLElement>('.public-paper-card')!;
      await provider.requested();
      await waitFor(() => assert.equal(Number(page.style.opacity || 1), 1));
      const faded: string[] = [];
      const watch = new window.MutationObserver(() => { if (Number(page.style.opacity || 1) < 1) faded.push(page.style.opacity); });
      watch.observe(page, { attributes: true, attributeFilter: ['style'] });
      t.after(() => watch.disconnect());
      if (answers) {
        provider.answer(RECORD);
        await waitFor(() => assert.ok(screen.getAllByText('2015').length));
      } else {
        provider.refuse(503, 'openalex_unavailable');
      }
      await new Promise(resolve => { setTimeout(resolve, 700); });
      assert.ok(heading.isConnected);
      assert.deepEqual(faded, []);
    } finally {
      await app.stop();
    }
  });
}
