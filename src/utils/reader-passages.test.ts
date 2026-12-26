import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom/worker';
import type { Block, FullText, Inline } from './full-text.ts';
import { lettersOf } from '../components/pdf/agent-passage.ts';
import { blockInlines, bodyPassage, parseArxivHtml, plainText } from './full-text.ts';
import type { PassageChange, PassageOperation } from './reader-passages.ts';
import { composeFullText } from './reader-passages.ts';

// Versions published by earlier Mac apps store the accepted passages beside the paper
// (`<id>.passages.json`). Nothing writes these records any more; the ones below are written out
// as those apps stored them.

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

/** The LaTeX of a Spanish Introduction, as a record holds it. */
const INTRODUCCION = String.raw`\section{Introducción}\label{sec:intro}

Uno. Dos (tres). Cuatro.

Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{beta}.
\begin{equation}\label{eq:energy}
E=mc^2
\end{equation}
La ecuación~\ref{eq:energy} da la energía de todo el sistema.`;

const ID = '0123456789abcdef';
const ID2 = 'fedcba9876543210';
const BUILD = '00112233445566778899aabbccddeeff';
const NBSP = ' ';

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

/** What an explanation of NOTE reads as: its title, its attribution and its text. */
const EXPLANATION = reads(`${EXPLAINED}${NOTE_LETTERS}`);

/** What the simple LaTeX of the hand-written records reads as: its words, without its headings' and lists' commands. */
const proseLetters = (latex: string) => lettersOf(latex.replace(/\\(?:section\*|item|(?:begin|end)\{itemize\})/g, ' '));

/**
 * A change written by hand, as a record read back from disk could be: by default “Two (three)” of
 * block 2 becomes its LaTeX. Unless the operation states its own, `shown` is what that LaTeX reads as.
 */
