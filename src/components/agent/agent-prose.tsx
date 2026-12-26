import type { MouseEvent, ReactNode, RefObject } from 'react';
import { Component, memo, useId, useMemo, useState } from 'react';
import { Bank } from '@phosphor-icons/react/dist/csr/Bank';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { Stack } from '@phosphor-icons/react/dist/csr/Stack';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useAuthorPortrait } from '../../hooks/use-author-portrait.ts';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import ProfilePhoto from '../profile/profile-photo.tsx';
import ScientificText from '../scientific-text.ts';
import { openExternalUrl } from '../../services/desktop-links.ts';
import type { AgentLink } from '../../utils/agent-links.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import type { MarkdownBlock, MarkdownInline } from '../../utils/agent-markdown.ts';
import { inlineText, parseAgentMarkdown } from '../../utils/agent-markdown.ts';
import { nameInitials } from '../../utils/name-initials.ts';
import { DEFAULT_PUBLIC_ORIGIN } from '../../utils/public-navigation.ts';
import { ActivityIcon } from './orbui/activity-icon.tsx';
import { useStreamingInk } from './use-streaming-ink.ts';
import { useSmoothText } from './use-smooth-text.ts';
import type { AgentPaperFacts } from '../../models/agent-thread.ts';

type EntityLink = Exclude<AgentLink, { kind: 'external' }>;

const ENTITY = {
  paper: { name: 'Paper', Icon: FileText },
  list: { name: 'List', Icon: Folder },
  'shared-list': { name: 'Shared list', Icon: Folder },
  feed: { name: 'Feed', Icon: Stack },
  author: { name: 'Author', Icon: User },
  institution: { name: 'Institution', Icon: Bank },
  topic: { name: 'Topic', Icon: Lightbulb },
  concept: { name: 'Concept', Icon: Lightbulb },
  source: { name: 'Journal', Icon: BookOpenText },
  project: { name: 'Project', Icon: Briefcase },
};

export interface ProseLinks {
  /** The field ink of the papers the tools returned, by paper key (agent-tools.ts). */
  accents: Map<string, string>;
  /** Authors, year and citations the tools returned, by paper key. */
  papers?: Map<string, AgentPaperFacts>;
  /** The paper link being opened, by key. */
  opening: string | null;
  /** The lists and feeds the reader undid, as `list:<id>` and `feed:<id>` (agent-tools.ts): their names are no longer links. */
  removed: Set<string>;
  /** `from` is the link pressed: the reader returns to it (pdf/reader-place.ts). */
  onOpen: (link: EntityLink, from: HTMLElement) => void;
  /** The pointer or the keyboard reached a link: its page can be read ahead. */
  onIntent?: (link: EntityLink) => void;
}

interface Drawing extends ProseLinks {
  /** Receipts already visible in this answer. */
  writes?: AgentWrite[];
  /** The answer is still arriving. */
  streaming: boolean;
  /** Entity links before this one in the answer were on screen when it was first drawn. */
  seen: number;
  count: { links: number };
}

function entityLinks(blocks: MarkdownBlock[]): number {
  const inInlines = (children: MarkdownInline[]): number => children.reduce((sum, item) => (
    item.t === 'link' ? sum + (item.link.kind === 'external' ? 0 : 1) : item.t === 'strong' || item.t === 'em' ? sum + inInlines(item.children) : sum
  ), 0);
  return blocks.reduce((sum, block) => (
    block.t === 'list' ? sum + block.items.reduce((inner, item) => inner + entityLinks(item), 0)
      : block.t === 'code' ? sum : sum + inInlines(block.children)
  ), 0);
}

const linkPresses = new WeakMap<HTMLAnchorElement, { x: number; y: number }>();

function selectLinkText(event: MouseEvent<HTMLAnchorElement>) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const anchor = event.currentTarget;
  linkPresses.set(anchor, { x: event.clientX, y: event.clientY });
  const href = anchor.getAttribute('href');
  if (href === null) return;
  // WebKit starts a link drag on mouse down even with draggable=false. Let it start a text selection.
  anchor.removeAttribute('href');
  window.setTimeout(() => { if (!anchor.hasAttribute('href')) anchor.setAttribute('href', href); }, 0);
}

