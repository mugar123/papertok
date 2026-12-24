import type { DesktopOverview } from './desktop-releases.ts';
import type { WorkerEnv } from './env.ts';
import type { TestGlobals } from './test-types.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { fakeIdToken } from '../src/test-support/firebase-id-token.ts';
import { handleDesktopReleases } from './desktop-releases.ts';

const API = 'https://api.papertok.app';
const TOKEN = 'github-token-fixture';
const RELEASES = '/repos/mugar123/papertok';
const PREVIEWS = '/repos/mugar123/papertok-preview-releases';
const RUNS = `${RELEASES}/actions/workflows/desktop-release.yml/runs`;
const DISPATCH = `${RELEASES}/actions/workflows/desktop-release.yml/dispatches`;
const LOCK = 'desktop:release:lock';
const LAST_DISPATCH = 'desktop:release:last-dispatch';
const HEAD = 'a'.repeat(40);

interface Sent { url: URL; method: string; headers: Headers; body: string; redirect?: string }
type Answer = (sent: Sent) => Response | Promise<Response>;

const globals = globalThis as TestGlobals;
const originalFetch = globalThis.fetch;
const originalCaches = globals.caches;
let account: { localId: string; email?: string } | null;
let github: Map<string, Answer>;
let sent: Sent[];
let cacheReads: string[];

beforeEach(() => {
  account = { localId: 'dev-uid', email: 'dev@example.test' };
  github = new Map();
  sent = [];
  cacheReads = [];
  const cached = new Map<string, Response>();
  const urlOf = (request: RequestInfo | URL) => (request instanceof Request ? request.url : String(request));
  globals.caches = {
    default: {
      match: async request => {
        cacheReads.push(urlOf(request));
        return cached.get(urlOf(request))?.clone();
      },
      put: async (request, response) => { cached.set(urlOf(request), response); },
    },
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      return account ? Response.json({ users: [account] }) : Response.json({ error: { message: 'INVALID_ID_TOKEN' } }, { status: 400 });
    }
    const call: Sent = { url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: String(init?.body ?? ''), redirect: init?.redirect };
    sent.push(call);
    const answer = github.get(`${call.method} ${url.hostname === 'api.github.com' ? url.pathname : url.origin + url.pathname}`);
    return answer ? answer(call) : Response.json({ message: 'Not Found' }, { status: 404 });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalCaches === undefined) delete globals.caches;
  else globals.caches = originalCaches;
});

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const ttls = new Map<string, number | undefined>();
  return {
    values,
    ttls,
    get: async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return value !== null && type === 'json' ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      values.set(key, value);
      ttls.set(key, options?.expirationTtl);
    },
    delete: async (key: string) => { values.delete(key); },
  };
}

function memoryBucket(files: Record<string, string>) {
  return {
    get: async (key: string) => (
      Object.hasOwn(files, key) ? { body: new Response(files[key]).body, size: new TextEncoder().encode(files[key]).byteLength } : null
    ),
    list: async () => ({
      objects: Object.entries(files).map(([key, text]) => ({ key, size: text.length, uploaded: new Date('2026-12-22T09:00:00Z') })),
    }),
  };
}

function env(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    FIREBASE_WEB_API_KEY: 'firebase-test-key',
    DESKTOP_DEVELOPER_UIDS: ' other-uid , dev-uid ',
    GITHUB_DESKTOP_TOKEN: TOKEN,
    NOTIFICATION_STORE: memoryStore(),
    ...overrides,
  };
  return values as WorkerEnv;
}

function call(path: string, workerEnv = env(), { method = 'GET', body, origin = 'tauri://localhost', token = fakeIdToken() }: {
  method?: string; body?: unknown; origin?: string | null; token?: string | null;
} = {}) {
  return handleDesktopReleases(new Request(`${API}${path}`, {
    method,
    headers: { ...(origin ? { origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }), { ALLOWED_ORIGINS: 'tauri://localhost', ...workerEnv });
}

const answers = (value: unknown, init?: ResponseInit): Answer => () => Response.json(value, init);

const release = (tag: string, publishedAt: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: publishedAt,
  html_url: `https://github.com/mugar123/papertok/releases/tag/${tag}`,
  body: `Notes of ${tag}`,
  author: { login: 'mugar123' },
  assets: [],
  ...extra,
});
const asset = (id: number, name: string, createdAt = '2026-12-20T10:00:00Z') => ({
  id, name, size: 1000 + id, created_at: createdAt, browser_download_url: `https://github.com/mugar123/papertok/releases/download/${name}`,
});
const commit = (sha: string, message: string, login: string | null = 'pablo') => ({
  sha,
  html_url: `https://github.com/mugar123/papertok/commit/${sha}`,
  commit: { message, author: { name: 'Pablo', date: '2026-12-21T08:00:00Z' }, committer: { date: '2026-12-21T08:30:00Z' } },
  author: login ? { login } : null,
});
const pull = (number: number, title: string, labels: string[] = [], mergedAt: string | null = '2026-12-21T09:00:00Z') => ({
  number, title, pull_request: { merged_at: mergedAt },
  html_url: `https://github.com/mugar123/papertok/pull/${number}`,
  user: { login: 'nicolas' },
  labels: labels.map(name => ({ name })),
});
const run = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  run_number: id,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  display_title: 'feat(reader): a title (#1)',
  html_url: `https://github.com/mugar123/papertok/actions/runs/${id}`,
  head_sha: String(id).padEnd(40, '0'),
  created_at: '2026-12-22T10:00:00Z',
  run_started_at: '2026-12-22T10:01:00Z',
  actor: { login: 'pablo' },
  ...extra,
});

