import test from 'node:test';
import assert from 'node:assert/strict';
import temml from 'temml';
import { plainText } from './full-text.ts';
import {
  labelKey,
  latexPassageToBlocks,
  mathMacrosFrom,
  usedPreambleMacros,
  type MathCheckResult,
  type PreambleMacro,
} from './latex-passage-blocks.ts';
import { versionBlock } from './reader-version-latex.ts';

function temmlCheck(tex: string, display: boolean, mathMacros?: Record<string, string>): MathCheckResult {
  try {
    const html = temml.renderToString(tex, {
      displayMode: display,
      throwOnError: true,
      strict: false,
      trust: false,
      ...(mathMacros ? { macros: { ...mathMacros } } : {}),
    });
    if (/class="tml-ref| id="/.test(html)) {
      return { ok: false, reason: 'math-declined', token: 'tml-ref/id', detail: tex.slice(0, 60) };
    }
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'math-render', token: 'temml', detail: message.slice(0, 80) };
  }
}

test('converts prose, paragraphs, dashes, quotes including straight closing quote after double backtick, accents and special letters', () => {
  const input = [
    'First paragraph with ``quoted" text, ``normal\'\', `single\', 10--20, a---b, and Fig.~1.',
    '',
    'Schr\\"odinger, caf\\\'e, \\`a, r\\^ole, Espa\\~na, \\=a, \\.z, \\u{g}, Dvo\\v{r}\\\'ak, Erd\\H{o}s, fa\\c{c}ade, W\\k{a}s, \\r{A}, \\b{a}, \\d{a}, na\\"{\\i}ve, \\^{\\j}.',
    '\\par',
    'Letters: Stra\\ss{}e \\o{} \\O{} \\ae{} \\AE{} \\oe{} \\OE{} \\aa{} \\AA{} \\l{} \\L{} \\i{} \\j{} \\ij{} \\IJ{} \\dh{} \\DH{} \\dj{} \\DJ{} \\ng{} \\NG{} \\th{} \\TH{}.',
  ].join('\n');

  const res = latexPassageToBlocks(input);
  assert.equal(res.ok, true);
  assert.deepEqual(res.notes, []);
  assert.equal(res.blocks.length, 3);
  assert.equal(res.blocks[0].t, 'p');
  assert.equal(
    plainText(res.blocks[0].children),
    'First paragraph with “quoted” text, “normal”, ‘single’, 10–20, a—b, and Fig.\u00A01.',
  );

  assert.equal(res.blocks[1].t, 'p');
  assert.equal(
    plainText(res.blocks[1].children),
    'Schrödinger, café, à, rôle, España, ā, ż, ğ, Dvořák, Erdős, façade, Wąs, Å, a\u0331, ạ, naïve, ĵ.'.normalize('NFC'),
  );

  assert.equal(res.blocks[2].t, 'p');
  assert.equal(
    plainText(res.blocks[2].children),
    'Letters: Straße ø Ø æ Æ œ Œ å Å ł Ł ı ȷ ĳ Ĳ ð Ð đ Đ ŋ Ŋ þ Þ.',
  );

  // Straight double quote without an open double quote stays straight.
  const straight = latexPassageToBlocks('A 5" screen.');
  assert.equal(straight.ok, true);
  assert.equal(straight.blocks[0].t, 'p');
  assert.equal(plainText(straight.blocks[0].children), 'A 5" screen.');

  // Escaping and special characters refused when unescaped.
  const amp = latexPassageToBlocks('A & B');
  assert.equal(amp.ok, false);
  assert.equal(amp.reason, 'unescaped-special');
  assert.equal(amp.token, '&');

  const hash = latexPassageToBlocks('Item #1');
  assert.equal(hash.ok, false);
  assert.equal(hash.reason, 'unescaped-special');
  assert.equal(hash.token, '#');

  // Invalid accent target refused.
  const badAccent = latexPassageToBlocks('\\"1');
  assert.equal(badAccent.ok, false);
  assert.equal(badAccent.reason, 'bad-accent');
});

