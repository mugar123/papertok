import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import type { DesktopUpdaterState } from '../../src/types/desktop.d.ts';
import { feedError, feedHeaders, parseManifest, releaseFile, updateFeed, type Release, type UpdateEngine } from './update-feed.ts';
import { desktopUpdater } from './updater.ts';

// electron-updater loads the electron package, which downloads its binary unless it is told where to find one.
process.env.ELECTRON_OVERRIDE_DIST_PATH ??= '.';
const { feedProvider, packageUpdater } = await import('./package-updater.ts');

const sha512 = Buffer.alloc(64, 7).toString('base64');
const files = ['PaperTok-0.2.0-mac-arm64.zip', 'PaperTok-0.2.0-mac-x64.zip', 'PaperTok-0.2.0-mac-arm64.dmg', 'PaperTok-0.2.0-linux-x86_64.AppImage'];
const manifest = [
  'version: 0.2.0', 'files:', ...files.map(name => `  - url: ${name}\n    sha512: ${sha512}\n    size: 10`),
  `path: ${files[0]}`, `sha512: ${sha512}`, "releaseDate: '2026-12-23T10:00:00.000Z'", 'releaseNotes: Faster reader', '',
].join('\n');

test('Stable reads the Worker public stable feed and Preview reads the Worker private feed', () => {
  const stableWorker = 'https://api.example/desktop/stable/';
  const stable = (platform: NodeJS.Platform, arch = 'x64') => updateFeed('stable', platform, arch, 'https://api.example');
  assert.equal(stable('darwin').manifest, stableWorker + 'manifest/mac');
  assert.equal(stable('darwin').signature, stableWorker + 'manifest/mac-sig');
  assert.equal(stable('win32').manifest, stableWorker + 'manifest/win');
  assert.equal(stable('linux').manifest, stableWorker + 'manifest/linux');
  assert.equal(stable('linux', 'arm64').manifest, stableWorker + 'manifest/linux-arm64');
  assert.equal(stable('darwin').asset('PaperTok.zip'), stableWorker + 'download/PaperTok.zip');

  const worker = 'https://api.example/desktop/preview/';
  const preview = (platform: NodeJS.Platform) => updateFeed('preview', platform, 'x64', 'https://api.example/');
  assert.equal(preview('darwin').manifest, worker + 'manifest/mac');
  assert.equal(preview('darwin').signature, worker + 'manifest/mac-sig');
  assert.equal(preview('win32').manifest, worker + 'manifest/win');
  assert.equal(preview('linux').manifest, worker + 'manifest/linux');
  assert.equal(preview('linux').asset('../secret'), worker + 'download/..%2Fsecret');
  assert.throws(() => updateFeed('stable', 'freebsd', 'x64', ''), /cannot update itself/);
});

test('only Preview sends the session, and it needs one', () => {
  assert.deepEqual(feedHeaders('preview', 'token'), { Authorization: 'Bearer token' });
  assert.deepEqual(feedHeaders('stable', 'token'), {});
  for (const missing of [undefined, null, '', 4]) assert.throws(() => feedHeaders('preview', missing), /Sign in/);
});

test('a manifest is validated and its files stay in the feed', () => {
  const release = parseManifest(manifest);
  assert.equal(release.releaseDate, '2026-12-23T10:00:00.000Z');
  assert.equal(release.releaseNotes, 'Faster reader');
  assert.deepEqual(release.files[0], { name: files[0], sha512, size: 10 });
  const elsewhere = parseManifest(manifest.replace(files[0], 'https://elsewhere.example/x/' + files[0]));
  assert.equal(elsewhere.files[0].name, files[0]);
  for (const invalid of [
    '', 'version: 0.2.0', manifest.replace('0.2.0', 'latest'), manifest.replace(sha512, 'c2hvcnQ='),
    manifest.replace('url: ' + files[0], 'url: ..'),
  ]) assert.throws(() => parseManifest(invalid));
});

test('a computer only gets a build for its own CPU', () => {
  const release = parseManifest(manifest);
  assert.equal(releaseFile(release, 'zip', 'arm64').name, files[0]);
  assert.equal(releaseFile(release, 'zip', 'x64').name, files[1]);
  assert.equal(releaseFile(release, 'AppImage', 'x64').name, files[3]);
  assert.throws(() => releaseFile(release, 'AppImage', 'arm64'), /no build for this computer/);
  const universal = parseManifest(manifest.replaceAll('mac-arm64', 'mac-universal').replace('mac-x64', 'mac-other'));
  assert.equal(releaseFile(universal, 'zip', 'x64').name, 'PaperTok-0.2.0-mac-universal.zip');
});

test('the Windows and Linux feed sends the session but no install identifier', async () => {
  const requests: { path?: unknown; headers?: unknown }[] = [];
  let found: Release | undefined;
  const FeedProvider = feedProvider(updateFeed('preview', 'linux', 'x64', 'https://api.example'), 'x64', release => { found = release; });
  const executor = {
    request(options: { path?: unknown; headers?: unknown }) {
      requests.push({ path: options.path, headers: options.headers });
      return Promise.resolve(manifest);
    },
  };
  const runtime = { platform: 'linux', isUseMultipleRangeRequest: false, executor };
  const provider = new FeedProvider({}, {}, runtime as never);
  provider.setRequestHeaders({ Authorization: 'Bearer token', 'x-user-staging-id': 'permanent' });
  assert.equal((await provider.getLatestVersion()).version, '0.2.0');
  assert.equal(found?.version, '0.2.0');
  assert.deepEqual(requests, [{ path: '/desktop/preview/manifest/linux', headers: { Authorization: 'Bearer token' } }]);
});

