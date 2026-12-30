import type { normalizeReadingPreferences } from './user-settings.ts';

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