const record = (operation: Partial<PassageOperation> = {}, latex = 'Dos (tres).', id = ID): PassageChange => ({
  id, operations: [{ from: 2, to: 2, head: 3, tail: 4, latex, citations: {}, labels: {}, was: reads('twothree'), shown: reads(proseLetters(latex)), ...operation }],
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

const passage = (operation: Partial<PassageOperation> & Pick<PassageOperation, 'from' | 'to' | 'was' | 'shown'>): PassageOperation => ({ head: 0, tail: 0, citations: {}, labels: {}, ...operation });
/** The Introduction above, replaced whole. */
const TRANSLATED_INTRODUCTION: PassageChange = { id: ID, operations: [passage({
  from: 1, to: 6, latex: INTRODUCCION,
  citations: { alpha: { target: 'bib.bib1', text: '1' }, beta: { target: 'bib.bib2', text: '2' } },
  labels: { 'ref:eq:energy': { target: 'S1.E1', text: '1' } },
  headings: [{ id: 'S1', label: '1', level: 2 }],
  equations: [{ id: 'S1.E1', label: '(1)' }],
  was: reads(INTRODUCTION_LETTERS), shown: reads(INTRODUCCION_LETTERS),
})] };
const ABSTRACT_LETTERS = 'westudyhowsmallpapersbehavewhenanagentrewritesthem';
/** The last sentence of the last paragraph, rewritten. */
const SECOND_TEST = passage({
  from: 9, to: 9, head: 32, latex: 'La segunda prueba falló dos veces antes de pasar.',
  was: reads('thesecondtestfailedtwicebeforepassing'), shown: reads('lasegundapruebafallódosvecesantesdepasar'),
});
/** An explanation put before block `at` of the document, over the paragraphs `was` reads. */
const explained = (at: number, was: PassageOperation['was'], markdown = NOTE, shown = EXPLANATION, title = 'Why the energy is conserved'): PassageChange => ({
  id: ID, markdown, heading: { title, level: 1, author: 'Claude Code' }, operations: [passage({ from: at, to: at - 1, was, shown })],
});

test('a citation key is an ordinary key, even one named like an object’s own properties', () => {
  // Read back from disk, the record keeps the key as its own.
  const stored = JSON.parse(JSON.stringify({ id: ID, operations: [RESULTS_OPERATION] }).replaceAll('gamma', '__proto__')) as PassageChange;
  assert.ok(Object.hasOwn(stored.operations[0].citations, '__proto__'));
  assert.deepEqual(composeFullText(paper(), [stored], BUILD)?.body[7], RESULTS_COMPOSED);
});

test('a footnote is rewritten in place: its mark stays, and its note says the new text', () => {
  const base: FullText = {
    ...paper(), abstract: [],
    body: [heading('Method'), p('We measured the whole run', { t: 'sup', children: [ref('fn1', '1')] }, ' with a single probe in the cold room.')],
    notes: [{ id: 'fn1', label: '1', content: [text('Measured once.')] }],
  };
  const change: PassageChange = { id: ID, operations: [passage({
    from: 1, to: 1, latex: String.raw`Medimos toda la serie\footnote{Medido una vez.} con una sola sonda en la sala fría.`, footnotes: [{ id: 'fn1', label: '1' }],
    was: reads('wemeasuredthewholerunwithasingleprobeinthecoldroom'),
    shown: reads('medimostodalaserieconunasolasondaenlasalafríamedidounavez'),
  })] };
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body[1], p('Medimos toda la serie', { t: 'sup', children: [ref('fn1', '1')] }, ' con una sola sonda en la sala fría.'));
  assert.deepEqual(composed.notes, [{ id: 'fn1', label: '1', content: [text('Medido una vez.')] }]);
  // The base keeps its own note.
  assert.deepEqual(base.notes[0].content, [text('Measured once.')]);
});

test('a paper macro stored with the change is expanded, and formulas get it', () => {
  const base = body(heading('Method'), p('We train GraphNet over ', math('\\mathbb{R}'), ' in every single run of the study.'));
  const change: PassageChange = {
    id: ID,
    macros: { method: { args: 0, body: '\\field{}' }, field: { args: 0, body: 'GraphNet' }, R: { args: 0, body: '\\mathbb{R}' } },
    operations: [passage({
      from: 1, to: 1, latex: String.raw`Entrenamos \method{} sobre $\R$ en cada una de las ejecuciones del estudio.`,
      was: reads(`wetraingraphnetover${F}ineverysinglerunofthestudy`), shown: reads(`entrenamosgraphnetsobre${F}encadaunadelasejecucionesdelestudio`),
    })],
  };
  const composed = composeFullText(base, [change], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.body[1], p('Entrenamos GraphNet sobre ', math('\\R'), ' en cada una de las ejecuciones del estudio.'));
  assert.deepEqual(composed.mathMacros, { '\\method': '\\field{}', '\\field': 'GraphNet', '\\R': '\\mathbb{R}' });
});

test('a record whose citation or cross-reference text differs from what the published text shows composes nothing (defect #1)', () => {
  const base = paper();
  assert.ok(composeFullText(base, [TRANSLATED_INTRODUCTION], BUILD));
  const [operation] = TRANSLATED_INTRODUCTION.operations;
  const withLinks = (links: Partial<PassageOperation>): PassageChange => ({ ...TRANSLATED_INTRODUCTION, operations: [{ ...operation, ...links }] });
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

test('composing reads the document and the records without changing them', () => {
  const doc = paper();
  const copy = structuredClone(doc);
  const changes = [TRANSLATED_INTRODUCTION, { id: ID2, operations: [SECOND_TEST] }];
  const records = structuredClone(changes);
  assert.ok(composeFullText(doc, changes, BUILD));
  assert.deepEqual(doc, copy);
  assert.deepEqual(changes, records);
});

// ---- Explanations.

test('an explanation composes what its LaTeX prints, and a stored one that reads otherwise composes nothing', () => {
  const base = paper();
  const change = explained(9, around(RESULTS_LETTERS, TESTS_LETTERS), 'Energy is **conserved**: see [the notes](https://example.org/notes) and $E = mc^2$.', reads(`${EXPLAINED}energyisconservedseethenoteshttpsexampleorgnotesand${F}`));
  const composed = composeFullText(base, [change], BUILD);
  // Without hyperref the PDF prints a link's words and then its address in type.
  assert.deepEqual(composed?.body[10], p('Energy is ', { t: 'strong', children: [text('conserved')] }, ': see the notes (', { t: 'code', children: [text('https://example.org/notes')] }, ') and ', math('E = mc^2'), '.'));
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
  const why = 'Why the energy is conserved';
  const cases: [string, string, Block[]][] = [
    ['See [the docs](https://example.org/docs)', 'seethedocshttpsexampleorgdocs', [p('See the docs (', { t: 'code', children: [text('https://example.org/docs')] }, ')')]],
    ['***bold italic***', 'bolditalic', [p(strong('*bold italic'), '*')]],
    ['_a_b_', 'ab', [p('_a_b_')]],
    ['*a **b** c*', 'abc', [p(em('a *'), 'b** c*')]],
    // `\paragraph*{Using C}`: the trailing # is the heading's closing mark; a run-in heading prints in bold, running into the next paragraph.
    ['## Using C#\n\nPlain words.', 'usingcplainwords', [p(strong('Using C'), ' Plain words.')]],
    ['$a$1 and $b$ here.', `${F}1and${F}here`, [p(math('a'), '1 and ', math('b'), ' here.')]],
    ['$$\na\n\nb\n$$', F, [{ t: 'equation', mathml: '', tex: 'a\nb' }]],
    ['https://example.org/*a* and https://example.org/_x_', 'httpsexampleorgaandhttpsexampleorgx', [p('https://example.org/', em('a'), ' and https://example.org/', em('x'))]],
    ['- first item\n continued here', 'firstitemcontinuedhere', [{
      t: 'list', ordered: false, items: [[text('first item continued here')]], itemBlocks: [[p('first item continued here')]],
    }]],
    // A lone backtick is a quote mark to TeX.
    ['An `unclosed span of code.', 'anunclosedspanofcode', [p('An ‘unclosed span of code.')]],
  ];
  const check = (change: PassageChange, title: string, rest: Block[]) => {
    const composed = composeFullText(base, [change], BUILD);
    assert.deepEqual(composed?.body.slice(8, 10 + rest.length), [{ t: 'heading', level: 3, children: [text(title)] }, p(em(ATTRIBUTION)), ...rest], change.markdown);
    assert.equal(composed?.body[10 + rest.length], base.body[8], change.markdown);
  };
  const was = around(RESULTS_LETTERS, TESTS_LETTERS);
  for (const [markdown, letters, rest] of cases) check(explained(9, was, markdown, reads(`${EXPLAINED}${letters}`)), why, rest);
  check(explained(9, was, 'Body.', reads(`${EXPLAINED.replace('whytheenergyisconserved', 'whyenergy')}body`), 'Why ✨ «energy»'), 'Why “energy”', [p('Body.')]);
});

// ---- Composing.

test('a composed document is the editor’s, keeps the base’s other fields, and its untouched blocks are the base’s own', () => {
  const base = paper();
  const composed = composeFullText(base, [TRANSLATED_INTRODUCTION], BUILD);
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
  assertRoundTrip(base, [], base, TRANSLATED_INTRODUCTION);
});

test('the figure goes after the new blocks when there are fewer of them than blocks with letters', () => {
  const base = body(heading('Setup'), p('The probe sits in the cold room for a whole day.'), figure('F1'), p('Its reading drifts by a little every hour.'), p(FINAL));
  const newText = 'La sonda pasa un día entero en la sala fría y su lectura deriva cada hora.';
  const composed = composeFullText(base, [{ id: ID, operations: [passage({
    from: 1, to: 3, latex: newText,
    was: reads('theprobesitsinthecoldroomforawholedayitsreadingdriftsbyalittleeveryhour'),
    shown: reads('lasondapasaundíaenteroenlasalafríaysulecturaderivacadahora'),
  })] }], BUILD);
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
  const composed = assertRoundTrip(base, [], base, { id: ID, operations: [passage({
    from: 2, to: 3, head: 11, latex: String.raw`Cuatro.

Trabajos anteriores midieron el efecto~\cite{alpha} y sus límites~\cite{beta}.`,
    citations: { alpha: { target: 'bib.bib1', text: '1' }, beta: { target: 'bib.bib2', text: '2' } },
    was: reads(`four${EARLIER_LETTERS}`),
    shown: reads(`cuatro${ANTERIORES_LETTERS}`),
  })] });
  assert.deepEqual(composed.body.slice(1, 3), [p('One. Two (three). Cuatro.'), p(`Trabajos anteriores midieron el efecto${NBSP}[`, citation(1), `] y sus límites${NBSP}[`, citation(2), '].')]);
  assert.deepEqual(composed.passages?.body.slice(1, 3), ['b1', `e:${ID}:b0`]);
});

test('a sentence at the end of a paragraph is composed in place', () => {
  const base = paper();
  const composed = assertRoundTrip(base, [], base, { id: ID, operations: [SECOND_TEST] });
  assert.deepEqual(composed.body[8], p('The first test passed without trouble. La segunda prueba falló dos veces antes de pasar.'));
  assert.equal(composed.passages?.body[8], 'b8');
});

/** A paragraph with no punctuation, so a hand-written cut of it has nothing beside it to place. */
const BARE = body(heading('Introduction'), p('One two three four'));
/** A record over BARE's paragraph keeping `head` and `tail` of its four words' letters. */
const bare = (head: number, tail: number, latex: string, shown = reads(proseLetters(latex))) => {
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
  const composed = composeFullText(base, [explained(9, around(RESULTS_LETTERS, TESTS_LETTERS), `${NOTE}\n\n# A closer look\n\nThe total stays the same.`, reads(`${EXPLAINED}${NOTE_LETTERS}acloserlookthetotalstaysthesame`))], BUILD);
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

test('a record of an explanation inside the abstract composes nothing', () => {
  assert.equal(composeFullText(paper(), [insertion({ from: 0, to: -1, was: around('', 'westudyhowsmallpapersbeh') }, NOTE)], BUILD), null);
});

test('the abstract is replaced too, and the cut between abstract and body stays', () => {
  const base = paper();
  const composed = composeFullText(base, [{ id: ID, operations: [passage({
    from: 0, to: 0, latex: 'Estudiamos cómo se comportan los artículos pequeños.\n\nCuando un agente los reescribe.',
    was: reads(ABSTRACT_LETTERS), shown: reads('estudiamoscómosecomportanlosartículospequeñoscuandounagentelosreescribe'),
  })] }], BUILD);
  assert.ok(composed);
  assert.deepEqual(composed.abstract, [p('Estudiamos cómo se comportan los artículos pequeños.'), p('Cuando un agente los reescribe.')]);
  assert.equal(composed.body.length, base.body.length);
  composed.body.forEach((block, index) => assert.equal(block, base.body[index]));
  assert.deepEqual(composed.passages?.abstract, [`e:${ID}:a0`, `e:${ID}:a1`]);
  assert.deepEqual(composed.passages?.body, base.body.map((_, index) => `b${index}`));
});

test('two changes in a row: the second reads the first’s result and composes the same either way', () => {
  const base = paper();
  const once = composeFullText(base, [TRANSLATED_INTRODUCTION], BUILD);
  assert.ok(once);
  // The second rewrites a paragraph the first already replaced, and one it did not.
  const second: PassageChange = { id: ID2, operations: [
    passage({
      from: 3, to: 3, latex: String.raw`Estudios previos midieron el efecto~\cite{alpha} y también sus límites~\cite{beta}.`,
      citations: { alpha: { target: 'bib.bib1', text: '1' }, beta: { target: 'bib.bib2', text: '2' } },
      was: reads(ANTERIORES_LETTERS), shown: reads('estudiospreviosmidieronelefectoytambiénsuslímites'),
    }),
    passage({
      from: 9, to: 9, tail: 37, latex: 'La primera prueba pasó sin ningún problema.',
      was: reads('thefirsttestpassedwithouttrouble'), shown: reads('laprimerapruebapasósinningúnproblema'),
    }),
  ] };
  const twice = assertRoundTrip(base, [TRANSLATED_INTRODUCTION], once, second);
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

test('an edge inside a word composes nothing', () => {
  const base: FullText = { ...paper(), body: [p('Another.')] };
  assert.equal(composeFullText(base, [record({ from: 1, to: 1, head: 3, tail: 2, was: reads('the') })], BUILD), null);
});

test('an explanation whose Markdown gives the Reader nothing composes nothing', () => {
  const doc = paper();
  const was = around(RESULTS_LETTERS, TESTS_LETTERS);
  assert.equal(composeFullText(doc, [insertion({ was }, '   ')], BUILD), null);
  assert.ok(composeFullText(doc, [insertion({ was }, 'Energy is conserved.')], BUILD));
});

test('one change in the abstract and the body counts its new blocks once, in document order', () => {
  const doc = paper();
  const composed = assertRoundTrip(doc, [], doc, { id: ID, operations: [
    passage({ from: 0, to: 0, latex: 'Estudiamos cómo se comportan los artículos pequeños.', was: reads(ABSTRACT_LETTERS), shown: reads('estudiamoscómosecomportanlosartículospequeños') }),
    RESULTS_OPERATION,
  ] });
  assert.deepEqual(composed.passages?.abstract, [`e:${ID}:a0`]);
  assert.equal(composed.passages?.body[7], `e:${ID}:b1`);
});

test('a place that reads otherwise than when it was saved composes nothing', () => {
  const base = paper();
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), letters: 9 } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), start: 'twothrex' } })], BUILD), null);
  assert.equal(composeFullText(base, [record({ was: { ...reads('twothree'), end: 'twothrex' } })], BUILD), null);
  // A paragraph the parser now splits in two: the stored indices are still in range, the place is not the same.
  const split: FullText = { ...base, body: [base.body[0], base.body[1], p('Earlier work measured the effect.'), p('And its limits.'), ...base.body.slice(3)] };
  assert.equal(composeFullText(split, [TRANSLATED_INTRODUCTION], BUILD), null);
});

