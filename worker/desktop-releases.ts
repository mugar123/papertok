import type { WorkerEnv } from './env.ts';
import type { VerifiedIdentity } from './firebase-auth.ts';

import { readBoundedBytes, readBoundedJson } from './bounded-body.ts';
import { captureWorkerException } from './error-tracking.ts';
import { verifyFirebaseIdentity, WorkerAuthError } from './firebase-auth.ts';
import { allowedOrigins, corsHeaders, json, RESPONSE_SECURITY_HEADERS } from './http.ts';

/**
 * The private side of the desktop app: who may use PaperTok Preview, its builds
 * and update manifests, and the releases dashboard inside it.
 *
 * Every non-stable route verifies the Firebase session without the identity
 * cache. `DESKTOP_DEVELOPER_UIDS` authorizes both Preview access and the
 * Releases dashboard/dispatch endpoints; `DESKTOP_PREVIEW_TESTER_UIDS`
 * authorizes Preview access and private updates only. Empty lists authorize
 * nobody. GitHub is only ever called from here: `GITHUB_DESKTOP_TOKEN` never
 * reaches a client, nor do the signed addresses GitHub answers with.
 */
export const isDesktopReleasesPath = (pathname: string) => (
  pathname.startsWith('/desktop/developer/')
  || pathname.startsWith('/desktop/preview/')
  || pathname.startsWith('/desktop/stable/')
);

const GITHUB_API = 'https://api.github.com';
const DEFAULT_RELEASE_REPO = 'mugar123/papertok';
const DEFAULT_PREVIEW_REPO = 'mugar123/papertok-preview-releases';
const RELEASE_WORKFLOW = 'desktop-release.yml';
const PREVIEW_TAG = 'desktop-preview';
const RELEASE_BRANCH = 'main';

const GITHUB_TIMEOUT_MS = 10_000;
// All the calls of one request together. The dashboard gives up at 30 seconds.
const GITHUB_TOTAL_TIMEOUT_MS = 25_000;
// A build is over 100 MB, so its deadline covers a slow connection; the shorter
// one above still bounds the wait for the first byte.
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_DISPATCH_BYTES = 80 * 1024;
const MAX_RELEASE_NOTES = 16_000;

const PAGE_SIZE = 100;
// 1,000 commits and as many pull requests between two public releases.
const MAX_PAGES = 10;
const MAX_LISTED_RELEASES = 10;
const MAX_LISTED_RUNS = 5;
// The pending list between two commits never changes, only its labels do. The
// dashboard asks every 15 seconds during a build, and without this each request
// would repeat the largest part of the GitHub calls.
const PENDING_CACHE_SECONDS = 300;

const LOCK_KEY = 'desktop:release:lock';
const LAST_DISPATCH_KEY = 'desktop:release:last-dispatch';
const LOCK_TTL_SECONDS = 120;

// Without leading zeros, which the workflow refuses too.
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_TAG = /^(desktop-)?v(\d+\.\d+\.\d+)$/;
const PREVIEW_VERSION = /\d+\.\d+\.\d+-preview\.\d+\.(\d+)/;
const ASSET_NAME = /^[A-Za-z0-9._-]+$/;

const MANIFESTS: Record<string, { files: string[]; type: string }> = {
  mac: { files: ['preview-mac.yml'], type: 'text/yaml; charset=utf-8' },
  'mac-sig': { files: ['preview-mac.yml.sig'], type: 'text/plain; charset=utf-8' },
  win: { files: ['preview-win.yml', 'preview.yml'], type: 'text/yaml; charset=utf-8' },
  linux: { files: ['preview-linux.yml'], type: 'text/yaml; charset=utf-8' },
};

const STABLE_MANIFESTS: Record<string, { files: string[]; type: string }> = {
  mac: { files: ['latest-mac.yml'], type: 'text/yaml; charset=utf-8' },
  'mac-sig': { files: ['latest-mac.yml.sig'], type: 'text/plain; charset=utf-8' },
  win: { files: ['latest.yml'], type: 'text/yaml; charset=utf-8' },
  linux: { files: ['latest-linux.yml'], type: 'text/yaml; charset=utf-8' },
  'linux-arm64': { files: ['latest-linux-arm64.yml'], type: 'text/yaml; charset=utf-8' },
};
const HEAD_SHA = /^[0-9a-f]{7,40}$/i;

type Platform = 'macos' | 'windows' | 'linux';
type JobStatus = 'queued' | 'running' | 'success' | 'failure' | 'cancelled' | 'skipped';

interface DesktopArtifact {
  platform: Platform;
  name: string;
  sizeBytes: number;
  /** The public download. Null for a Preview build, which only this Worker serves. */
  url: string | null;
}

// The JSON the dashboard reads (src/services/developer-releases-service.ts).
interface DesktopRelease {
  tag: string;
  version: string;
  publishedAt: string | null;
  htmlUrl: string | null;
  platforms: Platform[];
  artifacts: DesktopArtifact[];
  commitSha: string | null;
  author: string | null;
  notes: string;
}

interface DesktopPendingChange {
  number: number | null;
  sha: string | null;
  title: string;
  author: string | null;
  mergedAt: string | null;
  htmlUrl: string | null;
  areas: string[];
}

interface PendingRelease {
  baseTag: string | null;
  headSha: string;
  totalCommits: number;
  changes: DesktopPendingChange[];
  suggestedReleaseNotes: string;
}

