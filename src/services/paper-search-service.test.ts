/**
 * The papers section, from both sources.
 *
 * Fixtures are what OpenAlex and arXiv actually answered through the Worker on
 * 2026-09-22 for the three searches that used to come back wrong, cut down to
 * the fields the ranking and the deduplication read. Live coverage is
 * `scripts/diagnostics/search-coverage-check.mjs`; this file pins the merge.
 */

import type { Paper } from '../models/paper.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARXIV_SEARCH_TIMEOUT_MS,
  DEFAULT_PAPER_SEARCH_PROVIDERS,
  arxivIdFromSearchText,
  arxivSearchMiss,
  doiFromSearchText,
  doiSearchMiss,
  openReviewSearchPapers,
  searchPapersAcrossSources,
} from './paper-search-service.ts';
import { OPENALEX_SEARCH_TYPES } from '../utils/open-alex-work.ts';
import { openAlexClient } from './open-alex-client.ts';
import type { OpenReviewNote } from './open-review-service.ts';
import { mapOpenReviewNote } from './open-review-service.ts';

const openAlexPaper = (id: string, title: string, extra: Partial<Paper> & { citations?: number } = {}): Paper => ({
  id: `openalex:${id}`,
  title,
  abstract: extra.abstract || 'No abstract available.',
  authors: extra.authors || [{ name: 'Someone Else' }],
  doi: extra.doi || null,
  arxivId: extra.arxivId,
  year: extra.year || 2024,
  citationsCount: extra.citations || 0,
  provider: 'openalex_search',
  sources: { primary: 'openalex', enrichedBy: [] },
});

const arxivPaper = (arxivId: string, title: string, extra: Partial<Paper> & { citations?: number } = {}): Paper => ({
  id: arxivId,
  arxivId,
  title,
  abstract: extra.abstract || '',
  authors: extra.authors || [{ name: 'Someone Else' }],
  doi: extra.doi || '',
  year: extra.year || 2023,
  sources: { primary: 'arxiv', enrichedBy: [] },
});

const providersWith = ({ openAlex = [], arxiv = [] }: { openAlex?: Paper[]; arxiv?: Paper[] } = {}) => ({
  searchOpenAlex: async () => ({ papers: openAlex, total: openAlex.length }),
  searchArxiv: async () => arxiv,
});

test('"llama 2": the paper OpenAlex cannot name arrives from arXiv and ranks first', async () => {
  const papers = await searchPapersAcrossSources('llama 2', {
    providers: providersWith({
      openAlex: [
        // Starts with "Llama 2" too, and OpenAlex ranks it above everything
        // arXiv adds: only the covered share of the title separates the two.
        openAlexPaper('W4385495736', "Llama 2: Early Adopters' Utilization of Meta's New Open-Source Pretrained Model", { citations: 31 }),
        openAlexPaper('W4392504747', 'Systematic analysis of ChatGPT, Google search and Llama 2 for clinical decision support', { citations: 211 }),
        openAlexPaper('W3166262177', 'Nanobodies from camelid mice and llamas neutralize SARS-CoV-2 variants', { citations: 253 }),
        openAlexPaper('W4392164233', 'Comparing the performance of ChatGPT GPT-4, Bard, and Llama-2 in the Taiwan Psychiatric Licensing Examination'),
      ],
      arxiv: [
        arxivPaper('2308.13032', 'Financial News Analytics Using Fine-Tuned Llama 2 GPT Model'),
        arxivPaper('2402.00402', 'Investigating Bias Representations in Llama 2 Chat via Activation Steering'),
        arxivPaper('2307.09288', 'Llama 2: Open Foundation and Fine-Tuned Chat Models', { authors: [{ name: 'Hugo Touvron' }] }),
      ],
    }),
  });

  assert.equal(papers[0].arxivId, '2307.09288');
  assert.equal(papers[0].title, 'Llama 2: Open Foundation and Fine-Tuned Chat Models');
  assert.equal(papers[1].title, "Llama 2: Early Adopters' Utilization of Meta's New Open-Source Pretrained Model");
  assert.equal(papers.length, 6);
  assert.ok(!papers.some(paper => paper.title.includes('Nanobodies')), 'unrelated llama token overlap is excluded');
});

test('"segment anything": the original from OpenAlex leads once conference papers are allowed', async () => {
  const papers = await searchPapersAcrossSources('segment anything', {
    providers: providersWith({
      openAlex: [
        openAlexPaper('W4390874575', 'Segment Anything', {
          doi: '10.1109/iccv51070.2023.00371', citations: 10567, authors: [{ name: 'Alexander Kirillov' }],
        }),
        openAlexPaper('W4391109864', 'Segment anything in medical images', { doi: '10.1038/s41467-024-44824-z', citations: 2823 }),
        openAlexPaper('W4385481295', 'Segment anything model for medical image analysis: An experimental study'),
      ],
      arxiv: [
        // The same paper under its arXiv id: one result, not two.
        arxivPaper('2304.02643', 'Segment Anything', { authors: [{ name: 'Alexander Kirillov' }] }),
        arxivPaper('2306.12156', 'Fast Segment Anything'),
      ],
    }),
  });

  assert.equal(papers[0].title, 'Segment Anything');
  assert.equal(papers.filter(paper => paper.title === 'Segment Anything').length, 1, 'merged, not duplicated');
  assert.equal(papers[0].arxivId, '2304.02643', 'the merged record knows its arXiv id');
  assert.equal(papers[0].doi, '10.1109/iccv51070.2023.00371', 'and keeps the DOI OpenAlex gave it');
});

test('"FC-CLIP": found through its abstract from either side and kept as one paper', async () => {
  const title = 'Convolutions Die Hard: Open-Vocabulary Segmentation with Single Frozen Convolutional CLIP';
  const abstract = 'We propose FC-CLIP, a single-stage framework built on a shared frozen convolutional CLIP backbone.';
  const papers = await searchPapersAcrossSources('FC-CLIP', {
    providers: providersWith({
      openAlex: [
        openAlexPaper('W2126518215', 'Respiratory sinus arrhythmia in humans: how breathing pattern modulates heart rate', { citations: 1107 }),
        openAlexPaper('W2894280539', 'Multilevel Language and Vision Integration for Text-to-Clip Retrieval', { citations: 339 }),
        openAlexPaper('W4385645314', title, { doi: '10.48550/arxiv.2308.02487', abstract, authors: [{ name: 'Qihang Yu' }] }),
      ],
      arxiv: [
        arxivPaper('2308.02487', title, { abstract, authors: [{ name: 'Qihang Yu' }] }),
      ],
    }),
  });

  assert.equal(papers[0].title, title);
  assert.equal(papers.filter(paper => paper.title === title).length, 1);
  assert.equal(papers[0].arxivId, '2308.02487');
});