test('converts section headings, run-in paragraph headings and nested itemize and enumerate lists', () => {
  const input = [
    '\\section[Short]{Introduction}',
    '\\subsection*{Notes}',
    '\\paragraph{Lead.} Body text.',
    '\\begin{itemize}',
    '  \\item First item',
    '  \\item Second with nested list:',
    '    \\begin{enumerate}',
    '      \\item Sub one',
    '      \\item Sub two',
    '    \\end{enumerate}',
    '\\end{itemize}',
  ].join('\n');

  const res = latexPassageToBlocks(input, {
    headings: [
      { id: 'S1', label: '1', level: 2 },
      { id: 'S1.SSx1', level: 3 },
      { id: 'S1.SSx1.SSSx1.Px1', level: 5 },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.blocks.length, 4);

  assert.deepEqual(res.blocks[0], {
    t: 'heading',
    level: 2,
    id: 'S1',
    label: '1',
    children: [{ t: 'text', text: 'Introduction' }],
  });
  assert.deepEqual(res.blocks[1], {
    t: 'heading',
    level: 3,
    id: 'S1.SSx1',
    children: [{ t: 'text', text: 'Notes' }],
  });
  assert.deepEqual(res.blocks[2], {
    t: 'p',
    children: [
      { t: 'strong', children: [{ t: 'text', text: 'Lead.' }] },
      { t: 'text', text: ' Body text.' },
    ],
  });

  const list = res.blocks[3];
  assert.equal(list.t, 'list');
  assert.equal(list.ordered, false);
  assert.equal(list.items.length, 2);
  assert.ok(list.itemBlocks);
  assert.equal(list.itemBlocks[0].length, 1);
  assert.equal(list.itemBlocks[1].length, 2);
  assert.equal(list.itemBlocks[1][1].t, 'list');
  assert.equal(list.itemBlocks[1][1].ordered, true);
  assert.equal(list.itemBlocks[1][1].items.length, 2);

  // Starred heading with no matching original falls back to SECTION_LEVELS.
  const addedStarred = latexPassageToBlocks('\\subsubsection*{Extra}');
  assert.equal(addedStarred.ok, true);
  assert.deepEqual(addedStarred.blocks, [
    { t: 'heading', level: 4, children: [{ t: 'text', text: 'Extra' }] },
  ]);

  // Refuses extra numbered section without original label.
  const extraNumbered = latexPassageToBlocks('\\section{Extra}');
  assert.equal(extraNumbered.ok, false);
  assert.equal(extraNumbered.reason, 'heading-count-mismatch');

  // Refuses removed numbered section (unconsumed orig with label).
  const missingNumbered = latexPassageToBlocks('Only prose.', {
    headings: [{ id: 'S1', label: '1', level: 2 }],
  });
  assert.equal(missingNumbered.ok, false);
  assert.equal(missingNumbered.reason, 'heading-count-mismatch');

  // Refuses starred heading consuming a numbered original heading.
  const starredOverNumbered = latexPassageToBlocks('\\section*{Changed}', {
    headings: [{ id: 'S1', label: '1', level: 2 }],
  });
  assert.equal(starredOverNumbered.ok, false);
  assert.equal(starredOverNumbered.reason, 'heading-count-mismatch');

  // Refuses heading in inline context.
  const headingInInline = latexPassageToBlocks('\\textbf{\\section*{Nope}}');
  assert.equal(headingInInline.ok, false);
  assert.equal(headingInInline.reason, 'heading-in-inline');

  // Refuses list options, item options, empty lists, and lists in inline context.
  const listOpt = latexPassageToBlocks('\\begin{enumerate}[label=(\\alph*)]\n\\item One\n\\end{enumerate}');
  assert.equal(listOpt.ok, false);
  assert.equal(listOpt.reason, 'unsupported-list-opt');

  const itemOpt = latexPassageToBlocks('\\begin{itemize}\n\\item[Custom] One\n\\end{itemize}');
  assert.equal(itemOpt.ok, false);
  assert.equal(itemOpt.reason, 'unsupported-item-opt');

  const emptyList = latexPassageToBlocks('\\begin{itemize}\n\\end{itemize}');
  assert.equal(emptyList.ok, false);
  assert.equal(emptyList.reason, 'empty-list');

  const listInInline = latexPassageToBlocks('\\emph{\\begin{itemize}\\item a\\end{itemize}}');
  assert.equal(listInInline.ok, false);
  assert.equal(listInInline.reason, 'list-in-inline');

  // List item containing a display equation succeeds; stray text before first \item is refused.
  const eqInList = latexPassageToBlocks('\\begin{itemize}\n\\item Value:\n$$x = 1$$\n\\end{itemize}', {
    checkMath: temmlCheck,
  });
  assert.equal(eqInList.ok, true);
  assert.equal(eqInList.blocks[0].t, 'list');
  assert.equal(eqInList.blocks[0].itemBlocks?.[0][1].t, 'equation');

  const strayBeforeItem = latexPassageToBlocks('\\begin{itemize}\nstray text\n\\item One\n\\end{itemize}');
  assert.equal(strayBeforeItem.ok, false);
  assert.equal(strayBeforeItem.reason, 'bad-arg');
});

test('converts inline and display math, normalizes mbox to text, and enforces the multi-row numbered equation rule', () => {
  const inline = latexPassageToBlocks(
    'See $x$, \\(y\\), \\ensuremath{z}, and $\\mbox{for } x$.',
    { checkMath: temmlCheck },
  );
  assert.equal(inline.ok, true);
  assert.equal(inline.blocks.length, 1);
  assert.equal(inline.blocks[0].t, 'p');
  const mathInlines = inline.blocks[0].children.filter(c => c.t === 'math');
  assert.deepEqual(mathInlines, [
    { t: 'math', mathml: '', tex: 'x' },
    { t: 'math', mathml: '', tex: 'y' },
    { t: 'math', mathml: '', tex: 'z' },
    { t: 'math', mathml: '', tex: '\\text{for } x' },
  ]);

  // align* emits 1 unnumbered equation without id or label.
  const alignStar = latexPassageToBlocks(
    '\\begin{align*}\na &= b \\\\\nc &= \\mbox{d}\n\\end{align*}',
    { checkMath: temmlCheck },
  );
  assert.equal(alignStar.ok, true);
  assert.deepEqual(alignStar.blocks, [
    {
      t: 'equation',
      mathml: '',
      tex: '\\begin{aligned}\na &= b \\\\\nc &= \\text{d}\n\\end{aligned}',
    },
  ]);

  // align with 2 rows and \nonumber on the first row -> 1 numbered equation inheriting Original label.
  const alignOneNumbered = latexPassageToBlocks(
    '\\begin{align}\na &= b \\nonumber \\\\\nc &= d \\label{eq:c}\n\\end{align}',
    {
      equations: [{ id: 'S1.E1', label: '(1)' }],
      checkMath: temmlCheck,
    },
  );
  assert.equal(alignOneNumbered.ok, true);
  assert.deepEqual(alignOneNumbered.blocks, [
    {
      t: 'equation',
      id: 'S1.E1',
      label: '(1)',
      mathml: '',
      tex: '\\begin{aligned}\na &= b  \\\\\nc &= d\n\\end{aligned}',
    },
  ]);

  // align with nested cases environment counts only top-level rows (inner \\ does not split rows).
  const alignWithCases = latexPassageToBlocks(
    '\\begin{align}\nf(x) &= \\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}\n\\end{align}',
    {
      equations: [{ id: 'S1.E2', label: '(2)' }],
      checkMath: temmlCheck,
    },
  );
  assert.equal(alignWithCases.ok, true);
  assert.equal(alignWithCases.blocks.length, 1);
  assert.equal(alignWithCases.blocks[0].t, 'equation');
  assert.equal(alignWithCases.blocks[0].label, '(2)');

  // align with 2 numbered rows -> multi-numbered-equation refusal.
  const alignTwoNumbered = latexPassageToBlocks(
    '\\begin{align}\na &= b \\\\\nc &= d\n\\end{align}',
    {
      equations: [{ id: 'S1.E1', label: '(1)' }, { id: 'S1.E2', label: '(2)' }],
      checkMath: temmlCheck,
    },
  );
  assert.equal(alignTwoNumbered.ok, false);
  assert.equal(alignTwoNumbered.reason, 'multi-numbered-equation');
  assert.equal(alignTwoNumbered.token, 'align');

  // gather with 2 numbered rows -> multi-numbered-equation refusal.
  const gatherTwoNumbered = latexPassageToBlocks(
    '\\begin{gather}\nx = 1 \\\\\ny = 2\n\\end{gather}',
    {
      equations: [{ id: 'S1.E1', label: '(1)' }, { id: 'S1.E2', label: '(2)' }],
      checkMath: temmlCheck,
    },
  );
  assert.equal(gatherTwoNumbered.ok, false);
  assert.equal(gatherTwoNumbered.reason, 'multi-numbered-equation');
  assert.equal(gatherTwoNumbered.token, 'gather');

  // gather* and multline with \notag (unnumbered) and $$...$$ / \[...\] work.
  const unnumberedForms = latexPassageToBlocks(
    '$$a + b$$\n\\[c + d\\]\n\\begin{gather*}e\\\\f\\end{gather*}\n\\begin{multline}g\\\\h\\notag\\end{multline}',
    { checkMath: temmlCheck },
  );
  assert.equal(unnumberedForms.ok, true);
  assert.equal(unnumberedForms.blocks.length, 4);
  for (const b of unnumberedForms.blocks) {
    assert.equal(b.t, 'equation');
    assert.equal(b.label, undefined);
  }

  // Adding a numbered equation beyond context.equations -> equation-count-mismatch.
  const addedEq = latexPassageToBlocks('\\begin{equation}x = 1\\end{equation}', {
    equations: [],
    checkMath: temmlCheck,
  });
  assert.equal(addedEq.ok, false);
  assert.equal(addedEq.reason, 'equation-count-mismatch');

  // Removing a numbered equation from context.equations -> equation-count-mismatch.
  const removedEq = latexPassageToBlocks('No equations left.', {
    equations: [{ id: 'S1.E1', label: '(1)' }],
    checkMath: temmlCheck,
  });
  assert.equal(removedEq.ok, false);
  assert.equal(removedEq.reason, 'equation-count-mismatch');

  // \tag inside display math -> math-render.
  const taggedEq = latexPassageToBlocks('\\begin{equation*}x = 1 \\tag{A}\\end{equation*}', {
    checkMath: temmlCheck,
  });
  assert.equal(taggedEq.ok, false);
  assert.equal(taggedEq.reason, 'math-render');

  // Display math in inline -> display-math-in-inline.
  const displayInInline = latexPassageToBlocks('\\emph{$$x$$}', { checkMath: temmlCheck });
  assert.equal(displayInInline.ok, false);
  assert.equal(displayInInline.reason, 'display-math-in-inline');

  // Invalid TeX rejected by Temml -> math-render.
  const badTeX = latexPassageToBlocks('$\\definitelyNotATemmlCmd{x}$', { checkMath: temmlCheck });
  assert.equal(badTeX.ok, false);
  assert.equal(badTeX.reason, 'math-render');
});

test('resolves citations and cross-references from context and refuses unknown keys, unknown labels and author-style cites', () => {
  const citations = {
    a: { target: 'bib.a', text: '1' },
    b: { target: 'bib.b', text: '2' },
  };
  const labels = {
    [labelKey('ref', 's1')]: { target: 'S1', text: '2' },
    [labelKey('eqref', 'e1')]: { target: 'S1.E1', text: '3' },
    [labelKey('cref', 'a')]: { target: 'S1', text: 'Section 2' },
    [labelKey('Cref', 'a')]: { target: 'S1', text: 'Section 2' },
    [labelKey('autoref', 'f1')]: { target: 'S1.F1', text: 'Figure 1' },
  };

  const res = latexPassageToBlocks(
    'As in \\cite{a}, \\citep[see][p. 2]{a,b}, \\citealp{b}, \\ref{s1}, \\eqref{e1}, \\cref{a}, \\Cref{a}, and \\autoref{f1}.',
    { citations, labels },
  );
  assert.equal(res.ok, true);
  assert.equal(res.blocks.length, 1);
  assert.equal(res.blocks[0].t, 'p');
  assert.equal(
    plainText(res.blocks[0].children),
    'As in [1], [see 1, 2, p. 2], 2, 2, (3), Section 2, Section 2, and Figure 1.',
  );

  // Verify ref inline shapes (cites flag on citations, absent on xrefs).
  const refs = res.blocks[0].children.filter(c => c.t === 'ref');
  assert.equal(refs[0].cites, true);
  assert.equal(refs[0].target, 'bib.a');
  assert.equal(refs[4].cites, undefined);
  assert.equal(refs[4].target, 'S1');

  // R55: multi-label references are refused with unresolved-ref.
  const multiCref = latexPassageToBlocks('See \\cref{a,b}.', {
    labels: {
      [labelKey('cref', 'a')]: { target: 'S1', text: 'Section 1' },
      [labelKey('cref', 'b')]: { target: 'S2', text: 'Section 2' },
    },
  });
  assert.equal(multiCref.ok, false);
  assert.equal(multiCref.reason, 'unresolved-ref');
  assert.equal(multiCref.token, '\\cref');

  const multiRef = latexPassageToBlocks('See \\ref{a,b}.', {
    labels: {
      [labelKey('ref', 'a')]: { target: 'S1', text: '1' },
      [labelKey('ref', 'b')]: { target: 'S2', text: '2' },
    },
  });
  assert.equal(multiRef.ok, false);
  assert.equal(multiRef.reason, 'unresolved-ref');
  assert.equal(multiRef.token, '\\ref');

  // R56: context holding only labelKey('ref', 's1') resolves \ref{s1} and refuses \cref{s1}.
  const refOnlyContext = { labels: { [labelKey('ref', 's1')]: { target: 'S1', text: '2' } } };
  const resolvedRef = latexPassageToBlocks('Section~\\ref{s1}', refOnlyContext);
  assert.equal(resolvedRef.ok, true);
  const wrongCommandRef = latexPassageToBlocks('\\cref{s1}', refOnlyContext);
  assert.equal(wrongCommandRef.ok, false);
  assert.equal(wrongCommandRef.reason, 'unresolved-ref');

  // A starred reference command is refused even when its label resolves.
  assert.deepEqual(latexPassageToBlocks('Section~\\ref*{s1}', refOnlyContext), { ok: false, reason: 'unknown-cmd', token: '\\ref*' });

  // \eqref does not double-wrap parentheses when entry.text already includes them.
  const eqrefParens = latexPassageToBlocks('\\eqref{e2}', {
    labels: { [labelKey('eqref', 'e2')]: { target: 'S1.E2', text: '(4)' } },
  });
  assert.equal(eqrefParens.ok, true);
  assert.equal(eqrefParens.blocks[0].t, 'p');
  assert.equal(plainText(eqrefParens.blocks[0].children), '(4)');

  // Unknown citation key -> unresolved-cite.
  const unknownCite = latexPassageToBlocks('\\cite{missing}', { citations });
  assert.equal(unknownCite.ok, false);
  assert.equal(unknownCite.reason, 'unresolved-cite');
  assert.equal(unknownCite.token, 'missing');

  // Empty cite and empty ref.
  const emptyCite = latexPassageToBlocks('\\cite{ }', { citations });
  assert.equal(emptyCite.ok, false);
  assert.equal(emptyCite.reason, 'empty-cite');

  const emptyRef = latexPassageToBlocks('\\ref{}', { labels });
  assert.equal(emptyRef.ok, false);
  assert.equal(emptyRef.reason, 'empty-ref');

  // Author-style citations -> unsupported-author-cite.
  for (const cmd of ['citet', 'textcite', 'Citet', 'citeauthor', 'citeyear', 'citeyearpar']) {
    const authorCite = latexPassageToBlocks(`\\${cmd}{a}`, { citations });
    assert.equal(authorCite.ok, false, cmd);
    assert.equal(authorCite.reason, 'unsupported-author-cite', cmd);
  }
});

test('converts footnotes in order and refuses added, removed or optional-numbered footnotes', () => {
  const res = latexPassageToBlocks('Claim\\footnote{With \\emph{detail}.}', {
    footnotes: [{ id: 'fn1', label: '1' }],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.blocks, [
    {
      t: 'p',
      children: [
        { t: 'text', text: 'Claim' },
        {
          t: 'sup',
          children: [{ t: 'ref', target: 'fn1', children: [{ t: 'text', text: '1' }] }],
        },
      ],
    },
  ]);
  assert.deepEqual(res.notes, [
    {
      id: 'fn1',
      label: '1',
      content: [
        { t: 'text', text: 'With ' },
        { t: 'em', children: [{ t: 'text', text: 'detail' }] },
        { t: 'text', text: '.' },
      ],
    },
  ]);

  // 2 footnotes in newText with 1 in oldText -> footnote-count-mismatch.
  const added = latexPassageToBlocks('A\\footnote{One} B\\footnote{Two}', {
    footnotes: [{ id: 'fn1', label: '1' }],
  });
  assert.equal(added.ok, false);
  assert.equal(added.reason, 'footnote-count-mismatch');

  // 0 footnotes in newText with 1 in oldText -> footnote-count-mismatch.
  const removed = latexPassageToBlocks('No notes here.', {
    footnotes: [{ id: 'fn1', label: '1' }],
  });
  assert.equal(removed.ok, false);
  assert.equal(removed.reason, 'footnote-count-mismatch');

  // Optional footnote number -> unsupported-footnote-opt.
  const optional = latexPassageToBlocks('Note\\footnote[5]{x}', {
    footnotes: [{ id: 'fn1', label: '5' }],
  });
  assert.equal(optional.ok, false);
  assert.equal(optional.reason, 'unsupported-footnote-opt');
});

test('converts url and href including a single line break between href arguments and refuses unsafe urls', () => {
  const urlRes = latexPassageToBlocks('Code at \\url{https://example.org/repo}.');
  assert.equal(urlRes.ok, true);
  assert.deepEqual(urlRes.blocks, [
    {
      t: 'p',
      children: [
        { t: 'text', text: 'Code at ' },
        {
          t: 'link',
          href: 'https://example.org/repo',
          children: [{ t: 'code', children: [{ t: 'text', text: 'https://example.org/repo' }] }],
        },
        { t: 'text', text: '.' },
      ],
    },
  ]);

  // Single newline between {url} and {text} is allowed.
  const hrefNewline = latexPassageToBlocks('\\href{https://example.org}\n{site}');
  assert.equal(hrefNewline.ok, true);
  assert.deepEqual(hrefNewline.blocks, [
    {
      t: 'p',
      children: [
        {
          t: 'link',
          href: 'https://example.org/',
          children: [{ t: 'text', text: 'site' }],
        },
      ],
    },
  ]);

  // Paragraph break between {url} and {text} -> bad-arg.
  const hrefParaBreak = latexPassageToBlocks('\\href{https://example.org}\n\n{site}');
  assert.equal(hrefParaBreak.ok, false);
  assert.equal(hrefParaBreak.reason, 'bad-arg');

  // Unsafe URL -> unsafe-url.
  const unsafeHref = latexPassageToBlocks('\\href{javascript:alert(1)}{x}');
  assert.equal(unsafeHref.ok, false);
  assert.equal(unsafeHref.reason, 'unsafe-url');

  const unsafeUrl = latexPassageToBlocks('\\url{http://insecure.example.org}');
  assert.equal(unsafeUrl.ok, false);
  assert.equal(unsafeUrl.reason, 'unsafe-url');
});

test('expands L1 text macros, passes math macros to checkMath, and refuses macros after begin document or recursive macros', () => {
  const macros: Record<string, PreambleMacro> = {
    sys: { args: 0, body: 'PaperTok\\xspace' },
    hi: { args: 1, body: '\\textbf{#1}' },
    bad: { args: 0, body: '\\unit{bits}' },
    loop: { args: 0, body: '\\loop' },
    R: { args: 0, body: '\\ensuremath{\\mathbb{R}}\\xspace' },
    a: { args: 0, body: '\\b' },
    b: { args: 0, body: '\\c' },
    c: { args: 0, body: 'leaf' },
    unused: { args: 0, body: 'never' },
  };

  // 0-arg macro with \xspace (space before word, no space before punctuation) and 1-arg macro expanding to \textbf.
  let seenMathMacros: Record<string, string> | undefined;
  const res = latexPassageToBlocks(
    '\\sys works, \\sys. Also \\hi\n{bold} over $\\R$.',
    {
      macros,
      checkMath: (tex, display, mathMacros) => {
        seenMathMacros = mathMacros;
        return temmlCheck(tex, display, mathMacros);
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.blocks[0].t, 'p');
  assert.equal(plainText(res.blocks[0].children), 'PaperTok works, PaperTok. Also bold over .');
  assert.ok(seenMathMacros);
  assert.equal(seenMathMacros['\\R'], '\\mathbb{R}');

  // Macro expanding to disallowed command -> unknown-cmd.
  const badExpansion = latexPassageToBlocks('Use \\bad now.', { macros });
  assert.equal(badExpansion.ok, false);
  assert.equal(badExpansion.reason, 'unknown-cmd');
  assert.equal(badExpansion.token, '\\unit');

  // Recursive macro -> macro-depth.
  const recursive = latexPassageToBlocks('\\loop', { macros });
  assert.equal(recursive.ok, false);
  assert.equal(recursive.reason, 'macro-depth');

  // Macro definitions after \begin{document} (in passage) are refused.
  const defInBody = latexPassageToBlocks('\\newcommand{\\foo}{bar}\\foo');
  assert.equal(defInBody.ok, false);
  assert.equal(defInBody.reason, 'unknown-cmd');
  assert.equal(defInBody.token, '\\newcommand');

  // Missing macro argument -> macro-arg-missing.
  const missingArg = latexPassageToBlocks('\\hi', { macros });
  assert.equal(missingArg.ok, false);
  assert.equal(missingArg.reason, 'macro-arg-missing');

  // usedPreambleMacros closes transitively a -> b -> c, excludes unused/comments/\\name, and bounds depth at 8.
  const used = usedPreambleMacros(['Start \\a % \\unused\nline\\\\unused\nend'], macros);
  assert.ok(used);
  assert.deepEqual(Object.keys(used).sort(), ['a', 'b', 'c']);
  assert.equal(Object.hasOwn(used, 'unused'), false);
});

test('usedPreambleMacros says when a bound leaves a macro the passage uses uncollected (R94b)', () => {
  const chain = (length: number, last = 'end') => {
    const names = Array.from({ length }, (_, n) => `a${String.fromCharCode(97 + n)}`);
    return { names, macros: Object.fromEntries(names.map((name, n) => [name, { args: 0, body: n + 1 < length ? `\\${names[n + 1]}` : last }])) };
  };
  // Eight levels below the passage's own: nine names, all kept.
  const nine = chain(9);
  assert.deepEqual(Object.keys(usedPreambleMacros(['\\aa'], nine.macros) ?? {}).sort(), nine.names);
  // A tenth is past the bound: nothing is returned rather than a set without it.
  assert.equal(usedPreambleMacros(['\\aa'], chain(10).macros), null);
  assert.equal(usedPreambleMacros(['\\aa'], chain(12).macros), null);
  // A ninth step that only reaches a name the paper does not define is complete.
  assert.deepEqual(Object.keys(usedPreambleMacros(['\\aa'], chain(9, '\\mathbf{x}').macros) ?? {}).length, 9);
  // 1,024 names are kept; a 1,025th the passage uses is not dropped silently.
  const many = Array.from({ length: 1024 }, (_, n) => `m${n.toString(26).replace(/\d/g, digit => String.fromCharCode(113 + Number(digit)))}`);
  const table = Object.fromEntries(many.map(name => [name, { args: 0, body: 'a' }]));
  const source = many.map(name => `\\${name}`).join(' ');
  assert.equal(Object.keys(usedPreambleMacros([source], table) ?? {}).length, 1024);
  assert.equal(usedPreambleMacros([`${source} \\textsl{hello}`], { ...table, textsl: { args: 1, body: 'REPLACED #1' } }), null);
});

test('a starred reference command is refused: the PDF prints ?? and the label', () => {
  const labels = { [labelKey('eqref', 'e1')]: { target: 'S1.E1', text: '1' }, [labelKey('ref', 's1')]: { target: 'S1', text: '1' } };
  assert.deepEqual(latexPassageToBlocks('See \\eqref*{e1}.', { labels }), { ok: false, reason: 'unknown-cmd', token: '\\eqref*' });
  for (const name of ['ref', 'autoref', 'cref', 'Cref']) {
    assert.deepEqual(latexPassageToBlocks(`See \\${name}*{s1}.`, { labels }), { ok: false, reason: 'unknown-cmd', token: `\\${name}*` }, name);
  }
  assert.deepEqual(latexPassageToBlocks('See \\eqref{e1}.', { labels }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'See (' }, { t: 'ref', target: 'S1.E1', children: [{ t: 'text', text: '1' }] }, { t: 'text', text: ').' }] }],
    notes: [],
  });
});

test('mathMacrosFrom removes only the command \\xspace and counts no escaped hash as a parameter', () => {
  // `\\xspace` is a line break and the letters xspace.
  assert.deepEqual(mathMacrosFrom({ xs: { args: 0, body: 'a \\\\xspace b' }, sp: { args: 0, body: 'a\\xspace' } }), { '\\xs': 'a \\\\xspace b', '\\sp': 'a' });
  // `\#` prints a hash: a body `\#1` uses no argument, so a one-argument macro is left out.
  assert.deepEqual(mathMacrosFrom({ bad: { args: 1, body: '\\#1' } }), {});
  // In TeX `\##1` is the hash `\#` followed by the parameter `#1`.
  assert.deepEqual(mathMacrosFrom({ hashed: { args: 1, body: '\\##1' } }), { '\\hashed': '\\##1' });
});

test('refuses every first-delivery exclusion and enforces input size bounds', () => {
  const excludedEnvs = [
    '\\begin{theorem}A\\end{theorem}',
    '\\begin{proof}A\\end{proof}',
    '\\begin{eqnarray}a &= b\\end{eqnarray}',
    '\\begin{subequations}\\begin{equation}a=b\\end{equation}\\end{subequations}',
    '\\begin{figure}A\\end{figure}',
    '\\begin{table}A\\end{table}',
  ];
  for (const tex of excludedEnvs) {
    const res = latexPassageToBlocks(tex);
    assert.equal(res.ok, false, tex);
    assert.equal(res.reason, 'unknown-env', tex);
  }

  const excludedCmds = [
    '\\unit[2]{bits}',
    '\\pageref{s1}',
    '\\mbox{outside math}',
  ];
  for (const tex of excludedCmds) {
    const res = latexPassageToBlocks(tex);
    assert.equal(res.ok, false, tex);
    assert.equal(res.reason, 'unknown-cmd', tex);
  }

  // Input > 400,000 UTF-8 bytes -> input-too-large.
  const tooLargeAscii = latexPassageToBlocks('a'.repeat(400_001));
  assert.equal(tooLargeAscii.ok, false);
  assert.equal(tooLargeAscii.reason, 'input-too-large');

  // Multi-byte UTF-8 input under 400k code units but over 400k bytes -> input-too-large.
  const tooLargeUtf8 = latexPassageToBlocks('é'.repeat(200_001));
  assert.equal(tooLargeUtf8.ok, false);
  assert.equal(tooLargeUtf8.reason, 'input-too-large');

  // Prototype pollution keys do not resolve in citations, labels or macros.
  const protoCite = latexPassageToBlocks('\\cite{__proto__}', { citations: {} });
  assert.equal(protoCite.ok, false);
  assert.equal(protoCite.reason, 'unresolved-cite');

  const protoMacro = latexPassageToBlocks('\\toString', { macros: {} });
  assert.equal(protoMacro.ok, false);
  assert.equal(protoMacro.reason, 'unknown-cmd');
});

test('refuses truncated, malformed and deeply nested untrusted inputs without throwing', () => {
  const cases: Array<{ input: string; reason: string; context?: Parameters<typeof latexPassageToBlocks>[1] }> = [
    { input: '{unclosed group', reason: 'unclosed-group' },
    { input: '\\textbf{unclosed', reason: 'unclosed-group' },
    { input: 'stray } brace', reason: 'stray-brace' },
    { input: 'trailing \\', reason: 'dangling-backslash' },
    { input: '\\begin{itemize}\\item no end', reason: 'unclosed-env' },
    { input: '\\end{itemize}', reason: 'stray-end-env' },
    { input: '\\begin no brace', reason: 'bad-begin' },
    { input: '\\label no brace', reason: 'bad-label' },
    { input: '$unclosed inline', reason: 'unclosed-math' },
    { input: '$$unclosed display', reason: 'unclosed-math' },
    { input: '\\(unclosed paren', reason: 'unclosed-math' },
    { input: '\\[unclosed bracket', reason: 'unclosed-math' },
    { input: '\\cite[unclosed opt{a}', reason: 'unclosed-opt' },
    { input: 'line\\\\[5pt', reason: 'unclosed-opt' },
    { input: '\\?', reason: 'unknown-symbol-cmd' },
    { input: '\\self', reason: 'macro-depth', context: { macros: { self: { args: 0, body: '\\self' } } } },
    { input: `${'{'.repeat(40)}deep${'}'.repeat(40)}`, reason: 'nesting-depth' },
    { input: '\\textbf{a\\par b}', reason: 'block-in-inline' },
    { input: '\\emph{a\n\nb}', reason: 'block-in-inline' },
  ];

  for (const { input, reason, context } of cases) {
    let res: ReturnType<typeof latexPassageToBlocks>;
    try {
      res = latexPassageToBlocks(input, context);
    } catch (err) {
      assert.fail(`Threw on malformed input ${JSON.stringify(input)}: ${String(err)}`);
    }
    assert.equal(res.ok, false, input);
    assert.equal(res.reason, reason, input);
  }
});

test('strips comments respecting escaped percent and line breaks, and converts breaks, fonts, switches, symbols and labels', () => {
  const input = [
    '50\\% real % ignored comment',
    'Line 1\\\\% comment after break',
    'Line 2\\\\*[4pt]Line 3\\label{sec:anchor}',
    '\\emph{e} \\textit{i} \\textsl{s} \\textbf{b} \\texttt{c} \\textsuperscript{2} \\textsubscript{0} \\textrm{r} \\textup{u} \\textnormal{n} \\textmd{m}',
    '{\\em e2} {\\it i2} {\\itshape i3} {\\sl s2} {\\slshape s3} {\\bf b2} {\\bfseries b3} {\\tt c2} {\\ttfamily c3} {\\rm r2} {\\rmfamily r3} {\\upshape u2} {\\normalfont n2} {\\mdseries m2} {plain}',
    '\\% \\& \\$ \\_ \\# \\{ \\} \\, \\: \\; \\> \\ \\! \\/ \\-',
    '\\quad\\qquad\\enspace\\thinspace\\space\\ldots\\dots\\textellipsis\\textemdash\\textendash\\textquotedblleft\\textquotedblright\\textquoteleft\\textquoteright\\textbackslash\\textasciitilde\\textasciicircum\\textbar\\textless\\textgreater\\S\\P\\dag\\ddag\\copyright\\pounds\\textbullet\\textdegree\\textregistered\\texttrademark',
  ].join('\n');

  const res = latexPassageToBlocks(input);
  assert.equal(res.ok, true);
  assert.equal(res.blocks.length, 1);
  assert.equal(res.blocks[0].t, 'p');

  const breaks = res.blocks[0].children.filter(c => c.t === 'break');
  assert.equal(breaks.length, 2);

  const text = plainText(res.blocks[0].children);
  assert.ok(text.includes('50% real'));
  assert.ok(!text.includes('ignored comment'));
  assert.ok(!text.includes('sec:anchor'));
  assert.ok(text.includes('…—–“”‘’\\~^|<>§¶†‡©£•°®™'));
  assert.ok(text.includes('% & $ _ # { }'));
});

test('enforces macro expansion limits, propagates math-declined, and builds mathMacrosFrom safely', () => {
  // Macro expansion count limit (> 4096) -> macro-expansions.
  const many = latexPassageToBlocks('\\x '.repeat(4_097), {
    macros: { x: { args: 0, body: 'a' } },
  });
  assert.equal(many.ok, false);
  assert.equal(many.reason, 'macro-expansions');

  // Expanded character limit (> 1,000,000) -> macro-expansions in just 2 expansions (independent of expansion count).
  const chunk = 'x'.repeat(15_000);
  const charBlowup = latexPassageToBlocks(`\\ten{\\ten{${chunk}}}`, {
    macros: { ten: { args: 1, body: '#1#1#1#1#1#1#1#1#1#1' } },
  });
  assert.equal(charBlowup.ok, false);
  assert.equal(charBlowup.reason, 'macro-expansions');

  // Deeply nested macro expansion blowup also refuses with macro-expansions.
  const blowup = latexPassageToBlocks('\\dup{\\dup{\\dup{\\dup{\\dup{\\dup{\\dup{0123456789}}}}}}}', {
    macros: { dup: { args: 1, body: '#1#1#1#1#1#1#1#1#1#1' } },
  });
  assert.equal(blowup.ok, false);
  assert.equal(blowup.reason, 'macro-expansions');

  // math-declined from checkMath propagates cleanly.
  const declined = latexPassageToBlocks('$x$', {
    checkMath: () => ({ ok: false, reason: 'math-declined', token: 'tml-ref/id' }),
  });
  assert.equal(declined.ok, false);
  assert.equal(declined.reason, 'math-declined');

  // mathMacrosFrom drops @-containing bodies, strips \xspace, and unwraps only outer \ensuremath{...}.
  const mathMacros = mathMacrosFrom({
    R: { args: 0, body: '\\ensuremath{\\mathbb{R}}\\xspace' },
    internal: { args: 0, body: '\\foo@bar' },
    two: { args: 0, body: '\\ensuremath{a} + \\ensuremath{b}' },
  });
  assert.deepEqual(mathMacros, {
    '\\R': '\\mathbb{R}',
    '\\two': '\\ensuremath{a} + \\ensuremath{b}',
  });
});

test('Critical 1: follows TeX comment line joining, strips comments in macro bodies, and refuses raw special URL characters', () => {
  // TeX `%` eats EOL and leading spaces/tabs on the next line.
  const joinWord = latexPassageToBlocks('hel%\nlo');
  assert.deepEqual(joinWord, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'hello' }] }],
    notes: [],
  });

  const joinIndented = latexPassageToBlocks('hel%\n   lo');
  assert.deepEqual(joinIndented, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'hello' }] }],
    notes: [],
  });

  const beforeFootnote = latexPassageToBlocks('word%\n\\footnote{hi}', {
    footnotes: [{ id: 'f1', label: '1' }],
  });
  assert.deepEqual(beforeFootnote, {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'word' },
          { t: 'sup', children: [{ t: 'ref', target: 'f1', children: [{ t: 'text', text: '1' }] }] },
        ],
      },
    ],
    notes: [{ id: 'f1', label: '1', content: [{ t: 'text', text: 'hi' }] }],
  });

  // `%` eats its own line end; the blank line after it still ends the paragraph (ruling R63).
  const paragraphsAfterComment = latexPassageToBlocks('foo%\n\nbar');
  assert.deepEqual(paragraphsAfterComment, {
    ok: true,
    blocks: [
      { t: 'p', children: [{ t: 'text', text: 'foo' }] },
      { t: 'p', children: [{ t: 'text', text: 'bar' }] },
    ],
    notes: [],
  });

  // A control word before `%` stays separate from letters on the next line.
  const separatedMathCmd = latexPassageToBlocks('$\\alpha%\nbeta$', { checkMath: temmlCheck });
  assert.deepEqual(separatedMathCmd, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'math', mathml: '', tex: '\\alpha beta' }] }],
    notes: [],
  });

  const separatedTextCmd = latexPassageToBlocks('\\S%\nbeta');
  assert.deepEqual(separatedTextCmd, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '§beta' }] }],
    notes: [],
  });

  // Comment-only line disappears without fabricating a paragraph break; `\%` and `\\%` work.
  const commentOnlyLine = latexPassageToBlocks('foo\n   % comment-only line\nbar');
  assert.deepEqual(commentOnlyLine, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'foo bar' }] }],
    notes: [],
  });

  const escapedAndBreak = latexPassageToBlocks('50\\% ok\\\\% comment\nnext');
  assert.deepEqual(escapedAndBreak, {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: '50% ok' },
          { t: 'break' },
          { t: 'text', text: 'next' },
        ],
      },
    ],
    notes: [],
  });

  // Macro bodies strip `%` comments before expansion (0-arg `\m` swallows the space before `B`, per TeX).
  const macroComment = latexPassageToBlocks('A \\m B', {
    macros: { m: { args: 0, body: 'foo%secret\nbar' } },
  });
  assert.deepEqual(macroComment, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'A foobarB' }] }],
    notes: [],
  });

  const macroCommentEmptyGroup = latexPassageToBlocks('A \\m{} B', {
    macros: { m: { args: 0, body: 'foo%secret\nbar' } },
  });
  assert.deepEqual(macroCommentEmptyGroup, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'A foobar B' }] }],
    notes: [],
  });

  // Raw URLs containing `%`, `\`, `#`, `~`, `^`, `{`, `}`, space, tab or line end refuse with `unsafe-url`.
  const badUrls: Array<[input: string, token: string]> = [
    ['\\url{https://example.org/a%20b\n}', 'https://example.org/a%20b\n'],
    ['\\href{https://example.org/a%20b\n}{click}', 'https://example.org/a%20b\n'],
    ['\\url{https://example.org/a%20b}', 'https://example.org/a%20b'],
    ['\\href{https://example.org/a\\_b}{click}', 'https://example.org/a\\_b'],
    ['\\url{https://example.org/a\\_b}', 'https://example.org/a\\_b'],
    ['\\href{https://example.org/a\\%20b}{click}', 'https://example.org/a\\%20b'],
    ['\\href{https://example.org/a\\#frag}{click}', 'https://example.org/a\\#frag'],
    ['\\href{https://example.org/\\~user}{click}', 'https://example.org/\\~user'],
    ['\\url{https://example.org/~user}', 'https://example.org/~user'],
    ['\\url{https://example.org/a#frag}', 'https://example.org/a#frag'],
    ['\\url{https://example.org/a^b}', 'https://example.org/a^b'],
    ['\\url{https://example.org/{a}}', 'https://example.org/{a}'],
    ['\\url{https://example.org/a b}', 'https://example.org/a b'],
    ['\\url{https://example.org/a\tb}', 'https://example.org/a\tb'],
    ['\\url{https://example.org/a\nb}', 'https://example.org/a\nb'],
  ];
  for (const [input, token] of badUrls) {
    assert.deepEqual(latexPassageToBlocks(input), { ok: false, reason: 'unsafe-url', token }, input);
  }
});

