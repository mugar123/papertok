import type { Paper } from '../models/paper.ts';
import { agentPaperKey } from '../utils/agent-paper-markdown.ts';
import { getFullText } from './full-text-service.ts';
import type { EditorConversionRefusal, EditorScope } from '../models/latex-editor.ts';
import { isEditorConversionRefusal, isPdfOnlyBuild, isUnreadableBuild } from '../models/latex-editor.ts';
import { composedDocument, countPdfPassages, parseReaderBuild } from '../components/editor/editor-reader-document.ts';
import type { Block, FigureImage, FullText, Inline } from '../utils/full-text.ts';
import { isBuildAsset, sanitizeSvgDataUrl } from '../utils/full-text.ts';
import type { ReaderPassages } from '../utils/reader-passages.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import { createSessionCache } from '../utils/session-cache.ts';
import { versionBlock } from '../utils/reader-version-latex.ts';
import {
  READER_NATIVE_PATH,
  applyReaderNativeVersion,
  hasPdfOnlyBlocks,
  isReaderNativeVersion,
  parseNativeFullText,
  serializeReaderNativeSnapshot,
  sha256Hex,
} from '../utils/reader-native-version.ts';
import type { latexEditor } from './latex-editor.ts';
import { ReaderPublicationError } from './latex-editor.ts';

type Editor = Pick<typeof latexEditor, 'sourceState' | 'readerPreflight' | 'publishReaderVersion' | 'readerDocument'>;
type NativeEditor = Pick<typeof latexEditor, 'publishReaderNative' | 'readerDocument' | 'readerSelected' | 'readerLatest'>;

export function readerBaseBuild(doc: FullText): string | null {
  return doc.source === 'editor' ? /^papertok-editor:\/\/([a-f0-9]{64})$/.exec(doc.sourceUrl)?.[1] ?? null : null;
}

export type ReaderOriginal = { paper: Pick<Paper, 'id' | 'title' | 'arxivId' | 'pmid' | 'doi' | 'openReviewId' | 'pmcid'>; doc: FullText | null | undefined };
type CachedNativeBase = { doc: FullText; title: string; diskRevision?: string };
// Keep the bases a recent chat can still use. Published copies already live in the editor.
const nativeBases = createSessionCache<{ base: CachedNativeBase; characters: number }>({
  maxEntries: 6,
  budget: { limit: 8 * 1024 * 1024, measure: entry => entry.characters },
});
const latestPaperTitles = createSessionCache<string>();

const nativeBaseKey = (uid: string, paperKey: string, revision: string) => `${uid}\n${paperKey}\n${revision}`;
const paperTitleKey = (uid: string, paperKey: string) => `${uid}\n${paperKey}`;

/** Reuse the measured text length rather than serializing the document and its images a second time. */
export function rememberReaderNativeBase(uid: string, paperKey: string, revision: string, doc: FullText, title: string, characters: number): void {
  if (!uid || !paperKey || !revision) return;
  latestPaperTitles.set(paperTitleKey(uid, paperKey), title);
  // A build with its own figures already lives on disk. A blob URL expires with its viewer and a
  // served one with the account, and retaining the image data here would bypass the text budget.
  if (doc.source === 'editor' && hasAsset(doc, src => isBuildAsset(src) || src.startsWith('data:'))) return;
  const key = nativeBaseKey(uid, paperKey, revision);
  const existing = nativeBases.get(key)?.base;
  const diskRevision = existing?.doc.sourceUrl === doc.sourceUrl ? existing.diskRevision : undefined;
  nativeBases.set(key, { base: { doc, title, diskRevision }, characters });
}

/** Clears cached Reader-native base snapshots on account changes so one account never reads another's documents. */
export function clearReaderNativeBases(): void {
  nativeBases.clear();
  latestPaperTitles.clear();
}

// Match the converter's per-asset limit in reader-document.rs.
const MAX_INLINE_ASSET_BYTES = 16 * 1024 * 1024;
const INLINE_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

