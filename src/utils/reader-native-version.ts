import { safeCatalogUrl, safeExternalUrl } from './external-url.ts';
import type { Block, Cell, FigureImage, FigureInset, FullText, Inline, Note, Reference } from './full-text.ts';
import { insetSource, MAX_FIGURE_INSETS, PICTURE_SIDE, sanitizeMathMl, sanitizeSvgDataUrl } from './full-text.ts';
import { HIGHLIGHT_COLORS, type HighlightColor } from '../services/user-highlight-service.ts';
import { readerAssetUrl } from './reader-assets.ts';

/** Whether `doc` contains any `pdf-only` placeholder blocks (including nested list item blocks). */
export function hasPdfOnlyBlocks(doc: FullText): boolean {
  const has = (block: Block): boolean => block.t === 'pdf-only'
    || (block.t === 'list' && Boolean(block.itemBlocks?.some(group => group.some(has))));
  return doc.abstract.some(has) || doc.body.some(has);
}

const HAS_LETTERS = /\p{L}/u;

function appendText(out: Inline[], text: string) {
  if (!text) return;
  const previous = out.at(-1);
  if (previous?.t === 'text') previous.text += text;
  else out.push({ t: 'text', text });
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
