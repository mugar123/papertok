import type { OpenAlexWork } from '../services/adapters/open-alex-types.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ENRICHMENT_AUTHORS, formatOpenAlexWorkAsPaper, mapOpenAlexEnrichmentWork, mapOpenAlexWork } from './open-alex-work.ts';
import { journalExplorerLink } from './explorer-paths.ts';
import { PaperBuilder } from '../services/paper-builder.ts';
import { openTargetsForPaper, pdfLinksForPaper } from './paper-open-targets.ts';

// Synthetic works shaped as OpenAlex returns them. The source ids are real:
// American Economic Review is S23254222 (`/sources/issn:0002-8282`, 2026-10-25)
// and arXiv's repository S4306400194.
const work = (source: NonNullable<OpenAlexWork['primary_location']>['source']): OpenAlexWork => ({
  id: 'https://openalex.org/W7000000001',
  doi: 'https://doi.org/10.1257/aer.20260001',
  title: 'Monetary policy and the term structure',
  type: 'article',
  publication_date: '2026-10-01',
  publication_year: 2026,
  primary_location: { is_published: true, landing_page_url: 'https://doi.org/10.1257/aer.20260001', source },
});

test('every work mapper retains a usable ORCID even when the author has no OpenAlex id', () => {
  const record: OpenAlexWork = {
    id: 'https://openalex.org/W7000000001',
    authorships: [
      { author: { display_name: 'Ada Researcher', orcid: 'https://orcid.org/0000-0002-1825-0097' } },
      { author: { display_name: 'Grace Researcher', orcid: '0000-0002-1825-0098' } },
    ],
  };
  for (const paper of [mapOpenAlexWork(record), formatOpenAlexWorkAsPaper(record), mapOpenAlexEnrichmentWork(record)?.enrichment]) {
    assert.deepEqual(paper?.authors?.map(author => typeof author === 'string' ? undefined : author.orcid), [
      '0000-0002-1825-0097', undefined,
    ]);
  }
});

test('every work mapper retains the work institutions and each author affiliation', () => {
  // Trimmed authorships captured from JEPA-ICL (W7239363374) on 2026-12-01.
  const uts = { id: 'https://openalex.org/I114017466', ror: 'https://ror.org/03f0f6041', display_name: 'University of Technology Sydney' };
  const mbzuai = { id: 'https://openalex.org/I4210113480', ror: 'https://ror.org/0258gkt32', display_name: 'Mohamed bin Zayed University of Artificial Intelligence' };
  const record: OpenAlexWork = {
    id: 'https://openalex.org/W7239363374',
    authorships: [
      { author: { id: 'https://openalex.org/A5128754264', display_name: 'Tingjun Dai' }, institutions: [uts] },
      { author: { id: 'https://openalex.org/A5164041563', display_name: 'Jianxiang He' }, institutions: [mbzuai] },
      { author: { id: 'https://openalex.org/A5164056658', display_name: 'Mingfei Han' }, institutions: [mbzuai] },
    ],
  };
  for (const paper of [mapOpenAlexWork(record), formatOpenAlexWorkAsPaper(record), mapOpenAlexEnrichmentWork(record)?.enrichment]) {
    assert.deepEqual(paper?.institutions, [
      { id: 'https://openalex.org/I114017466', ror: 'https://ror.org/03f0f6041', displayName: 'University of Technology Sydney' },
      { id: 'https://openalex.org/I4210113480', ror: 'https://ror.org/0258gkt32', displayName: 'Mohamed bin Zayed University of Artificial Intelligence' },
    ]);
    assert.deepEqual(paper?.authors?.map(author => typeof author === 'string' ? null : author.affiliation), [
      'University of Technology Sydney',
      'Mohamed bin Zayed University of Artificial Intelligence',
      'Mohamed bin Zayed University of Artificial Intelligence',
    ]);
  }
});

test('the enrichment author cap does not drop institutions from later authorships', () => {
  const record: OpenAlexWork = {
    id: 'https://openalex.org/W7000000001',
    authorships: [
      ...Array.from({ length: MAX_ENRICHMENT_AUTHORS }, (_, index) => ({ author: { display_name: `Author ${index}` } })),
      { author: { display_name: 'Last Author' }, institutions: [{ id: 'https://openalex.org/I1', ror: 'https://ror.org/03f0f6041', display_name: 'University of Technology Sydney' }] },
    ],
  };
  const enrichment = mapOpenAlexEnrichmentWork(record)!.enrichment;
  assert.equal(enrichment.authors?.length, MAX_ENRICHMENT_AUTHORS);
  assert.deepEqual(enrichment.institutions, [{ id: 'https://openalex.org/I1', ror: 'https://ror.org/03f0f6041', displayName: 'University of Technology Sydney' }]);
});

