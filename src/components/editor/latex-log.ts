/** An error TeX reported, with where it happened when the log says. */
export type LatexLogError = { message: string; path?: string; line?: number };

const FILE_LINE_ERROR = /^(?:\.\/)?([^\s:][^:]*\.(?:tex|sty|cls|bib|ltx|dtx)):(\d+):\s*(.+)$/;
const ERROR = /^!\s*(.+)$/;
const ERROR_LINE = /^l\.(\d+)\b/;

/**
 * The errors in a TeX log, in the order TeX met them. It reads both styles of log: `-file-line-error`
 * lines (`./sections/intro.tex:12: Undefined control sequence.`) and classic `! message` blocks,
 * whose `l.12` line gives the line but not the file. A message seen twice in a row is kept once.
 */
export function latexLogErrors(log: string): LatexLogError[] {
  const errors: LatexLogError[] = [];
  const lines = log.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const text = lines[index];
    const located = FILE_LINE_ERROR.exec(text);
    if (located) {
      errors.push({ message: located[3].trim(), path: located[1], line: Number(located[2]) });
      continue;
    }
    const classic = ERROR.exec(text);
    if (!classic) continue;
    let line: number | undefined;
    for (let next = index + 1; next < Math.min(lines.length, index + 12); next++) {
      const at = ERROR_LINE.exec(lines[next]);
      if (at) { line = Number(at[1]); break; }
      if (ERROR.test(lines[next])) break;
    }
    const previous = errors.at(-1);
    // A file-line-error log repeats each error as a `!` block too.
    if (previous && previous.message === classic[1].trim() && (line === undefined || previous.line === line)) continue;
    errors.push({ message: classic[1].trim(), ...(line !== undefined ? { line } : {}) });
  }
  return errors;
}
