/**
 * `utils/interaction-profile-loader.ts` with the profile load a test chooses
 * (`renderFeed({ profile })`). The test Firestore refuses every read, so
 * without a choice the load fails, as the real one does there.
 */
import type { ProfileLoadResult } from '../../src/utils/interaction-profile-loader.ts';
import { loadInteractionProfile as realLoad } from '../../src/utils/interaction-profile-loader.ts';

export * from '../../src/utils/interaction-profile-loader.ts';

export const profileLoads: { next: (() => Promise<ProfileLoadResult>) | null } = { next: null };

export function loadInteractionProfile(options: Parameters<typeof realLoad>[0]) {
  return profileLoads.next ? profileLoads.next() : realLoad(options);
}
