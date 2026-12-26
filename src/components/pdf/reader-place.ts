import { isVerifiedFollowId } from '../../utils/following.ts';
import { readerContent } from './reader-content.ts';
import { ANCHOR_INSET, blocksIn, firstBelow, layOutAround } from './article-groups.ts';
/**
 * The agent's chat as it was when a link in it took the window elsewhere: the chat shown and its
 * project, how far its log was scrolled and which of the log's controls was pressed. The control
 * is named by what it says and its turn among the log's controls saying the same, so one that
 * appears before it while the reader is away (an answer still being written) does not displace it.
 */
export interface ChatPlace { id: string; project: string; top: number; control: { name: string; nth: number } | null }

export type ReaderBylineGroup = 'authors' | 'institutions' | 'affiliations';

/**
 * On Back, find an institution by its ID, since more links can appear above it.
 * Other links are counted within the header or body. Older entries without
 * `headerLink` count from the start of the article. A link outside the article has
 * index -1. When it came from the agent's chat, reopen that panel too. `read` is the passage at the
 * top of the view and where it stood: a text mounted again has only estimated heights above it, so
 * `top` alone lands on another passage of a long paper.
 */
export interface ReaderPlace { paper: string; top: number; read?: { passage: string; offset: number }; link: number; chat?: ChatPlace; byline?: ReaderBylineGroup[]; headerLink?: boolean; institution?: string }

const position = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const bylineGroup = (value: unknown): value is ReaderBylineGroup => value === 'authors' || value === 'institutions' || value === 'affiliations';

/** Exiting bylines no longer own a focus position; a reader parked outside the article still does. */
export function readerLinks(root: Element, headerLink?: boolean): HTMLAnchorElement[] {
  const selector = headerLink === undefined ? 'a' : headerLink ? '.ft-head a' : 'a:not(.ft-head a)';
  return [...root.querySelectorAll<HTMLAnchorElement>(selector)].filter(link => {
    const hidden = link.closest('[inert], [aria-hidden="true"]');
    return !hidden || !root.contains(hidden);
  });
}

function institutionId(link?: HTMLAnchorElement) {
  return link?.pathname.match(/^\/explorer\/institution\/([^/]+)$/)?.[1];
}

export function readerLinkAt(root: Element, place: ReaderPlace) {
  const links = readerLinks(root, place.headerLink);
  const id = place.institution;
  return id ? links.find(link => institutionId(link) === id || link.dataset.readerRor === id) : links[place.link];
}

/**
 * Back puts focus on the link that was pressed, and can put a link under a pointer nobody moved.
 * Neither asks for that link's preview, which would open by itself over the names around it: the
 * previews of `root` wait until the pointer moves or focus leaves the link.
 */
export function holdPreviews(root: HTMLElement) {
  root.dataset.previewsHeld = '';
  const release = () => {
    delete root.dataset.previewsHeld;
    window.removeEventListener('mousemove', release, true);
    root.removeEventListener('focusout', release);
  };
  window.addEventListener('mousemove', release, true);
  root.addEventListener('focusout', release);
  return release;
}

export const previewsHeld = (link?: Element | null) => Boolean(link?.closest('[data-previews-held]'));

/**
 * Notes the reader's place on the history entry the reader sits on, so Back reopens the paper at
 * that place: full-text-article.tsx restores the text, pdf-viewer.tsx and agent-panel.tsx the chat.
 * `scroll` is the text's scroller, or null for a paper shown without its text. Answers the
 * navigation state for the page being opened: that it comes from the reader, and the history
 * entry the reader is on (`readerEntry`, below).
 */
export function saveReaderPlace(scroll: Element | null, paperId: string, link: number, chat?: ChatPlace): { fromReader: true; readerEntry?: number } {
  const state: unknown = window.history.state;
  const entry = state && typeof state === 'object' && 'idx' in state ? state.idx : undefined;
  const content = scroll && readerContent(scroll);
  const groups = content ? [...content.querySelectorAll('[data-reader-byline]')] : [];
  const byline = groups.filter(group => group.querySelector('[aria-expanded="true"]'))
    .map(group => group.getAttribute('data-reader-byline')).filter(bylineGroup);
  // A verified institution can add a link above the body while the reader is away.
  const header = link >= 0 && content?.querySelector('.ft-head');
  const links = header ? readerLinks(header) : [];
  const count = links.length;
  const institution = institutionId(links[link]);
  const read = scroll instanceof HTMLElement ? passageRead(scroll) : null;
  const place = {
    entry, paper: paperId, top: scroll?.scrollTop ?? 0,
    ...(read ? { read } : {}),
    link: link < count ? link : link - count,
    ...(header ? { headerLink: link < count } : {}),
    ...(institution ? { institution } : {}),
    ...(chat ? { chat } : {}),
    ...(groups.length ? { byline } : {}),
  };
  window.history.replaceState({ ...(state && typeof state === 'object' ? state : {}), readerPlace: place }, '');
  return { fromReader: true, ...(position(entry) ? { readerEntry: entry } : {}) };
}

