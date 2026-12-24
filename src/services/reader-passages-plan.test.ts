import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import temml from 'temml';
import { loadReaderPassagesPlan } from '../../tests/dom/component-modules.ts';
import { stubWorker } from '../../tests/dom/worker-stub.ts';
import type { EditorPreamble, EditorReaderBuild, EditorReaderDocument, EditorScope } from '../models/latex-editor.ts';
import { plainText } from '../utils/full-text.ts';
import { composeFullText, planPassages, type PassageBase, type PassageChange, type ReaderPassages } from '../utils/reader-passages.ts';
import { temmlFormulaCheck } from '../utils/temml-loader.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import { parseFullTextAnswer } from './full-text-service.ts';

const scope: EditorScope = { uid: 'ada', paperKey: 'YXJ4aXY6MjYxMi4wMDAwMg' };
const revision = 'c'.repeat(64);
const meta: EditorReaderBuild = { buildId: 'a'.repeat(64), builtAt: '2026-12-05T10:00:00Z', sourceRevision: 'b'.repeat(64), currentSourceRevision: 'b'.repeat(64), stale: false, rootFile: 'main.tex', source: 'arxiv', textAvailable: true };

// The published paper as the Worker answers it (synthetic LaTeXML, not captured).
const answerFor = (arxivId: string): PassageBase => ({
  format: 'latexml', source: 'arxiv', url: `https://arxiv.org/html/${arxivId}v1`,
  document: `<html lang="en"><body><article class="ltx_document">
<div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p class="ltx_p">We test a small model.</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Results</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">The first test passed without trouble.</p></div>
<div id="S1.p2" class="ltx_para"><p class="ltx_p">The second test failed twice before passing.</p></div>
</section></article></body></html>`,
});
const translation = (oldText: string, newText: string): ReaderVersion => ({
  kind: 'translation', title: 'Traducción', markdown: newText, expectedRootFile: 'main.tex',
  edits: [{ path: 'main.tex', expectedRevision: revision, oldText, newText }],
});
const FIRST = translation('The first test passed without trouble.', 'La primera prueba pasó sin problemas.');
const SECOND = translation('The second test failed twice before passing.', 'La segunda prueba falló dos veces antes de pasar.');
const by = (arxivId: string, requestId = 'chat-1:reply-1') => ({ author: 'Claude Code', requestId, arxivId });

let plan: Awaited<ReturnType<typeof loadReaderPassagesPlan>>;
before(async () => {
  // The Worker's answer is parsed by the browser's own parser.
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  plan = await loadReaderPassagesPlan();
});
after(async () => {
  Reflect.deleteProperty(globalThis, 'DOMParser');
  await plan.close();
});

/**
 * The Mac app's side: which build My version shows, its document, the newest build, which stays
 * when the reader chooses the Original, and the paper's preamble (none: the project is not on disk).
 */
function fakeEditor(selected: EditorReaderBuild | null, document: EditorReaderDocument | null = null, latest: EditorReaderBuild | null = selected, preamble: EditorPreamble | null = null) {
  const read: (string | undefined)[] = [];
  const preambles: (string | undefined)[] = [];
  return {
    read,
    preambles,
    readerVersionUnits: () => Promise.resolve(null),
    readerSelected: () => Promise.resolve(selected),
    readerLatest: () => Promise.resolve(latest),
    readerDocument: (_scope: EditorScope, buildId?: string) => { read.push(buildId); return Promise.resolve(document); },
    readerPreambleMacros: (_scope: EditorScope, rootFile?: string) => { preambles.push(rootFile); return Promise.resolve(preamble); },
  };
}

/** Formulas checked by Temml, as the Reader draws them. */
const withTemml = { loadMath: () => Promise.resolve(temmlFormulaCheck(temml)) };
const preamble = (macros: EditorPreamble['macros'], opaque: string[] = [], complete = true): EditorPreamble => ({ macros, opaque, complete });

// The published paper with formulas (synthetic LaTeXML, not captured).
const formulasFor = (arxivId: string): PassageBase => ({
  ...answerFor(arxivId),
  document: `<html lang="en"><body><article class="ltx_document">
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Method</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">We work over <math alttext="\\mathbb{F}_p" display="inline"><mi>F</mi></math> in every single run of the study.</p></div>
<div id="S1.p2" class="ltx_para"><p class="ltx_p">The law <math alttext="P(A)" display="inline"><mi>P</mi></math> holds in every single trial of the whole study.</p></div>
</section></article></body></html>`,
});
const OVER_FP = translation(String.raw`We work over $\Fp$ in every single run of the study.`, String.raw`Trabajamos sobre $\Fp$ en cada una de las ejecuciones del estudio.`);
const LAW = translation(String.raw`The law $\P(A)$ holds in every single trial of the whole study.`, String.raw`La ley $\P(A)$ se cumple en cada uno de los ensayos de todo el estudio.`);

