import { useCallback, useEffect, useState } from 'react';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Minus } from '@phosphor-icons/react/dist/csr/Minus';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { useDesktopDeveloper, type DesktopDeveloper } from '../../context/desktop-developer-context.ts';
import {
  DeveloperReleasesError, fetchReleasesOverview, type DesktopRelease, type PendingChange, type ReleasePlatform,
  type ReleaseRun, type ReleasesOverview, type UpdateStep,
} from '../../services/developer-releases-service.ts';
import { Button } from '../ui/button.tsx';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import ReleaseDispatchDialog from './release-dispatch-dialog.tsx';
import {
  changeAreas, changeReference, CI_LABELS, failedRelease, filterChanges, JOB_LABELS, notesSummary, pendingSummary,
  platformAvailability, platformJobs, PLATFORM_NAMES, releaseBlocker, releaseDate, releasesErrorMessage, startingVersion,
  STEP_LABELS, systemName, updateReadout,
} from './developer-releases-helpers.ts';
import './developer-releases-page.css';

const TITLE = 'Releases';
const POLL_MS = 15_000;
/** Enough to see what is going out without pushing the published builds off the page. */
const FIRST_CHANGES = 20;
const EVERY_AREA = 'all';
const CLOCK = new Intl.DateTimeFormat('en-US', { timeStyle: 'short' });

/** The desktop app's releases: what is installed and public, what waits on main, and the way to publish it. */
export default function DeveloperReleasesPage() {
  const desktop = useDesktopDeveloper();
  if (!desktop?.developer.canPublishReleases) return null;
  return <DeveloperReleasesView desktop={desktop} />;
}

function DeveloperReleasesView({ desktop }: { desktop: DesktopDeveloper }) {
  const { loaded, failure, loading, busy, refresh, recordDispatch } = useReleasesOverview(desktop.verifyAccess);
  const [preparing, setPreparing] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    const previous = document.title;
    document.title = TITLE;
    // The next page may have named itself already: this one stays mounted while it leaves.
    return () => { if (document.title === TITLE) document.title = previous; };
  }, []);

  const overview = loaded?.overview ?? null;
  const blocker = loaded && releaseBlocker(loaded.overview, loaded.receivedAt);
  return (
    <div className="rel-page">
      <header className="rel-header">
        <h1>{TITLE}</h1>
        <div className="rel-actions">
          <Button variant="outline" size="sm" disabled={busy} focusableWhenDisabled onClick={() => refresh()}>
            <ArrowsClockwise size={14} aria-hidden="true" />{busy ? 'Refreshing…' : 'Refresh'}
          </Button>
          <Button size="sm" disabled={!overview || blocker !== null} focusableWhenDisabled
            aria-describedby={blocker ? 'rel-blocker' : undefined} onClick={() => setPreparing(true)}>
            Prepare public release
          </Button>
        </div>
        {blocker && <p id="rel-blocker" className="rel-hint">{blocker}</p>}
      </header>
      <p className="visually-hidden" role="status">{announcement}</p>

      {failure && (
        <div className="rel-notice" role="alert">
          <Warning size={16} aria-hidden="true" />
          <p>{failure}{loaded && ` This page shows what arrived at ${CLOCK.format(loaded.receivedAt)}.`}</p>
          {!loaded && <Button variant="outline" size="sm" disabled={loading} focusableWhenDisabled onClick={() => refresh()}>Try again</Button>}
        </div>
      )}

      <div className="rel-channels">
        <InstalledPreview desktop={desktop} />
        {overview && <PublicStable release={overview.latestStable} />}
      </div>

      {loaded && overview ? (
        <>
          <Builds overview={overview} starting={startingVersion(overview, loaded.receivedAt)} />
          <PendingChanges overview={overview} />
          <RecentUpdates overview={overview} />
          <ReleaseDispatchDialog open={preparing} onOpenChange={setPreparing} overview={overview} blocker={blocker}
            onFailed={() => refresh(true)}
            onDispatched={dispatch => {
              setAnnouncement(`Public release ${dispatch.version} has started.`);
              recordDispatch(dispatch);
            }} />
        </>
      ) : loading && <p className="rel-loading" role="status">Loading releases from GitHub…</p>}
    </div>
  );
}

type Loaded = { overview: ReleasesOverview; receivedAt: number };

