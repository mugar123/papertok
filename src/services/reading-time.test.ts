import test from 'node:test';
import assert from 'node:assert/strict';
import type { FullText } from '../utils/full-text.ts';
import type { getFullText } from './full-text-service.ts';
import { askReadingMinutes, knownReadingMinutes } from './reading-time.ts';

const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ');
const doc = (count: number): FullText => ({ source: 'arxiv', sourceUrl: 'https://arxiv.org/abs/2401.10001', abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: words(count) }] }], references: [], notes: [], conversionErrors: 0 });

test('a paper is timed once: a second ask while the first is out, and every ask after, fetch nothing more', async () => {
  const paper = { id: 'arxiv:2401.10001', arxivId: '2401.10001' };
  let fetched = 0;
  const load = () => { fetched += 1; return Promise.resolve({ doc: doc(2300), failed: false }); };
  assert.equal(knownReadingMinutes(paper), undefined);
  const [first, second] = await Promise.all([askReadingMinutes(paper, load), askReadingMinutes(paper, load)]);
  assert.equal(first, second);
  assert.equal(typeof first, 'number');
  assert.equal(knownReadingMinutes(paper), first);
  assert.equal(await askReadingMinutes(paper, load), first);
  assert.equal(fetched, 1);
});

test('a paper with no text to time says so and is not asked about again', async () => {
  const paper = { id: 'arxiv:2401.10002', arxivId: '2401.10002' };
  let fetched = 0;
  const load = () => { fetched += 1; return Promise.resolve({ doc: null, failed: false }); };
  assert.equal(await askReadingMinutes(paper, load), null);
  assert.equal(knownReadingMinutes(paper), null);
  assert.equal(await askReadingMinutes(paper, load), null);
  assert.equal(fetched, 1);
});

test('a lookup that could not tell is forgotten, so the next ask tries again', async () => {
  const paper = { id: 'arxiv:2401.10003', arxivId: '2401.10003' };
  const answers = [{ doc: null, failed: true }, { doc: doc(460), failed: false }];
  const load = () => Promise.resolve(answers.shift()!);
  assert.equal(await askReadingMinutes(paper, load), undefined);
  assert.equal(knownReadingMinutes(paper), undefined);
  assert.equal(typeof await askReadingMinutes(paper, load), 'number');
});

test('a paper no source could hold as text is known to have none without a lookup', async () => {
  const paper = { id: 'doi:none' };
  let fetched = 0;
  const load = () => { fetched += 1; return Promise.resolve({ doc: null, failed: false }); };
  assert.equal(await askReadingMinutes(paper, load), null);
  assert.equal(fetched, 0);
});

test('a lookup that throws could not tell either, and does not stand in the way of the next ask', async () => {
  const paper = { id: 'arxiv:2401.10004', arxivId: '2401.10004' };
  const failing = () => Promise.reject(new Error('refused'));
  assert.equal(await askReadingMinutes(paper, failing), undefined);
  assert.equal(typeof await askReadingMinutes(paper, () => Promise.resolve({ doc: doc(460), failed: false })), 'number');
});

test('bounds known reading times to 500 entries while preserving cached null answers', async () => {
  const counts = new Map<string, number>();
  const load: typeof getFullText = paper => {
    const id = paper.id ?? '';
    counts.set(id, (counts.get(id) ?? 0) + 1);
    return Promise.resolve({ doc: id === 'arxiv:2402.00000' ? null : doc(460), failed: false });
  };
  const paper = (index: number) => ({ id: `arxiv:2402.${String(index).padStart(5, '0')}`, arxivId: `2402.${String(index).padStart(5, '0')}` });

  for (let i = 0; i < 500; i += 1) await askReadingMinutes(paper(i), load);
  // Touch entry 0 (a negative null cache hit) so entry 1 becomes least recently used.
  assert.equal(knownReadingMinutes(paper(0)), null);
  assert.equal(await askReadingMinutes(paper(0), load), null);
  assert.equal(counts.get(paper(0).id), 1);

  await askReadingMinutes(paper(500), load);
  assert.equal(knownReadingMinutes(paper(0)), null, 'recently accessed negative cache entry stays cached');
  assert.equal(knownReadingMinutes(paper(1)), undefined, 'least recently used entry was evicted');

  await askReadingMinutes(paper(1), load);
  assert.equal(counts.get(paper(1).id), 2);
});
