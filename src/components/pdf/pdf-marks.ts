import { linesNear, locatePdfWords, pdfBoxes, type Measure, type PdfBox, type PdfLines, type PdfWords, type WordsSought } from './pdf-words.ts';

// Paints highlights over a PDF's drawn pages. Boxes are worked out from the text PDF.js read, as
// fractions of a page, so a page keeps its marks through a zoom and one not drawn yet already has
// them. The bands, their colours and their ink are the ones the text has (viewer-notes.css).

export type PdfMark = { id: string; color: string; words: WordsSought };

type Placed = { key: string; mark: PdfMark; boxes: PdfBox[]; bands: HTMLElement[] };

/** A mark taken away goes by now even if its fade never ran (viewer-notes.css). */
const LEAVE_MS = 400;

/** The width of text in the engine's own serif, near enough to share a printed line out among its words. */
export function serifMeasure(): Measure {
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return text => text.length;
  context.font = '100px serif';
  return text => context.measureText(text).width;
}

/** `lines`: where the agent said a mark is, for the marks whose words do not say it. It outlives the painter. */
export function pdfMarkPainter(sheet: HTMLElement, words: PdfWords, lines: Map<string, PdfLines>, measure: Measure = serifMeasure()) {
  const layers = new Map<number, HTMLElement>();
  const placed = new Map<string, Placed>();
  const held = new Set<string>();
  const leaving = new Map<HTMLElement, number>();
  let active: string | null = null;

  const layerOf = (page: number) => {
    const kept = layers.get(page);
    if (kept?.isConnected) return kept;
    const host = sheet.children[page - 1];
    if (!host) return null;
    const layer = document.createElement('div');
    layer.className = 'pdf-marks';
    layer.setAttribute('aria-hidden', 'true');
    host.append(layer);
    layers.set(page, layer);
    return layer;
  };
  const percent = (part: number) => `${part * 100}%`;
  const paint = (entry: Placed) => {
    for (const band of entry.bands) band.remove();
    entry.bands = entry.boxes.flatMap((box) => {
      const layer = layerOf(box.page);
      if (!layer) return [];
      const band = document.createElement('span');
      band.className = 'vn-band';
      band.dataset.color = entry.mark.color;
      if (held.has(entry.mark.id)) band.setAttribute('data-arriving', '');
      if (active === entry.mark.id) band.setAttribute('data-active', '');
      Object.assign(band.style, {
        left: percent(box.left), top: percent(box.top), width: percent(box.right - box.left), height: percent(box.bottom - box.top),
      });
      layer.append(band);
      return [band];
    });
  };
  const place = (entry: Placed) => {
    const named = lines.get(entry.mark.id);
    const spans = locatePdfWords(words, entry.mark.words) ?? (named ? locatePdfWords(words, entry.mark.words, named) : null);
    entry.boxes = spans ? pdfBoxes(words, spans, measure) : [];
    paint(entry);
  };
  const toggle = (id: string | null, name: string, on: boolean) => {
    for (const band of (id && placed.get(id)?.bands) || []) band.toggleAttribute(name, on);
  };

  return {
    show(marks: readonly PdfMark[]) {
      const kept = new Set(marks.map(mark => mark.id));
      for (const [id, entry] of placed) {
        if (kept.has(id)) continue;
        placed.delete(id);
        lines.delete(id);
        for (const band of entry.bands) {
          band.setAttribute('data-leaving', '');
          leaving.set(band, window.setTimeout(() => { leaving.delete(band); band.remove(); }, LEAVE_MS));
        }
      }
      for (const mark of marks) {
        const key = `${mark.words.needle}\n${mark.words.before}\n${mark.words.after}`;
        const entry = placed.get(mark.id);
        if (entry?.key === key) {
          if (entry.mark.color !== mark.color) for (const band of entry.bands) band.dataset.color = mark.color;
          entry.mark = mark;
          continue;
        }
        const next: Placed = { key, mark, boxes: [], bands: entry?.bands ?? [] };
        placed.set(mark.id, next);
        place(next);
      }
    },
    /** Whether `id` is on a page: null until it has been looked for. */
    marked: (id: string) => {
      const entry = placed.get(id);
      return entry ? entry.boxes.length > 0 : null;
    },
    /** The PDF's own lines near a mark that has no place, for the agent to say which hold it. */
    near(id: string) {
      const entry = placed.get(id);
      return entry ? linesNear(words, entry.mark.words) : [];
    },
    /** Marks `id` on the lines the agent named; false when its words are not there. */
    placeAt(id: string, named: PdfLines) {
      const entry = placed.get(id);
      if (!entry) return false;
      if (entry.boxes.length) return true;
      lines.set(id, named);
      place(entry);
      if (!entry.boxes.length) lines.delete(id);
      return entry.boxes.length > 0;
    },
    emphasize(id: string | null) {
      toggle(active, 'data-active', false);
      active = id;
      toggle(active, 'data-active', true);
    },
    /** What agent-arrivals.ts draws a new mark in with, as the text's painter gives it (passage-bands.ts). */
    hold(id: string) {
      held.add(id);
      toggle(id, 'data-arriving', true);
    },
    release(id: string) {
      held.delete(id);
      toggle(id, 'data-arriving', false);
    },
    boxesOf(id: string) {
      const entry = placed.get(id);
      return (entry?.boxes ?? []).flatMap((box) => {
        const block = layerOf(box.page);
        if (!block?.offsetWidth) return [];
        const { offsetWidth: width, offsetHeight: height } = block;
        return [{ block, order: -4, color: entry!.mark.color, box: { left: box.left * width, right: box.right * width, top: box.top * height, bottom: box.bottom * height } }];
      });
    },
    dispose() {
      for (const [band, timer] of leaving) {
        clearTimeout(timer);
        band.remove();
      }
      for (const layer of layers.values()) layer.remove();
      layers.clear();
      placed.clear();
    },
  };
}
