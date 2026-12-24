// The author page's "Papers per year" chart: which years it draws and how its
// count axis is cut.

type YearCount = { year: number; works_count: number };

const ACTIVITY_YEARS = 10;

/**
 * The last ten years of an author's output, from OpenAlex's per-year counts,
 * ending this year, always as ten slots so a short career draws its bars at
 * the size a long one does. Inside the span OpenAlex reports, a missing year
 * is a year with none; before its earliest year nothing is known, so that
 * slot's value is `null` rather than a zero.
 */
export function activityYears(counts: YearCount[], currentYear: number) {
  const byYear = new Map(counts.map(count => [count.year, count.works_count]));
  const firstSlot = currentYear - ACTIVITY_YEARS + 1;
  const firstKnown = Math.max(firstSlot, Math.min(...counts.map(count => count.year)));
  const years = Array.from({ length: ACTIVITY_YEARS }, (_, i) => firstSlot + i);
  const values = years.map(year => (year < firstKnown ? null : byYear.get(year) ?? 0));
  return { years, values, firstKnown };
}

/**
 * The count axis for a chart whose tallest bar is `max`: whole-number ticks
 * from zero in a step of 1, 2, 2.5 or 5 times a power of ten, the smallest
 * that reaches `max` in four intervals or fewer. The last tick is the top of
 * the plot, so every bar is drawn against it.
 */
export function activityAxis(max: number) {
  const reach = Math.max(1, Math.ceil(max));
  let step = 1;
  for (let power = 1; ; power *= 10) {
    const fit = [1, 2, 2.5, 5].map(unit => unit * power).find(size => Number.isInteger(size) && reach <= size * 4);
    if (fit) { step = fit; break; }
  }
  const intervals = Math.ceil(reach / step);
  return { top: step * intervals, ticks: Array.from({ length: intervals + 1 }, (_, i) => i * step) };
}
