import type { ReactElement } from 'react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { CloudSlash } from '@phosphor-icons/react/dist/csr/CloudSlash';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Hourglass } from '@phosphor-icons/react/dist/csr/Hourglass';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { SignIn } from '@phosphor-icons/react/dist/csr/SignIn';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import type { AgentChat, AgentSessionValue } from '../../context/agent-session-context.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { AGENT_READER_OFFER_TOOL, type AgentStatus } from '../../models/agent-bridge.ts';
import type { AgentPassage } from '../../models/reader-passage.ts';
import AgentAnswerNote, { type AnswerDraft, type AnswerNotes } from './agent-answer-note.tsx';
import { replyRuns } from './agent-runs.ts';
import { AgentWork } from './agent-work.tsx';
import { EditsItem, MarksItem, WriteItem } from './agent-outcomes.tsx';
import type { AgentMessage, AgentReplyMessage } from '../../models/agent-thread.ts';
import type { ReaderChange, ReaderOffer } from '../../services/agent-session.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import { bareToolName, replyBlocks, toolPaperFacts } from '../../utils/agent-tools.ts';
import { hasExpiredOffer, offeredReaderVersion } from '../../utils/reader-version.ts';
import { PassageQuote } from './passage-prompt.tsx';
import { ChatMessage } from './orbui/chat-message.tsx';
import { SuggestionChips } from './orbui/suggestion-chips.tsx';
import { StreamingText } from './orbui/streaming-text.tsx';
import { Button } from '../ui/button.tsx';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import type { ProseLinks } from './agent-prose.tsx';
import AgentProse from './agent-prose.tsx';
import type { AgentStatusAction, AgentStatusView } from './agent-status.ts';
import { turnFailureView } from './agent-status.ts';
import ReaderVersionCard from './reader-version-card.tsx';
import './orbui/orbui.css';

const AGENT_SUGGESTIONS = [
  { label: 'Summarise this paper', icon: <FileText size={16} aria-hidden="true" /> },
  { label: 'Find five similar papers', icon: <MagnifyingGlass size={16} aria-hidden="true" /> },
  { label: 'Make a reading list from its references', icon: <ListBullets size={16} aria-hidden="true" /> },
];

const GLYPHS = { chat: ChatCircle, sign_in: SignIn, hourglass: Hourglass, warning: Warning, offline: CloudSlash };

/** A state of the panel as a status screen; `busy` while its Check again is looking. */
export function AgentStatusBlock({ view, busy, onAction }: { view: AgentStatusView; busy: boolean; onAction: (action: AgentStatusAction, view: AgentStatusView) => void }) {
  const Glyph = GLYPHS[view.glyph];
  return (
    <EmptyState
      as="h3"
      className="ag-status"
      art={<span className="ag-status-glyph" data-tone={view.tone}><Glyph size={28} /></span>}
      title={view.title}
      actions={view.actions.map((action, index) => (
        <Button
          key={action.id}
          variant={index === 0 ? 'default' : 'outline'}
          disabled={action.id === 'check' && busy}
          focusableWhenDisabled
          aria-busy={(action.id === 'check' && busy) || undefined}
          onClick={() => onAction(action, view)}
        >
          {action.id === 'check' && busy ? 'Checking…' : action.label}
        </Button>
      ))}
    >
      {view.body}{view.command && <code className="ag-cmd">{view.command}</code>}{view.after}
    </EmptyState>
  );
}

