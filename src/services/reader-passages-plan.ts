import type { EditorPreamble, EditorReaderBuild, EditorReaderVersionUnit, EditorScope } from '../models/latex-editor.ts';
import { isPdfOnlyBuild, isUnreadableBuild } from '../models/latex-editor.ts';
import { parseReaderBuild } from '../components/editor/editor-reader-document.ts';
import type { FullText } from '../utils/full-text.ts';
import type { MathCheck } from '../utils/latex-passage-blocks.ts';
import { MAX_USED_MACROS } from '../utils/latex-passage-scan.ts';
import { fitsPassageChanges, MAX_CHANGES, MAX_OPERATIONS, paperHasNameReferences, planPassageUnits, planPassages, type PassageBase, type PassageChange, type ReaderPassages } from '../utils/reader-passages.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import { loadTemml, temmlFormulaCheck } from '../utils/temml-loader.ts';
import { getFullTextSource, parseFullTextAnswer } from './full-text-service.ts';
import type { latexEditor } from './latex-editor.ts';

type Offer = { arxivId?: string; author: string; requestId: string };

type Editor = Pick<typeof latexEditor, 'readerSelected' | 'readerLatest' | 'readerDocument' | 'readerPreambleMacros' | 'readerVersionUnits'>;
/** `loadMath`: the check that a formula renders in the Reader, or null when it cannot be had. */
type PlanDeps = { loadMath?: () => Promise<MathCheck | null> };

/** Small edits get three seconds. Each 20,000 source characters beyond the first 20,000
 * adds a second for scanning and replay, up to fifteen seconds for a whole paper. */
function planWait(edits: readonly { oldText: string; newText?: string }[]) {
  const size = edits.reduce((sum, edit) => sum + Math.max(edit.oldText.length, edit.newText?.length ?? 0), 0);
  return Math.min(15, 3 + Math.max(0, Math.ceil(size / 20_000) - 1)) * 1000;
}

/** The change's id, from the publication's request: the same addition asked again plans the same change. */
async function changeId(requestId: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requestId)));
  return Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Whether the paper has no Reader build at all. Choosing the Original only clears the choice: the
 * newest build stays, and the LaTeX keeps every change accepted before, which the published text lacks.
 */
async function noBuildYet(editor: Pick<Editor, 'readerLatest'>, scope: EditorScope) {
  return (await editor.readerLatest(scope)) === null;
}

/**
 * The text My version shows now, when it comes from the published paper: the paper's own text when
 * the paper has no Reader build yet, or a composed My version with its record. Null with the
 * Original chosen over an earlier build, and for a converted or PDF-only My version, whose text the
 * published paper's does not describe.
 */
async function shownText(editor: Editor, scope: EditorScope, arxivId: string | undefined, signal: AbortSignal): Promise<{ base: PassageBase; doc: FullText | null; changes: PassageChange[] } | null> {
  const selected = await editor.readerSelected(scope);
  if (!selected) {
    if (!(await noBuildYet(editor, scope))) return null;
    const base = await getFullTextSource({ arxivId }, signal);
    return base && { base, doc: parseFullTextAnswer(base), changes: [] };
  }
  if (isPdfOnlyBuild(selected) || isUnreadableBuild(selected)) return null;
  const answer = await editor.readerDocument(scope, selected.buildId);
  if (!answer || !('passages' in answer) || answer.passages.base.format !== 'latexml' || !Array.isArray(answer.passages.changes)) return null;
  // Composed the way the Reader loads it; it throws for a record that does not apply.
  return { base: answer.passages.base, doc: parseReaderBuild(answer, []), changes: answer.passages.changes };
}

/**
 * The passages record that adds `version` to My version as text: the published paper's source
 * document and the accepted changes, this one last. Null whenever the text My version shows does
 * not come from the published paper, or anything fails, or
 * the plan takes longer than its deadline: the version is then published as it was before
 * passages existed. An answer that comes after the deadline is dropped. Passages are converted with
 * the macros the paper's preamble defines and every formula checked by Temml; without the check, or
 * with a preamble that may miss a definition, nothing is planned.
 */
