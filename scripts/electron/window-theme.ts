import type { NativeTheme } from 'electron';

/**
 * Windows and Linux draw the title bar, so it has to be told the reader's theme or it follows
 * the system's. macOS hides its title bar and keeps following the system.
 * Returns whether the value was a theme, on every platform.
 */
export function setWindowTheme(target: Pick<NativeTheme, 'themeSource'>, platform: NodeJS.Platform, theme: unknown): boolean {
  if (theme !== 'light' && theme !== 'dark' && theme !== 'system') return false;
  if (platform !== 'darwin') target.themeSource = theme;
  return true;
}
