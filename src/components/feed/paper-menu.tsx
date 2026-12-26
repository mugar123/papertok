import type { ButtonHTMLAttributes, ComponentType, CSSProperties, MouseEvent, MouseEventHandler, ReactElement, ReactNode, SyntheticEvent } from 'react';
import type { Shared } from './share-targets.ts';

/** `disabled`: the entry stays in place and focusable, and a press does nothing (`aria-disabled`). */
export interface PaperMenuAction { id: string; label: string; hint: string; Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean | 'true' }>; onSelect: (event: MouseEvent) => void; disabled?: boolean }
export interface PaperMenuOrigin {
  anchor: Element | { getBoundingClientRect: () => DOMRect };
  focus: HTMLElement | null;
}
interface CardMenuContext extends PaperMenuOrigin {
  actions: PaperMenuAction[];
  onClosed: () => void;
}
export interface ReaderRecord { about: ReactNode; links: ReactNode; shareUrl: string }
/** Only a mounted card can change the feed. A reader can outlive that card. */
export interface ReaderCard extends ReaderRecord {
  isRead: boolean | null;
  notInterested: () => void;
  notInterestedHint?: string;
  toggleRead: () => void;
}
export interface ReaderMenu {
  hasGraphCard?: () => boolean;
  snapshot: () => ReaderRecord | ReaderCard | null;
  subscribe: (onChange: () => void) => () => void;
}
export interface PaperMenuPanel { id: string; title: string; subtitle?: ReactNode; aside?: ReactNode; content: ReactNode; className?: string; style?: CSSProperties; onBack: () => void }

import { cloneElement, useEffect, useRef, useState } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { LinkSimple } from '@phosphor-icons/react/dist/csr/LinkSimple';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { Drawer, DrawerContent, DrawerHandle, DrawerTitle } from '../ui/drawer.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { cn } from '../../lib/utils.ts';
import { paperShareData } from '../../utils/share-link.ts';
import { paperShortcuts } from './paper-actions.ts';
import { INSTAGRAM_NOTE, NETWORKS, copyLink } from './share-targets.ts';
import './share-panel.css';

