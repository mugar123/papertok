import type { KeyboardEvent, MouseEvent, SyntheticEvent, TransitionEvent } from 'react';
import type { Icon, IconWeight } from '@phosphor-icons/react/lib';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { projectCopy, type EditorProjectEntry } from '../../models/latex-editor.ts';
import type { Paper, PaperAuthor, PaperResearchResource } from '../../models/paper.ts';
import type { MarkWriteOptions } from '../../context/write-mark.ts';
import type { interactionMarksOf } from '../../utils/interaction-aliases.ts';
type OpenCopy = Awaited<ReturnType<typeof findOpenAccessCopy>>;
type PaperCardMarks = Partial<ReturnType<typeof interactionMarksOf>>;
export interface PaperCardProps extends PaperCardMarks {
  paper: Paper;
  /**
   * The account's likes, saves and reads are still loading (FeedContext's
   * `savedMarksPending`, a few seconds at most), so `isLiked`, `isSaved` and
   * `isRead` say nothing yet: Like and Save wait and ignore presses, the
   * double tap and the hold included, and the menu leaves out Mark as read.
   */
  marksUnknown?: boolean;
  /**
   * `surface` on a like, a view, a skip and an opened PDF is the card's own
   * (`analyticsSurface`), for the feed to tell a For You card from the same
   * paper elsewhere (forYouCardNotable).
   */
  onLike?: (paper: Paper, surface?: string, options?: MarkWriteOptions) => void | Promise<void>;
  /** A paper shown over Favorites can return to the list by closing its overlay. */
  onOpenFavorites?: () => void;
  onNotInterested?: (paper: Paper) => void | Promise<void>;
  /** The hint under "Not interested" in the card's menu: the feed's own (feed-dismissal.ts), else the account's. */
  notInterestedHint?: string;
  onMarkAsRead?: (paper: Paper) => void | Promise<void>;
  onUnmarkAsRead?: (paper: Paper | string) => void | Promise<void>;
  markPaperViewed?: (id: string, viewerId: string | null | undefined) => void;
  trackViewTime?: (paper: Paper, seconds: number, surface?: string) => void | Promise<void>;
  trackSkip?: (paper: Paper, surface?: string) => void | Promise<void>;
  onOpenPdf?: (paper: Paper, surface: string | undefined, menu: ReaderMenu) => void | Promise<void>;
  /** `surface` overrides the one a quick-save handler reports its saves under. */
  onSaveToList?: (paper: Paper, surface?: string, destination?: QuickSaveDestination) => void | Promise<void>;
  /**
   * Holding Save on a touch screen. Where a tap on Save already opens the list
   * picker it does the same; the feed, whose tap quick-saves to Read later,
   * passes the picker here. `surface` is the card's own (`analyticsSurface`),
   * which the picker's save carries (forYouCardNotable).
   */
  onPickList?: (paper: Paper, surface?: string) => void | Promise<void>;
  getInteractionState?: (paper: Paper) => PaperCardMarks;
  hideScrollHint?: boolean;
  titleAs?: 'h1' | 'h2';
  publicMode?: boolean;
  onAuthRequired?: (reason: string) => void;
  /**
   * The surface this card's events report. Required: a host that left it out
   * used to report 'feed', which counted Search and Lists opens as For You.
   */
  analyticsSurface: string;
  /** One-based feed position. Omitted on standalone and nested papers. */
  position?: number;
  /** A feed request may still supply this paper's missing abstract. */
  abstractLoading?: boolean;
}

import { useDesktopReaderMenu } from '../../hooks/use-desktop-reader-menu.ts';
import { useState, useRef, useCallback, useLayoutEffect, useMemo, useEffect, useEffectEvent, useId, useSyncExternalStore, memo, Suspense } from 'react';
import { askPaperVoiced, isPaperVoiced, subscribeVoicedPapers } from '../../services/read-aloud-service.ts';
import { CATEGORIES } from '../../data/categories.ts';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { Headphones } from '@phosphor-icons/react/dist/csr/Headphones';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { Brain } from '@phosphor-icons/react/dist/csr/Brain';
import { Building } from '@phosphor-icons/react/dist/csr/Building';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { ChartBar } from '@phosphor-icons/react/dist/csr/ChartBar';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { DotsThree } from '@phosphor-icons/react/dist/csr/DotsThree';
import { Cpu } from '@phosphor-icons/react/dist/csr/Cpu';
import { CurrencyCircleDollar } from '@phosphor-icons/react/dist/csr/CurrencyCircleDollar';
import { Dna } from '@phosphor-icons/react/dist/csr/Dna';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Flask } from '@phosphor-icons/react/dist/csr/Flask';
import { Gear } from '@phosphor-icons/react/dist/csr/Gear';
import { GraduationCap } from '@phosphor-icons/react/dist/csr/GraduationCap';
import { Graph } from '@phosphor-icons/react/dist/csr/Graph';
import { Heart } from '@phosphor-icons/react/dist/csr/Heart';
import { Heartbeat } from '@phosphor-icons/react/dist/csr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/csr/Lightning';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { Planet } from '@phosphor-icons/react/dist/csr/Planet';
import { Presentation } from '@phosphor-icons/react/dist/csr/Presentation';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { Sigma } from '@phosphor-icons/react/dist/csr/Sigma';
import { TestTube } from '@phosphor-icons/react/dist/csr/TestTube';
import { Intersect } from '@phosphor-icons/react/dist/csr/Intersect';
import { TrendUp } from '@phosphor-icons/react/dist/csr/TrendUp';
import { UserCheck } from '@phosphor-icons/react/dist/csr/UserCheck';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { useSimilarFeed } from '../../hooks/use-similar-feed.ts';
import { useKeepPage } from '../../hooks/use-keep-page.ts';
import { useIsPageArriving } from '../../hooks/use-page-arrival.ts';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import AuthorDots from './author-dots.tsx';
import { AuthorGrid } from './author-grid.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { toast } from 'sonner';
import { actionStart, toastError, toastForAccount } from '../ui/toast.ts';
import { EmptyState } from '../ui/empty-state.tsx';
import Petri from '../onboarding/petri.tsx';
import { Toggle } from '../ui/toggle.ts';
import { useFollowing } from '../../context/following-context.tsx';
import { getProjectForPaper } from '../../services/open-aire-service.ts';
import { authorDisplayName, authorExplorerPath } from '../../utils/explorer-paths.ts';
import { Link } from 'react-router-dom';
import { useStableNavigate } from '../../hooks/use-stable-navigate.ts';
import { AnimatePresence, motion, useIsPresent, type Variants } from 'framer-motion';
// Before the card's own stylesheet on purpose: paper-card.css restates a few
// of the drawer's box declarations for the two sheets and has to come later
// in the cascade to win them.
import { Drawer, DrawerClose, DrawerContent, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import AbstractSheet from './abstract-sheet.tsx';
import { SourceAttribution } from '../ui/source-attribution.tsx';
import { Dialog, DialogClose, DialogContent } from '../ui/dialog.tsx';
import PaperMenu from './paper-menu.tsx';
import RelatedCardLayer from './related-card-layer.tsx';
import type { PaperMenuAction, PaperMenuOrigin, ReaderCard, ReaderMenu } from './paper-menu.tsx';
import { AcceptedConference, PaperRecordDetails, PaperRecordLinks, PaperTopics, type LibraryAccess } from './paper-record.tsx';
import { citationCommands, paperActions, paperShareUrl, paperShortcuts, shareMethod } from './paper-actions.ts';
import { paperDialogShortcuts, paperLinkShortcut, usePaperShortcuts } from './paper-shortcuts.ts';
import { useZoteroAction } from '../pdf/use-zotero-action.ts';
import { followedOnCard } from '../../utils/follow-reasons.ts';
import { feedReason } from '../../utils/feed-reason.ts';
import { aboutFollowTargets } from './about-follow-targets.ts';
import { INSTITUTION_IMAGE_LIMIT, warmInstitutionImages } from '../../services/institution-image-service.ts';
import { AUTHOR_PORTRAIT_LIMIT, authorPortraitKey, warmAuthorPortraits } from '../../services/author-portrait-service.ts';
import { authorIdentity } from '../../utils/paper-author-identities.ts';
import { AboutPaperDialog, type PaperDialogState } from './about-paper-dialog.tsx';
import { askReadingMinutes } from '../../services/reading-time.ts';
import { useReadingMinutes } from '../../hooks/use-reading-minutes.ts';
import { DesktopAbstract } from './desktop-abstract.tsx';
import { CardTool, LabelTooltip } from './desktop-card-tool.tsx';
import { DesktopPaperCard } from './desktop-paper-card.tsx';
import SkeletonCard from './skeleton-card.tsx';
import './paper-card.css';
import './desktop-feed.css';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import useClipTooltip from '../../hooks/use-clip-tooltip.ts';
import { connectionIsFrugal, lazyWithPreload } from '../../utils/lazy-preload.ts';

// Preloaded once the card settles on a wider screen, so the map can stand in
// the slot on the very frame it is asked for (see the slot's height morph).
const RelatedPapersSheet = lazyWithPreload(() => import('./related-papers-sheet.tsx'));
import useIsPhone from '../../hooks/use-is-phone.ts';
import useMediaQuery from '../../hooks/use-media-query.ts';
import { findOpenAccessCopy } from '../../services/unpaywall-service.ts';
import { findInstitutionAccess } from '../../services/institution-access-service.ts';
import { institutionLabel } from '../../services/institution-service.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { getRelatedResearchResources } from '../../services/data-cite-service.ts';
import { getHuggingFaceResearchResources } from '../../services/hugging-face-service.ts';
import { scheduleSeparatorLineEnds } from './separator-line-ends.ts';
import '../ui/tag.css';
import { getPaperFigures, peekPaperFigures } from '../../services/paper-figure-service.ts';
import { areaAccentForPaper, areaKeyForPaper } from '../../utils/area-accent.ts';
import { acceptedConferenceText, accessStatusForPaper } from '../../utils/paper-status.ts';
import { trialRegistrationUrl, type StudyType } from '../../models/paper-evidence.ts';
import { hasUsableAIAbstract } from '../../utils/ai-explanation-access.ts';
import { sourceAttribution } from '../../utils/source-attribution.ts';
import { abstractStatusText, nextAbstractAnnouncement } from '../../utils/feed-abstract-wait.ts';
import { missingAbstractNotice } from '../../utils/missing-abstract.ts';
import { getPaperClassification } from '../../utils/paper-topic-tags.ts';

/**
 * How still the abstract panel has to be before its clipping is believed: the
 * quiet demanded after the LAST size change, not a wait for the whole travel.
 * A 420ms collapse keeps resetting this, so the reading lands once — after it.
 */
const ABSTRACT_SETTLE_MS = 180;

function hasAbstractOverflow(panel: HTMLElement) {
  return panel.scrollHeight - panel.clientHeight > 1;
}

const STUDY_TYPE_LABELS: Record<StudyType, string> = {
  'randomized-controlled-trial': 'Randomized controlled trial',
  'systematic-review': 'Systematic review',
  'meta-analysis': 'Meta-analysis',
  'practice-guideline': 'Practice guideline',
};
// The abstract's open and resize. paper-card.css reads it as --abstract-motion.
const ABSTRACT_MOTION_MS = 300;
// The abstract ⇄ map swap: the slide and the slot's height (`.pc-slot--morphing`
// in paper-card.css) on one clock.
const SLOT_MORPH_MS = 240;

import { getRelatedPaperIdentity } from '../../utils/related-paper-transition.ts';
import { getCitationGraphDoi, hydrateCitationGraphPaper } from '../../services/citation-graph-service.ts';
import { getSemanticScholarPaperId } from '../../services/related-papers-service.ts';
import { resolveWithin } from '../../utils/async-timing.ts';
import { fullTextQuery, getFullText } from '../../services/full-text-service.ts';
import { openExternalUrl } from '../../services/desktop-links.ts';
import { recordArticleOpening, usePaperOpening } from '../layout/recent-papers.ts';
import {
  isTrustedInlinePdfUrl,
  safeDoiUrl,
  safeExternalUrl,
} from '../../utils/external-url.ts';
import { openFirstTarget, openTargetsForPaper } from '../../utils/paper-open-targets.ts';
import { trackVisibleTime } from '../../utils/visible-time.ts';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { EASE_IN_OUT, EASE_OUT, EASE_OUT_EXPO, animateSize, pulseIcon } from '../../utils/motion-curves.ts';
import { isDesktop } from '../../services/desktop.ts';
import { conferenceVenue, desktopPublication } from './desktop-publication.ts';
import BookmarkListMenu from './bookmark-list-menu.tsx';
import { useRequestedSave, type QuickSaveDestination } from '../../hooks/use-quick-save.ts';
import { hasMenuSelection } from '../layout/desktop-text-selection.ts';
import { createLongPress } from './long-press.ts';

/** An author's name in its grid cell: ellipsed when it does not fit, and only
    then does resting on it show the whole name. */
function ClippedName({ name }: { name: string }) {
  const { ref, ...tooltip } = useClipTooltip();
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger render={<span ref={ref} className="pc-authors-list-name" />}>{name}</TooltipTrigger>
      <TooltipContent>{name}</TooltipContent>
    </Tooltip>
  );
}

// Keep the links mounted across toggles.
// Expanding and collapsing only changes the containing grid.
const InlineAuthors = memo(function InlineAuthors({ paper, publicMode, authorsNamed, trackAuthor }: {
  paper: Paper;
  publicMode: boolean;
  authorsNamed: boolean;
  trackAuthor: () => void;
}) {
  return (
    <AuthorGrid desktop={false} size={authorsNamed ? paper.authors.length : 0}>
      {idx => {
        const author = paper.authors[idx];
        const authorName = authorDisplayName(author);
        const path = authorExplorerPath(author, paper, { publicMode });
        const inner = (
          <>
            <span className="pc-author-avatar" style={{ '--i': 0 }} aria-hidden="true">
              {authorName.charAt(0).toUpperCase()}
            </span>
            <ClippedName name={authorName} />
          </>
        );
        return path ? (
          <Link
            to={path}
            className="pc-authors-list-item pc-author-link"
            onClick={(e) => {
              e.stopPropagation();
              trackAuthor();
            }}
          >
            {inner}
          </Link>
        ) : <span className="pc-authors-list-item">{inner}</span>;
      }}
    </AuthorGrid>
  );
});

// One quiet watermark per research area, engraved in the head of the sheet.
// It replaces the old animated icon constellation: the same visual cue about
// the field, without the haze competing with the type. The desktop card sets
// the same icon in its header.
//
// `ink` is the icon's own extent inside Phosphor's 256-unit box (the paths'
// bounding box, read with getBBox on 2026-10-22), passed as the svg's viewBox:
// every field then fills the same square, where the lightning's 176×240 of
// ink and the trend arrow's 224×144 used to draw at the box's size and read as
// two different sizes. Phosphor draws its maths symbols' fill weight on a
// plate — Sigma, Pi, Function and Radical alike — while every other icon is
// the thing's silhouette, so maths takes the bold weight, the Σ's own shape.
const AREA_WATERMARK_ICONS: Record<keyof typeof CATEGORIES, { Icon: Icon; ink: string; weight?: IconWeight }> = {
  physics: { Icon: Planet, ink: '8 32 240 192' },
  cs: { Icon: Cpu, ink: '16 16 224 224' },
  ai: { Icon: Brain, ink: '12 28 232 196' },
  math: { Icon: Sigma, ink: '52 36 152 184', weight: 'bold' },
  stat: { Icon: ChartBar, ink: '24 32 208 184' },
  econ: { Icon: TrendUp, ink: '16 48 224 144' },
  'q-fin': { Icon: CurrencyCircleDollar, ink: '24 24 208 208' },
  eess: { Icon: Lightning, ink: '40 8 176 240' },
  mech: { Icon: Gear, ink: '23 23 210 210' },
  civil: { Icon: Building, ink: '16 16 224 224' },
  chemeng: { Icon: Flask, ink: '32 24 192 200' },
  med: { Icon: Heartbeat, ink: '16 40 224 192' },
  bio: { Icon: Dna, ink: '56 16 144 224' },
  chem: { Icon: TestTube, ink: '24 24 216 208' },
};