/**
 * The overview, asked for again every 15 seconds while something is being built. A failed
 * request leaves the last answer on screen, and the next one is asked for all the same.
 */
function useReleasesOverview(verifyAccess: (() => void) | undefined) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [request, setRequest] = useState({ turn: 0, quiet: true, settled: false });
  const { turn, settled } = request;

  useEffect(() => {
    const asking = new AbortController();
    const settle = (message: string | null) => {
      setFailure(message);
      setRequest(current => ({ ...current, settled: true }));
    };
    fetchReleasesOverview(asking.signal).then(overview => {
      if (asking.signal.aborted) return;
      setLoaded({ overview, receivedAt: Date.now() });
      settle(null);
    }, (error: unknown) => {
      if (asking.signal.aborted) return;
      settle(releasesErrorMessage(error));
      // Access taken away since Preview opened closes the whole app, not only this page.
      if (error instanceof DeveloperReleasesError && error.code === 'forbidden') verifyAccess?.();
    });
    return () => asking.abort();
  }, [turn, verifyAccess]);

  const refresh = useCallback((quiet = false) => {
    setRequest(current => ({ turn: current.turn + 1, quiet, settled: false }));
  }, []);

  const building = loaded !== null
    && (loaded.overview.activeRuns.length > 0 || startingVersion(loaded.overview, loaded.receivedAt) !== null);
  useEffect(() => {
    if (!building || !settled) return undefined;
    const timer = setTimeout(() => refresh(true), POLL_MS);
    return () => clearTimeout(timer);
  }, [building, settled, refresh]);

  /** Shows the release just started before GitHub lists it, which also keeps a second one from being prepared. */
  const recordDispatch = (lastDispatch: NonNullable<ReleasesOverview['lastDispatch']>) => {
    const receivedAt = Date.now();
    setLoaded(current => current && { overview: { ...current.overview, lastDispatch }, receivedAt });
    refresh(true);
  };

  return { loaded, failure, loading: !settled, busy: !settled && !request.quiet, refresh, recordDispatch };
}

function InstalledPreview({ desktop: { appInfo, updaterState, updatePreview } }: { desktop: DesktopDeveloper }) {
  const [asked, setAsked] = useState(false);
  const [failed, setFailed] = useState(false);
  const { text, step, busy } = updateReadout(updaterState, appInfo.packaged);

  const run = async (next: UpdateStep) => {
    setAsked(true);
    setFailed(false);
    try {
      await updatePreview(next);
    } catch (error) {
      console.error('Preview could not update itself', error);
      setFailed(true);
    } finally {
      setAsked(false);
    }
  };

  return (
    <section className="rel-channel" aria-labelledby="rel-installed">
      <h2 id="rel-installed">Installed Preview</h2>
      <p className="rel-version">{appInfo.version}</p>
      <dl className="rel-facts">
        {appInfo.commitSha && <div><dt>Commit</dt><dd className="rel-code">{appInfo.commitSha.slice(0, 7)}</dd></div>}
        <div><dt>System</dt><dd>{systemName(appInfo)}</dd></div>
      </dl>
      <div className="rel-update">
        {/* Each step is announced, not each percent of a download. */}
        <p aria-live={updaterState?.status === 'downloading' ? 'off' : 'polite'}>
          {failed ? 'The app could not start this step. Try again.' : text}
        </p>
        {step && (
          <Button variant="outline" size="sm" disabled={busy || asked} focusableWhenDisabled onClick={() => { void run(step); }}>
            {STEP_LABELS[step]}
          </Button>
        )}
      </div>
    </section>
  );
}

function PublicStable({ release }: { release: DesktopRelease | null }) {
  return (
    <section className="rel-channel" aria-labelledby="rel-public">
      <h2 id="rel-public">Public release</h2>
      {release ? (
        <>
          <p className="rel-version">{release.version}</p>
          <dl className="rel-facts">
            <div><dt>Published</dt><dd className="rel-code">{releaseDate(release.publishedAt) ?? 'Date unknown'}</dd></div>
            <div><dt>Installers</dt><dd><Platforms platforms={release.platforms} /></dd></div>
          </dl>
          {release.htmlUrl && (
            <p className="rel-update">
              <a href={release.htmlUrl} target="_blank" rel="noreferrer">See it on GitHub <ExternalLinkIcon size={12} /></a>
            </p>
          )}
        </>
      ) : <p>Nobody has a public version yet.</p>}
    </section>
  );
}

