import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeveloperReleasesError, type PendingChange, type ReleaseRun, type ReleasesOverview } from '../../services/developer-releases-service.ts';
import {
  accessOutcomeOf, changeAreas, changeReference, failedRelease, filterChanges, MAX_RELEASE_NOTES, nextVersions, notesProblem,
  notesSummary, pendingSummary, platformJobs, previewGateView, releaseBlocker, releasesErrorMessage, startingVersion,
  updateReadout, updateWaiting, versionProblem, type AccessOutcome,
} from './developer-releases-helpers.ts';

const NOW = Date.parse('2026-12-23T12:00:00Z');

const change = (fields: Partial<PendingChange> = {}): PendingChange => ({
  number: 1, sha: 'abcdef1234', title: 'A change', author: 'ada', mergedAt: null, htmlUrl: null, areas: [], ...fields,
});
const run = (fields: Partial<ReleaseRun> = {}): ReleaseRun => ({
  id: 1, channel: 'stable', version: '0.4.0', status: 'running', htmlUrl: null, startedAt: null, jobs: [], ...fields,
});
const overview = (fields: Partial<ReleasesOverview> = {}): ReleasesOverview => ({
  latestStable: { tag: 'desktop-v0.3.0', version: '0.3.0', publishedAt: null, htmlUrl: null, platforms: [], commitSha: null, author: null, notes: '' },
  recentStable: [], recentPreviews: [],
  pending: { baseTag: 'desktop-v0.3.0', headSha: null, totalCommits: 1, changes: [change()], suggestedReleaseNotes: '' },
  mainCi: { sha: null, status: 'passing', htmlUrl: null },
  activeRuns: [], recentRuns: [], lastDispatch: null, ...fields,
});

test('Preview opens for a signed-in account only once it is confirmed as a developer', () => {
  const preview = { channel: 'preview', uid: 'dev', authLoading: false } as const;
  assert.equal(previewGateView({ ...preview, outcome: 'authorized' }), 'open');
  assert.equal(previewGateView({ ...preview, outcome: null }), 'checking');
  for (const outcome of ['denied', 'signed-out', 'unreachable'] satisfies AccessOutcome[]) {
    assert.equal(previewGateView({ ...preview, outcome }), outcome);
  }
});

test('the welcome is reachable in Preview once there is certainly no session', () => {
  const nobody = { channel: 'preview', uid: null, outcome: null } as const;
  assert.equal(previewGateView({ ...nobody, authLoading: true }), 'checking');
  assert.equal(previewGateView({ ...nobody, authLoading: false }), 'open');
});

test('the public app is never gated, and an app that cannot say what it is stays closed', () => {
  const signedIn = { uid: 'reader', authLoading: false, outcome: null } as const;
  assert.equal(previewGateView({ ...signedIn, channel: 'stable' }), 'open');
  assert.equal(previewGateView({ ...signedIn, channel: undefined }), 'checking');
  assert.equal(previewGateView({ ...signedIn, channel: null }), 'unidentified');
  assert.equal(previewGateView({ ...signedIn, channel: null, authLoading: true }), 'unidentified');
  assert.equal(previewGateView({ ...signedIn, uid: null, channel: null, authLoading: true }), 'open', 'no account to refuse yet');
});

test('only a refusal of the account counts as a denial', () => {
  assert.equal(accessOutcomeOf(new DeveloperReleasesError(403, 'forbidden')), 'denied');
  assert.equal(accessOutcomeOf(new DeveloperReleasesError(403, 'origin_not_allowed')), 'unreachable');
  assert.equal(accessOutcomeOf(new DeveloperReleasesError(401, 'unauthorized')), 'signed-out');
  for (const error of [new DeveloperReleasesError(0, 'unreachable'), new DeveloperReleasesError(503, 'down'), new Error('x'), null]) {
    assert.equal(accessOutcomeOf(error), 'unreachable');
  }
});

test('each step gives the version after the latest one', () => {
  assert.deepEqual(nextVersions('1.9.9'), { patch: '1.9.10', minor: '1.10.0', major: '2.0.0' });
  assert.deepEqual(nextVersions(null), { patch: '0.0.1', minor: '0.1.0', major: '1.0.0' });
});

test('a version has to be plain SemVer after the latest one, compared as numbers', () => {
  for (const version of ['0.10.0', '0.9.3', '1.0.0']) assert.equal(versionProblem(version, '0.9.2'), null, version);
  for (const version of ['0.9.2', '0.9.1', '0.8.9']) assert.match(versionProblem(version, '0.9.2') ?? '', /after 0\.9\.2/, version);
  for (const version of ['', '1', '1.0', 'v1.0.0', '1.0.0-beta', '01.0.0', '1.0.0.0', ' 1.0.0', '99999999999999999999.0.0']) {
    assert.match(versionProblem(version, '0.9.2') ?? '', /three numbers/, version);
  }
  assert.equal(versionProblem('0.0.1', null), null);
});

test('release notes have to say something and fit', () => {
  assert.equal(notesProblem('Faster search.'), null);
  assert.match(notesProblem(' \n ') ?? '', /Write/);
  assert.match(notesProblem('a'.repeat(MAX_RELEASE_NOTES + 5)) ?? '', /5 characters/);
});

