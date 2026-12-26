import { safeCatalogUrl, safeExternalUrl } from './external-url.ts';
import type { Block, Cell, FigureImage, FigureInset, FullText, Inline, Note, Reference } from './full-text.ts';
import { abstractPassage, bodyPassage, insetSource, MAX_FIGURE_INSETS, PICTURE_SIDE, plainText, sanitizeMathMl, sanitizeSvgDataUrl } from './full-text.ts';
import { HIGHLIGHT_COLORS, type HighlightColor } from '../services/user-highlight-service.ts';
import { readerAssetUrl } from './reader-assets.ts';
import type { ReaderVersion } from './reader-version.ts';
import { versionAttribution } from './reader-version-latex.ts';

/**
 * Reserved virtual path for the open paper's structured Reader text.
 * Matches `src-tauri/src/agent/reader-units.rs` (`PATH`) and `src-tauri/src/editor/reader.rs` (`READER_NATIVE_ROOT`).
 */
export const READER_NATIVE_PATH = 'papertok-reader-text';

export function isReaderNativeVersion(version: Pick<ReaderVersion, 'expectedRootFile'>): boolean {
  return version.expectedRootFile === READER_NATIVE_PATH;
}

/** Whether `doc` contains any `pdf-only` placeholder blocks (including nested list item blocks). */
export function hasPdfOnlyBlocks(doc: FullText): boolean {
  const has = (block: Block): boolean => block.t === 'pdf-only'
    || (block.t === 'list' && Boolean(block.itemBlocks?.some(group => group.some(has))));
  return doc.abstract.some(has) || doc.body.some(has);
}

export type ReaderInlineToken =
  | { kind: 'break'; node: Extract<Inline, { t: 'break' }> }
  | { kind: 'math'; node: Extract<Inline, { t: 'math' }> }
  | { kind: 'formula-image'; node: Extract<Inline, { t: 'formula-image' }> }
  | { kind: 'ref'; node: Extract<Inline, { t: 'ref' }> }
  | { kind: 'footnote'; node: { t: 'sup'; children: Inline[] } }
  | { kind: 'link'; node: Extract<Inline, { t: 'link' }> };

export interface SerializedReaderUnit {
  id: string;
  text: string;
  tokens: Map<string, ReaderInlineToken>;
}

export interface ReaderNativeSnapshot {
  /** Canonical `<<<id>>>\n<body>` representation sent to the agent turn. */
  content: string;
  units: SerializedReaderUnit[];
  byId: Map<string, SerializedReaderUnit>;
}

const TOKEN_OPEN = '⟪';
const TOKEN_CLOSE = '⟫';
const HAS_LETTERS = /\p{L}/u;
const RAW_URL_TEXT = /^(?:https?:\/\/|doi:|10\.\d{4,9}\/|arxiv:|www\.|github\.com\/)/i;
const UNIT_HEADER_RE = /^<<<([A-Za-z0-9:_-]{1,64})>>>$/;
const TOKEN_RE = /^⟪([MRLIB]\d{1,8})⟫/;
const BREAK_TOKEN_RE = /(⟪B\d{1,8}⟫)/g;
const INLINE_TOKEN_RE = /⟪[MRLIB]\d{1,8}⟫/g;
const BRACKET_TOKEN_RE = /^\[((?:[^\]\\]|\\.)+)\]\((⟪[RL]\d{1,8}⟫)\)/;
const MARKDOWN_LINK_RE = /^\[((?:[^\]\\]|\\.)+)\]\((https?:\/\/[^\s)]+)\)/;
const CJK_END_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF01-\uFF60]$/u;
const CJK_START_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303F\uFF01-\uFF60]/u;

const encoder = new TextEncoder();

/** Lowercase 64-hex SHA-256 of UTF-8 text; matches Rust `reader_units::revision`. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Source formatting and translated line wraps are whitespace within a single Reader unit.
// Keep typed breaks separate from prose so wrapping cannot add or remove a table or code line.
function joinWrappedLines(text: string): string {
  if (!/[\r\n]/.test(text)) return text;
  return text.replace(/[ \t\r\n\f]+/g, (space, offset: number) => {
    if (!/[\r\n]/.test(space)) return space;
    const before = text.slice(0, offset);
    const after = text.slice(offset + space.length);
    if (/⟪B\d{1,8}⟫$/.test(before) || /^⟪B\d{1,8}⟫/.test(after)) return '';
    return CJK_END_RE.test(before) && CJK_START_RE.test(after) ? '' : ' ';
  });
}

function escapeProse(text: string): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/⟪/g, '\\⟪')
    .replace(/⟫/g, '\\⟫')
    .replace(/\*/g, '\\*')
    .replace(/`/g, '\\`');
  return joinWrappedLines(escaped).replace(/[ \t\f]+/g, ' ');
}

function wrapDelimited(inner: string, delim: string): string {
  const content = inner.trim();
  return content ? inner.replace(content, () => `${delim}${content}${delim}`) : inner;
}

function appendSegment(current: string, chunk: string): string {
  return current.endsWith(' ') && chunk.startsWith(' ') ? `${current}${chunk.slice(1)}` : `${current}${chunk}`;
}

function hasBreakInline(nodes: readonly Inline[]): boolean {
  return nodes.some(node => node.t === 'break' || ('children' in node && hasBreakInline(node.children)));
}

// Only a typed break splits inline code. A newline in the source markup is still whitespace.
function inlineCodeText(nodes: Inline[]): string {
  return nodes.map(node => {
    if (node.t === 'break') return '\n';
    if (node.t === 'text') return node.text.replace(/[\r\n]+/g, ' ');
    return 'children' in node ? inlineCodeText(node.children) : '';
  }).join('');
}