test('missing work affiliations stay unknown', () => {
  const enrichment = mapOpenAlexEnrichmentWork({
    id: 'https://openalex.org/W7000000001',
    authorships: [{ author: { id: 'https://openalex.org/A1', display_name: 'Ada Researcher' }, institutions: [] }],
  })!.enrichment;
  assert.equal('institutions' in enrichment, false);
  assert.deepEqual(enrichment.authors, [{ name: 'Ada Researcher', id: 'https://openalex.org/A1' }]);
});

test('a work without a landing page links to doi.org with every character of its DOI', () => {
  // OpenAlex writes the resolver before the DOI's characters unencoded (a
  // lookup on 2026-11-16); this real Wiley DOI ends in `#`. The work is synthetic.
  const doi = '10.1002/(sici)1097-0282(1996)40:1<1::aid-bip1>3.0.co;2-#';
  const paper = mapOpenAlexWork({ ...work(null), doi: `https://doi.org/${doi}`, primary_location: { source: null } });
  assert.equal(paper?.doi, doi);
  assert.equal(paper?.landingPageUrl, 'https://doi.org/10.1002/(sici)1097-0282(1996)40:1%3C1::aid-bip1%3E3.0.co;2-%23');
  // A DOI the encoder refuses keeps the link OpenAlex gave, as before.
  const subPrefix = 'https://doi.org/10.1000.10/123';
  assert.equal(mapOpenAlexWork({ ...work(null), doi: subPrefix, primary_location: { source: null } })?.landingPageUrl, subPrefix);
});

test("a work keeps the OpenAlex id of the journal that published it, and no id when its source is not a journal", () => {
  const journal = work({ id: 'https://openalex.org/S23254222', display_name: 'American Economic Review', type: 'journal' });
  assert.equal(mapOpenAlexWork(journal)?.venueId, 'S23254222');
  assert.equal(mapOpenAlexEnrichmentWork(journal)?.enrichment.venueId, 'S23254222');

  const repository = work({ id: 'https://openalex.org/S4306400194', display_name: 'arXiv (Cornell University)', type: 'repository' });
  assert.equal(mapOpenAlexWork(repository)?.venueId, undefined, 'a repository is not a venue to follow');
  assert.equal(mapOpenAlexEnrichmentWork(repository)?.enrichment.venueId, undefined);

  // OpenAlex types the IMF Working Paper series a journal; the Explorer makes no journal feed of it.
  const series = work({ id: 'https://openalex.org/S4210171147', display_name: 'IMF Working Paper', type: 'journal' });
  assert.equal(mapOpenAlexWork(series)?.venueId, undefined, 'a listed working-paper series is not a journal venue');

  assert.equal(mapOpenAlexWork(work(null))?.venueId, undefined, 'no source, no venue');
  assert.equal(mapOpenAlexWork(work({ display_name: 'A journal without an id', type: 'journal' }))?.venueId, undefined);
});

test('the same OpenAlex work links its journal\'s page through every normalizer', () => {
  const journal = work({ id: 'https://openalex.org/S23254222', display_name: 'American Economic Review', type: 'journal' });
  const expected = { name: 'American Economic Review', path: '/explorer/source/S23254222' };

  assert.deepEqual(journalExplorerLink(mapOpenAlexWork(journal)), expected);
  assert.deepEqual(journalExplorerLink(formatOpenAlexWorkAsPaper(journal)), expected);

  // A card from another source (arXiv, with its own journal reference) takes
  // the id and OpenAlex's name together from the enrichment.
  const arxiv = PaperBuilder.create({ id: '2610.00001', sources: { primary: 'arxiv', enrichedBy: [] }, title: 'Monetary policy', journal: 'Am. Econ. Rev. 116, 1 (2026)' });
  const enriched = PaperBuilder.merge(arxiv, mapOpenAlexEnrichmentWork(journal)!.enrichment, 'openalex');
  assert.deepEqual(journalExplorerLink(enriched), expected);

  // No id: a repository links no journal.
  const repository = work({ id: 'https://openalex.org/S4306400194', display_name: 'arXiv (Cornell University)', type: 'repository' });
  assert.equal(journalExplorerLink(formatOpenAlexWorkAsPaper(repository)), null);
  assert.equal(journalExplorerLink(mapOpenAlexWork(repository)), null);
});

