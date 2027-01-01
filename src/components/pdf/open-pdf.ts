type PageSource = {
  getPage: (number: number) => Promise<{ getViewport: (options: { scale: number }) => { width: number; height: number } }>;
};

/**
 * The loaded document and its first page's height-to-width ratio, or null when
 * the document itself cannot be read. A first page that fails to load only
 * leaves the ratio unknown (null): the other pages may still draw, and the
 * page draws decide whether the PDF is handed off. A document the server
 * refused with 413 (pdf.js's ResponseException carries the status) is reported
 * as too large, so the reader can be told why.
 */
export async function openPdf<Doc extends PageSource>(loading: Promise<Doc>): Promise<{ doc: Doc; ratio: number | null } | { reason: 'too_large' } | null> {
  let doc: Doc;
  try {
    doc = await loading;
  } catch (error) {
    return (error as { status?: unknown } | null)?.status === 413 ? { reason: 'too_large' } : null;
  }
  try {
    const { width, height } = (await doc.getPage(1)).getViewport({ scale: 1 });
    return { doc, ratio: height / width };
  } catch {
    return { doc, ratio: null };
  }
}