function escapeBracketLabel(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function unescapeBracketLabel(text: string): string {
  return text.replace(/\\([\\[\]])/g, '$1');
}

/** Serializes an `Inline[]` run to editable prose with per-unit atomic tokens (`⟪M#⟫`, `⟪R#⟫`, `⟪I#⟫`, `⟪L#⟫`, `⟪B#⟫`). */
export function serializeInlines(items: readonly Inline[]): { text: string; tokens: Map<string, ReaderInlineToken> } {
  const tokens = new Map<string, ReaderInlineToken>();
  let m = 0;
  let r = 0;
  let l = 0;
  let img = 0;
  let breaks = 0;
  const breakToken = () => {
    const token = `${TOKEN_OPEN}B${breaks++}${TOKEN_CLOSE}`;
    tokens.set(token, { kind: 'break', node: { t: 'break' } });
    return token;
  };

  const walk = (nodes: readonly Inline[]): string => {
    let out = '';
    for (const node of nodes) {
      switch (node.t) {
        case 'text':
          out = appendSegment(out, escapeProse(node.text));
          break;
        case 'break':
          out += breakToken();
          break;
        case 'em': {
          const inner = walk(node.children);
          if (inner) out = appendSegment(out, wrapDelimited(inner, '*'));
          break;
        }
        case 'strong': {
          const inner = walk(node.children);
          if (inner) out = appendSegment(out, wrapDelimited(inner, '**'));
          break;
        }
        case 'code': {
          const lines = inlineCodeText(node.children)
            .replace(/\\/g, '\\\\')
            .replace(/⟪/g, '\\⟪')
            .replace(/⟫/g, '\\⟫')
            .split('\n');
          for (const [index, line] of lines.entries()) {
            if (index) out += breakToken();
            if (line) out += line.includes('`') ? `\`\` ${line} \`\`` : `\`${line}\``;
          }
          break;
        }
        case 'sup': {
          if (node.children.length === 1 && node.children[0].t === 'ref') {
            const token = `${TOKEN_OPEN}R${r++}${TOKEN_CLOSE}`;
            tokens.set(token, { kind: 'footnote', node: { t: 'sup', children: node.children } });
            out += token;
            break;
          }
          const inner = walk(node.children);
          out += inner ? `<sup>${inner}</sup>` : '';
          break;
        }
        case 'sub': {
          const inner = walk(node.children);
          out += inner ? `<sub>${inner}</sub>` : '';
          break;
        }
        case 'math': {
          const token = `${TOKEN_OPEN}M${m++}${TOKEN_CLOSE}`;
          tokens.set(token, { kind: 'math', node });
          out += token;
          break;
        }
        case 'formula-image': {
          const token = `${TOKEN_OPEN}I${img++}${TOKEN_CLOSE}`;
          tokens.set(token, { kind: 'formula-image', node });
          out += token;
          break;
        }
        case 'ref': {
          const token = `${TOKEN_OPEN}R${r++}${TOKEN_CLOSE}`;
          tokens.set(token, { kind: 'ref', node });
          const visible = plainText(node.children).trim();
          const hasInnerFormula = node.children.some(child => child.t === 'math' || child.t === 'formula-image');
          if (node.cites || !visible || !HAS_LETTERS.test(visible) || /[⟪⟫]/.test(visible) || hasInnerFormula || hasBreakInline(node.children)) {
            out += token;
          } else {
            out += `[${escapeBracketLabel(walk(node.children))}](${token})`;
          }
          break;
        }
        case 'link': {
          const token = `${TOKEN_OPEN}L${l++}${TOKEN_CLOSE}`;
          tokens.set(token, { kind: 'link', node });
          const visible = plainText(node.children).trim();
          const hasInnerFormula = node.children.some(child => child.t === 'math' || child.t === 'formula-image');
          if (!visible || !HAS_LETTERS.test(visible) || /[⟪⟫]/.test(visible) || RAW_URL_TEXT.test(visible) || hasInnerFormula || hasBreakInline(node.children)) {
            out += token;
          } else {
            out += `[${escapeBracketLabel(walk(node.children))}](${token})`;
          }
          break;
        }
        case 'highlight':
        case 'language':
          out = appendSegment(out, walk(node.children));
          break;
      }
    }
    return out;
  };

  const text = walk(items).trim().replace(/^(<<<[A-Za-z0-9:_-]{1,64}>>>)$/, '\\$1');
  return { text, tokens };
}

function appendText(out: Inline[], text: string) {
  if (!text) return;
  const previous = out.at(-1);
  if (previous?.t === 'text') previous.text += text;
  else out.push({ t: 'text', text });
}

// Formatting supplied by the agent must never consume a saved equation, reference or break.
function isInlineMath(tex: string, tokens: ReadonlyMap<string, ReaderInlineToken>): boolean {
  return tex.length > 0 && !tex.match(INLINE_TOKEN_RE)?.some(token => tokens.has(token));
}

function findInlineMathEnd(input: string, openIndex: number): number {
  const afterOpen = openIndex + 1;
  if (afterOpen >= input.length || input[afterOpen] === '$' || input[afterOpen] === ' ' || input[afterOpen] === '\t') return -1;
  for (let i = afterOpen; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '\n') return -1;
    if (input[i] === '$') {
      if (i === afterOpen) return -1;
      if (input[i - 1] === ' ' || input[i - 1] === '\t') return -1;
      if (i + 1 < input.length && /\d/.test(input[i + 1])) return -1;
      return i;
    }
  }
  return -1;
}

function findClosingDelimiter(input: string, start: number, delimiter: string): number {
  for (let i = start; i <= input.length - delimiter.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input.startsWith(delimiter, i)) return i;
  }
  return -1;
}

/** Deserializes edited Reader-native unit text back into typed `Inline[]`, rehydrating all atomic tokens. */
export function deserializeInlines(text: string, tokens: ReadonlyMap<string, ReaderInlineToken>, consumed?: string[]): Inline[] {
  const out: Inline[] = [];
  parseInlineLine(joinWrappedLines(text), tokens, out, consumed);
  return out;
}

