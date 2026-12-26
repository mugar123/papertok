import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowsOut } from '@phosphor-icons/react/dist/csr/ArrowsOut';
import { CaretLeft } from '@phosphor-icons/react/dist/csr/CaretLeft';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { Images } from '@phosphor-icons/react/dist/csr/Images';
import { Pause } from '@phosphor-icons/react/dist/csr/Pause';
import { Play } from '@phosphor-icons/react/dist/csr/Play';
import useMediaQuery from '../../hooks/use-media-query.ts';
import type { PaperFigure } from '../../services/paper-figure-service.ts';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import ScientificText from '../scientific-text.ts';
import { plainScientificText } from '../../utils/plain-scientific-text.ts';
import { CardTool } from './desktop-card-tool.tsx';
import { pauseFigures, useFiguresPaused, useFigureTurns } from './figure-playback.ts';
import type { CardFigure } from './use-paper-figures.ts';

// The first usable image need not be Figure 1. Use the paper's label when
// the caption supplies one, including subfigures and supplementary plates.
function figureText(figure: PaperFigure, index: number) {
  const caption = figure.caption?.trim() ?? '';
  const label = caption.match(/^fig(?:ure)?\.?\s*([a-z]?\d+(?:\.\d+)*(?:[a-z]|\([a-z]\))?)(?:[.:\s–-]+|$)/i);
  const image = `Image ${index + 1}`;
  return label
    ? { name: `Figure ${label[1]}`, short: `Fig. ${label[1]}`, caption: caption.slice(label[0].length) }
    : { name: image, short: image, caption };
}

// The view keeps one shape for the whole set, or the rows under it would move
// at every turn: the tallest figure's, between these two.
const TALLEST = 1.12;
const WIDEST = 2.1;

// A figure sliding under a still pointer is not one the reader pointed at.
const POINTED_PX = 8;

/**
 * The figures of a desktop card. They follow one another by themselves while
 * the card is on screen. Pointing at them or focusing them holds the one
 * shown, and choosing one keeps it until the card leaves. Pause stops them on
 * every card.
 */
