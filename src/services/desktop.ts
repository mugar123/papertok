import type { DesktopBridge, DesktopPlatform } from '../types/desktop.d.ts';

declare const paperTokDesktop: DesktopBridge;

export function isDesktop() {
  return typeof paperTokDesktop !== 'undefined';
}

export function desktopPlatform(): DesktopPlatform | null {
  return isDesktop() ? (paperTokDesktop.platform ?? 'macos') : null;
}

/** True when running inside the Windows or Linux desktop app (never on macOS or web). */
function isNonMacDesktop() {
  const platform = desktopPlatform();
  return platform === 'windows' || platform === 'linux';
}

/** How UI copy names the local machine ("this Mac" on macOS, "this computer" on Windows/Linux). */
export function thisComputer() {
  return isNonMacDesktop() ? 'this computer' : 'this Mac';
}

/** How UI copy names the reader's machine ("your Mac" on macOS, "your computer" on Windows/Linux). */
export function yourComputer() {
  return isNonMacDesktop() ? 'your computer' : 'your Mac';
}

/** How UI copy names the system file manager ("Finder" on macOS, "File Explorer" on Windows, "file manager" on Linux). */
export function fileManagerName() {
  const platform = desktopPlatform();
  if (platform === 'windows') return 'File Explorer';
  if (platform === 'linux') return 'file manager';
  return 'Finder';
}

/** "Show in Finder" / "Show in File Explorer" / "Show in file manager". */
export function showInFileManagerLabel() {
  return `Show in ${fileManagerName()}`;
}

/** "Show project in Finder" / "Show project in File Explorer" / "Show project in file manager". */
export function showProjectInFileManagerLabel() {
  return `Show project in ${fileManagerName()}`;
}

/** "Trash" on macOS/Linux, "Recycle Bin" on Windows. */
export function trashName() {
  return desktopPlatform() === 'windows' ? 'Recycle Bin' : 'Trash';
}

/** Formats a macOS shortcut hint like "⇧⌘P" or "⌘↩" for the active desktop OS. */
export function desktopShortcut(macKeys: string) {
  if (!isNonMacDesktop()) return macKeys;
  const parts: string[] = [];
  let rest = macKeys;
  if (rest.includes('⌃')) { parts.push('Ctrl'); rest = rest.replaceAll('⌃', ''); }
  if (rest.includes('⌘')) { if (!parts.includes('Ctrl')) parts.push('Ctrl'); rest = rest.replaceAll('⌘', ''); }
  if (rest.includes('⌥')) { parts.push('Alt'); rest = rest.replaceAll('⌥', ''); }
  if (rest.includes('⇧')) { parts.push('Shift'); rest = rest.replaceAll('⇧', ''); }
  rest = rest.trim()
    .replaceAll('↩', 'Enter')
    .replaceAll('↵', 'Enter')
    .replaceAll('−', '-');
  if (rest) parts.push(rest);
  return parts.join('+');
}

export function desktopZoomFactor() {
  return isDesktop() ? paperTokDesktop.zoomFactor() : 1;
}

export async function invoke<T>(
  command: string,
  args: Record<string, unknown> = {},
  onEvent?: (message: unknown) => void,
): Promise<T> {
  const reply = await paperTokDesktop.invoke<T>(command, args, onEvent);
  if ('error' in reply) throw reply.error;
  return reply.value;
}

export async function listen<T>(event: string, callback: (event: { payload: T }) => void) {
  return paperTokDesktop.listen(event, payload => callback({ payload: payload as T }));
}
