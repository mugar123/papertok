import type { ExplorerVisit, PublicationPage } from './components/explorer/entity-explorer.tsx'
import type { ListVisit } from './components/lists/lists-page.tsx'
import type { SearchSnapshot } from './services/entity-search-service.ts'
import { createSessionCache } from './utils/session-cache.ts'
import { DesktopOverlayTarget } from './utils/desktop-navigation.ts';
import type { ComponentProps, MouseEvent, PropsWithChildren, ReactNode } from 'react'
import type { Paper } from './models/paper.ts'
import type { ReaderMenu } from './components/feed/paper-menu.tsx'

import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Routes, Route, Navigate, useLocation, useNavigate, useNavigationType, useParams } from 'react-router-dom'
import { AnimatePresence } from 'framer-motion'
import { waitForPendingWrites } from 'firebase/firestore'
import { db } from './services/firebase.ts'
import { flushAllInteractionProfiles } from './services/interaction-profile-store.ts'
import { primeAIUses } from './services/paper-rewrite-service.ts'
import PageTransition from './components/layout/page-transition.tsx'
import RoutePages from './components/layout/route-pages.tsx'
import { isReaderPageRoute } from './components/pdf/cited-paper-route.ts'
import { settingsRouteKey } from './components/settings/settings-pages.ts'
import { ShellReaderContext, TitlebarSlotContext, ToolbarSlotContext } from './context/contexts.ts'
import { PageTransitionCustomProvider, usePageTransitionCustom } from './hooks/use-page-transition-custom.ts'
import { useOverlayHistory, useOverlayState } from './hooks/use-overlay-history.ts'
import { useDesktopStartupReads } from './hooks/use-desktop-startup-reads.ts'
import { isSamePageVisit, type RouteVisit, useKeptRoutes } from './hooks/use-kept-routes.ts'
import useIsPhone from './hooks/use-is-phone.ts'
import { INITIAL_ACCOUNT_SCOPE, accountScopeKey, nextAccountScope } from './utils/account-scope.ts'
import { feedResumeMemory } from './utils/feed-resume-memory.ts'
import { clearAuthReturn, isInAppPath, offerAuthReturn, takeAuthReturn } from './utils/auth-return.ts'
import RouteFallback from './components/layout/route-fallback.tsx'
import RouteAnnouncer from './components/layout/route-announcer.tsx'
import DesktopNavigationProvider from './components/layout/desktop-navigation-provider.tsx'
import DesktopPageMenu from './components/layout/desktop-page-menu.tsx'
import DesktopSidebar from './components/layout/desktop-sidebar.tsx'
import { isDesktop } from './services/desktop.ts'
import { Toaster } from './components/ui/sonner.tsx'
import { TooltipProvider } from './components/ui/tooltip.tsx'
import NotFoundPage from './components/layout/not-found-page.tsx'
import { AuthProvider, useAuth } from './context/auth-context.tsx'
import { LanguageProvider } from './context/language-context.tsx'
import { ThemeProvider } from './context/theme-context.tsx'
import { PrivacyProvider } from './context/privacy-context.tsx'
import { FeedProvider } from './context/feed-context.tsx'
import { SimilarFeedProvider } from './context/similar-feed-context.tsx'
import { FollowingProvider } from './context/following-context.tsx'
import { useDesktopDeveloper } from './context/desktop-developer-context.ts'
import PreviewAccessGate from './components/developer/preview-access-gate.tsx'
import { FollowingUpdatesProvider } from './context/following-updates-context.tsx'
import { EmailNotificationsProvider } from './context/email-notifications-context.tsx'
import { CustomFeedsProvider } from './context/custom-feeds-provider.tsx'
import { AgentSessionProvider } from './context/agent-session-provider.tsx'
import ProtectedRoute from './components/auth/protected-route.tsx'
import FeedContainer from './components/feed/feed-container.tsx'
import Navbar from './components/layout/navbar.tsx'
import NudgeHost from './components/nudges/nudge-host.tsx'
import GuestWelcome from './components/public/guest-welcome.tsx'
import AuthPrompt from './components/public/auth-prompt.tsx'
import { normalizeAuthReason } from './components/public/auth-prompt-copy.ts'
import { getPublicPaperPath, isPublicRoutePath, keepsNavbarPath, legacyPaperRedirect, readablePaperPath } from './utils/public-navigation.ts'
import { routePageKey } from './utils/route-metadata.ts'
import { connectionIsFrugal, lazyWithPreload } from './utils/lazy-preload.ts'
import { AgentPanel, EditedReader, PdfPages } from './components/pdf/desktop-reader-parts.ts'
import { reloadIfBehindDeploy } from './utils/service-worker-updates.ts'
// Loaded eagerly: they remove the one-time OAuth values (Zotero's verifier,
// ORCID's code and state) from the address before routing or analytics read it.
import './services/zotero-service.ts'
import './services/orcid-connection-service.ts'
import './app.css'

// Only what the first paint of the feed needs loads eagerly. Everything below
// is its own chunk: the 2 MB single bundle was the measured cost of every
// screen riding in the boot graph (25 static screens, 0.9–1.3 s of parse).
//
// The router commits a navigation synchronously (`useTransitions={false}` in
// main.jsx), and `AnimatePresence mode="sync"` mounts the incoming screen in
// that same commit, beside the outgoing one. A screen whose chunk is cold
// suspends at its PageTransition boundary before the animation owner mounts.
// RouteFallback appears after its CSS delay; the entrance starts when the
// page content commits. The outgoing page still finishes its own exit without
// waiting for the chunk. Preloaded screens (`lazyWithPreload`) skip the fallback.

