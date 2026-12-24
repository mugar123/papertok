import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorBuild, EditorProject, EditorScope } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import { READER_NATIVE_PATH, applyReaderNativeVersion, serializeReaderNativeSnapshot, sha256Hex } from '../utils/reader-native-version.ts';
import { buildReaderPreview, cancelReaderLatexSyncs, openReaderSource, startBackgroundLatexPdfSync } from './reader-latex-sync.ts';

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

function syncEditor(doc: FullText, compile: () => Promise<EditorBuild> = async () => ({ success: true, log: '' })) {
  const sources: string[] = [];
  const compiled: string[] = [];
  const printed: [string, string][] = [];
  let project: EditorProject | null = null;
  const editor = {
    readerDocument: async (_: EditorScope, id?: string) => ({
      buildId: id ?? '', source: 'reader' as const, hasPdf: false, textAvailable: true, stale: false,
      builtAt: '', sourceRevision: 's1', currentSourceRevision: 's1', rootFile: READER_NATIVE_PATH,
      native: { ...doc, explicitBreaks: true },
    }),
    prepareReaderSource: async (_: EditorScope, id: string, source?: { tex: string }) => {
      if (source) {
        sources.push(source.tex);
        project = { id, source: 'version', rootFile: 'my-version.tex', files: [] };
      }
      return project;
    },
    buildReaderSource: async (_: EditorScope, id: string, background: boolean) => {
      assert.ok(background);
      compiled.push(id);
      return compile();
    },
    storeReaderPdf: async (_: EditorScope, id: string, pdf: string) => {
      printed.push([id, pdf]);
      return true;
    },
  };
  return { editor, sources, compiled, printed };
}

test('the editable LaTeX and PDF come from the complete saved translation, even without downloaded source', async () => {
  const baseDoc = sampleDoc();
  const snap = serializeReaderNativeSnapshot(baseDoc, 'Paper');
  const rev = await sha256Hex(snap.content);
  const p0 = snap.byId.get('b:0')!;
  const version: ReaderVersion = {
    kind: 'translation',
    title: 'Traducción',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: rev,
      oldText: `<<<b:0>>>\n${p0.text}`,
      newText: '<<<b:0>>>\nEl mecanismo de atención dispersa escala linealmente con la longitud ⟪M0⟫ en los bancos ⟪R0⟫.',
    }],
  };
  const applied = await applyReaderNativeVersion(baseDoc, 'Paper', version, { author: 'Claude Code', requestId: 'sync-1' });
  assert.ok(applied);

  const { editor, sources, compiled } = syncEditor(applied.doc);
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper');
  assert.deepEqual(compiled, [BUILD_ID]);
  assert.match(sources[0], /El mecanismo de atención dispersa/);
  assert.match(sources[0], /\\\(n\\\)|\$n\$/);
  assert.ok(sources[0].includes('[1]'));
  assert.ok(sources[0].includes('Second independent paragraph'));
  assert.ok(!sources[0].includes('⟪'));
  const opened = await openReaderSource(editor, scope, BUILD_ID, 'Paper');
  assert.equal(opened.rootFile, 'my-version.tex');
  assert.equal(sources.length, 1, 'reopening uses the existing file, including its manual changes');
});

test('the editable source also includes an explanation inserted in Reader', async () => {
  const baseDoc = sampleDoc();
  const snap = serializeReaderNativeSnapshot(baseDoc, 'Paper');
  const rev = await sha256Hex(snap.content);
  const p1 = snap.byId.get('b:1')!;
  const version: ReaderVersion = {
    kind: 'explanation',
    title: 'Memory intuition',
    expectedRootFile: READER_NATIVE_PATH,
    markdown: 'Memory grows **linearly**.',
    insertion: { path: READER_NATIVE_PATH, expectedRevision: rev, oldText: `<<<b:1>>>\n${p1.text}`, side: 'after', level: 2 },
  };
  const applied = await applyReaderNativeVersion(baseDoc, 'Paper', version, { author: 'Codex', requestId: 'sync-exp' });
  assert.ok(applied);

  const { editor, sources, compiled } = syncEditor(applied.doc);
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper');
  assert.deepEqual(compiled, [BUILD_ID]);
  assert.ok(sources[0].includes('\\textbf{linearly}'));
});

test('unsupported scripts and a missing TeX installation print the saved version through Electron', async () => {
  for (const paragraph of ['العربية', 'Previously edited paragraph']) {
    const doc = sampleDoc();
    doc.body = [{ t: 'p', children: [{ t: 'text', text: paragraph }, { t: 'break' }, { t: 'text', text: 'Next line' }] }];
    const { editor, printed, sources, compiled } = syncEditor(doc, async () => { throw new Error('Install MacTeX.'); });
    await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', async (saved, title) => {
      assert.equal(title, 'Paper');
      assert.deepEqual(saved.body, doc.body);
      return 'printed';
    });
    assert.ok(!sources[0].includes('⟪B'));
    assert.equal(compiled.length, paragraph === 'العربية' ? 0 : 1);
    assert.deepEqual(printed, [[BUILD_ID, 'printed']]);
  }
});

