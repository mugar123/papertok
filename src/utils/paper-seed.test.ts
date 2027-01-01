import type { PaperAuthor } from '../models/paper.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { hydrateSeededPaper, hydratedAbstract, hydratedAuthors, seedPaintsWhole } from './paper-seed.ts';
import { reviewTagForPaper } from './paper-status.ts';
import { LEGACY_STORED_SUMMARY_CAP, STORED_AUTHOR_CAP, STORED_SUMMARY_CAP, abstractExcerpt, copyOfRecordWithoutCopy } from './reading-library.ts';
import { paperLegacyAdapter } from '../models/paper.ts';
import { buildSavedPaperPayload } from './saved-paper-payload.ts';
import { listPaper } from './list-paper-copies.ts';
import { authorExplorerPath } from './explorer-paths.ts';

test('a handed-over copy paints only when it carries a title and a real abstract', () => {
  assert.equal(seedPaintsWhole({ title: 'T', abstract: 'Despite growing interest in open access…' }), true);
  assert.equal(seedPaintsWhole({ title: 'T', abstract: 'No abstract available.' }), false,
    'the legacy adapter\'s placeholder is not an abstract');
  assert.equal(seedPaintsWhole({ title: 'T', abstract: 'Resumen no disponible.' }), false);
  assert.equal(seedPaintsWhole({ title: 'T', abstract: '' }), false);
  assert.equal(seedPaintsWhole({ title: 'T' }), false);
  assert.equal(seedPaintsWhole({ title: '', abstract: 'Words.' }), false);
  assert.equal(seedPaintsWhole(null), false);
});

/**
 * The paper page hydrates a stored copy from the providers, and the provider
 * that answers a DOI is OpenAlex — which files the same paper under another
 * branch, prints the authors its own way and carries its own abstract, under
 * its own id. The hydrated paper is the provider's, with the copy laid over
 * it where the copy speaks.
 */
const seed = {
  id: 'openalex:W77',
  title: 'Neuromimetic Circuits with Synaptic Devices Based on Strongly Correlated Electron Systems',
  authors: [{ name: 'Ha, Sieu D.' }, { name: 'Shi, Jian' }, { name: 'Meroz, Yasmine' }],
  abstract: 'Strongly correlated electron systems such as the rare-earth nickelates can exhibit synapselike behaviour.',
  primaryCategory: 'cond-mat.str-el',
  categories: ['cond-mat.str-el', 'cs.ET', 'q-bio.NC'],
  doi: '10.1103/PhysRevApplied.2.064003',
  journal: 'Physical Review Applied',
  year: 2014,
  sources: { primary: 'stored', enrichedBy: [] },
};
const provider = {
  id: 'W77',
  title: 'Neuromimetic circuits with synaptic devices based on strongly correlated electron systems',
  authors: [{ name: 'Sieu D. Ha', id: 'https://openalex.org/A1' }, { name: 'Jian Shi' }, { name: 'Yasmine Meroz' }],
  abstract: 'A crucial feature of biological neural architectures is their ability to learn, and unlearn.',
  categories: ['Electronic circuit', 'Feature (linguistics)'],
  concepts: [({ display_name: 'Electronic circuit' } as import('../models/paper.ts').PaperSubject & Record<string, unknown>)],
  primaryTopic: ({ field: { display_name: 'Electrical & Electronic Engineering' } } as import('../models/paper.ts').PaperSubject),
  doi: 'https://doi.org/10.1103/physrevapplied.2.064003',
  year: 2014,
  published: '2014-12-01',
  citationCount: 58,
  citationCountKnown: true,
  openAccess: true,
  pdfUrl: 'https://arxiv.org/pdf/1411.0000',
  institutions: [{ displayName: 'Harvard' }],
  sources: { primary: 'openalex', enrichedBy: [] },
};

test('opening a paper preserves known institutions when fresh metadata has none', () => {
  const institutions = [{ id: 'https://openalex.org/I97018004', displayName: 'Stanford University' }];
  for (const missing of [undefined, []]) {
    const paper = hydrateSeededPaper({ ...seed, institutions }, { ...provider, institutions: missing });
    assert.deepEqual(paper?.institutions, institutions);
  }
  assert.deepEqual(hydrateSeededPaper({ ...seed, institutions }, provider)?.institutions, provider.institutions);
});

