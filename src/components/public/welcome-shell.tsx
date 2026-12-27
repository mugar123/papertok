import type { MouseEvent, MouseEventHandler, PropsWithChildren, ReactNode } from 'react';
import type { Progress } from './progress-dots.tsx';
interface WelcomeAction { label: string; onClick?: MouseEventHandler<HTMLButtonElement> }
interface WelcomeShellProps extends PropsWithChildren {
  stepKey: string; direction: number; still?: boolean | null;
  className?: string; stageClassName?: string;
  dots: Progress; primary: WelcomeAction & { form?: string; disabled?: boolean; busy?: boolean };
  back?: WelcomeAction | null; skip?: WelcomeAction | null;
  barAction?: ReactNode; backdrop?: ReactNode; landing?: boolean;
}
import { useCallback, useLayoutEffect, useRef } from 'react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { SkipForward } from '@phosphor-icons/react/dist/csr/SkipForward';
import { isDesktop } from '../../services/desktop.ts';
import { CATEGORIES } from '../../data/categories.ts';
import { MOTION_BASE_S } from '../../utils/motion-curves.ts';
import ThemeToggle from '../layout/theme-toggle.tsx';
import ProgressDots from './progress-dots.tsx';
import { Button } from '../ui/button.tsx';
import { Toggle } from '../ui/toggle.ts';
import './guest-welcome.css';

const AREA_ENTRIES = Object.entries(CATEGORIES);

// How many of an area's topics show before "Show more": two rows of the
// three-column grid. An area with only a couple past that shows them all —
// a button to reveal one or two cards costs more than the cards.
const SUBTOPICS_SHOWN = 6;
const SUBTOPICS_FOLD_MIN = SUBTOPICS_SHOWN + 3;

const SUBTOPICS_COPY = {
  topicsOf: (area: string) => `${area} topics`,
  showMore: (n: number) => `Show ${n} more`,
  showLess: 'Show less',
};

