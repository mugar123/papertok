import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compareFieldOverrides, compareIndexes, compareRules, firestoreWriteCases, reportContract } from './firestore-rules-check.ts';
import { AUTHOR_METRIC_RECEIPT_SLOTS } from '../src/utils/author-metrics.ts';
import { PRIVACY_POLICY_VERSION } from '../src/legal/privacy-policy.ts';

test('rules comparison ignores CR and detects source changes and extra files', () => {
  const local = "rules_version = '2';\n// café\n";
  const file = { name: 'firestore.rules', content: "rules_version = '2';\r\n// café\r\n" };
  assert.deepEqual(compareRules(local, { files: [file] }), {
    passed: true, label: 'Firestore rules', detail: 'rules match the checked-out firestore.rules',
  });
  assert.deepEqual(compareRules(local.trimEnd(), { files: [file] }), {
    passed: false, label: 'Firestore rules', detail: 'deployed rules differ from firestore.rules',
  });
  assert.equal(compareRules(local, { files: [file, { name: 'other.rules', content: '' }] }).passed, false);
});

const collectionGroup = 'papers';
const queryScope = 'COLLECTION';
const fields = [{ fieldPath: 'createdAt', order: 'DESCENDING' }, { fieldPath: 'tags', arrayConfig: 'CONTAINS' }];
const localIndex = { collectionGroup, queryScope, fields };
const liveIndex = {
  name: 'projects/sample/databases/(default)/collectionGroups/papers/indexes/abc', state: 'READY', queryScope,
  apiScope: 'ANY_API', density: 'SPARSE_ALL', fields: [...fields, { fieldPath: '__name__', order: 'DESCENDING' }],
};

test('index comparison normalizes API metadata and implicit document name ordering', () => {
  const otherLocal = { ...localIndex, collectionGroup: 'reviews' };
  const otherLive = { ...liveIndex, name: liveIndex.name.replace('/papers/', '/reviews/') };
  assert.deepEqual(compareIndexes([localIndex, otherLocal], [otherLive, liveIndex]), {
    passed: true, label: 'Firestore composite indexes', detail: '2 match firestore.indexes.json',
  });
  assert.equal(compareIndexes([], []).passed, true);
});

test('index comparison reports missing, unexpected and unready indexes', () => {
  const reversed = { ...liveIndex, fields: [liveIndex.fields[1], liveIndex.fields[0], liveIndex.fields[2]], state: 'CREATING' };
  assert.deepEqual(compareIndexes([localIndex], [reversed]), {
    passed: false, label: 'Firestore composite indexes', detail: '1 missing, 1 unexpected, 1 not ready',
  });
  assert.equal(compareIndexes([localIndex], [{ ...liveIndex, state: 'CREATING' }]).passed, false);
});

const fieldOverrides = [
  { collectionGroup: 'comments', fieldPath: 'authorUid', indexes: [{ queryScope: 'COLLECTION_GROUP', order: 'ASCENDING' }] },
  { collectionGroup: 'authorMetricReceipts', fieldPath: 'expiresAt', indexes: [], ttl: true },
];
const authorField = {
  name: 'projects/sample/databases/(default)/collectionGroups/comments/fields/authorUid',
  indexConfig: { indexes: [{
    name: '', state: 'READY', queryScope: 'COLLECTION_GROUP',
    fields: [{ fieldPath: 'authorUid', order: 'ASCENDING' }, { fieldPath: '__name__', order: 'ASCENDING' }],
  }] },
};
const receiptField = {
  name: 'projects/sample/databases/(default)/collectionGroups/authorMetricReceipts/fields/expiresAt',
  indexConfig: {}, ttlConfig: { state: 'ACTIVE' },
};

test('field overrides match explicit indexes, empty exemptions and active TTL', () => {
  assert.deepEqual(compareFieldOverrides(fieldOverrides, [receiptField, authorField]), {
    passed: true, label: 'Firestore field overrides and TTL', detail: '2 match firestore.indexes.json',
  });
  assert.equal(compareFieldOverrides(fieldOverrides, [receiptField]).detail, 'comments.authorUid: missing field override');
  assert.equal(compareFieldOverrides(fieldOverrides, [receiptField, {
    ...authorField, indexConfig: { indexes: [{ ...authorField.indexConfig.indexes[0], queryScope: 'COLLECTION' }] },
  }]).detail, 'comments.authorUid: single-field indexes differ');
});