test('the hydrated paper is the provider\'s, keyed and filed as the copy was', () => {
  const paper = hydrateSeededPaper(seed, provider);
  assert.equal(paper!.id, 'openalex:W77', 'the id the read mark and the like are keyed by');
  assert.equal(paper!.primaryCategory, 'cond-mat.str-el', 'the branch the feed filed it under');
  assert.deepEqual(paper!.categories, ['cond-mat.str-el', 'cs.ET', 'q-bio.NC']);
  assert.deepEqual(paper!.authors!.map((a) => (a as PaperAuthor).name), ['Ha, Sieu D.', 'Shi, Jian', 'Meroz, Yasmine'], 'as the reader saw them');
  assert.equal(paper!.abstract, seed.abstract, 'the text the reader read in the feed');
  assert.equal(paper!.title, seed.title);
  assert.equal(paper!.doi, seed.doi);
  assert.equal(paper!.journal, 'Physical Review Applied');
  assert.equal(paper!.citationCount, 58, 'what the copy never carried comes from the provider');
  assert.equal(paper!.openAccess, true);
  assert.equal(paper!.pdfUrl, provider.pdfUrl, 'a link the copy lacked is filled in');
  assert.deepEqual(paper!.institutions, provider.institutions);
  assert.deepEqual(paper!.concepts, provider.concepts);
  assert.equal(paper!.published, '2014-12-01', 'the date is taken fresh');
  assert.equal(paper!.sources!.primary, 'openalex');
});

test('the copy only lays over the provider where it speaks', () => {
  const thin = { id: 'arxiv:2401.12345', title: 'T', authors: [], abstract: 'No abstract available.', categories: [] };
  const paper = hydrateSeededPaper(thin, provider);
  assert.equal(paper!.id, 'arxiv:2401.12345');
  assert.deepEqual(paper!.authors, provider.authors);
  assert.equal(paper!.abstract, provider.abstract, 'the placeholder is not an abstract');
  assert.deepEqual(paper!.categories, provider.categories);
  assert.equal(paper!.primaryCategory, undefined);
  assert.equal(hydrateSeededPaper(null, provider), provider);
  assert.equal(hydrateSeededPaper(seed, null), seed, 'no answer: the copy is the paper, as before');
});

// ENG-84. The search palette hands PubMed's retracted record to the paper
// page, and a list hands a copy that kept the retraction; OpenAlex can answer
// from data that does not have it yet.
test('a retraction the copy states stands over a provider that states none, and the provider\'s stands too', () => {
  const retracted = { ...seed, publicationStatus: 'retracted' as const };
  const published = { ...provider, publicationStatus: 'published' as const };
  assert.equal(reviewTagForPaper(hydrateSeededPaper(retracted, published))?.key, 'retracted');
  assert.equal(reviewTagForPaper(hydrateSeededPaper(seed, { ...provider, publicationStatus: 'retracted' }))?.key, 'retracted');
  assert.equal(hydrateSeededPaper({ ...seed, publicationStatus: 'preprint' }, published)!.publicationStatus, 'published', 'any other status is the provider\'s');
});

// ENG-109: a feed card's abstract can come from Semantic Scholar, which the
// card credits. The search palette hands that card to the paper page, whose
// provider has no abstract or its own.
test('the abstract the page keeps brings the source credited for it', () => {
  const credited = { ...seed, abstractSource: 'semanticscholar' as const };
  assert.equal(hydrateSeededPaper(credited, { ...provider, abstract: 'No abstract available.' })!.abstractSource, 'semanticscholar');
  assert.equal(hydrateSeededPaper(credited, provider)!.abstractSource, 'semanticscholar', 'the text the reader read in the feed stays, and so does its credit');
  // A text as long as a stored copy's cap reads as cut, so the provider's own text replaces it.
  const long = { ...credited, abstract: 'S'.repeat(STORED_SUMMARY_CAP) };
  const hydrated = hydrateSeededPaper(long, provider)!;
  assert.deepEqual([hydrated.abstract, hydrated.abstractSource], [provider.abstract, undefined]);
  // A copy without the field keeps the provider's credit for the same text.
  const recovered = { ...provider, abstract: seed.abstract, abstractSource: 'crossref' as const };
  assert.equal(hydrateSeededPaper(seed, recovered)!.abstractSource, 'crossref');
  assert.equal(hydrateSeededPaper(seed, { ...recovered, abstract: `${seed.abstract} More.` })!.abstractSource, undefined, "the copy's own text is not the provider's");
});

test('a whole stored abstract stays; one cut at the cap gives way to the provider\'s', () => {
  const whole = 'W'.repeat(LEGACY_STORED_SUMMARY_CAP - 1);
  assert.equal(hydratedAbstract(whole, 'Provider text.'), whole);
  const cutLegacy = 'L'.repeat(LEGACY_STORED_SUMMARY_CAP);
  assert.equal(hydratedAbstract(cutLegacy, 'Provider text.'), 'Provider text.', 'cut at the old cap');
  const cutNow = 'N'.repeat(STORED_SUMMARY_CAP);
  assert.equal(hydratedAbstract(cutNow, 'Provider text.'), 'Provider text.', 'cut at the current cap');
  assert.equal(hydratedAbstract(cutNow, 'Resumen no disponible.'), cutNow, 'a cut text still beats no text');
  assert.equal(hydratedAbstract('No abstract available.', 'Provider text.'), 'Provider text.');
  assert.equal(hydratedAbstract('', ''), '');
});

