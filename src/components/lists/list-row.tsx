import type { MouseEvent, ReactNode } from 'react';
import type { HTMLMotionProps } from 'framer-motion';
import type { Paper } from '../../models/paper.ts';
import { Fragment, useId, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Link } from 'react-router-dom';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { showInFileManagerLabel } from '../../services/desktop.ts';
import { isDesktop, platformKeys } from '../../services/desktop.ts';
import { getAbsoluteShareUrl, getPublicPaperUrl } from '../../utils/public-navigation.ts';
import { copyText } from '../../utils/clipboard.ts';
import { confirmCopy, toastError } from '../ui/toast.ts';
import { OpenEntityItems } from '../explorer/entity-menu-items.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { paperLinkShortcut, runPaperShortcut } from '../feed/paper-shortcuts.ts';
import { doiCommand, paperShortcuts } from '../feed/paper-actions.ts';
import { cn } from '../../lib/utils.ts';
import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import { cachedEnrichment } from '../../services/open-alex-service.ts';
import { getOpenAlexEnrichmentId } from '../../utils/feed-enrichment.ts';
import { mergeAuthorIdentities } from '../../utils/paper-author-identities.ts';
import { authorDisplayName, authorExplorerPath } from '../../utils/explorer-paths.ts';
import { topicExplorerPath } from '../../utils/topic-navigation.ts';
import { useStableNavigate } from '../../hooks/use-stable-navigate.ts';
import useIsPhone from '../../hooks/use-is-phone.ts';
import AuthorDots from '../feed/author-dots.tsx';
import ScientificText from '../scientific-text.ts';
import { bylineParts } from './list-row-byline.ts';
import { Drawer, DrawerContent, DrawerHandle, DrawerTitle, DrawerTrigger } from '../ui/drawer.tsx';
import '../feed/share-panel.css';
import './list-row.css';

type ListRowProps = Omit<HTMLMotionProps<'div'>, 'title' | 'onClick'> & {
  /** The meta line: the first slot takes the field colour, the rest are muted; empty slots are skipped. */
  meta?: ReactNode[];
  /** Stands in the meta line while it is empty and may still be filled, so the row does not grow when it is. */
  metaPlaceholder?: ReactNode;
  title: ReactNode;
  titleLang?: string;
  menuPaper?: Partial<Paper>;
  menuBeforeCopy?: () => ReactNode;
  menuItems?: (trigger: HTMLElement) => ReactNode;
  onReveal?: () => void;
  onOrganize?: () => void;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  visual?: ReactNode;
  aside?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
};

export function ListRow({ meta, metaPlaceholder, title, titleLang, menuPaper, menuBeforeCopy, menuItems, onReveal, onOrganize, onOpen, visual, aside, actions, children, className, ...props }: ListRowProps) {
  const menu = useDesktopMenu();
  const actionsForRow = menu(menuPaper ? 'Paper actions' : 'Result actions', trigger => (
    <>
      <ContextMenuItem aria-keyshortcuts={paperShortcuts.open} onClick={onOpen}>
        <ArrowSquareOut size={15} />{onReveal ? 'Open in Editor' : menuPaper ? 'Open paper' : 'Open'}
      </ContextMenuItem>
      {onReveal && <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={onReveal}><FolderOpen size={15} />{showInFileManagerLabel()}</ContextMenuItem>}
      {menuBeforeCopy?.()}
      {menuPaper && <PaperCopyItems paper={menuPaper} />}
      {menuItems?.(trigger)}
    </>
  ));
  const titlePaper = actionsForRow && menuPaper;
  const copyLink = useMemo(() => titlePaper ? paperLinkShortcut(getPublicPaperUrl(titlePaper)) : undefined, [titlePaper]);
  const titleKeys = titlePaper ? [
    paperShortcuts.open, copyLink && paperShortcuts.link, titlePaper.doi && paperShortcuts.doi, onOrganize && paperShortcuts.organize,
  ].filter(Boolean).join(' ') : undefined;
  const items = (meta ?? []).map((text, slot) => ({ text, slot })).filter(item => Boolean(item.text));
  return (
    <motion.div {...actionsForRow} {...props} className={cn('list-row', className)} onClick={onOpen}>
      {visual}
      <div className="list-row-content">
        {(items.length > 0 || aside || metaPlaceholder) && (
          <div className="list-row-head">
            {items.length === 0 && metaPlaceholder}
            {items.map(({ text, slot }, index) => (
              <span key={slot} data-meta={slot} className={slot === 0 ? 'list-row-lead' : 'list-row-meta'}>
                {index > 0 && <span className="list-row-separator" aria-hidden="true">·</span>}
                {text}
              </span>
            ))}
            {aside && <span className="list-row-aside">{aside}</span>}
          </div>
        )}
        <p className="list-row-title" lang={titleLang}>
          <button
            type="button"
            className="list-row-title-btn"
            aria-keyshortcuts={platformKeys(titleKeys)}
            onKeyDown={titlePaper ? event => {
              const title = event.currentTarget;
              runPaperShortcut(event.nativeEvent, title, { open: () => title.click(), link: copyLink, doi: doiCommand(titlePaper.doi), organize: onOrganize });
            } : undefined}
            onClick={(event) => { event.stopPropagation(); onOpen(event); }}
          >
            {title}
          </button>
        </p>
        {children}
      </div>
      {actions && <div className="list-row-actions">{actions}</div>}
    </motion.div>
  );
}