/** Why an answer stopped, said where it stopped: the full status screen is for an empty chat. */
function AgentStatusNote({ view, busy, onAction }: { view: AgentStatusView; busy: boolean; onAction: (action: AgentStatusAction, view: AgentStatusView) => void }) {
  const Glyph = GLYPHS[view.glyph];
  return (
    <div className="ag-item ag-halt" role="group" aria-label={view.title} data-new="" data-tone={view.tone}>
      <Glyph size={16} className="ag-item-glyph" aria-hidden="true" />
      <div className="ag-item-main"><span className="ag-item-name">{view.title}</span></div>
      <p className="ag-item-text">{view.body}{view.command && <code className="ag-cmd">{view.command}</code>}{view.after}</p>
      <div className="ag-item-actions">
        {view.actions.map((action, index) => (
          <Button key={action.id} size="sm" variant={index === 0 ? 'default' : 'ghost'} disabled={action.id === 'check' && busy} focusableWhenDisabled onClick={() => onAction(action, view)}>{action.label}</Button>
        ))}
      </div>
    </div>
  );
}

/** What the tools said of each paper, for its row in an answer. */
const paperFacts = (messages: AgentMessage[]) => new Map(messages.flatMap(message => (message.role === 'agent'
  ? message.parts.flatMap(part => (part.type === 'tool' ? Object.entries(toolPaperFacts(part)) : [])) : [])).reverse());

function samePassageEdition(notes: AnswerNotes, passage: AgentPassage) {
  return notes.buildId === passage.buildId
    || Boolean(notes.buildId && passage.buildId && !passage.summary && notes.passageBuilds?.includes(passage.buildId));
}

function UserMessage({ message, fresh, answerNotes, reply }: {
  message: Extract<AgentMessage, { role: 'user' }>;
  fresh?: boolean;
  reply?: AgentMessage;
  answerNotes?: AnswerNotes;
}) {
  const { text, passage } = message;
  const excerpt = passage?.text ?? passage?.quote;
  const locate = passage && !passage.summary && answerNotes && reply?.role === 'agent'
    && answerNotes.paperKey === reply.paperKey && samePassageEdition(answerNotes, passage) ? answerNotes.locate : null;
  const menu = useDesktopMenu();
  const actions = menu('Message actions', () => <>
    <ContextMenuCopy value={text}>Copy message</ContextMenuCopy>
    {excerpt && <ContextMenuCopy value={excerpt} shortcut="Shift+Meta+C">Copy passage</ContextMenuCopy>}
  </>);
  return (
    <ChatMessage role="user" fresh={fresh} tabIndex={actions && 0} {...actions}>
      <span className="visually-hidden">You: </span>
      {excerpt && (locate && passage
        ? <PassageQuote quote={excerpt} section={passage.buildId ? 'My version' : 'Original'} locate={pointer => locate(passage, pointer)} />
        : <span className="ag-quoted-passage">{excerpt}</span>)}
      {text}
    </ChatMessage>
  );
}

