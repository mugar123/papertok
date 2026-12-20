// Requires documentation impact, verification and review evidence in the
// description (.github/pull_request_template.md). Runs from
// the base commit (.github/workflows/pr-body.yml), so a pull request cannot
// change the checker that judges it (it can edit the workflow itself).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REQUIRED_SECTIONS = ['Documentation', 'Verification', 'Review'];

type Line = { text: string; code: boolean };

// An item's text starts one column after its marker when the marker ends the
// line (the text starts on the next line), or when 5 or more spaces follow it
// (the rest of the line is indented code).
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?=\S)| (?= {4,}\S)|[ \t]*$)/;
// `- - -` and `* * *` are thematic breaks, not list items.
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BLOCK_START = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])(?: |$)|#{1,6}(?:\s|$)|`{3,}[^`]*$|~{3}|>)/;

// Marks the lines of fenced code blocks, so that the headings and deploy
// statements of an example are not read as the description's own. A list item
// can open a fence on its marker line (`- ```md`). The fence's lines, closing
// fence included, are then indented to the item's text, and a line indented
// less ends the item and the fence, as GitHub renders it.
function markFencedCode(lines: string[]): Line[] {
  const scanner = blockScanner(0, { overflow: false });
  return lines.map(text => ({ text, code: scanner.line(text) }));
}

type BlockScanner = {
  line: (text: string) => boolean; // Scans the next line; true when it is fenced code.
  continuable: () => boolean; // Whether the lines so far end in text that a lazy line continues.
};

// Block quotes nested deeper than this, or more list markers than this in a row
// on one line, make the rest of the body count as code: refusing such a body is
// safer than guessing how GitHub renders it.
const MAX_NESTING = 32;

