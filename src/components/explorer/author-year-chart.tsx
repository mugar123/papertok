import type { KeyboardEvent } from 'react';
import { useRef, useState } from 'react';
import { activityAxis, activityYears } from '../../utils/author-activity.ts';
import './author-year-chart.css';

// A tick this close to the reading, as a share of the plot's height, would
// show through beside it: at the plot's least height, about a line of digits.
const READING_CLEARANCE = 0.14;

function columnIndex(target: EventTarget) {
  const column = (target as HTMLElement).closest<HTMLElement>('[data-index]');
  return column ? Number(column.dataset.index) : null;
}

// Include the preceding complete year when OpenAlex supplies it. Do not
// fabricate an eleventh empty column for a shorter history.
function yearSeries(counts: Array<{ year: number; works_count: number }>, currentYear: number) {
  const recent = activityYears(counts, currentYear);
  const previous = counts.find(({ year }) => year === recent.years[0] - 1);
  if (!previous) return recent;
  return {
    years: [previous.year, ...recent.years],
    values: [previous.works_count, ...recent.values],
    firstKnown: previous.year,
  };
}

// A single-digit step can fit a small peak more closely into three intervals
// on the 96px plot. Keep the standard round ticks for larger series.
function yearAxis(peak: number) {
  const axis = activityAxis(peak);
  const step = Math.ceil(peak / 3);
  return step > 0 && step < 10 && step * 3 < axis.top
    ? { top: step * 3, ticks: [0, step, step * 2, step * 3] }
    : axis;
}

/**
 * The Mac app's "Papers per year": the year under each bar, the count on a
 * side axis, and each year with papers a button that filters the list below
 * to it. Pressing the chosen year again, or Escape, lifts the filter.
 *
 * Resting on a bar draws a guide at its height and writes its exact count on
 * the axis; with a year chosen the guide rests there. The guide travels from
 * bar to bar but not into view, and nothing here moves for a key press. The
 * bars grow once, when the facts take their skeleton's place.
 */
