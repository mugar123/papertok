import type { Paper, PaperAuthor } from '../../models/paper.ts';
import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';
import type { WikiInfo } from '../../services/wiki-service.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { fetchWikidataLogo, loadEntityWikiInfo, wikidataIdFromOpenAlexIds } from '../../services/wiki-service.ts';
import { authorExplorerPath, openAlexAuthorId } from '../../utils/explorer-paths.ts';
import { explorerFollowEntity } from '../explorer/explorer-follow-entity.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { Check, Plus } from '@phosphor-icons/react';
import { Button } from '../ui/button.tsx';
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from '../ui/preview-card.tsx';
import ScientificText from '../scientific-text.ts';
import { NewTabHint } from './new-tab-hint.tsx';
import { compactCount } from '../../utils/format-count.ts';
import { wikimediaImage } from '../../utils/external-url.ts';
import { aboutFollowTargets } from '../feed/about-follow-targets.ts';
import './paper-byline.css';

type Profile = { author: OpenAlexAuthor | null; wiki: WikiInfo | null };


function AuthorCard({ id, author, profile }: { id: string; author: PaperAuthor; profile: Profile | null | undefined }) {
  const { user } = useAuth();
  const { isFollowing, isFollowPending, toggleFollow } = useFollowing();
  const entity = profile?.author;
  const name = entity?.display_name || author.name;
  const institution = entity?.last_known_institutions?.[0]?.display_name || author.affiliation;
  const follow = entity && user ? explorerFollowEntity({ type: 'author', routeId: id, entity, authorIdentityUnverified: false, officialName: '', displayName: name }) : null;
  const path = authorExplorerPath(author, null);
  return (
    <>
      <div className="ft-author-card-head">
        {profile?.wiki?.thumbnail
          ? <img className="ft-author-photo" src={profile.wiki.thumbnail} alt="" referrerPolicy="no-referrer" />
          : <span className="ft-author-photo" data-loading={profile === undefined || undefined} aria-hidden="true">{name.charAt(0).toUpperCase()}</span>}
        <div>
          <p className="ft-author-name">
            {path ? <a href={path} target="_blank" rel="noopener noreferrer">{name}<NewTabHint /></a> : name}
          </p>
          {/* The profile on its way: where its institution and its figures will be. */}
          {profile === undefined && (
            <>
              <span className="ft-author-skeleton" aria-hidden="true" />
              <span className="ft-author-skeleton ft-author-skeleton--short" aria-hidden="true" />
              <span className="visually-hidden" role="status">Loading profile</span>
            </>
          )}
          {institution && <p className="ft-author-place" title={institution}>{institution}</p>}
          {typeof entity?.works_count === 'number' && <p className="ft-author-stats">{compactCount.format(entity.works_count)} works</p>}
        </div>
      </div>
      {profile === null && <p className="ft-author-bio" role="status">Could not load this profile.</p>}
      {/* Cut at three lines; the rest is on the profile, which "Read more" opens. */}
      {profile?.wiki?.source === 'wikipedia' && (
        <div className="ft-author-about">
          <p className="ft-author-bio">{profile.wiki.extract}</p>
          {path && <a className="ft-author-more" href={path} target="_blank" rel="noopener noreferrer">Read more<span className="visually-hidden"> about {name}</span><NewTabHint /></a>}
        </div>
      )}
      {profile?.wiki?.imageSourceUrl && (
        <a className="ft-author-image-source" href={profile.wiki.imageSourceUrl} target="_blank" rel="noopener noreferrer">
          Photo on Wikimedia Commons<NewTabHint />
        </a>
      )}
      {follow && (
        // The design system's primary button, full width; pressed while followed.
        <Button
          className="w-full"
          variant={isFollowing(follow) ? 'outline' : 'default'}
          aria-pressed={isFollowing(follow)}
          disabled={isFollowPending(follow)}
          onClick={() => { toggleFollow(follow).catch(console.error); }}
        >
          {isFollowing(follow) ? <Check data-icon="inline-start" aria-hidden="true" /> : <Plus data-icon="inline-start" aria-hidden="true" />}
          {isFollowing(follow) ? 'Following' : 'Follow'}
          <span className="visually-hidden"> {name}</span>
        </Button>
      )}
    </>
  );
}