const paragraphs = (passages: ReaderPassages) => {
  const doc = parseFullTextAnswer(passages.base);
  assert.ok(doc);
  const composed = composeFullText(doc, passages.changes, meta.buildId);
  assert.ok(composed, 'the record composes');
  return composed.body.flatMap(block => (block.t === 'p' ? [plainText(block.children)] : []));
};

/** A first accepted change, planned over the published text as the Reader shows it. */
function firstChange(base: PassageBase): PassageChange {
  const doc = parseFullTextAnswer(base);
  assert.ok(doc);
  const change = planPassages(doc, FIRST, { id: '0123456789abcdef', author: 'Claude Code' });
  assert.ok(change);
  return change;
}

test('without a My version, the passages are planned over the published text the Worker answers', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  const published = answerFor('2612.00011');
  route.answer(published);
  const record = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00011'), withTemml);
  assert.ok(record);
  assert.deepEqual(record.base, published);
  assert.equal(record.changes.length, 1);
  assert.match(record.changes[0].id, /^[0-9a-f]{16}$/);
  assert.deepEqual(paragraphs(record), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
});

test('with the Original chosen over an earlier My version, nothing is planned and the published text is not asked for', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  route.answer(answerFor('2612.00025'));
  // Choosing the Original clears the choice; the newest build, and the LaTeX it was built from, stay.
  const editor = fakeEditor(null, null, meta);
  assert.equal(await plan.planReaderPassages(editor, scope, FIRST, by('2612.00025'), withTemml), null);
  await plan.prefetchPassagesBase(editor, scope, '2612.00025');
  assert.deepEqual(editor.read, []);
  // No request for the published text.
  await assert.rejects(route.requested(50));
});

test('the same addition asked again plans the same record, and another addition another change', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00012'));
  const first = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00012'), withTemml);
  const again = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00012'), withTemml);
  const other = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00012', 'chat-1:reply-2'), withTemml);
  assert.ok(first && again && other);
  // The Mac app answers a repeated request from its receipt only when its record is the same.
  assert.deepEqual(again, first);
  assert.notEqual(other.changes[0].id, first.changes[0].id);
});

test('over a composed My version, the passages are planned over the composed text and keep its base', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  const base = answerFor('2612.00013');
  const earlier = firstChange(base);
  const editor = fakeEditor(meta, { ...meta, passages: { base, changes: [earlier] } });
  const record = await plan.planReaderPassages(editor, scope, SECOND, by('2612.00013'), withTemml);
  assert.ok(record);
  assert.deepEqual(editor.read, [meta.buildId]);
  assert.deepEqual(record.base, base);
  const journal = fakeEditor(meta, { ...meta, passages: {
    base: { ...base, format: 'jats', source: 'europepmc', fullTextId: 'PMC1234567', document: '<article><body><p>The second test failed twice before passing.</p></body></article>' },
    changes: [],
  } });
  assert.equal(await plan.planReaderPassages(journal, scope, SECOND, by('2612.00013'), withTemml), null);
  assert.deepEqual(record.changes[0], earlier);
  assert.equal(record.changes.length, 2);
  assert.deepEqual(paragraphs(record), ['La primera prueba pasó sin problemas.', 'La segunda prueba falló dos veces antes de pasar.']);
  // A text composed over its own base needs no request: the record keeps one base.
  await new Promise(setImmediate);
  await assert.rejects(route.requested(50));
});

test('an addition already in the composed My version is planned as the record it was published with', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00014'));
  const sent = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00014'), withTemml);
  assert.ok(sent);
  // Published, it is what My version shows, whose text already reads as its passages.
  const shown = { ...meta, passages: structuredClone(sent) };
  assert.deepEqual(await plan.planReaderPassages(fakeEditor(meta, shown), scope, FIRST, by('2612.00014'), withTemml), sent);
  // A later version may have gone in on top: the record is the one this addition was sent with.
  const published = parseFullTextAnswer(sent.base);
  const composed = published && composeFullText(published, sent.changes, meta.buildId);
  assert.ok(composed);
  const next = planPassages(composed, SECOND, { id: 'fedcba9876543210', author: 'Claude Code' });
  assert.ok(next);
  const later = { ...meta, passages: { ...structuredClone(sent), changes: [...structuredClone(sent.changes), next] } };
  assert.deepEqual(await plan.planReaderPassages(fakeEditor(meta, later), scope, FIRST, by('2612.00014'), withTemml), sent);
});

test('over a converted or PDF-only My version nothing is planned', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00015'));
  const converted = { ...meta, html: '<html><body><article class="ltx_document"><p class="ltx_p">The first test passed without trouble.</p></article></body></html>', assets: [] };
  assert.equal(await plan.planReaderPassages(fakeEditor(meta, converted), scope, FIRST, by('2612.00015'), withTemml), null);
  const pdfOnly = { ...meta, textAvailable: false, pdfOnly: true, readerError: 'TeX4ht could not convert revtex4-2.cls.' };
  const editor = fakeEditor(pdfOnly);
  assert.equal(await plan.planReaderPassages(editor, scope, FIRST, by('2612.00015'), withTemml), null);
  assert.deepEqual(editor.read, [], 'a PDF-only build has no text to read');
});