function selectedLinkText(event: MouseEvent<HTMLAnchorElement>) {
  const anchor = event.currentTarget;
  const press = linkPresses.get(anchor);
  linkPresses.delete(anchor);
  if (!event.detail || !press || (press.x === event.clientX && press.y === event.clientY)) return false;
  const selection = anchor.ownerDocument.getSelection();
  return selection && !selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(anchor);
}

// A chat link can use an existing photo, but cannot start a profile lookup.
function AuthorMark({ id, title }: { id: string; title: string }) {
  const { portrait } = useAuthorPortrait({ id, display_name: title }, false, 32);
  return <>
    <span className="profile-initials">{nameInitials(title) || <User size={18} />}</span>
    <ProfilePhoto src={portrait?.imageUrl} title={portrait?.credit} />
  </>;
}

/** A whole-row target. Keep the subtitle outside the control's accessible
 * name so a count or status changing cannot invalidate its return target. */
function ResultRow({ link, title, detail, detailId, busy, live, accent, children }: {
  link: EntityLink; title: string; detail?: ReactNode; detailId?: string; busy?: boolean;
  live?: boolean; accent?: string; children: ReactNode;
}) {
  const { name, Icon } = ENTITY[link.kind];
  return <span className="ag-result" data-live={live ? '' : undefined} style={accent ? { '--area-accent': accent } : undefined}>
    <span className="ag-link-mark profile-photo-slot" aria-hidden="true">
      {link.kind === 'author' ? <AuthorMark id={link.id} title={title} />
        : link.kind === 'institution' || link.kind === 'source'
          ? <ProfileMark type={link.kind === 'source' ? 'journal' : 'institution'} id={link.id} size={32} cachedOnly />
          : <Icon size={18} />}
    </span>
    <span className="ag-link-title">
      {children}
      <span className="ag-link-detail" id={detailId} aria-hidden={!detailId || undefined}>{detail || name}</span>
    </span>
    <ActivityIcon busy={Boolean(busy)}><CaretRight className="ag-link-caret" size={13} /></ActivityIcon>
  </span>;
}

function EntityLinkView({ link, title, inline, live, drawing, detail }: {
  link: EntityLink; title: string; inline: boolean; live: boolean; drawing: Drawing; detail?: string;
}) {
  const { name } = ENTITY[link.kind];
  const description = useId();
  const accent = link.kind === 'paper' ? drawing.accents.get(link.key) : undefined;
  const busy = link.kind === 'paper' && drawing.opening === link.key;
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!busy && !selectedLinkText(event)) drawing.onOpen(link, event.currentTarget);
  };
  if (link.kind !== 'paper' && drawing.removed.has(`${link.kind}:${link.id}`)) {
    return (
      <span className="ag-link ag-link-inline" data-kind={link.kind} data-removed="">
        <span className="ag-link-title"><ScientificText>{title}</ScientificText></span>
        <span className="visually-hidden"> (removed)</span>
      </span>
    );
  }
  const anchor = (
    <a
      className={inline ? 'ag-link ag-link-inline' : 'ag-link'}
      href={`${DEFAULT_PUBLIC_ORIGIN}${link.path}`}
      draggable={false}
      onMouseDown={selectLinkText}
      aria-label={`${name}: ${title}`}
      aria-describedby={detail ? description : undefined}
      aria-busy={busy || undefined}
      data-kind={link.kind}
      data-live={inline && live ? '' : undefined}
      style={inline && accent ? { '--area-accent': accent } : undefined}
      onClick={open}
      onPointerEnter={() => drawing.onIntent?.(link)}
      onFocus={() => drawing.onIntent?.(link)}
    >
      <ScientificText>{title}</ScientificText>
    </a>
  );
  return inline ? anchor : (
    <ResultRow link={link} title={title} detail={detail} detailId={detail ? description : undefined} busy={busy} live={live} accent={accent}>
      {anchor}
    </ResultRow>
  );
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      className="ag-ext"
      href={href}
      draggable={false}
      onMouseDown={selectLinkText}
      target="_blank"
      rel="noopener noreferrer"
      aria-description="Opens in your browser"
      onClick={(event) => {
        event.preventDefault();
        if (!selectedLinkText(event)) openExternalUrl(href);
      }}
    >
      {children}
      <ExternalLinkIcon size={13} aria-hidden="true" />
    </a>
  );
}