async function inlineBuildAsset(src: string, allowPdf = false): Promise<string> {
  if (!isBuildAsset(src)) return src;
  const unavailable = new ReaderPublicationError({
    code: 'other', message: 'A figure or formula could not be saved. Reopen the paper and try again.',
  });
  const response = await fetch(src).catch(() => null);
  if (!response?.ok) throw unavailable;
  const blob = await response.blob();
  if (blob.size === 0 || blob.size > MAX_INLINE_ASSET_BYTES) throw unavailable;
  const mime = blob.type.split(';')[0].trim().toLowerCase();
  if (mime === 'image/svg+xml') {
    const safe = sanitizeSvgDataUrl(await blob.text());
    if (!safe) throw unavailable;
    return safe;
  }
  if (!INLINE_RASTER_MIMES.has(mime) && !(allowPdf && mime === 'application/pdf')) throw unavailable;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const prefix = `data:${mime};base64,`;
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return prefix + bytes.toBase64();
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return prefix + btoa(binary);
}

async function sanitizeInlinesForStorage(items: Inline[]): Promise<Inline[]> {
  const out: Inline[] = [];
  for (const item of items) {
    if (item.t === 'formula-image' && isBuildAsset(item.src)) {
      out.push({ ...item, src: await inlineBuildAsset(item.src) });
      continue;
    }
    if ('children' in item) {
      out.push({ ...item, children: await sanitizeInlinesForStorage(item.children) });
      continue;
    }
    out.push(item);
  }
  return out;
}

async function sanitizeBlockForStorage(block: Block): Promise<Block> {
  switch (block.t) {
    case 'p':
    case 'heading':
      return { ...block, children: await sanitizeInlinesForStorage(block.children) };
    case 'equation':
      if (block.image && isBuildAsset(block.image)) {
        return { ...block, image: await inlineBuildAsset(block.image) };
      }
      return block;
    case 'list': {
      const items = await Promise.all(block.items.map(sanitizeInlinesForStorage));
      const itemBlocks = block.itemBlocks
        ? await Promise.all(block.itemBlocks.map(group => Promise.all(group.map(sanitizeBlockForStorage))))
        : undefined;
      return { ...block, items, ...(itemBlocks ? { itemBlocks } : {}) };
    }
    case 'figure': {
      const images: FigureImage[] = [];
      for (const image of block.images) {
        const src = await inlineBuildAsset(image.src, image.mimeType === 'application/pdf');
        const caption = image.caption ? await sanitizeInlinesForStorage(image.caption) : undefined;
        images.push({ ...image, src, ...(caption ? { caption } : {}) });
      }
      const caption = await sanitizeInlinesForStorage(block.caption);
      return { ...block, images, caption };
    }
    case 'table': {
      const caption = await sanitizeInlinesForStorage(block.caption);
      const rows = await Promise.all(block.rows.map(row => Promise.all(row.map(async cell => ({
        ...cell,
        content: await sanitizeInlinesForStorage(cell.content),
      })))));
      return { ...block, caption, rows };
    }
    case 'pdf-only':
      return block;
  }
}

function hasAsset(doc: FullText, matches: (src: string) => boolean): boolean {
  const inlines = (items: readonly Inline[]): boolean => items.some(item => (
    (item.t === 'formula-image' && matches(item.src))
    || ('children' in item && inlines(item.children))
  ));
  const hasImage = (block: Block): boolean => {
    switch (block.t) {
      case 'p':
      case 'heading': return inlines(block.children);
      case 'equation': return Boolean(block.image && matches(block.image));
      case 'list': return block.items.some(inlines)
        || Boolean(block.itemBlocks?.some(group => group.some(hasImage)));
      case 'figure': return block.images.some(img => matches(img.src) || Boolean(img.caption && inlines(img.caption)))
        || inlines(block.caption);
      case 'table': return inlines(block.caption)
        || block.rows.some(row => row.some(cell => inlines(cell.content)));
      case 'pdf-only': return false;
    }
  };
  return (doc.title ? hasImage(doc.title) : false)
    || doc.abstract.some(hasImage)
    || doc.body.some(hasImage)
    || doc.notes.some(note => inlines(note.content));
}

