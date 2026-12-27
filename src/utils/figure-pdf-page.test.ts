import assert from 'node:assert/strict';
import test from 'node:test';
import { FORMULA_GAP, findFigurePage, readFigurePdf, sourcePdfUrl } from './figure-pdf-page.ts';

// Captured caption of arXiv:2611.37168v1 Figure 2; pages below are synthetic.
const CAPTION = 'A Taxonomy of Representative Studies Across Seven Milestones.';
const signal = () => new AbortController().signal;

function document(pages: string[][]) {
  const cleaned: number[] = [];
  const read: number[] = [];
  return {
    cleaned, read, numPages: pages.length,
    getPage: async (number: number) => {
      read.push(number);
      return { getTextContent: async () => ({ items: pages[number - 1].map(str => ({ str })) }), cleanup: () => { cleaned.push(number); } };
    },
  };
}

test('uses only a trusted versioned HTML source to choose the same PDF version', () => {
  assert.equal(sourcePdfUrl('https://arxiv.org/html/2611.37168v1'), 'https://arxiv.org/pdf/2611.37168v1');
  assert.equal(sourcePdfUrl('https://ar5iv.labs.arxiv.org/html/2301.01234v2'), 'https://arxiv.org/pdf/2301.01234v2');
  assert.equal(sourcePdfUrl('https://arxiv.org/html/math.GT/0309136v1'), 'https://arxiv.org/pdf/math.GT/0309136v1');
  for (const url of [
    'https://arxiv.org/html/2611.37168', 'http://arxiv.org/html/2611.37168v1',
    'https://other.example/html/2611.37168v1', 'https://arxiv.org.evil.example/html/2611.37168v1',
    'https://user:pass@arxiv.org/html/2611.37168v1', 'https://arxiv.org:8080/html/2611.37168v1',
    'https://arxiv.org/html/2611.37168v1?version=2', 'https://arxiv.org/html/2611.37168v1#figure',
    'https://arxiv.org/abs/2611.37168v1', 'not a URL',
  ]) assert.equal(sourcePdfUrl(url), '', url);
});

test('matches the complete numbered caption across PDF text fragments and checks every page', async () => {
  const doc = document([
    ['Figure 2 is discussed here, but the caption does not appear.'],
    ['Figure', '2', 'A Taxonomy of Representative Studies', 'Across Seven Milestones.'],
    ['References'],
  ]);
  assert.equal(await findFigurePage(doc, CAPTION, 'Figure 2', signal()), 2);
  assert.deepEqual(doc.read, [1, 2, 3]);
  assert.deepEqual(doc.cleaned, [1, 2, 3]);
});

test('does not mistake prose, another figure number or repeated captions for a unique figure page', async () => {
  assert.equal(await findFigurePage(document([[CAPTION]]), CAPTION, 'Figure 2', signal()), null);
  assert.equal(await findFigurePage(document([[`Figure 3 ${CAPTION}`]]), CAPTION, 'Figure 2', signal()), null);
  assert.equal(await findFigurePage(document([[`Figure 2 ${CAPTION}`], [`Figure 2 ${CAPTION}`]]), CAPTION, 'Figure 2', signal()), null);
  assert.equal(await findFigurePage(document([['No diagrams']]), CAPTION, 'Figure 2', signal()), null);
});

// Captured: the caption of arXiv:2612.03461v1 Figure 1 as its HTML and its PDF give it, shortened.
// The HTML leaves each formula out; the PDF prints its symbols.
const WITH_FORMULAS = `Design space of the two shares ${FORMULA_GAP} and ${FORMULA_GAP}: the balanced-share arc ${FORMULA_GAP} (solid) bounds the feasible region.`;
const PRINTED = 'Design space of the two shares x and y: the balanced-share arc x 2 + y 2 = 1 (solid) bounds the feasible region.';

test('finds a caption whose formulas the PDF prints as symbols, under the label a journal abbreviates', async () => {
  for (const printed of ['Figure 1:', 'FIG. 1.', 'Fig. 1 |']) {
    const doc = document([['As Fig. 1 shows, the design space of the two shares is bounded.'], [`${printed} ${PRINTED}`], ['References']]);
    assert.equal(await findFigurePage(doc, WITH_FORMULAS, 'Figure 1', signal()), 2, printed);
  }
  assert.equal(await findFigurePage(document([[`Fig. 1. ${PRINTED}`]]), WITH_FORMULAS, 'Fig. 1', signal()), 1);
  const opening = `${FORMULA_GAP} is the share of each of the two balanced designs.`;
  assert.equal(await findFigurePage(document([['Figure 1: x is the share of each of the two balanced designs.']]), opening, 'Figure 1', signal()), 1);
});

