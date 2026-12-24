import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DeveloperReleasesError, dispatchPublicRelease, fetchReleasesOverview, readUpdaterState, verifyDeveloper,
} from './developer-releases-service.ts';

const apiBase = 'https://worker.test';

/** Answers every request the same way and keeps what was asked. */
function worker(status: number, body: unknown) {
  const asked: { url: string; init: RequestInit }[] = [];
  const request = async (url: string | URL | Request, init: RequestInit = {}) => {
    asked.push({ url: url instanceof Request ? url.url : String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { asked, operations: { request, apiBase } };
}

const failsWith = (status: number, code: string) => (error: unknown) =>
  error instanceof DeveloperReleasesError && error.status === status && error.code === code;

const OVERVIEW = {
  latestStable: {
    tag: 'desktop-v0.3.0', version: '0.3.0', publishedAt: '2026-12-01T10:00:00Z',
    htmlUrl: 'https://github.com/mugar123/papertok/releases/tag/desktop-v0.3.0',
    platforms: ['linux', 'macos', 'amiga'], commitSha: null, author: 'ada', notes: 'First.',
  },
  recentStable: [],
  recentPreviews: [{ tag: 'broken' }],
  pending: {
    baseTag: 'desktop-v0.3.0', headSha: 'abc', totalCommits: 1, suggestedReleaseNotes: '- A',
    changes: [{ number: 12, sha: 'abc', title: 'feat: A', author: null, mergedAt: null, htmlUrl: 'javascript:alert(1)', areas: ['Reader'] }],
  },
  mainCi: { sha: 'abc', status: 'exploded', htmlUrl: 'https://vercel.com/check' },
  activeRuns: [{ id: 7, channel: null, version: null, status: 'running', htmlUrl: null, startedAt: null, jobs: [{ name: 'macOS', platform: 'macos', status: 'success' }] }],
  recentRuns: [],
  lastDispatch: null,
};

test('a developer or beta tester is confirmed only by a yes about the same account', async () => {
  const yes = worker(200, { authorized: true, canPublishReleases: true, uid: 'dev', email: 'dev@example.com' });
  assert.deepEqual(await verifyDeveloper('dev', undefined, yes.operations), { uid: 'dev', email: 'dev@example.com', canPublishReleases: true });
  assert.equal(yes.asked[0].url, 'https://worker.test/desktop/developer/status');

  const tester = worker(200, { authorized: true, canPublishReleases: false, uid: 'tester', email: 'tester@example.com' });
  assert.deepEqual(await verifyDeveloper('tester', undefined, tester.operations), { uid: 'tester', email: 'tester@example.com', canPublishReleases: false });

  // Older Workers omitted canPublishReleases and only returned 200 for maintainers.
  const legacy = worker(200, { authorized: true, uid: 'dev', email: 'dev@example.com' });
  assert.deepEqual(await verifyDeveloper('dev', undefined, legacy.operations), { uid: 'dev', email: 'dev@example.com', canPublishReleases: true });

  // Fail closed when canPublishReleases is present but non-boolean.
  for (const flag of ['true', 1, null]) {
    const answer = worker(200, { authorized: true, canPublishReleases: flag, uid: 'dev', email: null });
    assert.deepEqual(await verifyDeveloper('dev', undefined, answer.operations), { uid: 'dev', email: null, canPublishReleases: false });
  }

  for (const body of [{ authorized: true, uid: 'other' }, { authorized: false, uid: 'dev' }, { authorized: 'true', uid: 'dev' }, {}, [], 'ok', '<html>']) {
    await assert.rejects(verifyDeveloper('dev', undefined, worker(200, body).operations), failsWith(502, 'invalid_response'), JSON.stringify(body));
  }
});

test('a refusal keeps the status, the reason and the sentence the Worker gave', async () => {
  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [409, 'release_in_progress'], [503, 'github_not_configured']] as const) {
    await assert.rejects(fetchReleasesOverview(undefined, worker(status, { error: code, message: 'Why.' }).operations), (error: unknown) => {
      assert.ok(failsWith(status, code)(error));
      assert.equal((error as DeveloperReleasesError).detail, 'Why.');
      return true;
    });
  }
  await assert.rejects(fetchReleasesOverview(undefined, worker(502, '<html>Bad gateway</html>').operations), failsWith(502, 'request_failed'));
});

test('no answer is told apart from an ended session, a missing address and a cancelled request', async () => {
  const failing = (error: Error) => ({ apiBase, request: async () => { throw error; } });
  await assert.rejects(verifyDeveloper('dev', undefined, failing(new TypeError('offline'))), failsWith(0, 'unreachable'));
  await assert.rejects(
    verifyDeveloper('dev', undefined, failing(Object.assign(new Error('no session'), { code: 'WORKER_AUTH_REQUIRED' }))),
    failsWith(401, 'signed_out'),
  );
  await assert.rejects(verifyDeveloper('dev', undefined, { ...worker(200, {}).operations, apiBase: '' }), failsWith(503, 'worker_not_configured'));

  const cancelled = new Error('cancelled');
  await assert.rejects(verifyDeveloper('dev', AbortSignal.abort(), failing(cancelled)), error => error === cancelled);
});

test('the overview drops what it cannot show and keeps unknown values unknown', async () => {
  const overview = await fetchReleasesOverview(undefined, worker(200, OVERVIEW).operations);
  assert.deepEqual(overview.latestStable?.platforms, ['macos', 'linux']);
  assert.deepEqual(overview.recentPreviews, []);
  assert.equal(overview.pending.changes[0].htmlUrl, null, 'only an https address becomes a link');
  assert.deepEqual(overview.mainCi, { sha: 'abc', status: 'unknown', htmlUrl: 'https://vercel.com/check' });
  assert.equal(overview.activeRuns[0].channel, null);
});

test('an overview whose changes cannot all be listed is refused, not shortened', async () => {
  const pending = { ...OVERVIEW.pending, changes: [...OVERVIEW.pending.changes, { number: 13, sha: 'def' }] };
  await assert.rejects(fetchReleasesOverview(undefined, worker(200, { ...OVERVIEW, pending }).operations), failsWith(502, 'invalid_response'));
  await assert.rejects(fetchReleasesOverview(undefined, worker(200, { ...OVERVIEW, pending: undefined }).operations), failsWith(502, 'invalid_response'));
});

test('publishing sends the confirmed version and headSha, and needs a receipt', async () => {
  const accepted = worker(202, { ok: true, version: '0.4.0', dispatchedAt: '2026-12-23T10:00:00Z', dispatchedBy: 'dev@example.com' });
  assert.deepEqual(
    await dispatchPublicRelease({ version: '0.4.0', confirmVersion: '0.4.0', releaseNotes: 'New.', headSha: 'abc1234' }, accepted.operations),
    { version: '0.4.0', dispatchedAt: '2026-12-23T10:00:00Z', dispatchedBy: 'dev@example.com' },
  );
  const [{ url, init }] = accepted.asked;
  assert.equal(url, 'https://worker.test/desktop/developer/releases/dispatch');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(String(init.body)), { version: '0.4.0', releaseNotes: 'New.', confirmVersion: '0.4.0', headSha: 'abc1234' });

  await assert.rejects(dispatchPublicRelease({ version: '0.4.0', confirmVersion: '0.4.0', releaseNotes: 'New.' }, worker(202, {}).operations), failsWith(502, 'invalid_response'));
  await assert.rejects(
    dispatchPublicRelease({ version: '0.4.0', confirmVersion: '0.4.0', releaseNotes: 'New.' }, worker(409, { error: 'release_in_progress' }).operations),
    failsWith(409, 'release_in_progress'),
  );
});

test('an updater message counts only with a known channel and status', () => {
  assert.deepEqual(readUpdaterState({ channel: 'preview', currentVersion: '0.4.0', status: 'downloading', progressPercent: 40, error: 3 }), {
    channel: 'preview', currentVersion: '0.4.0', status: 'downloading', progressPercent: 40,
    availableVersion: undefined, releaseDate: undefined, releaseNotes: undefined, error: undefined,
  });
  for (const value of [null, 'idle', { channel: 'preview', status: 'exploded' }, { status: 'idle' }]) assert.equal(readUpdaterState(value), null);
});
