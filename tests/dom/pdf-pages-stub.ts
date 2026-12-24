/**
 * PDF.js for `pdf-pages.tsx`, with each page's drawing and text layer finished or failed by the
 * test. Pages are 600 × 800 at scale 1; a text layer that finishes holds one line, and with
 * `textThrows` a page's text cannot even be asked for.
 */
export const GlobalWorkerOptions = { workerSrc: '' };

/** `canvas` is what a drawing was asked on, and `fonts` the document its PDF was told to load fonts into. */
type Step = { page: number; finish: () => void; fail: () => void; canvas?: HTMLCanvasElement; fonts?: Document };
export const drawings: Step[] = [];
export const texts: Step[] = [];
export const cleaned: number[] = [];
export const settings = { pages: 3, failLoading: false, textThrows: false };
export const workers: PDFWorker[] = [];
export const openedWith: Array<PDFWorker | undefined> = [];

export class PDFWorker {
  promise = Promise.resolve();
  destroyed = false;
  constructor() { workers.push(this); }
  destroy() { this.destroyed = true; }
}

export function reset() {
  drawings.length = 0;
  texts.length = 0;
  cleaned.length = 0;
  workers.length = 0;
  openedWith.length = 0;
  settings.pages = 3;
  settings.failLoading = false;
  settings.textThrows = false;
}

const page = (number: number, fonts?: Document) => ({
  cleanup() { cleaned.push(number); return true; },
  getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
  render: ({ canvas }: { canvas?: HTMLCanvasElement } = {}) => {
    let step: Step = { page: number, finish() {}, fail() {} };
    const promise = new Promise<void>((resolve, reject) => {
      step = { page: number, finish: resolve, fail: () => reject(new Error('Drawing failed')), canvas, fonts };
    });
    drawings.push(step);
    return { promise, cancel: () => step.fail() };
  },
  streamTextContent: () => {
    if (settings.textThrows) throw new Error('Text content unavailable');
    return { page: number };
  },
});

export function getDocument({ ownerDocument, worker }: { ownerDocument?: Document; worker?: PDFWorker } = {}) {
  openedWith.push(worker);
  const doc = { numPages: settings.pages, getPage: async (number: number) => page(number, ownerDocument) };
  return { promise: settings.failLoading ? Promise.reject(new Error('Invalid PDF structure')) : Promise.resolve(doc), destroy: async () => {} };
}

export class TextLayer {
  private readonly container: HTMLElement;
  private readonly page: number;
  private step: Step | null = null;
  constructor({ textContentSource, container }: { textContentSource: { page: number }; container: HTMLElement }) {
    this.container = container;
    this.page = textContentSource.page;
  }

  render() {
    return new Promise<void>((resolve, reject) => {
      this.step = {
        page: this.page,
        finish: () => {
          const line = document.createElement('span');
          line.textContent = `A line of text on page ${this.page}`;
          this.container.append(line);
          resolve();
        },
        fail: () => reject(new Error('Text layer failed')),
      };
      texts.push(this.step);
    });
  }

  cancel() {
    this.step?.fail();
  }
}