function parseInlineLine(line: string, tokens: ReadonlyMap<string, ReaderInlineToken>, out: Inline[], consumed?: string[]): void {
  const nested = (text: string) => deserializeInlines(text, tokens, consumed);
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);

    // Escaped token delimiters (`\⟪`, `\⟫`), prose punctuation (`\\`, `\*`, `` \` ``) or escaped unit marker
    if (line[i] === '\\' && i + 1 < line.length) {
      const next = line[i + 1];
      if (next === TOKEN_OPEN || next === TOKEN_CLOSE || next === '\\' || next === '*' || next === '`') {
        appendText(out, next);
        i += 2;
        continue;
      }
      if (next === '(') {
        const end = rest.indexOf('\\)', 2);
        if (end > 2) {
          const tex = rest.slice(2, end).trim();
          if (isInlineMath(tex, tokens)) {
            out.push({ t: 'math', mathml: '', tex });
            i += end + 2;
            continue;
          }
        }
      }
      if (rest.startsWith('\\<<<')) {
        appendText(out, '<<<');
        i += 4;
        continue;
      }
    }

    // Bracketed reference or link: `[translated label](⟪R0⟫)` or `[label](⟪L0⟫)`
    if (line[i] === '[') {
      const tokenMatch = BRACKET_TOKEN_RE.exec(rest);
      if (tokenMatch) {
        const entry = tokens.get(tokenMatch[2]);
        if (entry?.kind === 'ref') {
          consumed?.push(tokenMatch[2]);
          const children = nested(unescapeBracketLabel(tokenMatch[1]));
          out.push({ ...entry.node, children: children.length ? children : entry.node.children });
          i += tokenMatch[0].length;
          continue;
        }
        if (entry?.kind === 'link') {
          consumed?.push(tokenMatch[2]);
          const children = nested(unescapeBracketLabel(tokenMatch[1]));
          out.push({ ...entry.node, children: children.length ? children : entry.node.children });
          i += tokenMatch[0].length;
          continue;
        }
      }
      const linkMatch = MARKDOWN_LINK_RE.exec(rest);
      if (linkMatch) {
        const safe = safeExternalUrl(linkMatch[2]);
        if (safe) {
          const children = nested(unescapeBracketLabel(linkMatch[1]));
          out.push({ t: 'link', href: safe, children: children.length ? children : [{ t: 'text', text: safe }] });
          i += linkMatch[0].length;
          continue;
        }
      }
    }

    // Bare atomic token
    if (line[i] === TOKEN_OPEN) {
      const match = TOKEN_RE.exec(rest);
      if (match) {
        const entry = tokens.get(match[0]);
        if (entry) {
          consumed?.push(match[0]);
          out.push(entry.node);
          i += match[0].length;
          continue;
        }
      }
    }

    // Inline math `$...$` written by the agent in rewrites or explanations
    if (line[i] === '$') {
      const end = findInlineMathEnd(line, i);
      if (end > i + 1) {
        const tex = line.slice(i + 1, end).trim();
        if (isInlineMath(tex, tokens)) {
          out.push({ t: 'math', mathml: '', tex });
          i = end + 1;
          continue;
        }
      }
    }

    // Inline code `` `` ... `` `` or `` `...` ``
    if (line[i] === '`') {
      const dbl = rest.startsWith('``');
      const delim = dbl ? '``' : '`';
      const end = line.indexOf(delim, i + delim.length);
      if (end > i + delim.length) {
        const inner = line.slice(i + delim.length, end);
        const trimmed = dbl && inner.startsWith(' ') && inner.endsWith(' ') && inner.length > 2 ? inner.slice(1, -1) : inner;
        if (trimmed.match(INLINE_TOKEN_RE)?.some(token => tokens.has(token) && tokens.get(token)?.kind !== 'break')) {
          appendText(out, delim);
          i += delim.length;
          continue;
        }
        const children: Inline[] = [];
        for (const part of trimmed.split(BREAK_TOKEN_RE)) {
          const token = tokens.get(part);
          if (token?.kind === 'break') {
            consumed?.push(part);
            children.push(token.node);
          } else appendText(children, part.replace(/\\([\\⟪⟫])/g, '$1'));
        }
        out.push({ t: 'code', children });
        i = end + delim.length;
        continue;
      }
    }

    // Strong `**...**`
    if (rest.startsWith('**')) {
      const end = findClosingDelimiter(line, i + 2, '**');
      if (end > i + 2) {
        const children = nested(line.slice(i + 2, end));
        if (children.length) {
          out.push({ t: 'strong', children });
          i = end + 2;
          continue;
        }
      }
    }

    // Emphasis `*...*` (skip `* ` bullet/multiplication with surrounding spaces)
    if (line[i] === '*' && !rest.startsWith('**') && line[i + 1] !== ' ') {
      const end = findClosingDelimiter(line, i + 1, '*');
      if (end > i + 1 && line[end - 1] !== ' ') {
        const children = nested(line.slice(i + 1, end));
        if (children.length) {
          out.push({ t: 'em', children });
          i = end + 1;
          continue;
        }
      }
    }

    // Explicit superscript / subscript tags emitted for non-footnote prose
    if (rest.startsWith('<sup>')) {
      const end = line.indexOf('</sup>', i + 5);
      if (end > i + 5) {
        const children = nested(line.slice(i + 5, end));
        if (children.length) {
          out.push({ t: 'sup', children });
          i = end + 6;
          continue;
        }
      }
    }
    if (rest.startsWith('<sub>')) {
      const end = line.indexOf('</sub>', i + 5);
      if (end > i + 5) {
        const children = nested(line.slice(i + 5, end));
        if (children.length) {
          out.push({ t: 'sub', children });
          i = end + 6;
          continue;
        }
      }
    }

    appendText(out, line[i]);
    i += 1;
  }
}

const hasEditableContent = (text: string) => text.replace(BREAK_TOKEN_RE, '').trim().length > 0;

function walkBlockUnits(block: Block, id: string, units: SerializedReaderUnit[]): void {
  const push = (unitId: string, content: readonly Inline[]) => {
    const { text, tokens } = serializeInlines(content);
    if (hasEditableContent(text)) units.push({ id: unitId, text, tokens });
  };
  switch (block.t) {
    case 'heading':
    case 'p':
      push(id, block.children);
      break;
    case 'list':
      block.items.forEach((item, index) => {
        const nested = block.itemBlocks?.[index];
        if (nested?.length) {
          nested.forEach((child, childIndex) => walkBlockUnits(child, `${id}:ib:${index}:${childIndex}`, units));
        } else {
          push(`${id}:item:${index}`, item);
        }
      });
      break;
    case 'figure':
      block.images.forEach((image, index) => {
        if (image.caption?.length) push(`${id}:img:${image.panelIndex ?? index}`, image.caption);
      });
      if (block.caption.length) push(`${id}:cap`, block.caption);
      break;
    case 'table':
      if (block.caption.length) push(`${id}:cap`, block.caption);
      block.rows.forEach((row, r) => {
        row.forEach((cell, c) => {
          if (cell.content.length && HAS_LETTERS.test(plainText(cell.content))) {
            push(`${id}:cell:${r}:${c}`, cell.content);
          }
        });
      });
      break;
    case 'equation':
    case 'pdf-only':
      break;
  }
}

/**
 * Extracts every editable text unit of `doc` into the canonical `papertok-reader-text` format
 * (`<<<id>>>\n<body>`), preserving all formulas, citations, figures, and links via atomic tokens.
 */
export function serializeReaderNativeSnapshot(doc: FullText, paperTitle: string): ReaderNativeSnapshot {
  const units: SerializedReaderUnit[] = [];
  const titleInlines: Inline[] = doc.title?.children?.length
    ? doc.title.children
    : paperTitle.trim()
      ? [{ t: 'text', text: paperTitle.trim() }]
      : [];
  if (titleInlines.length) {
    const { text, tokens } = serializeInlines(titleInlines);
    if (hasEditableContent(text)) units.push({ id: 'title', text, tokens });
  }
  doc.abstract.forEach((block, index) => walkBlockUnits(block, `a:${index}`, units));
  doc.body.forEach((block, index) => walkBlockUnits(block, `b:${index}`, units));
  doc.notes.forEach((note, index) => {
    if (note.content.length) {
      const { text, tokens } = serializeInlines(note.content);
      if (hasEditableContent(text)) units.push({ id: `n:${index}`, text, tokens });
    }
  });
  const content = units.length ? `${units.map(unit => `<<<${unit.id}>>>\n${unit.text}`).join('\n\n')}\n` : '';
  return { content, units, byId: new Map(units.map(unit => [unit.id, unit])) };
}

