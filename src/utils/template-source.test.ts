import test from 'node:test';
import assert from 'node:assert/strict';
import type { Block, FullText, Inline } from './full-text.ts';
import { applyTemplate, planTemplate } from './template-source.ts';

const text = (value: string): Inline => ({ t: 'text', text: value });
const paragraph = (...children: Inline[]): Block => ({ t: 'p', children });
const heading = (value: string): Block => ({ t: 'heading', level: 2, children: [text(value)] });

const SOURCE = String.raw`\documentclass[twocolumn]{house}
\newcommand{\method}{\textsc{Sift}}
\begin{document}
\title{Sparse attention for long documents}
\maketitle
\section{Introduction}\label{sec:intro}
Attention grows with the square of the input~\cite{vaswani}, which is \emph{too slow} for books.

Our method keeps a cost of $O(n \log n)$ on every benchmark we tried.
\begin{equation}\label{eq:cost}
C = n \log n
\end{equation}
\begin{theorem}\label{thm:bound}
The bound holds for every sequence longer than sixteen tokens.
\end{theorem}
\begin{figure}
\includegraphics{cost.pdf}
\caption{Cost of each method as the input grows.}
\end{figure}

\section{Results}
The largest gain appears on documents of ten thousand words.
\end{document}
`;
const cite: Inline = { t: 'ref', target: 'bib1', cites: true, children: [text('[1]')] };
const cost: Inline = { t: 'math', mathml: '<math/>', tex: 'O(n \\log n)' };
const paper: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2612.00001v1', abstract: [], references: [], notes: [], conversionErrors: 0,
  body: [
    heading('1 Introduction'),
    paragraph(text('Attention grows with the square of the input '), cite, text(', which is '), { t: 'em', children: [text('too slow')] }, text(' for books.')),
    paragraph(text('Our method keeps a cost of '), cost, text(' on every benchmark we tried.')),
    { t: 'equation', tex: 'C = n \\log n' },
    paragraph({ t: 'strong', children: [text('Theorem 1.')] }, text(' The bound holds for every sequence longer than sixteen tokens.')),
    { t: 'figure', label: 'Figure 1', images: [{ src: 'cost.png' }], caption: [text('Cost of each method as the input grows.')] },
    heading('2 Results'),
    paragraph(text('The largest gain appears on documents of ten thousand words.')),
  ],
};
const names = paper.body.map((_, index) => `b${index}`);
const files = [{ path: 'main.tex', content: SOURCE }];

function written(edited: FullText) {
  const plan = planTemplate(paper, edited, 'Sparse attention for long documents', files, 'main.tex');
  const applied = applyTemplate(files, plan.edits);
  return { ...plan, tex: applied?.files[0]?.content ?? SOURCE };
}
const replacing = (index: number, block: Block): FullText => ({ ...paper, body: paper.body.map((was, at) => (at === index ? block : was)) });
const adding = (after: number, ...blocks: Block[]): FullText => ({
  ...paper,
  body: paper.body.toSpliced(after + 1, 0, ...blocks),
  passages: { abstract: [], body: names.toSpliced(after + 1, 0, ...blocks.map((_, index) => `e:n:0123456789abcdef:${index}`)) },
});