/** Inlines a build's transient figure/formula URLs into persistable data URLs while they still load. */
async function sanitizeDocumentForStorage(doc: FullText): Promise<FullText> {
  if (!hasAsset(doc, isBuildAsset)) return doc;
  const title = doc.title ? await sanitizeBlockForStorage(doc.title) : undefined;
  return {
    ...doc,
    ...(title && title.t === 'heading' ? { title } : {}),
    abstract: await Promise.all(doc.abstract.map(sanitizeBlockForStorage)),
    body: await Promise.all(doc.body.map(sanitizeBlockForStorage)),
    notes: await Promise.all(doc.notes.map(async note => ({ ...note, content: await sanitizeInlinesForStorage(note.content) }))),
  };
}

export function pdfPassages(plan: ReaderPassages | null) {
  const doc = plan && composedDocument(plan, 'preview');
  return doc ? countPdfPassages(doc) : null;
}

/** Give conversion the first chance to supply passages the plan would hide. */
export async function publishPlannedVersion(editor: Editor, scope: EditorScope,
  version: ReaderVersion, by: { author: string; requestId: string; arxivId?: string }, plan: ReaderPassages | null) {
  const count = pdfPassages(plan);
  const availability = count ? await canAddReaderVersion(editor, scope, by.arxivId, true) : null;
  const convertFirst = count !== null && count > 0 && !(availability?.canAdd && availability.pdfOnly);
  return addReaderVersion(editor, scope, version, by, count === null ? null : plan, convertFirst);
}

/**
 * Whether a version can go into this paper's Reader (`pdfOnly`: as a PDF without Reader text, its template
 * being one that cannot convert), or why it cannot, with what LaTeX or the source analysis said when the
 * preflight refused it.
 */
export type ReaderAvailability = { canAdd: true; pdfOnly?: true } | { canAdd: false; reason: 'no_source' } | { canAdd: false; reason: EditorConversionRefusal; detail?: string };

/** How long the offer waits for the preflight, which can take minutes when nothing is cached. */
export const OFFER_WAIT_MS = 5_000;

/**
 * Availability is read without importing or modifying source. Reader-native versions operate on
 * structured Reader text directly and are always available without LaTeX preflight. For LaTeX-only
 * versions, a paper with a source, or an arXiv id to fetch one with, is refused only when the
 * preflight says it cannot convert, for a reason this app knows, and can be added as a PDF only
 * when its template is what cannot convert.
 */
export async function canAddReaderVersion(
  editor: Pick<Editor, 'sourceState' | 'readerPreflight'>,
  scope: EditorScope,
  arxivId?: string,
  cachedOnly = false,
  version?: Pick<ReaderVersion, 'expectedRootFile'>,
): Promise<ReaderAvailability> {
  if (version && isReaderNativeVersion(version)) return { canAdd: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), OFFER_WAIT_MS); });
  let preflight: Awaited<ReturnType<Editor['readerPreflight']>> | undefined;
  try {
    if (!arxivId) {
      const source = await Promise.race([editor.sourceState(scope), waited]);
      if (source === null) return { canAdd: false, reason: 'no_source' };
      if (source === undefined) return { canAdd: true };
    }
    preflight = await Promise.race([editor.readerPreflight(scope, cachedOnly).catch(() => null), waited]);
  } finally {
    clearTimeout(timer);
  }
  if (preflight?.convertible !== false) return { canAdd: true };
  if (preflight.reason === 'template_unsupported') return { canAdd: true, pdfOnly: true };
  return isEditorConversionRefusal(preflight.reason)
    ? { canAdd: false, reason: preflight.reason, ...(preflight.detail ? { detail: preflight.detail } : {}) }
    : { canAdd: true };
}

/**
 * Resolves the exact `FullText` base matching `expectedRevision`, checking the session cache first
 * and falling back to the currently persisted Reader document on disk (e.g. after app restart).
 */