/** Parses `<<<unitId>>>\n<body>` blocks back into an ordered map of id → body text. */
export function parseReaderNativeUnits(content: string): Map<string, string> {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const map = new Map<string, string>();
  let currentId: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (currentId === null) return;
    while (buffer.length > 0 && buffer.at(-1) === '') buffer.pop();
    map.set(currentId, buffer.join('\n'));
    currentId = null;
    buffer = [];
  };
  for (const line of lines) {
    const header = UNIT_HEADER_RE.exec(line);
    if (header) {
      flush();
      if (map.has(header[1])) return new Map();
      currentId = header[1];
    } else if (currentId !== null) {
      buffer.push(line);
    }
  }
  flush();
  return map;
}

function applyCanonicalEdits(content: string, edits: readonly { oldText: string; newText: string }[]): string | null {
  const ranges: { start: number; end: number; replacement: string }[] = [];
  for (const edit of edits) {
    const start = content.indexOf(edit.oldText);
    if (start < 0) return null;
    if (content.indexOf(edit.oldText, start + 1) >= 0) return null;
    ranges.push({ start, end: start + edit.oldText.length, replacement: edit.newText });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i - 1].end > ranges[i].start) return null;
  }
  let next = content;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    next = next.slice(0, ranges[i].start) + ranges[i].replacement + next.slice(ranges[i].end);
  }
  return next;
}

function applyBlockUnits(
  block: Block,
  id: string,
  edited: ReadonlyMap<string, Inline[]>,
): { block: Block; changed: boolean } {
  const replace = (unitId: string) => edited.get(unitId);
  switch (block.t) {
    case 'heading': {
      const children = replace(id);
      return children ? { block: { ...block, children, lang: '' }, changed: true } : { block, changed: false };
    }
    case 'p': {
      const children = replace(id);
      return children ? { block: { ...block, children, lang: '' }, changed: true } : { block, changed: false };
    }
    case 'list': {
      let changed = false;
      const items = [...block.items];
      const itemBlocks = block.itemBlocks ? block.itemBlocks.map(group => [...group]) : undefined;
      for (let index = 0; index < block.items.length; index += 1) {
        const nested = itemBlocks?.[index];
        if (nested?.length) {
          let nestedChanged = false;
          for (let childIndex = 0; childIndex < nested.length; childIndex += 1) {
            const res = applyBlockUnits(nested[childIndex], `${id}:ib:${index}:${childIndex}`, edited);
            if (res.changed) {
              nested[childIndex] = res.block;
              nestedChanged = true;
            }
          }
          if (nestedChanged) {
            changed = true;
            const firstText = nested.find((child): child is Extract<Block, { t: 'p' | 'heading' }> => child.t === 'p' || child.t === 'heading');
            if (firstText) items[index] = firstText.children;
          }
        } else {
          const nextItem = replace(`${id}:item:${index}`);
          if (nextItem) {
            items[index] = nextItem;
            changed = true;
          }
        }
      }
      return changed
        ? { block: { ...block, items, ...(itemBlocks ? { itemBlocks } : {}), lang: '' }, changed: true }
        : { block, changed: false };
    }
    case 'figure': {
      let changed = false;
      const images = block.images.map((image, index) => {
        const nextCaption = replace(`${id}:img:${image.panelIndex ?? index}`);
        if (!nextCaption) return image;
        changed = true;
        return { ...image, caption: nextCaption };
      });
      const nextCap = replace(`${id}:cap`);
      if (nextCap) changed = true;
      return changed
        ? { block: { ...block, images, caption: nextCap ?? block.caption, lang: '' }, changed: true }
        : { block, changed: false };
    }
    case 'table': {
      let changed = false;
      const nextCap = replace(`${id}:cap`);
      if (nextCap) changed = true;
      const rows = block.rows.map((row, r) => row.map((cell, c) => {
        const nextCell = replace(`${id}:cell:${r}:${c}`);
        if (!nextCell) return cell;
        changed = true;
        return { ...cell, content: nextCell };
      }));
      return changed
        ? { block: { ...block, caption: nextCap ?? block.caption, rows, lang: '' }, changed: true }
        : { block, changed: false };
    }
    case 'equation':
    case 'pdf-only':
      return { block, changed: false };
  }
}

const EMPTY_TOKENS: ReadonlyMap<string, ReaderInlineToken> = new Map();

/** Converts an explanation's title, attribution, and Markdown body into native Reader `Block[]`. */
export function markdownToReaderBlocks({ title, markdown, author, level }: {
  title: string;
  markdown: string;
  author: string;
  level: number;
}): Block[] {
  const baseLevel = Math.min(4, Math.max(2, level + 2));
  const blocks: Block[] = [
    { t: 'heading', level: baseLevel, children: deserializeInlines(title.trim(), EMPTY_TOKENS), lang: '' },
    { t: 'p', children: [{ t: 'em', children: [{ t: 'text', text: versionAttribution(author) }] }], lang: 'en' },
  ];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join(' ').trim();
    paragraph = [];
    if (!text) return;
    const children = deserializeInlines(text, EMPTY_TOKENS);
    if (children.length) blocks.push({ t: 'p', children, lang: '' });
  };

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      flushParagraph();
      i += 1;
      continue;
    }

    // Display math block `$$ ... $$` or `\[ ... \]`
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      flushParagraph();
      const close = trimmed.startsWith('$$') ? '$$' : '\\]';
      const openLen = 2;
      if (trimmed.length > openLen + close.length && trimmed.endsWith(close)) {
        const tex = trimmed.slice(openLen, -close.length).trim();
        if (tex) blocks.push({ t: 'equation', tex });
        i += 1;
        continue;
      }
      const mathLines = [trimmed.slice(openLen)];
      i += 1;
      while (i < lines.length) {
        const endIdx = lines[i].indexOf(close);
        if (endIdx >= 0) {
          mathLines.push(lines[i].slice(0, endIdx));
          i += 1;
          break;
        }
        mathLines.push(lines[i]);
        i += 1;
      }
      const tex = mathLines.join('\n').trim();
      if (tex) blocks.push({ t: 'equation', tex });
      continue;
    }

    // Fenced code block ```...```
    if (trimmed.startsWith('```')) {
      flushParagraph();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n').trimEnd();
      if (codeText) {
        const children: Inline[] = [];
        codeText.split('\n').forEach((line, idx) => {
          if (idx > 0) children.push({ t: 'break' });
          children.push({ t: 'code', children: [{ t: 'text', text: line }] });
        });
        blocks.push({ t: 'p', children, lang: '' });
      }
      continue;
    }

    // Markdown heading `# ...`
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      const hLevel = Math.min(4, Math.max(baseLevel, baseLevel + headingMatch[1].length - 1));
      const children = deserializeInlines(headingMatch[2].replace(/\s+#+$/, '').trim(), EMPTY_TOKENS);
      if (children.length) blocks.push({ t: 'heading', level: hLevel, children, lang: '' });
      i += 1;
      continue;
    }

    // Markdown list (`- `, `* `, `1. `)
    const listMatch = /^([-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (listMatch) {
      flushParagraph();
      const ordered = /^\d/.test(listMatch[1]);
      const items: Inline[][] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const itemMatch = ordered ? /^\d+[.)]\s+(.+)$/.exec(cur) : /^[-*+]\s+(.+)$/.exec(cur);
        if (!itemMatch) break;
        const itemText = [itemMatch[1]];
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
          itemText.push(lines[i].trim());
          i += 1;
        }
        items.push(deserializeInlines(itemText.join(' '), EMPTY_TOKENS));
      }
      if (items.length) blocks.push({ t: 'list', ordered, items, lang: '' });
      continue;
    }

    // Blockquote `> ...`
    if (trimmed.startsWith('>')) {
      flushParagraph();
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const quoteText = quoteLines.join(' ').trim();
      if (quoteText) {
        blocks.push({ t: 'p', children: [{ t: 'em', children: deserializeInlines(quoteText, EMPTY_TOKENS) }], lang: '' });
      }
      continue;
    }

    paragraph.push(trimmed);
    i += 1;
  }
  flushParagraph();
  return blocks;
}

