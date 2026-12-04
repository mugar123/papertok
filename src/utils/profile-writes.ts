import type { normalizeReadingPreferences } from './user-settings.ts';

// Per-area priorities, the feed mix and per-area reading levels were retired on
// 2026-11-24 (ENG-229). Saving interests removes what an account still holds;
// the Firestore rules keep accepting both keys for documents that have them.
export const RETIRED_INTEREST_SETTING_KEYS = ['interestMix', 'areaPreferences'] as const;

export function onboardingProfileWrite(
  preferences: string[],
  readingPreferences: ReturnType<typeof normalizeReadingPreferences> | null,
) {
  return {
    onboardingComplete: true,
    ...(readingPreferences ? { readingPreferences } : {}),
    preferences,
  };
}

export function interestPreferencesWrite(
  preferences: string[],
  deselectedPreferences: string[],
  addedPreferences: string[],
) {
  return {
    preferences,
    deselectedPreferences,
    addedPreferences,
  };
}
