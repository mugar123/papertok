import type { DesktopChannel, DesktopUpdaterState } from '../../src/types/desktop.d.ts';
import { feedHeaders, UpdateError, type UpdateEngine } from './update-feed.ts';

interface UpdaterOptions {
  channel: DesktopChannel;
  version: string;
  /** Loads the platform's engine the first time it is needed. */
  load: () => Promise<UpdateEngine>;
  notify: (state: DesktopUpdaterState) => void;
}

export function desktopUpdater({ channel, version, load, notify }: UpdaterOptions) {
  const base = { channel, currentVersion: version };
  let state: DesktopUpdaterState = { ...base, status: 'idle' };
  let engine: UpdateEngine | undefined;
  let running: Promise<DesktopUpdaterState> | undefined;

  function set(next: Omit<DesktopUpdaterState, keyof typeof base>) {
    state = { ...base, ...next };
    notify(state);
    return state;
  }

  function release() {
    const { availableVersion, releaseDate, releaseNotes } = state;
    return { availableVersion, releaseDate, releaseNotes };
  }

  function fail(error: unknown, message: string) {
    if (!(error instanceof UpdateError)) console.error(error);
    return set({ ...release(), status: 'error', error: error instanceof UpdateError ? error.message : message });
  }

  async function look(authToken: unknown) {
    set({ status: 'checking' });
    try {
      const headers = feedHeaders(channel, authToken);
      engine ??= await load();
      const found = await engine.check(headers);
      if (!found) return set({ status: 'not-available' });
      const { version: availableVersion, releaseDate, releaseNotes } = found;
      return set({ status: 'available', availableVersion, releaseDate, releaseNotes });
    } catch (error) {
      return fail(error, 'PaperTok could not check for updates. Check your connection and try again.');
    }
  }

  async function fetchUpdate(authToken: unknown) {
    // A failed download can mean its release was replaced, so read the feed again first.
    if (state.status !== 'available') await look(authToken);
    if (state.status !== 'available' || !engine) return state;
    const found = release();
    let progressPercent = 0;
    set({ ...found, status: 'downloading', progressPercent });
    try {
      await engine.download(feedHeaders(channel, authToken), percent => {
        const whole = Math.min(100, Math.floor(percent));
        if (whole <= progressPercent) return;
        progressPercent = whole;
        set({ ...found, status: 'downloading', progressPercent });
      });
      return set({ ...found, status: 'downloaded', progressPercent: 100 });
    } catch (error) {
      return fail(error, 'PaperTok could not download the update. Check your connection and try again.');
    }
  }

  // One operation at a time. A second request gets the result of the one under way.
  function run(operation: () => Promise<DesktopUpdaterState>) {
    if (state.status === 'downloaded' || state.status === 'installing') return Promise.resolve(state);
    running ??= operation().finally(() => { running = undefined; });
    return running;
  }

  return {
    status: () => state,
    check: (authToken?: unknown) => run(() => look(authToken)),
    async download(authToken?: unknown) {
      // The page can ask to download while the check it started is still running.
      if (state.status === 'checking') await running;
      return run(() => fetchUpdate(authToken));
    },
    async install() {
      if (state.status !== 'downloaded' || !engine) return state;
      set({ ...release(), status: 'installing' });
      try {
        await engine.install();
        return state;
      } catch (error) {
        return fail(error, 'PaperTok could not install the update. Download it again.');
      }
    },
  };
}