function anchorTarget(oldText: string, side: 'before' | 'after'): { section: 'title' | 'abstract' | 'body' | 'note'; index: number } | null {
  let found: { section: 'title' | 'abstract' | 'body' | 'note'; index: number } | null = null;
  for (const line of oldText.replace(/\r\n?/g, '\n').split('\n')) {
    const match = UNIT_HEADER_RE.exec(line);
    if (!match) continue;
    const id = match[1];
    let candidate: { section: 'title' | 'abstract' | 'body' | 'note'; index: number } | null = null;
    if (id === 'title') {
      candidate = { section: 'title', index: 0 };
    } else {
      const parts = id.split(':');
      const index = Number(parts[1]);
      if (!Number.isInteger(index) || index < 0) continue;
      if (parts[0] === 'a') candidate = { section: 'abstract', index };
      else if (parts[0] === 'b') candidate = { section: 'body', index };
      else if (parts[0] === 'n') candidate = { section: 'note', index };
    }
    if (!candidate) continue;
    if (side === 'before') return candidate;
    found = candidate;
  }
  return found;
}

/**
 * Applies a Reader-native `ReaderVersion` (translation, rewrite, or explanation) directly onto
 * `baseDoc`, returning a 100%-complete `FullText` with zero `pdf-only` placeholder blocks.
 */
export async function applyReaderNativeVersion(
  baseDoc: FullText,
  paperTitle: string,
  version: ReaderVersion,
  { author, requestId }: { author: string; requestId: string },
): Promise<{ doc: FullText; expectedRevision: string; nextRevision: string } | null> {
  if (!isReaderNativeVersion(version)) return null;
  const snapshot = serializeReaderNativeSnapshot(baseDoc, paperTitle);
  const expectedRevision = await sha256Hex(snapshot.content);

  const abstractNames = baseDoc.abstract.map((_, index) => abstractPassage(baseDoc, index));
  const bodyNames = baseDoc.body.map((_, index) => bodyPassage(baseDoc, index));

  if (version.kind === 'explanation') {
    const { insertion } = version;
    if (insertion.path !== READER_NATIVE_PATH || insertion.expectedRevision !== expectedRevision) return null;
    const at = snapshot.content.indexOf(insertion.oldText);
    if (at < 0 || snapshot.content.indexOf(insertion.oldText, at + 1) >= 0) return null;
    const target = anchorTarget(insertion.oldText, insertion.side);
    if (!target) return null;
    const inserted = markdownToReaderBlocks({
      title: version.title,
      markdown: version.markdown,
      author,
      level: insertion.level,
    });
    // Replies in one chat share the same prefix. Each explanation needs distinct passage anchors.
    const tag = (await sha256Hex(requestId)).slice(0, 16);
    const insertedNames = inserted.map((_, idx) => `e:n:${tag}:${idx}`);

    const abstract = [...baseDoc.abstract];
    const body = [...baseDoc.body];
    const nextAbstractNames = [...abstractNames];
    const nextBodyNames = [...bodyNames];

    if (target.section === 'abstract' && target.index < abstract.length) {
      const insertAt = insertion.side === 'before' ? target.index : target.index + 1;
      abstract.splice(insertAt, 0, ...inserted);
      nextAbstractNames.splice(insertAt, 0, ...insertedNames);
    } else if (target.section === 'body' && target.index < body.length) {
      const insertAt = insertion.side === 'before' ? target.index : target.index + 1;
      body.splice(insertAt, 0, ...inserted);
      nextBodyNames.splice(insertAt, 0, ...insertedNames);
    } else {
      const insertAt = target.section === 'title' ? 0 : body.length;
      body.splice(insertAt, 0, ...inserted);
      nextBodyNames.splice(insertAt, 0, ...insertedNames);
    }

    const doc: FullText = {
      ...baseDoc,
      source: 'editor',
      abstract,
      body,
      passages: {
        abstract: nextAbstractNames,
        body: nextBodyNames,
        ...(baseDoc.passages?.title ? { title: true as const } : {}),
      },
    };
    const nextSnapshot = serializeReaderNativeSnapshot(doc, paperTitle);
    const nextRevision = await sha256Hex(nextSnapshot.content);
    return { doc, expectedRevision, nextRevision };
  }

  if (version.edits.some(edit => edit.path !== READER_NATIVE_PATH || edit.expectedRevision !== expectedRevision)) {
    return null;
  }
  const updatedCanonical = applyCanonicalEdits(snapshot.content, version.edits);
  if (updatedCanonical === null) return null;
  const editedMap = parseReaderNativeUnits(updatedCanonical);
  if (editedMap.size !== snapshot.units.length) return null;
  const changes = new Map<string, Inline[]>();
  for (const unit of snapshot.units) {
    const next = editedMap.get(unit.id);
    if (!next?.trim()) return null;
    if (next === unit.text) continue;
    // Count resolved nodes. A marker inside a URL or escaped as prose cannot stand in for a formula.
    const consumed: string[] = [];
    const children = deserializeInlines(next, unit.tokens, consumed);
    if (!children.length || consumed.length !== (next.match(INLINE_TOKEN_RE)?.length ?? 0)) return null;
    const seen = new Set(consumed);
    if (seen.size !== consumed.length) return null;
    for (const [marker, token] of unit.tokens) {
      if ((version.kind === 'translation' || token.kind === 'break') && !seen.has(marker)) return null;
    }
    changes.set(unit.id, children);
  }

  const titleChildren = changes.get('title');
  const title = titleChildren ? { t: 'heading' as const, level: 1, children: titleChildren, lang: '' } : baseDoc.title;
  const titleEdited = titleChildren || baseDoc.passages?.title;
  const abstract = baseDoc.abstract.map((block, index) => applyBlockUnits(block, `a:${index}`, changes).block);
  const body = baseDoc.body.map((block, index) => applyBlockUnits(block, `b:${index}`, changes).block);
  const notes: Note[] = baseDoc.notes.map((note, index) => {
    const content = changes.get(`n:${index}`);
    return content ? { ...note, content } : note;
  });

  const doc: FullText = {
    ...baseDoc,
    source: 'editor',
    ...(title ? { title } : {}),
    abstract,
    body,
    notes,
    passages: {
      abstract: abstractNames,
      body: bodyNames,
      ...(titleEdited ? { title: true as const } : {}),
    },
  };
  const nextSnapshot = serializeReaderNativeSnapshot(doc, paperTitle);
  const nextRevision = await sha256Hex(nextSnapshot.content);
  return { doc, expectedRevision, nextRevision };
}

