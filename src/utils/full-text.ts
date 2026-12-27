// Nothing from the source is rendered as markup except MathML, rebuilt from an allowlist.
// A picture arXiv draws as inline SVG is rebuilt the same way and shown only as an image.
import { latexmlTex } from './latexml-tex.ts';
import { PAPER_TRANSLATION_HTML_BYTES } from './full-paper-translation-contract.ts';
import type { FullTextSource } from '../models/full-text.ts';
import type { HighlightColor } from '../services/user-highlight-service.ts';
import { linkedDoi, safeCatalogUrl, safeExternalUrl } from './external-url.ts';
import { FORMULA_GAP } from './figure-pdf-page.ts';
import { normalizeArxivId } from './public-navigation.ts';
import { READER_ASSETS_URL } from './reader-assets.ts';

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'break' }
  | { t: 'em' | 'strong' | 'sup' | 'sub' | 'code'; children: Inline[] }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'ref'; target: string; cites?: true; children: Inline[] }
  | { t: 'highlight'; token: string; color: HighlightColor; children: Inline[] }
  | { t: 'language'; lang: string; children: Inline[] }
  | { t: 'math'; mathml: string; tex?: string }
  | { t: 'formula-image'; src: string };

export type FigureInset = { src: string; fallback?: string; width: number; height: number };
/** A missing panel keeps its caption and original index with an empty src. */
export type FigureImage = { src: string; panelIndex?: number; fallback?: string; insets?: FigureInset[]; alt?: string; width?: number; height?: number; mimeType?: string; id?: string; label?: string; caption?: Inline[]; passage?: string };

export type Cell = { header: boolean; colSpan: number; rowSpan: number; content: Inline[] };

/** A display formula: its TeX when the source kept it, its MathML, or only a picture of it. */
export type Formula = { mathml?: string; tex?: string; image?: string };

export type Block = (
  | { t: 'pdf-only'; passages: number }
  | { t: 'heading'; level: number; id?: string; label?: string; children: Inline[] }
  | { t: 'p'; children: Inline[] }
  | ({ t: 'equation'; id?: string; label?: string } & Formula)
  | { t: 'list'; ordered: boolean; items: Inline[][]; itemBlocks?: Block[][] }
  | { t: 'figure'; id?: string; label?: string; images: FigureImage[]; caption: Inline[]; passage?: string }
  | { t: 'table'; id?: string; label?: string; caption: Inline[]; rows: Cell[][] }
) & { lang?: string };

/**
 * A cited work, read into fields where the source structures it (JATS
 * citations, LaTeXML's author/title/venue blocks). `text` holds the whole
 * citation as one line when it does not, and is empty when the fields do.
 */
export type Reference = {
  id: string;
  label: string;
  authors: string[];
  year?: string;
  title?: string;
  venue?: string;
  doi?: string;
  pmid?: string;
  arxiv?: string;
  url?: string;
  text: string;
};

export type Note = { id: string; label: string; content: Inline[] };

export type FullText = {
  source: FullTextSource | 'editor';
  sourceUrl: string;
  oversizedForTranslation?: boolean;
  license?: string;
  lang?: string;
  /** Affiliation text explicitly marked in this paper's source, without inferred institution identities. */
  affiliations?: string[];
  title?: Extract<Block, { t: 'heading' }>;
  abstract: Block[];
  body: Block[];
  /** Where the title-page blocks left out of `body` stood among the source's blocks; see `bodyPassage`. */
  leftOut?: number[];
  /** The names of a composed document's blocks; absent, names follow position. */
  passages?: { abstract: string[]; body: string[]; title?: true };
  /** Document-defined math macros (backslash-prefixed keys) for formula rendering; absent for Original or TeX4ht documents. */
  mathMacros?: Record<string, string>;
  references: Reference[];
  notes: Note[];
  /** Source conversion markers, including excluded front matter; translation uses this gate. */
  conversionErrors: number;
  readingIssues?: { kind: 'figure' | 'conversion'; target?: string; label?: string }[];
};

// This is the subset of the DOM used by the browser and the Worker's HTML parser.
type PaperNode = {
  nodeType: number;
  textContent: string | null;
  childNodes: Iterable<PaperNode>;
  cloneNode(deep?: boolean): PaperNode;
};

type PaperElements = ArrayLike<PaperElement> & Iterable<PaperElement>;
type PaperSelectors = {
  querySelector(selector: string): PaperElement | null;
  querySelectorAll(selector: string): PaperElements & { forEach(callback: (element: PaperElement) => void): void };
  getElementsByTagName(name: string): PaperElements;
  getElementsByTagNameNS(namespace: string | null, name: string): PaperElements;
};

type PaperElement = PaperNode & PaperSelectors & {
  id: string;
  localName: string;
  previousElementSibling: PaperElement | null;
  namespaceURI: string | null;
  outerHTML: string;
  ownerDocument: PaperDocument;
  attributes: Iterable<{ localName: string; value: string }>;
  children: PaperElements;
  classList: { contains(name: string): boolean };
  getAttribute(name: string): string | null;
  getAttributeNS(namespace: string | null, name: string): string | null;
  setAttribute(name: string, value: string): void;
  closest(selector: string): PaperElement | null;
  append(...nodes: (PaperNode | string)[]): void;
  remove(): void;
};

type PaperDocument = PaperSelectors & {
  documentElement: PaperElement;
  createElementNS(namespace: string | null, name: string): PaperElement;
};

type PaperInstruction = PaperNode & { target: string; data: string };

function parseBrowserDocument(source: string, format: 'text/html' | 'application/xml'): PaperDocument {
  const { DOMParser } = globalThis as typeof globalThis & {
    DOMParser: new () => { parseFromString(input: string, type: typeof format): PaperDocument };
  };
  return new DOMParser().parseFromString(source, format);
}

const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';
const MATHML_ELEMENTS = new Set([
  'math', 'semantics', 'annotation', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'ms', 'mfrac', 'msqrt', 'mroot',
  'mstyle', 'merror', 'mpadded', 'mphantom', 'mfenced', 'menclose', 'msub', 'msup', 'msubsup', 'munder', 'mover',
  'munderover', 'mmultiscripts', 'mprescripts', 'none', 'mtable', 'mtr', 'mtd', 'mlabeledtr',
]);
const TEX_DELIMITER_SIZES = new Set(['1.19em', '1.61em', '2.03em', '2.45em']);
const MATHML_ATTRIBUTES = new Set([
  'display', 'mathvariant', 'stretchy', 'fence', 'separator', 'accent', 'accentunder', 'lspace', 'rspace', 'form',
  'columnalign', 'rowalign', 'columnspan', 'rowspan', 'linethickness', 'movablelimits', 'largeop', 'symmetric',
  'minsize', 'maxsize', 'scriptlevel', 'displaystyle', 'encoding', 'notation', 'open', 'close', 'separators', 'alttext',
  'width', 'height', 'depth', 'voffset',
]);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const PROCESSING_INSTRUCTION_NODE = 7;

const mo = (document: PaperDocument, text: string) => {
  const out = document.createElementNS(MATHML_NS, 'mo');
  out.textContent = text;
  return out;
};

// Browsers dropped `mfenced` with MathML Core, so a JATS formula that uses it
// lost its brackets. It becomes the row of operators it stands for.
function unfence(source: PaperElement): PaperElement {
  const document = source.ownerDocument;
  const out = document.createElementNS(MATHML_NS, 'mrow');
  const separators = (source.getAttribute('separators') ?? ',').replace(/\s/g, '');
  const parts = [...source.children].map(cleanMath).filter((part): part is PaperElement => Boolean(part));
  out.append(mo(document, source.getAttribute('open') ?? '('));
  parts.forEach((part, index) => {
    if (index > 0 && separators) out.append(mo(document, separators[Math.min(index - 1, separators.length - 1)]));
    out.append(part);
  });
  out.append(mo(document, source.getAttribute('close') ?? ')'));
  return out;
}

function cleanMath(source: PaperElement): PaperElement | null {
  const name = source.localName;
  if (!MATHML_ELEMENTS.has(name)) return null;
  if (name === 'mfenced') return unfence(source);
  const out = source.ownerDocument.createElementNS(MATHML_NS, name);
  for (const attr of source.attributes) {
    if (MATHML_ATTRIBUTES.has(attr.localName)) out.setAttribute(attr.localName, attr.value);
  }
  if (name === 'mo' && !source.children.length) {
    const fence = source.getAttribute('fence');
    let size;
    if (fence === 'true') {
      size = source.getAttribute('mathsize') ?? source.closest('mstyle[mathsize]')?.getAttribute('mathsize');
    } else if (fence === 'false' && source.getAttribute('form') === 'infix' && source.getAttribute('stretchy') === 'false') {
      size = source.getAttribute('mathsize');
    }
    if (size && TEX_DELIMITER_SIZES.has(size) && source.textContent?.trim()) out.setAttribute('mathsize', size);
  }
  for (const child of source.childNodes) {
    if (child.nodeType === TEXT_NODE) out.append(child.textContent ?? '');
    else if (child.nodeType === ELEMENT_NODE) {
      const clean = cleanMath(child as PaperElement);
      if (clean) out.append(clean);
    }
  }
  return out;
}

const mathml = (el: PaperElement) => cleanMath(el)?.outerHTML ?? '';

/**
 * Rebuilds a serialized MathML fragment (one `<math>` element, or sibling `<math>` elements from an
 * aligned display equation) strictly through the `cleanMath` allowlist.
 * Returns `''` when any non-`<math>` element, non-whitespace text, or invalid fragment is present,
 * or when `DOMParser` is unavailable.
 */
