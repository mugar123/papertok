import type { Icon } from '@phosphor-icons/react/lib';
import { Bell } from '@phosphor-icons/react/dist/csr/Bell';
import { Compass } from '@phosphor-icons/react/dist/csr/Compass';
import { Question } from '@phosphor-icons/react/dist/csr/Question';
import { ShieldCheck } from '@phosphor-icons/react/dist/csr/ShieldCheck';
import { Sparkle } from '@phosphor-icons/react/dist/csr/Sparkle';
import { TerminalWindow } from '@phosphor-icons/react/dist/csr/TerminalWindow';
import { UserCircle } from '@phosphor-icons/react/dist/csr/UserCircle';
import { isDesktop } from '../../services/desktop.ts';

export interface SettingsPageEntry { slug: string; label: string; summary: string; Icon: Icon; to?: string }

/** Help's entry, which the Help page names as the one it is on. */
export const HELP_PAGE: SettingsPageEntry = { slug: 'help', label: 'Help', summary: 'What each button and gesture does', Icon: Question, to: '/help' };

/**
 * The settings pages, one route each: a page carries one subject, so there is
 * no scroll position to track and nothing to spy on. Order is the rail's.
 * Help is the last entry but not a settings page: `to` sends it to /help,
 * which a visitor without an account can open too, and which draws this same
 * rail for a signed-in reader.
 */
/**
 * Whether `pathname` is the Follows dialog's route. Wider than a phone it
 * opens over Discovery (app.tsx), which stays the page the rail marks.
 */
export const isFollowsPath = (pathname: string) => pathname.replace(/\/+$/, '') === '/settings/following';

export const SETTINGS_PAGES: readonly SettingsPageEntry[] = [
  { slug: 'profile', label: 'Account', summary: 'Sign-in, university, delete account', Icon: UserCircle },
  { slug: 'discovery', label: 'Discovery', summary: 'Follows, feeds and interests', Icon: Compass },
  { slug: 'reading', label: 'Reading & AI', summary: isDesktop() ? 'AI level and reader preferences' : 'AI level, the reader and your AI summaries', Icon: Sparkle },
  // The reader's own agent runs only in the Mac app; on the web the page does not exist.
  ...(isDesktop() ? [{ slug: 'agents', label: 'Agents', summary: 'Your own agents, their usage and what they may do', Icon: TerminalWindow }] : []),
  { slug: 'notifications', label: 'Notifications', summary: 'Email updates while PaperTok is closed', Icon: Bell },
  { slug: 'privacy', label: 'Privacy', summary: 'Usage analytics and author statistics', Icon: ShieldCheck },
  HELP_PAGE,
];

export const settingsPageHref = (entry: SettingsPageEntry) => entry.to ?? `/settings/${entry.slug}`;

/** The page `pathname` is on, Discovery under the Follows dialog; none off these pages. */
export function settingsPageAt(pathname: string) {
  const path = isFollowsPath(pathname) ? '/settings/discovery' : pathname.replace(/\/+$/, '');
  return SETTINGS_PAGES.find(entry => settingsPageHref(entry) === path);
}

/** The route a settings page is keyed as in the Mac app (app.tsx): its own, or Discovery's under Follows. */
export function settingsRouteKey(pathname: string) {
  const page = settingsPageAt(pathname);
  return page ? settingsPageHref(page) : pathname;
}