// ---- Strict validation of persisted Reader-native FullText records loaded back from disk.

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const SAFE_DATA_PDF_RE = /^data:application\/pdf;base64,[A-Za-z0-9+/=]+$/;
const SVG_DATA_PREFIX = 'data:image/svg+xml;charset=utf-8,';
function sanitizeImageSrc(src: string, assetBase: string | undefined, insetCount = 0): string | null {
  if (src.startsWith(SVG_DATA_PREFIX)) {
    try {
      return sanitizeSvgDataUrl(decodeURIComponent(src.slice(SVG_DATA_PREFIX.length)), insetCount);
    } catch {
      return null;
    }
  }
  if (SAFE_DATA_IMAGE_RE.test(src)) return src;
  return readerAssetUrl(src, assetBase, 'raster') || safeCatalogUrl(src) || null;
}
const isHighlightColor = (value: unknown): value is HighlightColor => typeof value === 'string'
  && HIGHLIGHT_COLORS.some(color => color === value);

function sanitizeInline(value: unknown, assetBase: string | undefined, depth = 0): Inline | null {
  if (depth > 32 || !isObject(value) || !isString(value.t)) return null;
  const sanitizeChildren = () => sanitizeInlines(value.children, assetBase, depth + 1);
  switch (value.t) {
    case 'text': return isString(value.text) ? { t: 'text', text: value.text } : null;
    case 'break': return { t: 'break' };
    case 'em':
    case 'strong':
    case 'sup':
    case 'sub':
    case 'code': {
      const children = sanitizeChildren();
      return children ? { t: value.t, children } : null;
    }
    case 'link': {
      if (!isString(value.href) || !safeExternalUrl(value.href)) return null;
      const children = sanitizeChildren();
      return children ? { t: 'link', href: value.href, children } : null;
    }
    case 'ref': {
      if (!isString(value.target) || (value.cites !== undefined && value.cites !== true)) return null;
      const children = sanitizeChildren();
      return children ? { t: 'ref', target: value.target, ...(value.cites ? { cites: true as const } : {}), children } : null;
    }
    case 'highlight': {
      if (!isString(value.token) || !isHighlightColor(value.color)) return null;
      const children = sanitizeChildren();
      return children ? { t: 'highlight', token: value.token, color: value.color, children } : null;
    }
    case 'language': {
      if (!isString(value.lang)) return null;
      const children = sanitizeChildren();
      return children ? { t: 'language', lang: value.lang, children } : null;
    }
    case 'math': {
      if (!isString(value.mathml) || !isOptionalString(value.tex)) return null;
      let clean = '';
      if (value.mathml.trim()) {
        clean = sanitizeMathMl(value.mathml);
        if (!clean) return null;
      }
      return { t: 'math', mathml: clean, ...(value.tex !== undefined ? { tex: value.tex } : {}) };
    }
    case 'formula-image': {
      if (!isString(value.src)) return null;
      const src = sanitizeImageSrc(value.src, assetBase);
      return src ? { t: 'formula-image', src } : null;
    }
    default:
      return null;
  }
}

function sanitizeInlines(value: unknown, assetBase: string | undefined, depth = 0): Inline[] | null {
  if (!Array.isArray(value)) return null;
  const out: Inline[] = [];
  for (const item of value) {
    const clean = sanitizeInline(item, assetBase, depth);
    if (!clean) return null;
    out.push(clean);
  }
  return out;
}

