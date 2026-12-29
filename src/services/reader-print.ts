import { base64Blob } from '../components/editor/editor-bytes.ts';
import { drawingDocument } from '../components/pdf/pdf-drawing-document.ts';
import { safeExternalUrl } from '../utils/external-url.ts';
import { isBuildAsset, plainText, type Block, type FigureImage, type Formula, type FullText, type Inline } from '../utils/full-text.ts';
import { readerCitation } from '../utils/reader-source.ts';
import { loadTemml, temmlMarkup } from '../utils/temml-loader.ts';
import { invoke } from './desktop.ts';

// The print view has no access to the app's stylesheets or font files.
const styles = `
  @page {
    size: A4;
    margin: 20mm;
    @bottom-center { content: counter(page); font: 9pt Menlo, monospace; }
  }
  body {
    width: 169mm;
    margin: 0 auto;
    font: 11pt/1.5 "Iowan Old Style", Georgia, serif;
    overflow-wrap: anywhere;
    orphans: 3;
    widows: 3;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.2; margin: 1.1em 0 .45em; break-after: avoid; }
  h1 { font-size: 21pt; margin-top: 0; text-align: center; }
  h2 { font-size: 15pt; }
  h3 { font-size: 13pt; }
  p, ol, ul { margin: 0 0 .75em; }
  ol, ul { padding-inline-start: 1.6em; }
  li > p { margin-bottom: .35em; }
  code { font: .9em Menlo, monospace; white-space: pre-wrap; }
  a { color: inherit; }
  .affiliation { text-align: center; font-size: 10pt; }
  .entry { font-size: 10pt; padding-inline-start: 1.6em; text-indent: -1.6em; }
  .math { display: inline-block; vertical-align: middle; max-width: 100%; text-indent: 0; }
  math { direction: ltr; font: 1.07em "Cambria Math", math; overflow-wrap: normal; }
  .equation { margin: 1em 0; text-align: center; break-inside: avoid; }
  .equation:has(> b) .tml-tag { display: none; }
  figure, table { margin: 1.3em 0; }
  figure > figure { margin: .7em 0; break-inside: avoid; }
  img { max-width: 100%; max-height: 2em; vertical-align: middle; }
  figure > img, .equation > img { display: block; max-height: 175mm; margin: 0 auto; break-after: avoid; }
  figcaption, caption { font-size: 10pt; text-align: start; line-height: 1.4; }
  figcaption { margin-top: .5em; break-before: avoid; }
  caption { margin-bottom: .5em; break-after: avoid; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 9pt; }
  tr { break-inside: avoid; }
  th, td { padding: .3em; border-bottom: .5pt solid; text-align: start; vertical-align: top; }
`;

type PdfPanel = { src: string; image: HTMLImageElement };
/** What the document may still hold of pictures added while it is prepared. */
type Room = { bytes: number };

async function dataUrl(blob: Blob) {
  const reader = new FileReader();
  await new Promise<void>(resolve => {
    reader.onloadend = () => resolve();
    reader.readAsDataURL(blob);
  });
  return typeof reader.result === 'string' ? reader.result : '';
}

/** A figure's file, unless it is larger than what the document may still hold. */
async function readFigure(src: string, room: Room, signal: AbortSignal) {
  const response = await fetch(src, { credentials: 'omit', signal });
  const blob = response.ok ? await response.blob() : null;
  return blob && blob.size <= room.bytes ? blob : null;
}

// The print page loads nothing, so a figure the desktop app serves from disk is copied into the
// document. A file that cannot be read keeps its caption and unavailable notice. A PDF is left for
// `drawPdfPanels` to read when its turn comes: together, a paper's PDF figures can exceed any budget.
async function embedFigureFiles(files: PdfPanel[], pdfPanels: PdfPanel[], room: Room, signal: AbortSignal, deadline: Promise<null>) {
  for (const { src, image } of files) {
    const read = async () => {
      if (src.endsWith('.pdf')) {
        pdfPanels.push({ src, image });
        return;
      }
      const blob = await readFigure(src, room, signal);
      // The blob of an older version's PDF figure has only its type to tell it.
      if (blob?.type === 'application/pdf') pdfPanels.push({ src, image });
      if (!blob?.type.startsWith('image/')) return;
      room.bytes -= blob.size;
      image.src = await dataUrl(blob);
    };
    if (await Promise.race([read().catch(() => undefined), deadline]) === null) return;
  }
}

