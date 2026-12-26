import type { PropsWithChildren } from 'react';
import type { AppUser } from '../../context/auth-context.tsx';
import type { PublicListPaper } from '../../services/public-list-payload.ts';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { BookOpen } from '@phosphor-icons/react/dist/csr/BookOpen';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { ShareNetwork } from '@phosphor-icons/react/dist/csr/ShareNetwork';
import { getCategoryLabel } from '../../data/categories.ts';
import ScientificText from '../scientific-text.ts';
import { useLanguage } from '../../context/language-context.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { usePublicPageMetadata } from '../../hooks/use-public-page-metadata.ts';
import { readPublicList } from '../../services/public-list-service.ts';
import { safeDoiUrl, safeExternalUrl } from '../../utils/external-url.ts';
import { authorExplorerPath } from '../../utils/explorer-paths.ts';
import { getAbsoluteShareUrl, getPublicListPath, getPublicPaperPath, getShareImage } from '../../utils/public-navigation.ts';
import { isReadTimeout, patientRead, slowNoticeStatus } from '../../utils/bounded-read.ts';
import { useListSharing } from './use-list-sharing.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import PrivacyPopover from '../public/privacy-popover.tsx';
import { OpenEntityItems } from '../explorer/entity-menu-items.tsx';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import './public-list-page.css';

// Keep the rendered list for each history entry so Back has its full height
// before PageTransition restores scroll. Reloads and new visits read afresh.
const publicListVisits = createSessionCache<NonNullable<Awaited<ReturnType<typeof readPublicList>>>>({ maxEntries: 32 });

function arxivUrl(arxivId: unknown) {
  const normalized = String(arxivId || '').trim();
  return /^(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i.test(normalized)
    ? `https://arxiv.org/abs/${encodeURIComponent(normalized).replace('%2F', '/')}`
    : '';
}

function getPublicPaperDestination(paper: PublicListPaper) {
  const path = getPublicPaperPath(paper);
  if (path) {
    return { href: path, internal: true };
  }

  const href = safeExternalUrl(paper?.openUrl)
    || safeDoiUrl(paper?.doi)
    || arxivUrl(paper?.arxivId);
  return href ? { href, internal: false } : null;
}

function formatDate(value: unknown, locale: string) {
  if (!value) return '';
  const date = typeof (value as { toDate?: () => Date })?.toDate === 'function' ? (value as { toDate: () => Date }).toDate() : new Date(value as string);
  return Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date);
}

function PaperLink({ destination, label, children }: PropsWithChildren<{ destination: ReturnType<typeof getPublicPaperDestination>; label: string }>) {
  if (!destination) return children;
  if (destination.internal) {
    return <Link to={destination.href} aria-label={label}>{children}</Link>;
  }
  return (
    <a href={destination.href} target="_blank" rel="noopener noreferrer" aria-label={label}>
      {children}
    </a>
  );
}

function PublicListAuthors({ paper, publicMode }: { paper: PublicListPaper; publicMode: boolean }) {
  const menu = useDesktopMenu();
  const { id, doi, arxivId, authors } = paper;
  const reference = { id, doi, arxivId };
  return (
    <p className="public-list-paper-authors">
      {authors.slice(0, 5).map((name, index) => {
        const actions = menu('Author actions', trigger => {
          const path = authorExplorerPath(name, reference, { publicMode: true });
          const address = path && getAbsoluteShareUrl(path);
          return <>
            <OpenEntityItems name={name} type="author" open={() => trigger.click()} />
            {address && <ContextMenuCopy value={address} link>Copy link</ContextMenuCopy>}
          </>;
        });
        return <Fragment key={index}>{index > 0 && ', '}
          {actions ? <Link {...actions} to={authorExplorerPath(name, reference, { publicMode })}>{name}</Link> : name}
        </Fragment>;
      })}{authors.length > 5 ? ' et al.' : ''}
    </p>
  );
}

function AuthCta({ user, onAuthRequired, label }: { user: AppUser | null; onAuthRequired?: () => void; label: string }) {
  if (user) return <Link className="public-list-auth-cta" to="/lists">{label}</Link>;
  if (onAuthRequired) {
    return <button type="button" className="public-list-auth-cta" onClick={onAuthRequired}>{label}</button>;
  }
  return <Link className="public-list-auth-cta" to="/onboarding" state={{ authRequired: true, returnTo: '/lists' }}>{label}</Link>;
}