interface DesktopRun {
  id: number;
  channel: 'stable' | 'preview' | null;
  version: string | null;
  status: JobStatus;
  htmlUrl: string | null;
  startedAt: string | null;
  jobs: { name: string; platform: Platform | 'other'; status: JobStatus }[];
}

interface DispatchRecord {
  version: string;
  dispatchedBy: string;
  dispatchedAt: string;
}

// The fields read from GitHub's REST answers.
interface GitHubAsset { id: number; name: string; size: number; browser_download_url?: string; created_at?: string }
interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  body?: string | null;
  author?: { login?: string } | null;
  assets?: GitHubAsset[];
}
interface GitHubCommit {
  sha: string;
  html_url: string;
  commit: { message: string; author?: { name?: string; date?: string } | null; committer?: { date?: string } | null };
  author?: { login?: string } | null;
}
interface GitHubIssue {
  number: number;
  title: string;
  html_url: string;
  pull_request?: { merged_at?: string | null };
  user?: { login?: string } | null;
  labels?: { name?: string }[];
}
interface GitHubRun {
  id: number;
  run_number: number;
  event: string;
  status: string;
  conclusion: string | null;
  display_title?: string;
  html_url: string;
  head_sha: string;
  created_at: string;
  run_started_at?: string | null;
  actor?: { login?: string } | null;
}
interface GitHubJob { name: string; status: string; conclusion: string | null }
interface GitHubCheck { status: string; conclusion: string | null; html_url?: string | null }
interface GitHubStatus { state: string; target_url?: string | null }

class DesktopReleaseError extends Error {
  declare code: string;
  declare status: number;
  declare details: Record<string, unknown>;
  declare headers: Record<string, string>;

  constructor(code: string, status: number, message: string, details: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'DesktopReleaseError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.headers = headers;
  }
}

class GitHubError extends Error {
  declare status: number;
  declare retryAfter: string | null;

