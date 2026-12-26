import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  app, BrowserWindow, dialog, Menu, nativeTheme, protocol, session, shell, systemPreferences, WebContentsView,
} from 'electron';
import { browserLink, developmentOrigin, localPage, origin, replacedNavigation } from './electron/navigation.ts';
import { buildInfo } from './electron/build-info.ts';
import { channels } from './electron/channels.ts';
import { desktop } from './electron/native.ts';
import { prepareLegacyStorage } from './electron/legacy-storage.ts';
import { setWindowTheme } from './electron/window-theme.ts';
import { READER_ASSETS_FOLDER } from '../src/utils/reader-assets.ts';

declare const __PAPERTOK_CSP__: string;
const mac = process.platform === 'darwin';
const identity = channels[buildInfo.channel];
const development = !app.isPackaged && process.argv.includes('--dev');
const start = development ? developmentOrigin + '/feed' : origin + '/#/feed';
const preload = join(__dirname, 'electron-preload.cjs');
const customProfile = app.commandLine.getSwitchValue('user-data-dir');
const profile = customProfile ||
  join(app.getPath('appData'), app.isPackaged ? identity.id : 'PaperTok Development');
const chromium = join(profile, 'Chromium');
mkdirSync(chromium, { recursive: true, mode: 0o700 });
app.setPath('userData', profile);
app.setPath('sessionData', chromium);
// Windows groups taskbar windows and shortcuts by this ID.
if (process.platform === 'win32') app.setAppUserModelId(identity.id);
app.commandLine.appendSwitch('disk-cache-size', String(96 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(32 * 1024 * 1024));

protocol.registerSchemesAsPrivileged([{
  scheme: 'tauri',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, codeCache: true },
}]);

// The figures of a converted paper. Rust writes them here as each build is read. The files come
// from the paper's source, so one opened as a document can load nothing and run nothing.
const readerAssets = (headers: Record<string, string> = {}): Electron.ProtocolRoute => ({
  match: { host: 'localhost', path: `/${READER_ASSETS_FOLDER}/` },
  source: {
    type: 'directory',
    root: join(app.getPath('userData'), READER_ASSETS_FOLDER),
    index: '',
    headers: { 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', ...headers },
  },
});

function serveBundle() {
  protocol.registerSource('tauri', {
    routes: [readerAssets(), {
      match: { host: 'localhost' },
      source: {
        type: 'directory',
        root: join(app.getAppPath(), 'dist'),
        headers: { 'Content-Security-Policy': __PAPERTOK_CSP__, 'X-Content-Type-Options': 'nosniff' },
      },
    }],
  });
  // BrowserRouter restores the path before rendering. Keep subresources entirely
  // on Chromium's native file loader, including module workers and PDF.js fonts.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'], types: ['mainFrame'] }, ({ url }, respond) => {
    const target = new URL(url);
    if (!localPage(url, false)) return respond({ cancel: true });
    if (target.pathname === '/') return respond({});
    respond({ redirectURL: origin + '/#' + target.pathname + target.search + target.hash });
  });
}

// Serve only a blank document on the app's origin until the import has been resolved.
async function copyPreviousSettings(rows: [string, string][]) {
  const view = new WebContentsView({
    webPreferences: {
      preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
      additionalArguments: ['--import-webkit-storage'],
    },
  });
  const contents = view.webContents;
  const url = origin + '/import';
  const trusted = (event: Electron.IpcMainEvent) =>
    event.senderFrame === contents.mainFrame && event.senderFrame.url === url;
  let copied = false;
  contents.ipc.on('papertok:storage', event => {
    event.returnValue = trusted(event) ? rows : null;
  });
  contents.ipc.on('papertok:storage-result', (event, success) => {
    copied = trusted(event) && success === true;
    event.returnValue = copied;
  });
  protocol.handle('tauri', () => new Response('<!doctype html>', {
    headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" },
  }));
  try {
    await contents.loadURL(url);
    if (!copied) throw new Error('Could not copy WebKit storage.');
    contents.session.flushStorageData();
  } finally {
    protocol.unhandle('tauri');
    // Keep the offscreen view alive until the import has been flushed.
    view.webContents.close();
  }
}

async function importDecision(failure: 'import' | 'marker') {
  const prompt = failure === 'marker' ? {
    message: 'PaperTok could not save the import decision.',
    detail: 'Check the free space on your Mac and try again. PaperTok needs to save this decision before it can open.',
    buttons: ['Retry', 'Quit'],
  } : {
    message: 'PaperTok could not import your previous settings and drafts.',
    detail: 'Quit the previous app and try again. If you skip, PaperTok will never retry this import. '
      + 'Missing drafts will remain in the previous app. Check Settings → Agents before using an agent. '
      + 'Permissions you denied may be allowed.',
    buttons: ['Retry', 'Quit', 'Skip Permanently'],
  };
  const { response } = await dialog.showMessageBox({
    type: 'warning', defaultId: 0, cancelId: 1, ...prompt,
  });
  return response === 0 ? 'retry' : response === 2 ? 'skip' : 'quit';
}

