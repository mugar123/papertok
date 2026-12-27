import type { EditorBuild, EditorProject, EditorScope } from '../models/latex-editor.ts';
import { parseNativeFullText } from '../utils/reader-native-version.ts';
import type { FullText } from '../utils/full-text.ts';
import type { latexEditor } from './latex-editor.ts';
import { buildFromTemplate, type PublishedPaper, type TemplateEditor, type TemplatePlanner } from './reader-template.ts';

type SourceEditor = Pick<typeof latexEditor, 'readerDocument' | 'prepareReaderSource'>;
type SyncEditor = SourceEditor & Pick<typeof latexEditor, 'buildReaderSource' | 'storeReaderPdf'>;
type Print = (doc: FullText, title: string) => Promise<string>;
/** The paper’s own LaTeX, for a version that can be typeset with it. */
type Template = { editor: TemplateEditor; paper: PublishedPaper; plan?: TemplatePlanner };

// The generated file may expand beyond the native editor limit even when
// the saved article fits. It can still be printed directly from Reader.
const SOURCE_BYTES = 8 * 1024 * 1024;
const active = new Map<string, { id: string; work: Promise<void>; templated: Promise<boolean> }>();
const keyOf = ({ uid, paperKey }: EditorScope) => JSON.stringify([uid, paperKey]);

export function cancelReaderLatexSyncs() {
  active.clear();
}

// Read from disk for export. The displayed document can already contain temporary blob URLs.
async function savedSource(editor: SourceEditor, scope: EditorScope, id: string, title: string) {
  const saved = await editor.readerDocument(scope, id);
  const doc = saved && saved.buildId === id && 'native' in saved && parseNativeFullText(saved.native, id);
  if (!doc) throw new Error('The saved text of My version could not be read. Reopen this paper and try again.');
  const { readerSource } = await import('../utils/reader-source.ts');
  return { ...readerSource(doc, title), doc };
}

export async function openReaderSource(editor: SourceEditor, scope: EditorScope, id: string, title: string): Promise<EditorProject> {
  // A build under way can still bring the project in the paper's own LaTeX.
  const running = active.get(keyOf(scope));
  if (running?.id === id) await running.templated.catch(() => false);
  const project = await editor.prepareReaderSource(scope, id);
  if (project) return project;
  const { tex, assets } = await savedSource(editor, scope, id, title);
  const created = await editor.prepareReaderSource(scope, id, { tex, assets });
  if (!created) throw new Error('My version changed. Reopen this paper to edit it.');
  return created;
}

/** A clean project shares its PDF with Reader, including an in-flight print
 * of content the generated LaTeX cannot reproduce. Only changed files need
 * a new preview. Never compile a different revision after waiting. */
export async function buildReaderPreview(
  editor: SyncEditor & Pick<typeof latexEditor, 'readerLatest' | 'readerPdf'>,
  scope: EditorScope, id: string, title: string,
): Promise<EditorBuild> {
  const built = await editor.buildReaderSource(scope, id, false);
  if (built) return built;
  await startBackgroundLatexPdfSync(editor, scope, id, title);
  const latest = await editor.readerLatest({ ...scope, sourceId: id }, true);
  const pdf = latest?.buildId === id && !latest.stale && latest.hasPdf && await editor.readerPdf(scope, id);
  if (!pdf || pdf.buildId !== id || pdf.stale) {
    throw new Error('My version changed. Build the current source again.');
  }
  return {
    success: true, log: '', pdfBase64: pdf.pdfBase64, buildId: id,
    builtAt: pdf.builtAt, sourceRevision: pdf.sourceRevision,
  };
}

async function printVersion(doc: FullText, title: string) {
  const { printReaderPdf } = await import('./reader-print.ts');
  return printReaderPdf(doc, title);
}

/** One background job per open version, independent of the selected Reader tab. */
export function startBackgroundLatexPdfSync(
  editor: SyncEditor, scope: EditorScope, id: string, title: string, print: Print = printVersion, template?: Template,
): Promise<void> {
  const key = keyOf(scope);
  const existing = active.get(key);
  if (existing?.id === id) return existing.work;
  const source = savedSource(editor, scope, id, title);
  const templated = fromTemplate();
  const work: Promise<void> = templated.then(done => (done ? undefined : typeset())).finally(() => { if (current()) active.delete(key); });
  active.set(key, { id, work, templated });
  return work;

  function current(): boolean {
    return active.get(key)?.work === work;
  }
  /** Whether nothing is left to do: the paper's own LaTeX built it, or the reader left it. */
  async function fromTemplate() {
    const { doc } = await source;
    if (!current()) return true;
    if (!template || await editor.prepareReaderSource(scope, id)) return !current();
    // Whatever stops it (no source, no TeX, a class arXiv does not send), the version is typeset instead.
    const built = await buildFromTemplate(template.editor, scope, id, doc, template.paper, current, template.plan).catch(() => false);
    return built || !current();
  }
  async function typeset() {
    const { tex, assets, doc, needsPrint } = await source;
    const oversized = tex.length > SOURCE_BYTES ||
      (tex.length > SOURCE_BYTES / 3 && new TextEncoder().encode(tex).byteLength > SOURCE_BYTES);
    if (!oversized) {
      const project = await editor.prepareReaderSource(scope, id, { tex, assets });
      if (!project || !current()) return;
    }
    if (!oversized && !needsPrint) {
      // Keep compilation inside the Mac app's TeX sandbox. A missing TeX installation
      // or an unsupported template can still be printed by Chromium.
      const result = await editor.buildReaderSource(scope, id, true).catch(() => null);
      if (!current() || result?.success) return;
    }
    const pdf = await print(doc, title);
    if (current() && !await editor.storeReaderPdf(scope, id, pdf)) {
      throw new Error('The version changed while preparing the PDF. Reopen the paper to try again.');
    }
  }
}
