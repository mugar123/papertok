import type { PaperInstitution } from '../models/paper.ts';
import { isVerifiedFollowId, normalizeFollowId } from './following.ts';

// Resolve explicit ID pairs before merging. A later pair can connect two previously separate rows.
export function mergeWorkInstitutions(known: PaperInstitution[], incoming: PaperInstitution[]) {
  const aliases = new Map<string, string>();
  const entries = [...known, ...incoming].map(place => {
    const ids = [place.id, place.ror].map(normalizeFollowId).filter(id => isVerifiedFollowId('institution', id));
    const openAlex = ids.find(id => id.startsWith('I'));
    const ror = ids.find(id => id.startsWith('0'));
    if (openAlex && ror) aliases.set(ror, openAlex);
    return { place, openAlex, ror };
  });
  const merged = new Map<string, PaperInstitution>();
  for (const { place, openAlex, ror } of entries) {
    const key = openAlex ?? (ror && (aliases.get(ror) ?? ror));
    if (!key || !(place.displayName || place.display_name)?.trim()) continue;
    const prior = merged.get(key);
    // A registry lookup can put the ROR in both fields before a work supplies its OpenAlex ID.
    const id = prior && normalizeFollowId(prior.id) === key ? prior.id : place.id ?? prior?.id;
    merged.set(key, prior ? { ...prior, id, ror: prior.ror ?? place.ror } : place);
  }
  return merged.size ? [...merged.values()] : incoming;
}