async function startApp() {
  // The WebKit data belongs to the app Stable replaced. Preview starts with its own profile.
  if (mac && buildInfo.channel === 'stable' && !customProfile && app.isPackaged) {
    const ready = await prepareLegacyStorage(app.getPath('home'), chromium, copyPreviousSettings, importDecision);
    if (!ready) return app.quit();
  }
  // The development page has Vite's origin, so reading a figure's bytes needs CORS.
  if (development) protocol.registerSource('tauri', { routes: [readerAssets({ 'Access-Control-Allow-Origin': developmentOrigin })] });
  else serveBundle();
  const interval = mac && systemPreferences.getUserDefault('com.apple.mouse.doubleClickThreshold', 'double');
  const args = interval ? ['--double-click-ms=' + Math.ceil(interval * 1000)] : [];
  const window = new BrowserWindow({
    title: identity.name, width: 1140, height: 780, minWidth: 375, minHeight: 340,
    ...mac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 19 } } : { autoHideMenuBar: true },
    // An AppImage has no installed icon for the window manager to find.
    ...process.platform === 'linux' && { icon: join(app.getAppPath(), 'icon.png') },
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161d' : '#fbf8f0',
    webPreferences: {
      preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
      v8CacheOptions: 'bypassHeatCheck', additionalArguments: args,
    },
  });
  // The two apps can be open side by side, and the page's own title does not tell them apart.
  window.on('page-title-updated', event => event.preventDefault());
  const contents = window.webContents;
  const bridge = desktop(window, development);
  contents.ipc.handle('papertok:invoke', bridge.handle);
  const local = (url: string) => localPage(url, development);
  // The preload reads the same origin's preference before the document paints.
  contents.ipc.on('papertok:startup-theme', (event, theme) => {
    if (event.senderFrame === contents.mainFrame && local(event.senderFrame.url)
      && (theme === 'dark' || theme === 'light')) {
      window.setBackgroundColor(theme === 'dark' ? '#14161d' : '#fbf8f0');
      setWindowTheme(nativeTheme, process.platform, theme);
    }
    event.returnValue = null;
  });
  window.once('ready-to-show', () => window.show());
  contents.session.setPermissionRequestHandler((sender, permission, reply, details) => {
    reply(sender === contents && details.isMainFrame && local(sender.getURL()) && permission === 'clipboard-sanitized-write');
  });
  contents.session.setPermissionCheckHandler((sender, permission, _, details) =>
    sender === contents && details.isMainFrame && local(sender.getURL()) && permission === 'clipboard-sanitized-write');
  contents.session.on('will-download', (event, item, sender) => {
    const prefix = 'blob:' + (development ? developmentOrigin : origin) + '/';
    if (sender !== contents || !local(contents.getURL()) || !item.getURL().startsWith(prefix)) event.preventDefault();
  });
  contents.on('context-menu', (_, target) => {
    if (target.frame !== contents.mainFrame || !local(contents.getURL())) return;
    bridge.showEditMenu(target);
  });
  contents.setWindowOpenHandler(({ url }) => {
    const target = browserLink(url);
    if (target) void shell.openExternal(target).catch(console.error);
    return { action: 'deny' };
  });
  contents.on('will-navigate', event => { if (!local(event.url)) event.preventDefault(); });
  contents.on('will-redirect', event => { if (event.isMainFrame && !local(event.url)) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  // A blocked link also starts a navigation. Only a committed main-frame
  // document replaces the reader and releases its native session.
  contents.on('did-navigate', bridge.reset);
  async function loadPage() {
    try {
      await window.loadURL(start);
    } catch (error) {
      // A reload can take over before the first navigation has finished.
      if (window.isDestroyed()) return;
      if (replacedNavigation(error, contents, local)) return;
      throw error;
    }
  }
  contents.on('render-process-gone', (_, details) => {
    bridge.reset();
    if (details.reason !== 'clean-exit' && !window.isDestroyed()) {
      void dialog.showMessageBox(window, {
        type: 'error', message: 'PaperTok stopped displaying this page.', buttons: ['Reopen PaperTok', 'Quit'],
      }).then(({ response }) => {
        if (response === 0) return loadPage();
        app.quit();
      }).catch(console.error);
    }
  });
  const fullscreen = () => contents.send('papertok:fullscreen', window.isFullScreen());
  window.on('enter-full-screen', fullscreen);
  window.on('leave-full-screen', fullscreen);
  contents.on('dom-ready', fullscreen);
  window.once('closed', () => {
    bridge.reset();
    app.quit();
  });
  app.on('second-instance', (_, args) => {
    bridge.finishLogin(args);
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  // Keep plain Command and Control shortcuts available to the PDFs and citation map.
  // Control+Alt types characters such as @ on many keyboards, so other systems use Shift.
  const zoom = mac ? 'Ctrl+Cmd+' : 'Ctrl+Shift+';
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' as const }] : []), { role: 'fileMenu' }, { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'resetZoom', accelerator: zoom + '0' },
      { role: 'zoomIn', accelerator: zoom + '=' },
      { role: 'zoomOut', accelerator: zoom + '-' },
      { label: 'Zoom to 200%', accelerator: zoom + '2', click: () => BrowserWindow.getFocusedWindow()?.webContents.setZoomFactor(2) },
      { type: 'separator' }, { role: 'togglefullscreen' },
      ...(development ? [{ role: 'toggleDevTools' as const }] : []),
    ] },
    { role: 'windowMenu' },
  ]));
  return loadPage();
}

if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(startApp).catch((error: unknown) => {
  dialog.showErrorBox('PaperTok could not open', error instanceof Error ? error.message : String(error));
  app.quit();
});
