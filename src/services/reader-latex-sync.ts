import { latexLogErrors } from '../components/editor/latex-log.ts';
import type { EditorBuild, EditorProject, EditorReaderDocument, EditorReaderPdfBuild, EditorScope } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import { parseNativeFullText } from '../utils/reader-native-version.ts';
import { thisComputer } from './desktop.ts';
import type { latexEditor } from './latex-editor.ts';

type SourceEditor = Pick<typeof latexEditor, 'readerDocument' | 'prepareReaderSource'>;
type PdfEditor = SourceEditor & Pick<typeof latexEditor, 'buildReaderPdf' | 'storeReaderPdf' | 'cancelReaderPublication'>;
type Print = (doc: FullText, title: string) => Promise<string>;

/**
 * How preparing a version's PDF ended. `message` says why it failed, for the reader; `log` is TeX's
 * own error. `replaced`: nobody cancelled it, but another version of the paper took its place; `by`
 * settles once that one has ended.
 */
export type ReaderPdfOutcome =
  | { status: 'attached' }
  | { status: 'cancelled' }
  | { status: 'replaced'; by: Promise<ReaderPdfOutcome> }
  | { status: 'failed'; message: string; log?: string };

// The generated file may expand beyond the native editor limit even when
// the saved article fits. It can still be printed directly from Reader.
const SOURCE_BYTES = 8 * 1024 * 1024;
const CANCELLED = { status: 'cancelled' } as const;
const UNPRINTABLE = { status: 'failed', message: 'The text of this version could not be laid out as a PDF.' } as const;

/** The paper's job: at most one, for the version whose PDF was asked for last. */
interface Job { id: string; requestId: string; work: Promise<ReaderPdfOutcome>; stop: (outcome: ReaderPdfOutcome) => void }
const active = new Map<string, Job>();
const keyOf = ({ uid, paperKey }: EditorScope) => JSON.stringify([uid, paperKey]);

/** Signing out: the Mac app stops the account's compilers itself. */
export function dropReaderPdfs() {
  for (const job of [...active.values()]) job.stop(CANCELLED);
}

async function generatedSource(doc: FullText, title: string) {
  const { readerSource } = await import('../utils/reader-source.ts');
  const { needsPrint, missingFormula, ...source } = readerSource(doc, title, { remoteFigures: true });
  const { tex } = source;
  const oversized = tex.length > SOURCE_BYTES ||
    (tex.length > SOURCE_BYTES / 3 && new TextEncoder().encode(tex).byteLength > SOURCE_BYTES);
  return { source, missingFormula, printOnly: needsPrint || oversized };
}

/** Saved builds never change: one whose formulas have no LaTeX is not generated again each turn. */
const withoutSource = new Set<string>();

// Read from disk for export. The displayed document can already contain temporary blob URLs.
const nativeText = (saved: EditorReaderDocument | null, id: string) =>
  (saved && saved.buildId === id && 'native' in saved ? parseNativeFullText(saved.native, id) : null);

export async function openReaderSource(editor: SourceEditor, scope: EditorScope, id: string, title: string): Promise<EditorProject> {
  const project = await editor.prepareReaderSource(scope, id);
  if (project) return project;
  const refusal = 'My version has formulas PaperTok cannot write as LaTeX, so its source cannot be edited.';
  const key = `${keyOf(scope)}\n${id}`;
  if (withoutSource.has(key)) throw new Error(refusal);
  const doc = nativeText(await editor.readerDocument(scope, id), id);
  if (!doc) throw new Error('The saved text of My version could not be read. Reopen this paper and try again.');
  const { source, missingFormula } = await generatedSource(doc, title);
  if (missingFormula) {
    withoutSource.add(key);
    throw new Error(refusal);
  }
  const created = await editor.prepareReaderSource(scope, id, source);
  if (!created) throw new Error('My version changed. Reopen this paper to edit it.');
  return created;
}

/** A clean project shares its PDF with Reader, including one it is preparing. Only changed files
 * need a new preview. Never compile a different revision after waiting. */
