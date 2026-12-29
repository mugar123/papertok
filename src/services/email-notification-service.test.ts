import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEmailNotificationService } from '../../tests/dom/component-modules.ts';
import {
  buildNotificationPreferencesPayload,
  hasDigestFollows,
  serializeFollowForNotifications,
  serializeUpdateForNotifications,
} from './email-notification-service.ts';

test('a successful email response must confirm complete weekly preferences, including when a sync finds an unsubscribe', async t => {
  const { emailService: service, auth, close } = await loadEmailNotificationService();
  t.after(close);
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'test' };
  const preferences = {
    email: 'reader@example.org', enabled: true, frequency: 'weekly', language: 'en', maxPapers: 3,
    lastSentAt: null, lastTestAt: '2026-10-19T07:30:00.000Z',
  };
  let response: unknown = { preferences };
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  assert.deepEqual(await service.getEmailNotificationPreferences(), preferences);
  assert.deepEqual(await service.saveEmailNotificationPreferences(preferences), preferences);
  const disabled = { ...preferences, enabled: false, maxPapers: 5, lastTestAt: null };
  response = { preferences: disabled };
  assert.deepEqual(await service.saveEmailNotificationPreferences(preferences, [], [], { sync: true }), disabled);
  assert.deepEqual(await service.saveEmailNotificationPreferences({ enabled: false, maxPapers: 3 }), disabled);
  const unavailable = { name: 'EmailNotificationServiceError', code: 'EMAIL_UNAVAILABLE' };
  await assert.rejects(service.saveEmailNotificationPreferences(preferences), unavailable);
  response = { preferences: { ...preferences, maxPapers: 10 } };
  await assert.rejects(service.saveEmailNotificationPreferences(preferences), unavailable);

  const malformed = [
    { enabled: 'false' }, { maxPapers: 0 }, { language: 'es' }, { frequency: 'daily' },
    { email: '' }, { lastSentAt: false }, { lastTestAt: 'invalid' },
  ].map(fields => ({ preferences: { ...preferences, ...fields } }));
  for (const invalid of [null, {}, { preferences: {} }, ...malformed]) {
    response = invalid;
    await assert.rejects(service.getEmailNotificationPreferences(), unavailable);
    await assert.rejects(service.saveEmailNotificationPreferences(preferences), unavailable);
  }
  const receipt = { ok: true, paperCount: 0, followCount: 0, providerId: null, preferences };
  response = receipt;
  assert.deepEqual(await service.sendEmailNotificationTest(), receipt);
  for (const fields of [{ ok: false }, { preferences: {} }, { paperCount: -1 }, { providerId: 1 }]) {
    response = { ...receipt, ...fields };
    await assert.rejects(service.sendEmailNotificationTest(), unavailable);
  }
});

test('a preview names its paper\'s field the way the card does, or not at all', () => {
  // The digest inks each paper with its field, so it needs the card's answer.
  assert.equal(serializeUpdateForNotifications({ id: 'a', title: 'A', primaryCategory: 'cs.LG' }).area, 'ai');
  assert.equal(serializeUpdateForNotifications({
    id: 'b',
    title: 'B',
    primaryTopic: { field: { id: 'https://openalex.org/fields/26' } as import('../models/paper.ts').PaperSubjectReference } as import('../models/paper.ts').PaperSubject,
  }).area, 'math');
  assert.equal('area' in serializeUpdateForNotifications({ id: 'c', title: 'C' }), false);
});

test('asks the Worker for the weekly digest whatever the saved preference says', () => {
  // The frontend can ship before the Worker, whose old default is daily.
  const payload = buildNotificationPreferencesPayload({ enabled: true, frequency: 'daily', maxPapers: 10 });
  assert.equal(payload.frequency, 'weekly');
  assert.equal(payload.maxPapers, 10);
  assert.equal(buildNotificationPreferencesPayload({ enabled: true }).frequency, 'weekly');
});

