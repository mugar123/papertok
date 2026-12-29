import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createQueryTopic,
  isScientificCategoryId,
  resolvePaperTopic,
  resolveQueryTopicRoute,
  topicExplorerPath,
} from './topic-navigation.ts';
import { CATEGORIES } from '../data/category-taxonomy.ts';

test('inherited object keys are not local topics or category ids', () => {
  assert.equal(isScientificCategoryId('constructor'), false);
  assert.equal(isScientificCategoryId('toString'), false);
  assert.equal(resolvePaperTopic('constructor')?.reliable, false);
});

test('resolves a PaperTok category id as a reliable topic', () => {
  const topic = resolvePaperTopic('astro-ph.CO');
  assert.deepEqual(topic, { id: 'astro-ph.CO', label: 'Cosmology', type: 'topic', reliable: true });
  assert.equal(topicExplorerPath(topic), '/explorer/topic/astro-ph.CO');
});

test('maps an OpenAlex concept name to the local taxonomy when possible', () => {
  const topic = resolvePaperTopic({ id: 'https://openalex.org/C123', display_name: 'Cosmology' });
  assert.equal(topic!.id, 'astro-ph.CO');
  assert.equal(topic!.reliable, true);
});

test('a concept named like both an area and its leaf opens the leaf; the area id opens the area', () => {
  const concept = resolvePaperTopic({ id: 'https://openalex.org/C154945302', display_name: 'Artificial intelligence' });
  assert.equal(concept!.id, 'cs.AI');
  assert.equal(resolvePaperTopic('ai')!.id, 'ai');
});

test('keeps a stable external OpenAlex concept navigable', () => {
  const external = resolvePaperTopic({ id: 'https://openalex.org/C987', display_name: 'Emergent topic' });
  assert.deepEqual(external, { id: 'C987', label: 'Emergent topic', type: 'concept', reliable: false });
});

test('keeps a current OpenAlex topic navigable', () => {
  const topic = resolvePaperTopic({ id: 'https://openalex.org/T123', display_name: 'Emergent topic' });
  assert.deepEqual(topic, { id: 'T123', label: 'Emergent topic', type: 'topic', reliable: false });
  assert.equal(topicExplorerPath(topic), '/explorer/topic/T123');
});

test('creates a deterministic provider-neutral query topic for meaningful text', () => {
  const topic = resolvePaperTopic({
    id: 'mesh:D000077216',
    display_name: 'Spatial transcriptomics',
    source: 'pubmed',
  });
  const sameTopic = resolvePaperTopic('spatial transcriptomics');

  assert.match(topic!.id, /^query-[a-f0-9]{8}$/);
  assert.equal(topic!.id, sameTopic!.id);
  assert.deepEqual(topic, {
    id: topic!.id,
    display_name: 'Spatial transcriptomics',
    label: 'Spatial transcriptomics',
    query: 'Spatial transcriptomics',
    source: 'query',
    categoryIds: [],
    metadata: {
      query: 'Spatial transcriptomics',
      source: 'pubmed',
      categoryIds: [],
    },
    type: 'topic',
    reliable: false,
    _queryTopic: true,
  });
});

test('query-topic paths restore exact display and query values after reload', () => {
  const topic = resolvePaperTopic({
    categoryId: 'nlin.CD',
    display_name: 'Physics',
    query: 'nlin.CD',
    source: 'arxiv',
  });
  const path = topicExplorerPath(topic);
  const url = new URL(path!, 'https://papertok.test');
  const restored = resolveQueryTopicRoute(topic!.id, url.searchParams);

  assert.equal(url.pathname, `/explorer/topic/${topic!.id}`);
  assert.equal(url.searchParams.get('q'), 'nlin.CD');
  assert.equal(url.searchParams.get('name'), 'Physics');
  assert.equal(url.searchParams.get('source'), 'arxiv');
  assert.deepEqual(url.searchParams.getAll('category'), ['nlin.CD']);
  assert.deepEqual(restored, topic);
});

test('rejects generic, technical, malformed, and tampered query topics', () => {
  assert.equal(resolvePaperTopic('Research Paper'), null);
  assert.equal(resolvePaperTopic('04.70.Dy'), null);
  assert.equal(resolvePaperTopic('PMID: 12345'), null);
  assert.equal(resolvePaperTopic('query-deadbeef'), null);
  assert.equal(resolvePaperTopic('query-not-a-hash'), null);
  assert.equal(resolvePaperTopic('query-abc'), null);
  assert.equal(resolvePaperTopic('T123'), null);
  assert.equal(resolvePaperTopic('mesh:D000077216'), null);
  assert.equal(resolvePaperTopic('of'), null);
  assert.equal(resolvePaperTopic({ id: 'provider:missing-label' }), null);
  assert.equal(resolvePaperTopic({ id: 'https://openalex.org/C123', display_name: 'Unknown' }), null);
  assert.ok(resolvePaperTopic('AI'));

  const valid = resolvePaperTopic('Quantum sensing');
  assert.equal(resolveQueryTopicRoute(valid!.id, new URLSearchParams('q=Different+topic')), null);
  assert.equal(resolveQueryTopicRoute('T123', new URLSearchParams('q=Quantum+sensing')), null);
});

