import test from 'node:test';
import assert from 'node:assert/strict';
import { citationKeys, edgeDisplayFormulas, footnoteCount, hasUnsupportedOldConstruct, latexLetters, lossyProse, numberingSkeleton, paragraphEdges, passageEdges, referenceCommands, sameLatexSource, separatorEquations, sourceLetters, unbalancedFormulas, unitNumberingSkeleton } from './latex-letters.ts';

// LaTeX passages as an agent quotes them from a paper's source. Synthetic, not captured.
/** The formula mark of src/components/pdf/agent-passage.ts, written out so the tests state it. */
const F = '\uE000';

test('inline formulas read as one mark each', () => {
  assert.equal(latexLetters('We use $x^2$ and \\(y\\) here.'), `weuse${F}and${F}here`);
});

test('formulas side by side read as one mark', () => {
  assert.equal(latexLetters('see $a$, $b$.'), `see${F}`);
});

test('comments are not read, an escaped percent sign is not a comment', () => {
  assert.equal(latexLetters('Alpha % note\nbeta'), 'alphabeta');
  assert.equal(latexLetters('50\\% of'), '50of');
});

test('citations and cross-references are left out, the note of a citation is read', () => {
  assert.equal(latexLetters('as in \\cite[Section II.B]{wilde} and Fig.~\\ref{fig:a}'), 'asinsectioniibandfig');
});

test('a display formula reads as one mark', () => {
  const environments = ['equation', 'align', 'gather', 'multline', 'eqnarray', 'displaymath', 'flalign', 'subequations'];
  for (const name of environments.flatMap(environment => [environment, `${environment}*`])) {
    assert.equal(latexLetters(`Before \\begin{${name}} E = mc^2 \\end{${name}} after`), `before${F}after`, name);
  }
  assert.equal(latexLetters('Before \\[ E = mc^2 \\] after'), `before${F}after`);
  assert.equal(latexLetters('Before $$ E = mc^2 $$ after'), `before${F}after`);
});

test('floats, tables, code and the bibliography are left out whole', () => {
  const environments = ['figure', 'table', 'tikzpicture', 'tabular', 'tabularx', 'longtable', 'algorithm', 'algorithmic', 'lstlisting', 'verbatim', 'thebibliography', 'wrapfigure'];
  for (const name of environments) {
    assert.equal(latexLetters(`Before \\begin{${name}}hidden words\\end{${name}} after`), 'beforeafter', name);
  }
});

test('labels, footnotes, captions, graphics and spacing are left out', () => {
  const commands = [
    '\\label{sec:hidden}',
    '\\footnote{hidden note}',
    '\\caption{hidden caption}',
    '\\caption[short]{hidden caption}',
    '\\includegraphics[width=0.5\\linewidth]{hidden.png}',
    '\\vspace{2mm}',
    '\\hspace{1em}',
  ];
  for (const command of commands) assert.equal(latexLetters(`Before ${command} after`), 'beforeafter', command);
});

test('a URL command reads as its address text', () => {
  assert.equal(latexLetters('Code at \\url{https://github.com/x/y}.'), 'codeathttpsgithubcomxy');
});

test('en-dashes and em-dashes are not minus signs before digits, while a single hyphen still is', () => {
  assert.equal(latexLetters('Sections 2--4 cover 1--10 GeV'), 'sections24cover110gev');
  assert.equal(latexLetters('Part A---3 and 2---4'), 'parta3and24');
  assert.equal(latexLetters('values of -3 and $-3$'), `valuesof\u22123and${F}`);
});

