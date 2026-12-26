import type { Paper, PaperAuthor } from '../../models/paper.ts';
import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';
import type { AuthorPortrait } from '../../models/author-portrait.ts';
import type { WikiInfo } from '../../services/wiki-service.ts';
import type { ReactNode } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AnimatePresence, motion, useIsPresent, usePresenceData, useReducedMotion } from 'framer-motion';
import { useAuthorPortrait } from '../../hooks/use-author-portrait.ts';
import { DESKTOP_READER_AUTHORS_SHOWN } from '../../hooks/use-byline-images.ts';
import { useAffiliationInstitutions } from '../../hooks/use-affiliation-institutions.ts';
import { affiliationDisplayName, existingAffiliationMatches } from '../../services/affiliation-institution-service.ts';
import { mergeWorkInstitutions } from '../../utils/paper-institutions.ts';
import { AUTHOR_PORTRAIT_PIXELS, portraitImageStatus, recordPortraitImage } from '../../services/author-portrait-service.ts';
import { getEntityById, peekEntity } from '../../services/open-alex-service.ts';
import { loadEntityWikiInfo } from '../../services/wiki-service.ts';
import { authorExplorerPath, openAlexAuthorId } from '../../utils/explorer-paths.ts';
import { explorerFollowEntity } from '../explorer/explorer-follow-entity.ts';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretUp } from '@phosphor-icons/react/dist/csr/CaretUp';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import { Button } from '../ui/button.tsx';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from '../ui/preview-card.tsx';
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from '../ui/popover.tsx';
import ScientificText from '../scientific-text.ts';
import { ReaderLink } from './reader-link.tsx';
import { useReaderProfileMenu } from './use-reader-profile-menu.tsx';
import { previewsHeld, readerPlace, type ReaderBylineGroup, type ReaderPlace } from './reader-place.ts';
import { NewTabHint } from './new-tab-hint.tsx';
import { compactCount } from '../../utils/format-count.ts';
import { ReaderInstitution } from './reader-institution.tsx';
import ProfilePhoto from '../profile/profile-photo.tsx';
import { INSTITUTION_IMAGE_LIMIT, READER_INSTITUTIONS_SHOWN } from '../../services/institution-image-service.ts';
import { aboutFollowTargets, type InstitutionTarget } from '../feed/about-follow-targets.ts';
import { EASE_OUT } from '../../utils/motion-curves.ts';
import './paper-byline.css';

type Profile = OpenAlexAuthor | null | undefined;

function AuthorPhoto({ name, src, inline = false }: { name: string; src?: string | null; inline?: boolean }) {
  const [, refreshImage] = useState(0);
  const status = src ? portraitImageStatus(src) : undefined;
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join('').toUpperCase();
  return (
    <span className={`ft-author-photo${inline ? ' ft-author-photo--inline' : ''}`} aria-hidden="true">
      {inline && isDesktop() ? <User size={14} /> : <span>{initials}</span>}
      <ProfilePhoto src={status === 'failed' ? null : src} data-loaded={status === 'ready' || undefined}
        onLoad={() => { if (src) recordPortraitImage(src, 'ready'); refreshImage(value => value + 1); }}
        onError={() => { if (src) recordPortraitImage(src, 'failed'); refreshImage(value => value + 1); }} />
    </span>
  );
}