test('without the published text, or a place for every passage, nothing is planned', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer({ source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2612.00016v1' });
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00016'), withTemml), null, 'the Worker has no text for it');
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, { author: 'Claude Code', requestId: 'chat-1:reply-1' }, withTemml), null, 'no arXiv id to ask by');
  worker.hold('/resources/full-text').answer(answerFor('2612.00017'));
  const elsewhere = translation('A sentence the published text does not have.', 'Una frase que el texto publicado no tiene.');
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, elsewhere, by('2612.00017'), withTemml), null);
});

test('a request that fails, or an editor that cannot answer, plans nothing and throws nothing', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').refuse(503, 'provider_unavailable');
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00018'), withTemml), null);
  worker.stop();
  // No stub at all: the request itself is refused.
  globalThis.fetch = () => Promise.reject(new TypeError('Load failed'));
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00019'), withTemml), null);
  const broken = { readerVersionUnits: () => Promise.resolve(null), readerSelected: () => Promise.reject(new Error('The editor account changed. Reopen this paper.')), readerLatest: () => Promise.resolve(null), readerDocument: () => Promise.resolve(null), readerPreambleMacros: () => Promise.resolve(null) };
  assert.equal(await plan.planReaderPassages(broken, scope, FIRST, by('2612.00019'), withTemml), null);
  const unreadable = fakeEditor(meta, JSON.parse(JSON.stringify({ ...meta, passages: { base: answerFor('2612.00019'), changes: 'damaged' } })) as EditorReaderDocument);
  assert.equal(await plan.planReaderPassages(unreadable, scope, SECOND, by('2612.00019'), withTemml), null);
});

test('a published text that does not come within 3 s plans nothing, and the version goes as before', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text');
  const stubbed = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = (input, init) => { fetched = true; return stubbed(input, init); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answer: unknown = 'waiting';
  const planned = plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00022'), withTemml).then((record) => { answer = record; });
  for (let turns = 0; !fetched && turns < 1000; turns += 1) await new Promise(setImmediate);
  assert.ok(fetched, 'the published text is asked for');
  t.mock.timers.tick(2_999);
  await new Promise(setImmediate);
  assert.equal(answer, 'waiting', 'it waits for the text up to 3 s');
  t.mock.timers.tick(1);
  await planned;
  assert.equal(answer, null);
});

test('a Mac app that does not answer within 3 s plans nothing, whichever step waits', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00026'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = (editor: Parameters<typeof plan.planReaderPassages>[0], arxivId: string) => {
    const outcome = { answer: 'waiting' as unknown };
    const planned = plan.planReaderPassages(editor, scope, SECOND, by(arxivId), withTemml).then((record) => { outcome.answer = record; });
    return { outcome, planned };
  };
  let release: (build: EditorReaderBuild | null) => void = () => {};
  const held = new Promise<EditorReaderBuild | null>((resolve) => { release = resolve; });
  // The operations lock is held: neither which build is shown nor its document comes.
  const selecting = waiting({ ...fakeEditor(null), readerSelected: () => held }, '2612.00026');
  const reading = waiting({ ...fakeEditor(meta), readerDocument: () => new Promise<EditorReaderDocument | null>(() => {}) }, '2612.00026');
  for (let turns = 0; turns < 50; turns += 1) await new Promise(setImmediate);
  t.mock.timers.tick(2_999);
  await new Promise(setImmediate);
  assert.equal(selecting.outcome.answer, 'waiting');
  assert.equal(reading.outcome.answer, 'waiting');
  t.mock.timers.tick(1);
  await Promise.all([selecting.planned, reading.planned]);
  assert.equal(selecting.outcome.answer, null);
  assert.equal(reading.outcome.answer, null);
  // Late, the Mac app says there is no build, over which a record could be planned: the plan has said null.
  release(null);
  for (let turns = 0; turns < 50; turns += 1) await new Promise(setImmediate);
  assert.equal(selecting.outcome.answer, null);
});

test('the published text is fetched ahead while My version has no build, and planning then reads it', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  const route = worker.hold('/resources/full-text');
  route.answer(answerFor('2612.00023'));
  await plan.prefetchPassagesBase(fakeEditor(null), scope, '2612.00023');
  await route.requested(50);
  // Kept from the request made ahead: planning needs no other.
  route.refuse(503, 'provider_unavailable');
  assert.ok(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00023'), withTemml));

  const untouched = worker.hold('/resources/full-text');
  untouched.answer(answerFor('2612.00024'));
  // A My version with a build has its base in its record, or composes over none.
  await plan.prefetchPassagesBase(fakeEditor(meta), scope, '2612.00024');
  await assert.rejects(untouched.requested(50));
});

