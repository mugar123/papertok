import type { ComponentProps } from 'react';
import type { Shared } from './share-targets.ts';

import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { LinkSimple } from '@phosphor-icons/react/dist/csr/LinkSimple';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { Menu } from '@base-ui/react/menu';
import { DrawerClose } from '../ui/drawer.tsx';
import { MenuShortcut } from '../ui/menu-shortcut.tsx';
import { isDesktop, platformKeys } from '../../services/desktop.ts';
import { paperShareData } from '../../utils/share-link.ts';
import { paperShortcuts } from './paper-actions.ts';
import RailMenu from './rail-menu.tsx';
import { INSTAGRAM_NOTE, NETWORKS, copyLink } from './share-targets.ts';

/**
 * A share menu opened by `trigger`, in the rail's surface (RailMenu): a menu
 * on desktop, a drawer on a phone, the same plain list either way: the link
 * first, then each network by name, Instagram last since it can only copy.
 * `links` are outside pages the drawer lists after the networks; on desktop
 * the caller shows them beside the trigger.
 */
export default function SharePanel({ title, url, onShared, trigger, heading = 'Share', side, align, links = [] }: {
  title: string; url: string; onShared?: Shared; trigger: ComponentProps<typeof RailMenu>['trigger'];
  heading?: string; links?: { label: string; href: string }[]; side?: ComponentProps<typeof RailMenu>['side']; align?: ComponentProps<typeof RailMenu>['align'];
}) {
  const { text = '' } = paperShareData({ title, url });
  const shown = url.replace(/^https?:\/\//, '');
  const shortcut = isDesktop() ? paperShortcuts.link : undefined;
  const copy = (method: string, message: string, modal = false) => { void copyLink({ url, onShared, method, message, modal }); };
  return (
    <RailMenu
      title={heading}
      trigger={trigger}
      side={side}
      align={align}
      menu={(
        <>
          <Menu.Item className="pc-share-menu-item" aria-keyshortcuts={platformKeys(shortcut)} onClick={() => copy('clipboard', 'Link copied')}>
            <LinkSimple size={16} aria-hidden="true" />
            Copy link
            <MenuShortcut keys={shortcut} />
          </Menu.Item>
          <Menu.Separator className="pc-share-menu-separator" />
          {NETWORKS.map(({ id, name, Icon, href }) => (href ? (
            <Menu.LinkItem
              key={id}
              className="pc-share-menu-item"
              href={href({ text, url })}
              target="_blank"
              rel="noopener noreferrer"
              closeOnClick
              onClick={() => onShared?.(id)}
            >
              <Icon size={16} aria-hidden="true" />
              {name}
            </Menu.LinkItem>
          ) : (
            <Menu.Item key={id} className="pc-share-menu-item" onClick={() => copy(id, INSTAGRAM_NOTE)}>
              <Icon size={16} aria-hidden="true" />
              {name}
              <span className="pc-share-menu-note">copies link</span>
            </Menu.Item>
          )))}
        </>
      )}
      // Phone: rows a thumb can hit (52px). The first row shows the link
      // itself, with a copy button; the whole row copies.
      sheet={(
        <>
          <li>
            <DrawerClose className="pc-share-row pc-share-row--link" aria-label={`Copy link ${shown}`} onClick={() => copy('clipboard', 'Link copied', true)}>
              <LinkSimple size={20} aria-hidden="true" />
              <span className="pc-share-url">{shown}</span>
              <span className="pc-share-copy" aria-hidden="true"><Copy size={16} /></span>
            </DrawerClose>
          </li>
          <li className="pc-share-list-separator" aria-hidden="true" />
          {NETWORKS.map(({ id, name, Icon, href }) => (
            <li key={id}>
              {href ? (
                <a className="pc-share-row" href={href({ text, url })} target="_blank" rel="noopener noreferrer" onClick={() => onShared?.(id)}>
                  <Icon size={20} aria-hidden="true" />
                  {name}
                </a>
              ) : (
                <DrawerClose className="pc-share-row" onClick={() => copy(id, INSTAGRAM_NOTE, true)}>
                  <Icon size={20} aria-hidden="true" />
                  {name}
                  <span className="pc-share-menu-note">copies link</span>
                </DrawerClose>
              )}
            </li>
          ))}
          {links.length > 0 && <li className="pc-share-list-separator" aria-hidden="true" />}
          {links.map(({ label, href }) => (
            <li key={href}>
              <a className="pc-share-row" href={href} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon size={20} aria-hidden="true" />
                {label}
              </a>
            </li>
          ))}
        </>
      )}
    />
  );
}