function AuthorCard({ id, author, path, profile, wiki, portrait, menuFor }: {
  id: string; author: PaperAuthor; path: string; profile: Profile; wiki: WikiInfo | null; portrait: AuthorPortrait | null;
  menuFor: ReturnType<typeof useReaderProfileMenu>['menuFor'];
}) {
  const { user } = useAuth();
  const follows = useFollowing();
  const entity = profile;
  const name = entity?.display_name || author.name;
  const menu = menuFor(name);
  const institution = entity?.last_known_institutions?.[0]?.display_name || author.affiliation;
  const follow = entity && user ? explorerFollowEntity({ type: 'author', routeId: id, entity, authorIdentityUnverified: false, officialName: '', displayName: name }) : null;
  const following = Boolean(follow && follows.isFollowing(follow));
  return (
    <>
      <div className="ft-author-card-head">
        <AuthorPhoto name={name} src={portrait?.imageUrl} />
        <div>
          <p className="ft-author-name">
            {path ? <ReaderLink href={path} {...menu}>{name}</ReaderLink> : name}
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
      {id && profile === null && <p className="ft-author-bio" role="status">Could not load this profile.</p>}
      {/* Cut at three lines; the rest is on the profile, which "Read more" opens. */}
      {wiki?.source === 'wikipedia' && (
        <div className="ft-author-about">
          <p className="ft-author-bio">{wiki.extract}</p>
          {path && <ReaderLink className="ft-author-more" href={path} {...menu}>Read more<span className="visually-hidden"> about {name}</span></ReaderLink>}
        </div>
      )}
      {portrait && (
        <div className="ft-author-image-credit">
          {portrait.credit && <p>{portrait.credit}</p>}
          <a className="ft-author-image-source" href={portrait.sourceUrl} target="_blank" rel="noopener noreferrer">
            Photo source<NewTabHint />
          </a>
          {portrait.licenseUrl && <a className="ft-author-image-source" href={portrait.licenseUrl} target="_blank" rel="noopener noreferrer">Image license<NewTabHint /></a>}
        </div>
      )}
      {follow && (
        // The design system's primary button, full width; pressed while followed.
        <Button
          className="w-full"
          variant={following ? 'outline' : 'default'}
          aria-pressed={following}
          aria-label={`${following ? 'Following' : 'Follow'} ${name}`}
          disabled={follows.isFollowPending(follow)}
          // Pending for as long as the follow list loads: the button keeps focus.
          focusableWhenDisabled
          onClick={() => { void toggleFollowWithNotice(follows, follow, { name }); }}
        >
          {following ? <Check data-icon="inline-start" aria-hidden="true" /> : <Plus data-icon="inline-start" aria-hidden="true" />}
          {following ? 'Following' : 'Follow'}
        </Button>
      )}
    </>
  );
}

function AuthorName({ author, paper }: { author: PaperAuthor; paper: Partial<Paper> }) {
  // The card lives in a portal. A reader kept under a profile still owns the
  // link, but must drop its card and ignore any pending hover.
  const readerActive = useContext(ReaderActiveContext);
  const { preview, trigger: link, menuFor } = useReaderProfileMenu({ author });
  useLayoutEffect(() => {
    if (!readerActive) {
      preview.current?.close();
      preview.current?.unmount();
    }
  }, [readerActive, preview]);
  const id = openAlexAuthorId(author);
  const path = authorExplorerPath(author, paper);
  const [profile, setProfile] = useState<Profile>(() => id ? peekEntity('author', id) ?? undefined : null);
  const [wiki, setWiki] = useState<WikiInfo | null>(null);
  const requested = useRef(false);
  const attempts = useRef(0);
  const [active, setActive] = useState(false);
  const identity = {
    id,
    display_name: profile?.display_name || author.name,
    orcid: author.orcid || profile?.orcid,
    ids: profile?.ids,
    last_known_institutions: profile?.last_known_institutions,
    affiliations: profile?.affiliations,
  };
  const portraitState = useAuthorPortrait(identity, active, AUTHOR_PORTRAIT_PIXELS * (globalThis.devicePixelRatio || 1));
  const portrait = id && profile === undefined ? null : portraitState.portrait;
  const mounted = useRef(false);
  const load = useCallback(() => {
    if (!id && !author.orcid) return;
    if (requested.current || attempts.current >= 2) return;
    requested.current = true;
    attempts.current += 1;
    const cached = id ? peekEntity('author', id) : null;
    const cachedHasRor = Boolean(cached?.last_known_institutions?.some(i => Boolean(i?.ror)) || cached?.affiliations?.some(a => Boolean(a?.institution?.ror)));
    const initialWiki = loadEntityWikiInfo({
      entity: {
        id,
        display_name: cached?.display_name || author.name,
        orcid: author.orcid || cached?.orcid,
        ids: cached?.ids,
        last_known_institutions: cached?.last_known_institutions,
        affiliations: cached?.affiliations,
      },
    });
    void initialWiki.then(result => { if (mounted.current && result) setWiki(result); }).catch(console.error);
    const metadata = id ? getEntityById('author', id) : Promise.resolve(null);
    void metadata.then(result => {
      if (!mounted.current) return;
      setProfile(result);
      setActive(true);
      const resultAuthor = result && ('last_known_institutions' in result || 'affiliations' in result || 'orcid' in result) ? result : null;
      const resultHasRor = Boolean(resultAuthor?.last_known_institutions?.some(i => Boolean(i?.ror)) || resultAuthor?.affiliations?.some(a => Boolean(a?.institution?.ror)));
      if (!cachedHasRor && resultHasRor && resultAuthor) {
        void initialWiki.then(existing => {
          if (existing || !mounted.current) return;
          return loadEntityWikiInfo({
            entity: {
              id,
              display_name: resultAuthor.display_name || author.name,
              orcid: author.orcid || resultAuthor.orcid,
              ids: resultAuthor.ids,
              last_known_institutions: resultAuthor.last_known_institutions,
              affiliations: resultAuthor.affiliations,
            },
          }).then(upgraded => { if (mounted.current && upgraded) setWiki(upgraded); });
        }).catch(console.error);
      }
    }).catch(() => { requested.current = false; if (mounted.current) { setProfile(null); setActive(true); } });
  }, [id, author.orcid, author.name]);
  useEffect(() => {
    mounted.current = true;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        load();
        observer.disconnect();
      }
    }, { rootMargin: '80px' });
    if (link.current) observer.observe(link.current);
    return () => { mounted.current = false; observer.disconnect(); };
  }, [load, link]);
  const content = <><AuthorPhoto name={author.name} src={portrait?.imageUrl} inline /><span>{author.name}</span></>;
  const menu = menuFor(author.name);
  if (!id && !author.orcid) return <ReaderLink className="ft-institution ft-author" href={path} {...menu}>{content}</ReaderLink>;
  return (
    <PreviewCard actionsRef={preview} onOpenChange={(open, details) => {
      if (open && (!readerActive || previewsHeld(link.current))) details.cancel();
      else if (open) load();
    }}>
      <PreviewCardTrigger ref={link} className="ft-institution ft-author" render={<ReaderLink href={path} />} delay={400} {...menu}>
        {content}
      </PreviewCardTrigger>
      <PreviewCardContent className="ft-author-card">
        <AuthorCard id={id} author={author} path={path} profile={profile} wiki={wiki} portrait={portrait} menuFor={menuFor} />
      </PreviewCardContent>
    </PreviewCard>
  );
}