const InstitutionVerification = lazyWithPreload(() => import('./components/institution/institution-verification.tsx'))
const ZoteroCallback = lazyWithPreload(() => import('./components/zotero/zotero-callback.tsx'))
const OrcidCallback = lazyWithPreload(() => import('./components/orcid/orcid-callback.tsx'))
const ProfilePage = lazyWithPreload(() => import('./components/profile/profile-page.tsx'))
const OnboardingFlow = lazyWithPreload(() => import('./components/onboarding/onboarding-flow.tsx'))
const ListsPage = lazyWithPreload(() => import('./components/lists/lists-page.tsx'))
const EditorProjectsPage = lazyWithPreload(() => import('./components/editor-projects/editor-projects-page.tsx'))
const DeveloperReleasesPage = lazyWithPreload(() => import('./components/developer/developer-releases-page.tsx'))
const PDFViewer = lazyWithPreload(() => import('./components/pdf/pdf-viewer.tsx'))
const SaveToListModal = lazyWithPreload(() => import('./components/lists/save-to-list-modal.tsx'))
const SearchPage = lazyWithPreload(() => import('./components/search/search-page.tsx'))
const ConferencePage = lazyWithPreload(() => import('./components/conferences/conference-page.tsx'))
const EntityExplorer = lazyWithPreload(() => import('./components/explorer/entity-explorer.tsx'))
const FollowingFeedPage = lazyWithPreload(() => import('./components/following/following-feed-page.tsx'))
const RecentFeedPage = lazyWithPreload(() => import('./components/recent/recent-feed-page.tsx'))
const CustomFeedPage = lazyWithPreload(() => import('./components/custom-feeds/custom-feed-page.tsx'))
const SettingsPage = lazyWithPreload(() => import('./components/settings/settings-page.tsx'))
const FollowingSettingsPage = lazyWithPreload(() => import('./components/settings/following-settings-page.tsx'))
const HelpPage = lazyWithPreload(() => import('./components/help/help-page.tsx'))
const PublicPaperPage = lazyWithPreload(() => import('./components/public/public-paper-page.tsx'))
const PublicListPage = lazyWithPreload(() => import('./components/lists/public-list-page.tsx'))
const SearchCommand = lazyWithPreload(() => import('./components/search/search-command.tsx'))

// Load the local sidebar routes together when their links become visible. A cold
// Suspense boundary can otherwise outlast the previous page's exit animation.
function prepareSidebarPages() {
  for (const page of [ListsPage, SearchPage, ProfilePage, SettingsPage, EditorProjectsPage]) {
    page.preload().catch(() => {})
  }
}

// A paper's page was /public/paper/:key until ENG-44. vercel.json moves that
// address permanently, but some visits never ask the server for it: the document
// the service worker serves offline, `npm run dev`, and an in-app navigation to
// a stored legacy path such as an auth return saved before the move. (A
// `#/public/paper/…` link is translated before React mounts, in
// utils/legacy-hash-route.ts.) The query, fragment and history state carry over.
function LegacyPaperRedirect() {
  const redirect = legacyPaperRedirect(useLocation())
  return redirect ? <Navigate to={redirect.to} state={redirect.state} replace /> : <NotFoundPage />
}

// A paper written by hand as /paper/arxiv:1706.03762 (see readablePaperPath)
// moves to its canonical address before the page renders, so the not-found state
// never flashes and the readable address makes no request. The history keeps one
// entry, with the query, fragment and state of the visit.
function ReadablePaperRedirect({ children }: { children: ReactNode }) {
  const { paperKey = '' } = useParams()
  const location = useLocation()
  const pathname = readablePaperPath(paperKey)
  if (!pathname) return children
  return (
    <Navigate
      replace
      to={{ pathname, search: location.search, hash: location.hash }}
      state={location.state}
    />
  )
}

function LoginRedirect() {
  const location = useLocation()
  const requested = location.state?.returnTo || new URLSearchParams(location.search).get('returnTo')
  return (
    <Navigate
      to="/onboarding"
      replace
      state={{ authRequired: true, returnTo: isInAppPath(requested) ? requested : '/feed' }}
    />
  )
}

const pdfTarget = new DesktopOverlayTarget<{ paper: Paper; menu: ReaderMenu; fromReference: boolean; route: string; initialView?: 'editor' }>();
// A paper opened from the Editor page or the sidebar's edited papers comes from no card, so the
// reader's menu has no card's actions to offer.
const NO_CARD_MENU: ReaderMenu = { snapshot: () => null, subscribe: () => () => {} };

// The reader's own agent exists only in the Mac app: the web renders the tree as it is
// and asks the bridge for nothing.
function AgentSession({ children }: PropsWithChildren) {
  const { user } = useAuth()
  if (!isDesktop()) return children
  return <AgentSessionProvider uid={user?.uid ?? null}>{children}</AgentSessionProvider>
}

// The Read later list and the custom feeds' first pages, read before their first visit.
function DesktopStartupReads() {
  useDesktopStartupReads()
  return null
}

function PageStack(props: ComponentProps<typeof RoutePages>) {
  return isDesktop() ? <RoutePages {...props} /> :
    <AnimatePresence mode="sync" initial={false} custom={props.custom}>{props.children}</AnimatePresence>
}

