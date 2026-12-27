import type { OrcidWorkDecision } from '../../src/services/orcid-work-decisions-service.ts';

// Synthetic decisions for the profile's desktop menu tests.
export async function readOrcidWorkDecisions() {
  return { mine: ['openalex:W408'], notMine: ['openalex:W409'] };
}

export const decisions: Array<[string, string, OrcidWorkDecision | null]> = [];

export async function saveOrcidWorkDecision(uid: string, _connection: string, keys: string[], choice: OrcidWorkDecision | null) {
  decisions.push([uid, keys[0], choice]);
}
