import type { FocusEvent, ReactNode } from 'react';
import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Translate } from '@phosphor-icons/react/dist/csr/Translate';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import type { AgentPart } from '../../models/agent-thread.ts';
import { AGENT_READER_TRANSLATION_STATUS_TOOL } from '../../models/agent-bridge.ts';
import { bareToolName, toolAnswer } from '../../utils/agent-tools.ts';
import type { TranslationBlock } from './agent-runs.ts';
import { LatexProblem } from './latex-problem.tsx';
import { Swap } from './swap.tsx';
import './agent-outcomes.css';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import type { ReaderChange, ReaderOffer } from '../../services/agent-session.ts';
import { addingProgress, offerActions } from '../../services/agent-session.ts';
import { refusalWords } from '../../services/reader-refusals.ts';
import { builtWithoutHighlights } from '../editor/reader-placement.ts';
import { Button } from '../ui/button.tsx';

/** What the card shows of a confirmed change. */
type ShownChange = Pick<ReaderChange, 'changeId' | 'replyId' | 'title' | 'kind' | 'author' | 'status' | 'canUndo' | 'canReveal' | 'reason' | 'includesEarlierEdits' | 'error' | 'pdfOnly' | 'pdfOnlyPassages' | 'unplacedHighlights' | 'inChat'>;

type Step = Exclude<NonNullable<ReaderOffer['stage']>, 'showing'>;

/**
 * A passage record can go straight from compiling to saving.
 */
const STEPS: readonly Step[] = ['compiling', 'converting', 'saving'];
const PDF_STEPS: readonly Step[] = ['compiling', 'saving'];
const stepsFor = (pdfOnly: boolean | undefined) => (pdfOnly ? PDF_STEPS : STEPS);

/**
 * Showing starts once every publication step has finished.
 */
const stepsDone = (steps: readonly Step[], stage: ReaderOffer['stage']) => (stage === 'showing' ? steps.length : !stage ? 0 : steps.indexOf(stage));

const STEP_WORDS: Record<Step, string> = { compiling: 'Build the PDF', converting: 'Prepare the Reader text', saving: 'Add it to My version' };

/** The publication as a short plan: what is done, what is running and what is left. */
function Plan({ steps, done, running }: { steps: readonly Step[]; done: number; running: boolean }) {
  return (
    <ol className="ag-plan" aria-hidden="true">
      {steps.map((step, index) => {
        const state = index < done ? 'done' : running && index === done ? 'now' : 'next';
        return <li key={step} data-state={state}><span className="ag-plan-dot"><Check size={9} weight="bold" /></span><span className={state === 'now' ? 'ag-shimmer' : undefined}>{STEP_WORDS[step]}</span></li>;
      })}
    </ol>
  );
}

const Fold = ({ open, children }: { open: boolean; children: ReactNode }) => (
  <div className="ag-fold ag-item-fold" data-open={open ? '' : undefined} inert={!open}><div className="ag-fold-inner">{children}</div></div>
);

function translated(parts: readonly AgentPart[], line: TranslationBlock) {
  const at = parts.findIndex(part => part.type === 'tool' && part.id === line.id);
  const start = parts[at];
  const total = start?.type === 'tool' ? toolAnswer(start.result)?.units : null;
  const poll = parts.findLast((part, index) => index > at && part.type === 'tool' && bareToolName(part.tool) === AGENT_READER_TRANSLATION_STATUS_TOOL && part.state === 'done');
  const answer = poll?.type === 'tool' ? toolAnswer(poll.result) : null;
  const input = start?.type === 'tool' ? start.input as { language?: unknown } | undefined : undefined;
  return {
    title: typeof input?.language === 'string' ? `${input.language} translation` : 'Paper translation',
    count: typeof total === 'number' ? `${typeof answer?.unitsDone === 'number' ? answer.unitsDone : 0} of ${total} paragraphs` : 'Starting…',
    result: typeof answer?.translated === 'number' ? `${answer.translated} paragraphs${answer.kept ? `, ${answer.kept as number} kept as published` : ''}` : '',
  };
}