function sanitizeFigureImage(value: unknown, assetBase: string | undefined): FigureImage | null {
  const validDim = (dim: unknown) => dim === undefined || dim === null || (typeof dim === 'number' && Number.isFinite(dim));
  if (!isObject(value) || !isString(value.src)
    || (value.panelIndex !== undefined && (typeof value.panelIndex !== 'number' || !Number.isSafeInteger(value.panelIndex) || value.panelIndex < 0))
    || !isOptionalString(value.alt) || !isOptionalString(value.mimeType)
    || !isOptionalString(value.id) || !isOptionalString(value.label) || !isOptionalString(value.passage)
    || !validDim(value.width)
    || !validDim(value.height)) return null;
  const insets: FigureInset[] = [];
  if (value.insets !== undefined) {
    if (!value.src.startsWith(SVG_DATA_PREFIX) || !Array.isArray(value.insets) || !value.insets.length || value.insets.length > MAX_FIGURE_INSETS) return null;
    for (const part of value.insets) {
      if (!isObject(part) || !isString(part.src) || !insetSource(part.src)
        || (insets.length && insetSource(part.src) !== insetSource(insets[0].src))
        || (part.fallback !== undefined && (!isString(part.fallback) || insetSource(part.fallback) !== insetSource(part.src)))
        || typeof part.width !== 'number' || typeof part.height !== 'number'
        || !(part.width > 0 && part.height > 0 && Math.max(part.width, part.height) <= PICTURE_SIDE)) return null;
      insets.push({ src: part.src, width: part.width, height: part.height, ...(part.fallback && { fallback: part.fallback }) });
    }
  }
  const fallback = isString(value.fallback) ? safeExternalUrl(value.fallback) : '';
  if (value.fallback !== undefined && (!fallback || fallback === value.src || !safeExternalUrl(value.src) || new URL(fallback).origin !== new URL(value.src).origin)) return null;
  const missingPanel = value.src === '' && value.panelIndex !== undefined && !value.mimeType;
  const cleanSrc = missingPanel ? '' : value.mimeType === 'application/pdf'
    ? (SAFE_DATA_PDF_RE.test(value.src) ? value.src : readerAssetUrl(value.src, assetBase, 'pdf'))
    : sanitizeImageSrc(value.src, assetBase, insets.length);
  if (cleanSrc === null) return null;
  let caption: Inline[] | undefined;
  if (value.caption !== undefined) {
    const clean = sanitizeInlines(value.caption, assetBase);
    if (!clean) return null;
    caption = clean;
  }
  return {
    src: cleanSrc,
    ...(value.panelIndex !== undefined && { panelIndex: value.panelIndex }),
    ...(fallback && { fallback }),
    ...(insets.length && { insets }),
    ...(value.alt !== undefined ? { alt: value.alt } : {}),
    ...(typeof value.width === 'number' && Number.isFinite(value.width) ? { width: value.width } : {}),
    ...(typeof value.height === 'number' && Number.isFinite(value.height) ? { height: value.height } : {}),
    ...(value.mimeType !== undefined ? { mimeType: value.mimeType } : {}),
    ...(value.id !== undefined ? { id: value.id } : {}),
    ...(value.label !== undefined ? { label: value.label } : {}),
    ...(value.passage !== undefined ? { passage: value.passage } : {}),
    ...(caption !== undefined ? { caption } : {}),
  };
}

function sanitizeCell(value: unknown, assetBase: string | undefined): Cell | null {
  if (!isObject(value) || typeof value.header !== 'boolean'
    || typeof value.colSpan !== 'number' || typeof value.rowSpan !== 'number') return null;
  const content = sanitizeInlines(value.content, assetBase);
  if (!content) return null;
  return { header: value.header, colSpan: value.colSpan, rowSpan: value.rowSpan, content };
}

function sanitizeBlock(value: unknown, assetBase: string | undefined, depth = 0): Block | null {
  if (depth > 16 || !isObject(value) || !isString(value.t) || !isOptionalString(value.lang)) return null;
  const lang = value.lang !== undefined ? { lang: value.lang } : {};
  switch (value.t) {
    case 'heading': {
      if (typeof value.level !== 'number' || !isOptionalString(value.id) || !isOptionalString(value.label)) return null;
      const children = sanitizeInlines(value.children, assetBase);
      if (!children) return null;
      return {
        t: 'heading',
        level: value.level,
        ...(value.id !== undefined ? { id: value.id } : {}),
        ...(value.label !== undefined ? { label: value.label } : {}),
        children,
        ...lang,
      };
    }
    case 'p': {
      const children = sanitizeInlines(value.children, assetBase);
      return children ? { t: 'p', children, ...lang } : null;
    }
    case 'equation': {
      if (!isOptionalString(value.id) || !isOptionalString(value.label)
        || !isOptionalString(value.mathml) || !isOptionalString(value.tex)) return null;
      let cleanImage: string | undefined;
      if (value.image !== undefined) {
        if (!isString(value.image)) return null;
        const sanitized = sanitizeImageSrc(value.image, assetBase);
        if (!sanitized) return null;
        cleanImage = sanitized;
      }
      let cleanMathml: string | undefined;
      if (value.mathml !== undefined) {
        if (value.mathml.trim()) {
          cleanMathml = sanitizeMathMl(value.mathml);
          if (!cleanMathml) return null;
        } else {
          cleanMathml = '';
        }
      }
      return {
        t: 'equation',
        ...(value.id !== undefined ? { id: value.id } : {}),
        ...(value.label !== undefined ? { label: value.label } : {}),
        ...(cleanMathml !== undefined ? { mathml: cleanMathml } : {}),
        ...(value.tex !== undefined ? { tex: value.tex } : {}),
        ...(cleanImage !== undefined ? { image: cleanImage } : {}),
        ...lang,
      };
    }
    case 'list': {
      if (typeof value.ordered !== 'boolean' || !Array.isArray(value.items)) return null;
      const items: Inline[][] = [];
      for (const item of value.items) {
        const clean = sanitizeInlines(item, assetBase);
        if (!clean) return null;
        items.push(clean);
      }
      let itemBlocks: Block[][] | undefined;
      if (value.itemBlocks !== undefined) {
        if (!Array.isArray(value.itemBlocks)) return null;
        itemBlocks = [];
        for (const group of value.itemBlocks) {
          if (!Array.isArray(group)) return null;
          const cleanGroup: Block[] = [];
          for (const child of group) {
            const cleanChild = sanitizeBlock(child, assetBase, depth + 1);
            if (!cleanChild) return null;
            cleanGroup.push(cleanChild);
          }
          itemBlocks.push(cleanGroup);
        }
      }
      return { t: 'list', ordered: value.ordered, items, ...(itemBlocks ? { itemBlocks } : {}), ...lang };
    }
    case 'figure': {
      if (!isOptionalString(value.id) || !isOptionalString(value.label) || !isOptionalString(value.passage)
        || !Array.isArray(value.images)) return null;
      const images: FigureImage[] = [];
      for (const img of value.images) {
        const clean = sanitizeFigureImage(img, assetBase);
        if (!clean) return null;
        images.push(clean);
      }
      const caption = sanitizeInlines(value.caption, assetBase);
      if (!caption) return null;
      return {
        t: 'figure',
        ...(value.id !== undefined ? { id: value.id } : {}),
        ...(value.label !== undefined ? { label: value.label } : {}),
        ...(value.passage !== undefined ? { passage: value.passage } : {}),
        images,
        caption,
        ...lang,
      };
    }
    case 'table': {
      if (!isOptionalString(value.id) || !isOptionalString(value.label) || !Array.isArray(value.rows)) return null;
      const caption = sanitizeInlines(value.caption, assetBase);
      if (!caption) return null;
      const rows: Cell[][] = [];
      for (const row of value.rows) {
        if (!Array.isArray(row)) return null;
        const cleanRow: Cell[] = [];
        for (const cell of row) {
          const cleanCell = sanitizeCell(cell, assetBase);
          if (!cleanCell) return null;
          cleanRow.push(cleanCell);
        }
        rows.push(cleanRow);
      }
      return {
        t: 'table',
        ...(value.id !== undefined ? { id: value.id } : {}),
        ...(value.label !== undefined ? { label: value.label } : {}),
        caption,
        rows,
        ...lang,
      };
    }
    default:
      // Explicitly refuses `pdf-only` and unknown block kinds.
      return null;
  }
}