test('a record the Mac app would refuse for its size is not planned', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  const base = answerFor('2612.00020');
  const published = parseFullTextAnswer(base);
  assert.ok(published);
  // The first paragraph translated back and forth, each change planned over the text the ones before compose.
  const texts = ['The first test passed without trouble.', 'La primera prueba pasó sin problemas.'];
  const changes: PassageChange[] = [];
  for (let index = 0; index < 64; index += 1) {
    const shown = changes.length ? composeFullText(published, changes, meta.buildId) : published;
    assert.ok(shown);
    const change = planPassages(shown, translation(texts[index % 2], texts[(index + 1) % 2]), { id: index.toString(16).padStart(16, '0'), author: 'Claude Code' });
    assert.ok(change);
    changes.push(change);
  }
  const holding = (count: number) => fakeEditor(meta, { ...meta, passages: { base, changes: changes.slice(0, count) } });
  assert.equal((await plan.planReaderPassages(holding(63), scope, SECOND, by('2612.00020'), withTemml))?.changes.length, 64, 'a 64th change fits');
  assert.equal(await plan.planReaderPassages(holding(64), scope, SECOND, by('2612.00020'), withTemml), null, 'a 65th does not');

  // A whole paper can have more than 512 places.
  for (const count of [513, 4096, 4097]) {
    const id = count === 513 ? '2612.00021' : count === 4096 ? '2612.00061' : '2612.00062';
    const many = `<html lang="en"><body><article class="ltx_document"><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Results</h2>${
      Array.from({ length: count }, (_, index) => `<div id="S1.p${index + 1}" class="ltx_para"><p class="ltx_p">Paragraph ${words(index)} reads plainly.</p></div>`).join('')
    }</section></article></body></html>`;
    worker.hold('/resources/full-text').answer({ ...base, url: `https://arxiv.org/html/${id}v1`, document: many });
    const edits = Array.from({ length: count }, (_, index) => ({ path: 'main.tex', expectedRevision: revision, oldText: `Paragraph ${words(index)} reads plainly.`, newText: `Párrafo ${words(index)} se lee claro.` }));
    const everywhere: ReaderVersion = { kind: 'rewrite', title: 'Everything', markdown: edits.map(edit => edit.newText).join('\n\n'), expectedRootFile: 'main.tex', edits };
    const text = parseFullTextAnswer({ ...base, document: many });
    assert.ok(text);
    if (count === 513) assert.equal(planPassages(text, everywhere, { id: '0123456789abcdef', author: 'Claude Code' })?.operations.length, count, 'every place is found');
    const planned = await plan.planReaderPassages(fakeEditor(null), scope, everywhere, by(id), withTemml);
    if (count <= 4096) assert.equal(planned?.changes[0].operations.length, count);
    else assert.equal(planned, null);
  }
});

/** A paragraph's own words, so that each one is found in one place only. */
function words(index: number) {
  const digits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  return String(index).split('').map(digit => digits[Number(digit)]).join(' ');
}

test('planReaderPassages fetches preamble macros and composes an edit that uses a paper macro', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(formulasFor('2612.00030'));
  const Fp = { args: 0, body: '\\mathbb{F}_p' };
  const editor = fakeEditor(null, null, null, preamble({ Fp, unused: { args: 0, body: 'Nothing' } }));
  const record = await plan.planReaderPassages(editor, scope, OVER_FP, by('2612.00030'), withTemml);
  assert.ok(record);
  assert.deepEqual(editor.preambles, ['main.tex'], 'the macros come from the version’s root file');
  assert.deepEqual(record.changes[0].macros, { Fp });
  const doc = parseFullTextAnswer(record.base);
  assert.ok(doc);
  assert.deepEqual(composeFullText(doc, record.changes, meta.buildId)?.mathMacros, { '\\Fp': '\\mathbb{F}_p' });
  // An unchanged formula can reuse its published rendering even when the macro is unavailable.
  const missing = fakeEditor(null, null, null, preamble({}));
  const reused = await plan.planReaderPassages(missing, scope, OVER_FP, by('2612.00030'), withTemml);
  assert.ok(reused);
  const formulas = (text: NonNullable<typeof doc>) => text.body.flatMap(block => block.t === 'p' ? block.children.filter(item => item.t === 'math') : []);
  const composed = composeFullText(doc, reused.changes, meta.buildId);
  assert.ok(composed);
  assert.deepEqual(formulas(composed), formulas(doc));
  const changed = translation('We work over $\\Fp$ in every single run of the study.', 'Trabajamos sobre $\\Fp^2$ en cada prueba.');
  assert.equal(await plan.planReaderPassages(missing, scope, changed, by('2612.00030'), withTemml), null);
});