// One private worker draws the paper's PDF figures, one page at a time. PDF.js
// waits for worker startup in destroy(), so a stalled worker needs a direct stop.
async function drawPdfPanels(panels: PdfPanel[], room: Room, signal: AbortSignal, deadline: Promise<null>) {
  const modules = await Promise.race([deadline, Promise.all([
    import('pdfjs-dist/legacy/build/pdf.min.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ])]);
  if (!modules) return;
  const [{ PDFWorker, getDocument }, { default: url }] = modules;
  const ownerDocument = drawingDocument();
  const canvas = ownerDocument.createElement('canvas');
  const port = new Worker(url, { type: 'module' });
  const worker = PDFWorker.create({ port });

  async function draw({ src, image }: PdfPanel) {
    const file = src.startsWith('data:') ? base64Blob(src.slice(src.indexOf(',') + 1), 'application/pdf')
      : await readFigure(src, room, signal);
    if (!file) return;
    const data = await file.arrayBuffer();
    const loading = getDocument({ data, ownerDocument, worker, enableXfa: false, useWorkerFetch: false });
    try {
      const pdf = await loading.promise;
      if (pdf.numPages !== 1) return;
      const page = await pdf.getPage(1);
      const { width, height } = page.getViewport({ scale: 1 });
      const scale = Math.min(1_600 / width, 2_400 / height);
      if (!Number.isFinite(scale) || scale <= 0) return;
      const viewport = page.getViewport({ scale });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
      const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png || png.size > room.bytes) return;
      room.bytes -= png.size;
      image.src = await dataUrl(png);
    } finally {
      await loading.destroy();
    }
  }

  try {
    for (const panel of panels) {
      // A damaged or password-protected panel keeps its caption and unavailable notice.
      if (await Promise.race([draw(panel).catch(() => undefined), deadline]) === null) break;
    }
  } finally {
    canvas.width = canvas.height = 0;
    worker.destroy();
    port.terminate();
  }
}

function add<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text?: string) {
  const node = parent.ownerDocument.createElement(tag);
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

function label(parent: HTMLElement, value?: string) {
  if (value) add(parent, 'b', value + ' ');
}

function unavailable(parent: HTMLElement, message: string) {
  add(parent, 'i', message).lang = 'en';
}

function picture(parent: HTMLElement, files: PdfPanel[], src: string, kind: 'Figure' | 'Formula', alt?: string, caption?: string) {
  const message = `[${kind} unavailable in this PDF]${alt && alt !== caption ? ' ' + alt : ''}`;
  const pdf = src.startsWith('data:application/pdf;base64,');
  const file = isBuildAsset(src);
  if (!pdf && !file && !src.startsWith('data:image/')) return unavailable(parent, message);
  const image = add(parent, 'img');
  image.alt = alt || caption || kind;
  image.dataset.unavailable = message;
  if (pdf) return image;
  if (file) files.push({ src, image });
  else image.src = src;
}

/** Print the whole saved Reader document, including blocks the viewer has yet to mount. */
export async function printReaderPdf(doc: FullText, title: string): Promise<string> {
  const page = document.implementation.createHTMLDocument();
  if (doc.lang) page.documentElement.lang = doc.lang;
  add(page.head, 'style', styles);
  const signal = AbortSignal.timeout(30_000);
  const deadline = new Promise<null>(resolve => {
    signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  const temml = await Promise.race([loadTemml(), deadline]);
  const pdfPanels: PdfPanel[] = [];
  const files: PdfPanel[] = [];
  // Base64 expands 24 MiB to 32 MiB, leaving room for the saved Reader document.
  const room: Room = { bytes: 24 * 1024 * 1024 };

  function formula(parent: HTMLElement, value: Formula, display: boolean) {
    let markup = value.mathml;
    if (value.tex && temml) {
      try {
        markup = temmlMarkup(temml, value.tex, display, doc.mathMacros) ?? markup;
      } catch {
        // The source's MathML can resolve commands that Temml does not support.
      }
    }
    if (markup) {
      const box = add(parent, 'span');
      box.className = 'math';
      // parseNativeFullText already rebuilt the source MathML from its allowlist.
      box.innerHTML = markup;
    } else if (value.image) picture(parent, files, value.image, 'Formula', value.tex);
    else if (value.tex) add(parent, 'code', value.tex);
    else unavailable(parent, '[Formula unavailable]');
  }

  function inline(parent: HTMLElement, nodes: Inline[]) {
    for (const node of nodes) {
      switch (node.t) {
        case 'text': parent.append(node.text); break;
        case 'break': add(parent, 'br'); break;
        case 'math': formula(parent, node, false); break;
        case 'formula-image': picture(parent, files, node.src, 'Formula'); break;
        case 'highlight': inline(parent, node.children); break;
        case 'language': {
          const span = add(parent, 'span');
          span.lang = node.lang;
          inline(span, node.children);
          break;
        }
        case 'ref':
        case 'link': {
          const url = node.t === 'ref' ? '#pt-' + encodeURIComponent(node.target) : safeExternalUrl(node.href);
          const link = add(parent, 'a');
          if (url) link.href = url;
          inline(link, node.children);
          break;
        }
        case 'em': case 'strong': case 'sup': case 'sub': case 'code':
          inline(add(parent, node.t), node.children);
      }
    }
  }

  function caption(parent: HTMLElement, block: { label?: string; caption?: Inline[] }) {
    if (!block.label && !block.caption?.length) return;
    const node = add(parent, parent.localName === 'table' ? 'caption' : 'figcaption');
    label(node, block.label);
    inline(node, block.caption ?? []);
  }

  function panel(parent: HTMLElement, image: FigureImage, figureCaption: Inline[]) {
    const box = add(parent, 'figure');
    if (image.id) box.id = 'pt-' + image.id;
    const src = image.insets?.length ? '' : image.src;
    const pending = picture(box, files, src, 'Figure', image.alt, plainText(image.caption ?? figureCaption));
    if (pending) pdfPanels.push({ image: pending, src });
    caption(box, image);
  }

  let lastYield = performance.now();
  async function blocks(parent: HTMLElement, items: Block[]) {
    for (const block of items) {
      if (performance.now() - lastYield > 8) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      let node: HTMLElement;
      switch (block.t) {
        case 'heading': {
          const level = Math.max(2, Math.min(6, Math.floor(block.level)));
          node = add(parent, `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6');
          label(node, block.label);
          inline(node, block.children);
          break;
        }
        case 'p':
          node = add(parent, 'p');
          inline(node, block.children);
          break;
        case 'equation':
          node = add(parent, 'div');
          node.className = 'equation';
          formula(node, block, true);
          if (block.label) add(node, 'b', '  ' + block.label);
          break;
        case 'list':
          node = add(parent, block.ordered ? 'ol' : 'ul');
          for (const [index, item] of block.items.entries()) {
            const li = add(node, 'li');
            const nested = block.itemBlocks?.[index];
            if (nested?.length) await blocks(li, nested);
            else inline(li, item);
          }
          break;
        case 'table':
          node = add(parent, 'table');
          caption(node, block);
          for (const row of block.rows) {
            const tr = add(node, 'tr');
            for (const cell of row) {
              const td = add(tr, cell.header ? 'th' : 'td');
              td.colSpan = cell.colSpan;
              td.rowSpan = cell.rowSpan;
              inline(td, cell.content);
            }
          }
          break;
        case 'figure':
          node = add(parent, 'figure');
          for (const image of block.images) panel(node, image, block.caption);
          if (!block.images.length) unavailable(node, '[Figure unavailable in this PDF]');
          else if (block.images.every(image => image.src) && doc.readingIssues?.some(
            issue => issue.kind === 'figure' && issue.target === block.id,
          )) unavailable(node, 'Part of this figure is missing from the Reader text.');
          caption(node, block);
          break;
        case 'pdf-only':
          throw new Error('Some passages are only available in the original PDF.');
      }
      if ('id' in block && block.id) node.id = 'pt-' + block.id;
      if (block.lang !== undefined) node.lang = block.lang;
      node.dir = 'auto';
    }
  }

  const { body } = page;
  function entry(id: string, value: string) {
    const node = add(body, 'p');
    node.id = 'pt-' + id;
    node.className = 'entry';
    node.dir = 'auto';
    label(node, value);
    return node;
  }

  const heading = add(body, 'h1');
  heading.dir = 'auto';
  if (doc.title?.children.length) {
    if (doc.title.lang !== undefined) heading.lang = doc.title.lang;
    inline(heading, doc.title.children);
  } else heading.textContent = title;
  page.title = heading.textContent || title;
  for (const affiliation of doc.affiliations ?? []) add(body, 'p', affiliation).className = 'affiliation';
  if (doc.conversionErrors || doc.readingIssues?.some(issue => issue.kind === 'conversion')) {
    unavailable(body, 'Some source content could not be converted to Reader text.');
  }
  if (doc.abstract.length) {
    add(body, 'h2', 'Abstract').lang = 'en';
    await blocks(body, doc.abstract);
  }
  await blocks(body, doc.body);
  if (doc.notes.length) add(body, 'h2', 'Notes').lang = 'en';
  for (const note of doc.notes) inline(entry(note.id, note.label), note.content);
  if (doc.references.length) add(body, 'h2', 'References').lang = 'en';
  for (const ref of doc.references) {
    const citation = entry(ref.id, ref.label ? '[' + ref.label + ']' : '');
    citation.append(readerCitation(ref));
    if (ref.url && !ref.text.includes(ref.url)) {
      citation.append(' ');
      add(citation, 'a', ref.url).href = safeExternalUrl(ref.url);
    }
  }
  await embedFigureFiles(files, pdfPanels, room, signal, deadline);
  if (pdfPanels.length) await drawPdfPanels(pdfPanels, room, signal, deadline);
  return invoke<string>('reader_print_pdf', { html: '<!doctype html>' + page.documentElement.outerHTML });
}
