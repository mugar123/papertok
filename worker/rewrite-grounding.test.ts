import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRewriteGrounding } from './rewrite-grounding.ts';

// Rewrites and source text from the TAC-376 capstone runs (branch
// pablo/capstone-exp2, capstone/runs/): each rewrite as the model wrote it, and
// a short excerpt of the Workers AI extraction the model was given. The
// extraction prints "+" as "þ" and "=" as "¼".

const check = (paragraphs: string[], source: string) => checkRewriteGrounding([{ heading: 'Results', paragraphs }], source);

/** GW150914 (arXiv 1602.03837): abstract, introduction and parameter table as extracted (cases N1, N1r2, N1r4). */
const LIGO_SOURCE = `The signal sweeps upwards in
frequency from 35 to 250 Hz with a peak gravitational-wave strain of 1.0 × 10−21. It matches the waveform
predicted by general relativity for the inspiral and merger of a pair of black holes and the ringdown of the
resulting single black hole. The signal was observed with a matched-filter signal-to-noise ratio of 24 and a
false alarm rate estimated to be less than 1 event per 203 000 years, equivalent to a significance greater
than 5.1σ. The source lies at a luminosity distance of 410þ160−180 Mpc corresponding to a redshift z ¼ 0.09þ0.03−0.04 .
In the source frame, the initial black hole masses are 36þ5−4 M⊙ and 29þ4−4 M⊙, and the final black hole mass is62þ4−4 M⊙, with 3.0þ0.5−0.5 M⊙c2 radiated in gravitational waves. All uncertainties define 90% credible intervals.
The discovery of the binary pulsar system PSR B1913þ16by Hulse and Taylor [20] and subsequent observations of
its energy loss by Taylor and Weisberg [21] demonstrated
Final black hole mass 62þ4−4 M⊙Final black hole spin 0.67þ0.05−0.07Luminosity distance 410þ160−180 Mpc`;

test('flags the light-year conversion the beginner rewrite added to N1, and nothing else in that paragraph', () => {
  // Exp 2 also flagged 230 and 570: they are 410 − 180 and 410 + 160.
  const n1 = 'The source is about 410 megaparsecs away. The range is 230 to 570. A megaparsec is about 3.26 million light-years. The starting black holes weighed about 36 and 29 times the Sun. The final one weighed about 62 Suns. About 3 Suns\' worth of mass became gravitational-wave energy. All ranges are 90% credible intervals. The authors call this the first direct detection of gravitational waves and the first observed black hole merger.';
  assert.deepEqual(check([n1], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['3.26 million'] });

  const n1r2 = 'The source is about 410 megaparsecs away, with a range of $-180$ to $+160$. One megaparsec is about 3.26 million light-years. The two black holes weighed about 36 and 29 times our Sun. The final black hole weighed about 62 Suns. About 3 Suns\' worth of mass was turned into gravitational-wave energy. Each range given is a 90% credible range.';
  assert.deepEqual(check([n1r2], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['3.26 million'] });
});

