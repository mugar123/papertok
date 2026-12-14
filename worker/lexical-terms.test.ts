import assert from 'node:assert/strict';
import test from 'node:test';

import { LEXICAL_TERM_COUNT, lexicalProfile, lexicalSimilarity, lexicalTerms, lexicalWeighting, unpackLexicalTerms } from './lexical-terms.ts';

const countsOf = (text: string) => [...unpackLexicalTerms(lexicalTerms(text))].map(entry => entry & 255).sort((a, b) => b - a);

test("a paper's terms are its words and word pairs without stop words, the most frequent first", () => {
  const text = 'Twisted bilayer graphene. We show that twisted bilayer graphene is a superconductor, and that the graphene is twisted.';
  // graphene x3, twisted x3, bilayer x2, "twisted bilayer" x2, "bilayer graphene" x2, then the words and pairs seen once.
  assert.deepEqual(countsOf(text).slice(0, 5), [3, 3, 2, 2, 2]);
  // 5 words (twisted, bilayer, graphene, show, superconductor) and the 7 different pairs of neighbours among them.
  assert.equal(unpackLexicalTerms(lexicalTerms(text)).length, 12);
  // Stop words and one-letter tokens make no term: "the", "and", "a", "is", "we".
  assert.deepEqual(lexicalTerms('The and a is we'), new Uint8Array());
  const entries = unpackLexicalTerms(lexicalTerms(text));
  assert.deepEqual([...entries].map(entry => entry >>> 8), [...entries].map(entry => entry >>> 8).sort((a, b) => a - b), 'sorted by id');
});

test(`a paper keeps at most ${LEXICAL_TERM_COUNT} terms, and a count stops at 255`, () => {
  const long = Array.from({ length: 200 }, (_, index) => `word${index}`).join(' ');
  assert.equal(unpackLexicalTerms(lexicalTerms(long)).length, LEXICAL_TERM_COUNT);
  assert.equal(countsOf(Array.from({ length: 300 }, () => 'graphene').join(' '))[0], 255);
});

test('a candidate that shares a rare term with the examples scores above one that shares only a term most of the pool has', () => {
  const entries = (text: string) => unpackLexicalTerms(lexicalTerms(text));
  const example = entries('Moiré superconductivity in twisted graphene measured by transport');
  const rare = entries('Moiré patterns of a new material measured by transport');
  const common = entries('Transport in a disordered metal measured at low temperature');
  const others = [entries('Transport of ions measured in a cell'), entries('Heat transport measured in a crystal'), entries('Moiré lattices in optics')];
  const weigh = lexicalWeighting([example, rare, common, ...others]);
  const profile = lexicalProfile([weigh(example)]);
  // "transport" and "measured" are in more than half of the six papers, so they weigh nothing.
  assert.equal(lexicalSimilarity(profile, weigh(common)), 0);
  assert.ok(lexicalSimilarity(profile, weigh(rare)) > 0);
  // A paper compared with itself as the only example is a unit vector's cosine with itself.
  assert.ok(Math.abs(lexicalSimilarity(profile, weigh(example)) - 1) < 1e-12);
});
