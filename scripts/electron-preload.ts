import { contextBridge, ipcRenderer, webFrame } from 'electron';
import type { DesktopBridge, DesktopReply, KeyboardEdit } from '../src/types/desktop.d.ts';
import { searchCommandMenuTarget } from '../src/components/search/search-command-menu.ts';
import { readStoredTheme } from '../src/utils/theme.ts';
import { copyStorage } from './electron/copy-storage.ts';

const listeners = new Map<string, Set<(payload: unknown) => void>>();

function listen(event: string, callback: (payload: unknown) => void) {
  const group = listeners.get(event) ?? new Set();
  group.add(callback);
  listeners.set(event, group);
  return () => {
    group.delete(callback);
    if (!group.size) listeners.delete(event);
  };
}

ipcRenderer.on('papertok:event', (_, name: string, payload: unknown) => {
  for (const receive of listeners.get(name) ?? []) receive(payload);
});

const bridge: DesktopBridge = {
  platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux',
  zoomFactor: () => webFrame.getZoomFactor(),
  async invoke<T>(command: string, args: Record<string, unknown>, onEvent?: (message: unknown) => void) {
    if (command !== 'agent_start_turn') return ipcRenderer.invoke('papertok:invoke', command, args);
    if (!onEvent) throw new Error('Missing turn listener');
    const stream = 'turn:' + crypto.randomUUID();
    const stop = listen(stream, payload => {
      if (payload && typeof payload === 'object' && 'type' in payload &&
        (payload.type === 'completed' || payload.type === 'failed')) stop();
      onEvent(payload);
    });
    try {
      const result: DesktopReply<T> = await ipcRenderer.invoke('papertok:invoke', command, args, stream);
      if ('error' in result) stop();
      return result;
    } catch (error) {
      stop();
      throw error;
    }
  },
  listen,
};

if (process.isMainFrame && process.argv.includes('--import-webkit-storage')) {
  if (location.protocol === 'tauri:' && location.host === 'localhost') {
    const settings: [string, string][] | null = ipcRenderer.sendSync('papertok:storage');
    if (settings) {
      try {
        copyStorage(settings, localStorage);
        ipcRenderer.sendSync('papertok:storage-result', true);
      } catch {
        ipcRenderer.sendSync('papertok:storage-result', false);
      }
    }
  }
} else if (process.isMainFrame) {
  const theme = readStoredTheme();
  if (theme) ipcRenderer.sendSync('papertok:startup-theme', theme);
  contextBridge.exposeInMainWorld('paperTokDesktop', bridge);
  // On macOS Shift+F10 does not produce Chromium's context-menu event.
  if (process.platform === 'darwin') window.addEventListener('keydown', event => {
    if (!event.isTrusted || event.repeat || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
    const field = event.target;
    if (!(field instanceof HTMLElement) || field !== document.activeElement) return;
    if (searchCommandMenuTarget(field)) return;
    const input = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
    if (!field.isContentEditable && (!input || !field.matches('textarea, input:is([type=text], [type=search], [type=password], [type=number], [type=tel], [type=email], [type=url], :not([type]))'))) return;
    event.preventDefault();
    ipcRenderer.send('papertok:edit-keys', {
      secret: field instanceof HTMLInputElement && field.type === 'password',
      editable: !input || !field.readOnly,
      canUndo: document.queryCommandEnabled('undo'),
      canRedo: document.queryCommandEnabled('redo'),
      canCut: document.queryCommandEnabled('cut'),
      canCopy: document.queryCommandEnabled('copy'),
      canSelectAll: document.queryCommandEnabled('selectAll'),
    } satisfies KeyboardEdit);
  }, true);
  const interval = process.argv.find(item => item.startsWith('--double-click-ms='));
  if (interval) contextBridge.exposeInMainWorld('__PAPERTOK_DOUBLE_CLICK_MS__', Number(interval.split('=')[1]));
  ipcRenderer.on('papertok:fullscreen', (_, fullscreen: boolean) => {
    document.documentElement.toggleAttribute('data-window-fullscreen', fullscreen);
  });
}