test('only one compile runs for the same version and an obsolete or signed-out job cannot attach a PDF', async () => {
  for (const leave of ['replace', 'logout']) {
    const { editor, compiled, printed } = syncEditor(sampleDoc(), async () => ({ success: false, log: 'No TeX' }));
    let started!: () => void;
    let finish!: (pdf: string) => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<string>(resolve => { finish = resolve; });
    const first = startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', () => {
      started();
      return gate;
    });
    assert.equal(startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper'), first);
    await entered;
    assert.deepEqual(compiled, [BUILD_ID]);
    if (leave === 'replace') await startBackgroundLatexPdfSync(editor, scope, 'new', 'Paper', async () => 'new PDF');
    else cancelReaderLatexSyncs();
    finish('stale PDF');
    await first;
    assert.deepEqual(printed, leave === 'replace' ? [['new', 'new PDF']] : []);
  }
});

test('a manual build during a Reader print joins that PDF and refuses a superseded preview', async () => {
  for (const stale of [false, true]) {
    const doc = sampleDoc();
    doc.body = [{ t: 'p', children: [{ t: 'text', text: '日本語の文章' }] }];
    const { editor, printed } = syncEditor(doc);
    const saved = await editor.readerDocument(scope, BUILD_ID);
    const latest = { ...saved, hasPdf: true, stale };
    const manual: string[] = [];
    let finish!: (pdf: string) => void;
    const printing = new Promise<string>(resolve => { finish = resolve; });
    const running = startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', () => printing);
    const result = buildReaderPreview({
      ...editor,
      buildReaderSource: async (_scope, id, background) => {
        assert.equal(background, false);
        manual.push(id);
        return null;
      },
      readerLatest: async owner => {
        assert.equal(owner.sourceId, BUILD_ID);
        return latest;
      },
      readerPdf: async () => ({ ...latest, pdfBase64: printed[0][1] }),
    }, scope, BUILD_ID, 'Paper');
    finish('printed formula');
    await running;
    if (stale) await assert.rejects(result, /changed/);
    else assert.equal((await result).pdfBase64, 'printed formula');
    assert.deepEqual(manual, [BUILD_ID]);
    assert.deepEqual(printed, [[BUILD_ID, 'printed formula']]);
  }
});

test('a version whose generated LaTeX exceeds the project limit still gets its complete PDF', async () => {
  const doc = sampleDoc();
  const passage = 'β'.repeat(500_000);
  doc.body = [{ t: 'p', children: [{ t: 'text', text: passage }] }];
  const { editor, sources, compiled, printed } = syncEditor(doc);
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', async saved => {
    assert.deepEqual(saved.body, doc.body);
    return 'complete PDF';
  });
  assert.equal(sources.length, 0);
  assert.equal(compiled.length, 0);
  assert.deepEqual(printed, [[BUILD_ID, 'complete PDF']]);
});

test('a failed print leaves Reader text available for a retry', async () => {
  const { editor, printed } = syncEditor(sampleDoc(), async () => ({ success: false, log: 'No TeX' }));
  await assert.rejects(startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', async () => {
    throw new Error('No paper');
  }), /No paper/);
  assert.equal(printed.length, 0);
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', async () => 'complete PDF');
  assert.deepEqual(printed, [[BUILD_ID, 'complete PDF']]);
});

const paper = { arxivId: '2612.00001', title: 'Paper', text: async () => sampleDoc() };

test('a version built with the paper’s own LaTeX is not typeset again', async () => {
  const { editor, sources, compiled, printed } = syncEditor(sampleDoc());
  const built: string[] = [];
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', undefined, {
    paper,
    editor: {
      readerTemplate: async () => ({ rootFile: 'main.tex', files: [{ path: 'main.tex', content: 'As published.' }] }),
      buildReaderTemplate: async (_scope, _id, files) => { built.push(files[0].content); return { success: true, log: '' }; },
    },
    plan: async () => ({ edits: [{ id: 'b0', file: 0, start: 0, end: 12, pieces: ['As edited'], plain: null }], missed: [], changed: 1 }),
  });
  assert.deepEqual(built, ['As edited.']);
  assert.deepEqual([sources, compiled, printed], [[], [], []]);
});

test('a paper whose LaTeX cannot be had or built gets the generated one, with no error', async () => {
  for (const readerTemplate of [async () => null, async () => { throw new Error('arXiv could not be reached.'); }]) {
    const { editor, compiled } = syncEditor(sampleDoc());
    await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', undefined, {
      paper, editor: { readerTemplate, buildReaderTemplate: async () => assert.fail('there is nothing to build') },
    });
    assert.deepEqual(compiled, [BUILD_ID]);
  }
});

test('a version that already has its project keeps it', async () => {
  const { editor, compiled } = syncEditor(sampleDoc());
  await openReaderSource(editor, scope, BUILD_ID, 'Paper');
  await startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', undefined, {
    paper, editor: { readerTemplate: async () => assert.fail('the project is not replaced'), buildReaderTemplate: async () => null },
  });
  assert.deepEqual(compiled, [BUILD_ID]);
});

test('the Editor opens without waiting for a PDF that is being printed', async () => {
  const doc = sampleDoc();
  doc.body = [{ t: 'p', children: [{ t: 'text', text: '日本語の文章' }] }];
  const { editor } = syncEditor(doc);
  let finish!: (pdf: string) => void;
  const running = startBackgroundLatexPdfSync(editor, scope, BUILD_ID, 'Paper', () => new Promise<string>(resolve => { finish = resolve; }));
  const opened = await openReaderSource(editor, scope, BUILD_ID, 'Paper');
  assert.ok(opened);
  finish('printed');
  await running;
});