test('Critical 2: preamble macros take precedence over built-ins and opaque commands refuse up front', () => {
  const shadowS = latexPassageToBlocks('In \\S, we show', {
    macros: { S: { args: 0, body: 'System' } },
  });
  assert.deepEqual(shadowS, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'In System, we show' }] }],
    notes: [],
  });

  const shadowO = latexPassageToBlocks('Runs in \\O time', {
    macros: { O: { args: 0, body: '\\ensuremath{\\mathcal{O}}' } },
    checkMath: temmlCheck,
  });
  assert.deepEqual(shadowO, {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'Runs in ' },
          { t: 'math', mathml: '', tex: '\\mathcal{O}' },
          { t: 'text', text: 'time' },
        ],
      },
    ],
    notes: [],
  });

  const shadowD = latexPassageToBlocks('See \\d x', {
    macros: { d: { args: 0, body: 'dist' } },
  });
  assert.deepEqual(shadowD, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'See distx' }] }],
    notes: [],
  });

  const shadowEmph = latexPassageToBlocks('\\emph{hi}', {
    macros: { emph: { args: 1, body: '\\textbf{#1}' } },
  });
  assert.deepEqual(shadowEmph, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'strong', children: [{ t: 'text', text: 'hi' }] }] }],
    notes: [],
  });

  // Opaque commands refuse up front in text, math, command arguments, and transitively via macro bodies.
  const opaqueDetail = 'defined by the paper in a form the app cannot read';
  assert.deepEqual(
    latexPassageToBlocks('Use \\foo now', { opaque: ['foo'] }),
    { ok: false, reason: 'unknown-cmd', token: '\\foo', detail: opaqueDetail },
  );
  assert.deepEqual(
    latexPassageToBlocks('$\\P(x)$', { opaque: ['P'], checkMath: temmlCheck }),
    { ok: false, reason: 'unknown-cmd', token: '\\P', detail: opaqueDetail },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\textbf{\\foo}', { opaque: ['foo'] }),
    { ok: false, reason: 'unknown-cmd', token: '\\foo', detail: opaqueDetail },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\m', {
      macros: {
        m: { args: 0, body: '\\n' },
        n: { args: 0, body: 'x \\secret' },
      },
      opaque: ['secret'],
    }),
    { ok: false, reason: 'unknown-cmd', token: '\\secret', detail: opaqueDetail },
  );

  // Whole control-word matching (`\P` does not match `\Pr`), comments ignored, unused macros ignored.
  const prOk = latexPassageToBlocks('$\\Pr(x)$', { opaque: ['P'], checkMath: temmlCheck });
  assert.deepEqual(prOk, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'math', mathml: '', tex: '\\Pr(x)' }] }],
    notes: [],
  });

  const commentedOpaque = latexPassageToBlocks('% \\foo\nHello', { opaque: ['foo'] });
  assert.deepEqual(commentedOpaque, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'Hello' }] }],
    notes: [],
  });

  const unusedMacroOpaque = latexPassageToBlocks('Hello', {
    macros: { unused: { args: 0, body: '\\foo' } },
    opaque: ['foo'],
  });
  assert.deepEqual(unusedMacroOpaque, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'Hello' }] }],
    notes: [],
  });
});

