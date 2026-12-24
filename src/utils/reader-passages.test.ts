import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom/worker';
import type { Block, FullText, Inline } from './full-text.ts';
import { lettersOf } from '../components/pdf/agent-passage.ts';
import { blockInlines, bodyPassage, parseArxivHtml, plainText } from './full-text.ts';
import { latexLetters } from './latex-letters.ts';
import { rewriteUnitLayout } from './passage-unit-layout.ts';
import type { MathCheck } from './latex-passage-blocks.ts';
import type { ReaderVersion } from './reader-version.ts';
import type { PassageChange, PassageOperation, PassageRefusal, PlanPassagesBy } from './reader-passages.ts';
import { composeFullText, passageCounts, planPassages, planPassageUnits } from './reader-passages.ts';

// A small paper written in the shapes arXiv's LaTeXML HTML has (synthetic, not captured), and
// the LaTeX it was built from, as an agent quotes and edits it.

const cite = (n: number) => `<cite class="ltx_cite ltx_citemacro_cite">[<a href="#bib.bib${n}" class="ltx_ref">${n}</a>]</cite>`;
const PAPER = `<html lang="en"><body><article class="ltx_document">
<h1 class="ltx_title ltx_title_document">A small paper</h1>
<div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p class="ltx_p">We study how small papers behave when an agent rewrites them.</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Introduction</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">One. Two (three). Four.</p></div>
<div id="S1.p2" class="ltx_para"><p class="ltx_p">Earlier work measured the effect ${cite(1)} and its limits ${cite(2)}.</p></div>
<table id="S1.E1" class="ltx_equation ltx_eqn_table"><tbody><tr class="ltx_equation ltx_eqn_row"><td><math alttext="E=mc^{2}" display="block"><mi>E</mi></math></td><td class="ltx_eqn_cell"><span class="ltx_tag ltx_tag_equation">(1)</span></td></tr></tbody></table>
<figure id="S1.F1" class="ltx_figure"><img src="x1.png" alt="A drawing" width="10" height="10"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>A drawing of the setup.</figcaption></figure>
<div id="S1.p3" class="ltx_para"><p class="ltx_p">Equation <a href="#S1.E1" class="ltx_ref">1</a> gives the energy of the whole system.</p></div>
</section>
<section id="S2" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">2 </span>Results</h2>
<div id="S2.p1" class="ltx_para"><p class="ltx_p">The results agree with the model of ${cite(3)} in every case.</p></div>
<div id="S2.p2" class="ltx_para"><p class="ltx_p">The first test passed without trouble. The second test failed twice before passing.</p></div>
</section>
<section class="ltx_bibliography"><h2 class="ltx_title ltx_title_bibliography">References</h2><ul class="ltx_biblist">
<li id="bib.bib1" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[1]</span><span class="ltx_bibblock">A. Author. First work. 2001.</span></li>
<li id="bib.bib2" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[2]</span><span class="ltx_bibblock">B. Author. Second work. 2002.</span></li>
<li id="bib.bib3" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[3]</span><span class="ltx_bibblock">C. Author. Third work. 2003.</span></li>
</ul></section></article></body></html>`;

function paper(): FullText {
  const doc = parseArxivHtml(PAPER, 'https://arxiv.org/html/2612.00001v1', source => parseHTML(source).document);
  assert.ok(doc);
  return doc;
}


// The LaTeX of the Introduction, as an agent quotes it. Its figure floats elsewhere in the source.
const INTRODUCTION = String.raw`\section{Introduction}\label{sec:intro}

One. Two (three). Four.

Earlier work measured the effect~\cite{alpha} and its limits~\cite{beta}.
\begin{equation}\label{eq:energy}
E=mc^2
\end{equation}
Equation~\ref{eq:energy} gives the energy of the whole system.`;
const INTRODUCCION = String.raw`\section{Introducción}\label{sec:intro}

Uno. Dos (tres). Cuatro.

Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{beta}.
\begin{equation}\label{eq:energy}
E=mc^2
\end{equation}
La ecuación~\ref{eq:energy} da la energía de todo el sistema.`;
/** What the agent wrote in chat about it: the Reader never shows this for an edit. */
const CHAT_SUMMARY = 'A Spanish version of the introduction.';

const ID = '0123456789abcdef';
const ID2 = 'fedcba9876543210';
const BUILD = '00112233445566778899aabbccddeeff';
const by = { id: ID, author: 'Claude Code' };
const REVISION = 'a'.repeat(64);
const NBSP = ' ';
const edit = (oldText: string, newText: string) => ({ path: 'main.tex', expectedRevision: REVISION, oldText, newText });
const translation = (markdown: string, edits: ReturnType<typeof edit>[]): ReaderVersion => ({ title: 'Traducción', markdown, expectedRootFile: 'main.tex', kind: 'translation', edits });
const explanation = (markdown: string, oldText: string, side: 'before' | 'after', level: number): ReaderVersion => ({
  title: 'Why the energy is conserved', markdown, expectedRootFile: 'main.tex', kind: 'explanation',
  insertion: { path: 'main.tex', expectedRevision: REVISION, oldText, side, level },
});
/** Plans with `extra` and returns the change and the refusals it reported. */
function planned(doc: FullText, version: ReaderVersion, extra: Partial<PlanPassagesBy> = {}) {
  const refusals: PassageRefusal[] = [];
  const change = planPassages(doc, version, { ...by, ...extra, onRefusal: refusal => refusals.push(refusal) });
  return { change, refusals, reason: refusals.at(-1)?.reason };
}

const text = (value: string): Inline => ({ t: 'text', text: value });
const p = (...children: (Inline | string)[]): Block => ({ t: 'p', children: children.map(child => (typeof child === 'string' ? text(child) : child)) });
const citation = (n: number): Inline => ({ t: 'ref', cites: true, target: `bib.bib${n}`, children: [text(String(n))] });
const ref = (target: string, shown: string): Inline => ({ t: 'ref', target, children: [text(shown)] });
const words = (block: Block) => blockInlines(block).map(plainText).join(' ');

/** The formula mark of src/components/pdf/agent-passage.ts, written out so the tests state it. */
const F = '';
/** What a place reads as, from its letters stated here: how many, and the first and last 24. */
const reads = (letters: string) => ({ letters: Array.from(letters).length, start: Array.from(letters).slice(0, 24).join(''), end: Array.from(letters).slice(-24).join('') });
const INTRODUCTION_LETTERS = `introductiononetwothreefourearlierworkmeasuredtheeffectanditslimits${F}equationgivestheenergyofthewholesystem`;
const EARLIER_LETTERS = 'earlierworkmeasuredtheeffectanditslimits';
const RESULTS_LETTERS = 'theresultsagreewiththemodelofineverycase';
const TESTS_LETTERS = 'thefirsttestpassedwithouttroublethesecondtestfailedtwicebeforepassing';

const INTRODUCCION_LETTERS = `introducciónunodostrescuatrotrabajosanterioresmidieronelefectoysuslímites${F}laecuacióndalaenergíadetodoelsistema`;
const ANTERIORES_LETTERS = 'trabajosanterioresmidieronelefectoysuslímites';
const RESULTADOS_LETTERS = 'losresultadoscoincidenconelmodelodeentodosloscasos';
const NOTE_LETTERS = 'energyisconservedbecausenothingleavesthesystem';
/** The line under an explanation's title, and what an explanation's title and that line read as before its text. */
const ATTRIBUTION = 'Written by Claude Code in PaperTok. This text is not part of the published paper.';
const EXPLAINED = 'whytheenergyisconservedwrittenbyclaudecodeinpapertokthistextisnotpartofthepublishedpaper';

/**
 * A change written by hand, as a record read back from disk could be: by default “Two (three)” of
 * block 2 becomes its LaTeX. Unless the operation states its own, `shown` is what that LaTeX reads as.
 */
const record = (operation: Partial<PassageOperation> = {}, latex = 'Dos (tres).', id = ID): PassageChange => ({
  id, operations: [{ from: 2, to: 2, head: 3, tail: 4, latex, citations: {}, labels: {}, was: reads('twothree'), shown: reads(latexLetters(latex)), ...operation }],
});
/** An explanation written by hand; `shown` is what its title, its attribution and its plain prose read as. */
const insertion = (operation: Partial<PassageOperation>, markdown: string): PassageChange => ({
  id: ID, markdown, heading: { title: 'Why', level: 1, author: 'Claude Code' },
  operations: [{ from: 9, to: 8, head: 0, tail: 0, citations: {}, labels: {}, was: reads(''), shown: reads(lettersOf(`Why ${ATTRIBUTION} ${markdown}`)), ...operation }],
});
/** What an insertion reads: how many letters its window has, the last 24 before its place and the first 24 after it. */
const around = (before: string, after: string) => ({ letters: Array.from(before + after).length, start: Array.from(before).slice(-24).join(''), end: Array.from(after).slice(0, 24).join('') });
/** The default record with its one operation changed in ways its type does not allow. */
const malformed = (patch: Record<string, unknown>): unknown => ({ ...record({}), operations: [{ ...record({}).operations[0], ...patch }] });

/** Every composed document names each block once, never with an empty name. */
function assertNamed(doc: FullText) {
  assert.ok(doc.passages);
  assert.equal(doc.passages.abstract.length, doc.abstract.length);
  assert.equal(doc.passages.body.length, doc.body.length);
  const all = [...doc.passages.abstract, ...doc.passages.body];
  assert.ok(all.every(name => typeof name === 'string' && name.length > 0));
  assert.equal(new Set(all).size, all.length);
}

/** The words of five letters or more a passage of LaTeX shows, its commands, keys, labels and formulas left out. */
const shownWords = (latex: string) => latex.replace(/\\(?:begin|end)\{[^}]*\}/g, ' ').replace(/\\(?:cite|ref|eqref|cref|Cref|autoref|label)\{[^}]*\}/g, ' ').replace(/\\[A-Za-z]+\*?/g, ' ').replace(/\$[^$]*\$/g, ' ')
  .split(/\s+/).map(word => word.replace(/[^\p{L}]/gu, '')).filter(word => word.length >= 5);

/**
 * The round trip: a change planned over `before` composes over `base` (with the changes that
 * made `before`) into a document with its LaTeX's words where the plan put it, and every block
 * outside the planned ranges is `before`'s: the same object when `before` is the base, and the
 * same blocks when it was composed (composing again writes its passages anew).
 */
function assertRoundTrip(base: FullText, previous: PassageChange[], before: FullText, change: PassageChange) {
  const after = composeFullText(base, [...previous, change], BUILD);
  assert.ok(after);
  assertNamed(after);
  const old = [...before.abstract, ...before.body];
  const now = [...after.abstract, ...after.body];
  const same = (at: number, index: number) => (previous.length
    ? assert.deepEqual(now[at], old[index], `block ${index} is the same block`)
    : assert.equal(now[at], old[index], `block ${index} is the same object`));
  const find = (index: number, from: number) => now.findIndex((block, at) => at >= from && (previous.length ? isDeepStrictEqual(block, old[index]) : block === old[index]));
  let shift = 0;
  let cursor = 0;
  for (const { from, to, latex } of change.operations) {
    for (; cursor < from; cursor += 1) same(cursor + shift, cursor);
    // Where the range ends in the composed document: where the next untouched block is found.
    const end = to + 1 < old.length ? find(to + 1, from + shift) : now.length;
    assert.ok(end >= from + shift, `block ${to + 1} is still there`);
    const shown = now.slice(from + shift, end).map(words).join(' ');
    for (const word of shownWords(latex ?? '')) assert.ok(shown.includes(word), `“${word}” is where the plan put it`);
    shift = end - (to + 1);
    cursor = to + 1;
  }
  for (; cursor < old.length; cursor += 1) same(cursor + shift, cursor);
  assert.equal(now.length, old.length + shift);
  return after;
}

const RESULTS_OLD = String.raw`The results agree with the model of~\cite{gamma} in every case.`;
const RESULTS_NEW = String.raw`Los resultados coinciden con el modelo de~\cite{gamma} en todos los casos.`;
const RESULTS_OPERATION: PassageOperation = { from: 8, to: 8, head: 0, tail: 0, latex: RESULTS_NEW, citations: { gamma: { target: 'bib.bib3', text: '3' } }, labels: {}, was: reads(RESULTS_LETTERS), shown: reads(RESULTADOS_LETTERS) };
const RESULTS_COMPOSED = p(`Los resultados coinciden con el modelo de${NBSP}[`, citation(3), '] en todos los casos.');

const figure = (id: string): Block => ({ t: 'figure', id, images: [], caption: [text(`Figure ${id}.`)] });
const FINAL = 'The final paragraph has enough words to be found.';
const FINAL_LETTERS = 'thefinalparagraphhasenoughwordstobefound';
const NOTE = 'Energy is conserved because nothing leaves the system.';
const body = (...blocks: Block[]): FullText => ({ ...paper(), abstract: [], body: blocks });
const heading = (value: string, extra: Partial<Extract<Block, { t: 'heading' }>> = {}): Block => ({ t: 'heading', level: 2, children: [text(value)], ...extra });
const display = (tex: string): Block => ({ t: 'equation', mathml: '', tex });
const math = (tex: string): Inline => ({ t: 'math', mathml: '', tex });

// ---- Planning edits: the Reader shows what the accepted LaTeX says.

test('a translated section is one operation over its blocks, with its LaTeX, its links paired in order and the published numbering', () => {
  const doc = paper();
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.deepEqual(change, {
    id: ID,
    operations: [{
      from: 1, to: 6, head: 0, tail: 0,
      latex: INTRODUCCION,
      citations: { alpha: { target: 'bib.bib1', text: '1' }, beta: { target: 'bib.bib2', text: '2' } },
      labels: { 'ref:eq:energy': { target: 'S1.E1', text: '1' } },
      headings: [{ id: 'S1', label: '1', level: 2 }],
      equations: [{ id: 'S1.E1', label: '(1)' }],
      was: reads(INTRODUCTION_LETTERS),
      shown: reads(INTRODUCCION_LETTERS),
    }],
  });
  // The record is what the Mac app stores: no Markdown, no empty optional field.
  assert.equal(JSON.stringify(change).includes('markdown'), false);
});

test('an edit is translated directly from newText, whatever the chat Markdown says', () => {
  const doc = paper();
  for (const markdown of [CHAT_SUMMARY, 'Los resultados no coinciden con nada.', RESULTS_NEW]) {
    const change = planPassages(doc, translation(markdown, [edit(RESULTS_OLD, RESULTS_NEW)]), by);
    assert.deepEqual(change?.operations, [RESULTS_OPERATION], markdown);
    assert.ok(change);
    assert.deepEqual(composeFullText(doc, [change], BUILD)?.body[7], RESULTS_COMPOSED, markdown);
  }
  // The place is still found when the published text differs a little from the old LaTeX.
  const long = 'We trained the model on the full corpus for twelve epochs with a constant learning rate and a batch size chosen to fit the memory of a single accelerator, and we report the mean and the spread of five independent runs for every configuration in the tables below, which also list the wall clock time of each run.';
  const longDoc = body(heading('Method'), p(long), p('Another paragraph that stays as it is in every version of the paper.'));
  const rewritten = `We do not report: ${long}`;
  const fuzzy = planPassages(longDoc, translation(CHAT_SUMMARY, [edit(long.replace('constant learning', 'fixed learning'), rewritten)]), by);
  assert.ok(fuzzy);
  assert.deepEqual(composeFullText(longDoc, [fuzzy], BUILD)?.body[1], p(rewritten));
});

test('an edit that changes only comments and blanks is skipped exactly, and any other change is converted or refused', () => {
  const doc = paper();
  const comment = edit('The first test passed % old\nwithout trouble.', 'The first test passed % new\nwithout trouble.');
  const spacing = edit('The first test passed  without trouble.', 'The first test passed\nwithout trouble.');
  assert.deepEqual(planPassages(doc, translation(CHAT_SUMMARY, [comment, edit(RESULTS_OLD, RESULTS_NEW), spacing]), by)?.operations, [RESULTS_OPERATION]);
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [comment, spacing])).reason, 'no-visible-change');
  // Formatting is a change the PDF prints: it is converted.
  const formatting = planPassages(doc, translation(CHAT_SUMMARY, [edit(String.raw`The \emph{first} test passed without trouble.`, String.raw`The \textbf{first} test passed without trouble.`)]), by);
  assert.ok(formatting);
  assert.deepEqual(composeFullText(doc, [formatting], BUILD)?.body[8], p('The ', { t: 'strong', children: [text('first')] }, ' test passed without trouble. The second test failed twice before passing.'));
  // A changed comparison inside a formula.
  const pDoc = body(heading('Results'), p('The effect holds with ', math('p<0.05'), ' overall in every trial we ran.'));
  const flipped = planPassages(pDoc, translation(CHAT_SUMMARY, [edit('The effect holds with $p < 0.05$ overall in every trial we ran.', 'The effect holds with $p > 0.05$ overall in every trial we ran.')]), by);
  assert.ok(flipped);
  assert.deepEqual(composeFullText(pDoc, [flipped], BUILD)?.body[1], p('The effect holds with ', math('p > 0.05'), ' overall in every trial we ran.'));
  // A changed link address.
  const linkDoc = body(heading('Code'), p('The code is available at ', { t: 'link', href: 'https://good.org/', children: [text('our site')] }, ' for everyone.'));
  const moved = planPassages(linkDoc, translation(CHAT_SUMMARY, [edit(String.raw`The code is available at \href{https://good.org}{our site} for everyone.`, String.raw`The code is available at \href{https://evil.org}{our site} for everyone.`)]), by);
  assert.ok(moved);
  assert.deepEqual(composeFullText(linkDoc, [moved], BUILD)?.body[1], p('The code is available at ', { t: 'link', href: 'https://evil.org/', children: [text('our site')] }, ' for everyone.'));
  // A paper macro swapped for another the app does not know: refused, never skipped.
  const macroDoc = body(heading('Method'), p('We run on every sample in the set.'));
  const swapped = planned(macroDoc, translation(CHAT_SUMMARY, [edit(String.raw`We run \method{} on every sample in the set.`, String.raw`We run \baseline{} on every sample in the set.`)]));
  assert.equal(swapped.change, null);
  assert.deepEqual(swapped.refusals, [{ reason: 'unknown-cmd', token: '\\baseline' }]);
});

test('no plan when the old text holds a float, a caption or a graphic the edit removes (Review Focus #1)', () => {
  const doc = paper();
  const sentence = 'Equation~\\ref{eq:energy} gives the energy of the whole system.';
  for (const oldText of [
    `${sentence}\n\\begin{figure}\\includegraphics{setup}\\caption{A drawing of the setup.}\\end{figure}`,
    `${sentence}\n\\caption{A drawing of the setup.}`,
    `${sentence}\n\\includegraphics{setup}`,
  ]) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, 'La ecuación~\\ref{eq:energy} da la energía de todo el sistema.')]));
    assert.equal(change, null, oldText);
    assert.deepEqual(refusals, [{ reason: 'unsupported-old-construct' }], oldText);
  }
});

test('no plan when an edit’s place is not certain or holds something the Reader cannot show', () => {
  const doc = paper();
  const uncertain = [
    ['bare formula line', edit('E=mc^2', 'E=mc^3')],
    ['inline formula only', edit('$E=mc^2$', '$E=mc^3$')],
    ['citation key only', edit(String.raw`measured the effect~\cite{alpha}`, String.raw`measured the effect~\cite{beta}`)],
    ['reference label only', edit(String.raw`Equation~\ref{eq:energy}`, String.raw`Equation~\ref{eq:other}`)],
    ['caption', edit(String.raw`\caption{A drawing of the setup.}`, String.raw`\caption{Un dibujo del montaje.}`)],
    ['footnote', edit(String.raw`over the whole run\footnote{Measured once.}`, String.raw`over the whole run\footnote{Medido una vez.}`)],
    ['table cell', edit(String.raw`\begin{tabular}{ll}A & 1 \\\end{tabular}`, String.raw`\begin{tabular}{ll}A & 2 \\\end{tabular}`)],
    ['old text not in the paper', edit('A sentence this paper never had in it at all.', RESULTS_NEW)],
  ] as const;
  for (const [name, uncertainEdit] of uncertain) {
    assert.equal(planPassages(doc, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW), uncertainEdit]), by), null, name);
  }
});

test('no plan when two edits fall in the same block of the paper', () => {
  const doc = paper();
  const first = edit('The first test passed without trouble.', 'La primera prueba pasó sin problemas.');
  const second = edit('The second test failed twice before passing.', 'La segunda prueba falló dos veces antes de pasar.');
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [first, second])).reason, 'overlapping-edits');
});

test('no plan for a passage that runs from the abstract into the body', () => {
  const doc = paper();
  const oldText = 'We study how small papers behave when an agent rewrites them.\n\n\\section{Introduction}';
  const newText = 'Estudiamos cómo se comportan los artículos pequeños.\n\n\\section{Introducción}';
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).reason, 'crosses-abstract');
});

test('a citation right after a passage inside a paragraph is the passage’s when its LaTeX ends with it', () => {
  const doc = paper();
  const oldText = String.raw`The results agree with the model of~\cite{gamma}`;
  const newText = String.raw`Los resultados coinciden con el modelo de~\cite{gamma}`;
  const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body[7], p(`Los resultados coinciden con el modelo de${NBSP}[`, citation(3), '] in every case.'));
});

test('no plan when the passage cites a different number of works than the text shows', () => {
  const doc = paper();
  const oldText = String.raw`Earlier work measured the effect~\cite{alpha,delta} and its limits~\cite{beta}.`;
  const newText = String.raw`Trabajos anteriores midieron el efecto~\cite{alpha,delta} y sus límites~\cite{beta}.`;
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).reason, 'cite-count-mismatch');
  // Also when the new text drops the citations: the pairing of the old one is not certain.
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, 'Trabajos anteriores midieron el efecto y sus límites.')])).reason, 'cite-count-mismatch');
});

test('a citation right after a passage stays in the text when the passage cites nothing', () => {
  const doc = paper();
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit('The results agree with the model of', 'Los resultados coinciden con el modelo de')]), by);
  assert.ok(change);
  const composed = composeFullText(doc, [change], BUILD);
  assert.deepEqual(composed?.body[7], p('Los resultados coinciden con el modelo de [', citation(3), '] in every case.'));
});

test('an edit whose id is not sixteen hex digits is not planned', () => {
  const doc = paper();
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW)]), { id: 'not-an-id' }).reason, 'invalid-id');
});

test('no plan when a citation key meets two different works and cannot resolve', () => {
  const doc = paper();
  const oldText = String.raw`Earlier work measured the effect~\cite{alpha} and its limits~\cite{alpha}.`;
  const newText = String.raw`Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{alpha}.`;
  const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
  assert.equal(change, null);
  assert.deepEqual(refusals, [{ reason: 'unresolved-cite', token: 'alpha', detail: 'from \\cite' }]);
});

test('a citation key is an ordinary key, even one named like an object’s own properties', () => {
  const doc = paper();
  const oldText = String.raw`The results agree with the model of~\cite{__proto__} in every case.`;
  const newText = String.raw`Los resultados coinciden con el modelo de~\cite{__proto__} en todos los casos.`;
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.ok(change);
  const { citations } = change.operations[0];
  assert.ok(Object.hasOwn(citations, '__proto__'));
  assert.deepEqual(Object.entries(citations), [['__proto__', { target: 'bib.bib3', text: '3' }]]);
  // Read back from disk, the record keeps the key as its own.
  const reread = JSON.parse(JSON.stringify(change)) as PassageChange;
  assert.deepEqual(composeFullText(doc, [reread], BUILD)?.body[7], RESULTS_COMPOSED);
});

test('a footnote’s mark is no cross-reference, and each is paired with the published text’s own', () => {
  const base: FullText = {
    ...paper(),
    body: [p('See the appendix', { t: 'sup', children: [ref('fn1', '1')] }, ' and Section ', ref('S2', '2'), ' for details of the derivation.')],
    notes: [{ id: 'fn1', label: '1', content: [text('A note.')] }],
  };
  const oldText = String.raw`See the appendix\footnote{A note.} and Section~\ref{sec:results} for details of the derivation.`;
  const newText = String.raw`Véase el apéndice\footnote{Una nota.} y la Sección~\ref{sec:results} para los detalles de la derivación.`;
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.deepEqual(change?.operations[0].labels, { 'ref:sec:results': { target: 'S2', text: '2' } });
  assert.deepEqual(change?.operations[0].footnotes, [{ id: 'fn1', label: '1' }]);
});

test('a footnote is rewritten in place: its mark stays, and its note says the new text', () => {
  const base: FullText = {
    ...paper(), abstract: [],
    body: [heading('Method'), p('We measured the whole run', { t: 'sup', children: [ref('fn1', '1')] }, ' with a single probe in the cold room.')],
    notes: [{ id: 'fn1', label: '1', content: [text('Measured once.')] }],
  };
  const oldText = String.raw`We measured the whole run\footnote{Measured once.} with a single probe in the cold room.`;
  const newText = String.raw`Medimos toda la serie\footnote{Medido una vez.} con una sola sonda en la sala fría.`;
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.ok(change);
  assert.deepEqual(change.operations[0].footnotes, [{ id: 'fn1', label: '1' }]);
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body[1], p('Medimos toda la serie', { t: 'sup', children: [ref('fn1', '1')] }, ' con una sola sonda en la sala fría.'));
  assert.deepEqual(composed.notes, [{ id: 'fn1', label: '1', content: [text('Medido una vez.')] }]);
  // The base keeps its own note.
  assert.deepEqual(base.notes[0].content, [text('Measured once.')]);
  // A footnote added or removed, or an old text whose notes the published text does not show, is not planned.
  const added = String.raw`Medimos toda la serie\footnote{Medido una vez.} con una sola sonda\footnote{Nueva.} en la sala fría.`;
  assert.equal(planned(base, translation(CHAT_SUMMARY, [edit(oldText, added)])).change, null);
  assert.equal(planned(base, translation(CHAT_SUMMARY, [edit(oldText, 'Medimos toda la serie con una sola sonda en la sala fría.')])).change, null);
  const noMark: FullText = { ...base, body: [heading('Method'), p('We measured the whole run with a single probe in the cold room.')], notes: [] };
  assert.equal(planned(noMark, translation(CHAT_SUMMARY, [edit(oldText, newText)])).reason, 'footnote-count-mismatch');
});

test('a paper macro is expanded, the record keeps only the macros the change uses, transitively, and formulas get them', () => {
  const base = body(heading('Method'), p('We train GraphNet over ', math('\\mathbb{R}'), ' in every single run of the study.'));
  const macros = {
    method: { args: 0, body: '\\field{}' },
    field: { args: 0, body: 'GraphNet' },
    R: { args: 0, body: '\\mathbb{R}' },
    unused: { args: 0, body: 'Nothing' },
  };
  // The old text names the model as the published text prints it; the new one through the paper's macro.
  const oldText = String.raw`We train GraphNet over $\R$ in every single run of the study.`;
  const newText = String.raw`Entrenamos \method{} sobre $\R$ en cada una de las ejecuciones del estudio.`;
  const result = planned(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), { macros });
  assert.deepEqual(result.refusals, []);
  const { change } = result;
  assert.ok(change);
  assert.deepEqual(change.macros, { method: macros.method, field: macros.field, R: macros.R });
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body[1], p('Entrenamos GraphNet sobre ', math('\\R'), ' en cada una de las ejecuciones del estudio.'));
  assert.deepEqual(composed.mathMacros, { '\\method': '\\field{}', '\\field': 'GraphNet', '\\R': '\\mathbb{R}' });
  // Without the paper's macros the name is unknown, and the edit is refused.
  assert.deepEqual(planned(base, translation(CHAT_SUMMARY, [edit(oldText, newText)])).refusals, [{ reason: 'unknown-cmd', token: '\\method' }]);
});

test('a record whose citation or cross-reference text differs from what the published text shows composes nothing (defect #1)', () => {
  const base = paper();
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.ok(change && composeFullText(base, [change], BUILD));
  const [operation] = change.operations;
  const withLinks = (links: Partial<PassageOperation>): PassageChange => ({ ...change, operations: [{ ...operation, ...links }] });
  // Another work of the paper's bibliography, with what the paper shows for it, composes.
  assert.ok(composeFullText(base, [withLinks({ citations: { ...operation.citations, alpha: { target: 'bib.bib3', text: '3' } } })], BUILD));
  const cases: Partial<PassageOperation>[] = [
    { citations: { ...operation.citations, alpha: { target: '0', text: '1' } } },
    { citations: { ...operation.citations, alpha: { target: 'S1.E1', text: '1' } } },
    { citations: { ...operation.citations, alpha: { target: 'bib.bib1', text: 'tampered' } } },
    { labels: { 'ref:eq:energy': { target: 'S9.E9', text: '1' } } },
    { labels: { 'ref:eq:energy': { target: 'bib.bib1', text: '1' } } },
    { labels: { 'ref:eq:energy': { target: 'S1.E1', text: '99' } } },
    { labels: {} },
  ];
  for (const links of cases) assert.equal(composeFullText(base, [withLinks(links)], BUILD), null, JSON.stringify(links));
});

test('no plan when the old text quotes a figure’s number with its caption (defect #2)', () => {
  const sentence = 'Figure 1: A drawing of the setup used in every experiment.';
  const doc = body(heading('Results'), p(sentence), { t: 'figure', id: 'F1', label: 'Figure 1', images: [], caption: [text('A drawing of the setup used in every experiment.')] });
  const { change, reason } = planned(doc, translation(CHAT_SUMMARY, [edit(sentence, 'Figura 1: un dibujo del montaje usado en cada experimento.')]));
  assert.equal(change, null);
  assert.equal(reason, 'hidden-duplicate');
});

test('a second offer plans over the first’s cross-references, \\ref or \\cref alike', () => {
  // The published text shows "1" for a \ref and "Equation 1" for a \cref of the same label.
  for (const [command, shown, lead] of [['ref', '1', 'Equation~'], ['cref', 'Equation 1', '']] as const) {
    const base = body(
      heading('Energy'),
      display('E=mc^2'),
      p(lead ? 'See Equation ' : 'See ', ref('S1.E1', shown), ' for the energy of the whole closed system in every case we study.'),
    );
    const english = `See ${lead}\\${command}{eq:energy} for the energy of the whole closed system in every case we study.`;
    const spanish = `Véase ${lead ? 'la ecuación~' : ''}\\${command}{eq:energy} para la energía de todo el sistema cerrado en cada caso que estudiamos.`;
    const first = planPassages(base, translation(CHAT_SUMMARY, [edit(english, spanish)]), by);
    assert.ok(first, command);
    assert.deepEqual(first.operations[0].labels, { [`${command}:eq:energy`]: { target: 'S1.E1', text: shown } }, command);
    const once = composeFullText(base, [first], BUILD);
    assert.ok(once, command);
    // The second offer quotes the first's LaTeX, with the same command.
    const second = planPassages(once, translation(CHAT_SUMMARY, [edit(spanish, spanish.replace('para la energía', 'por la energía'))]), { ...by, id: ID2 });
    assert.ok(second, command);
    assert.deepEqual(second.operations[0].labels, { [`${command}:eq:energy`]: { target: 'S1.E1', text: shown } }, command);
    const twice = composeFullText(base, [first, second], BUILD);
    assert.deepEqual(twice?.body[2], p(lead ? `Véase la ecuación${NBSP}` : 'Véase ', ref('S1.E1', shown), ' por la energía de todo el sistema cerrado en cada caso que estudiamos.'), command);
  }
});

