/** Controlled PDF.js boundaries; matching and rendering lifecycle still run in the component. */
export const GlobalWorkerOptions = { workerSrc: '' };
export const state = { started: 0, destroyed: 0, rendering: 0, cancelled: 0, pages: [] as number[], textReads: 0,
  /** What each drawing was asked on, and the document its PDF was told to load fonts into. */
  drawings: [] as { canvas: HTMLCanvasElement; fonts?: Document }[],
  workers: [] as PDFWorker[], openedWith: [] as (PDFWorker | undefined)[] };
/** A `stuck` worker answers nothing more, not even to close a document. */
export const documentOptions = { numPages: 2, width: 500, height: 700, stuck: false };
let open: (() => void) | null = null;
let draw: (() => void) | null = null;
let rejectLoading: (error: Error) => void = () => {};
let rejectDrawing: (error: Error) => void = () => {};

export const openDocument = () => open?.();
export const finishDrawing = () => draw?.();
export const failLoading = () => rejectLoading(new Error('Invalid PDF structure'));
export const failDrawing = () => rejectDrawing(new Error('Rendering failed'));

export class PDFWorker {
  promise = Promise.resolve();
  destroyed = false;
  constructor() { state.workers.push(this); }
  destroy() { this.destroyed = true; }
}

export function getDocument({ ownerDocument, worker }: { ownerDocument?: Document; worker?: PDFWorker } = {}) {
  state.started += 1;
  state.openedWith.push(worker);
  const doc = {
    numPages: documentOptions.numPages,
    getPage: async (number: number) => {
      state.pages.push(number);
      return {
        getTextContent: async () => {
          state.textReads += 1;
          return { items: [{ str: number === 2 ? 'Figure 2 A Taxonomy of Representative Studies Across Seven Milestones.' : 'Introduction' }] };
        },
        cleanup() {},
        getViewport: ({ scale }: { scale: number }) => ({ width: documentOptions.width * scale, height: documentOptions.height * scale }),
        render: ({ canvas }: { canvas: HTMLCanvasElement }) => {
          state.rendering += 1;
          state.drawings.push({ canvas, fonts: ownerDocument });
          const promise = new Promise<void>((resolve, reject) => { draw = resolve; rejectDrawing = reject; });
          return { promise, cancel() { state.cancelled += 1; rejectDrawing(new Error('Rendering cancelled')); } };
        },
      };
    },
  };
  const promise = new Promise<typeof doc>((resolve, reject) => { open = () => resolve(doc); rejectLoading = reject; });
  return { promise, destroy: async () => { state.destroyed += 1; if (documentOptions.stuck) await new Promise(() => {}); rejectLoading(new Error('Loading cancelled')); } };
}