test('the near-exact title ranks first wherever the provider put it', async () => {
  const title = 'Convolutions Die Hard: Open-Vocabulary Segmentation with Single Frozen Convolutional CLIP';
  const papers = await searchPapersAcrossSources(
    'Convolutions Die Hard: Open-Vocabulary Segmentation with Single Frozen Convolutional CLIP',
    {
      providers: providersWith({
        openAlex: [
          openAlexPaper('W4391547487', 'Towards Open Vocabulary Learning: A Survey', { citations: 159 }),
          openAlexPaper('W4385645314', title, { doi: '10.48550/arxiv.2308.02487' }),
        ],
        arxiv: [],
      }),
    },
  );
  assert.equal(papers[0].title, title);
});

test('a slow arXiv never holds the OpenAlex answer', async () => {
  const papers = await searchPapersAcrossSources('segment anything', {
    arxivTimeoutMs: 10,
    providers: {
      searchOpenAlex: async () => ({ papers: [openAlexPaper('W1', 'Segment Anything')] }),
      searchArxiv: () => new Promise(() => {}),
    },
  });
  assert.deepEqual(papers.map(paper => paper.title), ['Segment Anything']);
});

test('a dead arXiv leaves the OpenAlex answer whole', async () => {
  const papers = await searchPapersAcrossSources('segment anything', {
    providers: {
      searchOpenAlex: async () => ({ papers: [openAlexPaper('W1', 'Segment Anything')] }),
      searchArxiv: async () => { throw new Error('No se pudo conectar con arXiv'); },
    },
  });
  assert.equal(papers.length, 1);
});

test('an arXiv failure cannot become an empty successful search', async () => {
  const failure = new Error('arXiv unavailable');
  for (const openAlex of [[], [openAlexPaper('W1', 'Unrelated title')]]) {
    await assert.rejects(searchPapersAcrossSources("The Last Harness You'll Ever Build", {
      providers: {
        searchOpenAlex: async () => ({ papers: openAlex }),
        searchArxiv: async () => { throw failure; },
      },
    }), error => error instanceof Error && error.cause === failure);
  }
});

test('an arXiv timeout cannot become an empty successful search', async () => {
  await assert.rejects(searchPapersAcrossSources("The Last Harness You'll Ever Build", {
    arxivTimeoutMs: 10,
    providers: {
      searchOpenAlex: async () => ({ papers: [] }),
      searchArxiv: () => new Promise(() => {}),
    },
  }), { name: 'TimeoutError' });
});

test('two successful empty sources still return no results', async () => {
  assert.deepEqual(await searchPapersAcrossSources('No matching paper', { providers: providersWith() }), []);
});

test('the complete Harness title survives merging and filtering', async () => {
  const title = "The Last Harness You'll Ever Build";
  const papers = await searchPapersAcrossSources(title, {
    providers: providersWith({ openAlex: [openAlexPaper('W7155562078', title, {
      doi: '10.48550/arxiv.2604.21003', authors: [{ name: 'Haebin Seong' }],
    })] }),
  });
  assert.deepEqual(papers.map(paper => paper.title), [title]);
  assert.equal(papers[0].doi, '10.48550/arxiv.2604.21003');
});

test('a dead OpenAlex still shows what arXiv found', async () => {
  const papers = await searchPapersAcrossSources('llama 2', {
    providers: {
      searchOpenAlex: async () => { throw new Error('OpenAlex rate limit is active'); },
      searchArxiv: async () => [arxivPaper('2307.09288', 'Llama 2: Open Foundation and Fine-Tuned Chat Models')],
    },
  });
  assert.equal(papers[0].arxivId, '2307.09288');
});

test('both sources dead rejects with OpenAlex\'s own error, so the page can read the rate limit', async () => {
  const rateLimit = Object.assign(new Error('OpenAlex rate limit reached'), { code: 'rate_limited', status: 429 });
  await assert.rejects(
    searchPapersAcrossSources('llama 2', {
      providers: {
        searchOpenAlex: async () => { throw rateLimit; },
        searchArxiv: async () => [],
      },
    }),
    error => error === rateLimit,
  );
});

test('the slice is ten, after the merge and the ranking', async () => {
  const filler = Array.from({ length: 25 }, (_, index) => openAlexPaper(`W${index}`, `Derivative paper ${index} about segment anything`));
  const papers = await searchPapersAcrossSources('segment anything', {
    providers: providersWith({ openAlex: filler, arxiv: [arxivPaper('2304.02643', 'Segment Anything')] }),
  });
  assert.equal(papers.length, 10);
  assert.equal(papers[0].title, 'Segment Anything');
});

test('an empty query asks nobody', async () => {
  let asked = 0;
  const papers = await searchPapersAcrossSources('   ', {
    providers: { searchOpenAlex: async () => { asked += 1; }, searchArxiv: async () => { asked += 1; } },
  });
  assert.deepEqual(papers, []);
  assert.equal(asked, 0);
});

test('the default OpenAlex provider searches with the wider type list', async () => {
  // The default provider is the adapter with `types` pinned; it is checked by
  // shape here because it reaches the network. The value it pins is what the
  // adapter test verifies ends up in the filter.
  assert.equal(typeof DEFAULT_PAPER_SEARCH_PROVIDERS.searchOpenAlex, 'function');
  assert.equal(typeof DEFAULT_PAPER_SEARCH_PROVIDERS.searchArxiv, 'function');
  assert.deepEqual([...OPENALEX_SEARCH_TYPES], ['article', 'conference-paper', 'review', 'preprint']);
  assert.ok(ARXIV_SEARCH_TIMEOUT_MS < 6_000, 'inside the deadline the callers give the papers section');
});

test('a slow OpenAlex cannot discard an available arXiv paper and is cancelled', async () => {
  let upstreamSignal: AbortSignal | undefined;
  const papers = await searchPapersAcrossSources('llama 2', {
    openAlexTimeoutMs: 10,
    providers: {
      searchOpenAlex: (_query, options) => { upstreamSignal = options.signal; return new Promise(() => {}); },
      searchArxiv: async () => [arxivPaper('2307.09288', 'Llama 2: Open Foundation and Fine-Tuned Chat Models')],
    },
  });
  assert.equal(papers[0].arxivId, '2307.09288');
  assert.equal(upstreamSignal?.aborted, true);
});