test('a cross-reference is paired only when its command and labels say one target (R56)', () => {
  const s1 = 'The first section sets out the problem in the plain words of the field and the questions it raises.';
  const s2 = 'The second section answers them with the measurements we took in the cold room over a whole year.';
  const doc = body(
    heading('Overview', { id: 'S1', label: '1' }),
    p(s1),
    heading('Answers', { id: 'S2', label: '2' }),
    p(s2),
    p('As said in ', ref('S1', '1'), ref('S2', '2'), ' and in Section ', ref('S1', '1'), ', the plan of the paper is laid out in full before any result is given.'),
    p('Later we come back to Section ', ref('S1', '1'), ' once every measurement has been reported in the tables of the appendix.'),
  );
  // (a) A \ref turned into a \cref: refused, since the published text shows no \cref there.
  const a = planned(doc, translation(CHAT_SUMMARY, [edit(
    String.raw`Later we come back to Section~\ref{s1} once every measurement has been reported in the tables of the appendix.`,
    String.raw`Later we come back to \cref{s1} once every measurement has been reported in the tables of the appendix.`,
  )]));
  assert.equal(a.change, null);
  assert.equal(a.reason, 'unresolved-ref');
  // (b) A \cref with two labels, kept: it names two targets in one command, refused.
  const many = String.raw`As said in \cref{s1,s2} and in Section~\ref{s1}, the plan of the paper is laid out in full before any result is given.`;
  const b = planned(doc, translation(CHAT_SUMMARY, [edit(many, many.replace('laid out in full', 'set out in full'))]));
  assert.equal(b.change, null);
  assert.equal(b.reason, 'unresolved-ref');
  // (c) The same \cref dropped and only the later \ref{s1} kept: paired with what the published text shows for it.
  const c = planPassages(doc, translation(CHAT_SUMMARY, [edit(many, String.raw`As said in Section~\ref{s1}, the plan of the paper is laid out in full before any result is given.`)]), by);
  assert.ok(c);
  assert.deepEqual(c.operations[0].labels, { 'ref:s1': { target: 'S1', text: '1' } });
  assert.deepEqual(composeFullText(doc, [c], BUILD)?.body[4], p(`As said in Section${NBSP}`, ref('S1', '1'), ', the plan of the paper is laid out in full before any result is given.'));
  // A \ref alone, rewritten around it, is paired and composed the same way.
  const kept = String.raw`Later we come back to Section~\ref{s1} once every measurement has been reported in the tables of the appendix.`;
  const d = planPassages(doc, translation(CHAT_SUMMARY, [edit(kept, kept.replace('come back to', 'return to'))]), by);
  assert.ok(d);
  assert.deepEqual(d.operations[0].labels, { 'ref:s1': { target: 'S1', text: '1' } });
  assert.deepEqual(composeFullText(doc, [d], BUILD)?.body[5], p(`Later we return to Section${NBSP}`, ref('S1', '1'), ' once every measurement has been reported in the tables of the appendix.'));
});

test('a name the paper defines in a form the app cannot read refuses the passage (R62)', () => {
  const base = body(heading('Method'), p('The law ', math('P(A)'), ' holds in every single trial of the whole study.'));
  const oldText = String.raw`The law $\P(A)$ holds in every single trial of the whole study.`;
  const newText = String.raw`La ley $\P(A)$ se cumple en cada uno de los ensayos de todo el estudio.`;
  const opaque = planned(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), { opaque: ['P'] });
  assert.equal(opaque.change, null);
  assert.deepEqual(opaque.refusals.map(({ reason, token }) => ({ reason, token })), [{ reason: 'unknown-cmd', token: '\\P' }]);
  const readable = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), { ...by, macros: { P: { args: 0, body: '\\mathbb{P}' } } });
  assert.ok(readable);
  assert.deepEqual(composeFullText(base, [readable], BUILD)?.mathMacros, { '\\P': '\\mathbb{P}' });
  const explained = planned(base, explanation('The law $\\P(A)$ is a probability.', oldText, 'after', 1), { opaque: ['P'] });
  assert.equal(explained.change, null);
  assert.deepEqual(explained.refusals, [{ reason: 'unknown-cmd', token: '\\P', detail: 'defined by the paper in a form the app cannot read' }]);
});

// ---- Numbering: an edit that renumbers the PDF is not planned.

const RENUMBERS = 'the edit changes the paper\'s numbering';

test('no plan when an edit changes a heading\'s level, swaps numbered equations or reorders or regroups citations', () => {
  const doc = body(
    heading('Introduction', { id: 'S1', label: '1' }),
    p('Earlier work measured the effect ', citation(1), ' and its limits ', citation(2), ' in every setting we know of.'),
    { t: 'equation', id: 'S1.E1', label: '(1)', mathml: '', tex: 'E=mc^{2}' },
    { t: 'equation', id: 'S1.E2', label: '(2)', mathml: '', tex: 'F=ma' },
    p('Equation ', ref('S1.E1', '1'), ' gives the energy and Equation ', ref('S1.E2', '2'), ' gives the force of the whole system.'),
    p('Several groups studied the problem before us ', citation(3), ', ', citation(7), ' with mixed results overall.'),
    heading('Results', { id: 'S2', label: '2' }),
    p('The first test passed without trouble. The second test failed twice before passing.'),
  );
  const cases = [
    ['heading-level', String.raw`\section{Results}\label{sec:r}
The first test passed without trouble.`, String.raw`\subsection{Resultados}\label{sec:r}
La primera prueba pasó sin problemas.`, { reason: 'heading-count-mismatch', token: 'subsection' }],
    ['eq-swap', String.raw`\begin{equation}E=mc^2\label{e1}\end{equation}
\begin{equation}F=ma\label{e2}\end{equation}
Equation~\ref{e1} gives the energy and Equation~\ref{e2} gives the force of the whole system.`, String.raw`\begin{equation}F=ma\label{e2}\end{equation}
\begin{equation}E=mc^2\label{e1}\end{equation}
La ecuación~\ref{e1} da la energía y la ecuación~\ref{e2} da la fuerza de todo el sistema.`, { reason: 'ref-count-mismatch', token: 'label:e2' }],
    ['sorted-cite-split', String.raw`Several groups studied the problem before us~\cite{k7,k3}, with mixed results overall.`,
      String.raw`Varios grupos estudiaron el problema~\cite{k7} con resultados dispares en general.`, { reason: 'cite-count-mismatch', token: 'cite:k7' }],
    ['cite-reorder', String.raw`Earlier work measured the effect~\cite{a} and its limits~\cite{b} in every setting we know of.`,
      String.raw`Sus límites~\cite{b} y el efecto~\cite{a} se midieron en todos los casos conocidos.`, { reason: 'cite-count-mismatch', token: 'cite:b' }],
  ] as const;
  for (const [name, oldText, newText, refusal] of cases) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.equal(change, null, name);
    assert.deepEqual(refusals, [{ ...refusal, detail: RENUMBERS }], name);
  }
});

test('no plan when an edit adds or removes something the paper numbers; words, titles, formulas, notes and loose lists compose', () => {
  const doc = paper();
  const section = (title: string, label = '\\label{sec:results}') => String.raw`\section{${title}}${label}

`;
  const refused = [
    ['removes a citation', RESULTS_OLD, 'Los resultados coinciden con el modelo en todos los casos.', { reason: 'cite-count-mismatch', token: 'cite:gamma' }],
    ['adds a footnote', RESULTS_OLD, RESULTS_NEW.replace('casos.', 'casos\\footnote{Nueva.}.'), { reason: 'footnote-count-mismatch', token: 'footnote' }],
    ['removes a label', `${section('Results')}${RESULTS_OLD}`, `${section('Resultados', '')}${RESULTS_NEW}`, { reason: 'ref-count-mismatch', token: 'label:sec:results' }],
    ['unnumbers an equation', String.raw`\begin{equation}\label{eq:energy}
E=mc^2
\end{equation}`, String.raw`\begin{equation*}\label{eq:energy}
E=mc^2
\end{equation*}`, { reason: 'equation-count-mismatch', token: 'begin{equation*}' }],
    ['adds an enumerated item', String.raw`\begin{enumerate}\item One. \item Two (three).\end{enumerate}`, String.raw`\begin{enumerate}\item Uno. \item Dos. \item Tres.\end{enumerate}`, { reason: 'ref-count-mismatch', token: 'item' }],
    ['drops the appendix', String.raw`\appendix
\section{Results}`, String.raw`\section{Resultados}`, { reason: 'heading-count-mismatch', token: 'appendix' }],
  ] as const;
  for (const [name, oldText, newText, refusal] of refused) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.equal(change, null, name);
    assert.deepEqual(refusals, [{ ...refusal, detail: RENUMBERS }], name);
  }
  const equation = String.raw`\begin{equation}\label{eq:energy}
E=mc^2
\end{equation}
Equation~\ref{eq:energy} gives the energy of the whole system.`;
  const composes = [
    ['the words', RESULTS_OLD, RESULTS_NEW, 8, RESULTS_COMPOSED],
    ['the heading\'s title', `${section('Results')}${RESULTS_OLD}`, `${section('Resultados')}${RESULTS_NEW}`, 7, { t: 'heading', level: 2, id: 'S2', label: '2', children: [text('Resultados')] }],
    ['the formula of an equation', equation, equation.replace('E=mc^2', 'E=mc^2+0'), 4, { t: 'equation', id: 'S1.E1', label: '(1)', mathml: '', tex: 'E=mc^2+0' }],
    ['a citation\'s note', RESULTS_OLD, RESULTS_NEW.replace('~\\cite{gamma}', '~\\cite[Sec.~2]{gamma}'), 8, p(`Los resultados coinciden con el modelo de${NBSP}[`, citation(3), `, Sec.${NBSP}2] en todos los casos.`)],
    ['a paragraph made a loose list', RESULTS_OLD, String.raw`\begin{itemize}\item Los resultados coinciden con el modelo de~\cite{gamma}. \item En todos los casos.\end{itemize}`, 8, {
      t: 'list', ordered: false,
      items: [[text(`Los resultados coinciden con el modelo de${NBSP}[`), citation(3), text('].')], [text('En todos los casos.')]],
      itemBlocks: [[p(`Los resultados coinciden con el modelo de${NBSP}[`, citation(3), '].')], [p('En todos los casos.')]],
    }],
  ] as const;
  for (const [name, oldText, newText, from, block] of composes) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, [], name);
    assert.ok(change, name);
    assert.deepEqual(composeFullText(doc, [change], BUILD)?.body[from - 1], block, name);
  }
});

test('planning and composing read the document without changing it', () => {
  const doc = paper();
  const copy = structuredClone(doc);
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  const sentence = planPassages(doc, translation(CHAT_SUMMARY, [edit('The second test failed twice before passing.', 'La segunda prueba falló dos veces antes de pasar.')]), { id: ID2, author: 'Claude Code' });
  assert.ok(change && sentence);
  const records = structuredClone([change, sentence]);
  assert.ok(composeFullText(doc, [change, sentence], BUILD));
  assert.deepEqual(doc, copy);
  assert.deepEqual([change, sentence], records);
});

// ---- Planning explanations: the Markdown is shown only where the PDF says the same.

test('an explanation goes after the block where its anchor ends, with its title, level and author', () => {
  const doc = paper();
  const change = planPassages(doc, explanation(NOTE, RESULTS_OLD, 'after', 1), by);
  assert.deepEqual(change, {
    id: ID,
    markdown: NOTE,
    heading: { title: 'Why the energy is conserved', level: 1, author: 'Claude Code' },
    // It reads the paragraphs either side of its place.
    operations: [{ from: 9, to: 8, head: 0, tail: 0, citations: {}, labels: {}, was: around(RESULTS_LETTERS, TESTS_LETTERS), shown: reads(`${EXPLAINED}${NOTE_LETTERS}`) }],
  });
  const before = planPassages(doc, explanation(NOTE, RESULTS_OLD, 'before', 1), by);
  assert.deepEqual(before?.operations[0], { from: 8, to: 7, head: 0, tail: 0, citations: {}, labels: {}, was: around('results', RESULTS_LETTERS), shown: reads(`${EXPLAINED}${NOTE_LETTERS}`) });
});

test('no plan for an explanation whose anchor is not in the paper, or with nothing to say', () => {
  const doc = paper();
  assert.equal(planned(doc, explanation('Energy is conserved.', 'A sentence this paper never had in it at all.', 'after', 1)).reason, 'not-located');
  assert.equal(planned(doc, explanation('   ', RESULTS_OLD, 'after', 1)).change, null);
});

test('an explanation whose LaTeX the Reader cannot show is refused, never thrown: a table, a block quote, code', () => {
  const doc = paper();
  for (const [markdown, expected] of [
    ['| Method | Bound |\n| --- | --- |\n| A | $O(n)$ |', { reason: 'unknown-env', token: 'tabular' }],
    ['> Quoted remark from the proof.', { reason: 'unknown-env', token: 'quote' }],
    ['```python\ndef f(x):\n    return x\n```', { reason: 'unknown-env', token: 'verbatim' }],
    // markdownToLatex throws on this table: the PDF is not built from it either.
    ['| Col |\n| --- |\n| `oops |', { reason: 'latex-conversion-error', token: 'versionBlock', detail: 'An inline code span in the table is incomplete. Keep the text in chat and ask yo' }],
  ] as const) {
    let result: ReturnType<typeof planned> | undefined;
    assert.doesNotThrow(() => { result = planned(doc, explanation(markdown, RESULTS_OLD, 'after', 1)); }, markdown);
    assert.equal(result?.change, null, markdown);
    assert.deepEqual(result?.refusals, [expected], markdown);
  }
  // Formulas are checked with the renderer the Reader uses.
  const bad = planned(doc, explanation('A formula $\\bad$ here.', RESULTS_OLD, 'after', 1), { checkMath: tex => (tex.includes('\\bad') ? { ok: false, reason: 'math-render', token: '\\bad' } : { ok: true }) });
  assert.equal(bad.change, null);
  assert.deepEqual(bad.refusals.map(({ reason, token }) => ({ reason, token })), [{ reason: 'math-render', token: '\\bad' }]);
});

test('an explanation composes what its LaTeX prints, and a stored one that reads otherwise composes nothing', () => {
  const base = paper();
  const markdown = 'Energy is **conserved**: see [the notes](https://example.org/notes) and $E = mc^2$.';
  const change = planPassages(base, explanation(markdown, RESULTS_OLD, 'after', 1), by);
  assert.ok(change);
  const composed = composeFullText(base, [change], BUILD);
  // Without hyperref the PDF prints a link's words and then its address in type.
  assert.deepEqual(composed?.body[10], p('Energy is ', { t: 'strong', children: [text('conserved')] }, ': see the notes (', { t: 'code', children: [text('https://example.org/notes')] }, ') and ', math('E = mc^2'), '.'));
  // Composing the record read back from disk gives what planning converted.
  const reread = JSON.parse(JSON.stringify(change)) as PassageChange;
  assert.deepEqual(composeFullText(base, [reread], BUILD), composed);
  assert.equal(composeFullText(base, [{ ...change, markdown: 'A different explanation of the same length.' }], BUILD), null);
  assert.equal(composeFullText(base, [{ ...change, operations: [{ ...change.operations[0], shown: { ...change.operations[0].shown, letters: 3 } }] }], BUILD), null);
  // A Markdown whose LaTeX the converter refuses composes nothing, even with a shown that matches it.
  const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
  assert.equal(composeFullText(base, [insertion({ was: around(RESULTS_LETTERS, TESTS_LETTERS) }, table)], BUILD), null);
});

test('an explanation shows what its LaTeX prints: a link\'s address, literal marks, a dropped #, the title\'s curly quotes', () => {
  const base = paper();
  const strong = (value: string): Inline => ({ t: 'strong', children: [text(value)] });
  const em = (value: string): Inline => ({ t: 'em', children: [text(value)] });
  const opening = (title: string): Block[] => [{ t: 'heading', level: 3, children: [text(title)] }, p(em(ATTRIBUTION))];
  const cases: [string, string, Block[]][] = [
    ['See [the docs](https://example.org/docs)', 'Why the energy is conserved', [p('See the docs (', { t: 'code', children: [text('https://example.org/docs')] }, ')')]],
    ['***bold italic***', 'Why the energy is conserved', [p(strong('*bold italic'), '*')]],
    ['_a_b_', 'Why the energy is conserved', [p('_a_b_')]],
    ['*a **b** c*', 'Why the energy is conserved', [p(em('a *'), 'b** c*')]],
    // `\paragraph*{Using C}`: the trailing # is the heading's closing mark; a run-in heading prints in bold, running into the next paragraph.
    ['## Using C#\n\nPlain words.', 'Why the energy is conserved', [p(strong('Using C'), ' Plain words.')]],
    ['$a$1 and $b$ here.', 'Why the energy is conserved', [p(math('a'), '1 and ', math('b'), ' here.')]],
    ['$$\na\n\nb\n$$', 'Why the energy is conserved', [{ t: 'equation', mathml: '', tex: 'a\nb' }]],
    ['https://example.org/*a* and https://example.org/_x_', 'Why the energy is conserved', [p('https://example.org/', em('a'), ' and https://example.org/', em('x'))]],
    ['- first item\n continued here', 'Why the energy is conserved', [{
      t: 'list', ordered: false, items: [[text('first item continued here')]], itemBlocks: [[p('first item continued here')]],
    }]],
    // A lone backtick is a quote mark to TeX.
    ['An `unclosed span of code.', 'Why the energy is conserved', [p('An ‘unclosed span of code.')]],
    ['Body.', 'Why ✨ «energy»', [p('Body.')]],
  ];
  for (const [markdown, title, rest] of cases) {
    const { change, refusals } = planned(base, { ...explanation(markdown, RESULTS_OLD, 'after', 1), title });
    assert.deepEqual(refusals, [], markdown);
    assert.ok(change, markdown);
    const composed = composeFullText(base, [change], BUILD);
    const shownTitle = title === 'Why ✨ «energy»' ? 'Why “energy”' : title;
    assert.deepEqual(composed?.body.slice(8, 10 + rest.length), [...opening(shownTitle), ...rest], markdown);
    assert.equal(composed?.body[10 + rest.length], base.body[8], markdown);
  }
});

test('an explanation that ends with a run-in heading is not planned: the PDF runs it into the paper\'s next paragraph', () => {
  const { change, refusals } = planned(paper(), explanation('Some text.\n\n## Using C#', RESULTS_OLD, 'after', 1));
  assert.equal(change, null);
  assert.deepEqual(refusals, [{ reason: 'heading-in-inline', token: '\\paragraph*', detail: 'run-in heading at the end' }]);
});

test('an explanation\'s formula may use the paper\'s macros, stored as plain copies; an opaque name refuses it', () => {
  const base = paper();
  const macro = { args: 0, body: '\\mathcal{E}', kind: 'newcommand' };
  const macros = { E: macro, unused: { args: 0, body: 'Nothing' } };
  const markdown = 'The energy $\\E$ stays the same.';
  // A renderer that knows \E only from the paper's macros it is given.
  const checkMath: MathCheck = (tex, _display, mathMacros) => (tex.includes('\\E') && !mathMacros?.['\\E'] ? { ok: false, reason: 'math-render', token: '\\E' } : { ok: true });
  const { change, refusals } = planned(base, explanation(markdown, RESULTS_OLD, 'after', 1), { macros, checkMath });
  assert.deepEqual(refusals, []);
  assert.ok(change);
  // Only the definition's arguments and body are kept, in a copy of its own.
  assert.deepEqual(change.macros, { E: { args: 0, body: '\\mathcal{E}' } });
  assert.notEqual(change.macros?.E, macro);
  const composed = composeFullText(base, [change], BUILD);
  assert.deepEqual(composed?.body[10], p('The energy ', math('\\E'), ' stays the same.'));
  assert.deepEqual(composed?.mathMacros, { '\\E': '\\mathcal{E}' });
  // Without the definition the name is unknown, and with it opaque the explanation is refused.
  assert.deepEqual(planned(base, explanation(markdown, RESULTS_OLD, 'after', 1), { checkMath }).refusals.map(({ reason, token }) => ({ reason, token })), [{ reason: 'math-render', token: '\\E' }]);
  assert.deepEqual(planned(base, explanation(markdown, RESULTS_OLD, 'after', 1), { opaque: ['E'] }).refusals, [{ reason: 'unknown-cmd', token: '\\E', detail: 'defined by the paper in a form the app cannot read' }]);
  // An edit's macros are plain copies too.
  const edited = planPassages(base, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('modelo', 'modelo $\\E$'))]), { ...by, macros });
  assert.deepEqual(edited?.macros, { E: { args: 0, body: '\\mathcal{E}' } });
});

const MACRO_LIMIT = { reason: 'macro-limit', detail: 'the passage uses more of the paper\'s macros, or deeper, than a record keeps' };

/** A chain of `length` paper macros, \ma -> \mb -> ... ending in \mathbb{R}, and a renderer that knows a name only from the macros it is given. */
function macroChain(length: number) {
  const names = Array.from({ length }, (_, index) => `m${String.fromCharCode(97 + index)}`);
  const macros = Object.fromEntries(names.map((name, index) => [name, { args: 0, body: index === length - 1 ? '\\mathbb{R}' : `\\${names[index + 1]}` }]));
  const checkMath: MathCheck = (tex, _display, mathMacros) => {
    let expanded = tex;
    for (let step = 0; step <= length; step += 1) expanded = expanded.replace(/\\m[a-z]\b/g, name => mathMacros?.[name] ?? `\\unknown${name}`);
    const unknown = /\\unknown(\\m[a-z])/.exec(expanded)?.[1];
    return unknown ? { ok: false, reason: 'math-render', token: unknown } : { ok: true };
  };
  return { names, macros, checkMath };
}

test('an edit\'s formula is planned with the macros its record stores: a chain deeper than the record keeps is refused', () => {
  const base = paper();
  const version = translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('modelo', 'modelo $\\ma$'))]);
  const deep = macroChain(10);
  assert.deepEqual(planned(base, version, deep).refusals, [MACRO_LIMIT]);
  const { names, macros, checkMath } = macroChain(9);
  const { change, refusals } = planned(base, version, { macros, checkMath });
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(Object.keys(change.macros ?? {}).sort(), names);
  const composed = composeFullText(base, [change], BUILD);
  assert.deepEqual(composed?.body[7], p('Los resultados coinciden con el modelo ', math('\\ma'), ` de${NBSP}[`, citation(3), '] en todos los casos.'));
  assert.deepEqual(checkMath('\\ma', false, composed?.mathMacros), { ok: true });
});

test('an explanation\'s formula is planned with the macros its record stores: a chain deeper than the record keeps is refused', () => {
  const base = paper();
  const version = explanation('The value $\\ma$ is real.', RESULTS_OLD, 'after', 1);
  const deep = macroChain(10);
  assert.deepEqual(planned(base, version, deep).refusals, [MACRO_LIMIT]);
  const { names, macros, checkMath } = macroChain(9);
  const { change, refusals } = planned(base, version, { macros, checkMath });
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(Object.keys(change.macros ?? {}).sort(), names);
  const composed = composeFullText(base, [change], BUILD);
  assert.deepEqual(composed?.body[10], p('The value ', math('\\ma'), ' is real.'));
  assert.deepEqual(checkMath('\\ma', false, composed?.mathMacros), { ok: true });
});

test('a passage whose macros go past what a record keeps is refused, never planned with a built-in in place of the paper\'s redefinition (R94b)', () => {
  const base = paper();
  // Nine steps to a redefined \vec: the record would keep the nine and drop \vec, which Temml then draws as an arrow.
  const steps = ['mOne', 'mTwo', 'mThree', 'mFour', 'mFive', 'mSix', 'mSeven', 'mEight', 'mNine'];
  const vec = { ...Object.fromEntries(steps.map((name, index) => [name, { args: 0, body: index + 1 < steps.length ? `\\${steps[index + 1]}` : '\\vec{x}' }])), vec: { args: 1, body: '\\mathbf{#1}' } };
  // 1,024 names used before a redefined \textsl.
  const many = Array.from({ length: 1024 }, (_, n) => `m${n.toString(26).replace(/\d/g, digit => String.fromCharCode(113 + Number(digit)))}`);
  const table = Object.fromEntries(many.map(name => [name, { args: 0, body: 'a' }]));
  const textsl = { ...table, textsl: { args: 1, body: 'REPLACED #1' } };
  const uses = many.map(name => `\\${name}`).join(' ');
  for (const [name, version, macros] of [
    ['edit, depth', translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('modelo', 'modelo $\\mOne$'))]), vec],
    ['explanation, depth', explanation('The value $\\mOne$ is bold.', RESULTS_OLD, 'after', 1), vec],
    ['edit, count', translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('casos.', `casos ${uses} \\textsl{hello}.`))]), textsl],
  ] as const) {
    const { change, refusals } = planned(base, version, { macros });
    assert.equal(change, null, name);
    assert.deepEqual(refusals, [MACRO_LIMIT], name);
  }
  // 1,024 names compose, and the record keeps them all.
  const { change, refusals } = planned(base, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('casos.', `casos ${uses}.`))]), { macros: table });
  assert.deepEqual(refusals, []);
  assert.equal(Object.keys(change?.macros ?? {}).length, 1024);
  assert.ok(change && composeFullText(base, [change], BUILD));
  // A record whose macros go past the bounds composes nothing.
  const { change: nine } = planned(base, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW.replace('modelo', 'modelo $\\ma$'))]), { macros: macroChain(9).macros });
  assert.ok(nine);
  assert.ok(composeFullText(base, [nine], BUILD));
  assert.equal(composeFullText(base, [{ ...nine, macros: macroChain(10).macros }], BUILD), null);
});

test('an explanation whose side is neither before nor after is not planned', () => {
  // A version read from somewhere its type is not checked.
  const sideways = JSON.parse(JSON.stringify(explanation(NOTE, RESULTS_OLD, 'after', 1)).replace('"side":"after"', '"side":"inside"')) as ReaderVersion;
  assert.deepEqual(planned(paper(), sideways).refusals, [{ reason: 'invalid-side' }]);
});

// ---- Composing.

test('a composed document is the editor’s, keeps the base’s other fields, and its untouched blocks are the base’s own', () => {
  const base = paper();
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.ok(change);
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.equal(composed.source, 'editor');
  assert.equal(composed.sourceUrl, `papertok-editor://${BUILD}`);
  assert.equal(composed.references, base.references);
  assert.equal(composed.notes, base.notes);
  assert.equal(composed.title, base.title);
  assert.equal(composed.lang, base.lang);
  assert.equal(composed.license, base.license);
  assert.equal(composed.readingIssues, base.readingIssues);
  assert.equal(composed.conversionErrors, base.conversionErrors);
  assert.equal(composed.mathMacros, undefined);
  assert.equal(composed.abstract[0], base.abstract[0]);
  // The figure inside the range stays where it was: as many blocks with letters as new blocks.
  assert.equal(composed.body[4], base.body[4]);
  assert.equal(composed.body[6], base.body[6]);
  assert.equal(composed.body[7], base.body[7]);
  assert.equal(composed.body[8], base.body[8]);
  assert.deepEqual(composed.body.slice(0, 4), [
    { t: 'heading', level: 2, id: 'S1', label: '1', children: [text('Introducción')] },
    p('Uno. Dos (tres). Cuatro.'),
    p(`Trabajos anteriores midieron el efecto${NBSP}[`, citation(1), `] y sus límites${NBSP}[`, citation(2), '].'),
    { t: 'equation', id: 'S1.E1', label: '(1)', mathml: '', tex: 'E=mc^2' },
  ]);
  assert.deepEqual(composed.body[5], p(`La ecuación${NBSP}`, ref('S1.E1', '1'), ' da la energía de todo el sistema.'));
  assert.deepEqual(composed.passages, {
    abstract: ['a0'],
    body: [`e:${ID}:b0`, `e:${ID}:b1`, `e:${ID}:b2`, `e:${ID}:b3`, 'b4', `e:${ID}:b4`, 'b6', 'b7', 'b8'],
  });
  assertNamed(composed);
  assertRoundTrip(base, [], base, change);
});

test('the figure goes after the new blocks when there are fewer of them than blocks with letters', () => {
  const base = body(heading('Setup'), p('The probe sits in the cold room for a whole day.'), figure('F1'), p('Its reading drifts by a little every hour.'), p(FINAL));
  const oldText = 'The probe sits in the cold room for a whole day.\n\nIts reading drifts by a little every hour.';
  const newText = 'La sonda pasa un día entero en la sala fría y su lectura deriva cada hora.';
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.deepEqual(change?.operations.map(({ from, to }) => ({ from, to })), [{ from: 1, to: 3 }]);
  assert.ok(change);
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body.slice(1, 3), [p(newText), base.body[2]]);
  assert.equal(composed.body[2], base.body[2]);
  assert.deepEqual(composed.passages?.body.slice(0, 4), ['b0', `e:${ID}:b0`, 'b2', 'b4']);
});

test('a phrase inside a paragraph is replaced in place, with the punctuation glued to it, and the paragraph keeps its name', () => {
  const base = paper();
  const composed = composeFullText(base, [record({})], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body[1], p('One. Dos (tres). Four.'));
  assert.equal(composed.passages?.body[1], 'b1');
  assert.equal(composed.body[2], base.body[2]);
});

test('opening punctuation glued to a passage goes with it', () => {
  const base = paper();
  // Replace “three)” : the passage starts at its first letter, and “(” goes with it.
  const composed = composeFullText(base, [record({ head: 6, tail: 4, was: reads('three') }, '(tres).')], BUILD);
  assert.deepEqual(composed?.body[1], p('One. Two (tres). Four.'));
});

test('a passage that starts inside a paragraph and ends with the next joins its first block to what stays', () => {
  const base = paper();
  const oldText = String.raw`Four.

Earlier work measured the effect~\cite{alpha} and its limits~\cite{beta}.`;
  const newText = String.raw`Cuatro.

Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{beta}.`;
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.deepEqual(change?.operations, [{
    from: 2, to: 3, head: 11, tail: 0, latex: newText,
    citations: { alpha: { target: 'bib.bib1', text: '1' }, beta: { target: 'bib.bib2', text: '2' } }, labels: {},
    was: reads(`four${EARLIER_LETTERS}`),
    shown: reads(`cuatro${ANTERIORES_LETTERS}`),
  }]);
  assert.ok(change);
  const composed = assertRoundTrip(base, [], base, change);
  assert.deepEqual(composed.body.slice(1, 3), [p('One. Two (three). Cuatro.'), p(`Trabajos anteriores midieron el efecto${NBSP}[`, citation(1), `] y sus límites${NBSP}[`, citation(2), '].')]);
  assert.deepEqual(composed.passages?.body.slice(1, 3), ['b1', `e:${ID}:b0`]);
});

test('a sentence at the end of a paragraph is planned and composed in place', () => {
  const base = paper();
  const newText = 'La segunda prueba falló dos veces antes de pasar.';
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit('The second test failed twice before passing.', newText)]), by);
  assert.deepEqual(change?.operations, [{ from: 9, to: 9, head: 32, tail: 0, latex: newText, citations: {}, labels: {}, was: reads('thesecondtestfailedtwicebeforepassing'), shown: reads('lasegundapruebafallódosvecesantesdepasar') }]);
  assert.ok(change);
  const composed = assertRoundTrip(base, [], base, change);
  assert.deepEqual(composed.body[8], p('The first test passed without trouble. La segunda prueba falló dos veces antes de pasar.'));
  assert.equal(composed.passages?.body[8], 'b8');
});

/** A paragraph with no punctuation, so a hand-written cut of it has nothing beside it to place. */
const BARE = body(heading('Introduction'), p('One two three four'));
/** A record over BARE's paragraph keeping `head` and `tail` of its four words' letters. */
const bare = (head: number, tail: number, latex: string, shown = reads(latexLetters(latex))) => {
  const letters = 'onetwothreefour';
  return record({ from: 1, to: 1, head, tail, was: reads(letters.slice(head, letters.length - tail)), shown }, latex);
};

test('what stays of a paragraph is a paragraph of its own beside a heading', () => {
  const headed = composeFullText(BARE, [bare(3, 0, '\\section*{Dos}\n\nTres cuatro')], BUILD);
  assert.deepEqual(headed?.body, [BARE.body[0], p('One'), { t: 'heading', level: 2, children: [text('Dos')] }, p('Tres cuatro')]);
  assert.deepEqual(headed?.passages?.body, ['b0', 'b1', `e:${ID}:b0`, `e:${ID}:b1`]);
  const tailed = composeFullText(BARE, [bare(3, 4, 'Dos tres\n\n\\section*{Cinco}')], BUILD);
  assert.ok(tailed);
  assert.deepEqual(tailed.body, [BARE.body[0], p('One Dos tres'), { t: 'heading', level: 2, children: [text('Cinco')] }, p('four')]);
  assert.deepEqual(tailed.passages?.body, ['b0', 'b1', `e:${ID}:b0`, `e:${ID}:b1`]);
  assertNamed(tailed);
});

