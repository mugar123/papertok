import { isDesktop } from '../../services/desktop.ts';
import type { Paper } from '../../models/paper.ts';
import { FolderArt, FolderInfo } from './mac-library.tsx';
import type { OwnList } from '../../utils/own-lists.ts';
/**
 * The one window that creates a list — and, since the palette landed, the one
 * that edits it.
 *
 * There used to be two. "Mis listas" grew a form inside the card of the grid —
 * icons at 16 px, a bare input, no header — while the save-and-organize modal
 * opened a proper window. They drifted apart in both directions: the card knew
 * how to say "it could not be created" and the window did not, so a failed
 * create in the modal printed to the console and left the owner staring at an
 * unchanged screen.
 *
 * Editing is the same three fields as creating, so it is the same window with
 * `list` passed in rather than a second one: a separate editor is how the pair
 * above drifted, and there is no reason to run that experiment twice.
 *
 * This component owns the FORM and nothing else. Writing the list stays with
 * each caller, because the two writes genuinely differ: the lists page adds to
 * its own state, and the save modal also revises the session cache it keeps and
 * ticks the new list for the pending save. Keeping persistence out is what stops
 * the two from diverging again.
 *
 * A Base UI Dialog (ui/dialog.jsx), and a nested one when the Mac app opens it
 * from inside the save modal: the primitive keeps the stack, so Escape and a press
 * outside reach only the topmost window and fold this one without touching
 * the modal underneath or its unsaved-changes guard. The Root stays mounted
 * while `open` is false — that is how the exit gets to play before the popup
 * leaves the document. On the web the save modal shows the form as a view of
 * its own window instead (`plain`).
 */
import { useEffect, useId, useReducer, useRef, useState } from 'react';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { GlobeSimple } from '@phosphor-icons/react/dist/csr/GlobeSimple';
import { LockSimple } from '@phosphor-icons/react/dist/csr/LockSimple';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { AVAILABLE_ICONS, getIcon } from '../../utils/icons.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { Input } from '../ui/input.tsx';
import { Label } from '../ui/label.tsx';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group.tsx';
import {
  canSubmitCreateList,
  createListFormReducer,
  CREATE_LIST_FORM_INITIAL,
  MAX_LIST_NAME_LENGTH,
} from '../../utils/create-list-form-model.ts';
import { LIST_COLORS, randomListColorId, resolveListColorId } from '../../utils/list-colors.ts';
import './create-list-dialog.css';

const COPY = {
  en: {
    title: 'New list',
    editTitle: 'Edit list',
    close: 'Close',
    nameLabel: 'Name',
    namePlaceholder: 'e.g. Thesis reading',
    iconLabel: 'Icon',
    colorLabel: 'Colour',
    visibilityLabel: 'Visibility',
    private: 'Private',
    public: 'Public',
    create: 'Create',
    creating: 'Creating...',
    save: 'Save',
    saving: 'Saving...',
    cancel: 'Cancel',
    error: 'It could not be created. Try again.',
    editError: 'It could not be saved. Try again.',
    colors: {
      ochre: 'Ochre',
      olive: 'Olive',
      green: 'Green',
      teal: 'Teal',
      blue: 'Blue',
      indigo: 'Indigo',
      violet: 'Violet',
      crimson: 'Crimson',
    },
  },
};

/**
 * `onCreate(name, icon, color, { isPublic })` and `onSave(listId, { name, icon, color })`
 * belong to the caller and are expected to throw when the write did not land.
 * Resolving closes the window; throwing keeps it open and shows the error —
 * which is the whole of what the save modal needed to stop failing in silence.
 *
 * Passing `list` puts the window in edit mode; leaving it out creates.
 */
