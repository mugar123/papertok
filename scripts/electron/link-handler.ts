import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { desktopEntry } from './oauth-login.ts';

/**
 * Sends the sign-in callback to this app. Both channels share the registered address,
 * so each claims it when its own sign-in starts.
 */
export async function claimLinks(name: string, id: string, scheme: string) {
  const appImage = process.env.APPIMAGE;
  if (process.platform === 'linux' && appImage) {
    const directory = join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'applications');
    const file = id + '.login.desktop';
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, file), desktopEntry(name, appImage, scheme));
    await promisify(execFile)('xdg-mime', ['default', file, 'x-scheme-handler/' + scheme]);
    return;
  }
  const claimed = app.isPackaged ? app.setAsDefaultProtocolClient(scheme)
    : app.setAsDefaultProtocolClient(scheme, process.execPath, [app.getAppPath()]);
  if (!claimed) throw new Error('Could not register the PaperTok sign-in link.');
}