test('Critical 3: converts 400 KB whitespace-heavy prose accurately in linear time', () => {
  const cases: Array<{ name: string; input: string; expectedLen: number; start: string; end: string }> = [
    { name: 'a space x 200k', input: 'a '.repeat(200_000), expectedLen: 399_999, start: 'a a a', end: 'a a a' },
    { name: 'a space newline x 133k', input: 'a \n'.repeat(133_000), expectedLen: 265_999, start: 'a a a', end: 'a a a' },
    { name: 'a newline b x 133k', input: 'a\nb'.repeat(133_000), expectedLen: 399_000, start: 'a ba b', end: 'ba b' },
    { name: 'word space x 80k', input: 'word '.repeat(80_000), expectedLen: 399_999, start: 'word word', end: 'word word' },
    { name: 'a x 400k', input: 'a'.repeat(400_000), expectedLen: 400_000, start: 'aaaaa', end: 'aaaaa' },
  ];

  for (const { name, input, expectedLen, start, end } of cases) {
    const res = latexPassageToBlocks(input);
    assert.equal(res.ok, true, name);
    assert.equal(res.blocks.length, 1, name);
    assert.equal(res.blocks[0].t, 'p', name);
    const text = plainText(res.blocks[0].children);
    assert.equal(text.length, expectedLen, name);
    assert.ok(text.startsWith(start), name);
    assert.ok(text.endsWith(end), name);
  }
});

test('Important 4: converts Spanish punctuation ligatures and refuses unescaped text specials', () => {
  const ligatures = latexPassageToBlocks('?`Hola! !`Mundo!');
  assert.deepEqual(ligatures, {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '¿Hola! ¡Mundo!' }] }],
    notes: [],
  });

  const specials: Array<[string, string]> = [
    ['a^2', '^'],
    ['foo_bar', '_'],
    ['a < b', '<'],
    ['b > c', '>'],
    ['c | d', '|'],
  ];
  for (const [input, token] of specials) {
    assert.deepEqual(
      latexPassageToBlocks(input),
      { ok: false, reason: 'unescaped-special', token },
      input,
    );
  }
});

test('Important 5: handles control-word newlines, font-switch whitespace, xspace rules and expansion space collapsing', () => {
  assert.deepEqual(latexPassageToBlocks('Stra\\ss\ne'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'Straße' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\S\n3'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '§3' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\m\nbar', { macros: { m: { args: 0, body: 'foo' } } }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'foobar' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\S\n\nNext'), {
    ok: true,
    blocks: [
      { t: 'p', children: [{ t: 'text', text: '§' }] },
      { t: 'p', children: [{ t: 'text', text: 'Next' }] },
    ],
    notes: [],
  });

  // Font switches preserve leading spaces before the switch and swallow trailing control-word newlines.
  assert.deepEqual(latexPassageToBlocks('foo{ \\bf bar}'), {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'foo ' },
          { t: 'strong', children: [{ t: 'text', text: 'bar' }] },
        ],
      },
    ],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('foo{\\bf\nbar}baz'), {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'foo' },
          { t: 'strong', children: [{ t: 'text', text: 'bar' }] },
          { t: 'text', text: 'baz' },
        ],
      },
    ],
    notes: [],
  });

  // \xspace suppression rules.
  const sysMacros: Record<string, PreambleMacro> = { sys: { args: 0, body: 'PaperTok\\xspace' } };
  assert.deepEqual(
    latexPassageToBlocks('\\sys\\footnote{n}', {
      macros: sysMacros,
      footnotes: [{ id: 'f1', label: '1' }],
    }),
    {
      ok: true,
      blocks: [
        {
          t: 'p',
          children: [
            { t: 'text', text: 'PaperTok' },
            { t: 'sup', children: [{ t: 'ref', target: 'f1', children: [{ t: 'text', text: '1' }] }] },
          ],
        },
      ],
      notes: [{ id: 'f1', label: '1', content: [{ t: 'text', text: 'n' }] }],
    },
  );
  assert.deepEqual(latexPassageToBlocks('\\sys/b', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTok/b' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys{}w', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTokw' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys\n.', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTok.' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys\\ b', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTok b' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys\\/b', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTokb' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys\\space b', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTok b' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\sys\nword', { macros: sysMacros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'PaperTok word' }] }],
    notes: [],
  });

  // Macro expansion output collapses spaces identically to direct text.
  assert.deepEqual(
    latexPassageToBlocks('a \\m b', { macros: { m: { args: 0, body: ' x ' } } }),
    {
      ok: true,
      blocks: [{ t: 'p', children: [{ t: 'text', text: 'a x b' }] }],
      notes: [],
    },
  );
});

test('Important 6: double-quote state persists across inline groups and resets at paragraph breaks', () => {
  assert.deepEqual(latexPassageToBlocks('``{quoted"} and later ``end"'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '“quoted” and later “end”' }] }],
    notes: [],
  });

  assert.deepEqual(latexPassageToBlocks('``{quoted"} and later "end"'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '“quoted” and later "end"' }] }],
    notes: [],
  });

  assert.deepEqual(latexPassageToBlocks('{``quoted}"'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: '“quoted”' }] }],
    notes: [],
  });

  assert.deepEqual(latexPassageToBlocks('``\\emph{quoted"} and "x"'), {
    ok: true,
    blocks: [
      {
        t: 'p',
        children: [
          { t: 'text', text: '“' },
          { t: 'em', children: [{ t: 'text', text: 'quoted”' }] },
          { t: 'text', text: ' and "x"' },
        ],
      },
    ],
    notes: [],
  });

  assert.deepEqual(latexPassageToBlocks('``open\n\nstill"'), {
    ok: true,
    blocks: [
      { t: 'p', children: [{ t: 'text', text: '“open' }] },
      { t: 'p', children: [{ t: 'text', text: 'still"' }] },
    ],
    notes: [],
  });
});