test('title filtering preserves provider matches for identifiers', async () => {
  for (const query of ['hep-th/9901001', 'doi:10.1000/example', 'W12345']) {
    const papers = await searchPapersAcrossSources(query, {
      providers: providersWith({ openAlex: [openAlexPaper('W12345', 'A provider-identified work')], arxiv: [] }),
    });
    assert.equal(papers.length, 1, query);
  }
});

test('a query in another script is filtered by its titles like a Latin one', async () => {
  const papers = await searchPapersAcrossSources('深度学习', {
    providers: providersWith({ openAlex: [
      openAlexPaper('W1', 'A provider-identified work'),
      openAlexPaper('W2', '基于深度学习的图像识别技术研究'),
    ], arxiv: [] }),
  });
  assert.deepEqual(papers.map(paper => paper.id), ['openalex:W2']);
});

// What `/sources/openreview` answered on 2026-11-10 for this title, cut down
// to the fields these tests need. Neither OpenAlex nor arXiv has the paper.
const cognitiveSecurityNote: OpenReviewNote = {
  id: '5pShDP8LSm',
  forum: '5pShDP8LSm',
  domain: 'ICLR.cc/2026/Workshop/AIWILD',
  pdate: 1772406509750,
  content: {
    title: { value: 'Position: AI Development Should Prioritize Cognitive Security' },
    venue: { value: 'ICLR 2026 AIWILD' },
    venueid: { value: 'ICLR.cc/2026/Workshop/AIWILD' },
  },
};
const openReviewPaper = (note: OpenReviewNote = cognitiveSecurityNote) => mapOpenReviewNote(note)!;

test('a paper only OpenReview holds is found by its title', async () => {
  const papers = await searchPapersAcrossSources('Position: AI Development Should Prioritize Cognitive Security', {
    providers: {
      searchOpenAlex: async () => ({ papers: [openAlexPaper('W3081459360', 'Automated influence and the challenge of cognitive security')] }),
      searchArxiv: async () => [],
      searchOpenReview: async () => [openReviewPaper()],
    },
  });
  assert.deepEqual(papers.map(paper => paper.openReviewId), ['5pShDP8LSm']);
});

test('a slow OpenReview never holds the OpenAlex answer', async () => {
  const papers = await searchPapersAcrossSources('segment anything', {
    openReviewTimeoutMs: 10,
    providers: {
      searchOpenAlex: async () => ({ papers: [openAlexPaper('W1', 'Segment Anything')] }),
      searchArxiv: async () => [],
      searchOpenReview: () => new Promise(() => {}),
    },
  });
  assert.deepEqual(papers.map(paper => paper.title), ['Segment Anything']);
});

test('a dead OpenReview leaves the other answers whole', async () => {
  const papers = await searchPapersAcrossSources('segment anything', {
    providers: {
      searchOpenAlex: async () => ({ papers: [openAlexPaper('W1', 'Segment Anything')] }),
      searchArxiv: async () => [],
      searchOpenReview: async () => { throw new Error('/sources/openreview returned 502'); },
    },
  });
  assert.equal(papers.length, 1);
});

test('a dead OpenAlex still shows what OpenReview found', async () => {
  const papers = await searchPapersAcrossSources('Position: AI Development Should Prioritize Cognitive Security', {
    providers: {
      searchOpenAlex: async () => { throw new Error('OpenAlex rate limit is active'); },
      searchArxiv: async () => [],
      searchOpenReview: async () => [openReviewPaper()],
    },
  });
  assert.equal(papers[0].openReviewId, '5pShDP8LSm');
});

test('a submission OpenReview and arXiv both hold is one paper', async () => {
  const title = 'Llama 2: Open Foundation and Fine-Tuned Chat Models';
  const papers = await searchPapersAcrossSources('llama 2', {
    providers: {
      searchOpenAlex: async () => ({ papers: [] }),
      searchArxiv: async () => [arxivPaper('2307.09288', title)],
      searchOpenReview: async () => [openReviewPaper({
        ...cognitiveSecurityNote,
        content: { title: { value: title }, arxiv: { value: '2307.09288' } },
      })],
    },
  });
  assert.deepEqual(papers.map(paper => [paper.arxivId, paper.openReviewId]), [['2307.09288', '5pShDP8LSm']]);
});

test('an identifier is not sent to OpenReview, whose search matches text', async () => {
  const asked: string[] = [];
  await searchPapersAcrossSources('10.48550/arXiv.2307.09288', {
    providers: {
      ...providersWith(),
      searchOpenReview: async query => { asked.push(query); return []; },
    },
  });
  assert.deepEqual(asked, []);
});

test('an archive copy filed under one profile is not a search result', () => {
  // `/sources/openreview?q=llama 2` on 2026-11-10: the same paper twice, each
  // under the one author whose profile archived it.
  const archived = (id: string, author: string): OpenReviewNote => ({
    id,
    forum: id,
    domain: 'OpenReview.net/Archive',
    content: {
      title: { value: 'Llama 2: Open Foundation and Fine-Tuned Chat Models' },
      authors: { value: [author] },
    },
  });
  const papers = openReviewSearchPapers([
    archived('hGtV1kd9BA', 'Sharan Narang'),
    archived('UYZJpVEkvq', 'Amjad Almahairi'),
    cognitiveSecurityNote,
  ]);
  assert.deepEqual(papers.map(paper => paper.openReviewId), ['5pShDP8LSm']);
});

test('a pasted OpenReview link is looked up by its id, and nobody is asked to match its text', async () => {
  const asked: string[] = [];
  const providers = {
    searchOpenAlex: async () => { asked.push('openalex'); return { papers: [openAlexPaper('W1', 'Unrelated')] }; },
    searchArxiv: async () => { asked.push('arxiv'); return []; },
    searchOpenReview: async () => { asked.push('openreview search'); return []; },
    findOpenReviewPaper: async (id: string) => { asked.push(`openreview ${id}`); return id === '5pShDP8LSm' ? openReviewPaper() : null; },
  };
  const found = await searchPapersAcrossSources('https://openreview.net/forum?id=5pShDP8LSm', { providers });
  assert.deepEqual(found.map(paper => paper.openReviewId), ['5pShDP8LSm']);
  assert.deepEqual(await searchPapersAcrossSources('openreview:unknownNote', { providers }), []);
  assert.deepEqual(asked, ['openreview 5pShDP8LSm', 'openreview unknownNote']);
});

