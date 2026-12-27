import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app, nativeTheme, net, shell, type BrowserWindow } from 'electron';
import type { DesktopAppInfo, DesktopChannel, DesktopReply, KeyboardEdit } from '../../src/types/desktop.d.ts';
import { buildInfo } from './build-info.ts';
import { channels } from './channels.ts';
import { claimLinks } from './link-handler.ts';
import { macUpdater } from './mac-updater.ts';
import { browserLink, localPage } from './navigation.ts';
import { callbackScheme, oauthLogin } from './oauth-login.ts';
import { overleaf } from './overleaf.ts';
import { editMenu } from './edit-menu.ts';
import { readerPrinter } from './reader-print.ts';
import { nativeSession, type NativeModule } from './native-session.ts';
import { updateFeed, UpdateError } from './update-feed.ts';
import { desktopUpdater } from './updater.ts';
import { setWindowTheme } from './window-theme.ts';

type Notification = { name: string; payload: unknown };
type Bindings = {
  Desktop: new (path: string, notify: (event: Notification) => void, channel: DesktopChannel) => NativeModule;
};

const { channel, version, commitSha } = buildInfo;
const identity = channels[channel];

async function updateEngine() {
  if (!app.isPackaged) throw new UpdateError('Only an installed copy of PaperTok can update itself.');
  const feed = updateFeed(channel, process.platform, process.arch, buildInfo.apiBase);
  if (process.platform !== 'darwin') {
    // Loaded here because macOS never uses it.
    const { packageUpdater } = await import('./package-updater.ts');
    return packageUpdater(feed, process.arch);
  }
  return macUpdater({
    feed, version, arch: process.arch, bundleId: identity.id, publicKey: buildInfo.macUpdateKey,
    executable: process.execPath, temp: app.getPath('temp'),
    fetch: (url, init) => net.fetch(url, init), quit: () => app.quit(),
  });
}

export function desktop(window: BrowserWindow, development: boolean) {
  const page = window.webContents;
  const login = overleaf(cancelLogin);
  const session = nativeSession(load, login);
  const printer = readerPrinter();
  const edits = editMenu(page);
  const updater = desktopUpdater({
    channel, version, load: updateEngine, notify: payload => notify({ name: 'desktop-updater-state', payload }),
  });
  const browserLogin = oauthLogin(buildInfo.firebaseApiKey, async url => {
    await claimLinks(identity.name, identity.id, callbackScheme);
    await shell.openExternal(url);
  });
  window.on('blur', edits.reset);

  function showEditMenu(target: Parameters<typeof edits.open>[0]) {
    const payload = edits.open(target);
    if (payload) notify({ name: 'desktop-edit-menu', payload });
  }

  page.ipc.on('papertok:edit-keys', (event, field: KeyboardEdit) => {
    if (event.senderFrame !== page.mainFrame || !localPage(page.getURL(), development)) return;
    // Keep the clipboard private until the reader actually chooses Paste.
    showEditMenu({
      isEditable: field.editable, formControlType: field.secret ? 'input-password' : 'input-text',
      editFlags: { ...field, canPaste: field.editable },
      mediaType: 'none', hasImageContents: false, x: 0, y: 0, misspelledWord: '', dictionarySuggestions: [],
    });
  });

  function cancelLogin(uid: string) {
    void session.invoke('editor_overleaf_cancel_login', { uid }).catch(console.error);
  }

  function notify({ name, payload }: Notification) {
    if (name === 'overleaf-closed' && typeof payload === 'number') {
      login.close(payload);
      return;
    }
    if (!page.isDestroyed() && localPage(page.getURL(), development)) page.send('papertok:event', name, payload);
  }

  function load() {
    const file = join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'papertok.node');
    const { Desktop }: Bindings = createRequire(__filename)(file);
    return new Desktop(app.getPath('userData'), notify, channel);
  }

  async function invoke(command: string, args: Record<string, unknown>, stream?: string): Promise<DesktopReply> {
    if (command === 'desktop_edit') return { value: edits.choose(args.ticket, args.index) };
    if (command === 'open_browser_link') {
      const url = typeof args.href === 'string' && browserLink(args.href);
      if (!url) throw new Error('Unsupported link');
      await shell.openExternal(url);
      return { value: null };
    }
    if (command === 'request_attention') {
      if (window.isFocused()) return { value: null };
      if (process.platform === 'darwin') app.dock?.bounce('informational');
      else window.flashFrame(true);
      return { value: null };
    }
    if (command === 'desktop_theme') {
      if (!setWindowTheme(nativeTheme, process.platform, args.theme)) throw new Error('Unsupported theme');
      return { value: null };
    }
    if (command === 'desktop_app_info') {
      const { platform, arch } = process;
      return { value: { channel, version, commitSha, platform, arch, packaged: app.isPackaged } satisfies DesktopAppInfo };
    }
    if (command === 'desktop_updater_status') return { value: updater.status() };
    if (command === 'desktop_updater_check') return { value: await updater.check(args.authToken) };
    if (command === 'desktop_updater_download') return { value: await updater.download(args.authToken) };
    if (command === 'desktop_updater_install') return { value: await updater.install() };
    // macOS has its own sign-in session, in src-tauri/src/provider.rs.
    if (command === 'desktop_provider' && process.platform !== 'darwin') return browserLogin.start(args.provider);
    if (command === 'reader_print_pdf') return { value: await printer.print(args.html) };
    if (command === 'editor_set_account') printer.reset();
    return session.invoke(command, args, stream);
  }

  return {
    showEditMenu,
    finishLogin: browserLogin.receive,
    handle(event: Electron.IpcMainInvokeEvent, command: string, args: Record<string, unknown>, stream?: string) {
      if (event.sender !== page || event.senderFrame !== page.mainFrame || !localPage(page.getURL(), development)) {
        throw new Error('Only the local PaperTok window can use desktop commands');
      }
      if (typeof command !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Invalid desktop request');
      }
      return invoke(command, args, stream);
    },
    reset() {
      edits.reset();
      printer.reset();
      browserLogin.cancel();
      session.reset();
    },
  };
}