function loadProfile(id: string): Promise<Profile | null> {
  return getEntityById('author', id)
    .then(async (entity) => {
      const wiki = entity ? await loadEntityWikiInfo({ entity }).catch(() => null) : null;
      // The photo too, so the card opens with it rather than drawing it in.
      if (wiki?.thumbnail) new Image().src = wiki.thumbnail;
      return { author: entity, wiki };
    })
    .catch(() => null);
}

// ponytail: only the first authors are preloaded, so a 300-author paper does not fire 300
// profile requests; the rest still load on hover.
const PRELOAD = 12;

function AuthorName({ author, paper, preload }: { author: PaperAuthor; paper: Partial<Paper>; preload: boolean }) {
  const id = openAlexAuthorId(author);
  const path = authorExplorerPath(author, paper);
  const [profile, setProfile] = useState<Profile | null | undefined>(undefined);
  const requested = useRef(false);
  const load = useCallback(() => {
    if (!id || requested.current) return;
    requested.current = true;
    void loadProfile(id).then(setProfile);
  }, [id]);
  // Preloaded once the browser is idle, so the card is ready before the first hover.
  useEffect(() => {
    if (!preload) return undefined;
    const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 200));
    const cancel = window.cancelIdleCallback ?? window.clearTimeout;
    const handle = idle(load);
    return () => cancel(handle);
  }, [load, preload]);
  if (!id) return <a className="ft-author" href={path} target="_blank" rel="noopener noreferrer">{author.name}<NewTabHint /></a>;
  return (
    <PreviewCard onOpenChange={(open) => { if (open) load(); }}>
      <PreviewCardTrigger className="ft-author" href={path} target="_blank" rel="noopener noreferrer" delay={400}>
        {author.name}
      </PreviewCardTrigger>
      <PreviewCardContent className="ft-author-card">
        <AuthorCard id={id} author={author} profile={profile} />
      </PreviewCardContent>
    </PreviewCard>
  );
}

type Institution = { id: string; displayName: string };
type InstitutionEntity = { image_thumbnail_url?: string | null; homepage_url?: string | null; display_name_acronyms?: string[]; ids?: { wikidata?: string | null } } | null;

// The institution's own acronym (JHU, MIT) where OpenAlex has a short one, else the initials of its name.
function initialsOf(name: string, entity: InstitutionEntity) {
  const acronym = entity?.display_name_acronyms?.find(value => /^[A-Z]{2,4}$/.test(value));
  if (acronym) return acronym;
  const words = name.replace(/\s*\(.*?\)/g, '').split(/\s+/).filter(word => /^\p{Lu}/u.test(word));
  return (words.length ? words.slice(0, 2).map(word => word[0]).join('') : name.charAt(0)).toUpperCase();
}

// The site icon the Worker relays for the institution's homepage, square like an app icon.
const API_BASE = import.meta.env?.VITE_PAPER_API_BASE_URL?.replace(/\/$/, '') || '';
function iconOf(entity: InstitutionEntity) {
  try {
    const host = API_BASE && entity?.homepage_url ? new URL(entity.homepage_url).hostname : '';
    return host ? `${API_BASE}/institution-logo?domain=${encodeURIComponent(host)}` : '';
  } catch {
    return '';
  }
}

// Without an icon: the image OpenAlex links, else the logo Wikidata holds; '' when neither has one.
const logos = new Map<string, Promise<string>>();
function logoOf(id: string, entity: InstitutionEntity) {
  const linked = wikimediaImage(entity?.image_thumbnail_url);
  if (linked) return Promise.resolve(linked);
  const qid = wikidataIdFromOpenAlexIds(entity?.ids);
  if (!qid) return Promise.resolve('');
  if (!logos.has(id)) logos.set(id, fetchWikidataLogo(qid).then(image => image?.thumbnail ?? '', () => ''));
  return logos.get(id)!;
}