export function PaperMenuBody({ title, url, onShared, actions, open, onClose, panel, renderTitle, ShareHeading, modal }: {
  title: string; url?: string | null; onShared?: Shared; actions: PaperMenuAction[];
  open: boolean; onClose: () => void; panel?: PaperMenuPanel | null; renderTitle: (heading: string) => ReactNode; ShareHeading: 'h3' | 'h4'; modal?: boolean;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const leftPanel = useRef<string | null>(null);
  // Whether the actions on screen were reached by the back arrow, so they
  // come in from the side they went out by. A fresh open is the surface's own
  // arrival and moves nothing inside it.
  const [cameBack, setCameBack] = useState(false);
  if (!open && cameBack) setCameBack(false);
  useEffect(() => {
    if (panel) {
      leftPanel.current = panel.id;
      return;
    }
    const back = leftPanel.current;
    leftPanel.current = null;
    if (back && open) listRef.current?.querySelector<HTMLElement>(`[data-action="${back}"]`)?.focus();
  }, [panel, open]);
  const { text = '' } = url ? paperShareData({ title, url }) : {};
  const shown = url?.replace(/^https?:\/\//, '') ?? '';
  const pick = (run: () => void) => () => { onClose(); run(); };

  const rows = (
    <>
      <ul ref={listRef} className="pc-menu-group" aria-label="Paper actions">
        {actions.map(({ id, label, hint, Icon, onSelect, disabled }) => (
          <li key={id}>
            <button
              type="button"
              className="pc-menu-item"
              data-action={id}
              aria-disabled={disabled || undefined}
              onClick={(event) => {
                if (disabled) return;
                onClose();
                onSelect(event);
              }}
            >
              <span className="pc-menu-item-icon">
                <Icon size={20} aria-hidden="true" />
              </span>
              <span>
                <span className="pc-menu-item-label">{label}</span>
                <span className="pc-menu-item-hint">{hint}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {url && (
        <>
          <ShareHeading className="pc-menu-heading">{'Share'}</ShareHeading>
          <div className="pc-menu-group pc-menu-share">
            <button type="button" className="pc-menu-link" aria-label={`Copy link ${shown}`} onClick={pick(() => { void copyLink({ url, onShared, method: 'clipboard', message: 'Link copied', modal }); })}>
              <LinkSimple size={16} aria-hidden="true" />
              <span>{shown}</span>
              <Copy size={16} aria-hidden="true" />
            </button>
            <ul className="pc-menu-nets" aria-label="Share paper">
              {NETWORKS.map(({ id, name, Icon, href }) => (
                <li key={id}>
                  {href ? (
                    <a className="pc-menu-net" href={href({ text, url })} target="_blank" rel="noopener noreferrer" aria-label={name} title={name} onClick={pick(() => onShared?.(id))}>
                      <Icon size={18} aria-hidden="true" />
                    </a>
                  ) : (
                    <button type="button" className="pc-menu-net" aria-label={`${name}, copies the link`} title={name} onClick={pick(() => { void copyLink({ url, onShared, method: id, message: INSTAGRAM_NOTE, modal }); })}>
                      <Icon size={18} aria-hidden="true" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </>
  );

  const enter = panel ? 'forward' : cameBack ? 'back' : undefined;
  return (
    <div key={panel?.id ?? 'actions'} className="pc-menu-stage" data-enter={enter}>
      <div className={cn('pc-menu-head', panel && 'pc-menu-head--panel')}>
        {panel && (
          <button type="button" className="pc-menu-back" aria-label={'Back to paper options'} onClick={() => { setCameBack(true); panel.onBack(); }} autoFocus>
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
        )}
        <div className="pc-menu-title-row">
          <div>
            {renderTitle(panel?.title ?? 'Paper options')}
            {panel?.subtitle && <p className="pc-menu-subtitle">{panel.subtitle}</p>}
          </div>
          {panel?.aside}
        </div>
      </div>
      <div className={cn('pc-menu-view', panel?.className)} style={panel?.style}>
        {panel ? panel.content : rows}
      </div>
    </div>
  );
}

const CITATION_ACTIONS = new Set(['cite-copy', 'doi', 'bibtex', 'ris', 'zotero']);

/**
 * The Mac app's paper options: a menu at the button that opens it, not a dialog over the
 * page. About this paper leads, the citation commands sit one level down under Cite, the link is
 * copied by one command, and what changes the reader's feed comes after a rule. An action's hint
 * is its tooltip, since a menu row holds one line. A paper with nothing but its citation
 * commands lists them outright.
 */
export function PaperOptionsMenu({ url, onShared, actions, trigger, open, onOpenChange, side = 'bottom', positionerClassName, context }: {
  url?: string | null; onShared?: Shared; actions: PaperMenuAction[]; trigger: ReactElement<{ onClick?: MouseEventHandler<HTMLButtonElement> }>;
  open: boolean; onOpenChange: (open: boolean) => void; side?: 'bottom' | 'top';
  context?: CardMenuContext;
  /** Lifts the menu and its submenu over a surface above the default layer, as the paper viewer is. */
  positionerClassName?: string;
}) {
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  const item = ({ id, label, hint, Icon, onSelect, disabled }: PaperMenuAction) => (
    <DropdownMenuItem key={id} aria-keyshortcuts={paperShortcuts[id]} title={hint} disabled={disabled} onClick={onSelect}>
      <Icon size={16} aria-hidden="true" />
      {label}
    </DropdownMenuItem>
  );
  const cite = actions.filter(action => CITATION_ACTIONS.has(action.id));
  const own = actions.filter(action => !CITATION_ACTIONS.has(action.id));
  const feed = own.filter(action => action.id !== 'about');
  const citeAlone = own.length === 0 && !url;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} onOpenChangeComplete={next => { if (!next) context?.onClosed(); }}>
      <DropdownMenuTrigger render={cloneElement(trigger, { onClick: stop })} />
      <DropdownMenuContent
        anchor={context?.anchor}
        side={context ? 'bottom' : side}
        align={context ? 'start' : 'end'}
        sideOffset={context ? 2 : side === 'top' ? 10 : 6}
        className="pc-options-menu"
        positionerClassName={positionerClassName}
        aria-label="Paper options"
        onClick={stop}
        // Focus that has already gone elsewhere, as to a dialog opened from the menu, stays there.
        finalFocus={() => {
          const current = document.activeElement;
          if (current && current !== document.body && !current.closest('[role="menu"]')) return false;
          if (!context) return true;
          return context.focus?.isConnected ? context.focus : false;
        }}
      >
        {context?.actions.map(item)}
        {own.filter(action => action.id === 'about').map(item)}
        {citeAlone && cite.map(item)}
        {!citeAlone && cite.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Quotes size={16} aria-hidden="true" />
              Cite
            </DropdownMenuSubTrigger>
            <DropdownMenuContent side="left" align="start" sideOffset={8} alignOffset={-5} positionerClassName={positionerClassName} aria-label="Cite" onClick={stop}>
              {cite.map(item)}
            </DropdownMenuContent>
          </DropdownMenuSub>
        )}
        {url && (
          <DropdownMenuItem aria-keyshortcuts={paperShortcuts.link} onClick={() => { void copyLink({ url, onShared, method: 'clipboard', message: 'Link copied' }); }}>
            <LinkSimple size={16} aria-hidden="true" />
            Copy link
          </DropdownMenuItem>
        )}
        {feed.length > 0 && <DropdownMenuSeparator />}
        {feed.map(item)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default function PaperMenu({ title, url, onShared, actions, trigger, open, onOpenChange, panel, context }: {
  title: string; url?: string | null; onShared?: Shared; actions: PaperMenuAction[]; trigger: ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
  open: boolean; onOpenChange: (open: boolean) => void; panel?: PaperMenuPanel | null;
  context?: CardMenuContext;
}) {
  const isPhone = useIsPhone();
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  if (isDesktop()) return <PaperOptionsMenu url={url} onShared={onShared} actions={actions} trigger={trigger} open={open} onOpenChange={onOpenChange} context={context} />;

  const opener = cloneElement(trigger, {
    'aria-haspopup': 'dialog',
    'aria-expanded': open,
    onClick: (event: MouseEvent) => { event.stopPropagation(); onOpenChange(true); },
  });

  const body = (
    <PaperMenuBody
      modal
      title={title}
      url={url}
      onShared={onShared}
      actions={actions}
      open={open}
      onClose={() => onOpenChange(false)}
      panel={panel}
      ShareHeading={isPhone ? 'h4' : 'h3'}
      renderTitle={heading => (isPhone
        ? <DrawerTitle render={<h3 />} className="pc-share-sheet-title">{heading}</DrawerTitle>
        : <DialogTitle className="pc-share-sheet-title">{heading}</DialogTitle>)}
    />
  );

  return (
    <>
      {opener}
      {isPhone ? (
        <Drawer open={open} onOpenChange={onOpenChange}>
          <DrawerContent className="pc-share-sheet" viewportProps={{ onClick: stop }}>
            <DrawerHandle />
            {body}
          </DrawerContent>
        </Drawer>
      ) : (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent className="pc-paper-menu" onClick={stop}>
            {body}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