export default function AuthorYearChart({ counts, selectedYear, onSelectYear, reportedOnly = false, instant = false }: {
  counts: Array<{ year: number; works_count: number }>;
  reportedOnly?: boolean;
  selectedYear: number | null;
  onSelectYear: (year: number | null, byKeyboard: boolean) => void;
  instant?: boolean;
}) {
  const [currentYear] = useState(() => new Date().getFullYear());
  const { years, values: series, firstKnown } = yearSeries(counts, currentYear);
  const values = reportedOnly
    ? series.map((value, i) => counts.some(entry => entry.year === years[i]) ? value : null)
    : series;
  const { top, ticks } = yearAxis(Math.max(...values.map(value => value ?? 0)));
  const columns = useRef<Array<HTMLButtonElement | null>>([]);
  // The bar under the pointer or the keyboard focus (`index`), whether the
  // guide was already drawn when it got there (`travel`), and the bar it was
  // last drawn at (`last`), where it stays while it fades out.
  const [pointed, setPointed] = useState<{ index: number | null; travel: boolean; last: number | null }>({ index: null, travel: false, last: null });
  const [byKeyboard, setByKeyboard] = useState(false);
  // The bar the Tab key returns to: the one last focused.
  const [focused, setFocused] = useState<number | null>(null);

  const selectedIndex = selectedYear === null ? -1 : years.indexOf(selectedYear);
  const rest = selectedIndex >= 0 ? selectedIndex : null;
  const guideIndex = pointed.index ?? rest;
  const drawnIndex = guideIndex ?? pointed.last;
  const drawnValue = drawnIndex === null ? null : values[drawnIndex] ?? 0;
  const pressable = years.flatMap((_, i) => ((values[i] ?? 0) > 0 ? [i] : []));
  const tabStop = [focused, rest].find(i => i !== null && pressable.includes(i)) ?? pressable.at(-1);
  const legend = guideIndex === null || years[guideIndex] === currentYear
    ? `${currentYear} so far`
    : `${drawnValue} ${drawnValue === 1 ? 'paper' : 'papers'} in ${years[guideIndex]}`;

  const point = (index: number | null) => setPointed(previous => (
    previous.index === index ? previous : {
      index,
      travel: (previous.index ?? rest) !== null && (index ?? rest) !== null,
      last: index ?? rest ?? previous.index ?? previous.last,
    }
  ));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && rest !== null) {
      // Consumed: the page's other Escape listeners leave a handled key alone.
      event.preventDefault();
      setByKeyboard(true);
      onSelectYear(null, true);
      return;
    }
    const at = pressable.indexOf(columnIndex(event.target) ?? -1);
    const to = event.key === 'ArrowRight' ? Math.min(at + 1, pressable.length - 1)
      : event.key === 'ArrowLeft' ? Math.max(at - 1, 0)
        : event.key === 'Home' ? 0
          : event.key === 'End' ? pressable.length - 1
            : -1;
    if (at < 0 || to < 0) return;
    event.preventDefault();
    setByKeyboard(true);
    columns.current[pressable[to]]?.focus();
  };

  return (
    <figure
      className={`ehc-activity ayc${rest === null ? '' : ' has-selection'}`}
      style={{ '--years': years.length }}
      data-instant={byKeyboard || instant || undefined}
      aria-label={`Papers per year, ${firstKnown} to ${currentYear}`}
    >
      <div className="ehc-activity-head" aria-hidden="true">
        <span>{'Papers per year'}</span>
        <span className="ayc-legend">{legend}</span>
      </div>
      <div className="ayc-chart" data-guide={guideIndex === null ? undefined : ''} data-travel={pointed.travel || undefined}>
        <div className="ayc-axis" aria-hidden="true">
          <span className="ayc-axis-width">{top}</span>
          {ticks.map(tick => (
            <span key={tick} className={`ayc-tick${guideIndex !== null && drawnValue !== null && Math.abs(tick - drawnValue) / top < READING_CLEARANCE ? ' is-covered' : ''}`} style={{ '--v': tick / top }}>{tick}</span>
          ))}
          <span className="ayc-reading" style={{ '--v': (drawnValue ?? 0) / top }}><b>{drawnValue}</b></span>
        </div>
        <div className="ayc-plot" aria-hidden="true">
          {ticks.map(tick => <i key={tick} className={tick === 0 ? 'ayc-rule ayc-rule--base' : 'ayc-rule'} style={{ '--v': tick / top }} />)}
          <i className="ayc-guide" style={{ '--v': (drawnValue ?? 0) / top }} />
        </div>
        <div
          className="ayc-columns"
          role="group"
          aria-label={'Filter the papers by year'}
          onPointerDown={() => setByKeyboard(false)}
          onPointerOver={(event) => {
            // The gap between two columns is this element itself: the guide
            // stays on the bar it left until the pointer reaches the next.
            if (event.target === event.currentTarget) return;
            setByKeyboard(false);
            point(columnIndex(event.target));
          }}
          onPointerLeave={() => point(null)}
          onBlur={(event) => {
            // Leaving the chart restores smooth transitions for subsequent pointer controls
            // outside the chart (such as clearing the year filter chip).
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setByKeyboard(false);
            }
          }}
        >
          {years.map((year, i) => {
            const value = values[i];
            const running = year === currentYear;
            if (value === null) {
              return (
                <span key={year} className="ayc-column is-unknown" aria-hidden="true">
                  <span className="ayc-track"><span className="ayc-unknown">{'–'}</span></span>
                  <span className="ayc-year">{year}</span>
                </span>
              );
            }
            return (
              <button
                key={year}
                ref={(node) => { columns.current[i] = node; }}
                type="button"
                className={`ayc-column${running ? ' is-running' : ''}`}
                style={{ '--i': i }}
                data-index={i}
                tabIndex={i === tabStop ? 0 : -1}
                aria-pressed={i === selectedIndex}
                aria-disabled={value === 0 || undefined}
                aria-label={`${year}, ${value} ${value === 1 ? 'paper' : 'papers'}${running ? ' so far' : ''}`}
                onClick={(event) => {
                  if (value === 0) return;
                  setByKeyboard(event.detail === 0);
                  onSelectYear(i === selectedIndex ? null : year, event.detail === 0);
                }}
                onKeyDown={onKeyDown}
                onFocus={(event) => {
                  if (value > 0) setFocused(i);
                  if (event.target.matches(':focus-visible')) {
                    setByKeyboard(true);
                    point(i);
                  }
                }}
                onBlur={() => setPointed(previous => (previous.index === i ? { index: null, travel: rest !== null, last: rest ?? i } : previous))}
              >
                <span className="ayc-track"><span className="ayc-bar" style={{ '--v': value / top }} /></span>
                <span className="ayc-year">{year}</span>
              </button>
            );
          })}
        </div>
      </div>
    </figure>
  );
}