export function sanitizeMathMl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || typeof (globalThis as { DOMParser?: unknown }).DOMParser !== 'function') return '';
  try {
    const doc = parseBrowserDocument(`<!doctype html><body>${trimmed}</body>`, 'text/html');
    const body = doc.querySelector('body');
    if (!body) return '';
    const parts: string[] = [];
    for (const node of body.childNodes) {
      if (node.nodeType === TEXT_NODE) {
        if (node.textContent?.trim()) return '';
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) return '';
      const el = node as PaperElement;
      if (el.localName !== 'math') return '';
      const cleaned = cleanMath(el)?.outerHTML;
      if (!cleaned) return '';
      parts.push(cleaned);
    }
    return parts.join('');
  } catch {
    return '';
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const XHTML_NS = 'http://www.w3.org/1999/xhtml';
// Keyed in lower case: a parser without SVG's case table leaves `foreignobject`.
const xmlNames = (names: string) => new Map(names.split(' ').map(name => [name.toLowerCase(), name]));
// No element here draws another one again: a chain of reused shapes can turn a small file into more than a browser can draw.
const PICTURE_ELEMENTS = xmlNames('svg g path rect circle ellipse line polyline polygon text defs clipPath linearGradient radialGradient stop foreignObject');
const PICTURE_ATTRIBUTES = xmlNames('class id width height viewBox x y x1 y1 x2 y2 cx cy r rx ry d points transform fill stroke stroke-width stroke-dasharray stroke-dashoffset stroke-linejoin stroke-linecap stroke-miterlimit stroke-opacity fill-opacity fill-rule clip-rule clip-path opacity color overflow offset stop-color stop-opacity gradientTransform gradientUnits preserveAspectRatio font-size font-weight font-style text-anchor dx dy');
const PICTURE_INK = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text']);
const PICTURE_TEXT = new Set(['span', 'div', 'p', 'br', 'sub', 'sup', 'em', 'i', 'b', 'strong', 'cite']);
const PICTURE_STYLES = new Set(['fill', 'stroke', 'color', 'font-size', 'width', 'height', 'vertical-align', 'text-align', 'transform']);
const PICTURE_LENGTH = 1024 * 1024;
export const PICTURE_SIDE = 8192;
// An image cannot read the page's stylesheet. These rules place a label in the box LaTeXML
// measured for it and give LaTeXML's font classes a system font of about the same width.
const PICTURE_STYLE = [
  'text,foreignObject{font:13px "Times New Roman",Times,serif}',
  '.ltx_foreignobject_container{display:flex;align-items:end;width:100%;height:100%}',
  '.ltx_foreignobject_container:has(>.ltx_foreignobject_content>math:only-child){align-items:center}',
  '.ltx_foreignobject_container:has(>.ltx_foreignobject_content>.ltx_minipage){align-items:start}',
  '.ltx_foreignobject_content{display:block;line-height:1.2;text-align:left;white-space:nowrap}',
  '.ltx_minipage,.ltx_parbox,.ltx_inline-block{display:inline-block;white-space:normal}',
  '.ltx_p,.ltx_listingline{display:block}',
  '.ltx_listingline{white-space:pre}',
  '.ltx_tabular,.ltx_eqn_table{display:inline-table}',
  '.ltx_tr,.ltx_eqn_row{display:table-row}',
  '.ltx_td,.ltx_th,.ltx_eqn_cell{display:table-cell;padding:0 .25em}',
  '.ltx_font_bold{font-weight:bold}.ltx_font_medium{font-weight:normal}',
  '.ltx_font_italic{font-style:italic}.ltx_font_slanted{font-style:oblique}.ltx_font_upright{font-style:normal}',
  '.ltx_font_smallcaps{font-variant:small-caps}',
  '.ltx_font_serif{font-family:"Times New Roman",Times,serif}',
  '.ltx_font_sansserif{font-family:Helvetica,Arial,sans-serif}',
  '.ltx_font_typewriter{font-family:Menlo,Courier,monospace;font-size:.875em}',
  '.ltx_align_left{text-align:left}.ltx_align_center{text-align:center}.ltx_align_right{text-align:right}',
  '.ltx_font_nullfont{display:none}',
].join('');

const xmlText = (text: string) => text.replace(/[^\t\n\r -\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const absoluteUrl = (value: string | null, base: string) => {
  if (!value) return null;
  try {
    return safeCatalogUrl(new URL(value, base).toString()) || null;
  } catch {
    return null;
  }
};

const hasClass = (el: PaperElement, name: string) => el.classList?.contains(name) ?? false;

function arxivImage(graphic: PaperElement, url: string): FigureImage | null {
  const vector = graphic.localName === 'object' && graphic.getAttribute('type')?.toLowerCase() === 'image/svg+xml';
  if (graphic.localName !== 'img' && !vector) return null;
  const fromSource = (path: string | null) => {
    const src = absoluteUrl(path, url);
    return src && new URL(src).origin === new URL(url).origin ? src : undefined;
  };
  const src = fromSource(graphic.getAttribute(vector ? 'data' : 'src'));
  if (!src || (vector && !/\.svg$/i.test(new URL(src).pathname))) return null;
  const backup = vector ? graphic.querySelector(':scope > img') : null;
  const fallback = backup && fromSource(backup.getAttribute('src'));
  const alt = (graphic.getAttribute('alt') ?? backup?.getAttribute('alt'))?.trim();
  const width = Number(graphic.getAttribute('width'));
  const height = Number(graphic.getAttribute('height'));
  return {
    src, ...(fallback && fallback !== src && { fallback }),
    alt: alt && alt !== 'Refer to caption' && alt !== '[Uncaptioned image]' ? alt : undefined,
    ...(Number.isFinite(width + height) && width > 0 && height > 0 && { width, height }),
  };
}

export const MAX_FIGURE_INSETS = 8;

// A saved reader version may have a local document URL. Each inset still
// identifies the arXiv article directory it was published under.
export function insetSource(src: string) {
  return src.match(/^(https:\/\/(?:arxiv\.org|ar5iv(?:\.labs\.arxiv)?\.org)\/html\/(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v[1-9]\d*)?)\/[^?#]+$/)?.[1];
}

/**
 * Rebuild a TikZ drawing as a passive image. HTML images in foreignObject
 * keep their place as empty spans until the reader can supply all their pixels.
 */
function pictureImage(svg: PaperElement, url?: string, articleUrl = url): FigureImage | null {
  const insets: FigureInset[] = [];
  let texLabels = 0;
  const width = Number(svg.getAttribute('width'));
  const height = Number(svg.getAttribute('height'));
  // \resizebox draws a picture at one size and shows it at another; the reader sizes figures by the shown one.
  const resized = Number(svg.closest('.ltx_transformed_inner')?.getAttribute('style')?.match(/scale\(\s*([\d.]+)/)?.[1]);
  const scale = resized > 0 ? resized : 1;
  // A mark a few points wide positions something else on the page; it is not a picture.
  if (!(width >= 8 && height >= 8 && Math.max(width, height) * Math.max(scale, 1) <= PICTURE_SIDE)) return null;
  let refused = false;
  let drawn = false;
  // A reference stays inside the picture: a clip path or a gradient. A backslash can spell `url(` in CSS.
  const local = (value: string) => !/url\s*\(|\\/i.test(value) || /^url\(#[\w.:-]+\)$/.test(value);
  const hidden = (el: PaperElement) => /(?:^|\s)ltx_(?:h|v)?phantom(?:\s|$)/.test(el.getAttribute('class') ?? '')
    || el.getAttribute('visibility')?.trim().toLowerCase() === 'hidden'
    || /(?:^|;)\s*visibility\s*:\s*hidden\s*(?:!important\s*)?(?:;|$)/i.test(el.getAttribute('style') ?? '');
  const attributes = (el: PaperElement, picture: boolean) => {
    const out = new Map<string, string>();
    for (const attr of el.attributes) {
      const key = attr.localName.toLowerCase().replace(/^xlink:/, '');
      const value = attr.value.trim();
      if (key === 'class') {
        const classes = value.split(/\s+/).filter(name => /^ltx_[\w-]+$/.test(name)).join(' ');
        if (classes) out.set('class', classes);
      } else if (key === 'style') {
        // arXiv's stylesheet reads a label's colour from this variable; an image has no such stylesheet.
        const style = value.split(';').map(declaration => declaration.trim()
          .replace(/^--ltx-fg-color\s*:/, 'color:')
          .replace(/^--ltx-box-width\s*:\s*(\d+(?:\.\d+)?(?:em|pt|px|%))$/i, 'width:$1')).filter(declaration => {
          const at = declaration.indexOf(':');
          return at > 0 && PICTURE_STYLES.has(declaration.slice(0, at).trim().toLowerCase()) && local(declaration.slice(at + 1).trim())
            && /^[\w\s.,%#()+-]+$/.test(declaration.slice(at + 1));
        }).join(';');
        if (style) out.set('style', style);
      } else if (picture && PICTURE_ATTRIBUTES.has(key)) {
        if (local(value)) out.set(PICTURE_ATTRIBUTES.get(key)!, value);
      }
    }
    // A phantom reserves space for the label that the next layer actually prints.
    if (hidden(el)) {
      out.set('style', [out.get('style'), 'visibility:hidden'].filter(Boolean).join(';'));
    }
    return out;
  };
  const open = (name: string, attrs: Iterable<[string, string]>) =>
    `<${name}${[...attrs].map(([key, value]) => ` ${key}="${xmlText(value)}"`).join('')}>`;
  const content = (el: PaperElement, build: (child: PaperElement) => string) => {
    let out = '';
    for (const child of el.childNodes) {
      if (child.nodeType === TEXT_NODE) out += xmlText(child.textContent ?? '');
      else if (child.nodeType === ELEMENT_NODE) out += build(child as PaperElement);
    }
    return out;
  };
  // Cleaned MathML holds only allowlisted elements and attributes.
  const math = (el: PaperElement, top = true): string => open(el.localName, [
    ...(top ? [['xmlns', MATHML_NS] as [string, string]] : []),
    ...[...el.attributes].map(attr => [attr.localName, attr.value] as [string, string]),
  ]) + `${content(el, child => math(child, false))}</${el.localName}>`;
  // `context` is where the element stands: among shapes, directly in a foreignObject, or deeper in its text.
  const build = (el: PaperElement, context: 'shapes' | 'object' | 'text', concealed = false): string => {
    const key = el.localName.toLowerCase();
    const invisible = concealed || hidden(el);
    const textLayer = (value: string) => hidden(el) ? `<span xmlns="${XHTML_NS}" style="visibility:hidden">${value}</span>` : value;
    if (context !== 'shapes' && url && (key === 'object' || key === 'img')) {
      const image = arxivImage(el, url);
      if (!image?.width || !image.height || Math.max(image.width, image.height) > PICTURE_SIDE || insets.length >= MAX_FIGURE_INSETS) {
        refused = true;
        return '';
      }
      const { src, width, height, fallback } = image;
      const source = insetSource(src);
      if (!source || (source !== articleUrl && source.replace(/v\d+$/, '') !== articleUrl) || (insets.length && source !== insetSource(insets[0].src))) {
        refused = true;
        return '';
      }
      insets.push({ src, width, height, ...(fallback && insetSource(fallback) === source && { fallback }) });
      if (!invisible) drawn = true;
      return textLayer(`<span xmlns="${XHTML_NS}" class="ltx_reader_inset"></span>`);
    }
    if (url && (hasClass(el, 'ltx_reader_inset') || hasClass(el, 'ltx_reader_tex') || hasClass(el, 'ltx_ERROR'))) refused = true;
    if (context !== 'shapes' && key === 'math') {
      const clean = cleanMath(el);
      if (clean && (!url || clean.textContent?.trim() || clean.querySelector('mspace'))) {
        if (!url || (!invisible && [...clean.querySelectorAll('mi, mn, mo, ms, mtext')]
          .some(token => token.textContent?.trim() && !token.closest('mphantom, annotation')))) drawn = true;
        if (url && /^\\scriptstyle\b/.test(el.getAttribute('alttext') ?? '')) {
          return textLayer(`<span xmlns="${XHTML_NS}" style="font-size:70%">${math(clean)}</span>`);
        }
        return textLayer(math(clean));
      }
      // Some LaTeXML overlays contain XMath and the original TeX only.
      const tex = el.getAttribute('tex');
      if (url && tex && tex.length <= 2048 && el.querySelector('xmath xmtok') && texLabels < 64) {
        texLabels++;
        return textLayer(`<span xmlns="${XHTML_NS}" class="ltx_reader_tex">${xmlText(tex)}</span>`);
      }
    }
    if (context !== 'shapes' && key === 'a') return textLayer(content(el, child => build(child, context, invisible)));
    const shape = key === 'svg' || context === 'shapes';
    const name = shape ? PICTURE_ELEMENTS.get(key) : PICTURE_TEXT.has(key) ? key : undefined;
    if (!name) {
      refused = true;
      return '';
    }
    // On reload, hidden text from an earlier reader must not invalidate a saved paper.
    if ((!invisible || !url) && (shape ? PICTURE_INK.has(key)
      : hasClass(el, 'ltx_reader_inset') || [...el.childNodes].some(node => node.nodeType === TEXT_NODE && node.textContent?.trim()))) drawn = true;
    const attrs = attributes(el, shape);
    if (el === svg && !attrs.has('viewBox')) {
      // LaTeXML places axis labels just outside an overflowing plot. A standalone
      // image clips them at its viewport even with overflow="visible".
      const padding = attrs.get('overflow') === 'visible' && el.querySelector('foreignObject object, foreignobject object') ? 16 : 0;
      attrs.set('viewBox', `${-padding} ${-padding} ${width + 2 * padding} ${height + 2 * padding}`);
    }
    const namespace = key === 'svg' ? SVG_NS : context === 'object' ? XHTML_NS : '';
    const inside = !shape ? 'text' : key === 'foreignobject' ? 'object' : 'shapes';
    return open(name, [...(namespace ? [['xmlns', namespace] as [string, string]] : []), ...attrs])
      + (el === svg ? `<style>${xmlText(PICTURE_STYLE)}</style>` : '')
      + `${content(el, child => build(child, inside, invisible || key === 'defs'))}</${name}>`;
  };
  const source = build(svg, 'shapes');
  // LaTeXML can leave a picture it could not convert as an empty frame.
  if (refused || !drawn || (texLabels && !insets.length)) return null;
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
  const shown = (length: number) => Math.round(length * scale * 100) / 100;
  return src.length > PICTURE_LENGTH ? null : { src, width: shown(width), height: shown(height), ...(insets.length && { insets }) };
}

/** Rebuilds an inline SVG string strictly through the `pictureImage` allowlist into a safe data URL. */
export function sanitizeSvgDataUrl(rawSvg: string, insetCount = 0): string | null {
  const trimmed = rawSvg.trim();
  if (!trimmed || typeof (globalThis as { DOMParser?: unknown }).DOMParser !== 'function') return null;
  try {
    const doc = parseBrowserDocument(trimmed, 'application/xml');
    const root = doc.documentElement;
    if (!root || root.localName.toLowerCase() !== 'svg') return null;
    if (root.querySelectorAll('span.ltx_reader_inset').length !== insetCount) return null;
    const labels = [...root.querySelectorAll('span.ltx_reader_tex')];
    if (labels.length > 64 || labels.some(label => !insetCount || (label.textContent?.length ?? 0) > 2048)) return null;
    // Allow idempotent re-sanitization of SVGs already built by `pictureImage`, which prepends `PICTURE_STYLE`.
    for (const child of [...root.children]) {
      if (child.localName.toLowerCase() === 'style' && child.textContent === PICTURE_STYLE) {
        child.remove();
        break;
      }
    }
    // Normalize CSS length units (e.g. `120pt`/`120px`) or `viewBox` dimensions for TeX4ht-generated SVG assets.
    const unitNumber = (attr: string | null) => {
      if (!attr) return NaN;
      const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px|pt)?\s*$/i.exec(attr);
      return match ? Number(match[1]) : NaN;
    };
    let w = unitNumber(root.getAttribute('width'));
    let h = unitNumber(root.getAttribute('height'));
    if (!(w > 0 && h > 0)) {
      const vb = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
        w = vb[2];
        h = vb[3];
      }
    }
    if (w > 0 && h > 0) {
      root.setAttribute('width', String(w));
      root.setAttribute('height', String(h));
    }
    return pictureImage(root)?.src ?? null;
  } catch {
    return null;
  }
}

const INLINE_TAGS: Record<string, 'em' | 'strong' | 'sup' | 'sub' | 'code'> = {
  em: 'em', i: 'em', italic: 'em',
  strong: 'strong', b: 'strong', bold: 'strong',
  sup: 'sup', sub: 'sub',
  code: 'code', tt: 'code', monospace: 'code',
};

type InlineRules = {
  skip: (el: PaperElement) => boolean;
  ref: (el: PaperElement) => string | null;
  link: (el: PaperElement) => string | null;
  /** The TeX a source kept beside a formula's MathML. */
  tex: (math: PaperElement) => string | undefined;
  /** An element a source renders as something of its own: a footnote mark, a pictured formula. */
  replace?: (el: PaperElement) => Inline | Inline[] | null;
};

function inlines(node: PaperNode, rules: InlineRules): Inline[] {
  const out: Inline[] = [];
  for (const child of node.childNodes) {
    if (child.nodeType === TEXT_NODE) {
      const text = child.textContent ?? '';
      const previous = out.at(-1);
      if (previous?.t === 'text') previous.text += text;
      else if (text) out.push({ t: 'text', text });
      continue;
    }
    if (child.nodeType !== ELEMENT_NODE) continue;
    const el = child as PaperElement;
    if (el.localName === 'math') {
      out.push({ t: 'math', mathml: mathml(el), tex: rules.tex(el) });
      continue;
    }
    const replacement = rules.replace?.(el);
    if (replacement) {
      out.push(...(Array.isArray(replacement) ? replacement : [replacement]));
      continue;
    }
    if (rules.skip(el)) continue;
    const target = rules.ref(el);
    if (target) {
      out.push({ t: 'ref', target, children: inlines(el, rules) });
      continue;
    }
    const href = rules.link(el);
    if (href) {
      out.push({ t: 'link', href, children: inlines(el, rules) });
      continue;
    }
    const tag = hasClass(el, 'ltx_font_typewriter') ? 'code' : INLINE_TAGS[el.localName];
    if (tag) out.push({ t: tag, children: inlines(el, rules) });
    else out.push(...inlines(el, rules));
  }
  return out;
}

const flatText = (content: Inline[], formula: string): string => content.map(item => (item.t === 'text' ? item.text : item.t === 'break' ? '\n'
  : item.t === 'math' || item.t === 'formula-image' ? formula : 'children' in item ? flatText(item.children, formula) : '')).join('');

export const plainText = (content: Inline[]): string => flatText(content, '');

/** A caption as the search of the PDF reads it, each formula marked as a gap. */
export const captionSearchText = (content: Inline[]): string => flatText(content, FORMULA_GAP);

/** Every run of inline content a block holds, its caption and table cells included. */
export function blockInlines(block: Block): Inline[][] {
  switch (block.t) {
    case 'pdf-only': return [];
    case 'heading':
    case 'p': return [block.children];
    case 'list': return block.items;
    case 'figure': return [...block.images.flatMap(image => image.caption ? [image.caption] : []), block.caption];
    case 'table': return [block.caption, ...block.rows.flatMap(row => row.map(cell => cell.content))];
    case 'equation': return [];
  }
}

/**
 * The name a body block's highlights are saved under: its number among the
 * blocks the source holds, so it also counts the ones left out of `body`.
 */
type PassageDocument = Partial<Pick<FullText, 'source' | 'sourceUrl' | 'passages'>>;
export const passagePrefix = (doc: PassageDocument) => doc.source === 'editor'
  ? `e:${doc.sourceUrl?.replace('papertok-editor://', '').slice(0, 16) ?? ''}:` : '';

/** Original and compiled revisions never share positional annotation anchors. */
export const abstractPassage = (doc: PassageDocument, index: number) => doc.passages?.abstract[index] ?? `${passagePrefix(doc)}a${index}`;

export function bodyPassage(doc: Pick<FullText, 'leftOut' | 'body'> & PassageDocument, index: number) {
  const named = doc.passages?.body[index];
  if (named !== undefined) return named;
  const block = doc.body[index];
  if (block?.t === 'figure' && block.passage) return `${passagePrefix(doc)}${block.passage}`;
  let number = index;
  // Recovered figures were absent when existing bN annotations were saved.
  for (const earlier of doc.body.slice(0, index)) if (earlier.t === 'figure' && earlier.passage) number -= 1;
  for (const position of doc.leftOut ?? []) if (position <= number) number += 1;
  return `${passagePrefix(doc)}b${number}`;
}

export const hasPdfPassages = (doc: FullText) => [...doc.abstract, ...doc.body].some(block => block.t === 'pdf-only');

const WORDS_PER_MINUTE = 230;

export function readingMinutes(doc: FullText) {
  const words = [...doc.abstract, ...doc.body].flatMap(blockInlines).map(plainText).join(' ').split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

// The parsers name a link's target, not what it is; one into the references is a citation.
function withCitations(doc: FullText): FullText {
  const references = new Set(doc.references.map(reference => reference.id));
  const mark = (content: Inline[]) => content.forEach(item => {
    if (item.t === 'ref' && references.has(item.target)) item.cites = true;
    if ('children' in item) mark(item.children);
  });
  [...doc.abstract, ...doc.body].forEach(block => blockInlines(block).forEach(mark));
  doc.notes.forEach(note => mark(note.content));
  return doc;
}

const hasMath = (content: Inline[]) => content.some(item => item.t === 'math' || item.t === 'formula-image');

const clean = (value: string | null | undefined) => (value || '').replace(/\s+/g, ' ').trim();

// Placeholders for the boundaries an affiliation's markup draws: a line break or
// field, and a footnote mark that opens another affiliation.
const AFFILIATION_LINE = '\u0001';
const AFFILIATION_START = '\u0002';
const AFFILIATION_MARK = /^(?:\d{1,2}|[a-z]|[*∗†‡§¶#⋆]+)(?:\s*,\s*(?:\d{1,2}|[a-z]|[*∗†‡§¶#⋆]+))*$/u;
// A line ending this way is unfinished, so the next line continues it.
const AFFILIATION_CONTINUES = /(?:[,;:&(]|\b(?:of|and|for|de|di))$/;

function withoutNames(text: string, authors: string[]) {
  let rest = text;
  for (const name of authors) rest = rest.split(name).join(' ');
  return rest;
}

// The statements one affiliation element holds, with their punctuation intact
// so a statement that ends unfinished can be continued by the next element.
function affiliationStatements(element: PaperElement, authors: string[] = []): string[] {
  const clone = element.cloneNode(true) as PaperElement;
  clone.querySelectorAll('script, style, template, noscript, label, fn, corresp, email, institution-id, ext-link[ext-link-type="email"], a[href^="mailto:"], .ltx_note, .ltx_tag, .ltx_contact_name, .ltx_role_email, .ltx_role_correspondence, .ltx_ERROR')
    .forEach(part => part.remove());
  const textOf = (node: PaperNode): string => {
    if (node.nodeType === TEXT_NODE) return node.textContent ?? '';
    if (node.nodeType !== ELEMENT_NODE) return '';
    const el = node as PaperElement;
    const text = [...node.childNodes].map(textOf).join('');
    if (el.localName === 'sup') return AFFILIATION_MARK.test(clean(text)) ? AFFILIATION_START : '';
    return /^(br|p|div|address|institution|institution-wrap|addr-line|city|state|country|postal-code)$/.test(el.localName)
      ? `${AFFILIATION_LINE}${text}${AFFILIATION_LINE}` : text;
  };
  const onlyNames = (text: string) => authors.length > 0 && /^(?:[\s,;&]|\band\b)*$/i.test(withoutNames(text, authors));
  const line = (value: string) => {
    const text = clean(value
      .replace(/\{[^{}]*\}@[^\s<>@]+/g, '')
      .replace(/(?:e-?mails?\s*:\s*)?[^\s<>@]+@[^\s<>@]+/gi, ''));
    // The authors' own names, as a line or as a label before the address.
    if (onlyNames(text)) return '';
    const label = /^([^:]+):\s*/.exec(text);
    return label && onlyNames(label[1]) ? text.slice(label[0].length) : text;
  };
  // A mark between a word and the rest of its line ("University X†, Westfield") is a note on that
  // affiliation, not the number of the next one.
  return textOf(clone).replace(new RegExp(`(?<=[\\p{L}\\p{N}])${AFFILIATION_START}(?=[,;:.)])`, 'gu'), '').split(AFFILIATION_START).map(statement => statement.split(AFFILIATION_LINE)
    .map(line)
    .filter(text => /[\p{L}\p{N}]/u.test(text))
    .reduce((text, next) => {
      if (!text || /^[,;:.)]/.test(next)) return text + next;
      return `${text}${AFFILIATION_CONTINUES.test(text) ? ' ' : ', '}${next}`;
    }, ''))
    .filter(Boolean);
}

function affiliationText(statement: string): string {
  const text = statement
    // elsarticle's \affiliation{organization=…, city=…} keys.
    .replace(/(^|[,;]\s*)(?:organization|addressline|city|postcode|state|country)\s*=\s*/gi, '$1')
    .replace(/^(?:current|present|permanent) address\s*:\s*/i, '')
    .replace(/^[,;:\s]+|[,;:\s]+$/g, '');
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  // Author notes sometimes receive the affiliation class during conversion, and
  // so do pointers to affiliations printed elsewhere and IEEE author lines.
  return /equal(?:ly)? contribut|contribut(?:ed|ion) equally|correspond(?:ing|ence)|\baffiliations? (?:are|is) (?:listed|given|provided)\b|\b(?:member|fellow),? ieee\b/i.test(text) ? '' : text;
}

const rows = (table: PaperElement, rules: InlineRules): Cell[][] =>
  [...table.querySelectorAll('tr')].map(tr =>
    [...tr.children]
      .filter(cell => cell.localName === 'td' || cell.localName === 'th')
      .map(cell => ({
        header: cell.localName === 'th' || hasClass(cell, 'ltx_th') || cell.closest('thead') !== null,
        colSpan: Number(cell.getAttribute('colspan')) || 1,
        rowSpan: Number(cell.getAttribute('rowspan')) || 1,
        content: inlines(cell, rules),
      })));


/**
 * The year, DOI and arXiv id a citation line names. The year is the last
 * 1800–2099 number that does not head a decimal, so "arXiv:1810.04805" is not
 * the year 1810.
 */
export function citationFacts(line: string) {
  return {
    year: line.match(/\b(1[89]|20)\d{2}\b(?!\.\d)/g)?.at(-1),
    doi: line.match(/\b10\.\d{4,9}\/\S*[^\s.,;)]/)?.[0],
    // An arXiv id in either form: 1810.04805, or an archive's own, hep-ex/9807003.
    // The old form is read only where arXiv is named: an `abs/` path elsewhere,
    // such as ScienceDirect's `abs/pii/0550321377903844`, holds no arXiv id, and
    // `submit/1234567` is a submission's temporary number, not a paper's id.
    arxiv: line.match(/arXiv:\s?(\d{4}\.\d{4,5}(?!\d)|(?!submit\/)[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7}(?!\d))/i)?.[1]
      ?? line.match(/arxiv\.org\/abs\/((?!submit\/)[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7})(?!\d)/i)?.[1]
      ?? line.match(/abs\/(\d{4}\.\d{4,5})(?!\d)/)?.[1],
  };
}

// arXiv's own DOI names an arXiv paper, so the reference opens it through
// arXiv by its id: OpenAlex knew only 414 of the 1,030 arXiv DOIs checked on
// 2026-11-28. An old-style id takes arXiv's canonical form, the archive in
// lower case and no subject class: arxiv.org/abs/math.GT/0309136 redirects
// to math/0309136.
function referenceIds(doi: string | undefined, arxiv: string | undefined) {
  const arxivDoi = doi?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
  const fromDoi = arxivDoi ? normalizeArxivId(arxivDoi).replace(/v\d+$/, '') : '';
  const id = arxiv ?? (fromDoi || undefined);
  return {
    doi: fromDoi ? undefined : doi,
    arxiv: id?.replace(/^([a-z-]+)(?:\.[a-z-]+)?\/(\d{7})$/i, (_, archive: string, number: string) => `${archive.toLowerCase()}/${number}`),
  };
}

/**
 * What to search PaperTok for when a reference names no paper it can open: the
 * reference's title, or the quoted title of a citation LaTeXML left as one
 * line (`Abadie, A. (2005): “Semiparametric Difference-in-Differences
 * Estimators,” Review of Economic Studies`). A quoted title closes with its own
 * comma, period or question mark inside the quotes; a quoted phrase without
 * one, such as a "dark matter" in the text, is not taken. '' when there is
 * neither.
 */
export function referenceSearchTitle(reference: Reference) {
  if (reference.title) return reference.title;
  const quoted = reference.text.match(/“([^”]{8,300}?[,.?!])”|"([^"]{8,300}?[,.?!])"/);
  return (quoted?.[1] ?? quoted?.[2] ?? '').replace(/[\s,.]+$/, '');
}

// LaTeXML splits a bibliography entry into blocks: authors, title, then
// venue and year, which an entry may not have. An entry in one block was not
// split, and stays text.
// arXiv appends two blocks of its own: "External Links:", whose external
// identifier is a bare arXiv id, and "Cited by: §1, §2". Neither is the venue.
// The external links can hold the entry's only identifiers: a DOI field is
// written as a "Document" link to doi.org (class `doi`), the entry's own DOI,
// and an eprint often only as a link to arxiv.org. Any other doi.org link, an
// erratum in a note or a dataset in the URL field, is read only when the entry
// has neither; otherwise a Zenodo DOI would open the dataset, not the paper.
function latexmlReference(item: PaperElement, index: number): Reference {
  const own = [...item.querySelectorAll('.ltx_bibblock')]
    .filter(block => !block.classList.contains('ltx_bib_cited') && !block.querySelector('.ltx_bib_links'));
  const blocks = own.map(block => clean(block.textContent));
  const all = blocks.join(' ');
  const facts = citationFacts(all);
  const external = [...item.querySelectorAll('.ltx_bib_links .ltx_bib_external')]
    .map(link => clean(link.textContent).match(/^(\d{4}\.\d{4,5})(v\d+)?$/)?.[1])
    .find(Boolean);
  const hrefs = [...item.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
  const fieldDoi = [...item.querySelectorAll('.ltx_bib_links a.doi')].map(a => linkedDoi(a.getAttribute('href'))).find(Boolean);
  const arxiv = facts.arxiv ?? (hrefs.map(href => normalizeArxivId(href).replace(/v\d+$/, '')).find(Boolean) || external);
  const ids = referenceIds(
    fieldDoi || facts.doi || (arxiv ? undefined : hrefs.map(href => linkedDoi(href)).find(Boolean)) || undefined,
    arxiv,
  );
  const split = blocks.length >= 2;
  const [authorLine = '', title = '', ...rest] = blocks;
  const link = hrefs.map(href => safeCatalogUrl(href)).find(Boolean);
  return {
    id: item.id,
    label: clean(item.querySelector('.ltx_tag_bibitem')?.textContent).replace(/^\[|\]$/g, '') || String(index + 1),
    authors: split ? authorLine.replace(/\.$/, '').split(/,\s*(?:and\s+)?|\s+and\s+/).map(clean).filter(Boolean) : [],
    year: facts.year,
    title: split ? title.replace(/\.$/, '') : undefined,
    venue: split ? rest.join(' ').replace(/,?\s*(1[89]|20)\d{2}[a-z]?\.?\s*$/, '').replace(/\.$/, '') || undefined : undefined,
    doi: ids.doi,
    arxiv: ids.arxiv,
    url: link || undefined,
    text: split ? '' : all,
  };
}

/**
 * The title page LaTeXML could not read, which arrives as loose paragraphs and
 * lists: the title, the authors and their addresses, keywords, links to the
 * code, a style file's warnings (2611.23053). It ends where the text starts:
 * at the first section when that is the introduction, or an abstract set as a
 * section; otherwise at a marked abstract that comes before any section. A
 * letter's text runs on from its abstract with no section, and stays. A title
 * page is shorter than the text after it; anything longer is kept.
 */
function titlePage(article: PaperElement) {
  const marks = [...article.querySelectorAll('.ltx_abstract, section, p.ltx_p, ul.ltx_itemize, ol.ltx_enumerate')];
  const section = marks.findIndex(el => el.localName === 'section');
  const abstract = marks.findIndex(el => hasClass(el, 'ltx_abstract'));
  const title = section < 0 ? '' : clean(marks[section].querySelector(':scope > .ltx_title')?.textContent);
  const opensText = /^[\divx.\s]*(introduction(\s+and\s.*)?|abstract)$/i.test(title);
  const end = opensText ? section : section < 0 || abstract < section ? abstract : -1;
  if (end < 0) return new Set<PaperElement>();
  // A float with no picture is read as the text it holds, and is the paper's.
  const before = marks.slice(0, end).filter(el => !el.closest('.ltx_abstract, figure'));
  const after = marks.slice(end + 1).filter(el => el.localName === 'p' && !el.closest('.ltx_abstract'));
  return new Set(before.length < after.length ? before : []);
}

// arXiv can answer an unversioned URL without redirecting. Its own download
// link identifies the version; links in the paper are citations, not evidence.
function arxivSourceUrl(doc: PaperDocument, url: string) {
  if (!URL.canParse(url)) return url;
  const source = new URL(url);
  if (source.origin !== 'https://arxiv.org' || source.username || source.password || source.search || source.hash) return url;
  const id = source.pathname.match(/^\/html\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})$/)?.[1];
  if (!id) return url;
  const versions = new Set<string>();
  const links = doc.querySelectorAll('.arxiv-html-site-chrome .ds-site-header .ds-site-header-tools a[title="Download PDF"][href]');
  for (const link of links) {
    if (link.closest('article')) continue;
    const href = link.getAttribute('href')!;
    if (!URL.canParse(href, url)) return url;
    const pdf = new URL(href, url);
    const prefix = `/pdf/${id}`;
    const version = pdf.pathname.startsWith(prefix) ? pdf.pathname.slice(prefix.length) : '';
    if (pdf.origin !== source.origin || pdf.username || pdf.password || pdf.search || pdf.hash || !/^v[1-9]\d*$/.test(version)) return url;
    versions.add(version);
  }
  const [version] = versions;
  return versions.size === 1 ? `${source.origin}/html/${id}${version}` : url;
}

export function parseArxivHtml(html: string, url: string, parse = (source: string): PaperDocument => parseBrowserDocument(source, 'text/html')): FullText | null {
  const doc = parse(html.replace(/\r\n?/g, '\n'));
  const article = doc.querySelector('article.ltx_document');
  const sourceUrl = arxivSourceUrl(doc, url);
  if (!article) return null;
  const notes: Note[] = [];
  const rules: InlineRules = {
    skip: el => hasClass(el, 'ltx_note_mark') || hasClass(el, 'ltx_note_outer') || el.localName === 'button',
    ref: el => {
      const href = el.localName === 'a' ? el.getAttribute('href') : null;
      return href?.startsWith('#') ? href.slice(1) : null;
    },
    link: el => (el.localName === 'a' ? absoluteUrl(el.getAttribute('href'), url) : null),
    tex: math => latexmlTex(math.getAttribute('alttext')),
    // A footnote is written where its mark is; it is read at the end.
    replace: el => {
      if (!hasClass(el, 'ltx_note') || !hasClass(el, 'ltx_role_footnote') || !el.id) return null;
      const label = clean(el.querySelector(':scope > .ltx_note_mark')?.textContent) || String(notes.length + 1);
      if (!notes.some(note => note.id === el.id)) {
        const content = el.querySelector('.ltx_note_content')?.cloneNode(true) as PaperElement | undefined;
        content?.querySelectorAll('.ltx_note_mark, .ltx_note_type, .ltx_tag_note').forEach(part => part.remove());
        notes.push({ id: el.id, label, content: content ? inlines(content, rules) : [] });
      }
      return { t: 'sup', children: [{ t: 'ref', target: el.id, children: [{ t: 'text', text: label }] }] };
    },
  };
  const label = (el: PaperElement | null) => el?.querySelector(':scope > .ltx_tag, .ltx_tag')?.textContent?.trim().replace(/[:.]$/, '') || undefined;
  const withoutTag = (el: PaperElement) => {
    const clone = el.cloneNode(true) as PaperElement;
    clone.querySelectorAll('.ltx_tag').forEach(tag => tag.remove());
    return clone;
  };

  const body: Block[] = [];
  const references: Reference[] = [];
  // A theorem's or a paragraph's run-in title ("Theorem 1.2.", "Proof.") opens
  // the paragraph that follows it, in bold, as the PDF prints it.
  let runIn: Inline[] | null = null;
  const onTitlePage = titlePage(article);
  const authors = [...article.querySelectorAll('.ltx_personname')].map(el => {
    const name = el.cloneNode(true) as PaperElement;
    name.querySelectorAll('sup, .ltx_note').forEach(part => part.remove());
    return clean(name.textContent).replace(/^and\s+/i, '').replace(/[^\p{L}.]+$/u, '');
  }).filter(name => name.length > 1).sort((a, b) => b.length - a.length);
  // LaTeXML gives each line of an author's affiliation its own element, the
  // same markup as separate affiliations, so only an unfinished line is joined.
  const statements: string[] = [];
  let previous: PaperElement | null = null;
  for (const el of article.querySelectorAll('.ltx_role_affiliation, .ltx_role_address')) {
    const block = el.closest('p.ltx_p, ul.ltx_itemize, ol.ltx_enumerate');
    if (el.closest('section, .ltx_abstract, .ltx_bibliography, .ltx_note')
      || !(el.closest('.ltx_authors') || (block && onTitlePage.has(block)))) continue;
    const [first, ...rest] = affiliationStatements(el, authors);
    if (first === undefined) continue;
    const last = statements.at(-1);
    const creator = el.closest('.ltx_creator');
    if (last !== undefined && creator && previous?.closest('.ltx_creator') === creator && AFFILIATION_CONTINUES.test(last)) {
      statements[statements.length - 1] = `${last} ${first}`;
    } else statements.push(first);
    statements.push(...rest);
    previous = el;
  }
  const affiliations = [...new Set(statements.map(affiliationText).filter(Boolean))];
  const leftOut: number[] = [];
  const readingIssues: NonNullable<FullText['readingIssues']> = [];
  const incompleteFigures = new Set<PaperElement>();
  const figures = [...article.querySelectorAll('figure')];
  // Every graphic a figure block already shows, so a panel inside that figure is not shown again.
  const shown = new Set<PaperElement>();
  // A picture holds its own drawings.
  const graphicsIn = (el: PaperElement) => {
    const inner = new Set(el.querySelectorAll('svg svg, svg img, svg object, svg embed'));
    return [...el.querySelectorAll('img, object, svg, embed')].filter(graphic => !inner.has(graphic)
      && (graphic.localName !== 'svg' || !graphic.closest('.ltx_tabular, .ltx_caption, math')));
  };
  // Earlier versions assigned passage numbers to each top-level image and
  // to each inset they mistook for one. The last slot held the panel caption.
  const insetSlots = (svg: PaperElement) => {
    const counted = new Set<PaperElement>();
    for (const asset of svg.querySelectorAll('object, img')) {
      const parent = asset.closest('object');
      if (parent && counted.has(parent)) continue;
      if (arxivImage(asset, url)) counted.add(asset);
    }
    return counted.size;
  };
  const tabular = (el: PaperElement) => (hasClass(el, 'ltx_table') ? el.querySelector('table.ltx_tabular, table') : null);
  // The panels whose caption a figure block already shows under their picture.
  const captioned = new Set<PaperElement>();
  let recoveredFigures = 0;
  const leaveOut = () => leftOut.push(body.length - recoveredFigures + leftOut.length);
  const walk = (el: PaperElement) => {
    for (const child of el.children) {
      const name = child.localName;
      if (hasClass(child, 'ltx_abstract') || hasClass(child, 'ltx_authors') || hasClass(child, 'ltx_title_document')
        || hasClass(child, 'ltx_dates') || hasClass(child, 'ltx_classification') || hasClass(child, 'ltx_keywords')) continue;
      if (hasClass(child, 'ltx_bibliography')) {
        child.querySelectorAll('li.ltx_bibitem').forEach(item => references.push(latexmlReference(item, references.length)));
        continue;
      }
      if (/^h[1-6]$/.test(name) && hasClass(child, 'ltx_title') && hasClass(child, 'ltx_runin')) {
        runIn = inlines(child, rules);
        continue;
      }
      if (/^h[1-6]$/.test(name) && hasClass(child, 'ltx_title')) {
        // The reader lists the sections itself; "Contents" would head nothing.
        if (child.closest('.ltx_TOC')) {
          leaveOut();
          continue;
        }
        const section = child.closest('section');
        body.push({ t: 'heading', level: Number(name[1]), id: section?.id || undefined, label: label(child), children: inlines(withoutTag(child), rules) });
        continue;
      }
      if (name === 'p' && hasClass(child, 'ltx_p')) {
        const notesBefore = notes.length;
        const content = inlines(child, rules);
        const picture = child.closest('svg');
        // A label inside a picture the reader shows is in the image; like the title page, it keeps its number.
        // A run-in title waits for the paragraph it opens, though it used to take the label's number.
        const pictured = !!picture && shown.has(picture);
        if (runIn && !pictured) {
          content.unshift({ t: 'strong', children: runIn }, { t: 'text', text: ' ' });
          runIn = null;
        }
        if (!plainText(content).trim() && !hasMath(content) && !(runIn && pictured)) continue;
        if (onTitlePage.has(child) || pictured) {
          // Its footnotes go with it.
          notes.length = notesBefore;
          leaveOut();
        } else body.push({ t: 'p', children: content });
        continue;
      }
      if (name === 'table' && (hasClass(child, 'ltx_equation') || hasClass(child, 'ltx_equationgroup'))) {
        // One display line per row: an aligned row puts each column in a cell
        // of its own (`x` | `= y + z`), and a row carries its own number.
        const seen = new Set<string>();
        const eqnRows = [...child.querySelectorAll('tr.ltx_eqn_row')];
        (eqnRows.length ? eqnRows : [child]).forEach(row => {
          const maths = [...row.querySelectorAll('math')];
          if (!maths.length) return;
          const owner = row.closest('tbody[id]')?.id || child.id;
          const id = owner && !seen.has(owner) ? owner : undefined;
          if (owner) seen.add(owner);
          const texs = maths.map(math => rules.tex(math));
          body.push({
            t: 'equation',
            id,
            // A numbered `equation` holding `aligned` rows carries its number once, as the group's tag.
            label: clean(row.querySelector('.ltx_tag_equation, .ltx_tag_equationgroup')?.textContent) || undefined,
            mathml: maths.map(mathml).join(''),
            tex: texs.every(Boolean) ? texs.join(' ') : undefined,
          });
        });
        continue;
      }
      // A table given as a picture of itself falls through to the figure below.
      const table = name === 'figure' ? tabular(child) : null;
      if (table) {
        const caption = child.querySelector('figcaption');
        body.push({ t: 'table', id: child.id || undefined, label: label(caption), caption: caption ? inlines(withoutTag(caption), rules) : [], rows: rows(table, rules) });
        continue;
      }
      if (name === 'figure') {
        const own = graphicsIn(child);
        const caption = child.querySelector(':scope > figcaption');
        // A panel whose pictures the figure around it already shows, under this panel's caption if it has one.
        if (own.some(graphic => shown.has(graphic)) && (!caption || captioned.has(child))) {
          walk(child);
          continue;
        }
        // \captionof leaves a figure that holds only its caption, after the paragraph with its picture.
        // A picture set inside a line of that paragraph's text belongs to the text.
        const before = child.previousElementSibling;
        const detached = !own.length && caption && child.children.length === 1 && before && hasClass(before, 'ltx_para')
          && !before.querySelector('figure') && child.closest('.ltx_logical-block')
          ? graphicsIn(before).filter(graphic => !graphic.closest('p') && !shown.has(graphic)) : [];
        const graphics = own.length ? own : detached;
        const accepted = new Set<PaperElement>();
        const images: FigureImage[] = [];
        const panels: PaperElement[] = [];
        let nextSlot = 0;
        for (const graphic of graphics) {
          // A supported object replaces its fallback <img>.
          const container = graphic.closest('object');
          if (accepted.has(graphic) || (container && container !== graphic && accepted.has(container))) continue;
          let image: FigureImage | null;
          if (graphic.localName === 'svg') {
            image = pictureImage(graphic, url, sourceUrl);
            // A label paragraph finds the picture it is in through the nearest drawing.
            if (image) graphic.querySelectorAll('svg').forEach(inner => shown.add(inner));
          } else image = arxivImage(graphic, url);
          const panel = (graphics === own && graphic.closest('figure')) || child;
          const slots = graphic.localName === 'svg' ? insetSlots(graphic) : 0;
          nextSlot += slots || Number(!!image);
          if (image) accepted.add(graphic);
          else {
            if (!slots || panel === child || (!panel.id && !panel.querySelector(':scope > figcaption'))) continue;
            // Keep a rejected panel addressable without exposing its inset as an image.
            image = { src: '' };
            shown.add(graphic);
          }
          if (!image.src || nextSlot - 1 !== images.length) image.panelIndex = nextSlot - 1;
          images.push(image);
          panels.push(panel);
        }
        accepted.forEach(graphic => shown.add(graphic));
        const legacyImage = [...child.querySelectorAll('img')].some(img => {
          const src = absoluteUrl(img.getAttribute('src'), url);
          return src && new URL(src).origin === new URL(url).origin;
        });
        // The last picture of a panel carries the panel's anchor and caption, unless the panel is a table
        // the reader shows below with both. A panel that was a figure of its own before the reader showed
        // its picture here keeps that figure's passage.
        panels.forEach((panel, index) => {
          if (panel === child || captioned.has(panel) || panels.lastIndexOf(panel) !== index || (!legacyImage && tabular(panel))) return;
          const below = panel.querySelector(':scope > figcaption');
          images[index] = {
            ...images[index], ...(panel.id && { id: panel.id }), label: label(below), ...(below && { caption: inlines(withoutTag(below), rules) }),
            ...(!legacyImage && { passage: `f${figures.indexOf(panel)}` }),
          };
          captioned.add(panel);
        });
        const textFloat = !graphics.length && child.querySelector('p.ltx_p, ul.ltx_itemize, ol.ltx_enumerate, table');
        if (images.length || (!textFloat && (graphics.length || hasClass(child, 'ltx_figure')))) {
          const missing = !images.length || graphics.some(graphic => !accepted.has(graphic)
            && ![...accepted].some(asset => graphic.closest('object') === asset || asset.closest('object') === graphic))
            || [...child.querySelectorAll('.ltx_ERROR')].some(error => !error.closest('figcaption'));
          const id = child.id || `reader-figure-${figures.indexOf(child)}`;
          if (!legacyImage) recoveredFigures += 1;
          body.push({
            t: 'figure', id, label: label(caption), images,
            caption: caption ? inlines(withoutTag(caption), rules) : [],
            ...(!legacyImage && { passage: `f${figures.indexOf(child)}` }),
          });
          if (missing) {
            incompleteFigures.add(child);
            readingIssues.push({ kind: 'figure', target: id, label: label(caption) });
          }
          // Text in a formerly image-less float already had saved bN passages.
          if (!legacyImage) walk(child);
        } else walk(child);
        continue;
      }
      if ((name === 'ul' || name === 'ol') && (hasClass(child, 'ltx_itemize') || hasClass(child, 'ltx_enumerate'))) {
        if (onTitlePage.has(child)) leaveOut();
        else body.push({ t: 'list', ordered: name === 'ol', items: [...child.children].map(li => inlines(withoutTag(li), rules)) });
        continue;
      }
      walk(child);
    }
  };
  walk(article);

  const conversionBlocks = new Set<PaperElement>();
  for (const error of article.querySelectorAll('.ltx_ERROR')) {
    const block = error.closest('p.ltx_p, ul.ltx_itemize, ol.ltx_enumerate');
    if ((block && onTitlePage.has(block)) || error.closest('.ltx_authors, .ltx_dates, .ltx_classification, .ltx_keywords, .ltx_TOC')) continue;
    const figure = error.closest('figure');
    if (figure && incompleteFigures.has(figure) && !error.closest('figcaption')) continue;
    const owner = error.closest('li.ltx_bibitem, figure, table.ltx_equation, table.ltx_equationgroup, p.ltx_p, .ltx_title') ?? error;
    if (conversionBlocks.has(owner)) continue;
    conversionBlocks.add(owner);
    readingIssues.push({ kind: 'conversion', target: owner.id || undefined });
  }

  const title = article.querySelector('.ltx_title_document');
  const abstract = [...article.querySelectorAll('.ltx_abstract p')].map(p => ({ t: 'p' as const, children: inlines(p, rules) }));
  // arXiv's page header names the licence; a link inside the paper is the authors' text.
  const license = [...doc.querySelectorAll('a[href*="creativecommons.org"], a[href*="arxiv.org/licenses"]')]
    .find(link => !link.closest('article'))?.getAttribute('href') ?? undefined;
  return withCitations({
    source: 'arxiv',
    sourceUrl,
    ...(new TextEncoder().encode(html).length > PAPER_TRANSLATION_HTML_BYTES && { oversizedForTranslation: true }),
    license,
    ...(title && { title: { t: 'heading', level: 1, children: inlines(title, rules) } }),
    lang: doc.documentElement.getAttribute('lang') || undefined,
    ...(affiliations.length > 0 && { affiliations }),
    abstract,
    body,
    ...(leftOut.length > 0 && { leftOut }),
    references,
    notes,
    conversionErrors: article.querySelectorAll('.ltx_ERROR').length,
    readingIssues,
  });
}

/** A file of a native build, decoded into memory or served by the desktop app; no published paper's image is one. */
export const isBuildAsset = (src: string) => src.startsWith('blob:') || src.startsWith(READER_ASSETS_URL);

/** TeX4ht XHTML from one native build; assets are looked up only in that build's manifest. */
export function parseEditorHtml(
  html: string,
  sourceUrl: string,
  assets: ReadonlyMap<string, { src: string; mimeType: string }>,
  parse = (source: string): PaperDocument => parseBrowserDocument(source, 'application/xml'),
): FullText | null {
  if (!html || html.length > 8 * 1024 * 1024 || new TextEncoder().encode(html).length > 8 * 1024 * 1024) return null;
  const doc = parse(html);
  const article = doc.querySelector('body');
  if (!article || doc.querySelector('parsererror')) return null;
  const pending: { node: PaperNode; depth: number }[] = [{ node: article, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const { node, depth } = pending.pop()!;
    // The native validator's bound (reader-document.rs): a 91-page paper dense with formulas holds about 103,000.
    if (++count > 400_000 || depth > 128) return null;
    for (const child of node.childNodes) pending.push({ node: child, depth: depth + 1 });
  }
  const readingIssues: NonNullable<FullText['readingIssues']> = [];
  const issueOwners = new Set<PaperElement>();
  const issue = (el: PaperElement, kind: 'figure' | 'conversion', target?: string, label?: string) => {
    if (issueOwners.has(el)) return;
    issueOwners.add(el);
    readingIssues.push({ kind, ...(target ? { target } : {}), ...(label ? { label } : {}) });
  };
  // These elements are not paper content. Parsing XML also avoids HTML's resource loading.
  doc.querySelectorAll('script, style, template, noscript, iframe, frame, frameset, form, input, select, textarea, button, link, meta, base')
    .forEach(el => el.remove());
  const language = (el: PaperElement) => {
    const value = el.getAttribute('lang') ?? el.getAttribute('xml:lang');
    return value && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(value) ? value : undefined;
  };
  const idOf = (el: PaperElement) => el.id || el.querySelector('a[id], math [id]')?.id || undefined;
  const referenceTargets = new Map<string, string>();
  // TeX4ht can put a section's hyperlink target in an empty paragraph immediately
  // before the heading. The Reader drops that paragraph and keeps the heading's id.
  for (const heading of article.querySelectorAll('p + h1, p + h2, p + h3, p + h4, p + h5, p + h6')) {
    const previous = heading.previousElementSibling;
    if (!previous || previous.children.length !== 1 || clean(previous.textContent)) continue;
    const anchor = previous.children[0];
    const section = idOf(heading);
    if (section && anchor?.localName === 'a' && anchor.id && !anchor.getAttribute('href')) {
      referenceTargets.set(anchor.id, section);
    }
  }
  const target = (el: PaperElement) => {
    const href = el.localName === 'a' ? el.getAttribute('href') : null;
    const id = href?.startsWith('#') && href.length > 1 ? href.slice(1) : null;
    return id ? referenceTargets.get(id) ?? id : null;
  };
  const link = (el: PaperElement) => el.localName === 'a' ? safeExternalUrl(el.getAttribute('href')) || null : null;
  const assetOf = (el: PaperElement) => {
    const path = el.getAttribute(el.localName === 'object' ? 'data' : 'src');
    const asset = path && !/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(path) && !path.split('/').includes('..') ? assets.get(path) : undefined;
    return asset && /^(?:image\/(?:png|jpeg|gif|webp|svg\+xml)|application\/pdf)$/.test(asset.mimeType)
      && isBuildAsset(asset.src) ? asset : undefined;
  };
  const colors: Record<HighlightColor, true> = { yellow: true, teal: true, sky: true, violet: true, rose: true };
  const passageMark = (el: PaperElement) => {
    const token = el.getAttribute('data-papertok-passage');
    const color = el.getAttribute('data-papertok-color');
    return token && /^[a-f0-9]{64}$/.test(token) && color && Object.hasOwn(colors, color)
      ? { token, color: color as HighlightColor } : undefined;
  };
  // TeX uses one-column tabulars to put alternatives on separate lines inside a cell.
  // Headers, spans and real nested grids cannot be represented as inline rows.
  const stackedCells = (table: PaperElement): PaperElement[] | null => {
    if (table.querySelector('table, caption, th, thead, tfoot')) return null;
    const outside = table.cloneNode(true) as PaperElement;
    outside.querySelectorAll('td, colgroup').forEach(part => part.remove());
    if (clean(outside.textContent)) return null;
    const cells: PaperElement[] = [];
    for (const row of table.querySelectorAll('tr')) {
      const entries = [...row.children];
      if (entries.length !== 1 || entries[0].localName !== 'td') return null;
      const cell = entries[0];
      if (['colspan', 'rowspan'].some(name => cell.getAttribute(name) !== null && cell.getAttribute(name) !== '1')) return null;
      if (cell.querySelector('p, div, section, article, blockquote, ul, ol, dl, pre, figure')) return null;
      cells.push(cell);
    }
    return cells.length ? cells : null;
  };
  const rules: InlineRules = {
    skip: el => ['img', 'object', 'embed', 'svg', 'canvas'].includes(el.localName),
    ref: target,
    link,
    tex: math => clean(math.querySelector('annotation[encoding="application/x-tex"]')?.textContent) || undefined,
    replace: el => {
      if (el.localName === 'br') return { t: 'break' };
      if (el.localName === 'table') {
        const cells = stackedCells(el);
        if (!cells) { issue(el, 'conversion', idOf(el)); return null; }
        const lines = cells.filter(cell => clean(cell.textContent) || cell.querySelector('math, img, object, embed, svg, canvas'));
        return lines.flatMap((cell, index) => index ? [{ t: 'break' as const }, ...inlines(cell, rules)] : inlines(cell, rules));
      }
      if (['img', 'object', 'embed', 'svg', 'canvas'].includes(el.localName)) {
        const asset = assetOf(el);
        if (asset && asset.mimeType !== 'application/pdf') return { t: 'formula-image', src: asset.src };
        issue(el, 'figure', idOf(el));
        return null;
      }
      const classes = el.getAttribute('class') ?? '';
      const font = /(?:^|\s)(?:ec|cm|lm)(?:bx|b)(?:-|\d)/.test(classes) ? 'strong'
        : /(?:^|\s)(?:ec|cm|lm)(?:ti|sl)(?:-|\d)/.test(classes) ? 'em'
          : /(?:^|\s)(?:ec|cm|lm)tt(?:-|\d)/.test(classes) ? 'code' : undefined;
      const lang = language(el);
      const highlight = passageMark(el);
      if (!font && !lang && !highlight) return null;
      let children = inlines(el, rules);
      const tag = INLINE_TAGS[el.localName] ?? font;
      const ref = target(el);
      const href = link(el);
      if (ref) children = [{ t: 'ref', target: ref, children }];
      else if (href) children = [{ t: 'link', href, children }];
      else if (tag) children = [{ t: tag, children }];
      if (highlight) children = [{ t: 'highlight', ...highlight, children }];
      if (lang) return { t: 'language', lang, children };
      return children[0] ?? null;
    },
  };
  const without = (el: PaperElement, selector: string) => {
    const copy = el.cloneNode(true) as PaperElement;
    copy.querySelectorAll(selector).forEach(part => part.remove());
    return copy;
  };
  const editorRows = (table: PaperElement): Cell[][] => {
    const span = (cell: PaperElement, name: 'colspan' | 'rowspan') => {
      const raw = cell.getAttribute(name);
      if (raw === null) return 1;
      const value = Number(raw);
      if (Number.isInteger(value) && value >= (name === 'rowspan' ? 0 : 1) && value <= (name === 'rowspan' ? 65_534 : 1_000)) return value;
      issue(table, 'conversion', idOf(table));
      return 1;
    };
    return [...table.querySelectorAll('tr')].filter(row => row.closest('table') === table).map(row => [...row.children]
      .filter(cell => cell.localName === 'td' || cell.localName === 'th')
      .map(cell => ({ header: cell.localName === 'th' || cell.closest('thead') !== null, colSpan: span(cell, 'colspan'), rowSpan: span(cell, 'rowspan'), content: inlines(cell, rules) })));
  };
  const references: Reference[] = [];
  const reference = (el: PaperElement, id = idOf(el), label = clean(el.querySelector('.biblabel')?.textContent)) => {
    const text = clean(plainText(inlines(without(el, '.biblabel'), rules)));
    const hrefs = [...el.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
    const facts = citationFacts(text);
    const ids = referenceIds(facts.doi ?? (hrefs.map(linkedDoi).find(Boolean) || undefined), facts.arxiv);
    references.push({
      id: id ?? `editor-reference-${references.length + 1}`,
      label: label.replace(/^\[|\]$/g, '').trim() || String(references.length + 1),
      authors: [], text, year: facts.year, ...ids,
      url: hrefs.map(safeExternalUrl).find(Boolean) || undefined,
    });
  };
  for (const el of article.querySelectorAll('.thebibliography .bibitem, dl.thebibliography')) {
    if (el.localName !== 'dl') {
      if (!el.closest('dl.thebibliography')) reference(el);
      continue;
    }
    // BibLaTeX separates an entry's citation target and label from its bibliography text.
    let label: PaperElement | null = null;
    let descriptions: PaperElement[] = [];
    const finish = () => {
      if (!descriptions.length) {
        if (label) issue(el, 'conversion', idOf(label));
        return;
      }
      const content = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
      descriptions.forEach(description => content.append(description.cloneNode(true), '\n'));
      const id = (label && idOf(label)) || idOf(descriptions[0]) || `editor-reference-${references.length + 1}`;
      for (const part of [...(label ? [label] : []), ...descriptions]) {
        if (part.id) referenceTargets.set(part.id, id);
        for (const anchor of part.querySelectorAll('a[id]')) referenceTargets.set(anchor.id, id);
      }
      reference(content, id, clean(label?.textContent));
      descriptions = [];
    };
    for (const child of el.children) {
      if (child.localName === 'dt') {
        finish();
        label = child;
      } else {
        if (child.localName !== 'dd') issue(el, 'conversion', idOf(el));
        descriptions.push(child);
      }
    }
    finish();
  }
  const notes: Note[] = [];
  for (const el of article.querySelectorAll('.footnotes > p, .footnotes > .footnote-text')) {
    const mark = el.querySelector('.footnote-mark');
    const id = mark?.querySelector('a[id]')?.id ?? el.id;
    const content = inlines(without(el, '.footnote-mark'), rules);
    if (id) notes.push({ id, label: clean(mark?.textContent) || String(notes.length + 1), content });
    else if (notes.length) notes.at(-1)!.content.push({ t: 'text', text: '\n' }, ...content);
    else if (clean(plainText(content))) issue(el, 'conversion');
  }
  const graphics = 'img, object, embed, svg, canvas';
  const figure = (el: PaperElement): Extract<Block, { t: 'figure' }> => {
    const containers = '.figure, figure, .subfigure';
    const owned = (owner: PaperElement, selector: string) => [...owner.querySelectorAll(selector)].filter(part => part.closest(containers) === owner);
    const anchor = (owner: PaperElement) => {
      const anchors = owned(owner, 'a[id]');
      const id = owner.id || anchors[0]?.id;
      if (anchors.some(part => part.id !== id)) issue(owner, 'conversion', id);
      return id;
    };
    const captionOf = (owner: PaperElement) => {
      const captions = owned(owner, '.caption, figcaption');
      if (captions.length > 1) issue(owner, 'conversion', anchor(owner));
      return {
        label: clean(captions[0]?.querySelector('.id')?.textContent).replace(/:\s*$/, '') || undefined,
        content: captions.flatMap((caption, index) => index
          ? [{ t: 'text' as const, text: '\n' }, ...inlines(caption, rules)]
          : inlines(without(caption, '.id'), rules)),
      };
    };
    const caption = captionOf(el);
    const { label } = caption;
    const id = anchor(el) ?? `editor-figure-${count++}`;
    const images: FigureImage[] = [];
    const candidates = ['img', 'object', 'embed', 'svg', 'canvas'].includes(el.localName) ? [el] : [...el.querySelectorAll(graphics)];
    const accepted = new Map<PaperElement, FigureImage>();
    for (const graphic of candidates) {
      if (graphic.closest('math')) continue;
      const owner = graphic.closest('object');
      if (owner && owner !== graphic && accepted.has(owner)) continue;
      const asset = assetOf(graphic);
      if (!asset) {
        issue(el, 'figure', id, label);
        continue;
      }
      const width = Number(graphic.getAttribute('width'));
      const height = Number(graphic.getAttribute('height'));
      const alt = clean(graphic.getAttribute('alt'));
      const image = { src: asset.src, mimeType: asset.mimeType, ...(alt && alt !== 'PIC' ? { alt } : {}),
        ...(Number.isFinite(width + height) && width > 0 && height > 0 ? { width, height } : {}) };
      accepted.set(graphic, image);
      images.push(image);
    }
    for (const panel of el.querySelectorAll(containers)) {
      const panelId = anchor(panel);
      const panelCaption = captionOf(panel);
      const panelImages = [...accepted].filter(([graphic]) => graphic.closest(containers) === panel).map(([, image]) => image);
      if (!panelImages.length) {
        // A missing panel still contributes its caption to the figure that remains readable.
        issue(el, 'figure', id, label);
        if (panelCaption.content.length) caption.content.push({ t: 'text', text: '\n' },
          ...(panelCaption.label ? [{ t: 'text' as const, text: `${panelCaption.label} ` }] : []), ...panelCaption.content);
        continue;
      }
      if (panelId) panelImages[0].id = panelId;
      if (panelCaption.label) panelImages.at(-1)!.label = panelCaption.label;
      if (panelCaption.content.length) panelImages.at(-1)!.caption = panelCaption.content;
      // The image model cannot retain a multi-image panel's grouping or layout.
      if (panelImages.length > 1) issue(panel, 'conversion', panelId ?? id, panelCaption.label);
    }
    if (!images.length) issue(el, 'figure', id, label);
    return { t: 'figure', id, label, images, caption: caption.content };
  };
  const headingLevels: Record<string, number> = { partHead: 1, chapterHead: 1, sectionHead: 2, subsectionHead: 3, subsubsectionHead: 4, paragraphHead: 5, subparagraphHead: 6 };
  const structural = 'p, div, section, article, blockquote, table, ul, ol, dl, pre, figure, h1, h2, h3, h4, h5, h6, math[display="block"]';
  // TeX4ht writes a bibliography's heading right before its entries, at most an empty paragraph apart.
  const headsBibliography = (following: PaperNode[]) => {
    for (const node of following) {
      if (node.nodeType === TEXT_NODE) {
        if (clean(node.textContent)) return false;
        continue;
      }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as PaperElement;
      if (hasClass(el, 'thebibliography')) return true;
      if (el.localName !== 'p' || clean(el.textContent) || el.querySelector('math, img, object, embed')) return false;
    }
    return false;
  };
  const abstract: Block[] = [];
  const walk = (parent: PaperElement, inherited?: string): Block[] => {
    const out: Block[] = [];
    const lang = language(parent) ?? inherited;
    let loose: PaperNode[] = [];
    const push = (block: Block, ownLang = lang) => out.push({ ...block, ...(ownLang ? { lang: ownLang } : {}) });
    const flush = () => {
      if (!loose.length) return;
      const holder = doc.createElementNS('http://www.w3.org/1999/xhtml', 'span');
      holder.append(...loose.map(node => node.cloneNode(true)));
      const children = inlines(holder, rules);
      if (clean(plainText(children)) || holder.querySelector('math, img, object, embed')) push({ t: 'p', children });
      loose = [];
    };
    const nodes = [...parent.childNodes];
    for (const [index, node] of nodes.entries()) {
      if (node.nodeType === TEXT_NODE) { loose.push(node); continue; }
      if (node.nodeType !== ELEMENT_NODE) continue;
      const el = node as PaperElement;
      const name = el.localName;
      if (el.closest('.thebibliography, .footnotes') || hasClass(el, 'titleHead') || hasClass(el, 'abstracttitle') || hasClass(el, 'abstractheading') || name === 'hr') continue;
      const blockLang = language(el) ?? lang;
      if (hasClass(el, 'abstract')) { flush(); abstract.push(...walk(el, blockLang)); continue; }
      // The reader shows the title and authors itself, but RevTeX-derived classes set the abstract on the title page.
      if (hasClass(el, 'maketitle')) {
        flush();
        for (const part of el.querySelectorAll('.abstract')) abstract.push(...walk(part, blockLang));
        continue;
      }
      const heading = /^h[1-6]$/.test(name);
      const display = name === 'math' && el.getAttribute('display') === 'block';
      const equation = name === 'table' && /(?:^|\s)(?:equation|eqnarray|align|gather|multline)(?:-star)?(?:\s|$)/.test(el.getAttribute('class') ?? '');
      const float = hasClass(el, 'figure') || hasClass(el, 'table') || name === 'figure';
      const image = ['img', 'object', 'embed', 'svg', 'canvas'].includes(name);
      if (heading || display || equation || float || image || ['p', 'div', 'section', 'article', 'blockquote', 'table', 'ul', 'ol', 'dl', 'pre'].includes(name)) {
        flush();
        if (heading) {
          // The reader lists the references under its own heading.
          if (references.length && !el.querySelector('.titlemark') && headsBibliography(nodes.slice(index + 1))) continue;
          const level = Object.entries(headingLevels).find(([className]) => hasClass(el, className) || hasClass(el, `like${className}`))?.[1] ?? Number(name[1]);
          push({ t: 'heading', level, id: idOf(el), label: clean(el.querySelector('.titlemark')?.textContent) || undefined, children: inlines(without(el, '.titlemark'), rules) }, blockLang);
        } else if (display || equation) {
          const lines = equation ? [...el.querySelectorAll('tr')].filter(row => row.querySelector('math')) : [el];
          if (!lines.length) issue(el, 'conversion', idOf(el));
          for (const line of lines) {
            const maths = display ? [el] : [...line.querySelectorAll('math')];
            push({ t: 'equation', id: idOf(line) ?? idOf(el), label: clean(line.querySelector('.eq-no')?.textContent) || undefined, mathml: maths.map(mathml).join('') }, blockLang);
          }
        } else if (float || image) {
          const table = float ? el.querySelector('table.tabular, table:not(.equation)') : null;
          if (table) {
            const caption = el.querySelector('.caption, figcaption');
            push({ t: 'table', id: idOf(el), label: clean(caption?.querySelector('.id')?.textContent).replace(/:\s*$/, '') || undefined, caption: caption ? inlines(without(caption, '.id'), rules) : [], rows: editorRows(table) }, blockLang);
          } else if (float && !el.querySelector(graphics) && el.querySelector(structural)) {
            // Textual floats keep their content; the model cannot retain their float layout.
            issue(el, 'conversion', idOf(el));
            out.push(...walk(el, blockLang));
          } else push(figure(el), blockLang);
        } else if (name === 'table') {
          push({ t: 'table', id: idOf(el), caption: [], rows: editorRows(el) }, blockLang);
        } else if (name === 'ul' || name === 'ol') {
          const itemBlocks = [...el.children].filter(item => item.localName === 'li').map(item => walk(item, blockLang));
          const items = itemBlocks.map(blocks => blocks.flatMap(blockInlines).flatMap((run, index) => index ? [{ t: 'text' as const, text: '\n' }, ...run] : run));
          push({ t: 'list', ordered: name === 'ol', items, itemBlocks }, blockLang);
        } else if (name === 'pre') {
          push({ t: 'p', children: [{ t: 'code', children: inlines(el, rules) }] }, blockLang);
        } else if (name === 'dl') {
          // The model has no definition-list block; keep the terms and report the structural loss.
          issue(el, 'conversion', idOf(el));
          for (const item of el.children) push({ t: 'p', children: inlines(item, rules) }, language(item) ?? blockLang);
        } else out.push(...walk(el, blockLang));
      } else if (el.querySelector(structural)) {
        flush();
        out.push(...walk(el, blockLang));
      } else loose.push(el);
    }
    flush();
    const mark = passageMark(parent);
    if (mark) {
      const decorate = (blocks: Block[]) => blocks.forEach(block => {
        blockInlines(block).forEach(content => {
          if (content.length) content.splice(0, content.length, { t: 'highlight', ...mark, children: [...content] });
        });
        if (block.t === 'list') block.itemBlocks?.forEach(decorate);
      });
      decorate(out);
    }
    return out;
  };
  const body = walk(article, language(doc.documentElement));
  for (const el of article.querySelectorAll('.ltx_ERROR, .tex4ht-error, merror')) {
    const owner = el.closest('math, p, table, figure, .figure, h1, h2, h3, h4, h5, h6') ?? el;
    issue(owner, 'conversion', idOf(owner));
  }
  for (const math of article.querySelectorAll('math')) {
    if ([...math.querySelectorAll('*')].some(el => !MATHML_ELEMENTS.has(el.localName))) issue(math, 'conversion', idOf(math));
  }
  const title = article.querySelector('.titleHead');
  if (!body.length && !abstract.length) return null;
  return withCitations({
    source: 'editor', sourceUrl, lang: language(article) ?? language(doc.documentElement),
    ...(title ? { title: { t: 'heading', level: 1, children: inlines(title, rules), ...(language(title) ? { lang: language(title) } : {}) } } : {}),
    abstract, body, references, notes, conversionErrors: readingIssues.filter(item => item.kind === 'conversion').length, readingIssues,
  });
}

const XLINK = 'http://www.w3.org/1999/xlink';

const instruction = (el: PaperElement, target: string) => [...el.childNodes]
  .find((node): node is PaperInstruction => node.nodeType === PROCESSING_INSTRUCTION_NODE && (node as PaperInstruction).target === target)
  ?.data.trim();

// Articles in PMC name their figure's copy on PMC's CDN in a processing
// instruction, in one of two forms; preprints are served from Europe PMC's
// file repository.
function figureUrl(graphic: PaperElement, fullTextId: string): string | null {
  const blob = instruction(graphic, 'image-cloudpmc-urn')?.match(/^urn:cdn:(blobs\/.+)$/)?.[1]
    ?? (instruction(graphic, 'cloudpmc-bucket') === 'cdn' ? instruction(graphic, 'cloudpmc-path')?.match(/^blobs\/.+$/)?.[0] : undefined);
  if (blob) return safeExternalUrl(`https://cdn.ncbi.nlm.nih.gov/pmc/${blob}`) || null;
  const href = graphic.getAttributeNS(XLINK, 'href');
  if (!href || !fullTextId.startsWith('PPR')) return null;
  const fileName = /\.(jpe?g|png|gif)$/i.test(href) ? href : `${href}.jpg`;
  const mimeType = /\.png$/i.test(fileName) ? 'image/png' : /\.gif$/i.test(fileName) ? 'image/gif' : 'image/jpeg';
  return `https://europepmc.org/api/fulltextRepo?${new URLSearchParams({ pprId: fullTextId, type: 'FILE', fileName, mimeType })}`;
}

/**
 * The formula in a JATS `tex-math`, which often wraps it in a whole LaTeX
 * document; KaTeX needs only what sits between the math delimiters.
 */
export function jatsTex(source: string | null | undefined) {
  const body = clean(source).match(/\\begin\{document\}([\s\S]*)\\end\{document\}/)?.[1] ?? clean(source);
  return clean(body.replace(/^\s*(\$\$?|\\\[|\\\()/, '').replace(/(\$\$?|\\\]|\\\))\s*$/, '')) || undefined;
}

function jatsReference(ref: PaperElement, index: number): Reference {
  const citation = ref.querySelector('element-citation, mixed-citation, citation') ?? ref;
  const field = (name: string) => clean(citation.getElementsByTagName(name)[0]?.textContent);
  const authors = [...citation.getElementsByTagName('person-group')]
    .filter(group => (group.getAttribute('person-group-type') ?? 'author') === 'author')
    .flatMap(group => [...group.getElementsByTagName('name'), ...group.getElementsByTagName('collab')])
    .map(name => (name.localName === 'collab'
      ? clean(name.textContent)
      : clean(`${name.getElementsByTagName('given-names')[0]?.textContent ?? ''} ${name.getElementsByTagName('surname')[0]?.textContent ?? ''}`)))
    .filter(Boolean);
  const pubId = (type: string) => clean([...citation.getElementsByTagName('pub-id')].find(id => id.getAttribute('pub-id-type') === type)?.textContent);
  const volume = field('volume');
  const issue = field('issue');
  const pages = [field('fpage'), field('lpage')].filter(Boolean).join('–');
  const venue = [field('source'), volume && `${volume}${issue ? `(${issue})` : ''}`, pages].filter(Boolean).join(', ');
  const title = field('article-title') || field('chapter-title') || undefined;
  // A citation given as one punctuated line still names its DOI, arXiv id and year in it.
  const line = clean(citation.textContent);
  const facts = citationFacts(line);
  const ids = referenceIds(pubId('doi') || facts.doi, facts.arxiv);
  return {
    id: ref.id,
    label: clean(ref.getElementsByTagName('label')[0]?.textContent).replace(/\.$/, '') || String(index + 1),
    authors,
    year: field('year') || facts.year,
    title,
    venue: venue || undefined,
    doi: ids.doi,
    arxiv: ids.arxiv,
    pmid: pubId('pmid') || undefined,
    url: safeCatalogUrl(citation.getElementsByTagName('ext-link')[0]?.getAttributeNS(XLINK, 'href')) || undefined,
    // A mixed citation without the fields reads as the punctuated line it is.
    text: title ? '' : line,
  };
}

const BLOCKS_IN_PARAGRAPH = new Set(['disp-formula', 'list', 'fig', 'table-wrap']);

export function parseJats(xml: string, url: string, fullTextId: string): FullText | null {
  const doc = parseBrowserDocument(xml, 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  const childNamed = (el: PaperElement, name: string) => [...el.children].find(child => child.localName === name) ?? null;
  const text = (el: PaperElement | null) => el?.textContent?.trim() || undefined;
  // Footnotes the text points at: the back matter's and a table's own. The
  // front matter's author notes are not part of the reading.
  const footnotes = [...doc.getElementsByTagName('fn')].filter(fn => fn.id && !fn.closest('front'));
  const noteLabels = new Map(footnotes.map((fn, index) => [fn.id, text(childNamed(fn, 'label')) ?? String(index + 1)]));
  const formulaTex = (formula: PaperElement | null) => jatsTex(formula?.getElementsByTagName('tex-math')[0]?.textContent);
  const formulaImage = (formula: PaperElement) => {
    const graphic = [...formula.getElementsByTagName('graphic'), ...formula.getElementsByTagName('inline-graphic')][0];
    return graphic ? figureUrl(graphic, fullTextId) ?? undefined : undefined;
  };
  const rules: InlineRules = {
    // `tex-math` and the graphics are other renderings of a formula already read as MathML.
    skip: el => ['fig', 'table-wrap', 'disp-formula', 'label', 'list', 'tex-math', 'graphic', 'inline-graphic'].includes(el.localName),
    ref: el => (el.localName === 'xref' ? el.getAttribute('rid')?.split(' ')[0] ?? null : null),
    // A link without a scheme ("www.who.int/…") stays text rather than resolving into Europe PMC.
    link: el => (['ext-link', 'uri'].includes(el.localName) ? safeCatalogUrl(el.getAttributeNS(XLINK, 'href') ?? el.textContent) || null : null),
    tex: math => formulaTex(math.closest('inline-formula, disp-formula')),
    replace: el => {
      // A footnote written where it is cited leaves its mark; it is read under Notes.
      if (el.localName === 'fn' && el.id) {
        return { t: 'sup', children: [{ t: 'ref', target: el.id, children: [{ t: 'text', text: noteLabels.get(el.id) ?? '*' }] }] };
      }
      // An inline formula with no MathML is shown from its TeX, or as the picture the journal supplied.
      if (el.localName !== 'inline-formula' || el.getElementsByTagNameNS(MATHML_NS, 'math').length) return null;
      const tex = formulaTex(el);
      if (tex) return { t: 'math', mathml: '', tex };
      const src = formulaImage(el);
      return src ? { t: 'formula-image', src } : null;
    },
  };
  const readingIssues: NonNullable<FullText['readingIssues']> = [];
  const figure = (el: PaperElement): Block => {
    const groups = new Map<PaperElement, FigureImage[]>();
    for (const graphic of el.getElementsByTagName('graphic')) {
      if (graphic.getAttribute('content-type') === 'thumb' || graphic.closest('caption, disp-formula, inline-formula')) continue;
      const group = graphic.closest('alternatives') ?? graphic;
      const options = groups.get(group) ?? [];
      groups.set(group, options);
      const src = figureUrl(graphic, fullTextId);
      if (src && !options.some(image => image.src === src)) options.push({ src, alt: text(childNamed(graphic, 'alt-text') ?? childNamed(el, 'alt-text')) });
    }
    const images = [...groups.values()].flatMap(([primary, ...alternatives]) => {
      if (!primary) return [];
      const backup = alternatives.find(option => new URL(option.src).origin === new URL(primary.src).origin);
      return [{ ...primary, ...(backup && { fallback: backup.src }) }];
    });
    const label = text(childNamed(el, 'label'));
    const caption = childNamed(el, 'caption');
    let id = el.id || undefined;
    if (!images.length || images.length < groups.size) {
      id ??= `reader-jats-figure-${readingIssues.length}`;
      readingIssues.push({ kind: 'figure', target: id, label });
    }
    return { t: 'figure', id, label, images, caption: caption ? inlines(caption, rules) : [] };
  };

  let droppedFormulas = 0;
  const blocksOf = (el: PaperElement, depth: number, out: Block[]) => {
    for (const child of el.children) {
      switch (child.localName) {
        case 'title':
          out.push({ t: 'heading', level: depth + 1, id: el.id || undefined, label: text(childNamed(el, 'label')), children: inlines(child, rules) });
          break;
        case 'sec':
          blocksOf(child, depth + 1, out);
          break;
        case 'p': {
          // JATS nests display formulas, lists and floats inside paragraphs.
          // Each keeps its place: the paragraph is split around it.
          const part = () => doc.createElementNS(child.namespaceURI, 'p');
          let run = part();
          const flush = () => {
            const content = inlines(run, rules);
            if (plainText(content).trim() || hasMath(content)) out.push({ t: 'p', children: content });
            run = part();
          };
          for (const node of child.childNodes) {
            if (node.nodeType === ELEMENT_NODE && BLOCKS_IN_PARAGRAPH.has((node as PaperElement).localName)) {
              flush();
              const holder = part();
              holder.append(node.cloneNode(true));
              blocksOf(holder, depth, out);
            } else {
              run.append(node.cloneNode(true));
            }
          }
          flush();
          break;
        }
        case 'disp-formula': {
          const math = child.getElementsByTagNameNS(MATHML_NS, 'math')[0];
          const formula = { mathml: math ? mathml(math) : undefined, tex: formulaTex(child), image: formulaImage(child) };
          if (formula.mathml || formula.tex || formula.image) out.push({ t: 'equation', id: child.id || undefined, label: text(childNamed(child, 'label')), ...formula });
          else droppedFormulas += 1;
          break;
        }
        case 'list':
          out.push({
            t: 'list',
            ordered: child.getAttribute('list-type') === 'order',
            items: [...child.children].filter(item => item.localName === 'list-item').map(item => inlines(item, rules)),
          });
          break;
        case 'fig':
          out.push(figure(child));
          break;
        case 'table-wrap': {
          const table = child.getElementsByTagName('table')[0];
          const caption = childNamed(child, 'caption');
          const common = { id: child.id || undefined, label: text(childNamed(child, 'label')), caption: caption ? inlines(caption, rules) : [] };
          if (table) out.push({ t: 'table', ...common, rows: rows(table, rules) });
          // Some tables arrive only as a picture of the table.
          else out.push(figure(child));
          break;
        }
        default:
          break;
      }
    }
  };

  const meta = doc.querySelector('article-meta');
  const affiliations = [...new Set([...meta?.querySelectorAll('aff') ?? []]
    .filter(el => el.closest('front') && !el.closest('author-notes, fn, abstract, sub-article'))
    .flatMap(el => affiliationStatements(el)).map(affiliationText).filter(Boolean))];
  const body: Block[] = [];
  const bodyEl = doc.querySelector('body');
  if (bodyEl) blocksOf(bodyEl, 0, body);
  // Europe PMC sometimes moves figures and tables out of the body, to a back
  // section ("display-objects") or a floats-group.
  doc.querySelectorAll('back > sec, floats-group').forEach(el => blocksOf(el, 1, body));
  // A formula with neither MathML, TeX nor a picture is not shown; the reader says so.
  droppedFormulas += [...doc.getElementsByTagName('inline-formula')]
    .filter(formula => !formula.getElementsByTagNameNS(MATHML_NS, 'math').length && !formulaTex(formula) && !formulaImage(formula)).length;
  const abstract: Block[] = [];
  const abstractEl = meta?.querySelector('abstract:not([abstract-type])') ?? meta?.querySelector('abstract');
  if (abstractEl) {
    // The reader titles the abstract itself.
    const withoutTitle = abstractEl.cloneNode(true) as PaperElement;
    [...withoutTitle.children].filter(child => child.localName === 'title').forEach(title => title.remove());
    blocksOf(withoutTitle, 1, abstract);
  }
  const licenseEl = meta?.querySelector('license');
  const license = licenseEl?.getAttributeNS(XLINK, 'href') ?? licenseEl?.getAttribute('license-type') ?? undefined;
  return withCitations({
    source: 'europepmc',
    sourceUrl: url,
    license: license ?? undefined,
    lang: doc.documentElement.getAttribute('xml:lang') || undefined,
    ...(affiliations.length > 0 && { affiliations }),
    abstract,
    body,
    references: [...doc.querySelectorAll('ref-list ref')].map(jatsReference),
    notes: footnotes.map(fn => ({ id: fn.id, label: noteLabels.get(fn.id)!, content: inlines(fn, rules) })),
    conversionErrors: droppedFormulas,
    ...(readingIssues.length && { readingIssues: droppedFormulas ? [...readingIssues, { kind: 'conversion' as const }] : readingIssues }),
  });
}
