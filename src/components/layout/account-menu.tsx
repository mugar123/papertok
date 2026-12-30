import type { AppUser } from '../../context/auth-context.tsx';
import type { ThemeContextValue } from '../../context/theme-context.tsx';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Menu } from '@base-ui/react/menu';
import { CaretUpDown } from '@phosphor-icons/react/dist/csr/CaretUpDown';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Desktop } from '@phosphor-icons/react/dist/csr/Desktop';
import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { GearSix } from '@phosphor-icons/react/dist/csr/GearSix';
import { Moon } from '@phosphor-icons/react/dist/csr/Moon';
import { SignOut } from '@phosphor-icons/react/dist/csr/SignOut';
import { Sun } from '@phosphor-icons/react/dist/csr/Sun';
import { UserCircle } from '@phosphor-icons/react/dist/csr/UserCircle';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import Avatar from './account-avatar.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { useFeed } from '../../context/feed-context.tsx';
import { useTheme } from '../../context/theme-context.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';
import { externalLinkDestination } from '../../services/desktop.ts';
import { GithubMark } from '../ui/github-mark.tsx';
import { Drawer, DrawerContent, DrawerHandle, DrawerTrigger } from '../ui/drawer.tsx';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.tsx';
import './account-menu.css';

const LINKS = [
  { to: '/profile', label: 'My profile', Icon: UserCircle },
  { to: '/lists', label: 'My lists', Icon: FolderOpen },
  { to: '/settings', label: 'Settings', Icon: GearSix },
];

const THEMES = [
  { id: 'light', label: 'Light', Icon: Sun },
  { id: 'dark', label: 'Dark', Icon: Moon },
  { id: 'system', label: 'System', Icon: Desktop },
];

export const PAPERTOK_REPO_URL = 'https://github.com/mugar123/papertok';


/**
 * The same account entries as the menu, as a bottom sheet: on a phone the
 * menu hung from the top corner, out of a thumb's reach, with 34 px rows.
 * A sheet is a dialog, not a menu, so its entries are plain links, a radio
 * group and a button; the Drawer owns focus, Escape and swipe-to-dismiss.
 */
function AccountSheet({ user, photo, preference, setPreference, onOpen, onSignOut }: { user: AppUser; photo: string | null; onOpen: () => void; onSignOut: () => void } & Pick<ThemeContextValue, 'preference' | 'setPreference'>) {
  const [open, setOpen] = useState(false);
  const firstRow = useRef<HTMLAnchorElement | null>(null);
  const close = () => setOpen(false);

  return (
    <Drawer open={open} onOpenChange={(next) => { setOpen(next); if (next) onOpen(); }}>
      <DrawerTrigger className="navbar-avatar-btn" aria-label="Account menu" title="Account">
        <Avatar photo={photo} user={user} />
      </DrawerTrigger>
      {/* Focus starts on the first entry, as the menu's does; the checked
          theme radio would otherwise take it, halfway down the sheet. */}
      <DrawerContent className="account-sheet" aria-label="Account menu" initialFocus={firstRow}>
        <DrawerHandle />
        <div className="account-sheet-head">
          <Avatar photo={photo} user={user} className="account-sheet-avatar" />
          <div className="account-sheet-identity">
            <strong>{user.displayName || 'PaperTok user'}</strong>
            <span>{user.email}</span>
          </div>
        </div>

        <nav className="account-sheet-list" aria-label="Account">
          {LINKS.map(({ to, label, Icon }, index) => (
            <Link key={to} ref={index === 0 ? firstRow : undefined} to={to} className="account-sheet-row" onClick={close}>
              <Icon size={20} aria-hidden="true" /> {label}
            </Link>
          ))}
        </nav>

        <div className="account-sheet-separator" />

        <div className="account-sheet-theme">
          <span id="account-sheet-theme-label" className="account-sheet-label">Appearance</span>
          <RadioGroup
            className="account-sheet-theme-options"
            aria-labelledby="account-sheet-theme-label"
            value={preference}
            onValueChange={setPreference}
          >
            {THEMES.map(({ id, label, Icon }) => (
              <RadioGroupItem
                key={id}
                value={id}
                className="account-sheet-theme-option"
                render={<button type="button" />}
                nativeButton
              >
                <Icon size={16} weight={preference === id ? 'fill' : 'regular'} aria-hidden="true" />
                {label}
              </RadioGroupItem>
            ))}
          </RadioGroup>
        </div>

        <div className="account-sheet-separator" />

        <a className="account-sheet-row" href={PAPERTOK_REPO_URL} target="_blank" rel="noreferrer">
          <GithubMark size={20} /> PaperTok is open source
          <ExternalLinkIcon size={15} className="account-menu-external" aria-hidden="true" />
          <span className="visually-hidden">(opens in a new tab)</span>
        </a>

        <div className="account-sheet-separator" />

        <button type="button" className="account-sheet-row is-danger" onClick={onSignOut}>
          <SignOut size={20} aria-hidden="true" /> Log out
        </button>
      </DrawerContent>
    </Drawer>
  );
}