function githubWithoutReleases() {
  github.set(`GET ${RELEASES}/releases`, answers([]));
  github.set(`GET ${RELEASES}/git/ref/heads/main`, answers({ object: { sha: HEAD } }));
  github.set(`GET ${RELEASES}/commits`, answers([]));
  github.set(`GET ${RELEASES}/issues`, answers([]));
  github.set(`GET ${RELEASES}/commits/${HEAD}/check-runs`, answers({ total_count: 0, check_runs: [] }));
  github.set(`GET ${RELEASES}/commits/${HEAD}/status`, answers({ statuses: [] }));
}

const readOverview = async (workerEnv = env()) => {
  const response = await call('/desktop/developer/overview', workerEnv);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json<DesktopOverview>();
};

// Access

const ROUTES = [
  '/desktop/developer/status',
  '/desktop/developer/overview',
  '/desktop/developer/releases/dispatch',
  '/desktop/preview/manifest/mac',
  '/desktop/preview/download/PaperTok.zip',
  '/desktop/developer/unknown',
];

test('every route refuses a missing or invalid session before it calls GitHub', async () => {
  for (const path of ROUTES) {
    const missing = await call(path, env(), { token: null });
    assert.equal(missing.status, 401, path);
    account = null;
    const invalid = await call(path);
    assert.equal(invalid.status, 401, path);
    assert.deepEqual(await invalid.json(), { error: 'unauthorized', code: 'AUTH_REQUIRED', authorized: false });
    account = { localId: 'dev-uid' };
  }
  assert.deepEqual(sent, []);
});

test('an unset or empty developer list authorizes nobody', async () => {
  for (const list of [undefined, '', ' ', ',', ' , ,']) {
    for (const path of ROUTES) {
      const response = await call(path, env({ DESKTOP_DEVELOPER_UIDS: list }));
      assert.equal(response.status, 403, `${JSON.stringify(list)} ${path}`);
      assert.deepEqual(await response.json(), { error: 'forbidden', authorized: false });
    }
  }
  assert.deepEqual(sent, []);
});

test('an account outside the list is refused, and the answer names nobody in it', async () => {
  for (const uid of ['reader-uid', 'dev', 'dev-uid2', 'DEV-UID', 'other-uid , dev-uid']) {
    account = { localId: uid, email: 'dev@example.test' };
    for (const path of ROUTES) {
      const response = await call(path);
      assert.equal(response.status, 403, `${uid} ${path}`);
      assert.deepEqual(await response.json(), { error: 'forbidden', authorized: false });
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }
  assert.deepEqual(sent, []);
});

test('a listed developer is identified, and the identity never comes from the cache', async () => {
  const response = await call('/desktop/developer/status');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authorized: true, canPublishReleases: true, uid: 'dev-uid', email: 'dev@example.test' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), 'tauri://localhost');
  account = { localId: 'reader-uid' };
  assert.equal((await call('/desktop/developer/status')).status, 403);
  assert.deepEqual(cacheReads, []);
});

test('a listed preview tester can open Preview and download updates, but is refused Releases routes', async () => {
  privateRelease({ 'preview-mac.yml': 'version: 0.1.24-preview.1\n', 'PaperTok.zip': 'zip-bytes' });
  const testerEnv = env({ DESKTOP_PREVIEW_TESTER_UIDS: ' other-tester , tester-uid ' });
  account = { localId: 'tester-uid', email: 'tester@example.test' };

  const status = await call('/desktop/developer/status', testerEnv);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { authorized: true, canPublishReleases: false, uid: 'tester-uid', email: 'tester@example.test' });

  const manifest = await call('/desktop/preview/manifest/mac', testerEnv);
  assert.equal(manifest.status, 200);
  assert.equal(await manifest.text(), 'version: 0.1.24-preview.1\n');

  const download = await call('/desktop/preview/download/PaperTok.zip', testerEnv);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'zip-bytes');

  sent.length = 0;
  for (const [path, method] of [
    ['/desktop/developer/overview', 'GET'],
    ['/desktop/developer/releases/dispatch', 'POST'],
    ['/desktop/developer/releases/dispatch', 'GET'],
    ['/desktop/developer/unknown', 'GET'],
  ] as const) {
    const refused = await call(path, testerEnv, { method, body: method === 'POST' ? { version: '0.4.0', confirmVersion: '0.4.0', releaseNotes: 'x' } : undefined });
    assert.equal(refused.status, 403, `${method} ${path}`);
    assert.deepEqual(await refused.json(), { error: 'forbidden', authorized: false });
  }
  assert.deepEqual(sent, []);

  // A tester still gets Preview access even when DESKTOP_DEVELOPER_UIDS is unset.
  const testerOnlyEnv = env({ DESKTOP_DEVELOPER_UIDS: undefined, DESKTOP_PREVIEW_TESTER_UIDS: 'tester-uid' });
  const testerOnlyStatus = await call('/desktop/developer/status', testerOnlyEnv);
  assert.equal(testerOnlyStatus.status, 200);
  assert.deepEqual(await testerOnlyStatus.json(), { authorized: true, canPublishReleases: false, uid: 'tester-uid', email: 'tester@example.test' });
  assert.equal((await call('/desktop/developer/overview', testerOnlyEnv)).status, 403);

  // Near-miss UIDs and whitespace/comma-only tester lists authorize nobody.
  for (const uid of ['tester', 'TESTER-UID', 'tester-uid2', 'other-tester , tester-uid']) {
    account = { localId: uid, email: 'tester@example.test' };
    assert.equal((await call('/desktop/developer/status', testerEnv)).status, 403, uid);
  }
  account = { localId: 'tester-uid', email: 'tester@example.test' };
  for (const list of [undefined, '', ' ', ',', ' , ,']) {
    assert.equal((await call('/desktop/developer/status', env({ DESKTOP_DEVELOPER_UIDS: undefined, DESKTOP_PREVIEW_TESTER_UIDS: list }))).status, 403, JSON.stringify(list));
  }

  // An account listed in both developer and tester lists keeps release publishing access.
  account = { localId: 'dev-uid', email: 'dev@example.test' };
  const both = await call('/desktop/developer/status', env({ DESKTOP_PREVIEW_TESTER_UIDS: 'dev-uid' }));
  assert.equal(both.status, 200);
  assert.deepEqual(await both.json(), { authorized: true, canPublishReleases: true, uid: 'dev-uid', email: 'dev@example.test' });

  // Removing the tester list revokes access immediately (without reading identity cache).
  account = { localId: 'tester-uid', email: 'tester@example.test' };
  assert.equal((await call('/desktop/developer/status', env({ DESKTOP_PREVIEW_TESTER_UIDS: '' }))).status, 403);
  assert.deepEqual(cacheReads, []);
});

