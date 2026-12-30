import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { isDesktop } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import type { SpokenPassage } from './read-aloud.ts';
import type { useReadAloud } from './use-read-aloud.ts';
import { chapterAt, clock, passageText, spokenWordAt, wordSpans, wordStarts } from './read-aloud.ts';
import { ReadAloudTrack, ReadAloudTransport, SpeedButton } from './read-aloud-controls.tsx';
import ReadAloudForms from './read-aloud-forms.tsx';
import './read-aloud-listen.css';

/** Where the chapters panel covers the tab (the stylesheet's own phone breakpoint, read-aloud-listen.css). */
const PHONE = '(max-width: 600px)';

/** What the tab says, and tells a screen reader, while the first passages' audio is fetched. */
const PREPARING = 'Preparing your paper';

/** About three lines of the caption on a wide screen and five on a phone; a longer sentence is shown a piece at a time, as lyrics are. */
const CAPTION_WORDS = 20;

/** How near a jump's place the voice must report itself before the line follows it again, and how long the line waits. */
const LANDED_SECONDS = 1.5;
const LANDING_MS = 4_000;

/** The piece of a sentence's words that holds the one being said, the pieces as even as they can be. */
function captionPiece(words: string[], current: number) {
  const size = Math.ceil(words.length / Math.ceil(words.length / CAPTION_WORDS));
  const start = Math.floor(Math.max(0, current) / size) * size;
  return { words: words.slice(start, start + size), current: current - start, first: start };
}

/** The sentence the voice is on, cut into words (only the piece being read, if it is long), and which of them it is saying. */
function spokenSentence(item: SpokenPassage, word: number) {
  const text = passageText(item);
  const at = wordSpans(text)[word]?.[0] ?? 0;
  let start = 0;
  for (const line of item.utterances) {
    if (at < start + line.length + 1) {
      const before = text.slice(0, start).split(/\s+/).filter(Boolean).length;
      const piece = captionPiece(line.split(/\s+/).filter(Boolean), word - before);
      // Where the piece starts in the passage, so each new piece is a new element and enters as one.
      return { ...piece, first: before + piece.first };
    }
    start += line.length + 1;
  }
  return null;
}

/** The chapter rail and chat move the player's centre. Fit the ends of the
 * timeline on the same clock, without stretching buttons or reflowing text
 * as the panels travel. A reversal carries the unfinished part of the fit. */
function fitPlayer(player: HTMLElement | null) {
  if (!player) return;
  const body = player.closest('.rd-podcast-body');
  const session = body?.parentElement;
  if (!body || !session) return;
  let previous = player.offsetWidth;
  let extra = 0;
  let moves: Animation[] = [];
  const clear = () => {
    for (const move of moves) move.cancel();
    moves = [];
  };
  const observer = new ResizeObserver(() => {
    const width = player.offsetWidth;
    if (previous === width) return;
    const remaining = 1 - (moves[0]?.effect?.getComputedTiming().progress ?? 1);
    extra = previous + extra * remaining - width;
    previous = width;
    clear();
    const slide = body.getAnimations().find(animation => 'transitionProperty' in animation && animation.transitionProperty === 'translate')
      ?? session.getAnimations().find(animation => animation.id === 'reader-column');
    if (!slide?.effect || width < 1 || Math.abs(extra) < 1) return;
    const { duration, easing } = slide.effect.getTiming();
    const fit = (node: Element, transform: string, pseudoElement?: string) => {
      const move = node.animate([{ transform }, { transform: 'none' }], { duration, easing, pseudoElement });
      move.startTime = slide.startTime ?? document.timeline.currentTime;
      moves.push(move);
    };
    fit(player, `scaleX(${1 + extra / width})`, '::before');
    const track = player.querySelector<HTMLElement>('.rd-listen-track');
    if (track?.offsetWidth) fit(track, `scaleX(${1 + extra / track.offsetWidth})`);
    for (const end of player.querySelectorAll('.rd-podcast-buttons > :is(:first-child, :last-child), .rd-listen-time')) {
      fit(end, `translateX(${end.matches(':first-child') ? -extra / 2 : extra / 2}px)`);
    }
  });
  observer.observe(player);
  return () => { observer.disconnect(); clear(); };
}

/**
 * The paper as a podcast, in a tab of the viewer beside its text, always on night paper:
 * a cloud of particles flowing between scientific forms, the sentence being read as a large caption, one row of
 * controls round the timeline (which shows the audio still to come, then where the voice
 * is), and the paper's sections as chapters in a drawer.
 */