async function resolveReaderNativeBase(
  editor: Pick<NativeEditor, 'readerDocument'>,
  scope: EditorScope,
  expectedRevision: string,
  readerBase: ReaderVersion['readerBase'],
  original?: ReaderOriginal,
): Promise<CachedNativeBase | null> {
  const cached = nativeBases.get(nativeBaseKey(scope.uid, scope.paperKey, expectedRevision))?.base;
  // Equal prose can come from different saves or surround different equations.
  if (cached && (!readerBase || readerBaseBuild(cached.doc) === readerBase.buildId)) return cached;
  // A pending offer can outlive its cache entry or the app. Join the Reader's request
  // on acceptance, independently of byline loading and the lifetime of the offer card.
  if (!readerBase?.buildId && original && agentPaperKey(original.paper) === scope.paperKey) {
    const doc = original.doc ?? (await getFullText(original.paper)).doc;
    const title = readerBase?.title ?? original.paper.title;
    if (doc && !hasPdfOnlyBlocks(doc) && await sha256Hex(serializeReaderNativeSnapshot(doc, title).content) === expectedRevision) {
      return { doc, title };
    }
  }
  if (readerBase?.buildId === null) return null;
  const answer = await editor.readerDocument(scope, readerBase?.buildId).catch(() => null);
  if (!answer || (readerBase && answer.buildId !== readerBase.buildId)) return null;
  const urls: string[] = [];
  try {
    // Keep an existing native version's data URLs intact. The UI alone needs
    // object URLs for drawing PDF figures.
    const doc = 'native' in answer ? parseNativeFullText(answer.native, answer.buildId) : parseReaderBuild(answer, urls);
    if (!doc?.body.length || hasPdfOnlyBlocks(doc)) return null;
    const storable = await sanitizeDocumentForStorage(doc);
    const title = readerBase?.title ?? latestPaperTitles.get(paperTitleKey(scope.uid, scope.paperKey)) ?? '';
    const diskRevision = answer.source === 'reader' ? answer.sourceRevision : undefined;
    const candidateRev = await sha256Hex(serializeReaderNativeSnapshot(storable, title).content);
    if (candidateRev === expectedRevision) {
      return { doc: storable, title, diskRevision };
    }
    if (title && !readerBase) {
      const bareRev = await sha256Hex(serializeReaderNativeSnapshot(storable, '').content);
      if (bareRev === expectedRevision) {
        return { doc: storable, title: '', diskRevision };
      }
    }
    return null;
  } catch (error) {
    if (error instanceof ReaderPublicationError) throw error;
    return null;
  } finally {
    urls.forEach(url => URL.revokeObjectURL(url));
  }
}

/**
 * Publishes a complete Reader-native version directly to My version (0 `pdf-only` blocks, no LaTeX
 * required). The Reader prepares its source and PDF when the version opens, including after a restart.
 */
export async function publishReaderNativeVersion(
  editor: NativeEditor,
  scope: EditorScope,
  version: ReaderVersion,
  by: { author: string; requestId: string; arxivId?: string; original?: ReaderOriginal },
) {
  if (!isReaderNativeVersion(version)) {
    throw new ReaderPublicationError({ code: 'other', message: 'Expected a Reader-native version.' });
  }
  const expectedRevision = version.kind === 'explanation'
    ? version.insertion.expectedRevision
    : version.edits[0]?.expectedRevision ?? '';
  if (!expectedRevision || (version.kind !== 'explanation' && version.edits.some(edit => edit.path !== READER_NATIVE_PATH))) {
    throw new ReaderPublicationError({ code: 'conflict', message: 'The prepared version could not be applied to the current Reader text. Ask your agent to prepare it again.' });
  }
  const base = await resolveReaderNativeBase(editor, scope, expectedRevision, version.readerBase, by.original);
  if (!base || hasPdfOnlyBlocks(base.doc)) {
    throw new ReaderPublicationError({ code: 'conflict', message: 'The paper text changed since this version was prepared. Ask your agent to prepare it again.' });
  }
  const applied = await applyReaderNativeVersion(base.doc, base.title, version, { author: by.author, requestId: by.requestId });
  if (!applied) {
    throw new ReaderPublicationError({ code: 'conflict', message: 'The paper text changed since this version was prepared. Ask your agent to prepare it again.' });
  }
  const storable = await sanitizeDocumentForStorage(applied.doc);
  const nextRevision = storable === applied.doc
    ? applied.nextRevision
    : await sha256Hex(serializeReaderNativeSnapshot(storable, base.title).content);
  // The text sent to the agent can reflow an older build. Only that same build's saved
  // revision can satisfy the Mac app's conflict check or replay the original request.
  if (!base.diskRevision && base.doc.source === 'editor') {
    const saved = await editor.readerSelected(scope) ?? await editor.readerLatest(scope);
    if (saved?.source === 'reader' && base.doc.sourceUrl === `papertok-editor://${saved.buildId}`) {
      base.diskRevision = saved.sourceRevision;
    }
  }
  const expectedSourceRevision = base.diskRevision ?? applied.expectedRevision;
  // Switching back to Original while a reply is pending must not let it replace a newer saved edit.
  const saved = version.readerBase?.buildId ?? readerBaseBuild(base.doc);
  const expectedBase = saved ? { saved }
    : version.readerBase ? { original: version.readerBase.latestBuildId ?? null } : undefined;
  const result = await editor.publishReaderNative(scope, {
    requestId: by.requestId,
    expectedSourceRevision,
    ...(expectedBase && { expectedBase }),
    nextRevision,
    document: { ...storable, explicitBreaks: true },
  });
  return { buildId: result.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 0 };
}