export default function CreateListDialog({
  open,
  previewPaper,
  list = null,
  onClose,
  onCreate,
  onSave,
  plain = false,
}: { open: boolean; previewPaper?: Partial<Paper>; list?: OwnList | null; plain?: boolean; onClose: (withPointer?: boolean) => void; onCreate?: (name: string, icon: string, color: string, options: { isPublic: boolean }) => Promise<void>; onSave?: (id: string, fields: { name: string; icon: string; color: string }) => Promise<void> }) {
  const [state, dispatch] = useReducer(createListFormReducer, CREATE_LIST_FORM_INITIAL);
  // Only asked when creating: a list's visibility afterwards is My lists'.
  const [visibility, setVisibility] = useState('private');
  // Back to private on every open, adjusted while rendering like `openedWith`.
  const [openSeen, setOpenSeen] = useState(open);
  if (open !== openSeen) {
    setOpenSeen(open);
    if (open) setVisibility('private');
  }
  // Ties the name field to its error message (aria-describedby).
  const nameErrorId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Two Enters can arrive before React renders the busy state. A unique
  // token also keeps a late response from unlocking the next form on Back.
  const inFlight = useRef<symbol | null>(null);

  /**
   * The list the window is showing, which is not always the list it is being
   * handed. The caller clears its own state in the same turn it closes the
   * window -- `onClose={() => setEditing(null)}` -- but Base UI keeps the
   * popup in the document until `dialogOut` has played, so a `list` read
   * straight through would make the window change its mind on the way out.
   * Everything that tells the two windows apart hangs off `editing`: the
   * title, the colour hint, the privacy note and the submit button. Measured
   * 2026-09-07, closing the editor: at the first frame after the click the
   * card already read "Nueva lista" / "Crear" and had grown from 417px to
   * 487px, and it faded out at that new size -- one window becoming the other
   * in front of the owner, which is what reads as two of them overlapping.
   *
   * So the window holds the list it was opened with until it is gone. The
   * hold is React's own "adjust state while rendering": it is written only
   * while the window is open, and it re-renders before the browser paints,
   * so the window never shows a frame of the wrong list on the way in
   * either. `open` is still the caller's — a component left mounted for good
   * is closed between uses like any other, and takes the next list then.
   */
  const [openedWith, setOpenedWith] = useState(list);
  if (open && openedWith !== list) setOpenedWith(list);
  const activeList = open ? list : openedWith;

  const editing = Boolean(activeList);
  const { id: listId, name: listName, emoji: listIcon } = activeList ?? {};
  // Not `list.color`: a list made before the palette existed has none, and the
  // card is already painting it with the colour derived from its id. The picker
  // has to tick that one, or opening the editor silently offers to change a
  // colour the owner never sees as current.
  const listColor = editing ? resolveListColorId(activeList) : null;

  useEffect(() => {
    if (!open) return undefined;
    inFlight.current = null;
    dispatch({
      type: 'open',
      preset: editing
        ? { name: listName!, icon: listIcon!, color: listColor! }
        : { color: randomListColorId() },
    });
    return () => { if (isDesktop()) inFlight.current = null; };
  }, [open, editing, listName, listIcon, listColor]);

  const copy = COPY.en;

  /**
   * Every close path lands here, so none of them can abandon a write midway.
   * The caller owns `open`; clearing it starts the exit, and Base UI keeps the
   * popup in the document until `dialogOut` has played (or, under
   * `prefers-reduced-motion`, not at all) and then hands focus back to the
   * button that opened the window.
   */
  const requestClose = (withPointer = false) => {
    if (!inFlight.current) onClose(withPointer);
  };

  const submit = async (withPointer = false) => {
    if (!open || inFlight.current || !canSubmitCreateList(state)) return;
    const request = Symbol();
    inFlight.current = request;
    dispatch({ type: 'submit' });
    try {
      const fields = { name: state.name.trim(), icon: state.icon, color: state.color };
      if (editing) await onSave!(listId!, fields);
      else await onCreate!(fields.name, fields.icon, fields.color, { isPublic: visibility === 'public' });
      if (inFlight.current !== request) return;
      inFlight.current = null;
      onClose(withPointer);
    } catch (err) {
      if (inFlight.current !== request) return;
      // The window says "try again"; the console says why. A permission-denied
      // from the rules and a dead connection look identical on screen.
      console.error('The list could not be saved', err);
      inFlight.current = null;
      dispatch({ type: 'failed' });
    }
  };

  const mac = isDesktop();
  const submitting = mac && state.busy;
  const preview = { ...activeList, id: listId || 'preview', name: state.name, color: state.color, emoji: state.icon };
  const fields = (
    <>
        <div className="create-list-field">
          <Label className="create-list-field-label" htmlFor="create-list-name">{copy.nameLabel}</Label>
          <Input
            id="create-list-name"
            className="create-list-input"
            placeholder={copy.namePlaceholder}
            ref={inputRef}
            readOnly={submitting}
            value={state.name}
            maxLength={MAX_LIST_NAME_LENGTH}
            aria-invalid={state.error ? 'true' : undefined}
            aria-describedby={state.error ? nameErrorId : undefined}
            onChange={(event) => dispatch({ type: 'name', value: event.target.value })}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submit(); }}
          />
        </div>

        {/* Two pickers, two radio groups: one choice among a few, arrow keys
            between them, and a real button behind each swatch. The item
            styles itself from `data-checked`. */}
        <div className="create-list-field">
          <span id="create-list-icon-label" className="create-list-field-label">{copy.iconLabel}</span>
          <RadioGroup
            className="create-list-icon-picker"
            disabled={submitting}
            aria-labelledby="create-list-icon-label"
            value={state.icon}
            onValueChange={(value) => dispatch({ type: 'icon', value })}
          >
            {AVAILABLE_ICONS.map((iconName) => {
              const Icon = getIcon(iconName);
              return (
                <RadioGroupItem
                  key={iconName}
                  value={iconName}
                  aria-label={iconName}
                  nativeButton
                  render={<button type="button" className="create-list-icon-btn" />}
                >
                  <Icon size={22} aria-hidden="true" />
                </RadioGroupItem>
              );
            })}
          </RadioGroup>
        </div>

        <div className="create-list-field">
          <span id="create-list-color-label" className="create-list-field-label">{copy.colorLabel}</span>
          <RadioGroup
            className="create-list-color-picker"
            disabled={submitting}
            aria-labelledby="create-list-color-label"
            value={state.color}
            onValueChange={(value) => dispatch({ type: 'color', value })}
          >
            {LIST_COLORS.map((colorId) => (
              <RadioGroupItem
                key={colorId}
                value={colorId}
                aria-label={copy.colors[colorId as keyof typeof copy.colors]}
                title={copy.colors[colorId as keyof typeof copy.colors]}
                nativeButton
                render={(
                  <button
                    type="button"
                    className="create-list-color-btn"
                    style={{ '--swatch': `var(--list-${colorId})` }}
                  />
                )}
              >
                {state.color === colorId && <Check size={15} weight="bold" aria-hidden="true" />}
              </RadioGroupItem>
            ))}
          </RadioGroup>
        </div>

        {!editing && (
          <div className="create-list-field">
            <span id="create-list-visibility-label" className="create-list-field-label">{copy.visibilityLabel}</span>
            <RadioGroup
              className="create-list-visibility"
              disabled={submitting}
              aria-labelledby="create-list-visibility-label"
              value={visibility}
              onValueChange={setVisibility}
            >
              {([['private', LockSimple], ['public', GlobeSimple]] as const).map(([value, Icon]) => (
                <RadioGroupItem
                  key={value}
                  value={value}
                  nativeButton
                  render={<button type="button" className="create-list-visibility-btn" />}
                >
                  <Icon size={15} aria-hidden="true" /> {copy[value]}
                </RadioGroupItem>
              ))}
            </RadioGroup>
          </div>
        )}

        {state.error && (
          <p id={nameErrorId} className="create-list-error" role="alert">
            {editing ? copy.editError : copy.error}
          </p>
        )}

    </>
  );

  const body = (
    <>
        {fields}
        <div className="create-list-actions">
          <Button variant="outline" disabled={submitting} onClick={event => requestClose(event.detail > 0)}>
            {copy.cancel}
          </Button>
          <Button onClick={event => { void submit(event.detail > 0); }} disabled={!canSubmitCreateList(state)} focusableWhenDisabled={submitting}>
            {editing
              ? (state.busy ? copy.saving : mac ? 'Save changes' : copy.save)
              : (state.busy ? copy.creating : copy.create)}
          </Button>
        </div>
    </>
  );

  if (plain) return <div className="create-list-plain">{body}</div>;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => { if (!nextOpen) requestClose(); }}
    >
      <DialogContent
        className={mac ? 'create-list-card ml-create' : 'create-list-card'}
        overlayClassName="create-list-scrim"
        showClose={false}
        closeLabel={copy.close}
        // The name field, and not the first tabbable thing (the X): a keyboard
        // user opens this window to type a name.
        initialFocus={inputRef}
      >
        <div className="create-list-header">
          <DialogTitle render={<h3 />}>{editing ? copy.editTitle : copy.title}</DialogTitle>
          <DialogClose
            render={<Button variant="ghost" size="icon-sm" aria-label={copy.close} disabled={submitting} />}
          >
            <X size={16} aria-hidden="true" />
          </DialogClose>
        </div>

        {mac && <div className="ml-preview" aria-hidden>
          <div className="ml-tile">
            <FolderArt list={preview} paper={previewPaper} shared={editing ? undefined : visibility === 'public'}>
              <div className="ml-caption"><h2>{state.name.trim() || 'Untitled list'}</h2><FolderInfo list={preview} /></div>
            </FolderArt>
          </div>
        </div>}
        {body}
      </DialogContent>
    </Dialog>
  );
}