test('emphasis the cut crosses is split, not dropped', () => {
  const base: FullText = { ...paper(), body: [p('Alpha beta ', { t: 'em', children: [text('gamma delta')] }, ' epsilon.')] };
  const composed = composeFullText(base, [record({ from: 1, to: 1, head: 14, tail: 0, was: reads('deltaepsilon') }, 'Nuevo final.')], BUILD);
  assert.deepEqual(composed?.body, [p('Alpha beta ', { t: 'em', children: [text('gamma ')] }, 'Nuevo final.')]);
});

test('an explanation is its title at the level its LaTeX has, the attribution in italics, then its text', () => {
  const base = paper();
  const markdown = `${NOTE}\n\n# A closer look\n\nThe total stays the same.`;
  const change = planPassages(base, explanation(markdown, RESULTS_OLD, 'after', 1), by);
  assert.ok(change);
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body.slice(8, 13), [
    { t: 'heading', level: 3, children: [text('Why the energy is conserved')] },
    p({ t: 'em', children: [text('Written by Claude Code in PaperTok. This text is not part of the published paper.')] }),
    p(NOTE),
    { t: 'heading', level: 4, children: [text('A closer look')] },
    p('The total stays the same.'),
  ]);
  assert.equal(composed.body[13], base.body[8]);
  assert.deepEqual(composed.passages?.body.slice(7, 14), ['b7', `e:${ID}:b0`, `e:${ID}:b1`, `e:${ID}:b2`, `e:${ID}:b3`, `e:${ID}:b4`, 'b8']);
  assertNamed(composed);
});

test('an explanation anchored in the abstract is not planned, nor composed: the PDF prints it inside the abstract', () => {
  const base = paper();
  const abstract = 'We study how small papers behave when an agent rewrites them.';
  for (const [oldText, side] of [[abstract, 'after'], [abstract, 'before'], [`\\end{abstract}\n\n${INTRODUCTION.split('\n')[0]}`, 'before']] as const) {
    const { change, refusals } = planned(base, explanation(NOTE, oldText, side, 0));
    assert.equal(change, null, `${side}: ${oldText}`);
    assert.deepEqual(refusals, [{ reason: 'anchor-in-abstract' }], `${side}: ${oldText}`);
  }
  // A record that puts one there composes nothing.
  assert.equal(composeFullText(base, [insertion({ from: 0, to: -1, was: around('', 'westudyhowsmallpapersbeh') }, NOTE)], BUILD), null);
});

test('the abstract is located too, and the cut between abstract and body stays', () => {
  const base = paper();
  const oldText = 'We study how small papers behave when an agent rewrites them.';
  const newText = 'Estudiamos cómo se comportan los artículos pequeños.\n\nCuando un agente los reescribe.';
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), by);
  assert.deepEqual(change?.operations.map(({ from, to }) => ({ from, to })), [{ from: 0, to: 0 }]);
  assert.ok(change);
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.abstract, [p('Estudiamos cómo se comportan los artículos pequeños.'), p('Cuando un agente los reescribe.')]);
  assert.equal(composed.body.length, base.body.length);
  composed.body.forEach((block, index) => assert.equal(block, base.body[index]));
  assert.deepEqual(composed.passages?.abstract, [`e:${ID}:a0`, `e:${ID}:a1`]);
  assert.deepEqual(composed.passages?.body, base.body.map((_, index) => `b${index}`));
});

test('two changes in a row: the second is planned over the first’s result and composes the same either way', () => {
  const base = paper();
  const first = planPassages(base, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.ok(first);
  const once = composeFullText(base, [first], BUILD);
  assert.ok(once);
  // The second rewrites a paragraph the first already replaced, and one it did not.
  const oldText = String.raw`Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{beta}.`;
  const newText = String.raw`Estudios previos midieron el efecto~\cite{alpha} y también sus límites~\cite{beta}.`;
  const second = planPassages(once, translation(CHAT_SUMMARY, [
    edit(oldText, newText),
    edit('The first test passed without trouble.', 'La primera prueba pasó sin ningún problema.'),
  ]), { id: ID2, author: 'Claude Code' });
  assert.ok(second);
  const twice = assertRoundTrip(base, [first], once, second);
  assert.deepEqual(twice, composeFullText(once, [second], BUILD));
  assert.deepEqual(twice.body[2], p(`Estudios previos midieron el efecto${NBSP}[`, citation(1), `] y también sus límites${NBSP}[`, citation(2), '].'));
  // A paragraph replaced again takes the second change's name; every other block keeps its own.
  assert.deepEqual(twice.passages?.body, [
    `e:${ID}:b0`, `e:${ID}:b1`, `e:${ID2}:b0`, `e:${ID}:b3`, 'b4', `e:${ID}:b4`, 'b6', 'b7', 'b8',
  ]);
  assert.deepEqual(twice.body[8], p('La primera prueba pasó sin ningún problema. The second test failed twice before passing.'));
  assertNamed(twice);
});

test('a document with title-page blocks left out keeps their names through composing', () => {
  const base = { ...paper(), leftOut: [0] };
  // The default record keeps its paragraph, and so its name: every name is the base's.
  const composed = composeFullText(base, [record({})], BUILD);
  assert.ok(composed);
  assert.equal(composed.leftOut, undefined);
  assert.deepEqual(composed.passages?.body, base.body.map((_, index) => bodyPassage(base, index)));
  assert.equal(composed.passages?.body[0], 'b1');
});

test('a paragraph cut at one end only keeps its name and its own text beside a heading, an equation or a list', () => {
  const atTail = (latex: string, shown?: ReturnType<typeof reads>) => composeFullText(BARE, [bare(0, 4, latex, shown)], BUILD);
  const atHead = (latex: string) => composeFullText(BARE, [bare(3, 0, latex)], BUILD);
  const headedTail = atTail('\\section*{Uno}\n\nDos tres');
  assert.deepEqual(headedTail?.body.slice(1), [{ t: 'heading', level: 2, children: [text('Uno')] }, p('Dos tres four')]);
  assert.deepEqual(headedTail?.passages?.body.slice(1), [`e:${ID}:b0`, 'b1']);
  const onlyHeading = atTail('\\section*{Uno dos}');
  assert.deepEqual(onlyHeading?.body.slice(1), [{ t: 'heading', level: 2, children: [text('Uno dos')] }, p('four')]);
  assert.deepEqual(onlyHeading?.passages?.body.slice(1), [`e:${ID}:b0`, 'b1']);
  const equation = atTail('\\[x=1\\]', reads(F));
  assert.deepEqual(equation?.body.slice(1), [{ t: 'equation', mathml: '', tex: 'x=1' }, p('four')]);
  assert.deepEqual(equation?.passages?.body.slice(1), [`e:${ID}:b0`, 'b1']);
  const headedHead = atHead('Dos tres\n\n\\section*{Cuatro}');
  assert.deepEqual(headedHead?.body.slice(1), [p('One Dos tres'), { t: 'heading', level: 2, children: [text('Cuatro')] }]);
  assert.deepEqual(headedHead?.passages?.body.slice(1), ['b1', `e:${ID}:b0`]);
  const list = atHead('\\begin{itemize}\\item dos tres\\item cuatro\\end{itemize}');
  assert.deepEqual(list?.body.slice(1).map(block => block.t), ['p', 'list']);
  assert.deepEqual(list?.body[1], p('One'));
  assert.deepEqual(list?.passages?.body.slice(1), ['b1', `e:${ID}:b0`]);
  for (const doc of [headedTail, onlyHeading, equation, headedHead, list]) {
    assert.ok(doc);
    assertNamed(doc);
    assert.ok(doc.body.every(block => block.t !== 'p' || block.children.length > 0), 'no empty paragraph');
  }
});

test('an edge inside a word composes nothing, and is not planned', () => {
  const base: FullText = { ...paper(), body: [p('Another.')] };
  assert.equal(composeFullText(base, [record({ from: 1, to: 1, head: 3, tail: 2, was: reads('the') })], BUILD), null);
  const doc = paper();
  assert.equal(planPassages(doc, translation(CHAT_SUMMARY, [edit('arlier work measured the effect', 'ajo medido el efecto')]), by), null);
  // The same words from the start of the word are planned.
  assert.ok(planPassages(doc, translation(CHAT_SUMMARY, [edit('Earlier work measured the effect', 'Trabajo anterior midió el efecto')]), by));
});

test('no plan for an edge on a block that is not a paragraph', () => {
  // The edge falls between two whole words: inside a paragraph it is a place, inside a heading it is not.
  const rest = 'The first test passed without trouble and the second one failed.';
  const oldText = `earlier work\n\n${rest}`;
  const newText = 'trabajo anterior\n\nLa primera prueba pasó sin problemas y la segunda falló.';
  const version = translation(CHAT_SUMMARY, [edit(oldText, newText)]);
  const first = (block: Block): FullText => ({ ...paper(), abstract: [], body: [block, p(rest)] });
  assert.ok(planPassages(first(p('Related earlier work')), version, by));
  assert.equal(planPassages(first(heading('Related earlier work')), version, by), null);
});

test('no plan for an explanation whose anchor ends or starts inside a paragraph on the side it goes', () => {
  const doc = paper();
  const anchor = 'The first test passed without trouble.';
  assert.equal(planned(doc, explanation(NOTE, anchor, 'after', 1)).reason, 'anchor-inside-block');
  assert.ok(planPassages(doc, explanation(NOTE, anchor, 'before', 1), by));
  const second = 'The second test failed twice before passing.';
  assert.equal(planned(doc, explanation(NOTE, second, 'before', 1)).reason, 'anchor-inside-block');
  assert.ok(planPassages(doc, explanation(NOTE, second, 'after', 1), by));
});

test('an explanation whose Markdown gives the Reader nothing is not planned and composes nothing', () => {
  const doc = paper();
  assert.equal(planned(doc, explanation('\n\n', RESULTS_OLD, 'after', 1)).reason, 'empty-insertion');
  const was = around(RESULTS_LETTERS, TESTS_LETTERS);
  assert.equal(composeFullText(doc, [insertion({ was }, '   ')], BUILD), null);
  assert.ok(composeFullText(doc, [insertion({ was }, 'Energy is conserved.')], BUILD));
});

test('one change in the abstract and the body counts its new blocks once, in document order', () => {
  const doc = paper();
  const abstractOld = 'We study how small papers behave when an agent rewrites them.';
  const abstractNew = 'Estudiamos cómo se comportan los artículos pequeños.';
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit(RESULTS_OLD, RESULTS_NEW), edit(abstractOld, abstractNew)]), by);
  assert.deepEqual(change?.operations.map(({ from, to }) => ({ from, to })), [{ from: 0, to: 0 }, { from: 8, to: 8 }]);
  assert.ok(change);
  const composed = assertRoundTrip(doc, [], doc, change);
  assert.deepEqual(composed.passages?.abstract, [`e:${ID}:a0`]);
  assert.equal(composed.passages?.body[7], `e:${ID}:b1`);
});

test('a place that reads otherwise than when it was planned composes nothing', () => {
  const base = paper();
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), letters: 9 } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), start: 'twothrex' } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), end: 'twothrex' } })], BUILD), null);
  // A paragraph the parser now splits in two: the planned indices are still in range, the place is not the same.
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.ok(change && composeFullText(base, [change], BUILD));
  const split: FullText = { ...base, body: [base.body[0], base.body[1], p('Earlier work measured the effect.'), p('And its limits.'), ...base.body.slice(3)] };
  assert.equal(composeFullText(split, [change], BUILD), null);
});

test('a record whose published headings or equations are not the place\'s own composes nothing', () => {
  const base = paper();
  const change = planPassages(base, translation(CHAT_SUMMARY, [edit(INTRODUCTION, INTRODUCCION)]), by);
  assert.ok(change && composeFullText(base, [change], BUILD));
  const [operation] = change.operations;
  const altered: Partial<PassageOperation>[] = [
    { headings: [{ id: 'S1', label: '1', level: 3 }] },
    { headings: [{ id: 'S1', label: '1', level: 1 }] },
    { headings: [{ id: 'S1', label: '7', level: 2 }] },
    { headings: [{ id: 'S2', label: '1', level: 2 }] },
    { equations: [{ id: 'S1.E1', label: '(9)' }] },
    { equations: undefined },
  ];
  for (const fields of altered) {
    assert.equal(composeFullText(base, [{ ...change, operations: [{ ...operation, ...fields }] }], BUILD), null, JSON.stringify(fields));
  }
});

test('changes that define one macro two ways compose nothing: one preamble builds the PDF', () => {
  const doc = body(
    heading('Introduction', { id: 'S1', label: '1' }),
    p('The first test passed without trouble. The second test failed twice before passing.'),
    p('Nothing else to report here at this point in the paper.'),
  );
  const first = planPassages(doc, translation(CHAT_SUMMARY, [edit('The first test passed without trouble.', String.raw`The first test passed in \Q.`)]), { ...by, macros: { Q: { args: 0, body: 'Rationals' } } });
  const second = planPassages(doc, translation(CHAT_SUMMARY, [edit('Nothing else to report here at this point in the paper.', String.raw`Nothing else in \Q to report.`)]), { ...by, id: ID2, macros: { Q: { args: 0, body: 'Quarks' } } });
  const same = planPassages(doc, translation(CHAT_SUMMARY, [edit('Nothing else to report here at this point in the paper.', String.raw`Nothing else in \Q to report.`)]), { ...by, id: ID2, macros: { Q: { args: 0, body: 'Rationals' } } });
  assert.ok(first && second && same);
  assert.equal(composeFullText(doc, [first, second], BUILD), null);
  assert.ok(composeFullText(doc, [first, same], BUILD));
});

test('an edit that adds or takes away a paragraph break at its edge is not skipped, and not planned', () => {
  const doc = body(heading('Introduction'), p('The first test passed without trouble. The second test failed twice before passing.'), p(FINAL));
  const trailing = edit('The first test passed without trouble.', 'The first test passed without trouble.\n\n');
  const other = edit(FINAL, 'El párrafo final tiene palabras de sobra para encontrarlo.');
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [trailing, other])).refusals, [{ reason: 'paragraph-break-at-edge' }]);
  const joined = edit('The first test passed without trouble. The second test failed twice before passing.\n\n', 'The first test passed without trouble. The second test failed twice before passing.');
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [joined])).refusals, [{ reason: 'paragraph-break-at-edge' }]);
  // A lone line end at an edge is a space: skipped.
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit('The first test passed without trouble.', 'The first test passed without trouble.\n'), other])).refusals, []);
});

test('a record whose LaTeX reads otherwise than shown, or whose operations overlap, composes nothing', () => {
  const base = paper();
  const fits = record({});
  assert.ok(composeFullText(base, [fits], BUILD));
  // Replacing the stored LaTeX without changing shown refuses to compose.
  assert.equal(composeFullText(base, [{ ...fits, operations: [{ ...fits.operations[0], latex: 'Algo distinto.' }] }], BUILD), null);
  // Perturbing any field of shown refuses to compose.
  assert.equal(composeFullText(base, [record({ shown: { ...reads('dostres'), letters: 8 } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ shown: { ...reads('dostres'), start: 'dostrex' } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ shown: { ...reads('dostres'), end: 'dostrex' } })], BUILD), null);
  // Two operations on distinct blocks compose; on the same block they do not.
  const firstOp = record({}, 'Primer bloque.').operations[0];
  const secondOp = record({ from: 3, to: 3, head: 0, tail: 0, was: reads(EARLIER_LETTERS) }, 'Segundo bloque.').operations[0];
  assert.ok(composeFullText(base, [{ id: ID, operations: [firstOp, secondOp] }], BUILD));
  assert.equal(composeFullText(base, [{ id: ID, operations: [firstOp, { ...secondOp, from: 2, to: 2 }] }], BUILD), null);
});

test('no plan when the old text also appears in a figure or table caption, a table cell, or a note', () => {
  const sentence = 'The trained network beats every baseline on the test set.';
  const rewritten = 'The trained network loses to one baseline on the test set.';
  const plain = body(heading('Results'), p(sentence));
  const withFigureCaption = body(heading('Results'), p(sentence), { t: 'figure', id: 'F1', images: [{ src: 'x.png' }], caption: [text(sentence)] });
  const withSubfigureCaption = body(heading('Results'), p(sentence), { t: 'figure', id: 'F1', images: [{ src: 'x.png', caption: [text(sentence)] }], caption: [text('Overview.')] });
  const withTableCaption = body(heading('Results'), p(sentence), { t: 'table', id: 'T1', caption: [text(sentence)], rows: [[{ header: true, colSpan: 1, rowSpan: 1, content: [text('Model')] }]] });
  const withTableCell = body(heading('Results'), p(sentence), { t: 'table', id: 'T1', caption: [text('Table 1.')], rows: [[{ header: false, colSpan: 1, rowSpan: 1, content: [text(sentence)] }]] });
  const withNote: FullText = { ...plain, notes: [{ id: 'fn1', label: '1', content: [text(sentence)] }] };

  // Without the duplicate in a caption, cell or note, both a rewrite and an explanation plan.
  assert.ok(planPassages(plain, translation(CHAT_SUMMARY, [edit(sentence, rewritten)]), by));
  assert.ok(planPassages(plain, explanation(NOTE, sentence, 'after', 1), by));

  for (const [label, doc] of [
    ['figure caption', withFigureCaption],
    ['subfigure caption', withSubfigureCaption],
    ['table caption', withTableCaption],
    ['table cell', withTableCell],
    ['note', withNote],
  ] as const) {
    assert.equal(planPassages(doc, translation(CHAT_SUMMARY, [edit(sentence, rewritten)]), by), null, `edit: ${label}`);
    assert.equal(planPassages(doc, explanation(NOTE, sentence, 'after', 1), by), null, `explanation: ${label}`);
  }

  // A standalone \caption edit never matches a body paragraph with the same words.
  const captionEdit = edit(String.raw`\caption{${sentence}}`, String.raw`\caption{${rewritten}}`);
  assert.equal(planPassages(plain, translation(CHAT_SUMMARY, [captionEdit]), by), null);
  assert.equal(planPassages(withFigureCaption, translation(CHAT_SUMMARY, [captionEdit]), by), null);

  // The duplicate check also covers the document title, joined table rows and joined figure text.
  const withTitle: FullText = { ...body(heading('Results'), p(`${sentence} It is the topic.`)), title: { t: 'heading', level: 1, children: [text(sentence)] } };
  assert.equal(planPassages(withTitle, translation(CHAT_SUMMARY, [edit(String.raw`\title{${sentence}}`, rewritten)]), by), null);
  assert.equal(planPassages(withTitle, explanation(NOTE, sentence, 'after', 1), by), null);

  const rowBody = 'Mean accuracy of the whole ensemble 0.91 on the test set.';
  const rowNew = 'Mean accuracy of the whole ensemble 0.55 on the test set.';
  const withTableRow = body(heading('Results'), p(rowBody), {
    t: 'table', id: 'T1', caption: [text('Scores.')],
    rows: [[
      { header: false, colSpan: 1, rowSpan: 1, content: [text('Mean accuracy of the whole ensemble')] },
      { header: false, colSpan: 1, rowSpan: 1, content: [text('0.91 on the test set')] },
    ]],
  });
  assert.equal(planPassages(withTableRow, translation(CHAT_SUMMARY, [edit(String.raw`Mean accuracy of the whole ensemble & 0.91 on the test set \\`, rowNew)]), by), null);

  const withJoinedFigure = body(heading('Results'), p('Left panel shows loss. Right panel shows accuracy.'), {
    t: 'figure', id: 'F1',
    images: [{ src: 'x.png', caption: [text('Left panel shows loss.')] }],
    caption: [text('Right panel shows accuracy.')],
  });
  assert.equal(planPassages(withJoinedFigure, translation(CHAT_SUMMARY, [edit('Left panel shows loss. Right panel shows accuracy.', 'Left panel shows error. Right panel shows score.')]), by), null);
});

// ---- What an insertion reads around its place.

test('an explanation before a paragraph behind two figures composes nothing over a base whose earlier paragraph was split', () => {
  const base = body(heading('Methods'), p('Alpha words come first. Beta words follow them.'), figure('A'), figure('B'), p(FINAL));
  const change = planPassages(base, explanation(NOTE, FINAL, 'before', 1), by);
  assert.ok(change);
  assert.deepEqual(change.operations[0].was, around('alphawordscomefirstbetawordsfollowthem', FINAL_LETTERS));
  assert.equal(composeFullText(base, [change], BUILD)?.body[4].t, 'heading');
  const split = body(heading('Methods'), p('Alpha words come first.'), p('Beta words follow them.'), figure('A'), figure('B'), p(FINAL));
  assert.equal(composeFullText(split, [change], BUILD), null);
});

test('an explanation before a paragraph behind an equation composes nothing over a base with paragraphs added before it', () => {
  const base = body(heading('Methods'), display('x=1'), p('Middle words here.'), display('y=2'), p(FINAL));
  const change = planPassages(base, explanation(NOTE, FINAL, 'before', 1), by);
  assert.ok(change);
  assert.deepEqual(change.operations[0].was, around(`middlewordshere${F}`, FINAL_LETTERS));
  assert.ok(composeFullText(base, [change], BUILD));
  const longer = body(p('An added opening paragraph.'), p('Another added paragraph.'), heading('Methods'), display('x=1'), p('Middle words here.'), display('y=2'), p(FINAL));
  assert.equal(composeFullText(longer, [change], BUILD), null);
});

test('an insertion at the start or the end of a document reads to that end', () => {
  const base = body(figure('A'), p(FINAL), figure('B'));
  const first = planPassages(base, explanation(NOTE, FINAL, 'before', 1), by);
  assert.deepEqual(first?.operations[0], { from: 1, to: 0, head: 0, tail: 0, citations: {}, labels: {}, was: around('', FINAL_LETTERS), shown: reads(`${EXPLAINED}${NOTE_LETTERS}`) });
  const atStart = insertion({ from: 0, to: -1, was: around('', FINAL_LETTERS) }, NOTE);
  assert.equal(composeFullText(base, [atStart], BUILD)?.body[0].t, 'heading');
  const atEnd = insertion({ from: 3, to: 2, was: around(FINAL_LETTERS, '') }, NOTE);
  assert.equal(composeFullText(base, [atEnd], BUILD)?.body[3].t, 'heading');
  assert.equal(composeFullText(body(figure('A'), p('Some other paragraph text here.'), figure('B')), [atEnd], BUILD), null);
});

test('an explanation planned at the very start or the very end of a document reads its place at that end', () => {
  const start = body(p(FINAL), heading('Methods'));
  const before = planPassages(start, explanation(NOTE, FINAL, 'before', 1), by);
  assert.deepEqual(before?.operations[0].was, around('', FINAL_LETTERS));
  assert.ok(before);
  assert.equal(composeFullText(start, [before], BUILD)?.body[0].t, 'heading');
  const end = body(heading('Methods'), p(FINAL));
  const after = planPassages(end, explanation(NOTE, FINAL, 'after', 1), by);
  assert.deepEqual(after?.operations[0], { from: 2, to: 1, head: 0, tail: 0, citations: {}, labels: {}, was: around(FINAL_LETTERS, ''), shown: reads(`${EXPLAINED}${NOTE_LETTERS}`) });
  assert.ok(after);
  assert.equal(composeFullText(end, [after], BUILD)?.body[2].t, 'heading');
});

test('an explanation composes nothing over a base whose block boundary moved inside what it reads', () => {
  const conclusion = 'We conclude that the method works. Future work will extend it.';
  const last = body(heading('Conclusion'), p(conclusion));
  const atEnd = planPassages(last, explanation(NOTE, conclusion, 'after', 1), by);
  assert.ok(atEnd && composeFullText(last, [atEnd], BUILD));
  assert.equal(composeFullText(body(heading('Conclusion'), p('We conclude that the method works.'), p('Future work will extend it.')), [atEnd], BUILD), null);
  const figures = body(heading('Methods'), p(FINAL), figure('A'), figure('B'), figure('C'));
  const behind = planPassages(figures, explanation(NOTE, FINAL, 'after', 1), by);
  assert.ok(behind && composeFullText(figures, [behind], BUILD));
  assert.equal(composeFullText(body(heading('Methods'), p('The final paragraph has'), p('enough words to be found.'), figure('A'), figure('B'), figure('C')), [behind], BUILD), null);
  const pair = body(heading('Methods'), p('Alpha words. Beta words.'), p('Gamma words here.'));
  const between = planPassages(pair, explanation(NOTE, 'Alpha words. Beta words.', 'after', 1), by);
  assert.ok(between && composeFullText(pair, [between], BUILD));
  assert.equal(composeFullText(body(heading('Methods'), p('Alpha words.'), p('Beta words. Gamma words here.')), [between], BUILD), null);
});

test('an explanation composes nothing over a base whose boundary moved between long sentences', () => {
  const first = 'The first sentence of the long paragraph says something.';
  const second = 'The second sentence of that paragraph says something else.';
  const third = 'The third sentence is a paragraph long enough to fill the window.';
  const base = body(heading('Methods'), p(`${first} ${second}`), p(third), p('Tail.'));
  const change = planPassages(base, explanation(NOTE, `${first} ${second}`, 'after', 1), by);
  assert.ok(change);
  assert.deepEqual(change.operations[0].was, around('thefirstsentenceofthelongparagraphsayssomethingthesecondsentenceofthatparagraphsayssomethingelse', 'thethirdsentenceisaparagraphlongenoughtofillthewindow'));
  assert.equal(composeFullText(base, [change], BUILD)?.body[2].t, 'heading');
  assert.equal(composeFullText(body(heading('Methods'), p(first), p(`${second} ${third}`), p('Tail.')), [change], BUILD), null);
});

test('an explanation composes nothing at a stale index when a block far from its place was split', () => {
  const first = 'The first long paragraph before the place has many words in it.';
  const second = 'The second long paragraph after the place has many words as well.';
  const opening = 'An opening paragraph far from the place. It has two sentences.';
  const base = body(p(opening), heading('Methods'), p(first), p(second), p('Tail words here.'));
  const change = planPassages(base, explanation(NOTE, first, 'after', 1), by);
  assert.ok(change && composeFullText(base, [change], BUILD));
  const split = body(p('An opening paragraph far from the place.'), p('It has two sentences.'), heading('Methods'), p(first), p(second), p('Tail words here.'));
  assert.equal(composeFullText(split, [change], BUILD), null);
});

test('an insertion between two figures reads the paragraphs either side of them', () => {
  const base = body(p('Alpha words come first.'), figure('A'), figure('B'), p(FINAL));
  const between = insertion({ from: 2, to: 1, was: around('alphawordscomefirst', FINAL_LETTERS) }, NOTE);
  const composed = composeFullText(base, [between], BUILD);
  assert.deepEqual(composed?.body.map(block => block.t), ['p', 'figure', 'heading', 'p', 'p', 'figure', 'p']);
  assert.equal(composeFullText(body(p('Alpha words come first.'), figure('A'), figure('B'), p('Another last paragraph here.')), [between], BUILD), null);
});

test('an insertion into a document without letters reads nothing there, and composes', () => {
  const base = body(figure('A'));
  const into = insertion({ from: 0, to: -1, was: around('', '') }, NOTE);
  assert.deepEqual(composeFullText(base, [into], BUILD)?.body.map(block => block.t), ['heading', 'p', 'p', 'figure']);
});

// ---- Letters written in more than one unit.

test('a paragraph with a letter written in two units is cut at the edges around it', () => {
  for (const [lead, head] of [['Lead 𠀀 words.', 11], ['Lead 𐌰𐌱 words.', 13], ['Lead İstanbul words.', 18]] as const) {
    const base = body(p(`${lead} Gamma delta epsilon zeta here. Tail words now.`));
    const change = planPassages(base, translation(CHAT_SUMMARY, [edit('Gamma delta epsilon zeta here.', 'Gama delta épsilon zeta aquí.')]), by);
    assert.equal(change?.operations[0].head, head, lead);
    assert.ok(change);
    assert.deepEqual(composeFullText(base, [change], BUILD)?.body, [p(`${lead} Gama delta épsilon zeta aquí. Tail words now.`)], lead);
  }
});

test('an edge inside a letter written in two units composes nothing', () => {
  const base = body(p('Lead 𠀀 words. Gamma delta epsilon zeta here.'));
  assert.equal(composeFullText(base, [record({ from: 0, to: 0, head: 5, tail: 0, was: reads('words') })], BUILD), null);
});

// ---- Records that do not fit.