/**
 * Native publication stages, builds and validates the whole version before changing live source.
 * `pdfOnly`: the Mac app has a PDF for the build but no readable text.
 * A build without text that it does not call PDF only (an old or damaged record) is a conflict.
 * `unplacedAnnotations`: the reader's highlights the version leaves out for want of a place in the
 * source; 0 from an older Mac app, which refused such a version.
 * `passages` (planReaderPassages): the Mac app keeps them as the build's Reader text unless
 * conversion succeeds with `passagesFallback`. A record its check refuses (`passages_refused`) is refused before anything
 * is written, and the version is then published once more without it, as before passages existed.
 * Any other failure is the version's, and is not repeated.
 */
export async function addReaderVersion(editor: Pick<Editor, 'publishReaderVersion' | 'readerDocument'>, scope: EditorScope, version: ReaderVersion, { author, requestId }: { author: string; requestId: string; arxivId?: string }, passages?: ReaderPassages | null, passagesFallback = false) {
  const edits = version.kind === 'explanation' ? (() => {
    const { path, expectedRevision, oldText, side, level } = version.insertion;
    const block = versionBlock({ title: version.title, markdown: version.markdown, author, level });
    return [{ path, expectedRevision, oldText, newText: side === 'before' ? `${block}\n\n${oldText}` : `${oldText}\n\n${block}` }];
  })() : version.edits;
  const publication = { requestId, expectedRootFile: version.expectedRootFile, edits };
  const result = await (passages
    ? editor.publishReaderVersion(scope, { ...publication, passages, ...(passagesFallback ? { passagesFallback } : {}) }).catch((error: unknown) => {
      if (!(error instanceof ReaderPublicationError) || error.code !== 'passages_refused') throw error;
      return editor.publishReaderVersion(scope, publication);
    })
    : editor.publishReaderVersion(scope, publication));
  const pdfOnly = isPdfOnlyBuild(result);
  if (result.stale || isUnreadableBuild(result) || (result.readerError && !pdfOnly)) throw new ReaderPublicationError({ code: 'conflict', message: 'The prepared version could not be published from the current source. Ask your agent to prepare it again.' });
  // A receipt can predate the current plan, even when Original is now selected.
  let pdfOnlyPassages: number | null = 0;
  if (result.composed && !pdfOnly) {
    const saved = await editor.readerDocument(scope, result.buildId).catch(() => null);
    pdfOnlyPassages = saved?.buildId === result.buildId && 'passages' in saved ? pdfPassages(saved.passages) : null;
  }
  return { buildId: result.buildId, pdfOnly, pdfOnlyPassages, unplacedAnnotations: result.unplacedAnnotations ?? 0 };
}