test('an OpenReview that cannot be reached for a pasted link rejects and names itself as the provider', async () => {
  await assert.rejects(
    searchPapersAcrossSources('https://openreview.net/forum?id=5pShDP8LSm', {
      providers: { ...providersWith(), findOpenReviewPaper: async () => { throw new Error('/sources/openreview returned 502'); } },
    }),
    (error: Error & { searchSource?: string }) => /returned 502/.test(error.message) && error.searchSource === 'openreview',
  );
});

test('an arXiv link or id names its paper, whatever page of arXiv it was copied from', () => {
  const cases: Array<[string, string]> = [
    ['https://arxiv.org/abs/2307.09288', '2307.09288'],
    ['https://arxiv.org/abs/2307.09288v2', '2307.09288v2'],
    ['http://www.arxiv.org/abs/2307.09288/', '2307.09288'],
    ['arxiv.org/pdf/2307.09288v2.pdf', '2307.09288v2'],
    ['https://arxiv.org/pdf/2307.09288', '2307.09288'],
    ['https://arxiv.org/html/2307.09288v2#S3', '2307.09288v2'],
    ['https://export.arxiv.org/abs/2307.09288?context=cs', '2307.09288'],
    ['https://arxiv.org/format/2307.09288', '2307.09288'],
    ['  https://arxiv.org/abs/hep-th/9901001v1  ', 'hep-th/9901001v1'],
    ['arXiv:2307.09288', '2307.09288'],
    ['2307.09288', '2307.09288'],
    ['1412.6980', '1412.6980'],
    ['0704.0001', '0704.0001'],
    // arXiv and OpenAlex know it only as math/0601001.
    ['math.AG/0601001', 'math/0601001'],
    ['https://arxiv.org/abs/cs.AI/0601001v2', 'cs/0601001v2'],
    ['cond-mat/0703001', 'cond-mat/0703001'],
    ['hep-th/9108001', 'hep-th/9108001'],
    ['math-ph/0601001', 'math-ph/0601001'],
    ['arxiv.org/abs/2307.09288', '2307.09288'],
    ['www.arxiv.org/pdf/2307.09288v2', '2307.09288v2'],
    ['https://arxiv.org/pdf/hep-th/9901001v1.pdf', 'hep-th/9901001v1'],
    ['arXiv:hep-th/9901001', 'hep-th/9901001'],
    ['arXiv: 2307.09288v2', '2307.09288v2'],
    // The DOI arXiv registers for each paper, bare, as doi: and as a link.
    ['10.48550/arXiv.2307.09288', '2307.09288'],
    ['doi:10.48550/arxiv.2307.09288', '2307.09288'],
    ['https://doi.org/10.48550/arXiv.2307.09288', '2307.09288'],
    ['http://dx.doi.org/10.48550/ARXIV.1412.6980', '1412.6980'],
    ['doi.org/10.48550/arXiv.hep-th/9901001', 'hep-th/9901001'],
    ['https://doi.org/10.48550/arXiv.2307.09288?via=scholar', '2307.09288'],
    // arXiv's "Cite as" line, and an id copied with the end of its reference.
    ['arXiv:2307.09288 [cs.CL]', '2307.09288'],
    ['arXiv:hep-th/9901001 [hep-th]', 'hep-th/9901001'],
    ['arXiv:2307.09288.', '2307.09288'],
    ['https://arxiv.org/abs/2307.09288v2),', '2307.09288v2'],
    ['10.48550/arXiv.2307.09288.', '2307.09288'],
    // A DOI copied with the slash that ends a link, with or without a query after it.
    ['10.48550/arXiv.2307.09288/', '2307.09288'],
    ['doi:10.48550/arXiv.2307.09288/', '2307.09288'],
    ['https://doi.org/10.48550/arXiv.2307.09288/', '2307.09288'],
    ['http://dx.doi.org/10.48550/arXiv.2307.09288/', '2307.09288'],
    ['https://doi.org/10.48550/arXiv.hep-th/9901001/', 'hep-th/9901001'],
    ['10.48550/arXiv.2307.09288/?via=scholar', '2307.09288'],
    ['doi:10.48550/arXiv.2307.09288/?via=scholar', '2307.09288'],
    ['https://doi.org/10.48550/arXiv.2307.09288/?via=scholar', '2307.09288'],
    ['http://dx.doi.org/10.48550/arXiv.2307.09288/?via=scholar', '2307.09288'],
    ['https://doi.org/10.48550/arXiv.2307.09288/.', '2307.09288'],
    ['https://arxiv.org/abs/2307.09288/.', '2307.09288'],
    // A BibTeX url field's link, with arXiv: inside it.
    ['https://arxiv.org/abs/arXiv:2307.09288', '2307.09288'],
  ];
  for (const [text, id] of cases) assert.equal(arxivIdFromSearchText(text), id, text);
});

test('text that only looks like an arXiv id is searched as text', () => {
  for (const text of [
    '2307.0928', // half-typed: 2023 ids have five digits after the dot
    '1412.69801', // 2014 ids had four
    '2023.12345', // no thirteenth month
    '1234.5678',
    '0612.1234', // before arXiv's modern ids began (0704)
    'hep-th/0801001', // after the old-style ids ended (0703)
    'hep-th/9107001', // before arXiv began (9108)
    '9912.12345', // the 1990s had no modern ids
    '8001.12345',
    'hep-th/9901000', // each month's numbering started at 001
    '2307.00000',
    'foo/0601001', // not one of arXiv's archives: arXiv answers with an "Error" entry
    'iso/0501234',
    'a1.b2/0601001',
    'https://arxiv.org/abs/foo/0601001',
    'llama 2',
    'https://arxiv.org/list/cs.CL/recent',
    'https://notarxiv.org/abs/2307.09288',
    'https://arxiv.org/abs/2307.09288 llama',
    '10.48550/arXiv.2399.12345', // arXiv's DOI for an id it could not have issued
    '10.1000/arXiv.2307.09288', // another registrant's DOI
    'https://doi.org/10.48550/arXiv.2307.09288 llama',
    'arXiv:2307.09288 [cs.CL] llama',
  ]) assert.equal(arxivIdFromSearchText(text), '', text);
});

const llama2 = () => arxivPaper('2307.09288', 'Llama 2: Open Foundation and Fine-Tuned Chat Models');

