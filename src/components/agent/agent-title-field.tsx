import type { KeyboardEvent } from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import { enteringEditMenu } from '../../context/desktop-menu-context.ts';
import './agent-panel.css';

/**
 * A name that is edited where it is read: the chat's title in the panel's
 * header, a project's name and a chat's title in the Projects window. At rest
 * it is a button showing the name; pressed, or set `editing` by a pencil
 * button beside it, it is a field holding the name, selected. Enter or leaving
 * the field saves, Escape puts the name back and goes no further, so the
 * panel or the window around it stays open.
 *
 * `editing` and `onEditingChange` let a caller start the edit, or draw the
 * rest state itself: a chat row is a button that opens the chat, so it mounts
 * this field only while its title is edited, and takes focus back when told
 * the edit ended from the keyboard.
 */
export default function AgentTitleField({ value, label, maxLength, onSave, editing, onEditingChange, className }: {
  value: string;
  /** What the edit is called ("Rename chat"): the field's name, and the start of the button's. */
  label: string;
  maxLength: number;
  /** Rejects when the name was refused: the field shows `value` again, and the caller says why. */
  onSave: (next: string) => Promise<void>;
  editing?: boolean;
  /** `keyboard`: the edit ended with Enter or Escape, so focus belongs back where the edit started. */
  onEditingChange?: (editing: boolean, keyboard: boolean) => void;
  className?: string;
}) {
  const [own, setOwn] = useState(false);
  const active = editing ?? own;
  const [draft, setDraft] = useState(value);
  // Each edit starts from the name as it is now, however it was started.
  const [shown, setShown] = useState(active);
  if (shown !== active) {
    setShown(active);
    if (active) setDraft(value);
  }
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  // Enter saves and the field then leaves, which can blur it: one end per edit.
  const ended = useRef(false);
  const refocus = useRef(false);

  useLayoutEffect(() => {
    if (active) {
      ended.current = false;
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    } else if (refocus.current) {
      refocus.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [active]);

  const change = (next: boolean, keyboard: boolean) => {
    if (editing === undefined) setOwn(next);
    if (!next) refocus.current = keyboard;
    onEditingChange?.(next, keyboard);
  };
  const start = () => change(true, false);
  const end = (save: boolean, keyboard: boolean) => {
    if (ended.current) return;
    const next = draft.replace(/\s+/g, ' ').trim();
    if (!save || !next || next === value) {
      ended.current = true;
      change(false, keyboard);
      return;
    }
    ended.current = true;
    setSaving(true);
    void onSave(next).catch(() => undefined).finally(() => {
      setSaving(false);
      change(false, keyboard);
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) end(false, true);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      end(true, true);
    }
  };

  if (!active) {
    return (
      <button ref={button} type="button" className={`ag-tf ${className ?? ''}`.trim()} aria-label={`${label}: ${value}`} title={value} onClick={start}>
        {value}
      </button>
    );
  }
  return (
    <input
      ref={input}
      className={`ag-tf ag-tf-input ${className ?? ''}`.trim()}
      value={draft}
      maxLength={maxLength}
      aria-label={label}
      autoComplete="off"
      spellCheck={false}
      readOnly={saving}
      aria-busy={saving || undefined}
      onChange={event => setDraft(event.target.value)}
      onKeyDown={onKeyDown}
      onBlur={event => { if (!enteringEditMenu(event.relatedTarget)) end(true, false); }}
    />
  );
}
