/*
 * Adapted from Lattice (https://github.com/lattice-writer/lattice, src/editor/latex/latex-environments.ts at commit f57fe50),
 * Copyright 2026 Leonardo and the Lattice contributors, licensed under the
 * Apache License 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
 * Changed for PaperTok: quote style, import paths, and only the parts the editor uses.
 */
import type { Text } from '@codemirror/state';
import { uncommented } from './latex-language.ts';

/** Lists whose body a closed `\\begin` seeds with a first `\\item`. */
const LIST_ENVIRONMENT = /^(?:itemize|enumerate|description)\*?$/;

const BEGIN_OR_END = /\\(begin|end)\{([A-Za-z*][A-Za-z0-9*]*)\}/g;

type EnvironmentEvent = { from: number; to: number; kind: 'begin' | 'end'; name: string };

function environmentEvents(text: string): EnvironmentEvent[] {
  return [...text.matchAll(BEGIN_OR_END)].map((match) => ({
    kind: match[1] as EnvironmentEvent['kind'],
    name: match[2],
    from: match.index,
    to: match.index + match[0].length,
  }));
}

/**
 * The body line and `\\end{…}` to add after a just-completed `\\begin{…}` that
 * ends `textBeforeCursor`, with the caret on the body line; `indent` is the
 * `\\begin` line's own indentation. A list's body line starts its first
 * `\\item`. Nothing is added unless `doc`, ignoring `%` comments, has more
 * `\\begin{…}` than `\\end{…}` of that name.
 */
export function beginEnvironmentClose(
  textBeforeCursor: string,
  doc: Text,
  indent = '',
): { insert: string; cursorOffset: number } | null {
  const name = /\\begin\{([A-Za-z*][A-Za-z0-9*]*)\}$/.exec(textBeforeCursor)?.[1];
  if (!name || !isUnbalanced(name, doc)) return null;
  const body = LIST_ENVIRONMENT.test(name) ? '\\item ' : '';
  return { insert: `\n${indent}  ${body}\n${indent}\\end{${name}}`, cursorOffset: 3 + indent.length + body.length };
}

function isUnbalanced(name: string, doc: Text): boolean {
  let open = 0;
  for (const line of doc.iterLines()) {
    if (!line.includes(name)) continue;
    for (const event of environmentEvents(uncommented(line))) {
      if (event.name === name) open += event.kind === 'begin' ? 1 : -1;
    }
  }
  return open > 0;
}