test('an account without an email gets a null one', async () => {
  account = { localId: 'dev-uid' };
  assert.deepEqual(await (await call('/desktop/developer/status')).json(), { authorized: true, canPublishReleases: true, uid: 'dev-uid', email: null });
});

test('an outage of the identity service is not reported as a refusal', async () => {
  globalThis.fetch = async () => new Response(null, { status: 503 });
  assert.equal((await call('/desktop/developer/status')).status, 503);
});

test('another site is refused, and the app without an Origin is not', async () => {
  const other = await call('/desktop/developer/status', env(), { origin: 'https://example.test' });
  assert.equal(other.status, 403);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  assert.equal((await call('/desktop/developer/status', env(), { origin: null })).status, 200);
});

test('a route answers only its own method', async () => {
  const written = await call('/desktop/developer/status', env(), { method: 'POST', body: {} });
  assert.equal(written.status, 405);
  assert.equal(written.headers.get('allow'), 'GET');
  const read = await call('/desktop/developer/releases/dispatch');
  assert.equal(read.status, 405);
  assert.equal(read.headers.get('allow'), 'POST');
});

test('the router sends both prefixes here and answers their preflight', async () => {
  const { handleRequest } = await import('./router.ts');
  for (const path of ['/desktop/developer/status', '/desktop/preview/manifest/mac']) {
    const response = await handleRequest(new Request(`${API}${path}`, { headers: { authorization: `Bearer ${fakeIdToken()}` } }), env({ DESKTOP_DEVELOPER_UIDS: '' }));
    assert.equal(response.status, 403, path);
    assert.deepEqual(await response.json(), { error: 'forbidden', authorized: false });
    const preflight = await handleRequest(
      new Request(`${API}${path}`, { method: 'OPTIONS', headers: { origin: 'tauri://localhost' } }), env({ ALLOWED_ORIGINS: 'tauri://localhost' }),
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'tauri://localhost');
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /authorization/);
  }
});

// Overview

test('without a GitHub token the overview says so', async () => {
  for (const token of [undefined, '', ' ']) {
    const response = await call('/desktop/developer/overview', env({ GITHUB_DESKTOP_TOKEN: token }));
    assert.equal(response.status, 503);
    const body = await response.json<{ error: string; message: string }>();
    assert.equal(body.error, 'github_not_configured');
    assert.match(body.message, /GITHUB_DESKTOP_TOKEN/);
  }
  assert.deepEqual(sent, []);
});

