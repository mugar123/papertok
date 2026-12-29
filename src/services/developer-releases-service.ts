/**
 * What PaperTok Preview asks the Worker about its own releases
 * (worker/desktop-releases.ts), and what it asks the desktop app about updating
 * itself (scripts/electron/updater.ts).
 *
 * The Worker decides who is a developer on every request; nothing here is stored,
 * so a revoked account loses access on its next call.
 */
import type { DesktopAppInfo, DesktopChannel, DesktopUpdaterState } from '../types/desktop.d.ts';
import { auth } from './firebase.ts';
import { authenticatedWorkerFetch, workerSourceUrl } from './worker-api-client.ts';
import { invoke } from './desktop.ts';
import { safeExternalUrl } from '../utils/external-url.ts';
import { withEnforcedDeadline } from '../utils/request-deadline.ts';

export type ReleasePlatform = 'macos' | 'windows' | 'linux';

const UPDATER_STATUSES = ['idle', 'checking', 'available', 'not-available', 'downloading', 'downloaded', 'installing', 'error'] as const satisfies readonly DesktopUpdaterState['status'][];

export interface VerifiedDeveloper {
  uid: string;
  email: string | null;
  canPublishReleases: boolean;
}

/** A published build. `platforms` lists the systems with an installer in the release. */
export interface DesktopRelease {
  tag: string;
  version: string;
  publishedAt: string | null;
  htmlUrl: string | null;
  platforms: ReleasePlatform[];
  commitSha: string | null;
  author: string | null;
  notes: string;
}

/** A pull request merged since the last public release, or a commit that came without one (`number` null). */
export interface PendingChange {
  number: number | null;
  sha: string | null;
  title: string;
  author: string | null;
  mergedAt: string | null;
  htmlUrl: string | null;
  areas: string[];
}

export interface MainCi {
  sha: string | null;
  status: 'passing' | 'failing' | 'pending' | 'unknown';
  htmlUrl: string | null;
}

export type JobStatus = 'queued' | 'running' | 'success' | 'failure' | 'cancelled' | 'skipped';

export interface ReleaseRun {
  id: number;
  /** Null for a run started by hand whose title does not name its channel. */
  channel: DesktopChannel | null;
  version: string | null;
  status: JobStatus;
  htmlUrl: string | null;
  startedAt: string | null;
  jobs: { name: string; platform: ReleasePlatform | 'other'; status: JobStatus }[];
}

export interface ReleasesOverview {
  latestStable: DesktopRelease | null;
  recentStable: DesktopRelease[];
  recentPreviews: DesktopRelease[];
  pending: {
    baseTag: string | null;
    headSha: string | null;
    totalCommits: number;
    changes: PendingChange[];
    suggestedReleaseNotes: string;
  };
  mainCi: MainCi;
  activeRuns: ReleaseRun[];
  recentRuns: ReleaseRun[];
  lastDispatch: { version: string; dispatchedBy: string; dispatchedAt: string } | null;
}

/**
 * A request that did not give an answer to use. `status` is the Worker's, or 0 when
 * none arrived; `code` is the Worker's own reason when it sent one.
 */
