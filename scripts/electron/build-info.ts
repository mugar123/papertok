import type { DesktopChannel } from '../../src/types/desktop.d.ts';

// scripts/build-desktop.ts replaces these names when it bundles the main process.
declare const __PAPERTOK_CHANNEL__: DesktopChannel;
declare const __PAPERTOK_VERSION__: string;
declare const __PAPERTOK_COMMIT_SHA__: string;
declare const __PAPERTOK_API_BASE__: string;
declare const __PAPERTOK_MAC_UPDATE_PUBKEY__: string;
declare const __PAPERTOK_FIREBASE_API_KEY__: string;

export const buildInfo = {
  channel: __PAPERTOK_CHANNEL__,
  version: __PAPERTOK_VERSION__,
  commitSha: __PAPERTOK_COMMIT_SHA__,
  apiBase: __PAPERTOK_API_BASE__,
  macUpdateKey: __PAPERTOK_MAC_UPDATE_PUBKEY__,
  firebaseApiKey: __PAPERTOK_FIREBASE_API_KEY__,
};