// Real works (OpenAlex, 2025), cut to the fields a search selects and to the
// location fields the mappers read. The journal location of each has no PDF,
// so OpenAlex gives its DOI page as `oa_url`.
const journalLocation = (doi: string, display_name: string): NonNullable<OpenAlexWork['locations']>[number] => ({
  id: `doi:${doi}`, doi: `https://doi.org/${doi}`, is_oa: true, landing_page_url: `https://doi.org/${doi}`, pdf_url: null,
  source: { id: 'https://openalex.org/S1', display_name, type: 'journal' }, is_published: true,
});
const oaWork = (id: string, doi: string, locations: NonNullable<OpenAlexWork['locations']>): OpenAlexWork => ({
  id: `https://openalex.org/${id}`,
  doi: `https://doi.org/${doi}`,
  open_access: { is_oa: true, oa_status: 'gold', oa_url: `https://doi.org/${doi}` },
  primary_location: locations[0],
  locations,
});
const CSIC_PDF = 'https://digital.csic.es/bitstream/10261/391008/1/usesausage.pdf';
const csicLocation = { id: 'pmh:oai:digital.csic.es:10261/391008', is_oa: true, landing_page_url: 'http://hdl.handle.net/10261/391008', pdf_url: CSIC_PDF, source: { id: 'https://openalex.org/S4306400616', display_name: 'DIGITAL.CSIC', type: 'repository' }, is_published: true };
// W4408525151: the PDF is in a repository; PMC lists the work without one.
const FOODS = oaWork('W4408525151', '10.3390/foods14061019', [
  journalLocation('10.3390/foods14061019', 'Foods'),
  csicLocation,
  { id: 'pmh:oai:pubmedcentral.nih.gov:11941666', is_oa: true, landing_page_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11941666/', pdf_url: null, source: { id: 'https://openalex.org/S2764455111', display_name: 'PubMed Central', type: 'repository' }, is_published: true },
  { id: 'pmid:40232055', is_oa: false, landing_page_url: 'https://pubmed.ncbi.nlm.nih.gov/40232055', pdf_url: null, source: { id: 'https://openalex.org/S4306525036', display_name: 'PubMed', type: 'repository' }, is_published: true },
]);
const PMC_PDF = 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11934582/pdf/';
// W4408796528: the only PDF is PubMed Central's.
const TRANSLATIONAL = oaWork('W4408796528', '10.1186/s12967-025-06384-8', [
  journalLocation('10.1186/s12967-025-06384-8', 'Journal of Translational Medicine'),
  { id: 'pmh:oai:pubmedcentral.nih.gov:11934582', is_oa: true, landing_page_url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11934582/', pdf_url: PMC_PDF, source: { id: 'https://openalex.org/S2764455111', display_name: 'PubMed Central', type: 'repository' }, is_published: true },
  { id: 'pmid:40128893', is_oa: false, landing_page_url: 'https://pubmed.ncbi.nlm.nih.gov/40128893', pdf_url: null, source: { id: 'https://openalex.org/S4306525036', display_name: 'PubMed', type: 'repository' }, is_published: true },
]);
// W4411483248: the preprint is on arXiv.
const ASTRONOMY = oaWork('W4411483248', '10.1051/0004-6361/202554680', [
  journalLocation('10.1051/0004-6361/202554680', 'Astronomy and Astrophysics'),
  { id: 'pmh:oai:arXiv.org:2503.17006', doi: 'https://doi.org/10.48550/arxiv.2503.17006', is_oa: true, landing_page_url: 'http://arxiv.org/abs/2503.17006', pdf_url: 'https://arxiv.org/pdf/2503.17006', source: { id: 'https://openalex.org/S4306400194', display_name: 'arXiv', type: 'repository' }, is_published: false },
  { id: 'pmh:oai:pure.mpg.de:item_3674669', is_oa: false, landing_page_url: 'https://hdl.handle.net/21.11116/0000-0011-F97C-A', pdf_url: null, source: { id: 'https://openalex.org/S4306400654', display_name: 'MPG.PuRe', type: 'repository' }, is_published: false },
]);
// W4410755294: the journal page is the only location.
const RESEARCH_NOTES = oaWork('W4410755294', '10.31654/2786-8478-2025-bn-1-7-21', [
  journalLocation('10.31654/2786-8478-2025-bn-1-7-21', 'Research Notes Biology Research'),
]);

// The PDF each mapper gives a work. They agree, so this returns one value.
function mappedPdfUrl(record: OpenAlexWork) {
  const urls = [
    mapOpenAlexWork(record)?.pdfUrl ?? undefined,
    formatOpenAlexWorkAsPaper(record).pdfUrl,
    mapOpenAlexEnrichmentWork(record)?.enrichment.pdfUrl,
  ];
  assert.equal(new Set(urls).size, 1, `every mapper gives the same PDF: ${JSON.stringify(urls)}`);
  return urls[0];
}

test('an oa_url that is an open location\'s PDF is kept as written', () => {
  assert.equal(mappedPdfUrl({ ...FOODS, open_access: { is_oa: true, oa_url: CSIC_PDF } }), CSIC_PDF);
  // OpenAlex's own choice of PMC is kept, as before.
  assert.equal(mappedPdfUrl({ ...TRANSLATIONAL, open_access: { is_oa: true, oa_url: PMC_PDF } }), PMC_PDF);
  // A PDF served over http keeps its scheme.
  const httpPdf = 'http://digital.csic.es/bitstream/10261/391008/1/usesausage.pdf';
  assert.equal(mappedPdfUrl({
    ...FOODS,
    open_access: { is_oa: true, oa_url: httpPdf },
    locations: [FOODS.locations![0], { ...csicLocation, pdf_url: httpPdf }],
  }), httpPdf);
});

test('an oa_url that is the journal\'s DOI page gives the PDF of another open location, not the DOI', () => {
  assert.equal(mappedPdfUrl(FOODS), CSIC_PDF);
  assert.equal(mapOpenAlexWork(FOODS)?.landingPageUrl, 'https://doi.org/10.3390/foods14061019');
  assert.equal(formatOpenAlexWorkAsPaper(FOODS).landingPageUrl, 'https://doi.org/10.3390/foods14061019');
  assert.equal(mapOpenAlexEnrichmentWork(FOODS)?.enrichment.landingPageUrl, 'https://doi.org/10.3390/foods14061019');
  // The reader opens the repository's PDF in a new tab; the Worker relays only hosts it reads.
  assert.deepEqual(pdfLinksForPaper(mapOpenAlexWork(FOODS)), { fullTextUrl: CSIC_PDF, embedUrl: '', relaySourceUrl: '' });

  // arXiv's PDF is framed in the reader, and its full-PDF link is arXiv's too.
  assert.equal(mappedPdfUrl(ASTRONOMY), 'https://arxiv.org/pdf/2503.17006');
  const { fullTextUrl, embedUrl } = pdfLinksForPaper(formatOpenAlexWorkAsPaper(ASTRONOMY));
  assert.equal(embedUrl, 'https://arxiv.org/pdf/2503.17006');
  assert.equal(fullTextUrl, 'https://arxiv.org/pdf/2503.17006');
});

test('a work whose only PDF is in a closed location, or that has no PDF, has no PDF', () => {
  const closed = { ...FOODS, locations: FOODS.locations!.map(location => location === csicLocation ? { ...location, is_oa: false } : location) };
  assert.equal(mappedPdfUrl(closed), undefined);
  assert.equal(mappedPdfUrl(RESEARCH_NOTES), undefined);
  assert.equal(mapOpenAlexWork(RESEARCH_NOTES)?.pdfUrl, null);
  // The reader shows its card for a paper without an open PDF, and the card opens the journal.
  assert.equal(pdfLinksForPaper(mapOpenAlexWork(RESEARCH_NOTES)).fullTextUrl, '');
  assert.deepEqual(openTargetsForPaper(mapOpenAlexWork(RESEARCH_NOTES))[0], { mode: 'external', url: 'https://doi.org/10.31654/2786-8478-2025-bn-1-7-21' });
  assert.equal(mappedPdfUrl({ id: 'https://openalex.org/W1' }), undefined);
});

test('a PDF on doi.org, outside http and https, or first found on PMC is never taken', () => {
  const doiPdf = { ...csicLocation, pdf_url: 'https://doi.org/10.3390/foods14061019' };
  assert.equal(mappedPdfUrl({ ...FOODS, open_access: { is_oa: true, oa_url: doiPdf.pdf_url }, locations: [doiPdf] }), undefined);
  assert.equal(mappedPdfUrl({ ...FOODS, locations: [{ ...doiPdf, pdf_url: 'HTTP://DX.DOI.ORG/10.3390/foods14061019' }, csicLocation] }), CSIC_PDF);
  assert.equal(mappedPdfUrl({ ...FOODS, locations: [{ ...csicLocation, pdf_url: 'ftp://digital.csic.es/usesausage.pdf' }] }), undefined);
  // W4408796528: the DOI page is oa_url and PMC has the only PDF.
  assert.equal(mappedPdfUrl(TRANSLATIONAL), undefined);
  // PMC's older address, over http, is skipped too.
  const oldPmc = { ...TRANSLATIONAL.locations![1], landing_page_url: 'http://www.ncbi.nlm.nih.gov/pmc/articles/PMC11941666/', pdf_url: 'http://www.ncbi.nlm.nih.gov/pmc/articles/PMC11941666/pdf/' };
  assert.equal(mappedPdfUrl({ ...FOODS, locations: [FOODS.locations![0], oldPmc, csicLocation] }), CSIC_PDF);
});