export default function AccountMenu({ variant = 'avatar' }: { variant?: 'avatar' | 'row' }) {
  const navigate = useNavigate();
  const isPhone = useIsPhone();
  const { user, signOut } = useAuth();
  const { preference, setPreference } = useTheme();
  // My lists waits for the library before it shows its folders. Asked for
  // when the menu that leads there opens, it is usually in hand by then.
  const { ensurePersonalLibrary } = useFeed();

  const handleSignOut = async () => {
    await signOut();
    void navigate('/feed');
  };

  const photo = user!.photoURL;
  // The Mac sidebar's foot: the account as a row, its menu opening upwards.
  // The sidebar already lists the profile, the lists and Settings.
  const row = variant === 'row';

  if (isPhone && !row) {
    return (
      <AccountSheet
        user={user!}
        photo={photo}
        preference={preference}
        setPreference={setPreference}
        onOpen={() => { void ensurePersonalLibrary(); }}
        onSignOut={() => { void handleSignOut(); }}
      />
    );
  }

  return (
    <Menu.Root onOpenChange={(open) => { if (open) void ensurePersonalLibrary(); }}>
      {row ? (
        <Menu.Trigger className="account-row">
          <Avatar photo={photo} user={user!} />
          <span className="account-row-name">{user!.displayName || user!.email || 'PaperTok user'}</span>
          <span className="visually-hidden">, account menu</span>
          <CaretUpDown size={14} aria-hidden="true" className="account-row-caret" />
        </Menu.Trigger>
      ) : (
        <Menu.Trigger className="navbar-avatar-btn" aria-label="Account menu" title="Account">
          <Avatar photo={photo} user={user!} />
        </Menu.Trigger>
      )}

      <Menu.Portal>
        <Menu.Positioner
          className="account-menu-positioner"
          side={row ? 'top' : 'bottom'}
          align={row ? 'start' : 'end'}
          sideOffset={8}
        >
          <Menu.Popup className={row ? 'account-menu account-menu--row' : 'account-menu'}>
            {row ? (
              <div className="account-menu-head account-menu-head--row">
                <Avatar photo={photo} user={user!} className="account-menu-avatar" />
                <span className="account-menu-identity">
                  <strong>{user!.displayName || 'PaperTok user'}</strong>
                  <span>{user!.email}</span>
                </span>
              </div>
            ) : (
              <div className="account-menu-head">
                <strong>{user!.displayName || 'PaperTok user'}</strong>
                <span>{user!.email}</span>
              </div>
            )}


            {!row && LINKS.map(({ to, label, Icon }) => (
              <Menu.LinkItem key={to} className="account-menu-item" closeOnClick render={<Link to={to} />}>
                <Icon size={17} aria-hidden="true" /> {label}
              </Menu.LinkItem>
            ))}

            {!row && <Menu.Separator className="account-menu-separator" />}

            {row ? (
              // A Mac menu says the choice with a check beside it.
              <Menu.Group>
                <Menu.GroupLabel className="account-menu-label">Appearance</Menu.GroupLabel>
                <Menu.RadioGroup value={preference} onValueChange={setPreference}>
                  {THEMES.map(({ id, label, Icon }) => (
                    <Menu.RadioItem key={id} value={id} closeOnClick={false} className="account-menu-item account-menu-check">
                      <Menu.RadioItemIndicator className="account-menu-check-mark" keepMounted>
                        <Check size={14} weight="bold" aria-hidden="true" />
                      </Menu.RadioItemIndicator>
                      <Icon size={16} aria-hidden="true" />
                      {label}
                    </Menu.RadioItem>
                  ))}
                </Menu.RadioGroup>
              </Menu.Group>
            ) : (
            <Menu.Group>
              <Menu.GroupLabel className="visually-hidden">Theme</Menu.GroupLabel>
              <Menu.RadioGroup
                className="account-menu-theme"
                value={preference}
                onValueChange={setPreference}
                style={{ '--theme-index': THEMES.findIndex(option => option.id === preference) }}
              >
                <span className="account-menu-theme-pill" aria-hidden="true" />
                {THEMES.map(({ id, label, Icon }) => (
                  <Menu.RadioItem key={id} value={id} closeOnClick={false} className="account-menu-theme-option">
                    <Icon size={14} weight={preference === id ? 'fill' : 'regular'} aria-hidden="true" />
                    {label}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Group>
            )}

            <Menu.Separator className="account-menu-separator" />

            <Menu.LinkItem className="account-menu-item" closeOnClick href={PAPERTOK_REPO_URL} target="_blank" rel="noreferrer">
              <GithubMark size={17} /> PaperTok is open source
              <ExternalLinkIcon size={13} className="account-menu-external" aria-hidden="true" />
              <span className="visually-hidden">{`(opens ${externalLinkDestination()})`}</span>
            </Menu.LinkItem>

            <Menu.Separator className="account-menu-separator" />

            <Menu.Item className="account-menu-item is-danger" onClick={() => { void handleSignOut(); }}>
              <SignOut size={17} aria-hidden="true" /> Log out
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
