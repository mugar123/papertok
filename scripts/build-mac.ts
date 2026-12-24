import { execFileSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sign } from '@electron/osx-sign';
import { channels, desktopChannel } from './electron/channels.ts';

if (process.platform !== 'darwin') throw new Error('Build the Mac app on macOS.');

const build = (option: string) => execFileSync(process.execPath, ['scripts/build-desktop.ts', option], { stdio: 'inherit' });

if (process.argv[2] === '--sign') {
  const identity = process.env.PAPERTOK_SIGN_IDENTITY;
  if (!identity) throw new Error('Missing Developer ID Application identity.');
  await sign({ app: process.argv[3], identity, platform: 'darwin', type: 'distribution' });
} else if (process.argv[2] === '--dev') {
  build('--dev');
} else {
  build('--dir');
  const channel = desktopChannel(process.env.PAPERTOK_CHANNEL);
  const { name } = channels[channel];
  const arch = process.env.PAPERTOK_MAC_ARCH ?? process.arch;
  // src-tauri/installer/package.sh makes its disk image from this folder.
  const output = resolve('src-tauri/target/electron', name + '-darwin-' + arch);
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const app = join(output, name + '.app');
  renameSync(join('dist-desktop', channel, arch === 'x64' ? 'mac' : 'mac-' + arch, name + '.app'), app);
  console.log(app);
}