test('Important 7: refuses empty cite/ref slots, starred heading opts, non-dimension breaks, nested footnotes, blank lines in $$ and inline label/tag', () => {
  const citations = { a: { target: 'b1', text: '1' }, b: { target: 'b2', text: '2' } };
  const labels = { [labelKey('ref', 's1')]: { target: 'S1', text: '1' } };

  assert.deepEqual(
    latexPassageToBlocks('\\cite{a,,b}', { citations }),
    { ok: false, reason: 'empty-cite', token: '\\cite' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\cite{,a}', { citations }),
    { ok: false, reason: 'empty-cite', token: '\\cite' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\ref{s1,}', { labels }),
    { ok: false, reason: 'empty-ref', token: '\\ref' },
  );

  assert.deepEqual(
    latexPassageToBlocks('\\section*[short]{long}'),
    { ok: false, reason: 'bad-arg', token: '\\section*' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*[x]{y}'),
    { ok: false, reason: 'bad-arg', token: '\\paragraph*' },
  );

  assert.deepEqual(
    latexPassageToBlocks('Line 1 \\\\ [Note] Line 2'),
    { ok: false, reason: 'bad-arg', token: '\\\\' },
  );
  assert.deepEqual(
    latexPassageToBlocks('a\\\\[-0.5em]b\\\\[\\baselineskip]c\\\\[\\medskipamount]d'),
    {
      ok: true,
      blocks: [
        {
          t: 'p',
          children: [
            { t: 'text', text: 'a' },
            { t: 'break' },
            { t: 'text', text: 'b' },
            { t: 'break' },
            { t: 'text', text: 'c' },
            { t: 'break' },
            { t: 'text', text: 'd' },
          ],
        },
      ],
      notes: [],
    },
  );

  assert.deepEqual(
    latexPassageToBlocks('A\\footnote{Outer\\footnote{Inner}}', {
      footnotes: [{ id: 'f1', label: '1' }, { id: 'f2', label: '2' }],
    }),
    { ok: false, reason: 'footnote-count-mismatch', token: '\\footnote', detail: 'nested' },
  );

  assert.deepEqual(
    latexPassageToBlocks('$$x=1\n\ny=2$$', { checkMath: temmlCheck }),
    { ok: false, reason: 'unclosed-math', token: '$$' },
  );

  assert.deepEqual(
    latexPassageToBlocks('$x = 1 \\label{eq:1}$', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: '\\label' },
  );
  assert.deepEqual(
    latexPassageToBlocks('$x = 1 \\label{eq:1}$'),
    { ok: false, reason: 'math-render', token: '\\label' },
  );
  assert.deepEqual(
    latexPassageToBlocks('$x = 1 \\tag{1}$', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: '\\tag' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\(x = 1 \\label{e}\\)', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: '\\label' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\ensuremath{x \\tag*{a}}', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: '\\tag*' },
  );
});

test('Smaller findings: newline accents, non-precomposed dotless accents, headings in lists, nested emphasis, and empty or trailing-break align/gather', () => {
  assert.deepEqual(latexPassageToBlocks('\\c\nc'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'ç' }] }],
    notes: [],
  });

  assert.deepEqual(
    latexPassageToBlocks("\\'{\\j}"),
    { ok: false, reason: 'bad-accent', token: "\\'" },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\H{\\i}'),
    { ok: false, reason: 'bad-accent', token: '\\H' },
  );

  assert.deepEqual(
    latexPassageToBlocks('\\begin{itemize}\n\\item \\section*{Inside}\n\\end{itemize}'),
    { ok: false, reason: 'heading-in-inline', token: '\\section*' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{itemize}\n\\item \\paragraph{Lead} Body\n\\end{itemize}'),
    { ok: false, reason: 'heading-in-inline', token: '\\paragraph' },
  );

  assert.deepEqual(
    latexPassageToBlocks('\\emph{a \\emph{b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\emph', detail: 'nested emphasis' },
  );
  assert.deepEqual(
    latexPassageToBlocks('{\\em a {\\em b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\em', detail: 'nested emphasis' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\emph{a {\\it b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\it', detail: 'old-style font switch inside another font' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\textit{a \\textsl{b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\textsl', detail: 'nested emphasis' },
  );

  assert.deepEqual(
    latexPassageToBlocks('\\begin{align}\\end{align}', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: 'align' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{gather}\\end{gather}', { checkMath: temmlCheck }),
    { ok: false, reason: 'math-render', token: 'gather' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align}a &= b \\\\\n\\end{align}', {
      equations: [{ id: 'E1', label: '(1)' }],
      checkMath: temmlCheck,
    }),
    { ok: false, reason: 'multi-numbered-equation', token: 'align' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{gather}x = 1 \\\\\n\\end{gather}', {
      equations: [{ id: 'E1', label: '(1)' }],
      checkMath: temmlCheck,
    }),
    { ok: false, reason: 'multi-numbered-equation', token: 'gather' },
  );

  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}a &= b \\\\\n\\end{align*}', { checkMath: temmlCheck }),
    {
      ok: true,
      blocks: [{ t: 'equation', mathml: '', tex: '\\begin{aligned}\na &= b\n\\end{aligned}' }],
      notes: [],
    },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{gather*}a = b \\\\[4pt]\n\\end{gather*}', { checkMath: temmlCheck }),
    {
      ok: true,
      blocks: [{ t: 'equation', mathml: '', tex: '\\begin{gathered}\na = b\n\\end{gathered}' }],
      notes: [],
    },
  );
});

test('Fix 2, item 1: converts the re-review inputs with unclosed environment names and long control-space runs', () => {
  const controlSpaces = latexPassageToBlocks('x' + '\\ '.repeat(199_998) + 'y');
  assert.equal(controlSpaces.ok, true);
  assert.equal(controlSpaces.blocks.length, 1);
  assert.equal(controlSpaces.blocks[0].t, 'p');
  // A control space is not collapsed: each one prints a space.
  assert.deepEqual(controlSpaces.blocks[0].children, [{ t: 'text', text: 'x' + ' '.repeat(199_998) + 'y' }]);

  assert.deepEqual(
    latexPassageToBlocks('\\begin{align}' + '\\begin{'.repeat(57_138) + '\\end{align}'),
    { ok: false, reason: 'equation-count-mismatch', token: 'align' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{itemize}\\item ' + '\\end{'.repeat(60_000) + '\\end{itemize}'),
    { ok: false, reason: 'stray-end-env', token: '\\end' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{x}' + '\\begin{'.repeat(55_000)),
    { ok: false, reason: 'unclosed-env', token: 'x' },
  );
  // Found in the same sweep: the dimension after `\\` was matched with two adjacent `\s*`.
  assert.deepEqual(
    latexPassageToBlocks('a\\\\[' + ' '.repeat(199_000) + 'x]'),
    { ok: false, reason: 'bad-arg', token: '\\\\' },
  );
});

test('Fix 2, item 2: a \\xspace that ends a macro body looks past every enclosing call', () => {
  const macros = {
    A: { args: 0, body: '\\sys' },
    sys: { args: 0, body: 'PaperTok\\xspace' },
    E: { args: 0, body: '\\eg' },
    eg: { args: 0, body: '\\emph{e.g.}\\xspace' },
    G: { args: 0, body: '{\\sys}' },
  };
  const paragraph = (children: unknown[]) => ({ ok: true, blocks: [{ t: 'p', children }], notes: [] });

  assert.deepEqual(latexPassageToBlocks('\\A word', { macros }), paragraph([{ t: 'text', text: 'PaperTok word' }]));
  assert.deepEqual(latexPassageToBlocks('\\A.', { macros }), paragraph([{ t: 'text', text: 'PaperTok.' }]));
  assert.deepEqual(latexPassageToBlocks('\\A', { macros }), paragraph([{ t: 'text', text: 'PaperTok' }]));
  assert.deepEqual(latexPassageToBlocks('\\A{}w', { macros }), paragraph([{ t: 'text', text: 'PaperTokw' }]));
  assert.deepEqual(
    latexPassageToBlocks('see \\E the', { macros }),
    paragraph([{ t: 'text', text: 'see ' }, { t: 'em', children: [{ t: 'text', text: 'e.g.' }] }, { t: 'text', text: ' the' }]),
  );
  // Inside a group the `\xspace` sees the closing brace, whatever follows the call.
  assert.deepEqual(latexPassageToBlocks('\\G w', { macros }), paragraph([{ t: 'text', text: 'PaperTokw' }]));
});

test('Fix 2, item 3: a line break in text reads its star and optional argument across one line end', () => {
  assert.deepEqual(latexPassageToBlocks('a\\\\\n[2pt] b'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'a' }, { t: 'break' }, { t: 'text', text: ' b' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('a\\\\\n*[3mm]b'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'a' }, { t: 'break' }, { t: 'text', text: 'b' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('a\\\\\n[x] b'), { ok: false, reason: 'bad-arg', token: '\\\\' });
  assert.deepEqual(latexPassageToBlocks('a \\\\ \n [x] b'), { ok: false, reason: 'bad-arg', token: '\\\\' });
  // A blank line after the break still ends the paragraph.
  assert.deepEqual(latexPassageToBlocks('a\\\\\n\n[2pt] b'), {
    ok: true,
    blocks: [
      { t: 'p', children: [{ t: 'text', text: 'a' }, { t: 'break' }] },
      { t: 'p', children: [{ t: 'text', text: '[2pt] b' }] },
    ],
    notes: [],
  });
  // amsmath rows do not skip the line end: `[2pt]` starts the next row, which a formula engine may read otherwise.
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}\na \\\\\n[2pt] b\n\\end{align*}'),
    { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is a row in amsmath' },
  );
});

test('Fix 2, item 4: refuses \\label and \\tag that a macro brings into inline math', () => {
  const macros = {
    m: { args: 0, body: 'x\\label{a}' },
    t: { args: 0, body: 'y\\tag{2}' },
    d: { args: 0, body: '\\m' },
    n: { args: 0, body: 'z' },
  };
  assert.deepEqual(latexPassageToBlocks('$\\m$', { macros }), { ok: false, reason: 'math-render', token: '\\label' });
  assert.deepEqual(latexPassageToBlocks('$\\t$', { macros }), { ok: false, reason: 'math-render', token: '\\tag' });
  assert.deepEqual(latexPassageToBlocks('\\(\\d\\)', { macros }), { ok: false, reason: 'math-render', token: '\\label' });
  assert.deepEqual(latexPassageToBlocks('\\ensuremath{\\d}', { macros }), { ok: false, reason: 'math-render', token: '\\label' });
  assert.deepEqual(latexPassageToBlocks('$\\n$', { macros }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'math', mathml: '', tex: '\\n' }] }],
    notes: [],
  });
});

test('Fix 2, item 5: a comment followed by a blank line ends the paragraph', () => {
  const twoParagraphs = {
    ok: true,
    blocks: [
      { t: 'p', children: [{ t: 'text', text: 'foo' }] },
      { t: 'p', children: [{ t: 'text', text: 'bar' }] },
    ],
    notes: [],
  };
  assert.deepEqual(latexPassageToBlocks('foo%\n\nbar'), twoParagraphs);
  assert.deepEqual(latexPassageToBlocks('foo%\n   \nbar'), twoParagraphs);
  assert.deepEqual(latexPassageToBlocks('foo%\nbar'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'foobar' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('foo\n%c\nbar'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'foo bar' }] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('$a%c\n\nb$'), { ok: false, reason: 'unclosed-math', token: '$' });
  assert.deepEqual(latexPassageToBlocks('\\href{https://example.org}%\n\n{t}'), { ok: false, reason: 'bad-arg', token: '\\href' });
  // The same holds in a macro body: its blank line is a paragraph break, refused inside the call.
  assert.deepEqual(
    latexPassageToBlocks('A \\m B', { macros: { m: { args: 0, body: 'foo%\n\nbar' } } }),
    { ok: false, reason: 'block-in-inline', token: 'paragraph-break' },
  );
});

test('Fix 2, item 6: refuses blank lines in display math and upright commands inside emphasis', () => {
  assert.deepEqual(latexPassageToBlocks('\\[x\n\ny\\]'), { ok: false, reason: 'unclosed-math', token: '\\[' });
  assert.deepEqual(latexPassageToBlocks('\\(x\n  \ny\\)'), { ok: false, reason: 'unclosed-math', token: '\\(' });
  assert.deepEqual(
    latexPassageToBlocks('\\begin{equation}x\n\ny\\end{equation}'),
    { ok: false, reason: 'unclosed-math', token: 'equation' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}x\n\ny\\end{align*}'),
    { ok: false, reason: 'unclosed-math', token: 'align*' },
  );

  const upright = 'upright inside emphasis';
  assert.deepEqual(latexPassageToBlocks('\\emph{a\\textup{b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textup', detail: upright });
  assert.deepEqual(latexPassageToBlocks('\\emph{a \\textnormal{b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textnormal', detail: upright });
  assert.deepEqual(
    latexPassageToBlocks('\\emph{a {\\rm b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\rm', detail: 'old-style font switch inside another font' },
  );
  assert.deepEqual(latexPassageToBlocks('{\\em a {\\upshape b}}'), { ok: false, reason: 'unknown-cmd', token: '\\upshape', detail: upright });
  assert.deepEqual(latexPassageToBlocks('\\textit{a {\\normalfont b}}'), { ok: false, reason: 'unknown-cmd', token: '\\normalfont', detail: upright });
  // `\textrm` changes the family only, so the text stays italic.
  assert.deepEqual(latexPassageToBlocks('\\emph{a \\textrm{b}}'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'em', children: [{ t: 'text', text: 'a b' }] }] }],
    notes: [],
  });
});