test('the overview gathers releases, Preview builds, pending changes, CI, runs and the last dispatch', async () => {
  githubWithoutReleases();
  github.set(`GET ${RELEASES}/releases`, answers([
    release('macos-updates', '2026-12-22T00:00:00Z'),
    release('desktop-v0.6.0', '2026-12-22T00:00:00Z', { draft: true }),
    release('desktop-v0.5.0', '2026-12-21T00:00:00Z', { prerelease: true }),
    release('desktop-v0.4.0', '2026-12-20T00:00:00Z', {
      assets: [asset(1, 'PaperTok-0.4.0-mac-arm64.dmg'), asset(2, 'PaperTok-0.4.0-mac-arm64.zip'), asset(3, 'PaperTok-0.4.0-win-x64.exe'),
        asset(4, 'PaperTok-0.4.0-win-x64.exe.blockmap'), asset(5, 'latest-mac.yml'), asset(6, 'PaperTok-0.4.0-linux-x86_64.AppImage')],
    }),
    release('v0.3.0', '2026-10-21T00:00:00Z'),
  ]));
  github.set(`GET ${PREVIEWS}/releases/tags/desktop-preview`, answers(release('desktop-preview', '2026-12-01T00:00:00Z', {
    assets: [
      asset(10, 'PaperTok-Preview-0.4.0-preview.20261221.40-mac-arm64.dmg', '2026-12-21T10:00:00Z'),
      asset(11, 'PaperTok-Preview-0.4.0-preview.20261222.41-mac-arm64.zip', '2026-12-22T10:00:00Z'),
      asset(12, 'PaperTok-Preview-0.4.0-preview.20261222.41-win-x64.exe', '2026-12-22T10:05:00Z'),
      asset(13, 'preview-mac.yml', '2026-12-22T10:06:00Z'),
    ],
  })));
  github.set(`GET ${RELEASES}/compare/desktop-v0.4.0...${HEAD}`, answers({
    total_commits: 5,
    commits: [
      commit('c1', 'fix(reader): keep the scroll position (#50)'),
      commit('c2', 'chore: tidy up', null),
      commit('b1', 'fix(reader): keep the scroll position again (#50)'),
      commit('c3', 'Merge pull request #51 from papertok/links\n\nbody'),
      commit('c4', 'fix(search): a pull request GitHub did not list (#52)'),
    ],
  }));
  github.set(`GET ${RELEASES}/issues`, answers([
    pull(50, 'fix(reader): keep the scroll position', ['accessibility']),
    pull(51, 'feat(desktop): open links in the browser'),
    pull(49, 'feat(feed): never merged', [], null),
    pull(48, 'feat(feed): released already'),
  ]));
  github.set(`GET ${RELEASES}/commits/${HEAD}/check-runs`, answers({ total_count: 1, check_runs: [{ status: 'completed', conclusion: 'success' }] }));
  github.set(`GET ${RELEASES}/commits/${HEAD}/status`, answers({ statuses: [{ state: 'success' }] }));
  github.set(`GET ${RUNS}`, answers({ workflow_runs: [
    run(42, { event: 'workflow_dispatch', status: 'in_progress', conclusion: null, display_title: 'Desktop stable 0.5.0' }),
    run(41, { display_title: 'feat(desktop): open links in the browser (#51)' }),
  ] }));
  github.set(`GET ${RELEASES}/actions/runs/42/jobs`, answers({ jobs: [
    { name: 'Prepare', status: 'completed', conclusion: 'success' },
    { name: 'Build macOS', status: 'in_progress', conclusion: null },
    { name: 'Build Windows', status: 'queued', conclusion: null },
    { name: 'Build Linux', status: 'completed', conclusion: 'failure' },
    { name: 'Publish', status: 'completed', conclusion: 'skipped' },
  ] }));
  github.set(`GET ${RELEASES}/actions/runs/41/jobs`, answers({ jobs: [{ name: 'Build macOS', status: 'completed', conclusion: 'cancelled' }] }));
  const lastDispatch = { version: '0.5.0', dispatchedBy: 'dev@example.test', dispatchedAt: '2026-12-22T09:59:00.000Z' };

  const overview = await readOverview(env({ NOTIFICATION_STORE: memoryStore({ [LAST_DISPATCH]: JSON.stringify(lastDispatch) }) }));

  assert.deepEqual(Object.keys(overview), ['latestStable', 'recentStable', 'recentPreviews', 'pending', 'mainCi', 'activeRuns', 'recentRuns', 'lastDispatch']);
  assert.deepEqual(overview.recentStable.map(item => item.tag), ['desktop-v0.4.0', 'v0.3.0']);
  assert.ok(overview.latestStable);
  const { artifacts, ...latest } = overview.latestStable;
  assert.deepEqual(latest, {
    tag: 'desktop-v0.4.0', version: '0.4.0', publishedAt: '2026-12-20T00:00:00Z',
    htmlUrl: 'https://github.com/mugar123/papertok/releases/tag/desktop-v0.4.0',
    platforms: ['macos', 'windows', 'linux'], commitSha: null, author: 'mugar123', notes: 'Notes of desktop-v0.4.0',
  });
  assert.deepEqual(artifacts.map(item => [item.platform, item.name]), [
    ['macos', 'PaperTok-0.4.0-mac-arm64.dmg'], ['macos', 'PaperTok-0.4.0-mac-arm64.zip'],
    ['windows', 'PaperTok-0.4.0-win-x64.exe'], ['linux', 'PaperTok-0.4.0-linux-x86_64.AppImage'],
  ]);

  const [newest, older] = overview.recentPreviews;
  assert.equal(overview.recentPreviews.length, 2);
  assert.deepEqual([newest.version, newest.platforms, newest.publishedAt], ['0.4.0-preview.20261222.41', ['macos', 'windows'], '2026-12-22T10:05:00Z']);
  assert.deepEqual([newest.commitSha, newest.author, newest.notes], [run(41).head_sha, 'pablo', 'feat(desktop): open links in the browser (#51)']);
  assert.deepEqual([older.version, older.commitSha], ['0.4.0-preview.20261221.40', null]);

  assert.equal(overview.pending.baseTag, 'desktop-v0.4.0');
  assert.equal(overview.pending.headSha, HEAD);
  assert.equal(overview.pending.totalCommits, 5);
  assert.deepEqual(overview.pending.changes.map(change => (
    [change.number, change.title, change.author, change.areas]
  )), [
    [52, 'fix(search): a pull request GitHub did not list', 'pablo', ['Search']],
    [51, 'feat(desktop): open links in the browser', 'nicolas', ['Desktop']],
    [50, 'fix(reader): keep the scroll position', 'nicolas', ['Reader', 'UI']],
    [null, 'chore: tidy up', 'Pablo', []],
  ]);
  const listing = sent.find(({ url }) => url.pathname === `${RELEASES}/issues`);
  assert.equal(listing?.url.searchParams.get('since'), '2026-12-20T00:00:00Z');
  assert.equal(overview.pending.suggestedReleaseNotes, [
    '## New', '', '- Open links in the browser (#51)', '',
    '## Fixed', '', '- A pull request GitHub did not list (#52)', '- Keep the scroll position (#50)',
  ].join('\n'));

  assert.deepEqual(overview.mainCi, { sha: HEAD, status: 'passing', htmlUrl: `https://github.com/mugar123/papertok/commit/${HEAD}/checks` });
  assert.deepEqual(overview.activeRuns, [{
    id: 42, channel: 'stable', version: '0.5.0', status: 'running',
    htmlUrl: 'https://github.com/mugar123/papertok/actions/runs/42', startedAt: '2026-12-22T10:01:00Z',
    jobs: [
      { name: 'Prepare', platform: 'other', status: 'success' },
      { name: 'Build macOS', platform: 'macos', status: 'running' },
      { name: 'Build Windows', platform: 'windows', status: 'queued' },
      { name: 'Build Linux', platform: 'linux', status: 'failure' },
      { name: 'Publish', platform: 'other', status: 'skipped' },
    ],
  }]);
  assert.deepEqual(overview.recentRuns.map(item => [item.id, item.channel, item.jobs]), [
    [41, 'preview', [{ name: 'Build macOS', platform: 'macos', status: 'cancelled' }]],
  ]);
  assert.deepEqual(overview.lastDispatch, lastDispatch);
  assert.ok(!JSON.stringify(overview).includes(TOKEN));
  assert.ok(sent.every(({ headers }) => headers.get('authorization') === `Bearer ${TOKEN}`));
});

