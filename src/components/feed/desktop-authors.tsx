import { memo, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { flushSync } from 'react-dom';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { Users } from '@phosphor-icons/react/dist/csr/Users';
import { Link } from 'react-router-dom';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import useClipTooltip from '../../hooks/use-clip-tooltip.ts';
import { useStableNavigate } from '../../hooks/use-stable-navigate.ts';
import type { Paper, PaperAuthor } from '../../models/paper.ts';
import { authorDisplayName, authorExplorerPath } from '../../utils/explorer-paths.ts';
import { getAbsoluteShareUrl } from '../../utils/public-navigation.ts';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '../ui/popover.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import { AuthorGrid } from './author-grid.tsx';
import { FeedAuthorPortrait } from './feed-author-portrait.tsx';
import { PaperEntityMenu } from './paper-entity-menu.tsx';

interface AuthorCredits {
  paper: Paper;
  publicMode: boolean;
  onAuthRequired?: (reason: string) => void;
  /** An author's page is about to open. */
  onOpen: () => void;
}

const BYLINE_NAMES = 2;
const MOST_ROWS = 7;

/** One author: a link to their page, or their name when it has none. The card
 *  renders several times while it crosses the screen, and its names once. */
const Author = memo(function Author({ author, portrait, paper, publicMode, onAuthRequired, onOpen }: AuthorCredits & {
  author: PaperAuthor | string;
  /** `known` shows only a portrait PaperTok already has. */
  portrait?: 'known' | 'any';
}) {
  const menu = useDesktopMenu();
  const navigate = useStableNavigate();
  const { ref, ...tooltip } = useClipTooltip();
  const name = authorDisplayName(author);
  const path = authorExplorerPath(author, paper, { publicMode });
  const row = path ? (
    <Link to={path} className="dpc-author" onClick={onOpen} {...menu(name, () => {
      const shared = authorExplorerPath(author, paper, { publicMode: true });
      const address = shared && getAbsoluteShareUrl(shared);
      return (
        <>
          {/* The list this row is in can close under its menu. */}
          <PaperEntityMenu name={name} author={author} publicMode={publicMode} onAuthRequired={onAuthRequired}
            open={() => { onOpen(); navigate(path); }} />
          {address && <ContextMenuCopy value={address} link>Copy link</ContextMenuCopy>}
        </>
      );
    })} />
  ) : <span className="dpc-author" />;
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger render={row}>
        {portrait && <FeedAuthorPortrait author={author} cachedOnly={portrait === 'known'} />}
        <span ref={ref} className="dpc-author-name">{name}</span>
        {portrait && path && <CaretRight size={13} aria-hidden="true" />}
      </TooltipTrigger>
      <TooltipContent>{name}</TooltipContent>
    </Tooltip>
  );
});

/** Every author, in a list that mounts only the rows in view. */
function AuthorsPopover({ trigger, visible, ...credits }: AuthorCredits & { trigger: ReactElement; visible: boolean }) {
  const { authors } = credits.paper;
  const menu = useDesktopMenu();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // It belongs to its card and leaves the screen with it.
  if (open && !visible) setOpen(false);
  return (
    <Popover open={open} onOpenChange={next => { setLeaving(false); setOpen(next); }}>
      <PopoverTrigger render={trigger} {...menu('Authors', (button, afterClose) => (
        <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => button.click())}>
          <Users size={15} />Show all authors
        </ContextMenuItem>
      ))} />
      <PopoverContent className="dpc-authors-popup" align="start" collisionPadding={12}
        // Focusing a trigger off screen would pull the feed back to it. Not a function: Base UI
        // obeys one even when the focus has already moved on, as to the More menu.
        finalFocus={visible && !leaving}>
        <PopoverTitle>Authors <small>{authors.length.toLocaleString('en-US')}</small></PopoverTitle>
        <div className="dpc-authors-scroll">
          <AuthorGrid desktop size={authors.length}>
            {index => (
              <Author {...credits} author={authors[index]} portrait="any" onOpen={() => {
                setLeaving(true);
                setOpen(false);
                credits.onOpen();
              }} />
            )}
          </AuthorGrid>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The first names under the title, and a way to the others. */
export function DesktopByline({ visible, ...credits }: AuthorCredits & { visible: boolean }) {
  const { authors } = credits.paper;
  const named = authors.slice(0, BYLINE_NAMES);
  const rest = (authors.length - named.length).toLocaleString('en-US');
  if (!named.length) return null;
  return (
    <div className="dpc-byline">
      {named.map((author, index) => (
        <span key={index} className="dpc-byline-name">
          <Author {...credits} author={author} />{index < named.length - 1 && ','}
        </span>
      ))}
      {authors.length > named.length && (
        <AuthorsPopover {...credits} visible={visible} trigger={(
          <button type="button" className="dpc-byline-rest"
            aria-label={`+${rest} authors, show all ${authors.length.toLocaleString('en-US')} authors`}>
            +{rest}<CaretDown size={12} aria-hidden="true" />
          </button>
        )} />
      )}
    </div>
  );
}

/** The authors that fit whole under the facts, and a last row for the others. */
export function DesktopAuthors({ heading: Heading, visible, leaving, ...credits }: AuthorCredits & {
  heading: 'h2' | 'h3';
  visible: boolean;
  /** The paper's figures are taking its place. */
  leaving: boolean;
}) {
  const { authors } = credits.paper;
  const room = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [rows, setRows] = useState(MOST_ROWS);
  useLayoutEffect(() => {
    if (!room.current) return;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const row = list.current?.firstElementChild;
      if (!box.current || !list.current || !(row instanceof HTMLElement) || !row.offsetHeight) return;
      const space = contentRect.height - (box.current.offsetHeight - list.current.offsetHeight);
      const fit = Math.max(0, Math.min(MOST_ROWS, Math.floor(space / row.offsetHeight)));
      // Before the paint, or a row too many would show for a frame.
      flushSync(() => setRows(fit));
    });
    observer.observe(room.current);
    return () => observer.disconnect();
  }, []);
  const whole = authors.length <= rows;
  const count = authors.length.toLocaleString('en-US');
  return (
    <div ref={room} className="dpc-authors-room" inert={leaving}>
      <div ref={box} className="dpc-box dpc-authors" data-short={(!whole && rows < 2) || undefined}>
        <Heading>{authors.length > 1 ? <>Authors <small>{count}</small></> : 'Author'}</Heading>
        <ul ref={list}>
          {authors.slice(0, whole ? undefined : Math.max(1, rows - 1)).map((author, index) => (
            <li key={index}><Author {...credits} author={author} portrait="known" /></li>
          ))}
          {!whole && (
            <li>
              <AuthorsPopover {...credits} visible={visible} trigger={(
                <button type="button" className="dpc-author dpc-author--rest">
                  Show all {count}<CaretRight size={13} aria-hidden="true" />
                </button>
              )} />
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
