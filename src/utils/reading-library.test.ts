import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deleteField, FieldValue } from 'firebase/firestore';
import type { Paper } from '../models/paper.ts';
import type { OpenAlexWork } from '../services/adapters/open-alex-types.ts';
import { paperLegacyAdapter, storedClassification } from '../models/paper.ts';
import { OpenAlexAdapter } from '../services/adapters/open-alex-adapter.ts';
import { SemanticScholarAdapter } from '../services/adapters/semantic-scholar-adapter.ts';
import { mapEuropePmcSearchResult } from '../services/domain-source-records.ts';
import { mapOpenAlexEnrichmentWork, mapOpenAlexWork } from '../utils/open-alex-work.ts';
import { PaperBuilder } from '../services/paper-builder.ts';
import { areaAccentForPaper, areaKeyForPaper, areaLabelForPaper } from './area-accent.ts';
import { cardsGivenTopic, getOpenAlexEnrichmentId, mergeFeedAbstracts, mergeOpenAlexEnrichment } from './feed-enrichment.ts';
import { hydrateSeededPaper } from './paper-seed.ts';
import { abstractExcerpt, papersToBibTeX, papersToRIS, serializeLibraryPaper } from './reading-library.ts';
import { buildSavedPaperPayload } from './saved-paper-payload.ts';
import { sourceAttribution } from './source-attribution.ts';
import { libraryAfterRead, loadedAfterInteraction, readInteractionPaper, serializeInteractionPaper } from '../context/library-entry.ts';
import { mergeFollowingUpdatePapers } from './following-updates.ts';
import { listPaper, listPaperFromCopies } from './list-paper-copies.ts';
import { accessTagForPaper } from './paper-status.ts';
import { copyForMergeWrite } from './stored-copy-write.ts';

const works = JSON.parse(readFileSync(new URL('./open-alex-works.fixture.json', import.meta.url), 'utf8')) as {
  sample: OpenAlexWork[]; named: OpenAlexWork[];
};
const namedWork = (id: string) => works.named.find(work => work.id?.endsWith(id))!;

test('a library copy retains work institutions after serialization and legacy hydration', () => {
  const institutions = [{ id: 'https://openalex.org/I97018004', displayName: 'Stanford University' }];
  const stored = JSON.parse(JSON.stringify(serializeLibraryPaper({ id: '2611.30516', title: 'A paper', institutions })));
  assert.deepEqual(stored.institutions, institutions);
  assert.deepEqual(paperLegacyAdapter(stored).institutions, institutions);
});

// The card the feed builds from an OpenAlex work.
const feedPaper = (work: OpenAlexWork) => PaperBuilder.deduplicate([new OpenAlexAdapter().mapToStandard(work)])[0];
const throughFirestore = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

// The copies a paper comes back from, read the way the lists read them. A
// like, a read mark, Read later, a note and a save keep the interaction's
// `paper` map; the save modal also writes `savedPapers`.
const storedCopies = (paper: Paper): Array<[string, Partial<Paper>]> => [
  ['interaction copy', paperLegacyAdapter(throughFirestore(serializeLibraryPaper(paper)))],
  ['savedPapers document', paperLegacyAdapter({ id: paper.id, ...throughFirestore(buildSavedPaperPayload(paper, '2026-10-20T12:00:00.000Z')) })],
];

test('like and save payloads omit the reference count OpenAlex reported', () => {
  const paper = { ...PaperBuilder.create({ id: '2610.11111' }), openAlexReferenceCount: 0 };
  const liked = serializeInteractionPaper(paper, { personalLibrary: {}, libraryPapers: {} });
  assert.equal(Object.hasOwn(liked, 'openAlexReferenceCount'), false);
  assert.equal(Object.hasOwn(buildSavedPaperPayload(paper), 'openAlexReferenceCount'), false);
});

