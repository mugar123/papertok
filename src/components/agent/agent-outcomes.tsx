import { useContext, useId, useRef, useState } from 'react';
import { ArrowClockwise } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import { ArrowCounterClockwise } from '@phosphor-icons/react/dist/csr/ArrowCounterClockwise';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Stack } from '@phosphor-icons/react/dist/csr/Stack';
import { AgentSessionContext } from '../../context/agent-session-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import type { AgentToolPart } from '../../models/agent-thread.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import { agentAnnotation, undoableHighlights } from '../../utils/agent-tools.ts';
import { Button } from '../ui/button.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { toastError } from '../ui/toast.ts';
import ScientificText from '../scientific-text.ts';
import type { SourceEdit, WriteOutcome } from './agent-runs.ts';
import { Swap } from './swap.tsx';
import './agent-outcomes.css';

// What a stretch of work left behind. Every outcome has the same frame: a glyph and a name on one
// line, its facts under it, and its actions at the end.

const plural = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

/** A list or feed, once, from the moment its name is known. Later calls change its count in place. */
export function WriteItem({ outcome, onOpen, onIntent, onUndo, onRedo }: {
  outcome: WriteOutcome;
  onOpen: (write: AgentWrite, from: HTMLElement) => void;
  onIntent?: (write: AgentWrite) => void;
  onUndo?: (write: AgentWrite) => Promise<void>;
  /** Makes it again after Undo, as it was. */
  onRedo?: (write: AgentWrite, removed: Record<string, unknown>) => Promise<void>;
}) {
  const { kind, write, undone, removed } = outcome;
  const [busy, setBusy] = useState(false);
  // Only the call that made it can be undone, and only what Undo kept can be made again.
  const act = !write?.created ? undefined : !undone ? onUndo && (() => onUndo(write)) : onRedo && removed && (() => onRedo(write, removed));
  const Glyph = kind === 'feed' ? Stack : Folder;
  const name = write?.name || outcome.name || (kind === 'feed' ? 'Untitled feed' : 'Untitled list');
  const count = write?.paperCount;
  const openButton = useRef<HTMLButtonElement>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  const menu = useDesktopMenu();
  const actions = write && !undone ? menu(`${kind === 'feed' ? 'Feed' : 'List'} actions`, (_trigger, afterClose) => <>
    <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => openButton.current?.click())}><ArrowSquareOut size={15} />Open {kind}</ContextMenuItem>
    {write.name && <ContextMenuCopy value={write.name}>Copy {kind} name</ContextMenuCopy>}
    {act && <ContextMenuItem aria-keyshortcuts="Meta+Z" disabled={busy} onClick={() => afterClose(() => undoButton.current?.click())}><ArrowCounterClockwise size={15} />Undo {kind} creation</ContextMenuItem>}
  </>) : undefined;
  return (
    <div className="ag-item ag-made" role="group" aria-label={name} data-new="" data-state={undone ? 'undone' : write ? 'done' : 'running'} {...actions}>
      <Glyph size={16} className="ag-item-glyph" aria-hidden="true" />
      <div className="ag-item-main">
        {write && !undone
          ? <button ref={openButton} type="button" className="ag-item-name ag-item-open" onClick={event => onOpen(write, event.currentTarget)} onPointerEnter={() => onIntent?.(write)} onFocus={() => onIntent?.(write)}><ScientificText>{name}</ScientificText></button>
          : <span className="ag-item-name"><ScientificText>{name}</ScientificText></span>}
        <span className="ag-item-facts">
          {undone ? <Swap id="undone">Removed</Swap>
            : !write ? <Swap id="making"><span className="ag-shimmer">Creating…</span></Swap>
              : count === undefined ? <Swap id="kind">{kind === 'feed' ? 'Custom feed' : 'List'}</Swap> : <Swap id={`n${count}`}>{plural(count, 'paper')}</Swap>}
          {write?.created && !undone && kind === 'list' && <span className="ag-tag">Private</span>}
        </span>
      </div>
      {act && (
        <Button ref={undoButton} variant="ghost" size="sm" className="ag-item-act" data-redo={undone || undefined} disabled={busy} focusableWhenDisabled aria-busy={busy || undefined}
          aria-label={undone ? `Create the ${kind} ${name} again` : `Undo: remove the ${kind} ${name}`}
          onClick={() => { setBusy(true); void act().finally(() => setBusy(false)); }}>
          <Swap id={`${undone}${busy}`}>{undone ? busy ? 'Creating…' : 'Create again' : busy ? 'Undoing…' : 'Undo'}</Swap>
        </Button>
      )}
    </div>
  );
}