const ENRICHMENT_SETTLE_DELAY_MS = 240;
const SECONDARY_NETWORK_DELAY_MS = 900;
const RELATED_PAPER_HYDRATION_TIMEOUT_MS = 8_000;
// The library lookup says "Checking" only once it has taken this long, the
// delay every loading placeholder waits: a cached answer, or a fast one, goes
// straight from the record's label to the library's.
const LIBRARY_CHECKING_DELAY_MS = 320;
// Once on screen, "Checking" stays at least this long, so it reads as a step
// rather than a flicker when the answer lands just after it appeared.
const LIBRARY_CHECKING_MIN_MS = 1_000;
// How long a press during "Checking" waits for the library before opening
// what the record offers: under the browser's ~5 s of user activation, after
// which the new tab would be blocked.
const LIBRARY_PRESS_WAIT_MS = 3_000;
// Past this wait, a press opens the paper's external target.
const FULL_TEXT_PRESS_WAIT_MS = 1_500;

// Read once at module load, not per render: every card in the feed was
// hitting localStorage on its own render just to show a panel almost nobody
// has on. Whoever flips DEBUG_RANKING reloads to see it -- the same trade
// `shouldLogRanking` (recommendation-engine.ts) makes for the ranking table,
// except that one is read live per batch because a batch is already a
// deliberate, infrequent event, not a per-card render.
//
// try/catch, not `?.`: this runs at module scope, before main.jsx ever calls
// createRoot(...).render(), so nothing has a React tree yet and
// GlobalErrorBoundary cannot catch anything thrown here. `?.` only guards a
// nullish `window.localStorage`; it does nothing when the *getter* itself
// throws, which is exactly what browsers with site storage blocked (Safari
// restricted mode, corporate policy, some extensions) do. An uncaught throw
// here used to mean a white screen on every route, not just the feed.
const SHOW_RANKING_DEBUG = (() => {
  try {
    return typeof window !== 'undefined'
      && window.localStorage?.getItem('DEBUG_RANKING') === 'true';
  } catch {
    return false;
  }
})();

// How far a clipping may stray from the corner it belongs to. Small on
// purpose: the point is that no two papers pin their figures at exactly the
// same angle, not that a figure could turn up anywhere.
const FIGURE_TILT_JITTER_DEG = 2.4;
const FIGURE_SHIFT_JITTER_PX = 14;
/* The idle float, retuned. It was 5–10px over a 6–9.5s round trip — under
   2px per second — behind a 3.2s wait before it even began, so a clipping
   appeared, sat perfectly still for three and a half seconds, and then crept.
   Slow enough that it read as something broken rather than as something
   floating. Twice the distance in half the time is about 4px per second: still
   a drift you would not call motion if asked, but one the eye registers. */
const FIGURE_DRIFT_MIN_PX = 8;
const FIGURE_DRIFT_JITTER_PX = 6;
const FIGURE_DRIFT_MIN_MS = 4_000;
const FIGURE_DRIFT_JITTER_MS = 2_000;
/* Each clipping gets a gradual fade and a gentle settle on separate curves.
   A tighter stagger keeps the four arrivals connected: the last settles at
   480ms, while each image has 300ms to become visible. */
const FIGURE_ENTRANCE_MS = 300;
const FIGURE_ENTRANCE_STAGGER_MS = 60;

/** FNV-1a, the same one `buildHighlightId` uses: short, stable, and enough to
 *  tell four slots of one paper apart. */
function figureHash(fingerprint: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < fingerprint.length; index += 1) {
    hash ^= fingerprint.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * The scatter of one clipping, as custom properties the stylesheet reads.
 *
 * Derived from the paper's own identity and the figure's slot, never from
 * `Math.random()`: a re-render must not walk the figures around the card while
 * someone is reading. Two hashes because five values need more than the four
 * bytes one gives.
 */
function figureScatterStyle(identity: string, index: number, total: number) {
  // The slot goes in front of the identity, not behind it. FNV-1a only
  // avalanches forwards: with the index last, four figures of one paper came
  // out with the same middle bytes and so with the same shift — measured, not
  // assumed. Fed in first, it stirs the whole hash.
  const angles = figureHash(`${index}#${identity}`);
  const motion = figureHash(`${index}#drift#${identity}`);
  const unit = (hash: number, shift: number) => ((hash >>> shift) & 0xff) / 255;
  const signed = (hash: number, shift: number) => unit(hash, shift) * 2 - 1;
  // Slots one and two hug the left edge of the card, three and four the right,
  // so the shift always pushes inward and no amount of jitter can walk a
  // clipping off the page or over the text column. The exception is the pair:
  // with exactly two clippings the second one crosses to the bottom-right
  // corner — see `.pc-figure:nth-child(2):last-child` — and inward for it
  // means leftward, like the right-hand slots.
  const onRight = total === 2 ? index === 1 : index >= 2;
  const inward = onRight ? -1 : 1;
  return {
    '--fig-tilt': `${(signed(angles, 0) * FIGURE_TILT_JITTER_DEG).toFixed(2)}deg`,
    '--fig-shift-x': `${(unit(angles, 8) * FIGURE_SHIFT_JITTER_PX * inward).toFixed(1)}px`,
    '--fig-shift-y': `${(signed(angles, 16) * FIGURE_SHIFT_JITTER_PX).toFixed(1)}px`,
    '--fig-drift': `${(FIGURE_DRIFT_MIN_PX + unit(motion, 0) * FIGURE_DRIFT_JITTER_PX).toFixed(1)}px`,
    '--fig-drift-duration': `${Math.round(FIGURE_DRIFT_MIN_MS + unit(motion, 8) * FIGURE_DRIFT_JITTER_MS)}ms`,
    // The stagger is a delay, and the duration is the same for every slot.
    // The old worry about `animation-fill-mode: backwards` inside the feed's
    // `content-visibility: auto` subtree — that a held first frame is how a
    // figure ends up invisible for good — does not survive the gate this
    // animation already sits behind: the first frame it holds is
    // `opacity: 0`, which is exactly what `.pc-figure:not(.is-loaded)` paints
    // anyway, the class is only on while the card is at least 15% on screen
    // (so the subtree is not being skipped), and it is re-armed on every
    // return. Nothing can be held past the card leaving.
    '--fig-in-delay': `${index * FIGURE_ENTRANCE_STAGGER_MS}ms`,
    '--fig-in-duration': `${FIGURE_ENTRANCE_MS}ms`,
  };
}

function mergeResearchResources(...groups: PaperResearchResource[][]) {
  const seen = new Set();
  return groups.flat().filter(Boolean).filter(resource => {
    const key = `${resource.kind || ''}:${resource.url || resource.id || ''}`.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8);
}

function RelatedPaperCardSkeleton({ leaving = false }) {
  // In the Mac app the page it stands on is arriving, and an empty one would
  // hide that it moves. The keyboard's page does not, and waits in CSS.
  const [visible, setVisible] = useState(isDesktop);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 320);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="related-card-content" role={leaving ? undefined : 'status'} data-leaving={leaving || undefined}>
      {!leaving && <span className="sr-only">Loading paper details</span>}
      {visible && <SkeletonCard />}
    </div>
  );
}

// Longer than its fade (desktop-feed.css), which starts with the first frame
// painted and not with this clock.
const WAIT_LEAVES_MS = 300;

/** The desktop app's wait for a paper opened from Connections. It dissolves
 *  over the paper, which is whole under it from its first frame. A paper that
 *  is ready before the wait was painted shows none. */
function RelatedPaperWait({ over }: { over: boolean }) {
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    if (!over) {
      const frame = requestAnimationFrame(() => setPainted(true));
      return () => cancelAnimationFrame(frame);
    }
    const timer = setTimeout(() => setPainted(false), WAIT_LEAVES_MS);
    return () => clearTimeout(timer);
  }, [over]);
  return (!over || painted) && <RelatedPaperCardSkeleton leaving={over} />;
}

/**
 * The rail toggles sit on the card, which has its own pointer handlers; a
 * press on like, save or read is theirs alone. Base UI runs this before its
 * own click handler, so the state still flips through `onPressedChange`.
 */
const swallowClick = (event: SyntheticEvent) => event.stopPropagation();

// A rejected write can flip the control while a menu is open. Its Save or
// Unlike command must never make the opposite change.
function pressMenuToggle(button: HTMLElement | null | undefined, wasPressed: boolean) {
  if (button?.getAttribute('aria-pressed') === String(wasPressed)) button.click();
}

