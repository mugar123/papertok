import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorBuild, EditorProject, EditorReaderBuild, EditorReaderDocument, EditorReaderPdfBuild, EditorReaderSource, EditorScope } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import { buildReaderPreview, cancelReaderPdf, dropReaderPdfs, openReaderSource, prepareReaderPdf } from './reader-latex-sync.ts';

const scope: EditorScope = { uid: 'ada', paperKey: 'paper-1' };
const BUILD_ID = 'b'.repeat(64);
Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

function sampleDoc(): FullText {
  return {
    source: 'arxiv',
    sourceUrl: 'https://arxiv.org/html/2612.00001v1',
    abstract: [],
    body: [
      {
        t: 'p',
        children: [
          { t: 'text', text: 'The proposed sparse attention mechanism scales linearly with sequence length ' },
          { t: 'math', mathml: '<math><mi>n</mi></math>', tex: 'n' },
          { t: 'text', text: ' across benchmarks ' },
          { t: 'ref', target: 'bib1', cites: true, children: [{ t: 'text', text: '[1]' }] },
          { t: 'text', text: '.' },
        ],
      },
      {
        t: 'p',
        children: [{ t: 'text', text: 'Second independent paragraph describing memory footprint in full detail.' }],
      },
    ],
    references: [{ id: 'bib1', label: '1', authors: ['A. Author'], text: 'Ref' }],
    notes: [],
    conversionErrors: 0,
  };
}

type Answer = EditorReaderPdfBuild | (() => Promise<EditorReaderPdfBuild>);
const failed = (reason: Extract<EditorReaderPdfBuild, { status: 'failed' }>['reason'], detail?: string): EditorReaderPdfBuild =>
  ({ status: 'failed', reason, ...(detail ? { detail } : {}) });

const meta = (id: string): EditorReaderBuild => ({
  buildId: id, source: 'reader', hasPdf: false, textAvailable: true, stale: false,
  builtAt: '', sourceRevision: 's1', currentSourceRevision: 's1', rootFile: 'my-version.tex',
});

/** The Mac app's side: `answers` are the compiler's, in order, and `text` what the saved version holds. */
function pdfEditor(doc: FullText, answers: Answer[], text: (id: string) => EditorReaderDocument | null = id => ({ ...meta(id), native: { ...doc, explicitBreaks: true } })) {
  const sources: string[] = [];
  const pictures: EditorReaderSource['figures'][] = [];
  const reads: string[] = [];
  const compiled: { id: string; requestId: string }[] = [];
  const stored: [string, string][] = [];
  const cancelled: string[] = [];
  const saved = { current: true };
  let project: EditorProject | null = null;
  const editor = {
    readerDocument: async (_: EditorScope, id = '') => { reads.push(id); return text(id); },
    prepareReaderSource: async (_: EditorScope, id: string, source?: EditorReaderSource) => {
      if (source) {
        sources.push(source.tex);
        pictures.push(source.figures);
        project = { id, source: 'version', rootFile: 'my-version.tex', files: [] };
      }
      return project;
    },
    buildReaderPdf: async (_: EditorScope, id: string, requestId: string) => {
      compiled.push({ id, requestId });
      const answer = answers.shift();
      assert.ok(answer, 'no further compile was expected');
      return typeof answer === 'function' ? answer() : answer;
    },
    storeReaderPdf: async (_: EditorScope, id: string, pdf: string) => {
      if (saved.current) stored.push([id, pdf]);
      return saved.current;
    },
    cancelReaderPublication: async (_: EditorScope, requestId: string) => { cancelled.push(requestId); },
  };
  return { editor, sources, pictures, reads, compiled, stored, cancelled, saved };
}

const unexpectedPrint = async () => assert.fail('the version was not to be printed');
/** Lets every step that is ready to run do so. */
const settle = () => new Promise(resolve => { setTimeout(resolve, 0); });
const gate = <T>() => {
  let open: (value: T) => void = () => {};
  const promise = new Promise<T>(resolve => { open = resolve; });
  return { promise, open };
};

test('a version with its source on disk is compiled from it', async () => {
  const { editor, sources, compiled, stored } = pdfEditor(sampleDoc(), [{ status: 'attached' }]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'attached' });
  assert.deepEqual(compiled.map(({ id }) => id), [BUILD_ID]);
  assert.deepEqual([sources, stored], [[], []]);
});