// PAP-60: OpenAlex files W2120490784 under Genetics, and the feed said
// Biology. The stored copy dropped the topic, and "Somatic cell nuclear
// transfer" among its concept names made the reloaded copy Physics.
test('the cat-embryo paper stays Biology in every stored copy', () => {
  const paper = feedPaper(namedWork('W2120490784'));
  assert.equal(areaLabelForPaper(paper), 'Biology');
  for (const [copy, stored] of storedCopies(paper)) {
    assert.equal(areaLabelForPaper(stored), 'Biology', copy);
  }
});

// The tester's card. Its stored copy read Computer Science only because a
// concept name contained "artificial intelligence"; the topic it came from
// was gone.
test("the AI survey stays Artificial Intelligence, and its topic's ids survive the copy", () => {
  const paper = feedPaper(namedWork('W4233888153'));
  assert.equal(areaLabelForPaper(paper), 'Artificial Intelligence');
  for (const [copy, stored] of storedCopies(paper)) {
    assert.equal(areaLabelForPaper(stored), 'Artificial Intelligence', copy);
    assert.equal(stored.primaryTopic?.id, 'https://openalex.org/T13904', copy);
    assert.equal(stored.primaryTopic?.subfield?.id, 'https://openalex.org/subfields/1702', copy);
    assert.equal(stored.primaryTopic?.field?.id, 'https://openalex.org/fields/17', copy);
  }
});

// Two works from each of ten OpenAlex fields. Before PAP-60, 9 of the 20
// interaction copies and 17 of the 20 savedPapers documents read as another
// field than the card, or as none.
test('no stored copy changes the field, its name or its ink', () => {
  for (const work of works.sample) {
    const paper = feedPaper(work);
    for (const [copy, stored] of storedCopies(paper)) {
      assert.deepEqual(
        [areaKeyForPaper(stored), areaLabelForPaper(stored), areaAccentForPaper(stored)],
        [areaKeyForPaper(paper), areaLabelForPaper(paper), areaAccentForPaper(paper)],
        `${work.id}, ${copy}`,
      );
    }
  }
});

type StoredFields = Record<string, unknown>;
const isMap = (value: unknown): value is StoredFields => typeof value === 'object' && value !== null && !Array.isArray(value);
// What setDoc(ref, data, { merge: true }) leaves: a field sent replaces the
// stored one, a map merges key by key, a field not sent stays, and a field
// sent as deleteField() goes.
const mergeIntoStored = (stored: StoredFields, sent: StoredFields): StoredFields => {
  const merged = { ...stored };
  for (const [key, value] of Object.entries(sent)) {
    const before = merged[key];
    if (value instanceof FieldValue && value.isEqual(deleteField())) delete merged[key];
    else merged[key] = isMap(value) && isMap(before) ? mergeIntoStored(before, value) : value;
  }
  return merged;
};

// Every write of a stored copy merges into the document already there: the
// save modal on each new list, Undo after an unsave, and a like, save or read
// into the interaction's copy. A copy from before PAP-60 kept the category its
// card showed, here the hep-th the tester saw on the AI survey. A new write
// that leaves the category out keeps it, now under a classificationVersion,
// and the copy read Physics where the card said Computer Science.
test('a save over a copy stored before PAP-60 reads as the card does', () => {
  const paper = feedPaper(namedWork('W4233888153'));
  const savedPapers = mergeIntoStored(
    { title: paper.title, primaryCategory: 'hep-th', savedAt: '2026-10-01T12:00:00.000Z' },
    throughFirestore(buildSavedPaperPayload(paper, '2026-10-21T12:00:00.000Z')),
  );
  assert.equal(areaLabelForPaper(paperLegacyAdapter({ id: paper.id, ...savedPapers })), 'Artificial Intelligence', 'savedPapers document');

  const interaction = mergeIntoStored(
    { liked: true, paper: { id: paper.id, title: paper.title, primaryCategory: 'hep-th', categories: ['hep-th'] } },
    { saved: true, paper: throughFirestore(serializeLibraryPaper(paper)) },
  );
  assert.equal(areaLabelForPaper(paperLegacyAdapter(interaction.paper as Partial<Paper>)), 'Artificial Intelligence', 'interaction copy');
});