export class DeveloperReleasesError extends Error {
  readonly status: number;
  readonly code: string;
  /** The Worker's own sentence about the failure, when it sent one. */
  readonly detail: string;
  constructor(status: number, code: string, detail = '') {
    super(`Developer releases request failed: ${code} (${status})`);
    this.name = 'DeveloperReleasesError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

interface Operations {
  request?: typeof authenticatedWorkerFetch;
  apiBase?: string;
}

// The overview asks GitHub several questions in one request.
const OVERVIEW_TIMEOUT_MS = 30_000;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const oneOf = <T extends string>(options: readonly T[], value: unknown) => options.find(option => option === value) ?? null;
const rows = (value: unknown) => (Array.isArray(value) ? value.filter(isFields) : []);

const link = (value: unknown) => safeExternalUrl(value) || null;
const malformed = () => new DeveloperReleasesError(502, 'invalid_response');
const CHANNELS = ['stable', 'preview'] as const;
const PLATFORMS = ['macos', 'windows', 'linux'] as const;
const JOB_STATUSES = ['queued', 'running', 'success', 'failure', 'cancelled', 'skipped'] as const;

function readRelease(value: Fields): DesktopRelease[] {
  const tag = text(value.tag);
  const version = text(value.version);
  if (!tag || !version) return [];
  const listed = Array.isArray(value.platforms) ? value.platforms : [];
  return [{
    tag,
    version,
    publishedAt: text(value.publishedAt),
    htmlUrl: link(value.htmlUrl),
    platforms: PLATFORMS.filter(platform => listed.includes(platform)),
    commitSha: text(value.commitSha),
    author: text(value.author),
    notes: text(value.notes) ?? '',
  }];
}

function readChange(value: Fields): PendingChange {
  const title = text(value.title);
  // A change without a title would ship unseen, so the whole list is refused instead.
  if (!title) throw malformed();
  return {
    number: typeof value.number === 'number' ? value.number : null,
    sha: text(value.sha),
    title,
    author: text(value.author),
    mergedAt: text(value.mergedAt),
    htmlUrl: link(value.htmlUrl),
    areas: Array.isArray(value.areas) ? value.areas.filter((area): area is string => text(area) !== null) : [],
  };
}

function readRun(value: Fields): ReleaseRun[] {
  const status = oneOf(JOB_STATUSES, value.status);
  if (typeof value.id !== 'number' || !status) return [];
  return [{
    id: value.id,
    channel: oneOf(CHANNELS, value.channel),
    version: text(value.version),
    status,
    htmlUrl: link(value.htmlUrl),
    startedAt: text(value.startedAt),
    jobs: rows(value.jobs).map(job => ({
      name: text(job.name) ?? '',
      platform: oneOf(PLATFORMS, job.platform) ?? 'other',
      status: oneOf(JOB_STATUSES, job.status) ?? 'queued',
    })),
  }];
}

function readOverview(body: unknown): ReleasesOverview {
  if (!isFields(body) || !isFields(body.pending) || !Array.isArray(body.pending.changes) || !isFields(body.mainCi)) throw malformed();
  const { pending, mainCi, lastDispatch } = body;
  const changes = rows(pending.changes).map(readChange);
  if (typeof pending.totalCommits !== 'number') throw malformed();
  const dispatched = isFields(lastDispatch) ? lastDispatch : {};
  const version = text(dispatched.version);
  const dispatchedAt = text(dispatched.dispatchedAt);
  return {
    latestStable: isFields(body.latestStable) ? readRelease(body.latestStable)[0] ?? null : null,
    recentStable: rows(body.recentStable).flatMap(readRelease),
    recentPreviews: rows(body.recentPreviews).flatMap(readRelease),
    pending: {
      baseTag: text(pending.baseTag),
      headSha: text(pending.headSha),
      totalCommits: pending.totalCommits,
      changes,
      suggestedReleaseNotes: text(pending.suggestedReleaseNotes) ?? '',
    },
    mainCi: {
      sha: text(mainCi.sha),
      status: oneOf(['passing', 'failing', 'pending'], mainCi.status) ?? 'unknown',
      htmlUrl: link(mainCi.htmlUrl),
    },
    activeRuns: rows(body.activeRuns).flatMap(readRun),
    recentRuns: rows(body.recentRuns).flatMap(readRun),
    lastDispatch: version && dispatchedAt
      ? { version, dispatchedAt, dispatchedBy: text(dispatched.dispatchedBy) ?? 'a developer' }
      : null,
  };
}

async function ask(path: string, init: RequestInit, timeoutMs: number | undefined, { request = authenticatedWorkerFetch, apiBase }: Operations): Promise<unknown> {
  const url = workerSourceUrl(path, {}, apiBase);
  if (!url) throw new DeveloperReleasesError(503, 'worker_not_configured');
  let response: Response;
  let body: unknown;
  try {
    response = await request(url, withEnforcedDeadline(init, timeoutMs));
    // Read inside the same `try`: the deadline covers the body, and a body cut short is no answer either.
    const received = await response.text();
    body = parseJson(received);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    // The session ended before anything was sent (worker-api-client.ts).
    if (code === 'WORKER_AUTH_REQUIRED') throw new DeveloperReleasesError(401, 'signed_out');
    throw new DeveloperReleasesError(0, 'unreachable');
  }
  if (!response.ok) {
    const refusal = isFields(body) ? body : {};
    throw new DeveloperReleasesError(response.status, text(refusal.error) ?? text(refusal.code) ?? 'request_failed', text(refusal.message) ?? '');
  }
  return body;
}

function parseJson(received: string): unknown {
  try {
    return JSON.parse(received);
  } catch {
    // An error page in place of the Worker's JSON. The status still says what happened.
    return null;
  }
}

/**
 * Asks the Worker whether account `uid` may open Preview. It resolves only when the
 * Worker says so for that same account; every other answer throws.
 */
export async function verifyDeveloper(uid: string, signal?: AbortSignal, operations: Operations = {}): Promise<VerifiedDeveloper> {
  const body = await ask('/desktop/developer/status', { signal }, undefined, operations);
  // The token is the session's at the time of the request, which can have moved on to another account.
  if (!isFields(body) || body.authorized !== true || body.uid !== uid) throw malformed();
  // Older Workers only ever returned 200 for maintainers and omitted canPublishReleases;
  // current Workers always send a boolean, and any non-boolean value fails closed.
  const canPublishReleases = body.canPublishReleases === undefined ? true : body.canPublishReleases === true;
  return { uid, email: text(body.email), canPublishReleases };
}

export async function fetchReleasesOverview(signal?: AbortSignal, operations: Operations = {}): Promise<ReleasesOverview> {
  return readOverview(await ask('/desktop/developer/overview', { signal }, OVERVIEW_TIMEOUT_MS, operations));
}

/** Starts the build that publishes `version` to everyone. */
export async function dispatchPublicRelease(
  release: { version: string; releaseNotes: string; confirmVersion: string; headSha?: string | null },
  operations: Operations = {},
) {
  const body = await ask('/desktop/developer/releases/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      version: release.version,
      releaseNotes: release.releaseNotes,
      confirmVersion: release.confirmVersion,
      ...(release.headSha ? { headSha: release.headSha } : {}),
    }),
  }, OVERVIEW_TIMEOUT_MS, operations);
  const answer = isFields(body) ? body : {};
  const dispatchedAt = text(answer.dispatchedAt);
  if (answer.ok !== true || !dispatchedAt) throw malformed();
  return { version: release.version, dispatchedAt, dispatchedBy: text(answer.dispatchedBy) ?? 'a developer' };
}