export function WelcomeShell({
  stepKey,
  direction,
  still,
  className,
  stageClassName,
  dots,
  primary,
  back,
  skip,
  barAction,
  backdrop,
  landing = false,
  children,
}: WelcomeShellProps) {
  // The route announcer covers the first screen. Comparing section nodes
  // keeps StrictMode's second ref attachment from moving focus on that screen.
  const shownSection = useRef<HTMLElement | null>(null);
  const focusNewHeading = useCallback((section: HTMLElement | null) => {
    if (!section) return;
    if (shownSection.current && shownSection.current !== section) {
      section.parentElement?.scrollTo({ top: 0, behavior: 'instant' });
      section.querySelector<HTMLElement>('.gw-title')?.focus({ preventScroll: true });
    }
    shownSection.current = section;
  }, []);

  // Some pointers send two single clicks for a double press. Only guard
  // the button that just changed the step, so Back can reverse it at once.
  const lastPress = useRef<{ button: HTMLButtonElement; step: string; time: number } | null>(null);
  const activate = (event: MouseEvent<HTMLButtonElement>, action: WelcomeAction) => {
    const previous = lastPress.current;
    if (event.detail > 0 && previous?.button === event.currentTarget && previous.step !== stepKey
      && (event.detail > 1 || event.timeStamp - previous.time < MOTION_BASE_S * 1000)) {
      event.preventDefault();
      shownSection.current?.querySelector<HTMLElement>('.gw-title')?.focus({ preventScroll: true });
      return;
    }
    lastPress.current = event.detail ? { button: event.currentTarget, step: stepKey, time: event.timeStamp } : null;
    action.onClick?.(event);
  };

  return (
    <main
      className={`gw${className ? ` ${className}` : ''}`}
      data-still={still || undefined}
      data-instant={direction === 0 || undefined}
    >
      {landing && isDesktop() ? <div className="gw-backdrop" aria-hidden="true">{backdrop}</div> : backdrop}
      <header className="gw-bar">
        <div className="gw-wordmark" role={isDesktop() ? 'img' : undefined} aria-label="PaperTok">Paper<span>Tok</span></div>
        <div className="gw-bar-actions">
          {/* Halftone on the landing only (design.md): elsewhere the bar stays quiet. */}
          <ThemeToggle className={`gw-bar-button${landing ? ' btn-halftone' : ''}`} />
          {barAction}
        </div>
      </header>

      <div className={`gw-stage${stageClassName ? ` ${stageClassName}` : ''}`}>
        {/* Replace the section in one commit so the old form is gone when the
            new heading gets focus and the footer changes its action. */}
        <section
          key={stepKey}
          ref={focusNewHeading}
          className={`gw-step gw-step--${stepKey}`}
          data-direction={direction}
        >
          {children}
        </section>
      </div>

      {!landing && <footer className="gw-foot" onKeyDown={event => {
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
      }}>
        <ProgressDots dots={dots} />

        {/* The way forward and the two quiet ways round it, in one row: back
            where there is somewhere to go back to, the skip wherever the
            caller offers one. Bare icons, named for assistive tech and in a
            tooltip; each keeps its slot when absent, so the button never
            moves between screens. */}
        <div className="gw-actions">
          <span className="gw-action-slot">
            {back && (
              <Button
                variant="ghost"
                size="icon"
                className="gw-icon-action"
                onClick={event => activate(event, back)}
                aria-label={back.label}
                title={back.label}
              >
                <ArrowLeft size={20} aria-hidden="true" />
              </Button>
            )}
          </span>

          {/* `busy` keeps the button focusable: a disabled control drops the
              focus it holds, and the saving state is exactly when focus is on it. */}
          <Button
            variant="engraved"
            size="lg"
            type={primary.form ? 'submit' : 'button'}
            form={primary.form}
            onClick={event => activate(event, primary)}
            disabled={primary.disabled}
            aria-disabled={primary.busy || undefined}
            className="gw-primary"
          >
            {/* In its own span: the label changes (Continue, Saving…), and a
                browser translating the page has replaced bare text with its
                own nodes, so React's update would leave the old words up. */}
            <span>{primary.label}</span>
            <ArrowRight size={16} aria-hidden="true" />
          </Button>

          <span className="gw-action-slot">
            {skip && (
              <Button
                variant="ghost"
                size="icon"
                className="gw-icon-action"
                onClick={event => activate(event, skip)}
                aria-label={skip.label}
                title={skip.label}
              >
                <SkipForward size={20} aria-hidden="true" />
              </Button>
            )}
          </span>
        </div>
      </footer>}
    </main>
  );
}

// A screen's kicker, heading and optional lede. Every screen draws its h1
// through this, so none ships without the heading the shell focuses.
export function WelcomeCopy({ kicker, title, lede }: { kicker?: ReactNode; title: ReactNode; lede?: ReactNode }) {
  return (
    <div className="gw-copy">
      {kicker && <p className="gw-kicker">{kicker}</p>}
      <h1 className="gw-title" tabIndex={-1}>{title}</h1>
      {lede && <p className="gw-lede">{lede}</p>}
    </div>
  );
}

// The areas of the taxonomy as a grid of cards. `selected` is a Set of area
// keys; `onToggle(key)` flips one; `label` names the group.
export function AreaPicker({ selected, onToggle, label }: { selected: Set<string>; onToggle: (key: string) => void; label: string }) {
  return (
    <div className="gw-areas" role="group" aria-label={label}>
      {AREA_ENTRIES.map(([key, area]) => (
        // The shared Toggle: a native button carrying
        // `aria-pressed` and `data-pressed`, which the CSS reads.
        <Toggle
          key={key}
          variant="outline"
          className="gw-area"
          pressed={selected.has(key)}
          onPressedChange={() => onToggle(key)}
          style={{ '--area-accent': area.gradient }}
        >
          <span className="gw-area-icon" aria-hidden="true">
            <area.icon size={20} weight={selected.has(key) ? 'fill' : 'regular'} />
          </span>
          <span className="gw-area-name">{area.label}</span>
          <span className="gw-area-box" aria-hidden="true">
            <Check size={11} weight="bold" />
          </span>
        </Toggle>
      ))}
    </div>
  );
}

