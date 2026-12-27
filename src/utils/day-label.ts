const DAY = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/** A calendar day in the reader's own time zone, to tell two moments of one day from two days. */
export const dayKey = (at: Date) => `${at.getFullYear()}-${at.getMonth()}-${at.getDate()}`;

/** A day as a heading over what happened on it: Today and Yesterday by name, then the date. */
export function dayLabel(at: Date | null, now: number) {
  if (!at) return 'Unknown date';
  const today = new Date(now);
  if (dayKey(at) === dayKey(today)) return 'Today';
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  return dayKey(at) === dayKey(yesterday) ? 'Yesterday' : DAY.format(at);
}