test('before the first release of any kind the overview lists recent commits and nothing else', async () => {
  githubWithoutReleases();
  github.set(`GET ${RELEASES}/commits`, answers([commit('c2', 'feat: second'), commit('c1', 'feat: first')]));
  const overview = await readOverview();
  assert.equal(overview.latestStable, null);
  assert.deepEqual(overview.recentPreviews, []);
  assert.deepEqual([overview.activeRuns, overview.recentRuns, overview.lastDispatch], [[], [], null]);
  assert.equal(overview.pending.baseTag, null);
  assert.equal(overview.pending.totalCommits, 2);
  assert.deepEqual(overview.pending.changes.map(change => change.title), ['feat: second', 'feat: first']);
  assert.equal(overview.mainCi.status, 'unknown');
});

test('a web release is the base only until a desktop release exists', async () => {
  githubWithoutReleases();
  github.set(`GET ${RELEASES}/compare/v0.10.0...${HEAD}`, answers({ total_commits: 0, commits: [] }));
  github.set(`GET ${RELEASES}/compare/desktop-v0.4.0...${HEAD}`, answers({ total_commits: 0, commits: [] }));
  const web = [release('v0.9.0', '2026-12-02T00:00:00Z'), release('v0.10.0', '2026-12-01T00:00:00Z')];
  github.set(`GET ${RELEASES}/releases`, answers(web));
  assert.equal((await readOverview()).latestStable?.tag, 'v0.10.0');
  github.set(`GET ${RELEASES}/releases`, answers([...web, release('desktop-v0.4.0', '2026-11-01T00:00:00Z')]));
  assert.equal((await readOverview()).latestStable?.tag, 'desktop-v0.4.0');
});

test('a comparison longer than a page is read whole, and once for the same two commits', async () => {
  githubWithoutReleases();
  github.set(`GET ${RELEASES}/releases`, answers([release('v0.3.0', '2026-10-21T00:00:00Z')]));
  const all = Array.from({ length: 230 }, (_, index) => commit(`c${index}`, `feat: change ${index}`));
  github.set(`GET ${RELEASES}/compare/v0.3.0...${HEAD}`, ({ url }) => {
    const page = Number(url.searchParams.get('page'));
    return Response.json({ total_commits: 230, commits: all.slice((page - 1) * 100, page * 100) });
  });
  const { pending } = await readOverview();
  assert.equal(pending.totalCommits, 230);
  assert.deepEqual(pending.changes.map(change => change.sha), all.map(({ sha }) => sha).reverse());
  assert.ok(pending.suggestedReleaseNotes.length <= 16_000);
  const compares = () => sent.filter(({ url }) => url.pathname.includes('/compare/')).length;
  assert.equal(compares(), 3);
  assert.deepEqual((await readOverview()).pending, pending);
  assert.equal(compares(), 3);
});