test('planReaderPassages refuses when Temml is unavailable', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(formulasFor('2612.00031'));
  const editor = () => fakeEditor(null, null, null, preamble({ Fp: { args: 0, body: '\\mathbb{F}_p' } }));
  assert.ok(await plan.planReaderPassages(editor(), scope, OVER_FP, by('2612.00031'), withTemml), 'it composes with formulas checked');
  assert.equal(await plan.planReaderPassages(editor(), scope, OVER_FP, by('2612.00031'), { loadMath: () => Promise.resolve(null) }), null);
  // Not even a passage without formulas is composed without the check.
  worker.hold('/resources/full-text').answer(answerFor('2612.00032'));
  assert.ok(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00032'), withTemml));
  assert.equal(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00032'), { loadMath: () => Promise.resolve(null) }), null);
});

test('planReaderPassages falls back to empty macros when project has not been imported yet', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00033'));
  const editor = fakeEditor(null, null, null, null);
  const record = await plan.planReaderPassages(editor, scope, FIRST, by('2612.00033'), withTemml);
  assert.ok(record);
  assert.deepEqual(editor.preambles, ['main.tex']);
  assert.equal(record.changes[0].macros, undefined);
  assert.deepEqual(paragraphs(record), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
});

test('planReaderPassages returns null when readerPreambleMacros rejects or exceeds the 3-second deadline', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00034'));
  assert.ok(await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00034'), withTemml), 'it composes with the preamble read');
  const rejecting = { ...fakeEditor(null), readerPreambleMacros: () => Promise.reject(new Error('The editor account changed. Reopen this paper.')) };
  assert.equal(await plan.planReaderPassages(rejecting, scope, FIRST, by('2612.00034'), withTemml), null);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answer: unknown = 'waiting';
  const silent = { ...fakeEditor(null), readerPreambleMacros: () => new Promise<EditorPreamble | null>(() => {}) };
  const planned = plan.planReaderPassages(silent, scope, FIRST, by('2612.00034'), withTemml).then((record) => { answer = record; });
  for (let turns = 0; turns < 50; turns += 1) await new Promise(setImmediate);
  t.mock.timers.tick(2_999);
  await new Promise(setImmediate);
  assert.equal(answer, 'waiting', 'it waits for the preamble up to 3 s');
  t.mock.timers.tick(1);
  await planned;
  assert.equal(answer, null);
});

test('planReaderPassages composes nothing when the preamble could not be read completely', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00035'));
  assert.ok(await plan.planReaderPassages(fakeEditor(null, null, null, preamble({}, [], true)), scope, FIRST, by('2612.00035'), withTemml));
  assert.equal(await plan.planReaderPassages(fakeEditor(null, null, null, preamble({}, [], false)), scope, FIRST, by('2612.00035'), withTemml), null);
});

test('planReaderPassages refuses an edit that uses a name the paper defines in a form the app cannot read', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(formulasFor('2612.00036'));
  assert.equal(await plan.planReaderPassages(fakeEditor(null, null, null, preamble({}, ['P'])), scope, LAW, by('2612.00036'), withTemml), null);
  const P = { args: 0, body: 'Prob' };
  const record = await plan.planReaderPassages(fakeEditor(null, null, null, preamble({ P })), scope, LAW, by('2612.00036'), withTemml);
  assert.ok(record);
  assert.deepEqual(record.changes[0].macros, { P });
});

test('planReaderPassages composes nothing when the native preamble answer is malformed', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00037'));
  assert.ok(await plan.planReaderPassages(fakeEditor(null, null, null, preamble({})), scope, FIRST, by('2612.00037'), withTemml), 'it composes with a well-formed answer');
  // Read back from the Mac app, the answer can be anything its type does not allow.
  const malformed: Record<string, unknown> = {
    'complete missing': { macros: {}, opaque: [] },
    'complete as text': { macros: {}, opaque: [], complete: 'false' },
    'opaque missing': { macros: {}, complete: true },
    'a string': 'macros',
  };
  for (const [reason, answer] of Object.entries(malformed)) {
    const editor = fakeEditor(null, null, null, JSON.parse(JSON.stringify(answer)) as EditorPreamble);
    assert.equal(await plan.planReaderPassages(editor, scope, FIRST, by('2612.00037'), withTemml), null, reason);
  }
});

test('planReaderPassages returns the published record of an offer already composed even when the preamble request fails', async (t) => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00038'));
  const sent = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, by('2612.00038'), withTemml);
  assert.ok(sent);
  const shown = { ...meta, passages: structuredClone(sent) };
  const failing = { ...fakeEditor(meta, shown), readerPreambleMacros: () => Promise.reject(new Error('The editor account changed. Reopen this paper.')) };
  assert.deepEqual(await plan.planReaderPassages(failing, scope, FIRST, by('2612.00038'), withTemml), sent);
  // Nor on Temml: the Reader already shows this text.
  assert.deepEqual(await plan.planReaderPassages(fakeEditor(meta, shown), scope, FIRST, by('2612.00038'), { loadMath: () => Promise.reject(new Error('Temml did not define itself')) }), sent);
  // A new offer still needs both.
  assert.equal(await plan.planReaderPassages(failing, scope, SECOND, by('2612.00038', 'chat-1:reply-2'), withTemml), null);
});