test('an older version with no source on disk gets it from its complete saved text, then compiles', async () => {
  const doc = sampleDoc();
  doc.body[0] = { t: 'p', children: [
    { t: 'text', text: 'El mecanismo de atención dispersa escala linealmente con la longitud ' },
    { t: 'math', mathml: '<math><mi>n</mi></math>', tex: 'n' },
    { t: 'text', text: ' en los bancos ' },
    { t: 'ref', target: 'bib1', cites: true, children: [{ t: 'text', text: '[1]' }] },
    { t: 'text', text: '.' },
  ] };
  doc.body.push(
    { t: 'heading', level: 3, children: [{ t: 'text', text: 'Memory intuition' }] },
    { t: 'p', children: [{ t: 'text', text: 'Memory grows ' }, { t: 'strong', children: [{ t: 'text', text: 'linearly' }] }, { t: 'text', text: '.' }] },
  );
  const { editor, sources, compiled } = pdfEditor(doc, [failed('no_source'), { status: 'attached' }]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'attached' });
  assert.deepEqual(compiled.map(({ id }) => id), [BUILD_ID, BUILD_ID]);
  assert.equal(sources.length, 1);
  assert.match(sources[0], /El mecanismo de atención dispersa/);
  assert.match(sources[0], /\\\(n\\\)|\$n\$/);
  assert.ok(sources[0].includes('[1]'));
  assert.ok(sources[0].includes('Second independent paragraph'));
  assert.ok(sources[0].includes('\\textbf{linearly}'));
  const opened = await openReaderSource(editor, scope, BUILD_ID, 'Paper');
  assert.equal(opened.rootFile, 'my-version.tex');
  assert.equal(sources.length, 1, 'reopening uses the existing file, including its manual changes');
});

test('the figures an older version shows from the web go with its source, to be downloaded', async () => {
  const doc = sampleDoc();
  doc.body.push({ t: 'figure', images: [{ src: 'https://example.org/article/g1.jpg' }], caption: [{ t: 'text', text: 'The field.' }] });
  const downloads = [{ path: 'figure-1', url: 'https://example.org/article/g1.jpg' }];
  const opened = pdfEditor(doc, []);
  await openReaderSource(opened.editor, scope, BUILD_ID, 'Paper');
  const compiled = pdfEditor(doc, [failed('no_source'), { status: 'attached' }]);
  assert.deepEqual(await prepareReaderPdf(compiled.editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'attached' });
  for (const { sources, pictures } of [opened, compiled]) {
    assert.deepEqual(pictures, [downloads]);
    assert.match(sources[0], /\\includegraphics\[[^\]]*\]\{figure-1\}/);
    assert.equal(sources[0].includes('g1.jpg'), false, 'the picture, not its address');
  }
});

test('a version with a formula that has no LaTeX gets no source: it is read and refused once, and its PDF is printed', async () => {
  const doc = sampleDoc();
  doc.body.push({ t: 'equation', tex: '\\mathscr{L}(x)' });
  const id = 'e'.repeat(64);
  const { editor, sources, reads, compiled, stored } = pdfEditor(doc, []);
  for (let turn = 0; turn < 2; turn++) await assert.rejects(openReaderSource(editor, scope, id, 'Paper'), /formulas PaperTok cannot write as LaTeX/);
  assert.deepEqual(reads, [id]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, id, 'Paper', async () => 'printed'), { status: 'attached' });
  assert.deepEqual([sources, compiled, stored], [[], [], [[id, 'printed']]]);
});

const OFFLINE = 'The image host could not be resolved. The LaTeX of this version needs its figures. Check your connection and try again.';
/** The Mac app while a version's figures cannot be downloaded for now, until `online`. */
function offlineEditor(doc: FullText, answers: Answer[]) {
  const mac = pdfEditor(doc, answers);
  const network = { online: false };
  const prepareReaderSource = async (owner: EditorScope, id: string, source?: EditorReaderSource) => {
    if (source && !network.online) throw new Error(OFFLINE);
    return mac.editor.prepareReaderSource(owner, id, source);
  };
  return { ...mac, network, editor: { ...mac.editor, prepareReaderSource } };
}
const withWebFigure = () => {
  const doc = sampleDoc();
  doc.body.push({ t: 'figure', images: [{ src: 'https://example.org/article/g1.jpg' }], caption: [{ t: 'text', text: 'The field.' }] });
  return doc;
};

