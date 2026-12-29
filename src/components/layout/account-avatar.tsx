import type { AppUser } from '../../context/auth-context.tsx';
import { isDesktop } from '../../services/desktop.ts';
import ProfilePhoto from '../profile/profile-photo.tsx';

function sizedAccountPhoto(photo: string | null, size: number) {
  if (!photo || size <= 48) return photo;
  try {
    const url = new URL(photo);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.googleusercontent.com')) return photo;
    const match = /=s(\d+)-c$/.exec(url.pathname);
    if (!match || Number(match[1]) >= 192) return photo;
    url.pathname = url.pathname.replace(/=s\d+-c$/, '=s192-c');
    return url.toString();
  } catch {
    return photo;
  }
}

export default function AccountAvatar({ photo, user, className = '', size = 26 }: { photo: string | null; user: AppUser; className?: string; size?: number }) {
  const first = user.email?.charAt(0).toUpperCase() || 'U';
  const src = sizedAccountPhoto(photo, size);
  if (!isDesktop()) return src ? (
    <img src={src} alt="" className={`navbar-avatar ${className}`} referrerPolicy="no-referrer" decoding="async" width={size} height={size} />
  ) : (
    <div className={`navbar-avatar navbar-avatar--fallback ${className}`} aria-hidden="true">{first}</div>
  );
  return (
    <span className={`navbar-avatar navbar-avatar--fallback profile-photo-slot ${className}`} aria-hidden="true">
      <span className="profile-initials">
        {user.displayName?.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join('').toUpperCase() || first}
      </span>
      <ProfilePhoto key={user.uid} src={src} width={size} height={size} />
    </span>
  );
}