function BylineRemainder({ children, className }: { children: ReactNode; className: string }) {
  const present = useIsPresent();
  const animate = Boolean(usePresenceData());
  return (
    <motion.div className="ft-byline-remainder" inert={!present} aria-hidden={!present}
      initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
      transition={{ height: { duration: animate ? 0.2 : 0, ease: EASE_OUT }, opacity: { duration: animate ? 0.14 : 0 } }}>
      <ul className={className}>{children}</ul>
    </motion.div>
  );
}

function BylineGroup({ items, limit, label, className, language, group, initiallyExpanded, reveal, onFocusChange }: {
  items: ReactNode[]; limit: number; label: string; className: string; language?: string;
  group: ReaderBylineGroup; initiallyExpanded?: boolean; reveal?: string; onFocusChange?: (focused: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded ?? false);
  const [pointer, setPointer] = useState(false);
  // A place Back restores past the first items expands the group it is in, at once and in this render.
  // The group itself stays mounted, with its logos and its own expansion.
  const [revealed, setRevealed] = useState(reveal);
  if (revealed !== reveal) {
    setRevealed(reveal);
    if (reveal && !expanded) {
      setPointer(false);
      setExpanded(true);
    }
  }
  const reduceMotion = useReducedMotion();
  const id = useId();
  const remaining = items.length - limit;
  if (!items.length) return null;
  const desktop = isDesktop();
  const action = expanded ? 'Show fewer' : `Show ${remaining} more`;
  const all = `All ${label.toLowerCase()}`;
  const showAll = desktop && !expanded;
  const shown = <ul lang={language} className={className} aria-label={label}>{items.slice(0, limit)}</ul>;
  const remainder = remaining > 0 && (
    <div id={id} lang={language} aria-hidden={!expanded}>
      <AnimatePresence initial={false} custom={pointer && !reduceMotion}>
        {expanded && <BylineRemainder className={className}>{items.slice(limit)}</BylineRemainder>}
      </AnimatePresence>
    </div>
  );
  const disclosure = remaining > 0 && (
    <Button className="ft-byline-more" variant="ghost" size="sm" aria-expanded={expanded} aria-controls={id}
      aria-label={showAll ? all : `${action} ${label.toLowerCase()}`}
      aria-description={showAll ? `${remaining} more ${remaining === 1 ? label.slice(0, -1).toLowerCase() : label.toLowerCase()}` : undefined}
      data-animate={pointer && !reduceMotion || undefined}
      onClick={event => { setPointer(event.detail > 0); setExpanded(value => !value); }}>
      {/* Both labels hold their place, so the button keeps its width and the names beside it stay still. */}
      {desktop ? <span className="ft-byline-label"><span>{all}</span><span>Show fewer</span></span> : action}
      {expanded ? <CaretUp size={12} aria-hidden="true" /> : <CaretDown size={12} aria-hidden="true" />}
    </Button>
  );
  return (
    <div className="ft-byline-group" role="group" aria-label={label} data-reader-byline={group}
      onFocus={() => onFocusChange?.(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onFocusChange?.(false); }}>
      {desktop
        // Beside the first names, the button stays under the pointer while the rest unfolds below.
        ? <><div className="ft-byline-lead">{shown}{disclosure}</div>{remainder}</>
        : <><div>{shown}{remainder}</div>{disclosure}</>}
    </div>
  );
}

function AffiliationInstitutions({ affiliation, number, resolve, loadLogo, language, disclosed, onDisclosure }: {
  affiliation: string; number?: number; resolve: boolean; loadLogo: boolean; language?: string;
  disclosed: boolean; onDisclosure: (open: boolean) => void;
}) {
  const found = useAffiliationInstitutions(affiliation, resolve);
  const menu = useDesktopMenu();
  const [focused, setFocused] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const releaseFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(releaseFrame.current), []);
  const focus = { onFocus: () => setFocused(true), onBlur: () => setFocused(false) };
  const institutions = aboutFollowTargets({ institutions: found });
  if (!focused && !disclosed && institutions.length > 0) return <>
    {number !== undefined && <sup>{number}</sup>}
    {institutions.map(institution => <ReaderInstitution key={institution.id} institution={institution} loadLogo={loadLogo} />)}
  </>;
  // A late match waits for the reader to leave the full affiliation control.
  const name = affiliationDisplayName(affiliation);
  const pending = resolve && found === undefined;
  const actions = pending ? undefined : menu(name, () => (
    <ContextMenuCopy value={affiliation}>Copy affiliation</ContextMenuCopy>
  ));
  if (name !== affiliation && !pending) return (
    <Popover onOpenChange={(open, details) => {
      if (open && details.reason === 'trigger-hover' && previewsHeld(trigger.current)) {
        details.cancel();
        return;
      }
      if (!open) return;
      cancelAnimationFrame(releaseFrame.current);
      onDisclosure(true);
    }} onOpenChangeComplete={open => {
      // Base UI restores focus in a microtask after the popup has unmounted.
      if (!open) releaseFrame.current = requestAnimationFrame(() => onDisclosure(false));
    }}>
      <PopoverTrigger openOnHover delay={400} {...actions} {...focus}
        render={<Button ref={trigger} variant="ghost" className="ft-institution ft-affiliation-trigger" />}
        lang="en"
        aria-label={`Show full affiliation${number === undefined ? '' : ` ${number}`} for ${name}`}>
        <span className="ft-institution-logo" aria-hidden="true"><InstitutionIcon size={18} aria-hidden="true" /></span>
        <span lang={language}>{number !== undefined && <sup>{number}</sup>}{name}</span>
      </PopoverTrigger>
      <PopoverContent className="ft-affiliation-card">
        <PopoverTitle className="visually-hidden">Full affiliation</PopoverTitle>
        <PopoverDescription lang={language}>{affiliation}</PopoverDescription>
      </PopoverContent>
    </Popover>
  );
  return (
    <span className="ft-institution" {...actions} {...focus} {...(actions && { tabIndex: 0, role: 'group', 'aria-label': name })}>
      <span className="ft-institution-logo" aria-hidden="true"><InstitutionIcon size={18} aria-hidden="true" /></span>
      <span>{number !== undefined && <sup>{number}</sup>}{name}</span>
    </span>
  );
}

