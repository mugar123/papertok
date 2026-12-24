import { useEffect, useRef, useState } from 'react';
import { BookOpenText } from '@phosphor-icons/react';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { useInView } from 'framer-motion';
import { useInstitutionImage } from '../../hooks/use-institution-image.ts';
import type { OpenAlexInstitution } from '../../services/adapters/open-alex-types.ts';
import { institutionImageSources } from '../../services/institution-image-service.ts';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { readOpenAlexPersistent } from '../../services/open-alex-client.ts';
import { getRorInstitution, peekRorInstitution } from '../../services/ror-service.ts';
import { isVerifiedFollowId, journalFollowId, normalizeFollowId } from '../../utils/following.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';
import './profile-mark.css';

type Profile = Partial<OpenAlexInstitution> & { image_thumbnail_url?: string | null };

interface MarkProps {
  type: 'institution' | 'journal';
  id?: string | null;
  entity?: Profile | null;
  size: number;
  iconSize?: number;
  cachedOnly?: boolean;
}

function profileId({ type, id, entity }: MarkProps) {
  if (type === 'journal') return journalFollowId(id ?? entity?.id);
  return [id, entity?.ror, entity?.id].map(normalizeFollowId)
    .find(key => isVerifiedFollowId('institution', key));
}

// One read per visible identity, even with multiple positions at the same university.
const lookingUp = new Map<string, Promise<Profile | null>>();
function lookup(id: string) {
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

function matchesProfile(record: Profile, id: string) {
  if (id.startsWith('S')) return record.type === 'journal' && journalFollowId(record.id) === id;
  return normalizeFollowId(record.id) === id || (id.startsWith('0') && normalizeFollowId(record.ror) === id);
}

function cachedProfile(id: string): Profile | null {
  if (id.startsWith('0')) return peekRorInstitution(id) ?? null;
  if (!id.startsWith('S')) return peekEntity('institution', id);
  // peekEntity covers institutions and authors only. Read the source
  // already opened in Explorer without starting a lookup for a chat link.
  const entry = readOpenAlexPersistent<Profile>(`entity:source:${id}`, 24 * 60 * 60 * 1000);
  return entry && !entry.stale ? entry.data : null;
}

function ProfileImage({ id, entity, size, cachedOnly }: Pick<MarkProps, 'size' | 'cachedOnly'> & {
  id?: string | null; entity?: Profile | null;
}) {
  const [record, setRecord] = useState<Profile | null>(() => id && !entity ? cachedProfile(id) : null);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    if (entity || !id || record || cachedOnly) return;
    let active = true;
    void lookup(id).then(found => {
      if (active && found) setRecord(found);
    }, () => { /* An optional image never blocks the profile link. */ });
    return () => { active = false; };
  }, [entity, id, record, cachedOnly]);

  const profile = entity || (id && record && matchesProfile(record, id) ? record : null);
  const resolved = useInstitutionImage(cachedOnly ? null : profile, size * (globalThis.devicePixelRatio || 1));
  const image = cachedOnly ? institutionImageSources(profile).settledImage : resolved.image;
  return (
    <ProfilePhoto src={image?.ready && image.url !== failed ? image.url : null}
      crossOrigin={image?.icon ? 'anonymous' : undefined}
      onError={() => {
        if (!image) return;
        setFailed(image.url);
        if (!cachedOnly) resolved.onError();
      }} />
  );
}

/** A decorative square beside an institution or journal name. */
export function ProfileMark(props: MarkProps) {
  const { type, size, iconSize = 17, entity, cachedOnly } = props;
  const id = profileId(props);
  const slot = useRef<HTMLSpanElement>(null);
  const visible = useInView(slot, { once: true, initial: typeof IntersectionObserver === 'undefined' });
  const Icon = type === 'journal' ? BookOpenText : InstitutionIcon;
  const needsRegistry = id?.startsWith('0') && !entity?.rorVerified;
  const supplied = !needsRegistry && entity && (entity.ids?.wikidata || entity.homepage_url) ? entity : null;
  return (
    <span ref={slot} className="profile-mark" style={{ width: size, height: size }} aria-hidden="true">
      <Icon size={iconSize} />
      {visible && (supplied || id) && (
        <ProfileImage key={id ?? supplied?.homepage_url} id={id} entity={supplied} size={size} cachedOnly={cachedOnly} />
      )}
    </span>
  );
}