const PaperCard = memo(function PaperCard({ 
  paper: sourcePaper,
  saveIdentity,
  isLiked = false, 
  isSaved = false, 
  isRead = false, 
  marksUnknown = false,
  onLike = () => {},
  onOpenFavorites,
  onNotInterested = () => {},
  notInterestedHint,
  onMarkAsRead = () => {},
  onUnmarkAsRead = () => {},
  markPaperViewed,
  trackViewTime = () => {},
  trackSkip = () => {},
  onOpenPdf = () => {},
  onSaveToList = () => {},
  onPickList,
  getInteractionState = () => ({}),
  hideScrollHint = false,
  // The title's level: an h2 wherever the card is one of many, the page's h1
  // where it is the page (PublicPaperPage).
  titleAs = 'h2',
  publicMode = false,
  onAuthRequired,
  analyticsSurface,
  position,
  abstractLoading = false,
}: PaperCardProps) {
  // `position` is optional and PaperCard renders on five different surfaces,
  // so it cannot anchor a stable, collision-free id for aria-controls.
  const desktopApp = isDesktop();
  const paper = useMemo(() => desktopApp ? desktopPublication(sourcePaper) : sourcePaper, [desktopApp, sourcePaper]);
  const menu = useDesktopMenu();
  const abstractId = useId();
  const [expanded, setExpanded] = useState(false);
  // Whether the collapsed panel is actually hiding words. The toggle below the
  // abstract only earns its place when there is something to reveal: a short
  // abstract needs no control, and a paper that carries none at all must not
  // offer to expand what it does not have.
  // `null` until the panel has been measured, which is not the same as "fits":
  // the fade below is the honest state to show while the answer is unknown, so
  // a long abstract — the common case — never has one ease in over words that
  // were already painted clear. The toggle keeps treating anything but a firm
  // `true` as "nothing hidden", exactly as it did.
  const [abstractClipped, setAbstractClipped] = useState<boolean | null>(null);
  // On a phone a clipped abstract is read in a sheet rather than unfolded in
  // place (AbstractSheet): on a touch screen, or at phone width (useIsPhone,
  // 600px) whatever the pointer, where the unfolded panel is a few lines tall
  // and scrolls inside the card (2026-10-17). Wider windows unfold in place.
  // There the title opens the same sheet, whether or not the abstract is clipped.
  const [showAbstractSheet, setShowAbstractSheet] = useState(false);
  const closeAbstractSheet = useCallback(() => setShowAbstractSheet(false), []);
  const coarsePointer = useMemo(() => {
    try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
  }, []);
  // Read by the measurement below, which must not re-run when the panel opens:
  // a reading taken while it travels between its two heights is of the height
  // the animation is passing through, not the one it rests at.
  const isExpanded = useEffectEvent(() => expanded);
  const [showHeart, setShowHeart] = useState(false);
  const heartTimer = useRef<number | null>(null);
  useEffect(() => () => clearTimeout(heartTimer.current!), []);
  const [showAuthorsModal, setShowAuthorsModal] = useState(false);
  const authorsInSheet = useMediaQuery('(max-width: 767px)');
  // On a desktop the dots unfold every author under them; a phone
  // keeps the sheet (a tap on the row).
  const [authorsExpanded, setAuthorsExpanded] = useState(false);
  // Every author mounts on the first unfolding and stays. Folded, a paper with hundreds of authors
  // still styled and laid out each name, with a tooltip of its own: Llama 3's card was 2,300
  // elements (list-row.tsx does the same).
  const [authorsNamed, setAuthorsNamed] = useState(false);
  const authorsListId = useId();
  // The sheet is leaving with the page: an author was picked from it. It
  // closes in its leaving pose (`is-leaving`, paper-card.css) — a short drop
  // and a fade on the page's own leaving curve, 0.18 s against the page's
  // 0.2 s — instead of the drawer's slide back down the screen (~0.4 s),
  // which the page's unmount cut off part-way when the card went.
  const [authorsSheetLeaving, setAuthorsSheetLeaving] = useState(false);
  const [relatedView, setRelatedView] = useState<{ view: 'map' | 'list'; pointer: boolean } | null>(null);
  const showRelated = relatedView !== null;
  useKeepPage(showRelated);
  const graphButtonRef = useRef<HTMLButtonElement | null>(null);
  // On a wider screen the connections take the abstract's place in the card;
  // a phone has no room for them there and keeps the bottom sheet. The Mac
  // app gives them the whole window instead (related-papers-sheet.tsx).
  const isPhone = useIsPhone();
  const relatedInline = showRelated && !isPhone && !desktopApp;
  // The slot holds one face at a time: the abstract or the graph. The papers
  // like this one open as a feed of their own (similar-feed-layer.tsx).
  const slotAway = relatedInline;
  const { openSimilar } = useSimilarFeed();
  // Once the connections have stood in the slot, the abstract coming back is
  // a swap, not the card's arrival: it slides in and does not replay that.
  const [slotSwapped, setSlotSwapped] = useState(false);
  const [pendingRelatedPaper, setPendingRelatedPaper] = useState<Paper | null>(null);
  const [selectedRelatedPaper, setSelectedRelatedPaper] = useState<Paper | null>(null);
  const [isClosingRelatedCard, setIsClosingRelatedCard] = useState(false);
  const [isResolvingAccess, setIsResolvingAccess] = useState(false);
  const [resolvedAccess, setResolvedAccess] = useState<{ paperId: string; doi: Paper['doi']; copy: OpenCopy } | null>(null);
  // Keep the action and the About badge on the same DOI, including when
  // metadata changes without replacing the card.
  const [institutionAccess, setInstitutionAccess] = useState<{ key: string; access: LibraryAccess } | null>(null);
  // The library is being asked about this paper at this institution and has
  // not answered within LIBRARY_CHECKING_DELAY_MS: the button says "Checking".
  const [checkingLibraryFor, setCheckingLibraryFor] = useState<string | null>(null);
  // The face the primary button is pushing out (paper-card.css, `.pc-action-out`)
  // and which way: forward to "Checking" or the library, back to the record.
  const [actionPush, setActionPush] = useState<{ from: 'record' | 'checking'; dir: 'forward' | 'back' } | null>(null);
  const [linkedResources, setLinkedResources] = useState<{ paperId: string | null; items: PaperResearchResource[] }>({ paperId: null, items: [] });
  const [isCardVisible, setIsCardVisible] = useState(false);
  // Whether the clippings are lit. Deliberately NOT `isCardVisible`: the two
  // ends of a card's turn on screen want different thresholds, and one flag
  // cannot hold both. It is armed at the same 15% that starts the fetch — late
  // enough that the entrance is still running when the card is centred — and
  // disarmed only once the card is out of view ENTIRELY. Disarming at 15% too
  // meant the outgoing card cut its figures from 0.62 to 0 in one frame with a
  // sliver of it still on screen, which is a flicker the reader would catch on
  // every swipe; a card that is fully gone can be undressed for free.
  const [figuresLit, setFiguresLit] = useState(false);
  const [isCardSettled, setIsCardSettled] = useState(false);
  const [isCardIdle, setIsCardIdle] = useState(false);
  // Which clippings this card has. Born with them when the cache already holds
  // them: `peekPaperFigures` is a plain Map read, so this costs nothing, and it
  // is the difference between a card that arrives whole and one that arrives
  // empty and fills in afterwards. Measured 2026-09-11 coming back from
  // Research: the page reached rest at 237ms and the figures — cached, bytes in
  // the browser, no request — did not exist until 290ms, so their entrance
  // played over a card that had already stopped moving.
  // The desktop card asks for its own (use-paper-figures.ts).
  const knownFigures = () => desktopApp ? [] : peekPaperFigures(paper)?.slice(0, 4) ?? [];
  const [figures, setFigures] = useState(knownFigures);
  const { followedByType, isFollowing } = useFollowing();
  const { institution, user } = useAuth();
  const present = useIsPresent();
  usePaperOpening(user?.uid, paper, desktopApp && present && !publicMode && position === undefined);
  // Stored audio for every paragraph, which listening spends none of the day's papers on.
  const hasCitations = paper.citationCountKnown || (paper.citationCount ?? 0) > 0;
  const voiced = useSyncExternalStore(subscribeVoicedPapers, () => Boolean(user) && isPaperVoiced(paper.id));
  useEffect(() => {
    if (user) askPaperVoiced(paper.id);
  }, [paper.id, user]);
  const { trackEvent } = useAnalyticsConsent();
  // Not `useNavigate`: that subscribes every mounted card to the location
  // (hooks/use-stable-navigate.ts says what it cost).
  const navigate = useStableNavigate();
  
  const followedAuthor = useMemo(() => {
    if (!paper?.authors?.length || !followedByType.author?.length) return null;
    return paper.authors.find(item => isFollowing({
      type: 'author',
      id: (item as PaperAuthor)?.id || (item as PaperAuthor)?.name || item as string,
      name: (item as PaperAuthor)?.name || item as string,
    })) ?? null;
  }, [followedByType.author, isFollowing, paper]);
  const followed = useMemo(
    () => followedOnCard(
      paper?._followedEntityMatches,
      followedAuthor,
      isFollowing,
      match => followedByType[match.type]?.find(entity => entity.canonicalId === match.canonicalId),
      paper?.venueId,
    ),
    [paper?._followedEntityMatches, paper?.venueId, followedAuthor, isFollowing, followedByType],
  );

  const lastTap = useRef(0);
  const abstractRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const relatedCardClosingRef = useRef(false);
  const relatedPreparationRef = useRef<{ identity: string; promise: Promise<Partial<Paper> | null> } | null>(null);
  const relatedHydrationRequestRef = useRef(0);
  const analyticsViewedPaperRef = useRef<string | null>(null);
  const paperViewKey = paper?.id || paper?.doi || paper?.arxivId || 'paper';

  // A NEW paper in the same card. The feed keys its cards by paper so this
  // never fires there, but the overlay surfaces (the explorer, search) hand
  // one mounted card a different paper, and the old paper's
  // clippings must not be painted against the new one. Adjusted during render
  // — React's documented way to reset state when a prop changes — because an
  // effect only runs AFTER the frame that already showed them. The loaded set
  // goes with them: a new paper means new URLs, and carrying the old set over
  // would flash the next paper's frames in before their images.
  const [loadedFigures, setLoadedFigures] = useState(() => new Set<string>());
  const [figuresPaperKey, setFiguresPaperKey] = useState(paperViewKey);
  if (figuresPaperKey !== paperViewKey) {
    setFiguresPaperKey(paperViewKey);
    setFigures(knownFigures());
    setLoadedFigures(new Set());
  }

  useEffect(() => {
    if (!isCardVisible) {
      setIsCardSettled(false);
      setIsCardIdle(false);
      return undefined;
    }

    const settleTimer = setTimeout(() => setIsCardSettled(true), ENRICHMENT_SETTLE_DELAY_MS);
    const idleTimer = setTimeout(() => setIsCardIdle(true), SECONDARY_NETWORK_DELAY_MS);
    return () => {
      clearTimeout(settleTimer);
      clearTimeout(idleTimer);
    };
  }, [isCardVisible]);

  const institutionImageKey = aboutFollowTargets(paper).slice(0, INSTITUTION_IMAGE_LIMIT).map(({ id }) => id).join('|');
  const warmKnownInstitutionImages = useEffectEvent(() => { void warmInstitutionImages(paper, { cachedOnly: true }); });
  useEffect(() => {
    if (desktopApp && isCardIdle && isCardVisible && institutionImageKey && !connectionIsFrugal()) warmKnownInstitutionImages();
  }, [desktopApp, isCardIdle, isCardVisible, institutionImageKey]);

  const portraitImageKey = paper.authors.slice(0, AUTHOR_PORTRAIT_LIMIT).map(author => authorPortraitKey(authorIdentity(author))).filter(Boolean).join('|');
  const warmKnownPortraits = useEffectEvent(() => { void warmAuthorPortraits(paper, { cachedOnly: true }); });
  useEffect(() => {
    if (desktopApp && isCardIdle && isCardVisible && portraitImageKey && !connectionIsFrugal()) warmKnownPortraits();
  }, [desktopApp, isCardIdle, isCardVisible, portraitImageKey]);

  useEffect(() => {
    let active = true;
    if (!isCardIdle || !paper?.doi || paper.openAccess || paper.pdfUrl || paper.openAccessPdfUrl || paper.citationMetadataResolved) {
      return () => { active = false; };
    }

    void findOpenAccessCopy(paper.doi).then(openCopy => {
      if (active && openCopy) setResolvedAccess({ paperId: paper.id, doi: paper.doi, copy: openCopy });
    });

    return () => { active = false; };
  }, [isCardIdle, paper?.citationMetadataResolved, paper?.doi, paper?.id, paper?.openAccess, paper?.openAccessPdfUrl, paper?.pdfUrl]);

  useEffect(() => {
    let active = true;
    const baseResources = paper?.researchResources || [];
    setLinkedResources({ paperId: paper?.id, items: baseResources });
    if (!isCardIdle) return () => { active = false; };

    const providers = new Set([paper?.sources?.primary, ...(paper?.sources?.enrichedBy || [])]);
    const requests = [];
    if (paper?.doi) requests.push(getRelatedResearchResources(paper.doi, { title: paper.title }));
    if (paper?.arxivId && providers.has('huggingface')) {
      requests.push(getHuggingFaceResearchResources(paper.arxivId));
    }
    if (requests.length === 0) return () => { active = false; };

    void Promise.allSettled(requests).then(results => {
      if (!active) return;
      const remoteResources = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
      setLinkedResources({
        paperId: paper.id,
        items: mergeResearchResources(baseResources, remoteResources),
      });
    });
    return () => { active = false; };
  }, [isCardIdle, paper?.arxivId, paper?.doi, paper?.id, paper?.researchResources, paper?.sources, paper?.title]);

  useEffect(() => {
    if (!cardRef.current || showRelated || selectedRelatedPaper) return;
    // Every stretch on screen is reported, skips included, so the time per
    // paper averages over what was seen and not only over what was read.
    const reportViewTime = (seconds: number) => {
      if (seconds >= 1.0) void trackViewTime(paper, seconds, analyticsSurface);
      else if (seconds > 0.1) void trackSkip(paper, analyticsSurface);
      if (seconds > 0.1) {
        void trackEvent('paper_dwell', { surface: analyticsSurface, position, seconds, paper_id: paper.id });
      }
    };
    const visibleTime = trackVisibleTime(document, reportViewTime, undefined,
      markPaperViewed ? () => markPaperViewed(paper.id, user?.uid) : undefined);
    // A fractional snap can leave a strip of the previous card visible.
    // Reset its entrance in the last half percent, before that rounding error.
    const figureExit = desktopApp ? 0.005 : 0;
    const observer = new IntersectionObserver(
      (entries) => {
        // A fast reversal can queue multiple crossings before this callback.
        // On desktop the newest one owns the shortcuts and figure controls.
        const entry = entries[desktopApp ? entries.length - 1 : 0];
        const visible = entry.isIntersecting && entry.intersectionRatio >= 0.15;
        // A control of a card that left would keep the arrow keys. The feed
        // takes the focus back, so they go on paging from the card in view.
        if (desktopApp && !visible && entry.target.contains(document.activeElement)) {
          entry.target.closest<HTMLElement>('.feed-container')?.focus({ preventScroll: true });
        }
        setIsCardVisible(visible);
        if (visible) setFiguresLit(true);
        else if (!entry.isIntersecting || entry.intersectionRatio < figureExit) setFiguresLit(false);
        if (entry.isIntersecting && entry.intersectionRatio > 0.5) {
          if (analyticsViewedPaperRef.current !== paperViewKey) {
            analyticsViewedPaperRef.current = paperViewKey;
            void trackEvent('paper_view', { surface: analyticsSurface, position, paper_id: paper.id });
          }
        }
        visibleTime.setInView(entry.isIntersecting && entry.intersectionRatio > 0.5);
      },
      { threshold: [figureExit, 0.15, 0.5] }
    );
    observer.observe(cardRef.current);

    return () => {
      observer.disconnect();
      visibleTime.stop();
    };
  }, [analyticsSurface, desktopApp, paper, paperViewKey, position, selectedRelatedPaper, showRelated, trackEvent, trackViewTime, trackSkip, markPaperViewed, user?.uid]);

  useEffect(() => {
    let active = true;
    // The settle timer is for a card that arrived WITHOUT its clippings: it
    // keeps a fetch off the frames the card is still arriving on. One that was
    // born with them has nothing to wait for and nothing to ask.
    if (desktopApp || !isCardSettled || figures.length > 0) return () => { active = false; };
    void getPaperFigures(paper).then(found => {
      // Four is what the margins hold either side of the sheet.
      if (active && found.length > 0) setFigures(found.slice(0, 4));
    });
    return () => { active = false; };
  }, [desktopApp, isCardSettled, paper, figures.length]);

  // Held still across renders: the scatter is already deterministic, and a
  // stable object means React never rewrites the inline styles either.
  const scatteredFigures = useMemo(
    () => figures.map((item, index) => ({
      item,
      style: figureScatterStyle(paperViewKey, index, figures.length),
    })),
    [figures, paperViewKey],
  );

  // Which clippings have their picture. A figure is not shown on the strength of
  // having a URL — see `.pc-figure:not(.is-loaded)` — so this is what lets it in.
  //
  // Having the bytes is only half of it. The entrance is a CSS animation that
  // starts when the element is given it, so gating it on `load` alone tied it to
  // something that happens exactly once in a picture's life, and the reader
  // often was not looking when it did. Measured 2026-09-11, production build,
  // real session, the reader's own path (feed -> institution -> back): coming
  // back, the FIRST frame the figures existed they already carried `is-loaded`
  // and `figureClipIn@0` — the pictures were in the browser's cache, so
  // `complete` was true the instant the <img> attached — and the 620ms entrance
  // ran 262ms into a 300ms page transition. From then on `figureClipIn` was gone
  // from `getAnimations()` altogether: four of seven clippings reached the
  // screen with their entrance already spent, which is the "they are just there"
  // the reader reported.
  //
  // So `is-loaded` means the picture is in hand AND the card is in front of the
  // reader. It falls away when the card leaves — off screen, where nothing is
  // seen going — and comes back when the card does, and an element being given
  // an animation again is what restarts it. This is also what the rest of the
  // card already does: the `appear` arrival is on the pieces unconditionally and plays
  // every time they mount, rather than once per paper. The state itself is
  // declared with `figures`, where a new paper resets both.
  const markFigureLoaded = useCallback((url: string) => {
    setLoadedFigures(current => (current.has(url) ? current : new Set(current).add(url)));
  }, []);
  // `load` can fire before an async-decoded picture is ready to paint;
  // `decode()` resolves once it is. A refusal still shows what loaded.
  // A cached image can finish before React attaches `onLoad`, and then the
  // event never comes: the ref catches the ones already done on mount.
  const figureImageProps = (url: string) => ({
    ref: (node: HTMLImageElement | null) => {
      if (node?.complete && node.naturalWidth > 0 && !loadedFigures.has(url)) revealFigure(node, url);
    },
    onLoad: (event: SyntheticEvent<HTMLImageElement>) => revealFigure(event.currentTarget, url),
  });
  const decodingFigures = useRef(new WeakMap<HTMLImageElement, string>());
  function revealFigure(image: HTMLImageElement, url: string) {
    if (decodingFigures.current.get(image) === url) return;
    decodingFigures.current.set(image, url);
    void image.decode().catch(() => {}).then(() => {
      if (decodingFigures.current.get(image) !== url) return;
      decodingFigures.current.delete(image);
      if (image.isConnected && image.getAttribute('src') === url && image.complete && image.naturalWidth > 0) {
        markFigureLoaded(url);
      }
    });
  }

  // A clipping comes back WITH its page, not on a clock of its own.
  //
  // Coming back to the feed the card remounts, the pictures are cached, and
  // `is-loaded` lands within a frame or two — so the full entrance replays while
  // the page is still travelling. Measured 2026-09-12 (production build, real
  // session, back from an author page onto a card with four clippings): it
  // started on the FIRST frame of the return and was still running 450ms after
  // the page had stopped; at the frame the page came to rest the four sat at
  // 0.49, 0.33, 0.10 and 0.00 of their resting 0.62, the last finishing near
  // 750ms — while the card's own words were already where they had been left.
  //
  // Same rule the entity hero's settle answers to: ONE OWNER PER ARRIVAL. Ask
  // `useIsPageArriving` at the instant the clippings are handed the entrance,
  // and if the page is travelling right then they RESUME instead — the stagger,
  // the rise and the scale go, a plain fade on the page's clock stays
  // (paper-card.css). Taking the animation away altogether was tried the same
  // night and reverted: the clippings then appeared in one frame, and a jump
  // reads worse than a tail.
  //
  // It is not the page's arrival DIRECTION: that attribute stays on the root for
  // the whole visit and would silence every card scrolled to afterwards, which
  // is what 41cd627 fixed. This gate lasts exactly as long as the transition.
  const isPageArriving = useIsPageArriving();
  const [figuresResumed, setFiguresResumed] = useState(false);
  const figuresVerdictRef = useRef(false);
  const figuresShown = figuresLit && figures.some((item) => loadedFigures.has(item.url));

  // A layout effect, so the verdict is in before the frame is painted: React
  // flushes a state update made here before paint, and the entrance never gets
  // a frame of its own to flash in.
  useLayoutEffect(() => {
    if (!figuresShown) {
      figuresVerdictRef.current = false;
      setFiguresResumed(false);
      return;
    }
    if (figuresVerdictRef.current) return;
    figuresVerdictRef.current = true;
    if (isPageArriving()) setFiguresResumed(true);
  }, [figuresShown, isPageArriving]);

  const [project, setProject] = useState<Awaited<ReturnType<typeof getProjectForPaper>>>(null);
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  useEffect(() => {
    let isMounted = true;
    if (!isCardIdle || !paper) return;
    void getProjectForPaper(paper.arxivId, paper.doi).then(proj => {
      if (isMounted && proj) {
        setProject(proj);
      }
    });
    return () => { isMounted = false; };
  }, [isCardIdle, paper]);

  /* Opening the abstract or the author list must only grow the card
     downward. Two things anchored it elsewhere: the sheet is centred in the
     card (on a tall screen it grew both ways), and its content is bottom-
     anchored inside it (once at full height, growing pushed the title up).
     While either is open, both are pinned where they stand: the sheet's top
     in the card, the body's top in the sheet. Measured on the press, before
     the state flips: the open abstract changes its flex and its ceiling in
     the very commit that opens it, so by the layout effect the centred sheet
     had already grown and re-centred, and the pin froze the shifted position
     (the kicker sat 55px higher while open, measured 2026-10-16). Closing
     shrinks back from the bottom; once that has finished everything is where
     it started, and the pins are let go. */
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const sheetGrown = expanded || authorsExpanded || slotAway;
  // The field's glyph stands on the authors' rule, and the author list opens
  // above that rule: held at its closed height, the glyph stays put behind
  // the names instead of sliding down with the rule.
  const watermarkRef = useRef<HTMLSpanElement | null>(null);
  // The web metadata row hides separators at line ends.
  const metaRef = useRef<HTMLDivElement | null>(null);
  // Late citation counts can change the line breaks; the observer covers resizes.
  useLayoutEffect(() => scheduleSeparatorLineEnds(metaRef.current), [paper.id, paper.citationCount, paper.year]);
  useEffect(() => {
    const meta = metaRef.current;
    if (!meta) return undefined;
    const observer = new ResizeObserver(() => scheduleSeparatorLineEnds(meta));
    observer.observe(meta);
    return () => observer.disconnect();
  }, []);
  const holdWatermark = () => {
    const mark = watermarkRef.current;
    if (!mark || mark.style.height) return;
    mark.style.height = `${mark.getBoundingClientRect().height}px`;
    mark.style.bottom = 'auto';
  };
  const pinSheet = () => {
    const sheet = sheetRef.current;
    const frame = sheet?.parentElement;
    const body = sheet?.querySelector<HTMLElement>(':scope > .pc-body');
    if (!sheet || !frame || !body || sheet.dataset.pinned) return;
    const sheetTop = sheet.getBoundingClientRect().top - frame.getBoundingClientRect().top
      - parseFloat(getComputedStyle(frame).paddingTop);
    const bodyTop = body.getBoundingClientRect().top - sheet.getBoundingClientRect().top
      - parseFloat(getComputedStyle(sheet).paddingTop);
    sheet.dataset.pinned = 'true';
    sheet.style.alignSelf = 'flex-start';
    sheet.style.marginTop = `${sheetTop}px`;
    sheet.style.maxHeight = `calc(100% - ${sheetTop}px)`;
    sheet.style.justifyContent = 'flex-start';
    body.style.marginTop = `${bodyTop}px`;
  };
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    const body = sheet?.querySelector<HTMLElement>(':scope > .pc-body');
    if (!sheet || !body) return undefined;
    if (sheetGrown) {
      // Opened some other way than a press: pin late rather than not at all.
      pinSheet();
      return undefined;
    }
    if (!sheet.dataset.pinned) return undefined;
    // The longest of the closing transitions: the abstract's 0.42s.
    const release = setTimeout(() => {
      delete sheet.dataset.pinned;
      sheet.style.alignSelf = '';
      sheet.style.marginTop = '';
      sheet.style.maxHeight = '';
      sheet.style.justifyContent = '';
      body.style.marginTop = '';
    }, 460);
    return () => clearTimeout(release);
  }, [sheetGrown]);

  /* The panel's height, opening and closing. Its ceiling goes from a length
     to `100%` of a body with no definite height, which no transition can
     interpolate, so it used to jump open in one frame. The height it had on
     the press and the one it lands on are both measurable; the panel travels
     between them on the card's clock. Reduced motion keeps the jump. */
  const abstractFromHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const panel = abstractRef.current;
    const from = abstractFromHeight.current;
    abstractFromHeight.current = null;
    if (!panel || from == null || prefersReducedMotion) return;
    // `overflowY: hidden` for the length of the travel: the open panel
    // scrolls (`overflow-y: auto`), and with its content taller than the box
    // mid-way a scrollbar would come and go and re-wrap the text.
    animateSize(panel, 'maxHeight', from, ABSTRACT_MOTION_MS, EASE_OUT_EXPO, { overflowY: 'hidden' });
  }, [expanded, prefersReducedMotion]);

  /* And the slot's height morphs from the face it had to the one it gets, on
     a CSS transition (paper-card.css, ABSTRACT_MOTION_MS) that a second press
     retargets from wherever it is. The target is read before the first
     frame: the arriving face as the column will finally hold it, squeezed on
     a short card. The face is laid out at that size from the start and the
     slot opens over it, so the map measures its plot once. Read later, the
     face first stood at its full height and then shrank when the slot let
     go, and the map laid its papers out twice. A face that cannot render yet
     (its chunk still loading) has no height to go to, and simply arrives. */
  const slotRef = useRef<HTMLDivElement | null>(null);
  const slotTrackRef = useRef<HTMLDivElement | null>(null);
  const slotFromHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    const track = slotTrackRef.current;
    const from = slotFromHeight.current;
    slotFromHeight.current = null;
    if (!slot || !track || from == null || prefersReducedMotion) return undefined;
    slot.classList.remove('pc-slot--morphing');
    slot.style.height = '';
    track.style.height = '';
    const to = slot.offsetHeight;
    if (to === 0 || Math.abs(to - from) < 2) return undefined;
    track.style.height = `${to}px`;
    slot.style.height = `${from}px`;
    slot.classList.add('pc-slot--morphing');
    // Commit the starting height, so the next one is a transition to it.
    slot.getBoundingClientRect();
    slot.style.height = `${to}px`;
    const land = setTimeout(() => {
      slot.classList.remove('pc-slot--morphing');
      slot.style.height = '';
      track.style.height = '';
    }, SLOT_MORPH_MS + 60);
    return () => clearTimeout(land);
  }, [slotAway, prefersReducedMotion]);

  /**
   * What the panel is showing, and a key that changes only when the words do.
   *
   * A list hands this card a stored copy of a paper, which carries no
   * abstract at all: `serializeLibraryPaper` keeps a
   * title, authors and a truncated summary, not the text. So a paper opened
   * from Favourites paints "Abstract unavailable." and then, a beat later,
   * arXiv and OpenAlex answer with the real thing.
   *
   * The key is not the text itself. A 1,500-character paragraph as a React key
   * is paid for on every render, and all this has to answer is whether these
   * are the same words as before.
   */
  const abstractText = hasUsableAIAbstract(paper.abstract) ? paper.abstract : null;
  const abstractContent = useMemo(() => abstractText && <ScientificText>{abstractText}</ScientificText>, [abstractText]);
  const abstractAttribution = sourceAttribution(paper);
  const missingAbstract = missingAbstractNotice(paper);
  // The words, or the state that says there are none, cross on these.
  const abstractSwap = {
    initial: { opacity: 0 },
    animate: {
      opacity: 1,
      transition: { duration: prefersReducedMotion ? 0.1 : 0.34, ease: EASE_OUT_EXPO },
    },
    exit: {
      opacity: 0,
      transition: { duration: prefersReducedMotion ? 0.08 : 0.18, ease: EASE_OUT },
    },
  };
  const slotSlide = {
    enter: (direction: number) => ({
      opacity: 0,
      transform: `translateX(${prefersReducedMotion ? 0 : direction * 40}px)`,
    }),
    center: {
      opacity: 1,
      transform: 'translateX(0px)',
      transition: {
        duration: prefersReducedMotion ? 0.12 : SLOT_MORPH_MS / 1000, ease: EASE_IN_OUT,
      },
    },
    exit: (direction: number) => ({
      opacity: 0,
      transform: `translateX(${prefersReducedMotion ? 0 : -direction * 40}px)`,
      transition: { duration: prefersReducedMotion ? 0.08 : 0.2, ease: EASE_OUT },
    }),
  } satisfies Variants;
  const abstractKey = abstractText
    ? `abstract:${abstractText.length}:${abstractText.slice(0, 24)}`
    : abstractLoading ? 'abstract:loading' : 'abstract:none';

  // The abstract's live region says "Loading abstract" while a feed request
  // may still supply it, then how the wait ended (nextAbstractAnnouncement).
  // Adjusted during render, like `figuresPaperKey` above, so the words change
  // in the frame the face does.
  const abstractRender = { awaiting: abstractLoading && !abstractText, hasText: Boolean(abstractText), visible: isCardVisible };
  const [abstractAnnouncement, setAbstractAnnouncement] = useState(() => nextAbstractAnnouncement(undefined, abstractRender));
  const nextAnnouncement = nextAbstractAnnouncement(abstractAnnouncement, abstractRender);
  if (nextAnnouncement !== abstractAnnouncement) setAbstractAnnouncement(nextAnnouncement);
  const abstractStatus = abstractStatusText(nextAnnouncement, isCardVisible);

  // The paragraph the panel is showing, the height it stands at, and the way to
  // end a resize that is still running.
  const lastAbstractParagraph = useRef<HTMLParagraphElement | null>(null);
  const lastAbstractHeight = useRef<number | null>(null);
  const settleAbstractResize = useRef<(() => void) | null>(null);

  /**
   * The height is tracked by an observer rather than measured on every render,
   * and that is not a micro-optimisation: the swap below is committed by
   * AnimatePresence's own state, which re-renders the paragraph WITHOUT
   * re-rendering this card. Measuring per render was therefore both too often
   * and, at the one moment it matters, not often enough — the first build of
   * this ran the panel's growth 390ms after the words had already changed,
   * which is the jump it was meant to remove plus a bounce afterwards.
   */
  useEffect(() => {
    const node = abstractRef.current;
    if (!node) return undefined;
    lastAbstractHeight.current = node.offsetHeight;
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      lastAbstractHeight.current = node.offsetHeight;
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      settleAbstractResize.current?.();
    };
    // The panel is a new node each time the connections give its place back.
  }, [slotAway]);

  /**
   * Whether the collapsed panel is hiding words, which is the only thing that
   * earns the toggle below it a place on the card.
   *
   * Two things make the reading harder than `scrollHeight > clientHeight`.
   *
   * The panel is sized by the flex room its siblings leave, and that is not
   * resolved in the commit that mounts it — measuring there reads a box with no
   * height yet and calls every abstract clipped. Hence the frame's wait.
   *
   * And a collapse looks from here like a storm of resizes whose early frames
   * still report the open height, so they answer "nothing is hidden" about a
   * panel that is mid-travel. Reading only once the size has been quiet for a
   * moment takes the settled answer instead of one the transition passed
   * through, which is also what stops the button blinking out and back.
   *
   * `isExpanded()` rather than `expanded` keeps all of this out of the effect's
   * dependencies: an open panel clips nothing, and re-running on open would
   * throw away the verdict that earned the button its place.
   */
  useEffect(() => {
    // The desktop card measures its own (desktop-abstract.tsx).
    if (desktopApp) return undefined;
    if (!abstractText) {
      setAbstractClipped(false);
      return undefined;
    }
    // With the connections up the abstract is only leaving: the verdict it
    // had stays, or its button blinks on the face sliding out.
    if (slotAway) return undefined;
    let alive = true;
    let settleTimer: number | null = null;
    const read = () => {
      const node = abstractRef.current;
      if (!alive || !node || isExpanded()) return;
      // While the slot holds a passing height the box is not the abstract's
      // own, and an answer read from it blinks the button: ask again later.
      if (slotRef.current?.classList.contains('pc-slot--morphing')) {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(read, ABSTRACT_SETTLE_MS);
        return;
      }
      const clipped = hasAbstractOverflow(node);
      setAbstractClipped(clipped);
      // The panel's height is whatever the flex room leaves, so its edge
      // fell mid-line and the fade ended on half a row of letters. The mask
      // stops at the last whole line instead (`--pc-abstract-cut`, paper-card.css).
      const words = node.querySelector<HTMLElement>(':scope > p');
      const line = words ? parseFloat(getComputedStyle(words).lineHeight) : 0;
      const shown = Math.max(0, node.clientHeight - (words?.offsetTop ?? 0));
      const cut = clipped && line > 0 ? shown % line : 0;
      node.style.setProperty('--pc-abstract-cut', `${cut}px`);
    };
    const settle = () => {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(read, ABSTRACT_SETTLE_MS);
    };
    const frame = requestAnimationFrame(() => requestAnimationFrame(read));
    const node = abstractRef.current;
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(settle);
    if (node && observer) observer.observe(node);
    window.addEventListener('resize', settle);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      if (settleTimer) clearTimeout(settleTimer);
      observer?.disconnect();
      window.removeEventListener('resize', settle);
    };
  }, [abstractKey, abstractText, desktopApp, slotAway]);

  /**
   * The other half of the swap: the panel eases between the height it had and
   * the height the new words need, on the card's own curve and duration.
   *
   * The words were the smaller half of the problem. The sheet is bottom
   * anchored (`justify-content: flex-end`), so one line of "Abstract
   * unavailable." becoming a full column of text threw the title, the authors
   * and the badges upward in a single frame — the reader's eye lost the line it
   * was on.
   *
   * It hangs off the paragraph's ref, which is the only hook that fires in the
   * commit that actually replaces the element, and it fires before the browser
   * paints it: the height the panel jumped to is measured and put back in the
   * same breath, so what is painted is the first frame of the transition rather
   * than the jump.
   */
  const attachAbstractBody = useCallback((paragraph: HTMLParagraphElement | null) => {
    const previous = lastAbstractParagraph.current;
    // Detaching. `previous` has to survive it: it is what the attach of the
    // paragraph replacing this one compares itself against.
    if (!paragraph) return;
    lastAbstractParagraph.current = paragraph;

    const node = abstractRef.current;
    const from = lastAbstractHeight.current;
    // First words on the card, or a re-attach of the same ones (this callback
    // changes identity when the panel opens): nothing has been replaced.
    if (!node || !previous || previous === paragraph || from === null) return;
    // Open, the panel is sized by the room its siblings leave rather than by
    // its own text, so there is no height to travel — only the words change.
    if (expanded || prefersReducedMotion) return;

    // A swap on top of a swap starts from wherever the panel has got to, which
    // is what `from` already holds; this only hands the height back so the
    // measurement below is of the text and not of the animation.
    settleAbstractResize.current?.();
    const target = node.offsetHeight;
    if (Math.abs(target - from) < 1) return;

    node.style.height = `${from}px`;
    node.classList.add('pc-abstract--resizing');
    // Read back, or the browser folds both heights into one style change and
    // there is nothing left to transition between.
    void node.offsetHeight;
    node.style.height = `${target}px`;

    let backstop: number | null = null;
    const settle = () => {
      clearTimeout(backstop!);
      settleAbstractResize.current = null;
      node.style.height = '';
      node.classList.remove('pc-abstract--resizing');
      lastAbstractHeight.current = node.offsetHeight;
    };
    // `transitionend` below does the finishing. This only covers the case where
    // it never arrives — an interrupted transition fires nothing — because an
    // inline height left behind would pin the panel at that size for good.
    backstop = setTimeout(settle, ABSTRACT_MOTION_MS + 120);
    settleAbstractResize.current = settle;
  }, [expanded, prefersReducedMotion]);

  // The clipped abstract's door on a phone: the sheet, not the fold. Once the
  // panel is open (a fine pointer got it there) the toggle closes it as ever.
  const readsInSheet = (coarsePointer || isPhone) && abstractClipped === true && !expanded;
  const titleOpensSheet = (coarsePointer || isPhone) && Boolean(abstractText);
  const toggleAbstract = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    const panel = abstractRef.current;
    if (!panel) return;
    if (expanded) {
      panel.scrollTop = 0;
      setExpanded(false);
      return;
    }
    if (!abstractText || abstractClipped !== true) return;
    if (coarsePointer || isPhone) {
      setShowAbstractSheet(true);
      return;
    }
    abstractFromHeight.current = panel.offsetHeight;
    pinSheet();
    setExpanded(true);
  };

  const handleAbstractTransitionEnd = (event: TransitionEvent) => {
    // The panel has finished travelling between two abstracts: hand its height
    // back to the layout before anything else moves it.
    if (event.propertyName === 'height') settleAbstractResize.current?.();
    if (!expanded && event.propertyName === 'max-height' && abstractRef.current) {
      abstractRef.current.scrollTop = 0;
    }
  };

  const isReadActive = isRead;
  const activeRelatedPaper = selectedRelatedPaper || pendingRelatedPaper;
  const selectedRelatedState = activeRelatedPaper
    ? getInteractionState(activeRelatedPaper) || {}
    : {};

  /**
   * The related card is a Base UI Dialog (ui/dialog.jsx). Closing — the back
   * button, Escape, all of them arrive as `onOpenChange(false)` — flips
   * `isClosingRelatedCard`, which takes `open` down and lets the primitive
   * play `relatedCardOut` (paper-card.css); the paper is only let go of in
   * `finishRelatedCardClose`, from `onOpenChangeComplete(false)`, once that
   * has finished. No timer stands in for the animation any more, and with
   * reduced motion (no animation) the primitive reports the close at once.
   */
  const closeRelatedCard = useCallback(() => {
    if (relatedCardClosingRef.current) return;
    relatedCardClosingRef.current = true;
    relatedHydrationRequestRef.current += 1;
    setIsClosingRelatedCard(true);
  }, []);

  const finishRelatedCardClose = useCallback(() => {
    if (!relatedCardClosingRef.current) return;
    relatedCardClosingRef.current = false;
    relatedPreparationRef.current = null;
    setPendingRelatedPaper(null);
    setSelectedRelatedPaper(null);
    setIsClosingRelatedCard(false);
  }, []);

  useEffect(() => () => {
    relatedHydrationRequestRef.current += 1;
  }, []);

  const closeRelatedSheet = useCallback(() => {
    setRelatedView(null);
    if (!desktopApp) return;
    // Leaving the graph from the sidebar takes the paper over it along.
    relatedHydrationRequestRef.current += 1;
    relatedCardClosingRef.current = false;
    relatedPreparationRef.current = null;
    setPendingRelatedPaper(null);
    setSelectedRelatedPaper(null);
    setIsClosingRelatedCard(false);
  }, [desktopApp]);

  const prepareRelatedPaper = useCallback((relatedPaper: Paper) => {
    const identity = getRelatedPaperIdentity(relatedPaper);
    const promise = resolveWithin(
      hydrateCitationGraphPaper(relatedPaper),
      RELATED_PAPER_HYDRATION_TIMEOUT_MS,
      relatedPaper,
    );
    relatedPreparationRef.current = { identity, promise };
    return promise;
  }, []);

  const relatedOrigin = useRef<HTMLElement | null>(null);
  const selectRelatedPaper = useCallback((relatedPaper: Paper, origin?: HTMLElement | null) => {
    relatedOrigin.current = origin ?? null;
    relatedCardClosingRef.current = false;
    setIsClosingRelatedCard(false);
    if (!desktopApp) setRelatedView(null);
    setPendingRelatedPaper(relatedPaper);
    setSelectedRelatedPaper(null);

    const identity = getRelatedPaperIdentity(relatedPaper);
    const preparation = relatedPreparationRef.current?.identity === identity
      ? relatedPreparationRef.current.promise
      : prepareRelatedPaper(relatedPaper);
    const requestId = relatedHydrationRequestRef.current + 1;
    relatedHydrationRequestRef.current = requestId;
    void Promise.resolve(preparation).then(preparedPaper => {
      if (relatedHydrationRequestRef.current !== requestId || relatedCardClosingRef.current) return;
      setSelectedRelatedPaper((preparedPaper || relatedPaper) as Paper);
      setPendingRelatedPaper(null);
    });
  }, [desktopApp, prepareRelatedPaper]);

  // The host's quick save reports the host's surface; the paper opened from
  // Connections saves under `connections`, where its views are counted.
  const saveRelatedPaper = useCallback(
    (relatedPaper: Paper, _surface?: string, destination?: QuickSaveDestination) => onSaveToList(relatedPaper, 'connections', destination),
    [onSaveToList],
  );

  const requireAuthentication = useCallback((action: string) => {
    onAuthRequired?.(action);
  }, [onAuthRequired]);
  const TitleTag = titleAs === 'h1' ? 'h1' : 'h2';

  // Marking a paper read used to fade the whole card out and, 1.5 s later,
  // pull it from the feed — the paper the reader had just finished with
  // vanished under their thumb. It stays now: the eye turns into a tick and
  // the label says so, and the feed drops it on the next load, not this one.
  // The button is a toggle: a second press takes the mark back, the tick
  // folds away and the eye springs back in.
  const handleMarkAsRead = () => {
    if (publicMode) {
      requireAuthentication('mark_read');
      return;
    }
    if (isRead) {
      void onUnmarkAsRead(paper);
      return;
    }
    void onMarkAsRead(paper);
  };

  const { label: categoryLabel } = useMemo(() => getPaperClassification(paper, { fieldOnly: desktopApp }), [desktopApp, paper]);
  // Re-ranking mutates the score in place. Keep the reason for this paper,
  // follow and surface so an unrelated render cannot rewrap the kicker.
  const reason = useMemo(
    () => feedReason(paper, followed, analyticsSurface, categoryLabel),
    [paper, followed, analyticsSurface, categoryLabel],
  );
  const acceptedAt = acceptedConferenceText(paper);
  const recordSource = { paper, publicMode, onAuthRequired, analyticsSurface, position };
  const [menuView, setMenuView] = useState<'closed' | 'actions' | 'about'>('closed');
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  // Keep the anchor through the menu's exit so it does not jump back to More.
  const [menuOrigin, setMenuOrigin] = useState<PaperMenuOrigin>();
  const openCardMenu = (event: MouseEvent | KeyboardEvent) => {
    const keyboard = 'key' in event;
    if (keyboard && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const target = event.target;
    if (event.defaultPrevented || event.nativeEvent.defaultPrevented || !(target instanceof Element) || !event.currentTarget.contains(target) ||
        target.closest('a[href], img, input, textarea, select, [contenteditable], [data-slot="context-menu-trigger"], [role="menu"]') ||
        hasMenuSelection(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    const point = keyboard ? null : new window.DOMRect(event.clientX, event.clientY);
    if (point) window.getSelection()?.removeAllRanges();
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const anchor = point ? { getBoundingClientRect: () => point } : target;
    setMenuOrigin(moreButtonRef.current?.contains(target) ? undefined : { anchor, focus });
    setMenuView('actions');
  };
  // In the Mac app About this paper is a dialog of its own (about-paper-dialog.tsx), not a view of
  // the menu; `instant` is an opening or a closing asked for from the keyboard.
  const citeButton = useRef<HTMLButtonElement>(null);
  const [aboutDialog, setAboutDialog] = useState<PaperDialogState>({ open: false, instant: false });
  const closeAbout = () => {
    setMenuView('closed');
    setAboutDialog({ open: false, instant: true });
  };
  const zotero = useZoteroAction(paper, publicMode ? null : user?.uid, menuView === 'actions' || aboutDialog.open);
  // The reading time costs the paper's full text (services/reading-time.ts). The Mac app asks as
  // soon as the paper's menu opens, a step before About this paper is chosen, so the dialog opens
  // with it; a browser asks when About opens. Either way a paper already timed answers at once.
  const wantsReadTime = desktopApp ? menuView !== 'closed' || (aboutDialog.open && !aboutDialog.focusZotero) : menuView === 'about';
  const minutes = useReadingMinutes(paper, wantsReadTime);
  const trackAuthor = useCallback(() => {
    void trackEvent('select_content', { content_type: 'author', surface: analyticsSurface, position });
  }, [analyticsSurface, position, trackEvent]);
  const openAuthor = (author: PaperAuthor | string) => {
    const path = authorExplorerPath(author, paper, { publicMode });
    if (path) setAuthorsSheetLeaving(true);
    setShowAuthorsModal(false);
    trackAuthor();
    if (path) navigate(path);
  };
  /* The mark of the paper's branch of science: the web card's watermark and
   * the glyph in the desktop card's header.
   *
   * It used to accept only an exact arXiv subcategory and fall back to physics
   * for everything else — so a `cs.NE` paper, and every paper in Research,
   * whose categories are OpenAlex topic names rather than arXiv codes, wore an
   * atom. Resolved through the same chain as the accent ink now, so the mark
   * and the colour cannot disagree, and nothing is drawn at all when the branch
   * is genuinely unknown: a wrong field is worse than no field. */
  const areaMark = useMemo(() => {
    const area = areaKeyForPaper(paper);
    return area ? AREA_WATERMARK_ICONS[area] : null;
  }, [paper]);

  // Only a tap on the card itself. The sheets, the related card and the
  // reader are portaled to the body, and React still bubbles their clicks
  // up this tree — the old overlays stopped propagation by hand; the DOM
  // check covers every surface at once. The connections panel in the slot is
  // a control in the card: two quick presses on the map are not a like.
  const handleDoubleTap = useCallback((event: MouseEvent) => {
    if (event?.target instanceof Node && !cardRef.current?.contains(event.target)) return;
    if (event?.target instanceof Element && event.target.closest('.related-sheet')) return;
    const now = Date.now();
    if (now - lastTap.current < 300) {
      // Whether the paper is liked is not known yet.
      if (!isLiked && !marksUnknown) {
        if (publicMode) {
          requireAuthentication('like');
          lastTap.current = now;
          return;
        }
        void onLike(paper, analyticsSurface);
        // One timer per card: a second double tap restarts it instead of
        // letting the first one cut the new heart short.
        clearTimeout(heartTimer.current!);
        setShowHeart(true);
        heartTimer.current = setTimeout(() => setShowHeart(false), 1200);
      }
    }
    lastTap.current = now;
  }, [analyticsSurface, isLiked, marksUnknown, onLike, paper, publicMode, requireAuthentication]);

  const likeIconRef = useRef<HTMLSpanElement | null>(null);
  const saveIconRef = useRef<HTMLSpanElement | null>(null);
  const pulse = (icon: HTMLSpanElement | null, on: boolean) => {
    if (!prefersReducedMotion) pulseIcon(icon?.querySelector('svg'), on);
  };
  const changeFavorite = async (uid: string, liking: boolean) => {
    const startedAt = actionStart();
    const id = toastForAccount(uid, liking ? 'Added to Favorites' : 'Removed from Favorites', { type: 'success' });
    try {
      await onLike(paper, analyticsSurface, { throwOnError: true });
    } catch {
      if (id === undefined) return;
      // The success may already be leaving. Sonner removes its ID even after an update.
      toast.dismiss(id);
      toastError(liking ? 'Could not add to Favorites' : 'Could not remove from Favorites', { startedAt });
    }
  };
  const openFavorites = onOpenFavorites ?? (() => navigate('/lists/__favorites__'));
  const handleLike = (liking: boolean) => {
    if (publicMode) {
      requireAuthentication('like');
      return;
    }
    if (desktopApp && user) void changeFavorite(user.uid, liking);
    else void onLike(paper, analyticsSurface);
    pulse(likeIconRef.current, liking);
  };

  // The graph and the similar list are session-only in the Worker: a guest
  // used to get a sheet that could only say «No se pudieron cargar» (audit
  // 2026-09-23, issue 2).
  const hasRelated = Boolean(getSemanticScholarPaperId(paper));
  const openRelated = (view: 'map' | 'list', pointer = false) => {
    if (publicMode) {
      requireAuthentication('related');
      return;
    }
    void trackEvent('connections_open', { surface: analyticsSurface, graph_available: Boolean(getCitationGraphDoi(paper)) });
    setRelatedView({ view, pointer });
  };

  // Electron can load the bundled view as soon as the card settles. A cold
  // Suspense fallback delays the first press by 300 ms. Data waits for open.
  const preloadConnections = desktopApp ? isCardSettled : isCardIdle;
  useEffect(() => {
    // A failed preload is retried by the lazy render that opens the sheet.
    if (preloadConnections && hasRelated && !publicMode && (!isPhone || !connectionIsFrugal())) {
      RelatedPapersSheet.preload().catch(() => {});
    }
  }, [preloadConnections, hasRelated, isPhone, publicMode]);

  // Pin the card before the inline panel changes the column's height.
  const toggleRelated = (next: boolean, pointer: boolean) => {
    if (!isPhone && !publicMode && !desktopApp) {
      pinSheet();
      setSlotSwapped(true);
      slotFromHeight.current = slotRef.current?.offsetHeight ?? null;
    }
    if (next) openRelated('map', pointer);
    else setRelatedView(null);
  };

  const connectionsToggle = {
    pressed: showRelated,
    onPressedChange: (next: boolean, { event }: { event: Event }) => toggleRelated(next, event instanceof window.MouseEvent && event.detail > 0),
    // A tap that beats the preload still gets the press's head start.
    onPointerDown: () => { if (!publicMode) RelatedPapersSheet.preload().catch(() => {}); },
  };
  const showSimilar = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    void trackEvent('similar_open', { surface: analyticsSurface });
    openSimilar(paper, event.currentTarget);
  };

  const notInterested = () => {
    if (publicMode) {
      requireAuthentication('not_interested');
      return;
    }
    void onNotInterested(paper);
  };
  const handleNotInterested = (e: MouseEvent) => {
    e.stopPropagation();
    notInterested();
  };
  const readerRef = useRef<ReaderCard>({ about: null, links: null, isRead: false, shareUrl: '', notInterested: () => {}, toggleRead: () => {} });
  const readerListeners = useRef(new Set<() => void>());
  const desktopReaderMenu = useDesktopReaderMenu(analyticsSurface, paper.id);
  const readerMenu: ReaderMenu = desktopReaderMenu ?? {
    snapshot: () => readerRef.current,
    subscribe: (onChange) => {
      readerListeners.current.add(onChange);
      return () => { readerListeners.current.delete(onChange); };
    },
  };

  // Created once, so a re-render between the hold and its click keeps the
  // hold; the ref hands it this render's paper and callbacks.
  const pickListRef = useRef(() => {});
  useEffect(() => {
    pickListRef.current = () => {
      if (publicMode) requireAuthentication('save');
      // A hold waits with the button while the account's saves load.
      else if (!marksUnknown) void (onPickList ?? onSaveToList)(paper, analyticsSurface);
    };
  }, [analyticsSurface, marksUnknown, onPickList, onSaveToList, paper, publicMode, requireAuthentication]);
  const [saveHold] = useState(() => createLongPress(() => pickListRef.current()));
  // A card that leaves mid-hold must not open the picker afterwards.
  useEffect(() => saveHold.onPointerCancel, [saveHold]);

  const handleSave = (saving: boolean) => {
    // The hold already opened the picker; the click that ends it is not a tap.
    if (saveHold.consumeHold()) return;
    if (publicMode) {
      requireAuthentication('save');
      return;
    }
    void onSaveToList(paper);
    pulse(saveIconRef.current, saving);
  };

  // A tap made while an earlier save of this paper still waits on Firestore
  // shows at once; its own operation runs once that one settles.
  const requestedSave = useRequestedSave(publicMode ? undefined : user?.uid, saveIdentity, paper.id);
  const showsSaved = requestedSave ?? isSaved;
  // Like and Save are the same toggles in the web rail and the desktop header.
  const likeToggle = {
    pressed: isLiked,
    pending: marksUnknown,
    'aria-busy': marksUnknown || undefined,
    onPressedChange: handleLike,
  };
  const saveToggle = {
    pressed: showsSaved,
    pending: marksUnknown,
    'aria-busy': marksUnknown || requestedSave !== undefined || undefined,
    onPressedChange: handleSave,
    onPointerDown: saveHold.onPointerDown,
    onPointerMove: saveHold.onPointerMove,
    onPointerUp: () => {
      saveHold.onPointerUp();
      // A pending toggle swallows the click that ends a hold before
      // handleSave can spend it, and an unspent hold would eat the next
      // press that comes without a pointer (Enter, Space, assistive tech).
      if (marksUnknown) saveHold.consumeHold();
    },
    onPointerCancel: saveHold.onPointerCancel,
    onContextMenu: saveHold.onContextMenu,
  };

  // Derived before the handlers that close over it (no-use-before-define).
  const resolvedOpenCopy = resolvedAccess?.paperId === paper.id && resolvedAccess.doi === paper.doi
    ? resolvedAccess.copy : null;
  const libraryKey = institution?.domain && paper.doi ? JSON.stringify([paper.id, institution.domain, paper.doi]) : null;
  const currentInstitutionAccess = institutionAccess?.key === libraryKey ? institutionAccess.access : null;
  // About can retry a failed lookup. If it succeeds, the action must open
  // the same institutional link the badge now promises.
  const onLibraryAccess = useCallback((domain: string, access: LibraryAccess) => {
    if (!libraryKey || domain !== institution?.domain) return;
    setInstitutionAccess(previous => previous?.key === libraryKey && previous.access === access
      ? previous : { key: libraryKey, access });
  }, [institution?.domain, libraryKey]);
  // Derived, so an unlinked library, another paper or a card scrolled away
  // never keeps saying "Checking".
  const isCheckingLibrary = isCardIdle
    && !currentInstitutionAccess
    && libraryKey !== null && checkingLibraryFor === libraryKey;
  // Judged by the record alone, like the chip (`accessTagForPaper`): a free
  // copy found elsewhere must not decide whether the library is asked, or the
  // button's label would depend on which lookup answered first.
  const isOpenByRecord = accessStatusForPaper(paper) === 'open';

  // Whether the reader's library has the published version. Asked only for a
  // paper whose own record is not open, and after the card settles, like the
  // open-copy lookup above.
  useEffect(() => {
    let active = true;
    if (!isCardIdle || !paper?.doi || !institution?.domain || !libraryKey || isOpenByRecord) {
      return () => { active = false; };
    }
    // Every label change is a push.
    const push = (from: 'record' | 'checking', dir: 'forward' | 'back') => {
      setActionPush({ from, dir });
    };
    let checkingSince = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const slow = setTimeout(() => {
      checkingSince = Date.now();
      push('record', 'forward');
      setCheckingLibraryFor(libraryKey);
    }, LIBRARY_CHECKING_DELAY_MS);
    void findInstitutionAccess(paper.doi, institution).then(access => {
      clearTimeout(slow);
      if (!active) return;
      const entitled = access?.status === 'entitled';
      const answer = () => {
        // "Checking" leaves either way: forward to the library, or back to
        // the record's label, where it came from. A quick answer pushes the
        // record's label straight out to the library's: the same movement,
        // without a wait for something already known.
        if (checkingSince) push('checking', entitled ? 'forward' : 'back');
        else if (entitled) push('record', 'forward');
        setCheckingLibraryFor(null);
        if (access) setInstitutionAccess({ key: libraryKey, access });
      };
      if (checkingSince) settle = setTimeout(answer, Math.max(0, LIBRARY_CHECKING_MIN_MS - (Date.now() - checkingSince)));
      else answer();
    });
    return () => {
      active = false;
      clearTimeout(slow);
      clearTimeout(settle);
      // A card that stops being looked at mid-check starts over when it is
      // looked at again, rather than coming back already saying "Checking".
      setCheckingLibraryFor(null);
    };
  }, [institution, isCardIdle, isOpenByRecord, libraryKey, paper?.doi]);

  const handleOpenPaper = async (event?: MouseEvent) => {
    event?.stopPropagation();
    // Pressed while the library is still being asked: its answer decides
    // where the paper opens, so it is waited for, briefly.
    let libraryAccess = currentInstitutionAccess;
    if (isCheckingLibrary) {
      setIsResolvingAccess(true);
      libraryAccess = await resolveWithin(findInstitutionAccess(paper.doi, institution), LIBRARY_PRESS_WAIT_MS, null);
      setIsResolvingAccess(false);
    }
    // The library's resolver lands on the publisher's version of record.
    const destination = libraryAccess?.status === 'entitled'
      ? 'publisher'
      : resolvedOpenCopy?.pdfUrl
      || paper.openAccessPdfUrl
      || isTrustedInlinePdfUrl(paper.pdfUrl)
      ? 'pdf'
      : paper.arxivId
        ? 'arxiv'
        : paper.landingPageUrl || resolvedOpenCopy?.landingPageUrl
          ? 'publisher'
          : paper.doi
            ? 'doi'
            : 'other';
    void trackEvent('paper_open', { surface: analyticsSurface, destination, position, paper_id: paper.id });

    const readerPaper = (copy: OpenCopy): EditorProjectEntry['paper'] => copy
      ? { ...paper, ...copy, openCopy: projectCopy(copy) }
      : paper;

    // Cada destino se intenta de verdad, y solo se para cuando uno abre. Antes
    // la cascada daba por bueno el primer candidato con URL: si el navegador la
    // rechazaba -- un `http://` de repositorio, lo más común en las copias que
    // este botón ofrece -- el clic terminaba ahí, en silencio.
    const openBestTarget = (openCopy: OpenCopy) => openFirstTarget(openTargetsForPaper(paper, openCopy, libraryAccess), {
      inline: (target) => {
        void onOpenPdf({ ...readerPaper(openCopy), pdfUrl: target.url, openAccess: true }, analyticsSurface, readerMenu);
        return true;
      },
      external: (url) => openExternalUrl(url, () => recordArticleOpening(user?.uid, paper)),
    });

    const opensInViewer = openTargetsForPaper(paper, resolvedOpenCopy, libraryAccess)[0]?.mode === 'inline';
    if (!opensInViewer && libraryAccess?.status !== 'entitled' && fullTextQuery(paper)) {
      setIsResolvingAccess(true);
      // A slow lookup keeps running past the wait, so the next press finds it cached.
      const fullText = await resolveWithin(getFullText(paper), FULL_TEXT_PRESS_WAIT_MS, null);
      setIsResolvingAccess(false);
      if (fullText?.doc) {
        void onOpenPdf(readerPaper(resolvedOpenCopy), undefined, readerMenu);
        return;
      }
    }

    if (openBestTarget(resolvedOpenCopy)) return;

    // Nada abrió y el paper no traía copia resuelta: es el momento de preguntar
    // por una, con el botón en «Buscando acceso...».
    if (paper.doi && !resolvedOpenCopy) {
      setIsResolvingAccess(true);
      const openCopy = await findOpenAccessCopy(paper.doi);
      setIsResolvingAccess(false);
      if (openCopy) {
        setResolvedAccess({ paperId: paper.id, doi: paper.doi, copy: openCopy });
        if (openBestTarget(openCopy)) return;
      }
    }

    // El enlace de rendirse: la ficha del editor, que al menos existe siempre.
    openExternalUrl(safeDoiUrl(paper.doi));
  };

  const researchResources = linkedResources.paperId === paper.id ? linkedResources.items : [];
  const shareUrl = paperShareUrl(paper, resolvedOpenCopy);

  const handleShared = (method: string) => {
    void trackEvent('share', { method: shareMethod(method), content_type: 'paper', surface: analyticsSurface });
  };
  // What the button says from the paper's own record.
  const recordActionLabel = resolvedOpenCopy
    ? ('Read open version')
    : paper.openAccessPdfUrl
      ? ('Read full text')
      : (!paper.pdfUrl && !paper.arxivId)
        ? ('Source')
        : ('Read article');
  // The library's short name when the button goes through it: an entitled
  // answer puts the library's version of record first among the open targets
  // (`paper-open-targets.ts`), so the button says so instead of "Source".
  const libraryLabel = currentInstitutionAccess?.status === 'entitled' ? institutionLabel(institution) : '';
  const restingActionLabel = libraryLabel
    ? `Via ${libraryLabel}`
    : isCheckingLibrary
      ? ('Checking')
      : recordActionLabel;
  const primaryActionLabel = isResolvingAccess
    ? ('Finding access...')
    : restingActionLabel;
  const canOpenPaper = () => openTargetsForPaper(paper, resolvedOpenCopy, currentInstitutionAccess).length > 0 || Boolean(fullTextQuery(paper));
  const organize = onPickList && !publicMode ? () => { void onPickList(paper, analyticsSurface); } : undefined;
  const chooseList = showsSaved || analyticsSurface === 'lists' || analyticsSurface === 'connections';
  const saveToReadLater = () => pressMenuToggle(saveIconRef.current?.closest('button'), false);
  usePaperShortcuts(cardRef, !publicMode && !showRelated && (position === undefined || isCardVisible), {
    ...citationCommands(paper),
    organize,
    map: hasRelated ? () => openRelated('map') : undefined,
    link: paperLinkShortcut(shareUrl, handleShared),
    save: marksUnknown || !organize ? undefined : chooseList ? organize : saveToReadLater,
    like: marksUnknown ? undefined : () => pressMenuToggle(likeIconRef.current?.closest('button'), isLiked),
    read: marksUnknown ? undefined : handleMarkAsRead,
    open: () => { if (!isResolvingAccess && canOpenPaper()) void handleOpenPaper(); },
    ...paperDialogShortcuts(setAboutDialog, zotero),
  });
  const cardCommands = () => {
    const commands: PaperMenuAction[] = [];
    if (canOpenPaper()) commands.push({
      id: 'open', label: primaryActionLabel, hint: primaryActionLabel, Icon: FileText,
      disabled: isResolvingAccess, onSelect: event => { void handleOpenPaper(event); },
    });
    if (organize) {
      // The bookmark removes saved papers from every list. Lists and its related
      // cards also use the picker for the initial save.
      commands.push(chooseList ? {
        id: 'organize', label: 'Organize paper…', hint: 'Choose lists and edit notes and tags', Icon: BookmarkSimple,
        disabled: marksUnknown, onSelect: organize,
      } : {
        id: 'save', label: 'Save to Read later', hint: 'Keep this paper for later', Icon: BookmarkSimple,
        disabled: marksUnknown, onSelect: saveToReadLater,
      });
    }
    return commands;
  };
  const options = paperActions({
    paper,
    isRead: marksUnknown ? null : isReadActive,
    onAbout: desktopApp ? event => setAboutDialog({ open: true, instant: event.detail === 0 }) : () => setMenuView('about'),
    onToggleRead: handleMarkAsRead,
    onNotInterested: handleNotInterested,
    notInterestedHint,
    zotero,
    copyCitation: desktopApp,
  });
  // What the phone shows, where the full label does not fit: its first word
  // ("Read", "Source"), or the library's label whole, since the name alone
  // does not say the paper opens through it (asked for on 2026-10-17).
  // Derived rather than written twice, so it cannot drift from the
  // full label, which is the accessible name and so always contains the word
  // on screen (WCAG 2.5.3). While access is being looked up the word is hidden
  // under the spinner (paper-card.css), so the resting one keeps the button's
  // width: "Finding" would not fit the row at 360px.
  const primaryActionShortLabel = libraryLabel ? restingActionLabel : restingActionLabel.split(' ')[0];
  const actionFace = libraryLabel ? 'library' : isCheckingLibrary ? 'checking' : 'record';
  const actionFaceClass = isCheckingLibrary ? ' pc-action-checking' : '';
  /* El `aria-label` repite EL MISMO rótulo, no uno mejor. En móvil
   `.pc-action-label` es `display: none` (paper-card.css), y eso no
   esconde el texto: lo saca del árbol de accesibilidad, así que el
   botón se quedaba sin nombre — quince por pantalla. Repetirlo
   literalmente es también lo que pide el criterio 2.5.3 en
   escritorio, donde el rótulo sí se lee: el nombre accesible tiene
   que CONTENER lo que se ve, o quien maneja la interfaz por voz no
   puede pulsarlo diciendo lo que lee. En móvil se ve la primera
   palabra (`--short`), que el nombre contiene por construcción: la
   acción principal era la única de la barra sin rótulo, y el mismo
   icono servía para leer aquí y para salir a la fuente. */
  const readAction = (
    <Button
      {...menu('Reading actions', () => (
        <>
          {[...cardCommands(), ...options.filter(action => action.id === 'read')].map(({ id, label, Icon, onSelect, disabled }) => (
            <ContextMenuItem key={id} aria-keyshortcuts={paperShortcuts[id]} disabled={disabled} onClick={onSelect}>
              <Icon size={15} aria-hidden="true" />{label}
            </ContextMenuItem>
          ))}
          {shareUrl && <ContextMenuCopy value={shareUrl} link>Copy paper link</ContextMenuCopy>}
        </>
      ))}
      size={desktopApp ? 'sm' : 'default'}
      className={`pc-action-read${isResolvingAccess ? ' is-resolving' : ''}`}
      onClick={(event) => { void handleOpenPaper(event); }}
      disabled={isResolvingAccess}
      aria-label={primaryActionLabel}
      data-push={actionPush?.dir}
    >
      {isResolvingAccess
        ? <CircleNotch className="spinning" size={16} />
        : libraryLabel ? <GraduationCap size={16} /> : isCheckingLibrary ? null : <FileText size={16} />}
      {/* Keyed on the face so each word mounts fresh when it changes and
          slides in with the push, instead of the text teleporting under the
          reader's eyes. The record's own labels keep one key: their changes
          come before the card is looked at. */}
      <span key={actionFace} className={`pc-action-label${actionFaceClass}`}>{primaryActionLabel}</span>
      <span key={`${actionFace}-short`} className={`pc-action-label--short${actionFaceClass}`}>{primaryActionShortLabel}</span>
      {/* The face being pushed out, drawn again over the arriving one until
          its animation ends. Decorative: the name is the arriving label. */}
      {actionPush && (
        <span
          key={`${actionPush.from}-${actionPush.dir}`}
          className="pc-action-out"
          aria-hidden="true"
          onAnimationEnd={(event) => { if (event.target === event.currentTarget) setActionPush(null); }}
        >
          {actionPush.from === 'record' && <FileText size={16} />}
          <span className="pc-action-label">{actionPush.from === 'record' ? recordActionLabel : 'Checking'}</span>
          <span className="pc-action-label--short">{actionPush.from === 'record' ? recordActionLabel.split(' ')[0] : 'Checking'}</span>
        </span>
      )}
    </Button>
  );
  // The publisher's page of a paper with no abstract to show, as a control of
  // the action row. The sentence that names it is in the abstract's panel,
  // the first row of the card to give way: under a four-line title on a phone
  // on its side that panel is 0px tall, and no touch reaches a link in it.
  // This row keeps its height and its place (paper-card.css), so the link is
  // here at every size and nothing measures the panel to decide where it
  // goes. It is a link drawn as the row's outline button. Where the row has
  // no room for its word, it shows the glyph alone (paper-card.css), so its
  // name is set here: the full label and the new tab at every width, which
  // contains the word a phone shows (WCAG 2.5.3). It has no `title`: with the
  // word showing, a title only repeats the name as its
  // description. While the feed still asks a source for the abstract, the
  // link holds its place in the row unseen (`--pending`): the row then has
  // the shape it keeps when the wait ends with none, and no control moves
  // under the reader's finger at that moment.
  const publisher = !abstractText ? missingAbstract.publisher : null;
  const publisherName = publisher ? `${publisher.label} (opens in a new tab)` : '';
  const publisherAction = publisher && (
    <Button
      variant="outline"
      className={`pc-action-publisher${abstractLoading ? ' pc-action-publisher--pending' : ''}`}
      role="link"
      render={<a href={publisher.url} target="_blank" rel="noopener noreferrer" />}
      aria-label={publisherName}
      onClick={swallowClick}
    >
      <ExternalLinkIcon size={16} aria-hidden="true" />
      <span className="pc-action-label">{publisher.label}</span>
      <span className="pc-action-label--short">{publisher.short}</span>
    </Button>
  );
  const details = { ...recordSource, project, openCopy: resolvedOpenCopy, onLibraryAccess };
  const aboutLinks = (paper.doi || researchResources.length > 0) && <PaperRecordLinks paper={paper} resources={researchResources} />;
  const aboutBody = <PaperRecordDetails {...details} onLeave={closeAbout} />;
  useLayoutEffect(() => {
    readerRef.current = {
      about: <PaperRecordDetails {...details} />, links: aboutLinks, shareUrl,
      isRead: marksUnknown ? null : isReadActive, notInterested, notInterestedHint, toggleRead: handleMarkAsRead,
    };
    desktopReaderMenu?.publish(readerRef.current);
    readerListeners.current.forEach(onChange => onChange());
  });

  const citation = hasCitations && (
    paper.sources?.primary === 'scopus' && paper.scopusCitedByUrl ? (
      <a
        className="pc-citations"
        href={safeExternalUrl(paper.scopusCitedByUrl) || undefined}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => event.stopPropagation()}
        aria-label={`${paper.citationCount!.toLocaleString('en-US')} ${'citations on Scopus'}`}
      >
        {paper.citationCount!.toLocaleString('en-US')} {'citations on Scopus'}
      </a>
    ) : (
      <span className="pc-citations">
        {paper.citationCount!.toLocaleString('en-US')} {'citations'}
      </span>
    )
  );
  const trialUrl = trialRegistrationUrl(paper.trialRegistration);
  const studyTypeLabel = paper.studyType && STUDY_TYPE_LABELS[paper.studyType];

  const relatedContent = selectedRelatedPaper ? (
    <div className="related-card-content is-ready">
      <PaperCard
        paper={selectedRelatedPaper}
        {...selectedRelatedState}
        marksUnknown={marksUnknown}
        onLike={onLike}
        onOpenFavorites={onOpenFavorites}
        onNotInterested={onNotInterested}
        notInterestedHint={notInterestedHint}
        onMarkAsRead={onMarkAsRead}
        onUnmarkAsRead={onUnmarkAsRead}
        markPaperViewed={markPaperViewed}
        trackViewTime={trackViewTime}
        trackSkip={trackSkip}
        onOpenPdf={onOpenPdf}
        onSaveToList={saveRelatedPaper}
        onPickList={isDesktop() ? onPickList : undefined}
        getInteractionState={getInteractionState}
        hideScrollHint
        publicMode={publicMode}
        onAuthRequired={onAuthRequired}
        analyticsSurface="connections"
      />
    </div>
  ) : activeRelatedPaper && !desktopApp ? (
    <RelatedPaperCardSkeleton />
  ) : null;
  const relatedOpen = Boolean(activeRelatedPaper) && !isClosingRelatedCard;
  const relatedLayer = (covered: boolean, instant: boolean, graphOpen: boolean) => (
    <RelatedCardLayer open={relatedOpen && graphOpen} covered={covered} instant={instant} returnFocus={relatedOrigin}
      onClose={closeRelatedCard} onClosed={finishRelatedCardClose}>
      {relatedContent}
      {activeRelatedPaper && <RelatedPaperWait over={Boolean(relatedContent)} />}
    </RelatedCardLayer>
  );

  const rankingDebug = SHOW_RANKING_DEBUG && paper._debugScore && (
    <div className="pc-debug-panel">
      <div><strong>TOTAL SCORE: {paper._debugScore.total!.toFixed(2)}</strong></div>
      <div>Why: {paper._debugScore.explanation}</div>
      <div>Affinity: {paper._debugScore.affinity!.toFixed(2)}</div>
      <div>Preference Match: {paper._debugScore.preference!.toFixed(2)}</div>
      <div>Recency Boost: {paper._debugScore.recency!.toFixed(2)}</div>
      {paper._debugScore.semantic! > 0 && (
        <div style={{color: 'var(--brand)'}}>Semantic: {paper._debugScore.semantic!.toFixed(2)}</div>
      )}
      {paper._debugScore.citations! > 0 && (
        <div style={{color: 'var(--primary)'}}>Citation Boost: {paper._debugScore.citations!.toFixed(2)}</div>
      )}
      {(paper._debugScore.learnedAuthor ?? 0) !== 0 && (
        <div>Learned Authors: {paper._debugScore.learnedAuthor!.toFixed(2)}</div>
      )}
      {(paper._debugScore.sessionInterest ?? 0) !== 0 && (
        <div>Session: {paper._debugScore.sessionInterest!.toFixed(2)}</div>
      )}
      {paper._debugScore.graphBoost! > 0 && (
        <div style={{color: 'var(--warning)'}}>Graph Connection: {paper._debugScore.graphBoost!.toFixed(2)}</div>
      )}
      {paper._debugScore.personalBoost! > 0 && (
        <div style={{color: 'var(--warning)'}}>Personal Recommendation: {paper._debugScore.personalBoost!.toFixed(2)}</div>
      )}
      <div>Exploration: {paper._debugScore.isExploration ? 'YES' : 'NO'}</div>
    </div>
  );

  const relatedSheet = relatedView && !relatedInline && (
    <Suspense fallback={null}>
      <RelatedPapersSheet
        key={`papertok-related-sheet:${getRelatedPaperIdentity(paper) || 'current'}`}
        paper={paper}
        initialView={relatedView.view}
        pointerOpen={relatedView.pointer}
        detail={desktopApp && activeRelatedPaper ? relatedLayer : undefined}
        detailOpen={relatedOpen}
        onPickList={desktopApp && user && !publicMode ? onPickList : undefined}
        returnFocus={desktopApp ? graphButtonRef : undefined}
        onClose={closeRelatedSheet}
        onPreparePaper={prepareRelatedPaper}
        onSelectPaper={selectRelatedPaper}
      />
    </Suspense>
  );

  if (desktopApp) {
    const conference = acceptedAt ? null : conferenceVenue(paper);
    const save = (
      <CardTool label="Save" keys={paperShortcuts.save} className="dpc-tool dpc-tool--save" render={<Toggle {...saveToggle} />}>
        <span ref={saveIconRef}><BookmarkSimple size={18} weight={showsSaved ? 'fill' : 'regular'} aria-hidden="true" /></span>
      </CardTool>
    );
    return (
      <div ref={cardRef} className={`pc ${isCardVisible ? 'pc--visible' : ''}`}
        onContextMenu={openCardMenu}
        onKeyDown={openCardMenu}
        onClickCapture={event => {
          if (event.target instanceof Element && event.target.closest('[data-desktop-menu]')) return;
          if (event.ctrlKey && event.button === 0 && event.detail > 0) openCardMenu(event);
        }}>
        {rankingDebug}
        <DesktopPaperCard
          // Search, lists and Connections hand one mounted card another paper. A paper's own
          // page never does, and there its id can change when the reader's library answers.
          key={titleAs === 'h1' ? undefined : paperViewKey}
          paper={paper}
          card={cardRef}
          visible={isCardVisible}
          onScreen={figuresLit}
          publicMode={publicMode}
          onAuthRequired={onAuthRequired}
          onAuthor={trackAuthor}
          title={TitleTag}
          mark={areaMark?.Icon ?? FileText}
          topics={<PaperTopics {...recordSource} masthead />}
          conference={acceptedAt ? <AcceptedConference label={acceptedAt} /> : conference && (
            <span className="pc-chip" data-tone="blue"><Presentation size={14} aria-hidden="true" />{conference}</span>
          )}
          reason={reason?.text}
          citations={hasCitations ? paper.citationCount! : null}
          studyType={studyTypeLabel}
          voiced={voiced}
          abstract={(
            <DesktopAbstract paper={paper} text={abstractText} loading={abstractLoading} status={abstractStatus} visible={isCardVisible}
              heading={titleAs === 'h1' ? 'h2' : 'h3'}
              menu={abstractText ? menu('Abstract actions', () => (
                <>
                  <ContextMenuCopy value={abstractText}>Copy abstract</ContextMenuCopy>
                  {canOpenPaper() && (
                    <ContextMenuItem aria-keyshortcuts="Meta+O" disabled={isResolvingAccess} onClick={(event) => { void handleOpenPaper(event); }}>
                      <FileText size={15} />{primaryActionLabel}
                    </ContextMenuItem>
                  )}
                </>
              )) : undefined} />
          )}
          read={<LabelTooltip label={primaryActionLabel}>{readAction}</LabelTooltip>}
          cite={(
            <LabelTooltip label="Cite">
              <Button ref={citeButton} variant="outline" size="sm" className="dpc-cite" aria-label="Cite" aria-haspopup="dialog"
                onClick={event => setAboutDialog({ open: true, instant: !event.detail, cite: true })}>
                <Quotes size={16} aria-hidden="true" /><span>Cite</span>
              </Button>
            </LabelTooltip>
          )}
          tools={(
            <>
              <CardTool label="Like" keys={paperShortcuts.like} className="dpc-tool dpc-tool--like" render={<Toggle {...likeToggle} />}
                {...menu('Favorites actions', (button, afterClose) => (
                  <>
                    <ContextMenuItem aria-keyshortcuts={paperShortcuts.like} disabled={marksUnknown} onClick={() => afterClose(() => pressMenuToggle(button, isLiked))}>
                      <Heart size={15} weight={isLiked ? 'fill' : 'regular'} />{isLiked ? 'Unlike' : 'Like'}
                    </ContextMenuItem>
                    {user && !publicMode && <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(openFavorites)}>
                      <ArrowSquareOut size={15} />Open Favorites
                    </ContextMenuItem>}
                  </>
                ))}>
                <span ref={likeIconRef}><Heart size={18} weight={isLiked ? 'fill' : 'regular'} aria-hidden="true" /></span>
              </CardTool>
              {user && organize
                ? <BookmarkListMenu key={user.uid} uid={user.uid} paper={paper} trigger={save} waiting={marksUnknown}
                    onChoose={(listId, listName) => { void onSaveToList(paper, analyticsSurface, { uid: user.uid, listId, listName }); }}
                    onOrganize={organize} />
                : save}
              {hasRelated && (
                <CardTool label="Connections" keys={paperShortcuts.map} className="dpc-tool dpc-tool--connections"
                  render={<Toggle ref={graphButtonRef} {...connectionsToggle} />}
                  {...menu('Connections', (_, afterClose) => (
                    <>
                      <ContextMenuItem aria-keyshortcuts={paperShortcuts.map} onClick={event => afterClose(() => openRelated('map', event.detail > 0))}>
                        <Graph size={15} />Show map
                      </ContextMenuItem>
                      <ContextMenuItem aria-keyshortcuts="Meta+L" onClick={event => afterClose(() => openRelated('list', event.detail > 0))}>
                        <ListBullets size={15} />Show list
                      </ContextMenuItem>
                    </>
                  ))}>
                  <Graph size={18} weight={showRelated ? 'fill' : 'regular'} aria-hidden="true" />
                </CardTool>
              )}
              {hasRelated && !publicMode && (
                <CardTool label="Similar papers" className="dpc-tool"
                  render={<button type="button" aria-haspopup="dialog" onClick={showSimilar} />}
                  {...menu('Similar papers', (button, afterClose) => (
                    <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => button.click())}>
                      <Intersect size={15} />Show similar papers
                    </ContextMenuItem>
                  ))}>
                  <Intersect size={18} aria-hidden="true" />
                </CardTool>
              )}
              <PaperMenu
                title={paper.title}
                url={shareUrl}
                onShared={handleShared}
                open={menuView !== 'closed'}
                context={menuOrigin && { ...menuOrigin, actions: cardCommands(), onClosed: () => setMenuOrigin(undefined) }}
                onOpenChange={(next) => {
                  if (next) setMenuOrigin(undefined);
                  setMenuView(next ? 'actions' : 'closed');
                }}
                actions={options}
                trigger={(
                  <CardTool label="More actions" className="dpc-tool" aria-keyshortcuts="Shift+F10"
                    // The press that opens the menu is the first sign About this paper may follow.
                    onPointerDown={() => { void askReadingMinutes(paper); }}
                    render={<button ref={moreButtonRef} type="button" />}>
                    <DotsThree size={20} weight="bold" aria-hidden="true" />
                  </CardTool>
                )}
              />
            </>
          )}
        />
        <AboutPaperDialog
          {...aboutDialog}
          onOpenChange={(open, byPointer) => setAboutDialog(previous => ({ ...previous, open, instant: !byPointer }))}
          paper={paper}
          accent={areaAccentForPaper(paper)}
          field={categoryLabel}
          minutes={minutes}
          links={aboutLinks}
          about={aboutBody}
          zotero={zotero}
          finalFocus={aboutDialog.cite ? citeButton : moreButtonRef}
        />
        {relatedSheet}
      </div>
    );
  }

  return (
    <div ref={cardRef} className={`pc ${isCardVisible ? 'pc--visible' : ''}`} onClick={handleDoubleTap}>
      {rankingDebug}

      {scatteredFigures.length > 0 && (
        <div className="pc-figures" aria-hidden="true">
          {scatteredFigures.map(({ item, style }) => (
            <figure
              key={item.url}
              className={`pc-figure${loadedFigures.has(item.url) && figuresLit ? ' is-loaded' : ''}${figuresResumed ? ' is-resumed' : ''}`}
              style={style}
            >
              <img
                src={item.url}
                alt=""
                loading="lazy"
                decoding="async"
                // `.pc-figure` (this img's parent) is already sized per slot
                // via clamp() -- roughly 1.28:1, not 4:3 -- and `.pc-figure
                // img` fills it at width/height: 100% with object-fit:
                // contain framing the source image's own ratio inside that
                // box. With both CSS dimensions explicit, these attributes
                // cannot reserve space or shift layout either way; a literal
                // 4:3/height:auto pair would instead fight object-fit against
                // a box it does not describe. They stay only as an honest
                // intrinsic-size hint (the four slots' average ratio) for
                // tooling that flags images with no width/height at all.
                width="256"
                height="200"
                {...figureImageProps(item.url)}
              />
            </figure>
          ))}
        </div>
      )}

      <article ref={sheetRef} className="pc-sheet" data-connections={relatedInline || undefined} style={{ '--area-accent': areaAccentForPaper(paper), '--abstract-motion': `${ABSTRACT_MOTION_MS}ms` }}>
        <div className="pc-body">
        {/* The head: lead, kicker, title and authors, parted from the abstract
            by the authors' rule. The field's glyph lives in it (paper-card.css,
            `.pc-watermark`), standing on that rule. The rows have a box of
            their own, which scrolls on a card with the publisher's page when
            they are taller than the room the action row leaves them; the
            glyph stays outside it, so that box does not clip it. */}
        <div className="pc-head">
        {areaMark && (
          <span ref={watermarkRef} className="pc-watermark" aria-hidden="true">
            <areaMark.Icon size={220} weight={areaMark.weight ?? 'fill'} viewBox={areaMark.ink} />
          </span>
        )}
        <div className="pc-head-rows">
        <div className="pc-lead" aria-hidden="true">
          {figures[0] && (
            <img
              className={`pc-lead-figure${loadedFigures.has(figures[0].url) ? ' is-loaded' : ''}${figuresResumed ? ' is-resumed' : ''}`}
              src={figures[0].url}
              alt=""
              loading="lazy"
              decoding="async"
              {...figureImageProps(figures[0].url)}
            />
          )}
        </div>
        <div ref={metaRef} className="pc-meta">
          <div className="pc-meta-items">
            <PaperTopics {...recordSource} masthead />
            {/* Each item brings the dot in front of it. A paper can have no
                year (a PubMed record printed next year), and a dot after the
                field then stood beside an empty date. */}
            {reason && (
              <>
                {categoryLabel && <span className="pc-meta-dot">·</span>}
                <span className="pc-feed-reason">
                  {reason.kind === 'follow' && reason.followType === 'author' && <UserCheck size={12} aria-hidden="true" />} {reason.text}
                </span>
              </>
            )}
            {paper.year ? (
              <>
                {(categoryLabel || reason) && <span className="pc-meta-dot">·</span>}
                <span className="pc-date">{paper.year}</span>
              </>
            ) : null}
            {hasCitations && (
              <>
                {/* The modifier gives this dot the chip's fade: the two mount
                    together, and when enrichment runs past the ceiling they
                    mount late together. */}
                {(categoryLabel || reason || paper.year) ? <span className="pc-meta-dot pc-meta-dot--citations">·</span> : null}
                {citation}
              </>
            )}
            {voiced && (
              <>
                {(categoryLabel || reason || paper.year || hasCitations) ? <span className="pc-meta-dot">·</span> : null}
                <span className="pc-voiced">
                  <Headphones size={12} weight="bold" aria-hidden="true" /> Audio ready
                  <span className="visually-hidden">, free to listen</span>
                </span>
              </>
            )}
            {(studyTypeLabel || trialUrl) && (
              <div className="pc-evidence">
                {studyTypeLabel && <span>{studyTypeLabel}</span>}
                {trialUrl && (
                  <a
                    href={trialUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`${paper.trialRegistration} on ClinicalTrials.gov (opens in a new tab)`}
                    onClick={event => event.stopPropagation()}
                  >
                    {paper.trialRegistration}
                  </a>
                )}
              </div>
            )}
            {/* A line of its own under the kicker's items, read after them and before the title. */}
            {acceptedAt && <span className="pc-accepted-row"><AcceptedConference label={acceptedAt} /></span>}
          </div>
        </div>

        {/* On a phone the title opens the abstract sheet, which shows it
            whole; only when there is an abstract to show under it. */}
        {titleOpensSheet ? (
          <TitleTag className="pc-title pc-title--opens" lang={paper.language}>
            <button
              type="button"
              className="pc-title-btn"
              aria-haspopup="dialog"
              onClick={(event) => { event.stopPropagation(); setShowAbstractSheet(true); }}
            >
              <span className="pc-title-text"><ScientificText>{paper.title}</ScientificText></span>
            </button>
          </TitleTag>
        ) : (
          <TitleTag className="pc-title" lang={paper.language}>
            <ScientificText>{paper.title}</ScientificText>
          </TitleTag>
        )}

        <div 
          className="pc-authors pc-authors--mobile-clickable"
          onClick={(e) => {
            // At 768px the dots expand inline. Row taps still stay out of the card's double-tap gesture.
            if (window.innerWidth <= 768) {
              e.stopPropagation();
              if (authorsInSheet) setShowAuthorsModal(true);
            }
          }}
        >
          {(paper.authors || []).length > 0 && (
            <button
              type="button"
              className="pc-author-avatars pc-authors-more"
              aria-expanded={authorsExpanded}
              aria-controls={authorsListId}
              onClick={(e) => {
                e.stopPropagation();
                // The inline list is hidden below 768px. Open the authors
                // sheet for both pointer and keyboard in that layout.
                if (authorsInSheet) {
                  setShowAuthorsModal(true);
                  return;
                }
                if (!authorsExpanded) {
                  pinSheet();
                  holdWatermark();
                }
                setAuthorsNamed(true);
                setAuthorsExpanded((open) => !open);
              }}
              aria-label={paper.authors.length > 3
                ? `+${paper.authors.length - 3} authors, show all ${paper.authors.length} authors`
                : `Show the ${paper.authors.length === 1 ? 'author' : `${paper.authors.length} authors`}`}
            >
              <AuthorDots authors={paper.authors} />
            </button>
          )}
          {(paper.authors || []).length > 0 && (
            <div
              id={authorsListId}
              className="pc-authors-list"
              data-open={authorsExpanded || undefined}
              inert={!authorsExpanded}
            >
              <InlineAuthors paper={paper} publicMode={publicMode} authorsNamed={authorsNamed} trackAuthor={trackAuthor} />
            </div>
          )}
        </div>
        </div>
        </div>

        <div ref={slotRef} className={`pc-slot${abstractText ? '' : ' pc-slot--no-abstract'}`}>
        <div ref={slotTrackRef} className="pc-slot-track">
        <AnimatePresence mode="popLayout" initial={false} custom={slotAway ? 1 : -1}>
        {relatedInline && (
          <motion.div key="connections" className="pc-slot-face" variants={slotSlide} custom={1} initial="enter" animate="center" exit="exit">
            <Suspense fallback={null}>
              <RelatedPapersSheet
                inline
                paper={paper}
                onClose={closeRelatedSheet}
                onPreparePaper={prepareRelatedPaper}
                onSelectPaper={selectRelatedPaper}
              />
            </Suspense>
          </motion.div>
        )}
        {!relatedInline && (
        <motion.div key="abstract" className="pc-slot-face" variants={slotSlide} custom={-1} initial="enter" animate="center" exit="exit">
        <div
          ref={abstractRef}
          id={abstractId}
          className={`pc-abstract ${expanded ? 'pc-abstract--open' : ''} ${abstractClipped === false ? 'pc-abstract--whole' : ''} ${slotSwapped ? 'pc-abstract--swapped' : ''}`}
          onClick={toggleAbstract}
          onTransitionEnd={handleAbstractTransitionEnd}
        >
          {/* The words are replaced, not swapped. A stored copy of a paper
              carries no abstract, so this panel goes from "Abstract
              unavailable." to a full column of text the moment the providers
              answer, and doing that in one frame reads as a glitch — the same
              reason the access chip above cross-fades.

              `mode="wait"` rather than two paragraphs at once: superimposing
              two different texts at half opacity is not a cross-fade, it is a
              smudge. The old text leaves, the new one arrives as the panel
              makes room for it — the ref below is what starts that. */}
          <AnimatePresence mode="wait" initial={false}>
            {abstractText ? (
              <motion.p
                key={abstractKey}
                ref={attachAbstractBody}
                {...abstractSwap}
              >
                <span lang={paper.language}>{abstractContent}</span>
                {/* Inside the words it credits, so it is in the panel from
                    their first frame and leaves with them: mounted on the
                    clipped verdict instead, it would be a late line on the
                    bottom-anchored phone column. Below the fold of a clipped
                    panel it is inert, so focus never lands on a link no one
                    can see; "Read full abstract" or the sheet shows it. */}
                {abstractAttribution && (
                  <SourceAttribution
                    as="span"
                    className="pc-abstract-source"
                    lead={abstractAttribution.label}
                    name={abstractAttribution.name}
                    href={abstractAttribution.href}
                    inert={!expanded && abstractClipped !== false}
                    onLinkClick={swallowClick}
                  />
                )}
              </motion.p>
            ) : abstractLoading ? (
              // The feed is still asking a source for the missing abstract.
              // Saying so means the words that arrive replace a stated wait,
              // not a "No abstract to show" the reader has already read.
              <motion.div
                key={abstractKey}
                ref={attachAbstractBody}
                className="pc-abstract-empty"
                {...abstractSwap}
              >
                <EmptyState
                  as="p"
                  art={<Petri pose="flask" className="pc-abstract-empty-petri" />}
                  title={'Loading abstract'}
                >
                  {"Checking other sources for this paper's abstract."}
                </EmptyState>
              </motion.div>
            ) : (
              // No abstract in the record: the shared empty state, centred in
              // the abstract's place like every other one, not set as the first
              // line of an article (drop cap and all). Words only: the
              // publisher's page the sentence names is `publisherAction`, in
              // the action row, because this panel can be 0px tall.
              <motion.div
                key={abstractKey}
                ref={attachAbstractBody}
                className="pc-abstract-empty"
                {...abstractSwap}
              >
                <EmptyState
                  as="p"
                  art={<Petri pose="blankPage" className="pc-abstract-empty-petri" />}
                  title={missingAbstract.title}
                >
                  {missingAbstract.body}
                </EmptyState>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Its box is on the card from the first frame; the verdict only
            decides whether the label is on. Shown when the panel is hiding
            words, and kept on once opened, since an open panel clips nothing
            and would otherwise take away the control that closes it. It used
            to be mounted by that verdict, which is a measurement and cannot
            be taken before the panel has a height: on a phone, where the
            column is bottom-anchored, the button joining the layout two
            frames in pushed the abstract, the authors and the title 25 px up
            in one frame, in the middle of their arrival. */}
        {abstractText && (
        <button
          type="button"
          className={`pc-abstract-toggle${abstractClipped === true || expanded ? '' : ' pc-abstract-toggle--reserved'}`}
          aria-expanded={readsInSheet ? undefined : expanded}
          aria-haspopup={readsInSheet ? 'dialog' : undefined}
          aria-controls={readsInSheet ? undefined : abstractId}
          onClick={toggleAbstract}
        >
          {expanded ? <span key="less">Show less</span> : <span key="full">Read full abstract</span>}
        </button>
        )}
        </motion.div>
        )}
        </AnimatePresence>
        </div>
        </div>

        {/* Mounted with the card, outside the faces: they leave and arrive
            with the cross-fade and the map, and a region that is removed, or
            inserted already holding its words, is not reliably spoken. */}
        <span className="visually-hidden" role="status">{abstractStatus}</span>

        {/* Two reading actions first, then the utilities behind a rule: what to
            read is the decision, sharing and related work are afterthoughts.
            On a card with no abstract the publisher's page comes last. */}
        <div className="pc-action-bar">
          <div className="pc-action-primary">
            {readAction}

            {publisherAction}
          </div>

        </div>
        </div>
      </article>

      {/* Side actions (TikTok style). Like, save and read are on/off states,
          so they are ui Toggles: Base UI writes `aria-pressed` / `data-pressed`
          from `pressed` and reports the flip through `onPressedChange`. The
          click is swallowed on the way (`swallowClick`) so it never reaches
          the card underneath, as it never did. The `--liked` / `--saved` /
          `--read` classes stay: each names its own colour, and the stylesheet
          and its tests key the pop and the eye-to-tick morph on them. */}
      <div className="pc-side-actions">
        <Toggle
          className={`pc-side-btn pc-side-btn--like ${isLiked ? 'pc-side-btn--liked' : ''}`}
          {...likeToggle}
          onClick={swallowClick}
          title={'Like'}
        >
          <span className="pc-side-icon" ref={likeIconRef}>
            <Heart size={20} weight={isLiked ? 'fill' : 'regular'} aria-hidden="true" />
          </span>
          <span className="pc-side-label">{'Like'}</span>
        </Toggle>

        <Toggle
          className={`pc-side-btn pc-side-btn--bookmark ${showsSaved ? 'pc-side-btn--saved' : ''}`}
          {...saveToggle}
          onClick={swallowClick}
          title={'Save'}
        >
          <span className="pc-side-icon" ref={saveIconRef}>
            <BookmarkSimple size={20} weight={showsSaved ? 'fill' : 'regular'} aria-hidden="true" />
          </span>
          <span className="pc-side-label">{'Save'}</span>
        </Toggle>

        {/* The paper's connections: on a wider screen the map takes the
            abstract's place until the tile is pressed again; on a phone it
            opens as a sheet. */}
        {hasRelated && (
          <Toggle
            ref={graphButtonRef}
            className="pc-side-btn pc-side-btn--connections"
            {...connectionsToggle}
            onClick={swallowClick}
            title={'Connections'}
          >
            <span className="pc-side-icon">
              <Graph size={20} weight={showRelated ? 'fill' : 'regular'} aria-hidden="true" />
            </span>
            <span className="pc-side-label">{'Connections'}</span>
          </Toggle>
        )}

        {/* Similar papers open as a feed of their own, grown out of this
            button (similar-feed-layer.tsx). */}
        {hasRelated && !publicMode && (
          <button
            type="button"
            className="pc-side-btn pc-side-btn--similar"
            aria-haspopup="dialog"
            title={'Similar papers'}
            onClick={showSimilar}
          >
            <span className="pc-side-icon">
              <Intersect size={20} aria-hidden="true" />
            </span>
            <span className="pc-side-label">{'Similar papers'}</span>
          </button>
        )}

        <PaperMenu
          title={paper.title}
          url={shareUrl}
          onShared={handleShared}
          open={menuView !== 'closed'}
          onOpenChange={(next) => setMenuView(next ? 'actions' : 'closed')}
          panel={menuView === 'about' ? {
            id: 'about',
            title: 'About this paper',
            subtitle: minutes !== undefined ? `${minutes} min read` : undefined,
            aside: aboutLinks,
            content: aboutBody,
            className: 'pc-about',
            style: { '--area-accent': areaAccentForPaper(paper) },
            onBack: () => setMenuView('actions'),
          } : null}
          actions={options}
          trigger={(
            <button
              ref={moreButtonRef}
              type="button"
              className="pc-side-btn pc-side-btn--more"
              aria-label="More actions"
              title="More actions"
            >
              <span className="pc-side-icon">
                <DotsThree size={20} weight="bold" aria-hidden="true" />
              </span>
            </button>
          )}
        />
      </div>

      {/* Double-tap heart */}
      {showHeart && (
        <div className="pc-heart-burst">
          <Heart size={88} weight="fill" aria-hidden="true" />
          <div className="pc-heart-ring" />
        </div>
      )}

      {!hideScrollHint && (
        <div className="pc-scroll-hint">
          <span className="pc-scroll-hint-label">{'Scroll'}</span>
          <span className="pc-scroll-hint-arrow">
            <CaretDown size={16} weight="bold" aria-hidden="true" />
          </span>
        </div>
      )}

      {/* The authors sheet is a Base UI Drawer (ui/drawer.jsx): a bottom
          sheet a thumb can also swipe away, portaled to `document.body` by
          the primitive. Not in the card on purpose: a fixed box inside an
          ancestor with a transform is fixed to that ancestor, and the page
          wrapper takes one the frame a navigation starts (PageTransition
          slides and fades it), so a sheet still on screen while an author
          opened from it — the phone's path to every author — snapped to the
          page's box and slid off with it. The related sheet and the reader
          live outside the routed tree for the same reason. */}
      <Drawer
        open={showAuthorsModal}
        onOpenChange={(nextOpen) => { if (!nextOpen) setShowAuthorsModal(false); }}
        onOpenChangeComplete={(nextOpen) => { if (!nextOpen) setAuthorsSheetLeaving(false); }}
      >
        <DrawerContent
          className={`pc-authors-modal-sheet ${authorsSheetLeaving ? 'is-leaving' : ''}`}
          overlayClassName="pc-authors-modal-overlay"
          aria-modal="true"
        >
          <DrawerHandle />
          <div className="pc-authors-modal-header">
            <DrawerTitle render={<h3 />}>Authors</DrawerTitle>
            <DrawerClose render={<Button variant="ghost" size="icon-sm" aria-label={'Close authors'} />}>
              <X size={16} aria-hidden="true" />
            </DrawerClose>
          </div>
          <div className="pc-authors-modal-list">
            {(paper.authors || []).map((author, idx) => (
              <button
                key={idx}
                type="button"
                className="pc-authors-modal-item"
                onClick={() => openAuthor(author)}
              >
                <div className="pc-author-avatar-large" style={{ '--i': idx }} aria-hidden="true">
                  {authorDisplayName(author).charAt(0).toUpperCase()}
                </div>
                <span>{authorDisplayName(author)}</span>
              </button>
            ))}
          </div>
        </DrawerContent>
      </Drawer>
      {showAbstractSheet && <AbstractSheet paper={paper} onClose={closeAbstractSheet} />}

      {relatedSheet}
      <Dialog
        open={relatedOpen}
        onOpenChange={(nextOpen) => { if (!nextOpen) closeRelatedCard(); }}
        onOpenChangeComplete={(nextOpen) => { if (!nextOpen) finishRelatedCardClose(); }}
      >
        <DialogContent
          className="related-card-overlay inset-0 max-w-none translate-x-0 translate-y-0 rounded-none"
          overlayClassName="related-card-scrim"
          showClose={false}
          closeLabel={'Back to previous paper'}
          aria-label={'Related paper'}
        >
          <DialogClose className="related-card-back" aria-label="Back to previous paper" title="Back">
            <ArrowLeft size={22} />
          </DialogClose>
          {relatedContent}
        </DialogContent>
      </Dialog>
    </div>
  );
});

export default PaperCard;