test('a copy that cannot update itself names the download for its system', async t => {
  const require = createRequire(import.meta.url);
  require('electron');
  const electron = require.cache[require.resolve('electron')]!;
  const original: unknown = electron.exports;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const appImage = process.env.APPIMAGE;
  t.after(() => {
    electron.exports = original;
    Object.defineProperty(process, 'platform', platform);
    if (appImage !== undefined) process.env.APPIMAGE = appImage;
  });
  // electron-updater reports no result for an unpackaged app, or on Linux for one outside an AppImage.
  electron.exports = { app: { isPackaged: false, getVersion: () => '0.1.0' } };
  delete process.env.APPIMAGE;
  for (const [name, message] of [
    ['win32', 'This copy of PaperTok cannot update itself. Use the installer from papertok.app.'],
    ['linux', 'This copy of PaperTok cannot update itself. Use the AppImage from papertok.app.'],
  ] as const) {
    Object.defineProperty(process, 'platform', { ...platform, value: name });
    const engine = packageUpdater(updateFeed('stable', name, 'x64', 'https://api.example'), 'x64');
    await assert.rejects(engine.check({}), { message });
  }
});

function setup(engine: Partial<UpdateEngine>, channel: 'stable' | 'preview' = 'preview') {
  const states: DesktopUpdaterState[] = [];
  let loads = 0;
  const updater = desktopUpdater({
    channel, version: '0.1.23', notify: state => states.push(state),
    load: () => {
      loads++;
      return Promise.resolve({
        check: () => Promise.resolve({ version: '0.2.0', files: [], releaseNotes: 'Faster reader' }),
        download: () => Promise.resolve(), install: () => undefined, ...engine,
      });
    },
  });
  return { updater, states, statuses: () => states.map(state => state.status), loads: () => loads };
}

test('an update is found, downloaded with progress and installed', async () => {
  let installs = 0;
  const seen: Record<string, string>[] = [];
  const { updater, states, statuses } = setup({
    download(headers, progress) {
      seen.push(headers);
      for (const percent of [0.2, 40.1, 40.9, 40, 100]) progress(percent);
      return Promise.resolve();
    },
    install() { installs++; },
  });
  assert.deepEqual(updater.status(), { channel: 'preview', currentVersion: '0.1.23', status: 'idle' });
  assert.equal((await updater.install()).status, 'idle');
  const available = await updater.check('token');
  assert.equal(available.status, 'available');
  assert.equal(available.availableVersion, '0.2.0');
  const done = await updater.download('fresh token');
  assert.equal(done.status, 'downloaded');
  assert.equal(done.releaseNotes, 'Faster reader');
  assert.deepEqual(seen, [{ Authorization: 'Bearer fresh token' }]);
  assert.deepEqual(states.map(state => state.progressPercent).filter(percent => percent !== undefined), [0, 40, 100, 100]);
  // A later check must not discard a finished download.
  assert.equal((await updater.check('token')).status, 'downloaded');
  assert.equal((await updater.install()).status, 'installing');
  assert.equal(installs, 1);
  assert.deepEqual(new Set(statuses()), new Set(['checking', 'available', 'downloading', 'downloaded', 'installing']));
});

test('Preview explains a missing session and refused access without contacting the feed', async () => {
  const signedOut = setup({});
  const state = await signedOut.updater.check();
  assert.equal(state.status, 'error');
  assert.match(state.error ?? '', /Sign in/);
  assert.equal(signedOut.loads(), 0);
  assert.equal((await setup({}, 'stable').updater.check()).status, 'available');
  const refused = setup({ check: () => Promise.reject(feedError(403)) });
  assert.match((await refused.updater.check('token')).error ?? '', /does not have access/);
});

test('failures are described, stay retryable and never repeat internal details', async t => {
  t.mock.method(console, 'error', () => undefined);
  let attempts = 0;
  let checks = 0;
  const { updater } = setup({
    check: () => { checks++; return Promise.resolve({ version: '0.2.0', files: [] }); },
    download: () => attempts++ ? Promise.resolve() : Promise.reject(new Error('ECONNRESET /private/path')),
    install: () => Promise.reject(new Error('EPERM')),
  });
  await updater.check('token');
  const failed = await updater.download('token');
  assert.equal(failed.status, 'error');
  assert.equal(failed.availableVersion, '0.2.0');
  assert.doesNotMatch(failed.error ?? '', /ECONNRESET|private/);
  assert.equal((await updater.download('token')).status, 'downloaded');
  assert.equal(checks, 2);
  assert.match((await updater.install()).error ?? '', /could not install/);
});

test('simultaneous requests share one operation', async () => {
  let checks = 0;
  let downloads = 0;
  const { updater } = setup({
    check: async () => { checks++; await new Promise(setImmediate); return { version: '0.2.0', files: [] }; },
    download: async () => { downloads++; await new Promise(setImmediate); },
  });
  const states = await Promise.all([updater.check('token'), updater.check('token'), updater.download('token'), updater.download('token')]);
  assert.deepEqual(states.map(state => state.status), ['available', 'available', 'downloaded', 'downloaded']);
  assert.deepEqual([checks, downloads], [1, 1]);
  const upToDate = setup({ check: () => Promise.resolve(undefined) });
  assert.equal((await upToDate.updater.download('token')).status, 'not-available');
});