/** Which systems a release has an installer for. A missing one is said in words. */
function Platforms({ platforms }: { platforms: readonly ReleasePlatform[] }) {
  return (
    <ul className="rel-platforms">
      {platformAvailability(platforms).map(({ platform, available }) => (
        <li key={platform} data-tone={available ? 'good' : 'warning'}>
          {available ? <Check size={12} aria-hidden="true" /> : <Minus size={12} aria-hidden="true" />}
          {PLATFORM_NAMES[platform]}{!available && ' missing'}
        </li>
      ))}
    </ul>
  );
}

const JOB_TONES: Partial<Record<ReleaseRun['status'], string>> = { success: 'good', running: 'active', failure: 'bad', cancelled: 'warning' };

const runTitle = ({ channel, version }: ReleaseRun) =>
  `${channel === 'stable' ? 'Public release' : channel === 'preview' ? 'Preview build' : 'Build with no channel named'}${version ? ` ${version}` : ''}`;

/** What is being built now, and the last public release when it failed. */
function Builds({ overview, starting }: { overview: ReleasesOverview; starting: string | null }) {
  const failed = failedRelease(overview);
  const broken = failed ? platformJobs(failed).filter(job => job.status === 'failure').map(job => PLATFORM_NAMES[job.platform]) : [];
  return (
    <>
      {failed && !starting && (
        <div className="rel-notice">
          <Warning size={16} aria-hidden="true" />
          <p>
            {`${runTitle(failed)} failed${broken.length ? ` on ${broken.join(' and ')}` : ''}, so nobody received it. `}
            {failed.htmlUrl && <a href={failed.htmlUrl} target="_blank" rel="noreferrer">See what failed <ExternalLinkIcon size={12} /></a>}
          </p>
        </div>
      )}
      {(starting !== null || overview.activeRuns.length > 0) && (
        <section className="rel-builds" aria-labelledby="rel-builds">
          <h2 id="rel-builds">Being built now</h2>
          <ul>
            {starting !== null && (
              <li><strong>{`Public release ${starting}`}</strong><span className="rel-hint">Waiting for GitHub to start it</span></li>
            )}
            {overview.activeRuns.map(run => (
              <li key={run.id}>
                <strong>{runTitle(run)}</strong>
                <ul className="rel-platforms">
                  {platformJobs(run).map(({ platform, status }) => (
                    <li key={platform} data-tone={JOB_TONES[status]}>{PLATFORM_NAMES[platform]} <span>{JOB_LABELS[status].toLowerCase()}</span></li>
                  ))}
                </ul>
                {run.htmlUrl && <a href={run.htmlUrl} target="_blank" rel="noreferrer">Follow on GitHub <ExternalLinkIcon size={12} /></a>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function PendingChanges({ overview: { pending, mainCi } }: { overview: ReleasesOverview }) {
  const [chosen, setChosen] = useState(EVERY_AREA);
  const [all, setAll] = useState(false);
  const { changes } = pending;
  const areas = changeAreas(changes);
  // A refresh can take the chosen area away with its last change.
  const area = areas.some(option => option.area === chosen) ? chosen : null;
  const matching = filterChanges(changes, area);
  const shown = all ? matching : matching.slice(0, FIRST_CHANGES);
  const overlapping = areas.reduce((sum, option) => sum + option.count, 0) > changes.length;

  return (
    <section className="rel-section" aria-labelledby="rel-pending">
      <h2 id="rel-pending">Pending changes <span className="rel-count">{changes.length}</span></h2>
      <p className="rel-hint">{pendingSummary(pending)}</p>
      <p className="rel-ci" data-tone={mainCi.status === 'passing' ? 'good' : mainCi.status === 'failing' ? 'bad' : 'warning'}>
        {mainCi.status === 'passing' ? <Check size={14} aria-hidden="true" /> : <Warning size={14} aria-hidden="true" />}
        <span>
          {CI_LABELS[mainCi.status]}
          {mainCi.sha && <> at <span className="rel-code">{mainCi.sha.slice(0, 7)}</span></>}.{' '}
          {mainCi.htmlUrl && <a href={mainCi.htmlUrl} target="_blank" rel="noreferrer">See the checks <ExternalLinkIcon size={12} /></a>}
        </span>
      </p>

      {areas.length > 1 && (
        <div className="rel-filter">
          <ToggleGroup className="rel-segments" aria-label="Show changes in" value={[area ?? EVERY_AREA]}
            onValueChange={([next]) => { if (next) setChosen(next); }}>
            <ToggleGroupItem value={EVERY_AREA}>All <span className="rel-count">{changes.length}</span></ToggleGroupItem>
            {areas.map(option => (
              <ToggleGroupItem key={option.area} value={option.area}>{option.area} <span className="rel-count">{option.count}</span></ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p className="rel-hint" role="status">
            {`Showing ${shown.length} of ${changes.length}.`}{overlapping && ' Some changes touch more than one area.'}
          </p>
        </div>
      )}

      {changes.length > 0 && (
        <ul className="rel-list">
          {shown.map(change => <Change key={`${change.number}-${change.sha}`} change={change} />)}
        </ul>
      )}
      {matching.length > FIRST_CHANGES && (
        <Button variant="outline" size="sm" className="rel-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? `Show the first ${FIRST_CHANGES}` : `Show all ${matching.length} changes`}
        </Button>
      )}
    </section>
  );
}

function Change({ change }: { change: PendingChange }) {
  return (
    <li className="rel-row rel-change">
      <span className="rel-code">{changeReference(change)}</span>
      <p className="rel-row-title">
        {change.htmlUrl ? <a href={change.htmlUrl} target="_blank" rel="noreferrer">{change.title}</a> : change.title}
      </p>
      <span className="rel-tags">{change.areas.map(area => <span key={area}>{area}</span>)}</span>
      <span className="rel-author">{change.author ?? 'Author unknown'}</span>
      <time className="rel-code" dateTime={change.mergedAt ?? undefined}>{releaseDate(change.mergedAt) ?? 'Date unknown'}</time>
    </li>
  );
}

function RecentUpdates({ overview: { recentPreviews, recentStable } }: { overview: ReleasesOverview }) {
  return (
    <section className="rel-section" aria-labelledby="rel-recent">
      <h2 id="rel-recent">Recent updates</h2>
      <Tabs defaultValue="preview">
        <TabsList aria-labelledby="rel-recent">
          <TabsTrigger value="preview">Preview builds</TabsTrigger>
          <TabsTrigger value="stable">Stable releases</TabsTrigger>
        </TabsList>
        <TabsContent value="preview">
          {recentPreviews.length ? (
            <ul className="rel-list">{recentPreviews.map(release => <PreviewBuild key={release.version} release={release} />)}</ul>
          ) : <p className="rel-hint">No Preview build has been published yet.</p>}
        </TabsContent>
        <TabsContent value="stable">
          {recentStable.length ? (
            <ul className="rel-list">{recentStable.map(release => <StableRelease key={release.tag} release={release} />)}</ul>
          ) : <p className="rel-hint">No public release has been published yet.</p>}
        </TabsContent>
      </Tabs>
    </section>
  );
}

function ReleaseHeading({ release }: { release: DesktopRelease }) {
  return (
    <>
      <p className="rel-row-title rel-code">
        {release.htmlUrl ? <a href={release.htmlUrl} target="_blank" rel="noreferrer">{release.version}</a> : release.version}
      </p>
      <time className="rel-code" dateTime={release.publishedAt ?? undefined}>{releaseDate(release.publishedAt) ?? 'Date unknown'}</time>
      <Platforms platforms={release.platforms} />
    </>
  );
}

function PreviewBuild({ release }: { release: DesktopRelease }) {
  const summary = notesSummary(release.notes);
  return (
    <li className="rel-row rel-release">
      <ReleaseHeading release={release} />
      <p className="rel-row-note">
        {release.commitSha && <span className="rel-code">{release.commitSha.slice(0, 7)}</span>}
        {summary && <span>{summary}</span>}
        {release.author && <span className="rel-author">{release.author}</span>}
      </p>
    </li>
  );
}

function StableRelease({ release }: { release: DesktopRelease }) {
  return (
    <li className="rel-row rel-release">
      <ReleaseHeading release={release} />
      {release.notes.trim() && (
        <details className="rel-row-note">
          <summary>Release notes<span className="visually-hidden"> for {release.version}</span></summary>
          <p>{release.notes.trim()}</p>
        </details>
      )}
    </li>
  );
}
