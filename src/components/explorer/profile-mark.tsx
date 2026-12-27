import { useEffect, useRef, useState } from 'react';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { useInView } from 'framer-motion';
import { useInstitutionImage } from '../../hooks/use-institution-image.ts';
import { institutionImageSources } from '../../services/institution-image-service.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';
import { cachedProfile, lookupProfile, markIdentity, matchesProfile, type MarkSubject, type Profile } from './profile-mark-record.ts';
import './profile-mark.css';

interface MarkProps extends MarkSubject {
  size: number;
  iconSize?: number;
  cachedOnly?: boolean;
}

function ProfileImage({ id, entity, size, cachedOnly }: Pick<MarkProps, 'size' | 'cachedOnly'> & {
  id?: string | null; entity?: Profile | null;
}) {
  const [record, setRecord] = useState<Profile | null>(() => id && !entity ? cachedProfile(id) : null);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    if (entity || !id || record || cachedOnly) return;
    let active = true;
    void lookupProfile(id).then(found => {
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
  const { type, size, iconSize = 17, cachedOnly } = props;
  const { id, supplied } = markIdentity(props);
  const slot = useRef<HTMLSpanElement>(null);
  const visible = useInView(slot, { once: true, initial: typeof IntersectionObserver === 'undefined' });
  const Icon = type === 'journal' ? BookOpenText : InstitutionIcon;
  return (
    <span ref={slot} className="profile-mark" style={{ width: size, height: size }} aria-hidden="true">
      <Icon size={iconSize} />
      {visible && (supplied || id) && (
        <ProfileImage key={id ?? supplied?.homepage_url} id={id} entity={supplied} size={size} cachedOnly={cachedOnly} />
      )}
    </span>
  );
}