test('a record that does not fit the document composes nothing', () => {
  const base = paper();
  const fits = record({});
  assert.ok(composeFullText(base, [fits], BUILD));
  const why = { title: 'Why', level: 1, author: 'Claude Code' };
  const cases: unknown[] = [
    record({ to: 99, from: 2 }),
    record({ from: -1 }),
    record({ from: 4, to: 2 }),
    record({ from: 1.5 }),
    record({ head: 40 }),
    record({ head: 11, tail: 4 }),
    record({ head: -1 }),
    record({ from: 1, to: 1, head: 2, tail: 0 }),
    record({}, 'Dos (tres).', 'NOT-HEX-0123456'),
    record({}, 'Dos (tres).', '0123456789ABCDEF'),
    record({ from: 3, to: 2, head: 1, tail: 0 }),
    // An edit carries its LaTeX and no Markdown.
    malformed({ latex: undefined }),
    malformed({ latex: '' }),
    malformed({ latex: 7 }),
    { ...record({}), markdown: 'Dos (tres).' },
    { ...record({}), markdown: 7 },
    // Macros the Mac app would not store.
    { ...record({}), macros: { 'not a name': { args: 0, body: 'x' } } },
    { ...record({}), macros: { name: { args: 10, body: 'x' } } },
    { ...record({}), macros: { name: { args: 0, body: 'x'.repeat(401) } } },
    { ...record({}), macros: { name: { args: 0 } } },
    { ...record({}), macros: 'none' },
    // Links and published numbering of the wrong shape.
    malformed({ citations: 'alpha' }),
    malformed({ citations: { alpha: { target: 7, text: '1' } } }),
    malformed({ citations: { alpha: 'bib.bib1' } }),
    malformed({ labels: { 'ref:eq:energy': 5 } }),
    malformed({ footnotes: [{ id: 'fn9', label: '1' }] }),
    malformed({ footnotes: 'fn1' }),
    malformed({ headings: [{ level: 7 }] }),
    malformed({ headings: [{ level: 0 }] }),
    malformed({ headings: [{ id: 7, level: 2 }] }),
    malformed({ equations: [{ id: 'S1.E1' }] }),
    malformed({ equations: 'one' }),
    malformed({ was: undefined }),
    malformed({ was: { letters: '8', start: 'twothree', end: 'twothree' } }),
    malformed({ was: { letters: 8, start: 8, end: 'twothree' } }),
    malformed({ shown: undefined }),
    malformed({ shown: { letters: '7', start: 'dostres', end: 'dostres' } }),
    malformed({ shown: { letters: 7, start: 7, end: 'dostres' } }),
    // An explanation carries no head or tail, no LaTeX, no links and no published numbering.
    insertion({ from: 3, to: 2, head: 1, was: reads(EARLIER_LETTERS) }, NOTE),
    insertion({ latex: NOTE, was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE),
    insertion({ citations: { alpha: { target: 'bib.bib1', text: '1' } }, was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE),
    insertion({ footnotes: [{ id: 'fn1', label: '1' }], was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE),
    insertion({ headings: [{ level: 2 }], was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE),
    { ...insertion({ was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE), markdown: undefined },
    { ...insertion({ was: around(RESULTS_LETTERS, TESTS_LETTERS) }, NOTE), heading: { ...why, level: 9 } },
    { ...record({}), operations: [] },
    { ...record({}), operations: [record({}).operations[0], record({}).operations[0]] },
    { ...record({}), operations: [{ ...record({}).operations[0], from: 3, to: 3, head: 0, tail: 0 }, { ...record({}).operations[0], from: 2, to: 2, head: 0, tail: 0 }] },
    { ...record({}), heading: why },
    { ...record({}), operations: 'none' },
    null,
    'change',
  ];
  for (const change of cases) assert.equal(composeFullText(base, [change as PassageChange], BUILD), null, JSON.stringify(change));
  assert.equal(composeFullText(base, [fits, fits], BUILD), null, 'two changes with one id');
  assert.equal(Reflect.apply(composeFullText, undefined, [base, 'changes', BUILD]), null);
  assert.equal(composeFullText(base, [], BUILD), null, 'no change is the published text, not My version');
});

test('an edit that uses a paper macro whose body numbers something is not planned, through another macro too', () => {
  const base = paper();
  const detail = 'the edit uses a macro that numbers';
  const EARLIER = String.raw`Earlier work measured the effect~\cite{alpha} and its limits~\cite{beta}.`;
  const cases: [string, string, PlanPassagesBy['macros'], PassageRefusal][] = [
    [EARLIER, String.raw`Como en \Ref{beta}, el efecto~\cite{alpha} y sus límites~\cite{beta} se midieron.`,
      { Ref: { args: 1, body: String.raw`Ref.~\cite{#1}` } }, { reason: 'cite-count-mismatch', token: '\\Ref', detail }],
    [EARLIER, String.raw`El efecto~\cite{alpha} y sus límites~\cite{beta} se midieron, como~\citeB{}.`,
      { citeB: { args: 0, body: String.raw`\cite{b}` } }, { reason: 'cite-count-mismatch', token: '\\citeB', detail }],
    [EARLIER, String.raw`Sus límites~\mycite{beta} y el efecto~\cite{alpha} se midieron~\cite{beta}.`,
      { mycite: { args: 1, body: String.raw`\cite{#1}` } }, { reason: 'cite-count-mismatch', token: '\\mycite', detail }],
    // The label moves from the formula to the sentence after it: the skeleton of the text alone is the same.
    [String.raw`\begin{equation}E=mc^2\eqlab\end{equation}
Equation~\ref{eq:energy} gives the energy of the whole system.`, String.raw`\begin{equation}E=mc^2\end{equation}
La ecuación~\ref{eq:energy} da la energía de todo el sistema.\eqlab`,
    { eqlab: { args: 0, body: String.raw`\label{eq:energy}` } }, { reason: 'ref-count-mismatch', token: '\\eqlab', detail }],
    // Through another macro's body: the one that numbers is named.
    [EARLIER, String.raw`El efecto~\cite{alpha} y sus límites~\cite{beta} se midieron \outer.`,
      { outer: { args: 0, body: String.raw`\inner{beta}` }, inner: { args: 1, body: String.raw`\cite{#1}` } }, { reason: 'cite-count-mismatch', token: '\\inner', detail }],
  ];
  for (const [oldText, newText, macros, refusal] of cases) {
    const { change, refusals } = planned(base, translation(CHAT_SUMMARY, [edit(oldText, newText)]), { macros });
    assert.equal(change, null, newText);
    assert.deepEqual(refusals, [refusal], newText);
  }
});

test('an explanation that numbers something of the paper is not planned; an unnumbered heading and a numbered list compose', () => {
  const base = paper();
  const energy = planned(base, explanation('Energy:\n\n$$x \\label{eq:energy}$$', RESULTS_OLD, 'after', 1));
  assert.equal(energy.change, null);
  assert.deepEqual(energy.refusals, [{ reason: 'ref-count-mismatch', token: 'label:eq:energy', detail: 'the explanation numbers the paper' }]);
  const hidden = planned(base, explanation('The energy $x\\lab$ stays.', RESULTS_OLD, 'after', 1), { macros: { lab: { args: 0, body: '\\label{eq:x}' } } });
  assert.equal(hidden.change, null);
  assert.deepEqual(hidden.refusals, [{ reason: 'ref-count-mismatch', token: '\\lab', detail: 'the explanation uses a macro that numbers' }]);
  // A stored explanation whose Markdown was changed to number something composes nothing.
  const plain = planned(base, explanation('Energy:\n\n$$x$$', RESULTS_OLD, 'after', 1)).change;
  assert.ok(plain && composeFullText(base, [plain], BUILD));
  assert.equal(composeFullText(base, [{ ...plain, markdown: 'Energy:\n\n$$x \\label{eq:energy}$$' }], BUILD), null);
  const listed = planned(base, explanation('# Steps\n\n1. First step.\n2. Second step.', RESULTS_OLD, 'after', 1));
  assert.deepEqual(listed.refusals, []);
  assert.ok(listed.change && composeFullText(base, [listed.change], BUILD));
});

test('beside a cut, a published character stays where the old text leaves it and is replaced where the old text holds it', () => {
  const doc = body(
    heading('Introduction'),
    p('We saw that (the method converges quickly) in all of the runs we made.'),
    p('Results were “clearly better than the baseline” in every case we tried.'),
    p('The first test passed; the second test failed twice before passing.'),
    p('The third test passed without any trouble at all in the lab.'),
    p('(The second test failed twice before passing in the end.)'),
  );
  const composed = (oldText: string, newText: string) => {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, [], oldText);
    assert.ok(change, oldText);
    return composeFullText(doc, [change], BUILD)?.body;
  };
  assert.deepEqual(composed('the method converges quickly', 'el método converge rápido')?.[1], p('We saw that (el método converge rápido) in all of the runs we made.'));
  assert.deepEqual(composed('clearly better than the baseline', 'claramente mejores que la referencia')?.[2], p('Results were “claramente mejores que la referencia” in every case we tried.'));
  assert.deepEqual(composed('The first test passed', 'La primera prueba pasó')?.[3], p('La primera prueba pasó; the second test failed twice before passing.'));
  assert.deepEqual(composed('The first test passed;', 'La primera prueba pasó;')?.[3], p('La primera prueba pasó; the second test failed twice before passing.'));
  assert.deepEqual(composed('The third test passed without any trouble at all in the lab', 'La tercera prueba pasó sin ningún problema en el laboratorio')?.[4],
    p('La tercera prueba pasó sin ningún problema en el laboratorio.'));
  assert.deepEqual(composed('The second test failed twice before passing in the end.)', 'La segunda prueba falló dos veces.)')?.[5], p('(La segunda prueba falló dos veces.)'));
  // The old text holds the “;” and the new one drops it, or the old text's edge says more than the paper there.
  const refusal = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit('The first test passed;', 'La primera prueba pasó')])).refusals, [refusal]);
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit('The third test passed without any trouble at all in the lab', 'La tercera prueba pasó sin ningún problema en el laboratorio.')])).refusals, [refusal]);
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit('The first test passed:', 'La primera prueba pasó:')])).refusals, [refusal]);
  // A command beside the edge the published text shows otherwise: what it prints there is not known.
  const percent = body(heading('Introduction'), p('The rate rose to 50%. The second test failed twice before passing.'));
  assert.deepEqual(planned(percent, translation(CHAT_SUMMARY, [edit(String.raw`The rate rose to 50\%`, String.raw`La tasa subió al 50\%`)])).refusals, [refusal]);
});

test('an explanation goes in only where its anchor ends its block, counting citations, notes, formulas and punctuation', () => {
  const doc: FullText = {
    ...body(
      heading('Introduction'),
      p('Several groups measured this effect long before we did ', citation(3), '.'),
      p('The first test passed without trouble and the run was stable', { t: 'sup', children: [ref('fn1', '1')] }, '.'),
      p(citation(2), ' showed that the second test fails twice before passing.'),
      p('Our method converges for every input we tried ', math('x>0'), '.'),
      p('The first test passed without any trouble at all in the lab.'),
      p('(The second test failed twice before passing in the end.)'),
    ),
    notes: [{ id: 'fn1', label: '1', content: [text('Measured twice.')] }],
  };
  const refused = [
    ['Several groups measured this effect long before we did', 'after'],
    ['The first test passed without trouble and the run was stable', 'after'],
    ['showed that the second test fails twice before passing.', 'before'],
    ['Our method converges for every input we tried', 'after'],
    ['The first test passed without any trouble at all in the lab', 'after'],
    ['The second test failed twice before passing in the end.)', 'before'],
  ] as const;
  for (const [oldText, side] of refused) {
    const { change, refusals } = planned(doc, explanation('Body text.', oldText, side, 1));
    assert.equal(change, null, oldText);
    assert.deepEqual(refusals, [{ reason: 'anchor-inside-block' }], oldText);
  }
  for (const [oldText, side] of [
    [String.raw`Several groups measured this effect long before we did~\cite{gamma}.`, 'after'],
    ['The first test passed without any trouble at all in the lab.', 'after'],
    ['(The second test failed twice before passing in the end.)', 'before'],
  ] as const) {
    const { change, refusals } = planned(doc, explanation('Body text.', oldText, side, 1));
    assert.deepEqual(refusals, [], oldText);
    assert.ok(change && composeFullText(doc, [change], BUILD), oldText);
  }
});

test('a paragraph break added where the edit ends its block composes; taken away there, or added inside a paragraph, it is refused', () => {
  const A = 'The first test passed without any trouble at all in the lab.';
  const doc = body(heading('Introduction'), p(A), p('The second test failed twice before passing in the end.'));
  const spanish = 'La primera prueba pasó sin problemas en el laboratorio.';
  for (const newText of [`${spanish}\n\n`, `\n\n${spanish}`]) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(A, newText)]));
    assert.deepEqual(refusals, [], JSON.stringify(newText));
    assert.ok(change);
    assert.deepEqual(composeFullText(doc, [change], BUILD)?.body.slice(1), [p(spanish), doc.body[2]], JSON.stringify(newText));
  }
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(`${A}\n\n`, spanish)])).refusals, [{ reason: 'paragraph-break-at-edge' }]);
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit('The first test passed', 'La primera prueba pasó\n\n')])).refusals, [{ reason: 'paragraph-break-at-edge' }]);
});

test('what a citation prints beside a cut is never taken for the old text\'s punctuation', () => {
  const surveys: Inline[] = [text('('), { t: 'ref', cites: true, target: 'bib.bib1', children: [text('Smith 2011')] }, text(')')];
  const doc = body(
    heading('Introduction'),
    p(`Earlier work measured the effect${NBSP}[`, citation(1), ', ', citation(2), '], and its limits were set long before we did it.'),
    p('Several groups measured this effect in the lab [see ', citation(3), '] before we did it ourselves at scale.'),
    p('The effect is large (as first shown in the early surveys ', ...surveys, ') and grows with the sample size we use.'),
    p(`The method converges quickly${NBSP}[`, citation(2), '] [and it is stable] in every run we tried here.'),
  );
  const shownText = (block: Block | undefined) => (block ? blockInlines(block).map(plainText).join('') : '');
  const cases: [string, string, number, string][] = [
    [String.raw`Earlier work measured the effect~\cite{a,b},`, String.raw`Trabajos anteriores midieron el efecto~\cite{a,b},`, 1,
      `Trabajos anteriores midieron el efecto${NBSP}[1, 2], and its limits were set long before we did it.`],
    [String.raw`Several groups measured this effect in the lab [see~\cite{c}]`, String.raw`Varios grupos midieron este efecto en el laboratorio [véase~\cite{c}]`, 2,
      `Varios grupos midieron este efecto en el laboratorio [véase${NBSP}[3]] before we did it ourselves at scale.`],
    // The converter sets a citation in brackets: one “)” follows it, as one follows it in the PDF.
    [String.raw`as first shown in the early surveys~\citep{a})`, String.raw`como mostraron por primera vez los primeros estudios~\citep{a})`, 3,
      `The effect is large (como mostraron por primera vez los primeros estudios${NBSP}[Smith 2011]) and grows with the sample size we use.`],
    [String.raw`The method converges quickly~\cite{b} [`, String.raw`El método converge rápido~\cite{b} [`, 4,
      `El método converge rápido${NBSP}[2] [and it is stable] in every run we tried here.`],
  ];
  for (const [oldText, newText, index, expected] of cases) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, [], oldText);
    assert.ok(change, oldText);
    assert.equal(shownText(composeFullText(doc, [change], BUILD)?.body[index]), expected, oldText);
  }
});

test('a paper macro or an unknown command at the edge of the old text leaves the edge unknown: refused where the paper has characters there', () => {
  const doc = body(heading('Introduction'), p('Our results were clearly better than the “baseline model” in every case.'),
    p('We call it the “baseline model of the field” and use it in every case we tried.'));
  const macros = { q: { args: 1, body: '``#1\'\'' } };
  const refusal = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  for (const [oldText, newText] of [
    [String.raw`Our results were clearly better than the \q{baseline model}`, String.raw`Nuestros resultados fueron claramente mejores que el \q{modelo de referencia}`],
    [String.raw`\q{baseline model of the field} and use it in every case we tried.`, String.raw`\q{modelo de referencia del campo} y lo usamos en cada caso.`],
  ]) assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]), { macros }).refusals, [refusal], oldText);
  // The same with a command the app does not know, its last letter inside its braces.
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`Our results were clearly better than the \enquote{baseline model}`,
    String.raw`Nuestros resultados fueron claramente mejores que el \enquote{modelo de referencia}`)])).refusals, [refusal]);
});

test('an explanation\'s anchor leaves no mark of the block after it: a footnote after its citation, or a character it does not have', () => {
  const doc: FullText = {
    ...body(
      heading('Introduction'),
      p(`Several groups measured this effect long before we did${NBSP}[`, citation(3), '].', { t: 'sup', children: [ref('fn1', '1')] }),
      p(`The first test passed without trouble and the run was stable${NBSP}[`, citation(2), ']', { t: 'sup', children: [ref('fn2', '2')] }),
      p('The third test passed without trouble at all.'),
    ),
    notes: [{ id: 'fn1', label: '1', content: [text('Measured twice.')] }, { id: 'fn2', label: '2', content: [text('Again.')] }],
  };
  for (const oldText of [
    String.raw`Several groups measured this effect long before we did~\cite{gamma}.`,
    String.raw`The first test passed without trouble and the run was stable~\cite{b}`,
    'The third test passed without trouble at all.)',
  ]) {
    const { change, refusals } = planned(doc, explanation('Body text.', oldText, 'after', 1));
    assert.equal(change, null, oldText);
    assert.deepEqual(refusals, [{ reason: 'anchor-inside-block' }], oldText);
  }
});

test('a line end the new text drops where the edit ends its block takes the paragraph break away; a closing \\par the new text keeps composes', () => {
  const A = 'The first test passed without any trouble at all in the lab.';
  const B = 'The second test failed twice before passing in the end.';
  const doc = body(heading('Introduction'), p(A), p(B), p('Nothing else to say here about the results of this small paper at all.'));
  for (const [oldText, newText] of [[`${A}\n`, 'La primera prueba pasó sin problemas en el laboratorio.'], [`\n${B}`, 'La segunda prueba falló dos veces antes de pasar.']]) {
    assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).refusals, [{ reason: 'paragraph-break-at-edge' }], JSON.stringify(oldText));
  }
  const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`Nothing else to say here about the results of this small paper at all.\par`, String.raw`Nada más que decir sobre los resultados de este artículo.\par`)]));
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body[3], p('Nada más que decir sobre los resultados de este artículo.'));
});

test('an old text holding an environment the converter does not read is refused when the edit drops it: its head and number go with it', () => {
  const strong = (value: string): Inline => ({ t: 'strong', children: [text(value)] });
  const doc = body(heading('Results'),
    p(strong('Proof.'), ' The claim follows from the first lemma directly. ∎'),
    p(strong('Remark 2.'), ' The constant is not sharp in general.'));
  const detail = 'the edit changes the paper\'s numbering';
  for (const [oldText, newText, token] of [
    [String.raw`\begin{proof}The claim follows from the first lemma directly.\end{proof}`, 'La afirmación se sigue del primer lema directamente.', 'env:begin{proof}'],
    [String.raw`\begin{remark}The constant is not sharp in general.\end{remark}`, 'La constante no es óptima en general.', 'env:begin{remark}'],
  ]) assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).refusals, [{ reason: 'ref-count-mismatch', token, detail }], oldText);
});

test('a command that takes its argument without braces beside a cut leaves the edge unknown', () => {
  const doc = body(heading('Introduction'), p('We call this value “k” in what follows and keep it fixed.'));
  const refusal = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`We call this value \q k`, String.raw`Llamamos a este valor \q j`)]), { macros: { q: { args: 1, body: '``#1\'\'' } } }).refusals, [refusal]);
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`We call this value \enquote k`, String.raw`Llamamos a este valor \emph{j}`)])).refusals, [refusal]);
});

test('a \\par at the edge is a paragraph break: dropped, or added where the paragraph goes on, it is refused', () => {
  const A = 'The first test passed without any trouble at all in the lab.';
  const B = 'The second test failed twice before passing in the end.';
  const doc = body(heading('Introduction'), p(A), p(B), p('Then we stopped and wrote the small paper you are reading now.'));
  for (const [oldText, newText] of [
    [`${A}\\par`, 'La primera prueba pasó sin problemas en el laboratorio.'],
    [`\\par ${B}`, 'La segunda prueba falló dos veces antes de pasar.'],
    ['The first test passed without any trouble', 'La primera prueba pasó\\par'],
  ]) assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).refusals, [{ reason: 'paragraph-break-at-edge' }], oldText);
  const kept = planned(doc, translation(CHAT_SUMMARY, [edit(`${A}\\par`, 'La primera prueba pasó sin problemas en el laboratorio.\\par')]));
  assert.deepEqual(kept.refusals, []);
  assert.ok(kept.change);
  assert.deepEqual(composeFullText(doc, [kept.change], BUILD)?.body[1], p('La primera prueba pasó sin problemas en el laboratorio.'));
});

test('a paragraph break anywhere in the edge of a cut counts, whatever stands beside it', () => {
  const A = 'The first test passed without any trouble at all in the lab.';
  const B = 'The second test failed twice before passing in the end.';
  const doc = body(heading('Introduction'), p(A), p(B), p('Then we stopped and wrote the small paper you are reading now.'));
  for (const [oldText, newText] of [
    ['The first test passed without any trouble', 'La primera prueba pasó\\par\\noindent'],
    ['The first test passed without any trouble', 'La primera prueba pasó\n\n\n\\noindent'],
    ['without any trouble at all in the lab.', '\\noindent\\par sin problemas en el laboratorio.'],
    [`${A}\\par\\noindent`, 'La primera prueba pasó sin problemas en el laboratorio.'],
    [`${A}{\\par}`, 'La primera prueba pasó sin problemas en el laboratorio.'],
    [`\\vspace{2pt}\\par ${B}`, 'La segunda prueba falló dos veces antes de pasar.'],
  ]) assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)])).refusals, [{ reason: 'paragraph-break-at-edge' }], JSON.stringify([oldText, newText]));
});

test('an opaque command beside the end of a cut holds the letters of its arguments, braced or not', () => {
  const doc = body(heading('Introduction'), p('We call this other value x“k” in what follows as well.'), p(FINAL));
  const refusal = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  for (const oldText of [String.raw`We call this other value \pq{x}k`, String.raw`We call this other value \pq xk`]) {
    assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, 'Llamamos a este otro valor xj')]), { opaque: ['pq'] }).refusals, [refusal], oldText);
  }
});

test('an environment inside a formula, written out or through a macro, leaves the numbering as it is', () => {
  const doc = body(heading('Introduction'), p('The state ', math(String.raw`\begin{pmatrix}a\\b\end{pmatrix}`), ' is fixed for the rest of this short paper.'), p(FINAL));
  const swapped = planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`The state $\begin{pmatrix}a\\b\end{pmatrix}$ is fixed for the rest of this short paper.`, String.raw`El estado $\begin{bmatrix}a\\b\end{bmatrix}$ queda fijo en el resto del artículo.`)]));
  assert.deepEqual(swapped.refusals, []);
  assert.ok(swapped.change);
  const macros = { vect: { args: 1, body: String.raw`\begin{pmatrix}#1\end{pmatrix}` } };
  const through = planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`The state $\vect{a\\b}$ is fixed for the rest of this short paper.`, String.raw`El estado $\vect{a\\b}$ queda fijo en el resto del artículo.`)]), { macros });
  assert.deepEqual(through.refusals, []);
  assert.ok(through.change);
  // Written outside a formula, the macro's environment is text the converter does not read.
  const outside = { vect: { args: 0, body: String.raw`\begin{theorem}A.\end{theorem}` } };
  assert.equal(planned(doc, translation(CHAT_SUMMARY, [edit(String.raw`The state $x$ is fixed for the rest of this short paper.\vect`, 'El estado $x$ queda fijo en el resto del artículo.\\vect')]), { macros: outside }).reason, 'ref-count-mismatch');
});

test('an inline formula at the edge of a cut pairs with the published formula in its place', () => {
  const N = math(String.raw`N_{\mathrm{H}}`);
  const doc = body(heading('Introduction'),
    p('The model is parametrized by the column density ', N, '.'),
    p('We fix the value ', math('x_{1}'), ', then the rest of the run follows from it.'),
    p('The run gives the two values ', math('a_{1}'), ' and ', math('b^{2}'), '.'),
    p(`The effect was measured as ${NBSP}`, math('x_{1}'), `${NBSP}[`, citation(2), '].'),
    p(FINAL));
  const composes = (oldText: string, newText: string, index: number, expected: Block) => {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, [], oldText);
    assert.ok(change, oldText);
    const composed = composeFullText(doc, [change], BUILD);
    assert.deepEqual(composed?.body[index], expected, oldText);
  };
  composes(String.raw`The model is parametrized by the column density $N_{\mathrm{H}}$.`, String.raw`El modelo depende de la densidad de columna $N_{\mathrm{H}}$.`, 1,
    p('El modelo depende de la densidad de columna ', math(String.raw`N_{\mathrm{H}}`), '.'));
  composes(String.raw`$x_1$, then the rest of the run follows from it.`, String.raw`$x_1$, y el resto sale de ahí.`, 2,
    p('We fix the value ', math('x_1'), ', y el resto sale de ahí.'));
  composes(String.raw`The run gives the two values $a_1$ and $b^2$.`, String.raw`La serie da los dos valores $a_1$ y $b^2$.`, 3,
    p('La serie da los dos valores ', math('a_1'), ' y ', math('b^2'), '.'));
  composes(String.raw`The effect was measured as $x_1$~\cite{beta}.`, String.raw`El efecto se midió como $x_1$~\cite{beta}.`, 4,
    p('El efecto se midió como ', math('x_1'), `${NBSP}[`, citation(2), '].'));
});

test('literal brackets around a reference or citation at the edge of a cut match the published brackets outside the link', () => {
  const doc = body(heading('Introduction'),
    p('The error is bounded as shown in Eq. (', ref('S1.E1', '1'), ').'),
    p('The same bound holds for the second run [', citation(3), '].'),
    p('The same bound fails for the third run [[', citation(4), ']].'),
    p(FINAL));
  const cases: [string, string, number, Block][] = [
    [String.raw`The error is bounded as shown in Eq.~(\ref{eq:energy}).`, String.raw`El error está acotado como en la Ec.~(\ref{eq:energy}).`, 1, p(`El error está acotado como en la Ec.${NBSP}(`, ref('S1.E1', '1'), ').')],
    [String.raw`The same bound holds for the second run [\citealp{gamma}].`, String.raw`La misma cota vale para la segunda serie [\citealp{gamma}].`, 2, p('La misma cota vale para la segunda serie [', citation(3), '].')],
    [String.raw`The same bound fails for the third run [\cite{delta}].`, String.raw`La misma cota falla para la tercera serie [\cite{delta}].`, 3, p('La misma cota falla para la tercera serie [[', citation(4), ']].')],
  ];
  for (const [oldText, newText, index, expected] of cases) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, [], oldText);
    assert.ok(change, oldText);
    assert.deepEqual(composeFullText(doc, [change], BUILD)?.body[index], expected, oldText);
  }
});

test('a formula or bracket at the edge of a cut the published text does not have there is refused', () => {
  const cut = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };
  const doc = body(heading('Introduction'),
    p('The model is parametrized by the column density ', math(String.raw`N_{\mathrm{H}}`), '.'),
    p('The error is bounded as shown in Eq. ', ref('S1.E1', '(1)'), '.'),
    p('The model is fitted to the density ', math(String.raw`\rho_{1}`), ' ', ref('S1.E1', '(1)'), '.'),
    p(FINAL));
  const refused = (oldText: string, newText: string, extra: Partial<PlanPassagesBy> = {}) => planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]), extra).refusals;
  // Two formulas where the published text has one.
  assert.deepEqual(refused(String.raw`The model is parametrized by the column density $N_{\mathrm{H}}$ $x_1$.`, String.raw`El modelo depende de la densidad $N_{\mathrm{H}}$ $x_1$.`), [cut]);
  // A link the published text has beside the source's formula, which the old text does not hold.
  assert.deepEqual(refused(String.raw`The model is fitted to the density $\rho_{1}$.`, String.raw`El modelo se ajusta a la densidad $\rho_{1}$.`), [cut]);
  // The published link carries the parentheses inside itself.
  assert.deepEqual(refused(String.raw`The error is bounded as shown in Eq.~(\ref{eq:energy}).`, String.raw`El error está acotado como en la Ec.~(\ref{eq:energy}).`), [cut]);
  // An empty formula, and a macro that prints a formula, beside the edge.
  assert.deepEqual(refused(String.raw`The model is parametrized by the column density $N_{\mathrm{H}}$.$ $`, String.raw`El modelo depende de la densidad de columna $N_{\mathrm{H}}$.$ $`), [cut]);
  assert.deepEqual(refused(String.raw`The model is parametrized by the column density \Nh.`, String.raw`El modelo depende de la densidad de columna \Nh.`, { macros: { Nh: { args: 0, body: String.raw`$N_{\mathrm{H}}$` } } }), [cut]);
});

test('a passage that leaves a formula open, or closes one it never opened, is refused rather than read by a guess', () => {
  const unbalanced = (detail: string) => ({ reason: 'unbalanced-formula', detail });
  const doc = body(heading('Introduction'), p('The model is parametrized by the column density ', math('N'), ' and then it is fitted to the data.'), p(FINAL));
  const refused = (version: ReaderVersion) => planned(doc, version).refusals;
  const EDIT = 'the edit opens or closes a formula it does not hold whole';
  // The cut starts at the formula's closing dollar.
  assert.deepEqual(refused(translation(CHAT_SUMMARY, [edit(String.raw`$ and then it is fitted to the data.`, String.raw`$ y luego se ajusta a los datos.`)])), [unbalanced(EDIT)]);
  // The new text leaves an inline formula open.
  assert.deepEqual(refused(translation(CHAT_SUMMARY, [edit(String.raw`and then it is fitted to the data.`, String.raw`y luego \(x se ajusta a los datos.`)])), [unbalanced(EDIT)]);
});

const HELD = { reason: 'passage-cut', detail: 'the old text does not hold what the published text has beside it' };

test('an edge of the old text holding a command the app cannot read refuses the cut, even with only blanks beside it (R96)', () => {
  const model = { model: { args: 0, body: 'BERT' } };
  const cases: [string, FullText, string, string, Partial<PlanPassagesBy>][] = [
    // What the command prints lies outside the located letters, and would stay beside the new text.
    ['paper macro at the start', body(p('BERT is a strong baseline for this benchmark.')), String.raw`\model is a strong baseline for this benchmark.`, 'GPT is a strong baseline for this benchmark.', { macros: model }],
    ['paper macro at the end', body(p('We evaluate our method on BERT.')), String.raw`We evaluate our method on \model`, 'We evaluate our method on GPT', { macros: model }],
    ['macro with an argument at the start', body(p('Intro Prefix alpha is a long enough sentence.')), String.raw`\pfx{alpha} is a long enough sentence.`, 'Beta is a long enough sentence.', { macros: { pfx: { args: 1, body: 'Prefix #1' } } }],
    ['unknown command at the end', body(p('This paper is written in LaTeX for clarity.')), String.raw`This paper is written in \LaTeX`, 'This paper is written in Markdown', {}],
    ['opaque name at the start', body(p('OpaqueWord is a strong baseline for this benchmark.')), String.raw`\opcmd is a strong baseline for this benchmark.`, 'GPT is a strong baseline for this benchmark.', { opaque: ['opcmd'] }],
    ['macro before an inline formula', body(p('Intro Note ', math('x'), ' rest of the long sentence here.')), String.raw`\pfx $x$ rest of the long sentence here.`, 'Replaced $x$ rest of the long sentence here.', { macros: { pfx: { args: 0, body: 'Note' } } }],
    ['macro that prints the paragraph before', body(p('Intro paragraph from macro.'), p('A long enough sentence in the second paragraph.')), String.raw`\intropara A long enough sentence in the second paragraph.`, 'Replaced second paragraph text here.', { macros: { intropara: { args: 0, body: String.raw`Intro paragraph from macro.\par` } } }],
  ];
  for (const [name, doc, oldText, newText, extra] of cases) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]), extra);
    assert.equal(change, null, name);
    assert.deepEqual(refusals, [HELD], name);
  }
});

test('an edit never takes a published equation its old text does not hold (R97)', () => {
  const TAKES = { reason: 'passage-cut', detail: 'the edit takes a published equation its old text does not hold' };
  const trailing = body(p('A long enough sentence before'), display('x = 1'), display('y = 2'), p('Following paragraph.'));
  const leading = body(display('w = 0'), display('x = 1'), p('A long enough sentence after.'));
  const forms: [string, string][] = [[String.raw`\[`, String.raw`\]`], ['$$', '$$'], [String.raw`\begin{equation*}`, String.raw`\end{equation*}`]];
  for (const [open, close] of forms) {
    const before = planned(trailing, translation(CHAT_SUMMARY, [edit(`A long enough sentence before ${open} x = 1 ${close}`, `A long enough sentence before ${open} x = 99 ${close}`)]));
    assert.equal(before.change, null, open);
    assert.equal(before.refusals.length, 1, open);
    assert.ok([HELD, TAKES].some(refusal => isDeepStrictEqual(refusal, before.refusals[0])), open);
    const after = planned(leading, translation(CHAT_SUMMARY, [edit(`${open} x = 1 ${close} A long enough sentence after.`, `${open} x = 99 ${close} A long enough sentence after.`)]));
    assert.equal(after.change, null, open);
    assert.equal(after.refusals.length, 1, open);
    assert.ok([HELD, TAKES].some(refusal => isDeepStrictEqual(refusal, after.refusals[0])), open);
  }
  // A displayed formula's environment reads as plain at the edge: only the count of equations refuses it.
  assert.deepEqual(planned(trailing, translation(CHAT_SUMMARY, [edit(String.raw`A long enough sentence before \begin{equation*} x = 1 \end{equation*}`, String.raw`A long enough sentence before \begin{equation*} x = 99 \end{equation*}`)])).refusals, [TAKES]);
  // One equation in the old text over one published equation composes.
  const single = body(p('A long enough sentence before'), display('x = 1'), p('Following paragraph.'));
  const { change, refusals } = planned(single, translation(CHAT_SUMMARY, [edit(String.raw`A long enough sentence before \begin{equation*} x = 1 \end{equation*}`, String.raw`A long enough sentence before \begin{equation*} x = 99 \end{equation*}`)]));
  assert.deepEqual(refusals, []);
  assert.ok(change);
  const composed = composeFullText(single, [change], BUILD);
  assert.deepEqual(composed?.body.map(block => block.t === 'equation' ? block.tex : words(block)), ['A long enough sentence before', 'x = 99', 'Following paragraph.']);
});

test('a paragraph ending in an inline formula and a colon does not take the published equation after it', () => {
  const doc = body(p('On the remaining qudits each of the three indices contributes ', math('d^{n-1}'), ':'), display(String.raw`\sum_{j} \omega_j`), p(FINAL));
  const oldText = String.raw`On the remaining qudits each of the three indices contributes $d^{n-1}$:`;
  assert.deepEqual(planned(doc, translation(CHAT_SUMMARY, [edit(oldText, oldText.replace('remaining', 'other'))])).refusals, [HELD]);
});