test('native units can be incomplete, but a malformed unit invalidates the whole answer', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00039'));
  const unit = { path: 'main.tex', kind: 'prose', oldText: 'The first test passed without trouble.', newText: 'La primera prueba pasó sin problemas.' };
  const withUnits = (answer: unknown) => ({ ...fakeEditor(null), readerVersionUnits: () => Promise.resolve(JSON.parse(JSON.stringify(answer))) });
  const record = await plan.planReaderPassages(withUnits({ complete: false, units: [unit] }), scope, FIRST, by('2612.00039'), withTemml);
  assert.ok(record);
  assert.deepEqual(paragraphs(record), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
  const unknown = translation('This was never in the published text.', 'A new sentence.');
  assert.equal(await plan.planReaderPassages(withUnits({ complete: false, units: [unit] }), scope, unknown, by('2612.00039'), withTemml), null);
  for (const answer of [{ units: [unit] }, { complete: true, units: {} },
    ...[null, { ...unit, kind: 'other' }, { ...unit, path: '' }, { ...unit, oldText: false }, { ...unit, newText: null }]
      .map(bad => ({ complete: true, units: [unit, bad] }))]) {
    assert.equal(await plan.planReaderPassages(withUnits(answer), scope, FIRST, by('2612.00039'), withTemml), null);
  }
});

test('publication checks the project and shown build again after the card preview', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const arxivId = '2612.00040';
  const base = formulasFor(arxivId);
  worker.hold('/resources/full-text').answer(base);
  const version = translation('The law $P(A)$ holds in every single trial of the whole study.', 'Each trial follows $P(A)$.');
  if (version.kind === 'explanation') assert.fail();
  const unit = { ...version.edits[0], kind: 'prose' as const };
  let checks = 0;
  const deps = { loadMath: () => Promise.resolve(() => { checks++; return { ok: true as const }; }) };
  let selected: EditorReaderBuild | null = null;
  const editor = {
    ...fakeEditor(null),
    readerSelected: () => Promise.resolve(selected),
    readerVersionUnits: () => Promise.resolve({ complete: true, units: [unit] }),
  };
  const request = () => plan.planReaderPassages(editor, scope, version, by(arxivId), deps);
  const card = await request();
  assert.ok(card);
  assert.equal(card.changes[0].operations[0].latex, 'Each trial follows $P(A)$.');
  const first = checks;
  assert.ok(first > 0);
  assert.deepEqual(await request(), card);
  assert.ok(checks > first);
  const second = checks;
  unit.newText = 'Another trial follows $P(A)$.';
  const changed = await request();
  assert.ok(changed);
  assert.equal(changed.changes[0].operations[0].latex, 'Another trial follows $P(A)$.');
  assert.ok(checks > second);
  selected = meta;
  assert.equal(await request(), null);
});

test('a whole paper gets longer than a short edit but still times out', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const editor = { ...fakeEditor(null), readerSelected: () => new Promise<null>(() => {}) };
  const whole = translation('Many paragraphs. '.repeat(12_000), 'Much more text. '.repeat(12_000));
  const finished: string[] = [];
  const wait = (version: ReaderVersion, name: string) => plan.planReaderPassages(editor, scope, version, by('2612.00041'), withTemml)
    .then(record => { assert.equal(record, null); finished.push(name); });
  const pending = Promise.all([wait(FIRST, 'short'), wait(whole, 'whole')]);
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  assert.deepEqual(finished, ['short']);
  t.mock.timers.tick(30_000);
  await pending;
  assert.deepEqual(finished, ['short', 'whole']);
});

test('planning requests only arXiv HTML even when the paper has journal identifiers', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string) => {
    requests.push(new URL(input).search);
    return Promise.resolve(Response.json(answerFor('2612.00051')));
  });
  const ids = { arxivId: '2612.00051v3', pmcid: 'PMC1234567', doi: '10.1234/example' };
  const record = await plan.planReaderPassages(fakeEditor(null), scope, FIRST, { ...by(ids.arxivId), ...ids }, withTemml);
  assert.ok(record);
  assert.deepEqual(requests, ['?arxiv_id=2612.00051']);
});

