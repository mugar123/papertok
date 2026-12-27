import type { OpenAlexInstitution } from '../../services/adapters/open-alex-types.ts';
import { resolveInstitutionImage } from '../../services/institution-image-service.ts';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { readOpenAlexPersistent } from '../../services/open-alex-client.ts';
import { getRorInstitution, peekRorInstitution } from '../../services/ror-service.ts';
import { isVerifiedFollowId, journalFollowId, normalizeFollowId } from '../../utils/following.ts';

export type Profile = Partial<OpenAlexInstitution> & { image_thumbnail_url?: string | null };

export interface MarkSubject {
  type: 'institution' | 'journal';
  id?: string | null;
  entity?: Profile | null;
}

function profileId({ type, id, entity }: MarkSubject) {
  if (type === 'journal') return journalFollowId(id ?? entity?.id);
  return [id, entity?.ror, entity?.id].map(normalizeFollowId)
    .find(key => isVerifiedFollowId('institution', key));
}

/** The id to look a mark up by, and the record it came with when that already names an image. */
export function markIdentity(subject: MarkSubject) {
  const { entity } = subject;
  const id = profileId(subject);
  const needsRegistry = id?.startsWith('0') && !entity?.rorVerified;
  const supplied = !needsRegistry && entity && (entity.ids?.wikidata || entity.homepage_url) ? entity : null;
  return { id, supplied };
}

// One read per visible identity, even with multiple positions at the same university.
const lookingUp = new Map<string, Promise<Profile | null>>();
export function lookupProfile(id: string) {
  const pending = lookingUp.get(id);
  if (pending) return pending;
  // A related institution already has a stable ROR key. Its record carries
  // the preferred logo identity without an extra OpenAlex query per row.
  const request = (id.startsWith('0') ? getRorInstitution(id)
    : getEntityById(id.startsWith('S') ? 'source' : 'institution', id))
    .finally(() => { lookingUp.delete(id); });
  lookingUp.set(id, request);
  return request;
}

export function matchesProfile(record: Profile, id: string) {
  if (id.startsWith('S')) return record.type === 'journal' && journalFollowId(record.id) === id;
  return normalizeFollowId(record.id) === id || (id.startsWith('0') && normalizeFollowId(record.ror) === id);
}

export function cachedProfile(id: string): Profile | null {
  if (id.startsWith('0')) return peekRorInstitution(id) ?? null;
  if (!id.startsWith('S')) return peekEntity('institution', id);
  // On the web peekEntity covers institutions and authors only. Read the source
  // already opened in Explorer without starting a lookup for a chat link.
  const entry = readOpenAlexPersistent<Profile>(`entity:source:${id}`, 24 * 60 * 60 * 1000);
  return entry && !entry.stale ? entry.data : null;
}

/** Find and decode the images of marks about to be drawn, so they open with them. Never rejects. */
export async function warmProfileMarks(subjects: MarkSubject[], size: number) {
  await Promise.allSettled(subjects.map(async subject => {
    const { id, supplied } = markIdentity(subject);
    const record: Profile | null = supplied ?? (id ? cachedProfile(id) ?? await lookupProfile(id) : null);
    if (!record || (!supplied && !matchesProfile(record, id!))) return;
    await resolveInstitutionImage(record, size * (globalThis.devicePixelRatio || 1));
  }));
}
