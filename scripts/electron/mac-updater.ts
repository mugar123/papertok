import { execFile, spawn } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import {
  feedError, newerVersion, parseManifest, releaseFile, UpdateError, type Release, type UpdateEngine, type UpdateFeed,
} from './update-feed.ts';

const run = promisify(execFile);
const manifestLimit = 256 * 1024;
const stalled = 60_000;

/** A missing, malformed or foreign signature all mean the same: this manifest is not ours. */
export function verifyManifest(manifest: Uint8Array, signature: string, publicKey: string | readonly string[]) {
  const bytes = Buffer.from(signature.trim(), 'base64');
  const keys: readonly string[] = typeof publicKey === 'string'
    ? publicKey.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g) ?? [publicKey]
    : publicKey;
  if (bytes.length !== 64 || !keys.some(key => verify(null, manifest, key, bytes))) {
    throw new UpdateError('PaperTok could not verify this update, so it was not installed.');
  }
}

/**
 * Passes a download through while checking it against the signed manifest.
 * It ends with an error unless every byte matches.
 */
export async function* verifiedDownload(
  body: AsyncIterable<Uint8Array>, expected: { sha512: string; size?: number }, received: (bytes: number) => void,
) {
  const damaged = () => new UpdateError('The downloaded update is damaged. Download it again.');
  const hash = createHash('sha512');
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    // Stop here rather than let a wrong file fill the disk.
    if (expected.size && bytes > expected.size) throw damaged();
    hash.update(chunk);
    received(bytes);
    yield chunk;
  }
  if (hash.digest('base64') !== expected.sha512) throw damaged();
}

/** The .app this process runs from, if macOS lets it be replaced. */
export async function installedApp(executable: string) {
  const target = resolve(executable, '../../..');
  // macOS runs a quarantined app from a read-only copy until the reader moves it.
  if (!target.endsWith('.app') || target.includes('/AppTranslocation/') || target.startsWith('/Volumes/')) {
    throw new UpdateError('Move PaperTok to your Applications folder and open it from there to update it.');
  }
  try {
    await access(dirname(target), constants.W_OK);
    await access(target, constants.W_OK);
  } catch {
    throw new UpdateError('PaperTok does not have permission to replace itself in ' + dirname(target) + '.');
  }
  return target;
}

/** Checks the extracted app and returns its path. */
export async function stagedApp(directory: string, bundleId: string) {
  const apps = (await readdir(directory)).filter(name => name.endsWith('.app'));
  if (apps.length !== 1) throw new Error('Expected one app in the update.');
  const app = join(directory, apps[0]);
  // Fails when nothing is quarantined, which is the usual case.
  await run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', app]).catch(() => undefined);
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const { stdout } = await run('/usr/bin/plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist'),
  ]);
  // The same key signs both channels, so a valid signature does not prove this is the right app.
  if (stdout.trim() !== bundleId) throw new UpdateError('This update is for a different PaperTok app.');
  return app;
}

/**
 * Replaces the app once it has quit: `swap.sh <pid> <staged app> <installed app> <work directory>`.
 * The new app is first moved next to the old one, so both renames stay on one volume.
 * Any failure puts the previous app back. It is reopened either way.
 */
export function swapScript() {
  return `#!/bin/bash
pid=$1 staged=$2 target=$3 work=$4
previous="$target.prev" incoming="$target.new"

# A closing app can take a while to stop its agents. Never replace one that is still running.
for ((i = 0; i < 600; i++)); do
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.2
done
if kill -0 "$pid" 2>/dev/null; then rm -rf "$work"; exit 1; fi

result=1
rm -rf "$incoming"
if [ -d "$target" ] && mv "$staged" "$incoming" && rm -rf "$previous" && mv "$target" "$previous"; then
  if mv "$incoming" "$target"; then
    rm -rf "$previous"
    result=0
  else
    rm -rf "$target"
    mv "$previous" "$target"
  fi
fi
rm -rf "$incoming"
open -n "$target"
rm -rf "$work"
exit $result
`;
}

interface MacUpdaterOptions {
  feed: UpdateFeed;
  version: string;
  arch: string;
  bundleId: string;
  publicKey: string;
  executable: string;
  temp: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  quit: () => void;
}

/**
 * Updates an app without a Developer ID, which Squirrel.Mac refuses to do.
 * The Ed25519 signature covers the manifest, and the manifest covers the archive.
 */
export function macUpdater(options: MacUpdaterOptions): UpdateEngine {
  const { feed, version, arch, bundleId, publicKey, executable, temp, fetch, quit } = options;
  let latest: Release | undefined;
  let ready: { app: string; work: string } | undefined;

  function request(url: string, headers: Record<string, string>, signal: AbortSignal) {
    // GitHub redirects to its file host. A request carrying the reader's session must stay with the Worker.
    return fetch(url, { headers, signal, cache: 'no-store', redirect: headers.Authorization ? 'error' : 'follow' });
  }

  async function read(url: string, headers: Record<string, string>) {
    const response = await request(url, headers, AbortSignal.timeout(30_000));
    if (!response.ok) throw feedError(response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > manifestLimit) throw new Error('The update manifest is too large.');
    return bytes;
  }

  async function save(url: string, headers: Record<string, string>, file: string, expected: { sha512: string; size?: number }, progress: (percent: number) => void) {
    const controller = new AbortController();
    const expire = () => controller.abort(new Error('The update download stalled.'));
    let timer = setTimeout(expire, stalled);
    try {
      const response = await request(url, headers, controller.signal);
      if (!response.ok || !response.body) throw feedError(response.status);
      const total = expected.size ?? Number(response.headers.get('content-length'));
      await pipeline(verifiedDownload(response.body, expected, bytes => {
        clearTimeout(timer);
        timer = setTimeout(expire, stalled);
        if (total) progress(bytes / total * 100);
      }), createWriteStream(file, { mode: 0o600 }), { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async check(headers) {
      const manifest = await read(feed.manifest, headers);
      const signature = await read(feed.signature, headers);
      verifyManifest(manifest, Buffer.from(signature).toString('utf8'), publicKey);
      const release = parseManifest(Buffer.from(manifest).toString('utf8'));
      latest = newerVersion(release.version, version) ? release : undefined;
      // Do not offer a release that has nothing for this computer.
      if (latest) releaseFile(latest, 'zip', arch);
      return latest;
    },
    async download(headers, progress) {
      if (!latest) throw new Error('Check for updates first.');
      const file = releaseFile(latest, 'zip', arch);
      // Better to find out before a download of more than 100 MB.
      await installedApp(executable);
      const work = await mkdtemp(join(temp, 'papertok-update-'));
      try {
        const archive = join(work, file.name);
        const staging = join(work, 'staged');
        await mkdir(staging);
        await save(feed.asset(file.name), headers, archive, file, progress);
        await run('/usr/bin/ditto', ['-x', '-k', archive, staging]);
        await rm(archive);
        ready = { app: await stagedApp(staging, bundleId), work };
      } catch (error) {
        await rm(work, { recursive: true, force: true });
        throw error;
      }
    },
    async install() {
      if (!ready) throw new Error('Download the update first.');
      const target = await installedApp(executable);
      const script = join(ready.work, 'swap.sh');
      await writeFile(script, swapScript(), { mode: 0o700 });
      const child = spawn('/bin/bash', [script, String(process.pid), ready.app, target, ready.work], {
        detached: true, stdio: 'ignore', cwd: '/', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      });
      await new Promise<void>((started, failed) => {
        child.once('spawn', started);
        child.once('error', failed);
      });
      child.unref();
      quit();
    },
  };
}