function changeNote({ kind, author, status, canUndo, reason, includesEarlierEdits, pdfOnly, pdfOnlyPassages, unplacedHighlights = 0, inChat }: ShownChange) {
  const name = author === 'reader' ? null : AGENT_NAMES[author];
  // A version whose answer shows its text still has it there once the Reader no longer shows it.
  if (status === 'undone') return `The Reader is back to what it showed before.${inChat ? ' The text stays in this chat.' : ''}`;
  const said = kind === 'notes' ? 'Open the Notes panel to review the saved annotations.'
    : pdfOnly ? 'It is in My version, shown as a PDF. Original stays as published.'
    : pdfOnlyPassages ? `It is in My version. ${pdfOnlyPassages === 1 ? '1 paragraph is' : `${pdfOnlyPassages} paragraphs are`} only in its PDF. Original stays as published.`
    : kind === 'translation' || kind === 'rewrite' ? 'It replaced the text it covers in My version. Original stays as published.'
    : kind === 'explanation' ? `It is in My version as a new paragraph${name ? ` marked as ${name}’s` : ''}. Original stays as published.`
      : `${name ? `${name}’s` : 'Your'} edits are in My version. Original stays as published.`;
  // A version can be added while a highlight has no place in the source: it is left out, and said.
  const leftOut = builtWithoutHighlights(unplacedHighlights);
  const added = leftOut ? `${said} ${leftOut}` : said;
  if (status === 'undoing') return added;
  if (!canUndo) return `${added} ${reason ?? 'This change cannot be undone from the chat.'}`;
  return includesEarlierEdits ? `${added} Undo also takes back the source edits made since the previous version.` : added;
}

/** What the card is given besides an offer. */
interface CardProps {
  /** The change this reply, or the reader, made to My version, while the session holds it. */
  change?: ShownChange | null;
  /** `withPointer` is false when a key pressed the button. */
  onAnswer: (replyId: string, choice: 'reader' | 'chat', withPointer?: boolean) => void;
  /** Asks the version being added to stop, while the session says it still can (`addingProgress`). */
  onCancel?: (replyId: string) => void;
  /** The card folded away with the focus on it. */
  onLeave: () => void;
  /** Shows the change in the Reader; `withPointer` as for `onAnswer`. */
  onGoTo?: (changeId: string, withPointer: boolean) => void;
  /** Takes the change back, with what the Reader showed before it; `withPointer` as for `onAnswer`. */
  onUndo?: (changeId: string, withPointer: boolean) => void;
  /** An answer is being written or another version is going in, so one taken back cannot be added again yet. */
  waiting?: boolean;
}

/** A card that can show an offer can ask the agent about it; one that shows only a change cannot. */
type OfferProps =
  | {
    /** The offer this reply made, while the session holds it; null otherwise. */
    offer: ReaderOffer | null;
    /** Asks the agent for a version that can work, after one that did not compile or that the paper moved past. */
    onAskAgent: (replyId: string) => void;
    /** Why the agent cannot be asked now, as the message field says it (`agentAvailability`); Ask then waits. */
    askUnavailable?: string | null;
  }
  | { offer: null; onAskAgent?: undefined; askUnavailable?: undefined };

/**
 * Where a translation, explanation or rewrite the agent has just finished goes, asked in the chat
 * under the answer that wrote it, the way a list the agent made offers Open: into the Reader, as
 * part of My version, or nowhere else. Keep in chat leaves a version in the answer that shows its
 * text; Discard drops one the answer does not show, such as a translation, whose text is only its
 * prepared passages, and Dismiss leaves one that is in My version already. It arrives without
 * taking the focus, so whatever the reader is typing goes
 * on. The publication stage takes the place of the primary action, preserving focus.
 * Cancel is available only before My version changes. Once
 * cancelled, the question is back. A refusal takes the place of what adding would do: what
 * happened, what that leaves, and the line LaTeX stopped at (services/reader-refusals.ts
 * owns the words). It is drawn in red only when something can still be done about it, and Add to
 * Reader becomes that one thing: Try again, Ask the agent for a version that can, or nothing at
 * all. Ask waits, with why under it, while the agent cannot be asked. When it goes, focus that was
 * on it moves to Keep in chat or Discard.
 *
 * Once the Reader shows it, the same card confirms the change, with Go to change and, while its
 * owner can still take it back, Undo. A version without a destination has no Go to change.
 * When there is one, focus on Add to Reader is
 * on Go to change once the change is in. A change made another way, by the agent, from the Editor
 * or to the notes, is confirmed by the card alone, with no question before it.
 *
 * The session owns the offer and the change (services/agent-session.ts); this only shows them.
 * Once the session lets both go the card folds away still showing the last, and focus left on
 * one of its buttons goes on through `onLeave`.
 */