function Reply({ message, question, fresh = false, answerNotes, superseded, links, onOpenWrite, onUndo, onRedo, readerOffer }: {
  message: AgentReplyMessage;
  fresh?: boolean;
  question?: AgentMessage;
  answerNotes?: AnswerNotes;
  /** Another message follows: a failure is one line here, and the state at the end of the chat is not its own. */
  superseded: boolean;
  links: ProseLinks;
  onOpenWrite: (write: AgentWrite, from: HTMLElement) => void;
  /** Left out where the chat is only read (AgentTranscript): nothing it wrote or highlighted is undone from there. */
  onUndo?: (messageId: string, toolId: string, write: AgentWrite) => Promise<void>;
  /** Makes what the reader undid again, from what Undo kept. */
  onRedo?: (messageId: string, toolId: string, write: AgentWrite, removed: Record<string, unknown>) => Promise<void>;
  /** The Reader's question about the version this reply wrote, then the change it made; left out where the chat is only read. */
  readerOffer?: {
    offer: ReaderOffer | null;
    change: ReaderChange | null;
    onAnswer: (replyId: string, choice: 'reader' | 'chat', withPointer?: boolean) => void;
    onAskAgent: (replyId: string) => void;
    /** Why the agent cannot be asked now, as the message field says it. */
    askUnavailable: string | null;
    onCancel?: (replyId: string) => void;
    onLeave: () => void;
    onGoTo?: (changeId: string, withPointer: boolean) => void;
    onUndo?: (changeId: string, withPointer: boolean) => void;
    waiting: boolean;
  };
}) {
  const passage = question?.role === 'user' ? question.passage : undefined;
  // Keep the user's shorter note with the reply. Its controls are absent
  // while Reader verifies a build or another edition is on screen.
  const [draft, setDraft] = useState<AnswerDraft | null>(null);
  const offerNote = passage && answerNotes && message.status === 'completed'
    && answerNotes.paperKey === message.paperKey && samePassageEdition(answerNotes, passage)
    && answerNotes.summaryLevel === passage.summary?.level;
  const response = () => message.parts.filter(part => part.type === 'text').map(part => part.text).join('\n\n').trim();
  const note = offerNote ? response() : '';
  const menu = useDesktopMenu();
  const actions = message.parts.some(part => part.type === 'text' && part.text)
    ? menu('Response actions', () => <ContextMenuCopy value={response()}>Copy response</ContextMenuCopy>)
    : undefined;
  const running = message.status === 'running';
  const last = message.parts.at(-1);
  const [initialParts] = useState(() => fresh ? [] : message.parts);
  const runs = replyRuns(message.parts, message.status);
  const transforming = runs.some(run => run.type === 'work' && run.transform?.state === 'running');
  const thinking = running && (!last || (last.type === 'tool' && last.state !== 'running'));
  if (thinking && runs.at(-1)?.type !== 'work') runs.push({ type: 'work', key: `run-${runs.length}`, parts: [], writes: [], marks: [], edits: [], offers: false });
  const writes: AgentWrite[] = runs.flatMap(run => (run.type === 'work' ? run.writes.flatMap(outcome => (outcome.write && !outcome.undone ? [outcome.write] : [])) : []));
  // The agent is told not to offer a version of such a paper again (agent-instructions.ts).
  const sourceRefused = message.readerOutcome?.code === 'source_unsupported' || message.readerOutcome?.code === 'paper_does_not_build';
  // The version is one card, in the run that rewrote or prepared it.
  const home = runs.findLast(run => run.type === 'work' && (run.transform || run.offers))?.key;
  const card = (run?: Extract<(typeof runs)[number], { type: 'work' }>) => {
    const offered = run?.parts.find(part => bareToolName(part.tool) === AGENT_READER_OFFER_TOOL && part.state === 'done');
    const asked = offered?.input as { title?: string; kind?: string } | undefined;
    return readerOffer && (
      <ReaderVersionCard {...readerOffer} canAddAgain={offeredReaderVersion(message) !== null} transform={run?.transform}
        coming={running && offered && !transforming ? { title: asked?.title ?? 'Reader version', kind: asked?.kind ?? 'rewrite' } : null} />
    );
  };
  return (
    <ChatMessage
      role="assistant"
      fresh={fresh}
      tabIndex={actions && 0}
      onContextMenu={event => {
        if (event.target === event.currentTarget || (event.target instanceof Element && event.target.closest('.ag-prose'))) actions?.onContextMenu(event);
      }}
      onKeyDown={event => {
        if (event.target === event.currentTarget) actions?.onKeyDown(event);
      }}
    >
      <p className="visually-hidden">{AGENT_NAMES[message.agent]}:</p>
      {message.accountActions === 'unavailable' && (
        <p className="ag-notice">Your lists and feeds were out of reach for this answer. Search and paper lookups still worked.</p>
      )}
      {runs.map((run, index) => {
        if (run.type === 'text') {
          const streaming = running && index === runs.length - 1;
          return (
            <StreamingText key={run.key} streaming={streaming}>
              <AgentProse text={run.text} streaming={streaming} fresh={run.index >= initialParts.length} writes={writes.length ? writes : undefined} {...links} />
            </StreamingText>
          );
        }
        const live = running && index === runs.length - 1;
        return (
          <div className="ag-run" key={run.key}>
            <AgentWork run={run} live={live} stopped={message.status === 'stopped' && index === runs.length - 1} />
            {run.writes.map(outcome => <WriteItem key={outcome.madeBy} outcome={outcome} onOpen={onOpenWrite} onIntent={links.onIntent}
              onUndo={onUndo && (write => onUndo(message.id, outcome.madeBy, write))} onRedo={onRedo && ((write, removed) => onRedo(message.id, outcome.madeBy, write, removed))} />)}
            {run.marks.length > 0 && <MarksItem parts={run.marks} live={live} fixed={!onUndo} />}
            {run.edits.length > 0 && <EditsItem edits={run.edits} />}
            {run.key === home && card(run)}
          </div>
        );
      })}
      {hasExpiredOffer(message) && <p className="ag-notice">An earlier version of PaperTok prepared this, so it can no longer be added to the Reader.{sourceRefused ? '' : ' Ask for it again.'}</p>}
      {message.status === 'stopped' && runs.at(-1)?.type !== 'work' && <p className="ag-ended">Stopped</p>}
      {message.status === 'failed' && superseded && <p className="ag-ended">Did not finish</p>}
      {offerNote && note && <AgentAnswerNote draft={draft} onDraft={setDraft} notes={answerNotes} location={message.noteLocation} author={AGENT_NAMES[message.agent]} arrived={fresh} passage={passage} answer={note} />}
      {!home && card()}
    </ChatMessage>
  );
}

