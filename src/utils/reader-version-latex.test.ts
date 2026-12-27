import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToLatex, versionBlock } from './reader-version-latex.ts';

test('prose is escaped for LaTeX while formulas are kept as the agent wrote them', () => {
  assert.equal(markdownToLatex('Costs 5% & #1 of a_b, ~ and \\ {x}.', 0), 'Costs 5\\% \\& \\#1 of a\\_b, \\textasciitilde{} and \\textbackslash{} \\{x\\}.');
  assert.equal(markdownToLatex('Inline $x^2 + y_1$, \\(a\\) and $$E=mc^2$$.', 0), 'Inline $x^2 + y_1$, $a$ and \\[E=mc^2\\].');
  // A price is not a formula, and a percent inside one does not comment out its end.
  assert.equal(markdownToLatex('It costs $5 and $10.', 0), 'It costs \\$5 and \\$10.');
  assert.equal(markdownToLatex('A rise of $50%$.', 0), 'A rise of $50\\%$.');
  assert.equal(markdownToLatex('$$\n\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\n$$', 0), '\\[\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\\]');
  // TeX that would reach past its formula is set as text.
  assert.equal(markdownToLatex('$\\input{secret}$', 0), '\\$\\textbackslash{}input\\{secret\\}\\$');
});

test('headings sit under the place the text goes, and emphasis, code and links are set', () => {
  assert.equal(markdownToLatex('# Results\n\n**Bold** and *it* and _em_ and `code_x`', 1), '\\subsubsection*{Results}\n\n\\textbf{Bold} and \\emph{it} and \\emph{em} and \\texttt{code\\_x}');
  assert.equal(markdownToLatex('### Deep', 3), '\\subparagraph*{Deep}');
  assert.equal(
    markdownToLatex('See [the code](https://github.com/a_b/c) and <https://x.org/a%20b>. ![Figure 2](https://x.org/y.png)', 0),
    'See the code (\\texttt{https://github.com/a\\_b/c}) and \\texttt{https://x.org/a\\%20b}. [Figure 2]',
  );
});

test('lists, quotes, tables and code keep their structure', () => {
  assert.equal(
    markdownToLatex('Points:\n- one\n- two\n  - nested\n1. first\n\n2. second', 0),
    'Points:\n\n\\begin{itemize}\n\\item one\n\\item two\n\n\\begin{itemize}\n\\item nested\n\\end{itemize}\n\\end{itemize}\n\n\\begin{enumerate}\n\\item first\n\\item second\n\\end{enumerate}',
  );
  assert.equal(markdownToLatex('> quoted *text*', 0), '\\begin{quote}\nquoted \\emph{text}\n\\end{quote}');
  assert.equal(markdownToLatex('| a | b |\n|---|:--:|\n| 1 | 2 |', 0), '\\begin{tabular}{ll}\n\\hline\na & b \\\\\n\\hline\n1 & 2 \\\\\n\\hline\n\\end{tabular}');
  assert.equal(markdownToLatex('```\nx_1 = \\end{verbatim}\n```', 0), '\\begin{verbatim}\nx_1 = \\end {verbatim}\n\\end{verbatim}');
});

test('symbols pdfLaTeX cannot set from text become math, and pictographs are left out', () => {
  const latex = markdownToLatex('α ≤ β → γ, 20 °C, ✅ done 🚀', 0);
  assert.equal(latex, '\\ensuremath{\\alpha} \\ensuremath{\\leq} \\ensuremath{\\beta} \\ensuremath{\\rightarrow} \\ensuremath{\\gamma}, 20 \\ensuremath{^{\\circ}}C,  done ');
  // Accented letters need nothing: LaTeX reads UTF-8.
  assert.equal(markdownToLatex('Traducción: él está aquí', 0), 'Traducción: él está aquí');
  // Guillemets exist only in T1, which a paper may not load: they become curly quotes.
  assert.equal(markdownToLatex('Dijo «hola» y „hallo“.', 0), 'Dijo \\textquotedblleft{}hola\\textquotedblright{} y \\textquotedblleft{}hallo“.');
});

test('the block says who wrote it and that it is not the paper, and goes in on lines of its own', () => {
  const block = versionBlock({ title: 'Traducción 50% & más', markdown: 'Hola $x$.', author: 'Claude Code', level: 1 });
  assert.ok(block.startsWith('% PaperTok: written by Claude Code in the chat and added to My version by the reader. Not part of the paper.'));
  assert.ok(block.includes('\\subsection*{Traducción 50\\% \\& más}'));
  assert.ok(block.includes('\\noindent\\emph{Written by Claude Code in PaperTok. This text is not part of the published paper.}\\par'));
  assert.ok(block.includes('Hola $x$.'));
  assert.ok(block.endsWith('% PaperTok: end of the text written by Claude Code.'));
});


test('table separators preserve norms, conditional probabilities and escaped literal pipes', () => {
  const table = '| Quantity | Meaning |\n| --- | --- |\n| $\\|x\\|$ | norm |\n| $p(x|y)$ | conditional |\n| a\\|b | choice |';
  assert.equal(markdownToLatex(table, 0), '\\begin{tabular}{ll}\n\\hline\nQuantity & Meaning \\\\\n\\hline\n$\\|x\\|$ & norm \\\\\n$p(x|y)$ & conditional \\\\\na\\textbar{}b & choice \\\\\n\\hline\n\\end{tabular}');
});

test('long runs of opening marks with no closer are set in one pass, as before', () => {
  // 120 KB each; the earlier search for a closer from every mark took seconds on each of these.
  const cases = [
    ['\\(a', 720_000, '\\textbackslash{}(a\\textb', 'sh{}(a\\textbackslash{}(a'],
    [' _a', 159_999, '\\_a \\_a \\_a \\_a \\_a \\_a ', ' \\_a \\_a \\_a \\_a \\_a \\_a'],
    [' *a', 119_999, '*a *a *a *a *a *a *a *a ', ' *a *a *a *a *a *a *a *a'],
  ] as const;
  for (const [unit, length, start, end] of cases) {
    const latex = markdownToLatex(unit.repeat(120_000 / unit.length), 0);
    assert.equal(latex.length, length, unit);
    assert.equal(latex.slice(0, 24), start, unit);
    assert.equal(latex.slice(-24), end, unit);
  }
});