export async function readAppInfo(): Promise<DesktopAppInfo> {
  const info = await invoke<unknown>('desktop_app_info');
  const fields = isFields(info) ? info : {};
  const channel = oneOf(CHANNELS, fields.channel);
  if (!channel) throw new Error('The desktop app did not say which channel it belongs to');
  return {
    channel,
    version: text(fields.version) ?? 'unknown',
    commitSha: text(fields.commitSha) ?? '',
    platform: text(fields.platform) ?? '',
    arch: text(fields.arch) ?? '',
    packaged: fields.packaged === true,
  };
}

/** The updater's state as the app sent it, or null when it is not one. */
export function readUpdaterState(value: unknown): DesktopUpdaterState | null {
  if (!isFields(value)) return null;
  const channel = oneOf(CHANNELS, value.channel);
  const status = oneOf(UPDATER_STATUSES, value.status);
  if (!channel || !status) return null;
  return {
    channel,
    status,
    currentVersion: text(value.currentVersion) ?? '',
    availableVersion: text(value.availableVersion) ?? undefined,
    releaseDate: text(value.releaseDate) ?? undefined,
    releaseNotes: text(value.releaseNotes) ?? undefined,
    progressPercent: typeof value.progressPercent === 'number' ? value.progressPercent : undefined,
    error: text(value.error) ?? undefined,
  };
}

export type UpdateStep = 'check' | 'download' | 'install';

/** Preview's feed is private, so the app asks for it with this session's token. */
export async function runPreviewUpdate(step: UpdateStep) {
  const authToken = await auth.currentUser?.getIdToken();
  return readUpdaterState(await invoke<unknown>(`desktop_updater_${step}`, authToken ? { authToken } : {}));
}