test('Fix 2, item 7: reads the LaTeX the app writes for an explanation', () => {
  const author = 'Ada & Co';
  const convert = (markdown: string, title = 'Note') =>
    latexPassageToBlocks(versionBlock({ title, markdown, author, level: 0 }), { checkMath: temmlCheck });
  const text = (value: string) => ({ t: 'text', text: value });
  const opening = (title: string) => [
    { t: 'heading', level: 2, children: [text(title)] },
    { t: 'p', children: [{ t: 'em', children: [text('Written by Ada & Co in PaperTok. This text is not part of the published paper.')] }] },
  ];
  const converted = (title: string, rest: unknown[]) => ({ ok: true, blocks: [...opening(title), ...rest], notes: [] });

  assert.deepEqual(
    convert('Body.', 'Why «energy» & 50% of_it'),
    converted('Why “energy” & 50% of_it', [{ t: 'p', children: [text('Body.')] }]),
  );

  assert.deepEqual(
    convert('This explains **why** the bound *holds* for `n > 0` and $x_1 + x_2 = 1$.'),
    converted('Note', [{
      t: 'p',
      children: [
        text('This explains '),
        { t: 'strong', children: [text('why')] },
        text(' the bound '),
        { t: 'em', children: [text('holds')] },
        text(' for '),
        { t: 'code', children: [text('n > 0')] },
        text(' and '),
        { t: 'math', mathml: '', tex: 'x_1 + x_2 = 1' },
        text('.'),
      ],
    }]),
  );

  assert.deepEqual(
    convert('## Key idea\n\n- First step\n- Second step\n\n$$\nE = mc^2\n$$'),
    converted('Note', [
      { t: 'heading', level: 4, children: [text('Key idea')] },
      {
        t: 'list',
        ordered: false,
        items: [[text('First step')], [text('Second step')]],
        itemBlocks: [[{ t: 'p', children: [text('First step')] }], [{ t: 'p', children: [text('Second step')] }]],
      },
      { t: 'equation', mathml: '', tex: 'E = mc^2' },
    ]),
  );

  // Without hyperref a link is its text and its address in type.
  assert.deepEqual(
    convert('See [arXiv](https://arxiv.org/abs/1706.03762) and <https://example.org>.'),
    converted('Note', [{
      t: 'p',
      children: [
        text('See arXiv ('),
        { t: 'code', children: [text('https://arxiv.org/abs/1706.03762')] },
        text(') and '),
        { t: 'code', children: [text('https://example.org')] },
        text('.'),
      ],
    }]),
  );

  assert.deepEqual(
    convert('- Outer one\n  1. Inner one\n  2. Inner two\n- Outer two'),
    converted('Note', [{
      t: 'list',
      ordered: false,
      items: [[text('Outer one\nInner one\nInner two')], [text('Outer two')]],
      itemBlocks: [
        [
          { t: 'p', children: [text('Outer one')] },
          {
            t: 'list',
            ordered: true,
            items: [[text('Inner one')], [text('Inner two')]],
            itemBlocks: [[{ t: 'p', children: [text('Inner one')] }], [{ t: 'p', children: [text('Inner two')] }]],
          },
        ],
        [{ t: 'p', children: [text('Outer two')] }],
      ],
    }]),
  );

  // `---` becomes `\medskip`, alone in its paragraph: vertical space and nothing to read.
  assert.deepEqual(
    convert('Before.\n\n---\n\nAfter.'),
    converted('Note', [{ t: 'p', children: [text('Before.')] }, { t: 'p', children: [text('After.')] }]),
  );
  assert.deepEqual(latexPassageToBlocks('a \\medskip b'), { ok: false, reason: 'unknown-cmd', token: '\\medskip' });

  assert.deepEqual(
    convert('50% of α is © PaperTok.'),
    converted('Note', [{
      t: 'p',
      children: [text('50% of '), { t: 'math', mathml: '', tex: '\\alpha' }, text(' is © PaperTok.')],
    }]),
  );

  // Every character the text maps rewrite prints as that character, or as the curly quote that replaces it.
  assert.deepEqual(
    convert('\\ { } $ & # % _ ^ ~ < > | • © ® ™ \u00a0 « » „ ‹ ›'),
    converted('Note', [{ t: 'p', children: [text('\\ { } $ & # % _ ^ ~ < > | • © ® ™ \u00a0 “ ” “ ‘ ’')] }]),
  );
  const symbols = 'αβγδεζηθικλμµνξπρστυφχψωΓΔΘΛΞΠΣΦΨΩ≤≥≠≈±×÷→←↔⇒⇔∞∈∉∑∏√∂∇∝∼≡⊂⊆∪∩∀∃∫≪≫−∘⊗⊕∧∨¬∅➡⬅°·′';
  const symbolRun = convert([...symbols].join(' '));
  assert.equal(symbolRun.ok, true);
  const symbolInlines = symbolRun.blocks[2].t === 'p' ? symbolRun.blocks[2].children : [];
  const symbolTex = [
    '\\alpha', '\\beta', '\\gamma', '\\delta', '\\varepsilon', '\\zeta', '\\eta', '\\theta', '\\iota', '\\kappa', '\\lambda',
    '\\mu', '\\mu', '\\nu', '\\xi', '\\pi', '\\rho', '\\sigma', '\\tau', '\\upsilon', '\\phi', '\\chi', '\\psi', '\\omega',
    '\\Gamma', '\\Delta', '\\Theta', '\\Lambda', '\\Xi', '\\Pi', '\\Sigma', '\\Phi', '\\Psi', '\\Omega',
    '\\leq', '\\geq', '\\neq', '\\approx', '\\pm', '\\times', '\\div', '\\rightarrow', '\\leftarrow', '\\leftrightarrow',
    '\\Rightarrow', '\\Leftrightarrow', '\\infty', '\\in', '\\notin', '\\sum', '\\prod', '\\surd', '\\partial', '\\nabla',
    '\\propto', '\\sim', '\\equiv', '\\subset', '\\subseteq', '\\cup', '\\cap', '\\forall', '\\exists', '\\int', '\\ll',
    '\\gg', '-', '\\circ', '\\otimes', '\\oplus', '\\wedge', '\\vee', '\\neg', '\\emptyset', '\\rightarrow', '\\leftarrow',
    '^{\\circ}', '\\cdot', '\\prime',
  ];
  assert.deepEqual(
    symbolInlines,
    symbolTex.flatMap((tex, index) => [...(index ? [text(' ')] : []), { t: 'math', mathml: '', tex }]),
  );

  // Markdown the LaTeX does not read as Markdown: the blocks show what that LaTeX prints.
  assert.deepEqual(
    convert('***bold italic***'),
    converted('Note', [{ t: 'p', children: [{ t: 'strong', children: [text('*bold italic')] }, text('*')] }]),
  );
  assert.deepEqual(convert('_a_b_'), converted('Note', [{ t: 'p', children: [text('_a_b_')] }]));
  assert.deepEqual(
    convert('*a **b** c*'),
    converted('Note', [{ t: 'p', children: [{ t: 'em', children: [text('a *')] }, text('b** c*')] }]),
  );
  assert.deepEqual(convert('## Using C#'), converted('Note', [{ t: 'heading', level: 4, children: [text('Using C')] }]));
  assert.deepEqual(
    convert('$a$1 and $b$ here.'),
    converted('Note', [{
      t: 'p',
      children: [{ t: 'math', mathml: '', tex: 'a' }, text('1 and '), { t: 'math', mathml: '', tex: 'b' }, text(' here.')],
    }]),
  );
  // Typewriter fonts have no dash ligature: `--` in code prints two hyphens.
  assert.deepEqual(
    convert('Run `tool --flag` now.'),
    converted('Note', [{ t: 'p', children: [text('Run '), { t: 'code', children: [text('tool --flag')] }, text(' now.')] }]),
  );

  assert.deepEqual(convert('| a | b |\n| --- | --- |\n| 1 | 2 |'), { ok: false, reason: 'unknown-env', token: 'tabular' });
  assert.deepEqual(convert('> quoted'), { ok: false, reason: 'unknown-env', token: 'quote' });
  assert.deepEqual(convert('```\ncode\n```'), { ok: false, reason: 'unknown-env', token: 'verbatim' });
});

test('Fix 2b: a starred heading takes the next published heading when one remains, else it is new', () => {
  const headings = [{ id: 'Sx1', level: 2 }, { id: 'S1', label: '1', level: 2 }];
  assert.deepEqual(latexPassageToBlocks('\\section*{A}\n\n\\section{B}', { headings }), {
    ok: true,
    blocks: [
      { t: 'heading', level: 2, id: 'Sx1', children: [{ t: 'text', text: 'A' }] },
      { t: 'heading', level: 2, id: 'S1', label: '1', children: [{ t: 'text', text: 'B' }] },
    ],
    notes: [],
  });
  const added = { ok: true, blocks: [{ t: 'heading', level: 3, children: [{ t: 'text', text: 'Added' }] }], notes: [] };
  assert.deepEqual(latexPassageToBlocks('\\subsection*{Added}'), added);
  assert.deepEqual(latexPassageToBlocks('\\subsection*{Added}', { headings: [] }), added);
  assert.deepEqual(
    latexPassageToBlocks('\\subsection*{First}\n\n\\subsection*{Second}', { headings: [{ id: 'S1.SSx1', level: 3 }] }),
    {
      ok: true,
      blocks: [
        { t: 'heading', level: 3, id: 'S1.SSx1', children: [{ t: 'text', text: 'First' }] },
        { t: 'heading', level: 3, children: [{ t: 'text', text: 'Second' }] },
      ],
      notes: [],
    },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\section*{A}', { headings: [{ id: 'S1', label: '1', level: 2 }] }),
    { ok: false, reason: 'heading-count-mismatch', token: '\\section*' },
  );
});

