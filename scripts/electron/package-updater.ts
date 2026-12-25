import { AppImageUpdater, NsisUpdater, Provider, type ResolvedUpdateFileInfo, type UpdateInfo } from 'electron-updater';
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider.js';
import { feedError, parseManifest, releaseFile, UpdateError, type Release, type UpdateEngine, type UpdateFeed } from './update-feed.ts';

type Headers = Parameters<Provider<UpdateInfo>['setRequestHeaders']>[0];

const extension = () => process.platform === 'win32' ? 'exe' : 'AppImage';

/** Reads both channels through the same feed as macOS. The built-in providers cannot address the Worker's routes. */
export function feedProvider(feed: UpdateFeed, arch: string, onRelease: (release: Release) => void) {
  return class extends Provider<UpdateInfo> {
    constructor(_options: unknown, _updater: unknown, runtime: ProviderRuntimeOptions) {
      super(runtime);
    }

    // electron-updater tags every request with a permanent install identifier. PaperTok does not collect one.
    override setRequestHeaders(headers: Headers) {
      const sent = { ...headers };
      delete sent['x-user-staging-id'];
      super.setRequestHeaders(sent);
    }

    override async getLatestVersion() {
      const release = parseManifest(await this.httpRequest(new URL(feed.manifest)) ?? '');
      onRelease(release);
      const { version, releaseDate = '' } = release;
      const files = release.files.map(({ name, sha512, size }) => ({ url: name, sha512, size }));
      return { version, releaseDate, files, path: files[0].url, sha512: files[0].sha512 };
    }

    override resolveFiles(info: UpdateInfo): ResolvedUpdateFileInfo[] {
      const release = { version: info.version, files: info.files.map(({ url, sha512, size }) => ({ name: url, sha512, size })) };
      const { name, sha512, size } = releaseFile(release, extension(), arch);
      return [{ url: new URL(feed.asset(name)), info: { url: name, sha512, size } }];
    }
  };
}

function failure(error: unknown) {
  return error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
    ? feedError(error.statusCode) : error;
}

/** Windows (NSIS) and Linux (AppImage) updates. electron-updater checks each file's SHA-512 before it runs. */
export function packageUpdater(feed: UpdateFeed, arch: string): UpdateEngine {
  let latest: Release | undefined;
  const updater = new (process.platform === 'win32' ? NsisUpdater : AppImageUpdater)({
    provider: 'custom', updateProvider: feedProvider(feed, arch, release => { latest = release; }),
  });
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.disableWebInstaller = true;
  // The feeds only hold the newest release, so there is no older blockmap to compare with.
  updater.disableDifferentialDownload = true;
  return {
    async check(headers) {
      updater.requestHeaders = headers;
      const result = await updater.checkForUpdates().catch((error: unknown) => { throw failure(error); });
      if (!result) throw new UpdateError(`This copy of PaperTok cannot update itself. Use the ${process.platform === 'win32' ? 'installer' : 'AppImage'} from papertok.app.`);
      if (!result.isUpdateAvailable || !latest) return;
      // Do not offer a release that has nothing for this computer.
      releaseFile(latest, extension(), arch);
      return latest;
    },
    async download(headers, progress) {
      updater.requestHeaders = headers;
      const report = ({ percent }: { percent: number }) => progress(percent);
      updater.on('download-progress', report);
      try {
        await updater.downloadUpdate();
      } catch (error) {
        throw failure(error);
      } finally {
        updater.off('download-progress', report);
      }
    },
    install() {
      let failed: Error | undefined;
      const report = (error: Error) => { failed = error; };
      updater.on('error', report);
      updater.quitAndInstall(true, true);
      updater.off('error', report);
      // Otherwise it has already scheduled the quit.
      if (failed) throw failed;
    },
  };
}