test('an inherited index config and absent TTL do not satisfy an exemption and retention policy', () => {
  assert.deepEqual(compareFieldOverrides(fieldOverrides, [authorField, {
    ...receiptField, indexConfig: { usesAncestorConfig: true }, ttlConfig: null,
  }]), {
    passed: false, label: 'Firestore field overrides and TTL',
    detail: 'authorMetricReceipts.expiresAt: missing index exemption; authorMetricReceipts.expiresAt: missing TTL policy',
  });
});

test('TTL-only fields are checked for readiness and undeclared policies', () => {
  const ttlOnly = { collectionGroup: 'authorMetricReceipts', fieldPath: 'expiresAt', ttl: true };
  const inherited = { ...receiptField, indexConfig: { usesAncestorConfig: true } };
  assert.equal(compareFieldOverrides([ttlOnly], [inherited]).passed, true);
  assert.equal(compareFieldOverrides([ttlOnly], [receiptField]).detail, '1 unexpected single-field index override');
  assert.equal(compareFieldOverrides([ttlOnly], [{ ...inherited, ttlConfig: { state: 'CREATING' } }]).detail,
    'authorMetricReceipts.expiresAt: TTL policy not active');
  assert.deepEqual(compareFieldOverrides([], [inherited]), {
    passed: false, label: 'Firestore field overrides and TTL', detail: '1 unexpected TTL policy',
  });
});

test('an undeclared exemption on lists.paperIds fails the comparison', () => {
  const listsField = {
    name: 'projects/sample/databases/(default)/collectionGroups/lists/fields/paperIds',
    indexConfig: { usesAncestorConfig: false, indexes: [] },
  };
  assert.deepEqual(compareFieldOverrides(fieldOverrides, [authorField, receiptField, listsField]), {
    passed: false, label: 'Firestore field overrides and TTL', detail: '1 unexpected single-field index override',
  });
  assert.equal(compareFieldOverrides(fieldOverrides, [authorField, receiptField, {
    ...listsField, indexConfig: { indexes: [{
      name: '', queryScope: 'COLLECTION', state: 'READY', fields: [{ fieldPath: 'paperIds', order: 'ASCENDING' }],
    }] },
  }]).passed, false);
});

test('the database default is ignored while collection wildcard overrides fail', () => {
  const wildcard = { indexConfig: { indexes: [] } };
  const prefix = 'projects/sample/databases/(default)/collectionGroups';
  assert.equal(compareFieldOverrides([], [{ ...wildcard, name: `${prefix}/__default__/fields/*` }]).passed, true);
  assert.equal(compareFieldOverrides([], [{ ...wildcard, name: `${prefix}/lists/fields/*` }]).passed, false);
});

test('contract reports each failed case without printing API error messages', () => {
  assert.deepEqual(reportContract(['onboarding', 'interactions', 'settings'], { testResults: [
    { state: 'SUCCESS' }, { state: 'FAILURE', errorPosition: { line: 254 } }, { state: 'SUCCESS', debugMessages: ['an upstream message'] },
  ] }), { passed: false, label: 'Firestore write contract', detail: 'failed cases: interactions (rules line 254), settings' });
  assert.deepEqual(reportContract(['onboarding'], { testResults: [{ state: 'SUCCESS' }] }), {
    passed: true, label: 'Firestore write contract', detail: '1 cases passed',
  });
  assert.deepEqual(reportContract(['onboarding'], { testResults: [] }), {
    passed: false, label: 'Firestore write contract', detail: 'Rules API did not return a complete test result',
  });
});

