import type { EditorReconstruction, EditorReconstructionInput } from '../../models/latex-editor.ts';
import type { Block, FullText, Inline } from '../../utils/full-text.ts';
import { inline, paperMarkdown } from '../../utils/agent-paper-markdown.ts';

// Matches the complete UTF-8 material accepted by editor/reconstruction.rs.
const SOURCE_MATERIAL_BYTES = 1024 * 1024;
// Keeps every line within one page of editor_read_file, which holds about 32 KiB.
const SOURCE_LINE_BYTES = 24 * 1024;

/**
 * Whether the reader's agent can rebuild this paper as LaTeX: only from the paper's whole text as
 * the reader loaded it. An abstract, a PDF PaperTok could not read, or a text cut short is not
 * enough. Recorded conversion gaps remain evidence the agent must report, not fill in.
 */
export type ReconstructionReadiness =
  | { state: 'loading' }
  | { state: 'ready' }
  | { state: 'unavailable'; reason: string; retry: boolean };

export function reconstructionReadiness({ title, abstract, doc, textFailed }: {
  title: string;
  abstract?: string | null;
  /** The viewer's full text: undefined while it is asked for, null when there is none. */
  doc: FullText | null | undefined;
  textFailed: boolean;
}): ReconstructionReadiness {
  if (textFailed) {
    return { state: 'unavailable', reason: 'The paper’s text could not be loaded, so your agent has nothing to rebuild it from. Try again, or read the paper in the meantime.', retry: true };
  }
  if (doc === undefined) return { state: 'loading' };
  if (doc === null) {
    return { state: 'unavailable', reason: 'PaperTok has only this paper’s abstract or PDF, not its full text. Your agent rebuilds a paper from its full text alone, so it cannot rebuild this one yet.', retry: false };
  }
  if (!reconstructionInput({ title, abstract, doc })) {
    return { state: 'unavailable', reason: 'This paper’s complete text and scientific structure exceed the reconstruction size limit. Import its source project instead.', retry: false };
  }
  return { state: 'ready' };
}

type Figure = EditorReconstructionInput['figures'][number];

const plain = (content: Inline[]) => inline(content).replace(/\s+/g, ' ').trim();

/**
 * Every image the text points to, in reading order: figures' images, equations shown only as an
 * image, and inline formulas shown as one, wherever they sit (abstract, body, list items, table
 * cells, captions, notes). A figure with no image is listed with why, so the agent can say so.
 */
export function reconstructionFigures(doc: FullText): Figure[] {
  const figures: Figure[] = [];
  const used = new Set<string>();
  const unique = (base: string) => {
    const clean = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'image';
    let id = clean;
    for (let n = 2; used.has(id); n++) id = `${clean}-${n}`;
    used.add(id);
    return id;
  };
  let formulaImages = 0;
  const inlines = (content: Inline[]) => {
    for (const item of content) {
      if (item.t === 'formula-image') {
        formulaImages++;
        figures.push({ id: unique(`formula-image-${formulaImages}`), url: item.src, caption: `Formula shown as an image, occurrence ${formulaImages} in reader order (abstract, body, then notes)` });
      } else if ('children' in item) inlines(item.children);
    }
  };
  const blocks = (list: Block[]) => {
    list.forEach((block, index) => {
      switch (block.t) {
        case 'pdf-only': break;
        case 'heading':
        case 'p':
          inlines(block.children);
          break;
        case 'list':
          block.items.forEach(inlines);
          break;
        case 'table':
          inlines(block.caption);
          block.rows.forEach(row => row.forEach(cell => inlines(cell.content)));
          break;
        case 'equation':
          if (block.image && !block.tex && !block.mathml) {
            formulaImages++;
            figures.push({ id: unique(block.id ?? `equation-${index + 1}`), url: block.image, caption: `${block.label ? `Equation ${block.label}` : 'Equation'} shown as an image, occurrence ${formulaImages} in reader order (abstract, body, then notes)` });
          }
          break;
        case 'figure': {
          const caption = [block.label, plain(block.caption)].filter(Boolean).join(': ') || undefined;
          const base = block.id ?? (block.label ? block.label : `figure-${index + 1}`);
          if (block.images.length === 0) figures.push({ id: unique(base), caption, unavailableReason: 'The paper’s text has no image for this figure.' });
          block.images.forEach((image, part) => figures.push({
            id: unique(block.images.length > 1 ? `${base}-${part + 1}` : base), caption,
            // A picture arXiv draws in its page has no file of its own to download.
            ...(!image.src ? { unavailableReason: 'The paper’s text has no image for this panel.' }
              : image.src.startsWith('data:') ? { unavailableReason: 'The paper’s text draws this figure in the page and has no image file for it.' } : { url: image.src }),
          }));
          inlines(block.caption);
          break;
        }
      }
    });
  };
  blocks(doc.abstract);
  blocks(doc.body);
  doc.notes.forEach(note => inlines(note.content));
  return figures;
}