/**
 * The place noted for `paperId` on the history entry `state` belongs to, or null. The app's own
 * entries are copies of the one under them (desktop-navigation.ts), so a place is read only on
 * the entry it was written to. History state outlives the code that wrote it: a malformed place
 * is no place, and a malformed chat is left out.
 */
export function readerPlace(state: unknown, paperId: string): ReaderPlace | null {
  if (!state || typeof state !== 'object') return null;
  const { idx, readerPlace: place } = state as { idx?: unknown; readerPlace?: unknown };
  if (!place || typeof place !== 'object') return null;
  const { entry, paper, top, read, link, chat, byline, headerLink, institution } = place as Record<string, unknown>;
  if (entry !== idx || paper !== paperId || !position(top) || !position(link)) return null;
  const { passage, offset } = read && typeof read === 'object' ? read as Record<string, unknown> : {};
  const { id, project, top: chatTop, control } = chat && typeof chat === 'object' ? chat as Record<string, unknown> : {};
  const { name, nth } = control && typeof control === 'object' ? control as Record<string, unknown> : {};
  return {
    paper: paperId,
    top,
    ...(typeof passage === 'string' && position(offset) ? { read: { passage, offset } } : {}),
    link,
    ...(typeof headerLink === 'boolean' && link >= 0 ? { headerLink } : {}),
    ...(headerLink === true && link >= 0 && typeof institution === 'string' && isVerifiedFollowId('institution', institution)
      ? { institution } : {}),
    ...(Array.isArray(byline) && byline.length <= 3 && byline.every(bylineGroup) ? { byline: [...new Set(byline)] } : {}),
    ...(typeof id === 'string' && typeof project === 'string' && position(chatTop)
      ? { chat: { id, project, top: chatTop, control: typeof name === 'string' && position(nth) ? { name, nth } : null } } : {}),
  };
}

// What a place is kept by: the passages, and the notes and references after them, which are none.
const PLACES = '[data-passage], :is(.ft-notes, .ft-references) li[id]';
const placeName = (element: HTMLElement) => element.dataset.passage ?? element.id;

/** The passage, note or reference at the top of `root`, and how far below that top it starts; null at the start of the text. */
function passageRead(root: HTMLElement) {
  if (root.scrollTop <= 0) return null;
  const all = blocksIn(readerContent(root), PLACES);
  const { top } = root.getBoundingClientRect();
  const read = all[firstBelow(all, top + ANCHOR_INSET)];
  return read ? { passage: placeName(read), offset: read.getBoundingClientRect().top - top } : null;
}

/** Puts a text mounted again back at `place`: its distance from the top, then the passage read there, if it is still in the text. */
export function scrollToPlace(scroll: Element, { top, read }: ReaderPlace) {
  scroll.scrollTop = top;
  if (!read) return;
  const element = blocksIn(readerContent(scroll), PLACES).find(each => placeName(each) === read.passage);
  if (!element) return;
  layOutAround(element, scroll.clientHeight);
  scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - read.offset;
}

// What can be pressed in the chat's log, and what each one says: its accessible name, else its text.
const CHAT_CONTROLS = 'a, button';
const controlName = (control: Element) => control.getAttribute('aria-label') ?? control.textContent ?? '';
const controlsNamed = (log: Element, name: string) => [...log.querySelectorAll<HTMLElement>(CHAT_CONTROLS)].filter(control => controlName(control) === name);

/** The place of `chat` as `pressed`, a link or a button of its `log`, takes the window elsewhere. */
export function chatPlace(log: Element | null, chat: Pick<ChatPlace, 'id' | 'project'>, pressed: HTMLElement): ChatPlace {
  const name = controlName(pressed);
  const nth = log ? controlsNamed(log, name).indexOf(pressed) : -1;
  return { id: chat.id, project: chat.project, top: log?.scrollTop ?? 0, control: nth < 0 ? null : { name, nth } };
}

/** The control of `log` that was pressed when the chat was left, or null when the log no longer has it. */
export function chatControl(log: Element, control: ChatPlace['control']): HTMLElement | null {
  return control ? controlsNamed(log, control.name)[control.nth] ?? null : null;
}

/**
 * The history entry of the reader a page was opened from, by a link in the Mac app's reader that
 * noted its place (`saveReaderPlace` answers this navigation `state`), or null. The entries a
 * page adds over itself copy its state, so this stays true on them
 * (hooks/use-reader-return.ts goes back to it).
 */
export function readerEntry(state: unknown): number | null {
  if (!state || typeof state !== 'object') return null;
  const { fromReader, readerEntry: entry } = state as { fromReader?: unknown; readerEntry?: unknown };
  return fromReader === true && position(entry) ? entry : null;
}
