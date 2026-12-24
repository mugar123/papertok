import type { Paper } from '../models/paper.ts';
import { hasPdfPassages, type Block, type FullText, type Inline, type Reference } from './full-text.ts';
import { isPlaceholderPaperTitle } from './paper-display-title.ts';
import { getPaperKey } from './public-navigation.ts';
import { hasUsableAIAbstract } from './ai-explanation-access.ts';

// The paper open beside the agent panel, as the Markdown file the agent reads
// (models/agent-bridge.ts, AgentPaperContext): the text the viewer loaded, or
// the abstract when it loaded none. The file's first lines say which.

/** The bridge refuses a longer file (src-tauri/src/agent/validate.rs, PAPER_MARKDOWN_CHARS). */
export const PAPER_MARKDOWN_MAX_CHARS = 1_000_000;
/** The bridge refuses a longer key (src-tauri/src/agent/validate.rs, PAPER_KEY_CHARS). */
const PAPER_KEY_MAX_CHARS = 300;

/**
 * What a turn files the open paper under (models/agent-bridge.ts, AgentPaperContext.key): its
 * public key, or its id when it has none. The viewer that shows it answers the reader's tools
 * for the turn whose paper has this key.
 */
export const agentPaperKey = (paper: Pick<Paper, 'id' | 'doi' | 'arxivId' | 'pmid' | 'openReviewId'>) => (getPaperKey(paper) ?? paper.id).slice(0, PAPER_KEY_MAX_CHARS);

const CUT_NOTICE = '\n\n[The text is cut here: it is longer than PaperTok passes to an agent.]';

export interface PaperMarkdown {
  markdown: string;
  editedTitle?: true;
  /** The file contains article text that the reader can annotate. */
  fullText: boolean;
  /** `cut` when the full text ran past the bound and its end is missing. */
  scope: 'full' | 'partial' | 'cut' | 'abstract' | 'none';
}