const REFUSED: Record<string, string> = {
  quote_not_found: 'Not found in the text', outside_text: 'Outside the text', ambiguous: 'Appears more than once', too_short: 'Too short', too_long: 'Too long',
  already_highlighted: 'Already highlighted', limit_reached: 'Limit reached', paper_full: 'Paper full', paper_closed: 'Paper closed', not_full_text: 'PDF view',
  offline: 'Offline', disabled: 'Not allowed', not_ready: 'Not yet', stopped: 'Stopped', not_saved: 'Not saved',
};
const SHOWN = 4;

/** Every passage one answer marked, in one frame, in the colour it has on the page. */
export function MarksItem({ parts, live, fixed }: { parts: AgentToolPart[]; live: boolean; fixed: boolean }) {
  const session = useContext(AgentSessionContext);
  // The highlight whose Undo or Highlight again is under way, or `all`.
  const [busy, setBusy] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [said, setSaid] = useState('');
  const item = useRef<HTMLDivElement>(null);
  const marks = parts.map(part => ({ part, mark: agentAnnotation(part)! })).filter(({ mark }) => mark);
  // A highlight the agent comes back to, to write on it or place it on the PDF, is one line.
  const last = new Map(marks.flatMap(({ part, mark }) => (mark.status === 'highlighted' && mark.id ? [[mark.id, part.id]] : [])));
  const made = marks.filter(({ part, mark }) => mark.status === 'running' || (mark.status === 'highlighted' && (!mark.id || last.get(mark.id) === part.id)));
  const refused = marks.filter(({ mark }) => mark.status !== 'highlighted' && mark.status !== 'running');
  const ids = [...undoableHighlights(parts).keys()];
  const gone = made.length > 0 && made.every(({ part }) => part.undone);
  const every = made.flatMap(({ mark }) => (mark.id ? [mark.id] : []));
  const redo = (which: string[], key: string) => {
    if (!session) return;
    setBusy(key);
    void session.redoAnnotations(which).then((refused) => { if (refused) toastError(refused); else setSaid(which.length === 1 ? 'Highlighted again.' : `${which.length} highlights made again.`); }).finally(() => setBusy(null));
  };
  const undo = (which: string[], key: string) => {
    if (!session) return;
    setBusy(key);
    void session.undoAnnotations(which).then(({ removed, message }) => {
      if (!removed.length) return toastError(message ?? 'The highlight could not be undone.');
      if (item.current?.contains(document.activeElement)) item.current.focus({ preventScroll: true });
      session.markHighlightsUndone(removed);
      setSaid(removed.length === 1 ? 'Highlight undone.' : `${removed.length} highlights undone.`);
      if (message) toastError(message);
    }).finally(() => setBusy(null));
  };
  const total = made.filter(({ mark }) => mark.status === 'highlighted').length;
  const visible = all || live ? made : made.length <= SHOWN + 1 ? made : made.slice(0, SHOWN);
  return (
    <div className="ag-item ag-marks" ref={item} tabIndex={-1} role="group" aria-label="Highlights" data-new="" data-state={gone ? 'undone' : undefined}>
      <span className="visually-hidden" role="status">{said}</span>
      <Highlighter size={16} className="ag-item-glyph" aria-hidden="true" />
      <span className="ag-item-name"><Swap id={`n${gone ? 'gone' : total}`}>{gone ? 'Highlights removed' : total ? plural(total, 'highlight') : 'Highlights'}</Swap></span>
      {!fixed && !live && (gone || ids.length > 1) && <Button variant="ghost" size="sm" className="ag-item-act" data-redo={gone || undefined} disabled={busy !== null} focusableWhenDisabled onClick={() => (gone ? redo(every, 'all') : undo(ids, 'all'))}><Swap id={`${gone}${busy === 'all'}`}>{gone ? busy === 'all' ? 'Highlighting…' : 'Highlight again' : busy === 'all' ? 'Undoing…' : 'Undo all'}</Swap></Button>}
      <ul className="ag-marks-list">
        {visible.map(({ part, mark }) => {
          const words = mark.text ?? mark.quote ?? '';
          const live = mark.status === 'highlighted' && !part.undone && session && !fixed;
          const text = <q dir="auto"><span className="ag-ink">{words}</span></q>;
          return (
            <li key={part.id} data-color={mark.color ?? 'yellow'} data-state={part.undone ? 'undone' : mark.status === 'running' ? 'running' : 'made'}>
              {/* One element through every state, so the ink sweeps in and out instead of being redrawn. */}
              <button type="button" className="ag-mark-go" disabled={!live} aria-label={live ? `Go to the ${mark.note ? 'note' : 'highlight'}: ${words}` : undefined} onClick={() => { const no = session?.revealAnnotation(mark.id!); if (no) toastError(no); }}>{text}</button>
              {mark.note && <NotePencil size={13} className="ag-mark-note" aria-label="With a note" />}
              {part.undone && !gone && !fixed && <Button variant="ghost" size="icon-sm" className="ag-mark-undo" data-redo="" title="Highlight again" disabled={busy !== null} focusableWhenDisabled aria-label={`Highlight again: ${words}`} onClick={() => redo([mark.id!], part.id)}><ArrowClockwise size={13} aria-hidden="true" /></Button>}
              {live && <Button variant="ghost" size="icon-sm" className="ag-mark-undo" title="Undo" disabled={busy !== null} focusableWhenDisabled aria-label={`Undo the ${mark.note ? 'note' : 'highlight'}: ${words}`} onClick={() => undo([mark.id!], part.id)}><ArrowCounterClockwise size={13} aria-hidden="true" /></Button>}
            </li>
          );
        })}
      </ul>
      {visible.length < made.length && <button type="button" className="ag-more" onClick={() => setAll(true)}>Show {made.length - visible.length} more</button>}
      {refused.map(({ part, mark }) => (
        <p key={part.id} className="ag-refused"><span>{REFUSED[mark.status] ?? 'Not made'}</span><q dir="auto">{mark.quote}</q></p>
      ))}
    </div>
  );
}