function entity(item: Extract<MarkdownInline, { t: 'link' }>, key: number, inline: boolean, drawing: Drawing, detail?: string) {
  if (item.link.kind === 'external') return <ExternalLink key={key} href={item.link.href}>{inlines(item.children, drawing)}</ExternalLink>;
  const index = drawing.count.links;
  drawing.count.links += 1;
  return <EntityLinkView key={key} link={item.link} title={inlineText(item.children)} inline={inline} live={index >= drawing.seen} drawing={drawing} detail={detail} />;
}

function Code({ text, block = false }: { text: string; block?: boolean }) {
  const menu = useDesktopMenu();
  const actions = menu('Code actions', () => <ContextMenuCopy value={text}>Copy code</ContextMenuCopy>);
  return block
    ? <pre tabIndex={0} {...actions}><code>{text}</code></pre>
    : <code {...actions} tabIndex={actions ? 0 : undefined}>{text}</code>;
}

function inlines(children: MarkdownInline[], drawing: Drawing): ReactNode[] {
  return children.map((item, key) => {
    switch (item.t) {
      case 'text': return <Words key={key} text={item.text} />;
      case 'pending': return <span key={key} data-pending=""><Words text={item.text} /></span>;
      case 'strong': return <strong key={key}>{inlines(item.children, drawing)}</strong>;
      case 'em': return <em key={key}>{inlines(item.children, drawing)}</em>;
      case 'code': return <Code key={key} text={item.text} />;
      case 'link': return entity(item, key, true, drawing);
    }
  });
}

/**
 * A run of the answer's words. The formula renderer sets them without the
 * space at either end, which is what separates them from a link or a bold
 * word beside them, so that space is put back.
 */
function Words({ text }: { text: string }) {
  if (!text.trim()) return ' ';
  return <>{/^\s/.test(text) ? ' ' : null}<ScientificText>{text}</ScientificText>{/\s$/.test(text) ? ' ' : null}</>;
}

type Result = { pending: string } | { item: Extract<MarkdownInline, { t: 'link' }>; detail?: string };