test('a translated paragraph replaces its own words and nothing else in the paper', () => {
  const { tex, missed } = written(replacing(1, paragraph(
    text('La atención crece con el cuadrado de la entrada '), cite, text(', y eso es '), { t: 'em', children: [text('demasiado lento')] }, text(' para los libros.'),
  )));
  assert.deepEqual(missed, []);
  const [before, after] = SOURCE.split(/Attention grows[^\n]*/);
  assert.ok(tex.startsWith(before) && tex.endsWith(after));
  const line = tex.slice(before.length, tex.length - after.length);
  assert.match(line, /La atenci\{\\'\{o\}\}n crece con el cuadrado de la entrada/, 'accents are commands, which every encoding reads');
  assert.match(line, /\\cite\{vaswani\}/, 'the citation stays the author’s command');
  assert.match(line, /\\emph\{demasiado lento\}/);
  assert.doesNotMatch(line, /\[1\]/);
});

test('a heading keeps its command and its label, and loses the number the class prints', () => {
  const { tex, missed } = written(replacing(0, heading('1 Introducción')));
  assert.deepEqual(missed, []);
  assert.match(tex, /\\section\{Introducci\{\\'\{o\}\}n\}\\label\{sec:intro\}/);
});

test('a caption changes inside its figure', () => {
  const { tex, missed } = written(replacing(5, { t: 'figure', label: 'Figure 1', images: [{ src: 'cost.png' }], caption: [text('Coste del proceso cuando crece la entrada.')] }));
  assert.deepEqual(missed, []);
  assert.match(tex, /\\includegraphics\{cost\.pdf\}\n\\caption\{Coste del proceso cuando crece la entrada\.\}/);
});

test('characters LaTeX reads as commands are printed as typed', () => {
  const { tex } = written(replacing(7, paragraph(text('Gains of 50% & more on file_a #1.'))));
  assert.match(tex, /50\\% \\& more on file\\_a \\#1/);
});

const NEW = 'A plain account of the step before.';
const order = (tex: string, ...parts: string[]) => {
  const at = parts.map(part => tex.indexOf(part));
  assert.ok(at.every((place, index) => place >= 0 && (index === 0 || place > at[index - 1])), `${parts.join(' < ')}\n${tex}`);
};

test('a new passage goes between the paragraphs it was added between', () => {
  const { tex, missed } = written(adding(1, paragraph(text(NEW))));
  assert.deepEqual(missed, []);
  order(tex, 'for books.', NEW, 'Our method keeps');
});

test('a new passage before a formula follows the paragraph that introduces it', () => {
  const { tex } = written(adding(2, paragraph(text(NEW))));
  order(tex, 'benchmark we tried.', NEW, '\\begin{equation}');
});

test('a new passage stays outside a theorem and a figure', () => {
  order(written(adding(3, paragraph(text(NEW)))).tex, '\\end{equation}', NEW, '\\begin{theorem}');
  order(written(adding(4, paragraph(text(NEW)))).tex, '\\end{theorem}', NEW, '\\section{Results}');
  const besideFigure = written(adding(5, paragraph(text(NEW)))).tex;
  order(besideFigure, '\\end{theorem}', NEW, '\\section{Results}');
  assert.doesNotMatch(besideFigure.slice(besideFigure.indexOf('\\begin{figure}'), besideFigure.indexOf('\\end{figure}')), /plain account/);
});

test('an environment around the whole article does not send a new passage to its start', () => {
  const wrapped = [{ path: 'main.tex', content: SOURCE.replace('\\section{Introduction}', '\\begin{spacing}{1.2}\n\\section{Introduction}').replace('\\end{document}', '\\end{spacing}\n\\end{document}') }];
  const { edits } = planTemplate(paper, adding(3, paragraph(text(NEW))), 'Sparse attention for long documents', wrapped, 'main.tex');
  order(applyTemplate(wrapped, edits)?.files[0].content ?? '', '\\end{equation}', NEW, 'The bound holds');
});

test('an explanation takes the paper’s own headings, lists and formulas', () => {
  const { tex } = written(adding(1,
    { t: 'heading', level: 3, children: [text('In short')] },
    { t: 'list', ordered: false, items: [[text('it sorts')], [text('it merges')]] },
    { t: 'equation', tex: 'C = n \\log n' }));
  order(tex, '*{In short}', '\\begin{itemize}', '\\item{} it sorts', '\\end{itemize}', '\\[\nC = n \\log n\n\\]', 'Our method keeps');
});

test('a passage the source does not hold is reported, not guessed', () => {
  const other = [{ path: 'main.tex', content: '\\documentclass{article}\n\\begin{document}\nA different paper about birds and their songs.\n\\end{document}' }];
  const { edits, missed } = planTemplate(paper, replacing(7, paragraph(text('La mayor mejora.'))), 'Sparse attention for long documents', other, 'main.tex');
  assert.deepEqual(edits, []);
  assert.deepEqual(missed, ['b7']);
});

test('a passage kept as published leaves its lines alone', () => {
  const edited: FullText = { ...paper, body: paper.body.map((block, index) => (index === 1 ? paragraph(text('Uno.')) : index === 7 ? paragraph(text('Dos.')) : block)) };
  const { edits } = planTemplate(paper, edited, 'Sparse attention for long documents', files, 'main.tex');
  const applied = applyTemplate(files, edits, new Set(), new Set(['b1']));
  assert.match(applied?.files[0].content ?? '', /Attention grows with the square/);
  assert.match(applied?.files[0].content ?? '', /Dos\./);
  const [line] = applied?.written ?? [];
  assert.equal(applied?.files[0].content.split('\n')[line.firstLine - 1].includes('Dos.'), true);
});

test('words that open with a bracket or an asterisk are not read as an option', () => {
  const source = '\\documentclass{article}\n\\begin{document}\n\\begin{itemize}\n\\item A pattern the reader has never met before.\n\\end{itemize}\nOur own results on the long documents.\\\\\nTheir earlier results on the short documents.\n\\end{document}';
  const item = 'A pattern the reader has never met before.';
  const own = 'Our own results on the long documents.';
  const theirs = 'Their earlier results on the short documents.';
  const published: FullText = { ...paper, body: [{ t: 'list', ordered: false, items: [[text(item)]] }, paragraph(text(own)), paragraph(text(theirs))] };
  const edited: FullText = { ...published, body: [{ t: 'list', ordered: false, items: [[text('[Nuevo] Un patrón.')]] }, published.body[1], paragraph(text('*Los suyos.'))] };
  const main = [{ path: 'main.tex', content: source }];
  const tex = applyTemplate(main, planTemplate(published, edited, 'A paper', main, 'main.tex').edits)?.files[0].content ?? '';
  assert.match(tex, /\\item \{\}\[Nuevo\]/);
  // The break between the two paragraphs stays, and does not take the asterisk.
  assert.match(tex, /long documents\.\\\\\n\{\}\*Los suyos\./);
  // Nor as the title of a theorem.
  const file = { path: 'main.tex', content: '\\begin{theorem}\nEvery graph has a bound.\n\\end{theorem}' };
  const start = file.content.indexOf('Every');
  const written = applyTemplate([file], [{ id: 'b0', file: 0, start, end: start + 'Every graph has a bound.'.length, pieces: ['[Nuevo] Todo grafo.'], plain: null }]);
  assert.match(written!.files[0].content, /\\begin\{theorem\}\n\{\}\[Nuevo\]/);
});

test('a version of text the paper has since published differently is not written over it', () => {
  const said = (index: number) => paragraph(text(`Passage ${index} holds for the documents of set ${index * 7} as `), { ...cite, target: `bib${index}` }, text(' reports.'));
  const translated = (index: number) => paragraph(text(`El pasaje ${index} vale para el conjunto ${index * 7}, como `), { ...cite, target: `bib${index}` }, text(' cuenta.'));
  const was = Array.from({ length: 30 }, (_, index) => said(index));
  const version: FullText = { ...paper, body: was.map((_, index) => translated(index)), passages: { abstract: [], body: was.map((_, index) => `b${index}`) } };
  const source = (blocks: number[]) => [{ path: 'main.tex', content: `\\documentclass{article}\n\\begin{document}\n${blocks.map(index => `Passage ${index} holds for the documents of set ${index * 7} as \\cite{key${index}} reports.`).join('\n\n')}\n\\end{document}` }];
  const same = planTemplate({ ...paper, body: was }, version, 'A paper', source(was.map((_, index) => index)), 'main.tex');
  assert.equal(same.edits.length, 30);
  const later = planTemplate({ ...paper, body: [said(40), ...was] }, version, 'A paper', source([40, ...was.map((_, index) => index)]), 'main.tex');
  assert.deepEqual(later.edits, []);
  const headed = planTemplate({ ...paper, body: [heading('A new section'), ...was] }, version, 'A paper', source(was.map((_, index) => index)), 'main.tex');
  assert.deepEqual(headed.edits, []);
});
