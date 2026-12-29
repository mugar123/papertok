import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { channels, desktopChannel } from './scripts/electron/channels.ts';

// Run through scripts/build-desktop.ts, which stages the app and sets these variables.
const { PAPERTOK_BUILD_ROOT: root, PAPERTOK_STAGE_DIR: stage, PAPERTOK_SIGN_IDENTITY: signer } = process.env;
if (!root || !stage) throw new Error('Package PaperTok with node scripts/build-desktop.ts.');

const channel = desktopChannel(process.env.PAPERTOK_CHANNEL);
const { name, id, icon, manifest } = channels[channel];
const file = name.replace(' ', '-');
const icons = resolve('src-tauri/icons', icon);

// The minimum system and the sign-in callback stay in the Info.plist that Rust's sign-in also relies on.
const infoPlist = process.platform === 'darwin'
  ? JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', 'src-tauri/Info.plist'], { encoding: 'utf8' })) : {};

async function afterPack({ appOutDir, electronPlatformName: platform, packager }) {
  // A universal Mac app is packed once for each CPU and then merged. Only the merged app is finished here.
  if (appOutDir.endsWith('-temp')) return;
  const executable = platform === 'darwin' ? packager.appInfo.productFilename + '.app'
    : platform === 'win32' ? packager.appInfo.productFilename + '.exe' : packager.executableName;
  const app = join(appOutDir, executable);
  await flipFuses(app, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });
  // Changing the fuses breaks Electron's own signature, and Apple silicon runs nothing unsigned.
  if (platform === 'darwin' && !signer) {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  }
}

export default {
  appId: id,
  productName: name,
  electronVersion: JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version,
  directories: { app: stage, output: 'dist-desktop/' + channel, buildResources: 'src-tauri/icons' },
  files: ['**/*'],
  extraResources: [{ from: join(root, 'papertok.node'), to: 'papertok.node' }],
  asar: true,
  // The staged app is already bundled. Without this, electron-builder finds no node_modules
  // there, takes the web app's from this checkout and adds all of them to the package.
  beforeBuild: () => false,
  afterPack,
  publish: channel === 'stable'
    ? { provider: 'github', owner: 'mugar123', repo: 'papertok', channel: manifest }
    : { provider: 'generic', url: process.env.VITE_PAPER_API_BASE_URL + '/desktop/preview/download', channel: manifest },
  mac: {
    target: ['dmg', 'zip'],
    icon: icons + '.icns',
    // electron-builder finds the certificate type itself and rejects a name that includes it.
    identity: signer?.replace('Developer ID Application: ', '') || null,
    forceCodeSigning: Boolean(signer),
    darkModeSupport: true,
    extendInfo: infoPlist,
    minimumSystemVersion: infoPlist.LSMinimumSystemVersion,
    x64ArchFiles: '**/papertok.node',
    artifactName: file + '-${version}-mac-${arch}.${ext}',
  },
  dmg: {
    background: 'src-tauri/installer/dmg-background.tiff',
    window: { width: 660, height: 400 },
    iconSize: 128,
    contents: [{ x: 180, y: 232 }, { x: 480, y: 232, type: 'link', path: '/Applications' }],
    writeUpdateInfo: false,
  },
  win: {
    target: ['nsis'],
    icon: icons + '.ico',
    // The release workflow signs the finished installer, so this build may have no certificate itself.
    verifyUpdateCodeSignature: process.env.PAPERTOK_WIN_SIGNED === '1',
    artifactName: file + '-${version}-win-${arch}.${ext}',
  },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true, differentialPackage: false },
  linux: {
    target: ['AppImage'],
    icon: icons + '.png',
    category: 'Science',
    syncDesktopName: true,
    executableName: file.toLowerCase(),
    artifactName: file + '-${version}-linux-${arch}.${ext}',
  },
};