function AppContent() {
  const location = useLocation()
  // Routes with an explicit location report POP inside the route, even for search URL edits.
  const navigationType = useNavigationType()
  const [explorerVisits] = useState(() => createSessionCache<ExplorerVisit>({ maxEntries: 24 }))
  const [listVisits] = useState(() => isDesktop() ? createSessionCache<ListVisit>({ maxEntries: 8 }) : undefined)
  const [searchVisits] = useState(() => isDesktop() ? createSessionCache<SearchSnapshot>({ maxEntries: 8 }) : undefined)
  const [publicationPages] = useState(() => isDesktop() ? createSessionCache<PublicationPage>({ maxEntries: 24 }) : undefined)
  const overReader = isReaderPageRoute(location)
  const pageKey = isDesktop() && location.pathname.startsWith('/settings/')
    ? settingsRouteKey(location.pathname)
    : routePageKey(location.pathname, overReader ? location.key : undefined, location.state?.fromAgent === true)
  const currentVisit: RouteVisit = {
    key: location.key,
    pathname: location.pathname,
    search: location.search,
    pageKey,
    hasPaper: Boolean(location.state?.paper),
  }
  const [visit, setVisit] = useState({ current: currentVisit, sameVisit: false })
  const sameVisit = visit.current.key !== currentVisit.key
    ? isSamePageVisit(visit.current, currentVisit, navigationType)
    : visit.sameVisit
  if (visit.current.key !== currentVisit.key) setVisit({ current: currentVisit, sameVisit })
  const { kept, keep } = useKeptRoutes(location.key, sameVisit)
  // Capture the source before Activity disconnects the card. History can
  // also reopen a discarded reader whose original graph is already gone.
  const [graphRoute, setGraphRoute] = useState<string>()
  const captureOrigin = useCallback(({ menu, route }: { menu: ReaderMenu; route: string }) => {
    setGraphRoute(menu.hasGraphCard?.() ? route : undefined)
  }, [])
  const [pdfOpen, setPdfOpen, reopen] = useOverlayState(pdfTarget, captureOrigin)
  const closePdf = useCallback(() => {
    setGraphRoute(undefined)
    setPdfOpen(null)
  }, [setPdfOpen])
  const readerIdentity = pdfOpen ? JSON.stringify([pdfOpen.paper.id, pdfOpen.initialView]) : null
  // Back closes the PDF viewer instead of leaving PaperTok: see use-overlay-history.ts.
  // Through the viewer's own close, the one the X uses — it owns `open` and
  // reports back only when its leave has played; `setPdfOpen(null)` is just
  // the fallback for before the lazy chunk has mounted.
  const pdfCloseRef = useRef<(() => void) | null>(null)
  const requestPdfClose = useCallback(() => {
    if (pdfCloseRef.current) pdfCloseRef.current()
    else closePdf()
  }, [closePdf])
  const parkPdf = useOverlayHistory(Boolean(pdfOpen), requestPdfClose, 'pdf', reopen,
    readerIdentity ? { identity: readerIdentity, mounted: true } : undefined)
  // Every pointer opens the PDF here, in the viewer. A touch screen used to be
  // sent to the browser's viewer in a new tab, because a framed PDF is
  // crippled there (2026-08-29); the viewer now draws the pages itself on a
  // touch screen (pdf-pages.tsx), so the paper stays in PaperTok on a phone as
  // it does on a desktop (2026-10-09).
  // A viewer that is not open to the reader (held under a page opened from it, parked under that
  // page, or being uncovered by Back: pdf-viewer.tsx) is let go before another paper opens, its close
  // committed first, so the new paper mounts a viewer and an entry of its own instead of taking over
  // the one let go.
  const pdfReleaseRef = useRef<(() => void) | null>(null)
  const openPdf = useCallback((paper: Paper, menu: ReaderMenu, fromReference = false) => {
    const release = pdfReleaseRef.current
    if (release) flushSync(release)
    const viewer = { paper, menu, fromReference, route: location.key }
    captureOrigin(viewer)
    setPdfOpen(viewer)
  }, [setPdfOpen, location.key, captureOrigin])
  // An edited paper opens in the reader on its Editor tab, with its original and its built version a tab away.
  const openEditor = useCallback((paper: Paper) => {
    const release = pdfReleaseRef.current
    if (release) flushSync(release)
    setPdfOpen({ paper, menu: NO_CARD_MENU, fromReference: false, route: location.key, initialView: 'editor' })
  }, [setPdfOpen, location.key])
  // The paper the list picker is open for, with the surface of the card that
  // opened it: the picker's save carries it (forYouCardNotable). The lists
  // page also says where focus goes on close (`finalFocus`).
  const [saveModal, setSaveModal] = useState<{ paper: Paper; notesOnly?: boolean; surface?: string; finalFocus?: ComponentProps<typeof SaveToListModal>['finalFocus'] } | null>(null)
  const openSaveModal = useCallback((paper: Paper, surface?: string) => setSaveModal({ paper, surface }), [])
  const [authPromptOpen, setAuthPromptOpen] = useState(false)
  const [authPromptReason, setAuthPromptReason] = useState('default')
  const [searchOpen, setSearchOpen] = useState(false)
  // The palette mounts on its first open and then stays mounted, closed or
  // not. Its exit is Base UI's dialog keeping the sheet on screen while
  // `scSheetOut` runs (search-command.css), and it can only do that inside a
  // component that still exists: mounted behind `searchOpen &&`, a close
  // removed the whole tree in the same commit — gone from the DOM 2 ms after
  // the click, the closed state never observed — and the exit had never
  // played once. The lazy chunk still waits for the first open, which is
  // what the conditional mount was for; a closed palette costs one idle hook.
  const [searchMounted, setSearchMounted] = useState(false)
  // Whoever opened the palette gets the focus back when it closes. The
  // palette has no Base UI Trigger — the navbar's two buttons and the `/`
  // shortcut all call this — so the dialog has nothing to return focus to on
  // its own; measured 2026-09-22, Escape left the focus on `body`. A ref,
  // read at close time, so a button that re-rendered meanwhile still counts.
  const searchOpenerRef = useRef<HTMLElement | null>(null)
  const [searchSlot, setSearchSlot] = useState<HTMLElement | null>(null)
  // The Mac toolbar's trailing end, where a page puts its own actions (navbar.tsx).
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null)
  const [titlebarSlot, setTitlebarSlot] = useState<HTMLElement | null>(null)
  const [readerToolbar, setReaderToolbar] = useState<HTMLElement | null>(null)
  const openSearch = useCallback(() => {
    searchOpenerRef.current = document.activeElement instanceof HTMLElement
      && document.activeElement !== document.body
      ? document.activeElement
      : [...document.querySelectorAll<HTMLElement>('.dt-search, .navbar-search, .navbar-icon-btn--search-compact')]
        .find((el) => el.getClientRects().length > 0) ?? null
    setSearchMounted(true)
    setSearchOpen(true)
  }, [])
  const activePaper = pdfOpen?.route === location.key ? pdfOpen.paper : undefined
  // A connection already has a card. Opening an editor project from the
  // sidebar never selected a search result or a publication on this page.
  const returnedPaper = graphRoute || pdfOpen?.initialView === 'editor' ? undefined : activePaper
  // A deploy this tab is behind on is applied when the reader changes page,
  // once Firestore has acknowledged every write issued by then, the
  // interaction aggregate flushed here included (utils/service-worker-updates.ts).
  // The liked, saved and read lists load from that aggregate after the reload.
  // Without the flush its write waits for the debounce timer, the tab being
  // hidden or pagehide, and the reload fires the last two only as it unloads
  // the page.
  useEffect(() => {
    void reloadIfBehindDeploy(location.pathname, () => Promise.all([flushAllInteractionProfiles(), waitForPendingWrites(db)]))
  }, [location.pathname])
  // The ONE place this is computed. Every PageTransition reads it from the
  // provider below, and AnimatePresence hands it to the page on its way out —
  // which cannot work it out for itself, because it is kept mounted inside a
  // <Routes> still providing the location it was rendered for.
  const pageTransitionCustom = usePageTransitionCustom()
  const isPhone = useIsPhone()
  const { user, loading: authLoading, onboardingComplete, profileLoadError, reopenSignIn } = useAuth()
  const developer = useDesktopDeveloper()
  const canPublishReleases = developer?.developer.canPublishReleases === true
  const normalizedPathname = location.pathname === '/' ? '/' : location.pathname.replace(/\/+$/, '')
  const navbarRoutes = ['/feed', '/lists', '/profile', '/recent', '/following', '/search', '/settings', '/help', '/settings/profile', '/settings/discovery', '/settings/reading', '/settings/notifications', '/settings/privacy', '/settings/following', ...(isDesktop() ? ['/settings/agents', '/editor'] : []), ...(canPublishReleases ? ['/developer/releases'] : [])]
  // The paper, list and entity pages keep the app chrome for a signed-in
  // user — reaching a paper from a list, a list from someone's shared link,
  // or an author from a card, must not feel like leaving the app. Measured
  // before the entity pages joined: the bar unmounted in the frame after the
  // tap and left an empty band over the card while it dissolved. Signed-out
  // visitors still get the standalone page (`user` gates below).
  const showNavbar = (navbarRoutes.includes(normalizedPathname)
    || (isDesktop() && normalizedPathname.startsWith('/public/entity/'))
    || keepsNavbarPath(normalizedPathname))
    && Boolean(user)
    && !authLoading
    && onboardingComplete
    && !profileLoadError

  const showFrame = showNavbar || (isDesktop() && normalizedPathname === '/feed' && authLoading)

  // A door opened from the page itself (Save, Like, the header's Sign in)
  // means "stay here": it drops any trip an earlier bounce left waiting.
  // The door says why it opened: `reason` is one of authPromptCopy's keys,
  // and anything else — the click event of an `onClick={requestAuthentication}`,
  // the paper of an `onSaveToList` — is the general door.
  const requestAuthentication = useCallback((reason?: unknown) => {
    clearAuthReturn()
    setAuthPromptOpen(true)
    setAuthPromptReason(normalizeAuthReason(reason))
  }, [])

  // There is no sign-in page. A guest bounced off a protected route (or an
  // old /login link) lands on the onboarding with `authRequired` in the
  // location state: the sign-in dialog opens over the welcome, and the route
  // they asked for waits in `utils/auth-return.ts` until a session exists —
  // outside this component, because signing in remounts it (see that file).
  // Each arrival is read once (keyed on the history entry, adjusted during
  // render so the door is in the same paint as the welcome), and the state is
  // then cleared from the entry so a reload does not reopen it.
  const navigate = useNavigate()
  const authArrivalKey = location.state?.authRequired ? location.key : null
  const arrivalReturnTo = authArrivalKey ? location.state?.returnTo : undefined
  const [consumedAuthArrival, setConsumedAuthArrival] = useState<string | null>(null)
  if (authArrivalKey && authArrivalKey !== consumedAuthArrival) {
    setConsumedAuthArrival(authArrivalKey)
    if (!user) setAuthPromptOpen(true)
  }
  // A sign-in that went through this tab and came back without a session
  // (auth-context.tsx) finds its dialog open again, as a closed popup leaves it,
  // with the destination it carried still waiting. Once: the flag clears on
  // the next attempt, and a session remounts this component. The restored
  // dialog sends no auth_prompt_view: the reader's own open counted one.
  const [reopenedSignIn, setReopenedSignIn] = useState(false)
  const [authPromptRestored, setAuthPromptRestored] = useState(false)
  if (reopenSignIn && !user && !reopenedSignIn) {
    setReopenedSignIn(true)
    setAuthPromptOpen(true)
    setAuthPromptRestored(true)
  }
  useEffect(() => {
    if (!authArrivalKey) return
    offerAuthReturn(arrivalReturnTo)
    void navigate(`${location.pathname}${location.search}`, { replace: true, state: null })
  }, [authArrivalKey, arrivalReturnTo, navigate, location.pathname, location.search])
  // Once the session exists, the trip ends where it began — once per trip.
  useEffect(() => {
    if (!user || authLoading) return
    const destination = takeAuthReturn()
    if (destination) void navigate(destination, { replace: true })
  }, [user, authLoading, navigate])

  // A new account created from a public page's door has nowhere to go: those
  // routes are not behind ProtectedRoute, so nothing asked it to choose its
  // interests, and the bar (which needs `onboardingComplete`) never came. The
  // onboarding opens with this page as the way back. `replace`, because a
  // Back into an un-onboarded public page would only bring the account here
  // again. Not while the profile is loading or failed to: the route's own
  // handling covers those, and a redirect on a guess would be wrong.
  useEffect(() => {
    if (!user || authLoading || onboardingComplete || profileLoadError) return
    if (!isPublicRoutePath(location.pathname)) return
    void navigate('/onboarding', { replace: true, state: { returnTo: `${location.pathname}${location.search}` } })
  }, [user, authLoading, onboardingComplete, profileLoadError, location.pathname, location.search, navigate])

  // Warm the chunks a session is most likely to need next — the overlays any
  // card can open, and the other navbar feeds — once the first screen has
  // had the network and the main thread to itself for a while. Skipped on a
  // connection that says it is paying for every byte: Save-Data or an
  // effective 2G link. `navigator.connection` is absent in Safari, and an
  // unknown connection prefetches as before — guessing "slow" for every
  // iPhone would cost more than it saves.
  //
  // Desktop chunks are bundled locally, so warm them on the first idle turn.
  // Web sessions keep their network head start before speculative downloads.
  // Only with a session. A guest has none of the taps these chunks are for:
  // the avatar and the gear live in the Navbar, which renders only
  // for a signed-in user (`showNavbar` above), and the overlays open from
  // cards a guest does not see. The web delay counts from the session arriving;
  // ending the session cancels both the timer and queued idle work.
  // Keyed on the uid, not the user object:
  // AuthContext calls setUser on every auth event, and a fresh object with
  // the same uid must not re-arm the timer.
  const sessionUid = user?.uid ?? null
  useEffect(() => {
    if (!sessionUid) return
    let cancelled = false
    let idle: number | undefined
    let fallback: ReturnType<typeof setTimeout> | undefined
    const prefetch = () => {
      if (cancelled || (!isDesktop() && connectionIsFrugal())) return
      // Everything goes through `preload()`, not a bare `import()`: the
      // import warms the module cache, but the first render of a `lazy`
      // component still suspends on it (see utils/lazy-preload.ts), and React
      // then commits the Suspense fallback and holds it for its 300 ms
      // throttle. Measured on the screens: a 300 ms blank beat between exit
      // and entrance on the first visit to Research or Following, chunk
      // cached or not. Measured on the overlays (on the comments sheet, since
      // removed): it appeared ~420 ms after the tap that opened it the first
      // time in a session, chunk cached or not, and at once every time after.
      // Preloaded, the first time is every other time.
      PDFViewer.preload().catch(() => {})
      SaveToListModal.preload().catch(() => {})
      FollowingFeedPage.preload().catch(() => {})
      RecentFeedPage.preload().catch(() => {})
      // The reader's own feeds are toolbar tabs too, and the agent opens the ones it makes;
      // unpreloaded, the first of them in a session waited on its chunk behind the fallback.
      CustomFeedPage.preload().catch(() => {})
      // Every card links to authors, topics and projects; the first of those
      // opened in a session used to pay the chunk and the fallback throttle.
      EntityExplorer.preload().catch(() => {})
      SearchCommand.preload().catch(() => {})
      if (isDesktop()) {
        // Load the reader from any card. The sidebar prepares its routes when shown.
        PdfPages.preload().catch(() => {})
        AgentPanel.preload().catch(() => {})
        EditedReader.preload().catch(() => {})
        // Chat links can open these routes before the sidebar has ever appeared.
        ListsPage.preload().catch(() => {})
        PublicListPage.preload().catch(() => {})
        PublicPaperPage.preload().catch(() => {})
        return
      }
      // Settings is one tap from every screen, in the account menu. Fetched
      // on first visit instead, its chunk was what a deploy most often took
      // away from an open tab: a 404 on the chunk, the forced reload in
      // main.jsx, and the feed coming back from the top — which read as the
      // whole feed reloading.
      SettingsPage.preload().catch(() => {})
      // Help is the last entry in Settings, and the step to it has no
      // transition: the settings page goes in the same frame, so an
      // unfetched chunk would leave the screen empty until it arrived.
      HelpPage.preload().catch(() => {})
      // My lists is the account menu's other door; unpreloaded, its first
      // open slid in an empty page and filled it afterwards.
      ListsPage.preload().catch(() => {})
      // A paper's own page: the reader opens cited papers there (the Mac app's tray). Unpreloaded,
      // the first one of a session travelled in empty and its card appeared after the travel.
      PublicPaperPage.preload().catch(() => {})
      import('./components/reader/paper-reader.tsx').catch(() => {})
      // The palette hands a paper with no public page to the search page,
      // which opens it on arrival. Unpreloaded, the first one slid in an
      // empty page and showed the paper afterwards.
      SearchPage.preload().catch(() => {})
    }
    const timer = setTimeout(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(prefetch, { timeout: 1000 })
      else fallback = setTimeout(prefetch, 0)
    }, isDesktop() ? 0 : 2500)
    return () => {
      cancelled = true
      clearTimeout(timer)
      clearTimeout(fallback)
      if (idle !== undefined) window.cancelIdleCallback(idle)
    }
  }, [sessionUid])

  // The first paper needs the same MathML font as later ones. Chromium can load the
  // other bundled faces on demand, including scripts the user might never read.
  useEffect(() => {
    if (!isDesktop()) return
    let idle: number | undefined
    let fallback: ReturnType<typeof setTimeout> | undefined
    const warm = () => {
      import('./utils/temml-loader.ts').then(({ loadTemml }) => loadTemml())
        .then(() => document.fonts.load('16px Temml')).catch(() => {})
    }
    if (window.requestIdleCallback) idle = window.requestIdleCallback(warm, { timeout: 1000 })
    else fallback = setTimeout(warm, 0)
    return () => {
      clearTimeout(fallback)
      if (idle !== undefined) window.cancelIdleCallback(idle)
    }
  }, [])

  useEffect(() => {
    if (sessionUid) return primeAIUses(sessionUid)
  }, [sessionUid])

  // The href stays for assistive technology; the click is handled here rather
  // than left to the browser, for two reasons that outlived the one this
  // handler was written for.
  //
  // The original: the router read the URL fragment, so letting
  // href="#main-content" through rewrote the whole route — react-router saw
  // "/main-content", matched nothing, and the catch-all below ejected a
  // keyboard user from whatever page they were on. Verified live from #/login
  // at the time: the hash became #main-content, then #/, and the login page
  // was gone. That hazard is gone with the router (src/main.tsx mounts a
  // BrowserRouter now; the path is the route and a fragment is just a place on
  // the page), and the handler stays anyway because:
  //
  //   - a fragment jump scrolls reliably but does NOT reliably move KEYBOARD
  //     focus — Safari in particular leaves focus behind — and a skip link
  //     that scrolls without moving focus has skipped nothing for the one
  //     person using it. `focus()` is the guarantee, not a nicety;
  //   - and it keeps `#main-content` out of the address, so nothing the reader
  //     copies or shares carries it.
  const handleSkipLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    document.getElementById('main-content')?.focus()
  }

  return (
    <FeedProvider feedRouteActive={normalizedPathname === '/feed'}>
    <ShellReaderContext value={Boolean(readerToolbar && pdfOpen?.route === location.key)}>
    {/* Around Similar papers too: its cards open citation graphs. */}
    <TitlebarSlotContext value={titlebarSlot}>
    <SimilarFeedProvider kept={kept} keep={keep} onOpenPdf={openPdf} onSaveToList={openSaveModal}>
    <AgentSession>
      {isDesktop() && <DesktopStartupReads />}
      {/* Electron collects drag regions in document order. The title bar must
          precede every control that cuts a clickable area out of it. */}
      {isDesktop() && <div className="mac-titlebar" data-window-drag="" aria-hidden="true" />}
      <a className="skip-link" href="#main-content" onClick={handleSkipLinkClick}>
        {'Skip to content'}
      </a>
      <RouteAnnouncer waitingForSession={isDesktop() && !showNavbar && !profileLoadError} />
      {/* In the Mac app the bar becomes a sidebar with the window's controls
          and a toolbar that keeps the feed tabs (desktop-sidebar.tsx). */}
      {showFrame && isDesktop() && <DesktopSidebar onOpenEditor={openEditor} onOpenSearch={openSearch} onShow={prepareSidebarPages} />}
      {showFrame && <Navbar shell={isDesktop()} searchOpen={searchOpen} onOpenSearch={openSearch} onSearchSlot={setSearchSlot} onTitlebarSlot={setTitlebarSlot} onToolbarSlot={setToolbarSlot} onReaderToolbar={setReaderToolbar} />}
      {/* Focus target for the skip link and for route changes (RouteAnnouncer).
          A div, not <main>: several routes render their own <main> inside. */}
      <div id="main-content" tabIndex={-1}>
      <Suspense fallback={<RouteFallback />}>
      {/* `mode="sync"`: the page leaving and the page arriving share the
          screen, the deeper one on top (page-transition.css). `custom` so the
          page on its way OUT reads the navigation that ejects it
          (usePresenceData) rather than the one that mounted it: AnimatePresence
          keeps the previous <Routes> element itself. `initial={false}` keeps
          the motion elements inside the first page from replaying their
          `initial` on the app's first render. */}
      <ToolbarSlotContext.Provider value={toolbarSlot}>
      <PageTransitionCustomProvider value={pageTransitionCustom}>
      <PageStack route={location.key} sameVisit={sameVisit} kept={kept} keep={keep} custom={pageTransitionCustom}>
        {/* The settings pages swap in place. In the Mac app they are toolbar
            tabs, and each is its own route so a step between them moves as a
            step between feeds does; Follows stays Discovery's, as it opens over it. */}
        <Routes location={location} key={pageKey}>
          {/* The sign-in page is gone; the address still works for old links
              and bookmarks: the onboarding, with the sign-in dialog open. */}
          {/* The entry address, by its own route rather than the wildcard
              (which answers an undeclared address with NotFoundPage): an
              account goes to its feed, a visitor to the onboarding. While the
              session is unknown it is the feed, whose veil is the boot screen;
              ProtectedRoute sends a visitor on from there. */}
          <Route path="/" element={<Navigate to={authLoading || user ? '/feed' : '/onboarding'} replace />} />
          <Route path="/institution/verify" element={<InstitutionVerification />} />
          <Route path="/zotero/callback" element={<ZoteroCallback />} />
          <Route path="/orcid/callback" element={<OrcidCallback />} />
          <Route path="/login" element={<LoginRedirect />} />
          {/* Signed out, the onboarding is the welcome, and it ends in a
              sign-up: there is no guest feed. Signed in, it is the account's
              own steps, which adopt what the welcome answered. */}
          <Route
            path="/onboarding"
            element={
              authLoading || user ? (
                <ProtectedRoute requireOnboarding={false}>
                  <PageTransition><OnboardingFlow /></PageTransition>
                </ProtectedRoute>
              ) : (
                <PageTransition>
                  <GuestWelcome onSignIn={requestAuthentication} />
                </PageTransition>
              )
            }
          />
          <Route
            path="/feed"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <FeedContainer
                    landmark={{
                      label: 'Paper feed',
                      heading: 'For you',
                    }}
                    onOpenPdf={openPdf}
                    onSaveToList={openSaveModal}
                  />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* The lists, and with an id one list of the account's opened on them. */}
          <Route
            path="/lists/:listId?"
            element={
              <ProtectedRoute>
                <PageTransition overReader={overReader}>
                  <ListsPage key={user?.uid} visits={listVisits} onOpenPdf={openPdf} onEditPaper={(paper, finalFocus, organize) => setSaveModal({ paper, finalFocus, notesOnly: isDesktop() && !organize })} />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* Research was removed while the MVP is trimmed down. Its address
              and the legacy Novedades/Reporte one land on the feed instead of
              the not-found page. */}
          <Route path="/research" element={<Navigate to="/feed" replace />} />
          <Route path="/report" element={<Navigate to="/feed" replace />} />
          <Route
            path="/recent"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <RecentFeedPage
                    onOpenPdf={openPdf}
                    onSaveToList={openSaveModal}
                  />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          <Route
            path="/following"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <FollowingFeedPage
                    onOpenPdf={openPdf}
                    onSaveToList={openSaveModal}
                  />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* A custom feed of the account's, by its id. */}
          <Route
            path="/feeds/:feedId"
            element={
              <ProtectedRoute>
                <PageTransition overReader={overReader}>
                  <CustomFeedPage
                    onOpenPdf={openPdf}
                    onSaveToList={openSaveModal}
                  />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* One search box. Papers, institutions, topics and projects come
              from OpenAlex and OpenAIRE over HTTP. */}
          <Route
            path="/search"
            element={
              <ProtectedRoute>
                <PageTransition overReader={overReader}>
                  <SearchPage navigationType={navigationType} onOpenPdf={openPdf} returnedPaper={returnedPaper} visits={searchVisits} onSaveToList={openSaveModal} searchSlot={searchSlot} />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* The account's own page, seen only by the account: its ORCID
              connection and the publications of its ORCID record. */}
          <Route
            path="/profile"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <ProfilePage key={user?.uid} />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* One route per settings page; the bare address opens the first. */}
          <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
          <Route
            path="/settings/profile"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <SettingsPage page="profile" />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings/discovery"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <SettingsPage page="discovery" />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings/reading"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <SettingsPage page="reading" />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* The papers edited in the Mac app's editor, kept on that Mac; on
              the web this address is an unknown one. */}
          {isDesktop() && (
            <Route
              path="/editor"
              element={
                <ProtectedRoute>
                  <PageTransition>
                    <EditorProjectsPage key={user?.uid} onOpenEditor={openEditor} />
                  </PageTransition>
                </ProtectedRoute>
              }
            />
          )}
          {/* The app's own releases, for a developer the Worker confirmed in Preview.
              The public app sends anyone else home; on the web the address is unknown. */}
          {isDesktop() && (
            <Route
              path="/developer/releases"
              element={canPublishReleases ? (
                <ProtectedRoute>
                  <PageTransition>
                    <DeveloperReleasesPage />
                  </PageTransition>
                </ProtectedRoute>
              ) : <Navigate to="/feed" replace />}
            />
          )}
          {/* The reader's own agents exist only in the Mac app; on the web
              this address is an unknown one. */}
          {isDesktop() && (
            <Route
              path="/settings/agents"
              element={
                <ProtectedRoute>
                  <PageTransition>
                    <SettingsPage page="agents" />
                  </PageTransition>
                </ProtectedRoute>
              }
            />
          )}
          <Route
            path="/settings/notifications"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <SettingsPage page="notifications" />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings/privacy"
            element={
              <ProtectedRoute>
                <PageTransition>
                  <SettingsPage page="privacy" />
                </PageTransition>
              </ProtectedRoute>
            }
          />
          <Route
            path="/settings/following"
            element={
              <ProtectedRoute>
                <PageTransition>
                  {/* Wider than a phone the follows are a dialog over
                      Discovery, which stays mounted as it opens and closes. */}
                  {isPhone ? <FollowingSettingsPage /> : <SettingsPage page="discovery" />}
                </PageTransition>
              </ProtectedRoute>
            }
          />
          {/* What each button and gesture does. Public: a visitor reaches it from
              the welcome, and a signed-in reader from Settings. */}
          <Route
            path="/help"
            element={
              <PageTransition>
                <HelpPage />
              </PageTransition>
            }
          />
          <Route path="/conferences" element={<PageTransition><ConferencePage /></PageTransition>} />
          <Route path="/conferences/:editionId" element={<PageTransition><ConferencePage /></PageTransition>} />
          <Route
            path="/explorer/:type/:id"
            element={
              <PageTransition overReader={overReader}>
                <EntityExplorer
                  onOpenPdf={openPdf}
                  returnedPaper={returnedPaper}
                  visits={explorerVisits}
                  publicationPages={publicationPages}
                  appChrome={showNavbar}
                  publicMode={!user}
                  onAuthRequired={requestAuthentication}
                  onSaveToList={user ? openSaveModal : requestAuthentication}
                />
              </PageTransition>
            }
          />
          <Route
            path="/public/entity/:type/:id"
            element={
              <PageTransition overReader={overReader}>
                <EntityExplorer
                  appChrome={showNavbar}
                  onOpenPdf={openPdf}
                  returnedPaper={returnedPaper}
                  visits={explorerVisits}
                  publicationPages={publicationPages}
                  publicMode={!user}
                  onAuthRequired={requestAuthentication}
                  onSaveToList={user ? openSaveModal : requestAuthentication}
                />
              </PageTransition>
            }
          />
          <Route path="/public/paper/:paperKey" element={<LegacyPaperRedirect />} />
          <Route
            path="/paper/:paperKey"
            element={
              <ReadablePaperRedirect>
                <PageTransition overReader={overReader}>
                  <PublicPaperPage
                    fromReader={overReader}
                    isAuthenticated={Boolean(user)}
                    onAuthRequired={requestAuthentication}
                    onOpenPdf={openPdf}
                    onSaveToList={user ? openSaveModal : requestAuthentication}
                  />
                </PageTransition>
              </ReadablePaperRedirect>
            }
          />
          <Route
            path="/public/list/:shareId"
            element={
              <PageTransition overReader={overReader}>
                <PublicListPage
                  buildPaperPath={getPublicPaperPath}
                  onAuthRequired={requestAuthentication}
                />
              </PageTransition>
            }
          />
          <Route
            path="*"
            element={
              <PageTransition>
                <NotFoundPage />
              </PageTransition>
            }
          />
        </Routes>
      </PageStack>
      </PageTransitionCustomProvider>
      </ToolbarSlotContext.Provider>
      </Suspense>
      </div>

      {user && searchMounted && (
        <Suspense fallback={null}>
          <SearchCommand open={searchOpen} onOpenChange={setSearchOpen} finalFocus={searchOpenerRef} readerPaperId={readerToolbar ? activePaper?.id : undefined} />
        </Suspense>
      )}

      {/* Feed controls must precede reminders so CSS can anchor the stack to them. */}
      <Toaster />
      <NudgeHost />

      <AnimatePresence>
        {authPromptOpen && (
          <AuthPrompt
            reason={authPromptReason}
            restored={authPromptRestored}
            onClose={() => {
              setAuthPromptOpen(false)
              setAuthPromptRestored(false)
              // The next door — a bounce off a protected route opens this
              // without a reason — must not inherit this one's.
              setAuthPromptReason('default')
            }}
          />
        )}
      </AnimatePresence>

      {/* Each overlay suspends on its own: while its chunk downloads (idle
          prefetch usually has it already) nothing flashes, and the rest of
          the screen stays interactive. */}
      {/* The viewer reads the navigation too: it holds under a page opened from it and is
          revealed on the way back (pdf-viewer.tsx). */}
      <PageTransitionCustomProvider value={pageTransitionCustom}>
      <Suspense fallback={null}>
        {pdfOpen && (
          <PDFViewer key={readerIdentity} readerToolbar={readerToolbar} paper={pdfOpen.paper} menu={pdfOpen.menu} initialView={pdfOpen.initialView} onPark={parkPdf} releaseRef={pdfReleaseRef}
            onOrganize={user ? () => openSaveModal(pdfOpen.paper, 'reader') : undefined}
            onReturnToFeed={pdfOpen.fromReference ? () => { void navigate('/feed', { replace: true }) } : undefined} closeRef={pdfCloseRef} onClose={closePdf} />
        )}
      </Suspense>
      </PageTransitionCustomProvider>

      <Suspense fallback={null}>
        {saveModal && (
          <SaveToListModal
            paper={saveModal.paper}
            notesOnly={saveModal.notesOnly}
            surface={saveModal.surface}
            finalFocus={saveModal.finalFocus}
            onClose={() => setSaveModal(null)}
          />
        )}
      </Suspense>
    </AgentSession>
    </SimilarFeedProvider>
    </TitlebarSlotContext>
    </ShellReaderContext>
    </FeedProvider>
  )
}

