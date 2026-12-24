import type { DesktopBridge, DesktopPlatform } from '../types/desktop.d.ts';

declare const paperTokDesktop: DesktopBridge;

export function isDesktop() {
  return typeof paperTokDesktop !== 'undefined';
}

export function desktopPlatform(): DesktopPlatform | null {
  return isDesktop() ? (paperTokDesktop.platform ?? 'macos') : null;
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
