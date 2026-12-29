import { useContext, type ComponentProps } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { navigateFromReader } from './cited-paper-route.ts';
import { NewTabHint } from './new-tab-hint.tsx';
import { useStableNavigate } from '../../hooks/use-stable-navigate.ts';
import { ReaderCloseContext } from '../../context/reader-close-context.ts';

type Props = ComponentProps<'a'> & { href: string };

// The Mac app's link: the page opens in the window, over the reader (cited-paper-route.ts).
// A component of its own because only the Mac app's reader is always inside a router. A plain
// anchor that navigates on a plain click, not the router's `Link`, which follows the location: every
// link of a paper (hundreds in a big collaboration's byline, every reference) rendered again at each
// step to or from the reader, inside the commit its handover starts from.
function WindowLink({ href, children, onClick, ...props }: Props) {
  const navigate = useStableNavigate();
  const close = useContext(ReaderCloseContext);
  return (
    <a
      {...props}
      href={href}
      data-reader-link=""
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
        if ((props.target && props.target !== '_self') || !href.startsWith('/')) return;
        event.preventDefault();
        navigateFromReader(href, navigate, close?.current);
      }}
    >
      {children}
    </a>
  );
}

export function ReaderLink({ href, children, ...props }: Props) {
  return isDesktop()
    ? <WindowLink {...props} href={href}>{children}</WindowLink>
    : <a {...props} href={href} target="_blank" rel="noopener noreferrer">{children}<NewTabHint /></a>;
}