test('a line end the edit adds or drops at an edge where part of the paragraph stays is refused (R98)', () => {
  const doc = body(p('First sentence of this paragraph ends here. Second sentence of this paragraph is edited here. Third sentence of this paragraph follows right after.'));
  const BREAK = { reason: 'paragraph-break-at-edge' };
  const OLD = 'Second sentence of this paragraph is edited here.';
  const NEW = 'Second sentence of this paragraph is revised.';
  for (const [oldText, newText] of [[OLD, `${NEW}\n`], [OLD, `\n${NEW}`], [`${OLD}\n`, NEW], [`\n${OLD}`, NEW]]) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.equal(change, null, JSON.stringify([oldText, newText]));
    assert.deepEqual(refusals, [BREAK], JSON.stringify([oldText, newText]));
  }
  // Both with a line end there: the file keeps its line ends.
  for (const [oldText, newText] of [[`${OLD}\n`, `${NEW}\n`], [`\n${OLD}`, `\n${NEW}`]]) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.deepEqual(refusals, []);
    assert.ok(change);
    assert.deepEqual(composeFullText(doc, [change], BUILD)?.body.map(words), ['First sentence of this paragraph ends here. Second sentence of this paragraph is revised. Third sentence of this paragraph follows right after.']);
  }
});

const ACME = { acme: { args: 0, body: 'Acme' } };

test('an old text found only through its anchors is refused when its edge does not fall exactly on a block boundary (R99)', () => {
  // The old text's first words end the paragraph before: an edge snapped to the next paragraph would leave them there, untranslated, beside a new paragraph.
  const startsEarlier = body(
    p('Tango juliet quartz nectar mike zulu quebec sierra yankee zinnia kelp xray”. Acme'),
    p('“Cedar: victor slate pearl willow golf heron umber violet charlie india.)'),
    display('x = 5'),
    p('Iris raven dune grove papa birch whiskey ember.'),
  );
  const early = planned(startsEarlier, translation(CHAT_SUMMARY, [edit(
    String.raw` kelp xray''. \acme{}` + '\n\n' + '“Cedar: victor slate pearl willow golf heron umber violet charlie india.)',
    String.raw` pleko yarxo''. \acme{}` + '\n\n' + '“Radeco: rotcivo etalso lraepo wolliwo flogo noreho rebmuo teloivo eilrahco aidnio.)',
  )]), { macros: ACME });
  assert.equal(early.change, null);
  assert.deepEqual(early.refusals, [{ reason: 'not-located' }]);
  // The old text stops before its paragraph does: an edge snapped to the end of the paragraph would drop the published words after it.
  const stopsEarlier = body(
    p('Grove bravo quartz charlie pearl zulu Acme raven cedar:'),
    p('Lima lotus Acme delta alpha slate papa birch yankee kelp heron yarrow iris jasper echo oscar willow hotel juliet sierra kilo amberyarrow.) [see],'),
    p('Willowdune mikeheron umberwhiskey amberoscar.'),
  );
  const late = planned(stopsEarlier, translation(CHAT_SUMMARY, [edit(
    'raven cedar:\n\n' + String.raw`Lima lotus \acme{} delta alpha slate papa birch yankee kelp heron yarrow iris jasper echo oscar willow hotel juliet sierra kilo`,
    'nevaro radeco:\n\n' + String.raw`Amilo sutolo \acme{} atledo ahplao etalso apapo hcribo eeknayo pleko noreho worrayo sirio repsajo ohceo racsoo wolliwo letoho teiluj arreiso oliko`,
  )]), { macros: ACME });
  assert.equal(late.change, null);
  assert.deepEqual(late.refusals, [{ reason: 'not-located' }]);
  // A paper macro in the middle of a whole paragraph: both anchors hold exactly, and the edit composes.
  const middle = body(
    p('Opening words of the paragraph before this one stay as they are.'),
    p('Lima lotus delta alpha slate papa birch yankee kelp heron Acme yarrow iris jasper echo oscar willow hotel juliet sierra kilo.'),
    p(FINAL),
  );
  const { change, refusals } = planned(middle, translation(CHAT_SUMMARY, [edit(
    String.raw`Lima lotus delta alpha slate papa birch yankee kelp heron \acme{} yarrow iris jasper echo oscar willow hotel juliet sierra kilo.`,
    String.raw`Lima lotus delta alpha slate papa birch yankee kelp heron \acme{} yarrow iris jasper echo oscar willow hotel juliet sierra oliko.`,
  )]), { macros: ACME });
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(composeFullText(middle, [change], BUILD)?.body.map(words), [
    'Opening words of the paragraph before this one stay as they are.',
    'Lima lotus delta alpha slate papa birch yankee kelp heron Acme yarrow iris jasper echo oscar willow hotel juliet sierra oliko.',
    FINAL,
  ]);
});

test('text the new text adds or drops beside a displayed formula at its edge is refused (R100)', () => {
  const BESIDE = { reason: 'passage-cut', detail: 'the edit adds or drops text beside a displayed formula at its edge' };
  // A quote mark before a leading display: the PDF sets it at the end of the paragraph before, the Reader would give it a paragraph of its own.
  const leading = body(p('Alpha dune delta zinnia hotel Acme foxtrot:'), display('E = m c^{2}'), p('Quebec yankee cedar heron onyx whiskey kilo lima.'));
  const oldLeading = String.raw`\begin{equation*} E = m c^{2} \end{equation*}` + '\nQuebec yankee cedar heron onyx whiskey kilo lima.';
  const quoted = planned(leading, translation(CHAT_SUMMARY, [edit(oldLeading, `\`\`${oldLeading.replace('Quebec yankee', 'Cebeuq eeknay')}`)]));
  assert.equal(quoted.change, null);
  assert.deepEqual(quoted.refusals, [BESIDE]);
  // A closing quote after a trailing display: the PDF opens the next paragraph with it.
  const trailing = body(p('India grove yankee alpha zulu delta mike ahplao:'), display(String.raw`f(x) = \int_{0}^{3} g`), p('Nectar juliet cedar papa kilo.'));
  const oldTrailing = 'India grove yankee alpha zulu delta mike ahplao:\n' + String.raw`\[ f(x) = \int_{0}^{3} g \]`;
  const closed = planned(trailing, translation(CHAT_SUMMARY, [edit(oldTrailing, `${oldTrailing.replace('India grove', 'Aidni evorg')}''`)]));
  assert.equal(closed.change, null);
  assert.deepEqual(closed.refusals, [BESIDE]);
  // The reverse: a display the new text no longer ends with.
  const dropped = planned(trailing, translation(CHAT_SUMMARY, [edit(oldTrailing, 'Aidni evorg yankee alpha zulu delta mike ahplao.')]));
  assert.equal(dropped.change, null);
  assert.deepEqual(dropped.refusals, [BESIDE]);
  // With the display outermost on both sides, the edit composes.
  const { change, refusals } = planned(trailing, translation(CHAT_SUMMARY, [edit(oldTrailing, oldTrailing.replace('India grove', 'Aidni evorg'))]));
  assert.deepEqual(refusals, []);
  assert.ok(change);
  assert.deepEqual(composeFullText(trailing, [change], BUILD)?.body.map(block => block.t === 'equation' ? block.tex : words(block)), ['Aidni evorg yankee alpha zulu delta mike ahplao:', String.raw`f(x) = \int_{0}^{3} g`, 'Nectar juliet cedar papa kilo.']);
});

test('a paper macro that prints a paragraph before an unnumbered heading refuses the edit that starts at the heading (R96)', () => {
  const doc = body(
    p('An introductory sentence that the macro prints.'),
    heading('Methods and materials'),
    p('We measure the response of every sample twice before the analysis.'),
  );
  const oldText = '\\intro\n\n\\section*{Methods and materials}\nWe measure the response of every sample twice before the analysis.';
  const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, oldText.replace('twice', 'three times'))]), { macros: { intro: { args: 0, body: 'An introductory sentence that the macro prints.' } } });
  assert.equal(change, null);
  assert.deepEqual(refusals, [HELD]);
});

test('an edit or explanation holding a control character other than tab, line feed and carriage return is refused', () => {
  const control = (code: string) => ({ reason: 'unescaped-special', detail: `control character ${code}` });
  // An unescaped "\frac" in the agent's JSON: a form feed, which is \par to LaTeX, inside a wrapped paragraph.
  const doc = paper();
  for (const [name, oldText, newText, code] of [
    ['form feed in the new text', RESULTS_OLD, 'Los resultados coinciden con el modelo de~\\cite{gamma}\nen todos los casos \frac{a}{b}.', 'U+000C'],
    ['control character in the old text', RESULTS_OLD.replace('every', '\u0001every'), RESULTS_NEW, 'U+0001'],
    ['delete in the new text', RESULTS_OLD, RESULTS_NEW.replace('todos', 'todos\u007f'), 'U+007F'],
  ]) {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    assert.equal(change, null, name);
    assert.deepEqual(refusals, [control(code)], name);
  }
  // In an explanation's Markdown a fenced block or a display reaches the LaTeX as it is.
  const fenced = planned(doc, explanation('The bound holds:\n\n$$\frac{a}{b}$$\n\nas shown.', RESULTS_OLD, 'after', 1));
  assert.equal(fenced.change, null);
  assert.deepEqual(fenced.refusals, [control('U+000C')]);
});

test('carriage returns end lines in an edit as line feeds do', () => {
  const doc = body(p('First sentence of this paragraph ends here. Second sentence of this paragraph is edited here. Third sentence of this paragraph follows right after.'));
  const OLD = 'Second sentence of this paragraph is edited here.';
  const NEW = 'Second sentence of this paragraph is revised.';
  const composedWords = (oldText: string, newText: string) => {
    const { change, refusals } = planned(doc, translation(CHAT_SUMMARY, [edit(oldText, newText)]));
    return { refusals, words: change ? composeFullText(doc, [change], BUILD)?.body.map(words) : null };
  };
  const revised = ['First sentence of this paragraph ends here. Second sentence of this paragraph is revised. Third sentence of this paragraph follows right after.'];
  for (const end of ['\r\n', '\r']) {
    // A comment ends at the line end, whichever it is.
    assert.deepEqual(composedWords(`Second sentence of this % a note${end}paragraph is edited here.`, `Second sentence of this % a note${end}paragraph is revised.`), { refusals: [], words: revised }, JSON.stringify(end));
    // A line end added at a cut side refuses, and both texts ending a line compose (R98).
    assert.deepEqual(composedWords(OLD, `${NEW}${end}`).refusals, [{ reason: 'paragraph-break-at-edge' }], JSON.stringify(end));
    assert.deepEqual(composedWords(`${OLD}${end}`, `${NEW}${end}`), { refusals: [], words: revised }, JSON.stringify(end));
  }
});

test('a paragraph with a very long run of punctuation beside the cut plans without an internal error', () => {
  const doc = body(p(`Prefix words here${'.'.repeat(150_000)}A long enough sentence to edit.`));
  const { refusals } = planned(doc, translation(CHAT_SUMMARY, [edit('A long enough sentence to edit.', 'A long enough sentence revised.')]));
  assert.ok(refusals.every(({ reason }) => reason !== 'internal-error'), JSON.stringify(refusals));
});

const proseUnit = (oldText: string, newText?: string) => ({ path: 'main.tex', kind: 'prose' as const, oldText, newText });
const opening = 'We tested the first sample.';
const middle = 'The second sample needed more time.';
const closing = 'The final measurement was stable.';
const refused = proseUnit(middle, '\\unsupported{New measurement.}');
const three = [proseUnit(opening, 'First sample result.'), refused, proseUnit(closing, 'Last sample result.')];

test('a refused unit hides only its own published wording and stays hidden across offers', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const result = planPassageUnits(doc, three, by);
  assert.ok(result);
  assert.deepEqual(passageCounts(result.change), { placed: 2, pdfOnly: 1 });
  const first = composeFullText(doc, [result.change], BUILD);
  assert.ok(first);
  assert.deepEqual(first.body, [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.')]);
  const next = planPassageUnits(first, [proseUnit('First sample result.'), proseUnit(refused.newText ?? '', 'Another attempt.'), proseUnit('Last sample result.')], { ...by, id: ID2 });
  assert.ok(next);
  assert.equal(next.pdfOnly, 1);
  assert.equal(passageCounts(next.change).pdfOnly, 1);
  const again = composeFullText(doc, [result.change, next.change], BUILD);
  assert.deepEqual(again?.body, [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.')]);
});

test('only accounted unchanged displays separate gaps', () => {
  const equation: Block = { t: 'equation', tex: 'x=2' };
  const figure: Block = { t: 'figure', images: [], caption: [text('A sample.')] };
  const doc = body(p(middle), equation, figure, p(closing), p(opening));
  const frozen = { path: 'main.tex', kind: 'frozen' as const, oldText: '\\[x=2\\]' };
  const last = proseUnit(closing, '\\unsupported{Last sample result.}');
  const kept = planPassageUnits(doc, [refused, frozen, last, proseUnit(opening)], by);
  assert.ok(kept);
  assert.deepEqual(composeFullText(doc, [kept.change], BUILD)?.body, [{ t: 'pdf-only', passages: 1 }, equation, { t: 'pdf-only', passages: 1 }, p(opening)]);
});

test('adjacent markers merge, and a damaged marker refuses the record', () => {
  const doc = body(p(middle), p(middle));
  const result = planPassageUnits(body(p(middle), p(opening)), [refused, proseUnit(opening)], by);
  assert.ok(result);
  const marker = result.change.operations[0];
  const change = { id: ID, operations: [marker, { ...marker, from: 1, to: 1 }] };
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body, [{ t: 'pdf-only', passages: 2 }]);
  for (const bad of [{ head: 1 }, { tail: 1 }, { to: -1 }, { latex: 'Text.' }, { pdfOnly: { passages: 0 } },
    { pdfOnly: { passages: 1.5 } }, { pdfOnly: { passages: 10000 } }, { shown: marker.was }, { was: marker.shown }]) {
    assert.equal(composeFullText(doc, [{ id: ID, operations: [{ ...marker, ...bad }] }], BUILD), null);
  }
});

test('out-of-order places cannot leave an earlier block of published prose visible', () => {
  const doc = body(p(closing), p(opening), p(middle));
  const result = planPassageUnits(doc, [three[0], three[2], proseUnit(middle)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [{ t: 'pdf-only', passages: 2 }, p(middle)]);
});

test('a partial paragraph joins the gap, while a gap without a published block is absent', () => {
  const cascade = planPassageUnits(body(p(opening + ' ' + middle), p(closing)), three, by);
  assert.ok(cascade);
  assert.deepEqual(composeFullText(body(p(opening + ' ' + middle), p(closing)), [cascade.change], BUILD)?.body,
    [{ t: 'pdf-only', passages: 2 }, p('Last sample result.')]);
  const absent = planPassageUnits(body(p(opening), p(closing)), three, by);
  assert.ok(absent);
  assert.equal(absent.absent, 1);
  assert.deepEqual(passageCounts(absent.change), { placed: 2, pdfOnly: 0 });
});

test('a short passage can share a strict operation with its neighbour', () => {
  const doc = body(p('Here.'), p(opening));
  const gap = { kind: 'frozen' as const, path: 'main.tex', oldText: '\n\n' };
  const result = planPassageUnits(doc, [proseUnit('Here.', 'There.'), gap, three[0]], by);
  assert.ok(result);
  assert.equal(result.placed, 2);
  assert.deepEqual(passageCounts(result.change), { placed: 1, pdfOnly: 0 });
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('There.'), p('First sample result.')]);
});

test('a PDF-only passage hides its published footnote and leaves other notes alone', () => {
  const doc = body(p(middle, ref('fn1', '1')), p(opening));
  const other = { id: 'fn2', label: '2', content: [text('Another note.')] };
  doc.notes = [{ id: 'fn1', label: '1', content: [text('Old note.')] }, other];
  const result = planPassageUnits(doc, [refused, proseUnit(opening)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.notes, [other]);
});

test('a leftover note mark prevents a paragraph from bounding a gap', () => {
  const doc = body(p(opening, ref('fn1', '1')), p(middle), p(closing));
  const result = planPassageUnits(doc, three, by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [{ t: 'pdf-only', passages: 2 }, p('Last sample result.')]);
});

test('markers, formulas and punctuation alone give no Reader text', () => {
  assert.equal(planPassageUnits(body(p(middle)), [refused], by), null);
  assert.equal(planPassageUnits(body(p(middle), display('x'), p('!')), [refused], by), null);
});

test('two independently located cuts in one paragraph replay as a single passage', () => {
  const doc = body(p(opening + ' ' + closing));
  const result = planPassageUnits(doc, [three[0], { path: 'main.tex', kind: 'frozen', oldText: ' ' }, three[2]], by);
  assert.ok(result);
  assert.equal(result.placed, 2);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('First sample result. Last sample result.')]);
});

test('an inline formula beside a frozen display leaves the display in place', () => {
  const doc = body(p('We now compute the value ', math('x'), ':'), display('x=2'), p(closing));
  const unit = proseUnit('We now compute the value $x$:', 'Next compute $x$:');
  const frozen = { path: 'main.tex', kind: 'frozen' as const, oldText: '\\[x=2\\]' };
  const result = planPassageUnits(doc, [unit, frozen, proseUnit(closing)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('Next compute ', math('x'), ':'), display('x=2'), p(closing)]);
});

test('a cancelled plan stops before checking the next unit', async () => {
  const controller = new AbortController();
  const units = [proseUnit(opening, 'First $x$.'), proseUnit(closing, 'Last $y$.')];
  const checked: string[] = [];
  const result = await planPassageUnits(body(p(opening), p(closing)), units, {
    ...by,
    checkMath(tex) {
      checked.push(tex);
      controller.abort();
      return { ok: true };
    },
  }, controller.signal);
  assert.equal(result, null);
  assert.deepEqual(checked, ['x']);
});

const frozenUnit = (oldText: string) => ({ path: 'main.tex', kind: 'frozen' as const, oldText });

const knownNames = { ...by, macros: {}, opaque: [] };
const marker = { t: 'pdf-only', passages: 1 };

test('layout in a unit produces the same complete plan as the printed text', () => {
  const cases = [
    { published: p('The instrument has serial A-12.'), before: 'The instrument has serial A-12.', after: 'The instrument has serial B.25.',
      written: (s: string) => s.replace(/(A-12|B\.25)/, '\\mbox{$1}') },
    { published: p('The instrument was calibrated.'), before: '{The instrument was calibrated.}', after: '{The instrument is ready.}',
      written: (s: string) => s.replace('{', '{\\LARGE\\small ') },
    { published: heading('Instrument measurements'), before: '\\section*{Instrument measurements}', after: '\\section*{Updated measurements}',
      written: (s: string) => '\\FloatBarrier\n' + s },
  ];
  for (const { published, before, after, written } of cases) {
    const doc = body(p(opening), published, p(closing));
    const units = (a: string, b: string) => [proseUnit(opening), frozenUnit('\n\n'), proseUnit(a, b), frozenUnit('\n\n'), proseUnit(closing)];
    const original = units(written(before), written(after));
    const plain = planPassageUnits(doc, units(before, after), knownNames);
    assert.equal(plain?.placed, 1, before);
    assert.equal(plain.pdfOnly, 0);
    assert.deepEqual(planPassageUnits(doc, original, knownNames), plain, before);
    assert.deepEqual(original, units(written(before), written(after)));
  }
});

test('layout rewriting follows the written unit boundaries and control words', () => {
  const box = '\\mbox{B-2}';
  const read = (s: string) => rewriteUnitLayout([proseUnit(s)], knownNames)[0].oldText;
  for (const prefix of ['x', '9', ',', '.', ';', ':', ')', 'é']) {
    assert.equal(read(prefix + '\t' + box), prefix + '\tB-2');
  }
  for (const spelling of ['\\(x\\)', '\\[x\\]', '\\begin{itemize}', '\\verb|x|', '$x$', '% text\n']) {
    assert.equal(read('Test ' + box + spelling), 'Test ' + box + spelling);
  }
  for (const prefix of ['\\word ', '\\, ', 'A{inside ', 'A', '\\textbf{', '{\\em ']) {
    assert.equal(read(prefix + box), prefix + box);
  }
  for (const name of ['section', 'subsection', 'subsubsection', 'paragraph']) {
    for (const star of ['', '*']) {
      const title = '\\' + name + star + '{Results}';
      assert.equal(read('Text.\n\n\\FloatBarrier\n' + title), 'Text.\n\n' + title);
      // Without a blank line before it, a command written earlier may still take the barrier as its argument.
      for (const lead of ['', 'Text.\n', '\\string']) assert.equal(read(lead + '\\FloatBarrier\n' + title), lead + '\\FloatBarrier\n' + title);
    }
  }
  for (const size of ['tiny', 'scriptsize', 'footnotesize', 'small', 'normalsize', 'large', 'Large', 'LARGE', 'huge', 'Huge']) {
    assert.equal(read('{\\' + size + '\t\\bfseries Words}'), '{\\bfseries Words}');
  }
  // A blank line after the switch is a paragraph break (even with spaces, tabs, CRLF or bare CR), and it stays.
  for (const blank of ['\n\n', '\n  \n', '\n\t\n', '\r\n  \r\n', ' \r\n\t \r\n', '\r\r', '\r  \r']) {
    const trimmed = blank.replace(/^[ \t]+/, '');
    assert.equal(read(`Left{\\small${blank}Right} end.`), `Left{${trimmed}Right} end.`, JSON.stringify(blank));
  }
  assert.equal(read('{\\small\n  Words}'), '{Words}');
  assert.equal(read('{\\small\r\n\tWords}'), '{Words}');
  assert.equal(read('X{\\small\r  12}'), 'X{12}');
  // Where TeX may read other characters than the written ones, nothing is rewritten.
  for (const other of ['A\\fo^^6f', '\\ExplSyntaxOn', '\\catcode`\\|=0']) {
    const units = [proseUnit(other), proseUnit('Test ' + box)];
    assert.deepEqual(rewriteUnitLayout(units, knownNames), units);
  }
  for (const untouched of ['{ \\large Words}', '\\{\\large Words', '{\\larger Words}', '\\FloatBarrier \\sections{Results}',
    'A \\mbox{word two}', 'A \\mbox{B-}--C', 'A \\mbox{B.}', 'A \\mbox{é}', 'A \\mbox{a_b}', 'A \\mbox{a\\ref{b}}', 'A \\\\mbox{B-2}']) {
    assert.equal(read(untouched), untouched);
  }
});

test('other boxes, size declarations and barriers keep their published marker range', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const sources = ['A measurement $x$ and \\mbox{B-2}.', 'A measurement % comment\nand \\mbox{B-2}.',
    'Measurement \\emph{with \\mbox{B-2}}.', 'Measurement \\space \\mbox{B-2}.',
    'Measurement\\mbox{B-2}.', '\\mbox{B-2} applies.', 'Measurement \\mbox{-5}.',
    '\\FloatBarrier New prose.', '{New \\small prose.}'];
  for (const source of sources) {
    const plan = planPassageUnits(doc, [proseUnit(opening), proseUnit(middle, source), proseUnit(closing)], knownNames);
    assert.equal(plan?.pdfOnly, 1, source);
    assert.equal(plan.placed, 0);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), marker, p(closing)], source);
  }
});

test('a blank line with spaces, tabs, CRLF or bare CR after a size switch is never merged into one paragraph', () => {
  const doc = body(p(opening), p(middle), p(closing));
  for (const blank of ['\n\n', '\n  \n', '\n\t\n', '\r\n  \r\n', ' \r\n\t \r\n', '\r\r', '\r  \r', '\r\t\r']) {
    const source = `The signals are distinct.{\\small${blank}This is the second measurement.}`;
    const plan = planPassageUnits(doc, [proseUnit(opening), proseUnit(middle, source), proseUnit(closing)], knownNames);
    assert.equal(plan?.pdfOnly, 1, JSON.stringify(blank));
    assert.equal(plan.placed, 0, JSON.stringify(blank));
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), marker, p(closing)], JSON.stringify(blank));
  }
  for (const lineBreak of ['\n  ', '\r\n\t', '\r  ']) {
    const source = `The instrument is model X{\\small${lineBreak}12}.`;
    const plan = planPassageUnits(doc, [proseUnit(opening), proseUnit(middle, source), proseUnit(closing)], knownNames);
    assert.equal(plan?.placed, 1, JSON.stringify(lineBreak));
    assert.equal(plan.pdfOnly, 0, JSON.stringify(lineBreak));
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body,
      [p(opening), p('The instrument is model X12.'), p(closing)], JSON.stringify(lineBreak));
  }
});

test('paper definitions take precedence and an incomplete set of names cannot authorize layout', () => {
  const cases = [
    { name: 'mbox', doc: body(p(opening), p(middle), p(closing)), oldText: middle, newText: 'Measurement \\mbox{B-2}.', expected: p('Measurement B-2.') },
    { name: 'FloatBarrier', doc: body(p(opening), heading('Measurements'), p(closing)), oldText: '\\FloatBarrier\\section*{Measurements}', newText: '\\FloatBarrier\\section*{Findings}', expected: heading('Findings') },
    { name: 'LARGE', doc: body(p(opening), p(middle), p(closing)), oldText: middle, newText: '{\\LARGE Measurements.}', expected: p('Measurements.') },
  ] as const;
  for (const { name, doc, oldText, newText, expected } of cases) {
    const units = [proseUnit(opening), frozenUnit('\n\n'), proseUnit(oldText, newText), proseUnit(closing)];
    // Positive control: without a paper definition, the layout form rewrites and places cleanly.
    assert.notDeepEqual(rewriteUnitLayout(units, knownNames), units, `${name} positive control`);
    const positive = planPassageUnits(doc, units, knownNames);
    assert.equal(positive?.placed, 1, `${name} positive control`);
    assert.equal(positive.pdfOnly, 0, `${name} positive control`);
    assert.deepEqual(composeFullText(doc, [positive.change], BUILD)?.body, [p(opening), expected, p(closing)], `${name} positive control`);

    for (const names of [{ macros: {} }, { opaque: [] }, { macros: {}, opaque: [name] },
      { macros: { [name]: { args: name === 'mbox' ? 1 : 0, body: '\\unreadable' } }, opaque: [] }]) {
      const options = { ...by, ...names };
      assert.deepEqual(rewriteUnitLayout(units, options), units, name);
      const plan = planPassageUnits(doc, units, options);
      if (name === 'FloatBarrier' && 'macros' in names && names.macros && 'FloatBarrier' in names.macros) {
        assert.equal(plan, null, `${name} ${JSON.stringify(names)}`);
        continue;
      }
      assert.equal(plan?.pdfOnly, 1, `${name} ${JSON.stringify(names)}`);
      assert.equal(plan.placed, 0, `${name} ${JSON.stringify(names)}`);
      assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), marker, p(closing)], `${name} ${JSON.stringify(names)}`);
    }
  }
});

test('boxed duplicate, optional heading name and float caption retain their published evidence', () => {
  const phrase = 'Temperature\\mbox{-5} is the accepted reading.';
  const duplicate = body(p(opening), p('Temperature-5 is the accepted reading.'), p(closing));
  const result = planPassageUnits(duplicate, [proseUnit(opening), frozenUnit('\n\\iffalse\n'), proseUnit(phrase, 'Revised measurement.'),
    frozenUnit('\n\\fi\n'), proseUnit(phrase + '\\phantom{a}'), proseUnit(closing)], knownNames);
  assert.equal(result?.pdfOnly, 1);
  assert.deepEqual(composeFullText(duplicate, [result.change], BUILD)?.body, [p(opening), marker, p(closing)]);

  const linked = body(p(opening), heading('Results', { id: 's', label: 'I' }), p(middle), p(closing), p('See ', ref('s', 'I'), ' above.'));
  const sections = [proseUnit(opening), frozenUnit('\n\n'), proseUnit('\\section[I\\mbox{\\empty}]{Results}\n' + middle, '\\section[II]{Discussion}Changed.'),
    frozenUnit('\\label{s}\n\n'), proseUnit(closing), frozenUnit('\n\n'), proseUnit('See \\hyperref[s]{\\getrefbykeydefault{s}{name}{Missing}} above.')];
  assert.equal(planPassageUnits(linked, sections, knownNames), null);

  const real: Block = { t: 'figure', id: 'real', images: [], caption: [text('weight -5')] };
  const doc = body(p(opening), real, p(middle), { ...real, id: 'decoy', caption: [text('weight5')] }, p(closing));
  const captions = [proseUnit(opening), frozenUnit('\\begin{figure}\\caption{weight\\mbox{-5}}\\end{figure}'),
    proseUnit(middle + '\\input{deleted-figure}', 'Replacement.'), proseUnit(closing)];
  const floats = planPassageUnits(doc, captions, { ...knownNames, macros: { mbox: { args: 1, body: '\\space#1' } } });
  assert.equal(floats?.pdfOnly, 1);
  assert.deepEqual(composeFullText(doc, [floats.change], BUILD)?.body, [p(opening), real, marker, p(closing)]);
});

test('page and float commands retain their behavior at partial cuts and in macro arguments', () => {
  const revised = 'Revised measurement.';
  const cases: { published: string; edits: (ReturnType<typeof proseUnit> | ReturnType<typeof frozenUnit>)[]; options: PlanPassagesBy }[] = [
    { published: middle + ' [2] Later prose.', edits: [frozenUnit('\n\n'), proseUnit(middle, revised + '\\pagebreak'), proseUnit(' [2] Later prose.'), frozenUnit('\n\n')], options: knownNames },
    { published: 'Earlier prose. ' + middle, edits: [frozenUnit('\n\n\\lead{}'), proseUnit(middle, '\\FloatBarrier\n' + revised), frozenUnit('\n\n')],
      options: { ...knownNames, macros: { lead: { args: 0, body: 'Earlier prose. ' } } } },
    { published: middle, edits: [proseUnit(middle, 'First result.\\cleardoublepage Second result.')],
      options: { ...knownNames, macros: { clearpage: { args: 0, body: 'Cut' } } } },
  ];
  for (const { published, edits, options } of cases) {
    const doc = body(p(opening), p(published), p(closing));
    const plan = planPassageUnits(doc, [proseUnit(opening), ...edits, proseUnit(closing)], options);
    assert.equal(plan?.pdfOnly, 1, published);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), marker, p(closing)]);
  }
  const doc = body(p(opening), p(middle), p(closing));
  const units = [proseUnit(opening), frozenUnit('\n\n'), proseUnit(middle + '\\par{}', revised + '\\ignoreArg{\\newpage}'), proseUnit(' ' + closing)];
  const plan = planPassageUnits(doc, units, { ...knownNames, macros: { ignoreArg: { args: 1, body: 'Cut' } } });
  assert.equal(plan?.placed, 1);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), p(revised + 'Cut ' + closing)]);
});

test('an exact window can include short passages beside an already joined pair', () => {
  const doc = body(p(opening), p('Then.'), p('Also.'), p('Now.'), p(closing));
  const result = planPassageUnits(doc, [three[0], frozenUnit('\n\n'), proseUnit('Then.', 'Later.'),
    frozenUnit('\n\n'), proseUnit('Also.', 'Too.'), frozenUnit('\n\n'), proseUnit('Now.', 'Here.'), frozenUnit('\n\n'), three[2]], by);
  assert.ok(result);
  assert.equal(result.placed, 5);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), p('Later.'), p('Too.'), p('Here.'), p('Last sample result.')]);
});

test('a short phrase between two frozen displays needs the exact intervening paragraph', () => {
  const units = [three[0], frozenUnit('\\[x\\]'), proseUnit('Then.', 'Next.'), frozenUnit('\\[y\\]'), three[2]];
  const checkMath: MathCheck = () => ({ ok: false, reason: 'math-render', token: 'display' });
  for (const phrase of ['Then.', 'Then 2.', 'Other.']) {
    const doc = body(p(opening), display('x'), p(phrase), display('y'), p(closing));
    const result = planPassageUnits(doc, units, { ...by, checkMath });
    assert.ok(result);
    assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [
      p('First sample result.'), display('x'), phrase === 'Then.' ? p('Next.') : { t: 'pdf-only', passages: 1 },
      display('y'), p('Last sample result.'),
    ]);
  }
});

test('the neighbouring places distinguish repeated headings only when one exact heading lies between them', () => {
  const units = [proseUnit('\\opaque{' + opening + '}'), frozenUnit('\n\n'), proseUnit('\\section*{Data}', '\\section*{Samples}'),
    frozenUnit('\n\n'), proseUnit('\\opaque{' + closing + '}')];
  const doc = body(heading('Data'), p(opening), heading('Data'), p(closing), heading('Data'));
  assert.equal(planPassageUnits(doc, units, by), null);
  const result = planPassageUnits(doc, [proseUnit('\\section*{Data}'), frozenUnit('\n\n'), ...units, frozenUnit('\n\n'), proseUnit('\\section*{Data}')], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [
    heading('Data'), p(opening), heading('Samples'), p(closing), heading('Data'),
  ]);
});