export async function buildReaderPreview(
  editor: PdfEditor & Pick<typeof latexEditor, 'buildReaderSource' | 'readerLatest' | 'readerPdf'>,
  scope: EditorScope, id: string, title: string,
): Promise<EditorBuild> {
  const built = await editor.buildReaderSource(scope, id);
  if (built) return built;
  const outcome = await prepareReaderPdf(editor, scope, id, title);
  if (outcome.status === 'cancelled') throw new Error('The PDF was cancelled in Reader.');
  if (outcome.status === 'replaced') throw new Error('PaperTok is preparing the PDF of another version. Build this one again when it has finished.');
  if (outcome.status === 'failed') {
    if (outcome.log) return { success: false, log: outcome.log };
    throw new Error(outcome.message);
  }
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

/** Whichever shape the version was saved in, laid out by the app instead of by TeX. */
async function printSaved(saved: EditorReaderDocument, title: string, print: Print) {
  const { parseReaderBuild } = await import('../components/editor/editor-reader-document.ts');
  const urls: string[] = [];
  try {
    return await print(nativeText(saved, saved.buildId) ?? parseReaderBuild(saved, urls), title);
  } finally {
    urls.forEach(url => URL.revokeObjectURL(url));
  }
}

function texFailure(detail: string) {
  // The Mac app sends TeX's error and the source line it stopped at joined in one.
  const log = detail.replace(/\s+(l\.\d+\s)/, '\n$1');
  const [error] = latexLogErrors(log);
  if (!error) return { message: 'LaTeX could not build this version.', log };
  const place = [error.path, error.line !== undefined && `line ${error.line}`].filter(Boolean).join(', ');
  const words = error.message.replace(/^(?:LaTeX|Package \S+) Error:\s*/, '').replace(/([^.!?])$/, '$1.');
  return { message: `LaTeX stopped at ${place || 'an error'}: ${words}`, log };
}

function failure({ reason, detail }: Extract<EditorReaderPdfBuild, { status: 'failed' }>): ReaderPdfOutcome {
  if (reason === 'no_tex') return { status: 'failed', message: `No LaTeX installation was found on ${thisComputer()}. Install one, then try again.` };
  if (reason === 'stale_source') return { status: 'failed', message: 'The LaTeX of this version changed after it was saved. Build it in Editor.' };
  if (reason === 'build_failed' && detail) return { status: 'failed', ...texFailure(detail) };
  return { status: 'failed', message: 'LaTeX could not build this version.' };
}

/** Stops the job for this version. Whoever waits for it is told at once. False when it is not the paper's job. */
export function cancelReaderPdf(scope: EditorScope, id: string) {
  const job = active.get(keyOf(scope));
  if (job?.id !== id) return false;
  job.stop(CANCELLED);
  return true;
}

/**
 * Prepares the PDF of a version that has Reader text and none. A second call for the version joins
 * the job already running; a call for another version of the paper replaces it. The result settles
 * once the PDF is attached, the job is stopped or nothing could make the PDF: it never rejects.
 */
export function prepareReaderPdf(
  editor: PdfEditor, scope: EditorScope, id: string, title: string, print: Print = printVersion,
): Promise<ReaderPdfOutcome> {
  const key = keyOf(scope);
  const existing = active.get(key);
  if (existing?.id === id) return existing.work;
  const requestId = crypto.randomUUID();
  let settle: (outcome: ReaderPdfOutcome) => void = () => {};
  const stopped = new Promise<ReaderPdfOutcome>(resolve => { settle = resolve; });
  let compiling = false;
  const current = () => active.get(key)?.requestId === requestId;
  const job: Job = {
    id,
    requestId,
    stop(outcome) {
      if (!current()) return;
      active.delete(key);
      settle(outcome);
      if (compiling) void editor.cancelReaderPublication(scope, requestId).catch(() => undefined);
    },
    // Started once the job is registered, so `current` holds from its first step.
    work: Promise.race([Promise.resolve().then(run), stopped]),
  };
  existing?.stop({ status: 'replaced', by: job.work });
  active.set(key, job);
  return job.work;

  async function compile(): Promise<EditorReaderPdfBuild> {
    compiling = true;
    try {
      return await editor.buildReaderPdf(scope, id, requestId);
    } catch {
      return { status: 'failed', reason: 'build_failed' };
    } finally {
      compiling = false;
    }
  }

  async function run(): Promise<ReaderPdfOutcome> {
    try {
      return await attach();
    } catch {
      return UNPRINTABLE;
    } finally {
      if (current()) active.delete(key);
    }
  }

  async function attach(): Promise<ReaderPdfOutcome> {
    const saved = await editor.readerDocument(scope, id).then(answer => (answer?.buildId === id ? answer : null), () => null);
    if (!current()) return CANCELLED;
    // LaTeX generated from an older version's text can leave out what only the printer can lay out.
    const doc = nativeText(saved, id);
    const generated = doc && await generatedSource(doc, title);
    let failed: ReaderPdfOutcome = UNPRINTABLE;
    if (!generated?.printOnly) {
      if (!current()) return CANCELLED;
      let built = await compile();
      if (current() && generated && built.status === 'failed' && built.reason === 'no_source') {
        try {
          if (await editor.prepareReaderSource(scope, id, generated.source) && current()) built = await compile();
        } catch (cause) {
          // The printer leaves out every image on the web, and an attached PDF is not made again:
          // a download that failed for now is worth another try instead.
          if (current() && generated.source.figures.length) {
            return { status: 'failed', message: cause instanceof Error ? cause.message : 'LaTeX could not build this version.' };
          }
        }
      }
      if (!current()) return CANCELLED;
      if (built.status === 'attached') return built;
      if (built.reason === 'cancelled') return CANCELLED;
      failed = failure(built);
    }
    if (!saved) return failed;
    try {
      const pdf = await printSaved(saved, title, print);
      if (!current()) return CANCELLED;
      if (await editor.storeReaderPdf(scope, id, pdf)) return { status: 'attached' };
      return { status: 'failed', message: 'This version changed while its PDF was being prepared. Reopen the paper, then try again.' };
    } catch {
      return failed;
    }
  }
}
