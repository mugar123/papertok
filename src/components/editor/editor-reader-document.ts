import type { EditorReaderDocument } from '../../models/latex-editor.ts';
import { parseFullTextAnswer } from '../../services/full-text-service.ts';
import { parseEditorHtml, type Block, type FullText } from '../../utils/full-text.ts';
import { parseNativeFullText } from '../../utils/reader-native-version.ts';
import { composeFullText, type ReaderPassages } from '../../utils/reader-passages.ts';
import { base64Blob } from './editor-bytes.ts';

const UNREADABLE = 'The converted document could not be read. Build the source again; if this persists, the paper’s LaTeX template needs conversion support.';
const NATIVE_UNREADABLE = 'The saved Reader version could not be read. Ask your agent to prepare it again.';

/** A composed build whose record cannot be read or does not apply: it has no Reader text, like a build whose template could not convert. */
export class UncomposedBuildError extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isText = (value: unknown) => typeof value === 'string';

/**
 * My version composed over the published paper's text. The record comes from disk, so the base's
 * fields are checked here before they reach the document; composing checks the changes and refuses
 * one that does not apply. Null when either fails: the published text alone is never My version.
 */
export function composedDocument(passages: ReaderPassages, buildId: string): FullText | null {
  if (!isRecord(passages) || !isRecord(passages.base)) return null;
  const fields: Record<string, unknown> = passages.base;
  const { format, source, url, document, fullTextId, license } = fields;
  if (![format, source, url, document].every(isText) || ![fullTextId, license].every(value => value === undefined || isText(value))) return null;
  const base = parseFullTextAnswer(passages.base);
  if (!base) return null;
  const doc = composeFullText(base, passages.changes, buildId);
  if (!doc) return null;
  // Composition reuses untouched blocks. Even a partial replacement can keep a
  // passage ID, so only the original objects inherit the published language.
  // An empty lang stops HTML inheritance and lets local detection supply a value.
  const published = new Set([...base.abstract, ...base.body]);
  for (const block of [...doc.abstract, ...doc.body]) {
    if (!published.has(block)) block.lang ??= '';
  }
  if (doc.title && doc.passages?.title) doc.title.lang = '';
  return doc;
}

export function countPdfPassages(doc: FullText) {
  return [...doc.abstract, ...doc.body].reduce((count, block) => count + (block.t === 'pdf-only' ? block.passages : 0), 0);
}

const PDF_DATA_PREFIX = 'data:application/pdf;base64,';

/** Hydrates persisted PDF figure data URLs into blob URLs owned by the caller for FigurePdfPage. */
function hydrateNativePdfFigures(blocks: Block[], urls: string[]): Block[] {
  return blocks.map(block => {
    if (block.t === 'list' && block.itemBlocks) {
      return { ...block, itemBlocks: block.itemBlocks.map(group => hydrateNativePdfFigures(group, urls)) };
    }
    if (block.t !== 'figure') return block;
    let changed = false;
    const images = block.images.map(image => {
      if (image.mimeType !== 'application/pdf' || !image.src.startsWith(PDF_DATA_PREFIX)) return image;
      const src = URL.createObjectURL(base64Blob(image.src.slice(PDF_DATA_PREFIX.length), 'application/pdf'));
      urls.push(src);
      changed = true;
      return { ...image, src };
    });
    return changed ? { ...block, images } : block;
  });
}

/**
 * The caller owns the asset URLs until the decoded build is released. Throws `UncomposedBuildError`
 * for a composed build that does not compose, and a plain error for a converted one that cannot be read.
 */
export function parseReaderBuild(answer: EditorReaderDocument, urls: string[]) {
  if ('native' in answer) {
    const doc = parseNativeFullText(answer.native, answer.buildId);
    if (!doc?.body.length) throw new Error(NATIVE_UNREADABLE);
    return {
      ...doc,
      abstract: hydrateNativePdfFigures(doc.abstract, urls),
      body: hydrateNativePdfFigures(doc.body, urls),
    };
  }
  if ('passages' in answer) {
    const doc = composedDocument(answer.passages, answer.buildId);
    if (!doc?.body.length) throw new UncomposedBuildError(UNREADABLE);
    return doc;
  }
  let doc: FullText | null;
  if ('fullText' in answer) {
    // The desktop app serves these figures from disk, so there is nothing for the caller to release.
    doc = parseNativeFullText(answer.fullText, answer.buildId, answer.assetBase);
  } else {
    const assets = new Map(answer.assets.map(asset => {
      const src = URL.createObjectURL(base64Blob(asset.base64, asset.mimeType));
      urls.push(src);
      return [asset.path, { src, mimeType: asset.mimeType }] as const;
    }));
    doc = parseEditorHtml(answer.html, `papertok-editor://${answer.buildId}`, assets);
  }
  if (!doc || !doc.body.length) throw new Error(UNREADABLE);
  if (answer.source === 'reader' && doc.title?.children.length) {
    doc.passages = { abstract: [], body: [], title: true };
  }
  return doc;
}
