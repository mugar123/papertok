import type { FormEvent, RefObject } from 'react';
import { useId, useRef, useState } from 'react';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';

/** The bridge takes a name of at most 80 characters (src-tauri/src/agent/validate.rs, NAME_CHARS). */
export const NAME_MAX = 80;

interface DialogFrame {
  /** Where focus goes when the dialog has left: the control that opened it. */
  finalFocus: RefObject<HTMLElement | null>;
  /** The dialog has finished leaving. */
  onClosed: () => void;
}

/** New project, as the Projects window and Settings › Agents open it. `onCreate` rejects when the name is refused. */
export function NewProjectDialog({ onCreate, finalFocus, onClosed }: DialogFrame & { onCreate: (name: string) => Promise<void> }) {
  return (
    <ProjectNameDialog
      title="New project"
      description="A project keeps its chats, your notes and your documents together, so your agent starts each chat knowing what you are working on."
      submitLabel="Create project"
      onSubmit={onCreate}
      finalFocus={finalFocus}
      onClosed={onClosed}
    />
  );
}

/** Names a project: one field. */
function ProjectNameDialog({ title, description, submitLabel, onSubmit, finalFocus, onClosed }: DialogFrame & {
  title: string;
  description: string;
  submitLabel: string;
  /** Rejects when the name is refused. */
  onSubmit: (name: string) => Promise<void>;
}) {
  const { open, requestClose } = usePopupOpenOnMount();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fieldId = useId();
  const field = useRef<HTMLInputElement | null>(null);
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Give the project a name.');
      return;
    }
    setBusy(true);
    setError('');
    onSubmit(trimmed).then(requestClose, () => {
      setBusy(false);
      setError('The project could not be saved. Try another name.');
    });
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) requestClose(); }} onOpenChangeComplete={(next) => { if (!next) onClosed(); }}>
      <DialogContent desktopInitialFocus={field} className="ag-dialog" overlayClassName="ag-dialog-scrim" finalFocus={finalFocus}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="ag-dialog-body">{description}</DialogDescription>
        <form onSubmit={submit} noValidate>
          <div className="ag-dialog-field">
            <Label htmlFor={fieldId}>Name</Label>
            <Input
              id={fieldId}
              ref={field}
              value={name}
              maxLength={NAME_MAX}
              autoComplete="off"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={event => setName(event.target.value)}
            />
            <p id={errorId} className="ag-dialog-error" role="alert">{error}</p>
          </div>
          <div className="ag-dialog-actions">
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>Cancel</Button>
            <Button type="submit" disabled={busy} focusableWhenDisabled>{busy ? 'Saving…' : submitLabel}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
