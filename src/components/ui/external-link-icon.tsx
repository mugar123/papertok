import { ArrowSquareOut, ArrowUpRight, LinkSimple, type IconProps } from '@phosphor-icons/react';
import { isDesktop } from '../../services/desktop.ts';
import './external-link-icon.css';

/** Marks links that leave PaperTok. In-app navigation keeps its chevrons. */
export function ExternalLinkIcon({ diagonal, ...props }: IconProps & { diagonal?: boolean }) {
  if (!isDesktop()) {
    const Arrow = diagonal ? ArrowUpRight : ArrowSquareOut;
    return <Arrow {...props} />;
  }
  return <LinkSimple {...props} data-external-mark="" weight="bold" aria-hidden="true" />;
}