function UserScopedAppContent() {
  const { user, loading: authLoading } = useAuth()
  // This key exists to isolate per-account state (e507856, "isolate
  // recommendation state"): everything below it is rebuilt when the reader
  // becomes SOMEBODY ELSE. It must not be rebuilt when the account merely
  // becomes KNOWN, which is what keying on `user?.uid || 'signed-out'` did —
  // `user` is null on the first render of every load, so the key flipped once
  // on every signed-in cold load and React destroyed this whole tree,
  // <Routes> included, mid-paint. `utils/account-scope.ts` has the measurement.
  // State adjusted during render, the documented way to derive state from a
  // prop; the key reads `scope` rather than the state so this render already
  // mounts under the right one.
  const [previousScope, setPreviousScope] = useState<ReturnType<typeof nextAccountScope>>(INITIAL_ACCOUNT_SCOPE)
  const scope = nextAccountScope(previousScope, { uid: user?.uid, authLoading })
  if (scope !== previousScope) setPreviousScope(scope)
  // The places this tab's feeds were left on belong to the account that left
  // them: after a sign-out or a switch, every feed opens on its first card.
  useEffect(() => {
    if (scope.generation > 0) feedResumeMemory.clear()
  }, [scope.generation])
  return (
    // Inside the scope above, so an account change that closes Preview still counts as one.
    <PreviewAccessGate>
      <FollowingProvider key={accountScopeKey(scope)}>
        <FollowingUpdatesProvider>
          <EmailNotificationsProvider>
            <CustomFeedsProvider>
              {isDesktop() ? <DesktopNavigationProvider><DesktopPageMenu><AppContent /></DesktopPageMenu></DesktopNavigationProvider> : <AppContent />}
            </CustomFeedsProvider>
          </EmailNotificationsProvider>
        </FollowingUpdatesProvider>
      </FollowingProvider>
    </PreviewAccessGate>
  )
}

function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <LanguageProvider>
          <PrivacyProvider>
            <TooltipProvider>
              <UserScopedAppContent />
            </TooltipProvider>
          </PrivacyProvider>
        </LanguageProvider>
      </AuthProvider>
    </ThemeProvider>
  )
}

export default App
