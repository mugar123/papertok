import { useCallback, useEffect, useState } from 'react';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { useAuthorPortrait } from '../../hooks/use-author-portrait.ts';
import type { PaperAuthor } from '../../models/paper.ts';
import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';
import { recordPortraitImage } from '../../services/author-portrait-service.ts';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { authorDisplayName, openAlexAuthorId } from '../../utils/explorer-paths.ts';
import { nameInitials } from '../../utils/name-initials.ts';
import { authorIdentity } from '../../utils/paper-author-identities.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';

// Large collaborations can have hundreds of coauthors. Only the rows in
// view need a profile lookup, a decoded photo or a portrait subscription.
const rows = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

/** With `cachedOnly`, the author's initials unless PaperTok already has a portrait. */
export function FeedAuthorPortrait({ author, cachedOnly = false }: { author: PaperAuthor | string; cachedOnly?: boolean }) {
  const name = authorDisplayName(author);
  const initials = nameInitials(name);
  const id = openAlexAuthorId(author) || undefined;
  const { orcid } = authorIdentity(author);
  const [visible, setVisible] = useState(false);
  const observe = useCallback((tile: HTMLSpanElement | null) => {
    if (!tile || (!id && !orcid) || typeof IntersectionObserver === 'undefined') return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) rows.get(entry.target)?.(entry.isIntersecting && entry.intersectionRatio > 0);
    }, { threshold: 0.01 });
    rows.set(tile, setVisible);
    observer.observe(tile);
    return () => {
      observer?.unobserve(tile);
      rows.delete(tile);
    };
  }, [id, orcid]);

  return (
    <span ref={cachedOnly ? undefined : observe} className="pc-author-portrait" data-initials={initials || undefined} aria-hidden="true">
      {!initials && <User size={15} />}
      {(cachedOnly || visible) && (id || orcid) && (
        <PortraitImage key={`${id}:${orcid}`} id={id} orcid={orcid} name={name} cachedOnly={cachedOnly} />
      )}
    </span>
  );
}

// Share only one OpenAlex request slot with the byline. A click on a
// profile must not wait behind the rows the reader just scrolled past.
const waiting = new Set<() => Promise<void>>();
let loading = false;
async function loadVisibleProfiles() {
  if (loading) return;
  loading = true;
  try {
    for (const load of waiting) {
      waiting.delete(load);
      await load();
    }
  } finally {
    loading = false;
  }
}

function PortraitImage({ id, orcid, name, cachedOnly }: { id?: string; orcid?: string; name: string; cachedOnly: boolean }) {
  const [profile, setProfile] = useState<OpenAlexAuthor | null | undefined>(() => id ? peekEntity('author', id) ?? undefined : null);
  useEffect(() => {
    if (!id || cachedOnly || profile !== undefined) return;
    let active = true;
    const load = async () => {
      const result = await getEntityById('author', id).catch(() => null);
      if (active) setProfile(result);
    };
    waiting.add(load);
    void loadVisibleProfiles();
    return () => { active = false; waiting.delete(load); };
  }, [cachedOnly, id, profile]);
  const { portrait } = useAuthorPortrait({
    id, orcid: orcid || profile?.orcid, ids: profile?.ids,
    display_name: profile?.display_name || name,
    last_known_institutions: profile?.last_known_institutions, affiliations: profile?.affiliations,
  }, !cachedOnly && profile !== undefined, 28 * (globalThis.devicePixelRatio || 1));
  return (
    <ProfilePhoto src={cachedOnly || profile !== undefined ? portrait?.imageUrl : null} title={portrait?.credit}
      onError={() => { if (portrait) recordPortraitImage(portrait.imageUrl, 'failed'); }} />
  );
}