for (const [index, scenario] of [
  { title: 'absent', flag: {}, heading: true, plans: true },
  { title: 'false', flag: { nameReferences: false }, heading: true, plans: true },
  { title: 'true with only a paragraph changed', flag: { nameReferences: true }, heading: false, plans: false },
  { title: 'true with a heading changed', flag: { nameReferences: true }, heading: true, plans: false },
  { title: 'malformed', flag: { nameReferences: 'false' }, heading: true, plans: false },
].entries()) {
  test(`publication and recovery when the preamble name-reference flag is ${scenario.title}`, async t => {
    const worker = stubWorker();
    t.after(worker.stop);
    const arxivId = `2612.0006${index}`;
    const base = answerFor(arxivId);
    base.document = base.document.replace('Results', 'Experimental results');
    worker.hold('/resources/full-text').answer(base);
    const version = scenario.heading ? translation('\\section{Experimental results}', '\\section{Updated results}') : FIRST;
    if (version.kind === 'explanation') assert.fail();
    const scanned = { complete: true, sourceRevision: meta.sourceRevision, units: [{ ...version.edits[0], kind: 'prose' as const }] };
    const build = { ...meta, buildId: `references-${index}` };
    const attached: ReaderPassages[] = [];
    const editor = {
      ...fakeEditor(null, null, null, JSON.parse(JSON.stringify({ ...preamble({}), ...scenario.flag })) as EditorPreamble),
      readerVersionUnits: () => Promise.resolve(scanned),
      readerOriginalUnits: () => Promise.resolve(scanned),
      readerAttachPassages: (_scope: EditorScope, _id: string, _revision: string, record: ReaderPassages) => {
        attached.push(record);
        return Promise.resolve(build);
      },
    };
    const published = await plan.planReaderPassages(editor, scope, version, by(arxivId), withTemml);
    const recovered = await plan.recoverReaderPassages(editor, scope, build, arxivId, new AbortController().signal, withTemml);
    assert.deepEqual([published !== null, recovered, attached.length], [scenario.plans, scenario.plans, scenario.plans ? 1 : 0]);
    for (const record of [published, ...attached]) {
      if (!record) continue;
      const doc = parseFullTextAnswer(record.base);
      assert.ok(doc);
      const composed = composeFullText(doc, record.changes, build.buildId);
      assert.ok(composed);
      const block = composed.body.find(item => item.t === (scenario.heading ? 'heading' : 'p'));
      assert.ok(block?.t === 'heading' || block?.t === 'p');
      assert.equal(plainText(block.children), scenario.heading ? 'Updated results' : 'La primera prueba pasó sin problemas.');
    }
  });
}

for (const [index, scenario] of [
  { title: 'the Mac reports a name reference', answer: { ...preamble({}), nameReferences: true }, plans: false },
  { title: 'only a macro body contains a name reference', answer: preamble({ see: { args: 1, body: '\\Nameref{#1}' } }), plans: false },
  { title: 'the preamble has no name references', answer: preamble({}), plans: true },
].entries()) {
  test(`an explanation before a label when ${scenario.title}`, async t => {
    const worker = stubWorker();
    t.after(worker.stop);
    const arxivId = `2612.0007${index}`;
    const opening = 'The opening statement describes our method.';
    const base = answerFor(arxivId);
    base.document = `<html><body><article class="ltx_document"><section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Research Methods</h2>
<p class="ltx_p">${opening}</p><p class="ltx_p">See Research Methods.</p></section></article></body></html>`;
    worker.hold('/resources/full-text').answer(base);
    const editor = fakeEditor(null, null, null, scenario.answer);
    const version: ReaderVersion = {
      kind: 'explanation', title: 'Further explanation', markdown: 'This explains the experimental setup.', expectedRootFile: 'main.tex',
      insertion: { path: 'main.tex', expectedRevision: revision, oldText: `\\label{sec}\n${opening}`, side: 'before', level: 1 },
    };
    const record = await plan.planReaderPassages(editor, scope, version, by(arxivId), withTemml);
    if (!scenario.plans) {
      assert.equal(record, null);
      return;
    }
    assert.ok(record);
    assert.equal(record.changes[0].heading?.title, version.title);
    assert.deepEqual(paragraphs(record).slice(-3), [version.markdown, opening, 'See Research Methods.']);
  });
}

test('an incomplete unit scan still places a translation when the Mac reports a name reference', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const arxivId = '2612.00073';
  worker.hold('/resources/full-text').answer(answerFor(arxivId));
  const editor = {
    ...fakeEditor(null, null, null, { ...preamble({}), nameReferences: true }),
    readerVersionUnits: () => Promise.resolve({ complete: false, units: [], sourceRevision: meta.sourceRevision }),
  };
  const record = await plan.planReaderPassages(editor, scope, FIRST, by(arxivId), withTemml);
  assert.ok(record);
  assert.deepEqual(paragraphs(record), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
});

test('recovery requires the same build revision and complete, valid units', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00052'));
  const unit = { path: 'main.tex', kind: 'prose' as const, oldText: 'The first test passed without trouble.', newText: 'La primera prueba pasó sin problemas.' };
  const valid = { sourceRevision: meta.sourceRevision, complete: true, units: [unit] };
  const attached: ReaderPassages[] = [];
  let reads = 0;
  const cases = [null, { ...valid, sourceRevision: 'stale' }, { ...valid, units: [{ ...unit, path: '' }] },
    { ...valid, complete: false }, valid];
  for (const [index, units] of cases.entries()) {
    const build = { ...meta, buildId: `build-${index}` };
    const editor = {
      readerOriginalUnits: () => { reads++; return Promise.resolve(units); },
      readerPreambleMacros: () => Promise.resolve(preamble({})),
      readerAttachPassages: (_scope: EditorScope, id: string, revision: string, record: ReaderPassages) => {
        assert.equal(id, build.buildId);
        assert.equal(revision, build.sourceRevision);
        attached.push(record);
        return Promise.resolve(build);
      },
    };
    const recover = () => plan.recoverReaderPassages(editor, scope, build, '2612.00052', new AbortController().signal, withTemml);
    assert.equal(await recover(), index >= 4);
    assert.equal(await recover(), index >= 4);
    assert.equal(reads, index + 1);
  }
  assert.equal(attached.length, 1);
  assert.match(attached[0].changes[0].id, /^[0-9a-f]{16}$/);
  assert.equal(paragraphs(attached[0])[0], 'La primera prueba pasó sin problemas.');
});

