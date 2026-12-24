// SPA navigation is silent by default: the route remounts, focus falls on
// <body> and nothing tells a screen reader the view changed (WCAG 2.4.2,
// 2.4.3). On every pathname change this sets the tab title, announces the
// new view through a polite live region, and moves focus to #main-content
// so Tab restarts at the content instead of the top of the page.
import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { useCustomFeeds } from '../../hooks/use-custom-feeds.ts'
import { routeTitle, routeLabel } from '../../utils/route-metadata.ts'
import { readOpenedWrite } from '../../utils/agent-open-seed.ts'
import { customFeedIdFromPath } from '../../utils/feed-tabs.ts'
import { liveRoute } from '../pdf/cited-paper-route.ts'

export default function RouteAnnouncer({ waitingForSession = false }: { waitingForSession?: boolean }) {
  const location = useLocation()
  const liveRef = useRef<HTMLSpanElement | null>(null)
  // Last pathname we actually announced, not "is this the first render":
  // React.StrictMode (src/main.tsx) double-invokes this effect on mount
  // against the same component instance, so a first-render flag flips to
  // false on the first invocation and no longer guards the second one. A
  // remembered pathname is stable across that double-invoke because both
  // runs see the same location.pathname.
  const lastAnnouncedPath = useRef<string | null>(null)
  // A custom feed's page is called by the feed's name, so a rename while the
  // page is open re-runs the effect below and retitles the tab.
  const { feeds } = useCustomFeeds()
  const title = routeTitle(location.pathname, feeds)
  // A feed the agent just made can be opened before the feeds listener brings it;
  // its page waits under the name the tool answered (custom-feed-page.tsx), and so does this.
  const label = routeLabel(location.pathname, feeds)
    ?? readOpenedWrite(location.state, 'feed', customFeedIdFromPath(location.pathname) ?? undefined)?.name
    ?? null

  useEffect(() => {
    // At desktop launch /feed can be just a way station. The signed-out
    // visitor should hear Welcome without first hearing a feed they can't see.
    if (waitingForSession && location.pathname === '/feed') {
      // The packaged build opens directly on /feed. Remember that initial
      // entry so a redirect to Welcome still moves focus and announces it.
      lastAnnouncedPath.current ??= location.pathname
      return
    }
    // The title updates on every run, including a same-route re-run caused
    // by a rename, a language toggle or StrictMode's double-invoke.
    if (title) document.title = title

    if (lastAnnouncedPath.current === null) {
      // Initial load: the browser already owns focus, nothing to announce.
      lastAnnouncedPath.current = location.pathname
      return
    }
    if (lastAnnouncedPath.current === location.pathname) {
      // Same route as last time we announced (StrictMode's second
      // invocation, or a language toggle): title above is enough.
      return
    }
    lastAnnouncedPath.current = location.pathname
    if (liveRef.current) liveRef.current.textContent = label || ''
    // Back to the entry the Mac app's reader was opened over uncovers that reader (pdf-viewer.tsx),
    // which puts focus back on what was pressed in it, or in its citation tray: already, in a commit
    // before this one, or once it wakes, when the page over it has slid off (`data-uncovering`). Focus
    // stays, or is left for the reader. The entry is named as the reader names it, from history,
    // where the first entry has no key.
    const focused = document.activeElement
    // Search may already have focused its field in the page or in the desktop title bar.
    if (location.pathname === '/search' && focused?.matches(':is(#main-content, .dt-field) input.search-input')) return
    const reader = focused?.closest<HTMLElement>('.pdf-overlay[data-open]')
      ?? (focused?.closest('.ft-tray[data-open], .navbar-reader-slot') ? document.querySelector<HTMLElement>('.pdf-overlay[data-open]') : null)
      ?? document.querySelector<HTMLElement>('.pdf-overlay[data-uncovering]')
    if (reader && reader.dataset.openedOver === liveRoute().key) return
    document.getElementById('main-content')?.focus({ preventScroll: true })
  }, [location.pathname, title, label, waitingForSession])

  // Rendered persistently and empty: live regions only announce content
  // *changes*, so the node must exist before the first navigation.
  return <span ref={liveRef} className="visually-hidden" role="status" aria-live="polite" />
}
