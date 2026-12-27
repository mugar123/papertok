import {
  DeveloperReleasesError, type JobStatus, type MainCi, type PendingChange, type ReleasePlatform,
  type ReleaseRun, type ReleasesOverview, type UpdateStep,
} from '../../services/developer-releases-service.ts';
import type { DesktopAppInfo, DesktopUpdaterState } from '../../types/desktop.d.ts';

// ── Who may open Preview ──

export type AccessOutcome = 'authorized' | 'denied' | 'signed-out' | 'unreachable';

/** What a failed check means for access. A 403 says the account is not a developer, unless it refuses the app's address instead. */
export function accessOutcomeOf(error: unknown): Exclude<AccessOutcome, 'authorized'> {
  const { status, code } = error instanceof DeveloperReleasesError ? error : { status: 0, code: '' };
  if (status === 403 && code !== 'origin_not_allowed') return 'denied';
  return status === 401 ? 'signed-out' : 'unreachable';
}

export type GateView = 'open' | 'checking' | 'unidentified' | Exclude<AccessOutcome, 'authorized'>;

/**
 * What the desktop app shows. `channel` is undefined until the app has said which build
 * it is, and null when it could not; `outcome` is the Worker's answer about account `uid`,
 * null while there is none. Everything but a confirmed developer, the public app or a
 * settled signed-out session stays closed.
 */
export function previewGateView({ channel, uid, authLoading, outcome }: {
  channel: DesktopAppInfo['channel'] | null | undefined;
  uid: string | null;
  authLoading: boolean;
  outcome: AccessOutcome | null;
}): GateView {
  if (channel === 'stable') return 'open';
  // Without a session there is nothing of Preview to protect, and the welcome is where a developer signs in.
  // While one may still arrive, a build that could be Preview waits, so its sidebar does not show and leave.
  if (!uid) return authLoading && channel !== null ? 'checking' : 'open';
  if (channel === null) return 'unidentified';
  if (channel === undefined || outcome === null) return 'checking';
  return outcome === 'authorized' ? 'open' : outcome;
}

// ── Versions ──

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parseVersion(version: string) {
  const parts = VERSION.exec(version)?.slice(1).map(Number);
  return parts?.every(Number.isSafeInteger) ? parts : null;
}

export const VERSION_STEPS = ['patch', 'minor', 'major'] as const;
export type VersionStep = typeof VERSION_STEPS[number];

/** The version each step gives after `latest`, counting from 0.0.0 when nothing has been published. */
export function nextVersions(latest: string | null): Record<VersionStep, string> {
  const [major, minor, patch] = parseVersion(latest ?? '') ?? [0, 0, 0];
  return {
    patch: `${major}.${minor}.${patch + 1}`,
    minor: `${major}.${minor + 1}.0`,
    major: `${major + 1}.0.0`,
  };
}

/** Why `version` cannot be published after `latest`, or null when it can. */
export function versionProblem(version: string, latest: string | null) {
  const next = parseVersion(version);
  if (!next) return 'Write three numbers separated by periods, such as 1.4.0.';
  const current = parseVersion(latest ?? '');
  if (!current) return null;
  const differs = next.findIndex((part, index) => part !== current[index]);
  return differs !== -1 && next[differs] > current[differs] ? null : `Choose a version after ${latest}, the one people have now.`;
}

export const MAX_RELEASE_NOTES = 16_000;

export function notesProblem(notes: string) {
  if (!notes.trim()) return 'Write what changes for the people who use PaperTok.';
  return notes.length > MAX_RELEASE_NOTES
    ? `Shorten the notes by ${(notes.length - MAX_RELEASE_NOTES).toLocaleString('en-US')} characters.`
    : null;
}

// ── Pending changes ──

const OTHER_AREA = 'Other';
const areasOf = (change: PendingChange) => (change.areas.length ? change.areas : [OTHER_AREA]);

/** Each area with how many changes touch it, the busiest first. */
export function changeAreas(changes: readonly PendingChange[]) {
  const counts = new Map<string, number>();
  for (const change of changes) for (const area of areasOf(change)) counts.set(area, (counts.get(area) ?? 0) + 1);
  return [...counts].map(([area, count]) => ({ area, count }))
    .sort((a, b) => Number(a.area === OTHER_AREA) - Number(b.area === OTHER_AREA) || b.count - a.count || a.area.localeCompare(b.area));
}

export function filterChanges(changes: readonly PendingChange[], area: string | null) {
  return area === null ? [...changes] : changes.filter(change => areasOf(change).includes(area));
}

const counted = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** "14 pull requests and 2 other commits since desktop-v0.3.0", and how many commits that is on main. */
export function pendingSummary({ baseTag, changes, totalCommits }: ReleasesOverview['pending']) {
  const pulls = changes.filter(change => change.number !== null).length;
  const direct = changes.length - pulls;
  const parts = [pulls && counted(pulls, 'pull request'), direct && counted(direct, pulls ? 'other commit' : 'commit')].filter(Boolean);
  const since = baseTag ? `since ${baseTag}` : 'on main, with no public release yet';
  if (!parts.length) return `No changes ${since}.`;
  return `${parts.join(' and ')} ${since}. ${counted(totalCommits, 'commit')} on main in all.`;
}

export const changeReference = ({ number, sha }: PendingChange) => (number !== null ? `#${number}` : sha?.slice(0, 7) ?? '');

// ── Public releases under way ──

/** A run that does not name its channel may be public, so it holds back the next one, as in the Worker. */
const mayBePublic = (run: ReleaseRun) => run.channel !== 'preview';

/** How long the Worker holds its lock after starting a release; GitHub lists the run within it. */
const START_WINDOW_MS = 120_000;

