import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { ArrowUpRight } from '@phosphor-icons/react/dist/csr/ArrowUpRight';
import { LinkSimple } from '@phosphor-icons/react/dist/csr/LinkSimple';
import type { IconProps } from '@phosphor-icons/react/lib';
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