// The areas' specific topics: the taxonomy's subcategories — the same ids a
// member's preferences hold and the feed plan routes by — drawn as the same
// cards as the areas, one group per area in `selectedAreas`, in its colour and
// with its glyph. `selectedTopics` is a Set of subcategory ids and
// `onToggleTopic(id)` flips one; `expandedAreas` is a Set of area keys whose
// fold is open and `onToggleExpanded(key)` opens or closes one.
export function SubtopicsPicker({ selectedAreas, selectedTopics, onToggleTopic, expandedAreas, onToggleExpanded }: { selectedAreas: Set<string>; selectedTopics: Set<string>; onToggleTopic: (id: string) => void; expandedAreas: Set<string>; onToggleExpanded: (key: string) => void }) {
  // Expanding moves Show less below the new topics. Keyboard users should
  // reach the first revealed topic directly, even when selected topics
  // already appeared among the folded choices.
  const pending = useRef<{ button: HTMLButtonElement; gridId: string; firstNew: number } | null>(null);
  useLayoutEffect(() => {
    if (!pending.current) return;
    const { button, firstNew, gridId } = pending.current;
    pending.current = null;
    const grid = document.getElementById(gridId);
    if (document.activeElement !== button && (button.isConnected || document.activeElement !== document.body)) return;
    const target = firstNew >= 0 ? grid?.children.item(firstNew) : button.isConnected ? button : grid?.lastElementChild;
    if (target instanceof HTMLElement) {
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    }
  }, [expandedAreas]);

  return AREA_ENTRIES.filter(([key]) => selectedAreas.has(key)).map(([key, area], groupIndex) => {
    const areaLabel = area.label;
    const entries = Object.entries(area.subcategories);
    const folds = entries.length >= SUBTOPICS_FOLD_MIN;
    const expanded = !folds || expandedAreas.has(key);
    // Folded, the first few show — plus anything already picked
    // further down, so a choice never hides behind the fold.
    const shown = expanded
      ? entries
      : entries.filter(([id], index) => index < SUBTOPICS_SHOWN || selectedTopics.has(id));
    const hidden = entries.length - shown.length;
    const gridId = `gw-subtopics-${key}`;
    return (
      <section key={key} className="gw-subtopics" aria-label={SUBTOPICS_COPY.topicsOf(areaLabel)} style={{ '--i': groupIndex }}>
        <h2 className="gw-subtopics-title" style={{ '--area-accent': area.gradient }}>
          <area.icon size={18} weight="fill" aria-hidden="true" />
          {areaLabel}
        </h2>
        <div id={gridId} className="gw-areas" role="group" aria-label={SUBTOPICS_COPY.topicsOf(areaLabel)}>
          {shown.map(([id, sub]) => {
            const pressed = selectedTopics.has(id);
            return (
              <Toggle
                key={id}
                variant="outline"
                className="gw-area"
                pressed={pressed}
                onPressedChange={() => onToggleTopic(id)}
                style={{ '--area-accent': area.gradient }}
              >
                <span className="gw-area-icon" aria-hidden="true">
                  <area.icon size={20} weight={pressed ? 'fill' : 'regular'} />
                </span>
                <span className="gw-area-name">{sub.label}</span>
                <span className="gw-area-box" aria-hidden="true">
                  <Check size={11} weight="bold" />
                </span>
              </Toggle>
            );
          })}
        </div>
        {folds && (hidden > 0 || expanded) && (
          <button
            type="button"
            className="gw-more"
            aria-expanded={expanded}
            aria-controls={gridId}
            onClick={event => {
              if (isDesktop() && event.detail === 0) {
                const firstNew = expanded ? -1 : entries.findIndex(([id], index) => index >= SUBTOPICS_SHOWN && !selectedTopics.has(id));
                pending.current = { button: event.currentTarget, gridId, firstNew };
              }
              onToggleExpanded(key);
            }}
          >
            {/* In its own span, like the main button's label: on a translated
                page bare text would keep its old words when this changes. */}
            <span>{expanded ? SUBTOPICS_COPY.showLess : SUBTOPICS_COPY.showMore(hidden)}</span>
            <CaretDown size={14} weight="bold" aria-hidden="true" className={expanded ? 'is-flipped' : undefined} />
          </button>
        )}
      </section>
    );
  });
}