test('marks a background sync, and only a background sync, for the Worker', () => {
  const follows = [{ type: 'author' as const, canonicalId: 'A1', displayName: 'Ada Lovelace' }];
  const choice = buildNotificationPreferencesPayload({ enabled: true, maxPapers: 10 }, follows);
  assert.equal('sync' in choice, false);

  const sync = buildNotificationPreferencesPayload({ enabled: true, maxPapers: 10 }, follows, [], { sync: true });
  assert.equal(sync.sync, true);
  // A Worker deployed before `sync` ignores it and saves the rest as a choice.
  assert.equal(sync.enabled, true);
  assert.equal(sync.maxPapers, 10);
  assert.deepEqual(sync.follows, choice.follows);
});

// ENG-163: the Worker fills the digest from the reader's chosen categories
// while nothing it covers is followed, so a save carries their ids, sorted so
// an unchanged set syncs as unchanged.
test('a save sends the reader\'s chosen categories as ids only', () => {
  const { interests } = buildNotificationPreferencesPayload({ enabled: true }, [], [], { interests: ['quant-ph', 'cs.LG', 'quant-ph'] });
  assert.deepEqual(interests, ['cs.LG', 'quant-ph']);
});

// Unconfirmed categories are left out, so the Worker keeps the stored ones
// instead of replacing them with the device's cache.
test('a save without confirmed categories leaves the field out', () => {
  assert.equal('interests' in buildNotificationPreferencesPayload({ enabled: true }, [], [], { sync: true }), false);
});

// Journal follows were retired, and the follow list drops a stored one; the
// digest still keeps only the types a reader can follow.
test('the digest leaves a journal out before it cuts follows, and keeps only followable matches in a preview', () => {
  const author = (index: number) => ({ type: 'author' as const, canonicalId: `A${index}`, displayName: `Author ${index}` });
  const topic = (index: number) => ({ type: 'topic' as const, canonicalId: `T${index}`, displayName: `Topic ${index}` });
  const journal = (index: number) => ({ type: 'journal' as const, canonicalId: `S${index}`, displayName: `Journal ${index}` });
  const follows = [
    ...Array.from({ length: 31 }, (_, index) => author(index)),
    ...Array.from({ length: 10 }, (_, index) => journal(index)),
    ...Array.from({ length: 9 }, (_, index) => topic(index)),
  ];
  const { follows: sent } = buildNotificationPreferencesPayload({ enabled: true }, follows);
  assert.equal(sent.filter(follow => follow.type === 'topic').length, 9);
  assert.equal(sent.some(follow => follow.type === 'journal'), false);

  const byAuthor = { id: 'a1', title: 'A1', _followedEntityMatches: [journal(1), author(1)] };
  const { previewItems } = buildNotificationPreferencesPayload({ enabled: true }, [], [byAuthor] as never);
  assert.deepEqual(previewItems.map(item => item.id), ['a1']);
  assert.deepEqual(previewItems[0].matches.map(match => match.type), ['author']);

  // `_followedEntityMatches` may still hold a legacy string match: the paper
  // stays a preview.
  const legacy = { id: 'p3', title: 'P3', _followedEntityMatches: ['project-3'] };
  assert.deepEqual(buildNotificationPreferencesPayload({ enabled: true }, [], [legacy]).previewItems.map(item => item.id), ['p3']);
});

// The email settings, the guest opt-in and the background sync ask whether
// the reader has follows before they write. A journal is none: the save would
// send `follows: []` and the Worker answers 409.
test('a journal is no follow for the digest', () => {
  const journal = { type: 'journal' as const, canonicalId: 'S23254222', displayName: 'American Economic Review' };
  const author = { type: 'author' as const, canonicalId: 'A5023888391', displayName: 'Ana Pérez' };
  assert.equal(hasDigestFollows([]), false);
  assert.equal(hasDigestFollows([journal]), false);
  assert.equal(buildNotificationPreferencesPayload({ enabled: true }, [journal]).follows.length, 0);
  assert.equal(hasDigestFollows([journal, author]), true);
});