test('suggested notes stay short enough to be dispatched', async () => {
  githubWithoutReleases();
  github.set(`GET ${RELEASES}/commits`, answers(Array.from({ length: 100 }, (_, index) => commit(`c${index}`, `feat: ${'long '.repeat(60)}${index}`))));
  const { suggestedReleaseNotes } = (await readOverview()).pending;
  assert.ok(suggestedReleaseNotes.length > 15_000 && suggestedReleaseNotes.length <= 16_000);
});

test('CI passes only on complete evidence', async () => {
  const done = (conclusion: string) => ({ status: 'completed', conclusion, html_url: `https://github.com/check/${conclusion}` });
  for (const [expected, checks, statuses] of [
    ['passing', [done('success'), done('skipped')], []],
    ['failing', [done('success'), done('failure'), { status: 'in_progress', conclusion: null }], ['success']],
    ['failing', [done('success')], ['error']],
    ['failing', null, ['failure']],
    ['pending', [done('success'), { status: 'queued', conclusion: null }], ['success']],
    ['pending', [done('success')], ['pending']],
    ['unknown', [done('success'), done('cancelled')], []],
    ['unknown', null, ['success']],
    ['unknown', [done('success')], null],
    ['unknown', [], []],
  ] as const) {
    githubWithoutReleases();
    github.set(`GET ${RELEASES}/commits/${HEAD}/check-runs`, checks ? answers({ total_count: checks.length, check_runs: checks }) : answers({}, { status: 403 }));
    github.set(`GET ${RELEASES}/commits/${HEAD}/status`, statuses ? answers({ statuses: statuses.map(state => ({ state })) }) : answers({}, { status: 403 }));
    assert.equal((await readOverview()).mainCi.status, expected, JSON.stringify([checks, statuses]));
  }
});

test('Preview builds in the bucket are listed from it', async () => {
  githubWithoutReleases();
  const bucket = memoryBucket({ 'PaperTok-Preview-0.4.0-preview.20261222.41-linux-x86_64.AppImage': 'app', 'preview-linux.yml': 'version: 1' });
  const { recentPreviews } = await readOverview(env({ DESKTOP_PREVIEW_BUCKET: bucket }));
  assert.deepEqual(recentPreviews.map(build => [build.version, build.platforms, build.publishedAt]), [
    ['0.4.0-preview.20261222.41', ['linux'], '2026-12-22T09:00:00.000Z'],
  ]);
  assert.ok(sent.every(({ url }) => !url.pathname.startsWith(PREVIEWS)));
});

test('a GitHub failure is an error, not an empty overview', async () => {
  githubWithoutReleases();
  github.set(`GET ${PREVIEWS}/releases/tags/desktop-preview`, answers({}, { status: 500 }));
  const failed = await call('/desktop/developer/overview');
  assert.equal(failed.status, 502);
  assert.equal((await failed.json<{ upstreamStatus: number }>()).upstreamStatus, 500);

  github.set(`GET ${RELEASES}/releases`, answers({}, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '42' } }));
  github.delete(`GET ${PREVIEWS}/releases/tags/desktop-preview`);
  const limited = await call('/desktop/developer/overview');
  assert.equal(limited.status, 503);
  assert.equal(limited.headers.get('retry-after'), '42');

  github.set(`GET ${RELEASES}/releases`, () => { throw new DOMException('timed out', 'TimeoutError'); });
  assert.equal((await call('/desktop/developer/overview')).status, 504);
});

// Dispatch

const ORDER = { version: '0.4.0', confirmVersion: '0.4.0', releaseNotes: '## New\n\n- Notes' };
const dispatch = (body: unknown, workerEnv = env()) => call('/desktop/developer/releases/dispatch', workerEnv, { method: 'POST', body });
const dispatches = () => sent.filter(({ method }) => method === 'POST');

function releasable() {
  github.set(`GET ${RELEASES}/releases`, answers([release('desktop-v0.3.9', '2026-12-01T00:00:00Z')]));
  github.set(`GET ${RUNS}`, answers({ workflow_runs: [] }));
  github.set(`POST ${DISPATCH}`, () => new Response(null, { status: 204 }));
}

test('a dispatch that is not a confirmed version with notes is refused before GitHub is asked', async () => {
  releasable();
  const store = memoryStore();
  for (const body of [
    ...['0.4', 'v0.4.0', '0.4.0-preview.1', '0.4.0 ', '0.04.0', '', 4].map(version => ({ ...ORDER, version, confirmVersion: version })),
    { ...ORDER, confirmVersion: '0.4.1' },
    { ...ORDER, confirmVersion: undefined },
    { ...ORDER, releaseNotes: ' \n' },
    { ...ORDER, releaseNotes: 'x'.repeat(16_001) },
    { ...ORDER, releaseNotes: undefined },
    'not json',
    'null',
    [],
  ]) {
    assert.equal((await dispatch(body, env({ NOTIFICATION_STORE: store }))).status, 400, JSON.stringify(body)?.slice(0, 80));
  }
  assert.equal((await dispatch({ ...ORDER, padding: 'x'.repeat(90_000) })).status, 413);
  assert.deepEqual(sent, []);
  assert.equal(store.values.size, 0);
});