// PAP-60, D6. Past the first page, OpenAlex answers after a card is shown,
// and a card from a source with no classification of its own, as Europe PMC
// serves one, takes its field from that answer. A like or a save before it
// stored the card without the topic: the card said Biology and the copies,
// reloaded, said nothing.
test('a paper liked and saved before OpenAlex answered keeps the field the answer gave its card', () => {
  const work = namedWork('W2120490784');
  // Europe PMC's record of the same paper. Only the DOI is real.
  const shown = mapEuropePmcSearchResult({
    id: '1', source: 'MED', pmid: '1', doi: work.doi!, title: work.title!, firstPublicationDate: '2002-11-01',
  })!;
  const enriched = mergeOpenAlexEnrichment([shown], { [getOpenAlexEnrichmentId(shown)]: mapOpenAlexEnrichmentWork(work)!.enrichment });
  assert.equal(areaLabelForPaper(shown), null);
  assert.equal(areaLabelForPaper(enriched[0]), 'Biology');

  const liked = { liked: true, saved: true, paper: throughFirestore(serializeLibraryPaper(shown)) };
  const saved = throughFirestore(buildSavedPaperPayload(shown, '2026-10-21T12:00:00.000Z'));
  const [card, ...others] = cardsGivenTopic([shown], enriched);
  assert.equal(card, enriched[0]);
  assert.deepEqual(others, []);
  assert.deepEqual(cardsGivenTopic(enriched, enriched), [], 'a card that already had its topic is not written again');

  // What the feed writes for the card: the topic, as a copy keeps it, into
  // each stored copy that has none, and nothing else.
  const { primaryTopic } = storedClassification(card);
  const likedAfter = mergeIntoStored(liked, { paper: { primaryTopic } });
  const savedAfter = mergeIntoStored(saved, { primaryTopic });
  assert.equal(areaLabelForPaper(paperLegacyAdapter(likedAfter.paper as Partial<Paper>)), 'Biology', 'interaction copy');
  assert.equal(areaLabelForPaper(paperLegacyAdapter({ id: shown.id, ...savedAfter })), 'Biology', 'savedPapers document');

  // The save sheet still holds the card as it was first shown; saving it to
  // another list must not take the field away again.
  const savedAgain = mergeIntoStored(savedAfter, throughFirestore(buildSavedPaperPayload(shown, '2026-10-21T12:05:00.000Z')));
  assert.equal(areaLabelForPaper(paperLegacyAdapter({ id: shown.id, ...savedAgain })), 'Biology', 'savedPapers document, saved again');

  // A document saved before PAP-60 carries the category the feed asked for
  // and no classificationVersion. The topic must not make that category
  // evidence: the document keeps its version, so the stamp is still dropped.
  const stamped = mergeIntoStored({ title: shown.title, primaryCategory: 'physics.bio-ph', savedAt: '2026-10-01T12:00:00.000Z' }, { primaryTopic });
  assert.equal(areaLabelForPaper(paperLegacyAdapter({ id: shown.id, ...stamped })), 'Biology', 'savedPapers document from before PAP-60');
});

// ENG-109. The Worker recovered this journal article's abstract from Semantic
// Scholar or Crossref, and the card credits that source. Liked, saved or put
// in a list, the paper opens from there on its stored copy laid over
// OpenAlex's record, which still has no abstract: the page showed the
// recovered text and credited no one.
test('a paper opened from a stored copy credits the source of the abstract its card showed', () => {
  const work = { id: 'https://openalex.org/W4410000002', doi: 'https://doi.org/10.5555/recovered', title: 'A journal article OpenAlex lists without its abstract', type: 'article', publication_date: '2026-10-20' };
  const openAlex = PaperBuilder.create(mapOpenAlexWork(work)!);
  const text = 'The abstract this source holds for the journal article, in full.';
  for (const [source, name] of [['semanticscholar', 'Semantic Scholar'], ['crossref', 'Crossref']] as const) {
    const [card] = mergeFeedAbstracts([openAlex], [{ doi: '10.5555/recovered', abstract: text, sources: { primary: source, enrichedBy: [] } }]);
    assert.deepEqual([sourceAttribution(card)?.label, sourceAttribution(card)?.name], ['Abstract:', name], 'the card');
    for (const [copy, stored] of storedCopies(card)) {
      const page = hydrateSeededPaper(stored, openAlex);
      assert.equal(page?.abstract, text, `${source}, ${copy}`);
      assert.deepEqual([sourceAttribution(page)?.label, sourceAttribution(page)?.name], ['Abstract:', name], `${source}, ${copy}`);
    }
  }
});