function InstitutionChip({ institution }: { institution: Institution }) {
  const { id, displayName } = institution;
  const [entity, setEntity] = useState<InstitutionEntity>(null);
  const [logo, setLogo] = useState('');
  const live = useRef(true);
  // Only an OpenAlex id is looked up; a ROR-only institution keeps its initials.
  useEffect(() => {
    live.current = true;
    if (/^I\d+$/.test(id)) {
      const cached = peekEntity('institution', id) as InstitutionEntity;
      (cached ? Promise.resolve(cached) : getEntityById('institution', id) as Promise<InstitutionEntity>)
        .then(async (found) => {
          if (!live.current) return;
          setEntity(found);
          const image = iconOf(found) || await logoOf(id, found);
          if (live.current) setLogo(image);
        })
        .catch(() => {});
    }
    return () => { live.current = false; };
  }, [id]);
  const icon = Boolean(logo) && logo === iconOf(entity);
  // An icon the site lacks falls back to the logo; a logo that fails, to the initials.
  const failed = () => {
    if (!icon) return setLogo('');
    void logoOf(id, entity).then(image => { if (live.current) setLogo(image); });
  };
  return (
    <a className="ft-institution" href={`/explorer/institution/${encodeURIComponent(id)}?name=${encodeURIComponent(displayName)}`} target="_blank" rel="noopener noreferrer">
      {logo
        ? <img className="ft-institution-logo" data-icon={icon || undefined} src={logo} alt="" crossOrigin={icon ? 'anonymous' : undefined} referrerPolicy="no-referrer" onError={failed} />
        : <span className="ft-institution-logo" aria-hidden="true">{initialsOf(displayName, entity)}</span>}
      {displayName}<NewTabHint />
    </a>
  );
}

// ponytail: the first chips only, so a paper with 200 institutions does not ask for 200 logos.
const INSTITUTION_CHIPS = 5;

function PaperInstitutions({ institutions }: { institutions: Institution[] }) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? institutions : institutions.slice(0, INSTITUTION_CHIPS);
  return (
    <ul className="ft-institutions" aria-label="Institutions">
      {shown.map(institution => <li key={institution.id}><InstitutionChip institution={institution} /></li>)}
      {institutions.length > INSTITUTION_CHIPS && (
        <li>
          <button type="button" className="ft-institution ft-institution-more" aria-expanded={showAll} onClick={() => setShowAll(open => !open)}>
            {showAll ? 'Show fewer' : `+${institutions.length - INSTITUTION_CHIPS} more`}
          </button>
        </li>
      )}
    </ul>
  );
}

/** The authors, each opening a card with their photo and work, and the institutions or places they list. */
export function PaperAuthors({ paper }: { paper: Partial<Paper> }) {
  const authors = (paper.authors ?? []).map(author => (typeof author === 'string' ? { name: author } : author)).filter(author => author.name);
  // The institutions by their OpenAlex or ROR id; the places the authors list only without one.
  const institutions: Institution[] = aboutFollowTargets(paper).map(({ id = '', displayName = '' }) => ({ id, displayName }));
  const affiliations = institutions.length > 0 ? [] : [...new Set(authors.map(author => author.affiliation?.trim()).filter((place): place is string => Boolean(place)))];
  const numbered = affiliations.length > 1;
  return (
    <>
      {authors.length > 0 && (
        <p className="ft-authors">
          {authors.map((author, index) => {
            const place = author.affiliation?.trim();
            return (
              <span key={index} className="ft-author-item">
                <AuthorName author={author} paper={paper} preload={index < PRELOAD} />
                {numbered && place && <sup>{affiliations.indexOf(place) + 1}</sup>}
              </span>
            );
          })}
        </p>
      )}
      {institutions.length > 0 && <PaperInstitutions institutions={institutions} />}
      {affiliations.length > 0 && (
        <p className="ft-affiliations">
          {affiliations.map((place, index) => (
            <span key={place}>{numbered && <sup>{index + 1}</sup>}{place}</span>
          ))}
        </p>
      )}
    </>
  );
}

export function PaperByline({ paper }: { paper: Paper }) {
  return (
    <header className="ft-head">
      <h2 className="ft-title"><ScientificText>{paper.title}</ScientificText></h2>
      <PaperAuthors paper={paper} />
    </header>
  );
}