  constructor(status: number, retryAfter: string | null) {
    super(`GitHub answered ${status}`);
    this.name = 'GitHubError';
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// GitHub

interface GitHubAccess { token: string; releases: string; previews: string; deadline: AbortSignal }

function githubAccess(env: WorkerEnv): GitHubAccess {
  const token = env.GITHUB_DESKTOP_TOKEN?.trim();
  const releases = env.GITHUB_DESKTOP_REPO?.trim() || DEFAULT_RELEASE_REPO;
  const previews = env.GITHUB_PREVIEW_REPO?.trim() || DEFAULT_PREVIEW_REPO;
  const repository = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
  if (!token) {
    throw new DesktopReleaseError('github_not_configured', 503, 'The GITHUB_DESKTOP_TOKEN secret is not set on the Worker.');
  }
  if (!repository.test(releases) || !repository.test(previews)) {
    throw new DesktopReleaseError('github_not_configured', 503, 'GITHUB_DESKTOP_REPO and GITHUB_PREVIEW_REPO must be written as owner/name.');
  }
  return { token, releases, previews, deadline: AbortSignal.timeout(GITHUB_TOTAL_TIMEOUT_MS) };
}

const githubHeaders = (token: string, accept = 'application/vnd.github+json') => ({
  accept,
  authorization: `Bearer ${token}`,
  'user-agent': 'PaperTok-Worker',
  'x-github-api-version': '2022-11-28',
});

function refusedByGitHub(response: Response) {
  const retryAfter = response.headers.get('retry-after');
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  const limited = response.status === 429 || (response.status === 403 && (exhausted || retryAfter !== null));
  if (!limited) return new GitHubError(response.status, null);
  const seconds = retryAfter ?? (reset ? String(Math.max(1, Math.ceil(reset - Date.now() / 1000))) : '60');
  return new GitHubError(429, seconds);
}

async function github<T>(access: GitHubAccess, path: string): Promise<T> {
  const response = await fetch(`${GITHUB_API}${path}`, {
    headers: githubHeaders(access.token),
    signal: AbortSignal.any([access.deadline, AbortSignal.timeout(GITHUB_TIMEOUT_MS)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw refusedByGitHub(response);
  }
  return response.json<T>();
}

// Null when GitHub answers one of `absent`, a status that means the thing asked
// for is not there; any other failure still throws.
async function githubOrNull<T>(access: GitHubAccess, path: string, absent = [404]): Promise<T | null> {
  try {
    return await github<T>(access, path);
  } catch (error) {
    if (error instanceof GitHubError && absent.includes(error.status)) return null;
    throw error;
  }
}

// Releases

function compareVersions(left: string, right: string) {
  const [a, b] = [left, right].map(version => version.split('.').map(BigInt));
  const index = a.findIndex((part, position) => part !== b[position]);
  if (index === -1) return 0;
  return a[index] > b[index] ? 1 : -1;
}

function installerPlatform(name: string): Platform | null {
  if (/\.(dmg|zip)$/i.test(name)) return 'macos';
  if (/\.exe$/i.test(name)) return 'windows';
  if (/\.AppImage$/i.test(name)) return 'linux';
  return null;
}

function installers(assets: Pick<GitHubAsset, 'name' | 'size' | 'browser_download_url'>[], isPublic: boolean) {
  const artifacts = assets.flatMap((asset): DesktopArtifact[] => {
    const platform = installerPlatform(asset.name);
    return platform ? [{ platform, name: asset.name, sizeBytes: asset.size, url: isPublic ? asset.browser_download_url ?? null : null }] : [];
  });
  const platforms = (['macos', 'windows', 'linux'] as const).filter(platform => artifacts.some(artifact => artifact.platform === platform));
  return { platforms, artifacts };
}

// GitHub writes every date in the same UTC form, so they sort as text.
const newestFirst = (left: { publishedAt: string | null }, right: { publishedAt: string | null }) => (
  (right.publishedAt ?? '').localeCompare(left.publishedAt ?? '')
);

async function stableReleases(access: GitHubAccess) {
  const releases = await github<GitHubRelease[]>(access, `/repos/${access.releases}/releases?per_page=${PAGE_SIZE}`);
  const stable = releases.flatMap((release): DesktopRelease[] => {
    const version = STABLE_TAG.exec(release.tag_name)?.[2];
    if (!version || release.draft || release.prerelease) return [];
    return [{
      tag: release.tag_name,
      version,
      publishedAt: release.published_at,
      htmlUrl: release.html_url,
      ...installers(release.assets ?? [], true),
      commitSha: null,
      author: release.author?.login ?? null,
      notes: release.body ?? '',
    }];
  }).sort(newestFirst);
  // `vX.Y.Z` names the web app's releases. They stand in for a desktop release
  // only until the first `desktop-vX.Y.Z` exists: comparing with a later web
  // release would hide changes no desktop user has received.
  const desktop = stable.filter(release => release.tag.startsWith('desktop-'));
  const latest = (desktop.length ? desktop : stable)
    .reduce<DesktopRelease | null>((best, release) => (best && compareVersions(best.version, release.version) >= 0 ? best : release), null);
  return { latest, recent: stable.slice(0, MAX_LISTED_RELEASES) };
}

interface PreviewFile { name: string; size: number; createdAt: string | null }

// Every Preview build is uploaded to one rolling release, so its versions are
// read from the file names. The last number of a version is the number of the
// workflow run that built it, which names its commit.
function previewBuilds(files: PreviewFile[], runs: GitHubRun[], releaseUrl: string | null) {
  const builds = new Map<string, PreviewFile[]>();
  for (const file of files) {
    const version = PREVIEW_VERSION.exec(file.name)?.[0];
    if (version) builds.set(version, [...builds.get(version) ?? [], file]);
  }
  return [...builds].map(([version, built]): DesktopRelease => {
    const run = runs.find(candidate => candidate.run_number === Number(PREVIEW_VERSION.exec(version)?.[1]));
    return {
      tag: PREVIEW_TAG,
      version,
      publishedAt: built.map(file => file.createdAt).filter(date => date !== null).sort().at(-1) ?? null,
      htmlUrl: run?.html_url ?? releaseUrl,
      ...installers(built, false),
      commitSha: run?.head_sha ?? null,
      author: run?.actor?.login ?? null,
      notes: run?.event === 'push' ? run.display_title ?? '' : '',
    };
  }).filter(build => build.platforms.length > 0).sort(newestFirst).slice(0, MAX_LISTED_RELEASES);
}

const previewRelease = (access: GitHubAccess) => (
  githubOrNull<GitHubRelease>(access, `/repos/${access.previews}/releases/tags/${PREVIEW_TAG}`)
);

async function previewFiles(env: WorkerEnv, access: GitHubAccess) {
  if (env.DESKTOP_PREVIEW_BUCKET) {
    const { objects } = await env.DESKTOP_PREVIEW_BUCKET.list();
    if (objects.length) {
      return { url: null, files: objects.map(object => ({ name: object.key, size: object.size, createdAt: object.uploaded.toISOString() })) };
    }
  }
  const release = await previewRelease(access);
  return {
    url: release?.html_url ?? null,
    files: (release?.assets ?? []).map(asset => ({ name: asset.name, size: asset.size, createdAt: asset.created_at ?? null })),
  };
}

// Pending changes

const AREAS: [string, RegExp][] = [
  ['Desktop', /\b(desktop|electron|mac|macos|windows|linux|tauri|updater|installer)\b/i],
  ['Reader', /\b(reader|rewrites?|pdf|annotat\w+|highlights?|read[- ]aloud|my version)\b/i],
  ['Editor', /\b(editor|latex|overleaf)\b/i],
  ['Feed', /\b(feeds?|for you|following|paper cards?)\b/i],
  ['Worker', /\b(worker|api|cron|d1|harvest)\b/i],
  ['Search', /\b(search|explorer)\b/i],
  ['UI', /\b(ui|design|accessibility|a11y|animations?|theme|layout|settings|onboarding)\b/i],
];

function areasOf(title: string, labels: string[] = []) {
  const text = [title, ...labels].join('\n');
  return AREAS.filter(([, pattern]) => pattern.test(text)).map(([area]) => area);
}

const CONVENTIONAL = /^(\w+)(?:\([^)]*\))?!?:\s*(.+)$/;
const INTERNAL_KINDS = new Set(['build', 'chore', 'ci', 'docs', 'refactor', 'style', 'test']);

// A draft for the developer to edit: what a reader could notice, grouped by
// kind and short enough for the dispatch below to accept.
function suggestReleaseNotes(changes: DesktopPendingChange[]) {
  const sections = new Map<string, string[]>([['New', []], ['Improved', []], ['Fixed', []]]);
  for (const { title, number } of changes) {
    const [, kind = '', summary = title] = CONVENTIONAL.exec(title) ?? [];
    if (INTERNAL_KINDS.has(kind.toLowerCase())) continue;
    const section = kind === 'feat' ? 'New' : kind === 'fix' ? 'Fixed' : 'Improved';
    sections.get(section)?.push(`- ${summary.charAt(0).toUpperCase()}${summary.slice(1)}${number ? ` (#${number})` : ''}`);
  }
  let notes = '';
  for (const [heading, lines] of sections) {
    for (const [index, line] of lines.entries()) {
      const addition = index ? `\n${line}` : `${notes ? '\n\n' : ''}## ${heading}\n\n${line}`;
      if (notes.length + addition.length > MAX_RELEASE_NOTES) return notes;
      notes += addition;
    }
  }
  return notes;
}

const pageNumbers = (first: number, last: number) => Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index);

// The commits after the tag, oldest first, and GitHub's own count of them. Past
// the page limit the first page and the newest ones are kept.
async function commitsSince(access: GitHubAccess, baseTag: string, headSha: string) {
  const page = (number: number) => github<{ total_commits: number; commits: GitHubCommit[] }>(
    access, `/repos/${access.releases}/compare/${encodeURIComponent(baseTag)}...${headSha}?per_page=${PAGE_SIZE}&page=${number}`,
  );
  const first = await page(1);
  const lastPage = Math.ceil(first.total_commits / PAGE_SIZE);
  const rest = await Promise.all(pageNumbers(Math.max(2, lastPage - MAX_PAGES + 2), lastPage).map(page));
  return { total: first.total_commits, commits: [first, ...rest].flatMap(({ commits }) => commits) };
}

// Read as issues, which every pull request also is: GitHub's list of pull
// requests is twice the size, cannot start at a date, and took 8 seconds for
// the five pages the first desktop release needs (December 2026).
async function mergedPulls(access: GitHubAccess, commitCount: number, since: string | null) {
  // One page more than the commits fill, for the issues and the pull requests closed unmerged.
  const pages = commitCount ? Math.min(MAX_PAGES, Math.ceil(commitCount / PAGE_SIZE) + 1) : 0;
  const start = since ? `&since=${encodeURIComponent(since)}` : '';
  const issues = await Promise.all(pageNumbers(1, pages).map(page => github<GitHubIssue[]>(
    access, `/repos/${access.releases}/issues?state=closed&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}${start}`,
  )));
  return new Map(issues.flat().filter(issue => issue.pull_request?.merged_at).map(issue => [issue.number, issue]));
}

// The pull request a commit on main came from: GitHub writes its number in the
// subject of a squash (`title (#12)`) and of a merge commit.
function pullOf(subject: string) {
  const squashed = /^(.*?)\s*\(#(\d+)\)$/.exec(subject);
  const number = squashed?.[2] ?? /^Merge pull request #(\d+) /.exec(subject)?.[1];
  return { title: squashed?.[1] ?? subject, number: number ? Number(number) : null };
}

async function readPending(access: GitHubAccess, base: DesktopRelease | null, headSha: string): Promise<PendingRelease> {
  const { total, commits } = base
    ? await commitsSince(access, base.tag, headSha)
    : await github<GitHubCommit[]>(access, `/repos/${access.releases}/commits?sha=${headSha}&per_page=${PAGE_SIZE}`)
      .then(recent => ({ total: recent.length, commits: recent.reverse() }));
  const pulls = await mergedPulls(access, commits.length, base?.publishedAt ?? null);

  // The commits decide what ships; a pull request only describes its commit. A
  // date filter on pull requests would miss one merged while a release built.
  const listed = new Set<number>();
  const changes: DesktopPendingChange[] = [];
  for (const commit of commits.toReversed()) {
    const { number, title: subject } = pullOf(commit.commit.message.split('\n', 1)[0]);
    if (number !== null) {
      if (listed.has(number)) continue;
      listed.add(number);
    }
    const pull = number === null ? undefined : pulls.get(number);
    const title = pull?.title ?? subject;
    changes.push({
      number,
      sha: commit.sha,
      title,
      author: pull?.user?.login ?? commit.author?.login ?? commit.commit.author?.name ?? null,
      mergedAt: pull?.pull_request?.merged_at ?? commit.commit.committer?.date ?? commit.commit.author?.date ?? null,
      htmlUrl: pull?.html_url ?? commit.html_url,
      areas: areasOf(title, pull?.labels?.flatMap(label => label.name ?? [])),
    });
  }
  return { baseTag: base?.tag ?? null, headSha, totalCommits: total, changes, suggestedReleaseNotes: suggestReleaseNotes(changes) };
}

// Read only after the developer check. The key names two commits, not a person.
async function pendingRelease(access: GitHubAccess, base: DesktopRelease | null, headSha: string) {
  const key = new Request(`https://papertok.internal/desktop-pending/v1/${access.releases}/${encodeURIComponent(base?.tag ?? '')}/${headSha}`);
  const cached = await caches.default.match(key);
  if (cached) return cached.json<PendingRelease>();
  const pending = await readPending(access, base, headSha);
  await caches.default.put(key, json(pending, 200, { 'cache-control': `public, max-age=${PENDING_CACHE_SECONDS}` }));
  return pending;
}

// CI and workflow runs

const FAILED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'error']);
const PASSED = new Set(['success', 'neutral', 'skipped']);

async function mainCi(access: GitHubAccess, sha: string) {
  // A token without the Checks or Commit statuses permission gets 403 or 404.
  // Half of the evidence can still show a failure, but never that all passed.
  const [checks, combined] = await Promise.all([
    githubOrNull<{ total_count: number; check_runs: GitHubCheck[] }>(access, `/repos/${access.releases}/commits/${sha}/check-runs?per_page=${PAGE_SIZE}`, [403, 404]),
    githubOrNull<{ statuses: GitHubStatus[] }>(access, `/repos/${access.releases}/commits/${sha}/status?per_page=${PAGE_SIZE}`, [403, 404]),
  ]);
  const results = [
    ...(checks?.check_runs ?? []).map(check => ({ result: check.status === 'completed' ? check.conclusion ?? '' : 'pending', url: check.html_url })),
    ...(combined?.statuses ?? []).map(status => ({ result: status.state, url: status.target_url })),
  ];
  const failed = results.find(({ result }) => FAILED.has(result));
  const complete = checks !== null && combined !== null && checks.total_count <= checks.check_runs.length;
  const status = failed ? 'failing'
    : results.some(({ result }) => result === 'pending') ? 'pending'
      : complete && results.length > 0 && results.every(({ result }) => PASSED.has(result)) ? 'passing' : 'unknown';
  return { sha, status, htmlUrl: failed?.url ?? `https://github.com/${access.releases}/commit/${sha}/checks` };
}

function jobStatus({ status, conclusion }: { status: string; conclusion: string | null }): JobStatus {
  if (status === 'in_progress') return 'running';
  if (status !== 'completed') return 'queued';
  if (conclusion === 'success' || conclusion === 'neutral') return 'success';
  return conclusion === 'cancelled' || conclusion === 'skipped' ? conclusion : 'failure';
}

// "darwin" contains "win", so macOS is matched first.
function jobPlatform(name: string) {
  if (/mac|darwin/i.test(name)) return 'macos';
  if (/windows|\bwin/i.test(name)) return 'windows';
  return /linux|ubuntu/i.test(name) ? 'linux' : 'other';
}

// GitHub does not report a run's inputs. A push only ever builds Preview; a
// dispatched run is known by its title, when the workflow's `run-name` says it.
function runChannel(run: GitHubRun): DesktopRun['channel'] {
  if (run.event === 'push') return 'preview';
  const named = /\b(stable|preview)\b/i.exec(run.display_title ?? '')?.[1].toLowerCase();
  return named === 'stable' || named === 'preview' ? named : null;
}

const workflowRuns = async (access: GitHubAccess, query = '') => (
  await githubOrNull<{ workflow_runs: GitHubRun[] }>(access, `/repos/${access.releases}/actions/workflows/${RELEASE_WORKFLOW}/runs?per_page=30${query}`)
)?.workflow_runs ?? [];

async function describeRun(access: GitHubAccess, run: GitHubRun): Promise<DesktopRun> {
  const { jobs } = await github<{ jobs: GitHubJob[] }>(access, `/repos/${access.releases}/actions/runs/${run.id}/jobs?per_page=${PAGE_SIZE}`);
  return {
    id: run.id,
    channel: runChannel(run),
    version: run.event === 'push' ? null : /\d+\.\d+\.\d+(?:-preview\.\d+\.\d+)?/.exec(run.display_title ?? '')?.[0] ?? null,
    status: jobStatus(run),
    htmlUrl: run.html_url,
    startedAt: run.run_started_at ?? run.created_at,
    jobs: jobs.map(job => ({ name: job.name, platform: jobPlatform(job.name), status: jobStatus(job) })),
  };
}

// Routes

async function overview(env: WorkerEnv) {
  const access = githubAccess(env);
  const [stable, previews, head, runs, lastDispatch] = await Promise.all([
    stableReleases(access),
    previewFiles(env, access),
    github<{ object: { sha: string } }>(access, `/repos/${access.releases}/git/ref/heads/${RELEASE_BRANCH}`),
    workflowRuns(access),
    env.NOTIFICATION_STORE?.get<DispatchRecord>(LAST_DISPATCH_KEY, 'json') ?? null,
  ]);
  const headSha = head.object.sha;
  const describe = (listed: GitHubRun[]) => Promise.all(listed.slice(0, MAX_LISTED_RUNS).map(run => describeRun(access, run)));
  const [pending, ci, activeRuns, recentRuns] = await Promise.all([
    pendingRelease(access, stable.latest, headSha),
    mainCi(access, headSha),
    describe(runs.filter(run => run.status !== 'completed')),
    describe(runs.filter(run => run.status === 'completed')),
  ]);
  return {
    latestStable: stable.latest,
    recentStable: stable.recent,
    recentPreviews: previewBuilds(previews.files, runs, previews.url),
    pending,
    mainCi: ci,
    activeRuns,
    recentRuns,
    lastDispatch,
  };
}

export type DesktopOverview = Awaited<ReturnType<typeof overview>>;

async function readDispatch(request: Request) {
  const invalid = (message: string) => new DesktopReleaseError('invalid_request', 400, message);
  const body = await readBoundedJson<{ version?: unknown; releaseNotes?: unknown; confirmVersion?: unknown; headSha?: unknown } | null>(request, MAX_DISPATCH_BYTES, {
    tooLarge: () => new DesktopReleaseError('payload_too_large', 413, 'The request is too large.'),
    invalid: () => invalid('The request body must be JSON.'),
  });
  const { version, releaseNotes, confirmVersion, headSha } = body ?? {};
  if (typeof version !== 'string' || version.length > 32 || !STRICT_SEMVER.test(version)) throw invalid('The version must look like 1.2.3.');
  if (confirmVersion !== version) throw invalid('The confirmation does not match the version.');
  if (typeof releaseNotes !== 'string' || !releaseNotes.trim()) throw invalid('Release notes are required.');
  if (releaseNotes.length > MAX_RELEASE_NOTES) throw invalid(`Release notes can have at most ${MAX_RELEASE_NOTES} characters.`);
  if (headSha !== undefined && (typeof headSha !== 'string' || !HEAD_SHA.test(headSha))) {
    throw invalid('headSha must be a hexadecimal commit SHA.');
  }
  return { version, releaseNotes, headSha };
}

async function checkReleasable(access: GitHubAccess, version: string, expectedHeadSha?: string) {
  const [stable, runs, mainRef] = await Promise.all([
    stableReleases(access),
    workflowRuns(access, '&event=workflow_dispatch'),
    expectedHeadSha ? github<{ object?: { sha?: string } }>(access, `/repos/${access.releases}/git/ref/heads/${RELEASE_BRANCH}`) : Promise.resolve(null),
  ]);
  if (stable.latest && compareVersions(version, stable.latest.version) <= 0) {
    throw new DesktopReleaseError('version_not_newer', 400, `The version must be greater than ${stable.latest.version}, the latest public release.`);
  }
  // A dispatched run whose channel is unknown may be a public release, so it blocks too.
  const running = runs.find(run => run.status !== 'completed' && runChannel(run) !== 'preview');
  if (running) {
    throw new DesktopReleaseError('release_in_progress', 409, 'A desktop release started by hand is already running.', { htmlUrl: running.html_url });
  }
  if (expectedHeadSha) {
    const actualSha = mainRef?.object?.sha ?? '';
    if (!actualSha || !actualSha.toLowerCase().startsWith(expectedHeadSha.toLowerCase())) {
      throw new DesktopReleaseError(
        'main_advanced', 409, 'New commits landed on main after you loaded this view. Refresh and review them before publishing.',
        { actualSha },
      );
    }
  }
}

const unconfirmedDispatch = () => new DesktopReleaseError(
  'dispatch_unconfirmed', 502, 'GitHub did not confirm the release. It may have started: check the workflow runs before trying again.',
);

async function dispatchRelease(request: Request, env: WorkerEnv, identity: VerifiedIdentity) {
  const { version, releaseNotes, headSha } = await readDispatch(request);
  const access = githubAccess(env);
  const store = env.NOTIFICATION_STORE;
  if (!store) throw new DesktopReleaseError('release_store_not_configured', 503, 'The Worker has no store for the release lock.');
  // KV has no atomic write, so two dispatches in the same instant can both pass
  // here. The workflow's `concurrency` group is what keeps them from overlapping.
  if (await store.get(LOCK_KEY)) throw new DesktopReleaseError('release_in_progress', 409, 'A public release was started moments ago.');
  await store.put(LOCK_KEY, version, { expirationTtl: LOCK_TTL_SECONDS });

  try {
    await checkReleasable(access, version, headSha);
  } catch (error) {
    await store.delete(LOCK_KEY);
    throw error;
  }
  let response: Response;
  try {
    response = await fetch(`${GITHUB_API}/repos/${access.releases}/actions/workflows/${RELEASE_WORKFLOW}/dispatches`, {
      method: 'POST',
      headers: { ...githubHeaders(access.token), 'content-type': 'application/json' },
      body: JSON.stringify({
        ref: RELEASE_BRANCH,
        inputs: { channel: 'stable', version, release_notes: releaseNotes, ...(headSha ? { head_sha: headSha } : {}) },
      }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    await response.body?.cancel();
  } catch (error) {
    captureWorkerException(error);
    throw unconfirmedDispatch();
  }
  // The lock stays after an answer that does not say whether the run started,
  // so a second click cannot start another one.
  if (response.status >= 500) throw unconfirmedDispatch();
  if (!response.ok) {
    await store.delete(LOCK_KEY);
    throw refusedByGitHub(response);
  }

  const record: DispatchRecord = { version, dispatchedBy: identity.email || identity.uid, dispatchedAt: new Date().toISOString() };
  try {
    await store.put(LAST_DISPATCH_KEY, JSON.stringify(record));
  } catch (error) {
    // The release is already running, and answering with an error would invite a second one.
    captureWorkerException(error);
    console.error(`The dispatch of desktop ${version} was not recorded`, error);
  }
  return { ok: true, ...record };
}

// Preview files

interface PreviewAsset { body: ReadableStream | null; size: number | null }

// GitHub answers an asset request with a signed address on another host. It is
// followed here without the token, and only to GitHub's own storage.
async function githubAsset(access: GitHubAccess, id: number): Promise<PreviewAsset> {
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(new DOMException('GitHub did not answer in time', 'TimeoutError')), GITHUB_TIMEOUT_MS);
  const signal = AbortSignal.any([waiting.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  try {
    let response = await fetch(`${GITHUB_API}/repos/${access.previews}/releases/assets/${id}`, {
      headers: githubHeaders(access.token, 'application/octet-stream'),
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = URL.parse(response.headers.get('location') ?? '');
      if (location?.protocol !== 'https:' || !location.hostname.endsWith('.githubusercontent.com')) throw new GitHubError(502, null);
      response = await fetch(location, { redirect: 'manual', signal });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw refusedByGitHub(response);
    }
    const length = response.headers.get('content-length');
    // A decoded body no longer has the length its header states.
    return { body: response.body, size: length && !response.headers.has('content-encoding') ? Number(length) : null };
  } finally {
    clearTimeout(timer);
  }
}

// The first of `names` that exists: in the bucket when there is one, then in the private repository.
async function previewAsset(env: WorkerEnv, names: string[]): Promise<PreviewAsset> {
  for (const name of env.DESKTOP_PREVIEW_BUCKET ? names : []) {
    const object = await env.DESKTOP_PREVIEW_BUCKET?.get(name);
    if (object) return { body: object.body, size: object.size };
  }
  const missing = () => new DesktopReleaseError('not_found', 404, 'This Preview file does not exist.');
  if (env.DESKTOP_PREVIEW_BUCKET && !env.GITHUB_DESKTOP_TOKEN) throw missing();
  const access = githubAccess(env);
  const assets = (await previewRelease(access))?.assets ?? [];
  const asset = names.map(name => assets.find(candidate => candidate.name === name)).find(Boolean);
  if (!asset) throw missing();
  return githubAsset(access, asset.id);
}

async function previewManifest(env: WorkerEnv, platform: string, headers: Record<string, string>) {
  if (!Object.hasOwn(MANIFESTS, platform)) {
    throw new DesktopReleaseError('invalid_platform', 400, `The platform must be one of ${Object.keys(MANIFESTS).join(', ')}.`);
  }
  const { files, type } = MANIFESTS[platform];
  const { body } = await previewAsset(env, files);
  // Passed on byte for byte: the macOS signature covers the exact file.
  const bytes = await readBoundedBytes(new Response(body), MAX_MANIFEST_BYTES);
  if (!bytes) throw new DesktopReleaseError('invalid_manifest', 502, 'The Preview manifest is too large.');
  return new Response(bytes, { headers: { ...RESPONSE_SECURITY_HEADERS, ...headers, 'content-type': type } });
}

async function previewDownload(env: WorkerEnv, name: string, headers: Record<string, string>) {
  if (!ASSET_NAME.test(name) || name.includes('..')) throw new DesktopReleaseError('invalid_asset', 400, 'The file name is not valid.');
  const { body, size } = await previewAsset(env, [name]);
  return new Response(body, {
    headers: {
      ...RESPONSE_SECURITY_HEADERS,
      ...headers,
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"`,
      ...(size === null ? {} : { 'content-length': String(size) }),
    },
  });
}

function parseUidList(value: string | undefined) {
  return (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean);
}

function isDeveloper(env: WorkerEnv, uid: string) {
  return parseUidList(env.DESKTOP_DEVELOPER_UIDS).includes(uid);
}

function isPreviewTester(env: WorkerEnv, uid: string) {
  return parseUidList(env.DESKTOP_PREVIEW_TESTER_UIDS).includes(uid);
}

// Public stable desktop release feed (isolated from web v* GitHub releases)

async function latestDesktopStableRelease(env: WorkerEnv): Promise<{ repo: string; release: GitHubRelease } | null> {
  const repo = env.GITHUB_DESKTOP_REPO?.trim() || DEFAULT_RELEASE_REPO;
  const token = env.GITHUB_DESKTOP_TOKEN?.trim();
  const headers: Record<string, string> = token
    ? githubHeaders(token)
    : { accept: 'application/vnd.github+json', 'user-agent': 'PaperTok-Worker', 'x-github-api-version': '2022-11-28' };
  const response = await fetch(`${GITHUB_API}/repos/${repo}/releases?per_page=${PAGE_SIZE}`, {
    headers,
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw refusedByGitHub(response);
  }
  const releases = await response.json<GitHubRelease[]>();
  let best: { release: GitHubRelease; version: string } | null = null;
  for (const release of releases) {
    if (release.draft || release.prerelease || !release.tag_name.startsWith('desktop-v')) continue;
    const version = release.tag_name.slice('desktop-v'.length);
    if (!STRICT_SEMVER.test(version)) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { release, version };
  }
  return best ? { repo, release: best.release } : null;
}

async function routePublicStable(request: Request, env: WorkerEnv, pathname: string, baseHeaders: Record<string, string>) {
  if (request.method !== 'GET') {
    throw new DesktopReleaseError('method_not_allowed', 405, 'Use GET.', {}, { allow: 'GET' });
  }
  const publicHeaders = { ...baseHeaders, 'cache-control': 'public, max-age=60' };
  const latest = await latestDesktopStableRelease(env);
  if (pathname === '/desktop/stable/latest') {
    const repo = env.GITHUB_DESKTOP_REPO?.trim() || DEFAULT_RELEASE_REPO;
    const target = latest?.release.html_url || `https://github.com/${repo}/releases`;
    return new Response(null, { status: 302, headers: { ...RESPONSE_SECURITY_HEADERS, ...publicHeaders, location: target } });
  }
  if (!latest) throw new DesktopReleaseError('not_found', 404, 'No public desktop release has been published yet.');
  const [, kind, name] = /^\/desktop\/stable\/(manifest|download)\/(.+)$/.exec(pathname) ?? [];
  if (kind === 'manifest') {
    if (!Object.hasOwn(STABLE_MANIFESTS, name)) {
      throw new DesktopReleaseError('invalid_platform', 400, `The platform must be one of ${Object.keys(STABLE_MANIFESTS).join(', ')}.`);
    }
    const { files, type } = STABLE_MANIFESTS[name];
    const asset = files.map(file => (latest.release.assets ?? []).find(candidate => candidate.name === file)).find(Boolean);
    if (!asset?.browser_download_url) throw new DesktopReleaseError('not_found', 404, 'This Stable manifest does not exist.');
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel();
      throw refusedByGitHub(response);
    }
    const bytes = await readBoundedBytes(response, MAX_MANIFEST_BYTES);
    if (!bytes) throw new DesktopReleaseError('invalid_manifest', 502, 'The Stable manifest is too large.');
    return new Response(bytes, { headers: { ...RESPONSE_SECURITY_HEADERS, ...publicHeaders, 'content-type': type } });
  }
  if (kind === 'download') {
    if (!ASSET_NAME.test(name) || name.includes('..')) throw new DesktopReleaseError('invalid_asset', 400, 'The file name is not valid.');
    const asset = (latest.release.assets ?? []).find(candidate => candidate.name === name);
    if (!asset?.browser_download_url) throw new DesktopReleaseError('not_found', 404, 'This Stable file does not exist.');
    return new Response(null, {
      status: 302,
      headers: { ...RESPONSE_SECURITY_HEADERS, ...publicHeaders, location: asset.browser_download_url },
    });
  }
  throw new DesktopReleaseError('not_found', 404, 'Not found.');
}

async function route(request: Request, env: WorkerEnv, pathname: string, headers: Record<string, string>) {
  if (pathname.startsWith('/desktop/stable/')) return routePublicStable(request, env, pathname, headers);
  // Never from the identity cache: an account removed from the list, or a
  // session revoked a moment ago, must stop here on its next request.
  const identity = await verifyFirebaseIdentity(request, env, { allowCache: false });
  const developer = isDeveloper(env, identity.uid);
  const previewAllowed = developer || isPreviewTester(env, identity.uid);
  if (!previewAllowed) return json({ error: 'forbidden', authorized: false }, 403, headers);

  const isPreviewRoute = pathname === '/desktop/developer/status' || pathname.startsWith('/desktop/preview/');
  if (!isPreviewRoute && !developer) return json({ error: 'forbidden', authorized: false }, 403, headers);

  const allow = pathname === '/desktop/developer/releases/dispatch' ? 'POST' : 'GET';
  if (request.method !== allow) {
    throw new DesktopReleaseError('method_not_allowed', 405, `Use ${allow}.`, {}, { allow });
  }
  if (pathname === '/desktop/developer/status') {
    return json({ authorized: true, canPublishReleases: developer, uid: identity.uid, email: identity.email || null }, 200, headers);
  }
  if (pathname === '/desktop/developer/overview') return json(await overview(env), 200, headers);
  if (pathname === '/desktop/developer/releases/dispatch') return json(await dispatchRelease(request, env, identity), 202, headers);
  const [, kind, name] = /^\/desktop\/preview\/(manifest|download)\/(.+)$/.exec(pathname) ?? [];
  if (kind === 'manifest') return previewManifest(env, name, headers);
  if (kind === 'download') return previewDownload(env, name, headers);
  throw new DesktopReleaseError('not_found', 404, 'Not found.');
}

function failure(error: unknown, headers: Record<string, string>) {
  if (error instanceof WorkerAuthError) {
    return json({ error: error.status === 401 ? 'unauthorized' : 'auth_unavailable', code: error.code, authorized: false }, error.status, headers);
  }
  if (error instanceof DesktopReleaseError) {
    return json({ error: error.code, message: error.message, ...error.details }, error.status, { ...headers, ...error.headers });
  }
  if (error instanceof GitHubError && error.retryAfter) {
    return json({ error: 'github_rate_limited', message: 'GitHub is limiting requests. Try again later.' }, 503, { ...headers, 'retry-after': error.retryAfter });
  }
  if (error instanceof GitHubError) {
    return json({ error: 'github_unavailable', message: `GitHub answered ${error.status}.`, upstreamStatus: error.status }, 502, headers);
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return json({ error: 'github_timeout', message: 'GitHub did not answer in time.' }, 504, headers);
  }
  return json({ error: 'desktop_releases_failed', message: 'The request could not be completed.' }, 502, headers);
}

export async function handleDesktopReleases(request: Request, env: WorkerEnv): Promise<Response> {
  const origin = request.headers.get('origin') ?? '';
  const headers = { ...corsHeaders(origin, env), 'cache-control': 'no-store' };
  // The updater asks from the app's main process, which sends no Origin.
  if (origin && !allowedOrigins(env).has(origin)) return json({ error: 'origin_not_allowed' }, 403, headers);
  try {
    return await route(request, env, new URL(request.url).pathname, headers);
  } catch (error) {
    captureWorkerException(error);
    const known = error instanceof DesktopReleaseError || error instanceof WorkerAuthError;
    if (!known) console.error('Desktop releases request failed', error);
    return failure(error, headers);
  }
}