test('an unchanged formula keeps its published MathML only with matching TeX in the same position', () => {
  const formula: Inline = { t: 'math', tex: '\\custom{x}', mathml: '<math><mi>x</mi></math>' };
  const doc = body(p('The formula appears here ', formula, '.'), p(closing));
  const checkMath: MathCheck = () => ({ ok: false, reason: 'math-render', token: '\\custom' });
  for (const [before, after] of [['x', 'x'], ['x', 'y'], ['y', 'x']]) {
    const unit = proseUnit('The formula appears here $\\custom{' + before + '}$.', 'Now $\\custom{' + after + '}$.');
    const result = planPassageUnits(doc, [unit, proseUnit(closing)], { ...by, checkMath });
    assert.ok(result);
    assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
      [before === after ? p('Now ', formula, '.') : { t: 'pdf-only', passages: 1 }, p(closing)]);
  }
});

const failedMath: MathCheck = tex => ({ ok: false, reason: 'math-render', token: tex });
const renderedMath = (tex: string): Inline => ({ t: 'math', tex, mathml: '<math><mi>' + tex + '</mi></math>' });

test('expanded formulas are matched by the unfused runs of letters and replayed from the base', () => {
  const x = renderedMath('x');
  const y = renderedMath('y');
  const oldText = 'This longer passage has $\\X$ between words $\\Y$ here.';
  const unit = proseUnit(oldText, 'Now $\\X$ and $\\Y$.');
  const doc = body(p('This longer passage has ', x, ' between words ', y, ' here.'), p(closing));
  const result = planPassageUnits(doc, [unit, proseUnit(closing)], { ...by, checkMath: failedMath });
  assert.ok(result);
  assert.equal(result.change.operations[0].formulaSource, oldText);
  const saved: PassageChange = JSON.parse(JSON.stringify(result.change));
  assert.deepEqual(composeFullText(doc, [saved], BUILD)?.body, [p('Now ', x, ' and ', y, '.'), p(closing)]);
  for (const other of [
    p('This longer passage has between ', x, ' words ', y, ' here.'),
    p('This longer passage has ', x, x, ' between words ', y, ' here.'),
    p('This longer passage has ', x, ' between words here.'),
  ]) assert.equal(composeFullText(body(other, p(closing)), [saved], BUILD), null);
  for (const formulaSource of ['', 'Wrong passage $\\X$ between words $\\Y$ here.', oldText.replace('\\X', '\\A').replace('\\Y', '\\B')]) {
    const changed = { ...saved, operations: [{ ...saved.operations[0], formulaSource }] };
    assert.equal(composeFullText(doc, [changed], BUILD), null);
  }
});

test('one repeated source needs one rendering and a changed formula still needs its own check', () => {
  const x = renderedMath('x');
  const oldText = 'The first formula $\\X$ and the second $\\X$.';
  const unit = proseUnit(oldText, 'Both $\\X$ and $\\X$.');
  for (const second of [x, renderedMath('y')]) {
    const doc = body(p('The first formula ', x, ' and the second ', second, '.'), p(closing));
    assert.equal(planPassageUnits(doc, [unit, proseUnit(closing)], { ...by, checkMath: failedMath })?.placed, second === x ? 1 : 0);
    const changed = proseUnit(oldText, 'Both $\\X$ and $\\Z$.');
    assert.equal(planPassageUnits(doc, [changed, proseUnit(closing)], { ...by, checkMath: failedMath })?.placed, 0);
  }
});

test('a display reuses its own rendering with its number, never an inline rendering', () => {
  const equation: Block = { t: 'equation', id: 'one', label: '(1)', mathml: '<math><mi>x</mi></math>', tex: 'x' };
  const doc = body(p(opening), equation, p(closing));
  const source = opening + '\\begin{equation}\\X\\label{first}\\end{equation}' + closing;
  const unit = proseUnit(source, source.replace(opening, 'New sentence.'));
  const result = planPassageUnits(doc, [unit], { ...by, checkMath: failedMath });
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('New sentence.'), equation, p(closing)]);
  assert.equal(composeFullText(body(p(opening, renderedMath('x'), closing)), [result.change], BUILD), null);
  const relabelled = proseUnit(source, source.replace('{first}', '{second}'));
  assert.equal(planPassageUnits(doc, [relabelled], { ...by, checkMath: failedMath }), null);
});

test('the printed words of a known macro can identify one whole paragraph', () => {
  const oldText = 'The \\term{} is here.';
  const unit = proseUnit(oldText, 'New text.');
  const options = { ...by, macros: { term: { args: 0, body: 'long technical term' } } };
  const paragraph = p('The long technical term is here.');
  const doc = body(paragraph);
  const plan = planPassageUnits(doc, [unit], options);
  assert.ok(plan);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p('New text.')]);
  assert.equal(planPassageUnits(body(paragraph, paragraph), [unit], options), null);
  assert.equal(planPassageUnits(body(p('Prefix. The long technical term is here.')), [unit], options), null);
});

test('a frozen label after a repeated heading does not print extra words', () => {
  const doc = body(heading('Data'), p(opening), heading('Data'), p(closing));
  const units = [proseUnit(opening), frozenUnit('\n\n'), proseUnit('\\section*{Data}', '\\section*{Samples}'),
    frozenUnit('\\label{sec:data}\n\n'), proseUnit(closing)];
  assert.equal(planPassageUnits(doc, units, by), null);
  const result = planPassageUnits(doc, [proseUnit('\\section*{Data}'), frozenUnit('\n\n'), ...units], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [heading('Data'), p(opening), heading('Samples'), p(closing)]);
});

test('a title alone composes from its argument and must still match both readings', () => {
  const doc = paper();
  const result = planPassageUnits(doc, [proseUnit('\\title{A small paper}', '\\title{Un \\emph{artículo}}')], by);
  assert.ok(result?.change.title);
  assert.deepEqual(result.change.operations, []);
  assert.equal(result.placed, 1);
  assert.deepEqual(passageCounts(result.change), { placed: 1, pdfOnly: 0 });
  assert.equal(result.change.title.latex, 'Un \\emph{artículo}');
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.title?.children, [text('Un '), { t: 'em', children: [text('artículo')] }]);
  assert.deepEqual(composed?.body, doc.body);
  assert.equal(composeFullText({ ...doc, title: undefined }, [result.change], BUILD), null);
  assert.equal(composeFullText({ ...doc, title: { t: 'heading', level: 1, children: [text('Something else')] } }, [result.change], BUILD), null);
  for (const latex of ['', 'Un libro', '\\unknown{Un artículo}', 'Un\n\nartículo', 'é'.repeat(1001)]) {
    const changed: PassageChange = { ...result.change, title: { ...result.change.title, latex } };
    assert.equal(composeFullText(doc, [changed], BUILD), null);
  }
});

test('a title in unchanged scanner delimiters counts once beside a body edit', () => {
  const doc = body(p(opening));
  const result = planPassageUnits(doc, [
    frozenUnit('\\begin{document}\n\\title{'), proseUnit('A small paper', 'Un artículo'), frozenUnit('}\n\\maketitle\n'), three[0],
  ], by);
  assert.ok(result?.change.title);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent], [2, 0, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.equal(composed?.passages?.title, true);
  assert.deepEqual(composed?.title?.children, [text('Un artículo')]);
  assert.deepEqual(composed?.body, [p('First sample result.')]);
});

test('a title needs the exact command, matching old words and one printable inline argument', () => {
  const unit = proseUnit('A small paper', 'Un artículo');
  const end = frozenUnit('}');
  const doc = body(p(opening));
  assert.equal(planPassageUnits(doc, [frozenUnit('\\subtitle{'), unit, end, three[0]], by), null);
  for (const units of [
    [proseUnit('\\title{Another paper}', '\\title{Un artículo}')],
    [proseUnit('\\title{A small paper}', '\\title{Un artículo}\\author{Extra}')],
    [proseUnit('\\title{A small paper}', '\\title{Un\\par artículo}')],
    [proseUnit('\\title[Short]{A small paper}', '\\title[Short]{Un artículo}')],
    [frozenUnit('\\title[Short]{'), unit, end],
  ]) {
    const result = planPassageUnits(doc, [...units, three[0]], by);
    assert.ok(result);
    assert.equal(result.change.title, undefined);
    assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('First sample result.')]);
  }
});

test('a refused title leaves the paper name in the header without marking an unrelated paragraph', () => {
  const doc = body(p(middle), p(opening));
  const result = planPassageUnits(doc, [proseUnit('\\title{A small paper}', '\\title{\\unknown{New}}'), three[0]], by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent, result.unplacedTitles], [1, 0, 0, 1]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.equal(composed?.passages?.title, undefined);
  assert.deepEqual(composed?.body, [p(middle), p('First sample result.')]);
});

test('normalization must not make a changed formula eligible for published reuse', () => {
  const doc = body(p('The formula appears here ', renderedMath('\\text{x}'), '.'), p(closing));
  const unit = proseUnit('The formula appears here $\\mbox{x}$.', 'Now $\\text{x}$.');
  const result = planPassageUnits(doc, [unit, proseUnit(closing)], { ...by, checkMath: failedMath });
  assert.equal(result?.placed, 0);
});

test('one unchanged formula can be reused while a changed one passes its own check', () => {
  const x = renderedMath('x');
  const doc = body(p('The first formula ', x, ' and the second ', renderedMath('y'), '.'));
  const unit = proseUnit('The first formula $\\X$ and the second $y$.', 'Now $\\X$ and $z$.');
  const checkMath: MathCheck = tex => tex === 'z' ? { ok: true } : failedMath(tex, false);
  const result = planPassageUnits(doc, [unit], { ...by, checkMath });
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('Now ', x, ' and ', math('z'), '.')]);
});

test('even identical TeX annotations cannot choose between conflicting published renderings', () => {
  const x = renderedMath('x');
  const other: Inline = { t: 'math', tex: 'x', mathml: '<math><mi>other</mi></math>' };
  const doc = body(p('The first formula ', x, ' and the second ', other, '.'), p(closing));
  const unit = proseUnit('The first formula $x$ and the second $x$.', 'Now $x$ and $x$.');
  const result = planPassageUnits(doc, [unit, proseUnit(closing)], { ...by, checkMath: failedMath });
  assert.equal(result?.placed, 0);
});

const changedFrozen = (oldText: string, newText: string) => ({ ...frozenUnit(oldText), newText });

test('a removed display between paragraphs belongs to the hidden passage', () => {
  const doc = body(p(opening), p(middle), display('x=2'), p('Another sentence.'), p(closing));
  const unit = proseUnit(middle + '\\[x=2\\]Another sentence.', '\\mbox{new}');
  const result = planPassageUnits(doc, [three[0], unit, proseUnit(closing)], by);
  assert.ok(result);
  assert.equal(result.pdfOnly, 1);
  assert.equal(passageCounts(result.change).pdfOnly, 1);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p(closing)]);
});

test('a marker cannot contain changes to numbering or definitions used elsewhere', () => {
  const doc = body(p(opening), heading(middle, { label: '1' }), heading(closing, { label: '2' }));
  assert.equal(planPassageUnits(doc, [three[0], proseUnit('\\section{' + middle + '}', '\\section*{Revised}'),
    proseUnit('\\section{' + closing + '}')], by), null);
  const deletions: [Block, string][] = [
    [{ t: 'equation', tex: 'x=2', label: '(1)' }, '\\begin{equation}x=2\\end{equation}'],
    [{ t: 'figure', images: [], caption: [text('Old')] }, '\\begin{figure}\\caption{Old}\\end{figure}'],
    [{ t: 'table', rows: [], caption: [text('Old')] }, '\\begin{table}\\caption{Old}\\end{table}'],
    [p('Old'), '\\begin{theorem}Old\\end{theorem}'],
  ];
  for (const [block, source] of deletions) {
    assert.equal(planPassageUnits(body(p(opening), block, p(closing)),
      [three[0], proseUnit(source, ''), proseUnit(closing)], by), null);
  }
  for (const definition of ['\\setcounter{section}{1}', '\\addtocounter{section}{1}', '\\stepcounter{section}',
    '\\def\\X{x}', '\\let\\X\\x', '\\newcommand{\\X}{x}', '\\renewcommand{\\X}{x}', '\\providecommand{\\X}{x}',
    '\\DeclareMathOperator{\\X}{x}', '\\newtheorem{test}{Old}']) {
    const changed = changedFrozen(definition, definition.replace(/1|section(?=\}$)|x|Old/, '2'));
    for (const formula of ['\\X', '\\thesection', '\\arabic{section}']) {
      const base = body(p(opening), p(middle, renderedMath(formula === '\\X' ? 'x' : '1')));
      for (const replacement of [undefined, 'Now $' + formula + '$.']) {
        assert.equal(planPassageUnits(base, [three[0], changed, proseUnit(middle + '$' + formula + '$', replacement)],
          { ...by, opaque: ['X'], checkMath: failedMath }), null, definition);
      }
    }
  }
});

test('an empty gap cannot prove short, repeated or separately printed words absent', () => {
  const units = [three[0], proseUnit('Yes.', '\\unknown{No.}'), proseUnit(closing)];
  const doc = body(p(opening), p(closing), p('Yes.'));
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('First sample result.'), { t: 'pdf-only', passages: 1 }]);
  assert.equal(planPassageUnits(body(p(opening), p(closing)), units, by), null);
  assert.equal(planPassageUnits(body(p(opening), p(closing), p(middle), p(middle)),
    [three[0], refused, proseUnit(closing), proseUnit(middle)], by), null);
  assert.equal(planPassageUnits(body(p(opening), p(closing)), [three[0], changedFrozen('\\[x\\]', '\\[z\\]'), proseUnit(closing)], by), null);
  const base = body(p(opening), p(closing));
  base.notes = [{ id: 'fn1', label: '1', content: [text(middle)] }];
  assert.equal(planPassageUnits(base, three, by), null);
  base.notes = [];
  base.references = [{ id: 'bib1', label: '1', text: middle, authors: [] }];
  assert.equal(planPassageUnits(base, three, by), null);
});

test('separate footnote text and bibliography edits cannot leave old entries visible', () => {
  const doc = body(p(opening), p('See note.', ref('fn1', '1')), p(closing));
  doc.notes = [{ id: 'fn1', label: '1', content: [text('Old note.')] }];
  doc.references = [{ id: 'bib1', label: '1', text: 'Old entry', authors: [] }];
  for (const source of ['\\footnotetext{Old note.}', '\\begin{thebibliography}{1}\\bibitem{x}Old entry\\end{thebibliography}']) {
    assert.equal(planPassageUnits(doc, [three[0], proseUnit('See note.\\footnotemark'), proseUnit(closing),
      changedFrozen(source, source.replace('Old', 'New'))], by), null);
  }
});

test('an unchanged second title can override a changed first title', () => {
  const doc = body(p(opening));
  for (const units of [
    [proseUnit('\\title{A small paper}', '\\title{New title}'), frozenUnit('\\title{A small paper}\\maketitle')],
    [frozenUnit('\\title{'), proseUnit('A small paper', 'New title'), frozenUnit('}\\title{'), proseUnit('A small paper'), frozenUnit('}\\maketitle')],
  ]) {
    const result = planPassageUnits(doc, [...units, three[0]], by);
    assert.ok(result);
    assert.equal(result.unplacedTitles, 1);
    const composed = composeFullText(doc, [result.change], BUILD);
    assert.deepEqual(composed?.title?.children, [text('A small paper')]);
    assert.deepEqual(composed?.body, [p('First sample result.')]);
  }
});

test('title whitespace is normalized before saving and controls are refused on read', () => {
  const doc = body(p(opening));
  for (const space of ['\n', '\t']) {
    const result = planPassageUnits(doc, [proseUnit('\\title{A small paper}', '\\title{New' + space + 'title}')], by);
    assert.ok(result?.change.title);
    assert.equal(result.change.title.latex, 'New title');
    for (const control of [space, '\u0085']) {
      assert.equal(composeFullText(doc, [{ ...result.change, title: { ...result.change.title, latex: 'New' + control + 'title' } }], BUILD), null);
    }
  }
});

test('replay enforces aggregate limits and refuses extra marker fields', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const result = planPassageUnits(doc, three, by);
  assert.ok(result);
  const [first, marker, last] = result.change.operations;
  for (const extra of [{ unexpected: true }, { footnotes: [] }, { headings: [] }, { equations: [] }]) {
    assert.equal(composeFullText(doc, [{ id: ID, operations: [{ ...marker, ...extra }] }], BUILD), null);
  }
  const changes = Array.from({ length: 65 }, (_, i) => ({ id: i.toString(16).padStart(16, '0'),
    operations: [i ? { ...marker, was: marker.shown } : marker] }));
  assert.ok(composeFullText(doc, changes.slice(0, 64), BUILD));
  assert.equal(composeFullText(doc, changes, BUILD), null);
  const operations = [first, last].map(op => ({ ...op, latex: op.latex + ' '.repeat(200001) }));
  assert.equal(composeFullText(doc, [{ id: ID, operations }], BUILD), null);
});

test('a legacy operation without formulaSource leaves MathML empty', () => {
  const doc = body(p(opening, renderedMath('x'), '.'));
  const change = planPassages(doc, translation(CHAT_SUMMARY, [edit(opening + '$x$.', 'Now $x$.')]), by);
  assert.ok(change);
  assert.equal(change.operations[0].formulaSource, undefined);
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body, [p('Now ', math('x'), '.')]);
});

test('unplaced text cannot survive in a caption or a separately stored reference', () => {
  const figure: Block = { t: 'figure', images: [], caption: [text(middle)] };
  assert.equal(planPassageUnits(body(p(opening), p(closing), figure), three, by), null);
  const doc = body(p(opening), p('Different words.'), p(closing));
  doc.references = [{ id: 'bib1', label: '1', authors: [], title: middle, text: '' }];
  assert.equal(planPassageUnits(doc, three, by), null);
});

test('a changed display is hidden even when a second source unit has the same formula', () => {
  const doc = body(p(opening), display('x'), p(closing));
  const result = planPassageUnits(doc, [three[0], proseUnit('\\[x\\]', '\\unsupported{new}'), frozenUnit('\\[x\\]'), proseUnit(closing)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p(closing)]);
});

test('a marker refuses unknown fields inside its readings and change', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const result = planPassageUnits(doc, three, by);
  assert.ok(result);
  const marker = result.change.operations[1];
  const unknown = { ...result.change, unexpected: true };
  assert.equal(composeFullText(doc, [unknown], BUILD), null);
  const was = { ...marker.was, unexpected: true };
  assert.equal(composeFullText(doc, [{ id: ID, operations: [{ ...marker, was }] }], BUILD), null);
});

test('whitespace around a split title argument preserves the body plan', () => {
  const doc = body(p(opening));
  const result = planPassageUnits(doc, [frozenUnit('\\title\n\t{\n  '), proseUnit('A small paper', 'New title'),
    frozenUnit('\n }\n\\maketitle'), three[0]], by);
  assert.ok(result);
  assert.equal(result.absent, 0);
  assert.equal(result.change.title?.latex, 'New title');
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('First sample result.')]);
});

test('a change to an indirect definition refuses a plan even when the new name is opaque', () => {
  const doc = body(p(opening), p(closing));
  for (const command of ['\\csdef{X}', '\\DeclareTextCommand{\\X}{T1}', '\\glet\\X']) {
    assert.equal(planPassageUnits(doc, [three[0], changedFrozen(command + '{Original expansion}', command + '{Revised expansion}'),
      proseUnit(closing)], by), null);
  }
});

test('a title cannot be carried by a saved explanation', () => {
  const doc = body(p(opening));
  const result = planPassageUnits(doc, [proseUnit('\\title{A small paper}', '\\title{New title}')], by);
  const change = planPassages(doc, explanation('An explanation.', opening, 'after', 0), by);
  assert.ok(result?.change.title);
  assert.ok(change);
  assert.equal(composeFullText(doc, [{ ...change, title: result.change.title }], BUILD), null);
});

test('a change to a frozen affiliation or title delimiter vetoes the unit plan', () => {
  const doc = { ...body(p(opening)), affiliations: ['Old University Name'] };
  assert.equal(planPassageUnits(doc, [proseUnit('\\affiliation{Old University Name}\n' + middle, 'New words.'), three[0]], by), null);
  for (const change of [changedFrozen('\\affiliation{Old University Name}', '\\affiliation{New University Name}'),
    changedFrozen('\\title{', '\\subtitle{'), changedFrozen('}', '} changed')]) {
    assert.equal(planPassageUnits(doc, [change, three[0]], by), null);
  }
});

test('a repeated paragraph needs matching formulas even in a joined window or a marker', () => {
  const sentence = (x: string) => p('The number is ', renderedMath(x), '.');
  const doc = body(p(opening), sentence('y'), p(closing), sentence('x'));
  for (const [x, y] of [['x', 'y'], ['\\X', '\\Y']]) {
    for (const replacement of ['Another number is $' + x + '$.', '\\mbox{Now.}']) {
      const units = [three[0], frozenUnit('\n\n'), proseUnit('The number is $' + x + '$.', replacement),
        frozenUnit('\n\n'), three[2], frozenUnit('\n\n'), proseUnit('The number is $' + y + '$.')];
      const result = planPassageUnits(doc, units, x === 'x' ? by : { ...by, checkMath: failedMath });
      const composed = result && composeFullText(doc, [result.change], BUILD);
      assert.deepEqual(composed?.body, [p('First sample result.'), { t: 'pdf-only', passages: 2 }]);
    }
  }
});

test('ordered TeX distinguishes complete repeated paragraphs', () => {
  const doc = body(p('The number is ', math('x'), math('y')), p(closing), p('The number is ', math('y'), math('x')));
  const result = planPassageUnits(doc, [proseUnit('The number is $x$$y$', 'New number $x$$y$'), proseUnit(closing)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('New number ', math('x'), math('y')), p(closing), p('The number is ', math('y'), math('x'))]);
});

test('adding or removing a numbered row refuses mixed prose and frozen changes', () => {
  const one = '\\begin{align}x&=2\\label{S1.E1}\\end{align}';
  const two = one.replace('\\end', '\\\\y&=3\\end');
  const doc = body(p(opening), { t: 'equation', tex: 'x=2', id: 'S1.E1', label: '(1)' }, display('y=3'), p(closing), display('z=4'));
  for (const make of [proseUnit, changedFrozen]) {
    for (const [old, revised] of [[two, one], [one, two], [two, two.replace('\\\\', '\\\\[bad')]]) {
      assert.equal(planPassageUnits(doc, [three[0], make(old, revised), proseUnit(closing)], by), null);
    }
  }
});

test('a reference printing a heading name vetoes a rename, a number alone does not', () => {
  const units = [three[0], frozenUnit('\n\n'), proseUnit('\\section{' + middle + '}', '\\section{Replacement section title}'),
    frozenUnit('\\label{sec}\n'), proseUnit(closing + ' See \\nameref{sec}.')];
  const base = (name: string) => body(p(opening), heading(middle, { id: 'S1', label: '1' }), p(closing, ' See ', ref('S1', name)));
  assert.equal(planPassageUnits(base('Section 1 ' + middle), units, by), null);
  assert.equal(planPassageUnits(base('1'), units, by), null);
  const numeric = [...units.slice(0, -1), proseUnit(closing + ' See \\ref{sec}.')];
  assert.ok(planPassageUnits(base('1'), numeric, by)?.placed);
});

test('gap evidence uses the expanded old words and cannot assume a failed expansion absent', () => {
  const options = { ...by, macros: { X: { args: 0, body: 'expanded' } } };
  const old = 'Long phrase \\X{} other words.';
  const units = [three[0], proseUnit(old, '\\mbox{New text.}'), three[2]];
  const doc = body(p(opening), p(closing), p('Long phrase expanded other words.'));
  const result = planPassageUnits(doc, units, options);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 2 }]);
  assert.equal(planPassageUnits(body(p(opening), p(closing)), units,
    { ...by, macros: { X: { args: 0, body: '\\unsupported{expanded}' } } }), null);
});

test('title fallback protects separate notes and ignores nested title declarations', () => {
  const doc = body(p(opening));
  doc.notes = [{ id: 'fn1', label: '1', content: [text(middle)] }];
  for (const command of ['thanks', 'footnote', 'footnotetext']) {
    const unit = proseUnit('A small paper\\' + command + '{' + middle + '}', 'New title\\' + command + '{New credit.}');
    assert.equal(planPassageUnits(doc, [frozenUnit('\\title{'), unit, frozenUnit('}'), three[0]], by), null);
  }
  const plan = planPassageUnits(doc, [frozenUnit('\\newcommand{\\unused}{\n\\title{'), proseUnit('A small paper', 'New title'),
    frozenUnit('}}\n\\maketitle'), three[0]], by);
  assert.ok(plan);
  assert.equal(plan.change.title, undefined);
  assert.equal(plan.unplacedTitles, 1);
});

test('both arguments of a multiline title use normal whitespace', () => {
  const result = planPassageUnits(body(p(opening)), [frozenUnit('\\title{'), proseUnit('A small\npaper', 'New\ntitle'), frozenUnit('}'), three[0]], by);
  assert.equal(result?.change.title?.latex, 'New title');
});

test('only a changed standalone note vetoes edits in the surrounding prose', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const note = '\\footnotetext[1]{Old {nested} note.}';
  const plan = (after: string) => planPassageUnits(doc, [three[0], proseUnit(middle + note, 'New words.' + after), proseUnit(closing)], by);
  assert.equal(plan(note)?.pdfOnly, 1);
  assert.equal(plan(note.replace('nested', 'changed')), null);
});

test('two markers can account for all occurrences of repeated words', () => {
  const doc = body(p(opening), p(middle), p(closing), p(middle));
  const result = planPassageUnits(doc, [three[0], refused, proseUnit(closing), refused], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p(closing), { t: 'pdf-only', passages: 1 }]);
});

test('identical formula sequences keep the existing neighbouring window', () => {
  const doc = body(p(opening), p('The number is ', math('x + 1'), '.'), p(closing), p('The number is ', math('x+1'), '.'));
  const units = [three[0], frozenUnit('\n\n'), proseUnit('The number is $x+1$.', 'Now $x+1$.'), frozenUnit('\n\n'), proseUnit(closing)];
  assert.equal(planPassageUnits(doc, units, by), null);
  const result = planPassageUnits(doc, [...units, frozenUnit('\n\n'), proseUnit('The number is $x+1$.')], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), p('Now ', math('x+1'), '.'), p(closing), p('The number is ', math('x+1'), '.')]);
});

test('a short preamble title falls back separately from a changed preamble abstract', () => {
  const doc = { ...body(p(closing)), abstract: [p(opening)] };
  const result = planPassageUnits(doc, [frozenUnit('\\documentclass{article}\\title[Short]{  '),
    proseUnit('A small paper', 'New title'), frozenUnit('  }\n\\abstract{'), three[0], frozenUnit('}\n\\begin{document}'), three[2]], by);
  assert.ok(result);
  assert.deepEqual([result.unplacedTitles, result.placed, result.absent], [1, 2, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.abstract, [p('First sample result.')]);
  assert.deepEqual(composed?.body, [p('Last sample result.')]);
});

test('a heading and an unrelated table cell may print the same words', () => {
  const doc = body(p(opening), heading('Average fidelity.'), p(closing),
    { t: 'table', rows: [[{ header: true, colSpan: 1, rowSpan: 1, content: [text('Average fidelity')] }]], caption: [] });
  const units = [three[0], frozenUnit('\n\n'), proseUnit('\\section*{Average fidelity.}', '\\section*{New section}'),
    frozenUnit('\n\n'), three[2]];
  assert.equal(planPassageUnits(doc, units, by), null);
  const table = frozenUnit('\\begin{table}\\begin{tabular}{c}Average fidelity\\end{tabular}\\end{table}');
  const result = planPassageUnits(doc, [...units, table], by);
  assert.equal(result?.placed, 3);
});

test('a formula match beyond the first sixteen exact candidates still identifies the paragraph', () => {
  const others = Array.from({ length: 20 }, (_, i) => p('The number is ', math(String(i)), '.'));
  const doc = body(...others, p('The number is ', math('x + 1'), '.'));
  const edit = proseUnit('The number is $x+1$.', 'Now $x+1$.');
  assert.equal(planPassageUnits(doc, [edit], by), null);
  const retained = others.flatMap((_, i) => [proseUnit('The number is $' + i + '$.'), frozenUnit('\n\n')]);
  const result = planPassageUnits(doc, [...retained, edit], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [...others, p('Now ', math('x+1'), '.')]);
});

test('a changed paragraph cannot use a repeated formula with two agreeing candidates and one different one', () => {
  const same = p('The number is ', math('x'), '.');
  const doc = body(p(opening), same, p('The number is ', math('y'), '.'), same, p(closing));
  const result = planPassageUnits(doc, [three[0], proseUnit('The number is $x$.', 'Now $x$.'), three[2]], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.')]);
});

test('an independent replacement already covers a repeated formula fragment inside it', () => {
  const doc = body(p(opening), p('The number is ', math('x'), '.'), p(closing), p('Another experiment. The number is ', math('y'), '.'));
  const units = [three[0], proseUnit('The number is $\\X$.', 'Now $\\X$.'), three[2],
    proseUnit('Another experiment. The number is $y$.', 'A different experiment used $y$.')];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.'), p('A different experiment used ', math('y'), '.')]);
});

test('only the preamble abstract can replace a published abstract', () => {
  for (const command of ['abstract', 'keywords', 'subtitle']) {
    const doc = { ...body(p(closing)), abstract: [p(opening)] };
    const plan = planPassageUnits(doc, [frozenUnit('\\title{A small paper}\n\\' + command + '{'), three[0],
      frozenUnit('}\n\\begin{document}'), three[2]], by);
    if (command !== 'abstract') {
      assert.equal(plan, null);
      continue;
    }
    assert.ok(plan);
    assert.equal(plan.unplacedTitles, 0);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.abstract, [p('First sample result.')]);
  }
});

test('a display fused to an independently covered formula does not pull the display into a marker', () => {
  const doc = body(p(opening), p('The number is ', math('x'), '.'), p(closing), p('Another experiment. The number is ', math('y'), '.'), display('z'));
  const units = [three[0], proseUnit('The number is $\\X$.', 'Now $\\X$.'), three[2],
    proseUnit('Another experiment. The number is $y$.', 'A different experiment used $y$.'), frozenUnit('\\[z\\]')];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.'), p('A different experiment used ', math('y'), '.'), display('z')]);
});

test('a repeated passage with a display uses its old display TeX', () => {
  const doc = body(p(opening), display('x'), p(middle), p(closing), p(opening), display('y'), p(middle));
  const units = [proseUnit(opening + '\\[x\\]' + middle, 'New text.\\[x\\]New result.'), proseUnit(closing)];
  assert.equal(planPassageUnits(doc, units, by), null);
  const result = planPassageUnits(doc, [...units, frozenUnit(opening + '\\[y\\]' + middle)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('New text.'), display('x'), p('New result.'), p(closing), p(opening), display('y'), p(middle)]);
});

test('a repeated passage can surround an unchanged display in separate scanner units', () => {
  const lead = 'This is an earlier observation.';
  const doc = body(p(lead), p(opening), display('x'), p(middle), p(closing), p(opening), display('y'), p(middle));
  const units = [proseUnit(lead), frozenUnit('\n\n'), three[0], frozenUnit('\n\t\\[x\\]\n\t'), proseUnit(middle, 'New result.'), frozenUnit('\n\n'),
    proseUnit(closing), frozenUnit('\n\n'), proseUnit(opening), frozenUnit('\n\t\\[y\\]\n\t'), proseUnit(middle)];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p(lead), p('First sample result.'), display('x'), p('New result.'), p(closing), p(opening), display('y'), p(middle)]);
});

test('a complete title command inside an argument cannot supply the paper title', () => {
  const plan = planPassageUnits(body(p(opening)), [frozenUnit('\\newcommand{\\unused}{\n'),
    proseUnit('\\title{A small paper}', '\\title{New title}'), frozenUnit('}\n'), three[0]], by);
  assert.ok(plan);
  assert.equal(plan.change.title, undefined);
  assert.equal(plan.unplacedTitles, 1);
});

