import assert from 'node:assert/strict';
import test from 'node:test';
import type { Paper } from '../../models/paper.ts';
import { mapCrossrefInstitutionWork } from '../../services/crossref-institution-service.ts';
import { mapOpenReviewNote } from '../../services/open-review-service.ts';
import { PaperBuilder } from '../../services/paper-builder.ts';
import { formatOpenAlexWorkAsPaper, mapOpenAlexWork } from '../../utils/open-alex-work.ts';
import { serializeLibraryPaper } from '../../utils/reading-library.ts';
import { conferenceVenue, desktopPublication } from './desktop-publication.ts';

test('a paper from a desktop profile can be saved with a partial byline and institution', () => {
  // Synthetic record. Neither a name nor an affiliation guarantees a provider ID.
  const source = formatOpenAlexWorkAsPaper({
    id: 'https://openalex.org/W7000000001',
    title: 'The motion of two objects',
    authorships: [
      { author: { display_name: 'Ada Researcher', orcid: '0000-0002-1825-0097' }, institutions: [{ display_name: 'Laboratory' }] },
      { author: { display_name: 'Grace Researcher', id: 'https://openalex.org/A32' } },
    ],
  });
  const original = structuredClone(source);
  const paper = desktopPublication(source);
  assert.deepEqual(paper.authors, [
    { name: 'Ada Researcher', orcid: '0000-0002-1825-0097', affiliation: 'Laboratory' },
    { name: 'Grace Researcher', id: 'https://openalex.org/A32' },
  ]);
  assert.deepEqual(paper.institutions, [{ displayName: 'Laboratory' }]);
  const copy = serializeLibraryPaper(paper);
  assert.deepEqual(copy.authors, paper.authors);
  assert.deepEqual(copy.institutions, paper.institutions);
  assert.deepEqual(source, original);
  assert.equal(paper.id, source.id);
});

test('the profile keeps name-only credits, explicit null IDs and named institutions', () => {
  const paper = {
    id: 'test', title: 'Time', abstract: '', sources: { primary: 'openalex', enrichedBy: [] },
    authors: ['Ada', { name: 'Bob', affiliation: null, id: null }],
    institutions: [{ displayName: 'Lab', ror: null }],
  };
  assert.equal(desktopPublication(paper), paper);
});

test('rehydrating a profile card without a ROR id still leaves its affiliation usable', () => {
  const paper = {
    id: 'W2252795400', title: 'The motion of two objects', abstract: '',
    sources: { primary: 'openalex', enrichedBy: [] }, authors: [{ name: 'B. P. Abbott', id: 'A101' }],
    institutions: [{ id: 'I122411786', ror: undefined, displayName: 'Caltech' }],
  };
  assert.deepEqual(serializeLibraryPaper(desktopPublication(paper)).institutions,
    [{ id: 'I122411786', displayName: 'Caltech' }]);
});

test('a conference venue uses proceedings metadata without promoting a journal or implying acceptance', () => {
  const conference = { sourceType: 'conference', sourceName: 'NeurIPS' };
  assert.equal(conferenceVenue({ conference: ' ICLR 2026 ', ...conference }), 'ICLR 2026');
  assert.equal(conferenceVenue(conference), 'NeurIPS');
  assert.equal(conferenceVenue({ ...conference, publicationStatus: 'retracted' }), null);
  assert.equal(conferenceVenue({ publicationType: 'conference-paper', sourceType: 'journal', sourceName: 'Physics' }), 'Conference paper');
  assert.equal(conferenceVenue({ publicationType: 'proceedings-article', journal: 'Proceedings of ACL' }), 'Proceedings of ACL');
  assert.equal(conferenceVenue({ publicationType: 'conference-paper', sourceName: 'Unknown Journal' }), 'Conference paper');
  assert.equal(conferenceVenue({ sourceName: 'Nature Communications', journal: 'Nature Communications' }), null);
  assert.equal(conferenceVenue({ ...conference, venueId: 'S42', sourceName: 'Journal of Physics' }), 'Conference paper');
});