// ENG-109. Semantic Scholar's own records, from a search or an author's
// name-only results, carry its abstract. Merged into OpenAlex's record of the
// paper, which had none, the card said only "With data from Semantic Scholar";
// liked or saved, the record or the merged card left no credit in its copy,
// and the page opened from there showed Semantic Scholar's text with none.
test("a Semantic Scholar record's abstract keeps its credit in another record of the paper and in every stored copy", () => {
  const text = 'The abstract Semantic Scholar lists for this journal article, in full.';
  const work = { id: 'https://openalex.org/W4410000004', doi: 'https://doi.org/10.5555/s2-record', title: 'A journal article both list', type: 'article', publication_date: '2026-10-20' };
  const openAlex = PaperBuilder.create(mapOpenAlexWork(work)!);
  const s2 = () => new SemanticScholarAdapter().mapToStandard({ paperId: 'c'.repeat(40), title: work.title, abstract: text, externalIds: { DOI: '10.5555/s2-record' } });
  const credit = (paper: Partial<Paper> | null) => [paper?.abstract, sourceAttribution(paper)?.label, sourceAttribution(paper)?.name];
  const [record] = PaperBuilder.deduplicate([s2()]);
  assert.deepEqual(credit(record), [text, 'From', 'Semantic Scholar'], 'the record');
  for (const rows of [[openAlex, s2()], [s2(), openAlex]]) {
    const merged = PaperBuilder.deduplicate(rows);
    assert.equal(merged.length, 1);
    assert.deepEqual(credit(merged[0]), [text, rows[0] === openAlex ? 'Abstract:' : 'From', 'Semantic Scholar'], `merged into ${rows[0].id}`);
  }
  const [merged] = PaperBuilder.deduplicate([openAlex, s2()]);
  for (const card of [record, merged]) {
    for (const [copy, stored] of storedCopies(card)) {
      assert.deepEqual(credit(hydrateSeededPaper(stored, openAlex)), [text, 'Abstract:', 'Semantic Scholar'], `${card.id}, ${copy}`);
    }
  }
  // A record without an abstract credits no one for the placeholder.
  assert.equal(new SemanticScholarAdapter().mapToStandard({ paperId: 'd'.repeat(40), title: work.title }).abstractSource, undefined);
});

test("a stored copy credits no source for a text the source did not supply", () => {
  const recovered = 'The abstract Semantic Scholar holds for this paper, in full.';
  const card = { id: 'openalex:W4410000002', title: 'A journal article', abstract: recovered, abstractSource: 'semanticscholar' as const };
  // The copy keeps the summary where one was built, which is another text.
  const summarised = { ...card, summary: 'A summary another source wrote for this paper.' };
  assert.equal('abstractSource' in serializeLibraryPaper(summarised), false, 'interaction copy');
  assert.equal('abstractSource' in buildSavedPaperPayload(summarised, '2026-10-20T12:00:00.000Z'), false, 'savedPapers document');
  // A value no card credits, as a document could hold it, credits no one.
  for (const abstractSource of ['openalex', 'Semantic Scholar', '', null]) {
    const stored: Partial<Paper> = paperLegacyAdapter(JSON.parse(JSON.stringify({ id: card.id, title: card.title, summary: recovered, abstractSource })));
    assert.equal(stored.abstractSource, undefined, String(abstractSource));
  }
  // A copy without text credits no one for the placeholder it shows.
  assert.equal(paperLegacyAdapter({ id: card.id, title: card.title, abstractSource: 'semanticscholar' }).abstractSource, undefined);
});