/**
 * A chat to read, away from the panel that answers (the Projects window in
 * Settings): what was asked, answered and done, with its links. Nothing in it
 * is undone, asked again or continued from here.
 */
export function AgentTranscript({ messages, links, onOpenWrite }: {
  messages: AgentChat['messages'];
  links: ProseLinks;
  onOpenWrite: (write: AgentWrite) => void;
}) {
  return (
    <div className="ag-log" role="group" aria-label="Conversation" tabIndex={0}>
      {messages.map(message => (message.role === 'user'
        ? <UserMessage key={message.id} message={message} />
        : <Reply key={message.id} message={message} superseded links={links} onOpenWrite={onOpenWrite} />))}
    </div>
  );
}

// A native scroll can precede its scroll event. Compare with the last known
// bottom so a resize or another token cannot pull a reader off an earlier line.
function followConversation(node: HTMLDivElement, previousEnd: number | null, newPrompt = false, smooth = false) {
  if (!newPrompt && previousEnd === null) return null;
  const end = node.scrollHeight - node.clientHeight;
  const top = node.scrollTop;
  if (end - top > 1) {
    const selection = node.ownerDocument.getSelection();
    const readingSelection = selection && !selection.isCollapsed
      && (node.contains(selection.anchorNode) || node.contains(selection.focusNode));
    if (!newPrompt && (readingSelection || top + 1 < (previousEnd ?? 0))) return null;
    if (smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      node.scrollTop = end - top < 3 ? end : top + (end - top) * .28;
      return node.scrollTop;
    }
    node.scrollTop = end;
  }
  return end;
}

/**
 * The conversation: the reader's messages, the agent's replies and, at its
 * end, whichever state applies. Mounted once per chat, so what is already
 * there when a chat opens does not play as if it had just arrived.
 */