test('recognizes every supported provider label field without exposing opaque ids', () => {
  for (const field of ['display_name', 'displayName', 'name', 'label']) {
    const topic = resolvePaperTopic({ id: 'mesh:D012345', [field]: 'Single-cell proteomics' });
    assert.equal(topic!.label, 'Single-cell proteomics');
    assert.equal(topic!.metadata!.query, 'Single-cell proteomics');
  }

  assert.equal(resolvePaperTopic({ id: 'mesh:D012345', label: 'query-not-a-label' }), null);
});

test('keeps query-topic metadata bounded to query, source, and scientific categories', () => {
  const input = {
    displayName: 'Spatial transcriptomics',
    metadata: {
      query: 'Spatial transcriptomics',
      source: 'PubMed Provider With A Needlessly Long Internal Name That Must Be Bounded',
      categoryIds: [...Array.from({ length: 14 }, () => 'nlin.CD'), 'not a category'],
      ignored: 'never persisted',
    },
  };
  const metadata = createQueryTopic(input)?.metadata;

  assert.ok(metadata);
  assert.deepEqual(Object.keys(metadata), ['query', 'source', 'categoryIds']);
  assert.equal(metadata.query, 'Spatial transcriptomics');
  assert.ok(metadata.source && metadata.source.length <= 48);
  assert.deepEqual(metadata.categoryIds, ['nlin.CD']);
});

test('every local topic opens by id and shared labels prefer a specific leaf', () => {
  const preferred = new Map([
    ['Artificial Intelligence', 'cs.AI'],
    ['Machine Learning', 'cs.LG'],
    ['Mathematical Physics', 'math-ph'],
    ['Systems and Control', 'cs.SY'],
  ]);
  function checkTopic(id: string, label: string) {
    const expected = { id, label, type: 'topic', reliable: true };
    assert.deepEqual(resolvePaperTopic(id), expected, id);
    assert.deepEqual(resolvePaperTopic(label), { ...expected, id: preferred.get(label) ?? id }, label);
  }

  const areas = Object.entries(CATEGORIES);
  assert.ok(areas.length > 0);
  for (const [areaId, area] of areas) {
    checkTopic(areaId, area.label);
    for (const [id, category] of Object.entries(area.subcategories)) checkTopic(id, category.label);
  }
});

test('local labels ignore case, surrounding spaces and accents', () => {
  for (const value of ['BIOLOGY', '  biology  ']) {
    assert.deepEqual(resolvePaperTopic(value), { id: 'bio', label: 'Biology', type: 'topic', reliable: true });
  }
  assert.deepEqual(resolvePaperTopic('Phýsics'), { id: 'physics', label: 'Physics', type: 'topic', reliable: true });
});

test('unmatched text opens a query and empty or opaque input has no destination', () => {
  const topic = resolvePaperTopic('no-such-topic');
  assert.equal(topic?.reliable, false);
  assert.equal(topic?.query, 'no-such-topic');
  for (const value of ['', undefined, null, 'C123456']) assert.equal(resolvePaperTopic(value), null);
});

test('a missing topic differs from a search for the word null', () => {
  assert.equal(createQueryTopic(null), null);
  const topic = resolvePaperTopic('null');
  assert.ok(topic);
  assert.equal(topic.query, 'null');
  assert.deepEqual(resolveQueryTopicRoute(topic.id, 'q=null'), topic);
});

test('unlabelled OpenAlex ids cannot supply a name for a topic or concept', () => {
  assert.equal(resolvePaperTopic({ id: 'T12345' }), null);
  assert.equal(resolvePaperTopic({ openAlexId: 'https://openalex.org/C123' }), null);
  assert.deepEqual(resolvePaperTopic({ id: 'T12345', categoryId: 'cs.LG' }), {
    id: 'cs.LG', label: 'Machine Learning', type: 'topic', reliable: true,
  });
});

test('an OpenAlex topic ID is retained when its name also matches a local category', () => {
  const topic = resolvePaperTopic({ id: 'https://openalex.org/T12345', display_name: 'Machine Learning' });
  assert.equal(topic?.id, 'T12345');
  assert.equal(topicExplorerPath(topic), '/explorer/topic/T12345');
});


test('public category links preserve the metadata required to restore a query topic', () => {
  const topic = resolvePaperTopic({ categoryId: 'cs.IT', categoryIds: ['cs.IT'], display_name: 'Information Theory', query: 'cs.IT', source: 'category' });
  const path = topicExplorerPath(topic, true)!;
  const url = new URL(path, 'https://papertok.test');
  assert.equal(url.pathname, `/public/entity/topic/${topic!.id}`);
  const restored = resolveQueryTopicRoute(topic!.id, url.searchParams);
  assert.equal(restored?.label, 'Information Theory');
  assert.equal(restored?.query, 'cs.IT');
  assert.deepEqual(restored?.categoryIds, ['cs.IT']);
});