test('a version whose figures cannot be downloaded for now is refused with why, and opens on the next try', async () => {
  const { editor, network, sources } = offlineEditor(withWebFigure(), []);
  for (let turn = 0; turn < 2; turn++) await assert.rejects(openReaderSource(editor, scope, BUILD_ID, 'Paper'), { message: OFFLINE });
  network.online = true;
  assert.equal((await openReaderSource(editor, scope, BUILD_ID, 'Paper')).id, BUILD_ID);
  assert.equal(sources.length, 1);
});

test('a PDF whose figures cannot be downloaded for now is not printed without them: it fails with why, and the next try compiles it', async () => {
  const { editor, network, stored, compiled } = offlineEditor(withWebFigure(), [failed('no_source'), failed('no_source'), { status: 'attached' }]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'failed', message: OFFLINE });
  assert.equal(compiled.length, 1);
  network.online = true;
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'attached' });
  assert.equal(compiled.length, 3);
  assert.deepEqual(stored, []);
});

test('a version with no figure on the web is still printed when its source cannot be prepared', async () => {
  const { editor, stored } = offlineEditor(sampleDoc(), [failed('no_source')]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async () => 'printed'), { status: 'attached' });
  assert.deepEqual(stored, [[BUILD_ID, 'printed']]);
});

test('a version LaTeX cannot build is printed from its saved text', async () => {
  for (const answers of [
    [failed('no_tex')], [failed('build_failed', '! Undefined control sequence.')], [failed('stale_source')],
    [failed('no_source'), failed('no_source')], [failed('no_source'), failed('build_failed')],
    [async () => { throw new Error('The compiler could not start.'); }],
  ] satisfies Answer[][]) {
    const doc = sampleDoc();
    const { editor, stored } = pdfEditor(doc, answers);
    const outcome = await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async (saved, title) => {
      assert.equal(title, 'Paper');
      assert.deepEqual(saved.body, doc.body);
      return 'printed';
    });
    assert.deepEqual(outcome, { status: 'attached' });
    assert.deepEqual(stored, [[BUILD_ID, 'printed']]);
    assert.equal(answers.length, 0);
  }
});

test('text the generated LaTeX would lose, or that is too large for it, is printed without compiling', async () => {
  for (const passage of ['العربية', 'β'.repeat(500_000)]) {
    const doc = sampleDoc();
    doc.body = [{ t: 'p', children: [{ t: 'text', text: passage }] }];
    const { editor, sources, compiled, stored } = pdfEditor(doc, []);
    await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async saved => {
      assert.deepEqual(saved.body, doc.body);
      return 'printed';
    });
    assert.deepEqual([sources, compiled, stored], [[], [], [[BUILD_ID, 'printed']]]);
  }
});

test('a converted version is printed with its own text when LaTeX cannot build it', async () => {
  const { editor, sources, stored } = pdfEditor(sampleDoc(), [failed('no_tex')], id => ({
    ...meta(id), assetBase: `/reader-assets/${'0'.repeat(32)}/${id}/`,
    fullText: { abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Converted paragraph.' }] }], references: [], notes: [] },
  }));
  const outcome = await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async saved => {
    assert.deepEqual(saved.body[0], { t: 'p', children: [{ t: 'text', text: 'Converted paragraph.' }] });
    return 'printed';
  });
  assert.deepEqual(outcome, { status: 'attached' });
  assert.deepEqual([sources, stored], [[], [[BUILD_ID, 'printed']]]);
});

