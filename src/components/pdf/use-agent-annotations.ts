import type { RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';
import type { AgentAnnotationAnswer, AgentAnnotationRequest } from '../../models/agent-bridge.ts';
import type { Paper } from '../../models/paper.ts';
import { HIGHLIGHT_COLORS } from '../../services/user-highlight-service.ts';
import { agentPaperKey, unmarkableParts } from '../../utils/agent-paper-markdown.ts';
import { isOffline } from '../../utils/bounded-read.ts';
import type { FullText } from '../../utils/full-text.ts';
import { createArrivals } from './agent-arrivals.ts';
import { ACCOUNT_REFUSED, agentHighlightIds, alreadyHighlighted, keptMessage, NOT_SAVED, NOT_SIGNED_IN, NOTE_NOT_SAVED, PDF_NOT_FOUND, PDF_PLACED, PDF_READING, PDF_SHOWN, PDF_SHOWN_UNDO, PDF_UNCLEAR, refusalBeforeLocating, refusalBeforeUndo, revealTarget } from './agent-reader.ts';
import type { ArticleProjection } from './agent-passage.ts';
import { locateQuote, projectArticle } from './agent-passage.ts';
import { annotationRange } from './passage-range.ts';
import type { bandPainter } from './passage-bands.ts';
import type { useViewerNotes } from './use-viewer-notes.ts';
import type { PdfMarksView } from './use-pdf-marks.ts';

type Notes = Pick<ReturnType<typeof useViewerNotes>, 'passages' | 'place' | 'takeBack' | 'readStatus' | 'remove' | 'pickId'>;
type Painter = ReturnType<typeof bandPainter>;

/** Keys that move the reader through the text, or on to what is in it: pressing one is reading elsewhere. */
const READING_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab']);

/**
 * The open paper's side of the reader's agent (src-tauri/src/agent/annotations.rs): while the
 * viewer shows a paper's full text it answers the agent's calls for that paper, places the
 * highlights with the reader's own code and draws them in, in the order of the text, as the
 * view tours them (agent-arrivals.ts). `following` is whether the view goes to each new
 * highlight; it starts on with every answer and stops as soon as the reader moves through the
 * text themselves. `touring` is whether a tour is under way, which can outlast the answer.
 */
export function useAgentAnnotations({ session, paper, doc, abstractShown, root, pdf = null, textHidden, showText, uid, notes, painter, goTo, fill }: {
  session: AgentSessionValue | null;
  paper: Paper;
  /** The full text the viewer holds, which the agent's file is written from, and whether the text starts with its abstract. */
  doc: FullText | null;
  abstractShown: boolean;
  /** The scrolling text, once the full text is painted: under the PDF it is out of sight, and still where the words are found. */
  root: HTMLElement | null;
  /** The PDF's pages, while they are on screen in place of the text: highlights are drawn and shown there. */
  pdf?: PdfMarksView | null;
  /** The paper has a text, but the reader is looking at a PDF nothing can be marked on. */
  textHidden: boolean;
  /** Brings the text back in place of the PDF. */
  showText: () => void;
  uid: string | null;
  notes: Notes;
  painter: RefObject<Painter | null>;
  goTo: (passage: PassageAnnotation) => void;
  /** Mounts the rest of a text still mounting in parts, where the agent's quote may be. */
  fill: () => void;
}) {
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  const arrivalsRef = useRef<{ tour: ReturnType<typeof createArrivals>; forget: (id: string) => void } | null>(null);
  const changeFollowing = (next: boolean) => {
    if (followingRef.current === next) return;
    followingRef.current = next;
    setFollowing(next);
    // The reader has the view: the tour ends where it is, and what it had still to draw is shown.
    if (next) arrivalsRef.current?.tour.resume();
    else arrivalsRef.current?.tour.stop();
  };
  const [touring, setTouring] = useState(false);
  const [canFollow, setCanFollow] = useState(false);
  // Follow is offered only after an interruption, while the tour can still resume.
  const [made, setMade] = useState<string[]>([]);
  const running = session?.running ?? false;
  const [turnSeen, setTurnSeen] = useState(running);
  if (turnSeen !== running) {
    setTurnSeen(running);
    if (running) {
      setMade([]);
      setFollowing(true);
    }
  }
  // Whether the reader's account refused one of this answer's highlights: the rest are answered at once.
  const accountRefused = useRef(false);
  useEffect(() => {
    if (!running) {
      arrivalsRef.current?.tour.close();
      return;
    }
    followingRef.current = true;
    accountRefused.current = false;
  }, [running]);

  // What the calls read when they arrive, which is after the render that set them up.
  const latest = useRef({ notes, uid, goTo, fill, paper, doc, abstractShown });
  useEffect(() => { latest.current = { notes, uid, goTo, fill, paper, doc, abstractShown }; });

  const attachReader = session?.attachReader;
  const paperKey = agentPaperKey(paper);
  // A highlight Go to asked for while the PDF was shown, gone to once the text is back.
  const awaitedReveal = useRef<string | null>(null);
  // With the PDF in place of the text the paper is still open beside the chat: the agent is
  // told why nothing can be highlighted, and Go to brings the text back.
  useEffect(() => {
    if (!attachReader || root || !textHidden) return undefined;
    return attachReader({
      paperKey,
      annotate: () => Promise.resolve(PDF_SHOWN),
      undo: () => Promise.resolve({ removed: [], message: PDF_SHOWN_UNDO }),
      redo: () => Promise.resolve(PDF_SHOWN),
      reveal(id) {
        // Nothing to show in the text: the reader keeps the PDF and is told why.
        const { notes: current } = latest.current;
        const target = revealTarget(current.passages, id, current.readStatus);
        if ('refused' in target) return target.refused;
        awaitedReveal.current = id;
        showText();
        return null;
      },
      withdraw: () => Promise.resolve(),
    });
  }, [attachReader, paperKey, root, textHidden, showText]);
  useEffect(() => {
    if (!attachReader || !root || !doc) return undefined;
    let projection: { version: number; value: ArticleProjection } | null = null;
    const stage = pdf?.scroller ?? root;
    const stagePainter = () => (pdf ? pdf.painter.current : painter.current);
    const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const arrivals = createArrivals({
      painter: stagePainter,
      scroller: stage,
      following: () => followingRef.current,
      reduceMotion,
      lost: () => { if (followingRef.current) changeFollowing(false); },
      touring: setTouring,
      available: setCanFollow,
    });

    // The reader moving through the text takes the view back from the agent.
    const takeOver = (event?: Event) => {
      if (event instanceof KeyboardEvent && !READING_KEYS.has(event.key)) return;
      changeFollowing(false);
    };
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const name of events) stage.addEventListener(name, takeOver, { passive: true });

    // The highlights this viewer's calls made new, which a call whose answer never reached the agent takes back.
    const madeNew = new Set<string>();
    const forget = (id: string) => {
      madeNew.delete(id);
      arrivals.remove(id);
      if (arrivalsRef.current?.tour === arrivals) setMade(current => current.filter(mark => mark !== id));
    };
    arrivalsRef.current = { tour: arrivals, forget };
    // On the PDF the words say where a highlight goes. Where they do not, the agent reads the
    // lines printed there and says which hold the passage.
    const onPage = async (id: string, answer: AgentAnnotationAnswer, { pdfLines }: AgentAnnotationRequest): Promise<AgentAnnotationAnswer> => {
      const marked = pdf ? await pdf.marked(id) : true;
      if (!pdf || marked) return answer;
      if (marked === null) return { ...answer, message: PDF_READING };
      if (pdfLines && await pdf.placeAt(id, pdfLines)) return { ...answer, status: 'highlighted', message: PDF_PLACED };
      const near = pdf.near(id);
      return { ...answer, ...(near.length && !pdfLines ? { message: PDF_UNCLEAR, pdfLines: near } : { message: PDF_NOT_FOUND }) };
    };
    // `touring`: the agent is making it now, so the view goes to it and it is drawn in.
    const annotate = async (request: AgentAnnotationRequest, touring: boolean): Promise<AgentAnnotationAnswer> => {
      const { notes: current, uid: reader } = latest.current;
      const refused = refusalBeforeLocating({ signedIn: Boolean(reader), readStatus: current.readStatus, offline: isOffline(), highlights: current.passages.length, accountRefused: touring && accountRefused.current });
      if (refused) return refused;
      latest.current.fill();
      const version = painter.current?.textVersion() ?? -1;
      if (projection?.version !== version) projection = { version, value: projectArticle(root) };
      // The file holds more than the page has passages for; words quoted from there are answered as such.
      const located = locateQuote(root, projection.value, request, () => {
        const { paper: shown, doc: text, abstractShown: withAbstract } = latest.current;
        return text ? unmarkableParts({ title: shown.title, abstract: shown.abstract, doc: text, abstractShown: withAbstract }) : [];
      });
      if (!located.ok) return located.answer;
      const color = HIGHLIGHT_COLORS.find(candidate => candidate === request.color);
      const existing = current.passages.find(passage => {
        if (!passage.sourcePassage) return false;
        const range = annotationRange(root, passage);
        return range?.compareBoundaryPoints(range.START_TO_START, located.passage.range) === 0
          && range.compareBoundaryPoints(range.END_TO_END, located.passage.range) === 0;
      });
      // A translated wrapper keeps its original annotation identity and ownership.
      if (existing && existing.kind !== 'agent') return alreadyHighlighted({ id: existing.id, own: false, section: located.section, text: located.text });
      const placed = current.place(existing ?? located.passage, { ...(request.note ? { note: request.note } : {}), ...(color ? { color } : {}) });
      if (!placed) return NOT_SIGNED_IN;
      // The agent has heard of it already: a call that goes unanswered now does not take it back.
      if (placed.existing) madeNew.delete(placed.id);
      if (placed.existing) return onPage(placed.id, alreadyHighlighted({ id: placed.id, own: placed.own, section: located.section, text: located.text }), request);
      // A new mark is painted out of sight from its first frame (the render the placing set off
      // comes later) and drawn in while the write is out; a note given to the agent's own
      // highlight does not draw it again.
      const arriving = touring && !placed.replaced;
      if (arriving) {
        stagePainter()?.hold(placed.id);
        arrivals.add(placed.id);
      }
      // The agent hears what the reader's account kept: a refused or unanswered write has
      // already put the page back as it was.
      const saved = await placed.saved;
      if (saved === 'refused' && touring) accountRefused.current = true;
      if (saved !== 'saved') {
        if (arriving) arrivals.remove(placed.id);
        return saved === 'refused' ? ACCOUNT_REFUSED : placed.replaced ? NOTE_NOT_SAVED : NOT_SAVED;
      }
      if (arriving) {
        madeNew.add(placed.id);
        if (arrivalsRef.current?.tour === arrivals) setMade(current => [...current, placed.id]);
      }
      return onPage(placed.id, { status: 'highlighted', id: placed.id, ...(located.section ? { section: located.section } : {}), text: located.text }, request);
    };

    const detach = attachReader({
      paperKey,
      annotate: request => annotate(request, true),
      redo: request => annotate(request, false),
      async undo(ids) {
        const { notes: current } = latest.current;
        // The account's copy decides whose a highlight is, so it is read first.
        const refusal = refusalBeforeUndo({ readStatus: current.readStatus, offline: isOffline() });
        if (refusal) return { removed: [], message: refusal };
        const missing = ids.filter(id => !current.passages.some(passage => passage.id === id)).length;
        const outcomes = await Promise.all(agentHighlightIds(current.passages, ids).map(async id => ({ id, outcome: await current.takeBack(id) })));
        const removed = outcomes.filter(({ outcome }) => outcome === 'removed').map(({ id }) => id);
        for (const id of removed) forget(id);
        const failed = outcomes.filter(({ outcome }) => outcome === 'failed').length;
        return { removed, message: keptMessage({ asked: ids.length, kept: ids.length - removed.length - failed - missing, failed, missing }) };
      },
      reveal(id) {
        const { notes: current, goTo } = latest.current;
        const target = revealTarget(current.passages, id, current.readStatus);
        if ('refused' in target) return target.refused;
        // A visible mark may need no scroll. Choosing it still ends the tour.
        takeOver();
        if (pdf?.goTo(id)) current.pickId(id);
        else goTo(target.passage);
        return null;
      },
      async withdraw(id) {
        if (!madeNew.delete(id)) return;
        if (await latest.current.notes.takeBack(id) === 'removed') forget(id);
      },
    });
    const awaited = awaitedReveal.current;
    awaitedReveal.current = null;
    const passage = awaited && latest.current.notes.passages.find(candidate => candidate.id === awaited);
    // After this commit: going to a passage first mounts the rest of a text still mounting in parts,
    // which React does not flush from inside an effect, and the passage would not be found.
    let attached = true;
    if (passage) queueMicrotask(() => { if (attached) latest.current.goTo(passage); });
    return () => {
      attached = false;
      detach();
      if (arrivalsRef.current?.tour === arrivals) arrivalsRef.current = null;
      arrivals.dispose();
      for (const name of events) stage.removeEventListener(name, takeOver);
    };
  }, [attachReader, paperKey, painter, root, pdf, doc]);

  // The Notes panel and the in-paper menu share the account's normal deletion
  // checks. Keep the destination if that write was rejected or rolled back.
  const removePassage = async (passage: PassageAnnotation) => {
    const current = arrivalsRef.current;
    const removed = await notes.remove(passage);
    if (removed) current?.forget(passage.id);
    return removed;
  };

  return { following, canFollow, removePassage, made: made.length, touring, follow: () => changeFollowing(true), unfollow: () => changeFollowing(false) };
}