test('Fix 3, item 1: a row break with an unclosed bracket in starred amsmath is refused at once, and a long item converts', () => {
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}' + '\\\\['.repeat(133_324) + '\\end{align*}'),
    { ok: false, reason: 'unclosed-opt', token: '\\\\' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\begin{gather*}' + '\\\\['.repeat(99_993) + '\\end{gather*}'),
    { ok: false, reason: 'unclosed-opt', token: '\\\\' },
  );
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a\\\\[b\\end{align*}'), { ok: false, reason: 'unclosed-opt', token: '\\\\' });

  const longItem = latexPassageToBlocks('\\begin{itemize}\\item ' + 'a\\\\'.repeat(100_000) + '\\end{itemize}');
  assert.equal(longItem.ok, true);
  const list = longItem.blocks[0];
  assert.equal(list.t, 'list');
  const expected = Array.from({ length: 100_000 }, () => [{ t: 'text', text: 'a' }, { t: 'break' }]).flat();
  assert.deepEqual(list.items, [expected]);
});

test('Fix 3, item 2: leaving the typewriter family inside it is refused, and a footnote starts in roman', () => {
  assert.deepEqual(latexPassageToBlocks('\\texttt{\\textrm{a--b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textrm', detail: 'roman inside typewriter' });
  assert.deepEqual(latexPassageToBlocks('\\texttt{\\textnormal{a--b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textnormal', detail: 'roman inside typewriter' });
  assert.deepEqual(
    latexPassageToBlocks('{\\tt a {\\rm b--c}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\rm', detail: 'old-style font switch inside another font' },
  );
  assert.deepEqual(latexPassageToBlocks("\\texttt{\\textrm{``a''}}"), { ok: false, reason: 'unknown-cmd', token: '\\textrm', detail: 'roman inside typewriter' });
  assert.deepEqual(latexPassageToBlocks("\\texttt{x\\footnote{a--b ``c''}}", { footnotes: [{ id: 'f1', label: '1' }] }), {
    ok: true,
    blocks: [{
      t: 'p',
      children: [{
        t: 'code',
        children: [
          { t: 'text', text: 'x' },
          { t: 'sup', children: [{ t: 'ref', target: 'f1', children: [{ t: 'text', text: '1' }] }] },
        ],
      }],
    }],
    notes: [{ id: 'f1', label: '1', content: [{ t: 'text', text: 'a–b “c”' }] }],
  });
});

test('Fix 3, item 3: refuses label, tag, nonumber and notag that a macro brings into display math', () => {
  const macros = {
    t: { args: 0, body: 'y\\tag{2}' },
    m: { args: 0, body: 'x\\label{a}' },
    n: { args: 1, body: '#1\\nonumber' },
    o: { args: 0, body: '\\p' },
    p: { args: 0, body: 'z\\notag' },
  };
  const equations = [{ id: 'E1', label: '1' }];
  assert.deepEqual(latexPassageToBlocks('\\begin{equation}\\t\\end{equation}', { macros, equations }), { ok: false, reason: 'math-render', token: '\\tag' });
  assert.deepEqual(latexPassageToBlocks('\\[\\m\\]', { macros }), { ok: false, reason: 'math-render', token: '\\label' });
  assert.deepEqual(latexPassageToBlocks('$$\\n{q}$$', { macros }), { ok: false, reason: 'math-render', token: '\\nonumber' });
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a \\\\ \\o\\end{align*}', { macros }), { ok: false, reason: 'math-render', token: '\\notag' });
  assert.deepEqual(latexPassageToBlocks('$\\o$', { macros }), { ok: false, reason: 'math-render', token: '\\notag' });
});

test('Fix 3, item 4: every sectioning command pairs with the next published heading, run-in forms included', () => {
  const runIn = (lead: string, rest: string) => ({ t: 'p', children: [{ t: 'strong', children: [{ t: 'text', text: lead }] }, { t: 'text', text: rest }] });
  // The run-in heading takes its own entry, so the next heading gets the right one.
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph{A} Text.\n\n\\subsection*{B}\n\nMore.', { headings: [{ id: 'P1', level: 5 }, { id: 'SSx1', level: 3 }] }),
    {
      ok: true,
      blocks: [runIn('A', ' Text.'), { t: 'heading', level: 3, id: 'SSx1', children: [{ t: 'text', text: 'B' }] }, { t: 'p', children: [{ t: 'text', text: 'More.' }] }],
      notes: [],
    },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph{A} Text.', { headings: [{ id: 'S1.P1', label: '1.1', level: 5 }] }),
    { ok: false, reason: 'heading-count-mismatch', token: '\\paragraph' },
  );
  assert.deepEqual(latexPassageToBlocks('\\paragraph{A} Text.'), { ok: false, reason: 'heading-count-mismatch', token: '\\paragraph' });
  assert.deepEqual(latexPassageToBlocks('\\paragraph*{A} Text.'), { ok: true, blocks: [runIn('A', ' Text.')], notes: [] });
  assert.deepEqual(
    latexPassageToBlocks('Text.', { headings: [{ id: 'Sx1', level: 2 }] }),
    { ok: false, reason: 'heading-count-mismatch', token: 'Sx1' },
  );
  assert.deepEqual(
    latexPassageToBlocks('Text.\n\n\\paragraph*{Tail}\n'),
    { ok: false, reason: 'heading-in-inline', token: '\\paragraph*', detail: 'run-in heading at the end' },
  );
});

test('Fix 3, item 4: a starred heading over a numbered published heading is refused', () => {
  assert.deepEqual(
    latexPassageToBlocks('\\section*{A}', { headings: [{ id: 'S1', label: '1', level: 2 }] }),
    { ok: false, reason: 'heading-count-mismatch', token: '\\section*' },
  );
});

test('Fix 3, item 5: a macro argument keeps a control word apart from the letters next to it', () => {
  const macros = { B: { args: 1, body: '#1dots' }, C: { args: 1, body: '\\l#1' }, A: { args: 0, body: '\\l' } };
  const paragraph = (value: string) => ({ ok: true, blocks: [{ t: 'p', children: [{ t: 'text', text: value }] }], notes: [] });
  assert.deepEqual(latexPassageToBlocks('\\B{\\l}', { macros }), paragraph('łdots'));
  assert.deepEqual(latexPassageToBlocks('\\C{dots}', { macros }), paragraph('łdots'));
  // A body is parsed apart from its caller, so its last control word never meets the caller's letters.
  assert.deepEqual(latexPassageToBlocks('\\A{}b', { macros }), paragraph('łb'));
});

test('Fix 3, item 6: refuses a medium series inside bold', () => {
  const detail = 'medium inside bold';
  assert.deepEqual(latexPassageToBlocks('\\textbf{a \\textnormal{b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textnormal', detail });
  assert.deepEqual(latexPassageToBlocks('\\textbf{a \\textmd{b}}'), { ok: false, reason: 'unknown-cmd', token: '\\textmd', detail });
  assert.deepEqual(
    latexPassageToBlocks('\\textbf{a {\\rm b}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\rm', detail: 'old-style font switch inside another font' },
  );
  assert.deepEqual(latexPassageToBlocks('{\\bf a {\\mdseries b}}'), { ok: false, reason: 'unknown-cmd', token: '\\mdseries', detail });
  assert.deepEqual(latexPassageToBlocks('{\\bfseries a {\\normalfont b}}'), { ok: false, reason: 'unknown-cmd', token: '\\normalfont', detail });
  assert.deepEqual(latexPassageToBlocks('\\textbf{a \\textup{b}}'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'strong', children: [{ t: 'text', text: 'a b' }] }] }],
    notes: [],
  });
});

test('Fix 4, item 1: an old-style font switch inside emphasis, bold or typewriter is refused', () => {
  const refused = (token: string) => ({ ok: false, reason: 'unknown-cmd', token, detail: 'old-style font switch inside another font' });
  assert.deepEqual(latexPassageToBlocks('\\texttt{a {\\it b--c}}'), refused('\\it'));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a {\\bf b--c}}'), refused('\\bf'));
  assert.deepEqual(latexPassageToBlocks('{\\tt a {\\bf b--c}}'), refused('\\bf'));
  assert.deepEqual(latexPassageToBlocks("\\texttt{a {\\it ``b''}}"), refused('\\it'));
  assert.deepEqual(latexPassageToBlocks('\\textbf{a {\\it b}}'), refused('\\it'));
  assert.deepEqual(latexPassageToBlocks('\\textbf{a {\\sl b}}'), refused('\\sl'));
  assert.deepEqual(latexPassageToBlocks('\\textbf{a {\\tt b}}'), refused('\\tt'));
  assert.deepEqual(latexPassageToBlocks('\\emph{a {\\bf b}}'), refused('\\bf'));
  assert.deepEqual(latexPassageToBlocks('\\emph{a {\\tt b}}'), refused('\\tt'));
  // An earlier switch in the same group sets the font the later one meets.
  assert.deepEqual(latexPassageToBlocks('{\\bf a \\it b}'), refused('\\it'));
  assert.deepEqual(latexPassageToBlocks('{\\it a \\rm b}'), refused('\\rm'));
  const macros = { M: { args: 0, body: '{\\it b}' }, N: { args: 1, body: '\\textbf{a #1}' } };
  assert.deepEqual(latexPassageToBlocks('\\textbf{a \\M}', { macros }), refused('\\it'));
  assert.deepEqual(latexPassageToBlocks('\\N{\\sl b}', { macros }), refused('\\sl'));

  const text = (value: string) => ({ t: 'text', text: value });
  assert.deepEqual(latexPassageToBlocks('{\\it a} {\\bf b} {\\tt c--d}'), {
    ok: true,
    blocks: [{
      t: 'p',
      children: [
        { t: 'em', children: [text('a')] },
        text(' '),
        { t: 'strong', children: [text('b')] },
        text(' '),
        { t: 'code', children: [text('c--d')] },
      ],
    }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('{\\bf a} \\emph{b}'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'strong', children: [text('a')] }, text(' '), { t: 'em', children: [text('b')] }] }],
    notes: [],
  });
});

test('Fix 4, item 2: a run-in heading title is parsed as bold text', () => {
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{A \\textmd{b}} x'),
    { ok: false, reason: 'unknown-cmd', token: '\\textmd', detail: 'medium inside bold' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{A \\textnormal{b}} x'),
    { ok: false, reason: 'unknown-cmd', token: '\\textnormal', detail: 'medium inside bold' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{A {\\it b}} x'),
    { ok: false, reason: 'unknown-cmd', token: '\\it', detail: 'old-style font switch inside another font' },
  );
  assert.deepEqual(latexPassageToBlocks('\\paragraph*{A \\emph{b}} x'), {
    ok: true,
    blocks: [{
      t: 'p',
      children: [
        { t: 'strong', children: [{ t: 'text', text: 'A ' }, { t: 'em', children: [{ t: 'text', text: 'b' }] }] },
        { t: 'text', text: ' x' },
      ],
    }],
    notes: [],
  });
});

test('Fix 4, item 3: in amsmath rows a bracket after a blank is a row, never an optional argument', () => {
  const refused = { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is a row in amsmath' };
  const equation = (tex: string) => ({ ok: true, blocks: [{ t: 'equation', mathml: '', tex }], notes: [] });
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a\\\\ [2pt]\\end{align*}'), refused);
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a\\\\\n[2pt]\\end{align*}'), refused);
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a\\\\ [ 1.5em ]\\end{align*}'), refused);
  assert.deepEqual(latexPassageToBlocks('\\begin{multline*}a\\\\ [2pt] b\\end{multline*}'), refused);
  assert.deepEqual(latexPassageToBlocks('\\[\\begin{aligned}a\\\\ [2pt] b\\end{aligned}\\]'), refused);
  assert.deepEqual(latexPassageToBlocks('$\\begin{pmatrix}a\\\\ [2pt] b\\end{pmatrix}$'), refused);

  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}a\\\\\n[H, a] &= 0\\end{align*}', { checkMath: temmlCheck }),
    equation('\\begin{aligned}\na\\\\\n[H, a] &= 0\n\\end{aligned}'),
  );
  // The last row is printed, so the trailing-row strip keeps it.
  assert.deepEqual(latexPassageToBlocks('\\begin{gather*}a\\\\ [x]\\end{gather*}'), equation('\\begin{gathered}\na\\\\ [x]\n\\end{gathered}'));
  // Touching the `\\`, the bracket is its optional argument, as before.
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}a\\\\[2pt]\\end{align*}'), equation('\\begin{aligned}\na\n\\end{aligned}'));
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}a\\\\[2pt]\nb\\end{align*}'),
    equation('\\begin{aligned}\na\\\\[2pt]\nb\n\\end{aligned}'),
  );
  // Outside the amsmath environments nothing changes.
  assert.deepEqual(latexPassageToBlocks('\\[a\\\\ [2pt]\\]'), equation('a\\\\ [2pt]'));

  // A detached bracket that never closes is a row of its own, read in linear time.
  const rows = '\\\\ ['.repeat(99_993);
  assert.deepEqual(
    latexPassageToBlocks('\\begin{gather*}' + rows + '\\end{gather*}'),
    equation(`\\begin{gathered}\n${rows}\n\\end{gathered}`),
  );
});

test('Fix 4, item 4: the typewriter rule stays inside its group and argument and reaches a macro body', () => {
  const macros = { C: { args: 1, body: '\\texttt{#1}' }, D: { args: 0, body: 'x--y' } };
  const paragraph = (children: unknown[]) => ({ ok: true, blocks: [{ t: 'p', children }], notes: [] });
  const code = (value: string) => ({ t: 'code', children: [{ t: 'text', text: value }] });
  assert.deepEqual(latexPassageToBlocks('\\texttt{a} b--c'), paragraph([code('a'), { t: 'text', text: ' b–c' }]));
  assert.deepEqual(latexPassageToBlocks('\\C{a--b} c--d', { macros }), paragraph([code('a--b'), { t: 'text', text: ' c–d' }]));
  assert.deepEqual(latexPassageToBlocks('\\texttt{\\D}', { macros }), paragraph([code('x--y')]));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a}\\D', { macros }), paragraph([code('a'), { t: 'text', text: 'x–y' }]));
});

test('Fix 4, item 4: run-in headings without a usable entry and the token of an unnamed leftover entry', () => {
  assert.deepEqual(latexPassageToBlocks('\\subparagraph{A} x'), { ok: false, reason: 'heading-count-mismatch', token: '\\subparagraph' });
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{A} x', { headings: [{ id: 'S1.P1', label: '1.1', level: 5 }] }),
    { ok: false, reason: 'heading-count-mismatch', token: '\\paragraph*' },
  );
  assert.deepEqual(latexPassageToBlocks('Text.', { headings: [{ level: 2 }] }), { ok: false, reason: 'heading-count-mismatch', token: 'headings' });
});

test('Fix 4b: a roman or sans command inside typewriter text is refused', () => {
  const refused = (token: string) => ({ ok: false, reason: 'unknown-cmd', token, detail: 'roman inside typewriter' });
  assert.deepEqual(latexPassageToBlocks('\\texttt{a \\textrm{b--c}}'), refused('\\textrm'));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a \\textnormal{b}}'), refused('\\textnormal'));
  assert.deepEqual(latexPassageToBlocks('{\\tt a {\\rmfamily b}}'), refused('\\rmfamily'));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a {\\normalfont b}}'), refused('\\normalfont'));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a \\textsf{b}}'), refused('\\textsf'));
  assert.deepEqual(latexPassageToBlocks('\\texttt{a \\textrm{b {\\bf c}}}'), refused('\\textrm'));
  assert.deepEqual(latexPassageToBlocks('{\\ttfamily a \\sffamily b}'), refused('\\sffamily'));
  const macros = { C: { args: 1, body: '\\texttt{#1}' } };
  assert.deepEqual(latexPassageToBlocks('\\C{\\textrm{b}}', { macros }), refused('\\textrm'));
  // With bold also in force, the existing refusal comes first.
  assert.deepEqual(
    latexPassageToBlocks('\\textbf{\\texttt{a \\textnormal{b}}}'),
    { ok: false, reason: 'unknown-cmd', token: '\\textnormal', detail: 'medium inside bold' },
  );

  const text = (value: string) => ({ t: 'text', text: value });
  assert.deepEqual(latexPassageToBlocks('\\texttt{a--b} \\textrm{c--d}'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'code', children: [text('a--b')] }, text(' c–d')] }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('\\texttt{x\\footnote{a--b}} y--z', { footnotes: [{ id: 'f1', label: '1' }] }), {
    ok: true,
    blocks: [{
      t: 'p',
      children: [
        { t: 'code', children: [text('x'), { t: 'sup', children: [{ t: 'ref', target: 'f1', children: [text('1')] }] }] },
        text(' y–z'),
      ],
    }],
    notes: [{ id: 'f1', label: '1', content: [text('a–b')] }],
  });
});