/** What the Mac app copies into a new reconstruction project, or null when the text is not whole. */
export function reconstructionInput({ title, abstract, doc }: { title: string; abstract?: string | null; doc: FullText }): EditorReconstructionInput | null {
  const file = paperMarkdown({ title, abstract, doc, abstractShown: true });
  if (file.scope !== 'full') return null;
  const figures = reconstructionFigures(doc);
  const issues = doc.readingIssues ?? [];
  const markdown = [
    '## Source conversion notes',
    `${doc.conversionErrors} source conversion errors were recorded by the reader parser.`,
    ...(issues.length ? ['Recorded reading issues:', ...issues.map(issue => `- ${JSON.stringify(issue)}`)] : ['No reading issues were recorded.']),
    'These records can identify missing or incomplete material. Do not infer missing content or treat a successful PDF build as evidence that the source was complete.',
    '',
    file.markdown,
    '',
    '## Structured source',
    'The JSON below preserves the complete parsed reader source. Use the structured source for mathematics and table structure: the readable text above can flatten MathML and merged table cells.',
    'Keep raw MathML or supplied TeX, table rowSpan/colSpan, reference targets, captions and the source order. The figures array maps native figure identifiers to the original image URLs; match those identifiers to figure-manifest.json for local files and download status.',
    'conversionErrors and readingIssues are evidence of conversion gaps. Report them, preserving their known targets and labels; do not invent a location for an unlocated error.',
    '```json',
    // A picture rebuilt from the page is one line of many kilobytes and names no file; the figures array says so.
    JSON.stringify({ fullText: doc, abstractFallback: abstract ?? null, figures },
      (key, value: unknown) => (key === 'src' && typeof value === 'string' && value.startsWith('data:') ? 'drawn in the page' : value), 2),
    '```',
  ].join('\n');
  const encoder = new TextEncoder();
  if (encoder.encode(markdown).byteLength > SOURCE_MATERIAL_BYTES
    || markdown.split('\n').some(line => encoder.encode(line).byteLength >= SOURCE_LINE_BYTES)) return null;
  return {
    title,
    markdown,
    scope: 'full',
    sourceUrl: doc.sourceUrl,
    license: doc.license?.trim() || 'License not supplied',
    figures,
  };
}

/**
 * The message sent to the reader's own agent once the project is ready. It names the files the
 * Mac app wrote and every image it could not copy, and asks for a faithful conversion: nothing
 * added, summarised or guessed. The agent works on its own copy of the project and offers the
 * result, as in any other request (agent-instructions.ts).
 */
export function reconstructionPrompt(result: EditorReconstruction): string {
  const missing = result.figures.filter(figure => figure.status === 'unavailable');
  const unsupported = result.figures.filter(figure => figure.status === 'unsupported');
  const lines = [
    'Rebuild this paper as LaTeX. PaperTok has prepared a source project for it. Call editor_open and write the LaTeX in the private copy it opens. The project in the Editor and My version change only when I add the version you offer.',
    '',
    'Read these files in the copy first:',
    '- source-material.md: the paper’s parsed text and its structured source, including raw MathML and table spans. Use that structured source when the readable text loses scientific structure. It is the only source of the paper’s content.',
    '- figure-manifest.json: each image PaperTok copied into the project, its file path, and the figure or formula it belongs to.',
    '- reconstruction.json: where the text came from and its license. Do not change it, source-material.md or figure-manifest.json.',
    '',
    'Then write the whole paper into main.tex, the one file you can change, so that it reproduces the paper faithfully:',
    '- the same title, authors, sections, wording, equations, tables, footnotes and references, in the same order;',
    '- each figure with \\includegraphics on its copied file and its caption as written;',
    '- equations written as LaTeX where source-material.md has them as TeX or MathML.',
    '',
    'Read conversionErrors and readingIssues in the structured source before converting. Report these known gaps and preserve their recorded targets and labels. Where an error has no known location, keep a document-level warning instead of assigning it to an invented passage.',
    'Do not add, summarise, reword or invent anything. Where the material is unclear or missing (a formula that cannot be read, an image that was not copied), keep a visible placeholder in the document and a % TODO comment in the source instead of guessing.',
    'When the whole paper is written, build it with editor_build and fix what the build reports. Tell me what you could not reproduce, then call offer_reader_version with kind: "rewrite" and the paper’s title.',
  ];
  if (missing.length) {
    lines.push('', 'These images could not be copied into the project; mark each with a % TODO where it belongs:');
    for (const figure of missing) lines.push(`- ${figure.id}${figure.reason ? `: ${figure.reason}` : ''}`);
  }
  if (unsupported.length) {
    lines.push('', 'These images were copied in a format LaTeX may not compile. Include them as they are and say which ones the build rejects; do not redraw them:');
    for (const figure of unsupported) lines.push(`- ${figure.id}${figure.path ? ` (${figure.path})` : ''}${figure.reason ? `: ${figure.reason}` : ''}`);
  }
  return lines.join('\n');
}
