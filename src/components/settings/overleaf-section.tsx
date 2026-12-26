import { useEffect, useRef } from 'react';
import { AppWindow } from '@phosphor-icons/react/dist/csr/AppWindow';
import { SignIn } from '@phosphor-icons/react/dist/csr/SignIn';
import { SignOut } from '@phosphor-icons/react/dist/csr/SignOut';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { useOverleafAccount } from '../../hooks/use-overleaf-account.ts';
import { OverleafMark } from '../editor/overleaf-mark.tsx';
import { toastError } from '../ui/toast.ts';
import { ConnectionRow, RowAction } from './settings-section.tsx';

/**
 * The Overleaf account the Mac app's editor works with, under Zotero. The session is kept on this
 * Mac, so the section is drawn only there (settings-page.tsx), and its answer is read with the
 * account: the row is there on arrival, signed in or not. Cancel hands its focus to the row's
 * other button, which stays as its label changes.
 */
export function OverleafSection({ uid }: { uid: string }) {
  const overleaf = useOverleafAccount(uid);
  const { account, phase, error } = overleaf;
  const action = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (error) toastError(error); }, [error]);

  const who = account?.name && account.email ? `${account.name} (${account.email})` : account?.name || account?.email;
  const waiting = phase === 'waiting';
  const description = account?.connected ? `Signed in${who ? ` as ${who}` : ''}. Link a paper’s source to one of your projects from its editor.`
    : waiting ? 'Finish in the Overleaf window. This page updates when you are done.'
      : account ? 'Sync a paper’s source with an Overleaf project and edit it live with your collaborators.'
        : error ? 'Your Overleaf account could not be checked. You can still sign in.'
          : 'Checking your Overleaf account…';

  return (
    <ConnectionRow
      id="settings-overleaf-heading"
      title="Overleaf"
      description={description}
      mark={<span className="settings-brand-plate settings-brand-plate--overleaf"><OverleafMark size={18} /></span>}
    >
      {(account || error) && (
        <div className="settings-row-actions">
          {waiting && !account?.connected && (
            <RowAction Icon={X} label="Cancel signing in to Overleaf" text="Cancel" variant="ghost" onClick={() => { action.current?.focus(); void overleaf.cancel(); }} />
          )}
          <RowAction
            ref={action}
            Icon={account?.connected ? SignOut : waiting ? AppWindow : SignIn}
            label={account?.connected ? 'Sign out of Overleaf' : waiting ? 'Show window for signing in to Overleaf' : 'Sign in to Overleaf'}
            text={account?.connected ? 'Sign out' : waiting ? 'Show window' : 'Sign in'}
            onClick={() => { void (account?.connected ? overleaf.signOut() : overleaf.signIn()); }}
            disabled={phase === 'leaving'}
            focusableWhenDisabled
          />
        </div>
      )}
    </ConnectionRow>
  );
}
