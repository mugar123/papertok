import { isDesktop } from '../../services/desktop.ts';

let drawingFrame: HTMLIFrameElement | null = null;

/**
 * The document pdf.js loads a PDF's fonts into, and so the one its drawings are made in: a canvas
 * finds a font only in its own document.
 *
 * pdf.js gives its document a font face for each font embedded in a PDF, and a document that gains
 * one restyles and lays out all it holds. In the Mac app, where a long paper's text stays laid out
 * under its PDF and around its figures, that stalled the reader for as long as the text took to lay
 * out again: on a PDF's first page, on every later page that brought a font of its own, and on each
 * PDF figure a version drew as it was scrolled to. There the fonts, and the drawings made with
 * them, belong to an empty document aside. A finished page can move into the reader without
 * bringing the fonts along. Other browsers keep the page's own document.
 */
export function drawingDocument() {
  if (!isDesktop()) return document;
  if (!drawingFrame?.isConnected) {
    drawingFrame = document.createElement('iframe');
    drawingFrame.hidden = true;
    document.body.appendChild(drawingFrame);
  }
  return drawingFrame.contentDocument ?? document;
}