test('Follow-up R81: refuses a starred row break in math and a detached dimension in any row environment', () => {
  const starred = { ok: false, reason: 'bad-arg', token: '\\\\*', detail: 'a starred row break' };
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}e\\\\* f\\end{align*}'), starred);
  assert.deepEqual(latexPassageToBlocks('\\begin{align*}e\\\\*[2pt] f\\end{align*}'), starred);
  assert.deepEqual(latexPassageToBlocks('$\\begin{pmatrix}a\\\\* b\\end{pmatrix}$'), starred);
  assert.deepEqual(
    latexPassageToBlocks('\\[\\begin{array}{c}a\\\\ [2pt] b\\end{array}\\]'),
    { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is spacing in array' },
  );
  assert.deepEqual(
    latexPassageToBlocks('$\\begin{subarray}{c}k\\\\ [2pt] l\\end{subarray}$'),
    { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is a row in amsmath' },
  );

  assert.deepEqual(latexPassageToBlocks('\\[\\begin{array}{c}a\\\\[2pt] b\\end{array}\\]'), {
    ok: true,
    blocks: [{ t: 'equation', mathml: '', tex: '\\begin{array}{c}a\\\\[2pt] b\\end{array}' }],
    notes: [],
  });
  assert.deepEqual(latexPassageToBlocks('a\\\\* b'), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'text', text: 'a' }, { t: 'break' }, { t: 'text', text: 'b' }] }],
    notes: [],
  });
});

test('Final fix wave R91: a formula macro whose body does not use exactly its declared arguments is left out', () => {
  const pair: PreambleMacro = { args: 2, body: '(#1)' };
  const hide: PreambleMacro = { args: 1, body: '' };
  // Temml marks the offending name by underlining each of its characters.
  const underlined = (name: string) => [...name].map(ch => `${ch}\u0332`).join('');
  assert.deepEqual(latexPassageToBlocks('Two $\\pair{a}{b}$.', { macros: { pair }, checkMath: temmlCheck }), {
    ok: false,
    reason: 'math-render',
    token: 'temml',
    detail: ` Unsupported function name: \\pair at position 1: \n${underlined('\\pair')}{a}{b}`,
  });
  assert.deepEqual(latexPassageToBlocks('$x\\hide{y}$', { macros: { hide }, checkMath: temmlCheck }), {
    ok: false,
    reason: 'math-render',
    token: 'temml',
    detail: ` Unsupported function name: \\hide at position 2: \nx${underlined('\\hide')}{y}`,
  });
  assert.deepEqual(
    mathMacrosFrom({
      pair,
      hide,
      plus: { args: 2, body: '#1+#2' },
      reals: { args: 0, body: '\\mathbb{R}' },
      hash: { args: 1, body: 'a##b#1' },
    }),
    { '\\plus': '#1+#2', '\\reals': '\\mathbb{R}', '\\hash': 'a##b#1' },
  );
  // `##` is a literal `#`, so it neither counts as a parameter nor hides one.
  assert.deepEqual(mathMacrosFrom({ lit: { args: 0, body: 'a##1' }, short: { args: 2, body: '##2#1' } }), { '\\lit': 'a##1' });
});

test('Final fix wave R92: any detached bracket after a row break the kernel owns refuses', () => {
  const spacing = { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is spacing in array' };
  assert.deepEqual(latexPassageToBlocks('\\[ \\begin{array}{c} a \\\\ [1,5pt] b \\end{array} \\]'), spacing);
  assert.deepEqual(latexPassageToBlocks('\\[ \\begin{array}{c} a \\\\ [2PT] b \\end{array} \\]'), spacing);
  assert.deepEqual(latexPassageToBlocks('\\[ \\begin{array}{c} a \\\\ [\\jot] b \\end{array} \\]'), spacing);
  assert.deepEqual(latexPassageToBlocks('\\[ \\begin{array}{c} a \\\\ [H, a] b \\end{array} \\]'), spacing);
  assert.deepEqual(latexPassageToBlocks('Then $\\begin{array}{c} a \\\\ [1,5pt] b \\end{array}$.'), spacing);

  assert.deepEqual(latexPassageToBlocks('\\[\\begin{array}{c} a \\\\[2pt] b \\end{array}\\]'), {
    ok: true,
    blocks: [{ t: 'equation', mathml: '', tex: '\\begin{array}{c} a \\\\[2pt] b \\end{array}' }],
    notes: [],
  });
  const alignRow = latexPassageToBlocks('\\begin{align*}a\\\\ [H, a] &= 0\\end{align*}');
  assert.equal(alignRow.ok, true);
  assert.deepEqual(alignRow.blocks, [{ t: 'equation', mathml: '', tex: '\\begin{aligned}\na\\\\ [H, a] &= 0\n\\end{aligned}' }]);
  assert.deepEqual(
    latexPassageToBlocks('\\begin{align*}a\\\\ [2pt]\\end{align*}'),
    { ok: false, reason: 'bad-arg', token: '\\\\', detail: 'a bracket after a blank is a row in amsmath' },
  );
});

test('Final fix wave R93: the starred form of a command the paper redefines refuses', () => {
  const paragraph: PreambleMacro = { args: 1, body: '\\noindent\\textbf{#1}' };
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{Why} x', { macros: { paragraph } }),
    { ok: false, reason: 'unknown-cmd', token: '\\paragraph*', detail: 'starred form of a command the paper redefines' },
  );
  assert.deepEqual(
    latexPassageToBlocks('\\section*{A}', { macros: { section: { args: 1, body: '\\textbf{#1}' } } }),
    { ok: false, reason: 'unknown-cmd', token: '\\section*', detail: 'starred form of a command the paper redefines' },
  );
  assert.deepEqual(latexPassageToBlocks('\\paragraph{Why} x', { macros: { paragraph } }), {
    ok: true,
    blocks: [{ t: 'p', children: [{ t: 'strong', children: [{ t: 'text', text: 'Why' }] }, { t: 'text', text: ' x' }] }],
    notes: [],
  });
  const builtIn = latexPassageToBlocks('\\paragraph*{Why} x');
  assert.equal(builtIn.ok, true);
  assert.deepEqual(
    latexPassageToBlocks('\\paragraph*{Why} x', { opaque: ['paragraph'] }),
    { ok: false, reason: 'unknown-cmd', token: '\\paragraph', detail: 'defined by the paper in a form the app cannot read' },
  );
});

test('small caps preserve mixed case and refuse ambiguous font changes', () => {
  const result = latexPassageToBlocks('Use \\textsc{MixedCase} here.');
  assert.ok(result.ok);
  assert.deepEqual(result.blocks, [{ t: 'p', children: [{ t: 'text', text: 'Use MixedCase here.' }] }]);
  for (const source of ['\\emph{\\textsc{word}}', '\\texttt{\\textsc{word}}', '\\textbf{\\textsc{word}}',
    '\\textsc*{word}', '\\textsc word', '\\textsc{\\unknown{word}}']) {
    assert.equal(latexPassageToBlocks(source).ok, false, source);
  }
  assert.equal(latexPassageToBlocks('\\textsc{word}', { opaque: ['textsc'] }).ok, false);
});

test('a literal internal link needs the published destination and printed text', () => {
  const labels = { 'hyperlink:result-1': { target: 'result-1', text: '3' } };
  assert.deepEqual(latexPassageToBlocks('\\hyperlink{result-1}{3}', { labels }), {
    ok: true, notes: [], blocks: [{ t: 'p', children: [{ t: 'ref', target: 'result-1', children: [{ t: 'text', text: '3' }] }] }],
  });
  for (const latex of ['\\hyperlink{result-2}{3}', '\\hyperlink{result-1}{4}', '\\hyperlink{result-1}{\\ref{x}}', '\\hyperlink{result-1}']) {
    assert.equal(latexPassageToBlocks(latex, { labels }).ok, false);
  }
  assert.equal(latexPassageToBlocks('\\hyperlink{result-1}{3}', { labels: { 'hyperlink:result-1': { target: 'other', text: '3' } } }).ok, false);
});

test('a forced line break prints a break and a permitted one prints nothing', () => {
  assert.deepEqual(latexPassageToBlocks('one\\newline two+\\allowbreak three'), {
    ok: true, notes: [], blocks: [{ t: 'p', children: [{ t: 'text', text: 'one' }, { t: 'break' }, { t: 'text', text: 'two+three' }] }],
  });
  for (const name of ['newline', 'allowbreak']) {
    assert.equal(latexPassageToBlocks('one\\' + name + '* two').ok, false);
    assert.equal(latexPassageToBlocks('one\\' + name + ' two', { opaque: [name] }).ok, false);
  }
});

test('a bold run-in heading may repeat its bold switch at the start', () => {
  assert.deepEqual(latexPassageToBlocks('\\paragraph*{\\bf Bold} text'), {
    ok: true, notes: [], blocks: [{ t: 'p', children: [{ t: 'strong', children: [{ t: 'text', text: 'Bold' }] }, { t: 'text', text: ' text' }] }],
  });
  assert.equal(latexPassageToBlocks('\\paragraph*{\\it Other} text').ok, false);
  assert.equal(latexPassageToBlocks('\\paragraph*{\\bf Bold} text', { opaque: ['bf'] }).ok, false);
});

test('\\texorpdfstring renders its TeX first argument and discards its PDF bookmark second argument', () => {
  const heading = latexPassageToBlocks(
    String.raw`\section{Current at \texorpdfstring{$\kappa \neq 0$}{k != 0}}`,
    { headings: [{ id: 'S1', label: '1', level: 2 }], checkMath: temmlCheck },
  );
  assert.equal(heading.ok, true);
  if (heading.ok) {
    assert.equal(heading.blocks.length, 1);
    assert.equal(heading.blocks[0].t, 'heading');
    if (heading.blocks[0].t === 'heading') {
      assert.equal(plainText(heading.blocks[0].children).startsWith('Current at '), true);
      assert.equal(heading.blocks[0].children.some(child => child.t === 'math' && child.tex === '\\kappa \\neq 0'), true);
    }
  }
  for (const bad of ['\\texorpdfstring{onlyone}', '\\texorpdfstring{a}{unclosed', '\\texorpdfstring*{a}{b}']) {
    assert.equal(latexPassageToBlocks(bad).ok, false, bad);
  }
  assert.equal(latexPassageToBlocks('\\texorpdfstring{a}{b}', { opaque: ['texorpdfstring'] }).ok, false);
});

test('vertical skips and \\appendix are accepted in vertical mode and refused inline', () => {
  for (const skip of ['\\smallskip', '\\medskip', '\\bigskip']) {
    const res = latexPassageToBlocks(`${skip}\n\\noindent Next paragraph.`);
    assert.deepEqual(res, { ok: true, notes: [], blocks: [{ t: 'p', children: [{ t: 'text', text: 'Next paragraph.' }] }] });
    assert.equal(latexPassageToBlocks(`Before ${skip} after.`).ok, false);
    assert.equal(latexPassageToBlocks(`\\paragraph*{Lead} ${skip} after.`).ok, false);
  }
  for (const cmd of ['\\appendix', '\\appendix*']) {
    const res = latexPassageToBlocks(`${cmd}\n\\section{Proofs}`, { headings: [{ id: 'A', label: 'A', level: 2 }] });
    assert.deepEqual(res, {
      ok: true,
      notes: [],
      blocks: [{ t: 'heading', id: 'A', label: 'A', level: 2, children: [{ t: 'text', text: 'Proofs' }] }],
    });
    assert.equal(latexPassageToBlocks(`Before ${cmd} after.`).ok, false);
    assert.equal(latexPassageToBlocks(`\\begin{itemize}\\item ${cmd} item\\end{itemize}`).ok, false);
    assert.equal(latexPassageToBlocks(`${cmd}\n\\section{Proofs}`, { opaque: ['appendix'], headings: [{ label: 'A', level: 2 }] }).ok, false);
  }
});

test('mathMacrosFrom normalizes \\mbox to \\text unless the paper redefines \\mbox', () => {
  const macros: Record<string, PreambleMacro> = {
    sgn: { args: 0, body: '\\mbox{sgn}' },
  };
  assert.equal(mathMacrosFrom(macros)['\\sgn'], '\\text{sgn}');
  const res = latexPassageToBlocks('$\\sgn(x)$', { macros, checkMath: temmlCheck });
  assert.equal(res.ok, true);
  assert.equal(mathMacrosFrom({ ...macros, mbox: { args: 1, body: '\\mathrm{#1}' } })['\\sgn'], '\\mbox{sgn}');
});
