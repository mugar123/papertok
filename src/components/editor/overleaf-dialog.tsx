import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { Broadcast } from '@phosphor-icons/react/dist/csr/Broadcast';
import { SignIn } from '@phosphor-icons/react/dist/csr/SignIn';
import { SignOut } from '@phosphor-icons/react/dist/csr/SignOut';
import type { EditorOverleafAccount, EditorOverleafProject, EditorOverleafStatus, EditorProject, EditorScope, EditorSync } from '../../models/latex-editor.ts';
import { useOverleafAccount, type OverleafAccountState } from '../../hooks/use-overleaf-account.ts';
import { thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { overleafFailure, readOverleafProjects } from '../../services/overleaf-account.ts';
import { overleafProjectsAnswer } from '../../utils/profile-session-caches.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Working } from '../ui/working.tsx';
import { actionStart, sameAccount, toastError, toastForAccount } from '../ui/toast.ts';
import type { OverleafLive } from './use-overleaf-live.ts';
import { OverleafComments } from './overleaf-comments.tsx';
import { OverleafMark } from './overleaf-mark.tsx';

/** Overleaf's name for what the account may do in a project, in the dialog's words. */
function accessText(level: string) {
  if (level === 'owner') return 'Owner';
  if (level === 'readAndWrite') return 'Can edit';
  if (level === 'readOnly') return 'Read only';
  if (level === 'review') return 'Can review';
  return '';
}

/**
 * Who is signed in, with the way in or out. The session itself is the hook's (use-overleaf-account.ts).
 * One button serves signing in, showing the sign-in window and signing out, so keyboard focus
 * stays on it while its label changes; Cancel hands its focus back to it.
 */
function Account({ overleaf, busy, onSignOut }: { overleaf: OverleafAccountState; busy: boolean; onSignOut: () => void }) {
  const { phase } = overleaf;
  const action = useRef<HTMLButtonElement>(null);
  // An account that could not be read can still sign in: the foot says what went wrong.
  const account: EditorOverleafAccount | undefined = overleaf.account ?? (overleaf.error ? { connected: false } : undefined);
  if (!account) {
    return (
      <div className="le-overleaf-row" aria-busy="true">
        <p className="le-note-line le-overleaf-late" role="status">Checking your Overleaf account…</p>
      </div>
    );
  }
  const waiting = phase === 'waiting' && !account.connected;
  return (
    <div className="le-overleaf-row">
      {account.connected ? (
        <div className="le-overleaf-who">
          <p className="le-overleaf-name">{account.name || account.email || 'Signed in to Overleaf'}</p>
          {account.name && account.email && <p className="le-mono">{account.email}</p>}
        </div>
      ) : waiting ? (
        <div className="le-overleaf-who">
          <p className="le-overleaf-name" role="status"><Working>Waiting for you to sign in…</Working></p>
          <p className="le-note-line">Finish in the Overleaf window. This dialog updates when you are done.</p>
        </div>
      ) : (
        <div className="le-overleaf-who">
          <p className="le-overleaf-name">{overleaf.account ? 'Not signed in' : 'Your Overleaf account could not be checked'}</p>
          <p className="le-note-line">Sign-in opens Overleaf’s own page in a separate window. Your session is saved on {thisComputer()}.</p>
        </div>
      )}
      <div className="le-overleaf-actions">
        {account.connected ? (
          <Button ref={action} variant="outline" size="sm" onClick={onSignOut} disabled={busy || phase !== 'idle'} focusableWhenDisabled aria-busy={phase === 'leaving' || undefined}>
            <SignOut size={15} aria-hidden="true" />
            <Working>{phase === 'leaving' ? 'Signing out…' : 'Sign out'}</Working>
          </Button>
        ) : waiting ? (
          <Button ref={action} variant="outline" size="sm" onClick={() => { void overleaf.signIn(); }}>Show window</Button>
        ) : (
          <Button ref={action} onClick={() => { void overleaf.signIn(); }} disabled={busy} focusableWhenDisabled>
            <SignIn size={16} aria-hidden="true" />
            Sign in
          </Button>
        )}
        {waiting && (
          <Button variant="ghost" size="sm" onClick={() => { action.current?.focus(); void overleaf.cancel(); }}>Cancel</Button>
        )}
      </div>
    </div>
  );
}

/**
 * A listing read again behind the rows on screen, with each project where the reader last saw it
 * and the new ones after them: Overleaf lists the last one edited first, and a row must not move
 * from under the pointer.
 */
function inOrder(listed: EditorOverleafProject[], order: string[]) {
  const places = new Map(order.map((id, place) => [id, place]));
  return listed.toSorted((a, b) => (places.get(a.id) ?? order.length) - (places.get(b.id) ?? order.length));
}

/**
 * Overleaf for this paper's source: signing in through Overleaf's own window in the Mac app, linking
 * one of the account's projects to this paper, and syncing or editing live with it. Linked to a paper
 * that already has source here, the files here stay as they are until the reader runs Sync now, and
 * live editing waits for that first sync, so neither side's files are replaced unasked.
 */
export function OverleafDialog({ open, onOpenChange, scope, project, onProject, onSynced, onStatus, prepare, live = null, known = null }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope: EditorScope;
  project: EditorProject | null;
  onProject: (project: EditorProject) => void;
  onSynced?: (sync: EditorSync) => void;
  /**
   * Saves the editor's drafts before a link or a sync, so neither runs over unsaved edits. Resolves
   * false when a file could not be saved or has a conflict to settle first.
   */
  prepare?: () => Promise<boolean>;
  /** Every Overleaf status this dialog reads, so the editor knows whether it is linked and writable. */
  onStatus?: (status: EditorOverleafStatus) => void;
  /** Live collaboration, for a project linked to Overleaf. */
  live?: OverleafLive | null;
  /** The status the editor already read for its bar, so the dialog opens with the linked project drawn. */
  known?: EditorOverleafStatus | null;
}) {
  const { uid, paperKey } = scope;
  const overleaf = useOverleafAccount(uid, open);
  const connected = overleaf.account?.connected === true;
  const [read, setRead] = useState<EditorOverleafStatus | null>(null);
  // The account's projects as this window last listed them, so they are there as the dialog opens.
  const listed = useSyncExternalStore(overleafProjectsAnswer.subscribe, () => overleafProjectsAnswer.get(uid)) ?? null;
  // Why the account's projects did not load, and how many times the reader asked for them again.
  const [listError, setListError] = useState('');
  const [listAttempt, setListAttempt] = useState(0);
  // The rows the dialog opened with, when this window had a list: they come with the dialog, and
  // one that answers later fades in.
  const [opened, setOpened] = useState(() => ({ open, order: open && listed ? listed.map(item => item.id) : null }));
  const [picked, setChoice] = useState('');
  if (opened.open !== open) {
    setOpened({ open, order: open && listed ? listed.map(item => item.id) : null });
    // A choice is for the visit it was made in: the next one may list another account's projects.
    if (!open) setChoice('');
  }
  const projects = listed && opened.order ? inOrder(listed, opened.order) : listed;
  // A project the list no longer has, read again behind the one the reader chose from, is not chosen.
  const choice = projects?.some(item => item.id === picked) ? picked : '';
  const gone = picked !== '' && projects !== null && choice === '';
  const [busy, setBusy] = useState<'link' | 'sync' | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  // Linked to source that was already here: the two sides are brought in line by a sync before live editing.
  const [needsSync, setNeedsSync] = useState(false);
  const reportStatus = useRef(onStatus);
  useLayoutEffect(() => { reportStatus.current = onStatus; });
  const pick = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // What this paper is linked to. Read again when the account signs in or out, so the editor's bar follows.
  const status = read ?? known;
  const projectId = connected ? status?.projectId ?? null : null;
  const linked = projectId !== null;
  // An account on its way out offers nothing to link.
  const unlinked = connected && overleaf.phase !== 'leaving' && status !== null && !linked;
  useEffect(() => {
    if (!open) return undefined;
    let current = true;
    latexEditor.overleafStatus({ uid, paperKey }).then((next) => {
      if (!current) return;
      setRead(next);
      reportStatus.current?.(next);
    }, (cause: unknown) => { if (current) setError(overleafFailure(cause)); });
    return () => { current = false; };
  }, [open, uid, paperKey, connected]);

  useEffect(() => {
    if (!open || !unlinked) return undefined;
    let current = true;
    readOverleafProjects(uid).then(
      (kept) => {
        if (!current) return;
        // The PaperTok account left and came back while Overleaf answered: ask for the one here now.
        if (kept) setListError('');
        else setListAttempt(count => count + 1);
      },
      (cause: unknown) => { if (current) setListError(overleafFailure(cause)); },
    );
    return () => { current = false; };
  }, [open, unlinked, uid, listAttempt]);

  const signOut = () => {
    setOpened({ open, order: null });
    setListError('');
    setChoice('');
    setMessage('');
    setError('');
    void overleaf.signOut();
  };

  // A choice taken back is said in the foot, where a screen reader hears it: a radio does not announce being cleared.
  const choose = (id: string) => {
    setChoice(id);
    setMessage(id ? '' : 'No project chosen.');
  };

  const link = async () => {
    if (!choice) return;
    const startedAt = actionStart();
    setBusy('link');
    setError('');
    try {
      if (prepare && !(await prepare())) {
        setError('Save your edits or settle the files marked as conflicts in the editor, then link.');
        return;
      }
      const made = await latexEditor.overleafLink({ uid, paperKey }, choice);
      if (!alive.current || !sameAccount(startedAt)) return;
      onProject(made);
      if (!project) {
        toastForAccount(startedAt, 'Overleaf project linked', { type: 'success' });
        onOpenChange(false);
        return;
      }
      const next = await latexEditor.overleafStatus({ uid, paperKey });
      if (!alive.current || !sameAccount(startedAt)) return;
      setRead(next);
      reportStatus.current?.(next);
      setNeedsSync(true);
      toastForAccount(startedAt, 'Overleaf project linked', {
        type: 'success',
        description: 'Your files are unchanged. Choose Sync now before you start live editing.',
      });
    } catch (cause) {
      if (alive.current) toastError(overleafFailure(cause), { startedAt });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const sync = async () => {
    const startedAt = actionStart();
    setBusy('sync');
    setError('');
    setMessage('');
    try {
      if (prepare && !(await prepare())) {
        setError('Save your edits or settle the files marked as conflicts in the editor, then sync.');
        return;
      }
      const result = await latexEditor.overleafSync({ uid, paperKey });
      if (!alive.current || !sameAccount(startedAt)) return;
      onSynced?.(result);
      if (result.conflicts.length) {
        setMessage(`${result.message} These files changed on both sides and need your choice: ${result.conflicts.join(', ')}.`);
      } else {
        setNeedsSync(false);
        toastForAccount(startedAt, result.message, { type: 'success' });
      }
    } catch (cause) {
      if (alive.current) toastError(overleafFailure(cause), { startedAt });
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const isLive = live?.state === 'live' || live?.state === 'sending';
  const access = status?.readOnly ? 'Read only' : '';
  const said = message || (gone ? 'The project you chose is no longer in your Overleaf account.' : '');
  const failed = error || overleaf.error;
  return (
    <Dialog open={open} onOpenChange={(next) => {
      // A reopened dialog starts without the last visit's messages.
      if (!next) { setError(''); setMessage(''); overleaf.clear(); }
      onOpenChange(next);
    }}>
      <DialogContent className="le-overleaf" overlayClassName="le-dialog-scrim" desktopInitialFocus={heading}>
        <header className="le-overleaf-head">
          <span className="le-overleaf-plate"><OverleafMark size={22} /></span>
          <div>
            <DialogTitle ref={heading} tabIndex={-1}>Overleaf</DialogTitle>
            <DialogDescription>Sync this paper’s source with an Overleaf project, or edit it live with your collaborators.</DialogDescription>
          </div>
        </header>

        <div className="le-overleaf-body">
          <Account overleaf={overleaf} busy={busy !== null} onSignOut={signOut} />

          {linked && status && (
            <div className="le-overleaf-row">
              <div className="le-overleaf-who">
                <p className="le-label">Linked project</p>
                <p className="le-overleaf-name">{status.projectName ?? status.projectId}</p>
              </div>
              {access && <span className="le-overleaf-stamp">{access}</span>}
            </div>
          )}

          {linked && live && (
            <section className="le-overleaf-live" aria-labelledby="le-live-heading">
              <div className="le-overleaf-row">
                <h3 id="le-live-heading" className="le-label">Live editing</h3>
                <p className="le-live" data-state={live.state} role="status">
                  {isLive ? (
                    <>
                      <span>{live.state === 'sending' ? 'Sending edits' : 'Live'}</span>
                      <span className="le-live-count">{live.documents} {live.documents === 1 ? 'file' : 'files'}</span>
                    </>
                  ) : live.label}
                </p>
              </div>
              <p className="le-note-line">
                {isLive
                  ? 'Each save goes to Overleaf as you make it, and your collaborators’ edits arrive here as they make them. A file you are editing when theirs arrives asks which version to keep.'
                  : 'Connect to send each save to Overleaf at once and receive your collaborators’ edits as they make them. Until then, Sync now exchanges saved files on demand.'}
              </p>
              {needsSync && !isLive && (
                <p className="le-banner le-banner--conflict">Sync once before live editing: the files here and on Overleaf may differ, and live editing starts from one shared version.</p>
              )}
              {live.error && (
                <p className="le-error" role="alert">
                  {live.error}
                  {!isLive && ' If the files here and on Overleaf differ, run Sync now first, then start live editing again.'}
                </p>
              )}
              <div className="le-overleaf-actions">
                {isLive ? (
                  <Button variant="outline" onClick={() => { void live.disconnect(); }} disabled={live.busy} aria-busy={live.busy || undefined}>
                    <Working>{live.busy ? 'Disconnecting…' : 'Stop live editing'}</Working>
                  </Button>
                ) : (
                  <>
                    <Button variant={needsSync ? 'default' : 'outline'} onClick={() => { void sync(); }} disabled={busy !== null || live.busy} aria-busy={busy === 'sync' || undefined}>
                      <ArrowsClockwise size={15} aria-hidden="true" />
                      <Working>{busy === 'sync' ? 'Syncing…' : 'Sync now'}</Working>
                    </Button>
                    <Button variant={needsSync ? 'outline' : 'default'} onClick={() => { void live.connect(); }} disabled={needsSync || live.busy || busy !== null || live.state === 'connecting'} aria-busy={live.busy || live.state === 'connecting' || undefined}>
                      <Broadcast size={15} aria-hidden="true" />
                      <Working>{live.busy || live.state === 'connecting' ? 'Connecting…' : 'Start live editing'}</Working>
                    </Button>
                  </>
                )}
              </div>
            </section>
          )}

          {linked && status && <OverleafComments scope={scope} readOnly={status.readOnly} />}

          {linked && !live && (
            <div className="le-overleaf-row">
              <p className="le-note-line">Open this paper’s source to sync it or edit it live.</p>
            </div>
          )}

          {connected && status === null && !failed && (
            <div className="le-overleaf-row" aria-busy="true">
              <p className="le-note-line le-overleaf-late" role="status">Checking this paper’s link…</p>
            </div>
          )}

          {unlinked && (
            <div className="le-overleaf-projects" data-listed={opened.order ? '' : undefined} aria-busy={projects === null && !listError}>
              <p id={`${pick}-legend`} className="le-label">Link a project to this paper</p>
              {listError && (
                <div className="le-overleaf-row">
                  <p className="le-error" role="alert">{listError}</p>
                  <Button variant="outline" size="sm" onClick={() => { setListError(''); setListAttempt(count => count + 1); }}>Try again</Button>
                </div>
              )}
              {projects === null && !listError && (
                <div className="le-overleaf-loading le-overleaf-late" role="status">
                  <span className="visually-hidden">Loading your Overleaf projects…</span>
                  <i /><i /><i /><i />
                </div>
              )}
              {projects?.length === 0 && !listError && (
                <p className="le-note-line">Your Overleaf account has no projects yet. Create one on Overleaf, then open this dialog again.</p>
              )}
              {projects && projects.length > 0 && !listError && (
                <fieldset className="le-overleaf-list" aria-labelledby={`${pick}-legend`}>
                  {projects.map(item => (
                    <label
                      key={item.id}
                      className="le-overleaf-option"
                      // The second click of a double-click is not a second choice: it would take back the first.
                      // Stopped as well as cancelled, or React would still read a change from it.
                      onClickCapture={(event) => {
                        if (event.detail > 1) {
                          event.preventDefault();
                          event.stopPropagation();
                        }
                      }}
                    >
                      <input
                        type="radio"
                        name={pick}
                        value={item.id}
                        checked={choice === item.id}
                        onChange={() => choose(item.id)}
                        // A radio alone cannot be cleared. Choosing the chosen project again takes the
                        // choice back: a click, or Space, which the engine ignores on a checked radio.
                        onClick={() => { if (choice === item.id) choose(''); }}
                        onKeyUp={(event) => {
                          if (event.key !== ' ' || choice !== item.id) return;
                          // Left to the engine, Space would check the radio this has just cleared.
                          event.preventDefault();
                          choose('');
                        }}
                      />
                      <span className="le-overleaf-option-name">{item.name}</span>
                      <span className="le-mono">{accessText(item.accessLevel)}</span>
                    </label>
                  ))}
                </fieldset>
              )}
            </div>
          )}
        </div>

        <footer className="le-overleaf-foot">
          <div className="le-overleaf-said">
            <p className="le-note-line" role="status" aria-live="polite">{said}</p>
            {failed && <p className="le-error" role="alert">{failed}</p>}
            {unlinked && project && !said && !failed && projects && projects.length > 0 && (
              <p className="le-note-line">The files here stay as they are until you sync.</p>
            )}
          </div>
          {unlinked && projects && projects.length > 0 && (
            <Button onClick={() => { void link(); }} disabled={!choice || busy !== null} focusableWhenDisabled aria-busy={busy === 'link' || undefined}>
              <Working>{busy === 'link' ? 'Linking…' : project ? 'Link project' : 'Link and open'}</Working>
            </Button>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