test('changes are counted and filtered by area, with the unnamed ones last', () => {
  const changes = [change({ number: 1 }), change({ number: 2 }), change({ number: 3, areas: ['Reader', 'Desktop'] }), change({ number: 4, areas: ['Reader'] })];
  assert.deepEqual(changeAreas(changes), [{ area: 'Reader', count: 2 }, { area: 'Desktop', count: 1 }, { area: 'Other', count: 2 }]);
  assert.deepEqual(filterChanges(changes, 'Reader').map(({ number }) => number), [3, 4]);
  assert.deepEqual(filterChanges(changes, 'Other').map(({ number }) => number), [1, 2]);
  assert.equal(filterChanges(changes, null).length, 4);
});

test('the summary tells pull requests from commits without one', () => {
  const pending = { ...overview().pending, totalCommits: 1204, changes: [change(), change({ number: null }), change({ number: null })] };
  assert.equal(pendingSummary(pending), '1 pull request and 2 other commits since desktop-v0.3.0. 1,204 commits on main in all.');
  assert.equal(pendingSummary({ ...pending, changes: [], totalCommits: 0 }), 'No changes since desktop-v0.3.0.');
  assert.equal(changeReference(change()), '#1');
  assert.equal(changeReference(change({ number: null })), 'abcdef1');
});

test('a public release waits for changes and for the one under way', () => {
  assert.equal(releaseBlocker(overview(), NOW), null);
  assert.match(releaseBlocker(overview({ pending: { ...overview().pending, changes: [] } }), NOW) ?? '', /nothing to publish/);
  assert.match(releaseBlocker(overview({ activeRuns: [run()] }), NOW) ?? '', /Public release 0\.4\.0/);
  assert.match(releaseBlocker(overview({ activeRuns: [run({ channel: null, version: null })] }), NOW) ?? '', /A public release/);
  assert.equal(releaseBlocker(overview({ activeRuns: [run({ channel: 'preview' })] }), NOW), null);
});

test('a release just asked for holds back the next one until GitHub lists it or the wait ends', () => {
  const lastDispatch = { version: '0.4.0', dispatchedBy: 'ada', dispatchedAt: '2026-12-23T11:59:00Z' };
  assert.equal(startingVersion(overview({ lastDispatch }), NOW), '0.4.0');
  assert.notEqual(releaseBlocker(overview({ lastDispatch }), NOW), null);
  assert.equal(startingVersion(overview({ lastDispatch, activeRuns: [run()] }), NOW), null);
  assert.equal(startingVersion(overview({ lastDispatch, recentRuns: [run({ status: 'failure' })] }), NOW), null);
  assert.equal(startingVersion(overview({ lastDispatch }), NOW + 120_000), null);
});

test('the last public release is reported as failed until another one starts or is published', () => {
  const failed = run({ status: 'failure' });
  assert.equal(failedRelease(overview({ recentRuns: [run({ channel: 'preview' }), failed] })), failed);
  assert.equal(failedRelease(overview({ recentRuns: [run({ status: 'success', version: '0.4.1' }), failed] })), null);
  assert.equal(failedRelease(overview({ recentRuns: [failed], activeRuns: [run({ id: 2 })] })), null);
});

test('a system whose job GitHub has not created yet is waiting', () => {
  assert.deepEqual(platformJobs(run({ jobs: [{ name: 'Windows', platform: 'windows', status: 'failure' }] })), [
    { platform: 'macos', status: 'queued' }, { platform: 'windows', status: 'failure' }, { platform: 'linux', status: 'queued' },
  ]);
});

test('the installed Preview offers the one step that comes next', () => {
  const state = { channel: 'preview', currentVersion: '0.4.0' } as const;
  assert.deepEqual(updateReadout(null, true), { text: 'Not checked yet', step: 'check', busy: false });
  assert.equal(updateReadout({ ...state, status: 'available', availableVersion: '0.4.1' }, true).step, 'download');
  assert.deepEqual(updateReadout({ ...state, status: 'downloading', progressPercent: 41.6 }, true), { text: 'Downloading 42%', step: 'download', busy: true });
  assert.equal(updateReadout({ ...state, status: 'downloaded', availableVersion: '0.4.1' }, true).step, 'install');
  assert.deepEqual(updateReadout({ ...state, status: 'error', error: 'No space left.' }, true), { text: 'No space left.', step: 'check', busy: false });
  assert.equal(updateReadout({ ...state, status: 'available' }, false).step, null, 'a development build has nothing to update');
  assert.deepEqual((['idle', 'available', 'downloading', 'downloaded'] as const).map(status => updateWaiting({ ...state, status })), [false, true, false, true]);
});

test('a failure says what happened, and a release without an answer is not called failed', () => {
  assert.match(releasesErrorMessage(new DeveloperReleasesError(401, 'signed_out')), /session has ended/);
  assert.match(releasesErrorMessage(new DeveloperReleasesError(403, 'forbidden')), /no longer/);
  assert.match(releasesErrorMessage(new DeveloperReleasesError(409, 'release_in_progress')), /already on its way/);
  assert.equal(releasesErrorMessage(new DeveloperReleasesError(503, 'github_not_configured', 'Set the GitHub token.')), 'Set the GitHub token.');
  assert.match(releasesErrorMessage(new DeveloperReleasesError(0, 'unreachable')), /did not answer/);
  assert.match(releasesErrorMessage(new DeveloperReleasesError(0, 'unreachable'), true), /may have started/);
});

test('a build is summed up by the first line of its notes that says something', () => {
  assert.equal(notesSummary('\n## \n- Faster search\n- More'), 'Faster search');
  assert.equal(notesSummary(''), '');
});