test('a formula allows only its own symbols: other figures, reordered text and long detours are not the caption', async () => {
  const miss = async (page: string, caption = WITH_FORMULAS) => assert.equal(await findFigurePage(document([[page]]), caption, 'Figure 1', signal()), null, page);
  await miss(`Figure 2: ${PRINTED}`);
  await miss(`Figure 11: ${PRINTED}`);
  await miss('Figure 1: Design space of the two shares x and y: the feasible region (solid) is bounded by the balanced-share arc.');
  await miss(`Figure 1: Design space of the two shares x and ${'the same sentence goes on about something else '.repeat(4)}: the balanced-share arc x 2 + y 2 = 1 (solid) bounds the feasible region.`);
  await miss(`Figure 1 shows it. ${PRINTED}`);
  const opening = `${FORMULA_GAP} is the share of each of the two balanced designs.`;
  await miss('Figure 12: x is the share of each of the two balanced designs.', opening);
  // "Figure 1: 2x" and "Figure 12: x" read alike, so a mention elsewhere must not be taken for the caption.
  assert.equal(await findFigurePage(document([
    ['Figure 1: 2x is the share of each of the two balanced designs.'],
    ['In Figure 1 we see that y is the share of each of the two balanced designs.'],
  ]), opening, 'Figure 1', signal()), null);
  assert.equal(await findFigurePage(document([[`Figure 1: ${PRINTED}`], [`Fig. 1. ${PRINTED}`]]), WITH_FORMULAS, 'Figure 1', signal()), null);
});

test('declines weak captions and documents too long to check completely', async () => {
  const doc = document(Array.from({ length: 101 }, () => ['Figure 2 ' + CAPTION]));
  assert.equal(await findFigurePage(doc, CAPTION, 'Figure 2', signal()), null);
  assert.deepEqual(doc.read, []);
  const small = document([['Figure 2 A diagram.']]);
  assert.equal(await findFigurePage(small, 'A diagram.', 'Figure 2', signal()), null);
  assert.deepEqual(small.read, []);
  const symbols = `${FORMULA_GAP} vs ${FORMULA_GAP} for ${FORMULA_GAP} and ${FORMULA_GAP} at ${FORMULA_GAP} in ${FORMULA_GAP} on ${FORMULA_GAP} with ${FORMULA_GAP} of the ${FORMULA_GAP} set`;
  const prose = document([['Figure 2 compares a vs b for c and d at e in f on g with h of the i set']]);
  assert.equal(await findFigurePage(prose, symbols, 'Figure 2', signal()), null, 'short words between formulas are no caption');
  // Synthetic: signs a PDF prints as symbols leave such a caption whole.
  const signs = `Top-1 ${FORMULA_GAP} and FID ${FORMULA_GAP} at 256 ${FORMULA_GAP} 256 px (${FORMULA_GAP} one std).`;
  assert.equal(await findFigurePage(document([['Other text'], ['Figure 2: Top-1 ↑ and FID ↓ at 256 × 256 px (± one std).']]), signs, 'Figure 2', signal()), 2);
});

test('supports a 64-page paper, releases parsed pages, and stops after cancellation', async () => {
  const pages = Array.from({ length: 64 }, () => ['Other text']);
  pages[5] = ['Figure 2 ' + CAPTION];
  const doc = document(pages);
  assert.equal(await findFigurePage(doc, CAPTION, 'Figure 2', signal()), 6);
  assert.equal(doc.cleaned.length, 64);
  const controller = new AbortController();
  controller.abort();
  const cancelled = document(pages);
  await assert.rejects(findFigurePage(cancelled, CAPTION, 'Figure 2', controller.signal), { name: 'AbortError' });
  assert.deepEqual(cancelled.read, []);
});

test('reads PDF bytes and refuses non-PDF responses and HTTP failures', async () => {
  const bytes = new TextEncoder().encode('%PDF-1.7\nbody');
  assert.deepEqual(await readFigurePdf(new Response(bytes, { headers: { 'content-type': 'application/pdf' } }), signal()), bytes);
  await assert.rejects(readFigurePdf(new Response('html', { headers: { 'content-type': 'text/html' } }), signal()), /did not return a PDF/);
  await assert.rejects(readFigurePdf(new Response('html', { headers: { 'content-type': 'application/pdf' } }), signal()), /did not return a PDF/);
  await assert.rejects(readFigurePdf(new Response('', { status: 413 }), signal()), /too large/);
  await assert.rejects(readFigurePdf(new Response('', { status: 503 }), signal()), /could not be downloaded/);
});

test('cancels oversized streams when content length is absent or misleading', async () => {
  for (const length of [null, '10']) {
    const headers = new Headers({ 'content-type': 'application/pdf' });
    if (length) headers.set('content-length', length);
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(17 * 1024 * 1024)); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(readFigurePdf(new Response(stream, { headers }), signal()), /too large/);
    assert.equal(cancelled, true);
  }
});

test('cancels a stalled PDF body when the user leaves', async () => {
  let cancelled = false;
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const reading = readFigurePdf(new Response(stream, { headers: { 'content-type': 'application/pdf' } }), controller.signal);
  controller.abort();
  await assert.rejects(reading, { name: 'AbortError' });
  assert.equal(cancelled, true);
});