export default function ReaderVersionCard({ offer, change = null, onAnswer, onAskAgent, askUnavailable, onCancel, onLeave, onGoTo, onUndo, waiting = false, translation, parts = [], coming }: CardProps & OfferProps & {
  translation?: TranslationBlock;
  parts?: readonly AgentPart[];
  /** The answer is still being written; the question follows it. */
  coming?: { title: string; kind: string } | null;
}) {
  // While both are held, the question comes first; the change is confirmed once it is answered.
  const live: ReaderOffer | ShownChange | null = offer ?? change;
  const [arrives] = useState(!live);
  const [shown, setShown] = useState(live);
  if (live && live !== shown) setShown(live);
  // How the reader pressed Add to Reader or Undo, the presses that take the card to its next step.
  const [steppedWithPointer, setSteppedWithPointer] = useState(false);
  // A publication can skip conversion. Keep its actual sequence through the final fold.
  const [counted, setCounted] = useState<{ replyId: string; steps: readonly Step[]; converted: boolean } | null>(null);
  if (offer?.status === 'adding') {
    const previous = counted?.replyId === offer.replyId ? counted : null;
    const converted = offer.stage === 'converting' || Boolean(previous?.converted);
    const steps = converted ? STEPS : offer.stage === 'saving' || offer.pdfOnly ? PDF_STEPS
      : previous?.steps ?? STEPS;
    if (previous?.steps !== steps || previous.converted !== converted) setCounted({ replyId: offer.replyId, steps, converted });
  }
  if (offer && offer.status !== 'adding' && counted) setCounted(null);
  const card = useRef<HTMLDivElement | null>(null);
  const goTo = useRef<HTMLButtonElement | null>(null);
  const askReason = useId();
  const open = live !== null;
  const leave = useEffectEvent(onLeave);
  useLayoutEffect(() => {
    if (!open && card.current?.contains(document.activeElement)) leave();
  }, [open]);
  // Undo's button goes once the change is undone: focus that was on it stays on the card.
  const status = live && 'changeId' in live ? live.status : null;
  const focusedWhileUndoing = useRef(false);
  useLayoutEffect(() => {
    if (status === 'undoing') {
      focusedWhileUndoing.current = Boolean(card.current?.contains(document.activeElement));
      return;
    }
    const active = document.activeElement;
    if (status === 'undone' && focusedWhileUndoing.current && (!active || active === document.body)) goTo.current?.focus({ preventScroll: true });
    focusedWhileUndoing.current = false;
  }, [status]);
  // A refusal with nothing left to try takes Adding… away, and a version added as a PDF has no
  // change to go to: focus that was on the card goes to the button left, Keep in chat (or
  // Discard) or Undo, or stays on the card when none is.
  const offerStatus = offer?.status ?? null;
  const keep = useRef<HTMLButtonElement | null>(null);
  const focusedWhileAdding = useRef(false);
  useLayoutEffect(() => {
    if (offerStatus === 'adding') {
      focusedWhileAdding.current = Boolean(card.current?.contains(document.activeElement));
      return;
    }
    const active = document.activeElement;
    if (focusedWhileAdding.current && (!active || active === document.body)) (keep.current ?? card.current)?.focus({ preventScroll: true });
    focusedWhileAdding.current = false;
  }, [offerStatus]);
  // Whatever takes the focused button away (the last one, when a change shown as a PDF can no
  // longer be undone), the focus stays on the card: on the button left, or on the card itself.
  const focusInside = useRef(false);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (open && focusInside.current && (!active || active === document.body)) (keep.current ?? goTo.current ?? card.current)?.focus({ preventScroll: true });
  });
  const trackFocus = {
    onFocus: () => { focusInside.current = true; },
    onBlur: (event: FocusEvent<HTMLDivElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) focusInside.current = false; },
  };
  const work = translation ? translated(parts, translation) : null;
  if (!shown && !work && !coming) return null;

  const made = shown && 'changeId' in shown ? shown : null;
  const asked = shown && !('changeId' in shown) ? shown : null;
  const busy = offer?.status === 'adding';
  const progress = offer && busy ? addingProgress(offer) : null;
  const failure = offer?.status === 'failed' ? offer.failure ?? { code: 'other' as const } : null;
  const inChat = asked?.markdown !== undefined;
  const inVersion = failure?.code === 'not_shown' || failure?.code === 'already_added';
  const words = failure ? refusalWords(failure.code, inChat) : null;
  const reason = failure ? words?.reason ?? offer?.error : undefined;
  const phase = made ? made.status : busy ? 'adding' : reason ? 'refused' : asked && open ? 'asking' : coming ? 'coming'
    : translation?.state === 'running' ? 'translating' : translation?.state === 'done' ? 'translated' : 'ended';
  const primary = failure ? offerActions(failure.code).primary : 'add';
  const steps = counted?.steps ?? stepsFor(asked?.pdfOnly ?? made?.pdfOnly);
  const askBlocked = primary === 'ask_agent' && Boolean(askUnavailable);
  const author = asked ? AGENT_NAMES[asked.agent] : 'The agent';
  const kind = asked?.kind ?? coming?.kind;
  const effect = asked?.pdfOnly || asked?.pdfOnlyPassages ? 'Some paragraphs may appear only in the PDF of My version.'
    : kind === 'explanation' ? `Adds a paragraph credited to ${author} in My version. Original stays as published.`
    : 'Replaces the text it covers in My version. Original stays as published.';
  const compact = made && made.status !== 'undone' && made.kind !== 'notes' && (made.canUndo || made.status === 'undoing')
    && !made.includesEarlierEdits && !made.pdfOnly && !made.pdfOnlyPassages && !made.unplacedHighlights;
  const facts = phase === 'translating' ? work?.count
    : phase === 'adding' ? 'Adding to My version'
      : phase === 'refused' ? failure?.code === 'not_shown' ? 'Not shown' : 'Not added'
        : phase === 'undone' ? 'Removed from My version'
          : made ? made.kind === 'notes' ? 'Notes updated' : 'In My version'
            : phase === 'ended' ? translation?.sentence
              : work?.result || 'For My version';
  const title = shown?.title ?? coming?.title ?? work?.title;
  const Glyph = phase === 'refused' ? WarningCircle : translation || kind === 'translation' ? Translate : BookOpenText;
  const asking = phase === 'asking' || phase === 'coming';
  const label = progress ? 'Adding…' : primary === 'retry' ? 'Try again'
    : primary === 'ask_agent' ? `Ask ${author} to ${failure?.code === 'conflict' ? 'prepare it again' : 'fix it'}` : 'Add to Reader';
  const again = made?.status === 'undone';
  const canReveal = made && !again && !made.pdfOnly && made.canReveal !== false;
  const undoing = made?.status === 'undoing';
  return (
    <div className="ag-item ag-version" data-new={arrives || undefined} ref={card} {...trackFocus} role="group" aria-label={title} data-state={phase}
      data-tone={phase === 'refused' && primary !== null ? 'fix' : undefined} aria-busy={busy || undoing || phase === 'translating' || undefined}
      data-instant={shown && !steppedWithPointer ? '' : undefined} tabIndex={-1}>
      <span className="visually-hidden" role="status">{progress?.label}</span>
      <Glyph size={16} className="ag-item-glyph" aria-hidden="true" />
      <div className="ag-item-main">
        <span className="ag-item-name">{title}</span>
        <span className="ag-item-facts">
          {made && made.status !== 'undone' && <Check size={12} weight="bold" className="ag-item-check" aria-hidden="true" />}
          <Swap id={phase === 'translating' ? 'count' : facts ?? ''}>{facts}</Swap>
        </span>
      </div>
      {translation && (
        <Fold open={phase === 'translating'}>
          <div className="ag-bar" role={phase === 'translating' ? 'progressbar' : undefined} aria-label="Translating the paper" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={translation.state === 'running' ? translation.percent : 100} aria-valuetext={work?.count}>
            <span style={{ transform: `scaleX(${(translation.state === 'running' ? translation.percent : 100) / 100})` }} />
          </div>
        </Fold>
      )}
      <Fold open={asking || Boolean(made && !again && !compact)}><p className="ag-item-text">{made && !compact && !again ? changeNote(made) : effect}</p></Fold>
      <Fold open={phase === 'adding'}><Plan steps={steps} done={stepsDone(steps, offer?.stage)} running={busy} /></Fold>
      <Fold open={phase === 'refused'}>
        <div className="ag-item-text" role={offer?.restored ? undefined : 'alert'}>{reason && <strong>{reason}</strong>}{words && <> {words.outcome}</>}</div>
        {failure?.detail && <LatexProblem log={failure.detail} />}
      </Fold>
      {askBlocked && <p className="ag-item-text" id={askReason}>{askUnavailable}</p>}
      {made?.error && <p className="ag-item-text" role="alert"><strong>{made.error}</strong></p>}
      <Fold open={phase === 'coming' || (open && (!again || Boolean(made.replyId)))}>
        <div className="ag-item-actions">
          {made ? again ? made.replyId && (
            <Button key="primary" ref={goTo} size="sm" disabled={waiting} focusableWhenDisabled onClick={(event) => {
              if (!change?.replyId) return;
              setSteppedWithPointer(event.detail > 0);
              onAnswer(change.replyId, 'reader', event.detail > 0);
            }}><Swap id="again">Add to Reader</Swap></Button>
          ) : canReveal && (
            <Button key="primary" ref={goTo} variant="outline" size="sm" disabled={undoing} focusableWhenDisabled onClick={event => { if (change) onGoTo?.(change.changeId, event.detail > 0); }}><Swap id="go">Go to change</Swap></Button>
          ) : primary !== null && (
            <Button key="primary" size="sm" disabled={!offer || busy || askBlocked} focusableWhenDisabled aria-busy={busy || undefined} aria-describedby={askBlocked ? askReason : undefined}
              title={phase === 'coming' ? 'Ready when the answer ends' : undefined}
              onClick={(event) => {
                if (!offer) return;
                if (primary === 'ask_agent') return onAskAgent?.(offer.replyId);
                setSteppedWithPointer(event.detail > 0);
                onAnswer(offer.replyId, 'reader', event.detail > 0);
              }}>
              <Swap id={label}>{label}</Swap>
            </Button>
          )}
          {made ? !again && (made.canUndo || undoing) && (
            <Button key="second" ref={keep} variant="ghost" size="sm" disabled={undoing} focusableWhenDisabled onClick={(event) => {
              if (!change) return;
              setSteppedWithPointer(event.detail > 0);
              onUndo?.(change.changeId, event.detail > 0);
            }}><Swap id={String(undoing)}>{undoing ? 'Undoing…' : 'Undo'}</Swap></Button>
          ) : (
            <Button key="second" ref={keep} variant="ghost" size="sm" disabled={!offer || (progress ? !progress.canCancel || !onCancel : false)} focusableWhenDisabled onClick={(event) => {
              if (!offer) return;
              setSteppedWithPointer(event.detail > 0);
              if (progress) onCancel?.(offer.replyId);
              else onAnswer(offer.replyId, 'chat', event.detail > 0);
            }}><Swap id={progress ? 'cancel' : 'discard'}>{progress ? offer?.cancelling ? 'Cancelling…' : 'Cancel' : inChat ? 'Keep in chat' : inVersion ? 'Dismiss' : 'Discard'}</Swap></Button>
          )}
        </div>
      </Fold>
    </div>
  );
}