test('the onboarding contract simulates a new profile with all optional onboarding fields', () => {
  const onboarding = firestoreWriteCases().find(entry => entry.label === 'onboarding profile creation');
  assert.ok(onboarding);
  assert.equal(onboarding.testCase.resource, null);
  assert.equal(onboarding.testCase.request.method, 'create');
  assert.ok(onboarding.testCase.request.resource);
  assert.deepEqual(onboarding.testCase.request.resource.data, {
    onboardingComplete: true,
    preferences: ['cs.AI'],
    readingPreferences: {
      aiExplanationLevel: 'beginner',
      language: 'en',
      languagePreferenceSet: true,
      readAloudFromPosition: true,
    },
  });
});

test('the write contract covers retired interest removal, ORCID feed seeds, and agent records', () => {
  const cases = new Map(firestoreWriteCases().map(entry => [entry.label, entry.testCase]));
  const interests = cases.get('interest settings');
  assert.ok(interests?.request.resource);
  assert.equal('interestMix' in interests.request.resource.data, false);
  assert.equal('areaPreferences' in interests.request.resource.data, false);
  assert.equal((interests.resource?.data as Record<string, unknown> | undefined)?.interestMix, 'mostly-work');
  assert.equal(cases.get('ORCID feed seeds')?.request.method, 'create');
  assert.equal(cases.get('ORCID feed seeds')?.resource, null);
  assert.equal(cases.get('agent intro setting')?.request.path.endsWith('/settings/agentIntro'), true);
  assert.equal(cases.get('fit survey setting')?.request.path.endsWith('/settings/pmfSurvey'), true);
  assert.equal(cases.get('agent highlight creation')?.expectation, 'ALLOW');
  assert.equal(cases.get('agent highlight over reader highlight')?.expectation, 'DENY');
});

test('the receipt contract writes to a slot the web uses and checks that the web cannot delete it', () => {
  const cases = new Map(firestoreWriteCases().map(entry => [entry.label, entry.testCase]));
  const receipt = cases.get('author metrics receipt');
  assert.ok(receipt);
  assert.equal(receipt.expectation, 'ALLOW');
  assert.equal(receipt.request.method, 'create');
  assert.ok(AUTHOR_METRIC_RECEIPT_SLOTS.includes(receipt.request.path.split('/').at(-1) ?? ''));
  const deletion = cases.get('author metrics receipt deletion');
  assert.ok(deletion);
  assert.equal(deletion.expectation, 'DENY');
  assert.equal(deletion.request.method, 'delete');
  assert.equal(deletion.request.path, receipt.request.path);
  assert.equal('resource' in deletion.request, false);
  assert.deepEqual(deletion.resource?.data, receipt.request.resource?.data);
});

test('the settings contract writes the versions the web writes today', () => {
  const cases = new Map(firestoreWriteCases().map(entry => [entry.label, entry.testCase]));
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.deepEqual(cases.get('privacy notice setting')?.request.resource?.data, { shownVersion: PRIVACY_POLICY_VERSION });
  assert.deepEqual(cases.get('fit survey setting')?.request.resource?.data, { askedVersion: version });
});

test('the web modules that load beside the CI credential import nothing', () => {
  // Load the check in a fresh process, build its write cases, and record every import resolved.
  const script = new URL('./firestore-rules-check.ts', import.meta.url).href;
  const probe = `
    import { registerHooks } from 'node:module';
    const imports = [];
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      imports.push({ parent: context.parentURL, url: result.url });
      return result;
    } });
    const { firestoreWriteCases } = await import(${JSON.stringify(script)});
    firestoreWriteCases();
    console.log(JSON.stringify(imports));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const imports = JSON.parse(result.stdout) as { parent?: string; url: string }[];
  const webModules = ['../src/legal/privacy-policy.ts', '../src/utils/author-metrics.ts', '../src/utils/profile-writes.ts',
    '../src/utils/user-settings.ts'].map(path => new URL(path, import.meta.url).href);
  const fromScript = imports.filter(({ parent, url }) => parent === script && !url.startsWith('node:')).map(({ url }) => url);
  assert.deepEqual(fromScript.sort(), webModules);
  assert.deepEqual(imports.filter(({ parent }) => parent && webModules.includes(parent)), []);
});
