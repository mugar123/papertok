import type { EditorScope } from '../models/latex-editor.ts';
import { isPdfOnlyBuild, isUnreadableBuild } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import type { latexEditor } from './latex-editor.ts';
import { ReaderPublicationError } from './latex-editor.ts';

export function readerBaseBuild(doc: FullText): string | null {
  return doc.source === 'editor' ? /^papertok-editor:\/\/([a-f0-9]{64})$/.exec(doc.sourceUrl)?.[1] ?? null : null;
}

/**
 * Publishes the staged version the reader accepted. The Mac app converts and validates it before
 * changing My version.
 * `pdfOnly`: the build has a PDF and no readable text. A build without text that is not PDF only
 * (an old or damaged record) is a conflict.
 * `unplacedAnnotations`: the reader's highlights the version leaves out for want of a place in the source.
 */
export async function addReaderVersion(editor: Pick<typeof latexEditor, 'publishReaderStaged'>, scope: EditorScope, { stagingId }: Pick<ReaderVersion, 'stagingId'>, requestId: string) {
  const result = await editor.publishReaderStaged(scope, { requestId, stagingId });
  const pdfOnly = isPdfOnlyBuild(result);
  if (result.stale || isUnreadableBuild(result) || (result.readerError && !pdfOnly)) throw new ReaderPublicationError({ code: 'conflict', message: 'The prepared version could not be published from the current source. Ask your agent to prepare it again.' });
  return { buildId: result.buildId, pdfOnly, unplacedAnnotations: result.unplacedAnnotations ?? 0 };
}
