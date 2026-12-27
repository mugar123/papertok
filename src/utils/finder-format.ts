/** A folder with the home directory as `~`, the way Terminal and Finder's Go menu write it. */
export const homeShort = (path: string) => path.replace(/^\/Users\/[^/]+(?=\/|$)/, '~');

/** Bytes as Finder counts them, in powers of 1000: `812 KB`, `2.4 MB`. */
export function finderSize(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
