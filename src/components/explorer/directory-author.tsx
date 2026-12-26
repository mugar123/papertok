import { useEffect, useRef, useState } from 'react';
import { User } from '@phosphor-icons/react/dist/csr/User';
import { useAuthorPortrait } from '../../hooks/use-author-portrait.ts';
import { recordPortraitImage } from '../../services/author-portrait-service.ts';
import type { OpenAlexAuthor } from '../../services/adapters/open-alex-types.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';

export function AuthorPortrait({ author }: { author: OpenAlexAuthor }) {
  const tile = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!tile.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, []);
  const { portrait } = useAuthorPortrait(author, visible, 36 * (globalThis.devicePixelRatio || 1));
  return (
    <div ref={tile} className="ee-author-icon profile-photo-slot" aria-hidden="true">
      <User size={19} />
      <ProfilePhoto src={portrait?.imageUrl} title={portrait?.credit}
        onError={() => { if (portrait) recordPortraitImage(portrait.imageUrl, 'failed'); }} />
    </div>
  );
}
