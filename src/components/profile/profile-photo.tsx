import { useCallback, useState, type ComponentPropsWithoutRef } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { useIsPageArriving } from '../../hooks/use-page-arrival.ts';
import './profile-photo.css';

type Props = Omit<ComponentPropsWithoutRef<'img'>, 'src'> & { src?: string | null };

/** Keep this mounted with its slot. A late lookup can return decoded pixels,
 * while a cached URL on the first render belongs to the page's own arrival. */
export default function ProfilePhoto({ src, alt = '', ...props }: Props) {
  const [initial] = useState(src);
  const isPageArriving = useIsPageArriving();
  const attach = useCallback((image: HTMLImageElement | null) => {
    if (!image || image.dataset.ready) return;
    const cached = image.complete && image.naturalWidth > 0;
    let active = true;
    const show = () => {
      if (!active || !image.complete || !image.naturalWidth) return;
      const immediate = (cached && src === initial) || isPageArriving() || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      image.dataset.ready = immediate ? 'settled' : 'arrive';
    };
    const loaded = () => {
      if (typeof image.decode === 'function') void image.decode().then(show, show);
      else show();
    };
    if (cached) show();
    else image.addEventListener('load', loaded, { once: true });
    return () => {
      active = false;
      image.removeEventListener('load', loaded);
    };
  }, [src, initial, isPageArriving]);

  if (!isDesktop()) return src ? <img referrerPolicy="no-referrer" {...props} alt={alt} src={src} /> : null;
  return src ? (
    <img key={src} ref={attach} data-profile-photo="" decoding="async" referrerPolicy="no-referrer"
      onAnimationEnd={event => { event.currentTarget.dataset.ready = 'settled'; }}
      {...props} alt={alt} src={src} />
  ) : null;
}