test('an unreadable title cannot leave a previous translation above a new body edit', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const base = answerFor('2612.00053');
  base.document = base.document.replace('<section', '<h1 class="ltx_title ltx_title_document">A small paper</h1><section');
  worker.hold('/resources/full-text').answer(base);
  const unit = (oldText: string, newText: string) => ({ path: 'main.tex', kind: 'prose' as const, oldText, newText });
  const units = [unit('\\title{A small paper}', '\\title{A new paper}')];
  const readerVersionUnits = () => Promise.resolve({ complete: true, units });
  const first = await plan.planReaderPassages({ ...fakeEditor(null), readerVersionUnits }, scope, FIRST, by('2612.00053'), withTemml);
  assert.equal(first?.changes[0].title?.latex, 'A new paper');
  assert.ok(first);
  units.splice(0, 1, unit('\\title{A new paper}', '\\title{\\MakeUppercase{MixedCase}}'),
    unit('The first test passed without trouble.', 'La primera prueba pasó sin problemas.'));
  const editor = { ...fakeEditor(meta, { ...meta, passages: first }), readerVersionUnits };
  assert.equal(await plan.planReaderPassages(editor, scope, FIRST, by('2612.00053', 'next'), withTemml), null);
});

test('one recovery deadline includes stalled native reads and math loading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/resources/full-text').answer(answerFor('2612.00054'));
  const stalled = new Promise<never>(() => {});
  for (const stage of ['units', 'preamble', 'math']) {
    const editor = {
      readerOriginalUnits: () => stage === 'units' ? stalled : Promise.resolve({ complete: true, sourceRevision: meta.sourceRevision,
        units: [{ kind: 'prose' as const, path: 'main.tex', oldText: 'The first test passed without trouble.', newText: 'New text.' }] }),
      readerPreambleMacros: () => stage === 'preamble' ? stalled : Promise.resolve(preamble({})),
      readerAttachPassages: () => Promise.resolve(meta),
    };
    const pending = plan.recoverReaderPassages(editor, scope, { ...meta, buildId: stage }, '2612.00054', new AbortController().signal,
      stage === 'math' ? { loadMath: () => stalled } : withTemml);
    await new Promise(setImmediate);
    t.mock.timers.tick(15_000);
    assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve, 'waiting'))]), false, stage);
  }
});

test('a preamble accepted through computed names refuses direct placement without a complete unit scan', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const arxivId = '2612.00074';
  worker.hold('/resources/full-text').answer(answerFor(arxivId));
  const unit = { path: 'main.tex', kind: 'prose' as const, oldText: 'The first test passed without trouble.', newText: 'La primera prueba pasó sin problemas.' };
  const computedPreamble: EditorPreamble = { ...preamble({}), computedNames: true };

  // Complete unit scan: allowed through planPassageUnits.
  const completeEditor = {
    ...fakeEditor(null, null, null, computedPreamble),
    readerVersionUnits: () => Promise.resolve({ complete: true, units: [unit] }),
  };
  const completeRecord = await plan.planReaderPassages(completeEditor, scope, FIRST, by(arxivId, 'ok'), withTemml);
  assert.ok(completeRecord);
  assert.deepEqual(paragraphs(completeRecord), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);

  // Incomplete unit scan (e.g. inactive draft edit or prefix conflict): must not fall back to planPassages.
  const incompleteEditor = {
    ...fakeEditor(null, null, null, computedPreamble),
    readerVersionUnits: () => Promise.resolve({ complete: false, units: [] }),
  };
  assert.equal(await plan.planReaderPassages(incompleteEditor, scope, FIRST, by(arxivId, 'incomplete'), withTemml), null);

  // Explanations skip the unit scan and preserve the refusal for computed-name preambles.
  const explanation: ReaderVersion = {
    kind: 'explanation', title: 'Note', markdown: 'Short explanation.', expectedRootFile: 'main.tex',
    insertion: { path: 'main.tex', expectedRevision: revision, oldText: 'The first test passed without trouble.', side: 'before', level: 1 },
  };
  assert.equal(await plan.planReaderPassages(completeEditor, scope, explanation, by(arxivId, 'explain'), withTemml), null);

  // Malformed computedNames flag is refused.
  const malformedEditor = {
    ...fakeEditor(null, null, null, JSON.parse(JSON.stringify({ ...preamble({}), computedNames: 'true' })) as EditorPreamble),
    readerVersionUnits: () => Promise.resolve({ complete: true, units: [unit] }),
  };
  assert.equal(await plan.planReaderPassages(malformedEditor, scope, FIRST, by(arxivId, 'malformed'), withTemml), null);
});