test('a range computed from a value and its error bars is supported, written with "to" or a dash', () => {
  assert.deepEqual(check(['The source is about 410 megaparsecs away. The range is 230 to 570.'], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['The source is about 410 megaparsecs away (230–570).'], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('an endpoint that no single step from a nearby source number gives is still flagged', () => {
  assert.deepEqual(check(['The source is about 410 megaparsecs away. The range is 230 to 640.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['640'] });
});

test('numbers printed with a thousands separator match the source in another separator', () => {
  const n1 = 'The authors estimate noise would fake such a signal less than once every 203,000 years. That is a significance above $5.1\\sigma$, a standard measure of how unlikely a fluke is.';
  assert.deepEqual(check([n1], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('a set is read as its members, not as one twelve-digit number (N2)', () => {
  const source = 'conv feature maps on an image pyramid, where the\nimage’s shorter sides are s ∈ {200, 400, 600, 800, 1000}.';
  const n2 = 'Multi-scale testing on scales $s \\in \\{200,400,600,800,1000\\}$ adds over 2 points; multi-scale training was not done for lack of time.';
  // The full text prints "2" elsewhere; this excerpt adds a sentence for it.
  assert.deepEqual(check([n2], `${source} We gain over 2 points.`), { outcome: 'passed', unsupported: [] });
  // No sum, difference, product or ratio of two members gives 1300.
  assert.deepEqual(check([n2.replace('1000', '1300')], `${source} We gain over 2 points.`), { outcome: 'flagged', unsupported: ['1300'] });
});

test('k and M magnitudes in the source support the expanded numbers (B2)', () => {
  // BERT (arXiv 1810.04805): Exp 2 flagged 2500, 113000 and 500000 in both runs.
  const source = `For the pre-training corpus we
use the BooksCorpus (800M words) (Zhu et al.,
2015) and English Wikipedia (2,500M words). The Situations With Adversarial Generations
(SWAG) dataset contains 113k sentence-pair com-
pletion examples. Answer: Yes, BERTBASE achieves almost
1.0% additional accuracy on MNLI when
trained on 1M steps compared to 500k steps.`;
  const rewrites = [
    'Training text came from BooksCorpus (800 million words) and English Wikipedia (2,500 million words).',
    'SWAG has 113,000 examples asking which of four continuations is most plausible.',
    'Training for 1 million steps instead of 500,000 gave almost 1.0 point more MNLI accuracy.',
    'In the appendix, training for 1 million steps gave almost 1.0% more MNLI accuracy than 500,000 steps.',
  ];
  assert.deepEqual(check(rewrites, source), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['SWAG has 113 million examples.'], source), { outcome: 'flagged', unsupported: ['113 million'] });
});

test('a section number the extraction glued to the number before it is not a false alarm (N3)', () => {
  const source = 'The dimensionality of input and output is dmodel = 512, and the inner-layer has dimensionalitydf f = 2048.3.4 Embeddings and SoftmaxSimilarly to other sequence transduction models';
  const n3 = 'Embeddings and softmax (3.4). Learned embeddings map tokens to $d_{\\text{model}}$-dimensional vectors, and a learned linear transformation plus softmax produces next-token probabilities.';
  assert.deepEqual(check([n3, 'The inner dimension is $d_{ff}=2048$ and $d_{\\text{model}}=512$.'], source), { outcome: 'passed', unsupported: [] });
});

test('years, citation markers and references to sections, tables and equations are not counted', () => {
  // The baseline N1 rewrite's decades are not in the paper; years are out of scope.
  const n1 = 'In the 1970s and 1980s, a pair of orbiting stars called the binary pulsar PSR B1913+16 was observed losing energy. That loss showed indirectly that gravitational waves exist. Detector experiments began in the 1960s.';
  assert.deepEqual(check([n1], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['As Table 4 and Section 3.2 show [12, 15], the ratio in Eq. (7) holds (see §2.1 and Figures 2–3).'], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(checkRewriteGrounding([{ heading: '5. Results', paragraphs: [] }], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
  // A bare integer past 2039 is checked: 2048 is more often a dimension than a year.
  assert.deepEqual(check(['The inner dimension is 2048.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['2048'] });
});

test('percentages match the same percentage, its fraction, or a percentage change of numbers printed together', () => {
  const source = 'metric mAP@.5 mAP@[.5, .95]\nVGG-16 41.5 21.2\nResNet-101 48.4 27.2 Accuracy is 0.93 on the test set.';
  assert.deepEqual(check(['On COCO, mAP rises from 21.2% to 27.2%, a 28% relative improvement.', 'Test accuracy is 93 percent.'], source), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['On COCO, mAP rises from 21.2% to 27.2%, a 35% relative improvement.'], source), { outcome: 'flagged', unsupported: ['35%'] });
});

test('a value rounded to the precision the rewrite prints is supported; more precision than the source is not', () => {
  assert.deepEqual(check(['The final spin is about 0.7.'], 'Final black hole spin 0.67þ0.05−0.07'), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['The final spin is 0.672.'], 'Final black hole spin 0.67þ0.05−0.07'), { outcome: 'flagged', unsupported: ['0.672'] });
});

test('magnitude words and suffixes are compared by value', () => {
  const source = 'The corpus has 3.3bn tokens, 2,000,000 documents and 40 thousand authors.';
  assert.deepEqual(check(['It has 3.3 billion tokens, 2 million documents and 40,000 authors.'], source), { outcome: 'passed', unsupported: [] });
});

test('without extracted text there is nothing to check against', () => {
  assert.deepEqual(check(['A megaparsec is about 3.26 million light-years.'], ''), { outcome: 'unchecked', unsupported: [] });
});

test('a number with thousands separators is one number outside a set, flagged whole and counted once', () => {
  // "12" and a value under 0.5 are in almost any paper; "12,000" must still be checked.
  const source = 'We enrolled 12 sites and 0.3 of patients dropped out.';
  assert.deepEqual(check(['About 12,000 people took part.'], source), { outcome: 'flagged', unsupported: ['12,000'] });
  assert.deepEqual(check(['It cost $4,750,000 and used 1,234,567 images.'], source), { outcome: 'flagged', unsupported: ['4,750,000', '1,234,567'] });
  assert.deepEqual(check(['About 12,000 people took part.'], 'In total 12 000 people took part.'), { outcome: 'passed', unsupported: [] });
});

test('a derived number repeated across many sections is still supported', () => {
  const sections = Array.from({ length: 14 }, () => ({ heading: 'Distance', paragraphs: ['The source is about 410 megaparsecs away. The range is 230 to 570.'] }));
  assert.deepEqual(checkRewriteGrounding(sections, LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('the anchor is the closest source value, wherever its first occurrences are', () => {
  const crowded = `The laser delivers 409.7 W. ${'Run 410 done. '.repeat(4)}${LIGO_SOURCE}`;
  assert.deepEqual(check(['The source is about 410 megaparsecs away. The range is 230 to 570.'], crowded), { outcome: 'passed', unsupported: [] });
});

test('decimals printed without the leading zero or with a middle dot are read', () => {
  const source = 'The correlation was r = .45, p < .001, and the effect held at p = 0·05.';
  assert.deepEqual(check(['The correlation was 0.45 (p < 0.001), and the effect held at p = 0.05.'], source), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['The correlation was .62.'], source), { outcome: 'flagged', unsupported: ['.62'] });
});

test('an author list does not turn affiliation numbers into millions or billions', () => {
  // N1's extracted author list: "2 M." and "15 B." are an affiliation and an initial.
  const source = `${LIGO_SOURCE}\nB. P. Abbott,1 R. Abbott,1 T. D. Abbott,2 M. R. Abernathy,1 F. Acernese,3,4 K. Ackley,\nA. Ain,14 P. Ajith,15 B. Allen,8,16,17 A. Allocca,18,19`;
  assert.deepEqual(check(['The universe is 15 billion years old.'], source), { outcome: 'flagged', unsupported: ['15 billion'] });
  assert.deepEqual(check(['The source is about 410 megaparsecs away, about 1.3 billion light-years.'], source), { outcome: 'flagged', unsupported: ['1.3 billion'] });
});

test('a reference does not hide the number that follows it', () => {
  assert.deepEqual(check(['In Figure 2, 3.26 million stars were counted.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['3.26 million'] });
  assert.deepEqual(check(['As Figures 2–3 and Sections 3 and 4 show, the ratio holds.'], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('a derived number is supported wherever the paragraph with its anchor comes', () => {
  assert.deepEqual(check(['The range is 230 to 570.', 'The source is about 410 megaparsecs away, from 230 to 570.'], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('tuples, spaced counts and flattened exponents are read as the paper prints them', () => {
  const source = 'Images are cropped to 224 × 224 and we train 3 networks of 100 layers. Peak luminosity of 3.6þ0.5−0.4 × 1056 erg=s,';
  assert.deepEqual(check(['Inputs are $(224,224)$ crops. They trained 3 100-layer networks.', 'The peak power was $3.6 \\times 10^{56}$ erg/s.'], source), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['There were (12,500 participants).'], source), { outcome: 'flagged', unsupported: ['12,500'] });
});

test('counts in parentheses and lists of grouped numbers are read whole', () => {
  assert.deepEqual(check(['The sample (1,250) was large.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['1,250'] });
  assert.deepEqual(check(['Cohorts of 1,250, 2,350 and 4,750 patients.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['1,250', '2,350', '4,750'] });
  assert.deepEqual(check(['Figures 2 and 450 stars.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['450'] });
});

test('a number repeated in paragraphs without an anchor does not use up the search', () => {
  const sections = [
    ...Array.from({ length: 70 }, () => ({ heading: 'Note', paragraphs: ['It is 6.93 there.'] })),
    { heading: 'Distance', paragraphs: ['The source is about 410 megaparsecs away. The range is 230 to 570.'] },
  ];
  assert.deepEqual(checkRewriteGrounding(sections, LIGO_SOURCE), { outcome: 'flagged', unsupported: ['6.93'] });
});

test('a heading that opens with a claim is checked; a section number is not', () => {
  assert.deepEqual(checkRewriteGrounding([{ heading: '175 billion parameters', paragraphs: [] }], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['175 billion'] });
  assert.deepEqual(checkRewriteGrounding([{ heading: '3.4 Embeddings', paragraphs: [] }], LIGO_SOURCE), { outcome: 'passed', unsupported: [] });
});

test('LaTeX in the rewrite is read as the number it typesets', () => {
  assert.deepEqual(check(['The value is $\\approx3.26$ units.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['3.26'] });
  const source = 'We ran 12 trials of 500 steps. The accuracy was 0.93.';
  assert.deepEqual(check(['There were $12\\,500$ steps, or $12{,}500$.'], source), { outcome: 'flagged', unsupported: ['12,500'] });
  assert.deepEqual(check(['The accuracy was $93\\%$.'], source), { outcome: 'passed', unsupported: [] });
  assert.deepEqual(check(['There were $12\\,500$ participants.'], 'We recruited 12,500 participants.'), { outcome: 'passed', unsupported: [] });
  // A command's braces hold an argument, not a set; \left\{ ... \right\} is a set.
  assert.deepEqual(check(['We had $\\textbf{12,700}$ participants.'], source), { outcome: 'flagged', unsupported: ['12,700'] });
  assert.deepEqual(check(['Sizes $\\left\\{200,400,600\\right\\}$ were tried.'], 'Sizes of 200, 400 and 600 were tried.'), { outcome: 'passed', unsupported: [] });
});

test('magnitude words in the source match in either case', () => {
  const source = 'A model with 1.5 Billion parameters, trained for about 3 Million users.';
  assert.deepEqual(check(['It has 1.5 billion parameters and 3 million users.'], source), { outcome: 'passed', unsupported: [] });
});

test('a reference word does not hide a longer number or a percentage after it', () => {
  assert.deepEqual(check(['By definition 777 of them failed.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['777'] });
  assert.deepEqual(check(['Tables 1 to 77.7% of cases.'], LIGO_SOURCE), { outcome: 'flagged', unsupported: ['77.7%'] });
});

test('past the search limit, the numbers left count as unsupported', () => {
  const run = (fillers: number) => checkRewriteGrounding([
    ...Array.from({ length: fillers }, (_, at) => ({ heading: 'Note', paragraphs: [`The source is about 410 megaparsecs away and gave ${at + 1}.0123.`] })),
    { heading: 'Distance', paragraphs: ['The source is about 410 megaparsecs away. The range is 230 to 570.'] },
  ], LIGO_SOURCE).unsupported;
  // Each filler spends one search; 230 and 570 need the last two of 64.
  assert.deepEqual(run(62).filter(number => number === '230' || number === '570'), []);
  assert.equal(run(62).length, 62);
  assert.deepEqual(run(64).slice(-2), ['230', '570']);
});