/** The version whose release was just asked for and that GitHub does not list yet. */
export function startingVersion({ activeRuns, recentRuns, lastDispatch }: ReleasesOverview, now: number) {
  if (!lastDispatch || now - Date.parse(lastDispatch.dispatchedAt) >= START_WINDOW_MS) return null;
  const listed = activeRuns.some(mayBePublic)
    || recentRuns.some(run => run.channel === 'stable' && run.version === lastDispatch.version);
  return listed ? null : lastDispatch.version;
}

export const activeStableRun = ({ activeRuns }: ReleasesOverview) => activeRuns.find(mayBePublic) ?? null;

/** Why no public release can be prepared now, or null when one can. */
export function releaseBlocker(overview: ReleasesOverview, now: number) {
  const active = activeStableRun(overview);
  const version = active ? active.version : startingVersion(overview, now);
  if (active || version) return `${version ? `Public release ${version}` : 'A public release'} is already on its way. You can prepare the next one when it ends.`;
  if (overview.pending.changes.length === 0) return 'Everything on main is already in the public release, so there is nothing to publish.';
  return null;
}

/** The latest public release attempt, when it failed and none has been published or started since. */
export function failedRelease(overview: ReleasesOverview): ReleaseRun | null {
  if (activeStableRun(overview)) return null;
  const last = overview.recentRuns.find(run => run.channel === 'stable') ?? null;
  return last?.status === 'failure' && last.version !== overview.latestStable?.version ? last : null;
}

const PLATFORM_ORDER = ['macos', 'windows', 'linux'] as const;
export const PLATFORM_NAMES: Record<ReleasePlatform, string> = { macos: 'macOS', windows: 'Windows', linux: 'Linux' };
export const JOB_LABELS: Record<JobStatus, string> = {
  queued: 'Waiting', running: 'Building', success: 'Built', failure: 'Failed', cancelled: 'Cancelled', skipped: 'Skipped',
};

/** Each system's build, waiting until GitHub creates its job. */
export function platformJobs(run: ReleaseRun) {
  return PLATFORM_ORDER.map(platform => ({
    platform, status: run.jobs.find(job => job.platform === platform)?.status ?? 'queued' as const,
  }));
}

export const platformAvailability = (platforms: readonly ReleasePlatform[]) =>
  PLATFORM_ORDER.map(platform => ({ platform, available: platforms.includes(platform) }));

export const CI_LABELS: Record<MainCi['status'], string> = {
  passing: 'Checks pass on main',
  failing: 'Checks fail on main',
  pending: 'Checks are still running on main',
  unknown: 'GitHub reports no checks for main',
};

// ── The installed Preview ──

const SYSTEMS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };
export const systemName = ({ platform, arch }: Pick<DesktopAppInfo, 'platform' | 'arch'>) =>
  [SYSTEMS[platform] ?? platform, arch].filter(Boolean).join(' ');

/** Where the installed Preview's update stands, with the one step that moves it on. */
export function updateReadout(state: DesktopUpdaterState | null, packaged: boolean): { text: string; step: UpdateStep | null; busy: boolean } {
  if (!packaged) return { text: 'Development build, which does not update itself', step: null, busy: false };
  const version = state?.availableVersion ?? 'A new version';
  switch (state?.status) {
    case undefined:
    case 'idle': return { text: 'Not checked yet', step: 'check', busy: false };
    case 'checking': return { text: 'Checking…', step: 'check', busy: true };
    case 'not-available': return { text: 'Up to date', step: 'check', busy: false };
    case 'available': return { text: `${version} is available`, step: 'download', busy: false };
    case 'downloading': return { text: `Downloading ${Math.round(state?.progressPercent ?? 0)}%`, step: 'download', busy: true };
    case 'downloaded': return { text: `${version} is ready to install`, step: 'install', busy: false };
    case 'installing': return { text: 'Restarting…', step: 'install', busy: true };
    case 'error': return { text: state?.error ?? 'The update did not work. Try again.', step: 'check', busy: false };
  }
}

export const STEP_LABELS: Record<UpdateStep, string> = {
  check: 'Check for updates', download: 'Download update', install: 'Restart to update',
};

/** Preview downloads an update it finds by itself, so one on its way is waiting too. */
export const updateWaiting = (state: DesktopUpdaterState | null) =>
  state?.status === 'available' || state?.status === 'downloading' || state?.status === 'downloaded';

// ── Words for failures and dates ──

/** What went wrong and what to do. `starting` is a release asked for, which may exist although no answer arrived. */
export function releasesErrorMessage(error: unknown, starting = false) {
  const { status, code, detail } = error instanceof DeveloperReleasesError ? error : { status: 0, code: '', detail: '' };
  if (status === 401) return 'Your session has ended. Sign out and sign in again.';
  if (status === 403) return 'This account can no longer manage releases.';
  if (status === 409) return 'Another public release is already on its way. Wait for it to end.';
  // The Worker explains its own refusals and GitHub's in a sentence.
  if (detail) return detail;
  if (starting) return 'No confirmation arrived, and the release may have started. Look for it in Releases before you try again.';
  if (code === 'worker_not_configured') return 'This build has no server address, so it cannot read the releases.';
  return status === 0
    ? 'PaperTok’s server did not answer. Check your connection and try again.'
    : 'PaperTok’s server gave an answer this version cannot read. Try again in a moment.';
}

const DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' });

export function releaseDate(value: string | null) {
  const at = value ? new Date(value) : null;
  return at && !Number.isNaN(at.valueOf()) ? DATE.format(at) : null;
}

/** The first line of a build's notes that says something, without its Markdown heading or bullet. */
export function notesSummary(notes: string) {
  return notes.split('\n').map(line => line.replace(/^[\s#*>-]+/, '').trim()).find(Boolean) ?? '';
}