function blockScanner(nesting: number, limit: { overflow: boolean }): BlockScanner {
  const items: number[] = []; // Text columns of the open list items, innermost last.
  let fence: { marker: string; column: number } | null = null;
  // Whether the previous line is paragraph text, and how many items held it.
  let paragraph = false;
  let paragraphDepth = 0;
  // Whether the previous line is in a block quote, or continues one lazily.
  let quoted = false;
  // The open block quote: a scanner fed its content with the `>` stripped, and
  // how many items held it.
  let quote: { content: BlockScanner | null; items: number } | null = null;
  // Whether the innermost item was opened by a bare marker on the previous line.
  let emptyItem = false;
  const quoteContinuable = () => quote?.content?.continuable() ?? true;
  // Whether the line starts a block in the deepest item it is indented enough
  // for. Indented 4 or more spaces past that item's text, it starts none.
  const startsBlock = (text: string, indent: number) => {
    const rest = text.slice(items.findLast(column => column <= indent) ?? 0);
    return BLOCK_START.test(rest) || THEMATIC_BREAK.test(rest);
  };
  const line = (text: string) => {
    if (limit.overflow) return true;
    const indent = text.search(/\S|$/);
    const empty = indent === text.length;
    // An item can start with at most one blank line.
    if (emptyItem && empty) items.pop();
    emptyItem = false;
    if (fence && !empty && indent < fence.column) fence = null;
    if (fence) {
      const run = /^ {0,3}(`+|~+)[ \t]*$/.exec(text.slice(fence.column))?.[1];
      if (run?.[0] === fence.marker[0] && run.length >= fence.marker.length) fence = null;
      paragraph = false;
      quoted = false;
      quote = null;
      return true;
    }
    // Text after a quote's paragraph continues it lazily, inside every item that
    // holds the quote, whatever its indentation. A lazy line adds no block
    // syntax to the quote, so it is not fed to the quote's scanner.
    if (!empty && quoted && quoteContinuable() && !startsBlock(text, indent)) {
      paragraph = false;
      return false;
    }
    // Only paragraph text continues lazily in an item it is indented less than.
    // Any other line closes that item.
    if (!empty && (!paragraph || startsBlock(text, indent))) {
      while (items.length && (items.at(-1) ?? 0) > indent) items.pop();
    }
    let column = items.at(-1) ?? 0;
    const lazy = paragraph && indent < column;
    let rest = lazy ? '' : text.slice(column);
    const depth = items.length;
    // Under paragraph text in the same item, a line can interrupt the paragraph.
    // A `===` line underlines a heading instead.
    const interrupts = paragraph && depth >= paragraphDepth;
    let underline = interrupts && /^ {0,3}=+[ \t]*$/.test(rest);
    for (let marker = LIST_MARKER.exec(rest), n = 0; marker && !THEMATIC_BREAK.test(rest); marker = LIST_MARKER.exec(rest)) {
      const bare = marker[0].length === rest.length;
      // An empty item cannot interrupt the paragraph (a bare `-` underlines a
      // heading instead), and an ordered list must start at 1. A marker that
      // closed the paragraph's item starts a new item.
      if (interrupts && items.length === depth) {
        if (bare) {
          underline = rest.trimStart().startsWith('-');
          break;
        }
        const start = /^ *(\d+)/.exec(rest)?.[1];
        if (start && Number(start) !== 1) break;
      }
      if (++n > MAX_NESTING) {
        limit.overflow = true;
        break;
      }
      column += bare ? marker[0].trimEnd().length + 1 : marker[0].length;
      items.push(column);
      emptyItem = bare;
      rest = rest.slice(marker[0].length);
    }
    const opener = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(rest)?.[1];
    if (opener) fence = { marker: opener, column };
    const plain = !empty && !opener && rest.trim() !== '' && !THEMATIC_BREAK.test(rest) && !/^ {0,3}#{1,6}(?:\s|$)/.test(rest);
    // Block quote lines are not paragraph text here: a next line that does not
    // continue the quote lazily (see above) closes the items it is indented less
    // than, and no marker or underline interrupts them. Text continues a quote
    // lazily only when the quote's content ends in paragraph text; after a
    // quoted fence, indented code or an empty `>` line, it starts a paragraph.
    const quoteLine = /^ {0,3}>/.test(rest);
    if (quoteLine) {
      // A quote line after an unquoted line, or in another item, opens a new quote.
      if (!quoted || !quote || items.length !== depth || depth !== quote.items) {
        if (nesting >= MAX_NESTING) limit.overflow = true;
        quote = { content: nesting < MAX_NESTING ? blockScanner(nesting + 1, limit) : null, items: items.length };
      }
      quote.content?.line(rest.replace(/^ {0,3}> ?/, ''));
    } else quote = null;
    quoted = quoteLine;
    // A line indented 4 spaces continues a paragraph, but cannot start one. A
    // line that opens an item starts a new block, so it continues no paragraph.
    paragraph = !empty && !quoted && !underline && (lazy || (plain && ((paragraph && items.length === depth) || !/^ {4}/.test(rest))));
    paragraphDepth = items.length;
    return Boolean(opener) || limit.overflow;
  };
  return { line, continuable: () => paragraph || (quoted && quoteContinuable()) };
}

// Tabs advance to the next multiple of 4 columns, as GitHub reads block structure.
function expandTabs(text: string) {
  let added = 0;
  return text.replace(/\t/g, (_tab: string, offset: number) => {
    const width = 4 - ((offset + added) % 4);
    added += width - 1;
    return ' '.repeat(width);
  });
}

function sectionLines(body: string, heading: string) {
  // GitHub hides an HTML comment, and an unclosed one hides the rest of the body.
  const lines = markFencedCode(body.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/).map(expandTabs));
  const start = lines.findIndex(({ text, code }) =>
    !code && !/^ {4}/.test(text) && text.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start === -1) return null;
  const end = lines.findIndex(({ text, code }, index) => index > start && !code && /^ {0,3}#{1,2}\s/.test(text));
  return lines.slice(start + 1, end === -1 ? undefined : end)
    // An empty table row or the table's header and separator say nothing.
    .filter(({ text }) => !/^\s*\|[\s|:-]*\|\s*$/.test(text) && !/^\s*\|\s*Check or interaction\s*\|/.test(text));
}

function sectionText(body: string, heading: string) {
  return sectionLines(body, heading)?.map(({ text }) => text).join('\n').trim() ?? null;
}

export function prBodyProblems(body: string, changedFiles: string[] = []) {
  const problems = REQUIRED_SECTIONS.flatMap((heading) => {
    const text = sectionText(body, heading);
    if (text === null) return [`The description has no "## ${heading}" section.`];
    if (heading === 'Documentation') {
      if (!text || !/^(?:Updated|Not needed):[\t ]*\S/m.test(text)) {
        return ['"## Documentation" must state "Updated: <documents and changes>" or "Not needed: <reason>". See ARCHITECTURE.md for documentation owners.'];
      }
    } else if (!text) return [`"## ${heading}" is empty. State what was actually run or done, not what was planned.`];
    return [];
  });
  // A statement in a code example is not one.
  const production = (sectionLines(body, 'Production') ?? []).filter(({ code }) => !code).map(({ text }) => text);
  for (const [file, change] of [['firestore.rules', 'rules'], ['firestore.indexes.json', 'indexes']]) {
    const instruction = `Deploy Firestore ${change} before the web merge.`;
    if (changedFiles.includes(file) && !production.some(line =>
      !/^ {4}/.test(line) && line.trim().replace(/^(?:[-+*]|\d{1,9}[.)]) {1,4}(?=\S)/, '').toLowerCase() === instruction.toLowerCase())) {
      problems.push(`Changes to ${file} require this line in "## Production": ${instruction}`);
    }
  }
  return problems;
}

function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8')) as {
    pull_request?: { body?: string | null };
  };
  const pages = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { filename: string; previous_filename?: string }[][];
  const files = pages.flat().flatMap(({ filename, previous_filename }) =>
    previous_filename ? [filename, previous_filename] : [filename]);
  const problems = prBodyProblems(event.pull_request?.body ?? '', files);
  for (const problem of problems) console.log(`::error title=Pull request description::${problem}`);
  if (problems.length) process.exitCode = 1;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