test('a record whose published headings or equations are not the place\'s own composes nothing', () => {
  const base = paper();
  const [operation] = TRANSLATED_INTRODUCTION.operations;
  const altered: Partial<PassageOperation>[] = [
    { headings: [{ id: 'S1', label: '1', level: 3 }] },
    { headings: [{ id: 'S1', label: '1', level: 1 }] },
    { headings: [{ id: 'S1', label: '7', level: 2 }] },
    { headings: [{ id: 'S2', label: '1', level: 2 }] },
    { equations: [{ id: 'S1.E1', label: '(9)' }] },
    { equations: undefined },
  ];
  for (const fields of altered) {
    assert.equal(composeFullText(base, [{ ...TRANSLATED_INTRODUCTION, operations: [{ ...operation, ...fields }] }], BUILD), null, JSON.stringify(fields));
  }
});

test('changes that define one macro two ways compose nothing: one preamble builds the PDF', () => {
  const doc = body(
    heading('Introduction', { id: 'S1', label: '1' }),
    p('The first test passed without trouble. The second test failed twice before passing.'),
    p('Nothing else to report here at this point in the paper.'),
  );
  const first: PassageChange = { id: ID, macros: { Q: { args: 0, body: 'Rationals' } }, operations: [passage({
    from: 1, to: 1, tail: 37, latex: String.raw`The first test passed in \Q.`, was: reads('thefirsttestpassedwithouttrouble'), shown: reads('thefirsttestpassedinrationals'),
  })] };
  const second = (Q: string, letters: string): PassageChange => ({ id: ID2, macros: { Q: { args: 0, body: Q } }, operations: [passage({
    from: 2, to: 2, latex: String.raw`Nothing else in \Q to report.`, was: reads('nothingelsetoreporthereatthispointinthepaper'), shown: reads(`nothingelsein${letters}toreport`),
  })] });
  assert.equal(composeFullText(doc, [first, second('Quarks', 'quarks')], BUILD), null);
  assert.ok(composeFullText(doc, [first, second('Rationals', 'rationals')], BUILD));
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

// ---- What an insertion reads around its place.

test('an explanation before a paragraph behind two figures composes nothing over a base whose earlier paragraph was split', () => {
  const base = body(heading('Methods'), p('Alpha words come first. Beta words follow them.'), figure('A'), figure('B'), p(FINAL));
  const change = explained(4, around('alphawordscomefirstbetawordsfollowthem', FINAL_LETTERS));
  assert.equal(composeFullText(base, [change], BUILD)?.body[4].t, 'heading');
  const split = body(heading('Methods'), p('Alpha words come first.'), p('Beta words follow them.'), figure('A'), figure('B'), p(FINAL));
  assert.equal(composeFullText(split, [change], BUILD), null);
});

test('an explanation before a paragraph behind an equation composes nothing over a base with paragraphs added before it', () => {
  const base = body(heading('Methods'), display('x=1'), p('Middle words here.'), display('y=2'), p(FINAL));
  const change = explained(4, around(`middlewordshere${F}`, FINAL_LETTERS));
  assert.ok(composeFullText(base, [change], BUILD));
  const longer = body(p('An added opening paragraph.'), p('Another added paragraph.'), heading('Methods'), display('x=1'), p('Middle words here.'), display('y=2'), p(FINAL));
  assert.equal(composeFullText(longer, [change], BUILD), null);
});

test('an insertion at the start or the end of a document reads to that end', () => {
  const base = body(figure('A'), p(FINAL), figure('B'));
  const atStart = insertion({ from: 0, to: -1, was: around('', FINAL_LETTERS) }, NOTE);
  assert.equal(composeFullText(base, [atStart], BUILD)?.body[0].t, 'heading');
  const atEnd = insertion({ from: 3, to: 2, was: around(FINAL_LETTERS, '') }, NOTE);
  assert.equal(composeFullText(base, [atEnd], BUILD)?.body[3].t, 'heading');
  assert.equal(composeFullText(body(figure('A'), p('Some other paragraph text here.'), figure('B')), [atEnd], BUILD), null);
});

test('an explanation composes nothing over a base whose block boundary moved inside what it reads', () => {
  const last = body(heading('Conclusion'), p('We conclude that the method works. Future work will extend it.'));
  const atEnd = explained(2, around('weconcludethatthemethodworksfutureworkwillextendit', ''));
  assert.ok(composeFullText(last, [atEnd], BUILD));
  assert.equal(composeFullText(body(heading('Conclusion'), p('We conclude that the method works.'), p('Future work will extend it.')), [atEnd], BUILD), null);
  const figures = body(heading('Methods'), p(FINAL), figure('A'), figure('B'), figure('C'));
  const behind = explained(2, around(FINAL_LETTERS, ''));
  assert.ok(composeFullText(figures, [behind], BUILD));
  assert.equal(composeFullText(body(heading('Methods'), p('The final paragraph has'), p('enough words to be found.'), figure('A'), figure('B'), figure('C')), [behind], BUILD), null);
  const pair = body(heading('Methods'), p('Alpha words. Beta words.'), p('Gamma words here.'));
  const between = explained(2, around('alphawordsbetawords', 'gammawordshere'));
  assert.ok(composeFullText(pair, [between], BUILD));
  assert.equal(composeFullText(body(heading('Methods'), p('Alpha words.'), p('Beta words. Gamma words here.')), [between], BUILD), null);
});

test('an explanation composes nothing over a base whose boundary moved between long sentences', () => {
  const first = 'The first sentence of the long paragraph says something.';
  const second = 'The second sentence of that paragraph says something else.';
  const third = 'The third sentence is a paragraph long enough to fill the window.';
  const base = body(heading('Methods'), p(`${first} ${second}`), p(third), p('Tail.'));
  const change = explained(2, around('thefirstsentenceofthelongparagraphsayssomethingthesecondsentenceofthatparagraphsayssomethingelse', 'thethirdsentenceisaparagraphlongenoughtofillthewindow'));
  assert.equal(composeFullText(base, [change], BUILD)?.body[2].t, 'heading');
  assert.equal(composeFullText(body(heading('Methods'), p(first), p(`${second} ${third}`), p('Tail.')), [change], BUILD), null);
});

test('an explanation composes nothing at a stale index when a block far from its place was split', () => {
  const first = 'The first long paragraph before the place has many words in it.';
  const second = 'The second long paragraph after the place has many words as well.';
  const opening = 'An opening paragraph far from the place. It has two sentences.';
  const base = body(p(opening), heading('Methods'), p(first), p(second), p('Tail words here.'));
  const change = explained(3, around('thefirstlongparagraphbeforetheplacehasmanywordsinit', 'thesecondlongparagraphaftertheplacehasmanywordsaswell'));
  assert.ok(composeFullText(base, [change], BUILD));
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
    const change: PassageChange = { id: ID, operations: [passage({ from: 0, to: 0, head, tail: 12, latex: 'Gama delta épsilon zeta aquí.', was: reads('gammadeltaepsilonzetahere'), shown: reads('gamadeltaépsilonzetaaquí') })] };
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

// ---- Passages shown in the PDF only, formulas and titles.

const opening = 'We tested the first sample.';
const middle = 'The second sample needed more time.';
const closing = 'The final measurement was stable.';
const FIRST = passage({ from: 0, to: 0, latex: 'First sample result.', was: reads('wetestedthefirstsample'), shown: reads('firstsampleresult') });
const HIDDEN = passage({ from: 1, to: 1, pdfOnly: { passages: 1 }, was: reads('thesecondsampleneededmoretime'), shown: reads('') });
const LAST = passage({ from: 2, to: 2, latex: 'Last sample result.', was: reads('thefinalmeasurementwasstable'), shown: reads('lastsampleresult') });
const renderedMath = (tex: string): Inline => ({ t: 'math', tex, mathml: '<math><mi>' + tex + '</mi></math>' });
/** A stored title: the paper's own is “A small paper”. */
const titled = (latex: string, letters: string) => ({ latex, was: reads('asmallpaper'), shown: reads(letters) });

test('a passage kept in the PDF hides its published wording, and stays hidden under a later change', () => {
  const doc = body(p(opening), p(middle), p(closing));
  const shown = [p('First sample result.'), { t: 'pdf-only', passages: 1 }, p('Last sample result.')];
  const first: PassageChange = { id: ID, operations: [FIRST, HIDDEN, LAST] };
  assert.deepEqual(composeFullText(doc, [first], BUILD)?.body, shown);
  assert.deepEqual(composeFullText(doc, [first, { id: ID2, operations: [{ ...HIDDEN, was: reads('') }] }], BUILD)?.body, shown);
});

test('adjacent markers merge, and a damaged marker refuses the record', () => {
  const doc = body(p(middle), p(middle));
  const marker = { ...HIDDEN, from: 0, to: 0 };
  const change = { id: ID, operations: [marker, { ...marker, from: 1, to: 1 }] };
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body, [{ t: 'pdf-only', passages: 2 }]);
  for (const bad of [{ head: 1 }, { tail: 1 }, { to: -1 }, { latex: 'Text.' }, { pdfOnly: { passages: 0 } },
    { pdfOnly: { passages: 1.5 } }, { pdfOnly: { passages: 10000 } }, { shown: marker.was }, { was: marker.shown }]) {
    assert.equal(composeFullText(doc, [{ id: ID, operations: [{ ...marker, ...bad }] }], BUILD), null);
  }
});

test('a PDF-only passage hides its published footnote and leaves other notes alone', () => {
  const doc = body(p(middle, ref('fn1', '1')), p(opening));
  const other = { id: 'fn2', label: '2', content: [text('Another note.')] };
  doc.notes = [{ id: 'fn1', label: '1', content: [text('Old note.')] }, other];
  assert.deepEqual(composeFullText(doc, [{ id: ID, operations: [{ ...HIDDEN, from: 0, to: 0 }] }], BUILD)?.notes, [other]);
});

test('formulas are matched by the unfused runs of letters and replayed from the base', () => {
  const x = renderedMath('x');
  const y = renderedMath('y');
  const oldText = 'This longer passage has $\\X$ between words $\\Y$ here.';
  const doc = body(p('This longer passage has ', x, ' between words ', y, ' here.'), p(closing));
  const saved: PassageChange = { id: ID, operations: [passage({
    from: 0, to: 0, latex: 'Now $\\X$ and $\\Y$.', formulaSource: oldText,
    was: reads(`thislongerpassagehas${F}betweenwords${F}here`), shown: reads(`now${F}and${F}`),
  })] };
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

test('a display reuses its own rendering with its number, never an inline rendering', () => {
  const equation: Block = { t: 'equation', id: 'one', label: '(1)', mathml: '<math><mi>x</mi></math>', tex: 'x' };
  const source = opening + '\\begin{equation}\\X\\label{first}\\end{equation}' + closing;
  const change: PassageChange = { id: ID, operations: [passage({
    from: 0, to: 2, latex: source.replace(opening, 'New sentence.'), formulaSource: source, equations: [{ id: 'one', label: '(1)' }],
    was: reads(`wetestedthefirstsample${F}thefinalmeasurementwasstable`), shown: reads(`newsentence${F}thefinalmeasurementwasstable`),
  })] };
  assert.deepEqual(composeFullText(body(p(opening), equation, p(closing)), [change], BUILD)?.body, [p('New sentence.'), equation, p(closing)]);
  assert.equal(composeFullText(body(p(opening, renderedMath('x'), closing)), [change], BUILD), null);
});

test('a legacy operation without formulaSource leaves MathML empty', () => {
  const doc = body(p(opening, renderedMath('x'), '.'));
  const change: PassageChange = { id: ID, operations: [passage({ from: 0, to: 0, latex: 'Now $x$.', was: reads(`wetestedthefirstsample${F}`), shown: reads(`now${F}`) })] };
  assert.deepEqual(composeFullText(doc, [change], BUILD)?.body, [p('Now ', math('x'), '.')]);
});

test('a title alone composes from its argument and must still match both readings', () => {
  const doc = paper();
  const title = titled('Un \\emph{artículo}', 'unartículo');
  const change: PassageChange = { id: ID, operations: [], title };
  const composed = composeFullText(doc, [change], BUILD);
  assert.equal(composed?.passages?.title, true);
  assert.deepEqual(composed?.title?.children, [text('Un '), { t: 'em', children: [text('artículo')] }]);
  assert.deepEqual(composed?.body, doc.body);
  assert.equal(composeFullText({ ...doc, title: undefined }, [change], BUILD), null);
  assert.equal(composeFullText({ ...doc, title: { t: 'heading', level: 1, children: [text('Something else')] } }, [change], BUILD), null);
  for (const latex of ['', 'Un libro', '\\unknown{Un artículo}', 'Un\n\nartículo', 'Un\nartículo', 'Un\tartículo', 'Un\u0085artículo', 'é'.repeat(1001)]) {
    assert.equal(composeFullText(doc, [{ ...change, title: { ...title, latex } }], BUILD), null, JSON.stringify(latex));
  }
});

test('replay enforces aggregate limits and refuses extra marker fields', () => {
  const doc = body(p(opening), p(middle), p(closing));
  for (const extra of [{ unexpected: true }, { footnotes: [] }, { headings: [] }, { equations: [] }, { was: { ...HIDDEN.was, unexpected: true } }]) {
    assert.equal(composeFullText(doc, [{ id: ID, operations: [{ ...HIDDEN, ...extra }] }], BUILD), null);
  }
  const unknown = { id: ID, operations: [FIRST, HIDDEN, LAST], unexpected: true };
  assert.equal(composeFullText(doc, [unknown], BUILD), null);
  const changes = Array.from({ length: 65 }, (_, i) => ({ id: i.toString(16).padStart(16, '0'),
    operations: [i ? { ...HIDDEN, was: HIDDEN.shown } : HIDDEN] }));
  assert.ok(composeFullText(doc, changes.slice(0, 64), BUILD));
  assert.equal(composeFullText(doc, changes, BUILD), null);
  const operations = [FIRST, LAST].map(op => ({ ...op, latex: op.latex + ' '.repeat(200001) }));
  assert.equal(composeFullText(doc, [{ id: ID, operations }], BUILD), null);
});

test('a title cannot be carried by a saved explanation', () => {
  const doc = body(p(opening));
  const change = explained(1, around('wetestedthefirstsample', ''));
  assert.ok(composeFullText(doc, [change], BUILD));
  assert.equal(composeFullText(doc, [{ ...change, title: titled('New title', 'newtitle') }], BUILD), null);
});
