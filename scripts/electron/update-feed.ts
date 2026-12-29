import { JSON_SCHEMA, load } from 'js-yaml';
import semver from 'semver';
import type { DesktopChannel } from '../../src/types/desktop.d.ts';

/** Its message is written for the reader. Any other failure gets a general one. */
export class UpdateError extends Error {}

interface UpdateFile {
  name: string;
  sha512: string;
  size?: number;
}

export interface Release {
  version: string;
  files: UpdateFile[];
  releaseDate?: string;
  releaseNotes?: string;
}

/** Installs the updates of one platform. Every call carries the headers its feed requires. */
export interface UpdateEngine {
  /** The published release, only when it is newer than the running app. */
  check(headers: Record<string, string>): Promise<Release | undefined>;
  download(headers: Record<string, string>, progress: (percent: number) => void): Promise<void>;
  install(): void | Promise<void>;
}

export type UpdateFeed = ReturnType<typeof updateFeed>;

export function updateFeed(channel: DesktopChannel, platform: NodeJS.Platform, arch: string, apiBase: string) {
  if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux') {
    throw new UpdateError('PaperTok cannot update itself on this system.');
  }
  const base = apiBase.replace(/\/+$/, '');
  const manifestPlatform = { darwin: 'mac', win32: 'win', linux: arch === 'x64' ? 'linux' : `linux-${arch}` }[platform];
  if (channel === 'preview') {
    const feed = base + '/desktop/preview/';
    return {
      manifest: feed + 'manifest/' + { darwin: 'mac', win32: 'win', linux: 'linux' }[platform],
      signature: feed + 'manifest/mac-sig',
      asset: (name: string) => feed + 'download/' + encodeURIComponent(name),
    };
  }
  // Stable reads through the Worker's public /desktop/stable/ endpoints so web
  // v* GitHub releases marked Latest never hide desktop-v* installers.
  const feed = base + '/desktop/stable/';
  return {
    manifest: feed + 'manifest/' + manifestPlatform,
    signature: feed + 'manifest/mac-sig',
    asset: (name: string) => feed + 'download/' + encodeURIComponent(name),
  };
}

/** Only the private Preview feed receives the reader's session. GitHub never does. */
export function feedHeaders(channel: DesktopChannel, authToken: unknown): Record<string, string> {
  if (channel === 'stable') return {};
  if (typeof authToken !== 'string' || !authToken) {
    throw new UpdateError('Sign in to PaperTok to get Preview updates.');
  }
  return { Authorization: 'Bearer ' + authToken };
}

export function feedError(status: number) {
  if (status === 401) return new UpdateError('Your PaperTok session has expired. Sign in again to get updates.');
  if (status === 403) return new UpdateError('This account does not have access to PaperTok Preview updates.');
  if (status === 404) return new UpdateError('This update is not available right now. Try again later.');
  return new UpdateError('The update server is not responding correctly (error ' + status + '). Try again later.');
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function updateFile(value: unknown): UpdateFile {
  if (!record(value) || typeof value.url !== 'string' || typeof value.sha512 !== 'string') {
    throw new Error('Invalid file in the update manifest.');
  }
  // Files always come from the channel's own feed, whatever address the manifest gives.
  const name = value.url.split('/').pop() ?? '';
  if (!/^[A-Za-z0-9][\w.+-]*$/.test(name)) throw new Error('Invalid file name in the update manifest.');
  if (Buffer.from(value.sha512, 'base64').length !== 64) throw new Error('Invalid checksum in the update manifest.');
  return {
    name, sha512: value.sha512,
    size: typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size > 0 ? value.size : undefined,
  };
}

export function parseManifest(text: string): Release {
  // This schema leaves dates as the strings the reader's page expects.
  const manifest = load(text, { schema: JSON_SCHEMA });
  if (!record(manifest) || typeof manifest.version !== 'string' || !semver.valid(manifest.version)) {
    throw new Error('Invalid version in the update manifest.');
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length) throw new Error('The update manifest has no files.');
  return {
    version: manifest.version,
    files: manifest.files.map(updateFile),
    releaseDate: typeof manifest.releaseDate === 'string' ? manifest.releaseDate : undefined,
    releaseNotes: typeof manifest.releaseNotes === 'string' ? manifest.releaseNotes : undefined,
  };
}

export function newerVersion(candidate: string, current: string) {
  return semver.gt(candidate, current);
}

/** The file for this computer. A build for another CPU must never be installed. */
export function releaseFile(release: Release, extension: string, arch: string) {
  // AppImage names spell x64 as x86_64.
  for (const cpu of arch === 'x64' ? ['x64', 'x86_64', 'universal'] : [arch, 'universal']) {
    const file = release.files.find(({ name }) => name.endsWith('-' + cpu + '.' + extension));
    if (file) return file;
  }
  throw new UpdateError('PaperTok ' + release.version + ' has no build for this computer yet.');
}