test('a pasted arXiv link is looked up by its id, and nobody is asked to match its text', async () => {
  const asked: string[] = [];
  const providers = {
    searchOpenAlex: async () => { asked.push('openalex'); return { papers: [openAlexPaper('W1', 'Unrelated')] }; },
    searchArxiv: async () => { asked.push('arxiv search'); return []; },
    searchOpenReview: async () => { asked.push('openreview search'); return []; },
    findArxivPaper: async (id: string) => { asked.push(`arxiv ${id}`); return id.startsWith('2307.09288') ? llama2() : null; },
  };
  const found = await searchPapersAcrossSources('https://arxiv.org/abs/2307.09288v2', { providers });
  assert.deepEqual(found.map(paper => paper.arxivId), ['2307.09288']);
  assert.deepEqual(await searchPapersAcrossSources('arXiv:2401.99999', { providers }), []);
  assert.deepEqual(asked, ['arxiv 2307.09288v2', 'arxiv 2401.99999']);
});

test('arXiv\'s DOI for a paper is looked up by its id, like a link, and nobody is asked to match its text', async () => {
  const asked: string[] = [];
  const providers = {
    searchOpenAlex: async () => { asked.push('openalex'); return { papers: [openAlexPaper('W1', 'Unrelated')] }; },
    searchArxiv: async () => { asked.push('arxiv search'); return []; },
    findArxivPaper: async (id: string) => { asked.push(`arxiv ${id}`); return id === '2307.09288' ? llama2() : null; },
  };
  const found = await searchPapersAcrossSources('https://doi.org/10.48550/arXiv.2307.09288', { providers });
  assert.deepEqual(found.map(paper => paper.arxivId), ['2307.09288']);
  const slashed = await searchPapersAcrossSources('https://doi.org/10.48550/arXiv.2307.09288/', { providers });
  assert.deepEqual(slashed.map(paper => paper.arxivId), ['2307.09288']);
  assert.deepEqual(await searchPapersAcrossSources('10.48550/arXiv.2401.99999', { providers }), []);
  assert.deepEqual(asked, ['arxiv 2307.09288', 'arxiv 2307.09288', 'arxiv 2401.99999']);
});

test('an empty answer for a search that names an arXiv paper says arXiv has no paper with that id', () => {
  const cases: Array<[string, string]> = [
    // arXiv's API answered id_list=2401.99999 with totalResults 0 on 2026-12-13.
    ['https://arxiv.org/abs/2401.99999v2', 'arXiv has no paper with the id 2401.99999v2.'],
    ['arXiv:2401.99999', 'arXiv has no paper with the id 2401.99999.'],
    ['2401.99999', 'arXiv has no paper with the id 2401.99999.'],
    ['https://doi.org/10.48550/arXiv.2401.99999', 'arXiv has no paper with the id 2401.99999.'],
    ['math.AG/0601999', 'arXiv has no paper with the id math/0601999.'],
  ];
  for (const [text, message] of cases) assert.equal(arxivSearchMiss(text), message, text);
});

test('a link, arXiv: or DOI whose id arXiv could not have issued says it is not an arXiv id', () => {
  const cases: Array<[string, string]> = [
    ['https://arxiv.org/abs/2399.12345', '2399.12345'],
    ['arXiv:2307.0928', '2307.0928'],
    ['https://arxiv.org/abs/foo/0601001', 'foo/0601001'],
    ['10.48550/arXiv.2399.12345', '2399.12345'],
    ['https://doi.org/10.48550/arXiv.2399.12345/', '2399.12345'],
  ];
  for (const [text, id] of cases) {
    assert.equal(arxivSearchMiss(text), `${id} is not an arXiv id. arXiv ids look like 2307.09288 or hep-th/9901001.`, text);
  }
});

test('a search that names no arXiv paper keeps the ordinary empty state', () => {
  for (const text of [
    'llama 2', '2307.0928', '10.1000/example', 'https://arxiv.org/list/cs.CL/recent', '',
    // An arXiv: or link with no id after it: punctuation, a subject class, an archive, no digit.
    'arXiv:.', 'arXiv:)', 'https://arxiv.org/abs/.', 'arXiv: [cs.CL]',
    'arXiv:a', 'arXiv:cs.CL]', 'https://arxiv.org/abs/cs.CL', 'arXiv:hep-th/',
    // Or with characters no arXiv id has.
    'arXiv:2307.09288[cs.CL]', 'arXiv:2307.09288?', 'arXiv:(2307.09288)',
  ]) {
    assert.equal(arxivSearchMiss(text), null, text);
  }
});

test('the arXiv explanation is for the papers and all scopes only', () => {
  assert.equal(arxivSearchMiss('arXiv:2401.99999', 'papers'), 'arXiv has no paper with the id 2401.99999.');
  assert.equal(arxivSearchMiss('arXiv:2401.99999', 'all'), 'arXiv has no paper with the id 2401.99999.');
  for (const scope of ['authors', 'topics', 'institutions', 'projects']) assert.equal(arxivSearchMiss('arXiv:2401.99999', scope), null, scope);
});

test('a bare arXiv id is looked up beside the text search, and its paper leads once', async () => {
  const asked: string[] = [];
  const found = await searchPapersAcrossSources('2307.09288', {
    providers: {
      searchOpenAlex: async () => {
        asked.push('openalex');
        return { papers: [openAlexPaper('W9', 'Cites 2307.09288'), openAlexPaper('W1', 'Llama 2', { arxivId: '2307.09288' })] };
      },
      searchArxiv: async () => { asked.push('arxiv search'); return [llama2()]; },
      findArxivPaper: async (id: string) => { asked.push(`arxiv ${id}`); return llama2(); },
    },
  });
  assert.equal(found[0].id, '2307.09288');
  assert.equal(found.filter(paper => paper.arxivId === '2307.09288').length, 1);
  assert.ok(found.some(paper => paper.id === 'openalex:W9'));
  assert.deepEqual(asked.sort(), ['arxiv 2307.09288', 'arxiv search', 'openalex']);
});

test('a bare id no paper has is searched as text, even when the lookup fails', async () => {
  for (const findArxivPaper of [async () => null, async () => { throw new Error('arXiv returned 429'); }]) {
    const found = await searchPapersAcrossSources('2401.99999', {
      providers: { ...providersWith({ openAlex: [openAlexPaper('W9', 'Table 2401.99999')] }), findArxivPaper },
    });
    assert.deepEqual(found.map(paper => paper.id), ['openalex:W9']);
  }
});

test('a half-typed arXiv id is still searched as text', async () => {
  const asked: string[] = [];
  await searchPapersAcrossSources('2307.0928', {
    providers: {
      ...providersWith(),
      findArxivPaper: async (id: string) => { asked.push(id); return null; },
    },
  });
  assert.deepEqual(asked, []);
});

