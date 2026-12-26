/** PDF.js as `reader-print.ts` uses it: every file is one blank page. `opened` keeps the size of each file, in order. */
export const opened: number[] = [];
export const PDFWorker = { create: () => ({ destroy() {} }) };

export function getDocument({ data }: { data: ArrayBuffer }) {
  opened.push(data.byteLength);
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 100 * scale }),
    render: () => ({ promise: Promise.resolve() }),
  };
  return { promise: Promise.resolve({ numPages: 1, getPage: async () => page }), destroy: async () => {} };
}
