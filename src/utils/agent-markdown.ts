import type { AgentLink } from './agent-links.ts';
import { readAgentLink } from './agent-links.ts';

// The Markdown an agent answers in, read into a small tree the panel draws
// with React elements. Nothing in the text becomes markup: raw HTML stays
// text, an image is its alternative text, and a link is kept only when
// `readAgentLink` accepts its address. The app has no Markdown dependency, and
// this covers what an answer uses: paragraphs, headings, lists, emphasis,
// inline code, code blocks and links.

export type MarkdownInline =
  | { t: 'text'; text: string }
  | { t: 'pending'; text: string }
  | { t: 'strong' | 'em'; children: MarkdownInline[] }
  | { t: 'code'; text: string }
  | { t: 'link'; link: AgentLink; children: MarkdownInline[] };

export type MarkdownBlock =
  | { t: 'p'; children: MarkdownInline[] }
  | { t: 'heading'; level: number; children: MarkdownInline[] }
  | { t: 'list'; ordered: boolean; start: number; items: MarkdownBlock[][] }
  | { t: 'code'; text: string };

// Bounds on untrusted text: how deep spans and lists nest, and how far a span's end is looked for.
const MAX_DEPTH = 6;
const SPAN_REACH = 4000;

const ESCAPABLE = '\\`*_{}[]()<>#+-.!|$~';
const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isSpace = (char: string | undefined) => char === undefined || /\s/.test(char);

