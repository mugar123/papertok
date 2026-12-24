import type { EditorReaderVersionUnit } from '../models/latex-editor.ts';
import type { PlanPassagesBy } from './reader-passages.ts';

/** Prepare the Reader's copy before any placement, duplicate, or replay reading of a unit. */
export function rewriteUnitLayout(units: EditorReaderVersionUnit[], { macros, opaque }: PlanPassagesBy) {
  if (!macros || !opaque) return units;
  const defined = new Set([...Object.keys(macros), ...opaque]);
  // TeX can read these characters as other ones, so the written commands are not known.
  if (units.some(unit => /\^\^|\\(?:ExplSyntaxOn|catcode)/.test(unit.oldText + (unit.newText ?? '')))) return units;

  function rewrite(source: string, before: string) {
    if (!/\\(?:mbox|FloatBarrier)|\{\\/.test(source)) return source;
    const boxes = !defined.has('mbox') && !/[$%]|\\(?:[([]|begin|verb)/.test(source);
    const tokens = /\\(?:[A-Za-z@]+|[^])|%[^\r\n]*|[{}]/g;
    // Consume one line break only when non-blank content follows on the next line; a blank line is `\par`.
    const size = /\\(tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE|huge|Huge)(?![A-Za-z@])[ \t]*(?:(?:\r\n|[\r\n])[ \t]*(?=[^\r\n \t]))?/y;
    const heading = /[ \t\r\n]*(?=\\(?:section|subsection|subsubsection|paragraph)(?![A-Za-z@]))/y;
    // Both ends are a letter or digit: a hyphen at an edge would join the hyphens beside the box into another dash.
    const identifier = /\{([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)\}/y;
    let depth = 0;
    let previousEnd = 0;
    let copied = 0;
    let result = '';
    for (let token = tokens.exec(source); token; token = tokens.exec(source)) {
      let replacement: string | undefined;
      if (token[0] === '{') {
        depth++;
        size.lastIndex = tokens.lastIndex;
        for (let next = size.exec(source); next && !defined.has(next[1]); next = size.exec(source)) {
          tokens.lastIndex = size.lastIndex;
          replacement = '{';
        }
      } else if (token[0] === '}') {
        depth--;
      } else if (token[0] === '\\FloatBarrier' && !defined.has('FloatBarrier')
        // After a blank line nothing written before it is still waiting for an argument.
        && /(?:\r\n|[\r\n])[ \t]*(?:\r\n|[\r\n])[ \t\r\n]*$/.test(before + source.slice(0, token.index))) {
        heading.lastIndex = tokens.lastIndex;
        if (heading.test(source)) {
          tokens.lastIndex = heading.lastIndex;
          replacement = '';
        }
      } else if (token[0] === '\\mbox' && depth === 0 && boxes
        && /[\p{L}\p{Nd},.;:)][ \t\r\n]+$/u.test(source.slice(previousEnd, token.index))) {
        identifier.lastIndex = tokens.lastIndex;
        const argument = identifier.exec(source);
        if (argument) {
          tokens.lastIndex = identifier.lastIndex;
          replacement = argument[1];
        }
      }
      if (replacement !== undefined) {
        result += source.slice(copied, token.index) + replacement;
        copied = tokens.lastIndex;
      }
      previousEnd = tokens.lastIndex;
    }
    return copied ? result + source.slice(copied) : source;
  }

  return units.map((unit, index) => {
    const previous = units[index - 1];
    return { ...unit, oldText: rewrite(unit.oldText, previous?.oldText ?? ''),
      ...(unit.newText === undefined ? {} : { newText: rewrite(unit.newText, previous?.newText ?? previous?.oldText ?? '') }) };
  });
}
