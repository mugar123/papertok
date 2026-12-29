import assert from 'node:assert/strict';
import test from 'node:test';
import type { Paper } from '../models/paper.ts';
import { mergeAuthorIdentities } from './paper-author-identities.ts';

test('reordered authors recover OpenAlex ids and ORCIDs without changing source names or affiliations', () => {
  const authors: Paper['authors'] = [
    { name: 'Lovelace, A.', affiliation: 'Original Institute' },
    'Grace Hopper',
  ];
  assert.deepEqual(mergeAuthorIdentities(authors, [
    { name: 'Hopper, G.', orcid: 'https://orcid.org/0000-0002-1825-0097', affiliation: 'Navy' },
    { name: 'Ada Lovelace', id: 'https://openalex.org/A1', orcid: '0000-0002-1694-233X', affiliation: 'Another Institute' },
  ]), [
    { name: 'Lovelace, A.', id: 'https://openalex.org/A1', orcid: '0000-0002-1694-233X', affiliation: 'Original Institute' },
    { name: 'Grace Hopper', orcid: '0000-0002-1825-0097', affiliation: 'Navy' },
  ]);
});

test('conflicting OpenAlex ids or ORCIDs cannot supply another identifier or affiliation', () => {
  for (const authors of [
    [{ name: 'Ada Lovelace', id: 'A1' }],
    [{ name: 'Ada Lovelace', orcid: '0000-0002-1694-233X' }],
  ]) {
    assert.equal(mergeAuthorIdentities(authors, [{
      name: 'Ada Lovelace', id: 'https://openalex.org/A2', orcid: '0000-0002-1825-0097', affiliation: 'Other Institute',
    }]), authors);
  }
});

test('equivalent identifier spellings preserve existing evidence and fill only the missing identifier', () => {
  const authors = [{ name: 'Ada Lovelace', id: 'A1', orcid: 'https://orcid.org/0000-0002-1825-0097' }];
  assert.deepEqual(mergeAuthorIdentities(authors, [{
    name: 'Lovelace, A.', id: 'https://openalex.org/A1', orcid: '0000-0002-1825-0097', affiliation: 'Work Institute',
  }]), [{ ...authors[0], affiliation: 'Work Institute' }]);
  assert.deepEqual(mergeAuthorIdentities([{ name: 'Ada Lovelace', orcid: authors[0].orcid }], [{
    name: 'Lovelace, A.', id: 'https://openalex.org/A1', orcid: '0000-0002-1825-0097',
  }]), [{ name: 'Ada Lovelace', id: 'https://openalex.org/A1', orcid: authors[0].orcid }]);
});

test('an abbreviated name cannot assign the same identity to two coauthors or use position to guess', () => {
  const authors = [{ name: 'Jing Wang' }, { name: 'Jun Wang' }];
  const first = { name: 'Wang, J.', id: 'A1', orcid: '0000-0002-1825-0097' };
  assert.equal(mergeAuthorIdentities(authors, [first]), authors);
  assert.equal(mergeAuthorIdentities(authors, [first, { name: 'Wang, J.', id: 'A2' }]), authors);
});

test('malformed provider identifiers never become author identities', () => {
  const authors = ['Ada Lovelace'];
  for (const id of ['https://example.com/A1', 'https://openalex.org/I1', 'A1?other=1', 'unknown']) {
    assert.equal(mergeAuthorIdentities(authors, [{ name: 'Ada Lovelace', id, orcid: '0000-0002-1825-0098' }]), authors);
  }
});
