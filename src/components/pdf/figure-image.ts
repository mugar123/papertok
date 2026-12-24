import { invoke, isDesktop } from '../../services/desktop.ts';
import type { FigureImage, FigureInset } from '../../utils/full-text.ts';
import { insetSource, sanitizeMathMl } from '../../utils/full-text.ts';
import { loadTemml, temmlMarkup } from '../../utils/temml-loader.ts';

const downloads = new Map<string, Promise<string>>();

/** WebKit cannot export the pixels of a cross-origin image without CORS. */
export function downloadFigureImage(sourceUrl: string, url: string) {
  const key = `${sourceUrl}\n${url}`;
  let request = downloads.get(key);
  if (!request) {
    request = invoke<string>('reader_figure_image', { sourceUrl, url }).finally(() => downloads.delete(key));
    downloads.set(key, request);
  }
  return request;
}

async function insetPixels(part: FigureInset, url: string, pixelLimit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = new Image();
  image.referrerPolicy = 'no-referrer';
  if (!isDesktop()) image.crossOrigin = 'anonymous';
  const source = insetSource(url);
  if (!source) throw new Error('The inset source is invalid.');
  const src = isDesktop() ? await downloadFigureImage(source, url) : url;
  signal.throwIfAborted();
  image.src = src;
  await image.decode();
  signal.throwIfAborted();
  // Only pixels enter the outer drawing. A downloaded SVG can contain its own
  // glyph definitions and references that are unsafe to inline as markup.
  const canvas = document.createElement('canvas');
  const scale = Math.min(6, 2048 / Math.max(part.width, part.height), Math.sqrt(pixelLimit / (part.width * part.height)));
  canvas.width = Math.ceil(part.width * scale);
  canvas.height = Math.ceil(part.height * scale);
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The image could not be drawn.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL('image/png');
    if (!png.startsWith('data:image/png;base64,')) throw new Error('The image could not be exported.');
    return png;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** Resolve every placeholder in the sanitized drawing before exposing it to an img. */
export async function composeFigure(image: FigureImage, signal: AbortSignal) {
  const parser = new DOMParser();
  const xml = parser.parseFromString(decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1)), 'image/svg+xml');
  const slots = [...xml.querySelectorAll('span.ltx_reader_inset')];
  if (!image.insets?.length || image.insets.length !== slots.length) throw new Error('The diagram has missing images.');
  const labels = xml.querySelectorAll('span.ltx_reader_tex');
  if (labels.length) {
    const temml = await loadTemml();
    if (!temml) throw new Error('The diagram labels could not be drawn.');
    for (const label of labels) {
      const markup = temmlMarkup(temml, label.textContent ?? '', false);
      const math = markup ? parser.parseFromString(sanitizeMathMl(markup), 'text/html').querySelector('math') : null;
      if (!math?.textContent?.trim()) throw new Error('An equation label is missing.');
      label.replaceWith(math);
    }
  }
  const pixelLimit = Math.min(1_000_000, 2_000_000 / slots.length);
  const pixels = new Map<string, string>();
  for (const [index, part] of image.insets.entries()) {
    signal.throwIfAborted();
    const key = JSON.stringify(part);
    let png = pixels.get(key);
    if (!png) {
      try {
        png = await insetPixels(part, part.src, pixelLimit, signal);
      } catch (error) {
        if (!part.fallback || signal.aborted) throw error;
        png = await insetPixels(part, part.fallback, pixelLimit, signal);
      }
      pixels.set(key, png);
    }
    const slot = slots[index];
    const replacement = xml.createElementNS('http://www.w3.org/1999/xhtml', 'img');
    replacement.setAttribute('width', String(part.width));
    replacement.setAttribute('height', String(part.height));
    if (slot.parentElement?.localName === 'foreignObject') replacement.setAttribute('style', 'width:100%;height:100%;object-fit:contain');
    replacement.setAttribute('src', png);
    slot.replaceWith(replacement);
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(xml.documentElement))}`;
}