test('only the replaced part of a cut paragraph accounts for another formula candidate', () => {
  const part = 'Another experiment measured the sample.';
  for (const inside of [true, false]) {
    const doc = body(p(opening), p('The number is ', math('x'), '.'), p(closing),
      p('Prefix. ', part + ' The number is ', math('y'), '.'));
    const edit = inside ? proseUnit(part + ' The number is $y$.', 'A different experiment used $y$.') : proseUnit(part, 'Other evidence.');
    const result = planPassageUnits(doc, [three[0], proseUnit('The number is $\\X$.', 'Now $\\X$.'), three[2], edit], by);
    assert.ok(result);
    const out = composeFullText(doc, [result.change], BUILD);
    assert.deepEqual(out?.body, inside
      ? [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.'), p('Prefix. A different experiment used ', math('y'), '.')]
      : [p('First sample result.'), { t: 'pdf-only', passages: 3 }]);
  }
});

test('item boundaries still count when the list opens in another unit', () => {
  const doc = body(p(opening), p(middle), p(closing), p('Rule ', ref('rule', '2')));
  for (const ending of ['\\item Extra. \\item', '\\item[Other]']) {
    const units = [proseUnit(opening), frozenUnit('\\begin{enumerate}\\item '),
      proseUnit(middle + '\\item', middle + ending), frozenUnit('\\label{rule}'), proseUnit(closing), frozenUnit('\\end{enumerate}')];
    assert.equal(planPassageUnits(doc, units, by), null);
  }
});

test('a marked section cannot leave a short name in a link', () => {
  const units = [proseUnit('\\section[Old name]{Old name with more words}', '\\section[New name]{New name with more words}'),
    frozenUnit('\\label{sec}\n'), proseUnit(closing), frozenUnit('\n\n'), proseUnit('See \\nameref{sec}.')];
  const section = heading('Old name with more words', { id: 'S1', label: '1' });
  for (const label of ['Old name', 'Section 2', 'Old name 1', '1 afterwards', 'Long1']) {
    const link = ref('S1', label);
    assert.equal(planPassageUnits(body(section, p(closing), p('See ', link, '.')), units, by), null);
    assert.equal(planPassageUnits({ ...body(section, p(closing)), title: { t: 'heading', level: 1, children: [link] } }, units, by), null);
  }
});

test('a heading link can print its number with a single prefix', () => {
  const units = [proseUnit('\\section{' + middle + '}', '\\section{Replacement section title}'), frozenUnit('\\label{sec}\n'), proseUnit(closing)];
  for (const [label, link] of [['Appendix A', 'A'], ['II', 'Section II'], ['Appendix A', 'Appx. A'],
    ['1.2', 'section 1.2'], [undefined, 'VI'], ['1.2', '§ 1.2'], ['1', 'Sección 1']] as const) {
    const doc = body(heading(middle, { id: 'S1', label }), p(closing, ' See ', ref('S1', link)));
    assert.ok(planPassageUnits(doc, units, by));
  }
});

test('old text macros choose the expanded paragraph even beside a literal match', () => {
  const doc = body(p('Long phrase expanded other words.'), p('Long phrase other words.'));
  const units = [proseUnit('Long phrase \\X{} other words.', 'New phrasing.'), frozenUnit('\n\\input{other}')];
  const result = planPassageUnits(doc, units, { ...by, macros: { X: { args: 0, body: 'expanded' } } });
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('New phrasing.'), doc.body[1]]);
});

test('unrelated words in a gap cannot bound an unrendered macro', () => {
  const doc = body(p(opening), p('Unrelated text.'), p(closing), p('Long phrase expanded other words. End.'));
  const units = [three[0], frozenUnit('\n\n'), proseUnit('Long phrase \\X{} other words. \\mbox{End.}', 'Revised wording.'),
    frozenUnit('\n\n'), proseUnit(closing)];
  assert.equal(planPassageUnits(doc, units, { ...by, macros: { X: { args: 0, body: 'expanded' } } }), null);
});

test('spaces inside text in a formula distinguish otherwise identical paragraphs', () => {
  for (const command of ['text', 'textbf', 'mbox', 'hbox', 'intertext']) {
    const first = '\\' + command + '{a b}';
    const second = '\\' + command + '{ab}';
    const sentence = (tex: string) => p('The number is ', math(tex), '.');
    const doc = body(p(opening), sentence(second), p(closing), sentence(first));
    const sep = frozenUnit('\n\n');
    const units = [three[0], sep, proseUnit('The number is $' + first + '$.', 'Changed number $z$.'),
      sep, proseUnit(closing), sep, proseUnit('The number is $' + second + '$.')];
    const plan = planPassageUnits(doc, units, by);
    assert.ok(plan);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p('First sample result.'), { t: 'pdf-only', passages: 1 }]);
  }
});

test('an omitted preamble field cannot replace identical words in the body', () => {
  for (const command of ['abstract', 'keywords', 'subtitle']) {
    const units = [frozenUnit('\\' + command + '{'), proseUnit(middle, 'Replacement here.'),
      frozenUnit('}\n\\begin{document}\n\\input{other}\n\\end{document}')];
    const doc = body(p(opening), p(middle), p(closing));
    assert.equal(planPassageUnits(doc, units, by), null);
    const front = { ...doc, abstract: [p(middle)] };
    assert.equal(planPassageUnits(front, units, by), null);
    const plan = planPassageUnits(front, [...units, { ...frozenUnit(middle), path: 'other.tex' }], by);
    if (command !== 'abstract') {
      assert.equal(plan, null);
      continue;
    }
    assert.ok(plan);
    const composed = composeFullText(front, [plan.change], BUILD);
    assert.deepEqual(composed?.abstract, [p('Replacement here.')]);
    assert.deepEqual(composed?.body, doc.body);
  }
});

test('a preamble abstract and an included body file can print the same sentence', () => {
  const doc = { ...body(heading('Introduction', { label: '1' }), p(middle)), abstract: [p(middle)] };
  const path = 'section/introduction.tex';
  const units = [frozenUnit('\\abstract{ '), proseUnit(middle, 'A revised abstract.'),
    frozenUnit('\n}\n\n\\begin{document}\n\\maketitle\n\\input{section/introduction}\n\\end{document}'),
    { ...frozenUnit('\n'), path }, { ...proseUnit('\\section{Introduction}'), path },
    { ...frozenUnit('\n\\label{sec:introduction}\n\n'), path }, { ...proseUnit(middle), path }];
  const plan = planPassageUnits(doc, units, by);
  assert.ok(plan);
  const composed = composeFullText(doc, [plan.change], BUILD);
  assert.deepEqual(composed?.abstract, [p('A revised abstract.')]);
  assert.deepEqual(composed?.body, doc.body);
});

test('a missing preamble field counts as absent without hiding body paragraphs', () => {
  const doc = body(p(opening), p(closing));
  const units = [frozenUnit('\\keywords{'), proseUnit(middle, 'Replacement here.'), frozenUnit('}\n\\begin{document}'), three[0]];
  const plan = planPassageUnits(doc, units, by);
  assert.equal(plan?.absent, 1);
  assert.deepEqual(plan && composeFullText(doc, [plan.change], BUILD)?.body, [p('First sample result.'), p(closing)]);
});

const failedExpansion = { ...by, macros: { X: { args: 1, body: '\\unsupported{#1}' } } };
const unresolved = (old: string) => [three[0], frozenUnit('\n\n'), proseUnit(old, 'Revised wording.'), frozenUnit('\n\n'), proseUnit(closing)];
const literalSource = 'The measurement improved \\X{a hidden argument} during the last experiment.';

test('literal runs confined to a gap prove a marker but never a placement', () => {
  const doc = body(p(opening), p('The measurement improved a hidden argument during the last experiment.'), p(closing));
  const result = planPassageUnits(doc, unresolved(literalSource), failedExpansion);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p(closing)]);
});

test('each literal run of an unrendered unit must occur only inside the gap', () => {
  const published = p('The measurement improved significantly during the last experiment.');
  const duplicate = p('Another run failed during the last experiment.');
  for (const doc of [body(p(opening), published, p(closing), duplicate),
    body(p(opening), p('The measurement improved.'), p(closing)),
    { ...body(p(opening), published, p(closing)), affiliations: ['The measurement improved'] }]) {
    assert.equal(planPassageUnits(doc, unresolved(literalSource), failedExpansion), null);
  }
});

test('arguments, math and short fragments cannot prove an unrendered unit is in the gap', () => {
  const doc = body(p(opening), p('A hidden argument. Some more arguments. Formula argument.'), p(closing));
  const old = 'Too short \\X{A hidden argument} \\mbox{Some more arguments} $Formula argument$ End.';
  assert.equal(planPassageUnits(doc, unresolved(old), failedExpansion), null);
});

test('standalone grouped prose still counts when a later macro fails', () => {
  const doc = body(p(opening), p('The measurement improved.'), p(closing), p('An earlier result.'));
  for (const prefix of ['{An earlier result.}', '[An earlier result.]']) {
    const old = prefix + ' $x$ The measurement improved. \\X{argument}';
    assert.equal(planPassageUnits(doc, unresolved(old), failedExpansion), null);
  }
});

test('the published abstract stays covered when source commands lose printed words', () => {
  for (const [source, printed] of [['\\LaTeX{}', 'LaTeX'], ['\\TeX{}', 'TeX']]) {
    const doc = { ...body(p(opening), p(closing)), abstract: [p('Our paper uses ' + printed + ' throughout.'), p(middle)] };
    const field = proseUnit('Our paper uses ' + source + ' throughout.', 'Nuestro artículo usa ' + source + ' siempre.');
    const plan = planPassageUnits(doc, [frozenUnit('\\abstract{'), field, frozenUnit('}\n\\begin{document}'), three[0], proseUnit(closing)], by);
    assert.ok(plan);
    assert.deepEqual([plan.absent, plan.pdfOnly], [0, 1]);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.abstract, [{ t: 'pdf-only', passages: 1 }]);
  }
});

test('a lossy command cannot establish that a body passage or keyword is absent', () => {
  const field = proseUnit('Our paper uses \\LaTeX{} throughout.', 'Revised words.');
  const doc = body(p(opening), p(closing), p('Our paper uses LaTeX throughout.'));
  assert.equal(planPassageUnits(doc, [three[0], field, proseUnit(closing)], by), null);
  assert.equal(planPassageUnits(doc, [frozenUnit('\\keywords{'), field, frozenUnit('}\n\\begin{document}'), three[0]], by), null);
});

test('keywords and subtitles cannot overwrite a phrase in an unchanged abstract', () => {
  const sentence = 'We study quantum information and coding.';
  for (const name of ['keywords', 'subtitle']) {
    const doc = { ...body(p(opening), p(closing)), abstract: [p(sentence)] };
    const units = [frozenUnit('\\' + name + '{'), proseUnit('quantum information', 'información cuántica'),
      frozenUnit('}\n\\begin{document}\n\\begin{abstract}\n'), proseUnit(sentence), frozenUnit('\n\\end{abstract}\n'), three[0]];
    assert.equal(planPassageUnits(doc, units.filter(unit => unit.oldText !== sentence), by), null);
    const plan = planPassageUnits(doc, units, by);
    assert.ok(plan);
    assert.deepEqual([plan.absent, plan.placed], [1, 1]);
    const composed = composeFullText(doc, [plan.change], BUILD);
    assert.deepEqual(composed?.abstract, doc.abstract);
    assert.deepEqual(composed?.body, [p('First sample result.'), p(closing)]);
  }
});

test('a link printing the old full or short heading name vetoes a numeric-looking reference', () => {
  for (const [name, short, label, link] of [['Case 1', '', '1', 'Case 1'], ['Experiment 1', '', '1', 'Experiment 1'],
    ['Model I', '', 'I', 'Model I'], ['Mix', '', undefined, 'Mix'], ['A longer heading', '[Case 1]', '1', 'CASE 1'],
    ['Experiment', '', '1', 'Experiment 1']] as const) {
    const doc = body(heading(name, { id: 'S1', label }), p(closing), p('See ', ref('S1', link), '.'));
    const units = [proseUnit('\\section' + short + '{' + name + '}', '\\section{Translated heading}'),
      frozenUnit('\\label{sec}\n'), proseUnit(closing), frozenUnit('\n\n'), proseUnit('See \\nameref{sec}.')];
    assert.equal(planPassageUnits(doc, units, by), null);
  }
});

test('a compact section sign still requires the correct number', () => {
  const units = [proseUnit('\\section{' + middle + '}', '\\section{New heading}'), proseUnit(closing)];
  const doc = (link: string) => body(heading(middle, { id: 'S1', label: '1' }), p(closing, ref('S1', link)));
  assert.ok(planPassageUnits(doc('§1'), units, by));
  assert.equal(planPassageUnits(doc('§2'), units, by), null);
});

test('counter arithmetic and numbering options inside prose cannot shift later references', () => {
  for (const [old, revised] of [['\\item', '\\advance\\value{enumi} by 1 \\item'],
    ['\\global\\advance\\value{enumi} by 1', '\\global\\advance\\value{enumi} by 2'],
    ['\\value{enumi}', '\\value{enumii}'], ['\\begin{enumerate}', '\\begin{enumerate}[start=3]'],
    ['\\captionof{figure}{Photo}', '\\captionof{table}{Photo}'],
    ['\\hypertarget{test}{Old}', '\\hypertarget{new}{New}'],
    ['\\begin{theorem}[one]', '\\begin{theorem}[two]']]) {
    const units = [three[0], frozenUnit('\n\n'), proseUnit(middle + old, middle + revised), frozenUnit('\\label{rule}\n'), proseUnit(closing)];
    assert.equal(planPassageUnits(body(p(opening), p(middle), p(closing), p('Rule ', ref('rule', '2'))), units, by), null);
  }
});

test('a failed macro argument may disappear but cannot survive outside the gap', () => {
  const options = { ...by, macros: { X: { args: 1, body: '\\mbox{#1}' } } };
  const doc = body(p(opening), p('The measurement improved.'), p(closing));
  for (const arg of ['The previous conclusion is false.', '\\emph{The previous conclusion is false.}']) {
    const units = unresolved('The measurement improved. \\X{' + arg + '}');
    assert.equal(planPassageUnits(doc, units, options)?.pdfOnly, 1);
    assert.equal(planPassageUnits(body(...doc.body, p('The previous conclusion is false.')), units, options), null);
  }
});

test('formula text keeps spaces after optional and preceding arguments', () => {
  for (const command of ['hbox to 4em', 'vbox spread 2pt', 'makebox[4em]', 'raisebox{1pt}', 'colorbox{c}', 'textcolor{red}', 'raisebox{1pt}[4em][2em]', 'shortstack', 'underline']) {
    const formula = (text: string) => '\\' + command + '{' + text + '}';
    const sentence = (text: string) => p('The number is ', math(formula(text)), '.');
    const doc = body(p(opening), sentence('ab'), p(closing), sentence('a b'));
    const sep = frozenUnit('\n\n');
    const units = [three[0], sep, proseUnit('The number is $' + formula('a b') + '$.', 'El número es $' + formula('a b') + '$.'),
      sep, proseUnit(closing), sep, proseUnit('The number is $' + formula('ab') + '$.')];
    const plan = planPassageUnits(doc, units, by);
    assert.ok(plan);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p('First sample result.'), { t: 'pdf-only', passages: 1 }]);
  }
});

test('a second published copy must be claimed by the new source', () => {
  const doc = body(p(opening), p(middle), p(closing), p(middle));
  const units = [three[0], frozenUnit('\n\n'), proseUnit(middle, 'Updated measurement.'), frozenUnit('\n\n'), proseUnit(closing)];
  assert.equal(planPassageUnits(doc, units, by), null);
  const claimed = planPassageUnits(doc, [...units, frozenUnit('\n\n' + middle)], by);
  assert.ok(claimed);
  assert.deepEqual(composeFullText(doc, [claimed.change], BUILD)?.body,
    [p('First sample result.'), p('Updated measurement.'), p(closing), p(middle)]);
});

test('a repeated short heading needs both its neighbours and a retained copy', () => {
  const doc = body(p(opening), heading('Data'), p(closing), heading('Data'));
  const units = [three[0], frozenUnit('\n\n'), proseUnit('\\section{Data}', '\\section{Inputs}'), frozenUnit('\n\n'), three[2]];
  assert.equal(planPassageUnits(doc, units, by), null);
  const plan = planPassageUnits(doc, [...units, frozenUnit('\n\n'), proseUnit('\\section{Data}')], by);
  assert.ok(plan);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body.at(-1), heading('Data'));
});

test('a revised paragraph still claims its old prose across a separate footnote', () => {
  const old = 'The measurement improved\\footnote{Values in seconds.} during the last experiment.';
  const doc = body(p('The measurement improved', ref('fn1', '*'), ' during the last experiment.'));
  doc.notes = [{ id: 'fn1', label: '*', content: [text('Values in seconds.')] }];
  const plan = planPassageUnits(doc, [proseUnit(old, 'Revised. ' + old)], by);
  assert.equal(plan?.placed, 1);
});

test('a citation in an extra published copy cannot conceal the repeated words', () => {
  const extra = p('The second sample ', ref('rule', '2'), ' needed more time.');
  const units = [three[0], frozenUnit('\n\n'), proseUnit(middle, 'Updated measurement.'), frozenUnit('\n\n'), proseUnit(closing)];
  assert.equal(planPassageUnits(body(p(opening), p(middle), p(closing), extra), units, by), null);
});

test('unplaced keyword runs are judged after the matching body paragraph is replaced', () => {
  const keyword = proseUnit('Open quantum systems \\sep parameter estimation', 'Sistemas abiertos \\sep estimación de parámetros');
  const units = [frozenUnit('\\keywords{'), keyword, frozenUnit('}\n\\begin{document}\n'), three[0],
    frozenUnit('\n\n'), proseUnit('We study open quantum systems.', 'A revised paragraph.'), frozenUnit('\n\n'), proseUnit(closing)];
  const doc = body(p(opening), p('We study open quantum systems.'), p(closing));
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.absent, result.placed, result.pdfOnly], [1, 2, 0]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), p('A revised paragraph.'), p(closing)]);
  for (const extra of ['We also study parameter estimation.', 'Open quantum systems, parameter estimation']) {
    assert.equal(planPassageUnits(body(...doc.body, p(extra)), units, by), null);
  }
  assert.equal(planPassageUnits(doc, [units[0], proseUnit('A \\sep B', 'C'), ...units.slice(2)], by), null);
});

test('a partly known unit between adjacent anchors needs a literal run and no unclaimed copy', () => {
  const doc = body(p(opening), p(closing));
  const units = unresolved('A long missing passage \\sep another missing phrase');
  assert.equal(planPassageUnits(doc, units, by)?.absent, 1);
  assert.equal(planPassageUnits(body(...doc.body, p('Another missing phrase.')), units, by), null);
  assert.equal(planPassageUnits(doc, unresolved('Short \\sep text'), by), null);
});

test('a frozen bibliography can account for an argument outside a failed expansion', () => {
  const words = 'The previous conclusion is false.';
  const doc = body(p(opening), p('The measurement improved.'), p(closing));
  doc.references = [{ id: 'bib1', authors: [], text: words, label: '1' }];
  const units = unresolved('The measurement improved. \\X{' + words + '}');
  assert.equal(planPassageUnits(doc, units, failedExpansion), null);
  const frozen = frozenUnit('\\begin{thebibliography}{1}\\bibitem{x}' + words + '\\end{thebibliography}');
  const plan = planPassageUnits(doc, [...units, frozen], failedExpansion);
  assert.ok(plan);
  assert.deepEqual([plan.placed, plan.pdfOnly], [1, 1]);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.references, doc.references);
  assert.equal(planPassageUnits({ ...doc, body: [...doc.body, p(words)] }, [...units, frozen], failedExpansion), null);
});

test('a lossy body transcription cannot claim a reserved abstract or an unrelated shorter sentence', () => {
  const short = 'We study documents.';
  const actual = 'We study LaTeX documents.';
  const change = proseUnit('We study \\LaTeX{} documents.', 'Estudiamos documentos de LaTeX.');
  const units = [change, frozenUnit('\n\n'), proseUnit(closing)];
  const doc = { ...body(p(actual), p(closing)), abstract: [p(short)] };
  const result = planPassageUnits(doc, [frozenUnit('\\abstract{'), proseUnit(short), frozenUnit('}\n\\begin{document}'), ...units], by);
  assert.ok(result);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.abstract, doc.abstract);
  assert.deepEqual(composed?.body, [{ t: 'pdf-only', passages: 1 }, p(closing)]);
  const repeated = body(p(short), p(actual), p(closing));
  const plan = planPassageUnits(repeated, units, by);
  if (plan) assert.deepEqual(composeFullText(repeated, [plan.change], BUILD)?.body, [{ t: 'pdf-only', passages: 1 }, p(closing)]);
  assert.equal(planPassageUnits(doc, [frozenUnit('\\abstract{'), proseUnit(short), frozenUnit('}\n\\begin{document}'),
    proseUnit(short, 'Another sentence.'), proseUnit(closing)], by)?.placed ?? 0, 0);
});

test('a source name reference vetoes a renamed heading even without a published link', () => {
  const doc = body(heading('Methods', { id: 'S1', label: '1' }), p(closing), p('See Methods.'));
  for (const command of ['nameref*', 'NameRef', 'myTitleRef*']) {
    const units = [proseUnit('\\section{Methods}', '\\section{Métodos}'), frozenUnit('\\label{sec}\n'),
      proseUnit(closing), frozenUnit('\n\n'), proseUnit('See \\' + command + '{sec}.')];
    assert.equal(planPassageUnits(doc, units, by), null);
  }
});

test('counter register syntax cannot change outside prose words', () => {
  for (const expression of ['\\value{enumi} 1', '\\value{enumi}=\\numexpr1\\relax', '\\global\\csname c@enumi\\endcsname=1', '\\count0=1']) {
    const old = middle + expression + ' \\item';
    const units = [three[0], frozenUnit('\n\n'), proseUnit(old, old.replace('1', '2')), frozenUnit('\\label{rule}\n'), proseUnit(closing)];
    assert.equal(planPassageUnits(body(p(opening), p(middle), p(closing), p('Rule ', ref('rule', '2'))), units, by), null);
  }
});

test('short unclaimed paragraph copies veto a plan even when placement is clear', () => {
  const doc = body(p(opening), p('Data'), p(closing), p('Data'));
  const units = unresolved('Data');
  assert.equal(planPassageUnits(doc, units, by), null);
  assert.equal(planPassageUnits(doc, [...units, proseUnit('Other data.')], by), null);
  assert.equal(planPassageUnits(doc, [...units, proseUnit('\\unknown{Data}')], by), null);
  assert.equal(planPassageUnits(doc, [proseUnit(opening, 'Data'), ...units.slice(1)], by), null);
  assert.ok(planPassageUnits(doc, [...units, frozenUnit('\n\n'), proseUnit('Data')], by));
});

test('a short paragraph printed twice through a second file read cannot stay visible', () => {
  const units = [frozenUnit('\\documentclass{article}\n\n\\begin{document}\n\\input{part}\n\n'),
    { ...proseUnit('Results.', 'Findings.'), path: 'part.tex' }, proseUnit('Original paragraph.', 'New paragraph.'),
    frozenUnit('\n\n'), proseUnit('\\csname input\\endcsname{part}'), frozenUnit('\n\\end{document}')];
  assert.equal(planPassageUnits(body(p('Results.'), p('Original paragraph.'), p('Results.')), units, by), null);
});

test('a hidden draft edit cannot replace an unchanged paragraph in an included file', () => {
  const units = [frozenUnit('\\documentclass{article}\n\\usepackage{comment}\\excludecomment{draft}\n\\begin{document}\n\\input{part}\n\n\\begin{draft}\n'),
    { ...proseUnit('Original paragraph.'), path: 'part.tex' }, proseUnit('Original paragraph.', 'New paragraph.'),
    frozenUnit('\n\\end{draft}\n\\end{document}')];
  assert.equal(planPassageUnits(body(p('Original paragraph.')), units, by), null);
});

test('an edit inside a discarded file argument cannot take the active file’s paragraph', () => {
  const part = { ...proseUnit('Original paragraph.', 'New paragraph.'), path: 'part.tex' };
  const active = { ...proseUnit('Original paragraph.'), path: 'active.tex' };
  assert.equal(planPassageUnits(body(p('Original paragraph.')), [part, active], by), null);
  const doc = body(p(opening), p('Original paragraph.'), p(closing), p('Original paragraph.'), p(middle));
  const result = planPassageUnits(doc, [{ ...proseUnit(opening), path: part.path }, { ...frozenUnit('\n\n'), path: part.path }, part,
    { ...frozenUnit('\n\n'), path: part.path }, { ...proseUnit(closing), path: part.path },
    { ...active, newText: 'Other revision.' }, { ...frozenUnit('\n\n'), path: active.path }, { ...proseUnit(middle), path: active.path }], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p(opening), p('New paragraph.'), p(closing), p('Other revision.'), p(middle)]);
});

test('a heading after leading prose in a replacement does not count as a surviving original', () => {
  const doc = body(p(opening), heading('Funding'), p(closing));
  const result = planPassageUnits(doc, [three[0], frozenUnit('\n\n'), proseUnit('\\section*{Funding}', 'Revised. \\section*{Funding}'), frozenUnit('\n\n'), proseUnit(closing)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('First sample result.'), p('Revised.'), heading('Funding'), p(closing)]);
});

test('two revised copies of the same short paragraph leave no original to account for', () => {
  const doc = body(p(opening), p('Data'), p(closing), p('Data'), p(middle));
  const result = planPassageUnits(doc, [...unresolved('Data'), frozenUnit('\n\n'), proseUnit('Data', 'Other result.'),
    frozenUnit('\n\n'), proseUnit(middle)], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p('First sample result.'), p('Revised wording.'), p(closing), p('Other result.'), p(middle)]);
});

test('a label in a marked heading is protected even when the heading itself is frozen', () => {
  const doc = body(p(opening), heading('Methods'), p(middle), p(closing), p('See Methods.'));
  const units = [three[0], frozenUnit('\n\n\\section{Methods}\\label{sec}\n'), refused, frozenUnit('\n\n'), proseUnit(closing)];
  assert.ok(planPassageUnits(doc, units, by)?.pdfOnly);
  assert.equal(planPassageUnits(doc, [...units, frozenUnit('\n\nSee \\nameref*{sec}.')], by), null);
});

test('a separated star or an unresolved name target cannot leave an old heading in prose', () => {
  const section = proseUnit('\\section{Methods}', '\\section{Métodos}');
  const prefix = [section, frozenUnit('\\label{sec}\n'), proseUnit(closing), frozenUnit('\n\n')];
  const doc = body(heading('Methods', { id: 'S1', label: '1' }), p(closing), p('See Methods.'));
  for (const suffix of [' *{sec}', '\n* {sec}', '% comment\n *\t{sec}', ' *% another\n{sec}', ' {\\key}', ' *\\key', '{}', '{missing}']) {
    for (const unit of [proseUnit, frozenUnit]) {
      assert.equal(planPassageUnits(doc, [...prefix, unit('See \\nameref' + suffix + '.')], by), null, suffix);
    }
  }
  const numbered = body(doc.body[0], p(closing), p('See ', ref('S1', '1'), '.'));
  for (const command of ['ref', 'autoref', 'cref', 'Cref']) {
    assert.ok(planPassageUnits(numbered, [...prefix, proseUnit('See \\' + command + '{sec}.')], by)?.placed);
  }
});

test('nondecimal counter operands cannot leave a later numbered reference unchanged', () => {
  const doc = body(p(opening), { t: 'list', ordered: true, items: [[text('First rule applies here.')], [text('Second rule applies here.')]] },
    p(closing), p('Rule ', ref('rule', '11'), '.'));
  const sentence = (operand: string) => '\\item First rule applies here. \\global\\csname c@enumi\\endcsname' + operand + ' \\item';
  const units = (before: string, after: string) => [proseUnit(opening), frozenUnit('\n\n\\begin{enumerate}\n'),
    proseUnit(sentence(before), sentence(after)), frozenUnit(' \\label{rule}'), proseUnit('Second rule applies here.'),
    frozenUnit('\n\\end{enumerate}\n\n'), proseUnit(closing), frozenUnit('\n\n'), proseUnit('Rule~\\ref{rule}.')];
  for (const [before, after] of [['="A', '="B'], [' "A', ' "B'], ["='12", "='13"], ['=\u0060A', '=\u0060B'],
    ['=\\numexpr"A+1\\relax', '=\\numexpr"B+1\\relax']]) {
    assert.equal(planPassageUnits(doc, units(before, after), by), null, before);
  }
  const decimal = units('=10', '=10');
  decimal[2] = proseUnit(sentence('=10'), sentence('=10').replace('First rule', 'Earlier rule'));
  assert.ok(planPassageUnits(doc, decimal, by)?.pdfOnly);
});

test('a surviving flat list item needs its own unchanged short-copy credit', () => {
  const list = (...values: string[]): Block => ({ t: 'list', ordered: false, items: values.map(value => [text(value)]) });
  const units = [frozenUnit('\\begin{document}\n\\input{part}\n\n'), { ...proseUnit('Results.', 'Findings.'), path: 'part.tex' },
    proseUnit('Original paragraph.', 'New paragraph.')];
  const doc = body(p('Results.'), p('Original paragraph.'), list('Results.', 'Other.'));
  assert.equal(planPassageUnits(doc, [...units, frozenUnit('\n\n\\begin{itemize}\n\\item \\begin{comment}\\input{part}\\end{comment}\n'),
    proseUnit('\\item Other.'), frozenUnit('\n\\end{itemize}\n\\end{document}')], by), null);
  const retained = frozenUnit('\n\n\\begin{itemize}\\item Results.\\item Other.\\end{itemize}');
  const result = planPassageUnits(doc, [...units, retained], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body.at(-1), doc.body.at(-1));
  assert.equal(planPassageUnits(body(...doc.body, p('Results.')), [...units, retained], by), null);
  const singleton = body(p('Results.'), p('Original paragraph.'), list('Results.'));
  assert.ok(planPassageUnits(singleton, [...units, frozenUnit('Results.')], by));
  assert.equal(planPassageUnits(body(...singleton.body, p('Results.')),
    [...units, frozenUnit('\\begin{itemize}\\item Results.\\end{itemize}')], by), null);
});

test('native list boundaries give one credit per unchanged item, including across frozen labels', () => {
  const doc = body(p('Results.'), p('Original paragraph.'),
    { t: 'list', ordered: false, items: [[text('Results.')], [text('Other.')]] });
  const start = [frozenUnit('\\documentclass{article}\n\\usepackage{ifthen,hyperref}\n\\begin{document}\n'),
    proseUnit('Results.', 'Findings.'), frozenUnit('\n\n'), proseUnit('Original paragraph.'), frozenUnit('\n\n\\begin{itemize}\n')];
  const end = frozenUnit('\n\\end{itemize}\n\\end{document}');
  const labelled = [proseUnit('\\item Results.'), frozenUnit('\\label{result}\n'), proseUnit('\\item Other.')];
  for (const items of [[proseUnit('\\item Results.\n\\item Other.')], labelled]) {
    const units = [...start, ...items, end];
    const plan = planPassageUnits(doc, units, by);
    assert.ok(plan);
    assert.deepEqual([plan.placed, plan.pdfOnly, plan.absent], [1, 0, 0]);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p('Findings.'), ...doc.body.slice(1)]);
    assert.equal(planPassageUnits(body(...doc.body, p('Results.')), units, by), null);
  }
  const revised = proseUnit('\\item Other.', '\\item \\unknown{Changed.}');
  const partial = [...start, labelled[0], labelled[1], revised, frozenUnit('\n\\end{itemize}\n\n'), proseUnit(closing)];
  const beyond = body(...doc.body, p(closing), p('Results.'));
  assert.equal(planPassageUnits(beyond, partial, by), null);
  assert.equal(planPassageUnits(doc, [...start, ...labelled], by), null);
  assert.equal(planPassageUnits(doc, [...start, ...labelled, frozenUnit('\\end{enumerate}')], by), null);
});