test('standard text accent commands read as their accented letters, with or without braces', () => {
  const cases: [string, string][] = [
    ['Schr\\"odinger', 'schrödinger'],
    ['Schr\\"{o}dinger', 'schrödinger'],
    ['caf\\\'e', 'café'],
    ['caf\\\'{e}', 'café'],
    ['a {\\\'{e}}t\\\'e', 'aété'],
    ['\\`a and \\`{a}', 'àandà'],
    ['r\\^ole and r\\^{o}le', 'rôleandrôle'],
    ['Espa\\~na and Espa\\~{n}a', 'españaandespaña'],
    ['\\=a and \\={a}', 'āandā'],
    ['\\.z and \\.{z}', 'żandż'],
    ['\\u g and \\u{g}', 'ğandğ'],
    ['Dvo\\v r\\\'ak and Dvo\\v{r}\\\'ak', 'dvořákanddvořák'],
    ['Erd\\H os and Erd\\H{o}s', 'erdősanderdős'],
    ['fa\\c cade and fa\\c{c}ade', 'façadeandfaçade'],
    ['W\\k as and W\\k{a}s', 'wąsandwąs'],
    ['\\r Angstr\\"om and \\r{A}ngstr\\"om', 'ångströmandångström'],
    ['na\\"{\\i}ve and na\\"\\i ve', 'naïveandnaïve'],
    ['\\^{\\j} and \\^\\j', 'ĵandĵ'],
  ];
  for (const [tex, expected] of cases) assert.equal(latexLetters(tex), expected, tex);
});

test('special text letter commands read as their letters', () => {
  assert.equal(latexLetters('Stra\\ss e and \\o{}l'), 'straßeandøl');
  assert.equal(latexLetters('\\ss \\o \\O \\ae \\AE \\oe \\OE \\aa \\AA \\l \\L \\i \\j'), 'ßøøææœœååłłıȷ');
});

test('a link and a coloured phrase read as their second argument; \\texorpdfstring reads as its first', () => {
  assert.equal(latexLetters('\\href{https://x.org}{the site}'), 'thesite');
  assert.equal(latexLetters('\\textcolor{red}{the site}'), 'thesite');
  assert.equal(latexLetters('\\texorpdfstring{$x$}{the site}'), '\uE000');
  assert.equal(latexLetters('\\texorpdfstring{geometry}{math}'), 'geometry');
});

test('headings and emphasis read as their text', () => {
  assert.equal(latexLetters('\\section{Introduction}\\emph{Recent} work'), 'introductionrecentwork');
});

test('citation keys are listed in the order the passage cites them', () => {
  assert.deepEqual(citationKeys('\\cite{a, b}\\citep[see][p. 2]{c_d}'), ['a', 'b', 'c_d']);
});

test('citation keys include every cite command a paper may use, a footnote’s where its mark is', () => {
  assert.deepEqual(
    citationKeys('\\autocite{a} \\supercite{b} \\smartcite{c} \\Cite{d} \\Citep{e} \\Citet{f} \\citeauthor{g} \\citeyear{h} \\citeyearpar{i} \\fullcite{j}'),
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'],
  );
  assert.deepEqual(citationKeys('First \\cite{a}\\footnote{See \\cite{b}.} then \\cite{c} % \\cite{commented}'), ['a', 'b', 'c']);
  // A key-like word in the running text is no key.
  assert.equal(latexLetters('Shown by \\citeauthor{g} in \\citeyear{h}.'), 'shownbyin');
});

test('reference commands keep their order, command and every label, a footnote’s where its mark is', () => {
  assert.deepEqual(
    referenceCommands('See \\ref{s1}, \\eqref{e1}, \\cref{s2,thm:1}, \\Cref*{f1}\\footnote{As in \\autoref{t1}.} % \\ref{commented}\nand \\ref{ s3 }.'),
    [
      { command: 'ref', labels: ['s1'] },
      { command: 'eqref', labels: ['e1'] },
      { command: 'cref', labels: ['s2', 'thm:1'] },
      { command: 'Cref', labels: ['f1'] },
      { command: 'autoref', labels: ['t1'] },
      { command: 'ref', labels: ['s3'] },
    ],
  );
});

