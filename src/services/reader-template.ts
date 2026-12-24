import type { EditorScope } from '../models/latex-editor.ts';
import { latexLogErrors } from '../components/editor/latex-log.ts';
import type { FullText } from '../utils/full-text.ts';
import { applyTemplate, type TemplatePlan, type WrittenEdit } from '../utils/template-source.ts';
import type { TemplateRequest } from '../utils/template-worker.ts';
import type { latexEditor } from './latex-editor.ts';

export type TemplateEditor = Pick<typeof latexEditor, 'readerTemplate' | 'buildReaderTemplate'>;
/** The paper as published, which says where in its source each passage is. */
export type PublishedPaper = { arxivId: string; title: string; text: () => Promise<FullText | null> };
export type TemplatePlanner = (request: TemplateRequest) => Promise<TemplatePlan>;

const ATTEMPTS = 8;
// A whole translation can leave out a table cell or a caption its source writes in a way of its own.
// An edit of a few passages cannot leave out any: it would be the edit itself.
const WHOLE_PAPER = 20;
const LEFT_OUT = 0.03;
// TeX can notice a mistake some lines after it.
const REACH = 30;
// The Editor waits for this. No other build starts after it, and a source not read by then is given up.
const BUDGET_MS = 120_000;
const PLAN_MS = 30_000;

function planInWorker(request: TemplateRequest): Promise<TemplatePlan> {
  const worker = new Worker(new URL('../utils/template-worker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<TemplatePlan>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The paper’s source took too long to read.')), PLAN_MS);
    worker.addEventListener('message', ({ data }: MessageEvent<TemplatePlan>) => resolve(data));
    worker.addEventListener('error', event => reject(new Error(event.message || 'The paper’s source could not be read.')));
    worker.postMessage(request);
  }).finally(() => {
    clearTimeout(timer);
    worker.terminate();
  });
}

/** The passages a failed build points at: those on its line, or the last ones before it. */
function suspects(log: string, root: string, written: readonly WrittenEdit[], kept: ReadonlySet<string>): string[] {
  const [error] = latexLogErrors(log);
  if (!error?.path || error.line === undefined) return [];
  const { line } = error;
  // The main file is built under the name of the version's own.
  const folder = root.slice(0, root.lastIndexOf('/') + 1);
  const path = error.path === 'my-version.tex' ? root : folder + error.path;
  const here = written.filter(edit => edit.path === path && !kept.has(edit.id));
  const on = here.filter(edit => edit.firstLine <= line && edit.lastLine >= line - 1);
  const near = on.length ? on : here.filter(edit => edit.firstLine <= line && edit.lastLine >= line - REACH);
  return near.map(edit => edit.id);
}

/**
 * Builds a version with the paper's own LaTeX: its class, its macros, its figures and every passage
 * the reader did not change. A passage the paper's setup refuses is written again without formatting,
 * then left as published. False when the version cannot be shown whole this way; nothing is saved
 * then, and the caller typesets it from the Reader's text.
 */
export async function buildFromTemplate(
  editor: TemplateEditor, scope: EditorScope, id: string, version: FullText, paper: PublishedPaper,
  current: () => boolean, plan: TemplatePlanner = planInWorker,
): Promise<boolean> {
  const [template, original] = await Promise.all([editor.readerTemplate(scope, paper.arxivId), paper.text()]);
  if (!template || !original || !current()) return false;
  // Text read back from an edited LaTeX project has no names for its passages: only the paper's own order can stand for them.
  if (!version.passages && (version.body.length !== original.body.length || version.body.some((block, index) => block.t !== original.body[index].t))) return false;
  const { edits, missed, changed } = await plan([original, version, paper.title, template.files, template.rootFile]);
  const spare = (changed < WHOLE_PAPER ? 0 : Math.floor(changed * LEFT_OUT)) - missed.length;
  if (!edits.length || spare < 0 || missed.includes('title')) return false;
  const plain = new Set<string>();
  const kept = new Set<string>();
  const started = performance.now();
  for (let attempt = 0; attempt < ATTEMPTS && current() && performance.now() - started < BUDGET_MS; attempt++) {
    const applied = applyTemplate(template.files, edits, plain, kept);
    if (!applied) return false;
    const built = await editor.buildReaderTemplate(scope, id, applied.files);
    if (!built || built.success) return Boolean(built);
    const found = suspects(built.log, template.rootFile, applied.written, kept);
    if (!found.length) return false;
    // A passage with no other way to be written is left out like any other: it counts, or the
    // paper would build as published and pass for the version.
    for (const passage of found) {
      const last = plain.has(passage) || edits.some(edit => edit.id === passage && !edit.plain);
      (last ? kept : plain).add(passage);
    }
    if (kept.size > spare) return false;
  }
  return false;
}
