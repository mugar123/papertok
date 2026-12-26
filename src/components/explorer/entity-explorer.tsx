import type { SessionCache } from '../../utils/session-cache.ts';
import { desktopPlatform, isDesktop } from '../../services/desktop.ts';
import { DesktopOverlayTarget } from '../../utils/desktop-navigation.ts';
import type { AnimationEvent, ComponentProps, KeyboardEvent, MouseEvent } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import type { OpenAlexAuthor, OpenAlexInstitution, OpenAlexTopic } from '../../services/adapters/open-alex-types.ts';
import type { Project } from '../../services/open-aire-service.ts';
import type { RecentImpact } from '../../services/open-alex-service.ts';
import type { WikiInfo } from '../../services/wiki-service.ts';
import type { HandoverEntity } from '../../utils/explorer-handover.ts';
import type { ProjectParticipant } from '../../utils/entity-metadata.ts';
import type { FollowInput } from '../../utils/following.ts';

type ExplorerEntity = Partial<OpenAlexAuthor & OpenAlexInstitution & OpenAlexTopic & Project> & JournalPublication & {
  _queryTopic?: boolean; _detailsPending?: boolean; query?: string;
  metadata?: { localizedNames?: Record<string, string>; query?: string; source?: string; categoryIds?: string[] };
  ids?: { wikidata?: string; wikipedia?: string; orcid?: string };
  image_thumbnail_url?: string | null;
  categories?: string[]; primaryCategory?: string;
};
export interface PublicationPage { papers: Paper[]; hasMore: boolean; freshUntil: number; error: string | null }
interface PublicationView {
  sortBy: string;
  searchQuery: string;
  filters: { category: string; peerReviewed: boolean; dateRange: string; year: number | null };
  position: React.RefObject<number>;
  rowBudget: number;
  areaCounts: Record<string, number> | null;
  lastRow?: string;
  more?: { papers: Paper[]; page: number; hasMore: boolean; error: string | null };
}
export interface ExplorerVisit {
  publications?: PublicationView;
  inspector?: InspectorVisit;
  entity: ExplorerEntity | null;
  orcidInfo: Awaited<ReturnType<typeof getOrcidRecord>>;
  answeredAuthorsKey: string | null;
  authorOrder?: string;
  activeTab: string; authorsOpened: boolean; authorsSearch: string; entityAuthors: OpenAlexAuthor[];
  authorsPage: number; hasMoreAuthors: boolean;
  wikiInfo: (WikiInfo & { _requestKey: string }) | null;
  settledWikiRequestKey: string; loadedWikiImageUrl: string;
  recentImpact: RecentImpact | null;
}
import { createRef, startTransition, useId, useState, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useCallback } from 'react';
import { useParams, useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { Bank } from '@phosphor-icons/react/dist/csr/Bank';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { Buildings } from '@phosphor-icons/react/dist/csr/Buildings';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Funnel } from '@phosphor-icons/react/dist/csr/Funnel';
import { Globe } from '@phosphor-icons/react/dist/csr/Globe';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { MapPin } from '@phosphor-icons/react/dist/csr/MapPin';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { SealCheck } from '@phosphor-icons/react/dist/csr/SealCheck';
import { ShareNetwork } from '@phosphor-icons/react/dist/csr/ShareNetwork';
import { Export } from '@phosphor-icons/react/dist/csr/Export';
import { SortDescending } from '@phosphor-icons/react/dist/csr/SortDescending';
import { SlidersHorizontal } from '@phosphor-icons/react/dist/csr/SlidersHorizontal';
import { Users } from '@phosphor-icons/react/dist/csr/Users';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { ENTITY_SCREEN_BUDGET_MS, getEntityById, peekEntity, getWorksByEntity, getAuthorsByEntity, enrichPapersBatch, fetchPapersByDois, getAuthorProfileExact, getAuthorProfileByOrcid, findInstitution, getEntityRecentImpact, getLocalTopicEntity, enrichAuthorInstitutionLocalization } from '../../services/open-alex-service.ts';
import { isOpenAlexBudgetRefusal, isOpenAlexRateLimitError } from '../../services/open-alex-client.ts';
import { fetchPapersByIds, getAuthorPapers } from '../../services/arxiv-service.ts';
import { isScopusEnabled, PubmedAdapter, ScopusAdapter, SemanticScholarAdapter } from '../../services/adapters/index.ts';
import { getPapersByProject, getProjectDetails } from '../../services/open-aire-service.ts';
import { PaperBuilder } from '../../services/paper-builder.ts';
import { extractOrcid, getOrcidRecord } from '../../services/orcid-service.ts';
import {
  EXPLORER_AUTO_PAGES,
  authorIdentityVerified,
  explorerArrivalSteps,
  explorerInitialRowBudget,
  explorerLandingRowBudget,
  explorerListErrorCode,
  explorerShownBefore,
  explorerListState,
  explorerPageAllowance,
  entityPapersRequestKey,
  filterAndSortEntityPapers,
  getPaperCitationCount,
  guestGateTotal,
  countPapersByArea,
  filterByDateRange,
  filterByYear,
  guestPreviewRows,
  hasKnownPaperCitationCount,
  nextExplorerRowBudget,
  pinSourcePaper,
  shouldShowGuestGate,
  sourceArxivIdFrom,
} from '../../utils/entity-explorer.ts';
import { toast } from 'sonner';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import { EASE_OUT, EASE_OUT_EXPO } from '../../utils/motion-curves.ts';
import { usePageTransitionCustomValue } from '../../hooks/use-page-transition-custom.ts';
import { useHeightSettle } from '../../hooks/use-height-settle.ts';
import { useSkeletonHandover } from '../../hooks/use-skeleton-handover.ts';
import { useIsPageArriving, useAfterPageArrival, useIsPageLeaving } from '../../hooks/use-page-arrival.ts';
import { useOverlayHistory, useOverlayState } from '../../hooks/use-overlay-history.ts';
import { CATEGORIES } from '../../data/categories.ts';
import { areaAccentForCategory as getAreaGradient } from '../../utils/area-accent.ts';
import { explorerSkeletonShape, hasAuthorsTab } from '../../utils/explorer-skeleton-shape.ts';
import { handedEntityFor, handoverFromSearchRow } from '../../utils/explorer-handover.ts';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import OrcidStamp from './orcid-stamp.tsx';
import { ProfileMark } from './profile-mark.tsx';
import ProfilePhoto from '../profile/profile-photo.tsx';
import { InstitutionIcon } from '../ui/institution-icon.ts';
import CareerTimeline from './career-timeline.tsx';
import { DesktopInspector, type InspectorVisit } from './desktop-inspector.tsx';
import { INSPECTOR_MARK_SIZE, useInspectorReady } from './use-inspector-ready.ts';
import OrcidLinks from './orcid-links.tsx';
import { foldMotion } from './explorer-fold.ts';
import OrcidBiography from './orcid-biography.tsx';
import { CAREER_RECORDS_SHOWN, careerInstitution, careerStops } from './career-stops.ts';
import ExplorerHeroTop from './explorer-hero-top.tsx';
import { Button } from '../ui/button.tsx';
import { buttonVariants } from '../ui/button-variants.ts';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { Drawer, DrawerContent, DrawerHandle, DrawerTitle, DrawerTrigger } from '../ui/drawer.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import useQuickSave from '../../hooks/use-quick-save.ts';
import { useDesktopPaperNotes } from '../../hooks/use-desktop-paper-notes.ts';
import { interactionMarksOf } from '../../utils/interaction-aliases.ts';
import useClipTooltip from '../../hooks/use-clip-tooltip.ts';
import { Switch } from '../ui/switch.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.tsx';
import { FollowToggle } from '../ui/follow-toggle.tsx';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { FollowMenuItem, OpenEntityItems } from './entity-menu-items.tsx';
import { useFollowing } from '../../context/following-context.tsx';
import { useCustomFeeds } from '../../hooks/use-custom-feeds.ts';
import { newFeedId } from '../../services/custom-feeds-store.ts';
import { CustomFeedError, feedShortcutPlan, ingredientFromFollow } from '../../utils/custom-feeds.ts';
import { customFeedPath } from '../../utils/feed-tabs.ts';
import { createFollowEntity, journalFollowId } from '../../utils/following.ts';
import { toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { actionStart, sameAccount, toastError } from '../ui/toast.ts';
import { useFeed } from '../../context/feed-context.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import PaperCard from '../feed/paper-card.tsx';
import PaperOverlay from '../feed/paper-overlay.tsx';
import PDFViewer from '../pdf/pdf-viewer.tsx';
import RecentImpactStat from './recent-impact-stat.tsx';
import { ListRowAuthors, PaperListRow } from '../lists/list-row.tsx';
import SharePanel from '../feed/share-panel.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import Petri from '../onboarding/petri.tsx';
import PrivacyPopover from '../public/privacy-popover.tsx';
import { ExplorerEmptyState } from './explorer-empty-state.tsx';
import ExplorerGuestGate from './explorer-guest-gate.tsx';
import { pickEmptyVariant } from './explorer-empty-variant.ts';
import { explorerAuthorIdentityUnverified, explorerFollowEntity, explorerJournalIngredient } from './explorer-follow-entity.ts';
import { projectEntityFromLookup, projectLookupFunder } from './explorer-project-entity.ts';
import { authorsSentinelMounted, papersFootReport, papersPartialNoticeShown, papersSentinelMounted } from './explorer-list-foot.ts';
import { ExplorerAuthorSkeletonCard, ExplorerListFoot, ExplorerSkeletonRows } from './explorer-list-skeleton.tsx';
import { HeaderSkeleton, ToolbarSkeleton } from './explorer-header-skeleton.tsx';
import { useRowArrival } from './use-row-arrival.ts';
import { isOpaqueQueryTopicText, resolveQueryTopicRoute } from '../../utils/topic-navigation.ts';
import { scoreQueryTopicPaper } from '../../utils/query-topic-search.ts';
import { settleWithin } from '../../utils/async-timing.ts';
import { fetchTopicPapers } from '../../services/topic-retrieval-service.ts';
import { loadEntityWikiInfo } from '../../services/wiki-service.ts';
import { getLocalizedInstitutionName } from '../../utils/institution-localization.ts';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import { safeCatalogUrl, safeExternalUrl, wikimediaImage } from '../../utils/external-url.ts';
import { AuthorPortraitEditor } from './author-portrait-editor.tsx';
import { portraitImageStatus, recordPortraitImage } from '../../services/author-portrait-service.ts';
import { useAuthorPortrait } from '../../hooks/use-author-portrait.ts';
import { useInstitutionImage } from '../../hooks/use-institution-image.ts';
import { sharpLogoSize } from '../../services/institution-image-service.ts';
import { usePublicPageMetadata } from '../../hooks/use-public-page-metadata.ts';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { DEFAULT_SHARE_IMAGE, getPublicEntityPath, getPublicEntityUrl, getPublicPaperPath, getShareImage } from '../../utils/public-navigation.ts';
import { nameInitials } from '../../utils/name-initials.ts';
import 'katex/dist/katex.min.css';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../ui/popover.tsx';
import { AuthorPortrait } from './directory-author.tsx';
import { directoryOrder } from './directory-order.ts';
import { desktopPublication } from '../feed/desktop-publication.ts';
import './entity-explorer.css';
import './desktop-explorer.css';
import AuthorYearChart from './author-year-chart.tsx';
import { journalPublication, journalTopics, journalYears, type JournalPublication } from './journal-profile.ts';
import { activityYears } from '../../utils/author-activity.ts';
import { formatProjectAmount } from '../../utils/format-project-amount.ts';

const ENTITY_PROJECT_LOOKUP_BUDGET_MS = 7000;
const ENTITY_SUPPLEMENT_RENDER_BUDGET_MS = 3500;

// The Privacy trigger at Share's 40px (`.ehc-share`), so the bar's icon buttons match.
const EXPLORER_PRIVACY_BUTTON = `${buttonVariants({ variant: 'ghost', size: 'icon-sm' })} ehc-share`;

// One line in the side sheet; resting on a cut name shows it whole.
function ParticipantName({ name }: { name: string }) {
  const { ref, ...tooltip } = useClipTooltip();
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger render={<span ref={ref} className="project-participant-name" />}>{name}</TooltipTrigger>
      <TooltipContent>{name}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Whether a Base UI control event came from keyboard input rather than a pointer.
 * Base UI dispatches Enter/Space item and trigger presses as synthetic clicks with
 * `detail === 0`, closed-Select typeahead as `reason: 'none'`, and Switch toggles
 * as native `change` events, so combine event details with the last input modality.
 */
function isKeyboardControlDetails(
  details: { event?: Event; reason?: string } | undefined,
  lastInput: 'pointer' | 'keyboard',
  { noneIsKeyboard = false } = {},
) {
  const event = details?.event;
  if (event?.type === 'pointerdown' || event?.type === 'mousedown') return false;
  if (event?.type === 'click' && 'detail' in event && Number(event.detail) > 0) return false;
  if (details?.reason === 'escape-key' || details?.reason === 'list-navigation') return true;
  if (noneIsKeyboard && details?.reason === 'none') return true;
  if (typeof KeyboardEvent !== 'undefined' && event instanceof KeyboardEvent) return true;
  return lastInput === 'keyboard' || (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-keyboard'));
}

/** GPU-composited enter/exit motion for active filter chips (full transform string for framer-motion 12). */
function chipMotion(reduce: boolean | null, instant: boolean) {
  if (instant) {
    return {
      initial: false as const,
      animate: { opacity: 1, transform: 'scale(1)' },
      exit: { opacity: 0, transition: { duration: 0 } },
      transition: { duration: 0 },
    };
  }
  if (reduce) {
    return {
      initial: { opacity: 0 },
      animate: { opacity: 1, transition: { duration: 0.12, ease: 'linear' as const } },
      exit: { opacity: 0, transition: { duration: 0.09, ease: 'linear' as const } },
    };
  }
  return {
    initial: { opacity: 0, transform: 'scale(0.95)' },
    animate: { opacity: 1, transform: 'scale(1)', transition: { duration: 0.16, ease: EASE_OUT } },
    exit: { opacity: 0, transform: 'scale(0.96)', transition: { duration: 0.11, ease: EASE_OUT } },
  };
}

/** Active filter chip that becomes non-interactive and unfocusable while exiting. */
function FilterChipItem({
  chipKey,
  label,
  reduce,
  instant,
  onRemove,
}: {
  chipKey: string;
  label: string;
  reduce: boolean | null;
  instant: boolean;
  onRemove: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const isPresent = useIsPresent();
  return (
    <motion.span
      className="ee-chip-item"
      inert={!isPresent || undefined}
      style={isPresent ? undefined : { pointerEvents: 'none' }}
      {...chipMotion(reduce, instant)}
    >
      <Button
        variant="outline"
        size="sm"
        data-chip-key={chipKey}
        tabIndex={isPresent ? undefined : -1}
        className={chipKey === 'year' ? 'ee-chip ee-chip--year' : 'ee-chip'}
        onClick={event => { if (isPresent) onRemove(event); }}
        aria-label={`Remove filter: ${label}`}
      >
        {label}
        <X size={12} aria-hidden="true" />
      </Button>
    </motion.span>
  );
}

function settleHandoverRow({ currentTarget }: AnimationEvent<HTMLElement>) {
  if (currentTarget.getAnimations({ subtree: true }).some(animation => animation instanceof CSSAnimation)) return;
  currentTarget.removeAttribute('data-arriving');
}

/**
 * A row of the papers list that rises into place when it mounts, takes a
 * dissolving skeleton's place (`handoverStep` on macOS), or stays still with
 * `null` (`useRowArrival`).
 */
function ArrivingPaperRow({ arrivalStep, handoverStep, style, ...props }: ComponentProps<typeof PaperListRow> & {
  arrivalStep: number | null;
  handoverStep?: number;
}) {
  const arrival = useRowArrival(handoverStep !== undefined ? null : arrivalStep, style);
  if (handoverStep !== undefined) {
    return (
      <PaperListRow
        {...props}
        data-arriving="handover"
        onAnimationEnd={settleHandoverRow}
        style={{ ...style, '--arrival-step': handoverStep }}
      />
    );
  }
  return <PaperListRow {...props} {...arrival} />;
}

/** A card of the authors list that arrives the way the papers' rows do. */
function ArrivingAuthorCard({ arrivalStep, style, ...props }: ComponentProps<'div'> & { arrivalStep: number | null }) {
  const arrival = useRowArrival(arrivalStep, style);
  return <div {...props} {...arrival} />;
}

// An author's output per year (`activityYears` says which years and why some
// are unknown), with the count under each bar. This year is still running:
// its bar is lighter. The Mac app draws `AuthorYearChart` instead.
function AuthorActivity({ counts }: { counts: Array<{ year: number; works_count: number }> }) {
  const [currentYear] = useState(() => new Date().getFullYear());
  const lastYear = currentYear;
  const { years, values, firstKnown } = activityYears(counts, currentYear);
  const max = Math.max(...values.map(value => value ?? 0), 1);
  const summary = years.flatMap((year, i) => (values[i] === null ? [] : [`${year}: ${values[i]}`])).join(', ');
  return (
    <figure className="ehc-activity" style={{ '--years': years.length }} aria-label={`Papers per year, ${firstKnown} to ${lastYear}. ${summary}`}>
      <div className="ehc-activity-head" aria-hidden="true">
        <span>{'Papers per year'}</span>
        <span>{`${firstKnown}–${lastYear}`}</span>
      </div>
      <div className="ehc-activity-bars" aria-hidden="true">
        {values.map((value, i) => (
          <span
            key={years[i]}
            className={value === null ? 'is-unknown' : years[i] === currentYear ? 'is-running' : undefined}
            style={{ '--v': (value ?? 0) / max, '--i': i }}
          />
        ))}
      </div>
      <div className="ehc-activity-counts" aria-hidden="true">
        {values.map((value, i) => <span key={years[i]} className={value === null ? 'is-unknown' : undefined}>{value ?? '–'}</span>)}
      </div>
    </figure>
  );
}

// The side sheet stays near the height of the reading column beside it.
const PARTICIPANTS_SHOWN = 3;
const RELATIONS_SHOWN = 4;

// Where a project stands between its dates. With no published end there is
// nothing to measure today against, so the line runs dashed from the start
// and no point is placed for today.
function ProjectTimeline({ startDate, endDate, desktop }: { startDate: string; endDate?: string; desktop: boolean }) {
  const [now] = useState(Date.now);
  const start = Date.parse(startDate);
  const end = endDate ? Date.parse(endDate) : NaN;
  if (!Number.isFinite(start)) return null;
  const startYear = startDate.split('-')[0];
  const endYear = endDate?.split('-')[0];
  const hasEnd = Number.isFinite(end) && end > start;
  const ended = hasEnd && now >= end;
  const upcoming = desktop && now < start;
  const progress = hasEnd ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 0;
  return (
    <div
      className="ehc-timeline"
      style={{ '--timeline-progress': progress }}
      role="img"
      aria-label={`${upcoming ? 'Starts' : 'Started'} ${startYear}; ${ended ? `ended ${endYear}` : hasEnd ? `ends ${endYear}` : 'no end date published'}`}
    >
      <span className="ehc-timeline-title" aria-hidden="true">{'Duration'}</span>
      <div className="ehc-timeline-track" aria-hidden="true">
        <span className="ehc-timeline-done" />
        {!ended && <span className={`ehc-timeline-rest${hasEnd ? '' : ' is-open'}`} />}
        <span className="ehc-timeline-dot" />
        {hasEnd && !ended && !upcoming && <span className="ehc-timeline-dot ehc-timeline-dot--now" />}
        {hasEnd && <span className={`ehc-timeline-dot ehc-timeline-dot--end${ended ? ' is-reached' : ''}`} />}
      </div>
      <div className="ehc-timeline-labels" aria-hidden="true">
        <span>{desktop ? startYear : `Start ${startYear}`}</span>
        {hasEnd && !ended && progress > 0.2 && progress < 0.8 && <span className="ehc-timeline-now">{'Today'}</span>}
        <span>{desktop && hasEnd ? endYear : ended ? `Ended ${endYear}` : hasEnd ? `Ends ${endYear}` : 'No end date'}</span>
      </div>
    </div>
  );
}

// Match the summary's three prose lines and its separate Read more line.
const ProjectSummarySkeleton = () => (
  <div className="project-summary-box project-summary-box--reserved" aria-hidden="true">
    <div className="ehc-wiki-skeleton">
      <span />
      <span />
      <span />
    </div>
    <span className="project-summary-toggle"><span className="ex-skel" /></span>
  </div>
);

const handleActivationKey = (event: KeyboardEvent, action: () => void) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  action();
};

const ROR_RELATION_LABELS = {
  en: {
    parent: 'Part of',
    child: 'Includes',
    related: 'Related',
    predecessor: 'Predecessor',
    successor: 'Successor',
  },
};

const pdfTarget = new DesktopOverlayTarget<{ paper: Paper; menu: ReaderMenu }>();

export default function EntityExplorer({
  onSaveToList = () => {},
  onOpenPdf, returnedPaper,
  publicMode = false,
  visits, publicationPages,
  onAuthRequired = () => {},
  // Under the app's own bar — app.tsx decides, the same way it decides to
  // render the bar — the page starts below it instead of at the top edge.
  appChrome = false,
}: { onOpenPdf?: (paper: Paper, menu: ReaderMenu) => void; returnedPaper?: Paper; visits: SessionCache<ExplorerVisit>; publicationPages?: SessionCache<PublicationPage>; onSaveToList?: (paper: Paper) => void; publicMode?: boolean; onAuthRequired?: (reason?: string) => void; appChrome?: boolean }) {
  const { type, id } = useParams() as { type: string; id: string };
  const [searchParams] = useSearchParams();
  const location = useLocation();
  // Two visits to one profile can have different filters and scroll positions.
  const visitKey = JSON.stringify([type, id, searchParams.toString(), publicationPages && location.key]);
  const { resumed, factsPosition } = useMemo(() => {
    const visit = visits.get(visitKey) || null;
    return { resumed: visit, factsPosition: visit?.inspector?.position ?? createRef<number>() };
  }, [visitKey, visits]);
  const desktop = isDesktop();
  const navigation = usePageTransitionCustomValue();
  const [skipEntrance] = useState(() => Boolean(resumed || navigation.still || navigation.historyDirection === -1));
  const surfaceClass = appChrome ? ' explorer--app' : '';
  const [factsOpen, setFactsOpen] = useState(resumed?.inspector?.open ?? false);
  const [authorOrder, setAuthorOrder] = useState(() => resumed?.authorOrder ?? (type === 'source' ? 'publications' : 'citations'));
  const navigate = useNavigate();
  const menu = useDesktopMenu();
  const entityMenu = (type: string, name?: string | null) => menu('Related item actions', trigger => (
    <OpenEntityItems type={type} name={name} disabled={trigger.matches(':disabled')}
      open={() => { if (trigger.isConnected) trigger.click(); }} />
  ));
  const prefersReducedMotion = useReducedMotion();
  const isPhone = useIsPhone();
  // While the route transition is still moving this page, the settle stands
  // down: see the measurement in use-page-arrival.ts.
  const isPageArriving = useIsPageArriving();
  const isPageLeaving = useIsPageLeaving();
  const afterPageArrival = useAfterPageArrival();
  const { language, locale } = useLanguage();
  const { trackEvent } = useAnalyticsConsent();
  const follows = useFollowing();
  const { feeds: customFeeds, status: customFeedsStatus, createFeed, openFeedEditor } = useCustomFeeds();
  const handleSaveToList = useQuickSave(onSaveToList, 'explorer');
  const {
    likedPaperIds, savedPaperIds, readPaperIds, savedMarksPending, personalLibrary, desktopNotes,
    interactionIdFor, toggleLike, markNotInterested, markAsRead, unmarkAsRead, trackViewTime, trackSkip,
  } = useFeed();

  // Read only the cache shared with the organizer. Mounting a list should
  // never launch one lookup per article to populate its overflow menu.
  const organizer = useDesktopPaperNotes(desktopNotes, undefined, false);

  // Navigation, local topics and project links can already provide the first
  // paint. A provider answer upgrades that content in place.
  const handedEntity = useMemo(() => handedEntityFor(type, id, location.state), [id, location.state, type]);
  const localTopic = useMemo(
    () => (type === 'topic' || type === 'concept' ? getLocalTopicEntity(id) : null),
    [id, type],
  );
  const cachedEntity = useMemo(() => peekEntity(type, id), [id, type]);
  const seededProject = useMemo<ExplorerEntity | null>(() => {
    const name = searchParams.get('name');
    return type === 'project' && name
      ? { id, display_name: name, type: 'project', funder: projectLookupFunder(searchParams.get('funder')), _detailsPending: true }
      : null;
  }, [id, searchParams, type]);
  // Projects have no synchronous provider cache; a visit already holds their resolved sheet.
  const initialRecord: ExplorerEntity | null = isDesktop() || type === 'project'
    ? resumed?.entity ?? cachedEntity ?? handedEntity ?? seededProject
    : handedEntity ?? cachedEntity;
  const bornResolved = Boolean(initialRecord) || Boolean(localTopic) || (type === 'topic' && isOpaqueQueryTopicText(id));
  const [entity, setEntity] = useState<ExplorerEntity | null>(() => (bornResolved ? (initialRecord || localTopic || resolveQueryTopicRoute(id, searchParams)) : null));
  const [entityError, setEntityError] = useState<string | null>(null);
  // Whether the entity on screen is the answer for this route, not a search row or a cached copy it upgrades.
  const [isEntityFetched, setIsEntityFetched] = useState(false);
  // The load whose entity has answered, and whether what is looked up from it (impact, ORCID, the
  // author's institution) has settled too. By key: a new visit can render once before its load starts.
  const [answeredLoad, setAnsweredLoad] = useState<{ key: string; details: boolean } | null>(null);
  const [entityReloadKey, setEntityReloadKey] = useState(0);
  const entityLoadKey = JSON.stringify([type, id, searchParams.toString(), entityReloadKey]);
  const [isLoadingEntity, setIsLoadingEntity] = useState(() => !bornResolved);
  const [heroOpening] = useState(() => (bornResolved ? ' is-born-resolved' : ''));
  const [papersReloadKey, setPapersReloadKey] = useState(0);
  const previousList = resumed?.publications;
  const listPosition = useRef(previousList?.position.current ?? 0);
  const [lastRow, setLastRow] = useState<string>();
  const [sortBy, setSortBy] = useState(previousList?.sortBy ?? 'cited_by_count:desc');
  
  const [searchQuery, setSearchQuery] = useState(previousList?.searchQuery ?? '');

  const [selectedPaper, setSelectedPaper] = useState<Paper | null>(() => returnedPaper ?? null);
  // A restored card opens after its retained reader closes; mounting its modal now would hide the reader.
  const [readerReturn, setReaderReturn] = useState({ paper: returnedPaper, deferred: Boolean(returnedPaper) });
  if (returnedPaper !== readerReturn.paper) {
    setReaderReturn({ paper: returnedPaper, deferred: Boolean(returnedPaper) && (readerReturn.deferred || !selectedPaper) });
    if (returnedPaper) setSelectedPaper(returnedPaper);
  }
  const restorePdfCard = useCallback(({ paper }: { paper: Paper }) => setSelectedPaper(paper), [setSelectedPaper]);
  const [pdfOpen, setPdfOpen, reopen] = useOverlayState(pdfTarget, restorePdfCard);
  const pdfPaperToView = pdfOpen?.paper ?? null;
  // Back closes this PDF viewer instead of leaving PaperTok: see use-overlay-history.ts.
  // Through the viewer's own close, the one the X uses — it owns `open` and
  // reports back only when its leave has played; `setPdfOpen(null)` is
  // just the fallback for the sub-frame gap before PDFViewer's own
  // `useImperativeHandle` has populated the ref — this import (above) is
  // plain, not lazy, so there is no chunk boundary to blame it on here.
  const pdfCloseRef = useRef<(() => void) | null>(null);
  const requestPdfClose = useCallback(() => {
    if (pdfCloseRef.current) pdfCloseRef.current();
    else setPdfOpen(null);
  }, [setPdfOpen]);
  useOverlayHistory(Boolean(pdfPaperToView), requestPdfClose, 'pdf', reopen);
  function isInReadLater(paper: Paper) {
    const id = interactionIdFor(paper) ?? paper.id;
    const known = desktopNotes?.knownPaper(paper, id)?.organizer;
    const savedId = interactionIdFor(paper, 'saved') ?? id;
    return Boolean((known && organizer?.notes.get(known.readLaterId)?.readLater)
      || personalLibrary[known?.readLaterId ?? savedId]?.readLater || personalLibrary[id]?.readLater);
  }
  function openPublication(paper: Paper) {
    const path = desktop && !publicMode && getPublicPaperPath(paper);
    if (path) {
      setLastRow(paper.id);
      void navigate(path, { state: { paper } });
      return;
    }
    setSelectedPaper(paper);
  }
  const closeSelectedPaper = useCallback(() => setSelectedPaper(null), [setSelectedPaper]);

  // The paper the overlay is SHOWING, which outlives the one selected. Closing
  // sets `selectedPaper` to null to start the leave; if the card went with it,
  // the surface would spend its 200ms exit fading out over nothing. This is
  // dropped when the leave actually ends (`onExitComplete`).
  //
  // Adjusted during render rather than in an effect: a paper opened while
  // another is still leaving has to take over in the same commit, or the
  // window shows the wrong paper for a frame.
  const [shownPaper, setShownPaper] = useState<Paper | null>(null);
  if (selectedPaper && selectedPaper !== shownPaper) {
    setShownPaper(selectedPaper);
  }

  const [wikiInfo, setWikiInfo] = useState(() => resumed?.wikiInfo ?? null);
  const [settledWikiRequestKey, setSettledWikiRequestKey] = useState(() => resumed?.settledWikiRequestKey ?? '');
  const [loadedWikiImageUrl, setLoadedWikiImageUrl] = useState(() => resumed?.loadedWikiImageUrl ?? '');
  const [orcidInfo, setOrcidInfo] = useState(() => resumed?.orcidInfo ?? null);
  const career = useMemo(() => (orcidInfo ? careerStops(orcidInfo) : []), [orcidInfo]);
  const orcidLinks = useMemo(() => (orcidInfo?.researcherUrls ?? []).flatMap((link) => {
    const url = safeExternalUrl(link.url);
    return url ? [{ name: link.name, url }] : [];
  }), [orcidInfo]);
  const [page, setPage] = useState(previousList?.more?.page ?? 1);
  const [isFetchingMore, setIsFetchingMore] = useState(false);
  // True once a fresh-page load has run past 4s with nothing on screen but
  // the skeleton rows — a project's first page can take close to 17s
  // (OpenAIRE's own budget, then arXiv enrichment and DOI lookups) — so the
  // reader gets a word for what is being waited on instead of a silent wait.
  // How many rows of the list are mounted (utils/entity-explorer.ts says why
  // it is not all of them at once).
  const initialRowBudget = explorerInitialRowBudget({
    desktop,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : undefined,
  });
  const [rowBudget, setRowBudget] = useState(previousList?.rowBudget ?? initialRowBudget);
  const [debouncedSearch, setDebouncedSearch] = useState(previousList?.searchQuery ?? '');
  const observerRef = useRef<HTMLDivElement | null>(null);
  const papersRequestRef = useRef<{ key: string; cancelled: boolean; done: boolean } | null>(null);
  const loadedEntityKeyRef = useRef<string | null>(null);
  // The pages the list may still ask for on its own (`explorerPageAllowance`),
  // and whether the foot of the list has been off screen since the last page
  // landed: if it has, the next time it shows the reader scrolled to it.
  const papersAutoPagesRef = useRef(EXPLORER_AUTO_PAGES);
  const papersFootHiddenRef = useRef(false);
  // Once the allowance runs out the foot is a "Keep looking" button, until the
  // list starts over.
  const [papersAwaitReader, setPapersAwaitReader] = useState(false);
  const requestNextPapersPage = useCallback((byReader: boolean) => {
    const left = explorerPageAllowance(papersAutoPagesRef.current, { byReader });
    if (left === null) {
      setPapersAwaitReader(true);
      return false;
    }
    papersAutoPagesRef.current = left;
    papersFootHiddenRef.current = false;
    setIsFetchingMore(true);
    setPage(p => p + 1);
    return true;
  }, []);

  const [activeTab, setActiveTab] = useState(() => resumed?.activeTab ?? 'papers');
  // On the Mac the header and the toolbar take their skeleton's place in one cascade, and the facts
  // in another when they are ready. Only after a wait: a page already known has no skeleton to
  // replace. Choosing a tab ends the first cascade, or the filters would play it again on the way
  // back to Papers.
  const mac = desktopPlatform() === 'macos';
  const isInstant = !mac || Boolean(navigation.still);
  const isArriving = Boolean(useSkeletonHandover(`${entityLoadKey}:${activeTab}`, isLoadingEntity, isInstant, () => []));
  // Whether the Authors tab has been opened on this entity. The list is
  // requested then and kept from then on; `activeTab` no longer drives the
  // fetch, so leaving the tab does not cancel it and coming back does not
  // repeat it.
  const [authorsOpened, setAuthorsOpened] = useState(() => Boolean(resumed?.authorsOpened));
  const [expandedSummary, setExpandedSummary] = useState(resumed?.inspector?.summary ?? false);
  const [expandedBiography, setExpandedBiography] = useState(resumed?.inspector?.biography ?? false);
  const [participantsExpanded, setParticipantsExpanded] = useState(resumed?.inspector?.participants ?? false);
  const [projectSummaryExpandedHeight, setProjectSummaryExpandedHeight] = useState(0);
  // Restore the toggle before the inspector sets its scroll position.
  const [isProjectSummaryExpandable, setIsProjectSummaryExpandable] = useState(resumed?.inspector?.summaryExpandable ?? false);
  const [resolvingParticipant, setResolvingParticipant] = useState<string | undefined | null>(null);
  const [isResolvingAuthorInstitution, setIsResolvingAuthorInstitution] = useState(false);
  const [recentImpact, setRecentImpact] = useState(() => resumed?.recentImpact ?? null);
  const [isLoadingRecentImpact, setIsLoadingRecentImpact] = useState(() =>
    !resumed?.recentImpact && ['author', 'institution'].includes(type)
      && authorIdentityVerified({ type, routeId: id, entity: initialRecord }),
  );
  const [recentImpactError, setRecentImpactError] = useState<string | null>(null);
  
  const [showFilters, setShowFilters] = useState(false);
  const [filters, setFilters] = useState(previousList?.filters ?? {
    category: '',
    peerReviewed: false,
    dateRange: '',
    // One year of an author's output, chosen on the Mac app's chart.
    year: null as number | null,
  });
  const [listMotionInstant, setListMotionInstant] = useState(false);
  const [chipsInstant, setChipsInstant] = useState(false);
  const [animateChipEnter, setAnimateChipEnter] = useState(false);
  const [authorOrderInstant, setAuthorOrderInstant] = useState(false);
  const [instantPopups, setInstantPopups] = useState({ filters: false, sort: false, area: false, date: false, authorSort: false });
  const [readerQueryCount, setReaderQueryCount] = useState(0);
  const filtersTriggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const chipsContainerRef = useRef<HTMLDivElement | null>(null);
  const lastInputRef = useRef<'pointer' | 'keyboard'>('pointer');
  useEffect(() => {
    const onPointer = () => { lastInputRef.current = 'pointer'; };
    const onClick = (event: globalThis.MouseEvent) => {
      if (event.detail > 0) lastInputRef.current = 'pointer';
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey && !event.altKey) lastInputRef.current = 'keyboard';
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  useEffect(() => {
    if (!chipsInstant) return undefined;
    const clear = () => setChipsInstant(false);
    document.addEventListener('pointermove', clear, { capture: true, once: true });
    document.addEventListener('pointerdown', clear, { capture: true, once: true });
    return () => {
      document.removeEventListener('pointermove', clear, true);
      document.removeEventListener('pointerdown', clear, true);
    };
  }, [chipsInstant]);

  const restoringAuthors = useRef(true);
  const restoredAuthors = resumed?.authorsSearch === debouncedSearch ? resumed : null;
  const [answeredAuthorsKey, setAnsweredAuthorsKey] = useState(resumed?.answeredAuthorsKey ?? null);
  const [entityAuthors, setEntityAuthors] = useState(() => restoredAuthors?.entityAuthors ?? []);
  const [isLoadingAuthors, setIsLoadingAuthors] = useState(false);
  const [authorsError, setAuthorsError] = useState<string | null>(null);
  const [authorsReloadKey, setAuthorsReloadKey] = useState(0);
  const [isFetchingMoreAuthors, setIsFetchingMoreAuthors] = useState(false);
  const [authorsPage, setAuthorsPage] = useState(restoredAuthors?.authorsPage ?? 1);
  const [hasMoreAuthors, setHasMoreAuthors] = useState(() => Boolean(restoredAuthors?.hasMoreAuthors));
  const observerAuthorsRef = useRef<HTMLDivElement | null>(null);
  const listToolbarRef = useRef<HTMLDivElement | null>(null);
  const listContent = useRef<HTMLDivElement | null>(null);
  const scrollKey = JSON.stringify([activeTab, authorOrder, sortBy, filters.category, filters.peerReviewed,
    filters.dateRange, filters.year, debouncedSearch]);
  const previousScrollKey = useRef(scrollKey);
  useLayoutEffect(() => {
    const list = listContent.current;
    if (!desktop || !list) return;
    if (previousScrollKey.current !== scrollKey) listPosition.current = 0;
    previousScrollKey.current = scrollKey;
    list.scrollTop = listPosition.current;
  }, [desktop, isLoadingEntity, scrollKey]);
  useEffect(() => {
    if (!previousList?.lastRow) return;
    let cancelled = false;
    async function restoreFocus() {
      await afterPageArrival();
      if (!cancelled && document.activeElement?.id === 'main-content') {
        listContent.current?.querySelector<HTMLElement>('[data-return-row] .list-row-title-btn, .ee-author-card[data-return-row]')?.focus({ preventScroll: true });
      }
    }
    void restoreFocus();
    return () => { cancelled = true; };
  }, [previousList, afterPageArrival]);
  const viewedEntityRef = useRef('');
  const projectSummaryId = useId();
  const projectSummaryTextRef = useRef<HTMLParagraphElement | null>(null);
  const localizedTopicEntity = useMemo(
    () => entity?._localTopic ? getLocalTopicEntity(entity.id || id) : null,
    [entity, id],
  );
  const entityOfficialName = localizedTopicEntity?.display_name || entity?.display_name || '';
  const entityDisplayName = type === 'institution'
    ? getLocalizedInstitutionName(entity)
    : entityOfficialName;
  const [listOrder, setListOrder] = useState({ visitKey, sortBy, filters });
  const settlingPageReset = listOrder.visitKey !== visitKey || listOrder.sortBy !== sortBy || listOrder.filters !== filters;
  if (settlingPageReset) {
    setListOrder({ visitKey, sortBy, filters });
    setPage(1);
  }
  const effectivePage = settlingPageReset ? 1 : page;
  const listKey = entityPapersRequestKey({
    type, id, entity, entityDisplayName, sortBy, page: effectivePage, searchQuery: debouncedSearch,
    filters, searchParams: searchParams.toString(),
    projectFunder: type === 'project' ? projectLookupFunder(searchParams.get('funder'), entity?.funder) : undefined,
  });
  const requestKey = JSON.stringify([listKey, papersReloadKey, entityReloadKey]);
  const warmPage = useMemo(() => publicationPages?.get(listKey), [publicationPages, listKey]);
  const initialPage = previousList?.more ?? warmPage;
  const [areaCounts, setAreaCounts] = useState<Record<string, number> | null>(previousList?.areaCounts ?? null);
  const [papersError, setPapersError] = useState<string | null>(() => initialPage?.error ?? null);
  const [papers, setPapers] = useState<Paper[]>(() => initialPage?.papers ?? []);
  const [isLoadingPapers, setIsLoadingPapers] = useState(!initialPage);
  const [isRefreshingSaved, setIsRefreshingSaved] = useState(
    () => Boolean(entity && warmPage && !previousList?.more && warmPage.freshUntil <= Date.now()),
  );
  const [hasMore, setHasMore] = useState(initialPage?.hasMore ?? false);
  // Sync page-1 query changes before paint so switching year, filters or sort
  // never flashes stale/re-sorted rows before the skeleton, and cached pages
  // from `publicationPages` never flash a skeleton or false handover.
  const [syncedPapers, setSyncedPapers] = useState(requestKey);
  const papersQuerySyncing = Boolean(entity) && effectivePage === 1 && syncedPapers !== requestKey;
  const syncedLoadingPapers = !warmPage;
  if (papersQuerySyncing) {
    setSyncedPapers(requestKey);
    if (warmPage) {
      setIsLoadingPapers(false);
      setIsFetchingMore(false);
      setPapers(warmPage.papers);
      setPapersError(warmPage.error ?? null);
      setHasMore(warmPage.hasMore);
      setIsRefreshingSaved(true);
      setRowBudget(initialRowBudget);
    } else {
      setIsLoadingPapers(true);
      setIsFetchingMore(false);
      setPapersError(null);
      setIsRefreshingSaved(false);
      setRowBudget(initialRowBudget);
    }
  }
  const publicEntityPath = useMemo(
    () => entity ? getPublicEntityPath(type, id) : null,
    [entity, id, type],
  );
  // The entity's research field, resolved to a flat ink colour so the header
  // rule, type label and tinted marks read as the field rather than chrome.
  const entityAccent = useMemo(() => getAreaGradient(
    entity?.categoryIds?.[0] || entity?.categories?.[0] || entity?.primaryCategory || '',
  ), [entity]);
  const publicEntityUrl = useMemo(
    () => entity ? getPublicEntityUrl(type, id) : null,
    [entity, id, type],
  );
  // An author page reached by a name that neither an id nor the paper could
  // confirm (utils/entity-explorer.ts): its results may be several people's.
  const authorIdentityUnverified = explorerAuthorIdentityUnverified({ type, routeId: id, entity });
  const canShowOrcidProfile = !authorIdentityUnverified || Boolean(extractOrcid(id));
  const metadataConfig = useMemo(() => {
    if (!entity || !entityDisplayName || !publicEntityPath) return { noIndex: true };
    const typeLabel = {
      author: { en: 'Author' },
      institution: { en: 'Institution' },
      project: { en: 'Research project' },
      source: { en: 'Scientific journal' },
      concept: { en: 'Research topic' },
      topic: { en: 'Research topic' },
    }[type as 'author' | 'institution' | 'project' | 'source' | 'concept' | 'topic'] || { en: 'Scientific entity' };

    return {
      title: {
        en: `${entityDisplayName} - ${typeLabel.en} | PaperTok`,
      },
      description: {
        en: `Explore scientific papers, citations, and research connected to ${entityDisplayName} on PaperTok.`,
      },
      route: publicEntityPath,
      // An unconfirmed author has no Follow, so the author card's "Follow
      // them" would be false: it keeps the site's preview.
      image: authorIdentityUnverified ? DEFAULT_SHARE_IMAGE : getShareImage(type),
      ogType: 'profile',
    };
  }, [authorIdentityUnverified, entity, entityDisplayName, publicEntityPath, type]);
  usePublicPageMetadata(metadataConfig);

  const analyticsEntityType = ['author', 'institution', 'project'].includes(type)
    ? type
    : ['topic', 'concept'].includes(type)
      ? 'topic'
      : 'other';
  // `handover` is the record this page already holds for the entity it
  // links to — an author card's row — handed over in router state the way a
  // palette row is (`handoverFromSearchRow`), so the next page is born with
  // its name and counts instead of as a skeleton. Measured 2026-09-18,
  // institution -> author from the Authors tab, production build: the
  // author page slid in as grey rows, its name landed at 600ms, and its hero
  // settled twice, 131 -> 238 and then 238 -> 393.
  const navigateToEntity = useCallback((nextType: string, nextId: string, handover: HandoverEntity | null = null, name = '') => {
    if (publicMode) {
      const publicPath = getPublicEntityPath(nextType, nextId, { includeName: Boolean(name), name });
      if (publicPath) void navigate(publicPath);
      return;
    }
    if (nextType === 'author' && handover) setLastRow(nextId);
    const entityForNext = handover ? handoverFromSearchRow(nextType, handover) : null;
    void navigate(
      `/explorer/${nextType}/${encodeURIComponent(nextId)}${name ? `?name=${encodeURIComponent(name)}` : ''}`,
      entityForNext ? { state: { entity: entityForNext, entityType: nextType } } : undefined,
    );
  }, [navigate, publicMode]);
  // What the masthead can say before the entity answers: the `?name=` a link
  // hands over (an author opened by OpenAlex id, a project), or the name the
  // route is keyed by when an author is opened by name.
  const seedName = useMemo(() => {
    const handed = (searchParams.get('name') || '').trim();
    if (handed) return handed;
    if (type === 'author' && !/^A\d+$/i.test(id) && !/openalex\.org\/A\d+/i.test(id) && !extractOrcid(id)) {
      return String(id || '').trim();
    }
    return '';
  }, [id, searchParams, type]);
  const handleBack = useCallback(() => {
    const historyIndex = typeof window !== 'undefined' ? window.history.state?.idx : null;
    if (Number.isInteger(historyIndex) && historyIndex > 0) void navigate(-1);
    else void navigate('/feed');
  }, [navigate]);
  // The first visit to Authors requests the list and keeps it from then on, so
  // a return to the tab finds the rows rather than a second skeleton. The
  // loading flag goes up here, with the tab, rather than in the effect that
  // fetches: the frame the tab opens on then already shows the rows' shapes
  // and never the empty-state copy.
  const openTab = useCallback((tab: string) => {
    setAnimateChipEnter(false);
    setActiveTab(tab);
    if (tab === 'authors' && !authorsOpened) {
      setAuthorsOpened(true);
      setIsLoadingAuthors(true);
    }
  }, [authorsOpened]);
  const authorInstitution: Partial<OpenAlexInstitution> | null = type === 'author' && !authorIdentityUnverified
    ? entity?.institutionData || entity?.last_known_institutions?.[0] || (entity?.institution ? { display_name: entity.institution } : null)
    : null;
  const authorInstitutionDisplayName = getLocalizedInstitutionName(authorInstitution);
  // With the load's own key: each load clears the text, so each asks for it again.
  const wikiRequestKey = `${entityLoadKey}:${language}:${entityDisplayName}`;
  const visibleWikiInfo = !authorIdentityUnverified && wikiInfo?._requestKey === wikiRequestKey ? wikiInfo : null;
  // Wikipedia only lends a free image, so a non-free logo leaves it empty; the
  // Wikimedia thumbnail OpenAlex links stands in once Wikipedia has answered.
  const openAlexImage = type === 'author' || authorIdentityUnverified ? '' : wikimediaImage(entity?.image_thumbnail_url);
  const journalId = desktop && type === 'source' && entity?.type === 'journal' ? journalFollowId(entity.id) : null;
  const hasLogo = type === 'institution' || Boolean(journalId);
  // A handed-off search row or an older cache entry may still name the
  // institution that preceded a merger. Keep its slot until ROR answers.
  const logoReady = !desktop || isEntityFetched || (resumed?.entity === entity && !entityReloadKey);
  const logo = useInstitutionImage(hasLogo && logoReady ? entity : null, (desktop ? 80 : 72) * (globalThis.devicePixelRatio || 1),
    { settledFor: hasLogo && !desktop ? entity?.id ?? id : undefined });
  const authorPortraitIdentity = authorIdentityUnverified && extractOrcid(id)
    ? { orcid: extractOrcid(id) } : entity || (extractOrcid(id) ? { orcid: extractOrcid(id) } : { id });
  const authorPortrait = useAuthorPortrait(type === 'author' && canShowOrcidProfile ? authorPortraitIdentity : {}, type === 'author' && canShowOrcidProfile).portrait;
  const siteIcon = logo.image?.icon ? logo.image.url : '';
  const heroImage = hasLogo ? logo.image?.url || ''
    : (type === 'author' ? authorPortrait?.imageUrl : visibleWikiInfo?.thumbnail) || (settledWikiRequestKey === wikiRequestKey ? openAlexImage : '');
  const imageSourceUrl = hasLogo ? logo.image?.sourceUrl : type === 'author' ? authorPortrait?.sourceUrl : visibleWikiInfo?.imageSourceUrl;
  const safeRorUrl = safeExternalUrl(entity?.ror);
  const safeProjectWebsiteUrl = safeExternalUrl(entity?.websiteUrl);
  const safeHomepageUrl = safeExternalUrl(entity?.homepage_url);
  // Projects and institutions split their hero: a reading column, and a sheet
  // of actions, facts, relations and links beside it.
  const isOpenAlexTopic = type === 'topic' && Boolean(entity) && !entity?._localTopic && !entity?._queryTopic;
  const usesSheet = type === 'project' || type === 'institution' || isOpenAlexTopic;
  const heroLinks = [
    ...(safeHomepageUrl && !journalId ? [{ label: 'Official website', href: safeHomepageUrl }] : []),
  ];
  const canLoadWikiInfo = Boolean(
    !authorIdentityUnverified && !journalId && entityDisplayName && ['author', 'institution', 'concept', 'topic', 'source'].includes(type),
  );
  // Only what the Wikipedia block is looked up by. The entity object is
  // replaced whenever a later answer is folded into it, and the lookup must
  // not start again (and settle the hero twice) for those.
  const entityIsQueryTopic = Boolean(entity?._queryTopic);
  const entityIsLocalTopic = Boolean(entity?._localTopic);
  const entityWikidataId = entity?.ids?.wikidata || '';
  const entityWikipediaUrl = entity?.ids?.wikipedia || '';
  // Authors resolve a Wikidata identity through their ORCID, OpenAlex ID, or
  // exact name plus shared institutional ROR.
  const entityOrcid = entity?.ids?.orcid || entity?.orcid || '';
  const wikiEntityId = entity?.id;
  const authorRorSignature = type === 'author'
    ? [...new Set([
      ...(entity?.last_known_institutions || []).map(item => item?.ror).filter((ror): ror is string => Boolean(ror)),
      ...(entity?.affiliations || []).map(item => item?.institution?.ror).filter((ror): ror is string => Boolean(ror)),
    ])].sort().join('|')
    : '';
  const wikiEntity = useMemo(() => ({
    id: wikiEntityId,
    display_name: type === 'author' ? entityDisplayName : undefined,
    _queryTopic: entityIsQueryTopic,
    _localTopic: entityIsLocalTopic,
    ids: { wikidata: entityWikidataId, wikipedia: entityWikipediaUrl, orcid: entityOrcid },
    ...(authorRorSignature ? { last_known_institutions: authorRorSignature.split('|').map(ror => ({ ror })) } : {}),
  }), [authorRorSignature, entityDisplayName, entityIsLocalTopic, entityIsQueryTopic, entityOrcid, entityWikidataId, entityWikipediaUrl, type, wikiEntityId]);
  const hasLoadedWikiImage = Boolean(
    heroImage && (loadedWikiImageUrl === heroImage || (type === 'author' && portraitImageStatus(heroImage) === 'ready')),
  );

  // The hero's body settles between its sizes instead of snapping. What it
  // holds arrives in pieces — the skeleton's reservation, the profile, the
  // ORCID card, the Wikipedia paragraph, the impact score — and each one can
  // change its height. Measured on an author opened from a card (390×844):
  // the skeleton stood 550px tall and the live hero 400px, so the tabs and
  // the list jumped 150px in one frame the moment the profile answered. The
  // same ref rides on the skeleton's body and on the live one, so that
  // handover is a settle like the rest. The body, not the whole hero: the tab
  // strip sits inside the hero after the body, and with the outer box
  // animated the strip snapped to its new place while the box closed over
  // it (measured: tabs 515 → 451 in one frame under a 200 ms settle).
  // The tab strip's travelling rule (see the strip below for why). The row is
  // held in STATE, not a ref: the live strip does not exist while the entity
  // loads, and a ref would be read once as null and never again.

  const heroBodyRef = useRef<HTMLDivElement | null>(null);
  const [, remeasureHero] = useReducer((count: number) => count + 1, 0);
  useHeightSettle(
    heroBodyRef,
    // Everything that changes this box's height and is worth a movement.
    [isLoadingEntity, entity, orcidInfo, recentImpact, visibleWikiInfo, hasLoadedWikiImage, expandedBiography],
    // A gentle ease-in-out rather than the hook's expo-out default. What
    // travels here is everything under the hero — the tab strip, the list —
    // and on a phone a 268px ORCID arrival on the expo-out spent 70px of it
    // in a single frame. The page has to land, not appear.
    // Not while the page is arriving. A settle carries a datum that lands late
    // on a page at rest; under a route transition it is a second owner of the
    // same displacement, on a different clock. Measured stepping back from an
    // author to its institution: four settles in 76ms, each restarting a full
    // 360ms, and the tab strip dipping 16px instead of being where it was left.
    { enabled: !desktop && !prefersReducedMotion, suspended: isPageArriving, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', duration: 280 },
  );

  // The inspector opens once, with everything it will hold: an institution's
  // Wikipedia text and a journal's topics, read off its first papers, included.
  const careerInstitutions = [
    authorInstitution,
    ...(entity?.last_known_institutions ?? []),
    ...(entity?.affiliations?.map(entry => entry.institution) ?? []),
  ];
  const isAboutSettled = type !== 'institution' || !canLoadWikiInfo || settledWikiRequestKey === wikiRequestKey;
  const areTopicsSettled = !journalId || !isLoadingPapers;
  const inspectorReady = useInspectorReady({
    loadKey: entityLoadKey,
    complete: !desktop || Boolean(resumed?.entity && resumed.inspector?.ready) || entityIsLocalTopic || entityIsQueryTopic,
    step: !entity || answeredLoad?.key !== entityLoadKey ? 'entity' : answeredLoad.details && isAboutSettled && areTopicsSettled ? 'settled' : 'details',
    marks: type === 'author'
      ? career.slice(-CAREER_RECORDS_SHOWN).map(stop => ({ type: 'institution', entity: careerInstitution(stop, careerInstitutions) }))
      : type === 'institution'
        ? (entity?.relationships ?? []).slice(0, RELATIONS_SHOWN).map(({ rorId }) => ({ type: 'institution', id: rorId }))
        : (entity?.participants ?? []).slice(0, PARTICIPANTS_SHOWN)
          .map(({ website }) => ({ type: 'institution', entity: { homepage_url: safeCatalogUrl(website) } })),
  });

  // Seed the next mount before its route transition starts.
  useEffect(() => {
    visits.set(visitKey, {
      inspector: desktop ? {
        position: factsPosition, ready: inspectorReady, open: factsOpen,
        summary: expandedSummary, summaryExpandable: isProjectSummaryExpandable,
        biography: expandedBiography, participants: participantsExpanded,
      } : undefined,
      publications: publicationPages ? {
        position: listPosition, sortBy, searchQuery: debouncedSearch, filters, rowBudget, areaCounts, lastRow,
        // The shared page cache already holds the first page.
        more: page > 1 ? { papers, page: isFetchingMore ? page - 1 : page, hasMore, error: papersError } : undefined,
      } : undefined,
      entity: isEntityFetched && !entityError ? entity : resumed?.entity ?? null,
      orcidInfo,
      activeTab,
      authorOrder,
      authorsOpened,
      authorsSearch: debouncedSearch,
      answeredAuthorsKey,
      entityAuthors,
      authorsPage,
      hasMoreAuthors,
      wikiInfo,
      settledWikiRequestKey,
      loadedWikiImageUrl,
      recentImpact,
    });
  }, [visits, desktop, factsPosition, inspectorReady, factsOpen, expandedSummary, isProjectSummaryExpandable, expandedBiography, participantsExpanded, publicationPages, sortBy, filters, rowBudget, areaCounts, lastRow, page, papers, isFetchingMore, hasMore, papersError, resumed, answeredAuthorsKey, entity, entityError, isEntityFetched, orcidInfo, activeTab, authorOrder, authorsOpened, authorsPage, debouncedSearch, entityAuthors, hasMoreAuthors, loadedWikiImageUrl, recentImpact, settledWikiRequestKey, visitKey, wikiInfo]);

  const getInteractionState = useCallback((paper: Paper) => interactionMarksOf(
    paper, { liked: likedPaperIds, saved: savedPaperIds, read: readPaperIds }, interactionIdFor,
  ), [interactionIdFor, likedPaperIds, readPaperIds, savedPaperIds]);

  useEffect(() => {
    if (!entity) return;
    const viewKey = `${type}:${id}`;
    if (viewedEntityRef.current === viewKey) return;
    viewedEntityRef.current = viewKey;
    void trackEvent('select_content', { content_type: analyticsEntityType, surface: 'explorer' });
  }, [analyticsEntityType, entity, id, trackEvent, type]);

  // Every control a visitor can push that needs an account goes through here:
  // the follow button, the search box, the filters, and the wall at the foot of
  // each list. One event, then the in-context prompt — the page stays where it
  // is, so signing up returns to this entity rather than to a login screen.
  // `reason` tells the sign-in dialog why it opened (auth-prompt-copy.ts); the
  // wall at the foot of the list passes none and gets the general door.
  const requestAccount = useCallback((reason?: string) => {
    void trackEvent('select_content', { content_type: analyticsEntityType, surface: 'explorer' });
    onAuthRequired(reason);
  }, [analyticsEntityType, onAuthRequired, trackEvent]);
  // What a guest's search button covers, in the placeholder's own words.
  const guestSearchScope = type === 'institution'
    ? { en: 'this institution' }
    : type === 'concept' || type === 'topic'
      ? { en: 'this topic' }
      : type === 'project'
        ? { en: 'this project' }
        : type === 'source' && isDesktop()
          ? { en: entity?.type === 'journal' ? 'this journal' : 'this source' }
          : { en: 'this person' };
  const activeFilterCount = [filters?.category, filters?.peerReviewed, filters?.dateRange, filters?.year].filter(Boolean).length;
  const sortItems = [{ value: 'cited_by_count:desc', label: 'Most cited' }, { value: 'publication_date:desc', label: 'Most recent' }];
  // While the chart holds the list to one year, "Published" names that year
  // rather than "Any time"; any of its own choices replaces it.
  const dateItems = [
    { value: 'any', label: 'Any time' }, { value: 'last_year', label: 'Last year' }, { value: 'last_5_years', label: 'Last 5 years' },
    ...(filters.year === null ? [] : [{ value: 'year', label: String(filters.year) }]),
  ];
  const dateValue = filters.year === null ? filters.dateRange || 'any' : 'year';
  const applyFilters = (next: typeof filters, { byKeyboard = false }: { byKeyboard?: boolean } = {}) => {
    setListMotionInstant(byKeyboard);
    setChipsInstant(byKeyboard);
    setAnimateChipEnter(!byKeyboard);
    setReaderQueryCount(count => count + 1);
    setFilters(next);
  };
  const applySort = (next: string, { byKeyboard = false }: { byKeyboard?: boolean } = {}) => {
    if (next === sortBy) return;
    setListMotionInstant(byKeyboard);
    setReaderQueryCount(count => count + 1);
    setSortBy(next);
  };
  const activeFilterChips = [
    filters.category && { key: 'category', label: CATEGORIES[filters.category as keyof typeof CATEGORIES]?.label || filters.category, clear: () => setFilters({ ...filters, category: '' }) },
    filters.dateRange && { key: 'date', label: dateItems.find(item => item.value === filters.dateRange)?.label ?? filters.dateRange, clear: () => setFilters({ ...filters, dateRange: '' }) },
    filters.peerReviewed && { key: 'peer', label: 'Peer-reviewed', clear: () => setFilters({ ...filters, peerReviewed: false }) },
    filters.year !== null && { key: 'year', label: String(filters.year), clear: () => setFilters({ ...filters, year: null }) },
  ].filter((chip): chip is { key: string; label: string; clear: () => void } => Boolean(chip));
  // A phone's filters live in a sheet, so each one shows as a chip. A desktop's
  // are the lists of its filter bar, except the year, which only the chart sets.
  const shownFilterChips = isPhone || desktop ? activeFilterChips : activeFilterChips.filter(chip => chip.key === 'year');
  const removeFilterChip = (chip: { key: string; clear: () => void }, idx: number, event: MouseEvent<HTMLButtonElement>) => {
    const byKeyboard = event.detail === 0;
    // Restore focus before the chip leaves so removing a focused chip never drops focus to body.
    if (byKeyboard || event.currentTarget.contains(document.activeElement)) {
      const remaining = shownFilterChips.filter(item => item.key !== chip.key);
      if (remaining.length > 0) {
        const nextKey = remaining[Math.min(idx, remaining.length - 1)].key;
        chipsContainerRef.current?.querySelector<HTMLButtonElement>(`[data-chip-key="${nextKey}"]`)?.focus({ preventScroll: true });
      } else {
        const fallback = filtersTriggerRef.current?.isConnected ? filtersTriggerRef.current : searchInputRef.current;
        fallback?.focus({ preventScroll: true });
      }
    }
    setListMotionInstant(byKeyboard);
    setChipsInstant(byKeyboard);
    setAnimateChipEnter(!byKeyboard);
    setReaderQueryCount(count => count + 1);
    chip.clear();
  };
  // A visitor's list is a preview, so the chart asks for an account as the
  // search does.
  // The list sits under the career and the biography, often below the fold, so
  // a pointer's choice brings it up; a key press leaves the page, and the
  // focus, where they are.
  const selectYear = (year: number | null, byKeyboard: boolean) => {
    if (publicMode) {
      requestAccount('explorer_search');
      return;
    }
    applyFilters(filterByYear(filters, year), { byKeyboard });
    const toolbar = listToolbarRef.current;
    if (year !== null && !byKeyboard && toolbar && toolbar.getBoundingClientRect().top > window.innerHeight * 0.6) {
      toolbar.scrollIntoView({ block: 'start', behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    }
  };
  const guestSearchLabel = desktop ? `Search ${guestSearchScope.en}` : `Search ${guestSearchScope.en} · needs an account`;

  const measureExpandableDescriptions = useCallback(() => {
    const measure = (element: HTMLElement | null, setHeight: (height: number) => void, setExpandable: (expandable: boolean) => void) => {
      if (!element) {
        setHeight(0);
        setExpandable(false);
        return;
      }
      const lineHeight = Number.parseFloat(window.getComputedStyle(element).lineHeight);
      const collapsedHeight = Number.isFinite(lineHeight) ? lineHeight * 3 : element.clientHeight;
      setHeight(element.scrollHeight);
      setExpandable(element.scrollHeight > collapsedHeight + 1);
    };

    measure(projectSummaryTextRef.current, setProjectSummaryExpandedHeight, setIsProjectSummaryExpandable);
  }, []);

  useLayoutEffect(() => {
    // On a narrow window the summary has no layout until Project details opens,
    // and the inspector has no summary until it replaces its skeleton.
    measureExpandableDescriptions();
  }, [entity?.summary, factsOpen, inspectorReady, measureExpandableDescriptions]);

  // `resize` fires repeatedly on mobile — as the URL bar collapses while
  // scrolling, and again when the soft keyboard opens — and the unthrottled
  // handler forced a synchronous layout (getComputedStyle + scrollHeight) on
  // every single event. Debounced to the trailing edge: each event just
  // reschedules the timer, so only the resize that actually settles pays for
  // a measurement, and the read still lands inside a rAF. In the desktop
  // shell, opening the sidebar can change the width without a window resize.
  useEffect(() => {
    const summary = projectSummaryTextRef.current;
    if (!summary) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onResize = () => {
      clearTimeout(timer!);
      timer = setTimeout(() => requestAnimationFrame(measureExpandableDescriptions), 150);
    };
    if (desktop && typeof ResizeObserver !== 'undefined') {
      let width = summary.clientWidth;
      const observer = new ResizeObserver(() => {
        if (width === summary.clientWidth) return;
        width = summary.clientWidth;
        onResize();
      });
      observer.observe(summary);
      return () => {
        observer.disconnect();
        clearTimeout(timer!);
      };
    }
    window.addEventListener('resize', onResize);
    return () => {
      clearTimeout(timer!);
      window.removeEventListener('resize', onResize);
    };
  }, [desktop, entity?.summary, inspectorReady, measureExpandableDescriptions]);

  const canFollowJournals = desktop && !publicMode;
  const followEntity = useMemo<FollowInput | null>(() => explorerFollowEntity({
    type, routeId: id, entity, authorIdentityUnverified, desktop: canFollowJournals,
    officialName: entityOfficialName, displayName: entityDisplayName,
  }), [authorIdentityUnverified, canFollowJournals, entity, entityDisplayName, entityOfficialName, id, type]);
  const entityIsFollowing = Boolean(!publicMode && followEntity && follows.isFollowing(followEntity));
  const entityFollowPending = Boolean(!publicMode && followEntity && follows.isFollowPending(followEntity));
  // What "Make it a feed" puts in the feed, and the feed's name: null on pages
  // no feed can be made of (institutions, projects, an author without an
  // OpenAlex id, and the sources other than journals).
  const feedSource = useMemo(() => {
    if (type === 'source') {
      const ingredient = explorerJournalIngredient({ entity, displayName: entityDisplayName });
      return ingredient ? { ingredient, name: ingredient.label } : null;
    }
    const followed = followEntity ? createFollowEntity(followEntity) : null;
    const ingredient = followed ? ingredientFromFollow(followed) : null;
    return followed && ingredient ? { ingredient, name: followed.displayName } : null;
  }, [entity, entityDisplayName, followEntity, type]);
  // The visit whose feed is being created. Kept per visit, and read through a
  // ref after the write, so a feed finishing after the reader moved to another
  // page, or left the Explorer, neither shows busy there nor takes them away.
  const [creatingFeedFor, setCreatingFeedFor] = useState<string | null>(null);
  const liveVisitRef = useRef<string | null>(visitKey);
  // The id a feed made from this visit is created under, kept until it lands,
  // so a retry after a write that outran its deadline but landed finds that
  // feed instead of adding a second one. Read only in the press handler.
  const shortcutFeedIdRef = useRef<{ visit: string; id: string } | null>(null);
  useEffect(() => {
    liveVisitRef.current = visitKey;
    return () => { liveVisitRef.current = null; };
  }, [visitKey]);

  // Only overlay state belongs to this deferred reset. The load below owns
  // ORCID; clearing it here could overwrite
  // a fast response after it has already committed.
  // Not on mount: the tab a resumed visit was left on is state already, and
  // this reset is for an entity change under a page that stays mounted.
  const resetForEntityRef = useRef(visitKey);
  useEffect(() => {
    if (resetForEntityRef.current === visitKey) return undefined;
    resetForEntityRef.current = visitKey;
    const timer = setTimeout(() => {
      setSelectedPaper(null);
      setPdfOpen(null);
      setAnimateChipEnter(false);
      setActiveTab('papers');
      setAuthorOrder(type === 'source' ? 'publications' : 'citations');
      setFactsOpen(resumed?.inspector?.open ?? false);
      setAuthorsOpened(false);
      setExpandedSummary(resumed?.inspector?.summary ?? false);
      setExpandedBiography(resumed?.inspector?.biography ?? false);
      setParticipantsExpanded(resumed?.inspector?.participants ?? false);
    }, 0);
    return () => clearTimeout(timer);
  }, [type, id, visitKey, setPdfOpen, resumed]);

  useEffect(() => {
    if (searchQuery === debouncedSearch) return;
    const handler = setTimeout(() => {
      setListMotionInstant(false);
      setAuthorOrderInstant(false);
      setDebouncedSearch(searchQuery);
      setPage(1);
      setAuthorsPage(1);
    }, 600);
    return () => clearTimeout(handler);
  }, [searchQuery, debouncedSearch]);

  useEffect(() => {
    if (loadedEntityKeyRef.current === entityLoadKey) return undefined;
    let isCancelled = false;

    async function loadEntity() {
      loadedEntityKeyRef.current = null;
      setEntityError(null);
      setIsEntityFetched(false);
      setAnsweredLoad(null);
      if (initialRecord) {
        setEntity(initialRecord);
        setIsLoadingEntity(false);
      } else {
        setIsLoadingEntity(true);
        setEntity(null);
      }
      if (!resumed?.publications || entityReloadKey) setSearchQuery('');
      // A resumed visit keeps its authors, its Wikipedia lookup and its
      // impact figure: they are what the reader left, and the fetches
      // below only upgrade them. Once, for the mount that resumed.
      const resuming = resumed && entityReloadKey === 0;
      if (!resuming) {
        setEntityAuthors([]);
        setWikiInfo(null);
        setExpandedSummary(false);
        setExpandedBiography(false);
        setRecentImpact(null);
      }
      setOrcidInfo(resumed?.orcidInfo ?? null);
      setResolvingParticipant(null);
      setIsLoadingRecentImpact(!(resuming && resumed.recentImpact) && ['author', 'institution'].includes(type)
        && authorIdentityVerified({ type, routeId: id, entity: initialRecord }));
      setRecentImpactError(null);
      setShowFilters(false);
      setAuthorsError(null);

      if (type === 'topic' && isOpaqueQueryTopicText(id)) {
        setEntity(resolveQueryTopicRoute(id, searchParams));
        setIsLoadingEntity(false);
        setIsEntityFetched(true);
        setAnsweredLoad({ key: entityLoadKey, details: true });
        loadedEntityKeyRef.current = entityLoadKey;
        return;
      }

      // Same shortcut for a local topic on a navigation between entities: the
      // resets above and these two land in one batch, so no skeleton commit
      // paints in between.
      const local = type === 'topic' || type === 'concept' ? getLocalTopicEntity(id) : null;
      if (local) {
        setEntity(local);
        setIsLoadingEntity(false);
        setIsEntityFetched(true);
        setAnsweredLoad({ key: entityLoadKey, details: true });
        loadedEntityKeyRef.current = entityLoadKey;
        return;
      }

      if (type === 'project') {
        const name = searchParams.get('name') || '';
        const funder = projectLookupFunder(searchParams.get('funder'));

        // Fetch detailed info
        const details = await getProjectDetails(id, { funder });
        const arrival = afterPageArrival();
        if (arrival) await arrival;
        if (isCancelled) return;
        // A failed lookup (bad response, parse miss, or thrown error) still
        // lands an entity with no _detailsPending, so the reserved summary and
        // two stat cells settle instead of shimmering forever; it keeps the
        // pill's name if there was one and never a stand-in
        // (explorer-project-entity.ts says why).
        setEntity(projectEntityFromLookup({ routeId: id, name, funder, details }));
        setIsLoadingEntity(false);
        setIsEntityFetched(true);
        setAnsweredLoad({ key: entityLoadKey, details: true });
        loadedEntityKeyRef.current = entityLoadKey;
        return;
      }
      
      let data: ExplorerEntity | null;
      let prefetchedOrcid = null;
      const orcidId = type === 'author' ? extractOrcid(id) : null;
      const isOpenAlexId = /^A\d+$/.test(id) || /openalex\.org\/A\d+/.test(id);
      
      if (orcidId) {
        data = await getAuthorProfileByOrcid(orcidId);
        if (!data) {
          prefetchedOrcid = await getOrcidRecord(orcidId);
          // OpenAlex has not linked this ORCID to any author yet. The paper
          // the link came from can still say which author entity wrote it;
          // only when it cannot does the page fall back to a stub, whose list
          // is a search by the name (review of 2026-09-25).
          const sourceReference = searchParams.get('paper') || searchParams.get('arxivId');
          if (prefetchedOrcid?.displayName && sourceReference) {
            const fromPaper = await getAuthorProfileExact(prefetchedOrcid.displayName, sourceReference);
            if (fromPaper?.verified) data = fromPaper;
          }
          if (!data && prefetchedOrcid?.displayName) {
            data = {
              id: `stub-${orcidId}`,
              display_name: prefetchedOrcid.displayName,
              orcid: `https://orcid.org/${orcidId}`,
              works_count: null,
              cited_by_count: null,
              summary_stats: null,
            };
          }
        }
      } else if (type === 'author' && !isOpenAlexId) {
        // The paper the link came from says which of the people with this
        // name is meant: `?paper=doi:…|pmid:…`, or the `?arxivId=` of arXiv
        // papers and older links.
        data = await getAuthorProfileExact(id, searchParams.get('paper') || searchParams.get('arxivId'));
      } else {
        data = await getEntityById(type, id, { priority: true });
      }

      if (isCancelled) return;

      if (isDesktop()) {
        const arrival = afterPageArrival();
        if (arrival) await arrival;
        if (isCancelled) return;
      }
      setEntity(data || initialRecord);
      setIsLoadingEntity(false);
      setIsEntityFetched(true);
      setAnsweredLoad({ key: entityLoadKey, details: false });

      const confirmedIdentity = authorIdentityVerified({ type, routeId: id, entity: data });
      const wantsRecentImpact = confirmedIdentity && ['institution', 'author'].includes(type) && Boolean(data);
      const profileOrcid = orcidId || extractOrcid(data?.orcid || '');
      const wantsOrcid = (confirmedIdentity || Boolean(orcidId)) && Boolean(data?.display_name) && type === 'author' && Boolean(profileOrcid);
      setIsLoadingRecentImpact(wantsRecentImpact);
      setRecentImpactError(data ? null : 'unavailable');
      if (!wantsOrcid || resumed?.orcidInfo?.orcid !== profileOrcid) setOrcidInfo(null);

      const loadRecentImpact = async () => {
        try {
          const impact = await getEntityRecentImpact(type, data!);
          if (!isCancelled) setRecentImpact(impact);
        } catch (error) {
          if (!isCancelled) {
            setRecentImpactError(
              isOpenAlexBudgetRefusal(error)
                ? 'budget_paused'
                : isOpenAlexRateLimitError(error)
                  ? 'rate_limited'
                  : (error as { code?: string } | null)?.code === 'timeout'
                    ? 'timeout'
                    : (error as { code?: string } | null)?.code === 'network_error'
                      ? 'network_error'
                      : 'unavailable'
            );
            console.error(`Failed to load recent ${type} impact`, error);
          }
        } finally {
          if (!isCancelled) setIsLoadingRecentImpact(false);
        }
      };
      const loadOrcid = async () => {
        try {
          const record = prefetchedOrcid || await getOrcidRecord(profileOrcid!);
          // A refresh that failed keeps the career a return already shows.
          if (!isCancelled) setOrcidInfo(current => record ?? (isDesktop() ? current : null));
        } catch (e) {
          if (!isCancelled) console.error("Error loading ORCID", e);
        }
      };
      const loadAuthorInstitution = async () => {
        try {
          const localized = await enrichAuthorInstitutionLocalization(data as OpenAlexAuthor);
          if (!isCancelled) {
            setEntity(current => current?.id === localized.id ? {
              ...current,
              institutionData: localized.institutionData,
              last_known_institutions: localized.last_known_institutions,
            } : current);
          }
        } catch (error) {
          if (!isCancelled) console.error('Failed to localize the author institution', error);
        }
      };
      await Promise.all([
        wantsRecentImpact ? loadRecentImpact() : null,
        wantsOrcid ? loadOrcid() : null,
        confirmedIdentity && type === 'author' && data ? loadAuthorInstitution() : null,
      ]);
      if (isCancelled) return;
      setAnsweredLoad({ key: entityLoadKey, details: true });
      loadedEntityKeyRef.current = entityLoadKey;
    }
    loadEntity().catch(error => {
      if (isCancelled) return;
      console.error('Failed to load entity', error);
      // Keep the hero the palette already painted instead of nulling it out
      // — mirrors the success exit above (`setEntity(data || initialRecord)`).
      // `getEntityById` can throw with no network at all (its ROR path
      // does), well after the handed entity is already on screen; the
      // render gate below only shows the full-viewport `.explorer-error`
      // `if (!entity)`, so replacing a hero the reader is looking at would
      // be a worse failure than the fetch itself. A page reached without a
      // handover still falls back to `null` here, correctly: there is
      // genuinely nothing to show.
      // `entityError` is still set even when a handed entity survives it.
      // With entity truthy the full-screen error never renders — nothing
      // today reads this flag while a hero is on screen — but leaving it
      // `null` would be silently pretending the upgrade succeeded. It stays
      // the true record of the failure for `retryEntity`, and for whatever
      // inline notice or telemetry reads it next.
      setEntity(initialRecord);
      setEntityError('ENTITY_LOAD_FAILED');
      setIsLoadingRecentImpact(false);
      setRecentImpactError('unavailable');
      setIsLoadingEntity(false);
      setIsEntityFetched(true);
      setAnsweredLoad({ key: entityLoadKey, details: true });
    });
    return () => {
      isCancelled = true;
    };
  }, [type, id, searchParams, entityReloadKey, entityLoadKey, initialRecord, resumed, afterPageArrival]);

  useEffect(() => {
    // Looked up once, by the fetched entity's identifiers: a lookup by the
    // search row's would show its picture and then swap it for another.
    if (!canLoadWikiInfo || !isEntityFetched) {
      return undefined;
    }

    let isActive = true;
    const controller = new AbortController();
    // Author lookups have a shared queue and deadline in the image service.
    const timeout = type === 'author' ? undefined : window.setTimeout(() => controller.abort(), 5_000);

    loadEntityWikiInfo({
      entity: wikiEntity,
      textOnly: desktop && type === 'institution',
      title: entityDisplayName,
      signal: controller.signal,
    }).then(async info => {
      /* Wikipedia answers on its own clock, and when it answers fast — a warm
         HTTP cache, a short article — it lands inside the frames the page is
         still travelling on. The hero's settle stands down while the page is
         arriving (it must not be a second owner of the same displacement), so
         a block that arrives in that window gets no animation at all: it just
         appears. Measured 2026-09-12 over eight topics, `econ.EM` and
         `math.PR` jumped 230 -> 374px in a single frame at 256ms and 275ms,
         with the route transition still running; the other six changed height
         over twenty-odd frames. That is the "sometimes it loads with no
         animation". So the answer waits out the arrival, and only when there
         is one to wait out — then the settle owns the movement, every time. */
      const arriving = afterPageArrival();
      if (arriving) await arriving;
      if (isActive && !controller.signal.aborted) {
        setWikiInfo(info ? { ...info, _requestKey: wikiRequestKey } : null);
      }
    }).catch(error => {
      if ((error as Error | null)?.name !== 'AbortError') console.error('Failed to fetch Wikipedia info', error);
    }).finally(() => {
      window.clearTimeout(timeout);
      if (isActive) setSettledWikiRequestKey(wikiRequestKey);
    });

    return () => {
      isActive = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [
    afterPageArrival,
    canLoadWikiInfo,
    desktop,
    entityDisplayName,
    isEntityFetched,
    language,
    localizedTopicEntity?.label,
    type,
    wikiEntity,
    wikiRequestKey,
  ]);

  const restoredRequest = useRef(previousList ? requestKey : null);
  useEffect(() => {
    if (!entity) return;
    // What this request depends on, so a re-render can be told from a new
    // request. A tab switch used to unmount the list and start the fetch
    // over — `activeTab` was a dependency, and the cleanup cancelled whatever
    // was in flight — so coming back to Papers meant a second skeleton and a
    // second round trip for rows that had already been read. A project paid
    // it once more on its own: its optimistic entity started the request and
    // its details, landing on the same grant code, cancelled and repeated it.
    if (papersRequestRef.current?.key === requestKey && !papersRequestRef.current.cancelled) return;
    if (papersRequestRef.current) papersRequestRef.current.cancelled = true;
    const request = { key: requestKey, cancelled: false, done: false };
    papersRequestRef.current = request;
    if (restoredRequest.current !== requestKey) restoredRequest.current = null;
    const restoring = restoredRequest.current !== null;
    if (restoring && page > 1) return;
    const saved = page === 1 ? publicationPages?.get(listKey) : undefined;
    async function loadPapers() {
      if (page === 1) {
        setIsLoadingPapers(!saved);
        // A filter or a sort changed past page 1 first starts that page with
        // the new query, and the reset to page 1 cancels it before it can
        // clear its own flag. Left set, it kept the old rows on screen in
        // place of the skeleton.
        setIsFetchingMore(false);
        setPapersError(saved?.error ?? null);
        if (!restoring) setRowBudget(initialRowBudget);
        // A new list is the reader's request.
        papersAutoPagesRef.current = EXPLORER_AUTO_PAGES;
        papersFootHiddenRef.current = false;
        setPapersAwaitReader(false);
        if (saved) {
          setPapers(saved.papers);
          const fresh = saved.freshUntil > Date.now();
          setHasMore(saved.hasMore);
          setIsRefreshingSaved(!fresh);
          setIsFetchingMore(false);
          if (fresh) return;
        } else {
          setIsRefreshingSaved(false);
        }
      }
      else setIsFetchingMore(true);
      let continuing = false;

      try {
        let arxivIds: string[] = [];
        let dois: string[] = [];
        let total = 0;
        let fetchedPapers: Paper[] = [];
        let topicProviderFailure = false;
        let completePage = true;
        // A project's two counts, kept apart because they answer different
        // questions. `projectUsableIds` is how many identifiers OpenAIRE
        // returned for this page; `projectResolvedRows` is how many of them
        // came back as papers. They agree only when every lookup answered,
        // and their zeroes mean opposite things — see the cut further down.
        let projectUsableIds = 0;
        let projectResolvedRows = 0;

        const resolvedId = entity!.id || id;

        if (type === 'project') {
           const res = await getPapersByProject(resolvedId, page, { funder: projectLookupFunder(searchParams.get('funder'), entity!.funder) });
           arxivIds = res.arxivIds;
           dois = res.dois || [];
           // OpenAIRE's total counts every publication of the project, with or
           // without a usable DOI or arXiv id; the ones with neither are
           // already discarded above, so a page that yields none usable does
           // not promise a next one. That verdict is not reached here, though:
           // these identifiers still have to be resolved into papers below,
           // and what OpenAIRE returned is not what the reader ends up seeing.
           projectUsableIds = arxivIds.length + dois.length;
           // No total means the page was past what OpenAIRE lists, so it ends here.
           total = res.total ?? page * 30;
        } else if (type === 'author') {
            let papersFromOA: Paper[] = [];
            let arxPapersFromNative: Paper[] = [];
            let primaryError: unknown = null;
            // Semantic Scholar, PubMed and Scopus are searched by the NAME,
            // so what they return is anyone who shares it. A person the id or
            // the paper confirmed gets their own works only; the name
            // searches stay for a name that could not be resolved, under the
            // notice that says so (audit 2026-09-23, issue 4).
            const nameOnly = !authorIdentityVerified({ type, routeId: id, entity });
            const supplementalPromises = nameOnly
              ? [
                new SemanticScholarAdapter().search(`"${entity!.display_name}"`, page, { type: 'author' }),
                new PubmedAdapter().search(`"${entity!.display_name}"`, page, { type: 'author' }),
                isScopusEnabled()
                  ? new ScopusAdapter().search(entity!.display_name!, page, { type: 'author', limit: 8 })
                  : Promise.resolve({ papers: [] }),
              ]
              : [Promise.resolve({ papers: [] }), Promise.resolve({ papers: [] }), Promise.resolve({ papers: [] })];
            const primaryPromise = !resolvedId.startsWith('stub-')
              ? getWorksByEntity(type, resolvedId, sortBy, page, debouncedSearch, filters, entity!.display_name, { priority: true })
              : getAuthorPapers(entity!.display_name!, 30);
            const [primaryResult, supplementalResults] = await Promise.all([
              settleWithin<Awaited<typeof primaryPromise>>(primaryPromise, ENTITY_SCREEN_BUDGET_MS),
              Promise.all(supplementalPromises.map(sourcePromise => (
                settleWithin<Awaited<typeof sourcePromise>>(sourcePromise, ENTITY_SUPPLEMENT_RENDER_BUDGET_MS)
              ))),
            ]);

            if (primaryResult.status === 'fulfilled') {
              if (!resolvedId.startsWith('stub-')) {
                papersFromOA = (primaryResult.value as Awaited<ReturnType<typeof getWorksByEntity>>)?.papers || [];
                total = (primaryResult.value as Awaited<ReturnType<typeof getWorksByEntity>>)?.total || 0;
              } else {
                arxPapersFromNative = primaryResult.value as Paper[] || [];
              }
            } else {
              primaryError = primaryResult.reason || new Error('The main source took too long to respond.');
            }

            const [semanticScholar, pub, scopus] = supplementalResults.map(result => result.status === 'fulfilled' ? result.value?.papers || [] : []);
            
            fetchedPapers.push(...papersFromOA, ...arxPapersFromNative, ...semanticScholar, ...pub, ...scopus);

            const supplementalError = supplementalResults.find(result => result.status === 'rejected')?.reason;
            completePage = !primaryError && supplementalResults.every(result => result.status === 'fulfilled');
            if (fetchedPapers.length === 0 && (primaryError || supplementalError)) {
              throw primaryError || supplementalError;
            }
            
            if (resolvedId.startsWith('stub-')) {
              total = fetchedPapers.length;
            }
         } else if ((type === 'concept' || type === 'topic') && (entity!._localTopic || entity!._queryTopic)) {
            const topicResult = await fetchTopicPapers({
              ...entity,
              canonicalId: resolvedId,
              displayName: entityDisplayName,
            }, {
              filters,
              mode: sortBy.includes('publication_date') ? 'recent' : 'relevance',
              page,
              pageSize: 30,
              searchQuery: debouncedSearch,
              sortBy,
              timeoutMs: ENTITY_SUPPLEMENT_RENDER_BUDGET_MS,
            });
            if (topicResult.allFailed) throw new Error('All topic providers timed out.');
            topicProviderFailure = topicResult.partial;
            fetchedPapers.push(...topicResult.papers);
            total = topicResult.hasMore
              ? page * 30 + 1
              : (page - 1) * 30 + fetchedPapers.length;
         } else {
            const primaryResult = await settleWithin(
              getWorksByEntity(type, resolvedId, sortBy, page, debouncedSearch, filters, entity!.display_name, { priority: true }),
              ENTITY_SCREEN_BUDGET_MS,
            );
            if (primaryResult.status !== 'fulfilled') {
              throw primaryResult.reason || new Error('The main source took too long to respond.');
            }
            const res = primaryResult.value;
            fetchedPapers.push(...(res.papers || []));
            total = res.total;
         }
        
        // Resolve project identifiers concurrently; arXiv availability must not
        // postpone DOI-backed papers that OpenAlex has already returned.
        const arxivPapersPromise = arxivIds.length > 0
          ? Promise.all([
              fetchPapersByIds(arxivIds),
              enrichPapersBatch(arxivIds, { timeoutMs: ENTITY_PROJECT_LOOKUP_BUDGET_MS }),
            ]).then(([rawPapers, enrichmentMap]) => rawPapers.map(paper => {
              const enriched = enrichmentMap[paper.id];
              if (!enriched) return paper;
              const merged = PaperBuilder.merge(paper, enriched, 'openalex');
              merged._isOpenAlexEnriched = true;
              return merged;
            }))
          : Promise.resolve([]);
        const doiPapersPromise = dois.length > 0 ? fetchPapersByDois(dois) : Promise.resolve([]);
        const [arxivResult, doiResult] = await Promise.all([
          settleWithin(arxivPapersPromise, ENTITY_PROJECT_LOOKUP_BUDGET_MS),
          settleWithin(doiPapersPromise, ENTITY_PROJECT_LOOKUP_BUDGET_MS),
        ]);
        completePage &&= arxivResult.status === 'fulfilled' && doiResult.status === 'fulfilled';
        if (arxivResult.status === 'fulfilled') fetchedPapers.push(...arxivResult.value);
        if (doiResult.status === 'fulfilled') fetchedPapers.push(...doiResult.value);
        
        fetchedPapers = PaperBuilder.deduplicate(fetchedPapers);
        // The filters and the sort apply to every row the page draws on, not
        // only to what OpenAlex already filtered: an author's name-searched
        // rows (Semantic Scholar, PubMed, Scopus), a topic's arXiv and
        // relevance rows and an institution's Crossref rows arrive
        // unfiltered, so the sheet seemed to do nothing. A project's rows are
        // filtered, and searched, further down.
        if (type !== 'project') {
          fetchedPapers = filterAndSortEntityPapers(fetchedPapers, { filters, sortBy });
        }
        // 3. Guarantee source paper is ALWAYS first in the list
        if (page === 1) {
           const sourceArxivId = sourceArxivIdFrom(searchParams.get('arxivId'));
           if (sourceArxivId) {
             const cleanSourceId = sourceArxivId;
             const sourceIndex = fetchedPapers.findIndex(p => {
               if (!p.id) return false;
               const pClean = p.id.startsWith('arxiv:') ? p.id.split(':')[1] : p.id;
               return pClean.replace(/v\d+$/, '') === cleanSourceId;
             });
             
             if (sourceIndex !== -1) {
               // Paper exists in the list, move it to the front
               const [sourcePaper] = fetchedPapers.splice(sourceIndex, 1);
               fetchedPapers.unshift(sourcePaper);
             } else {
               // Paper is missing, fetch it and put it in front
               try {
                 const sourcePaperReq = await fetchPapersByIds([cleanSourceId]);
                 // Not past the reader's filters, though: a source paper
                 // they exclude stays out.
                 if (sourcePaperReq?.length > 0
                   && filterAndSortEntityPapers(sourcePaperReq.slice(0, 1), { filters }).length > 0) {
                   fetchedPapers.unshift(sourcePaperReq[0]);
                 }
               } catch (e) {
                 completePage = false;
                 console.error("Failed to fetch source paper failsafe", e);
               }
             }
           }
        }

        if (type === 'project') {
          projectResolvedRows = fetchedPapers.length;
          fetchedPapers = filterAndSortEntityPapers(fetchedPapers, {
            searchQuery: debouncedSearch,
            filters,
            sortBy,
          });
          fetchedPapers = pinSourcePaper(fetchedPapers, searchParams.get('arxivId'));
        }

        if (request.cancelled) return;

        // The two zeroes, told apart. No usable identifier at all means
        // OpenAIRE has nothing indexed for this project, and the empty state
        // may say so. Identifiers that resolved into no rows means every
        // lookup above timed out or was refused — each is wrapped in
        // `settleWithin` and dropped in silence — which is a load failure,
        // and saying so swaps the empty state's false claim for a Retry
        // button. Either way this page promises no next one. (Past page 1,
        // with rows already on screen, the flag raises the inline banner
        // instead of the empty state, which is the right shape there.)
        if (type === 'project' && (projectUsableIds === 0 || projectResolvedRows === 0)) {
          total = page * 30;
          if (projectUsableIds > 0) throw new Error('Project publications could not be resolved');
        }

        const pageError = topicProviderFailure && fetchedPapers.length ? 'PARTIAL_PUBLICATIONS_LOAD_FAILED' : null;
        if (page === 1 || pageError) setPapersError(pageError);

        if (page === 1) {
          // A warm cache answers inside the frames the page is still
          // travelling on, and thirty rows mounting there is the freeze the
          // reader sees as the entrance sticking: measured 2026-09-18 on an
          // author already in cache, no frame from 147 to 325ms while the
          // list went up in five chunks. The rows wait out the arrival, the
          // way the Wikipedia block already does; the skeleton rows are on
          // screen meanwhile.
          const arriving = afterPageArrival();
          if (arriving) await arriving;
          if (request.cancelled) return;
          if (fetchedPapers.length || (completePage && !topicProviderFailure && total <= 30)) {
            publicationPages?.set(listKey, {
              papers: fetchedPapers, hasMore: total > 30, error: pageError,
              freshUntil: completePage && !topicProviderFailure ? Date.now() + 60_000 : 0,
            });
          }
          setPapers(fetchedPapers);
        } else {
          setPapers(prev => {
             const combined = PaperBuilder.deduplicate([...prev, ...fetchedPapers]);
             if (type !== 'project') return combined;
             const filtered = filterAndSortEntityPapers(combined, { searchQuery: debouncedSearch, filters, sortBy });
             return pinSourcePaper(filtered, searchParams.get('arxivId'));
          });
        }
        setHasMore(page * 30 < total);
        // `rows` counts what this page added, not the list: a page that adds
        // none under earlier rows leaves the list's foot on screen, which
        // would ask for the next page on the same allowance.
        if (explorerListState({ rows: fetchedPapers.length, hasMore: page * 30 < total, publicMode }) === 'looking') {
          continuing = requestNextPapersPage(false);
        }
      } catch (err) {
        console.error("Failed to load papers for entity", err);
        if (request.cancelled) return;
        if (page === 1 && !saved) setPapers([]);
        const error = explorerListErrorCode(err, 'PUBLICATIONS_LOAD_FAILED');
        if (saved) publicationPages?.set(listKey, { ...saved, error, freshUntil: 0 });
        setPapersError(error);
        setHasMore(false); // Stop infinite looping on errors
      }
      if (request.cancelled) return;
      request.done = true;
      setIsLoadingPapers(false);
      setIsRefreshingSaved(false);
      setIsFetchingMore(continuing);
    }
    void loadPapers();
    // No cleanup: a request is superseded by key, above, and cancelled on
    // unmount, below — not by the next render of the same request.
  }, [afterPageArrival, requestKey, listKey, publicationPages, type, id, entity, entityDisplayName, sortBy, page, debouncedSearch, filters, searchParams, papersReloadKey, entityReloadKey, publicMode, requestNextPapersPage, initialRowBudget]);

  useEffect(() => () => {
    if (papersRequestRef.current && !papersRequestRef.current.done) papersRequestRef.current.cancelled = true;
  }, []);

  const authorsEntityId = entity && !entity._localTopic && !entity._queryTopic ? entity.id || id : null;
  const authorsEntityName = entity?.display_name;
  const authorsKey = JSON.stringify([type, authorsEntityId, authorsEntityName, authorsPage, debouncedSearch]);
  useEffect(() => {
    let isCancelled = false;
    async function loadAuthors() {
      if (!authorsEntityId || type === 'author' || !authorsOpened) return;
      if (restoringAuthors.current && resumed?.answeredAuthorsKey === authorsKey) return;
      restoringAuthors.current = false;
      if (authorsPage === 1) {
        setIsLoadingAuthors(true);
        setIsFetchingMoreAuthors(false);
        setAnsweredAuthorsKey(null);
        setAuthorsError(null);
      }
      else setIsFetchingMoreAuthors(true);
      
      try {
        const { authors, total } = await getAuthorsByEntity(
          type,
          authorsEntityId,
          authorsPage,
          debouncedSearch,
          authorsEntityName,
          { priority: true },
        );
        
        if (isCancelled) return;
        if (authorsPage === 1) {
          setEntityAuthors(authors);
        } else {
          setEntityAuthors(prev => {
            const existingIds = new Set(prev.map(a => a.id));
            const newAuthors = authors.filter(a => !existingIds.has(a.id));
            return [...prev, ...newAuthors];
          });
        }
        setAnsweredAuthorsKey(authorsKey);
        setHasMoreAuthors(authorsPage * 30 < total);
      } catch (err) {
        console.error("Failed to load authors for entity", err);
        if (isCancelled) return;
        if (authorsPage === 1) setEntityAuthors([]);
        setAuthorsError(explorerListErrorCode(err, 'AUTHORS_LOAD_FAILED'));
        setHasMoreAuthors(false); // Stop infinite looping on errors
      }
      if (isCancelled) return;
      setIsLoadingAuthors(false);
      setIsFetchingMoreAuthors(false);
    }
    void loadAuthors();
    return () => { isCancelled = true; };
  }, [type, authorsEntityId, authorsEntityName, authorsKey, resumed, authorsPage, debouncedSearch, authorsOpened, authorsReloadKey]);


  const filteredPapers = useMemo(() => {
    const sortedPapers = filterAndSortEntityPapers(papers, { sortBy });
    if (!entity?._queryTopic) return sortedPapers;
    return [...sortedPapers].sort((left, right) => (
      scoreQueryTopicPaper(right, entity) - scoreQueryTopicPaper(left, entity)
    ));
  }, [entity, papers, sortBy]);
  // Per-area counts for the filter panel, over the papers loaded with no area
  // chosen. Once an area is chosen the source returns that area alone, so the
  // last whole-list counts stand until the area is cleared again.
  const [countedPapers, setCountedPapers] = useState<typeof papers | null>(null);
  if (!filters.category && !isLoadingPapers && countedPapers !== papers) {
    setCountedPapers(papers);
    setAreaCounts(countPapersByArea(papers, Object.keys(CATEGORIES)));
  }
  const facetAreas = Object.entries(CATEGORIES)
    .map(([key, cat]) => ({ key, label: cat.label, accent: cat.gradient, count: areaCounts?.[key] ?? 0 }))
    .filter(area => area.count > 0 || area.key === filters.category)
    .sort((a, b) => b.count - a.count);

  // The entity's own total while the list is unfiltered; once a search or a
  // filter narrows it, what is loaded and matches, with a "+" while more pages
  // remain. Nothing while the first page is still on its way.
  const papersCountLabel = !authorIdentityUnverified && !searchQuery && activeFilterCount === 0 && typeof entity?.works_count === 'number'
    ? entity.works_count.toLocaleString(locale)
    : isLoadingPapers ? '' : `${filteredPapers.length.toLocaleString(locale)}${hasMore ? '+' : ''}`;

  // A reload keeps the count it replaces until the new one lands, so the tab
  // does not shrink to its bare label and grow back. Another entity starts clean.
  const [heldCount, setHeldCount] = useState({ key: visitKey, label: papersCountLabel });
  if (heldCount.key !== visitKey || (papersCountLabel && papersCountLabel !== heldCount.label)) {
    setHeldCount({ key: visitKey, label: papersCountLabel });
  }
  const shownCountLabel = heldCount.key === visitKey ? heldCount.label : papersCountLabel;

  // The selected tab's pill slides to the tab picked. It takes its first
  // place without moving: the slide is switched on after that first paint.
  const segRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const seg = segRef.current;
    const pill = seg?.querySelector<HTMLElement>('.ee-seg-pill');
    const active = seg?.querySelector<HTMLElement>('[data-pressed]');
    if (!seg || !pill || !active) return;
    const measure = () => {
      pill.style.width = `${active.offsetWidth}px`;
      pill.style.transform = `translateX(${active.offsetLeft}px)`;
    };
    measure();
    const frame = !seg.hasAttribute('data-ready') ? requestAnimationFrame(() => seg.setAttribute('data-ready', '')) : undefined;
    // Both the counter and the other button can change the active tab's offset.
    const observer = desktop && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(seg);
    observer?.observe(active);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [activeTab, shownCountLabel, entity, desktop]);

  // The rows on screen now, and the ones still to come in idle chunks. The
  // "load more" sentinel waits for the whole page to be in, or it would sit
  // right under the first chunk and ask for the next page at once.
  const mountedPapers = useMemo(() => filteredPapers.slice(0, rowBudget), [filteredPapers, rowBudget]);
  // What a visitor without an account is shown of it: the first two rows, and
  // the wall below. The cut is here rather than in the fetch because page 1
  // arrives whole and is what the entity's own numbers are drawn from; what
  // the cut does prevent is page 2, by taking the sentinel off the page.
  const visiblePapers = useMemo(() => guestPreviewRows(mountedPapers, { publicMode }), [mountedPapers, publicMode]);
  // From every paper loaded, not the rows mounted so far: those come in chunks,
  // and each would rank the inspector's topics again.
  const listedTopics = useMemo(() => journalId ? journalTopics(journalId, guestPreviewRows(filteredPapers, { publicMode })) : [], [journalId, filteredPapers, publicMode]);
  const authorDirectory = useMemo(() => isDesktop() && !publicMode
    ? directoryOrder(entityAuthors, authorOrder, locale, hasMoreAuthors || authorsPage > 1, type === 'source' ? 'journal-papers' : 'citations')
    : null, [publicMode, entityAuthors, authorOrder, locale, hasMoreAuthors, authorsPage, type]);
  const visibleAuthors = useMemo(() => authorDirectory?.rows ?? guestPreviewRows(entityAuthors, { publicMode }),
    [authorDirectory, entityAuthors, publicMode]);
  // A new list loading behind the skeleton: no row of the papers list is on screen.
  const papersReloading = papersQuerySyncing ? syncedLoadingPapers : isLoadingPapers && !isFetchingMore;
  // Query identity without pagination: changes on year, filter, sort or search,
  // stays stable across load-more pages and tab switches.
  const papersQueryKey = entityPapersRequestKey({
    type, id, entity, entityDisplayName, sortBy, page: 1, searchQuery: debouncedSearch,
    filters, searchParams: searchParams.toString(),
    projectFunder: type === 'project' ? projectLookupFunder(searchParams.get('funder'), entity?.funder) : undefined,
  });
  const papersWaiting = activeTab === 'papers' && (isLoadingEntity || papersReloading);
  const papersHandoverInstant = !mac || Boolean(navigation.still) || listMotionInstant;
  const papersHandover = useSkeletonHandover(
    `${papersQueryKey}:${papersReloadKey}:${entityReloadKey}:${activeTab}`,
    papersWaiting,
    papersHandoverInstant,
    () => guestPreviewRows(filteredPapers, { publicMode }).map(paper => paper.id),
  );
  const isPapersHandover = Boolean(papersHandover) && visiblePapers.length > 0;
  // The papers already shown, which do not arrive again (`explorerShownBefore`),
  // and the step each other row enters on. First load, further pages, and
  // pointer-initiated year, filter or sort reloads cascade cleanly; Back,
  // returning to a tab and keyboard-initiated reloads stay still.
  const [rowArrival, setRowArrival] = useState<{
    queryKey: string;
    list: Paper[];
    tab: string;
    reloading: boolean;
    generation: number;
    shownBefore: ReadonlySet<string>;
  }>(
    // A list restored from the session cache was shown on the earlier visit and comes back still.
    () => ({
      queryKey: papersQueryKey,
      list: filteredPapers,
      tab: activeTab,
      reloading: papersReloading,
      generation: 0,
      shownBefore: new Set(filteredPapers.map(paper => paper.id)),
    }),
  );
  if (
    !settlingPageReset
    && !papersQuerySyncing
    && (rowArrival.queryKey !== papersQueryKey
      || rowArrival.list !== filteredPapers
      || rowArrival.tab !== activeTab
      || rowArrival.reloading !== papersReloading)
  ) {
    const queryChanged = rowArrival.queryKey !== papersQueryKey;
    setRowArrival({
      queryKey: papersQueryKey,
      list: filteredPapers,
      tab: activeTab,
      reloading: papersReloading,
      generation: queryChanged && !papersReloading ? rowArrival.generation + 1 : rowArrival.generation,
      shownBefore: explorerShownBefore({
        shownBefore: rowArrival.shownBefore,
        previousRows: guestPreviewRows(rowArrival.list.slice(0, rowBudget), { publicMode }).map(paper => paper.id),
        previousRowsOnScreen: rowArrival.tab === 'papers' && !rowArrival.reloading,
        reloading: papersReloading,
        queryChanged,
        instant: listMotionInstant || Boolean(navigation.still),
        nextRows: filteredPapers.map(paper => paper.id),
      }),
    });
    if (page > 1) {
      setRowBudget(budget => explorerLandingRowBudget({ budget, previousLength: rowArrival.list.length, length: filteredPapers.length }));
    }
  }
  // The authors list's cards arrive the same way: first load, further pages,
  // searches and pointer sort switches cascade; tab returns and keyboard sorts stay still.
  const authorsReloading = isLoadingAuthors && !isFetchingMoreAuthors;
  const authorSortKey = `${authorOrder}:${debouncedSearch}`;
  const [authorArrival, setAuthorArrival] = useState<{
    sortKey: string;
    list: typeof entityAuthors;
    tab: string;
    reloading: boolean;
    generation: number;
    shownBefore: ReadonlySet<string>;
  }>(
    () => ({
      sortKey: authorSortKey,
      list: entityAuthors,
      tab: activeTab,
      reloading: authorsReloading,
      generation: 0,
      shownBefore: new Set(entityAuthors.map(author => author.id)),
    }),
  );
  if (
    authorArrival.sortKey !== authorSortKey
    || authorArrival.list !== entityAuthors
    || authorArrival.tab !== activeTab
    || authorArrival.reloading !== authorsReloading
  ) {
    const sortChanged = authorArrival.sortKey !== authorSortKey;
    setAuthorArrival({
      sortKey: authorSortKey,
      list: entityAuthors,
      tab: activeTab,
      reloading: authorsReloading,
      generation: sortChanged && !authorsReloading ? authorArrival.generation + 1 : authorArrival.generation,
      shownBefore: explorerShownBefore({
        shownBefore: authorArrival.shownBefore,
        previousRows: guestPreviewRows(authorArrival.list, { publicMode }).map(author => author.id),
        previousRowsOnScreen: authorArrival.tab === 'authors' && !authorArrival.reloading,
        reloading: authorsReloading,
        queryChanged: sortChanged,
        instant: authorOrderInstant || Boolean(navigation.still),
        nextRows: visibleAuthors.map(author => author.id),
      }),
    });
  }
  const authorsFootMounted = !authorsReloading && authorsSentinelMounted({
    publicMode, hasMore: hasMoreAuthors, rows: entityAuthors.length, isFetchingMore: isFetchingMoreAuthors,
  });
  const authorArrivalSteps = useMemo(
    () => explorerArrivalSteps(visibleAuthors.map(author => author.id), authorArrival.shownBefore),
    [visibleAuthors, authorArrival.shownBefore],
  );
  const arrivalSteps = useMemo(
    () => explorerArrivalSteps(visiblePapers.map(paper => paper.id), rowArrival.shownBefore),
    [visiblePapers, rowArrival.shownBefore],
  );
  const papersGateOpen = shouldShowGuestGate({
    publicMode,
    loaded: filteredPapers.length,
    hasMore,
    isLoading: isLoadingPapers,
  });
  const authorsGateOpen = shouldShowGuestGate({
    publicMode,
    loaded: entityAuthors.length,
    hasMore: hasMoreAuthors,
    isLoading: isLoadingAuthors,
  });
  const rowsSettled = rowBudget >= filteredPapers.length;
  // Not for a visitor: the sentinel IS the request for page 2, so leaving it
  // on the page would make the two-row preview a coat of paint over a list
  // that kept loading itself. The wall takes its place. Nor under the skeleton
  // of a new list, whose rows and `hasMore` are still the old list's.
  const papersFootMounted = !papersReloading && papersSentinelMounted({
    publicMode, awaitingReader: papersAwaitReader, hasMore, rowsSettled, rows: filteredPapers.length, isFetchingMore, isRefreshing: isRefreshingSaved,
  });
  // What the foot of the list says once it waits for "Keep looking", and what
  // each press found. Nothing before that: the pages the list asks for on its
  // own have the skeleton at the foot and its status. A failed page under
  // rows is said here too, because the error strip is inserted with its text
  // already in it and a screen reader may not announce it. With no rows the
  // error state is an alert and says it.
  let papersMoreStatus: string | null = null;
  if (papersAwaitReader) {
    if (isFetchingMore) papersMoreStatus = 'Checking more publications…';
    else if (hasMore && filteredPapers.length === 0) papersMoreStatus = 'No matches yet. More publications remain to check.';
    else if (hasMore) papersMoreStatus = `${filteredPapers.length.toLocaleString(locale)} listed so far. More publications remain to check.`;
    else if (!papersError) papersMoreStatus = 'No more publications to check.';
    // An earlier page that came back without one of its sources is not a check
    // that failed; the strip above says so too, which a screen reader may miss.
    else if (papersError === 'PARTIAL_PUBLICATIONS_LOAD_FAILED') papersMoreStatus = 'No more publications to check. Some could not be loaded.';
    else if (filteredPapers.length > 0) papersMoreStatus = 'More publications could not be checked.';
  }
  // Not while a new list loads behind the skeleton: the rows counted are the
  // old list's, so the budget grew back to its length and the new list then
  // mounted in one commit, with the foot under the skeleton.
  useEffect(() => {
    if (rowsSettled || papersReloading) return undefined;
    const schedule = typeof window.requestIdleCallback === 'function'
      ? (fn: () => void) => window.requestIdleCallback(fn, { timeout: 400 })
      : (fn: () => void) => setTimeout(fn, 32);
    const cancel = typeof window.cancelIdleCallback === 'function'
      ? (id: number) => window.cancelIdleCallback(id)
      : (id: number) => clearTimeout(id);
    let cancelled = false;
    let handle: number | undefined;
    const addChunk = (): void => {
      if (cancelled) return;
      handle = schedule(() => {
        // Not on the frames of this page's own leave (Back, or a step elsewhere): it waits, and goes
        // on if the page comes back. A transition, so a step that is rendering yields to the step away.
        if (isPageLeaving()) addChunk();
        else startTransition(() => setRowBudget((budget) => nextExplorerRowBudget(budget, filteredPapers.length)));
      });
    };
    const arrival = warmPage && afterPageArrival();
    if (arrival) void arrival.then(addChunk);
    else addChunk();
    return () => {
      cancelled = true;
      if (handle !== undefined) cancel(handle);
    };
  }, [rowsSettled, papersReloading, rowBudget, filteredPapers.length, warmPage, afterPageArrival, isPageLeaving]);
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        // A page on its way out asks for no more: its foot can cross the view as it leaves.
        if (isPageLeaving()) return;
        if (activeTab === 'papers') {
          // On whose behalf the foot asks: explorer-list-foot.ts.
          const report = papersFootReport({
            isIntersecting: entries[0].isIntersecting, hasMore, isLoading: isLoadingPapers || isRefreshingSaved, isFetchingMore,
            footHidden: papersFootHiddenRef.current,
          });
          if (report === 'left') papersFootHiddenRef.current = true;
          else if (report) requestNextPapersPage(report === 'reader');
        } else if (entries[0].isIntersecting && activeTab === 'authors' && hasMoreAuthors && !isLoadingAuthors && !isFetchingMoreAuthors) {
          setAuthorsPage(p => p + 1);
        }
      },
      { threshold: 0.1 }
    );
    if (activeTab === 'papers' && observerRef.current) observer.observe(observerRef.current);
    if (activeTab === 'authors' && observerAuthorsRef.current) observer.observe(observerAuthorsRef.current);
    return () => observer.disconnect();
  }, [hasMore, isLoadingPapers, isRefreshingSaved, isFetchingMore, hasMoreAuthors, isLoadingAuthors, isFetchingMoreAuthors, activeTab, rowsSettled, papersAwaitReader, requestNextPapersPage, isPageLeaving]);

  const handleFollow = (event: MouseEvent, current = follows) => {
    event.stopPropagation();
    if (!followEntity) return;

    if (publicMode) {
      requestAccount();
      return;
    }
    void toggleFollowWithNotice(current, followEntity, { name: entityDisplayName });
  };

  const creatingFeed = creatingFeedFor === visitKey;
  // A signed-in press waits for the account's feeds: until then it cannot
  // know which names are taken or how much of each limit is used.
  const feedsPending = !publicMode && customFeedsStatus !== 'ready';
  const handleMakeFeed = async () => {
    if (!feedSource || creatingFeed) return;
    if (publicMode) {
      requestAccount();
      return;
    }
    if (feedsPending) return;
    const plan = feedShortcutPlan(feedSource.ingredient, feedSource.name, customFeeds);
    if (plan.kind === 'edit') {
      openFeedEditor({ preset: plan.preset });
      return;
    }
    const visit = visitKey;
    if (shortcutFeedIdRef.current?.visit !== visit) shortcutFeedIdRef.current = { visit, id: newFeedId() };
    const feedId = shortcutFeedIdRef.current.id;
    setCreatingFeedFor(visit);
    try {
      const feed = await createFeed(plan.input, feedId);
      if (shortcutFeedIdRef.current?.id === feedId) shortcutFeedIdRef.current = null;
      if (liveVisitRef.current === visit) void navigate(customFeedPath(feed.id));
    } catch (error) {
      // Another device took the name or filled the eight meanwhile: the
      // window settles it, as when the account was known to be full.
      if (error instanceof CustomFeedError && (error.code === 'taken' || error.code === 'feed-limit')) {
        if (liveVisitRef.current === visit) openFeedEditor({ preset: plan.input });
        return;
      }
      console.error('Error creating a feed from the Explorer', error);
      toast.error('The feed could not be created');
    } finally {
      setCreatingFeedFor(current => (current === visit ? null : current));
    }
  };

  const heroMenu = entityDisplayName ? menu('Profile actions', trigger => (
    <>
      {!publicMode && followEntity && (
        <FollowMenuItem entity={followEntity} onClick={(event, current) => {
          if (trigger.isConnected && liveVisitRef.current === visitKey) handleFollow(event, current);
        }} />
      )}
      {!publicMode && feedSource && (
        <ContextMenuItem aria-keyshortcuts="Shift+Meta+N" disabled={creatingFeed || feedsPending} onClick={() => {
          if (trigger.isConnected && liveVisitRef.current === visitKey) void handleMakeFeed();
        }}>
          <Plus size={15} />Make it a feed
        </ContextMenuItem>
      )}
      <ContextMenuCopy value={entityDisplayName}>Copy name</ContextMenuCopy>
      {publicEntityUrl && <ContextMenuCopy value={publicEntityUrl} link>Copy link</ContextMenuCopy>}
    </>
  )) : undefined;

  const followButton = followEntity && (
        <FollowToggle
          {...heroMenu}
          showLabel={desktop}
          pressed={entityIsFollowing}
          onClick={handleFollow}
          pending={entityFollowPending}
          followLabel={'Follow'}
          followingLabel={'Following'}
        />
  );
  const heroActions = (followEntity || publicEntityUrl || heroLinks.length > 0) && (
    <div className="ehc-actions">
      {!desktop && followButton}
      {publicEntityUrl && (
        <SharePanel
          title={entityDisplayName || 'PaperTok'}
          url={publicEntityUrl}
          side="bottom"
          align={desktop ? "end" : "start"}
          links={usesSheet ? [] : heroLinks}
          onShared={(method) => { void trackEvent('share', { method, content_type: analyticsEntityType, surface: 'explorer' }); }}
          trigger={(
            <Button variant="ghost" size="icon-sm" className="ehc-share" aria-label="Share" title="Share">
              {desktop ? <Export size={17} aria-hidden="true" /> : <ShareNetwork size={20} aria-hidden="true" />}
            </Button>
          )}
        />
      )}
      {desktop && followButton}
      {feedSource && (
        <>
          {/* Disabled but focusable while the feed is written, so focus
              stays on it; the status beside it says so aloud. */}
          <Button
            {...heroMenu}
            variant="outline"
            size="sm"
            disabled={creatingFeed || feedsPending}
            focusableWhenDisabled={creatingFeed}
            aria-busy={creatingFeed || undefined}
            onClick={() => { void handleMakeFeed(); }}
          >
            {creatingFeed
              ? <CircleNotch size={16} className="ehc-spinner" aria-hidden="true" />
              : <Plus size={16} aria-hidden="true" />}
            {'Make it a feed'}
          </Button>
          <span className="sr-only" role="status">{creatingFeed ? 'Creating the feed…' : ''}</span>
        </>
      )}
      {heroLinks.length > 0 && !usesSheet && !(isPhone && publicEntityUrl) && (
        <div className="ehc-links">
          {heroLinks.map(({ label, href }) => (
            <a key={href} href={href} target="_blank" rel="noopener noreferrer" className="ehc-link">
              {label} <ExternalLinkIcon size={14} aria-hidden="true" />
            </a>
          ))}
        </div>
      )}
    </div>
  );

  // A visitor's analytics switch sits last in the bar, the far side from
  // Back, where the paper page and the list keep it too (`explorerPrivacy`).
  // Only without a session: an account has Settings for it.
  const explorerPrivacy = publicMode && <PrivacyPopover className={EXPLORER_PRIVACY_BUTTON} />;

  const retryPapers = () => {
    const saved = publicationPages?.get(papersQueryKey);
    if (saved) publicationPages?.set(papersQueryKey, { ...saved, freshUntil: 0 });
    setPapersError(null);
    setPage(1);
    setPapersReloadKey(key => key + 1);
  };

  const retryEntity = () => {
    const saved = publicationPages?.get(papersQueryKey);
    if (saved) publicationPages?.set(papersQueryKey, { ...saved, freshUntil: 0 });
    setEntityError(null);
    setEntityReloadKey(key => key + 1);
  };

  const retryAuthors = () => {
    setAuthorsError(null);
    setAuthorsPage(1);
    setAuthorsReloadKey(key => key + 1);
  };

  const openParticipantInstitution = async (participant: ProjectParticipant) => {
    const startedAt = actionStart();
    setResolvingParticipant(participant.name);
    try {
      const institution = await findInstitution({
        name: participant.searchName || participant.name,
        aliases: [participant.name!],
      });
      if (liveVisitRef.current !== visitKey || !sameAccount(startedAt)) return;
      if (institution) {
        navigateToEntity('institution', institution.id, null, institution.display_name || participant.name);
      } else {
        toastError(`We could not find an institution profile for ${participant.name}.`, { startedAt });
      }
    } catch (error) {
      if (liveVisitRef.current !== visitKey) return;
      console.error('Failed to resolve project participant', error);
      toastError(`We could not open ${participant.name}. Try again.`, { startedAt });
    } finally {
      setResolvingParticipant(null);
    }
  };

  const openAuthorInstitution = async () => {
    const knownInstitution = desktop ? authorInstitution : entity?.last_known_institutions?.[0];
    const institutionName = desktop ? authorInstitutionDisplayName : entity?.institution || knownInstitution?.display_name;
    const institutionId = knownInstitution?.id?.split('/').pop();
    const rorId = knownInstitution?.ror?.split('/').pop();

    if ((!institutionName && !institutionId && !rorId) || isResolvingAuthorInstitution) return;

    const startedAt = actionStart();
    setIsResolvingAuthorInstitution(true);
    try {
      if (institutionId || rorId) {
        navigateToEntity('institution', (institutionId || rorId)!, null, institutionName);
        return;
      }

      const institution = await findInstitution({
        name: institutionName,
        aliases: [knownInstitution?.display_name, entity?.institution].filter(Boolean) as string[],
      });

      if (liveVisitRef.current !== visitKey || !sameAccount(startedAt)) return;
      if (institution?.id) {
        navigateToEntity('institution', institution.id.split('/').pop()!, null, institution.display_name || institutionName);
      } else {
        toastError('We could not find this institution profile.', { startedAt });
      }
    } catch (error) {
      if (liveVisitRef.current !== visitKey) return;
      console.error('Failed to resolve author institution', error);
      toastError('We could not open this institution. Try again.', { startedAt });
    } finally {
      setIsResolvingAuthorInstitution(false);
    }
  };

  const showFilterBar = activeTab === 'papers' && !publicMode && (desktop || !isPhone);
  // On the Mac these stay mounted when the entity lands, by key and in the same parents, so their
  // shimmer does not start again while they dissolve. The inspector and the list's rows do too.
  const shape = explorerSkeletonShape(type);
  const headerSkeleton = <HeaderSkeleton key="skeleton" type={type} name={seedName} leaving={isArriving} />;
  const toolbarSkeleton = <ToolbarSkeleton key="skeleton" tabs={shape.tabs} filters={showFilterBar} leaving={isArriving} />;
  const inspectorProps = {
    type, visit: entityLoadKey, instant: isInstant, isPageArriving: isArriving, ready: inspectorReady && !isLoadingEntity,
    open: factsOpen, onToggle: () => setFactsOpen(open => !open), positionRef: factsPosition,
  };

  // The wait was silent to a screen reader: shapes carry nothing, so someone
  // not looking at them heard an empty page until the data landed.
  if (isLoadingEntity) {
    const skeletonStats = (
      <div className="ehc-stats-grid">
        {Array.from({ length: shape.stats }, (_, i) => {
          const isImpact = shape.impact && i === shape.stats - 1;
          return (
            <div key={i} className={`ehc-stat-box${isImpact ? ' ehc-stat-box--impact' : ''}`}>
              {isImpact
                ? <span className="ehc-stat-top"><span className="ex-skel ex-skel-stat-value" /></span>
                : <span className="ex-skel ex-skel-stat-value" />}
              <span className="ex-skel ex-skel-stat-label" />
            </div>
          );
        })}
      </div>
    );
    return (
      <div
        className={`explorer-container explorer-skeleton explorer-skeleton--${type || 'entity'}${surfaceClass}`}
        role="status"
        aria-busy="true"
        aria-label="Loading"
      >
        {/* Keep the working Back button outside the decorative placeholders. */}
        <div className="explorer-hero">
          <ExplorerHeroTop onBack={handleBack} actions={mac && <div className="ehc-actions" />} privacy={explorerPrivacy} />
          <div className="explorer-hero-content is-skeleton" ref={heroBodyRef} aria-hidden={seedName ? undefined : true}>
            {mac ? headerSkeleton : (
              <div className={`ehc-layout${shape.sheet ? ' ehc-layout--sheet' : ''}`}>
                <div className="ehc-layout-main">
                  <div className="ehc-header">
                    {headerSkeleton}
                    {!desktop && !shape.sheet && (
                      <div className="ehc-hero-aside">
                        {skeletonStats}
                        {type === 'author' && (
                          <div className="ehc-activity">
                            <div className="ehc-activity-head"><span className="ex-skel ex-skel-stat-label" /></div>
                            <div className="ex-skel ex-skel-plot" />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  {!desktop && shape.aside === 'summary' && <ProjectSummarySkeleton />}
                </div>
                {!desktop && shape.sheet && (
                  <aside className="ehc-project-aside">
                    <div className="ehc-project-sheet">{skeletonStats}</div>
                  </aside>
                )}
              </div>
            )}
          </div>
        </div>

        {desktop && <DesktopInspector {...inspectorProps} />}
        <div className="explorer-toolbar-wrapper" aria-hidden="true">
          {mac ? toolbarSkeleton : (
            <div className="explorer-toolbar explorer-toolbar--list">
              <div className="ex-skel ex-skel-search" />
              {desktop && showFilterBar && <><div className="ex-skel ex-skel-filter" /><div className="ex-skel ex-skel-filter" /></>}
              {!desktop && showFilterBar && <div className="ee-filter-bar">
                <div className="ex-skel ex-skel-filter" />
                <div className="ex-skel ex-skel-filter" />
                <div className="ex-skel ex-skel-filter" />
                <span className="ee-toggle-label ex-skel ex-skel-filter-label">
                  <Switch disabled />
                  <span>Peer-reviewed only</span>
                </span>
              </div>}
              <div className={`ee-seg ex-skel ex-skel-seg${shape.tabs > 1 ? '' : ' ex-skel-seg--one'}`} />
            </div>
          )}
        </div>

        {/* The real container, not a stand-in for it: the rows that replace
            these land in the same grid with the same rules, so nothing moves
            when the words arrive. */}
        <div className="explorer-content" aria-hidden="true">
          <div className="explorer-grid">
            <ExplorerSkeletonRows key="skeleton" opening />
          </div>
        </div>
      </div>
    );
  }

  if (!entity) {
    return (
      <div className={`explorer-error${surfaceClass}`}>
        {/* A dead or failing shared link is a visitor's first page too. The
            bar is the skeleton's `.explorer-hero > ExplorerHeroTop` path, so
            Privacy opened while the entity was coming stays open when it
            fails, and on Try again. No Back here: the page has its own. */}
        {publicMode && <div className="explorer-error-bar"><ExplorerHeroTop privacy={explorerPrivacy} /></div>}
        <div className="empty-state-art" aria-hidden="true">
          <Petri pose={entityError ? 'upset' : 'lost'} />
        </div>
        <h1>{entityError
          ? ('The entity could not be loaded')
          : ('Entity not found')}</h1>
        {entityError ? (
          <p role="alert">{getUiErrorMessage(entityError, 'ENTITY_LOAD_FAILED')}</p>
        ) : (
          <p>
            {'The source has no record for this page. It may have been merged with another one or removed.'}
          </p>
        )}
        <div className="explorer-error-actions">
          {entityError && (
            <Button onClick={retryEntity}>
              <ArrowsClockwise size={16} aria-hidden="true" />
              {'Try again'}
            </Button>
          )}
          <Button variant="outline" onClick={handleBack}>
            <ArrowLeft size={16} aria-hidden="true" />
            {'Back'}
          </Button>
        </div>
      </div>
    );
  }

  const authorInitials = nameInitials(entityDisplayName || '');

  const renderIcon = () => {
    if (type === 'institution') return <InstitutionIcon size={desktop ? 42 : 36} aria-hidden="true" />;
    if (type === 'concept' || type === 'topic') return <Lightbulb size={desktop ? 42 : 36} />;
    if (journalId) return <BookOpenText size={42} aria-hidden="true" />;
    if (type === 'source') return <FileText size={36} />;
    if (type === 'project') return <Briefcase size={desktop ? 42 : 36} aria-hidden="true" />;
    if (type === 'author' && authorInitials) return <span className="ehc-initials">{authorInitials}</span>;
    return <Users size={36} />;
  };

  const entityTypeLabel = type === 'author'
    ? ('Author')
    : type === 'institution'
      ? ('University / Institution')
      : type === 'source'
        ? (desktop && !journalId ? 'Source' : 'Journal')
        : type === 'project'
          ? ('Research project')
          : ('Topic');
  const topConcepts = entity.x_concepts ? entity.x_concepts.slice(0, 4) : [];

  const projectTimeline = type === 'project' && entity.startDate && (
    <ProjectTimeline desktop={desktop} startDate={entity.startDate} endDate={entity.endDate} />
  );

  const sheetLinks = type === 'project' ? [
    ...(entity.openaireId ? [{
      href: `https://explore.openaire.eu/search/project?projectId=${encodeURIComponent(entity.openaireId)}`,
      rel: 'noreferrer',
      Icon: Buildings,
      title: 'OpenAIRE record',
      note: 'Data, publications, and participants',
    }] : []),
    ...(safeProjectWebsiteUrl ? [{
      href: safeProjectWebsiteUrl,
      rel: 'noopener noreferrer',
      Icon: Globe,
      title: 'Official website',
      note: 'The project’s own website',
    }] : []),
  ] : type === 'institution' ? [
    ...(safeHomepageUrl ? [{
      href: safeHomepageUrl,
      rel: 'noopener noreferrer',
      Icon: Globe,
      title: 'Official website',
      note: 'The institution’s own website',
    }] : []),
    ...(safeRorUrl ? [{
      href: safeRorUrl,
      rel: 'noopener noreferrer',
      Icon: SealCheck,
      title: 'ROR record',
      note: 'Its entry in the Research Organization Registry',
    }] : []),
  ] : isOpenAlexTopic ? [
    ...(safeExternalUrl(entity.ids?.wikipedia) ? [{
      href: safeExternalUrl(entity.ids?.wikipedia),
      rel: 'noopener noreferrer',
      Icon: Globe,
      title: 'Wikipedia',
      note: 'The article OpenAlex links to this topic',
    }] : []),
    {
      href: `https://openalex.org/${String(entity.id || id).split('/').pop()}`,
      rel: 'noopener noreferrer',
      Icon: Lightbulb,
      title: 'OpenAlex record',
      note: 'Works, keywords and related topics',
    },
  ] : [];
  const wikiCredit = type === 'institution' && visibleWikiInfo?.source === 'wikipedia'
    ? safeExternalUrl(visibleWikiInfo.url)
    : null;
  const sheetLinksSection = (sheetLinks.length > 0 || (desktop && wikiCredit)) && (
    <div className="project-links-menu">
      {!desktop && <h4 className="project-section-title"><Globe size={14} /> {'Links'}</h4>}
      <ul className="project-links-list">
        {sheetLinks.map(({ href, rel, Icon, title, note }) => (
          <li key={title}>
            <a className="project-links-option external-action" href={href} target="_blank" rel={rel}>
              <span className="project-links-option-icon"><Icon size={16} /></span>
              <span>
                <strong>{title}</strong>
                <small>{note}</small>
              </span>
              <ExternalLinkIcon size={14} aria-hidden="true" />
            </a>
          </li>
        ))}
        {desktop && wikiCredit && (
          <li>
            <a className="project-links-option ehc-about-source external-action" href={wikiCredit} target="_blank" rel="noopener noreferrer">
              From Wikipedia <ExternalLinkIcon diagonal size={12} aria-hidden="true" />
            </a>
          </li>
        )}
      </ul>
    </div>
  );

  const statsGrid = !authorIdentityUnverified && (
    <div className="ehc-stats-grid">
      {entity?.works_count != null && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">{entity.works_count.toLocaleString(locale)}</span>
          <span className="ehc-stat-label">{'Publications'}</span>
        </div>
      )}
      {entity?.cited_by_count != null && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">{entity.cited_by_count.toLocaleString(locale)}</span>
          <span className="ehc-stat-label">{'Total citations'}</span>
        </div>
      )}
      {(entity?.summary_stats?.h_index != null || entity?.h_index != null) && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">{desktop
            ? (entity.summary_stats?.h_index ?? entity.h_index)?.toLocaleString(locale)
            : entity.summary_stats?.h_index ?? entity.h_index}</span>
          <span className="ehc-stat-label">{desktop ? 'H-index' : type === 'source' ? 'Type' : 'H-Index'}</span>
        </div>
      )}
      {['institution', 'author'].includes(type) && (!desktop || recentImpact?.available || recentImpactError) && (
        <RecentImpactStat
          impact={recentImpact}
          isLoading={isLoadingRecentImpact && !recentImpact}
          error={recentImpactError}
         
        />
      )}
      {type === 'project' && entity._detailsPending && [1, 2].map((n) => (
        <div key={`stat-reserved-${n}`} className="ehc-stat-box" aria-hidden="true">
          <span className="ex-skel ex-skel-stat-value"></span>
          <span className="ex-skel ex-skel-stat-label"></span>
        </div>
      ))}
      {desktop && type === 'project' && entity.code && !entity.code.includes('::') && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">{entity.code}</span>
          <span className="ehc-stat-label">Grant ID</span>
        </div>
      )}
      {type === 'project' && (entity.budget as number) > 0 && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">
            {formatProjectAmount(entity.budget!, entity.currency, locale)}
          </span>
          <span className="ehc-stat-label">{'Total budget'}</span>
        </div>
      )}
      {type === 'project' && (entity.fundedAmount as number) > 0 && entity.fundedAmount! !== entity.budget! && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">
            {formatProjectAmount(entity.fundedAmount!, entity.currency, locale)}
          </span>
          <span className="ehc-stat-label">{'Funding'}</span>
        </div>
      )}
      {type === 'project' && (entity.participants?.length as number) > 0 && (
        <div className="ehc-stat-box">
          <span className="ehc-stat-value">{entity.participants!.length}</span>
          <span className="ehc-stat-label">{'Participants'}</span>
        </div>
      )}
    </div>
  );

  const renderParticipant = (p: ProjectParticipant, i: number) => (
    <button
      key={`${p.name}-${p.country || i}`}
      type="button"
      className="project-participant-card"
      {...entityMenu('institution', p.name)}
      onClick={() => { void openParticipantInstitution(p); }}
      disabled={resolvingParticipant === p.name}
      aria-label={`${'Open institution profile for'} ${p.name}`}
    >
      {desktop && <span className="ee-relation-icon"><ProfileMark type="institution" entity={{ homepage_url: safeCatalogUrl(p.website) }} size={INSPECTOR_MARK_SIZE} /></span>}
      <span className="project-participant-info">
        <ParticipantName name={p.name || ''} />
        {p.country && <span className="project-participant-country">{!desktop && <MapPin size={11} />} {p.country}</span>}
      </span>
      {resolvingParticipant === p.name
        ? <CircleNotch size={15} className="ehc-spinner" aria-hidden="true" />
        : <CaretRight size={15} className="project-participant-arrow" aria-hidden="true" />}
    </button>
  );
  const projectParticipants = type === 'project' && (entity.participants?.length as number) > 0 && (isPhone && !desktop ? (
    <Drawer>
      <DrawerTrigger render={<Button variant="ghost" className="project-participants-trigger" />}>
        <Buildings size={16} aria-hidden="true" />
        <span>{'Participating organizations'}</span>
        <span className="project-participants-count">{entity.participants!.length}</span>
        <CaretRight size={15} aria-hidden="true" />
      </DrawerTrigger>
      <DrawerContent className="pc-share-sheet">
        <DrawerHandle />
        <DrawerTitle render={<h3 />} className="pc-share-sheet-title">{'Participating organizations'}</DrawerTitle>
        <ul className="pc-share-list project-participants-sheet">
          {entity.participants!.map((p, i) => (
            <li key={`${p.name}-${p.country || i}`}>
              <button
                type="button"
                className="pc-share-row"
                {...entityMenu('institution', p.name)}
                onClick={() => { void openParticipantInstitution(p); }}
                disabled={resolvingParticipant === p.name}
                aria-label={`${'Open institution profile for'} ${p.name}`}
              >
                <span className="project-participant-info">
                  <span className="project-participant-name">{p.name}</span>
                  {p.country && <span className="project-participant-country"><MapPin size={11} /> {p.country}</span>}
                </span>
                {resolvingParticipant === p.name
                  ? <CircleNotch size={15} className="ehc-spinner" aria-hidden="true" />
                  : <CaretRight size={15} className="project-participant-arrow" aria-hidden="true" />}
              </button>
            </li>
          ))}
        </ul>
      </DrawerContent>
    </Drawer>
  ) : (
      <div className="project-participants">
        {desktop ? <h2>Participating organizations</h2> : <h4 className="project-section-title"><Buildings size={14} /> {'Participating organizations'}</h4>}
        <div id="project-participants-list" className="project-participants-grid">
          {entity.participants!.slice(0, PARTICIPANTS_SHOWN).map(renderParticipant)}
          <AnimatePresence initial={false}>
            {participantsExpanded && (
              <motion.div
                key="more"
                className="project-participants-more"
                {...foldMotion(prefersReducedMotion)}
              >
                {entity.participants!.slice(PARTICIPANTS_SHOWN).map((p, i) => renderParticipant(p, PARTICIPANTS_SHOWN + i))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {entity.participants!.length > PARTICIPANTS_SHOWN && (
          <button
            className="project-show-more"
            onClick={() => setParticipantsExpanded(value => !value)}
            aria-expanded={participantsExpanded}
            aria-controls="project-participants-list"
          >
            {participantsExpanded
              ? ('Show fewer organizations')
              : `+${entity.participants!.length - PARTICIPANTS_SHOWN} ${'more organizations'}`}
          </button>
        )}
      </div>
  ));

  const institutionRelations = type === 'institution' && (entity.relationships?.length as number) > 0 && (
    <div className="project-participants">
      {desktop ? <h2>Related institutions</h2> : <h4 className="project-section-title"><Buildings size={14} /> {'Related institutions'}</h4>}
      <div className="project-participants-grid">
        {entity.relationships!.slice(0, RELATIONS_SHOWN).map((relationship) => {
          const label = ROR_RELATION_LABELS[language][relationship.type as keyof typeof ROR_RELATION_LABELS.en] || ROR_RELATION_LABELS[language].related;
          return (
            <button
              key={`${relationship.type}-${relationship.rorId}`}
              type="button"
              className="project-participant-card"
              {...entityMenu('institution', relationship.label)}
              onClick={() => navigateToEntity('institution', relationship.rorId, null, relationship.label)}
              aria-label={`${label}: ${relationship.label}`}
            >
              {desktop && <span className="ee-relation-icon"><ProfileMark type="institution" id={relationship.rorId} size={INSPECTOR_MARK_SIZE} /></span>}
              <span className="project-participant-info">
                <ParticipantName name={relationship.label || ''} />
                {!desktop && <span className="project-participant-country">{label}</span>}
              </span>
              <CaretRight size={15} className="project-participant-arrow" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );

  const relatedTopics = journalId ? listedTopics : isOpenAlexTopic ? entity.siblings ?? [] : [];
  const topicRelations = relatedTopics.length > 0 && (
    <div className="project-participants">
      {desktop ? <h2>{journalId ? 'Topics in these papers' : 'Related topics'}</h2> : <h4 className="project-section-title"><Lightbulb size={14} /> {'Related topics'}</h4>}
      <div className="project-participants-grid">
        {relatedTopics.slice(0, desktop ? 4 : 3).map(sibling => (
          <button
            key={sibling.id}
            type="button"
            className="project-participant-card"
            {...entityMenu('topic', sibling.display_name)}
            onClick={() => navigateToEntity('topic', String(sibling.id).split('/').pop()!)}
            aria-label={`Open topic ${sibling.display_name}`}
          >
            {desktop && <span className="ee-relation-icon"><Lightbulb size={17} aria-hidden="true" /></span>}
            <span className="project-participant-info">
              <ParticipantName name={sibling.display_name} />
            </span>
            <CaretRight size={15} className="project-participant-arrow" aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );

  const entitySheet = usesSheet && (
    <aside className="ehc-project-aside" aria-label={type === 'project' ? 'Project facts' : type === 'institution' ? 'Institution facts' : 'Topic facts'}>
      <div className="ehc-project-sheet">
        {statsGrid}
        {projectParticipants}
        {topicRelations}
        {sheetLinksSection}
      </div>
    </aside>
  );

  const institutionAbout = type === 'institution' && visibleWikiInfo?.source === 'wikipedia' && (
    <div className="ehc-about" data-arriving={visibleWikiInfo._requestKey !== resumed?.wikiInfo?._requestKey || undefined}>
      <p className="ehc-about-text" lang={visibleWikiInfo.language}>{visibleWikiInfo.extract}</p>
      {!desktop && wikiCredit && (
        <a className="ehc-about-source" href={wikiCredit} target="_blank" rel="noopener noreferrer">From Wikipedia <ExternalLinkIcon size={11} aria-hidden="true" /></a>
      )}
    </div>
  );
  const topicAbout = isOpenAlexTopic && entity.description && (
    <div className="ehc-topic-about">
      <p className="ehc-topic-description">{entity.description}</p>
      {!desktop && <span className="ehc-topic-source">{'Description from OpenAlex'}</span>}
    </div>
  );
  const imageLink = {
    href: hasLoadedWikiImage ? imageSourceUrl : undefined,
    'aria-hidden': !hasLoadedWikiImage,
    tabIndex: hasLoadedWikiImage ? undefined : -1,
    title: type === 'author' ? authorPortrait?.credit : undefined,
    target: '_blank',
    rel: 'noopener noreferrer',
    'aria-label': imageSourceUrl ? `Image source for ${entityDisplayName}` : undefined,
  };
  const logoSize = hasLogo ? sharpLogoSize(logo.image) : undefined;
  const imageProps = {
    src: heroImage,
    style: logoSize ? { '--logo-size': `${logoSize}px` } : undefined,
    alt: entityDisplayName,
    'data-logo': Boolean(journalId) || /\.svg\b/i.test(heroImage) || undefined,
    referrerPolicy: journalId ? 'no-referrer' : undefined,
    'data-icon': heroImage === siteIcon || undefined,
    crossOrigin: heroImage === siteIcon ? 'anonymous' : undefined,
    onLoad() {
      if (type === 'author') recordPortraitImage(heroImage, 'ready');
      setLoadedWikiImageUrl(heroImage);
    },
    onError() {
      if (hasLogo) logo.onError();
      if (type === 'author') recordPortraitImage(heroImage, 'failed');
      setLoadedWikiImageUrl('');
    },
  } as const;
  const imageTransition = prefersReducedMotion ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT_EXPO };
  const portraitCredit = type === 'author' && hasLoadedWikiImage && authorPortrait && (
    <p className="ehc-photo-credit">
      <a href={authorPortrait.sourceUrl} target="_blank" rel="noopener noreferrer">
        {authorPortrait.credit ? `Photo: ${desktop ? authorPortrait.credit.replaceAll(' · ', ', ') : authorPortrait.credit}` : 'Photo source'}
        <ExternalLinkIcon size={11} aria-hidden="true" />
      </a>
      {authorPortrait.licenseUrl && (
        <a href={authorPortrait.licenseUrl} target="_blank" rel="noopener noreferrer">License</a>
      )}
    </p>
  );
  const authorDetails = type === 'author' && canShowOrcidProfile && orcidInfo && (career.length > 0 || orcidInfo.biography || orcidLinks.length > 0) && (
    <div className="orcid-profile">
      {career.length > 0 && (
        <CareerTimeline
          career={career}
          institutions={desktop ? careerInstitutions : undefined}
          onHeightChange={remeasureHero}
          onOrganization={(stop) => {
            void findInstitution({ rorUrl: stop.ror, name: stop.organization }).then((inst) => {
              if (inst) navigateToEntity('institution', inst.id, null, inst.display_name);
            });
          }}
        />
      )}
      {orcidInfo.biography && (
        <section>
          <h2 className="project-section-title">About</h2>
          <OrcidBiography text={orcidInfo.biography} expanded={expandedBiography} onToggle={() => setExpandedBiography((value) => !value)} />
        </section>
      )}
      {orcidLinks.length > 0 && (
        <section>
          <h2 className="project-section-title">Links</h2>
          <OrcidLinks key={orcidInfo.orcid} links={orcidLinks} />
        </section>
      )}
    </div>
  );
  const projectSummary = type === 'project' && (entity._detailsPending || entity.summary) && (
    <>
      {/* Project Summary - expandable */}
      {type === 'project' && entity._detailsPending && <ProjectSummarySkeleton />}
      {type === 'project' && entity?.summary && (
        <div
          className={`project-summary-box ${expandedSummary ? 'is-expanded' : ''} ${isProjectSummaryExpandable ? 'is-expandable' : ''}`}
          onClick={!desktop && isProjectSummaryExpandable ? () => setExpandedSummary(!expandedSummary) : undefined}
          onKeyDown={!desktop && isProjectSummaryExpandable ? (event) => handleActivationKey(event, () => setExpandedSummary(!expandedSummary)) : undefined}
          role={!desktop && isProjectSummaryExpandable ? 'button' : undefined}
          tabIndex={!desktop && isProjectSummaryExpandable ? 0 : undefined}
          aria-expanded={!desktop && isProjectSummaryExpandable ? expandedSummary : undefined}
          aria-label={!desktop && isProjectSummaryExpandable
            ? expandedSummary
              ? ('Collapse project summary')
              : ('Expand project summary')
            : undefined}
        >
          <p
            id={desktop ? projectSummaryId : undefined}
            ref={projectSummaryTextRef}
            className={expandedSummary ? 'expanded' : 'collapsed'}
            style={projectSummaryExpandedHeight ? { '--project-summary-expanded-height': `${projectSummaryExpandedHeight}px` } : undefined}
          >
            {entity.summary}
          </p>
          {isProjectSummaryExpandable && (desktop ? (
            <button type="button" className="project-summary-toggle" aria-controls={projectSummaryId} aria-expanded={expandedSummary}
              onClick={() => setExpandedSummary(current => !current)}>
              {expandedSummary ? 'Show less' : 'Read more'} <CaretDown size={12} aria-hidden="true" />
            </button>
          ) : (
            <span className="project-summary-toggle">
              <CaretDown size={14} /> {expandedSummary
                ? ('Show less')
                : ('Read more')}
            </span>
          ))}
        </div>
      )}
    </>
  );

  const institutePlace = [entity.geo?.city, entity.geo?.country].filter(Boolean).join(', ');
  const topicField = entity.field?.display_name || entity.domain?.display_name;
  const topicBranch = entity.subfield?.display_name;
  const hasTopicPath = (type === 'topic' || type === 'concept') && (topicField || topicBranch);
  const title = type === 'author' ? 'Author' : type === 'institution' ? 'Institution' : type === 'project' ? 'Project' : journalId ? 'Journal' : type === 'source' ? 'Source' : 'Topic';
  const publication = journalId ? journalPublication(entity) : null;
  const publicationYears = journalId ? journalYears(entity.counts_by_year, new Date().getFullYear()) : [];
  const desktopInspector = desktop && (
    <DesktopInspector {...inspectorProps} title={title}>
      <section className="ee-overview">
        <h2>Overview</h2>
        {statsGrid}
        {projectTimeline}
      </section>
      {type === 'author' && !authorIdentityUnverified && Boolean(entity.counts_by_year?.length) && (
        <AuthorYearChart counts={entity.counts_by_year!} selectedYear={filters.year} onSelectYear={selectYear} instant={chipsInstant} />
      )}
      {publication && (
        <section className="ee-description ee-publication">
          <h2>Publication details</h2>
          <dl>
            {publication.publisher && <div><dt>Publisher</dt><dd>{publication.publisher}</dd></div>}
            {publication.linking && <div><dt>ISSN-L</dt><dd>{publication.linking}</dd></div>}
            {publication.others.length > 0 && (
              <div>
                <dt>{publication.linking ? 'Other ' : ''}{publication.others.length === 1 ? 'ISSN' : 'ISSNs'}</dt>
                <dd>{publication.others.map(value => <span key={value}>{value}</span>)}</dd>
              </div>
            )}
          </dl>
          <div className="project-links-list">
            {safeHomepageUrl && (
              <a className="project-links-option external-action" href={safeHomepageUrl} target="_blank" rel="noopener noreferrer">
                Official website <ExternalLinkIcon diagonal size={12} aria-hidden="true" />
              </a>
            )}
            <a className="project-links-option external-action" href={'https://openalex.org/' + journalId} target="_blank" rel="noopener noreferrer">
              OpenAlex record <ExternalLinkIcon diagonal size={12} aria-hidden="true" />
            </a>
          </div>
        </section>
      )}
      {publicationYears.length > 0 && (
        <AuthorYearChart counts={publicationYears} reportedOnly selectedYear={filters.year} onSelectYear={selectYear} instant={chipsInstant} />
      )}
      {authorDetails}
      {(institutionAbout || topicAbout || projectSummary || sheetLinksSection) && (
        <section className="ee-description">
          <h2>{institutionAbout || topicAbout || projectSummary ? 'About' : 'Links'}</h2>
          {institutionAbout}
          {topicAbout}
          {projectSummary}
          {sheetLinksSection}
        </section>
      )}
      {projectParticipants}
      {type === 'project' && Boolean(entity.subjects?.length) && (
        <section className="ee-subjects">
          <h2>Subjects</h2>
          <div className="ehc-tag-row">
            {entity.subjects!.map(subject => <span key={subject} className="ehc-type">{subject}</span>)}
          </div>
        </section>
      )}
      {institutionRelations}
      {topicRelations}
    </DesktopInspector>
  );

  // The type rides on the live container, the way the skeleton already carries
  // it (`explorer-skeleton--${type}`). What a project fills in late — its stat
  // cells, its link menu — needs an entrance the other entity types must not
  // inherit, and there was no hook for that here.
  const filterControls = (
    <>
    <div className="ee-filter-body">
      <div className="ee-filter-section">
        <h4>{'Area'}</h4>
        <ToggleGroup
          className="ee-facets"
          aria-label={'Area'}
          value={[filters.category || 'all']}
          onValueChange={([next], details) => {
            if (next !== undefined) applyFilters({ ...filters, category: next === 'all' ? '' : next }, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current) });
          }}
        >
          <ToggleGroupItem value="all" className="ee-facet">
            <span className="ee-facet-dot" aria-hidden="true" />
            {'All areas'}
          </ToggleGroupItem>
          {facetAreas.map(area => (
            <ToggleGroupItem
              key={area.key}
              value={area.key}
              className="ee-facet"
              style={{ '--area-accent': area.accent }}
            >
              <span className="ee-facet-dot" aria-hidden="true" />
              {area.label}
              {areaCounts && <span className="ee-facet-count">{`${area.count.toLocaleString(locale)}${hasMore ? '+' : ''}`}</span>}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="ee-filter-section">
        <h4>{'Sort by'}</h4>
        <ToggleGroup
          variant="outline"
          className="ee-filter-chips"
          aria-label={'Sort by'}
          value={[sortBy]}
          onValueChange={([next], details) => { if (next !== undefined) applySort(next, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current) }); }}
        >
          {sortItems.map(item => <ToggleGroupItem key={item.value} value={item.value} className="ee-filter-chip">{item.label}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <div className="ee-filter-section">
        <h4>{'Published'}</h4>
        <ToggleGroup
          variant="outline"
          className="ee-filter-chips"
          aria-label={'Published'}
          value={[dateValue]}
          onValueChange={([next], details) => {
            if (next !== undefined && next !== 'year') applyFilters(filterByDateRange(filters, next === 'any' ? '' : next), { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current) });
          }}
        >
          {dateItems.map(item => <ToggleGroupItem key={item.value} value={item.value} className="ee-filter-chip">{item.label}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <div className="ee-filter-section">
        <Label className="ee-toggle-label">
          <Switch
            checked={filters.peerReviewed}
            onCheckedChange={(checked, details) => applyFilters({ ...filters, peerReviewed: checked }, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current) })}
          />
          {'Peer-reviewed only'}
        </Label>
      </div>
    </div>
    <div className="ee-filter-footer">
      <Button variant="outline" className="ee-filter-reset" onClick={event => { applyFilters({ category: '', peerReviewed: false, dateRange: '', year: null }, { byKeyboard: event.detail === 0 }); setShowFilters(false); }}>
        {'Reset'}
      </Button>
      <Button className="ee-filter-apply" onClick={() => setShowFilters(false)}>
        {isLoadingPapers ? 'Show papers' : `Show ${filteredPapers.length.toLocaleString(locale)}${hasMore ? '+' : ''} papers`}
      </Button>
    </div>
    </>
  );

  // On a desktop each filter is its own short list in the toolbar, applied as it is chosen;
  // a phone keeps the sheet above.
  const areaItems = [{ value: 'all', label: 'All areas' }, ...facetAreas.map(area => ({ value: area.key, label: area.label }))];
  const paperSort = (
    <Select
      items={sortItems}
      value={sortBy}
      onOpenChange={(_open, details) => {
        setInstantPopups(current => ({ ...current, sort: isKeyboardControlDetails(details, lastInputRef.current) }));
      }}
      onValueChange={(next, details) => {
        if (next) applySort(next, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current, { noneIsKeyboard: true }) });
      }}
    >
      <SelectTrigger size="sm" className={desktop ? 'ee-author-order' : 'ee-filter-select'} aria-label="Sort by">
        {desktop && <SortDescending size={14} aria-hidden="true" />}<SelectValue />
      </SelectTrigger>
      <SelectContent align={desktop ? 'end' : 'start'} alignItemWithTrigger={false} data-instant={instantPopups.sort || undefined}>
        {sortItems.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
  const filterBar = (
    <div className="ee-filter-bar" role="group" aria-label={'Filters'}>
      {desktop && <span aria-hidden="true">Area</span>}
      <Select
        items={areaItems}
        value={filters.category || 'all'}
        onOpenChange={(_open, details) => {
          setInstantPopups(current => ({ ...current, area: isKeyboardControlDetails(details, lastInputRef.current) }));
        }}
        onValueChange={(next, details) => {
          if (next) applyFilters({ ...filters, category: next === 'all' ? '' : next }, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current, { noneIsKeyboard: true }) });
        }}
      >
        <SelectTrigger size="sm" className="ee-filter-select" aria-label={'Area'}><SelectValue /></SelectTrigger>
        <SelectContent alignItemWithTrigger={false} className="ee-area-list" data-instant={instantPopups.area || undefined}>
          <SelectItem value="all"><span className="ee-facet-dot" aria-hidden="true" />{'All areas'}</SelectItem>
          {facetAreas.map(area => (
            <SelectItem key={area.key} value={area.key} style={{ '--area-accent': area.accent }}>
              <span className="ee-facet-dot" aria-hidden="true" />
              {area.label}
              {areaCounts && <span className="ee-facet-count">{`${area.count.toLocaleString(locale)}${hasMore ? '+' : ''}`}</span>}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!desktop && paperSort}
      {desktop && <span aria-hidden="true">Published</span>}
      <Select
        items={dateItems}
        value={dateValue}
        onOpenChange={(_open, details) => {
          setInstantPopups(current => ({ ...current, date: isKeyboardControlDetails(details, lastInputRef.current) }));
        }}
        onValueChange={(next, details) => {
          if (next && next !== 'year') applyFilters(filterByDateRange(filters, next === 'any' ? '' : next), { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current, { noneIsKeyboard: true }) });
        }}
      >
        <SelectTrigger size="sm" className="ee-filter-select" aria-label={'Published'}><SelectValue /></SelectTrigger>
        <SelectContent alignItemWithTrigger={false} data-instant={instantPopups.date || undefined}>
          {dateItems.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
        </SelectContent>
      </Select>
      <Label className="ee-toggle-label">
        <Switch checked={filters.peerReviewed} onCheckedChange={(checked, details) => applyFilters({ ...filters, peerReviewed: checked }, { byKeyboard: isKeyboardControlDetails(details, lastInputRef.current) })} />
        {'Peer-reviewed only'}
      </Label>
    </div>
  );

  // A single dataset needs a heading, not a tab that cannot be changed.
  const listTabs = desktop && !hasAuthorsTab(type, entity) ? (
    <h2 className="ee-seg" data-single="">
      Papers <span className="ee-list-count">{shownCountLabel || '–'}</span>
    </h2>
  ) : (
          <ToggleGroup
            ref={segRef}
            className="ee-seg"
            aria-label={'List'}
            value={[activeTab]}
            onValueChange={([next]) => { if (next) openTab(next); }}
          >
            <span className="ee-seg-pill" aria-hidden="true" />
            <ToggleGroupItem value="papers">
              {'Papers'}
              <span className="ee-list-count" aria-hidden={shownCountLabel ? undefined : true}>{shownCountLabel || '–'}</span>
            </ToggleGroupItem>
            {hasAuthorsTab(type, entity) && (
              <ToggleGroupItem value="authors">{'Authors'}</ToggleGroupItem>
            )}
          </ToggleGroup>
  );

  return (
    <div data-skip-entrance={desktop && skipEntrance || undefined} data-resumed={Boolean((isDesktop() || type === 'project') && resumed?.entity) || undefined} className={`explorer-container explorer-container--${type || 'entity'}${surfaceClass}${heroOpening || (seedName ? ' has-seed-name' : '')}`} style={{ '--area-accent': entityAccent }}>
      {/* Immersive Hero. First child, with the bar its first child: the
          skeleton's position, which keeps an open Privacy popover mounted
          across the swap. */}
      <div className="explorer-hero" data-arriving={isArriving ? (seedName && seedName === entityDisplayName ? 'named' : '') : undefined}>
        
        {/* Every page keeps its actions in the bar, across from the way
            back, and leaves the header below to the entity itself. Opened
            from the reader too: Back returns to it. */}
        <ExplorerHeroTop onBack={handleBack} actions={heroActions} privacy={explorerPrivacy} />
        
        <div className="explorer-hero-content" ref={heroBodyRef}>
          <div className={`ehc-layout${usesSheet ? ' ehc-layout--sheet' : ''}`}>
          <div className="ehc-layout-main">
          <div className="ehc-header">
          <div className="ehc-main">
            {(desktop || type !== 'project') && (
            <div className="ehc-visual-slot">
              {desktop ? (
                <>
                  <div className="ehc-icon" aria-hidden={hasLoadedWikiImage}>{renderIcon()}</div>
                  <a {...imageLink} className="ehc-wiki-image profile-photo-frame">
                    <ProfilePhoto {...imageProps} />
                  </a>
                </>
              ) : (
                <>
                  <motion.div className="ehc-icon" initial={false} aria-hidden={hasLoadedWikiImage}
                    animate={{ opacity: hasLoadedWikiImage ? 0 : 1 }} transition={imageTransition}>
                    {renderIcon()}
                  </motion.div>
                  <AnimatePresence initial={false}>
                    {heroImage && (
                      <motion.a key={heroImage} {...imageLink} className="ehc-wiki-image"
                        initial={{ opacity: 0 }} animate={{ opacity: hasLoadedWikiImage ? 1 : 0 }}
                        exit={{ opacity: 0 }} transition={imageTransition}>
                        <img {...imageProps} />
                      </motion.a>
                    )}
                  </AnimatePresence>
                </>
              )}
              {desktop && type === 'author' && (portraitCredit || (canShowOrcidProfile && orcidInfo)) && (
                <Popover>
                  <PopoverTrigger className="ee-author-sources" aria-label="Author sources" title="Author sources">
                    <Info size={16} aria-hidden="true" />
                  </PopoverTrigger>
                  <PopoverContent className="ee-author-credits" align="start">
                    <PopoverTitle>Author sources</PopoverTitle>
                    {canShowOrcidProfile && orcidInfo && (
                      <a href={`https://orcid.org/${orcidInfo.orcid}`} target="_blank" rel="noopener noreferrer">
                        <SealCheck size={16} aria-hidden="true" /> Verified ORCID profile <ExternalLinkIcon diagonal size={12} aria-hidden="true" />
                      </a>
                    )}
                    {portraitCredit}
                  </PopoverContent>
                </Popover>
              )}
            </div>
            )}
            <div className="ehc-info">
              <div className="ehc-title-row">
                {/* The type label stands in for a name the entity does not
                    have — a project whose lookup failed on a route with no
                    `?name=`. It stands in HERE, not in `entity.display_name`,
                    which is the follow identity; and being read on every
                    render it follows a language toggle without a remount. */}
                <div className="ehc-name-line">
                  <h1 {...heroMenu} className="ehc-name" style={{ margin: 0 }}>{entityDisplayName || entityTypeLabel}</h1>
                  {!desktop && type === 'author' && canShowOrcidProfile && (orcidInfo || extractOrcid(entity.orcid || id)) && (
                    <span className="ehc-orcid-slot">
                      {orcidInfo && <OrcidStamp orcid={orcidInfo.orcid} />}
                    </span>
                  )}
                </div>
              </div>
              {desktop && authorIdentityUnverified && (
                <p className="ehc-identity-note">Found by name: these results may mix people who share it.</p>
              )}
              {type === 'institution' && (
                <p className="ehc-meta">
                  {desktop && institutePlace && <MapPin size={14} aria-hidden="true" />}{institutePlace}
                </p>
              )}
              {!desktop && institutionAbout}
              {desktop && type === 'project' ? (
                <p className="ehc-meta ee-project-meta">
                  {entity.funder ? (
                    <>
                      <span className="ee-relation-icon"><Bank size={15} aria-hidden="true" /></span>
                      <span>Funded by {entity.funder}</span>
                    </>
                  ) : entityTypeLabel}
                </p>
              ) : type === 'project' && (entity.subjects?.length as number) > 0 ? (
                <div className="ehc-tag-row">
                  <span className="ehc-type">{entityTypeLabel}</span>
                  {entity.subjects!.map((subject, i) => (
                    <span key={i} className="ehc-type ehc-type--subject">{subject}</span>
                  ))}
                </div>
              ) : desktop && hasTopicPath ? (
                <p className="ehc-meta">
                  {topicField}
                  {topicField && topicBranch && <CaretRight size={10} aria-hidden="true" />}
                  {topicBranch}
                </p>
              ) : type !== 'author' && type !== 'institution' && (
                <span className="ehc-type">{entityTypeLabel}</span>
              )}
              {type === 'author' && authorInstitutionDisplayName && (
                <div className="ehc-author-institution-wrap">
                  <button
                    type="button"
                    className="ehc-author-institution"
                    {...entityMenu('institution', authorInstitutionDisplayName)}
                    onClick={() => { void openAuthorInstitution(); }}
                    disabled={isResolvingAuthorInstitution}
                    title={'View institution'}
                  >
                    {isResolvingAuthorInstitution ? <CircleNotch className="spinning" size={15} /> : desktop
                      ? <ProfileMark type="institution" entity={authorInstitution} size={20} iconSize={15} />
                      : <Buildings size={15} />}
                    <span>{authorInstitutionDisplayName}</span>
                    {desktop && <CaretRight size={11} aria-hidden="true" />}
                  </button>
                </div>
              )}
              {type === 'author' && !authorIdentityUnverified && !authorInstitutionDisplayName && (
                <div className="ehc-author-institution-wrap">
                  <span className="ehc-author-institution ehc-author-institution--unknown">
                    <InstitutionIcon size={15} aria-hidden="true" />
                    <span>{'Unknown institution'}</span>
                  </span>
                </div>
              )}
              {type === 'author' && canShowOrcidProfile && <AuthorPortraitEditor identity={authorPortraitIdentity} name={entityDisplayName} />}
              {!desktop && portraitCredit}
              {topConcepts.length > 0 && type !== 'author' && (
                <div className="ehc-tags">
                  {topConcepts.map((c, i) => (
                    <span key={i} className="ehc-tag">
                      <Lightbulb size={12} /> {c.display_name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {!desktop && !usesSheet && (
            <div className="ehc-hero-aside">
            {statsGrid}
            {authorIdentityUnverified && (
              <p className="ehc-identity-note">
                {'Found by name: these results may mix people who share it.'}
              </p>
            )}
            {type === 'author' && !authorIdentityUnverified && (entity.counts_by_year?.length as number) > 0 && (
              <AuthorActivity counts={entity.counts_by_year!} />
            )}
            </div>
          )}
          </div>

          {!desktop && projectTimeline}
          {!desktop && institutionRelations}
          {!desktop && topicAbout}
          {!desktop && authorDetails}
          {!desktop && projectSummary}
          </div>
          {!desktop && entitySheet}
          </div>

          {isArriving && headerSkeleton}

        </div>
        
      </div>

      {desktopInspector}

      {/* Sticky Toolbar Wrapper */}
      <div className="explorer-toolbar-wrapper" ref={listToolbarRef} data-arriving={isArriving ? '' : undefined}>
        <div className="explorer-toolbar explorer-toolbar--list">
          {desktop && listTabs}
          {/* A visitor sees the search — it is part of what an account opens —
              but searching two preview rows would answer "nothing matches" to
              almost everything. It used to be a read-only text field that
              swallowed typing in silence (audit 2026-09-23, issue 10): now it
              is what it does, a button shaped like the field that says it
              needs an account and opens the door with that reason. */}
          <div className="explorer-search-box">
            {publicMode ? (
              <button
                type="button"
                className="explorer-search-gate"
                onClick={() => requestAccount('explorer_search')}
              >
                <MagnifyingGlass size={16} className="es-icon" aria-hidden="true" />
                <span className="explorer-search-gate-label">{guestSearchLabel}</span>
              </button>
            ) : (
              <>
                <MagnifyingGlass size={16} className="es-icon" />
                <Input
                  ref={searchInputRef}
                  type="text"
                  className="explorer-search-input"
                  placeholder={desktop ? (activeTab === 'papers' ? 'Search papers' : type === 'source' ? 'Search top 200 authors' : 'Search authors') : `Search ${activeTab === 'papers' ? 'papers' : type === 'source' ? 'top 200 authors' : 'authors'} from ${guestSearchScope.en}...`}
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  aria-label={desktop ? (activeTab === 'papers' ? 'Search papers' : type === 'source' ? 'Search top 200 authors' : 'Search authors') : `Search ${activeTab === 'papers' ? 'publications' : type === 'source' ? 'top 200 authors' : 'authors'} in this entity`}
                />
                {searchQuery && (
                  <Button variant="ghost" size="icon-sm" className="es-clear" onClick={() => setSearchQuery('')} aria-label={'Clear search'} title={'Clear search'}>
                    <X size={14} />
                  </Button>
                )}
              </>
            )}
            {activeTab === 'papers' && ((!desktop && isPhone) || publicMode) && (
              <>
                <span className="explorer-search-rule" aria-hidden="true" />
                <Button
                  ref={filtersTriggerRef}
                  variant="ghost"
                  className={`explorer-filter-trigger${activeFilterCount > 0 ? ' is-active' : ''}`}
                  onClick={publicMode ? () => requestAccount('explorer_search') : () => setShowFilters(true)}
                  title={'Open filters'}
                >
                  <Funnel size={16} aria-hidden="true" />
                  <span className="explorer-filter-label">{activeFilterCount > 0 ? (desktop ? `Filters ${activeFilterCount}` : `Filters · ${activeFilterCount}`) : 'Filters'}</span>
                </Button>
              </>
            )}
          </div>
          {showFilterBar && (desktop ? (
            <div className="ee-paper-tools">
              <Popover
                onOpenChange={(_open, details) => {
                  setInstantPopups(current => ({ ...current, filters: isKeyboardControlDetails(details, lastInputRef.current) }));
                }}
              >
                <PopoverTrigger render={<Button ref={filtersTriggerRef} size="sm" variant="ghost" className={`ee-filters${activeFilterCount > 0 ? ' has-active-filters' : ''}`} data-instant={chipsInstant || undefined} />}>
                  <Funnel size={14} aria-hidden="true" />{'Filters'}{activeFilterCount > 0 && <> <span className="ee-filters-count">{activeFilterCount}</span></>}
                </PopoverTrigger>
                <PopoverContent align="end" className="ee-filter-popup" data-instant={instantPopups.filters || undefined}>
                  <div className="ee-filter-heading">
                    <PopoverTitle>Filters</PopoverTitle>
                    <Button size="sm" variant="ghost" disabled={!activeFilterCount} focusableWhenDisabled
                      onClick={event => applyFilters({ category: '', peerReviewed: false, dateRange: '', year: null }, { byKeyboard: event.detail === 0 })}>Clear all</Button>
                  </div>
                  {filterBar}
                </PopoverContent>
              </Popover>
              {paperSort}
            </div>
          ) : filterBar)}
          {authorDirectory && activeTab === 'authors' && (
            <Select
              items={authorDirectory.items}
              value={authorDirectory.value}
              disabled={isLoadingAuthors || !authorDirectory.rows.length}
              onOpenChange={(_open, details) => {
                setInstantPopups(current => ({ ...current, authorSort: isKeyboardControlDetails(details, lastInputRef.current) }));
              }}
              onValueChange={(next, details) => {
                if (next && next !== authorOrder) {
                  setAuthorOrderInstant(isKeyboardControlDetails(details, lastInputRef.current, { noneIsKeyboard: true }));
                  setAuthorOrder(next);
                }
              }}
            >
              <SelectTrigger size="sm" className="ee-author-order" aria-label="Sort authors">
                <SortDescending size={14} aria-hidden="true" /><SelectValue />
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false} data-instant={instantPopups.authorSort || undefined}>
                {authorDirectory.items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          {activeTab === 'papers' && shownFilterChips.length > 0 && (
            <div ref={chipsContainerRef} className="ee-chips">
              <AnimatePresence initial={animateChipEnter}>
                {shownFilterChips.map((chip, idx) => (
                  <FilterChipItem
                    key={chip.key}
                    chipKey={chip.key}
                    label={chip.label}
                    reduce={prefersReducedMotion}
                    instant={chipsInstant}
                    onRemove={event => removeFilterChip(chip, idx, event)}
                  />
                ))}
              </AnimatePresence>
            </div>
          )}
          {!desktop && listTabs}
          </div>
          {isArriving && toolbarSkeleton}
        </div>

      <div className="explorer-content" ref={listContent}
        tabIndex={desktop ? 0 : undefined} role={desktop ? 'region' : undefined}
        aria-label={desktop ? (activeTab === 'papers' ? 'Papers' : 'Authors') : undefined}
        onScroll={event => { if (desktop && !isPageLeaving()) listPosition.current = event.currentTarget.scrollTop; }}>
        {activeTab === 'papers' ? (
          <>
            <div className="explorer-grid" aria-busy={papersReloading || undefined}>
              {!papersReloading && visiblePapers.map((paper, idx) => (
                <ArrivingPaperRow
                  key={`${rowArrival.generation}:${paper.id}`}
                  arrivalStep={isPapersHandover && page === 1 ? null : arrivalSteps[idx]}
                  handoverStep={isPapersHandover ? papersHandover?.get(paper.id) : undefined}
                  paper={paper}
                  data-return-row={previousList?.lastRow === paper.id || undefined}
                  showField={!desktop}
                  onOpen={() => openPublication(paper)}
                  onOrganize={desktop && !publicMode && !savedMarksPending ? () => onSaveToList(desktopPublication(paper)) : undefined}
                  aside={hasKnownPaperCitationCount(paper) && (desktop ? (
                    <span><strong>{getPaperCitationCount(paper).toLocaleString(locale)}</strong> {getPaperCitationCount(paper) === 1 ? 'citation' : 'citations'}</span>
                  ) : `${getPaperCitationCount(paper).toLocaleString(locale)} ${getPaperCitationCount(paper) === 1 ? 'citation' : 'citations'}`)}
                  menuBeforeCopy={desktop && !publicMode ? () => {
                    const readLater = isInReadLater(paper);
                    return (
                      <ContextMenuItem disabled={savedMarksPending || readLater}
                        onClick={() => { void handleSaveToList(desktopPublication(paper), 'explorer', 'read-later'); }}>
                        {readLater ? <Check size={15} /> : <BookmarkSimple size={15} />}
                        {readLater ? 'Saved to Read later' : 'Save to Read later'}
                      </ContextMenuItem>
                    );
                  } : undefined}
                >
                  {(paper.authors?.length ?? 0) > 0 && <ListRowAuthors byline={desktop} paper={paper} />}
                </ArrivingPaperRow>
              ))}

              {(papersReloading || isPapersHandover) && (
                <ExplorerSkeletonRows
                  key="skeleton"
                  leaving={isPapersHandover}
                  count={isPapersHandover ? Math.min(5, visiblePapers.length) : 5}
                />
              )}


              {/* Infinite Scroll Sentinel — once every row of this page is in.
                  The box always mounts, because it IS the observer's target and
                  gating it on the fetch would leave nothing to observe. What is
                  gated is the skeleton's light and its status: `hasMore` only
                  says a next page exists, not that it is loading. */}
              {/* Not while the list loads more on its own: its foot then says
                  more are on the way, and the two read as opposite claims
                  (`papersPartialNoticeShown`). Inside the grid, so it spans
                  the rows rather than stopping 420px short of them. */}
              {papersPartialNoticeShown({
                isLoading: isLoadingPapers, isFetchingMore, isRefreshing: isRefreshingSaved, rowsSettled,
                hasError: Boolean(papersError), rows: filteredPapers.length,
                hasMore, publicMode, awaitingReader: papersAwaitReader,
              }) && (
                <div className="explorer-inline-error" role="status">
                  <span>{getUiErrorMessage('PARTIAL_PUBLICATIONS_LOAD_FAILED')}</span>
                  <Button variant="ghost" size="sm" onClick={retryPapers}>{'Try again'}</Button>
                </div>
              )}

              {papersFootMounted && <ExplorerListFoot list="papers" ref={observerRef} loading={isFetchingMore} />}
              {/* The foot's voice, mounted before it has anything to say: a
                  foot can mount with its page already loading. */}
              {!publicMode && (
                <span className="sr-only" role="status">{papersFootMounted && isFetchingMore ? 'Loading more articles…' : ''}</span>
              )}

              {/* The list stopped asking for pages on its own
                  (`explorerPageAllowance`). The status is mounted before it
                  has anything to say, so its first words are spoken. The
                  button stays mounted and focusable while a page loads, after
                  the last one and after a failed one, so a keyboard reader
                  keeps their place. A failure under rows is said by the
                  status, with no rows by the error state; the error strip or
                  the error state offers Try again. */}
              {!publicMode && (
                <p className="explorer-list-more-status" role="status">{papersMoreStatus}</p>
              )}
              {!publicMode && papersAwaitReader && (
                <div className="explorer-list-more">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={isFetchingMore || !hasMore}
                    focusableWhenDisabled
                    onClick={() => requestNextPapersPage(true)}
                  >
                    {isFetchingMore && <CircleNotch className="ehc-spinner" size={16} aria-hidden="true" />}
                    Keep looking
                  </Button>
                </div>
              )}

              {papersGateOpen && (
                <ExplorerGuestGate
                  kind="papers"
                  total={guestGateTotal(authorIdentityUnverified ? null : entity)}
                  onSignUp={requestAccount}
                />
              )}
            </div>
            {!publicMode && (
              <span className="sr-only" role="status">
                {readerQueryCount > 0 && !papersReloading && !isFetchingMore && !papersError && filteredPapers.length > 0
                  ? `${filteredPapers.length.toLocaleString(locale)}${hasMore ? '+' : ''} ${filteredPapers.length === 1 && !hasMore ? 'paper' : 'papers'} shown${filters.year !== null ? ` for ${filters.year}` : ''}, sorted by ${(sortItems.find(item => item.value === sortBy)?.label ?? sortBy).toLowerCase()}.`
                  : ''}
              </span>
            )}

            {/* `isFetchingMore` cuenta tanto como `isLoadingPapers`. El
                primero sólo cubre la página 1; el segundo, de la 2 en
                adelante. Con la lista vacía el centinela queda a la vista
                desde el primer fotograma, así que el observador dispara la
                página 2 en el acto — y entonces la página decía «Cargando
                más artículos…» y, debajo, «No hay publicaciones». Una
                promesa y su desmentido en la misma pantalla. Vacío es una
                afirmación sobre algo terminado: se espera a que lo esté. */}
            {/* And only once there is no next page this reader may load: a
                page the filters emptied is not an empty list. */}
            {!isLoadingPapers && !isFetchingMore && explorerListState({ rows: filteredPapers.length, hasMore, publicMode }) === 'empty' && (
              <ExplorerEmptyState
                variant={pickEmptyVariant({
                  papersError,
                  hasActiveFilters: Boolean(debouncedSearch) || Boolean(filters.category) || filters.peerReviewed || Boolean(filters.dateRange) || filters.year !== null,
                  type,
                })}
               
                errorMessage={papersError ? getUiErrorMessage(papersError, 'PUBLICATIONS_LOAD_FAILED') : ''}
                onRetry={retryPapers}
                onClearFilters={() => { setSearchQuery(''); applyFilters({ category: '', peerReviewed: false, dateRange: '', year: null }, { byKeyboard: lastInputRef.current === 'keyboard' }); }}
                openAireUrl={entity?.openaireId ? `https://explore.openaire.eu/search/project?projectId=${encodeURIComponent(entity.openaireId)}` : null}
              />
            )}
          </>
        ) : (
          <div className="ee-authors-grid" aria-busy={authorsReloading || undefined}>
            {!authorsReloading && visibleAuthors.map((author, idx) => (
              <ArrivingAuthorCard
                key={`${authorArrival.generation}:${author.id}`}
                arrivalStep={authorArrivalSteps[idx]}
                className="ee-author-card"
                data-return-row={previousList?.lastRow === author.id || undefined}
                {...entityMenu('author', author.display_name)}
                onClick={() => navigateToEntity('author', author.id, author)}
                onKeyDownCapture={(event) => handleActivationKey(event, () => navigateToEntity('author', author.id, author))}
                role="link"
                tabIndex={0}
                aria-label={desktop ? undefined : `Open profile for ${author.display_name}`}
              >
                {desktop ? <AuthorPortrait author={author} /> : <div className="ee-author-icon"><Users size={24} /></div>}
                <div className="ee-author-info">
                  {desktop ? <span className="ee-author-name">{author.display_name}</span> : <h4>{author.display_name}</h4>}
                  {!desktop && <p className="ee-author-metrics">
                    {author.source === 'crossref'
                      ? `${author.works_count!.toLocaleString(locale)} ${'matching publications'}`
                      : `H-Index: ${author.h_index} • ${author.cited_by_count!.toLocaleString(locale)} ${'citations'}`}
                  </p>}
                </div>
                {desktop && (
                  <div className="ee-measures">
                    {author.source === 'crossref' ? (
                      <span><strong>{author.works_count?.toLocaleString(locale) ?? '—'}</strong> {author.works_count === 1 ? 'matching publication' : 'matching publications'}</span>
                    ) : (
                      <>
                        <span><strong>{(author.h_index ?? author.summary_stats?.h_index)?.toLocaleString(locale) ?? '—'}</strong> H-index</span>
                        <span><strong>{author.cited_by_count?.toLocaleString(locale) ?? '—'}</strong> citations</span>
                      </>
                    )}
                  </div>
                )}
                <CaretRight size={desktop ? 13 : 18} className="ee-author-arrow" aria-hidden="true" />
              </ArrivingAuthorCard>
            ))}
            
            {isLoadingAuthors && !isFetchingMoreAuthors && [1, 2, 3, 4, 5, 6].map(n => (
                <ExplorerAuthorSkeletonCard key={`skel-author-${n}`} />
              ))}
            
            {/* A failed page ends the authors list (`hasMoreAuthors` goes
                false), so this never shares the foot with the sentinel below. */}
            {!isLoadingAuthors && authorsError && entityAuthors.length > 0 && (
              <div className="explorer-inline-error" role="status">
                <span>{getUiErrorMessage('PARTIAL_AUTHORS_LOAD_FAILED')}</span>
                <Button variant="ghost" size="sm" onClick={retryAuthors}>{'Try again'}</Button>
              </div>
            )}

            {/* Same reason as the publications sentinel above. */}
            {authorsFootMounted && <ExplorerListFoot list="authors" ref={observerAuthorsRef} loading={isFetchingMoreAuthors} />}
            {!publicMode && (
              <span className="sr-only" role="status">{authorsFootMounted && isFetchingMoreAuthors ? 'Loading more authors…' : ''}</span>
            )}

            {authorsGateOpen && (
              <ExplorerGuestGate kind="authors" onSignUp={requestAccount} />
            )}
            {!isLoadingAuthors && !isFetchingMoreAuthors && entityAuthors.length === 0 && (
              authorsError ? (
                <EmptyState
                  className="explorer-empty"
                  role="alert"
                  as="h3"
                  art={<Petri pose="upset" />}
                  title={'The authors could not be loaded'}
                  actions={<Button variant="outline" size="sm" onClick={retryAuthors}>{'Try again'}</Button>}
                >
                  {getUiErrorMessage(authorsError, 'AUTHORS_LOAD_FAILED')}
                </EmptyState>
              ) : (
                <ExplorerEmptyState variant={debouncedSearch ? (type === 'source' ? 'authors-journal' : 'authors') : 'authors-none'} />
              )
            )}
          </div>
        )}
      </div>

      {/* Filter drawer — a Sheet: a positioned modal Dialog (focus trap,
          Escape, restore, `aria-modal`) that slides in from the right and
          waits for its own exit before unmounting. The title names it. */}
      {isPhone && (
        <Drawer open={showFilters} onOpenChange={setShowFilters}>
          <DrawerContent className="pc-share-sheet ee-filter-sheet">
            <DrawerHandle />
            <div className="ee-filter-header">
              <DrawerTitle render={<h3 />}><SlidersHorizontal size={18}/> {'Filters'}</DrawerTitle>
            </div>
            {filterControls}
          </DrawerContent>
        </Drawer>
      )}

      {/* Paper Card Overlay — the shared takeover, so the explorer and search
          open a paper the same way. */}
      <PaperOverlay
        open={Boolean(selectedPaper) && !readerReturn.deferred}
        onClose={closeSelectedPaper}
        onExitComplete={() => setShownPaper(null)}
       
        label={'Publication details'}
      >
        {shownPaper && (
          <PaperCard
            paper={shownPaper}
            {...getInteractionState(shownPaper)}
            marksUnknown={savedMarksPending}
            onLike={toggleLike}
            onNotInterested={(paper) => { void markNotInterested(paper); setSelectedPaper(null); }}
            onMarkAsRead={markAsRead}
            onUnmarkAsRead={unmarkAsRead}
            onOpenPdf={(paper, _surface, menu) => {
              if (isDesktop() && onOpenPdf) onOpenPdf(paper, menu);
              else setPdfOpen({ paper, menu });
            }}
            onSaveToList={handleSaveToList}
            onPickList={onSaveToList}
            getInteractionState={getInteractionState}
            trackViewTime={trackViewTime}
            trackSkip={trackSkip}
            publicMode={publicMode}
            onAuthRequired={onAuthRequired}
            analyticsSurface="explorer"
          />
        )}
      </PaperOverlay>

      {pdfOpen && (
        <PDFViewer paper={pdfOpen.paper} menu={pdfOpen.menu} closeRef={pdfCloseRef} onClose={() => setPdfOpen(null)} />
      )}
    </div>
  );
}