test('sameLatexSource ignores only comments and whitespace normalization and catches all 12 visible change classes', () => {
  // The twelve classes of wave 2's finding 3: each changes what the PDF prints.
  const visible = [
    ['with $p < 0.05$ overall', 'with $p > 0.05$ overall'],
    ['We run \\method{} here.', 'We run \\baseline{} here.'],
    ['Value \\ensuremath{\\alpha} ok', 'Value \\ensuremath{\\beta} ok'],
    ['\\href{https://good.org}{code}', '\\href{https://evil.org}{code}'],
    ['Cost 10\\% total', 'Cost 10\\$ total'],
    ['\\caption{not all}', '\\caption{no tall}'],
    ['$\\alpha x$', '$\\alphax$'],
    ['\\includegraphics[width=0.5\\textwidth]{a.png}', '\\includegraphics[width=1.0\\textwidth]{a.png}'],
    ['See \\ref{e1}', 'See \\eqref{e1}'],
    ['See \\cite{alpha}', 'See \\citet{alpha}'],
    ['$x$', '\\[x\\]'],
    ['\\cite[p < 1]{alpha}', '\\cite[p > 1]{alpha}'],
  ] as const;
  for (const [before, after] of visible) assert.equal(sameLatexSource(before, after), false, `${before} → ${after}`);

  assert.equal(sameLatexSource('Alpha % old\nbeta', 'Alpha % new\nbeta'), true);
  assert.equal(sameLatexSource('a % c1\nb', 'a % c2\nb'), true);
  assert.equal(sameLatexSource('Alpha  beta\n  gamma\t delta', ' Alpha beta gamma delta '), true);
  assert.equal(sameLatexSource('One.\n\n\n  \nTwo.', 'One.\n\nTwo.'), true);
  assert.equal(sameLatexSource('Line % note\n%whole line\nnext', 'Line next'), true);
  // A comment takes its line end: the words on either side join.
  assert.equal(sameLatexSource('a%comment\nb', 'a\nb'), false);
  assert.equal(sameLatexSource('a%comment\nb', 'ab'), true);
  // A control word stays apart from the letters after the comment.
  assert.equal(sameLatexSource('\\foo%\nbar', '\\foobar'), false);
  assert.equal(sameLatexSource('\\foo%\nbar', '\\foo bar'), true);
  // An escaped percent sign is text, and `\\%` is a line break and then a comment.
  assert.equal(sameLatexSource('10\\% of a', '10\\% of b'), false);
  assert.equal(sameLatexSource('end\\\\% one\nnext', 'end\\\\% two\nnext'), true);
  // A paragraph break is no space, also after a comment.
  assert.equal(sameLatexSource('a\n\nb', 'a b'), false);
  assert.equal(sameLatexSource('a %c\n\nb', 'a b'), false);
  // Spaces between tokens are never dropped.
  assert.equal(sameLatexSource('\\caption{not all}', '\\caption{notall}'), false);
  // Labels, spacing commands and formatting are differences too: they are converted or refused, never skipped.
  assert.equal(sameLatexSource('Alpha \\label{a} beta', 'Alpha \\label{b} beta'), false);
  assert.equal(sameLatexSource('The \\emph{first} test', 'The \\textbf{first} test'), false);
  // Where `%` is no comment, only identical text is the same.
  assert.equal(sameLatexSource('\\url{https://a.org/x%20one}', '\\url{https://a.org/x%20two}'), false);
  assert.equal(sameLatexSource('\\verb|a  b|', '\\verb|a b|'), false);
  assert.equal(sameLatexSource('\\url{https://a.org}', '\\url{https://a.org}'), true);
  // A paragraph break at either end is a change the PDF prints; a lone line end or a space is not.
  assert.equal(sameLatexSource('a b', 'a b\n\n'), false);
  assert.equal(sameLatexSource('a b', '\n  \na b'), false);
  assert.equal(sameLatexSource('a b %c\n\n', 'a b'), false);
  assert.equal(sameLatexSource('a b\n', ' a b'), true);
});

test('paragraphEdges tells whether a passage starts or ends with a paragraph break', () => {
  assert.deepEqual(paragraphEdges('a b'), { start: false, end: false });
  assert.deepEqual(paragraphEdges(' a b\n'), { start: false, end: false });
  assert.deepEqual(paragraphEdges('\n\na b\n \n'), { start: true, end: true });
  assert.deepEqual(paragraphEdges('a b % note\n\n'), { start: false, end: true });
});