test('serializes only the follow metadata required by notification digests', () => {
  assert.deepEqual(serializeFollowForNotifications({
    type: 'institution',
    canonicalId: 'I1',
    displayName: 'University',
    externalIds: { ror: '01', ignored: 'secret' },
    metadata: { categoryIds: ['physics'], ignored: 'value' } as NonNullable<NonNullable<Parameters<typeof serializeFollowForNotifications>[0]>["metadata"]> & Record<string, unknown>,
  }), {
    type: 'institution',
    canonicalId: 'I1',
    displayName: 'University',
    externalIds: { ror: '01' },
    metadata: { categoryIds: ['physics'] },
  });
});

test('round-trips bounded query-topic metadata without unrelated fields', () => {
  const serialized = serializeFollowForNotifications({
    type: 'topic',
    canonicalId: 'query-1234abcd',
    displayName: 'Spatial transcriptomics',
    metadata: {
      query: 'Spatial transcriptomics',
      source: 'pubmed',
      categoryIds: ['bio.gen'],
      ignored: 'not part of the contract',
    } as NonNullable<NonNullable<Parameters<typeof serializeFollowForNotifications>[0]>["metadata"]> & Record<string, unknown>,
  });

  assert.deepEqual(serialized.metadata, {
    query: 'Spatial transcriptomics',
    source: 'pubmed',
    categoryIds: ['bio.gen'],
  });
  assert.deepEqual(Object.keys(serialized.metadata), ['query', 'source', 'categoryIds']);
});

test('never serializes an opaque query id as notification search metadata', () => {
  const serialized = serializeFollowForNotifications({
    type: 'topic',
    canonicalId: 'query-1234abcd',
    displayName: 'Spatial transcriptomics',
    metadata: { query: 'query-1234abcd', source: 'provider', categoryIds: [] },
  });

  assert.deepEqual(serialized.metadata, { source: 'provider', categoryIds: [] });
});

test('serializes a compact paper preview with follow reasons', () => {
  const preview = serializeUpdateForNotifications({
    id: 'paper-1',
    title: 'A paper',
    abstract: 'This must not be sent to the email scheduler.',
    authors: [{ name: 'Ada' }],
    _followedEntityMatches: [{ type: 'topic', canonicalId: 'T1', displayName: 'Physics' }],
  });
  assert.equal((preview as typeof preview & { abstract?: never }).abstract, undefined);
  assert.equal(preview.matches[0].displayName, 'Physics');
});

test('a digest ignores a non-string or blank English topic label', () => {
  for (const labelEn of [42, '   ']) {
    const metadata: Record<string, unknown> = { labelEn };
    const follow = { type: 'topic' as const, canonicalId: 'T123', displayName: 'Optics', metadata };
    assert.equal(serializeFollowForNotifications(follow).displayName, 'Optics');
  }
});

test('localizes followed topics and institutions for English digests', () => {
  assert.equal(serializeFollowForNotifications({
    type: 'topic',
    canonicalId: 'astro-ph.GA',
    displayName: 'Astrofísica Galáctica',
  }).displayName, 'Astrophysics of Galaxies');

  assert.equal(serializeFollowForNotifications({
    type: 'institution',
    canonicalId: 'I1',
    displayName: 'Universidad de Salamanca',
    metadata: {
      localizedNames: {
        en: 'University of Salamanca',
        es: 'Universidad de Salamanca',
      },
    },
  }).displayName, 'University of Salamanca');
});

test('uses the requested language for paper follow reasons', () => {
  const preview = serializeUpdateForNotifications({
    id: 'paper-2',
    title: 'Another paper',
    _followedEntityMatches: [{
      type: 'topic',
      canonicalId: 'quant-ph',
      displayName: 'Física Cuántica',
    }],
  });

  assert.equal(preview.matches[0].displayName, 'Quantum Physics');
});