function sanitizeReference(value: unknown): Reference | null {
  if (!isObject(value) || !isString(value.id) || !isString(value.label) || !isStringArray(value.authors) || !isString(value.text)
    || !isOptionalString(value.year) || !isOptionalString(value.title) || !isOptionalString(value.venue)
    || !isOptionalString(value.doi) || !isOptionalString(value.pmid) || !isOptionalString(value.arxiv)
    || !isOptionalString(value.url)) return null;
  let url: string | undefined;
  if (value.url) {
    const safe = safeCatalogUrl(value.url);
    if (!safe) return null;
    url = safe;
  }
  return {
    id: value.id,
    label: value.label,
    authors: value.authors,
    text: value.text,
    ...(value.year !== undefined ? { year: value.year } : {}),
    ...(value.title !== undefined ? { title: value.title } : {}),
    ...(value.venue !== undefined ? { venue: value.venue } : {}),
    ...(value.doi !== undefined ? { doi: value.doi } : {}),
    ...(value.pmid !== undefined ? { pmid: value.pmid } : {}),
    ...(value.arxiv !== undefined ? { arxiv: value.arxiv } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function sanitizeNote(value: unknown, assetBase: string | undefined): Note | null {
  if (!isObject(value) || !isString(value.id) || !isString(value.label)) return null;
  const content = sanitizeInlines(value.content, assetBase);
  return content ? { id: value.id, label: value.label, content } : null;
}

function hasProse(node: Inline): boolean {
  if (node.t === 'text') return HAS_LETTERS.test(node.text);
  return 'children' in node && node.t !== 'code' && node.children.some(hasProse);
}

// Edits set lang to '' until detection supplies a language. Original passage IDs survive
// later edits, while compiled passages and explanations have their own IDs.
function reflowSavedParagraphs(blocks: Block[], names: string[]) {
  blocks.forEach((block, index) => {
    if (block.t !== 'p' || block.lang === undefined || !/^[ab]\d+$/.test(names[index])) return;
    if (!block.children.some(node => node.t === 'break') || !block.children.some(hasProse)) return;
    const children: Inline[] = [];
    for (const node of block.children) {
      // Saved highlight quotes include a space for each rendered break, even in CJK text.
      if (node.t === 'break') appendText(children, ' ');
      else if (node.t === 'text') appendText(children, node.text);
      else children.push(node);
    }
    block.children = children;
  });
}

/**
 * Validates and sanitizes a stored `FullText` payload from disk and binds it to `buildId`. Only a
 * converted build has an `assetBase`, where its `papertok-asset:` figures are served; without one
 * such a reference is as unsafe as any other unknown URL.
 */
export function parseNativeFullText(value: unknown, buildId: string, assetBase?: string): FullText | null {
  if (!isObject(value)) return null;
  if (!Array.isArray(value.abstract) || !Array.isArray(value.body) || value.body.length === 0) return null;
  if (!Array.isArray(value.references) || !Array.isArray(value.notes)) return null;

  const references: Reference[] = [];
  for (const ref of value.references) {
    const clean = sanitizeReference(ref);
    if (!clean) return null;
    references.push(clean);
  }
  const abstract: Block[] = [];
  for (const block of value.abstract) {
    const clean = sanitizeBlock(block, assetBase);
    if (!clean) return null;
    abstract.push(clean);
  }
  const body: Block[] = [];
  for (const block of value.body) {
    const clean = sanitizeBlock(block, assetBase);
    if (!clean) return null;
    body.push(clean);
  }
  const notes: Note[] = [];
  for (const note of value.notes) {
    const clean = sanitizeNote(note, assetBase);
    if (!clean) return null;
    notes.push(clean);
  }
  let title: Extract<Block, { t: 'heading' }> | undefined;
  if (value.title !== undefined) {
    const cleanTitle = sanitizeBlock(value.title, assetBase);
    if (!cleanTitle || cleanTitle.t !== 'heading') return null;
    title = cleanTitle;
  }

  let passages: FullText['passages'];
  if (value.passages !== undefined) {
    if (!isObject(value.passages) || !isStringArray(value.passages.abstract) || !isStringArray(value.passages.body)
      || (value.passages.title !== undefined && value.passages.title !== true)) return null;
    passages = {
      abstract: value.passages.abstract,
      body: value.passages.body,
      ...(value.passages.title === true ? { title: true as const } : {}),
    };
  }

  if (value.explicitBreaks === undefined && value.source === 'editor' && passages) {
    reflowSavedParagraphs(abstract, passages.abstract);
    reflowSavedParagraphs(body, passages.body);
  }

  let mathMacros: Record<string, string> | undefined;
  if (value.mathMacros !== undefined) {
    if (!isObject(value.mathMacros)) return null;
    const checked: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value.mathMacros)) {
      if (!isString(entry)) return null;
      checked[key] = entry;
    }
    mathMacros = checked;
  }

  let readingIssues: FullText['readingIssues'];
  if (Array.isArray(value.readingIssues)) {
    const checked: NonNullable<FullText['readingIssues']> = [];
    for (const issue of value.readingIssues) {
      if (isObject(issue) && (issue.kind === 'figure' || issue.kind === 'conversion')
        && isOptionalString(issue.target) && isOptionalString(issue.label)) {
        checked.push({
          kind: issue.kind,
          ...(issue.target !== undefined ? { target: issue.target } : {}),
          ...(issue.label !== undefined ? { label: issue.label } : {}),
        });
      }
    }
    readingIssues = checked;
  }

  const parsed: FullText = {
    source: 'editor',
    sourceUrl: `papertok-editor://${buildId}`,
    ...(value.oversizedForTranslation === true ? { oversizedForTranslation: true } : {}),
    ...(isOptionalString(value.license) && value.license ? { license: value.license } : {}),
    ...(isOptionalString(value.lang) && value.lang ? { lang: value.lang } : {}),
    ...(isStringArray(value.affiliations) ? { affiliations: value.affiliations } : {}),
    ...(title ? { title } : {}),
    abstract,
    body,
    ...(Array.isArray(value.leftOut) && value.leftOut.every(n => typeof n === 'number') ? { leftOut: value.leftOut } : {}),
    ...(passages ? { passages } : {}),
    ...(mathMacros ? { mathMacros } : {}),
    references,
    notes,
    conversionErrors: typeof value.conversionErrors === 'number' ? value.conversionErrors : 0,
    ...(readingIssues !== undefined ? { readingIssues } : {}),
  };
  return parsed;
}