export async function planReaderPassages(editor: Editor, scope: EditorScope, version: ReaderVersion, by: Offer, deps: PlanDeps = {}): Promise<ReaderPassages | null> {
  const loadMath = deps.loadMath ?? defaultMath;
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => { deadline.abort(); resolve(null); }, planWait(version.kind === 'explanation' ? [] : version.edits));
  });
  try {
    return await Promise.race([plan(editor, scope, version, by, loadMath, deadline.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The paper's macros and the names it defines in forms the app cannot expand, from the Mac app's
 * answer; null when the answer is malformed or may miss a definition (`complete` not true). No
 * answer means the project is not on disk: nothing is defined. Built-in names the paper redefines
 * then keep their built-in meaning, but publication compiles the same root file in the same
 * project, which then does not exist, so such a record is never published.
 */
function readPreamble(answer: unknown): Omit<EditorPreamble, 'complete'> | null {
  if (answer === null) return { macros: {}, opaque: [] };
  if (typeof answer !== 'object' || Array.isArray(answer)) return null;
  const { macros, opaque, complete, nameReferences, computedNames } = answer as Partial<Record<keyof EditorPreamble, unknown>>;
  if (complete !== true || !Array.isArray(opaque) || !opaque.every((name): name is string => typeof name === 'string')) return null;
  if (typeof macros !== 'object' || macros === null || Object.getPrototypeOf(macros) !== Object.prototype) return null;
  if ('nameReferences' in answer && typeof nameReferences !== 'boolean') return null;
  if ('computedNames' in answer && typeof computedNames !== 'boolean') return null;
  return {
    macros: macros as EditorPreamble['macros'],
    opaque,
    ...(nameReferences ? { nameReferences: true } : {}),
    ...(computedNames ? { computedNames: true } : {}),
  };
}

function readUnits(answer: unknown): EditorReaderVersionUnit[] | null {
  if (!answer || typeof answer !== 'object' || !('complete' in answer) || typeof answer.complete !== 'boolean'
    || !('units' in answer) || !Array.isArray(answer.units)) return null;
  const units: EditorReaderVersionUnit[] = [];
  for (const unit of answer.units as unknown[]) {
    if (!unit || typeof unit !== 'object' || Array.isArray(unit)) return null;
    const { path, kind, oldText, newText } = unit as Partial<Record<keyof EditorReaderVersionUnit, unknown>>;
    if (typeof path !== 'string' || !path.trim() || (kind !== 'prose' && kind !== 'frozen')
      || typeof oldText !== 'string' || (newText !== undefined && typeof newText !== 'string')) return null;
    units.push({ path, kind, oldText, ...(newText !== undefined ? { newText } : {}) });
  }
  return units;
}

async function defaultMath() {
  const temml = await loadTemml();
  return temml ? temmlFormulaCheck(temml) : null;
}

async function plan(editor: Editor, scope: EditorScope, version: ReaderVersion, by: Offer, loadMath: () => Promise<MathCheck | null>, signal: AbortSignal): Promise<ReaderPassages | null> {
  try {
    const id = await changeId(by.requestId);
    // Asked for together; the shown text alone may end the plan, so the others keep a rejection handler.
    const inputs = Promise.all([editor.readerPreambleMacros(scope, version.expectedRootFile), loadMath(),
      version.kind === 'explanation' ? null : editor.readerVersionUnits(scope, version.edits, version.expectedRootFile)]);
    inputs.catch(() => undefined);
    const shown = await shownText(editor, scope, by.arxivId, signal);
    if (!shown?.doc) return null;
    // Asked again after it was published, its change is already in My version: that record composes
    // it, which a restored offer's label needs. Publishing it again is answered from the receipt.
    const sent = shown.changes.findIndex(change => change.id === id);
    if (sent >= 0) return { base: shown.base, changes: shown.changes.slice(0, sent + 1) };
    if (shown.changes.length >= MAX_CHANGES) return null;
    const [answer, checkMath, scanned] = await inputs;
    const preamble = readPreamble(answer);
    // Without the formula check, or with a definition possibly missed, a passage could show what the PDF does not.
    if (!checkMath || !preamble) return null;
    if (signal.aborted) return null;
    const options = {
      id, author: by.author, macros: preamble.macros, opaque: preamble.opaque,
      ...(preamble.nameReferences ? { nameReferences: true } : {}), checkMath,
    };
    if (version.kind === 'explanation' && paperHasNameReferences([], options)) return null;
    const units = readUnits(scanned);
    if (scanned !== null && !units) return null;
    // Without a complete scan, neighbours cannot bound a missing passage.
    let change: PassageChange | null;
    if (scanned?.complete && units) {
      const planned = await planPassageUnits(shown.doc, units, options, signal);
      if (!planned || (planned.unplacedTitles && shown.doc.passages?.title)) return null;
      change = planned.change;
    } else if (preamble.computedNames) {
      // Computed preamble definitions stay isolated only when a complete unit scan verifies the edits.
      return null;
    } else change = planPassages(shown.doc, version, options);
    if (!change) return null;
    return appendChange(shown.base, shown.changes, change);
  } catch {
    return null;
  }
}

/**
 * Fetches ahead the published paper's text an offer would be composed over, while the paper has no
 * Reader build: Add to Reader then finds it without waiting. A composed My version holds its own.
 */
export async function prefetchPassagesBase(editor: Pick<Editor, 'readerSelected' | 'readerLatest'>, scope: EditorScope, arxivId?: string): Promise<void> {
  if (!(await editor.readerSelected(scope)) && (await noBuildYet(editor, scope))) await getFullTextSource({ arxivId });
}

function appendChange(base: PassageBase, previous: PassageChange[], change: PassageChange): ReaderPassages | null {
  if (change.operations.length > MAX_OPERATIONS || Object.keys(change.macros ?? {}).length > MAX_USED_MACROS) return null;
  const changes = [...previous, change];
  return fitsPassageChanges(changes) ? { base, changes } : null;
}

const attempted = new Map<string, boolean | Promise<boolean>>();

export function clearReaderPlans() {
  attempted.clear();
}

type RecoveryEditor = Pick<typeof latexEditor, 'readerOriginalUnits' | 'readerPreambleMacros' | 'readerAttachPassages'>;

/** Rebuild the text from the original checkpoint only when every changed file is accounted for. */
export async function recoverReaderPassages(editor: RecoveryEditor, scope: EditorScope,
  build: Pick<EditorReaderBuild, 'rootFile' | 'buildId' | 'sourceRevision'>, arxivId: string, left: AbortSignal, deps: PlanDeps = {}) {
  const key = JSON.stringify([scope.uid, scope.paperKey, build.buildId]);
  if (left.aborted) return false;
  const previous = attempted.get(key);
  if (previous !== undefined) return previous;
  // Until attachment starts, leaving the Reader cancels the plan. Once native code owns
  // the write, a Reader returning to the same build must wait for its result.
  const deadline = new AbortController();
  const signal = AbortSignal.any([left, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), 15_000);
  const stopped = new Promise<false>(resolve => {
    signal.addEventListener('abort', () => resolve(false), { once: true });
  });
  const result = Promise.race([prepare(), stopped]).then(async prepared => {
    clearTimeout(timer);
    if (!prepared || signal.aborted) return false;
    left.removeEventListener('abort', forget);
    const attached = await editor.readerAttachPassages(scope, build.buildId, build.sourceRevision, prepared);
    return attached.buildId === build.buildId && attached.sourceRevision === build.sourceRevision && attached.textAvailable;
  });
  function forget() {
    if (attempted.get(key) === result) attempted.delete(key);
  }
  attempted.set(key, result);
  left.addEventListener('abort', forget, { once: true });
  let recovered = false;
  try {
    recovered = await result;
    return recovered;
  } finally {
    clearTimeout(timer);
    left.removeEventListener('abort', forget);
    if (attempted.get(key) === result) attempted.set(key, recovered);
  }

  async function prepare() {
    const scanned = await editor.readerOriginalUnits(scope, build.rootFile);
    if (signal.aborted || scanned?.complete !== true || typeof scanned.sourceRevision !== 'string' || !scanned.sourceRevision
      || scanned.sourceRevision !== build.sourceRevision) return false;
    const units = readUnits(scanned);
    if (!units?.length) return false;
    const [base, answer, checkMath, id] = await Promise.all([
      getFullTextSource({ arxivId }, signal), editor.readerPreambleMacros(scope, build.rootFile),
      (deps.loadMath ?? defaultMath)(), changeId(build.buildId),
    ]);
    const preamble = answer && readPreamble(answer);
    if (signal.aborted || !base || !preamble || !checkMath) return false;
    const doc = parseFullTextAnswer(base);
    if (!doc) return false;
    const planned = await planPassageUnits(doc, units, {
      id, author: '', macros: preamble.macros, opaque: preamble.opaque,
      ...(preamble.nameReferences ? { nameReferences: true } : {}), checkMath,
    }, signal);
    if (signal.aborted || !planned) return false;
    return appendChange(base, [], planned.change);
  }
}