export default function ReadAloudListen({ title, queue, player, onPlayPause, arrivalFrom = 0, voice = null, onBrowserVoice, speechError = null, lang }: {
  title: string;
  queue: readonly SpokenPassage[];
  /** The voice the dock plays: where it is, how much is ready, and its controls. */
  player: Pick<ReturnType<typeof useReadAloud>, 'timeline' | 'startup' | 'buffering' | 'paragraph' | 'position' | 'playing' | 'speed' | 'timings' | 'live' | 'setSpeed' | 'seek'>;
  onPlayPause: () => void;
  arrivalFrom?: number;
  /** Whether the day's papers allow PaperTok's voice for this one: being asked, or refused. */
  voice?: { state: 'checking' | 'blocked'; dailyPapers?: number } | null;
  onBrowserVoice: () => void;
  speechError?: string | null;
  lang?: string;
}) {
  const desktop = isDesktop();
  const { timeline, startup, buffering, paragraph, position, playing, speed, timings, live, setSpeed: onSpeed, seek } = player;
  const playButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const retriedWithKeyboard = useRef(false);
  const blocked = voice?.state === 'blocked';
  const preparing = !blocked && (voice?.state === 'checking' || (!startup.failed && startup.ready < startup.total));
  useEffect(() => {
    if (!retriedWithKeyboard.current) return undefined;
    if (preparing) {
      const movedFocus = () => { retriedWithKeyboard.current = false; };
      document.addEventListener('focusin', movedFocus);
      return () => document.removeEventListener('focusin', movedFocus);
    }
    retriedWithKeyboard.current = false;
    if (document.activeElement === document.body) {
      (speechError ? retryButton.current : playButton.current)?.focus({ preventScroll: true });
    }
    return undefined;
  }, [speechError, preparing]);
  // The visual settles from the full tab into its place once, after a preparation this tab showed.
  const [showedPreparing, setShowedPreparing] = useState(preparing);
  if (preparing && !showedPreparing) setShowedPreparing(true);
  // Where a drag along the line would move the voice, until it is let go.
  const [target, setTarget] = useState<number | null>(null);
  // The player's position moves when a clip reports its time, and with the browser's voice only
  // as each sentence ends; while it speaks, the tab reads where the voice is on every frame.
  const [voiceAt, setVoiceAt] = useState<number | null>(null);
  const reported = playing && voiceAt !== null ? voiceAt : position;
  // After a jump the voice takes a moment to get there (its clip loading, and Safari placing a clip
  // only once its metadata is in) and meanwhile reports where it was. The line holds the place asked
  // for until the voice is near it (LANDED_SECONDS), or for LANDING_MS at most.
  const [landing, setLanding] = useState<number | null>(null);
  if (landing !== null && Math.abs(reported - landing) < LANDED_SECONDS) setLanding(null);
  useEffect(() => {
    if (landing === null) return undefined;
    const timer = window.setTimeout(() => setLanding(null), LANDING_MS);
    return () => clearTimeout(timer);
  }, [landing]);
  const onSeek = (seconds: number) => {
    setLanding(Math.min(Math.max(0, seconds), timeline.duration));
    seek(seconds);
  };
  const now = landing ?? reported;
  const shown = target ?? now;
  const chapter = chapterAt(timeline, shown);
  // The player's state, told to a screen reader as it changes: the section only when the voice
  // reaches a new one, never each word or percent. The region is mounted empty and filled after,
  // as a region that arrives holding its words is not reliably spoken.
  const reading = chapterAt(timeline, now);
  const usedUp = `You’ve used today’s ${voice?.dailyPapers ?? ''} papers with PaperTok’s voice. More tomorrow.`.replace('today’s  papers', 'today’s papers');
  const status = speechError ?? (blocked ? usedUp : preparing ? PREPARING : buffering ? 'Loading this passage' : playing ? `Reading ${[reading.number, reading.title].filter(Boolean).join(' ')}` : 'Paused');
  const statusRegion = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (statusRegion.current) statusRegion.current.textContent = status;
  }, [status]);
  // The chapter the voice was in before, so the rail can run from there to the one it is in now.
  const current = timeline.chapters.findIndex(part => part.start === chapter.start);
  const [rail, setRail] = useState({ at: current, from: current });
  if (rail.at !== current) setRail({ at: current, from: rail.at });
  // The caption's box follows the sentence's height with a transition (read-aloud-listen.css), so a
  // longer or shorter sentence eases the forms and the controls to their place instead of jumping.
  const caption = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const box = caption.current;
    const text = box?.firstElementChild;
    if (!box || !text) return undefined;
    const observer = new ResizeObserver(() => { box.style.height = `${(text as HTMLElement).offsetHeight}px`; });
    observer.observe(text);
    return () => observer.disconnect();
  }, []);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Whether the open panel covers the tab, as it does on a phone: then the player behind it is out of reach.
  const [drawerCovers, setDrawerCovers] = useState(false);
  const drawerButton = useRef<HTMLButtonElement | null>(null);
  const drawer = useRef<HTMLElement | null>(null);
  // Open, the panel takes the focus to the chapter being read; closed, it gives it back to its button.
  // The focus goes back once the panel has closed, when the player behind it is no longer inert.
  const returnFocus = useRef(false);
  const closeDrawer = () => {
    returnFocus.current = true;
    setDrawerOpen(false);
  };
  const focusChapters = useEffectEvent(() => {
    if (!drawerOpen) {
      if (returnFocus.current) drawerButton.current?.focus();
      returnFocus.current = false;
      return;
    }
    const panel = drawer.current;
    (panel?.querySelector<HTMLElement>('button[aria-current]') ?? panel?.querySelector<HTMLElement>('ol button'))?.focus({ preventScroll: true });
    panel?.querySelector('button[aria-current]')?.scrollIntoView({ block: 'center' });
  });
  useLayoutEffect(() => {
    if (desktop) focusChapters();
  }, [desktop, drawerOpen]);
  useEffect(() => {
    if (!desktop) focusChapters();
  }, [desktop, drawerOpen]);
  // On desktop the paper can have the sidebar and the chat beside it.
  // Ask the layout whether the chapters cover the whole listening pane.
  useLayoutEffect(() => {
    const panel = drawer.current;
    const shell = panel?.parentElement;
    if (!desktop || !drawerOpen || !panel || !shell) return;
    const fit = () => setDrawerCovers(panel.offsetWidth >= shell.clientWidth - 1);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [desktop, drawerOpen]);
  const drawerId = useId();

  const item = paragraph === null ? null : queue[paragraph] ?? null;
  const starts = useMemo(() => {
    if (!item) return null;
    const text = passageText(item);
    return wordStarts(text, timings[text] ?? null);
  }, [item, timings]);
  const [word, setWord] = useState(0);
  const span = paragraph === null ? null : timeline.passages[paragraph] ?? null;
  useEffect(() => {
    if (!item) return undefined;
    const text = passageText(item);
    let frame = 0;
    const tick = () => {
      const voice = live();
      setWord(spokenWordAt(text, starts, voice));
      // A tenth of a second is finer than the clock shows and coarse enough not to render every frame.
      if (span) setVoiceAt(Math.round((span.start + voice.fraction * (span.end - span.start)) * 10) / 10);
      if (playing) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [item, live, playing, span, starts]);
  const sentence = item ? spokenSentence(item, word) : null;

  const content = (
    <>
      <header className="rd-podcast-header">
        <p id="rd-podcast-paper" className="rd-podcast-header-title">{title}</p>
      </header>
      <div className="rd-podcast-cover" data-settle={(showedPreparing && !preparing) || undefined}>
        <ReadAloudForms loading={preparing} playing={playing && !buffering} />
      </div>

      <div className="rd-podcast-words">
        {/* The section the voice is in: small over the caption on a wide screen, the large title on a phone, as a player names a song. */}
        {!preparing && !blocked && (
          <h2 className="rd-podcast-title">
            <span key={chapter.start} className="rd-podcast-section">{[chapter.number, chapter.title].filter(Boolean).join(' ')}</span>
          </h2>
        )}

        {preparing && (
          <div className="rd-podcast-wait">
            <p className="rd-podcast-wait-what">{PREPARING}</p>
            <div className="rd-podcast-wait-bar" aria-hidden="true" />
          </div>
        )}
        {blocked && (
          <div className="rd-podcast-wait">
            <p className="rd-podcast-wait-what">{usedUp}</p>
            <Button variant="outline" onClick={onBrowserVoice}>{desktop ? 'Listen with this device’s voice' : 'Listen with this browser’s voice'}</Button>
          </div>
        )}
        {speechError && (
          <div className="rd-podcast-wait">
            <p className="rd-podcast-wait-what">{speechError}</p>
            <Button ref={retryButton} variant="outline" onClick={event => {
              retriedWithKeyboard.current = event.detail === 0;
              onPlayPause();
            }}>Try again</Button>
          </div>
        )}
        <div ref={caption} className="rd-podcast-caption" hidden={preparing || blocked || Boolean(speechError)}>
          <p className="rd-podcast-text" lang={buffering || !sentence ? 'en' : item?.lang ?? lang ?? 'en'}>
            {buffering ? 'Loading this passage…'
              : !sentence ? 'Press play to listen.' : (
                <span key={`${paragraph}:${sentence.first}`} className="rd-podcast-piece">
                  {sentence.words.map((text, index) => (
                    <span key={index} data-said={index < sentence.current || undefined} data-current={index === sentence.current || undefined}>{text} </span>
                  ))}
                </span>
              )}
          </p>
        </div>
      </div>

      {/* The controls: under the caption on a wide screen; on a phone, a bar fixed to the bottom of the
          tab, ruled off from the forms and the caption, which scroll behind it. */}
      {!preparing && !blocked && !speechError && (
        <div ref={desktop ? fitPlayer : undefined} className="rd-podcast-player" inert={drawerOpen && drawerCovers}>
          <div className="rd-podcast-dock">
            {/* As a music player lays them out: the transport centred, the speed and the chapters at its sides. */}
            <div className="rd-podcast-buttons">
              <SpeedButton speed={speed} onSpeed={onSpeed} />
              <ReadAloudTransport playButton={playButton} position={now} playing={playing} speed={speed} onPlayPause={onPlayPause} onSeek={onSeek} />
              {timeline.chapters.length > 1 ? (
                <Button ref={drawerButton} variant="ghost" size="icon" aria-label="All chapters" title="All chapters" aria-expanded={drawerOpen} aria-controls={drawerId} onClick={() => {
                  if (!desktop) setDrawerCovers(window.matchMedia(PHONE).matches);
                  setDrawerOpen(open => !open);
                }}>
                  <ListBullets size={20} aria-hidden="true" />
                </Button>
              ) : <span />}
            </div>
            {/* and under it the line, its minute at one end and what is left at the other. */}
            <div className="rd-podcast-line">
              <span className="rd-listen-time">{clock(shown / speed)}</span>
              <ReadAloudTrack timeline={timeline} position={now} speed={speed} target={target} onTarget={setTarget} onSeek={onSeek} />
              <span className="rd-listen-time rd-listen-left">−{clock((timeline.duration - shown) / speed)}</span>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return (
    <section style={{ '--view-from': `${arrivalFrom}px` }} className="rd-podcast" aria-labelledby="rd-podcast-paper" data-chapters-open={drawerOpen || undefined} data-preparing={preparing || undefined}>
      {/* The paper heads the tab, as a player names the album over its cover. */}
      <span ref={statusRegion} className="visually-hidden" role="status" />
      {desktop ? (
        <div className="rd-podcast-session" inert={drawerOpen && drawerCovers}>
          <div className="rd-podcast-body">{content}</div>
        </div>
      ) : content}

      {/* Every chapter at once, with its length, in a drawer from the side. */}
      {timeline.chapters.length > 1 && (
        <nav
          ref={drawer}
          id={drawerId}
          className="rd-podcast-drawer"
          aria-label="All chapters"
          data-open={drawerOpen || undefined}
          inert={!drawerOpen}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            closeDrawer();
          }}
        >
          <div className="rd-podcast-drawer-head">
            <p className="rd-podcast-drawer-heading" aria-hidden="true">Chapters</p>
            <Button variant="ghost" size="icon" className="rd-podcast-drawer-close" aria-label="Close chapters" title="Close" onClick={closeDrawer}>
              <X size={16} aria-hidden="true" />
            </Button>
          </div>
          {/* The whole run takes 240ms however many rows it crosses. */}
          <ol style={{ '--from': rail.from, '--rail-step': 240 / Math.max(1, Math.abs(rail.at - rail.from)) }}>
            {timeline.chapters.map((part, index) => (
              <li key={part.start} style={{ '--row': index }}>
                <button
                  type="button"
                  disabled={preparing}
                  aria-current={(!preparing && part.start === chapter.start) || undefined}
                  data-played={(!preparing && part.start < chapter.start) || undefined}
                  data-section={(Boolean(part.number) && !part.number.includes('.')) || undefined}
                  onClick={() => {
                    onSeek(part.start);
                    // Beside the tab the panel stays open to pick again; full screen on a phone it gives way to the player.
                    if (desktop ? drawerCovers : window.matchMedia(PHONE).matches) closeDrawer();
                  }}
                  title={part.number.includes(' ') ? part.number : undefined}
                >
                  <span className="rd-podcast-drawer-time">{clock(part.start / speed)}</span>{' '}
                  <span className="rd-podcast-drawer-dot" aria-hidden="true" />
                  {/* "Appendix A" is shown as "A", so a long label stays short beside its title. */}
                  <span className="rd-podcast-drawer-title">
                    {part.number && <><span className="rd-podcast-drawer-number">{part.number.split(/\s+/).pop()}</span>{' '}</>}
                    {part.title}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
      )}
    </section>
  );
}