function lookupPlaces(places: string[]) {
  return [...new Set(places)].slice(0, 20);
}

interface BylineSource {
  sourceAffiliations?: string[];
  sourceLanguage?: string;
  resume?: Pick<ReaderPlace, 'byline' | 'institution'> | null;
}

/** The authors, each opening a card with their photo and work, and the institutions or places they list. */
export function PaperAuthors({ paper, sourceAffiliations, sourceLanguage,
  resume = isDesktop() ? readerPlace(window.history.state, paper.id ?? '') : null,
}: BylineSource & { paper: Partial<Paper> }) {
  const authors = useMemo(() => (paper.authors ?? []).map(author => typeof author === 'string' ? { name: author } : author)
    .filter(author => author.name), [paper.authors]);
  const identity = paper.id || paper.doi || paper.arxivId || authors.map(author => `${author.id || author.orcid || ''}:${author.name}`).join('|');
  // The dialog lives in a portal. Keep its trigger through dismissal and Base UI's focus restoration.
  const [active, setActive] = useState<{
    identity: string; places: string[]; institutions: InstitutionTarget[]; fromSource: boolean; focused?: boolean; disclosure?: string | null;
  } | null>(null);
  const held = active?.identity === identity ? active : null;
  const holding = held !== null;
  const reported = useMemo(() => {
    const work = aboutFollowTargets({ institutions: paper.institutions });
    const authorPlaces = [...new Set(authors.map(author => author.affiliation?.trim()).filter((place): place is string => Boolean(place)))];
    const workPlaces = [...new Set((paper.institutions ?? []).filter(place => !work.length || (!place.id && !place.ror))
      .map(place => place.displayName?.trim() || place.display_name?.trim()).filter((place): place is string => Boolean(place)))];
    const fromSource = !authorPlaces.length && !workPlaces.length;
    const places = authorPlaces.length ? authorPlaces : fromSource ? sourceAffiliations ?? [] : workPlaces;
    // Opening Show more can start new lookups while this group has focus.
    // Collect matches from every source when the group releases focus.
    const matches = existingAffiliationMatches(!holding && work.length ? [...new Set([
      ...lookupPlaces(sourceAffiliations ?? []), ...lookupPlaces(authorPlaces), ...lookupPlaces(workPlaces),
    ])] : []);
    return { work, places, matches, fromSource, numbered: authorPlaces.length > 1 };
  }, [authors, holding, paper.institutions, sourceAffiliations]);
  const matches = useSyncExternalStore(reported.matches.subscribe, reported.matches.snapshot, reported.matches.snapshot);
  const institutions = held?.institutions ?? (matches.length
    ? aboutFollowTargets({ institutions: mergeWorkInstitutions(paper.institutions ?? [], matches) })
    : reported.work);
  const fromSource = held?.fromSource ?? reported.fromSource;
  const affiliations = held?.places ?? (institutions.length ? [] : reported.places);
  const hold = (change: { focused?: boolean; disclosure?: string | null }, closing?: string) => setActive(current => {
    if (closing && current?.disclosure !== closing) return current;
    const group = current?.identity === identity ? current : { identity, places: affiliations, institutions, fromSource };
    const next = { ...group, ...change };
    return next.focused || next.disclosure ? next : null;
  });
  const resolvableAffiliations = lookupPlaces(affiliations);
  const numbered = !fromSource && reported.numbered && affiliations.length > 1;
  // FullTextArticle restores focus in a layout effect, so revealed links must exist on this render.
  const resumed = resume?.byline;
  const selected = resume?.institution;
  const reveal = institutions.slice(READER_INSTITUTIONS_SHOWN).some(
    institution => institution.id === selected || institution.externalIds?.ror === selected,
  ) ? selected : undefined;
  const language = fromSource ? sourceLanguage : paper.language;
  return (
    <>
      <BylineGroup key={`authors:${identity}`} group="authors" initiallyExpanded={resumed?.includes('authors')} className="ft-authors" label="Authors" limit={isDesktop() ? DESKTOP_READER_AUTHORS_SHOWN : 6}
        items={authors.map((author, index) => {
            const place = author.affiliation?.trim();
            return (
              <li key={`${author.id || ''}:${author.orcid || ''}:${author.name}:${index}`} className="ft-author-item">
                <AuthorName author={author} paper={paper} />
                {numbered && place && <sup>{affiliations.indexOf(place) + 1}</sup>}
              </li>
            );
        })} />
      <BylineGroup key={`places:${identity}`} group={institutions.length ? 'institutions' : 'affiliations'}
        reveal={reveal} initiallyExpanded={Boolean(reveal || resumed?.includes('institutions') || resumed?.includes('affiliations'))}
        className={institutions.length ? 'ft-institutions' : 'ft-affiliations'} label="Institutions" limit={READER_INSTITUTIONS_SHOWN}
        language={institutions.length ? undefined : language}
        onFocusChange={focused => hold({ focused })}
        items={institutions.length ? institutions.map((institution, index) => (
          <li key={institution.id}><ReaderInstitution institution={institution} loadLogo={index < INSTITUTION_IMAGE_LIMIT} /></li>
        )) : affiliations.map((place, index) => (
          <li key={place}>
            <AffiliationInstitutions affiliation={place} number={numbered ? index + 1 : undefined}
              disclosed={held?.disclosure === place}
              onDisclosure={open => hold({ disclosure: open ? place : null }, open ? undefined : place)}
              resolve={resolvableAffiliations.includes(place)} loadLogo={index < INSTITUTION_IMAGE_LIMIT}
              language={language} />
          </li>
        ))} />
    </>
  );
}

export function PaperByline({ paper, title, ...source }: BylineSource & { paper: Paper; title?: ReactNode }) {
  return (
    <header className="ft-head">
      <h2 className="ft-title">{title ?? <ScientificText>{paper.title}</ScientificText>}</h2>
      <PaperAuthors paper={paper} {...source} />
    </header>
  );
}