test('when the print fails too, the reason is the one that stopped LaTeX', async () => {
  const reasons: [EditorReaderPdfBuild, string][] = [
    [failed('no_tex'), 'No LaTeX installation was found on this Mac. Install one, then try again.'],
    [failed('stale_source'), 'The LaTeX of this version changed after it was saved. Build it in Editor.'],
    [failed('build_failed'), 'LaTeX could not build this version.'],
    [failed('build_failed', './my-version.tex:12: Undefined control sequence. l.12 \\foo'), 'LaTeX stopped at my-version.tex, line 12: Undefined control sequence.'],
    [failed('build_failed', '! LaTeX Error: Something went wrong'), 'LaTeX stopped at an error: Something went wrong.'],
  ];
  for (const [answer, message] of reasons) {
    const { editor, stored } = pdfEditor(sampleDoc(), [answer]);
    const outcome = await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async () => { throw new Error('No paper'); });
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.status === 'failed' && outcome.message, message);
    assert.deepEqual(stored, []);
  }
  const { editor, stored } = pdfEditor(sampleDoc(), [failed('no_tex')]);
  await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async () => 'complete PDF');
  assert.deepEqual(stored, [[BUILD_ID, 'complete PDF']], 'a failed attempt leaves the version free for another');
});

test('a version replaced while it was printed is not reported as having a PDF', async () => {
  const { editor, saved } = pdfEditor(sampleDoc(), [failed('no_tex')]);
  saved.current = false;
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', async () => 'printed'), {
    status: 'failed', message: 'This version changed while its PDF was being prepared. Reopen the paper, then try again.',
  });
});

test('a second request joins the job under way', async () => {
  const compiling = gate<EditorReaderPdfBuild>();
  const { editor, compiled } = pdfEditor(sampleDoc(), [() => compiling.promise]);
  const first = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
  await settle();
  const second = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
  compiling.open({ status: 'attached' });
  assert.deepEqual(await Promise.all([first, second]), [{ status: 'attached' }, { status: 'attached' }]);
  assert.equal(compiled.length, 1);
});

test('Cancel answers at once, stops the compiler and prints nothing', async () => {
  const compiling = gate<EditorReaderPdfBuild>();
  const { editor, compiled, cancelled, stored } = pdfEditor(sampleDoc(), [() => compiling.promise, { status: 'attached' }]);
  const job = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
  await settle();
  assert.equal(cancelReaderPdf(scope, 'another version'), false);
  assert.deepEqual(cancelled, []);
  assert.equal(cancelReaderPdf(scope, BUILD_ID), true);
  assert.deepEqual(await job, { status: 'cancelled' }, 'without waiting for the compiler');
  assert.deepEqual(cancelled, [compiled[0].requestId]);
  const again = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
  // The answer to the first request arrives during the second one.
  compiling.open(failed('build_failed'));
  assert.deepEqual(await again, { status: 'attached' });
  assert.notEqual(compiled[1].requestId, compiled[0].requestId);
  assert.deepEqual(stored, []);
});

test('a compile the Mac app reports as cancelled is not printed', async () => {
  const { editor, stored } = pdfEditor(sampleDoc(), [failed('cancelled')]);
  assert.deepEqual(await prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint), { status: 'cancelled' });
  assert.deepEqual(stored, []);
});

test('another version of the paper, or signing out, ends the job without attaching its print', async () => {
  for (const leave of ['replace', 'sign out']) {
    const { editor, stored } = pdfEditor(sampleDoc(), [failed('no_tex'), failed('no_tex')]);
    const printing = gate<string>();
    const entered = gate<void>();
    const first = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', () => { entered.open(); return printing.promise; });
    await entered.promise;
    if (leave === 'replace') await prepareReaderPdf(editor, scope, 'new', 'Paper', async () => 'new PDF');
    else dropReaderPdfs();
    // Only signing out counts as a stop; a job that lost its place says when the other one ended.
    const outcome = await first;
    assert.equal(outcome.status, leave === 'replace' ? 'replaced' : 'cancelled');
    if (outcome.status === 'replaced') assert.deepEqual(await outcome.by, { status: 'attached' });
    printing.open('stale PDF');
    await settle();
    assert.deepEqual(stored, leave === 'replace' ? [['new', 'new PDF']] : []);
  }
});

test('two papers prepare their PDFs independently', async () => {
  const compiling = gate<EditorReaderPdfBuild>();
  const { editor, cancelled } = pdfEditor(sampleDoc(), [() => compiling.promise, { status: 'attached' }]);
  const first = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
  await settle();
  assert.deepEqual(await prepareReaderPdf(editor, { ...scope, paperKey: 'paper-2' }, 'other', 'Paper', unexpectedPrint), { status: 'attached' });
  compiling.open({ status: 'attached' });
  assert.deepEqual(await first, { status: 'attached' });
  assert.deepEqual(cancelled, []);
});