test('the stored authors stay unless the copy was cut and the provider knows more', () => {
  const few = [{ name: 'A' }, { name: 'B' }];
  const more = [{ name: 'A' }, { name: 'B' }, { name: 'C' }];
  assert.equal(hydratedAuthors(few, more), few, 'a short list was not cut; it is how the feed printed them');
  const capped = Array.from({ length: STORED_AUTHOR_CAP }, (_, i) => ({ name: `A${i}` }));
  const all = [...capped, { name: 'Z' }];
  assert.equal(hydratedAuthors(capped, all), all);
  assert.equal(hydratedAuthors(capped, capped.slice(0, 5)), capped, 'the provider knowing fewer is no reason to drop any');
  assert.equal(hydratedAuthors([], more), more);
});

test('hydration preserves printed author names while keeping the provider\'s verified identities', () => {
  const paper = hydrateSeededPaper(seed, provider)!;
  assert.equal(authorExplorerPath(paper.authors![0], paper),
    '/explorer/author/A1?name=Ha%2C%20Sieu%20D.');
  const ambiguous = hydratedAuthors([{ name: 'J. Smith' }], [
    { name: 'John Smith', id: 'https://openalex.org/A2' },
    { name: 'Jane Smith', id: 'https://openalex.org/A3' },
  ]);
  assert.deepEqual(ambiguous, [{ name: 'J. Smith' }]);
});


test('arXiv hydration replaces concept-only seed classification as one unit', () => {
  const paper = hydrateSeededPaper(provider, {
    primaryCategory: 'cs.IT', categories: ['cs.IT', 'math.IT'], allCategories: ['cs.IT', 'math.IT'],
    sources: { primary: 'arxiv', enrichedBy: [] },
  });
  assert.equal(paper!.primaryCategory, 'cs.IT');
  assert.deepEqual(paper!.categories, ['cs.IT', 'math.IT']);
  assert.deepEqual(paper!.allCategories, ['cs.IT', 'math.IT']);
  assert.deepEqual(paper!.primaryTopic, provider.primaryTopic);
});

test('OpenAlex fallback cannot replace known arXiv category lists', () => {
  const paper = hydrateSeededPaper(seed, { ...provider, allCategories: ['Electronic circuit'] });
  assert.deepEqual(paper!.allCategories, ['cond-mat.str-el', 'cs.ET', 'q-bio.NC']);
  assert.deepEqual(paper!.primaryTopic, provider.primaryTopic);
});

// A list row of a paper saved before PAP-60 carries the 500 characters the
// record kept, and a savedPapers document keeps 500 too. The paper page took
// that excerpt over the provider's whole abstract: 500 was not a cap it knew.
test('a copy cut at 500 characters gives way to the provider\'s whole abstract', () => {
  const whole = `${'Perfect absorption in the hyperfine levels of molecular spins. '.repeat(19)}End.`.slice(0, 1200);
  const card = { id: '2505.06123', title: 'Perfect absorption', authors: [{ name: 'Author 1' }], summary: whole };
  const provider = paperLegacyAdapter({ id: card.id, title: card.title, summary: whole });
  const record = JSON.parse(JSON.stringify({ paperTitle: card.title, paperAuthors: card.authors, paperAbstract: abstractExcerpt(card) }));
  const rowCopy = listPaper(undefined, undefined, copyOfRecordWithoutCopy(card.id, record))!;
  const savedCopy = paperLegacyAdapter({ id: card.id, ...JSON.parse(JSON.stringify(buildSavedPaperPayload(card, '2026-11-12T10:00:00.000Z'))) });
  for (const [label, copy] of [['the record\'s copy', rowCopy], ['the savedPapers document', savedCopy]] as const) {
    const seeded = paperLegacyAdapter({ ...copy, id: card.id });
    assert.equal(seeded.abstract.length, 500, label);
    assert.equal(hydrateSeededPaper(seeded, provider)?.abstract, whole, label);
  }
});

// The OpenAlex mappers stored a journal's DOI page as the PDF of many copies.
test("the paper page shows the provider's PDF over the DOI page a stored copy kept as its PDF", () => {
  const id = 'openalex:W4408525151';
  const copy = { title: 'Sausage', doi: '10.3390/foods14061019', arxivId: '', pdfUrl: 'https://doi.org/10.3390/foods14061019' };
  const loaded = { id, title: 'Sausage', pdfUrl: 'https://digital.csic.es/bitstream/10261/391008/1/usesausage.pdf' };
  assert.equal(hydrateSeededPaper(paperLegacyAdapter({ ...copy, id }), loaded)?.pdfUrl, loaded.pdfUrl);
  const other = { ...copy, pdfUrl: 'http://example.org/sausage.pdf' };
  assert.equal(hydrateSeededPaper(paperLegacyAdapter({ ...other, id }), loaded)?.pdfUrl, 'http://example.org/sausage.pdf');
});