export default function PublicListPage({ shareId: shareIdProp, onAuthRequired }: { shareId?: string; buildPaperPath?: typeof getPublicPaperPath; onAuthRequired?: () => void }) {
  const params = useParams();
  const shareId = shareIdProp || params.shareId;
  const { key: locationKey } = useLocation();
  const visitKey = `${shareId}:${locationKey}`;
  const { locale } = useLanguage();
  const { user, onboardingComplete, profileLoadError } = useAuth();
  const sharing = useListSharing(visitKey);
  const [publicList, setPublicList] = useState(() => publicListVisits.get(visitKey) ?? null);
  const [status, setStatus] = useState(publicList ? 'ready' : 'loading');
  const [reloadToken, setReloadToken] = useState(0);

  // Signed in, the app Navbar owns the top of the screen (app.tsx shows it for
  // /public/list/* too); signed out this is the standalone shared-link page and
  // keeps its own brand header. The condition has to track app.tsx's `showNavbar`
  // or the page ends up with two headers, or with none.
  const hasAppChrome = Boolean(user) && Boolean(onboardingComplete) && !profileLoadError;

  useEffect(() => {
    let active = true;
    const cached = publicListVisits.get(visitKey);
    // The retry loop outlives the promise, so leaving the page must stop it.
    const controller = new AbortController();

    const apply = (result: Awaited<ReturnType<typeof readPublicList>>) => {
      if (!active) return;
      if (result) publicListVisits.set(visitKey, result);
      else publicListVisits.delete(visitKey);
      setPublicList(result);
      // `readPublicList` throws rather than returning null when the backend
      // never answered, so a null here really is the server saying "no such
      // list" — this branch can be trusted again.
      setStatus(result ? 'ready' : 'not-found');
    };

    // A share link is the whole page: with no bound, a stalled read left a
    // visitor on the spinner forever with nothing to press. And a bound alone
    // is not enough — a mute connection comes back as a rejection, not as a
    // silence, so "the list could not be loaded" used to appear for a list
    // that was perfectly fine. It stays a wait until an error says otherwise.
    //
    // The read is REST (public-list-service.ts), so it has no SDK stream for the
    // stall kick to rebuild, and a dead network rejects in milliseconds: the
    // slow notice waits until the wait has actually been felt.
    const startedAt = Date.now();
    patientRead(() => readPublicList(shareId!, { signal: controller.signal }), {
      attempts: 3,
      label: 'public list',
      signal: controller.signal,
      onStall: null,
      onSlow: (attemptNumber, info) => {
        const notice = slowNoticeStatus(Date.now() - startedAt, info);
        if (active && !cached && notice) setStatus(notice);
      },
      onLateResult: apply,
    })
      .then(apply)
      .catch(error => {
        if (isReadTimeout(error)) {
          // Budget spent, loop alive: `onLateResult` can still open the list.
          console.warn('The public list did not answer in time', error);
          if (active && !cached) setStatus('stalled');
          return;
        }
        console.error('Error loading public list:', error);
        if (active && !cached) setStatus('error');
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [reloadToken, shareId, visitKey]);

  const updatedAt = useMemo(
    () => formatDate(publicList?.updatedAt, locale),
    [locale, publicList?.updatedAt],
  );

  const metadata = useMemo(() => {
    const fallbackDescription = {
      en: 'Explore a public scientific reading list curated on PaperTok.',
    };
    return {
      route: getPublicListPath(shareId),
      title: publicList ? {
        en: `${publicList.title} | PaperTok public list`,
      } : {
        en: 'Public reading list | PaperTok',
      },
      description: publicList?.description || fallbackDescription,
      image: getShareImage('list'),
      noIndex: status !== 'ready',
    };
  }, [publicList, shareId, status]);
  usePublicPageMetadata(metadata);

  const copy = {
    brand: 'PaperTok',
    publicList: 'Public reading list',
    loading: 'Opening public list...',
    notFoundTitle: 'This list is not available',
    notFoundBody: 'It may have been unpublished or the link may be incomplete.',
    errorTitle: 'The list could not be loaded',
    errorBody: 'Check your connection and try again.',
    slowTitle: 'Still opening this list',
    slowBody: 'This is taking longer than usual. Still trying.',
    stalledTitle: 'Still opening this list',
    stalledBody: 'This is taking unusually long. We are still trying in the background.',
    offlineTitle: 'Still opening this list',
    offlineBody: 'There seems to be no connection. It will open on its own when it comes back.',
    retry: 'Try again',
    papers: (count: number) => `${count} ${count === 1 ? 'paper' : 'papers'}`,
    updated: (date: string) => `Updated ${date}`,
    citations: (count: number) => `${count.toLocaleString(locale)} citations`,
    open: (title: string) => `Open ${title}`,
    empty: 'This public list does not contain any papers yet.',
    authCta: user ? 'Open my lists' : 'Sign in to create a list',
    share: 'Share',
  };

  const pageClass = `public-list-page${hasAppChrome ? ' public-list-page--app' : ''}`;

  // The standalone page's own header, the same one over the wait and over the
  // list. Privacy is for a visitor only: a session has Settings for it, and the
  // switch's own words say "without an account".
  const brandHeader = !hasAppChrome && (
    <header className="public-list-brand">
      <Link to="/feed">{copy.brand}</Link>
      <div className="public-list-brand-actions">
        {status === 'ready' && <span className="public-list-brand-label">{copy.publicList}</span>}
        {!user && <PrivacyPopover />}
        <AuthCta user={user} onAuthRequired={onAuthRequired} label={copy.authCta} />
      </div>
    </header>
  );

  if (status !== 'ready') {
    // 'loading', 'slow' and 'offline' are all still waits: they keep the
    // spinner and the read behind them running. Only the other two are
    // outcomes, and only 'error' is worth a Try again.
    const waiting = status === 'loading' || status === 'slow'
      || status === 'offline' || status === 'stalled';
    const stateCopy = status === 'not-found'
      ? [copy.notFoundTitle, copy.notFoundBody]
      : status === 'error'
        ? [copy.errorTitle, copy.errorBody]
        : status === 'stalled'
            ? [copy.stalledTitle, copy.stalledBody]
          : status === 'offline'
              ? [copy.offlineTitle, copy.offlineBody]
            : status === 'slow'
                ? [copy.slowTitle, copy.slowBody]
                : [copy.loading, ''];
    return (
      <main className={pageClass}>
        {brandHeader}
        <section className="public-list-status" aria-live="polite" aria-busy={waiting}>
          {waiting ? <span className="public-list-spinner" aria-hidden="true" /> : <BookOpen size={30} />}
          <h1>{stateCopy[0]}</h1>
          {stateCopy[1] && <p>{stateCopy[1]}</p>}
          {(status === 'error' || status === 'stalled') && (
            <button type="button" onClick={() => {
              setStatus('loading');
              setReloadToken(token => token + 1);
            }}>
              <ArrowsClockwise size={16} /> {copy.retry}
            </button>
          )}
        </section>
      </main>
    );
  }

  return (
    <main className={pageClass}>
      {brandHeader}

      <div className="public-list-content">
        <section className="public-list-heading">
          <p className="public-list-kicker"><BookOpen size={16} /> {copy.publicList}</p>
          <h1>{publicList!.title}</h1>
          {publicList!.description && <p className="public-list-description">{publicList!.description}</p>}
          <div className="public-list-meta">
            <span>{copy.papers(publicList!.paperCount)}</span>
            {updatedAt && <span>{copy.updated(updatedAt)}</span>}
          </div>
          <div className="public-list-actions">
            <button
              type="button"
              className="public-list-share"
              aria-busy={sharing.busy}
              aria-disabled={sharing.busy}
              onClick={() => { void sharing.run({ shareId, title: publicList?.title }); }}
            >
              <ShareNetwork size={16} aria-hidden="true" />
              {copy.share}
            </button>
          </div>
        </section>

        <section className="public-list-papers" aria-label={copy.papers(publicList!.paperCount)}>
          {publicList!.papers.map((paper, index) => {
            const destination = getPublicPaperDestination(paper);
            return (
              <article className="public-list-paper" key={paper.id}>
                <span className="public-list-paper-index">{String(index + 1).padStart(2, '0')}</span>
                <div className="public-list-paper-body">
                  <div className="public-list-paper-tags">
                    {/* The stored category is the raw arXiv slug (gr-qc); every
                        other screen shows the human label, so this one does too. */}
                    {paper.category && <span>{getCategoryLabel(paper.category)}</span>}
                    {paper.year && <span>{paper.year}</span>}
                  </div>
                  <h2>
                    <PaperLink destination={destination} label={copy.open(paper.title)}>
                      <ScientificText>{paper.title}</ScientificText>
                    </PaperLink>
                  </h2>
                  {paper.authors?.length > 0 && <PublicListAuthors paper={paper} publicMode={!hasAppChrome} />}
                  {/* Through the same KaTeX pass as the title above, and as
                      every other abstract in the app (the feed card, the
                      explorer). This was the one that rendered
                      raw: a shared list of maths papers showed its readers
                      "$G_{2}$-invariant" where every other screen showed the
                      formula. */}
                  {paper.abstract && (
                    <p className="public-list-paper-abstract">
                      <ScientificText>{paper.abstract}</ScientificText>
                    </p>
                  )}
                  <div className="public-list-paper-footer">
                    {/* "0 citations" on every row is noise, not information. */}
                    {Number.isInteger(paper.citations) && paper.citations! > 0 && (
                      <span><Quotes size={14} /> {copy.citations(paper.citations!)}</span>
                    )}
                    {paper.concepts?.slice(0, 3).map(concept => <span key={concept}>{concept}</span>)}
                  </div>
                </div>
              </article>
            );
          })}
          {publicList!.papers.length === 0 && (
            <div className="public-list-empty">
              <span className="public-list-empty-icon" aria-hidden="true"><BookOpen size={20} /></span>
              <p>{copy.empty}</p>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