// ENG-109. A like stored the text Semantic Scholar supplied, with its credit.
// OpenAlex then listed the paper's own abstract, which replaced it on the
// card, and a read mark or a save wrote the new text without a credit. Each
// write merges into the stored copy, which kept the earlier credit: Reading
// history and the lists showed OpenAlex's text over "Abstract: Semantic
// Scholar".
test('a later copy that credits no one takes away the credit an earlier copy stored', () => {
  const recovered = 'The abstract Semantic Scholar holds for this journal article, in full.';
  const own = 'The abstract OpenAlex now lists for this journal article itself.';
  const card = { id: 'openalex:W4410000002', title: 'A journal article', sources: { primary: 'openalex', enrichedBy: [] } };
  const credited = { ...card, abstract: recovered, abstractSource: 'semanticscholar' as const };
  const shown = (copy: Partial<Paper>) => [copy.abstract, sourceAttribution(copy)?.label ?? null, sourceAttribution(copy)?.name ?? null];

  const liked = mergeIntoStored({}, { liked: true, paper: copyForMergeWrite(serializeLibraryPaper(credited)) });
  assert.deepEqual(shown(paperLegacyAdapter(liked.paper as Partial<Paper>)), [recovered, 'Abstract:', 'Semantic Scholar'], 'interaction copy, liked');
  const read = mergeIntoStored(liked, { read: true, paper: copyForMergeWrite(serializeLibraryPaper({ ...card, abstract: own })) });
  assert.deepEqual(shown(paperLegacyAdapter(read.paper as Partial<Paper>)), [own, null, null], 'interaction copy, read');

  const savedAt = '2026-10-26T12:00:00.000Z';
  const saved = mergeIntoStored({}, copyForMergeWrite(buildSavedPaperPayload(credited, savedAt)));
  assert.deepEqual(shown(paperLegacyAdapter({ id: card.id, ...saved })), [recovered, 'Abstract:', 'Semantic Scholar'], 'savedPapers document');
  const savedAgain = mergeIntoStored(saved, copyForMergeWrite(buildSavedPaperPayload({ ...card, abstract: own }, savedAt)));
  assert.deepEqual(shown(paperLegacyAdapter({ id: card.id, ...savedAgain })), [own, null, null], 'savedPapers document, saved again');

  // A save that brings no text leaves the stored text, and its credit.
  const untouched = mergeIntoStored(saved, copyForMergeWrite(buildSavedPaperPayload(card, savedAt)));
  assert.deepEqual(shown(paperLegacyAdapter({ id: card.id, ...untouched })), [recovered, 'Abstract:', 'Semantic Scholar'], 'savedPapers document, saved without a text');
  // And a credited text written over an uncredited one is credited.
  const creditedLater = mergeIntoStored(savedAgain, copyForMergeWrite(buildSavedPaperPayload(credited, savedAt)));
  assert.deepEqual(shown(paperLegacyAdapter({ id: card.id, ...creditedLater })), [recovered, 'Abstract:', 'Semantic Scholar'], 'savedPapers document, credited again');
});

test('liking another review copy keeps the same study type in Firestore and the Library after reload', () => {
  const card = feedPaper(namedWork('W4233888153'));
  const meta = { ...card, studyType: 'meta-analysis' as const };
  const review = { ...card, studyType: 'systematic-review' as const };
  const empty = { personalLibrary: {}, libraryPapers: {} };
  for (const [first, second] of [[meta, review], [review, meta]]) {
    const following = mergeFollowingUpdatePapers([first, second])[0];
    const before = loadedAfterInteraction({}, card.id, following);
    const saved = mergeIntoStored({}, { saved: true, paper: copyForMergeWrite(serializeLibraryPaper(first)) });
    const likedCopy = serializeInteractionPaper(second, { ...empty, libraryPapers: before });
    const liked = mergeIntoStored(saved, { liked: true, paper: copyForMergeWrite(likedCopy) });
    const after = loadedAfterInteraction(before, card.id, likedCopy);
    const stored = paperLegacyAdapter(liked.paper as Partial<Paper>);
    const libraryCopy = readInteractionPaper(card.id, { paper: liked.paper as Partial<Paper> });
    const reloaded = libraryAfterRead(empty, empty, {}, { [card.id]: libraryCopy }, false);
    assert.deepEqual([
      before[card.id].studyType, after[card.id].studyType, stored.studyType,
      reloaded.libraryPapers[card.id].studyType, listPaperFromCopies(reloaded.libraryPapers[card.id], {}).studyType,
    ], ['meta-analysis', 'meta-analysis', 'meta-analysis', 'meta-analysis', 'meta-analysis']);
  }
});