const mathmlText = (mathml: string) => mathml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/** Inline content as the Markdown the agent reads. */
export function inline(content: Inline[]): string {
  return content.map((item) => {
    switch (item.t) {
      case 'text': return item.text;
      case 'break': return '\n';
      case 'em': return `*${inline(item.children)}*`;
      case 'strong': return `**${inline(item.children)}**`;
      case 'code': return `\`${inline(item.children)}\``;
      case 'sup': return `^${inline(item.children)}`;
      case 'sub': return `_${inline(item.children)}`;
      case 'link': return `[${inline(item.children)}](${item.href})`;
      case 'ref':
      case 'highlight':
      case 'language': return inline(item.children);
      case 'math': return item.tex ? `$${item.tex}$` : mathmlText(item.mathml);
      case 'formula-image': return '[formula shown as an image]';
    }
  }).join('');
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function block(item: Block): string {
  switch (item.t) {
    case 'pdf-only': return `[${item.passages === 1 ? 'This passage is' : `These ${item.passages} passages are`} only in the PDF of the reader’s My version.]`;
    case 'heading': {
      const title = oneLine(inline(item.children));
      // The paper's title is the file's only first-level heading.
      return `${'#'.repeat(Math.min(6, Math.max(1, item.level) + 1))} ${item.label ? `${item.label} ` : ''}${title}`;
    }
    case 'p': return inline(item.children).trim();
    case 'equation': {
      const formula = item.tex ? `$$\n${item.tex.trim()}\n$$` : item.mathml ? mathmlText(item.mathml) : '[formula shown as an image]';
      return item.label ? `${formula}\n(${item.label})` : formula;
    }
    case 'list': return item.items.map((entry, index) => `${item.ordered ? `${index + 1}.` : '-'} ${oneLine(inline(entry))}`).join('\n');
    case 'figure': return [
      `[${item.label ?? 'Figure'}: ${oneLine(inline(item.caption)) || 'no caption'}]`,
      ...item.images.flatMap(image => image.caption?.length ? [`[${image.label ?? 'Panel'}: ${oneLine(inline(image.caption))}]`] : []),
    ].join('\n');
    case 'table': {
      const rows = item.rows.map(row => `| ${row.map(cell => oneLine(inline(cell.content)).replaceAll('|', '\\|')).join(' | ')} |`);
      if (rows.length > 1) rows.splice(1, 0, `| ${item.rows[0].map(() => '---').join(' | ')} |`);
      const caption = oneLine(inline(item.caption));
      return [`${item.label ?? 'Table'}${caption ? `: ${caption}` : ''}`, ...rows].join('\n');
    }
  }
}

function reference(entry: Reference, index: number) {
  const fields = entry.text || [
    entry.authors.join(', '),
    entry.year ? `(${entry.year})` : '',
    entry.title,
    entry.venue,
  ].filter(Boolean).join('. ');
  const ids = [entry.doi && `doi:${entry.doi}`, entry.arxiv && `arXiv:${entry.arxiv}`, entry.pmid && `pmid:${entry.pmid}`].filter(Boolean).join(' ');
  return `${index + 1}. ${entry.label ? `${entry.label} ` : ''}${oneLine(fields)}${ids ? ` ${ids}` : ''}`;
}

function oneTitle(title: string, doc: FullText | null) {
  const edited = doc?.source === 'editor' && doc.passages?.title && doc.title;
  const published = oneLine(title);
  const text = edited ? oneLine(inline(edited.children)) : published;
  const distinct = edited && text && !isPlaceholderPaperTitle(published) && text.normalize() !== published.normalize();
  return { text: text || 'Untitled paper', editedTitle: distinct ? true as const : undefined };
}
/** The abstract the file gives: the full text's own, or else the paper's. */
const abstractBlocks = (doc: FullText, summary: string | undefined) => (doc.abstract.length > 0 ? doc.abstract.map(block) : summary && hasUsableAIAbstract(summary) ? [summary] : []);
const noteList = (doc: FullText) => doc.notes.map(note => `- ${note.label ? `${note.label} ` : ''}${oneLine(inline(note.content))}`).join('\n');
const referenceList = (doc: FullText) => doc.references.map(reference).join('\n');

/**
 * Whether the viewer shows the abstract the file gives (components/pdf/full-text-article.tsx):
 * the one of the full text it loaded, once the reader has asked to see it
 * (utils/reader-preferences.ts), and never the paper's own in its place.
 */
const abstractInView = (doc: FullText, abstractShown: boolean) => abstractShown && doc.abstract.length > 0;

const ABSTRACT_NOT_SHOWN = '> The reader does not see this abstract: their view of the paper starts after it, and nothing in the abstract can be highlighted.';

/** A part of the full-text file that the viewer has no passage for, so nothing in it can be highlighted. */
export interface UnmarkablePart {
  name: 'title' | 'abstract' | 'footnotes' | 'references';
  markdown: string;
}

/**
 * The parts of the file `paperMarkdown` writes for `doc` that the viewer has no passage for: it
 * marks passages in the body of the text, and in the abstract while it shows it. The agent
 * reads and quotes these parts like the rest (components/pdf/agent-passage.ts).
 */
export function unmarkableParts({ title, abstract, doc, abstractShown }: { title: string; abstract?: string | null; doc: FullText; abstractShown: boolean }): UnmarkablePart[] {
  const parts: UnmarkablePart[] = [
    { name: 'title', markdown: oneTitle(title, doc).text },
    { name: 'abstract', markdown: abstractInView(doc, abstractShown) ? '' : abstractBlocks(doc, abstract?.trim()).join('\n\n') },
    { name: 'footnotes', markdown: noteList(doc) },
    { name: 'references', markdown: referenceList(doc) },
  ];
  return parts.filter(part => part.markdown);
}

/**
 * The file for one paper. `doc` is the full text the viewer holds for this
 * paper, or null when it holds none; `abstract` is the paper's own.
 * `abstractShown`: the reader's view of the full text starts with its abstract.
 */
export function paperMarkdown({ title, abstract, doc, abstractShown }: { title: string; abstract?: string | null; doc: FullText | null; abstractShown: boolean }): PaperMarkdown {
  const { text, editedTitle } = oneTitle(title, doc);
  const heading = `# ${text}`;
  const summary = doc?.source !== 'editor' && hasUsableAIAbstract(abstract) ? abstract?.trim() : undefined;
  if (!doc) {
    if (!summary) return { markdown: `${heading}\n\n> PaperTok has no text for this paper: neither its full text nor its abstract.`, fullText: false, scope: 'none' };
    return {
      markdown: `${heading}\n\n> This file holds ONLY THE ABSTRACT of the paper. Its full text was not available to PaperTok.\n\n## Abstract\n\n${summary}`,
      fullText: false,
      scope: 'abstract',
    };
  }

  const sections = doc.body.filter(item => item.t === 'heading' && item.level <= 2);
  const partial = hasPdfPassages(doc);
  const parts = [
    heading,
    partial
      ? '> This file holds part of the reader’s My version. Some passages are only in its PDF. Figures are given by their captions.'
      : '> This file holds THE FULL TEXT of the paper, as PaperTok loaded it. Figures are given by their captions.',
    ...(sections.length > 0 ? ['## Contents', sections.map(item => `- ${block(item).replace(/^#+ /, '')}`).join('\n')] : []),
    ...(doc.abstract.length > 0 || summary ? ['## Abstract', ...(abstractInView(doc, abstractShown) ? [] : [ABSTRACT_NOT_SHOWN]), ...abstractBlocks(doc, summary)] : []),
    ...doc.body.map(block),
    ...(doc.notes.length > 0 ? ['## Notes', noteList(doc)] : []),
    ...(doc.references.length > 0 ? ['## References', referenceList(doc)] : []),
  ];
  const markdown = parts.filter(Boolean).join('\n\n');
  const cut = markdown.length > PAPER_MARKDOWN_MAX_CHARS;
  return {
    markdown: cut ? `${markdown.slice(0, PAPER_MARKDOWN_MAX_CHARS - CUT_NOTICE.length)}${CUT_NOTICE}` : markdown,
    fullText: true,
    scope: partial ? 'partial' : cut ? 'cut' : 'full',
    ...(editedTitle ? { editedTitle } : {}),
  };
}