function RowTopic({ label, path }: { label: string; path?: string | null }) {
  const menu = useDesktopMenu();
  const commands = menu('Topic actions', trigger => path
    ? <OpenEntityItems name={label} type="topic" open={() => trigger.click()} />
    : <ContextMenuCopy value={label}>Copy name</ContextMenuCopy>
  );
  if (!commands) return label;
  if (path) return <Link className="list-row-entity" {...commands} to={path} onClick={event => event.stopPropagation()}>{label}</Link>;
  return <button type="button" className="list-row-entity" {...commands} title="Copy field name"
    onClick={event => {
      event.stopPropagation();
      copyText(label).then(() => confirmCopy()).catch(() => toastError('Could not copy to the clipboard.'));
    }}>{label}</button>;
}

export function PaperListRow({ paper, showField = true, style, ...props }: Omit<ListRowProps, 'meta' | 'title' | 'titleLang' | 'menuPaper'> & { paper: Partial<Paper>; showField?: boolean }) {
  const field = showField ? getPaperFieldClassification(paper) : null;
  return (
    <ListRow
      menuPaper={paper}
      {...props}
      style={{ ...style, '--area-accent': areaAccentForPaper(paper) }}
      meta={[
        field && <RowTopic label={field.label} path={topicExplorerPath(field.topic)} />,
        paper.year ? String(paper.year) : null,
      ]}
      title={<ScientificText>{paper.title}</ScientificText>}
      titleLang={isDesktop() ? paper.language : 'en'}
    />
  );
}

/**
 * The first names of a byline, with how many more there are.
 * The count sits outside the names, so a narrow row cuts a name rather than
 * the count.
 */
function BylineLabel({ shown, separator, more, renderName }: ReturnType<typeof bylineParts> & {
  renderName: (name: string, index: number) => ReactNode;
}) {
  return (
    <>
      <span className="list-row-byline-names">
        {shown.map((name, index) => <Fragment key={index}>{index > 0 && separator}{renderName(name, index)}</Fragment>)}
      </span>
      {more && <span className="list-row-byline-more">{more}</span>}
    </>
  );
}

/**
 * A paper's authors, opening the full list: overlapping initials by default,
 * or, with `byline`, the first names written out as a line of text.
 */
