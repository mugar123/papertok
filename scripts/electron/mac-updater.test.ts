import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { installedApp, macUpdater, stagedApp, swapScript, verifiedDownload, verifyManifest } from './mac-updater.ts';
import { newerVersion, updateFeed } from './update-feed.ts';

const macOnly = { skip: process.platform !== 'darwin' && 'needs the macOS signing tools' };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const signed = (text: string) => sign(null, Buffer.from(text), privateKey).toString('base64');
const sha512 = (data: Uint8Array | string) => createHash('sha512').update(data).digest('base64');

function folder(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'papertok-updater-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function appBundle(directory: string, name: string, id: string, version: string) {
  const app = join(directory, name + '.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', name), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>${name}</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`);
  execFileSync('codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' });
  return app;
}

test('only the exact manifest signed by the release key is accepted', () => {
  const manifest = 'version: 0.2.0\n';
  const signature = signed(manifest);
  assert.doesNotThrow(() => verifyManifest(Buffer.from(manifest), signature + '\n', publicPem));
  assert.throws(() => verifyManifest(Buffer.from('version: 0.3.0\n'), signature, publicPem), /could not verify/);
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.throws(() => verifyManifest(Buffer.from(manifest), signature, other), /could not verify/);
  for (const invalid of ['', 'not a signature', signature.slice(0, 40), signed('version: 0.1.0\n')]) {
    assert.throws(() => verifyManifest(Buffer.from(manifest), invalid, publicPem), /could not verify/);
  }
});

test('a download must match its checksum and size', async () => {
  async function receive(chunks: string[], expected: { sha512: string; size?: number }) {
    const progress: number[] = [];
    async function* body() { for (const chunk of chunks) yield await Promise.resolve(Buffer.from(chunk)); }
    const saved: Uint8Array[] = [];
    for await (const chunk of verifiedDownload(body(), expected, bytes => progress.push(bytes))) saved.push(chunk);
    return { text: Buffer.concat(saved).toString(), progress };
  }
  const expected = { sha512: sha512('PaperTok'), size: 8 };
  assert.deepEqual(await receive(['Paper', 'Tok'], expected), { text: 'PaperTok', progress: [5, 8] });
  await assert.rejects(receive(['Paper', 'Tik'], expected), /damaged/);
  await assert.rejects(receive(['Paper'], expected), /damaged/);
  await assert.rejects(receive(['PaperTok', ' and more'], expected), /damaged/);
});

test('an update is newer only by SemVer precedence', () => {
  for (const [candidate, current] of [
    ['0.2.0', '0.1.23'], ['0.10.0', '0.9.9'], ['0.2.0', '0.2.0-preview.9'],
    ['0.2.0-preview.10', '0.2.0-preview.9'], ['0.2.0-preview.1', '0.1.23'],
  ]) {
    assert.equal(newerVersion(candidate, current), true, candidate + ' over ' + current);
    assert.equal(newerVersion(current, candidate), false, current + ' over ' + candidate);
  }
  assert.equal(newerVersion('0.2.0', '0.2.0'), false);
});

test('the app must be somewhere it can be replaced', macOnly, async t => {
  const root = folder(t);
  const app = join(root, 'PaperTok.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  assert.equal(await installedApp(join(app, 'Contents', 'MacOS', 'PaperTok')), app);
  for (const fixed of [
    '/Volumes/PaperTok/PaperTok.app/Contents/MacOS/PaperTok',
    '/private/var/folders/x/AppTranslocation/1/d/PaperTok.app/Contents/MacOS/PaperTok',
    '/usr/local/bin/node',
  ]) await assert.rejects(installedApp(fixed), /Applications folder/);
});

test('the extracted app must be intact and belong to this channel', macOnly, async t => {
  const root = folder(t);
  const app = appBundle(root, 'PaperTok', 'app.papertok.desktop', '0.2.0');
  assert.equal(await stagedApp(root, 'app.papertok.desktop'), app);
  await assert.rejects(stagedApp(root, 'app.papertok.desktop.preview'), /different PaperTok app/);
  writeFileSync(join(app, 'Contents', 'MacOS', 'PaperTok'), '#!/bin/sh\necho changed\n');
  await assert.rejects(stagedApp(root, 'app.papertok.desktop'));
});

test('an update goes from the signed manifest to a verified app', macOnly, async t => {
  const root = folder(t);
  const temp = join(root, 'temp');
  mkdirSync(temp);
  const installed = appBundle(root, 'PaperTok', 'app.papertok.desktop', '0.1.23');
  const next = join(root, 'next');
  mkdirSync(next);
  const archive = join(root, 'update.zip');
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', appBundle(next, 'PaperTok', 'app.papertok.desktop', '0.2.0'), archive]);
  const zip = readFileSync(archive);
  const feed = updateFeed('stable', 'darwin', 'arm64', '');
  const name = 'PaperTok-0.2.0-mac-arm64.zip';
  const manifest = `version: 0.2.0\nfiles:\n  - url: ${name}\n    sha512: ${sha512(zip)}\n    size: ${zip.length}\n`;
  const served = new Map<string, Uint8Array | string>([
    [feed.manifest, manifest], [feed.signature, signed(manifest)], [feed.asset(name), zip],
  ]);
  const updater = (version: string) => macUpdater({
    feed, version, arch: 'arm64', bundleId: 'app.papertok.desktop', publicKey: publicPem, temp,
    executable: join(installed, 'Contents', 'MacOS', 'PaperTok'), quit: () => assert.fail('must not quit'),
    fetch: url => {
      const body = served.get(url);
      return Promise.resolve(body === undefined ? new Response(null, { status: 404 }) : new Response(Buffer.from(body)));
    },
  });

  assert.equal(await updater('0.2.0').check({}), undefined);
  const engine = updater('0.1.23');
  assert.equal((await engine.check({}))?.version, '0.2.0');
  const progress: number[] = [];
  await engine.download({}, percent => progress.push(percent));
  assert.equal(progress.at(-1), 100);
  const [work] = readdirSync(temp);
  assert.deepEqual(readdirSync(join(temp, work, 'staged')), ['PaperTok.app']);

  // Nothing of a rejected archive may stay on disk.
  rmSync(join(temp, work), { recursive: true });
  served.set(feed.asset(name), Buffer.from(zip).fill(0, 10, 20));
  await assert.rejects(engine.download({}, () => undefined), /damaged/);
  assert.deepEqual(readdirSync(temp), []);

  served.set(feed.manifest, manifest.replace('0.2.0', '0.9.0'));
  await assert.rejects(updater('0.1.23').check({}), /could not verify/);
  served.set(feed.manifest, manifest);
  served.delete(feed.signature);
  await assert.rejects(updater('0.1.23').check({}), /not available/);
});

test('the swap waits for the app to quit and keeps the previous one if it fails', { skip: process.platform === 'win32' && 'needs bash' }, async t => {
  const root = folder(t);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const opened = join(root, 'opened');
  writeFileSync(join(bin, 'open'), `#!/bin/bash\nprintf '%s ' "$@" >> '${opened}'\necho >> '${opened}'\n`, { mode: 0o755 });
  const script = join(root, 'swap.sh');
  writeFileSync(script, swapScript());
  const env = { PATH: bin + ':/usr/bin:/bin' };
  // The quote and space would break a script that did not quote its arguments.
  const target = join(root, "Nico's Apps", 'PaperTok.app');
  const work = join(root, 'work');
  const staged = join(work, 'staged', 'PaperTok.app');
  const put = (app: string, version: string) => {
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'version'), version);
  };
  const current = () => readFileSync(join(target, 'version'), 'utf8');

  put(target, 'old');
  put(staged, 'new');
  const running = spawn('sleep', ['1']);
  const swap = spawn('/bin/bash', [script, String(running.pid), staged, target, work], { env, stdio: 'ignore' });
  await new Promise(done => setTimeout(done, 400));
  assert.equal(current(), 'old');
  const [status] = await once(swap, 'exit');
  assert.equal(status, 0);
  assert.equal(current(), 'new');
  assert.deepEqual(readdirSync(join(root, "Nico's Apps")), ['PaperTok.app']);
  assert.equal(readFileSync(opened, 'utf8'), '-n ' + target + ' \n');
  assert.equal(existsSync(work), false);

  // The second rename fails after the installed app has already been set aside.
  put(staged, 'newer');
  writeFileSync(join(bin, 'mv'), `#!/bin/bash\n[[ $1 == *.new ]] && exit 1\nexec /bin/mv "$@"\n`);
  chmodSync(join(bin, 'mv'), 0o755);
  const gone = spawnSync('true').pid;
  assert.equal(spawnSync('/bin/bash', [script, String(gone), staged, target, work], { env }).status, 1);
  assert.equal(current(), 'new');
  assert.deepEqual(readdirSync(join(root, "Nico's Apps")), ['PaperTok.app']);
  assert.equal(readFileSync(opened, 'utf8').trim().split('\n').length, 2);
});
