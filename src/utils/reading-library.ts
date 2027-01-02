interface CitationDownload { href: string; download: string; click(): void; remove(): void }
declare const document: { createElement(tag: 'a'): CitationDownload; body: { appendChild(link: CitationDownload): unknown } };

import type { Paper } from '../models/paper.ts';
import { storedAbstractSource, storedClassification } from '../models/paper.ts';
import { storedPaperEvidence } from '../models/paper-evidence.ts';
import { hasUsableAIAbstract } from './ai-explanation-access.ts';

function authorName(author: Paper['authors'][number] | undefined) {
  if (typeof author === 'string') return author.trim();
  return author?.name?.trim() || '';
}

/**
 * How much of a paper a stored copy keeps. The summary used to be cut at
 * 1,000 characters, short of most abstracts, so the paper page could never
 * show the text the reader had seen in the feed from the copy alone and took
 * the provider's — a different text, when the provider was a different one.
 * The interaction document keeps the abstract in its `paper` map. The old
 * cap distinguishes an earlier excerpt from a whole abstract.
 */
export const STORED_SUMMARY_CAP = 4000;
export const LEGACY_STORED_SUMMARY_CAP = 1000;
export const STORED_AUTHOR_CAP = 20;
/**
 * How much of the text a `savedPapers` document keeps (the rules allow 1,000),
 * and an interaction record without a copy kept (`paperAbstract`).
 */
export const SAVED_SUMMARY_CAP = 500;

/**
 * The text a stored copy or an interaction keeps of a paper: its `summary`
 * where one was built, else its `abstract`, all a corpus paper carries.
 */
export function abstractExcerpt(paper: Partial<Paper> = {}, chars = SAVED_SUMMARY_CAP) {
  return (paper.summary || paper.abstract || '').substring(0, chars);
}

export function serializeLibraryPaper(paper: Partial<Paper> & { venue?: string; url?: string } = {}) {
  const summary = abstractExcerpt(paper, STORED_SUMMARY_CAP);
  const abstractSource = storedAbstractSource(paper, summary);
  // The access the card showed (`accessStatusForPaper`), kept only when its
  // record states it. An open PDF makes the card open, and the copy keeps that
  // PDF as `pdfUrl` when it has no other, which an explicit `false` would
  // outrank.
  const openAccess = paper.openAccessPdfUrl ? true : paper.openAccess;
  return {
    id: paper.id || paper.arxivId || paper.doi || '',
    title: typeof paper.title === 'string' ? paper.title : '',
    authors: (paper.authors || []).slice(0, STORED_AUTHOR_CAP),
    ...(paper.institutions?.length && { institutions: paper.institutions }),
    ...storedClassification(paper),
    ...storedPaperEvidence(paper),
    published: paper.published || paper.publicationDate || '',
    year: paper.year || (paper.published ? new Date(paper.published).getFullYear() : null),
    summary,
    ...(abstractSource && { abstractSource }),
    arxivId: paper.arxivId || '',
    doi: paper.doi || '',
    journal: paper.journal || paper.venue || '',
    venueId: paper.venueId || '',
    sourceName: paper.venueId && paper.sourceName || '',
    pdfUrl: paper.pdfUrl || paper.openAccessPdfUrl || '',
    ...(typeof openAccess === 'boolean' && { openAccess }),
    landingPageUrl: paper.landingPageUrl || paper.url || '',
    // A list shows the retraction the card showed (ENG-84). Only a retraction
    // is kept: no provider confirms the opposite, and a merge write keeps one
    // an earlier copy stored.
    ...(paper.publicationStatus === 'retracted' && { publicationStatus: 'retracted' as const }),
  };
}

/**
 * The copy an interaction record without a `paper` map yields. Saves before
 * 2026-10-21 (PAP-60) kept only the title, three authors, the card's category
 * and the start of its text. The category was often the one the feed asked
 * for, so it gives no field, and the record's timestamp is when the paper was
 * saved, so the publication date stays unknown. With neither, the lists read
 * the paper's `savedPapers` document (`copyHoldsPaperMetadata`).
 */
export function copyOfRecordWithoutCopy(
  id: string,
  record: { paperTitle?: string; paperAuthors?: Paper['authors']; paperAbstract?: string },
) {
  return serializeLibraryPaper({
    id, title: record.paperTitle || '', authors: record.paperAuthors || [], summary: record.paperAbstract || '',
  });
}

function cleanBibValue(value: unknown) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function citationKey(paper: Partial<Paper>, index = 0) {
  const firstAuthor = authorName(paper.authors?.[0]).split(/\s+/).pop() || 'Paper';
  const year = paper.year || (paper.published ? new Date(paper.published).getFullYear() : 'nd');
  const titleWord = (paper.title || '').replace(/[^a-zA-Z0-9 ]/g, '').split(/\s+/).find(word => word.length > 3) || 'Research';
  return `${firstAuthor}${year}${titleWord}${index || ''}`.replace(/[^a-zA-Z0-9]/g, '');
}

export function papersToBibTeX(papers: Partial<Paper>[] = []) {
  return papers.map((paper, index) => {
    const fields = [
      `  title = {${cleanBibValue(paper.title)}},`,
      paper.authors?.length ? `  author = {${paper.authors.map(authorName).filter(Boolean).map(cleanBibValue).join(' and ')}},` : '',
      paper.year || paper.published ? `  year = {${paper.year || new Date(paper.published!).getFullYear()}},` : '',
      paper.journal ? `  journal = {${cleanBibValue(paper.journal)}},` : '',
      paper.doi ? `  doi = {${cleanBibValue(paper.doi)}},` : '',
      paper.arxivId ? `  eprint = {${cleanBibValue(paper.arxivId)}},` : '',
      paper.arxivId ? '  archivePrefix = {arXiv},' : '',
      paper.landingPageUrl ? `  url = {${cleanBibValue(paper.landingPageUrl)}},` : '',
    ].filter(Boolean);
    fields[fields.length - 1] = fields[fields.length - 1].replace(/,$/, '');
    return `@article{${citationKey(paper, index)},\n${fields.join('\n')}\n}`;
  }).join('\n\n');
}

export function papersToRIS(papers: Partial<Paper>[] = []) {
  return papers.map((paper) => {
    const lines = ['TY  - JOUR', `TI  - ${String(paper.title || '').replace(/\s+/g, ' ').trim()}`];
    (paper.authors || []).map(authorName).filter(Boolean).forEach(author => lines.push(`AU  - ${author}`));
    if (paper.year || paper.published) lines.push(`PY  - ${paper.year || new Date(paper.published!).getFullYear()}`);
    if (paper.journal) lines.push(`JO  - ${paper.journal}`);
    if (paper.doi) lines.push(`DO  - ${paper.doi}`);
    if (paper.landingPageUrl) lines.push(`UR  - ${paper.landingPageUrl}`);
    const abstract = [paper.summary, paper.abstract].find(hasUsableAIAbstract);
    if (abstract) lines.push(`AB  - ${abstract.replace(/\s+/g, ' ').trim()}`);
    lines.push('ER  -');
    return lines.join('\n');
  }).join('\n\n');
}

export function downloadCitationFile(papers: Partial<Paper>[], format: string, filename = 'papertok') {
  const isBibTeX = format === 'bibtex';
  const content = isBibTeX ? papersToBibTeX(papers) : papersToRIS(papers);
  const blob = new Blob([content], { type: isBibTeX ? 'application/x-bibtex;charset=utf-8' : 'application/x-research-info-systems;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename}.${isBibTeX ? 'bib' : 'ris'}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