function EditRow({ edit }: { edit: SourceEdit }) {
  const [open, setOpen] = useState(false);
  const [pointer, setPointer] = useState(false);
  const id = useId();
  const cut = edit.path.lastIndexOf('/') + 1;
  const name = <><FileText size={14} aria-hidden="true" /><span className="ag-file-path"><span>{edit.path.slice(0, cut)}</span>{edit.path.slice(cut)}</span></>;
  if (!edit.changes.length) return <li><div className="ag-file">{name}</div></li>;
  return (
    <li>
      <button type="button" className="ag-file" aria-expanded={open} aria-controls={id} onClick={event => { setPointer(event.detail > 0); setOpen(value => !value); }}>
        {name}
        <span className="ag-file-count" aria-label={`${edit.added} added, ${edit.removed} removed`}>{edit.added > 0 && <ins>+{edit.added}</ins>}{edit.removed > 0 && <del>−{edit.removed}</del>}</span>
        <CaretDown size={11} aria-hidden="true" />
      </button>
      <div className="ag-fold" id={id} data-instant={!pointer || undefined} data-open={open ? '' : undefined} inert={!open}>
        <div className="ag-fold-inner">
          {edit.changes.map(change => (
            <pre key={change.id} className="ag-diff" tabIndex={0} role="group" aria-label={`Change in ${edit.path}`}>
              {change.before.filter(Boolean).map((line, i) => <del key={`b${i}`}>{line}</del>)}
              {change.after.filter(Boolean).map((line, i) => <ins key={`a${i}`}>{line}</ins>)}
            </pre>
          ))}
        </div>
      </div>
    </li>
  );
}

export function EditsItem({ edits }: { edits: SourceEdit[] }) {
  return (
    <div className="ag-item ag-edits" role="group" aria-label="Edited files" data-new="">
      <PencilSimple size={16} className="ag-item-glyph" aria-hidden="true" />
      <span className="ag-item-name"><Swap id={`n${edits.length}`}>{plural(edits.length, 'edited file')}</Swap></span>
      <ul className="ag-files">{edits.map(edit => <EditRow key={edit.path} edit={edit} />)}</ul>
    </div>
  );
}