/** The index after the bracket closing the one at `open`, counting nested pairs, or -1. */
function closingBracket(text: string, open: number, left: string, right: string) {
  let depth = 0;
  const end = Math.min(text.length, open + SPAN_REACH);
  if (!text.slice(open + 1, end).includes(right)) return -1;
  for (let index = open; index < end; index += 1) {
    const char = text[index];
    if (char === '\\') index += 1;
    else if (char === left) depth += 1;
    else if (char === right) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** A formula span starting at `start` (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`): its end, or -1. KaTeX reads it later. */
function mathEnd(text: string, start: number) {
  const pairs: Array<[string, string]> = [['$$', '$$'], ['\\(', '\\)'], ['\\[', '\\]'], ['$', '$']];
  for (const [open, close] of pairs) {
    if (!text.startsWith(open, start)) continue;
    const from = start + open.length;
    if (open === '$' && (isSpace(text[from]) || /\d/.test(text[start - 1] ?? ''))) return -1;
    const end = text.indexOf(close, from);
    if (end === -1 || end === from || end - start > SPAN_REACH) return -1;
    if (open === '$' && (isSpace(text[end - 1]) || /\d/.test(text[end + 1] ?? '') || text.slice(from, end).includes('\n\n'))) return -1;
    return end + close.length;
  }
  return -1;
}

/**
 * Where the emphasis opened before `from` closes, or -1. A closing mark
 * follows a word, not a space; a single mark is not half of a double one.
 */
function emphasisEnd(text: string, from: number, mark: string) {
  const char = mark[0];
  let at = text.indexOf(char, from + 1);
  while (at !== -1 && at - from <= SPAN_REACH) {
    let run = 1;
    while (text[at + run] === char) run += 1;
    const fits = mark.length === 2 ? run >= 2 : run % 2 === 1;
    if (fits && !isSpace(text[at - 1]) && (char === '*' || !isWordChar(text[at + run]))) return at + run - mark.length;
    at = text.indexOf(char, at + run);
  }
  return -1;
}

function link(children: MarkdownInline[], address: string): MarkdownInline[] {
  const target = readAgentLink(address);
  return target ? [{ t: 'link', link: target, children }] : children;
}

/** The address inside a link's parentheses, without `<>` or a title. */
function linkAddress(inside: string) {
  const trimmed = inside.trim();
  if (trimmed.startsWith('<')) return trimmed.slice(1, trimmed.indexOf('>') === -1 ? undefined : trimmed.indexOf('>'));
  return trimmed.split(/\s/, 1)[0];
}

// Keep the raw final line while streaming. Block parsing trims spaces which
// otherwise tell us whether the last bare address is complete.
function parseInlines(text: string, depth = 0, streamingLine?: string): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  let plain = '';
  const flush = () => {
    if (plain) out.push({ t: 'text', text: plain });
    plain = '';
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index];

    if (char === '\\' && text[index + 1] !== '(' && text[index + 1] !== '[' && ESCAPABLE.includes(text[index + 1] ?? ' ')) {
      plain += text[index + 1];
      index += 2;
      continue;
    }

    if (char === '$' || char === '\\') {
      const end = mathEnd(text, index);
      if (end !== -1) {
        plain += text.slice(index, end);
        index = end;
        continue;
      }
    }

    if (char === '`') {
      const fence = /^`+/.exec(text.slice(index))![0];
      const close = text.indexOf(fence, index + fence.length);
      if (close !== -1 && close - index <= SPAN_REACH) {
        flush();
        out.push({ t: 'code', text: text.slice(index + fence.length, close).replace(/^ (.*) $/s, '$1') });
        index = close + fence.length;
        continue;
      }
    }

    const image = char === '!' && text[index + 1] === '[';
    if (char === '[' || image) {
      const open = image ? index + 1 : index;
      const close = closingBracket(text, open, '[', ']');
      const paren = close !== -1 && text[close + 1] === '(' ? closingBracket(text, close + 1, '(', ')') : -1;
      // Keep the address of an unfinished link out of bare URL detection. A
      // partial id may already be a valid link, but to a different document.
      if (streamingLine !== undefined && paren === -1 && close !== -1 && text[close + 1] === '(' && text.length - close < SPAN_REACH) {
        flush();
        out.push({ t: image ? 'text' : 'pending', text: text.slice(open + 1, close) });
        break;
      }
      if (paren !== -1) {
        const label = text.slice(open + 1, close);
        if (image) plain += label;
        else {
          flush();
          const children = depth < MAX_DEPTH ? parseInlines(label, depth + 1) : [{ t: 'text' as const, text: label }];
          out.push(...link(children, linkAddress(text.slice(close + 2, paren))));
        }
        index = paren + 1;
        continue;
      }
    }

    const bare = (char === 'h' && (index === 0 || /[\s(]/.test(text[index - 1]))) || char === '<' ? /^<?(https?:\/\/[^\s<>]+)>?/.exec(text.slice(index, index + SPAN_REACH)) : null;
    if (bare && (char === 'h' || bare[0].endsWith('>'))) {
      if (char === 'h' && index + bare[1].length === text.length && streamingLine?.endsWith(bare[1])) {
        flush();
        out.push({ t: 'pending', text: bare[1] });
        break;
      }
      const address = char === 'h' ? bare[1].replace(/[.,;:!?'")\]]+$/, '') : bare[1];
      const target = readAgentLink(address);
      if (target) {
        flush();
        out.push({ t: 'link', link: target, children: [{ t: 'text', text: address }] });
        index += char === 'h' ? address.length : bare[0].length;
        continue;
      }
    }

    if ((char === '*' || char === '_') && depth < MAX_DEPTH) {
      const mark = text[index + 1] === char ? char + char : char;
      const from = index + mark.length;
      // An underscore inside a word is part of the word (`find_similar_papers`).
      const opens = !isSpace(text[from]) && (char === '*' || !isWordChar(text[index - 1]));
      const close = opens ? emphasisEnd(text, from, mark) : -1;
      if (close !== -1) {
        flush();
        out.push({ t: mark.length === 2 ? 'strong' : 'em', children: parseInlines(text.slice(from, close), depth + 1) });
        index = close + mark.length;
        continue;
      }
      plain += mark;
      index = from;
      continue;
    }

    plain += char;
    index += 1;
  }
  flush();
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;

function parseBlocks(lines: string[], depth: number, streaming: boolean): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      index += 1;
      // An unclosed block runs to the end: while an answer streams, its code shows as code.
      while (index < lines.length && !(lines[index].trimStart().startsWith(fence[1]) && !lines[index].trim().replaceAll(fence[1][0], ''))) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push({ t: 'code', text: body.join('\n') });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const streamingLine = streaming && index === lines.length - 1 ? line : undefined;
      blocks.push({ t: 'heading', level: heading[1].length, children: parseInlines(heading[2], 0, streamingLine) });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      index += 1;
      continue;
    }

    const first = ITEM.exec(line);
    if (first && depth < MAX_DEPTH) {
      const ordered = /\d/.test(first[2]);
      const items: MarkdownBlock[][] = [];
      while (index < lines.length) {
        const item = ITEM.exec(lines[index]);
        if (!item || /\d/.test(item[2]) !== ordered || RULE.test(lines[index])) break;
        const indent = item[1].length + item[2].length + Math.max(1, Math.min(item[3].length, 4));
        const body = [item[4]];
        index += 1;
        // The item keeps the lines indented under it, and blank lines between them.
        while (index < lines.length) {
          const next = lines[index];
          const blank = !next.trim();
          if (blank && !(lines[index + 1] ?? '').startsWith(' '.repeat(Math.min(indent, 2)))) break;
          if (!blank && !next.startsWith(' '.repeat(Math.min(indent, 2)))) break;
          body.push(blank ? '' : next.slice(Math.min(indent, next.length - next.trimStart().length)));
          index += 1;
        }
        items.push(parseBlocks(body, depth + 1, streaming && index === lines.length));
        while (index < lines.length && !lines[index].trim() && ITEM.test(lines[index + 1] ?? '')) index += 1;
      }
      blocks.push({ t: 'list', ordered, start: ordered ? Number.parseInt(first[2], 10) : 1, items });
      continue;
    }

    const paragraph = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !FENCE.test(lines[index]) && !HEADING.test(lines[index]) && !ITEM.test(lines[index]) && !RULE.test(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    const streamingLine = streaming && index === lines.length ? lines[index - 1] : undefined;
    blocks.push({ t: 'p', children: parseInlines(paragraph.join('\n'), 0, streamingLine) });
  }
  return blocks;
}

/** The blocks of an answer written in Markdown. */
export function parseAgentMarkdown(text: string, streaming = false): MarkdownBlock[] {
  return parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'), 0, streaming);
}

/** The words of a run of inline content, for an accessible name. */
export function inlineText(children: MarkdownInline[]): string {
  return children.map(item => ('text' in item ? item.text : inlineText(item.children))).join('');
}