test('cold and legacy interaction writes retain the strongest available study type', () => {
  const card = feedPaper(namedWork('W4233888153'));
  const meta = { ...card, studyType: 'meta-analysis' as const };
  const review = { ...card, studyType: 'systematic-review' as const };
  const empty = { personalLibrary: {}, libraryPapers: {} };
  const write = (copy: Paper) => copyForMergeWrite(serializeInteractionPaper(copy, empty));
  const read = (stored: StoredFields) => paperLegacyAdapter({ id: card.id, ...stored }).studyType;
  for (const [first, second] of [[meta, review], [review, meta]]) {
    assert.equal(read(mergeIntoStored(write(first), write(second))), 'meta-analysis');
    assert.equal(read(mergeIntoStored(serializeLibraryPaper(first), write(second))), 'meta-analysis');
  }
  const stale = serializeLibraryPaper(review);
  const known = { ...empty, libraryPapers: { [card.id]: meta } };
  const refreshed = libraryAfterRead(known, known, {}, { [card.id]: stale }, false);
  assert.equal(refreshed.libraryPapers[card.id].studyType, 'meta-analysis');
  const repaired = mergeIntoStored(stale, copyForMergeWrite(serializeInteractionPaper(review, refreshed)));
  assert.equal(read(repaired), 'meta-analysis');
  assert.equal(read({ studyTypes: { review: true, 'meta-analysis': false } }), undefined);
});

test('marking an abstract trial as read clears the previously saved trial source', () => {
  const paper = { id: 'pmid:123', title: 'A clinical study' };
  const indexed = { ...paper, trialRegistration: 'NCT04280705', trialRegistrationSource: 'pubmed-secondary-source' as const };
  const saved = mergeIntoStored({}, { saved: true, paper: copyForMergeWrite(serializeLibraryPaper(indexed)) });
  const writeRead = (copy: Partial<Paper>) => mergeIntoStored(saved, {
    read: true, paper: copyForMergeWrite(serializeLibraryPaper(copy)),
  }).paper as Partial<Paper>;

  const thin = writeRead(paper);
  assert.equal(thin.trialRegistration, 'NCT04280705');
  assert.equal(thin.trialRegistrationSource, 'pubmed-secondary-source');

  const replaced = writeRead({ ...paper, trialRegistration: 'NCT00000001' });
  assert.equal(replaced.trialRegistration, 'NCT00000001');
  assert.equal(Object.hasOwn(replaced, 'trialRegistrationSource'), false);
});

const paper = {
  id: 'paper-1',
  title: 'A useful result',
  authors: [{ name: 'Ada Lovelace' }, { name: 'Alan Turing' }],
  published: '2025-03-01',
  doi: '10.1234/example',
  journal: 'Journal of Tests',
};

test('serializes the metadata needed by the personal library', () => {
  const stored = serializeLibraryPaper(paper);
  assert.equal(stored.year, 2025);
  assert.equal(stored.authors.length, 2);
  assert.equal(stored.doi, '10.1234/example');
});

test('does not invent a title when the paper has none', () => {
  const stored = serializeLibraryPaper({ id: 'openalex:W1' });
  assert.equal(stored.title, '');
  assert.equal(stored.id, 'openalex:W1');
});

test('a library copy takes its summary from the abstract when the row has none', () => {
  assert.equal(serializeLibraryPaper({ id: 'x', abstract: 'The abstract.' }).summary, 'The abstract.');
  assert.equal(serializeLibraryPaper({ id: 'x', summary: 'An older copy.' }).summary, 'An older copy.');
});