test('a version that is not greater than the latest one is refused and leaves no lock', async () => {
  releasable();
  github.set(`GET ${RELEASES}/releases`, answers([release('desktop-v0.10.0', '2026-12-01T00:00:00Z')]));
  const store = memoryStore();
  for (const version of ['0.10.0', '0.9.9', '0.2.0']) {
    const response = await dispatch({ ...ORDER, version, confirmVersion: version }, env({ NOTIFICATION_STORE: store }));
    assert.equal(response.status, 400, version);
    assert.equal((await response.json<{ error: string }>()).error, 'version_not_newer');
  }
  assert.deepEqual(dispatches(), []);
  assert.equal(store.values.size, 0);
});

test('a held lock or a running public release answers 409', async () => {
  releasable();
  const locked = await dispatch(ORDER, env({ NOTIFICATION_STORE: memoryStore({ [LOCK]: '0.4.0' }) }));
  assert.equal(locked.status, 409);
  for (const title of ['Desktop stable 0.4.0', 'Desktop release']) {
    github.set(`GET ${RUNS}`, answers({ workflow_runs: [run(7, { event: 'workflow_dispatch', status: 'queued', conclusion: null, display_title: title })] }));
    const store = memoryStore();
    const response = await dispatch(ORDER, env({ NOTIFICATION_STORE: store }));
    assert.equal(response.status, 409, title);
    assert.equal((await response.json<{ error: string }>()).error, 'release_in_progress');
    assert.equal(store.values.size, 0);
  }
  assert.deepEqual(dispatches(), []);
});

test('a confirmed version is dispatched once, recorded and locked', async () => {
  releasable();
  github.set(`GET ${RUNS}`, answers({ workflow_runs: [
    run(8, { event: 'workflow_dispatch', status: 'in_progress', conclusion: null, display_title: 'Desktop preview' }),
    run(7, { event: 'workflow_dispatch', display_title: 'Desktop stable 0.3.9' }),
  ] }));
  const store = memoryStore();
  const workerEnv = env({ NOTIFICATION_STORE: store });
  const response = await dispatch(ORDER, workerEnv);
  assert.equal(response.status, 202);
  const { dispatchedAt, ...answer } = await response.json<{ dispatchedAt: string }>();
  assert.deepEqual(answer, { ok: true, version: '0.4.0', dispatchedBy: 'dev@example.test' });
  assert.ok(Math.abs(Date.parse(dispatchedAt) - Date.now()) < 60_000);

  const [order] = dispatches();
  assert.equal(order.url.pathname, DISPATCH);
  assert.equal(order.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(order.body), { ref: 'main', inputs: { channel: 'stable', version: '0.4.0', release_notes: ORDER.releaseNotes } });
  assert.deepEqual(JSON.parse(store.values.get(LAST_DISPATCH) ?? ''), { version: '0.4.0', dispatchedBy: 'dev@example.test', dispatchedAt });
  assert.equal(store.ttls.get(LOCK), 120);

  assert.equal((await dispatch({ ...ORDER, version: '0.4.1', confirmVersion: '0.4.1' }, workerEnv)).status, 409);
  assert.equal(dispatches().length, 1);
});

test('the record names the account when it has no email', async () => {
  releasable();
  account = { localId: 'dev-uid' };
  assert.equal((await (await dispatch(ORDER)).json<{ dispatchedBy: string }>()).dispatchedBy, 'dev-uid');
});

test('a dispatch GitHub refuses frees the lock, and one it did not confirm keeps it', async () => {
  releasable();
  for (const [answer, error, held] of [
    [answers({}, { status: 422 }), 'github_unavailable', false],
    [answers({}, { status: 502 }), 'dispatch_unconfirmed', true],
    [() => { throw new DOMException('timed out', 'TimeoutError'); }, 'dispatch_unconfirmed', true],
  ] as [Answer, string, boolean][]) {
    github.set(`POST ${DISPATCH}`, answer);
    const store = memoryStore();
    const response = await dispatch(ORDER, env({ NOTIFICATION_STORE: store }));
    assert.equal(response.status, 502);
    assert.equal((await response.json<{ error: string }>()).error, error);
    assert.equal(store.values.has(LOCK), held);
    assert.equal(store.values.has(LAST_DISPATCH), false);
  }
});

test('nothing is dispatched without a token or a store for the lock', async () => {
  releasable();
  assert.equal((await dispatch(ORDER, env({ GITHUB_DESKTOP_TOKEN: undefined }))).status, 503);
  assert.equal((await dispatch(ORDER, env({ NOTIFICATION_STORE: undefined }))).status, 503);
  assert.deepEqual(sent, []);
});

// Preview files

const STORAGE = 'https://release-assets.githubusercontent.com/file';

function privateRelease(files: Record<string, string>) {
  const names = Object.keys(files);
  github.set(`GET ${PREVIEWS}/releases/tags/desktop-preview`, answers(release('desktop-preview', '2026-12-01T00:00:00Z', {
    assets: names.map((name, index) => asset(index + 1, name)),
  })));
  names.forEach((name, index) => {
    github.set(`GET ${PREVIEWS}/releases/assets/${index + 1}`, () => new Response(null, { status: 302, headers: { location: `${STORAGE}/${name}?sig=signed-secret` } }));
    github.set(`GET ${STORAGE}/${name}`, () => new Response(files[name], { headers: { 'content-length': String(new TextEncoder().encode(files[name]).byteLength) } }));
  });
}

