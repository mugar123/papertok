import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import semver from 'semver';
import { build, createServer } from 'vite';
import { channels, desktopChannel } from './electron/channels.ts';
import { verifyManifest } from './electron/mac-updater.ts';

// Installed Mac apps accept updates signed with this key's private half and nothing else.
const macUpdateKey = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAPbjk9QjV/sG16C7TeY99QADlx/5bs/CkgJR8XvP17e0=
-----END PUBLIC KEY-----
`;

const require = createRequire(import.meta.url);
const { values: options } = parseArgs({
  options: { dev: { type: 'boolean', default: false }, dir: { type: 'boolean', default: false }, channel: { type: 'string' } },
});
const dev = options.dev;
const mac = process.platform === 'darwin';
const channel = desktopChannel(options.channel ?? process.env.PAPERTOK_CHANNEL);
const identity = channels[channel];
const apiBase = process.env.VITE_PAPER_API_BASE_URL || 'https://api.papertok.app';
// Vite bundles the main process first. Its production default would disable React Refresh in the dev server.
if (dev) process.env.NODE_ENV = 'development';

function targetArch() {
  if (dev) {
    return execFileSync(require('electron'), ['-p', 'process.arch'], {
      encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    }).trim();
  }
  return mac ? process.env.PAPERTOK_MAC_ARCH ?? process.arch : process.arch;
}

const arch = targetArch();
if (arch !== 'x64' && arch !== 'arm64' && !(mac && !dev && arch === 'universal')) {
  throw new Error('PaperTok builds for arm64 and x64. Set PAPERTOK_MAC_ARCH to arm64, x64, or universal.');
}

const manifest = ['--manifest-path', 'src-tauri/Cargo.toml'];
const run = (binary: string, args: string[], env?: NodeJS.ProcessEnv) =>
  execFileSync(binary, args, { stdio: 'inherit', env: { ...process.env, ...env } });

function cargoEnv(): NodeJS.ProcessEnv {
  const { PAPERTOK_CARGO_TARGET_DIR: target, PAPERTOK_FIREBASE_PLIST: plist, PAPERTOK_SIGN_IDENTITY: signed, CI } = process.env;
  const env: NodeJS.ProcessEnv = target ? { CARGO_TARGET_DIR: target } : {};
  // Only the Mac app signs in with the Apple key in this file.
  if (!plist && (!mac || (CI && !signed))) {
    env.PAPERTOK_ALLOW_NO_FIREBASE_PLIST = '1';
    if (mac) console.warn('PAPERTOK_FIREBASE_PLIST is not set: Google and GitHub sign-in will not work in this build.');
  }
  return env;
}

function native(directory: string) {
  const env = cargoEnv();
  const cargo: { target_directory: string; packages: { version: string }[] } = JSON.parse(
    execFileSync('cargo', ['metadata', ...manifest, '--format-version', '1', '--no-deps', '--locked'], {
      encoding: 'utf8', env: { ...process.env, ...env },
    }),
  );
  const destination = join(directory, 'papertok.node');
  const profile = dev ? 'debug' : 'release';
  const compile = (...target: string[]) =>
    run('cargo', ['build', ...manifest, '--locked', ...target, ...dev ? [] : ['--release']], env);
  if (mac) {
    const libraries: string[] = [];
    mkdirSync(cargo.target_directory, { recursive: true });
    // Cargo releases its lock before we can copy the library from the shared target.
    const lock = openSync(join(cargo.target_directory, '.papertok-macos-package.lock'), 'a');
    try {
      execFileSync('python3', ['-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX)'], {
        stdio: ['ignore', 'inherit', 'inherit', lock],
      });
      for (const cpu of arch === 'universal' ? ['arm64', 'x64'] : [arch]) {
        const target = cpu === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
        compile('--target', target);
        const library = arch === 'universal' ? join(directory, cpu + '.dylib') : destination;
        copyFileSync(join(cargo.target_directory, target, profile, 'libpapertok_desktop.dylib'), library);
        libraries.push(library);
      }
    } finally {
      closeSync(lock);
    }
    if (arch === 'universal') run('lipo', ['-create', ...libraries, '-output', destination]);
  } else {
    compile();
    const library = process.platform === 'win32' ? 'papertok_desktop.dll' : 'libpapertok_desktop.so';
    copyFileSync(join(cargo.target_directory, profile, library), destination);
  }
  // Preserve the Cargo artefact for debugging. Keep exported Node-API symbols in the packaged copy.
  if (!dev && process.platform !== 'win32') run('strip', [mac ? '-x' : '--strip-unneeded', destination]);
  return cargo.packages[0].version;
}

function securityPolicy(html: string) {
  const scripts = html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi);
  const hashes = Array.from(scripts, ([, body]) => body && "'sha256-" + createHash('sha256').update(body).digest('base64') + "'").filter(Boolean);
  return [
    "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval' " + hashes.join(' '),
    "style-src 'self' 'unsafe-inline'", "img-src 'self' https: data: blob:", "media-src 'self' https: blob:",
    "font-src 'self' data: blob:", "connect-src 'self' https: wss: blob:", "frame-src 'self' blob:",
    "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; ');
}

/** The web app owns this public key. Reading it keeps a second copy out of the desktop sources. */
function firebaseApiKey() {
  const key = /apiKey:\s*"([\w-]+)"/.exec(readFileSync('src/services/firebase.ts', 'utf8'))?.[1];
  if (!key) throw new Error('Could not find the public Firebase key in src/services/firebase.ts.');
  return key;
}

const commitSha = () => process.env.PAPERTOK_COMMIT_SHA
  || execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();

async function bundle(stage: string, version: string) {
  const dist = join(stage, 'dist');
  if (!dev) {
    const vite = join(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
    // The page and the updater must talk to the same Worker.
    run(process.execPath, [vite, 'build', '--outDir', dist], { VITE_PAPER_API_BASE_URL: apiBase });
    rmSync(join(dist, 'og'), { recursive: true, force: true });
  }
  copyFileSync(join('src-tauri', 'icons', identity.icon + '.png'), join(stage, 'icon.png'));
  // electron-updater names its cache folder after the package, so the two apps need different names.
  const name = identity.name.toLowerCase().replace(' ', '-');
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    // Linux desktops match windows to the launcher by desktopName.
    name, desktopName: name + '.desktop', productName: identity.name, version, main: 'electron-main.cjs',
    description: 'A feed and reader for scientific papers', author: 'PaperTok', homepage: 'https://papertok.app',
  }));
  const csp = dev ? '' : securityPolicy(readFileSync(join(dist, 'index.html'), 'utf8'));
  const define = Object.fromEntries(Object.entries({
    __PAPERTOK_CSP__: csp, __PAPERTOK_CHANNEL__: channel, __PAPERTOK_VERSION__: version,
    __PAPERTOK_COMMIT_SHA__: commitSha(), __PAPERTOK_API_BASE__: apiBase,
    __PAPERTOK_MAC_UPDATE_PUBKEY__: macUpdateKey, __PAPERTOK_FIREBASE_API_KEY__: firebaseApiKey(),
  }).map(([name, value]) => [name, JSON.stringify(value)]));
  for (const entry of ['main', 'preload']) {
    await build({
      configFile: false, publicDir: false, define,
      // The staged app has no node_modules, so its dependencies must be inside the bundle.
      ssr: { noExternal: true, external: ['electron'] },
      build: {
        outDir: stage, emptyOutDir: false, target: 'node24', minify: !dev, ssr: resolve('scripts/electron-' + entry + '.ts'),
        rolldownOptions: {
          external: ['electron'],
          output: { format: 'cjs', entryFileNames: '[name].cjs', chunkFileNames: '[name].cjs' },
        },
      },
    });
  }
}

async function develop(stage: string) {
  const server = await createServer({ server: { host: '127.0.0.1', port: 5173, strictPort: true } });
  await server.listen();
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const electron: string = require('electron');
    const child = spawn(electron, [stage, '--dev'], { env, stdio: 'inherit' });
    const [exit] = await once(child, 'exit');
    process.exitCode = exit ?? 1;
  } finally {
    await server.close();
  }
}

function signUpdateManifest(output: string) {
  const file = join(output, identity.manifest + '-mac.yml');
  const secret = process.env.PAPERTOK_UPDATE_ED25519_PRIVATE_KEY;
  if (!secret) {
    console.warn('PAPERTOK_UPDATE_ED25519_PRIVATE_KEY is not set: installed Mac apps will refuse ' + file + '.');
    return;
  }
  // CI secrets often keep the line breaks of a PEM key as \n.
  const pem = secret.includes('BEGIN') ? secret.replaceAll('\\n', '\n') : readFileSync(secret, 'utf8');
  const contents = readFileSync(file);
  const signature = sign(null, contents, createPrivateKey(pem)).toString('base64');
  try {
    verifyManifest(contents, signature, macUpdateKey);
  } catch {
    throw new Error('PAPERTOK_UPDATE_ED25519_PRIVATE_KEY does not match the public key in the app.');
  }
  writeFileSync(file + '.sig', signature + '\n');
  console.log(file + '.sig');
}

function packageApp(root: string, stage: string, version: string) {
  const output = join('dist-desktop', channel);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  writeFileSync(join('dist-desktop', '.gitignore'), '*\n');
  const platform = { darwin: '--mac', win32: '--win', linux: '--linux' }[process.platform as 'darwin' | 'win32' | 'linux'];
  run(process.execPath, [
    require.resolve('electron-builder/cli.js'), '--config', 'electron-builder.config.mjs',
    platform, '--' + arch, '--publish', 'never', ...options.dir ? ['--dir'] : [],
  ], {
    PAPERTOK_CHANNEL: channel, PAPERTOK_VERSION: version, PAPERTOK_BUILD_ROOT: root, PAPERTOK_STAGE_DIR: stage,
    VITE_PAPER_API_BASE_URL: apiBase,
  });
  if (mac && !options.dir) signUpdateManifest(output);
  console.log(resolve(output));
}

const root = mkdtempSync(join(tmpdir(), 'papertok-electron-build-'));
const stage = join(root, 'app');
try {
  mkdirSync(stage);
  const version = process.env.PAPERTOK_VERSION || undefined;
  if (version && semver.valid(version) !== version) throw new Error('PAPERTOK_VERSION must be a version such as 0.2.0 or 0.2.0-preview.3.');
  const crate = native(dev ? stage : root);
  await bundle(stage, version ?? crate);
  if (dev) await develop(stage);
  else packageApp(root, stage, version ?? crate);
} finally {
  rmSync(root, { force: true, recursive: true });
}
