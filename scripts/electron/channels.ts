import type { DesktopChannel } from '../../src/types/desktop.d.ts';

interface ChannelIdentity {
  name: string;
  id: string;
  /** Base name in src-tauri/icons. */
  icon: string;
  /** Base name of the update manifests electron-builder writes. */
  manifest: string;
}

// Installed apps are found by these values. Changing one strands its readers' data and updates.
export const channels: Record<DesktopChannel, ChannelIdentity> = {
  stable: { name: 'PaperTok', id: 'app.papertok.desktop', icon: 'icon', manifest: 'latest' },
  preview: { name: 'PaperTok Preview', id: 'app.papertok.desktop.preview', icon: 'icon-preview', manifest: 'preview' },
};

export function desktopChannel(value: string | undefined): DesktopChannel {
  if (value === 'stable' || value === 'preview') return value;
  if (!value) return 'preview';
  throw new Error('The desktop channel must be stable or preview.');
}
