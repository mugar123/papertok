import { GlobalWorkerOptions, PDFWorker } from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// The first PDF.js worker takes several frames to start. An unclaimed worker
// holds only local code. It never sees a document until the reader opens one.
let prepared: { worker: PDFWorker; timer: ReturnType<typeof setTimeout> } | undefined;

export function takePdfWorker() {
  if (!prepared) return undefined;
  const { worker, timer } = prepared;
  prepared = undefined;
  clearTimeout(timer);
  return worker;
}

export function preparePdfWorker() {
  if (prepared) return;
  const worker = new PDFWorker();
  const discard = () => {
    if (prepared?.worker === worker) takePdfWorker()?.destroy();
  };
  prepared = { worker, timer: setTimeout(discard, 3000) };
  void worker.promise.catch(discard);
}
