import { BrowserWindow, dialog, session } from 'electron';
import { loginPage, replacedNavigation } from './navigation.ts';

interface Login {
  window: BrowserWindow;
  uid: string;
  attempt: number;
}

export function overleaf(onCancel: (uid: string) => void) {
  let current: Login | undefined;

  function close(attempt = current?.attempt) {
    if (!current || attempt !== current.attempt) return;
    const { window } = current;
    current = undefined;
    window.destroy();
  }

  function open(uid: string, attempt: number) {
    if (current?.uid === uid && current.attempt === attempt) {
      current.window.restore();
      current.window.focus();
      return;
    }
    close();
    // A previous attempt can still be clearing its cookies when another account signs in.
    const isolated = session.fromPartition('overleaf-' + attempt, { cache: false });
    isolated.setPermissionCheckHandler(() => false);
    isolated.setPermissionRequestHandler((_, __, reply) => reply(false));
    const window = new BrowserWindow({
      width: 900, height: 720, title: 'Sign in to Overleaf',
      webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    current = { window, uid, attempt };
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => { if (!loginPage(event.url)) event.preventDefault(); });
    contents.on('will-redirect', event => {
      if (event.isMainFrame && !loginPage(event.url)) event.preventDefault();
    });
    const denyDownload = (event: Electron.Event) => event.preventDefault();
    isolated.on('will-download', denyDownload);
    window.once('closed', () => {
      isolated.removeListener('will-download', denyDownload);
      void isolated.clearStorageData().catch(console.error);
      if (current?.window === window) {
        current = undefined;
        onCancel(uid);
      }
    });
    void window.loadURL('https://www.overleaf.com/login').catch((error: unknown) => {
      if (current?.window !== window || replacedNavigation(error, contents, loginPage)) return;
      window.destroy();
      void dialog.showMessageBox({
        type: 'error', message: 'Overleaf could not open.', detail: 'Check your connection and try signing in again.',
      }).catch(console.error);
    });
  }

  async function candidate(uid: unknown) {
    const login = current;
    if (!login || login.uid !== uid) return;
    const contents = login.window.webContents;
    const url = URL.parse(contents.getURL());
    if (url?.origin !== 'https://www.overleaf.com' || !url.pathname.startsWith('/project')) return;
    const cookies = await contents.session.cookies.get({ url: url.href });
    if (current !== login) return;
    return { attempt: login.attempt, cookies: cookies.map(({ name, value, domain }) => ({ name, value, domain })) };
  }

  function active(): Pick<Login, 'uid' | 'attempt'> | undefined {
    return current;
  }

  return { open, close, candidate, active };
}