export default function AgentLog({ chat, answerNotes, passagePrompt, running, agents, enabled, pickedModels, availability, arrive, resumeTop, links, locale, onSuggest, onAction, onOpenWrite, onUndo, onRedo, readerOffer, onAnswerReaderOffer, onAskAgentAboutReaderOffer, onCancelReaderOffer, onLeaveReaderOffer, readerChanges, onGoToReaderChange, onUndoReaderChange }: {
  chat: AgentChat;
  passagePrompt?: ReactElement;
  running: boolean;
  agents: AgentSessionValue['agents'];
  /** The agents turned on, for the one that can answer in another's place. */
  enabled: AgentStatus[];
  /** The model the reader chose for each agent, if any. */
  pickedModels: AgentSessionValue['settings']['models'];
  availability: AgentStatusView | null;
  /** The pointer opened the panel: the empty chat arrives piece by piece. */
  arrive: boolean;
  /** How far the log was scrolled when a link in it took the reader to another page: it opens there, not at its end. */
  resumeTop?: number;
  links: ProseLinks;
  locale: string;
  onSuggest: (prompt: string) => void;
  onAction: (action: AgentStatusAction, view: AgentStatusView) => void;
  /** `from` is the button pressed: the reader returns to it (pdf/reader-place.ts). */
  onOpenWrite: (write: AgentWrite, from: HTMLElement) => void;
  onUndo: (messageId: string, toolId: string, write: AgentWrite) => Promise<void>;
  onRedo: (messageId: string, toolId: string, write: AgentWrite, removed: Record<string, unknown>) => Promise<void>;
  answerNotes?: AnswerNotes;
  /** The version the session asks about beside this paper, shown under the reply that wrote it; null when none waits. */
  readerOffer: ReaderOffer | null;
  onAnswerReaderOffer: (replyId: string, choice: 'reader' | 'chat', withPointer?: boolean) => void;
  /** Asks the agent for a version that can work, after one the Reader could not take; the card waits while `availability` says why it cannot be asked. */
  onAskAgentAboutReaderOffer: (replyId: string) => void;
  /** Asks the version being added to stop. */
  onCancelReaderOffer: (replyId: string) => void;
  /** The Reader's question went with the focus on it. */
  onLeaveReaderOffer: () => void;
  /**
   * Changes to My version the session confirms beside this paper: an accepted offer under the reply
   * that wrote it, any other change after the conversation it was made in.
   */
  readerChanges?: readonly ReaderChange[];
  onGoToReaderChange?: (changeId: string, withPointer: boolean) => void;
  onUndoReaderChange?: (changeId: string, withPointer: boolean) => void;
}) {
  const scroller = useRef<HTMLDivElement | null>(null);
  // null while the reader is away from the end.
  const followedEnd = useRef<number | null>(0);
  const mounted = useRef(false);
  const frame = useRef<number | null>(null);
  const prompts = chat.messages.filter(message => message.role === 'user').length;
  const followed = useRef(prompts);
  const passageKey = passagePrompt?.key;
  const previousPassage = useRef<typeof passageKey>(undefined);
  const [present] = useState(() => new Set(chat.messages.map(message => message.id)));
  // Before the effect that follows the end, which then finds the reader away from it or at it.
  const [resumeAt] = useState(resumeTop);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || resumeAt === undefined) return;
    node.scrollTop = resumeAt;
    const end = node.scrollHeight - node.clientHeight;
    followedEnd.current = end - node.scrollTop <= 1 ? end : null;
  }, [resumeAt]);
  // The prompt grows as the reader types. Follow the smaller viewport even
  // between streamed tokens and after the answer has finished.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (node.clientHeight) followedEnd.current = followConversation(node, followedEnd.current);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, []);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    const newPrompt = followed.current !== prompts || (passageKey !== undefined && passageKey !== previousPassage.current);
    previousPassage.current = passageKey;
    followed.current = prompts;
    const follow = () => {
      frame.current = null;
      followedEnd.current = followConversation(node, followedEnd.current, false, true);
      if (followedEnd.current !== null && node.scrollHeight - node.clientHeight - node.scrollTop > 1) {
        frame.current = requestAnimationFrame(follow);
      }
    };
    if (newPrompt || !mounted.current) {
      mounted.current = true;
      followedEnd.current = followConversation(node, followedEnd.current, newPrompt);
    } else if (frame.current === null) follow();
  }, [chat.messages, prompts, availability?.title, readerOffer, readerChanges, passageKey]);

  const time = (iso: string) => new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  const last = chat.messages.at(-1);
  const lastBlocks = last?.role === 'agent' ? replyBlocks(last.parts, last.status) : undefined;
  const transform = lastBlocks?.find(block => block.type === 'transform');
  const failure = last?.role === 'agent' && last.status === 'failed' ? turnFailureView(last, enabled, time, { modelPicked: Boolean(pickedModels[last.agent]) }) : null;
  const blocking = availability?.title ? availability : null;
  const status = failure ?? blocking;
  const changesAfterChat = readerChanges?.filter(made => made.chatId === chat.id && made.replyId === null) ?? [];
  const empty = chat.messages.length === 0 && changesAfterChat.length === 0;

  const papers = useMemo(() => paperFacts(chat.messages), [chat.messages]);
  const drawn = { ...links, papers };

  const log = (
    <div
      className="ag-log"
      ref={scroller}
      role="log"
      aria-label="Conversation"
      aria-busy={running}
      tabIndex={0}
      data-arrive={arrive && empty && !status ? '' : undefined}
      onScroll={(event) => {
        const node = event.currentTarget;
        const end = node.scrollHeight - node.clientHeight;
        const previous = followedEnd.current;
        // A shorter window can restore the old draft's offset before the
        // resize notification. Only an upward move leaves follow mode.
        if (end - node.scrollTop <= 1) followedEnd.current = end;
        else if (previous !== null && node.scrollTop + 1 < previous) followedEnd.current = null;
      }}
    >
      {empty && !status && !passagePrompt && (
        <div className="ag-empty">
          <h3>What would you like to know about this paper?</h3>
          <SuggestionChips suggestions={AGENT_SUGGESTIONS} onSelect={onSuggest} disabled={availability !== null} arrive={arrive} />
        </div>
      )}
      {chat.messages.map((message, index) => (message.role === 'user'
        ? <UserMessage key={message.id} message={message} fresh={!present.has(message.id)} reply={chat.messages[index + 1]} answerNotes={answerNotes} />
        : <Reply
            key={message.id}
            message={message}
            fresh={!present.has(message.id)}
            question={chat.messages[index - 1]}
            answerNotes={answerNotes}
            superseded={index < chat.messages.length - 1}
            links={drawn}
            onOpenWrite={onOpenWrite}
            onUndo={onUndo}
            onRedo={onRedo}
            readerOffer={{
              offer: readerOffer?.chatId === chat.id && readerOffer.replyId === message.id ? readerOffer : null,
              change: readerChanges?.findLast(made => made.chatId === chat.id && made.replyId === message.id) ?? null,
              onAnswer: onAnswerReaderOffer,
              onAskAgent: onAskAgentAboutReaderOffer,
              askUnavailable: availability?.lock ?? null,
              onCancel: onCancelReaderOffer,
              onLeave: onLeaveReaderOffer,
              onGoTo: onGoToReaderChange,
              onUndo: onUndoReaderChange,
              waiting: running || readerOffer?.status === 'adding',
            }}
          />))}
      {changesAfterChat.map(made => (
        <ReaderVersionCard key={made.changeId} offer={null} change={made} onAnswer={onAnswerReaderOffer} onLeave={onLeaveReaderOffer} onGoTo={onGoToReaderChange} onUndo={onUndoReaderChange} />
      ))}
      {passagePrompt}
      {status && !empty && <AgentStatusNote view={status} busy={agents.status === 'checking'} onAction={onAction} />}
      {status && empty && <AgentStatusBlock view={status} busy={agents.status === 'checking'} onAction={onAction} />}
    </div>
  );
  // The log stays busy until the turn ends. Announce the job's start and outcome outside it.
  return <>{log}<span className="visually-hidden" role="status">{transform?.sentence}</span></>;
}
