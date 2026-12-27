// Static route names for the SPA chrome. Two consumers: document.title
// (only for routes that do not title themselves) and the route-change
// announcement for screen readers (all mapped routes).

import { matchRoutes } from 'react-router-dom'
import { findConferenceEdition } from '../data/conferences.ts'
import { isDesktop } from '../services/desktop.ts'
import { isConferencePath } from './conference-calendar.ts'
import { customFeedIdFromPath } from './feed-tabs.ts'

const LABELS: Record<string, string> = {
  '/feed': 'For you',
  '/recent': 'Most recent',
  '/lists': 'My lists',
  '/lists/__favorites__': 'Favorites',
  '/lists/__read_later__': 'Read later',
  '/lists/__read__': 'Reading history',
  '/editor': 'Editor',
  '/profile': 'My profile',
  '/following': 'Following',
  '/search': 'Search',
  '/help': 'Help',
  // Each settings page titles itself "<page> · Settings" (settings-page.tsx),
  // so the announcement calls the page what the page calls itself.
  '/settings': 'Settings',
  '/settings/profile': 'Account · Settings',
  '/settings/discovery': 'Discovery · Settings',
  '/settings/reading': 'Reading & AI · Settings',
  '/settings/agents': 'Agents · Settings',
  '/settings/notifications': 'Notifications · Settings',
  '/settings/privacy': 'Privacy · Settings',
  '/settings/following': 'Follows · Settings',
  '/login': 'Sign in',
  '/onboarding': 'Welcome',
  '/institution/verify': 'Verify your university email',
  '/zotero/callback': 'Connect Zotero',
  '/orcid/callback': 'Connect ORCID',
  '/developer/releases': 'Releases',
}

// These set document.title on their own (the SettingsPage pages); the
// announcer still announces them.
const SELF_TITLED = new Set([
  '/settings',
  '/settings/profile',
  '/settings/discovery',
  '/settings/reading',
  '/settings/agents',
  '/settings/notifications',
  '/settings/privacy',
  '/developer/releases',
])

function normalize(pathname: string) {
  return pathname === '/' ? '/' : pathname.replace(/\/+$/, '')
}

type NamedFeed = { id: string; name: string }

// One list of the account's, opened on the lists page (`/lists/:listId`).
const OWN_LIST_PATH = /^\/lists\/[^/]+$/

/**
 * The page an address belongs to, as the key of the routes: addresses with
 * one key keep one mounted page and move inside it without a page transition.
 * The desktop sidebar links to each list by its own address. Opening a
 * folder within the index uses the index's address and keeps its position.
 */
export function routePageKey(pathname: string, readerVisit?: string, fromAgent = false) {
  // A chat link can point to the paper or feed underneath its own reader.
  // Its page must leave separately for Back to reveal the parked session.
  if (readerVisit && (fromAgent || OWN_LIST_PATH.test(normalize(pathname)))) return `${normalize(pathname)}:${readerVisit}`
  if (pathname.startsWith('/settings/')) return '/settings'
  if (pathname.startsWith('/lists/')) {
    const path = normalize(pathname)
    return isDesktop() ? path : '/lists'
  }
  return pathname
}

/**
 * A custom feed's page is called by the feed's name; an id the reader has no
 * feed for has none. A custom list opens as My lists because the page only
 * learns the folder's name after the route is announced.
 */
export function routeLabel(pathname: string, feeds: readonly NamedFeed[] = []) {
  const normalized = normalize(pathname)
  if (OWN_LIST_PATH.test(normalized)) return LABELS[routePageKey(normalized)] ?? LABELS['/lists']
  if (isConferencePath(normalized)) {
    const id = matchRoutes([{ path: '/conferences/:editionId' }], normalized)?.[0]?.params.editionId
    return id ? findConferenceEdition(id)?.name ?? 'Conference not found' : 'Conference calendar'
  }
  const feedId = customFeedIdFromPath(normalized)
  if (feedId !== null) return feeds.find(feed => feed.id === feedId)?.name ?? null
  return LABELS[normalized] || null
}

export function routeTitle(pathname: string, feeds: readonly NamedFeed[] = []) {
  const normalized = normalize(pathname)
  if (SELF_TITLED.has(normalized)) return null
  // A feed this account's list does not name yet is "Your feed", as on its
  // page: no title would keep the one before, another account's after a switch.
  const label = routeLabel(normalized, feeds) ?? (customFeedIdFromPath(normalized) === null ? null : 'Your feed')
  return label ? `${label} | PaperTok` : null
}
