import type { OpenAlexInstitution } from '../../services/adapters/open-alex-types.ts';
import { DESKTOP_READER_INSTITUTION_IMAGE_SIZE, READER_INSTITUTION_IMAGE_SIZE, sharpLogoSize, type InstitutionImageEntity } from '../../services/institution-image-service.ts';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { isDesktop } from '../../services/desktop.ts';
import { useInstitutionImage } from '../../hooks/use-institution-image.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { compactCount } from '../../utils/format-count.ts';
import type { FollowInput } from '../../utils/following.ts';
import type { InstitutionTarget } from '../feed/about-follow-targets.ts';
import { explorerFollowEntity } from '../explorer/explorer-follow-entity.ts';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { Button } from '../ui/button.tsx';
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from '../ui/preview-card.tsx';
import { ReaderLink } from './reader-link.tsx';
import { previewsHeld } from './reader-place.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { useReaderProfileMenu } from './use-reader-profile-menu.tsx';

type InstitutionEntity = OpenAlexInstitution & InstitutionImageEntity & { display_name_acronyms?: string[] };
type Profile = InstitutionEntity | null | undefined;

// Prefer the institution's acronym to initials formed from its name.
function initialsOf(name: string, entity: Profile) {
  const acronym = entity?.display_name_acronyms?.find(value => /^[A-Z]{2,4}$/.test(value));
  if (acronym) return acronym;
  const words = name.replace(/\s*\(.*?\)/g, '').split(/\s+/).filter(word => /^\p{Lu}/u.test(word));
  return (words.length ? words.slice(0, 2).map(word => word[0]).join('') : name.charAt(0)).toUpperCase();
}

function InstitutionCard({ institution, profile, href, logo, retry, follow, menuFor }: {
  institution: InstitutionTarget; profile: Profile; href: string; logo: ReactNode; retry: () => void;
  follow: FollowInput | null; menuFor: ReturnType<typeof useReaderProfileMenu>['menuFor'];
}) {
  const { user } = useAuth();
  const follows = useFollowing();
  const { displayName } = institution;
  const following = user && follow ? follows.isFollowing(follow) : false;
  const place = [profile?.geo?.city, profile?.geo?.country].filter(Boolean).join(', ');
  return (
    <>
      <div className="ft-author-card-head">
        {logo}
        <div>
          <p className="ft-author-name"><ReaderLink href={href} {...menuFor(displayName)}>{displayName}</ReaderLink></p>
          {profile === undefined && <span className="visually-hidden" role="status">Loading institution</span>}
          {place && <p className="ft-author-place">{place}</p>}
          {typeof profile?.works_count === 'number' && <p className="ft-author-stats">{compactCount.format(profile.works_count)} works</p>}
        </div>
      </div>
      {profile === null && (
        <div>
          <p className="ft-author-bio" role="status">Could not load this profile.</p>
          <Button variant="ghost" size="sm" onClick={retry}>Try again</Button>
        </div>
      )}
      {user && follow && (
        <Button className="w-full" variant={following ? 'outline' : 'default'} aria-pressed={following}
          aria-label={`${following ? 'Following' : 'Follow'} ${displayName}`}
          disabled={follows.isFollowPending(follow)} focusableWhenDisabled
          onClick={() => { void toggleFollowWithNotice(follows, follow, { name: displayName }); }}>
          {following ? <Check data-icon="inline-start" aria-hidden="true" /> : <Plus data-icon="inline-start" aria-hidden="true" />}
          {following ? 'Following' : 'Follow'}<span className="visually-hidden"> {displayName}</span>
        </Button>
      )}
    </>
  );
}

/** A verified paper institution keeps the reader's logo and opens its profile preview. */
export function ReaderInstitution({ institution, loadLogo }: { institution: InstitutionTarget; loadLogo: boolean }) {
  const { id, displayName } = institution;
  const [profile, setProfile] = useState<Profile>(() => /^I\d+$/.test(id)
    ? peekEntity('institution', id) ?? undefined : undefined);
  const requested = useRef(false);
  // Resolving a ROR entry to OpenAlex must not change the key of a pending follow.
  const follow = explorerFollowEntity({ type: 'institution', routeId: id,
    entity: { ...profile, id, ror: institution.externalIds?.ror ?? profile?.ror },
    authorIdentityUnverified: false, officialName: displayName, displayName });
  const { preview, trigger, menuFor } = useReaderProfileMenu(follow && { institution: follow });
  const live = useRef(true);
  const load = useCallback(() => {
    if (requested.current) return;
    requested.current = true;
    const cached = peekEntity('institution', id) as InstitutionEntity | undefined;
    void (cached ? Promise.resolve(cached) : getEntityById('institution', id) as Promise<InstitutionEntity | null>)
      .then(found => { if (live.current) setProfile(found); })
      .catch(() => { if (live.current) setProfile(null); });
  }, [id]);
  useEffect(() => {
    live.current = true;
    // ROR-only entries can display the registry mark without resolving a full OpenAlex profile.
    if (loadLogo && /^I\d+$/.test(id)) load();
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        load();
        observer.disconnect();
      }
    }, { rootMargin: '80px' });
    if (trigger.current && /^I\d+$/.test(id)) observer.observe(trigger.current);
    return () => { live.current = false; observer.disconnect(); };
  }, [id, load, loadLogo, trigger]);
  const desktop = isDesktop();
  const registryMark = desktop && id.startsWith('0');
  const { image, onError } = useInstitutionImage(registryMark ? null : profile,
    (desktop ? DESKTOP_READER_INSTITUTION_IMAGE_SIZE : READER_INSTITUTION_IMAGE_SIZE) * (globalThis.devicePixelRatio || 1), desktop ? undefined : { settledFor: id });
  const href = `/explorer/institution/${encodeURIComponent(id)}?name=${encodeURIComponent(displayName)}`;
  const logoSize = sharpLogoSize(image);
  const logo = (className: string, size: number) => registryMark ? (
    <span className={className} aria-hidden="true">
      <ProfileMark type="institution" id={id} size={size} iconSize={size / 2 + 2} />
    </span>
  ) : <>
    <ProfilePhoto className={className} data-icon={image?.icon || undefined}
      style={size > DESKTOP_READER_INSTITUTION_IMAGE_SIZE && logoSize ? { '--logo-size': `${logoSize}px` } : undefined}
      src={image?.url} crossOrigin={image?.icon ? 'anonymous' : undefined} onError={onError} />
    {!image && <span className={className} aria-hidden="true">
      {desktop ? <InstitutionIcon size={size / 2 + 2} /> : initialsOf(displayName, profile)}
    </span>}
  </>;
  return (
    <PreviewCard actionsRef={preview} onOpenChange={(open, details) => {
      if (open && previewsHeld(trigger.current)) details.cancel();
      else if (open) load();
    }}>
      <PreviewCardTrigger ref={trigger} className="ft-institution" render={<ReaderLink href={href} data-reader-ror={institution.externalIds?.ror} />} delay={400} onFocus={load} {...menuFor(displayName)}>
        {logo('ft-institution-logo', 26)}{displayName}
      </PreviewCardTrigger>
      <PreviewCardContent className="ft-author-card">
        <InstitutionCard institution={institution} profile={profile} href={href} follow={follow} menuFor={menuFor}
          logo={logo('ft-author-photo ft-institution-photo', 48)} retry={() => { requested.current = false; setProfile(undefined); load(); }} />
      </PreviewCardContent>
    </PreviewCard>
  );
}
