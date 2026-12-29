import test from 'node:test';
import assert from 'node:assert/strict';
import { numberingSkeleton, passageEdges, unbalancedFormulas } from './latex-letters.ts';

// LaTeX passages as an agent quotes them from a paper's source. Synthetic, not captured.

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

test('long unclosed or deeply nested input is read without stalling or overflowing', () => {
  assert.equal(passageEdges('\\begin{equation}'.repeat(50_000)).after.plain, false);
  assert.equal(passageEdges('\\( \\[ '.repeat(50_000)).after.plain, false);
  assert.doesNotThrow(() => passageEdges(`${'\\cite['.repeat(100_000)}deep${']{k}'.repeat(100_000)}`));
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

test('an environment the converter does not read is in the numbering', () => {
  assert.deepEqual(numberingSkeleton(String.raw`\begin{theorem}A.\end{theorem} \begin{itemize}\item B\end{itemize}`), ['env:begin{theorem}', 'env:end{theorem}']);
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
  assert.equal(passageEdges(source).after.links, 1);
});

test('numbering distinguishes an extra numbered row even across a line break before the environment', () => {
  const align = (body: string) => numberingSkeleton('\\begin\n{align}' + body + '\\end{align}');
  assert.notDeepEqual(align('x&=2'), align('x&=2\\\\y&=3'));
  assert.notDeepEqual(align('x&=2\\notag\\\\y&=3'), align('x&=2\\\\y&=3\\notag'));
  assert.deepEqual(align('x&=2\\\\y&=3'), align('z&=4\\\\w&=5'));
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
});