/** The Editor's Build over a version's project, `own` being what the project's own build answers. */
function previewEditor(mac: ReturnType<typeof pdfEditor>['editor'], own: EditorBuild | null, latest: EditorReaderBuild) {
  return {
    ...mac,
    buildReaderSource: async () => own,
    readerLatest: async (owner: EditorScope) => {
      assert.equal(owner.sourceId, BUILD_ID);
      return latest;
    },
    readerPdf: async () => ({ ...latest, pdfBase64: 'saved PDF' }),
  };
}

test('the Editor builds a changed project itself', async () => {
  const { editor, compiled } = pdfEditor(sampleDoc(), []);
  const own = { success: true, log: 'own build', pdfBase64: 'own PDF' };
  assert.equal(await buildReaderPreview(previewEditor(editor, own, meta(BUILD_ID)), scope, BUILD_ID, 'Paper'), own);
  assert.deepEqual(compiled, []);
});

test('the Editor joins the PDF Reader is preparing and refuses a superseded one', async () => {
  for (const stale of [false, true]) {
    const compiling = gate<EditorReaderPdfBuild>();
    const { editor, compiled } = pdfEditor(sampleDoc(), [() => compiling.promise]);
    const reader = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', unexpectedPrint);
    const preview = buildReaderPreview(previewEditor(editor, null, { ...meta(BUILD_ID), hasPdf: true, stale }), scope, BUILD_ID, 'Paper');
    await settle();
    compiling.open({ status: 'attached' });
    await reader;
    if (stale) await assert.rejects(preview, /changed/);
    else assert.equal((await preview).pdfBase64, 'saved PDF');
    assert.equal(compiled.length, 1);
  }
});

test('the Editor tells a cancel in Reader from a PDF that gave way to another version’s', async () => {
  for (const [leave, said] of [
    [(editor: ReturnType<typeof pdfEditor>['editor']) => { void prepareReaderPdf(editor, scope, 'new', 'Paper', unexpectedPrint); }, /preparing the PDF of another version/],
    [() => { cancelReaderPdf(scope, BUILD_ID); }, /cancelled in Reader/],
  ] as const) {
    const { editor } = pdfEditor(sampleDoc(), [() => new Promise(() => {}), { status: 'attached' }]);
    const preview = buildReaderPreview(previewEditor(editor, null, meta(BUILD_ID)), scope, BUILD_ID, 'Paper');
    const refused = assert.rejects(preview, said);
    await settle();
    leave(editor);
    await refused;
    await settle();
  }
});

test('the Editor shows what stopped LaTeX in its log, and says any other reason', async () => {
  const doc = sampleDoc();
  // A document with no body cannot be printed either.
  const text = (id: string): EditorReaderDocument => ({ ...meta(id), assetBase: '', fullText: { ...doc, body: [] } });
  const tex = pdfEditor(doc, [failed('build_failed', '! Undefined control sequence. l.3 \\foo')], text);
  assert.deepEqual(await buildReaderPreview(previewEditor(tex.editor, null, meta(BUILD_ID)), scope, BUILD_ID, 'Paper'), {
    success: false, log: '! Undefined control sequence.\nl.3 \\foo',
  });
  const none = pdfEditor(doc, [failed('no_tex')], text);
  await assert.rejects(buildReaderPreview(previewEditor(none.editor, null, meta(BUILD_ID)), scope, BUILD_ID, 'Paper'), /No LaTeX installation/);
});

test('the Editor opens a version without waiting for a PDF that is being prepared', async () => {
  const printing = gate<string>();
  const { editor } = pdfEditor(sampleDoc(), [failed('no_tex')]);
  const running = prepareReaderPdf(editor, scope, BUILD_ID, 'Paper', () => printing.promise);
  assert.ok(await openReaderSource(editor, scope, BUILD_ID, 'Paper'));
  printing.open('printed');
  assert.deepEqual(await running, { status: 'attached' });
});