test('numberingSkeleton lists what fixes the paper\u2019s numbering, in reading order', () => {
  const source = String.raw`\section{Results}\label{sec:r} % \section{commented}
\subsection*{Aside}\paragraph{Run-in} Text\footnote{A note\footnotemark.}\footnotetext{B.}
\begin{equation}E=mc^2\label{e1}\end{equation}
\begin{align*}a&=b\tag*{x 1}\\c&=d\nonumber\notag\end{align*}
\begin{subequations}\begin{gather}x\end{gather}\end{subequations}
\begin{enumerate}\item one \begin{itemize}\item inner\end{itemize}\item two\end{enumerate}
\begin{itemize}\item loose\end{itemize}
See \cite[Sec.~2]{k7, k3} and \citet*{a} and \ref{e1}.
\appendix\setcounter{equation}{0}\addtocounter{x}{1}\stepcounter{x}\refstepcounter{x}\numberwithin{equation}{section}
\bibitem{k}\caption{C.}\newtheorem{thm}{Theorem}\part{P}\chapter{C}\subsubsection{S}\subparagraph{S}
\begin{multline}m\end{multline}\begin{flalign}f\end{flalign}\begin{alignat}{2}g\end{alignat}\begin{eqnarray*}h\end{eqnarray*}`;
  assert.deepEqual(numberingSkeleton(source), [
    'section', 'label:sec:r',
    'subsection*', 'paragraph', 'footnote', 'footnotemark', 'footnotetext',
    'begin{equation}', 'label:e1', 'end{equation}',
    'begin{align*}', 'tag*:x 1', 'nonumber', 'notag', 'end{align*}',
    'begin{subequations}', 'begin{gather}', 'end{gather}', 'end{subequations}',
    'begin{enumerate}', 'item', 'item', 'end{enumerate}',
    'cite:k7,k3', 'citet*:a',
    'appendix', 'setcounter', 'addtocounter', 'stepcounter', 'refstepcounter', 'numberwithin',
    'bibitem', 'caption', 'newtheorem', 'part', 'chapter', 'subsubsection', 'subparagraph',
    'begin{multline}', 'end{multline}', 'begin{flalign}', 'end{flalign}', 'begin{alignat}', 'end{alignat}', 'begin{eqnarray*}', 'end{eqnarray*}',
  ]);
  // Words, titles, formulas, notes of citations and lists that number nothing leave it as it is.
  assert.deepEqual(
    numberingSkeleton(String.raw`\section{Resultados}\label{a} Hola \cite[p.~3]{k}. \begin{equation}x=2\end{equation}`),
    numberingSkeleton(String.raw`\section{Results}\label{a} Hello \begin{itemize}\item one\end{itemize} \cite{k}. \begin{equation}y=1\end{equation}`),
  );
});

test('footnoteCount counts footnotes outside comments, math and dropped environments', () => {
  assert.equal(footnoteCount('No notes here.'), 0);
  assert.equal(footnoteCount('One\\footnote{A.} and \\textbf{two\\footnote{B.}} here.'), 2);
  assert.equal(footnoteCount('% \\footnote{commented}\n$x\\footnote{in math}$ \\begin{figure}\\footnote{in a float}\\end{figure} kept\\footnote{C.}'), 1);
  // A note inside a note is the outer note's text.
  assert.equal(footnoteCount('Outer\\footnote{with\\footnote{inner}}.'), 1);
});

test('hasUnsupportedOldConstruct detects figure, table, tabular, caption, includegraphics and verbatim, and ignores footnote', () => {
  for (const source of [
    '\\begin{figure}\\includegraphics{a}\\end{figure}',
    '\\begin{figure*}x\\end{figure*}',
    '\\begin{table}x\\end{table}',
    '\\begin{tabular}{ll}A & 1\\end{tabular}',
    '\\caption{A drawing.}',
    'Text \\includegraphics{a.png} text',
    '\\begin{verbatim}code\\end{verbatim}',
    'Only the start \\begin{wrapfigure}{r}{3cm}',
    'only the end\\end{longtable} of one',
  ]) assert.equal(hasUnsupportedOldConstruct(source), true, source);
  for (const source of [
    'Running text\\footnote{A note.} only.',
    '% \\begin{figure}\\caption{commented}\nText.',
    'Math $\\caption{x}$ is not a caption.',
    '\\begin{equation}E=mc^2\\end{equation}',
  ]) assert.equal(hasUnsupportedOldConstruct(source), false, source);
});

test('long unclosed or deeply nested input is read without stalling or overflowing', () => {
  assert.equal(latexLetters('\\begin{equation}'.repeat(50_000)), '');
  assert.equal(latexLetters('\\( \\[ '.repeat(50_000)), '');
  assert.doesNotThrow(() => latexLetters(`${'\\cite['.repeat(100_000)}deep${']{k}'.repeat(100_000)}`));
});