test('a labelled long list item accounts for the unchanged copy of a revised paragraph', () => {
  const first = 'Original paragraph.';
  const intro = 'The opening statement describes our method.';
  const last = 'The final statement explains the result.';
  const doc = body(p(first), p(intro), { t: 'list', ordered: false, items: [[text(first)], [text(last)]] });
  const start = [frozenUnit('\\documentclass{article}\n\\usepackage{xcolor,hyperref}\n\n\\begin{document}\n'),
    proseUnit(first, 'Revised conclusion.'), frozenUnit('\n\n'), proseUnit(intro), frozenUnit('\n\n\\begin{itemize}\n')];
  const end = frozenUnit('\n\\end{itemize}\n\\end{document}');
  const items = [proseUnit('\\item ' + first), frozenUnit('\\label{first}\n'), proseUnit('\\item ' + last)];
  for (const list of [items, [proseUnit('\\item ' + first + '\n\\item ' + last)]]) {
    const plan = planPassageUnits(doc, [...start, ...list, end], by);
    assert.ok(plan);
    assert.deepEqual([plan.placed, plan.pdfOnly, plan.absent], [1, 0, 0]);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p('Revised conclusion.'), ...doc.body.slice(1)]);
  }
  const combined = first + ' ' + last;
  const whole = body(p(combined), ...doc.body.slice(1));
  const change = proseUnit(combined, 'Revised conclusion.');
  const result = planPassageUnits(whole, [start[0], change, ...start.slice(2), proseUnit('\\item ' + first + '\n\\item ' + last), end], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(whole, [result.change], BUILD)?.body, [p('Revised conclusion.'), ...doc.body.slice(1)]);
  const twin = { ...proseUnit('Original {\\color{red}paragraph.}'), path: 'other.tex' };
  const singleton = body(p(first), p(intro), { t: 'list', ordered: false, items: [[text(first)]] });
  assert.equal(planPassageUnits(singleton, [...start, items[0], end, twin], by), null);
});

test('a heading edit refuses name references in either source, supplied bodies or preamble files', () => {
  const doc = body(heading('Methods', { id: 'S1', label: '1' }), p(opening),
    heading('Discussion', { id: 'S2', label: '2' }), p(closing), p('See Discussion.'));
  const units = (last = 'See Discussion.', edit = '\\section{Updated Methods}') => [
    frozenUnit('\\usepackage{nameref}\n\\begin{document}\n'), proseUnit('\\section{Methods}', edit),
    frozenUnit('\\label{sec}\n'), proseUnit(opening), frozenUnit('\n\n'), proseUnit('\\section{Discussion}'),
    frozenUnit('\\label{other}\n'), proseUnit(closing), frozenUnit('\n\n'), proseUnit(last)];
  assert.equal(planPassageUnits(doc, units(), by)?.placed, 1);
  assert.equal(planPassageUnits(doc, units('See \\nameref{other}.'), by), null);
  assert.equal(planPassageUnits(doc, units(undefined, '\\section{Updated Methods}% \\nameref{other}'), by), null);
  assert.equal(planPassageUnits(doc, units(), { ...by, macros: { show: { args: 1, body: '\\MyTitleRefText{#1}' } } }), null);
  assert.equal(planPassageUnits(doc, units(), { ...by, nameReferences: true }), null);
});

test('name evidence costs the plan even for an ordinary paragraph edit that touches no heading', () => {
  const doc = body(heading('Methods', { id: 'S1', label: '1' }), p(opening), p('See Methods.'));
  const units = [proseUnit('\\section{Methods}'), frozenUnit('\\label{sec}\n'), proseUnit(opening, middle), frozenUnit('\n\n')];
  const literal = [...units, proseUnit('See Methods.')];
  const plan = planPassageUnits(doc, literal, by);
  assert.ok(plan);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [doc.body[0], p(middle), doc.body[2]]);
  assert.equal(planPassageUnits(doc, literal, { ...by, nameReferences: true }), null);
  assert.equal(planPassageUnits(doc, [...units, proseUnit('See \\nameref{sec}.')], { ...by, nameReferences: true }), null);
});

test('an opaque run-in heading cannot leave its old name in an unchanged reference', () => {
  const intro = 'This paragraph introduces the experimental setup.';
  const first = 'The final statement explains the result.';
  const next = 'The opening statement describes our method.';
  const last = 'Another closing sentence.';
  const doc = body(p(intro), p({ t: 'strong', children: [text('Research Methods')] }, ' ', first), p(next),
    heading('Discussion', { id: 'S2', label: '1' }), p(last), p('See Research Methods.'));
  const units = [
    frozenUnit('\\documentclass{article}\n\\usepackage{hyperref}\n\\usepackage{cleveref}\n\n\\DeclareRobustCommand{\\mysec}[1]{\\paragraph{#1}}\n\\begin{document}\n\n'),
    proseUnit(intro), frozenUnit('\n\n\n\n'), proseUnit('\\mysec{Research Methods}', '\\mysec{Updated Research Methods}'),
    frozenUnit('\\label{sec}\n'), proseUnit(first), frozenUnit('\n\n'), proseUnit(next), frozenUnit('\n\n'),
    proseUnit('\\section{Discussion}'), frozenUnit('\\label{other}\n'), proseUnit(last), frozenUnit('\n\n'),
    proseUnit('See \\nameref*{sec}.'), frozenUnit('\n\n\\end{document}')];
  assert.equal(planPassageUnits(doc, units, { ...by, opaque: ['mysec'], nameReferences: true }), null);
});

test('a discarded long edit cannot take a formatted copy in a visible file', () => {
  const part = { ...proseUnit('Original paragraph.', 'New paragraph.'), path: 'part.tex' };
  const active = { ...proseUnit('{\\color{red}Original paragraph.}'), path: 'active.tex' };
  for (const [setup, contents] of [
    ['\\usepackage{xcolor}\\newcommand{\\variant}[3]{\\if A#1#2\\else#3\\fi}', '\\variant B{\\input{part}}{\\input{active}}'],
    ['\\usepackage{xcolor}\\newenvironment{problem}[1]{\\par}{\\par}', '\\begin{problem}{\\input{part}}\\input{active}\\end{problem}'],
    ['\\usepackage{xcolor}\\newsavebox{\\sample}', '\\begin{lrbox}{\\sample}\\input{part}\\end{lrbox}\n\\parbox{\\wd\\sample}{\\input{active}}'],
    ['\\usepackage{ifthen}\\usepackage{xcolor}\\usepackage{hyperref}', '\\ifthenelse{1=2}{\\input{part}}{\\input{active}}'],
  ]) {
    const main = frozenUnit('\\documentclass{article}\n' + setup + '\n\\begin{document}\n' + contents + '\n\\end{document}');
    assert.equal(planPassageUnits(body(p('Original paragraph.')), [main, part, active], by), null, contents);
  }
});

test('one visible long copy per source occurrence preserves the edited position', () => {
  const part = proseUnit('Original paragraph.', 'New paragraph.');
  for (const repeat of [true, false]) {
    const doc = body(p(opening), p(part.oldText), p(closing), ...(repeat ? [p(part.oldText)] : []));
    const units = [proseUnit(opening), frozenUnit('\n\n'), part, frozenUnit('\n\n'), proseUnit(closing), frozenUnit('\n\n'),
      ...(repeat ? [{ ...proseUnit(part.oldText), path: 'active.tex' }] : [])];
    const plan = planPassageUnits(doc, units, by);
    assert.ok(plan);
    assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [p(opening), p('New paragraph.'), ...doc.body.slice(2)]);
  }
});

test('a heading inside a much longer paragraph and frozen metadata is not another passage', () => {
  const name = 'Quantum secret sharing';
  const paragraph = (opening + ' ').repeat(12) + name + ' is the subject of this experiment.';
  const doc = body(heading(name), p(paragraph));
  const units = [frozenUnit('\\hypersetup{pdftitle={' + name + '}}\n\\begin{document}\n'),
    proseUnit('\\section*{' + name + '}', '\\section*{Revised heading}'), frozenUnit('\n\n'), proseUnit(paragraph)];
  const plan = planPassageUnits(doc, units, by);
  assert.ok(plan);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [heading('Revised heading'), p(paragraph)]);
});

test('a heading at the end of a list item with independent prose does not compete with that heading', () => {
  const name = 'Evolving Feedback';
  const item = 'The information used to evaluate outcomes comes from human guidance or evolving feedback.';
  const other = (opening + ' ').repeat(12);
  const doc = body(heading(name), p(closing), { t: 'list', ordered: false, items: [[text(item)], [text(other)]] });
  const units = [proseUnit('\\section*{' + name + '}', '\\section*{Revised heading}'), frozenUnit('\n\n'),
    proseUnit(closing), frozenUnit('\n\n\\begin{itemize}\n'), proseUnit('\\item ' + item),
    frozenUnit('\n'), proseUnit('\\item ' + other), frozenUnit('\n\\end{itemize}')];
  const plan = planPassageUnits(doc, units, by);
  assert.ok(plan);
  assert.deepEqual(composeFullText(doc, [plan.change], BUILD)?.body, [heading('Revised heading'), ...doc.body.slice(1)]);
});

test('a longer published paragraph cannot pay for a discarded copy, even with formula marks in its source', () => {
  const units = [proseUnit(opening), frozenUnit('\n\n'), proseUnit('Original paragraph.', 'New paragraph.'),
    frozenUnit('\n\n'), proseUnit(closing), { ...proseUnit('Some $x$ original paragraph with $y$ red.'), path: 'active.tex' }];
  const doc = body(p(opening), p('Original paragraph.'), p(closing), p('An original paragraph with substantial additional prose.'));
  assert.equal(planPassageUnits(doc, units, by), null);
});

test('discarded edits cannot claim a colour-formatted twin before or inside the sentence', () => {
  const part = { ...proseUnit('Original paragraph.', 'Revised conclusion.'), path: 'part.tex' };
  const doc = body(p(part.oldText));
  for (const command of ['\\settowidth{\\mywidth}{\\input{part}}\\input{active}', '\\phantom{\\input{part}}\\input{active}',
    '\\texorpdfstring{\\input{active}}{\\input{part}}']) {
    const main = frozenUnit('\\documentclass{article}\n\\usepackage{xcolor,hyperref}\n\\newlength{\\mywidth}\n\\begin{document}\n'
      + command + '\n\\end{document}');
    for (const source of ['Original {\\color{red}paragraph.}', '{\\color{red}Original paragraph.}',
      'Original {\\color[named]{ForestGreen}paragraph.}', 'Original \\textcolor[named]{red}{paragraph.}',
      'Original \\colorbox[named]{red}{paragraph.}', 'Original \\fcolorbox[named]{red}[named]{blue}{paragraph.}',
      'Original \\pagecolor[named]{white}paragraph.']) {
      const active = { ...proseUnit(source), path: 'active.tex' };
      const pair = command.startsWith('\\texorpdfstring') ? [active, part] : [part, active];
      assert.equal(planPassageUnits(doc, [main, ...pair], { ...by, macros: {}, opaque: ['mywidth'] }), null, command + source);
    }
  }
});

test('many distinct changes keep their own placements and support cancellation', async () => {
  const units = Array.from({ length: 500 }, (_, i) => proseUnit('The data demonstrate the following conclusion '
    + String.fromCharCode(97 + i % 26, 97 + Math.floor(i / 26) % 26, 97 + Math.floor(i / 676)) + '.', 'Another conclusion is possible.'));
  const doc = body(...units.map(unit => p(unit.oldText)));
  const input = units.flatMap(unit => [unit, frozenUnit('\n\n')]);
  const plan = planPassageUnits(doc, input, by);
  assert.ok(plan);
  assert.deepEqual([plan.placed, plan.pdfOnly, plan.absent], [units.length, 0, 0]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 0);
  assert.equal(await planPassageUnits(doc, input, by, controller.signal), null);
  assert.ok(controller.signal.aborted);
});

test('a printed footnote digit identifies the visible twin of a discarded edit', () => {
  for (const suffix of ['', ' [Important]']) {
    const sentence = 'Our observations are shown in 1' + suffix + ' for emphasis.';
    const units = [frozenUnit('\\documentclass{article}\n\\usepackage{xcolor,hyperref}\n\n\\begin{document}\n\\phantom{\\input{part}}\\input{active}\n\\end{document}'),
      { ...proseUnit(sentence, 'Revised conclusion.'), path: 'part.tex' },
      { ...proseUnit(sentence.replace('1', '\\footnotemark[1]')), path: 'active.tex' }];
    assert.equal(planPassageUnits(body(p(sentence)), units, by), null);
  }
});

test('formula runs around an unrelated block keep a repeated labelled list item placeable', async () => {
  const first = 'Original paragraph.';
  const intro = 'The opening statement describes our method.';
  const last = 'The final statement explains the result.';
  const edge = Array.from({ length: 160 }, () => math('x'));
  const doc = body(p(first), p(intro), { t: 'list', ordered: false, items: [[text(first)], [text(last)]] },
    p(...edge, 'Independent discussion.', ...edge));
  const units = [proseUnit(first, 'Revised conclusion.'), frozenUnit('\n\n'), proseUnit(intro),
    frozenUnit('\n\n\\begin{itemize}\n'), proseUnit('\\item ' + first), frozenUnit('\\label{first}\n'),
    proseUnit('\\item ' + last), frozenUnit('\n\\end{itemize}\n\n'),
    proseUnit('$x$ '.repeat(edge.length) + 'Independent discussion.' + ' $x$'.repeat(edge.length))];
  const result = await planPassageUnits(doc, units, by, new AbortController().signal);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent], [1, 0, 0]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [p('Revised conclusion.'), ...doc.body.slice(1)]);
});

test('a published heading hidden by an opaque macro cannot leave its name in another paragraph', () => {
  const intro = 'This paragraph introduces the experimental setup.';
  const first = 'The final statement explains the result.';
  const second = 'Another closing sentence.';
  const doc = body(p(intro), heading('Research Methods', { id: 'S1', label: '1' }), p(first),
    heading('Discussion', { id: 'S2', label: '2' }), p(second), p('See Research Methods.'));
  const units = (last: string) => [
    frozenUnit('\\documentclass{article}\n\\usepackage{hyperref}\n\\usepackage{cleveref}\n\n\\DeclareRobustCommand{\\mysec}[1]{\\section{#1}}\n\\begin{document}\n\n'),
    proseUnit(intro), frozenUnit('\n\n\n\n'), proseUnit('\\mysec{Research Methods}', '\\mysec{Updated Research Methods}'),
    frozenUnit('\\label{sec}\n'), proseUnit(first), frozenUnit('\n\n'), proseUnit('\\section{Discussion}'),
    frozenUnit('\\label{other}\n'), proseUnit(second), frozenUnit('\n\n'), proseUnit(last), frozenUnit('\n\n\\end{document}')];
  const options = { ...by, opaque: ['mysec'] };
  const literal = units('See Research Methods.');
  const result = planPassageUnits(doc, literal, options);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent], [0, 1, 0]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [p(intro), { t: 'pdf-only', passages: 1 }, ...doc.body.slice(2)]);
  assert.equal(planPassageUnits(doc, units('See \\nameref*{sec}.'), { ...options, nameReferences: true }), null);
  assert.equal(planPassageUnits(doc, literal, { ...options, nameReferences: true }), null);
});

test('a marker over unrelated prose cannot clear a name reference', () => {
  const doc = body(heading('Methods', { id: 'S1', label: '1' }), p(opening), p(middle), p(closing), p('See Methods.'));
  const units = [proseUnit('\\section{Methods}'), frozenUnit('\\label{sec}\n'), proseUnit(opening), frozenUnit('\n\n'),
    refused, frozenUnit('\n\n'), proseUnit(closing), frozenUnit('\n\n')];
  assert.equal(planPassageUnits(doc, [...units, proseUnit('See \\nameref*{sec}.')], by), null);
  const result = planPassageUnits(doc, [...units, proseUnit('See Methods.')], by);
  assert.ok(result);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body,
    [doc.body[0], p(opening), { t: 'pdf-only', passages: 1 }, p(closing), p('See Methods.')]);
});

test('an edit placed together with a published heading must also protect its name', () => {
  const doc = body(heading('Research Methods', { id: 'S1', label: '1' }), p('Yes.'), p(closing));
  const units = [proseUnit('\\section{Research Methods}'), frozenUnit('\n'), proseUnit('Yes.', 'New evidence.'),
    frozenUnit('\n\n'), proseUnit(closing)];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual(result.change.operations.map(({ from, to }) => [from, to]), [[0, 1]]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body, [doc.body[0], p('New evidence.'), p(closing)]);
  assert.equal(planPassageUnits(doc, units, { ...by, nameReferences: true }), null);
});

test('a balanced list whose delimiters are frozen separately is placed whole, including adjacent lists and cross-file short headings', () => {
  const list1: Block = { t: 'list', ordered: false, items: [[text('First contribution proves an exact separation.')], [text('Second contribution gives an analytic formula.')]] };
  const list2: Block = { t: 'list', ordered: false, items: [[text('Third contribution compares five ansatze.')]] };
  const doc = body(
    p(opening),
    list1,
    list2,
    heading('Background', { id: 'S2', label: 'II' }),
    p(closing),
  );
  const units = [
    { ...proseUnit(opening, 'Primer resultado de ejemplo.'), path: 'sections/intro.tex' },
    { ...frozenUnit('\n\\begin{itemize}\n'), path: 'sections/intro.tex' },
    { ...proseUnit('\\item First contribution proves an exact separation.\n\\item Second contribution gives an analytic formula.', '\\item La primera contribución demuestra una separación exacta.\n\\item La segunda contribución da una fórmula analítica.'), path: 'sections/intro.tex' },
    { ...frozenUnit('\n\\end{itemize}\n\n\\begin{itemize}\n'), path: 'sections/intro.tex' },
    { ...proseUnit('\\item Third contribution compares five ansatze.', '\\item La tercera contribución compara cinco ansatze.'), path: 'sections/intro.tex' },
    { ...frozenUnit('\n\\end{itemize}\n\n% old draft comment\n'), path: 'sections/intro.tex' },
    { ...proseUnit('\\section{Background}', '\\section{Antecedentes}'), path: 'main.tex' },
    { ...frozenUnit('\n\\label{sec:bg}\n\\input{sections/bg}\n'), path: 'main.tex' },
    { ...proseUnit(closing, 'Último resultado de ejemplo.'), path: 'sections/bg.tex' },
  ];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent], [5, 0, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.body, [
    p('Primer resultado de ejemplo.'),
    {
      t: 'list',
      ordered: false,
      items: [[text('La primera contribución demuestra una separación exacta.')], [text('La segunda contribución da una fórmula analítica.')]],
      itemBlocks: [[p('La primera contribución demuestra una separación exacta.')], [p('La segunda contribución da una fórmula analítica.')]],
    },
    {
      t: 'list',
      ordered: false,
      items: [[text('La tercera contribución compara cinco ansatze.')]],
      itemBlocks: [[p('La tercera contribución compara cinco ansatze.')]],
    },
    heading('Antecedentes', { id: 'S2', label: 'II' }),
    p('Último resultado de ejemplo.'),
  ]);
});

test('a wrapped list reuses published MathML for unrenderable formulas and refuses unsupported list options', () => {
  const formula = renderedMath('\\custom{x}');
  const list: Block = { t: 'list', ordered: false, items: [[text('The first item uses '), formula, text('.')], [text('The second item confirms the bound.')]] };
  const doc = body(p(opening), list, p(closing));
  const units = [
    proseUnit(opening),
    frozenUnit('\n\\begin{itemize}\n'),
    proseUnit('\\item The first item uses $\\custom{x}$.\n\\item The second item confirms the bound.', '\\item El primer elemento usa $\\custom{x}$.\n\\item El segundo elemento confirma la cota.'),
    frozenUnit('\n\\end{itemize}\n'),
    proseUnit(closing),
  ];
  const result = planPassageUnits(doc, units, { ...by, checkMath: failedMath });
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly], [1, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.body[1], {
    t: 'list',
    ordered: false,
    items: [[text('El primer elemento usa '), formula, text('.')], [text('El segundo elemento confirma la cota.')]],
    itemBlocks: [[p('El primer elemento usa ', formula, '.')], [p('El segundo elemento confirma la cota.')]],
  });
  // A list with an unsupported enumitem option stays PDF-only rather than dropping the option.
  const opted = [
    proseUnit(opening),
    frozenUnit('\n\\begin{enumerate}[(1)]\n'),
    proseUnit('\\item The first item uses $\\custom{x}$.\n\\item The second item confirms the bound.', '\\item El primer elemento usa $\\custom{x}$.\n\\item El segundo elemento confirma la cota.'),
    frozenUnit('\n\\end{enumerate}\n'),
    proseUnit(closing),
  ];
  const optedPlan = planPassageUnits(body(p(opening), { ...list, ordered: true }, p(closing)), opted, { ...by, checkMath: failedMath });
  assert.ok(optedPlan);
  assert.deepEqual([optedPlan.placed, optedPlan.pdfOnly], [0, 1]);
});

test('bounded-gap matching places short inline-math bridges, multi-unit runs and short headings even when captions share a word', () => {
  const doc = body(
    p(opening),
    display('a = 1'),
    p('With ', math('c=\\cos(2\\beta)'), ' and ', math('s=\\sin(2\\beta)'), ','),
    display('b = 2'),
    p('Therefore,'),
    display('d = 3'),
    heading('Results', { id: 'S3', label: 'III' }),
    p(closing),
    { t: 'figure', images: [], caption: [text('Simulation results for star graphs.')] },
  );
  const units = [
    proseUnit(opening),
    frozenUnit('\n\\begin{equation*}\na = 1\n\\end{equation*}\n'),
    proseUnit('With $c=\\cos(2\\beta)$ and $s=\\sin(2\\beta)$,', 'Con $c=\\cos(2\\beta)$ y $s=\\sin(2\\beta)$,'),
    frozenUnit('\n\\begin{equation*}\nb = 2\n\\end{equation*}\n'),
    proseUnit('Therefore,', 'Por tanto,'),
    frozenUnit('\n\\begin{equation*}\nd = 3\n\\end{equation*}\n'),
    proseUnit('\\section{Results}', '\\section{Resultados}'),
    frozenUnit('\n\\label{sec:res}\n'),
    proseUnit(closing),
  ];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly], [3, 0]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body.slice(0, 8), [
    p(opening),
    display('a = 1'),
    p('Con ', math('c=\\cos(2\\beta)'), ' y ', math('s=\\sin(2\\beta)'), ','),
    display('b = 2'),
    p('Por tanto,'),
    display('d = 3'),
    heading('Resultados', { id: 'S3', label: 'III' }),
    p(closing),
  ]);
});

test('subscript braces in published MathML still distinguish repeated formula paragraphs', () => {
  const doc = body(
    p(opening),
    p('where ', renderedMath('\\hat{a}_{\\ell}^{\\dagger}'), ' is the creation operator.'),
    p(middle),
    p('where ', renderedMath('\\psi_{\\ell}=\\langle\\ell|\\psi\\rangle'), '.'),
    { t: 'figure', images: [], caption: [text('Wavefunction profile.')] },
    p(closing),
  );
  const units = [
    three[0],
    frozenUnit('\n\n'),
    proseUnit('where $\\hat{a}_\\ell^\\dagger$ is the creation operator.', 'donde $\\hat{a}_\\ell^\\dagger$ es el operador de creación.'),
    frozenUnit('\n\n'),
    proseUnit(middle, 'Second sample result.'),
    frozenUnit('\n\n'),
    proseUnit('where $\\psi_\\ell=\\langle \\ell| \\psi \\rangle$.', 'donde $\\psi_\\ell=\\langle \\ell| \\psi \\rangle$.'),
    frozenUnit('\n\\begin{figure}\\caption{Wavefunction profile.}\\end{figure}\n'),
    three[2],
  ];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly], [5, 0]);
  assert.deepEqual(composeFullText(doc, [result.change], BUILD)?.body[3],
    p('donde ', math('\\psi_\\ell=\\langle \\ell| \\psi \\rangle'), '.'));
});

test('vertical skips, \\appendix and \\texorpdfstring place cleanly in unit planning', () => {
  const doc = {
    ...body(
      p(opening),
      p('A paragraph preceded by a vertical skip.'),
      heading('Proofs', { id: 'A', label: 'A' }),
      p(closing),
    ),
    abstract: [p('Our paper uses geometry throughout.')],
  };
  const units = [
    frozenUnit('\\abstract{'),
    proseUnit('Our paper uses \\texorpdfstring{geometry}{math} throughout.', 'Nuestro artículo usa \\texorpdfstring{geometría}{math} siempre.'),
    frozenUnit('}\n\\begin{document}\n'),
    three[0],
    frozenUnit('\n\n'),
    proseUnit('\\smallskip\n\\noindent A paragraph preceded by a vertical skip.', '\\smallskip\n\\noindent Un párrafo precedido de un salto vertical.'),
    frozenUnit('\n\n'),
    proseUnit('\\appendix\n\\section{Proofs}', '\\appendix\n\\section{Demostraciones}'),
    frozenUnit('\n\n'),
    three[2],
  ];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly, result.absent], [5, 0, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.abstract, [p('Nuestro artículo usa geometría siempre.')]);
  assert.deepEqual(composed?.body, [
    p('First sample result.'),
    p('Un párrafo precedido de un salto vertical.'),
    heading('Demostraciones', { id: 'A', label: 'A' }),
    p('Last sample result.'),
  ]);
});

test('wrapped lists handle preamble macros, longer prose closing units, and earlier \\verb braces', () => {
  const macros = { method: { args: 0, body: 'QAOA' } };
  const list1: Block = {
    t: 'list',
    ordered: false,
    items: [[text('First item uses QAOA on graphs.')], [text('Second item proves the bound.')]],
  };
  const list2: Block = {
    t: 'list',
    ordered: false,
    items: [[text('Short item.')]],
  };
  const doc = body(p('We write ', { t: 'code', children: [text('{')] }, ' to open a group.'), list1, list2, p(closing));
  const units = [
    proseUnit('We write \\verb|{| to open a group.'),
    frozenUnit('\n\\begin{itemize}\n'),
    proseUnit(
      '\\item First item uses \\method{} on graphs.\n\\item Second item proves the bound.',
      '\\item El primer elemento usa \\method{} en grafos.\n\\item El segundo elemento demuestra la cota.',
    ),
    frozenUnit('\n\\end{itemize}\n\n\\begin{itemize}\n'),
    proseUnit('\\item Short item.\n\\end{itemize}', '\\item Un elemento traducido mucho más largo.\n\\end{itemize}'),
    frozenUnit('\n\n'),
    proseUnit(closing),
  ];
  const result = planPassageUnits(doc, units, { ...by, macros });
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly], [2, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual(composed?.body.slice(1, 3), [
    {
      t: 'list',
      ordered: false,
      items: [[text('El primer elemento usa QAOA en grafos.')], [text('El segundo elemento demuestra la cota.')]],
      itemBlocks: [[p('El primer elemento usa QAOA en grafos.')], [p('El segundo elemento demuestra la cota.')]],
    },
    {
      t: 'list',
      ordered: false,
      items: [[text('Un elemento traducido mucho más largo.')]],
      itemBlocks: [[p('Un elemento traducido mucho más largo.')]],
    },
  ]);
});

test('a trailing comment without newline in a frozen unit cannot hide a non-quiet command in the next unit', () => {
  const doc = body(p(opening), heading('Results', { id: 'S1', label: '1' }), p(closing));
  const makeUnits = (secondFrozen: string) => [
    { ...proseUnit(opening), path: 'a.tex' },
    { ...frozenUnit('% end of a'), path: 'a.tex' },
    { ...frozenUnit(secondFrozen), path: 'main.tex' },
    { ...proseUnit('\\section{Results}', '\\section{Resultados}'), path: 'main.tex' },
    { ...frozenUnit('\n\\input{b}\n'), path: 'main.tex' },
    { ...proseUnit(closing), path: 'b.tex' },
  ];
  const blocked = planPassageUnits(doc, makeUnits('\\unknowncmd\n'), by);
  assert.ok(blocked);
  assert.deepEqual([blocked.placed, blocked.pdfOnly], [0, 1]);
  const clean = planPassageUnits(doc, makeUnits('\n'), by);
  assert.ok(clean);
  assert.deepEqual([clean.placed, clean.pdfOnly], [1, 0]);
});

test('repeated numbered headings with distinct inline formulas are disambiguated and placed', () => {
  const doc = body(
    p(opening),
    heading('Case ', { id: 'S1', label: '1', children: [text('Case '), renderedMath('p=1')] }),
    p(middle),
    heading('Case ', { id: 'S2', label: '2', children: [text('Case '), renderedMath('p=2')] }),
    p(closing),
  );
  const units = [
    proseUnit(opening),
    frozenUnit('\n'),
    proseUnit('\\section{Case $p=1$}', '\\section{Caso $p=1$}'),
    frozenUnit('\n'),
    proseUnit(middle),
    frozenUnit('\n'),
    proseUnit('\\section{Case $p=2$}', '\\section{Caso $p=2$}'),
    frozenUnit('\n'),
    proseUnit(closing),
  ];
  const result = planPassageUnits(doc, units, by);
  assert.ok(result);
  assert.deepEqual([result.placed, result.pdfOnly], [2, 0]);
  const composed = composeFullText(doc, [result.change], BUILD);
  assert.deepEqual([composed?.body[1], composed?.body[3]], [
    heading('Caso ', { id: 'S1', label: '1', children: [text('Caso '), math('p=1')] }),
    heading('Caso ', { id: 'S2', label: '2', children: [text('Caso '), math('p=2')] }),
  ]);
});

test('a wrapped list with a preamble macro still refuses when a duplicate copy survives unedited', () => {
  const macros = { method: { args: 0, body: 'QAOA' } };
  const list1: Block = {
    t: 'list',
    ordered: false,
    items: [[text('First item uses QAOA on graphs.')], [text('Second item proves the bound.')]],
  };
  const doc = body(p(opening), list1, p(middle), list1, p(closing));
  const units = [
    proseUnit(opening),
    frozenUnit('\n\\begin{itemize}\n'),
    proseUnit(
      '\\item First item uses \\method{} on graphs.\n\\item Second item proves the bound.',
      '\\item El primer elemento usa \\method{} en grafos.\n\\item El segundo elemento demuestra la cota.',
    ),
    frozenUnit('\n\\end{itemize}\n'),
    proseUnit(middle),
    proseUnit(closing),
  ];
  assert.equal(planPassageUnits(doc, units, { ...by, macros }), null);
});

test('a short multi-item wrapped list still refuses when an unedited duplicate survives', () => {
  const shortList: Block = { t: 'list', ordered: false, items: [[text('One.')], [text('Two.')]] };
  const doc = body(p(opening), shortList, p(middle), shortList, p(closing));
  const units = [
    proseUnit(opening),
    frozenUnit('\n\\begin{itemize}\n'),
    proseUnit('\\item One.\n\\item Two.', '\\item Uno.\n\\item Dos.'),
    frozenUnit('\n\\end{itemize}\n'),
    proseUnit(middle),
    proseUnit(closing),
  ];
  assert.equal(planPassageUnits(doc, units, by), null);
});

test('list translations between matching paragraphs respect the order of the published formulas', () => {
  const list = (variable: string): Block => ({ t: 'list', ordered: false, items: [[text('Case '), renderedMath(variable), text('.')]] });
  const units = [
    proseUnit(opening),
    frozenUnit('\n\\begin{itemize}\n'),
    proseUnit('\\item Case $x$.', '\\item Caso $x$.'),
    frozenUnit('\n\\end{itemize}\n\\begin{itemize}\n'),
    proseUnit('\\item Case $y$.'),
    frozenUnit('\n\\end{itemize}\n'),
    proseUnit(closing),
  ];
  const original = body(p(opening), list('x'), list('y'), p(closing));
  const translated = planPassageUnits(original, units, by);
  assert.ok(translated);
  assert.deepEqual([translated.placed, translated.pdfOnly], [1, 0]);

  const reordered = body(p(opening), list('y'), list('x'), p(closing));
  const fallback = planPassageUnits(reordered, units, by);
  assert.ok(fallback);
  assert.deepEqual([fallback.placed, fallback.pdfOnly], [0, 1]);
});
