import type { FormEvent } from 'react';
import { useId, useRef, useState } from 'react';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { AgentProjectBusyError } from '../../services/agent-session.ts';
import { thisComputer } from '../../services/desktop.ts';
import { agentBinaryPathProblem } from '../../utils/agent-settings.ts';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '../ui/alert-dialog.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';

// The small windows of Settings › Agents. Each holds its own `open` and is
// unmounted by the page from `onClosed`, once its leave has played (design.md,
// Traps). Focus returns to the control that opened it, which Base UI does.

/** The bridge takes a project name of at most 80 characters (src-tauri/src/agent/validate.rs). */
const PROJECT_NAME_MAX = 80;

const PATH_PROBLEMS = {
  empty: 'Enter the path to the program.',
  relative: 'Enter a full path, starting with /.',
  too_long: 'That path is too long.',
  control: 'A path is one line of text. Paste it again without line breaks.',
};

/** Where one agent's program is, set by hand. Saving asks the bridge to check it. */
export function AgentPathDialog({ agentName, initial, onSave, onClosed }: {
  agentName: string;
  initial: string;
  onSave: (path: string) => void;
  onClosed: () => void;
}) {
  const { open, requestClose } = usePopupOpenOnMount();
  const [path, setPath] = useState(initial);
  const [error, setError] = useState('');
  const fieldId = useId();
  const field = useRef<HTMLInputElement | null>(null);
  const hintId = useId();
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const problem = agentBinaryPathProblem(path);
    if (problem) {
      setError(PATH_PROBLEMS[problem]);
      return;
    }
    onSave(path.trim());
    requestClose();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) requestClose(); }} onOpenChangeComplete={(next) => { if (!next) onClosed(); }}>
      <DialogContent desktopInitialFocus={field} className="agent-settings-dialog">
        <DialogTitle>Path to {agentName}</DialogTitle>
        <DialogDescription>
          The full path to the {agentName} program on {thisComputer()}. PaperTok checks that it runs when you save.
        </DialogDescription>
        <form onSubmit={submit} noValidate>
          <div className="agent-settings-dialog-field">
            <Label htmlFor={fieldId}>Path</Label>
            <Input
              id={fieldId}
              ref={field}
              className="agent-settings-path-input"
              value={path}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="/opt/homebrew/bin/codex"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${errorId} ${hintId}` : hintId}
              onChange={(event) => { setPath(event.target.value); if (error) setError(''); }}
            />
            <p id={hintId} className="agent-settings-dialog-hint">In Terminal, <code>which</code> followed by the program’s name prints it.</p>
            <p id={errorId} className="agent-settings-dialog-error" role="alert">{error}</p>
          </div>
          <div className="agent-settings-dialog-actions">
            <Button type="button" variant="outline" onClick={requestClose}>Cancel</Button>
            <Button type="submit">Save path</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A new name for a project. Rejects from `onRename` leave it open with a line saying so. */
export function ProjectRenameDialog({ name, onRename, onClosed }: {
  name: string;
  onRename: (name: string) => Promise<void>;
  onClosed: () => void;
}) {
  const { open, requestClose } = usePopupOpenOnMount();
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fieldId = useId();
  const field = useRef<HTMLInputElement | null>(null);
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) {
      setError('Give the project a name.');
      return;
    }
    if (trimmed === name) {
      requestClose();
      return;
    }
    setBusy(true);
    setError('');
    onRename(trimmed).then(requestClose, () => {
      setBusy(false);
      setError('The project could not be renamed. Try another name.');
    });
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) requestClose(); }} onOpenChangeComplete={(next) => { if (!next) onClosed(); }}>
      <DialogContent desktopInitialFocus={field} className="agent-settings-dialog">
        <DialogTitle>Rename “{name}”</DialogTitle>
        <DialogDescription>Its folder on {thisComputer()} takes the new name too.</DialogDescription>
        <form onSubmit={submit} noValidate>
          <div className="agent-settings-dialog-field">
            <Label htmlFor={fieldId}>Name</Label>
            <Input
              id={fieldId}
              ref={field}
              value={value}
              maxLength={PROJECT_NAME_MAX}
              autoComplete="off"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={event => setValue(event.target.value)}
            />
            <p id={errorId} className="agent-settings-dialog-error" role="alert">{error}</p>
          </div>
          <div className="agent-settings-dialog-actions">
            <Button type="button" variant="outline" disabled={busy} focusableWhenDisabled onClick={requestClose}>Cancel</Button>
            <Button type="submit" disabled={busy} focusableWhenDisabled aria-busy={busy || undefined}>{busy ? 'Renaming…' : 'Rename'}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Asks before a project is deleted. While it deletes both buttons wait and
 * nothing closes it; refused, it stays open and says so.
 */
export function ProjectDeleteDialog({ name, onDelete, focusAfterDelete, onClosed }: {
  name: string;
  onDelete: () => Promise<void>;
  focusAfterDelete: () => HTMLElement | null;
  onClosed: () => void;
}) {
  const { open, requestClose } = usePopupOpenOnMount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const deleted = useRef(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirm = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    onDelete().then(() => {
      deleted.current = true;
      requestClose();
    }, (refusal: unknown) => {
      inFlight.current = false;
      setBusy(false);
      setError(refusal instanceof AgentProjectBusyError
        ? 'A chat in this project is being answered. Stop it or wait for it to finish, then try again.'
        : 'The project could not be deleted. Try again.');
    });
  };
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => { if (!next && !inFlight.current) requestClose(); }}
      onOpenChangeComplete={(next) => { if (!next) onClosed(); }}
    >
      <AlertDialogContent desktopInitialFocus={cancelRef} className="agent-settings-dialog" aria-busy={busy || undefined} finalFocus={() => (deleted.current && focusAfterDelete()) || true}>
        <AlertDialogTitle render={<h2 />}>Delete “{name}”?</AlertDialogTitle>
        <AlertDialogDescription>
          Its chats, its notes and the copies of its documents are deleted from {thisComputer()}. Your original files stay where they are, and lists and feeds your agent made stay in your account.
        </AlertDialogDescription>
        <p className="agent-settings-dialog-error" role="alert">{error}</p>
        <div className="agent-settings-dialog-actions">
          <Button ref={cancelRef} variant="outline" disabled={busy} focusableWhenDisabled onClick={() => { if (!inFlight.current) requestClose(); }}>Cancel</Button>
          <Button variant="destructive" disabled={busy} focusableWhenDisabled aria-busy={busy || undefined} onClick={confirm}>Delete project</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