export function ListRowAuthors({ paper, byline = false }: { paper: Partial<Paper>; byline?: boolean }) {
  const menu = useDesktopMenu();
  const navigate = useStableNavigate();
  const isPhone = useIsPhone();
  const [open, setOpen] = useState(false);
  // The names mount on the first opening and stay. Folded, a row of a paper with hundreds of
  // authors still styled and laid out every one of them: an author's Explorer page of ~21,400
  // elements carried ~20,000 such names, and each step of its rows held the Mac app 150-300 ms.
  const [named, setNamed] = useState(false);
  const listId = useId();
  // Opening a saved byline can reuse the reader's work without fetching
  // profiles or reading the device cache for every folded row.
  const authors = useMemo(() => {
    const original = paper.authors ?? [];
    const key = byline && open ? getOpenAlexEnrichmentId(paper) : '';
    const known = key ? cachedEnrichment(key)?.authors : undefined;
    const resolved = known?.length ? mergeAuthorIdentities(original, known, { affiliations: false }) : original;
    return resolved.filter(author => authorDisplayName(author));
  }, [paper, byline, open]);
  const authorMenu = (author: typeof authors[number]) => menu('Author actions', trigger => {
    const name = authorDisplayName(author);
    const target = authorExplorerPath(author, paper);
    const path = authorExplorerPath(author, paper, { publicMode: true });
    const address = path && getAbsoluteShareUrl(path);
    return (
      <>
        <OpenEntityItems name={name} type="author" disabled={!target} open={() => {
          if (!trigger.isConnected) return;
          if (trigger instanceof HTMLAnchorElement) trigger.click();
          else navigate(target);
        }} />
        {address && <ContextMenuCopy value={address} link>Copy link</ContextMenuCopy>}
      </>
    );
  });
  const nameList = authors.map(authorDisplayName);
  const names = nameList.join(', ');
  // Give the desktop button the exact visible names and suffix. Inferring the
  // label from separate spans can collapse the space before the first name.
  const summary = byline ? bylineParts(nameList) : null;
  const inlineLabel = byline && !isDesktop();
  const triggerLabel = inlineLabel ? undefined : `Authors: ${summary ? summary.shown.join(summary.separator) + (summary.more ?? '') : names}`;
  const authorsMenu = authors.length === 1 ? authorMenu(authors[0]) : menu('Authors', (button, afterClose) => (
    <>
      <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => button.click())}>
        <ArrowSquareOut size={15} />{open ? 'Hide authors' : 'Show authors'}
      </ContextMenuItem>
      <ContextMenuCopy value={names}>Copy authors</ContextMenuCopy>
    </>
  ));
  const trigger = summary
    ? <>{inlineLabel && <span className="sr-only">{'Authors: '}</span>}
      <BylineLabel {...summary} renderName={(name, index) =>
        <span {...authorMenu(authors[index])}>{name}</span>} /></>
    : <AuthorDots authors={authors} menuFor={authorMenu} />;
  const triggerClass = byline ? 'list-row-byline-btn' : 'pc-author-avatars';
  if (isPhone) {
    return (
      <Drawer onOpenChange={setOpen}>
        <DrawerTrigger
          render={<button type="button" {...authorsMenu} className={`${triggerClass} list-row-authors list-row-authors-btn`} onClick={(event) => event.stopPropagation()} />}
          aria-label={triggerLabel}
        >
          {trigger}
        </DrawerTrigger>
        <DrawerContent className="pc-share-sheet" viewportProps={{ onClick: (event) => event.stopPropagation() }}>
          <DrawerHandle />
          <DrawerTitle render={<h3 />} className="pc-share-sheet-title">{'Authors'}</DrawerTitle>
          <ul className="pc-share-list list-row-authors-sheet">
            {authors.map((author, index) => {
              const name = typeof author === 'string' ? author : author.name;
              if (!name) return null;
              const path = authorExplorerPath(author, paper);
              const inner = (
                <>
                  <span className="pc-author-avatar" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
                  {name}
                </>
              );
              return (
                <li key={index}>
                  {path
                    ? <Link {...authorMenu(author)} to={path} className="pc-share-row list-row-authors-sheet-row">{inner}</Link>
                    : <span className="list-row-authors-sheet-row">{inner}</span>}
                </li>
              );
            })}
          </ul>
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <>
      <button
        type="button"
        className={byline ? 'list-row-byline-btn list-row-authors' : 'pc-author-avatars pc-authors-more list-row-authors'}
        {...authorsMenu}
        aria-expanded={open}
        aria-controls={listId}
        aria-label={triggerLabel}
        onClick={(event) => { event.stopPropagation(); setNamed(true); setOpen(value => !value); }}
      >
        {trigger}
      </button>
      <div id={listId} className="pc-authors-list list-row-authors-list" data-open={open || undefined} inert={!open}>
        <ul>
          {named && authors.map((author, index) => {
            const name = typeof author === 'string' ? author : author.name;
            if (!name) return null;
            const path = authorExplorerPath(author, paper);
            const inner = (
              <>
                <span className="pc-author-avatar" aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
                <span className="pc-authors-list-name" title={name}>{name}</span>
              </>
            );
            return (
              <li key={index} style={{ '--i': index }}>
                {path
                  ? (
                    <Link
                      {...authorMenu(author)}
                      to={path}
                      className="pc-authors-list-item pc-author-link"
                      onClick={(event) => { event.stopPropagation(); }}
                    >
                      {inner}
                    </Link>
                  )
                  : <span className="pc-authors-list-item">{inner}</span>}
              </li>
            );
          })}
        </ul>
      </div>
    </>
  );
}