test('a passage’s edges are what it shows beside its first and last letters, and whether nothing else is written there', () => {
  const edges = passageEdges;
  assert.deepEqual(edges('(the method converges quickly)'), { before: { text: '(', plain: true, links: 0, linkAt: [], formulas: 0 }, after: { text: ')', plain: true, links: 0, linkAt: [], formulas: 0 } });
  assert.deepEqual(edges('The first test passed').after, { text: '', plain: true, links: 0, linkAt: [], formulas: 0 });
  // Citations, cross-references and footnotes print no letters there; blanks and ties are left out.
  assert.deepEqual(edges(String.raw`long before we did~\cite{x}.`).after, { text: '.', plain: true, links: 1, linkAt: [0], formulas: 0 });
  assert.deepEqual(edges(String.raw`Sec.\ref{sec:a}.  `).after, { text: '..', plain: true, links: 1, linkAt: [1], formulas: 0 });
  assert.deepEqual(edges(String.raw`\cite{d} showed that`).before, { text: '', plain: true, links: 1, linkAt: [0], formulas: 0 });
  assert.deepEqual(edges(String.raw`the run was stable.\footnote{Measured twice.}`).after, { text: '.', plain: true, links: 1, linkAt: [1], formulas: 0 });
  // A formula counts as a letter, and an accent belongs to its letter.
  assert.deepEqual(edges(String.raw`we tried $x>0$.`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.deepEqual(edges(String.raw`\'Etude de Poincar\'e.`), { before: { text: '', plain: true, links: 0, linkAt: [], formulas: 0 }, after: { text: '.', plain: true, links: 0, linkAt: [], formulas: 0 } });
  // A command that prints something of its own, or a citation with a note, leaves the edge unknown.
  assert.equal(edges(String.raw`rose to 50\%.`).after.plain, false);
  assert.equal(edges(String.raw`\citep[p.~3]{a} shows`).before.plain, false);
  assert.equal(edges(String.raw`\item The first`).before.plain, false);
  // A heading's title is its letters; its number is the heading's label, outside them. A font declaration prints nothing.
  assert.deepEqual(edges(String.raw`\section{Results}\label{sec:r} The first`).before, { text: '', plain: true, links: 0, linkAt: [], formulas: 0 });
  assert.equal(edges(String.raw`\subsection*{Results} The first`).before.plain, true);
  assert.equal(edges(String.raw`\paragraph{Results.} The first`).before.plain, true);
  assert.deepEqual(edges(String.raw`\noindent{\bf Bounded overhead.} For a time`).before, { text: '', plain: true, links: 0, linkAt: [], formulas: 0 });
});

test('a displayed formula at an edge is read whole, as the nearest letter; one left open is not plain', () => {
  const none = { text: '', plain: true, links: 0, linkAt: [], formulas: 0 };
  assert.deepEqual(passageEdges(String.raw`the decay rate is
\begin{equation}\label{eq:d}
D(T)=\int_0^T\Gamma^{\rm can}(t)\,dt .
\end{equation}`).after, none);
  assert.deepEqual(passageEdges(String.raw`the trace is \[ \frac12\left(\Tr Y\right). \]`).after, none);
  assert.deepEqual(passageEdges(String.raw`$$ \mathcal{E}(p) = 1 $$ which holds`).before, none);
  assert.deepEqual(passageEdges(String.raw`the trace is \[ x = 1 \] $y$.`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  for (const source of [String.raw`the trace is \[ x = 1`, String.raw`the trace is \begin{equation} x = 1`]) assert.equal(passageEdges(source).after.plain, false, source);
  assert.deepEqual(edgeDisplayFormulas(String.raw`\[a\] \begin{equation*} b \end{equation*} Then the text, with $c$, and $$d$$ \label{x} \begin{align} e \\ f \end{align}`), { before: 2, after: 2 });
  assert.deepEqual(edgeDisplayFormulas(String.raw`Text $$x$y$ and a line\\[2pt] break`), { before: 0, after: 0 });
  assert.deepEqual(edgeDisplayFormulas(String.raw`Text then \[ x = 1`), { before: 0, after: 0 });
});

test('a passage’s edge is not plain where a paper macro or an unknown command stands, or holds the letters beside it', () => {
  const paper = new Map([['q', 1], ['emph', 1]]);
  assert.equal(passageEdges(String.raw`better than the \q{baseline model}`, paper).after.plain, false);
  assert.equal(passageEdges(String.raw`better than the \enquote{baseline model}`).after.plain, false);
  // A name the paper defines is its own, even one the app knows.
  assert.equal(passageEdges(String.raw`better than the \emph{baseline}`, paper).after.plain, false);
  assert.equal(passageEdges(String.raw`better than the \emph{baseline}`).after.plain, true);
  // More than nine arguments before the end, an unknown command leaves the edge plain; so do a closing \par and a list's end.
  assert.deepEqual(passageEdges(String.raw`the \enquote{baseline} model of the whole run.\par`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 0 });
  assert.deepEqual(passageEdges(String.raw`\item the last step.\end{itemize}`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 0 });
  // Each link command at the edge is counted.
  assert.equal(passageEdges(String.raw`before we did~\cite{a}.\footnote{Twice.}`).after.links, 2);
});

test('beside an edge, only a list or a displayed formula begins and ends without printing; an argument without braces is the next token', () => {
  assert.equal(passageEdges(String.raw`follows from the lemma.\end{proof}`).after.plain, false);
  assert.equal(passageEdges(String.raw`\begin{remark}The constant`).before.plain, false);
  assert.deepEqual(passageEdges(String.raw`we obtain $x$.\end{equation*}`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.equal(passageEdges(String.raw`We call this value \q k`, new Map([['q', 1]])).after.plain, false);
  assert.equal(passageEdges(String.raw`We call this value \enquote k`).after.plain, false);
  // A macro of the paper with no argument takes none: the letters after it are the text's.
  assert.equal(passageEdges(String.raw`at 50\pct of the runs`, new Map([['pct', 0]])).after.plain, true);
});

test('a \\par at an edge is a paragraph break; an environment the converter does not read is in the numbering', () => {
  assert.deepEqual(paragraphEdges(String.raw`\par The second test.`), { start: true, end: false });
  assert.deepEqual(paragraphEdges(String.raw`The first test.\par`), { start: false, end: true });
  assert.deepEqual(paragraphEdges(String.raw`The first \parbox{2cm}{test}`), { start: false, end: false });
  assert.deepEqual(numberingSkeleton(String.raw`\begin{theorem}A.\end{theorem} \begin{itemize}\item B\end{itemize}`), ['env:begin{theorem}', 'env:end{theorem}']);
});

test('a paragraph break anywhere between the last letter and the end, or the start and the first letter, is a break at that edge', () => {
  for (const source of [
    String.raw`La primera prueba pasó\par\noindent`,
    'La primera prueba pasó\n\n\n\\noindent',
    String.raw`The first test.{\par}`,
    String.raw`The first test.\par{}\emph{}`,
    'The first test.\\par % note\n\\vspace{2pt}',
  ]) assert.equal(paragraphEdges(source).end, true, source);
  for (const source of [String.raw`\noindent\par sin problemas`, String.raw`\vspace{2pt}\par The second test.`, '\\noindent % note\n\n The second test.']) {
    assert.equal(paragraphEdges(source).start, true, source);
  }
  // A break between letters is no edge's.
  assert.deepEqual(paragraphEdges(String.raw`The first.\par The second.`), { start: false, end: false });
  assert.deepEqual(paragraphEdges('The first.\n\nThe second.'), { start: false, end: false });
});

test('beside the end, a command whose arguments are not known holds up to nine arguments, groups or single tokens', () => {
  const opaque = new Map([['pq', undefined]]);
  assert.equal(passageEdges(String.raw`We call this other value \pq{x}k`, opaque).after.plain, false);
  assert.equal(passageEdges(String.raw`We call this other value \pq xk`, opaque).after.plain, false);
  assert.equal(passageEdges(String.raw`We call this other value \enquote{x}k`).after.plain, false);
  // A paper macro takes the arguments it is defined with.
  assert.equal(passageEdges(String.raw`We call this other value \pq{x}k`, new Map([['pq', 1]])).after.plain, true);
  assert.equal(passageEdges(String.raw`We call this other value \enquote{x} in what follows`).after.plain, true);
});

test('an environment inside a formula is the formula engine’s and numbers nothing', () => {
  assert.deepEqual(numberingSkeleton(String.raw`The state $\begin{pmatrix}a\\b\end{pmatrix}$ and \(\begin{array}{c}x\end{array}\) and $$\begin{cases}1\end{cases}$$.`), []);
  assert.deepEqual(numberingSkeleton(String.raw`\[\begin{bmatrix}a\end{bmatrix}\] \begin{equation}\begin{aligned}a&=b\end{aligned}\end{equation}`), ['begin{equation}', 'end{equation}']);
  assert.deepEqual(numberingSkeleton(String.raw`$x$ \begin{theorem}A $\begin{smallmatrix}a\end{smallmatrix}$.\end{theorem}`), ['env:begin{theorem}', 'env:end{theorem}']);
  // A macro's body read as part of a formula.
  assert.deepEqual(numberingSkeleton(String.raw`\begin{pmatrix}#1\end{pmatrix}`, true), []);
  assert.deepEqual(numberingSkeleton(String.raw`\begin{pmatrix}#1\end{pmatrix}`), ['env:begin{pmatrix}', 'env:end{pmatrix}']);
});

test('an inline formula beside an edge is one unit, whatever it holds; an empty or unclosed one is not', () => {
  assert.deepEqual(passageEdges(String.raw`by the column density $N_{\mathrm{H}}$. `).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.deepEqual(passageEdges(String.raw`by the column density \(N_{\mathrm{H}}\).`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.deepEqual(passageEdges(String.raw`$x_1$, then the rest`).before, { text: '', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.deepEqual(passageEdges(String.raw`between $a_1$ and $b^2$.`).after, { text: '.', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.deepEqual(passageEdges(String.raw`we measured $x_1$~\cite{k}.`).after, { text: '.', plain: true, links: 1, linkAt: [0], formulas: 1 });
  for (const source of [String.raw`the value $ $.`, String.raw`the value.$$`, String.raw`the value $x_1`, String.raw`the value $a \text{b $c$} d$.`]) {
    assert.equal(passageEdges(source).after.plain, false, source);
  }
  // A paper macro that prints a formula stays unknown.
  assert.equal(passageEdges(String.raw`by the column density \Nh.`, new Map([['Nh', 0]])).after.plain, false);
});

test('a dollar inside a verbatim argument opens no formula, and a passage that leaves one open is unbalanced', () => {
  const theorem = ['env:begin{theorem}', 'env:end{theorem}'];
  for (const lead of [String.raw`\verb|$|`, String.raw`\verb*+$+`, String.raw`\url{a$b}`, String.raw`\path{a$b}`, String.raw`\href{a$b}{x}`, String.raw`$x$$$y$$`, String.raw`$x$$y$`]) {
    const source = `${lead} and then \\begin{theorem}A.\\end{theorem}`;
    assert.deepEqual(numberingSkeleton(source), theorem, source);
    assert.equal(unbalancedFormulas(source), false, source);
  }
  // A cut that starts at a formula's closing dollar, an unclosed \( or \[, a close never opened,
  // a lone dollar inside display math and an unclosed verbatim argument leave the reading a guess.
  for (const source of [String.raw`$ and then \begin{theorem}A.\end{theorem}`, String.raw`\(x and then`, String.raw`\[x and then`, String.raw`x\) and then`,
    String.raw`x\end{equation} and then`, String.raw`$$x$y$$`, String.raw`\verb|x and then`, String.raw`\url{a$b and then`]) {
    assert.equal(unbalancedFormulas(source), true, source);
  }
});

test('a hyperlink consumes both groups as a single reference', () => {
  const source = 'See \\hyperlink{result-1}{3}.';
  assert.equal(latexLetters(source), 'see');
  assert.deepEqual(referenceCommands(source), [{ command: 'hyperlink', labels: ['result-1'] }]);
  assert.equal(passageEdges(source).after.links, 1);
});

test('numbering distinguishes an extra numbered row even across a line break before the environment', () => {
  const align = (body: string) => numberingSkeleton('\\begin\n{align}' + body + '\\end{align}');
  assert.notDeepEqual(align('x&=2'), align('x&=2\\\\y&=3'));
  assert.notDeepEqual(align('x&=2\\notag\\\\y&=3'), align('x&=2\\\\y&=3\\notag'));
  assert.deepEqual(align('x&=2\\\\y&=3'), align('z&=4\\\\w&=5'));
});

test('unit numbering distinguishes counter operands and list options', () => {
  for (const [left, right] of [
    ['\\setcounter{enumi}{1}', '\\setcounter{enumi}{2}'],
    ['\\addtocounter{enumi}{1}', '\\addtocounter{enumii}{1}'],
    ['\\stepcounter{enumi}', '\\stepcounter{enumii}'],
    ['\\refstepcounter{section}', '\\refstepcounter{chapter}'],
    ['\\numberwithin{equation}{section}', '\\numberwithin{equation}{subsection}'],
    ['\\advance\\value{enumi} by 1', '\\advance\\value{enumi} by 2'],
    ['\\global\\advance\\count0 by 1', '\\global\\advance\\count0 by 2'],
    ['\\begin{enumerate}[label=A]', '\\begin{enumerate}[label=B]'],
  ]) assert.notDeepEqual(unitNumberingSkeleton(left), unitNumberingSkeleton(right));
});

test('copy readings omit colour operands and reference targets while keeping visible words', () => {
  for (const fragment of ['{\\color[named]{red}paragraph.}', '\\textcolor[rgb]{1,0,0}{paragraph.}',
    '\\colorbox{red}{paragraph.}', '\\fcolorbox[named]{red}[named]{blue}{paragraph.}',
    '\\pagecolor{white}paragraph.', '\\cite{key}paragraph.', '\\label{sec}paragraph.',
    '\\href{https://example.invalid}{paragraph.}']) {
    assert.equal(sourceLetters('Original ' + fragment), 'originalparagraph', fragment);
  }
  assert.equal(sourceLetters('Original \\footnotemark[mark]paragraph.'), 'originalmarkparagraph');
  assert.equal(sourceLetters('Original\\footnote[mark]{Note.} paragraph.'), 'originalparagraphnote');
});

test('a bare \\item inside an open list, vertical skips, \\appendix and \\texorpdfstring leave edges plain', () => {
  assert.equal(passageEdges(String.raw`\begin{itemize}\item First point.\end{itemize}`).before.plain, true);
  assert.equal(passageEdges(String.raw`\begin{enumerate}\item First point.\end{enumerate}`).before.plain, true);
  assert.equal(passageEdges(String.raw`\begin{itemize}\item[Custom] First point.\end{itemize}`).before.plain, false);
  assert.equal(passageEdges(String.raw`\begin{itemize}\item* First point.\end{itemize}`).before.plain, false);
  assert.equal(passageEdges(String.raw`\texorpdfstring*{a}{b} holds.`).before.plain, false);
  assert.equal(passageEdges(String.raw`\smallskip\noindent First point.`).before.plain, true);
  assert.equal(passageEdges(String.raw`\appendix\section{Proofs}`).before.plain, true);
  assert.deepEqual(passageEdges(String.raw`\texorpdfstring{$x$}{bookmark} holds.`).before, { text: '', plain: true, links: 0, linkAt: [], formulas: 1 });
  assert.equal(lossyProse(String.raw`\smallskip\noindent With \texorpdfstring{$\kappa$}{\unknowncmd} and \appendix`), false);
});

test('separatorEquations counts display formulas in quiet frozen separators and refuses printed or unsafe tokens', () => {
  const empty = new Set<string>();
  assert.equal(separatorEquations(' \n% comment\n\\label{sec:a}\n\\input{sections/bg}\n\\smallskip\n\\appendix*\n', empty), 0);
  assert.equal(separatorEquations('\n\\begin{equation*}\nx = 1\n\\end{equation*}\n\\label{eq:1}\n\\[y = 2\\]\n', empty), 2);
  assert.equal(separatorEquations('\\pagebreak[2]\\vspace*{1em}', empty), 0);
  // Anything that prints text, opens a float/environment, is unclosed, or is redefined is refused.
  for (const bad of [
    'some text',
    '\\begin{figure}\\caption{x}\\end{figure}',
    '\\begin{equation}x = 1',
    '\\\\[2pt]',
    '\\input{\\computed}',
    '\\unknowncmd',
    '\\footnote{note}',
  ]) assert.equal(separatorEquations(bad, empty), null, bad);
  assert.equal(separatorEquations('\\input{a}', new Set(['input'])), null);
  assert.equal(separatorEquations('\\begin{equation}x=1\\end{equation}', new Set(['begin'])), null);
});