// Keep links *in* sentences inline. A link on its own or after its type
// label ("**List:** [title](…)") gets one row, even outside a Markdown list.
function result(children: MarkdownInline[], arriving: boolean): Result | null {
  const first = children[0];
  if (children.length === 1 && (first.t === 'strong' || first.t === 'em')) return result(first.children, arriving);
  const index = children.findIndex(item => item.t === 'link' || item.t === 'pending');
  if (index === -1) {
    if (!arriving || !children.length || children.at(-1)?.t !== 'text') return null;
    const match = /^(?:(list|shared list|feed|paper|author|institution|project|journal|topic|concept):\s*)?\[([^\]]*)\]?$/i.exec(inlineText(children));
    return match ? { pending: match[2] } : null;
  }
  const candidate = children[index];
  const prefix = inlineText(children.slice(0, index)).trim().toLowerCase();
  if (candidate.t === 'pending') {
    return !prefix || Object.values(ENTITY).some(entry => entry.name.toLowerCase() + ':' === prefix)
      ? { pending: candidate.text } : null;
  }
  if (candidate.t !== 'link' || candidate.link.kind === 'external') return null;
  const kind = candidate.link.kind;
  if (prefix && prefix !== ENTITY[kind].name.toLowerCase() + ':' && !(kind === 'shared-list' && prefix === 'list:')) return null;
  const suffix = inlineText(children.slice(index + 1)).trim();
  if (!suffix || suffix === '.') return { item: candidate };
  if (kind === 'list' && /^\.?\s*It['’]s private\.?$/i.test(suffix)) return { item: candidate, detail: 'Private list' };
  return null;
}

function row(entry: Result, key: number, drawing: Drawing) {
  if ('pending' in entry) return (
    <span key={key} className="ag-result" data-pending="" aria-busy="true">
      <span className="ag-link-mark" aria-hidden="true"><ActivityIcon busy /></span>
      <span className="ag-link-title">{entry.pending}<span className="ag-link-detail" aria-hidden="true" /></span>
    </span>
  );
  // Keep the actionable receipt, including Undo. Never suppress commentary
  // or a different title that happens to use its URL.
  if (entry.item.link.kind !== 'external') {
    const path = entry.item.link.path;
    if (drawing.writes?.some(write => write.path === path && write.name === inlineText(entry.item.children) && (!entry.detail || write.created))) return null;
  }
  return entity(entry.item, key, false, drawing, entry.detail);
}

type PaperEntry = { item: Extract<MarkdownInline, { t: 'link' }>; rest: MarkdownInline[] };

// A paper that opens its line, with or without words after it: "[title](…): why it matters".
function paperEntry(item: MarkdownBlock[]): PaperEntry | null {
  const first = item[0];
  if (item.length !== 1 || first.t !== 'p') return null;
  const [head, ...rest] = first.children;
  const link = head?.t === 'strong' && head.children.length === 1 ? head.children[0] : head;
  if (link?.t !== 'link' || link.link.kind !== 'paper') return null;
  if (rest[0]?.t === 'text') {
    const text = rest[0].text.replace(/^\s*[—–:,.-]?\s*/, '');
    return { item: link, rest: text ? [{ t: 'text', text }, ...rest.slice(1)] : rest.slice(1) };
  }
  return { item: link, rest };
}

const surname = (name: string) => name.trim().split(/\s+/).slice(1).filter(word => !/^[A-Z]\.$/.test(word)).join(' ') || name;
const shortAuthors = (names: string[]) => (names.length > 2 ? `${names.slice(0, 2).map(surname).join(', ')} et al.` : names.map(surname).join(', '));

/** Papers an answer recommends: one frame, a rule between them, and what the answer says of each. */
function PaperRows({ items, ordered, first, drawing, pending }: { items: (PaperEntry | null)[]; ordered: boolean; first: number; drawing: Drawing; pending: string | null }) {
  const List = ordered ? 'ol' : 'ul';
  return (
    <List className="ag-papers" start={ordered ? first : undefined}>
      {items.map((entry, index) => {
        if (!entry) return pending === null ? null : <li key={index} data-pending=""><span className="ag-papers-mark" aria-hidden="true">{ordered ? first + index : <FileText size={15} />}</span><span className="ag-papers-title">{pending || '\u00a0'}</span></li>;
        const { link } = entry.item;
        if (link.kind !== 'paper') return null;
        const meta = drawing.papers?.get(link.key);
        const accent = drawing.accents.get(link.key);
        const title = inlineText(entry.item.children);
        const busy = drawing.opening === link.key;
        return (
          <li key={index} style={accent ? { '--area-accent': accent } : undefined}>
            <span className="ag-papers-mark" aria-hidden="true">{ordered ? first + index : <FileText size={15} />}</span>
            <a className="ag-papers-title" href={`${DEFAULT_PUBLIC_ORIGIN}${link.path}`} draggable={false} onMouseDown={selectLinkText} aria-label={`Paper: ${title}`} aria-busy={busy || undefined}
              onPointerEnter={() => drawing.onIntent?.(link)} onFocus={() => drawing.onIntent?.(link)}
              onClick={(event) => {
                if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                if (!busy && !selectedLinkText(event)) drawing.onOpen(link, event.currentTarget);
              }}><ScientificText>{title}</ScientificText></a>
            {meta && <span className="ag-papers-meta">{meta.authors?.length ? <span>{shortAuthors(meta.authors)}</span> : null}{meta.year && <span className="ag-tag">{meta.year}</span>}{meta.citations !== undefined && <span>{meta.citations} {meta.citations === 1 ? 'citation' : 'citations'}</span>}</span>}
            {entry.rest.length > 0 && <span className="ag-papers-why">{inlines(entry.rest, drawing)}</span>}
          </li>
        );
      })}
    </List>
  );
}

function blocks(content: MarkdownBlock[], drawing: Drawing): ReactNode[] {
  return content.map((block, key) => {
    switch (block.t) {
      case 'p': {
        const entry = result(block.children, drawing.streaming && key === content.length - 1);
        return entry ? row(entry, key, drawing) : <p key={key}>{inlines(block.children, drawing)}</p>;
      }
      case 'heading': return block.level <= 2 ? <h3 key={key}>{inlines(block.children, drawing)}</h3> : <h4 key={key}>{inlines(block.children, drawing)}</h4>;
      // The scrolling block takes the keyboard, so a long line can be read without a pointer.
      case 'code': return <Code key={key} text={block.text} block />;
      case 'list': {
        const last = block.items.length - 1;
        const arrivingList = drawing.streaming && key === content.length - 1;
        const entries = block.items.map(paperEntry);
        if (entries.some(Boolean) && entries.every((entry, index) => entry || (arrivingList && index === last))) {
          const tail = block.items[last]?.[0];
          const words = tail?.t === 'p' ? inlineText(tail.children).replace(/^\[/, '') : '';
          return <PaperRows key={key} items={entries} ordered={block.ordered} first={block.start ?? 1} drawing={drawing} pending={arrivingList ? words : null} />;
        }
        const links = block.items.map((item, index) => {
          const arriving = drawing.streaming && key === content.length - 1 && index === block.items.length - 1;
          if (!item.length && arriving && index > 0) return { pending: '' };
          return item.length === 1 && item[0].t === 'p' ? result(item[0].children, arriving) : null;
        });
        const items = block.items.flatMap((item, index) => {
          const link = links[index];
          const children = link ? [row(link, index, drawing)] : blocks(item, drawing);
          return children.some(child => child !== null) ? [<li key={index}>{children}</li>] : [];
        });
        if (!items.length) return null;
        if (links.every(Boolean)) return <ul key={key} className="ag-links">{items}</ul>;
        return block.ordered ? <ol key={key} start={block.start}>{items}</ol> : <ul key={key}>{items}</ul>;
      }
    }
  });
}

function rememberPoint(prose: HTMLElement, node: Node, offset: number) {
  const prefix = prose.ownerDocument.createRange();
  if (!prose.contains(node)) return { node, offset, at: null, prefix: null };
  prefix.selectNodeContents(prose);
  prefix.setEnd(node, offset);
  return { node, offset, at: prefix.toString().length, prefix: node.nodeValue?.slice(0, offset) ?? null };
}

type Point = ReturnType<typeof rememberPoint>;

// A closing Markdown delimiter may replace an entire text node. Match the words beside the endpoint
// in reading order, so repeated titles stay distinct even across a list or message boundary.
function recoverPoint(prose: HTMLElement, point: Point, before: string, start: boolean) {
  const { node, at, prefix } = point;
  if (node.isConnected && (at === null || (prefix !== null && node.nodeValue?.startsWith(prefix)))) return point;
  if (at === null) return null;
  const after = prose.textContent;
  const forward = at === 0 || (start && at < before.length);
  const available = forward ? before.length - at : at;
  // A short context identifies a caret without comparing a whole transcript one character at a time.
  for (let length = Math.min(48, available); length > 0; length--) {
    const begin = forward ? at : at - length;
    const words = before.slice(begin, begin + length);
    let match = after.indexOf(words);
    if (match < 0) continue;
    const occurrence = before.slice(0, begin).split(words).length - 1;
    for (let i = 0; i < occurrence && match >= 0; i++) match = after.indexOf(words, match + length);
    if (match < 0) continue;
    const target = forward ? match : match + length;
    const nodes = prose.ownerDocument.createTreeWalker(prose, window.NodeFilter.SHOW_TEXT);
    let index = 0;
    for (let part = nodes.nextNode(); part; part = nodes.nextNode()) {
      const end = index + (part.nodeValue?.length ?? 0);
      if (target < end || (!forward && target === end)) return { node: part, offset: target - index };
      index = end;
    }
  }
  return null;
}

function selectedWords(prose: HTMLElement, selection: Selection) {
  if (selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!prose.contains(range.startContainer) && !prose.contains(range.endContainer)) return null;
  return {
    start: rememberPoint(prose, range.startContainer, range.startOffset),
    end: rememberPoint(prose, range.endContainer, range.endOffset),
    backward: selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset,
    before: prose.textContent,
  };
}

// The same destination can occur several times. A card can become inline
// as a sentence continues, replacing its anchor under the keyboard focus.
function prosePosition(prose: HTMLElement) {
  const { activeElement } = prose.ownerDocument;
  const link = activeElement instanceof window.HTMLAnchorElement && activeElement.hasAttribute('href') && prose.contains(activeElement)
    ? { anchor: activeElement, href: activeElement.href, index: [...prose.querySelectorAll('a[href]')].indexOf(activeElement) }
    : null;
  const selection = prose.ownerDocument.getSelection();
  return { link, words: selection && selectedWords(prose, selection) };
}

type ProseProps = { children: ReactNode; text: string; streaming: boolean; prose: RefObject<HTMLDivElement | null> };

// Updating a text node resets its native selection offsets, even when a stream only appends words.
class SelectableProse extends Component<ProseProps> {
  getSnapshotBeforeUpdate(previous: ProseProps) {
    const prose = this.props.prose.current;
    // Completing a bare URL can replace its text node without a new token.
    if (!prose || (previous.text === this.props.text && previous.streaming === this.props.streaming)) return null;
    return prosePosition(prose);
  }

  componentDidUpdate(_previous: ProseProps, _state: object, position: ReturnType<typeof prosePosition> | null) {
    const prose = this.props.prose.current;
    if (!prose || !position) return;
    const { link, words: saved } = position;
    const doc = prose.ownerDocument;
    if (link && !link.anchor.isConnected && doc.activeElement === doc.body && !prose.closest('[hidden], [inert]')) {
      const replacement = prose.querySelectorAll<HTMLAnchorElement>('a[href]')[link.index];
      if (replacement?.href === link.href) replacement.focus({ preventScroll: true });
    }
    const selection = doc.getSelection();
    if (!selection || !saved) return;
    const start = recoverPoint(prose, saved.start, saved.before, true);
    const end = recoverPoint(prose, saved.end, saved.before, false);
    if (!start || !end) return;
    const anchor = saved.backward ? end : start;
    const focus = saved.backward ? start : end;
    if (selection.anchorNode !== anchor.node || selection.anchorOffset !== anchor.offset || selection.focusNode !== focus.node || selection.focusOffset !== focus.offset) {
      selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
    }
  }

  render() {
    return <div className="ag-prose" ref={this.props.prose}>{this.props.children}</div>;
  }
}

/**
 * Links that finish streaming ink in. Those already visible when the answer opens stay still.
 */
function AgentProse({ text: whole, streaming: arriving, fresh, writes, papers, accents, opening, removed, onOpen, onIntent }: ProseLinks & {
  text: string; streaming: boolean; fresh?: boolean; writes?: AgentWrite[];
}) {
  const { text, streaming } = useSmoothText(whole, arriving, Boolean(fresh));
  const parsed = useMemo(() => parseAgentMarkdown(text, streaming), [text, streaming]);
  const [seen] = useState(() => fresh ? 0 : streaming ? entityLinks(parsed) : Number.POSITIVE_INFINITY);
  const prose = useStreamingInk(streaming, Boolean(fresh));
  return <SelectableProse text={text} streaming={streaming} prose={prose}>{blocks(parsed, { writes, papers, accents, opening, removed, onOpen, onIntent, streaming, seen, count: { links: 0 } })}</SelectableProse>;
}

export default memo(AgentProse);
