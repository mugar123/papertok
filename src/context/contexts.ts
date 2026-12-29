import type { FeedContextValue } from './feed-context.tsx';
import type { EmailNotificationsContextValue } from './email-notifications-context.tsx';
import type { FollowingUpdatesContextValue } from './following-updates-context.tsx';
import type { FollowingContextValue } from './following-context.tsx';
import type { LanguageContextValue } from './language-context.tsx';
import type { ThemeContextValue } from './theme-context.tsx';
import type { AnalyticsContextValue } from './privacy-context.tsx';
import type { AuthContextValue } from './auth-context.tsx';
import type { SimilarFeedContextValue, SimilarFeedStateValue } from './similar-feed-context.tsx';

import { createContext } from 'react';

/**
 * Every React context object in the app, and nothing else.
 *
 * A context is matched by object identity, not by name: `useContext` only finds
 * a provider that pushed *the same object* `createContext` returned. Vite
 * re-evaluates a module whenever Fast Refresh invalidates it, so a
 * `createContext()` call that sits next to its provider component is re-run on
 * every edit and mints a *new* context object. Importers that were not
 * re-fetched in the same pass keep the previous one and their `useContext`
 * silently reads the default value — a correctly nested provider then throws
 * "must be used within a ...Provider", the first render of the whole app is
 * thrown away, and a real crash hides behind the error boundary that catches it.
 *
 * This module declares no components, so Fast Refresh never treats it as a
 * refresh boundary and editing a provider cannot re-create the context its
 * consumers are already holding. Production bundles each module exactly once
 * and never had the problem, which is why it only ever showed up in dev.
 *
 * Keep this file free of components and of anything that changes often.
 */
export const AnalyticsContext = createContext<AnalyticsContextValue | null>(null);
export const AuthContext = createContext<AuthContextValue | null>(null);
export const EmailNotificationsContext = createContext<EmailNotificationsContextValue | null>(null);
export const FeedContext = createContext<FeedContextValue | null>(null);
export const FollowingContext = createContext<FollowingContextValue | null>(null);
export const FollowingUpdatesContext = createContext<FollowingUpdatesContextValue | null>(null);
export const LanguageContext = createContext<LanguageContextValue | null>(null);
export const SimilarFeedContext = createContext<SimilarFeedContextValue | null>(null);
// Apart from SimilarFeedContext, so the cards that only open the feed do not
// render again each time its counter moves.
export const SimilarFeedStateContext = createContext<SimilarFeedStateValue | null>(null);
export const ThemeContext = createContext<ThemeContextValue | null>(null);
/** The Mac app toolbar's trailing slot (navbar.tsx), where a page puts its own items; null in a browser. */
export const ToolbarSlotContext = createContext<HTMLElement | null>(null);
/** The Mac app title bar's place for the Back of the citation graph and of its papers (desktop-titlebar.tsx); null without that bar. */
export const TitlebarSlotContext = createContext<HTMLElement | null>(null);
// A citation map and its detail card yield their place and the title bar's Back to the Mac reader.
export const ShellReaderContext = createContext(false);
// Portals belonging to a paused route must remain closed over the next page.
export const PausedRouteContext = createContext(false);
/** Tells the Mac app that `holder` has a paper or a citation map open on this page (use-kept-routes.ts); null on the web. */
export const KeepPageContext = createContext<((holder: string, open: boolean) => void) | null>(null);