test('a venue in OpenReview is only a conference after a confirmed conference decision', () => {
  for (const venue of [
    'TMLR Published', 'ICLR 2025 Withdrawn Submission', 'ICLR 2025 Desk Rejected',
    'ICLR 2025 Rejected Submission', 'Submitted to ICLR 2025', 'ICLR 2025 Submission',
    'ICLR 2025 Not Accepted', 'Poster Submission',
  ]) {
    const note = mapOpenReviewNote({ id: 'review', content: { title: 'Optical signals', venue: { value: venue } } });
    assert.ok(note);
    assert.equal(note.conference, venue);
    assert.equal(conferenceVenue(note), null, venue);
    assert.equal(conferenceVenue({ ...note, sourceType: 'conference' }), null, venue);
  }
  const pending = mapOpenReviewNote({ id: 'pending', domain: 'ICLR.cc/2025/Conference', content: { title: 'Under review' } });
  assert.ok(pending);
  assert.equal(conferenceVenue(pending), null);
  const oral = mapOpenReviewNote({ id: 'oral', content: { title: 'Reviewed', venue: { value: 'ICLR 2025 Oral' } } });
  assert.ok(oral);
  assert.equal(conferenceVenue(oral), 'ICLR 2025 Oral');
  assert.equal(conferenceVenue({ ...oral, publicationStatus: 'preprint' }), null);
  assert.equal(conferenceVenue({ ...oral, peerReviewed: false }), null);
  assert.equal(conferenceVenue({ conference: 'Unconfirmed event' }), null);
});

test('Crossref proceedings expose their container as a conference, while journals stay in the record', () => {
  const work = { DOI: '10.1234/optics', title: ['Optical signals'], 'container-title': ['Proceedings of ACL'] };
  const proceedings = mapCrossrefInstitutionWork({ ...work, type: 'proceedings-article' });
  assert.ok(proceedings);
  assert.equal(conferenceVenue(proceedings), 'Proceedings of ACL');
  assert.equal(conferenceVenue({ ...proceedings, sourceType: undefined }), 'Proceedings of ACL');
  assert.equal(conferenceVenue({ ...proceedings, publicationType: undefined }), 'Proceedings of ACL');
  const journal = mapCrossrefInstitutionWork({ ...work, type: 'journal-article', 'container-title': ['Journal of Physics'] });
  assert.ok(journal);
  assert.equal(conferenceVenue(journal), null);
});

test('a publication decision from a different source cannot promote an OpenReview submission or journal', () => {
  const identity = { title: 'Optical signals', doi: '10.1234/optics' };
  const proceedings = mapOpenAlexWork({
    ...identity, id: 'W123', type: 'conference-paper',
    primary_location: { source: { type: 'conference', display_name: 'Proceedings of ACL' } },
  });
  assert.ok(proceedings);
  for (const venue of [
    'ICLR 2025 Rejected Submission', 'ICLR 2025 Withdrawn Submission', 'ICLR 2025 Submission',
    'ICLR 2025', 'ICLR 2025 Not Accepted', 'TMLR Published', 'Transactions on Machine Learning Research Published',
  ]) {
    const note = mapOpenReviewNote({ id: 'review', content: { ...identity, venue } });
    assert.ok(note);
    const first: Paper = PaperBuilder.merge(proceedings, note, 'openreview');
    const last: Paper = PaperBuilder.merge(note, proceedings, 'openalex');
    assert.equal(conferenceVenue(first), 'Proceedings of ACL', venue);
    assert.equal(conferenceVenue(last), 'Conference paper', venue);
  }
});

test('a conference paper hosted by a repository or journal has no attributable conference name', () => {
  for (const source of [
    { type: 'repository', display_name: 'arXiv' },
    { type: 'journal', display_name: 'Nature Communications' },
    { type: 'repository', display_name: 'Proceedings of ACL' },
  ]) {
    const paper = mapOpenAlexWork({ id: 'W456', title: 'Optical signals', type: 'conference-paper', primary_location: { source } });
    assert.ok(paper);
    assert.equal(paper.sourceType, 'conference');
    assert.equal(conferenceVenue(paper), 'Conference paper');
  }
});