export default function DesktopFigures({ figures, boxed, title, visible, onScreen, actions, heading: Heading }: {
  /** At least one. They change only while the card is off screen. */
  figures: CardFigure[];
  /** False when they have only the button in the header. */
  boxed: boolean;
  title: string;
  visible: boolean;
  /** False once no part of the card is left on screen. */
  onScreen: boolean;
  /** Where the header takes the button that stands in for the box. */
  actions: HTMLElement | null;
  heading: 'h2' | 'h3';
}) {
  const many = figures.length > 1;
  const headingId = useId();
  const view = useRef<HTMLButtonElement>(null);
  const compact = useRef<HTMLButtonElement>(null);
  const thumbs = useRef<HTMLDivElement>(null);
  // How the figure came decides its transition: a dissolve by itself, a
  // shorter one after a press, none from the keyboard.
  const [turn, setTurn] = useState<{ index: number; by?: 'timer' | 'press' | 'key' }>({ index: 0 });
  const [chosen, setChosen] = useState(false);
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const entry = useRef<{ x: number; y: number } | null>(null);
  const paused = useFiguresPaused();
  const still = useMediaQuery('(prefers-reduced-motion: reduce)');
  const playing = !paused && !chosen;
  useFigureTurns(playing && many && visible && !still && !pointed && !focused, view, () => {
    setTurn(({ index }) => ({ index: (index + 1) % figures.length, by: 'timer' }));
  });
  // A card comes back on its first figure.
  if (!onScreen && (turn.index > 0 || chosen)) {
    setTurn({ index: 0 });
    setChosen(false);
  }
  const current = turn.index;
  const ratio = Math.max(TALLEST, Math.min(WIDEST, ...figures.map(figure => figure.ratio)));

  const choose = (index: number, by: 'press' | 'key') => {
    setTurn({ index: (index + figures.length) % figures.length, by });
    setChosen(true);
  };
  const enlarge = () => {
    setChosen(true);
    setOpen(true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!step || !many || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    choose(current + step, 'key');
    if (event.target !== view.current) {
      const next = thumbs.current?.children[(current + step + figures.length) % figures.length];
      if (next instanceof HTMLElement) next.focus({ preventScroll: true });
    }
  };
  const PlaybackIcon = playing ? Pause : Play;

  return (
    <>
      {actions && createPortal(
        <CardTool label="View figures" render={(
          <button ref={compact} type="button" className="dpc-tool" aria-haspopup="dialog" onClick={enlarge}>
            <Images size={18} aria-hidden="true" />
          </button>
        )} />, actions,
      )}
      {boxed && (
        <div className="dpc-box dpc-figures" role="group" aria-labelledby={headingId} style={{ '--view-ratio': ratio }}>
          <div className="dpc-box-head">
            <Heading id={headingId}>{many ? <>Figures <small>{figures.length}</small></> : 'Figure'}</Heading>
            {many && !still && (
              <CardTool label={playing ? 'Pause figures' : 'Play figures'} render={(
                <button type="button" className="dpc-tool dpc-playback" onClick={() => {
                  setChosen(false);
                  setPointed(false);
                  pauseFigures(playing);
                }}>
                  <PlaybackIcon size={13} weight="fill" aria-hidden="true" />
                </button>
              )} />
            )}
          </div>
          <div className="dpc-stage" data-many={many || undefined} data-turn={turn.by} onKeyDown={onKeyDown}
            onFocus={() => { if (document.documentElement.hasAttribute('data-keyboard')) setFocused(true); }}
            onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
            onPointerEnter={event => { entry.current = { x: event.clientX, y: event.clientY }; }}
            onPointerMove={event => {
              const from = entry.current;
              if (from && !pointed && Math.hypot(event.clientX - from.x, event.clientY - from.y) >= POINTED_PX) setPointed(true);
            }}
            onPointerLeave={() => { entry.current = null; setPointed(false); }}>
            <button ref={view} type="button" className="dpc-view" aria-haspopup="dialog"
              aria-label={`Enlarge ${figureText(figures[current], current).name}`} onClick={enlarge}>
              {figures.map((figure, index) => (
                <span key={figure.url} className="dpc-plate" data-current={index === current || undefined}>
                  <img src={figure.url} alt="" decoding="sync" draggable={false} />
                </span>
              ))}
              <ArrowsOut className="dpc-view-zoom" size={22} aria-hidden="true" />
            </button>
            <div className="dpc-captions">
              {figures.map((figure, index) => {
                const { short, caption } = figureText(figure, index);
                return (
                  <p key={figure.url} data-current={index === current || undefined}>
                    <b>{short}</b>{caption && <> <ScientificText>{caption}</ScientificText></>}
                  </p>
                );
              })}
            </div>
            {many && (
              <div ref={thumbs} className="dpc-thumbs" role="group" aria-label="Choose a figure">
                {figures.map((figure, index) => (
                  <button key={figure.url} type="button" aria-label={figureText(figure, index).name}
                    aria-current={index === current || undefined}
                    onClick={event => choose(index, event.detail ? 'press' : 'key')}>
                    <img src={figure.url} alt="" decoding="sync" draggable={false} />
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <FigureGallery figures={figures} title={title} index={current} open={open} onOpenChange={setOpen}
        onIndex={index => choose(index, 'key')}
        // A small card hides the box, and its button is in the header.
        finalFocus={() => [compact.current, view.current].find(button => button?.getClientRects().length) ?? true} />
    </>
  );
}

function FigureGallery({ figures, title, index, open, onOpenChange, onIndex, finalFocus }: {
  figures: CardFigure[];
  title: string;
  index: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onIndex: (index: number) => void;
  finalFocus: () => HTMLElement | true;
}) {
  const description = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (description.current) description.current.scrollTop = 0;
  }, [index]);
  const figure = figures[index];
  const { name, caption } = figureText(figure, index);
  const many = figures.length > 1;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="pc-gallery" overlayClassName="pc-gallery-scrim" finalFocus={finalFocus} closeLabel="Close figure"
        onKeyDown={event => {
          if (!many || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
          event.preventDefault();
          event.stopPropagation();
          onIndex(index + (event.key === 'ArrowLeft' ? -1 : 1));
        }}>
        <DialogTitle aria-live="polite">{name}</DialogTitle>
        <div className="pc-gallery-image"><img src={figure.url} alt={plainScientificText(caption) || `${name} from ${title}`} /></div>
        <div className="pc-gallery-foot">
          <div ref={description}>
            {caption && <p aria-live="polite"><ScientificText>{caption}</ScientificText></p>}
            <p><ScientificText>{title}</ScientificText></p>
          </div>
          {many && <div>
            <Button variant="ghost" size="icon-sm" aria-label="Previous figure" aria-keyshortcuts="ArrowLeft" onClick={() => onIndex(index - 1)}><CaretLeft size={16} /></Button>
            <Button variant="ghost" size="icon-sm" aria-label="Next figure" aria-keyshortcuts="ArrowRight" onClick={() => onIndex(index + 1)}><CaretRight size={16} /></Button>
          </div>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