test('an interaction excerpt reads the abstract and is cut at 500 characters', () => {
  assert.equal(abstractExcerpt({ abstract: 'a'.repeat(600) }).length, 500);
  assert.equal(abstractExcerpt({ summary: 'kept' }), 'kept');
  assert.equal(abstractExcerpt({}), '');
});

test('a RIS record carries the abstract of a served card, and no placeholder', () => {
  assert.match(papersToRIS([{ title: 'A paper', abstract: 'The abstract.' }]), /^AB {2}- The abstract\.$/m);
  assert.doesNotMatch(papersToRIS([{ title: 'A paper', abstract: 'No abstract available.' }]), /^AB /m);
});

test('exports valid-looking BibTeX and RIS records', () => {
  const bib = papersToBibTeX([paper]);
  const ris = papersToRIS([paper]);
  assert.match(bib, /@article\{/);
  assert.match(bib, /author = \{Ada Lovelace and Alan Turing\}/);
  assert.match(ris, /TY {2}- JOUR/);
  assert.match(ris, /DO {2}- 10\.1234\/example/);
  assert.match(ris, /ER {2}-/);
});

test('a stored library journal survives adapter normalization', () => {
  const restored = paperLegacyAdapter(serializeLibraryPaper({ id: 'openalex:W1', title: 'Paper', journal: 'Nature' }));
  assert.equal(restored.journal, 'Nature');
});

// OpenAlex calls the work closed. Semantic Scholar has an open PDF of it and
// no access of its own (`isOpenAccess: false` means no copy found), so its
// card reads open; its DOI files that card's marks under the same id.
test('a card open by its PDF alone replaces the closed access a copy stored', () => {
  const id = 'openalex:W4410755294';
  const title = 'A closed article with a repository PDF';
  const closed = paperLegacyAdapter({ id, title, doi: '10.5555/oa.2025.001', openAccess: false });
  const s2 = {
    ...new SemanticScholarAdapter().mapToStandard({ paperId: 'e'.repeat(40), title, isOpenAccess: false, openAccessPdf: { url: 'https://repository.example.org/oa-2025-001.pdf' }, externalIds: { DOI: '10.5555/oa.2025.001' } }),
    id,
  };
  const bare = paperLegacyAdapter({ id, title });
  const state = { personalLibrary: {}, libraryPapers: {} };
  const write = (paper: Paper) => ({ liked: true, paper: copyForMergeWrite(serializeInteractionPaper(paper, state)) });
  const read = (...cards: Paper[]) => readInteractionPaper(id, throughFirestore(cards.reduce((stored, card) => mergeIntoStored(stored, write(card)), {})));
  const chip = (paper: Partial<Paper> | undefined) => accessTagForPaper(paper)?.label ?? null;

  assert.equal(chip(s2), 'Open access');
  assert.equal(chip(read(closed, s2)), 'Open access', 'reloaded');
  // The same session: the entry holds the new card's copy, the library the one it loaded.
  const entry = throughFirestore(serializeInteractionPaper(s2, state));
  const loaded = loadedAfterInteraction({ [id]: read(closed) }, id, entry)[id];
  assert.equal(chip(listPaper(entry, undefined, loaded)), 'Open access', 'list row');
  // A mark from a row with no PDF and no access keeps what was stored.
  assert.equal(chip(read(closed, bare)), 'Closed access', 'a bare mark');
  assert.equal('openAccess' in copyForMergeWrite(buildSavedPaperPayload(s2)), false, 'savedPapers');
  // A DOI page given as the PDF is not one: it keeps the access stored.
  const open = paperLegacyAdapter({ id, title, doi: '10.5555/oa.2025.001', openAccess: true });
  const doiPage = {
    ...new SemanticScholarAdapter().mapToStandard({ paperId: 'e'.repeat(40), title, isOpenAccess: false, openAccessPdf: { url: 'https://doi.org/10.5555/oa.2025.001' }, externalIds: { DOI: '10.5555/oa.2025.001' } }),
    id,
  };
  assert.equal(chip(read(open, doiPage)), 'Open access', 'a DOI page as the PDF');
});