test('an arXiv that cannot be reached for a pasted link rejects and names itself as the provider', async () => {
  await assert.rejects(
    searchPapersAcrossSources('https://arxiv.org/abs/2307.09288', {
      providers: { ...providersWith(), findArxivPaper: async () => { throw new Error('/arxiv returned 503'); } },
    }),
    (error: Error & { searchSource?: string }) => /returned 503/.test(error.message) && error.searchSource === 'arxiv',
  );
  await assert.rejects(
    searchPapersAcrossSources('https://arxiv.org/abs/2307.09288', {
      arxivTimeoutMs: 5,
      providers: { ...providersWith(), findArxivPaper: () => new Promise<null>(() => {}) },
    }),
    (error: Error & { searchSource?: string }) => error.name === 'TimeoutError' && error.searchSource === 'arxiv',
  );
});

test('a cancelled search for a pasted link rejects with the cancellation, not an arXiv outage', async () => {
  const controller = new AbortController();
  let asked = false;
  const searching = searchPapersAcrossSources('https://arxiv.org/abs/2307.09288', {
    signal: controller.signal,
    providers: {
      ...providersWith(),
      findArxivPaper: (_id: string, { signal }: { signal?: AbortSignal } = {}) => new Promise<null>((_resolve, reject) => {
        asked = true;
        if (signal?.aborted) { reject(signal.reason); return; }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    },
  });
  // Cancelled while the lookup is in flight, not before it starts.
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(asked);
  const startedAt = Date.now();
  controller.abort();
  await assert.rejects(searching, (error: Error & { searchSource?: string }) => error.name === 'AbortError' && error.searchSource === undefined);
  assert.ok(Date.now() - startedAt < 1_000, 'the cancellation ends the wait, not the search deadline');
});

test('the default providers look a pasted arXiv id up', () => {
  assert.equal(typeof DEFAULT_PAPER_SEARCH_PROVIDERS.findArxivPaper, 'function');
});

test('the paper a bare id names is shown once, even when a text result shares only its DOI or its subject class', async () => {
  const named = { ...arxivPaper('math/0601001v3', 'A theorem'), doi: '10.1000/journal.1' };
  const found = await searchPapersAcrossSources('math.AG/0601001', {
    providers: {
      ...providersWith({
        openAlex: [openAlexPaper('W1', 'A theorem', { doi: '10.1000/journal.1' }), openAlexPaper('W2', 'Something else')],
        arxiv: [arxivPaper('math.AG/0601001', 'A theorem')],
      }),
      findArxivPaper: async () => named,
    },
  });
  assert.equal(found[0].arxivId, 'math/0601001v3');
  assert.deepEqual(found.filter(paper => paper.title === 'A theorem').length, 1);
});

test('a bare id whose lookup arXiv refused, with no text match either, rejects as arXiv\'s', async () => {
  await assert.rejects(
    searchPapersAcrossSources('2401.99999', {
      providers: { ...providersWith(), findArxivPaper: async () => { throw new Error('arXiv returned 429'); } },
    }),
    (error: Error & { searchSource?: string }) => /429/.test(error.message) && error.searchSource === 'arxiv',
  );
});

// As text, OpenAlex matched 10.1038/nature14539 against titles and abstracts,
// 22,398 works; `works/doi:10.1038/nature14539` is the paper (2026-12-14).
const deepLearning = () => openAlexPaper('W1931339843', 'Deep learning', { doi: '10.1038/nature14539', year: 2015 });

test('a DOI is read from the forms it is pasted in, without the punctuation a reference leaves around it', () => {
  const cases: Array<[string, string]> = [
    ['10.1038/nature14539', '10.1038/nature14539'],
    ['  10.1038/NATURE14539 ', '10.1038/nature14539'],
    ['doi:10.1038/nature14539', '10.1038/nature14539'],
    ['DOI: 10.1038/nature14539', '10.1038/nature14539'],
    ['https://doi.org/10.1038/nature14539', '10.1038/nature14539'],
    ['http://dx.doi.org/10.1038/nature14539', '10.1038/nature14539'],
    ['doi.org/10.1038/nature14539', '10.1038/nature14539'],
    ['HTTPS://DOI.ORG/10.1038/nature14539/', '10.1038/nature14539'],
    ['https://www.doi.org/10.1038/nature14539', '10.1038/nature14539'],
    // Closing punctuation and quotes.
    ['10.1038/nature14539.', '10.1038/nature14539'],
    ['10.1038/nature14539,', '10.1038/nature14539'],
    ['10.1038/nature14539;', '10.1038/nature14539'],
    ['10.1038/nature14539)', '10.1038/nature14539'],
    ['10.1038/nature14539).', '10.1038/nature14539'],
    ['"10.1038/nature14539"', '10.1038/nature14539'],
    ['“https://doi.org/10.1038/nature14539”', '10.1038/nature14539'],
    ["'doi:10.1038/nature14539'", '10.1038/nature14539'],
    // Brackets around it, and a colon after it.
    ['(10.1038/nature14539)', '10.1038/nature14539'],
    ['[10.1038/nature14539]', '10.1038/nature14539'],
    ['<https://doi.org/10.1038/nature14539>', '10.1038/nature14539'],
    ['10.1038/nature14539:', '10.1038/nature14539'],
    // DOIs that hold punctuation of their own keep it.
    ['10.1016/S0140-6736(20)30183-5', '10.1016/s0140-6736(20)30183-5'],
    ['10.1016/S0140-6736(20)30183-5).', '10.1016/s0140-6736(20)30183-5'],
    ['(10.1016/S0140-6736(20)30183-5)', '10.1016/s0140-6736(20)30183-5'],
    ['10.1002/(SICI)1097-4571(199009)41:6<391::AID-ASI1>3.0.CO;2-9', '10.1002/(sici)1097-4571(199009)41:6<391::aid-asi1>3.0.co;2-9'],
    ['https://doi.org/10.1002/(SICI)1097-4571(199009)41:6<391::AID-ASI1>3.0.CO;2-9;', '10.1002/(sici)1097-4571(199009)41:6<391::aid-asi1>3.0.co;2-9'],
    ['<10.1002/(SICI)1097-4571(199009)41:6<391::AID-ASI1>3.0.CO;2-9>', '10.1002/(sici)1097-4571(199009)41:6<391::aid-asi1>3.0.co;2-9'],
    // A link's query and fragment are not the DOI, and its path may be encoded.
    ['https://doi.org/10.1038/nature14539?via=ihub', '10.1038/nature14539'],
    ['https://doi.org/10.1038/nature14539#abstract', '10.1038/nature14539'],
    ['https://doi.org/10.1016%2FS0140-6736%2820%2930183-5', '10.1016/s0140-6736(20)30183-5'],
    ['https://doi.org/10.1016/S0140-6736%2820%2930183-5', '10.1016/s0140-6736(20)30183-5'],
    // What a link encodes is the DOI's own, kept as it is.
    ['https://doi.org/10.1000/x%3A', '10.1000/x:'],
    ['https://doi.org/10.1000/x%29.', '10.1000/x)'],
    // Copied from a PDF or a page with zero-width characters, wherever they
    // fall, before closing punctuation too.
    ['10.1038/nature14539\u200B', '10.1038/nature14539'],
    ['\uFEFF10.1038/nature14539 \u200B', '10.1038/nature14539'],
    ['https://doi.org/10.1038/nature14539\u200D', '10.1038/nature14539'],
    ['\u200B10.1038/nature14539\u200B.', '10.1038/nature14539'],
    ['10.1038/nature14539\u2060', '10.1038/nature14539'],
    ['10.1038/\u200Bnature14539', '10.1038/nature14539'],
    // One closing `.` is the sentence's; two are a link's own when encoded.
    ['(10.1038/nature14539).', '10.1038/nature14539'],
    ['10.1038/nature14539./', '10.1038/nature14539'],
    ['https://doi.org/10.1000/x%2E%2E', '10.1000/x..'],
    // A SICI DOI may end in `#`; only a link has a fragment.
    ['10.1002/(SICI)1097-4571(199009)41:6<391::AID-ASI1>3.0.CO;2-#', '10.1002/(sici)1097-4571(199009)41:6<391::aid-asi1>3.0.co;2-#'],
  ];
  for (const [text, doi] of cases) assert.equal(doiFromSearchText(text), doi, text);
});

test('text that only looks like a DOI, or holds one among other words, is not one', () => {
  for (const text of [
    '', 'deep learning', '10.1038/', '10.5', '10.1038', 'doi:', 'https://doi.org/', 'https://doi.org/10.1038/',
    'see 10.1038/nature14539', '10.1038/nature14539 deep learning',
    // Encoding is read only in a doi.org link, and only a doi.org link is one.
    '10.1038%2Fnature14539', 'https://doi.org/10.1038%2', 'https://example.org/10.1038/nature14539',
    // arXiv's DOIs are arXiv's to look up (`parseArxivSearch`).
    '10.48550/arXiv.2307.09288', 'https://doi.org/10.48550/arXiv.2401.99999', '10.48550/arXiv.2399.12345',
    // A DOI that trails off was cut short, and what is left can name another
    // work (`10.5281/zenodo.12` is a real record).
    '10.1038/nature14539\u2026', '(10.1038/nature14539)\u2026', '(10.1038/nature14539\u2026)',
    '10.5281/zenodo.12...', '10.5281/zenodo.12..', '"10.5281/zenodo.12..."', '10.5281/zenodo.12...,',
    'https://doi.org/10.5281/zenodo.12\u2026', 'https://doi.org/10.5281/zenodo.12...',
    // Whatever closes it, a sentence's `.` or a link's `/` included.
    '10.5281/zenodo.12.../', '"10.5281/zenodo.12\u2026".', '(10.1038/nature14539\u2026).', '10.1038/nature14539\u2026.',
    'https://doi.org/10.5281/zenodo.12.../', 'https://doi.org/10.5281/zenodo.12\u2026/',
  ]) {
    assert.equal(doiFromSearchText(text), '', text);
  }
});

test('a pasted DOI is looked up, its paper is the whole answer, and nobody is asked to match its text', async () => {
  const asked: string[] = [];
  const providers = {
    searchOpenAlex: async () => { asked.push('openalex search'); return { papers: [openAlexPaper('W1', 'Unrelated')] }; },
    searchArxiv: async () => { asked.push('arxiv search'); return []; },
    searchOpenReview: async () => { asked.push('openreview search'); return []; },
    findArxivPaper: async (id: string) => { asked.push(`arxiv ${id}`); return null; },
    findDoiPaper: async (doi: string) => { asked.push(`doi ${doi}`); return doi === '10.1038/nature14539' ? deepLearning() : null; },
  };
  for (const text of ['10.1038/nature14539', 'doi:10.1038/NATURE14539', 'https://doi.org/10.1038/nature14539?via=ihub']) {
    asked.length = 0;
    const found = await searchPapersAcrossSources(text, { providers });
    assert.deepEqual(found.map(paper => paper.title), ['Deep learning'], text);
    assert.deepEqual(asked, ['doi 10.1038/nature14539'], text);
  }
  asked.length = 0;
  assert.deepEqual(await searchPapersAcrossSources('10.1000/no-such-paper', { providers }), []);
  assert.deepEqual(asked, ['doi 10.1000/no-such-paper'], 'a DOI nobody holds is not searched as text either');
});

test('a search that is not a DOI asks the providers it asked before DOIs were looked up', async () => {
  // Recorded against the search before this lookup existed.
  const cases: Array<[string, string[]]> = [
    ['deep learning', ['arxiv search', 'openalex search', 'openreview search']],
    ['10.1038/', ['arxiv search', 'openalex search', 'openreview search']],
    ['10.5', ['arxiv search', 'openalex search', 'openreview search']],
    ['see 10.1038/nature14539', ['arxiv search', 'openalex search', 'openreview search']],
    ['10.1038%2Fnature14539', ['arxiv search', 'openalex search', 'openreview search']],
    ['2307.09288', ['arxiv 2307.09288', 'arxiv search', 'openalex search']],
    ['10.48550/arXiv.2307.09288', ['arxiv 2307.09288']],
    ['https://doi.org/10.48550/arXiv.2401.99999', ['arxiv 2401.99999']],
    ['10.48550/arXiv.2399.12345', ['arxiv search', 'openalex search']],
  ];
  for (const [text, expected] of cases) {
    const asked: string[] = [];
    await searchPapersAcrossSources(text, {
      providers: {
        searchOpenAlex: async () => { asked.push('openalex search'); return { papers: [] }; },
        searchArxiv: async () => { asked.push('arxiv search'); return []; },
        searchOpenReview: async () => { asked.push('openreview search'); return []; },
        findArxivPaper: async (id: string) => { asked.push(`arxiv ${id}`); return null; },
        findDoiPaper: async (doi: string) => { asked.push(`doi ${doi}`); return deepLearning(); },
      },
    });
    assert.deepEqual(asked.sort(), expected, text);
  }
});

test('an empty answer for a search that is a DOI says OpenAlex has no paper with it, in the papers and all scopes', () => {
  assert.equal(doiSearchMiss('https://doi.org/10.1000/No-Such-Paper.'), 'OpenAlex has no paper with the DOI 10.1000/no-such-paper.');
  assert.equal(doiSearchMiss('doi:10.1000/no-such-paper', 'papers'), 'OpenAlex has no paper with the DOI 10.1000/no-such-paper.');
  for (const scope of ['authors', 'topics', 'institutions', 'projects']) assert.equal(doiSearchMiss('10.1000/no-such-paper', scope), null, scope);
  for (const text of ['deep learning', '10.1038/', 'see 10.1038/nature14539', '10.48550/arXiv.2401.99999', '10.48550/arXiv.2399.12345']) {
    assert.equal(doiSearchMiss(text), null, text);
  }
});

test('an OpenAlex that cannot be reached for a pasted DOI rejects and names itself as the provider', async () => {
  const refused = Object.assign(new Error('OpenAlex returned 429'), { status: 429 });
  await assert.rejects(
    searchPapersAcrossSources('10.1038/nature14539', {
      providers: { ...providersWith({ openAlex: [deepLearning()] }), findDoiPaper: async () => { throw refused; } },
    }),
    (error: Error & { searchSource?: string; status?: number }) => error === refused && error.searchSource === 'openalex' && error.status === 429,
  );
  let lookupSignal: AbortSignal | undefined;
  await assert.rejects(
    searchPapersAcrossSources('10.1038/nature14539', {
      openAlexTimeoutMs: 5,
      providers: {
        ...providersWith({ openAlex: [deepLearning()] }),
        findDoiPaper: (_doi: string, { signal }: { signal?: AbortSignal } = {}) => { lookupSignal = signal; return new Promise<null>(() => {}); },
      },
    }),
    (error: Error & { searchSource?: string }) => error.name === 'TimeoutError' && error.searchSource === 'openalex',
  );
  assert.equal(lookupSignal?.aborted, true, 'the late lookup is cancelled');
});

test('a cancelled search for a pasted DOI rejects with the cancellation, not an OpenAlex outage', async () => {
  const controller = new AbortController();
  let asked = false;
  const searching = searchPapersAcrossSources('10.1038/nature14539', {
    signal: controller.signal,
    providers: {
      ...providersWith(),
      findDoiPaper: (_doi: string, { signal }: { signal?: AbortSignal } = {}) => new Promise<null>((_resolve, reject) => {
        asked = true;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    },
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(asked);
  const startedAt = Date.now();
  controller.abort();
  await assert.rejects(searching, (error: Error & { searchSource?: string }) => error.name === 'AbortError' && error.searchSource === undefined);
  assert.ok(Date.now() - startedAt < 1_000, 'the cancellation ends the wait, not the search deadline');
});

// Synthetic, shaped like the OpenAlex work for `10.1038/nature14539`.
const deepLearningWork = { id: 'https://openalex.org/W1931339843', doi: 'https://doi.org/10.1038/nature14539', title: 'Deep learning', publication_date: '2015-05-27', authorships: [], concepts: [] };

test('with the default providers, a pasted DOI is one request: the work by its DOI', async t => {
  const realFetch = openAlexClient.fetchImpl;
  const realBase = openAlexClient.apiBase;
  const realGlobalFetch = globalThis.fetch;
  t.after(() => {
    openAlexClient.fetchImpl = realFetch;
    openAlexClient.apiBase = realBase;
    openAlexClient.clearMemoryCache();
    globalThis.fetch = realGlobalFetch;
  });
  const sent: string[] = [];
  const answer = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    sent.push(`${url.origin}${url.pathname}`);
    return url.pathname.endsWith('/works/doi:10.1038/nature14539')
      ? Response.json(deepLearningWork)
      : Response.json({ error: 'Not found' }, { status: 404 });
  };
  openAlexClient.apiBase = 'https://api.papertok.app';
  openAlexClient.clearMemoryCache();
  openAlexClient.fetchImpl = answer;
  // arXiv and OpenReview would be asked through the global fetch.
  globalThis.fetch = answer;

  const found = await searchPapersAcrossSources('https://doi.org/10.1038/nature14539');
  assert.deepEqual(found.map(paper => paper.title), ['Deep learning']);
  assert.deepEqual(sent, ['https://api.papertok.app/openalex/works/doi:10.1038/nature14539']);
});

test('a retry after a DOI lookup timed out sends a new request instead of joining the one it cancels', async t => {
  const realFetch = openAlexClient.fetchImpl;
  const realBase = openAlexClient.apiBase;
  const held: Array<() => void> = [];
  const pending: Array<Promise<unknown>> = [];
  t.after(async () => {
    // Nothing left waiting may reach the real fetch once that is restored.
    openAlexClient.fetchImpl = async () => Response.json({ error: 'Not found' }, { status: 404 });
    held.splice(0).forEach(release => release());
    await Promise.allSettled(pending);
    openAlexClient.fetchImpl = realFetch;
    openAlexClient.apiBase = realBase;
    openAlexClient.clearMemoryCache();
  });
  const sent: string[] = [];
  let slow = true;
  openAlexClient.apiBase = 'https://api.papertok.app';
  openAlexClient.clearMemoryCache();
  openAlexClient.fetchImpl = async (input, init) => {
    sent.push(new URL(String(input)).pathname);
    if (!slow) return Response.json(deepLearningWork);
    return new Promise<Response>((resolve, reject) => {
      held.push(() => resolve(Response.json(deepLearningWork)));
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  };

  const first = new AbortController();
  const timedOut = searchPapersAcrossSources('10.1038/nature14539', { signal: first.signal, openAlexTimeoutMs: 20 });
  pending.push(timedOut);
  await assert.rejects(timedOut, (error: Error & { searchSource?: string }) => error.name === 'TimeoutError' && error.searchSource === 'openalex');
  slow = false;
  // The reader presses Retry, a later task. It cancels the search it
  // replaces, then starts the next in the same task.
  await new Promise(resolve => setTimeout(resolve, 0));
  first.abort();
  const retried = searchPapersAcrossSources('10.1038/nature14539', { signal: new AbortController().signal });
  pending.push(retried);
  assert.deepEqual((await retried).map(paper => paper.title), ['Deep learning']);
  assert.deepEqual(sent, ['/openalex/works/doi:10.1038/nature14539', '/openalex/works/doi:10.1038/nature14539']);
});