function assertNothingLeaks(response: Response) {
  const headers = JSON.stringify([...response.headers]);
  for (const secret of [TOKEN, 'signed-secret', 'githubusercontent']) assert.ok(!headers.includes(secret), secret);
}

test('each platform gets its manifest from the private release, byte for byte', async () => {
  privateRelease({ 'preview-mac.yml': 'version: é\r\n', 'preview-mac.yml.sig': 'c2ln\n', 'preview-win.yml': 'win', 'preview.yml': 'old win', 'preview-linux.yml': 'linux' });
  for (const [platform, text] of [['mac', 'version: é\r\n'], ['mac-sig', 'c2ln\n'], ['win', 'win'], ['linux', 'linux']]) {
    const response = await call(`/desktop/preview/manifest/${platform}`);
    assert.equal(response.status, 200, platform);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assertNothingLeaks(response);
    assert.equal(await response.text(), text);
  }
  const [, toGitHub, toStorage] = sent;
  assert.equal(toGitHub.headers.get('accept'), 'application/octet-stream');
  assert.equal(toGitHub.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(toGitHub.redirect, 'manual');
  assert.equal(toStorage.headers.get('authorization'), null);
});

test('Windows falls back to the manifest name electron-builder writes', async () => {
  privateRelease({ 'preview.yml': 'version: 2' });
  assert.equal(await (await call('/desktop/preview/manifest/win')).text(), 'version: 2');
});

test('an unknown platform is refused and a manifest that is not there is a 404', async () => {
  for (const platform of ['windows', 'constructor', '..%2Fmac', 'mac/extra']) {
    assert.equal((await call(`/desktop/preview/manifest/${platform}`)).status, 400, platform);
  }
  assert.deepEqual(sent, []);
  assert.equal((await call('/desktop/preview/manifest/mac')).status, 404);
  privateRelease({ 'preview-mac.yml': 'version: 1' });
  assert.equal((await call('/desktop/preview/manifest/mac-sig')).status, 404);
});

test('a download name that could leave the release is refused', async () => {
  privateRelease({ 'a.zip': 'zip' });
  sent = [];
  for (const name of ['..%2Fsecret', '%2e%2e%2fsecret', 'a%2Fb.zip', 'a/b.zip', 'a..zip', 'a.zip%00', 'a b.zip', 'a%5Cb.zip', 'ñ.zip', 'a.zip/']) {
    const response = await call(`/desktop/preview/download/${name}`);
    assert.equal(response.status, 400, name);
    assert.equal((await response.json<{ error: string }>()).error, 'invalid_asset');
  }
  assert.deepEqual(sent, []);
});

test('a build is streamed from the private release without its token or signed address', async () => {
  const name = 'PaperTok-Preview-0.4.0-preview.20261222.41-mac-arm64.zip';
  privateRelease({ [name]: 'the build' });
  const response = await call(`/desktop/preview/download/${name}`, env(), { origin: null });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), '9');
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('content-disposition'), `attachment; filename="${name}"`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assertNothingLeaks(response);
  assert.equal(await response.text(), 'the build');
  assert.equal(sent.at(-1)?.headers.get('authorization'), null);
  assert.equal((await call('/desktop/preview/download/other.zip')).status, 404);
});

test('an asset redirect to any other host is not followed', async () => {
  for (const location of ['https://example.test/a.zip', 'http://release-assets.githubusercontent.com/a.zip', 'https://githubusercontent.com.example.test/a.zip', '/relative', '']) {
    privateRelease({ 'a.zip': 'zip' });
    github.set(`GET ${PREVIEWS}/releases/assets/1`, () => new Response(null, { status: 302, headers: { location } }));
    sent = [];
    assert.equal((await call('/desktop/preview/download/a.zip')).status, 502, location);
    assert.equal(sent.length, 2, location);
  }
});

test('files in the bucket are served from it, and the rest from GitHub', async () => {
  const bucket = memoryBucket({ 'preview-mac.yml': 'from the bucket', 'a.zip': 'zip' });
  const workerEnv = env({ DESKTOP_PREVIEW_BUCKET: bucket });
  assert.equal(await (await call('/desktop/preview/manifest/mac', workerEnv)).text(), 'from the bucket');
  const download = await call('/desktop/preview/download/a.zip', workerEnv);
  assert.equal(download.headers.get('content-length'), '3');
  assert.equal(await download.text(), 'zip');
  assert.deepEqual(sent, []);
  privateRelease({ 'preview-linux.yml': 'from GitHub' });
  assert.equal(await (await call('/desktop/preview/manifest/linux', workerEnv)).text(), 'from GitHub');
  assert.equal((await call('/desktop/preview/manifest/linux', env({ DESKTOP_PREVIEW_BUCKET: bucket, GITHUB_DESKTOP_TOKEN: undefined }))).status, 404);
  account = { localId: 'reader-uid' };
  assert.equal((await call('/desktop/preview/download/a.zip', workerEnv)).status, 403);
});

test('without a token or a bucket the Preview files are unavailable, not missing', async () => {
  const response = await call('/desktop/preview/manifest/mac', env({ GITHUB_DESKTOP_TOKEN: undefined }));
  assert.equal(response.status, 503);
  assert.equal((await response.json<{ error: string }>()).error, 'github_not_configured');
});
