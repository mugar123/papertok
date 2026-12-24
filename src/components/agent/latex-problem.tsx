import { latexLogErrors } from '../editor/latex-log.ts';

interface Problem {
  words: string;
  line?: number;
  path?: string;
  /** The source TeX stopped at, up to and from the place it stopped. */
  before: string;
  culprit: string;
  after: string;
  more: number;
}

/** The commonest TeX errors in plain words. Any other keeps TeX's own. */
function inWords(message: string, command: string) {
  if (/^Undefined control sequence/.test(message)) return command ? `${command} is not a known command.` : 'A command here is not known.';
  if (/^Missing \$ inserted/.test(message)) return 'A formula is missing its $.';
  if (/^Missing [{}] inserted/.test(message) || /^Extra \}/.test(message)) return 'A brace is missing or left over.';
  const environment = /^LaTeX Error: Environment (\S+) undefined/.exec(message);
  if (environment) return `The ${environment[1]} environment is not defined.`;
  const file = /^LaTeX Error: File [`'](.+?)' not found/.exec(message);
  if (file) return `${file[1]} was not found.`;
  return message.replace(/^(?:LaTeX|Package \S+) Error:\s*/, '');
}

function latexProblem(detail: string): Problem | null {
  // compile.rs (`tex_error`) sends the error and its source line joined in one.
  const log = detail.replace(/\s+(l\.\d+\s)/, '\n$1');
  const errors = latexLogErrors(log);
  const first = errors[0];
  if (!first) return null;
  // TeX breaks the source line where it stopped: `l.214 …up to here`, then the rest below it.
  const lines = log.split(/\r?\n/);
  const at = lines.findIndex(line => /^l\.\d+\b/.test(line));
  const head = at < 0 ? '' : lines[at].replace(/^l\.\d+\s?/, '').replace(/^\.\.\./, '…').trimEnd();
  const after = at < 0 || !/^\s{3,}/.test(lines[at + 1] ?? '') ? '' : lines[at + 1].trim();
  const culprit = /(\\(?:[A-Za-z@]+|.)|\S+)$/.exec(head)?.[0] ?? '';
  const command = culprit.startsWith('\\') ? culprit : '';
  return { words: inWords(first.message, command), line: first.line, path: first.path, before: head.slice(0, head.length - culprit.length), culprit, after, more: errors.length - 1 };
}

/** What stopped LaTeX: the reason in words, then the line it stopped at with the place marked. */
export function LatexProblem({ log }: { log: string }) {
  const problem = latexProblem(log);
  if (!problem) return <pre className="ag-tex" tabIndex={0} role="region" aria-label="LaTeX error">{log.trim().split('\n').slice(-4).join('\n')}</pre>;
  const { words, line, path, before, culprit, after, more } = problem;
  const place = [path, line !== undefined && (path ? `line ${line}` : `Line ${line}`)].filter(Boolean).join(', ');
  return (
    <figure className="ag-tex-problem">
      <figcaption><span>{words}</span>{place && <span className="ag-tex-place">{place}</span>}</figcaption>
      {culprit && <pre className="ag-tex">{before}<mark>{culprit}</mark>{after}</pre>}
      {more > 0 && <p>{more === 1 ? '1 more error' : `${more} more errors`} after this one.</p>}
    </figure>
  );
}
