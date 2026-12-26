import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorReaderNativePublication, EditorReaderPreflight, EditorReaderPublication, EditorReaderPublished, EditorScope } from '../models/latex-editor.ts';
import type { FullText } from '../utils/full-text.ts';
import type { ReaderVersion } from '../utils/reader-version.ts';
import type { ReaderPassages } from '../utils/reader-passages.ts';
import { READER_NATIVE_PATH, serializeReaderNativeSnapshot, sha256Hex } from '../utils/reader-native-version.ts';
import { addReaderVersion, canAddReaderVersion, clearReaderNativeBases, pdfPassages, publishPlannedVersion, publishReaderNativeVersion, rememberReaderNativeBase } from './reader-version-publish.ts';
import { ReaderPublicationError } from './latex-editor.ts';
import { parseReaderBuild } from '../components/editor/editor-reader-document.ts';

Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });

const scope: EditorScope = { uid: 'ada', paperKey: 'YXJ4aXY6MTcwNi4wMzc2Mg' };
const revision = 'a'.repeat(64);
const options = { author: 'Codex', requestId: 'chat:reply' };
const built: EditorReaderPublished = { composed: false, buildId: 'b'.repeat(64), builtAt: '', sourceRevision: 'current', currentSourceRevision: 'current', rootFile: 'main.tex', source: 'arxiv', stale: false, textAvailable: true };

function fakeEditor(result: EditorReaderPublished | Error = built) {
  const calls: { scope: EditorScope; publication: EditorReaderPublication }[] = [];
  return {
    calls,
    readerDocument: () => Promise.resolve(null),
    publishReaderVersion: (received: EditorScope, publication: EditorReaderPublication) => {
      calls.push({ scope: received, publication });
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
}

test('paragraph, section and whole-paper translations publish exact replacements instead of appending the chat', async () => {
  for (const edits of [
    [{ path: 'main.tex', expectedRevision: revision, oldText: 'A measured value $x$ with \\cite{source}.', newText: 'Un valor medido $x$ con \\cite{source}.' }],
    [{ path: 'results.tex', expectedRevision: revision, oldText: '\\section{Results}\\label{b}\nResults for experiment B.', newText: '\\section{Resultados}\\label{b}\nResultados del experimento B.' }],
    [
      { path: 'intro.tex', expectedRevision: revision, oldText: 'Introduction prose.', newText: 'Texto introductorio.' },
      { path: 'results.tex', expectedRevision: revision, oldText: 'Results prose.', newText: 'Texto de resultados.' },
      { path: 'discussion.tex', expectedRevision: revision, oldText: 'Discussion prose.', newText: 'Texto de discusión.' },
    ],
  ]) {
    const editor = fakeEditor();
    const version: ReaderVersion = { kind: 'translation', title: 'Spanish version', markdown: 'Readable chat translation.', expectedRootFile: 'main.tex', edits };
    assert.deepEqual(await addReaderVersion(editor, scope, version, options), { buildId: built.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
    assert.deepEqual(editor.calls, [{ scope, publication: { requestId: options.requestId, expectedRootFile: 'main.tex', edits } }]);
  }
});

test('an explanation uses its exact anchor in the selected file and preserves that anchor', async () => {
  const editor = fakeEditor();
  const version: ReaderVersion = { kind: 'explanation', title: 'The result', section: '2.1 Results', markdown: 'It works **well**.', expectedRootFile: 'main.tex', insertion: { path: 'experiment-b.tex', expectedRevision: revision, oldText: '\\section{Results}\\label{exp-b}', side: 'after', level: 1 } };
  await addReaderVersion(editor, scope, version, options);
  const [edit] = editor.calls[0].publication.edits;
  assert.equal(edit.path, 'experiment-b.tex');
  assert.equal(edit.oldText, '\\section{Results}\\label{exp-b}');
  assert.equal(edit.expectedRevision, revision);
  assert.ok(edit.newText.startsWith(`${edit.oldText}\n\n% PaperTok:`));
  assert.ok(edit.newText.includes('It works \\textbf{well}.'));
  assert.ok(edit.newText.includes('Written by Codex in PaperTok. This text is not part of the published paper.'));
});

test('a publication failure retries the same native transaction without issuing frontend writes or rollback', async () => {
  const editor = fakeEditor(new Error('The Reader conversion failed.'));
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewritten result', markdown: 'Text.', expectedRootFile: 'main.tex', edits: [{ path: 'main.tex', expectedRevision: revision, oldText: 'Old.', newText: 'New.' }] };
  await assert.rejects(addReaderVersion(editor, scope, version, options), /Reader conversion failed/);
  await assert.rejects(addReaderVersion(editor, scope, version, options), /Reader conversion failed/);
  assert.equal(editor.calls.length, 2);
  assert.deepEqual(editor.calls[0], editor.calls[1]);
});

// A record as `planReaderPassages` returns it; its fields are the Mac app's to check.
const passages: ReaderPassages = {
  base: { format: 'latexml', source: 'arxiv', url: 'https://arxiv.org/html/1706.03762v7', document: '<html><body><article class="ltx_document"><section class="ltx_section"><p class="ltx_p">Start.</p><p class="ltx_p">Old.</p><p class="ltx_p">End.</p></section></article></body></html>' },
  changes: [{ id: '0123456789abcdef', operations: [{ from: 1, to: 1, head: 0, tail: 0, latex: 'Nuevo.', citations: {}, labels: {}, was: { letters: 3, start: 'old', end: 'old' }, shown: { letters: 5, start: 'nuevo', end: 'nuevo' } }] }],
};
const rewrite: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'Nuevo.', expectedRootFile: 'main.tex', edits: [{ path: 'main.tex', expectedRevision: revision, oldText: 'Old.', newText: 'Nuevo.' }] };

test('a version with passages publishes them with its edits', async () => {
  const editor = fakeEditor();
  assert.deepEqual(await addReaderVersion(editor, scope, rewrite, options, passages), { buildId: built.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
  assert.deepEqual(editor.calls, [{ scope, publication: { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits, passages } }]);
});

test('a version whose passages could not be planned publishes as before', async () => {
  for (const planned of [null, undefined]) {
    const editor = fakeEditor();
    await addReaderVersion(editor, scope, rewrite, options, planned);
    assert.deepEqual(editor.calls, [{ scope, publication: { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits } }]);
    assert.equal('passages' in editor.calls[0].publication, false);
  }
});

test('passages the Mac app refuses are left out and the version is published as before', async () => {
  // Refused by the Mac app's check of the record, before anything is written.
  const refusal = new ReaderPublicationError({ code: 'passages_refused', message: 'A Reader version holds at most 64 accepted changes.' });
  const calls: EditorReaderPublication[] = [];
  const editor = {
    readerDocument: () => Promise.resolve(null),
    publishReaderVersion: (_scope: EditorScope, publication: EditorReaderPublication) => {
      calls.push(publication);
      return calls.length === 1 ? Promise.reject(refusal) : Promise.resolve({ ...built, textAvailable: false, pdfOnly: true });
    },
  };
  assert.deepEqual(await addReaderVersion(editor, scope, rewrite, options, passages), { buildId: built.buildId, pdfOnly: true, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
  assert.deepEqual(calls, [
    { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits, passages },
    { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits },
  ]);
});

test('a version with passages that fails for another reason is not published again', async () => {
  for (const failure of [
    new ReaderPublicationError({ code: 'other', message: 'The PDF build could not run.' }),
    new ReaderPublicationError({ code: 'cancelled', message: 'Adding this version was cancelled. My version is unchanged.' }),
    new ReaderPublicationError({ code: 'build_failed', message: 'The version did not compile.', detail: '! Undefined control sequence.' }),
    // A record of a shape the Mac app does not take is a bug to see, not a version to publish otherwise.
    new Error('invalid args `passages` for command `editor_publish_reader_version`'),
    new Error('The editor account changed. Reopen this paper.'),
  ]) {
    const editor = fakeEditor(failure);
    await assert.rejects(addReaderVersion(editor, scope, rewrite, options, passages), failure);
    assert.equal(editor.calls.length, 1, failure.message);
  }
});

test('a version without passages that fails is not published again', async () => {
  for (const failure of [
    new ReaderPublicationError({ code: 'passages_refused', message: 'Refused.' }),
    new ReaderPublicationError({ code: 'other', message: 'This Reader request was already used for a different version.' }),
    new Error('The editor account changed. Reopen this paper.'),
  ]) {
    const editor = fakeEditor(failure);
    await assert.rejects(addReaderVersion(editor, scope, rewrite, options), failure);
    assert.equal(editor.calls.length, 1, failure.message);
  }
});

test('an obsolete or unreadable build is never announced as a published Reader version', async () => {
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'New.', expectedRootFile: 'main.tex', edits: [] };
  for (const result of [{ ...built, stale: true }, { ...built, stale: true, textAvailable: false }, { ...built, readerError: 'Malformed conversion' }]) {
    await assert.rejects(addReaderVersion(fakeEditor(result), scope, version, options), (error: unknown) => error instanceof ReaderPublicationError && error.code === 'conflict' && /could not be published/.test(error.message));
  }
});

test('a published version without Reader text is not a conflict', async () => {
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'New.', expectedRootFile: 'main.tex', edits: [] };
  const pdfOnly = { ...built, textAvailable: false, pdfOnly: true, readerError: 'TeX4ht could not convert revtex4-2.cls.' };
  assert.deepEqual(await addReaderVersion(fakeEditor(pdfOnly), scope, version, options), { buildId: built.buildId, pdfOnly: true, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
});

test('a version that leaves highlights out says how many, and an older Mac app’s answer counts none', async () => {
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'New.', expectedRootFile: 'main.tex', edits: [] };
  assert.deepEqual(await addReaderVersion(fakeEditor({ ...built, unplacedAnnotations: 2 }), scope, version, options), { buildId: built.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 2 });
  assert.equal((await addReaderVersion(fakeEditor({ ...built, unplacedAnnotations: 0 }), scope, version, options)).unplacedAnnotations, 0);
  assert.equal((await addReaderVersion(fakeEditor(built), scope, version, options)).unplacedAnnotations, 0, 'an older Mac app does not send the count');
});

test('an old or damaged build without Reader text is a conflict, not a PDF-only version', async () => {
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'New.', expectedRootFile: 'main.tex', edits: [] };
  // Only the Mac app says a build is PDF only; a record without text that it does not call so cannot be shown.
  for (const result of [
    { ...built, textAvailable: false, readerError: 'TeX4ht could not convert revtex4-2.cls.' },
    { ...built, textAvailable: false, pdfOnly: false, readerError: 'TeX4ht could not convert revtex4-2.cls.' },
    { ...built, textAvailable: false, pdfOnly: false },
  ]) {
    await assert.rejects(addReaderVersion(fakeEditor(result), scope, version, options), (error: unknown) => error instanceof ReaderPublicationError && error.code === 'conflict');
  }
});

test('an older native answer without textAvailable is a version with text', async () => {
  const version: ReaderVersion = { kind: 'rewrite', title: 'Rewrite', markdown: 'New.', expectedRootFile: 'main.tex', edits: [] };
  // As an older Mac app answers: its build metadata does not say whether text is available.
  const older: EditorReaderPublished = JSON.parse(JSON.stringify({ ...built, textAvailable: undefined }));
  assert.deepEqual(await addReaderVersion(fakeEditor(older), scope, version, options), { buildId: built.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
  await assert.rejects(addReaderVersion(fakeEditor({ ...older, readerError: 'Malformed conversion' }), scope, version, options), (error: unknown) => error instanceof ReaderPublicationError && error.code === 'conflict');
});

const convertible = (): Promise<EditorReaderPreflight> => Promise.resolve({ sourceRevision: revision, convertible: true });

test('availability checks do not import a project or mutate source', async () => {
  assert.deepEqual(await canAddReaderVersion({ sourceState: () => Promise.resolve(null), readerPreflight: convertible }, scope, '1706.03762'), { canAdd: true });
  assert.deepEqual(await canAddReaderVersion({ sourceState: () => Promise.resolve(null), readerPreflight: convertible }, scope), { canAdd: false, reason: 'no_source' });
  assert.deepEqual(await canAddReaderVersion({ sourceState: () => Promise.resolve({ rootFile: 'main.tex', revision }), readerPreflight: convertible }, scope), { canAdd: true });
});

test('a paper whose template cannot convert can be added as a PDF', async () => {
  const asked: EditorScope[] = [];
  const editor = {
    sourceState: () => Promise.resolve(null),
    readerPreflight: (received: EditorScope): Promise<EditorReaderPreflight> => {
      asked.push(received);
      return Promise.resolve({ sourceRevision: revision, convertible: false, reason: 'template_unsupported', detail: 'revtex4-2.cls' });
    },
  };
  assert.deepEqual(await canAddReaderVersion(editor, scope, '1706.03762'), { canAdd: true, pdfOnly: true });
  assert.deepEqual(asked, [scope]);
});

test('a refusal for source or build reasons still cannot be added', async () => {
  for (const preflight of [
    { sourceRevision: revision, convertible: false, reason: 'source_unsupported', detail: 'The source uses \\input from a URL.' },
    { sourceRevision: revision, convertible: false, reason: 'paper_does_not_build', detail: '! Undefined control sequence. l.12 \\foo' },
  ] satisfies EditorReaderPreflight[]) {
    const editor = { sourceState: () => Promise.resolve(null), readerPreflight: () => Promise.resolve(preflight) };
    // What LaTeX or the source analysis said comes with the reason, for the card to show.
    assert.deepEqual(await canAddReaderVersion(editor, scope, '1706.03762'), { canAdd: false, reason: preflight.reason, detail: preflight.detail });
  }
});

test('an offer asked again reads only a remembered verdict, and is asked at once without one', async () => {
  const asked: boolean[] = [];
  const editor = (answer: EditorReaderPreflight | null) => ({
    sourceState: () => Promise.resolve(null),
    readerPreflight: (_scope: EditorScope, cachedOnly: boolean) => { asked.push(cachedOnly); return Promise.resolve(answer); },
  });
  assert.deepEqual(await canAddReaderVersion(editor(null), scope, '1706.03762', true), { canAdd: true });
  assert.deepEqual(await canAddReaderVersion(editor({ sourceRevision: revision, convertible: false, reason: 'source_unsupported' }), scope, '1706.03762', true), { canAdd: false, reason: 'source_unsupported' });
  // A first offer may start the check, and waits for it.
  assert.deepEqual(await canAddReaderVersion(editor({ sourceRevision: revision, convertible: true }), scope, '1706.03762'), { canAdd: true });
  assert.deepEqual(asked, [true, true, false]);
});

test('a refusal without a known reason does not block the offer', async () => {
  // As the Mac app's answer arrives: a newer one may name a reason this app does not know.
  for (const answer of ['{"sourceRevision":"r1","convertible":false}', '{"sourceRevision":"r1","convertible":false,"reason":"needs_newer_tex"}']) {
    const preflight: EditorReaderPreflight = JSON.parse(answer);
    const editor = { sourceState: () => Promise.resolve(null), readerPreflight: () => Promise.resolve(preflight) };
    assert.deepEqual(await canAddReaderVersion(editor, scope, '1706.03762'), { canAdd: true }, answer);
  }
});

test('a preflight that fails or takes more than 5 s does not block the offer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failing = { sourceState: () => Promise.resolve(null), readerPreflight: () => Promise.reject(new Error('The bibliography could not be read.')) };
  assert.deepEqual(await canAddReaderVersion(failing, scope, '1706.03762'), { canAdd: true });

  // Still checking after 5 s: the offer is asked, and the check's later refusal is handled, not thrown.
  let refuse: (reason: Error) => void = () => {};
  const slow = { sourceState: () => Promise.resolve(null), readerPreflight: () => new Promise<EditorReaderPreflight>((_, reject) => { refuse = reject; }) };
  let answer: unknown = null;
  const checked = canAddReaderVersion(slow, scope, '1706.03762').then((availability) => { answer = availability; });
  await new Promise(setImmediate);
  t.mock.timers.tick(4_999);
  await new Promise(setImmediate);
  assert.equal(answer, null, 'it waits for the check up to 5 s');
  t.mock.timers.tick(1);
  await checked;
  assert.deepEqual(answer, { canAdd: true });
  refuse(new Error('The conversion check stopped.'));
  await new Promise(setImmediate);
});

const partial: ReaderPassages = {
  ...passages,
  changes: [{ id: 'fedcba9876543210', operations: [{
    from: 2, to: 2, head: 0, tail: 0, citations: {}, labels: {}, was: { letters: 3, start: 'end', end: 'end' },
    shown: { letters: 0, start: '', end: '' }, pdfOnly: { passages: 2 },
  }] }],
};

function plannedEditor(verdict: EditorReaderPreflight | null, pdfOnly = false, composed = true, saved: ReaderPassages | null = partial) {
  const attached: unknown[] = [];
  const checks: boolean[] = [];
  return {
    ...fakeEditor({ ...built, composed, pdfOnly, textAvailable: !pdfOnly, unplacedAnnotations: 1 }),
    attached, checks,
    readerDocument: () => Promise.resolve(saved && { ...built, passages: saved }),
    sourceState: () => Promise.resolve({ rootFile: 'main.tex', revision }),
    readerPreflight: (_scope: EditorScope, cachedOnly: boolean) => { checks.push(cachedOnly); return Promise.resolve(verdict); },
    readerAttachPassages: (...args: [EditorScope, string, string, ReaderPassages]) => {
      attached.push(args);
      return Promise.resolve(built);
    },
  };
}

test('complete plans and partial plans for unsupported templates go straight to publication', async () => {
  for (const plan of [passages, partial]) {
    const editor = plannedEditor({ sourceRevision: revision, convertible: false, reason: 'template_unsupported' }, false, true, plan);
    const result = await publishPlannedVersion(editor, scope, rewrite, options, plan);
    assert.equal(editor.calls[0].publication.passages, plan);
    assert.equal('passagesFallback' in editor.calls[0].publication, false);
    assert.equal(result.pdfOnlyPassages, plan === partial ? 2 : 0);
    assert.deepEqual(editor.checks, plan === partial ? [true] : []);
    assert.deepEqual(editor.attached, []);
  }
});

test('a convertible or unchecked template gets a chance to produce complete text before any markers', async () => {
  for (const verdict of [null, await convertible()]) {
    for (const [pdfOnly, composed] of [[false, false], [false, true], [true, true]]) {
      const editor = plannedEditor(verdict, pdfOnly, composed);
      const result = await publishPlannedVersion(editor, scope, rewrite, options, partial);
      assert.equal(editor.calls.length, 1);
      assert.deepEqual(editor.calls[0].publication, { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits, passages: partial, passagesFallback: true });
      assert.deepEqual(editor.checks, [true]);
      assert.deepEqual(editor.attached, []);
      assert.deepEqual(result, { buildId: built.buildId, pdfOnly, pdfOnlyPassages: composed && !pdfOnly ? 2 : 0, unplacedAnnotations: 1 });
    }
  }
});

test('without a plan a PDF-only publication has nothing to attach', async () => {
  const editor = plannedEditor(null, true);
  assert.deepEqual(await publishPlannedVersion(editor, scope, rewrite, options, null),
    { buildId: built.buildId, pdfOnly: true, pdfOnlyPassages: 0, unplacedAnnotations: 1 });
  assert.deepEqual(editor.attached, []);
});

test('a stale fallback refused by the native extension check retries without either field', async () => {
  const editor = plannedEditor(null, true, false);
  const publish = editor.publishReaderVersion;
  editor.publishReaderVersion = (target, publication) => {
    if (!publication.passages) return publish(target, publication);
    editor.calls.push({ scope: target, publication });
    return Promise.reject(new ReaderPublicationError({ code: 'passages_refused', message: 'Source changed.' }));
  };
  const plan = { ...partial, changes: [...passages.changes, ...partial.changes] };
  const result = await publishPlannedVersion(editor, scope, rewrite, options, plan);
  const request = { requestId: options.requestId, expectedRootFile: 'main.tex', edits: rewrite.edits };
  assert.deepEqual(editor.calls.map(call => call.publication), [{ ...request, passages: plan, passagesFallback: true }, request]);
  assert.deepEqual(result, { buildId: built.buildId, pdfOnly: true, pdfOnlyPassages: 0, unplacedAnnotations: 1 });
  assert.deepEqual(editor.attached, []);
});

test('a replayed addition keeps the count from the text already attached to that build', async () => {
  const editor = plannedEditor(null);
  const result = await publishPlannedVersion(editor, scope, rewrite, options, partial);
  assert.equal(result.pdfOnlyPassages, 2);
  assert.deepEqual(editor.attached, []);
});

test('checking for local source shares the five seconds allowed for preflight', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = {
    sourceState: () => new Promise<{ rootFile: string; revision: string }>(resolve => {
      setTimeout(() => resolve({ rootFile: 'main.tex', revision }), 4000);
    }),
    readerPreflight: () => new Promise<EditorReaderPreflight>(() => {}),
  };
  const offer = canAddReaderVersion(slow, scope);
  t.mock.timers.tick(4000);
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.deepEqual(await offer, { canAdd: true });
});

test('a later placed edit still previews and publishes all gaps in the resulting document', async () => {
  const plan = { ...partial, changes: [...partial.changes, ...passages.changes] };
  const editor = plannedEditor(null, false, true, plan);
  assert.equal(pdfPassages(plan), 2);
  const added = await publishPlannedVersion(editor, scope, rewrite, options, plan);
  assert.equal(editor.calls[0].publication.passagesFallback, true);
  assert.equal(added.pdfOnlyPassages, 2);
});

test('replay reads the saved build even with Original selected or a different plan', async () => {
  for (const plan of [null, passages]) {
    const replay = await publishPlannedVersion(plannedEditor(null), scope, rewrite, options, plan);
    assert.equal(replay.pdfOnlyPassages, 2);
  }
  const unknown = await publishPlannedVersion(plannedEditor(null, false, true, null), scope, rewrite, options, partial);
  assert.equal(unknown.pdfOnlyPassages, null);
});

test('Reader-native versions are always available without touching LaTeX source or preflight', async () => {
  let called = 0;
  const failing = {
    sourceState: () => { called += 1; return Promise.resolve(null); },
    readerPreflight: () => { called += 1; return Promise.resolve({ sourceRevision: revision, convertible: false, reason: 'paper_does_not_build' as const }); },
  };
  assert.deepEqual(
    await canAddReaderVersion(failing, scope, undefined, false, { expectedRootFile: READER_NATIVE_PATH }),
    { canAdd: true },
  );
  assert.equal(called, 0);
});

test('publishReaderNativeVersion applies complete text, persists native build and falls back to persisted disk doc after cache clear', async (t) => {
  t.after(() => clearReaderNativeBases());
  const baseDoc: FullText = {
    source: 'europepmc',
    sourceUrl: 'https://europepmc.org/article/PMC/PMC1',
    abstract: [{ t: 'p', children: [{ t: 'text', text: 'Original abstract.' }] }],
    body: [{ t: 'p', children: [{ t: 'text', text: 'Original body paragraph.' }] }],
    references: [],
    notes: [],
    conversionErrors: 0,
  };
  const snap = serializeReaderNativeSnapshot(baseDoc, 'PMC Paper');
  const rev = await sha256Hex(snap.content);
  rememberReaderNativeBase(scope.uid, scope.paperKey, rev, baseDoc, 'PMC Paper', snap.content.length);

  const nativeCalls: EditorReaderNativePublication[] = [];
  const nativeBuilt: EditorReaderPublished = {
    composed: false,
    buildId: 'd'.repeat(64),
    builtAt: '2026-12-14T00:00:00Z',
    sourceRevision: rev,
    currentSourceRevision: rev,
    rootFile: READER_NATIVE_PATH,
    source: 'reader',
    stale: false,
    textAvailable: true,
    hasPdf: false,
  };
  const editor = {
    publishReaderNative: (_scope: EditorScope, publication: EditorReaderNativePublication) => {
      nativeCalls.push(publication);
      return Promise.resolve({ ...nativeBuilt, sourceRevision: publication.nextRevision, currentSourceRevision: publication.nextRevision });
    },
    readerSelected: () => Promise.resolve(null),
    readerLatest: () => Promise.resolve(null),
    readerDocument: () => Promise.resolve(null),
  };
  const version: ReaderVersion = {
    kind: 'translation',
    title: 'Traducción completa',
    readerBase: { buildId: null, title: 'PMC Paper', latestBuildId: built.buildId },
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: rev,
      oldText: '<<<b:0>>>\nOriginal body paragraph.',
      newText: '<<<b:0>>>\nPárrafo original traducido.',
    }],
  };
  const published = await publishReaderNativeVersion(editor, scope, version, options);
  assert.deepEqual(published, { buildId: nativeBuilt.buildId, pdfOnly: false, pdfOnlyPassages: 0, unplacedAnnotations: 0 });
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].expectedSourceRevision, rev);
  assert.deepEqual(nativeCalls[0].expectedBase, { original: built.buildId });
  assert.equal(nativeCalls[0].document.source, 'editor');
  assert.equal(nativeCalls[0].document.explicitBreaks, true);
  assert.equal(nativeCalls[0].document.body.some(block => block.t === 'pdf-only'), false);

  // Stale revision rejects with coded conflict.
  await assert.rejects(
    publishReaderNativeVersion(editor, scope, {
      ...version,
      edits: [{ ...version.edits[0], expectedRevision: 'f'.repeat(64) }],
    }, options),
    (error: unknown) => error instanceof ReaderPublicationError && error.code === 'conflict',
  );

  // Accept before the byline has appeared, with the original no longer in the agent cache.
  clearReaderNativeBases();
  const original = { paper: { id: scope.paperKey, title: 'PMC Paper' }, doc: baseDoc };
  await publishReaderNativeVersion(editor, scope, version, { ...options, original });
  assert.equal(nativeCalls[1].nextRevision, nativeCalls[0].nextRevision);
  await assert.rejects(publishReaderNativeVersion(editor, scope, version, {
    ...options, original: { ...original, doc: { ...baseDoc, abstract: [] } },
  }), { code: 'conflict' });

  // After clearing in-memory cache (app restart), resolving from persisted readerDocument succeeds.
  const persistedDoc = nativeCalls[0].document;
  const persistedRev = nativeCalls[0].nextRevision;
  clearReaderNativeBases();
  const restartedEditor = {
    publishReaderNative: (_scope: EditorScope, publication: EditorReaderNativePublication) => {
      nativeCalls.push(publication);
      return Promise.resolve({ ...nativeBuilt, buildId: 'e'.repeat(64), sourceRevision: publication.nextRevision, currentSourceRevision: publication.nextRevision });
    },
    readerSelected: () => Promise.resolve(nativeBuilt),
    readerLatest: () => Promise.resolve(nativeBuilt),
    readerDocument: () => Promise.resolve({ ...nativeBuilt, native: persistedDoc }),
  };
  // Without title cached after restart, empty-title snapshot revision still matches bare persisted doc.
  const bareRev = await sha256Hex(serializeReaderNativeSnapshot(persistedDoc, '').content);
  const followUp: ReaderVersion = {
    kind: 'rewrite',
    title: 'Reescritura',
    expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH,
      expectedRevision: bareRev,
      oldText: '<<<b:0>>>\nPárrafo original traducido.',
      newText: '<<<b:0>>>\nPárrafo reescrito con claridad.',
    }],
  };
  assert.notEqual(persistedRev, '');
  const second = await publishReaderNativeVersion(restartedEditor, scope, followUp, { ...options, requestId: 'chat:reply-2' });
  assert.equal(second.buildId, 'e'.repeat(64));
  assert.equal(second.pdfOnly, false);
  assert.equal(nativeCalls.at(-1)?.expectedSourceRevision, nativeBuilt.sourceRevision);
  assert.deepEqual(nativeCalls.at(-1)?.expectedBase, { saved: nativeBuilt.buildId });
});

test('edits to a reflowed build keep its saved revision through retries without accepting a different build', async t => {
  t.after(() => clearReaderNativeBases());
  const buildId = '1'.repeat(64);
  const oldRevision = await sha256Hex('<<<b:0>>>\nUna frase\ncontinua.\n');
  const doc: FullText = {
    source: 'editor', sourceUrl: `papertok-editor://${buildId}`,
    abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Una frase continua.' }] }],
    references: [], notes: [], conversionErrors: 0,
  };
  const expectedRevision = await sha256Hex(serializeReaderNativeSnapshot(doc, '').content);
  const version: ReaderVersion = {
    kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH,
    edits: [{
      path: READER_NATIVE_PATH, expectedRevision,
      oldText: '<<<b:0>>>\nUna frase continua.',
      newText: '<<<b:0>>>\nUn párrafo.',
    }],
  };
  const remember = () => rememberReaderNativeBase(scope.uid, scope.paperKey, expectedRevision, doc, '', serializeReaderNativeSnapshot(doc, '').content.length);
  const calls: EditorReaderNativePublication[] = [];
  let selected = { ...built, buildId, source: 'reader' as const, sourceRevision: oldRevision, rootFile: READER_NATIVE_PATH };
  const editor = {
    readerSelected: () => Promise.resolve(selected),
    readerLatest: () => Promise.resolve(selected),
    readerDocument: () => { throw new Error('The base is already in memory.'); },
    publishReaderNative: (_scope: EditorScope, publication: EditorReaderNativePublication) => {
      calls.push(publication);
      selected = { ...selected, buildId: '2'.repeat(64), sourceRevision: publication.nextRevision };
      return Promise.resolve(selected);
    },
  };
  remember();
  await publishReaderNativeVersion(editor, scope, version, options);
  remember();
  await publishReaderNativeVersion(editor, scope, version, options);
  assert.deepEqual(calls.map(call => call.expectedSourceRevision), [oldRevision, oldRevision]);

  clearReaderNativeBases();
  remember();
  await publishReaderNativeVersion(editor, scope, version, { ...options, requestId: 'different' });
  assert.equal(calls[2].expectedSourceRevision, expectedRevision);
  assert.deepEqual(calls.map(call => call.expectedBase), [{ saved: buildId }, { saved: buildId }, { saved: buildId }],
    'even a delayed reply identifies the exact base, including when a newer build has the same text');

  clearReaderNativeBases();
  remember();
  selected = { ...selected, buildId, sourceRevision: oldRevision };
  const wrapped = { ...version, edits: [{ ...version.edits[0], newText: '<<<b:0>>>\nUna frase\ncontinua.' }] };
  const retry = { ...options, requestId: 'wrapped' };
  await publishReaderNativeVersion(editor, scope, wrapped, retry);
  await publishReaderNativeVersion(editor, scope, wrapped, retry);
  assert.equal(calls[3].nextRevision, expectedRevision);
  assert.deepEqual(calls.slice(3).map(call => call.expectedSourceRevision), [oldRevision, oldRevision]);

  // Original is on screen while the agent edits the copy open in Editor.
  clearReaderNativeBases();
  remember();
  selected = { ...selected, buildId, sourceRevision: oldRevision };
  const original = { ...editor, readerSelected: () => Promise.resolve(null) };
  await publishReaderNativeVersion(original, scope, { ...version, readerBase: { buildId, title: '' } }, options);
  assert.equal(calls[5].expectedSourceRevision, oldRevision);
  assert.deepEqual(calls[5].expectedBase, { saved: buildId });
});

test('an offer stays bound to its own build and title after a later save restores the same prose', async t => {
  t.after(() => clearReaderNativeBases());
  const first = '1'.repeat(64);
  const later = '3'.repeat(64);
  const title = 'The published paper';
  const doc: FullText = {
    source: 'editor', sourceUrl: `papertok-editor://${first}`,
    abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Some prose.' }] }],
    references: [], notes: [], conversionErrors: 0,
  };
  const { content } = serializeReaderNativeSnapshot(doc, title);
  const expectedRevision = await sha256Hex(content);
  const version: ReaderVersion = {
    kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH,
    readerBase: { buildId: first, title },
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: 'Some prose.', newText: 'New prose.' }],
  };
  let saved = { ...built, buildId: first, source: 'reader' as const, sourceRevision: expectedRevision, rootFile: READER_NATIVE_PATH };
  const calls: EditorReaderNativePublication[] = [];
  const editor = {
    readerSelected: () => Promise.resolve(null),
    readerLatest: () => Promise.resolve(saved),
    readerDocument: (_: EditorScope, id?: string) => Promise.resolve(id === saved.buildId ? { ...saved, native: doc } : null),
    publishReaderNative: (_: EditorScope, publication: EditorReaderNativePublication) => {
      calls.push(publication);
      if (!publication.expectedBase || !('saved' in publication.expectedBase) || publication.expectedBase.saved !== saved.buildId) throw new ReaderPublicationError({ code: 'conflict', message: 'A later build is saved.' });
      return Promise.resolve({ ...saved, buildId: '4'.repeat(64), sourceRevision: publication.nextRevision });
    },
  };
  rememberReaderNativeBase(scope.uid, scope.paperKey, expectedRevision, doc, title, content.length);
  saved = { ...saved, buildId: later };
  rememberReaderNativeBase(scope.uid, scope.paperKey, expectedRevision, { ...doc, sourceUrl: `papertok-editor://${later}` }, title, content.length);
  await assert.rejects(publishReaderNativeVersion(editor, scope, version, options), { code: 'conflict' });
  assert.equal(calls.some(call => call.expectedBase && 'saved' in call.expectedBase && call.expectedBase.saved === later), false);

  // The reader reopened Original, while My version still holds the exact, untitled build.
  clearReaderNativeBases();
  saved = { ...saved, buildId: first };
  await publishReaderNativeVersion(editor, scope, version, options);
  assert.deepEqual(calls.at(-1)?.expectedBase, { saved: first });
  assert.equal(calls.at(-1)?.document.body[0].t, 'p');
});

test('a saved text edit retains a large PDF figure even after the original window releases its URL', async t => {
  t.after(() => clearReaderNativeBases());
  const buildId = 'c'.repeat(64);
  const bytes = Buffer.alloc(7 * 1024 * 1024);
  bytes.write('%PDF-1.7\n');
  const src = `data:application/pdf;base64,${bytes.toString('base64')}`;
  const doc = (url: string): FullText => ({
    source: 'editor', sourceUrl: `papertok-editor://${buildId}`, abstract: [], references: [], notes: [], conversionErrors: 0,
    body: [
      { t: 'p', children: [{ t: 'text', text: 'Measurements.' }] },
      { t: 'figure', images: [{ src: url, mimeType: 'application/pdf', alt: 'Results' }], caption: [] },
    ],
  });
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const shown = doc(url);
  const { content } = serializeReaderNativeSnapshot(shown, '');
  const expectedRevision = await sha256Hex(content);
  rememberReaderNativeBase(scope.uid, scope.paperKey, expectedRevision, shown, '', content.length);
  URL.revokeObjectURL(url);
  const version: ReaderVersion = {
    kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH, readerBase: { buildId, title: '' },
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: 'Measurements.', newText: 'Observations.' }],
  };
  const saved = { ...built, buildId, source: 'reader' as const, rootFile: READER_NATIVE_PATH, sourceRevision: expectedRevision };
  const calls: EditorReaderNativePublication[] = [];
  const editor = {
    readerSelected: () => Promise.resolve(saved),
    readerLatest: () => Promise.resolve(saved),
    readerDocument: () => Promise.resolve({ ...saved, native: { ...doc(src), explicitBreaks: true } }),
    publishReaderNative: (_scope: EditorScope, publication: EditorReaderNativePublication) => {
      calls.push(publication);
      return Promise.resolve(built);
    },
  };
  await publishReaderNativeVersion(editor, scope, version, options);
  const figure = calls[0].document.body[1];
  assert.equal(figure.t, 'figure');
  assert.equal(figure.images.length, 1);
  assert.equal(figure.images[0].alt, 'Results');
  assert.ok(figure.images[0].src === src);

  // If the saved file itself is unavailable there is no complete base to publish.
  await assert.rejects(publishReaderNativeVersion({
    ...editor, readerDocument: () => Promise.resolve(null),
  }, scope, version, options), { code: 'conflict' });
  assert.equal(calls.length, 1, 'a broken image must not disappear from the saved copy');
});

test('an edit of a converted build saves its served figures inside the new version', async t => {
  t.after(() => clearReaderNativeBases());
  const buildId = 'c'.repeat(64);
  const file = (letter: string, extension: string) => `${letter.repeat(64)}.${extension}`;
  const assetBase = `/reader-assets/${'0'.repeat(32)}/${buildId}/`;
  const files: Record<string, { type: string; bytes: string }> = {
    [file('1', 'png')]: { type: 'image/png', bytes: 'plot' },
    [file('2', 'pdf')]: { type: 'application/pdf', bytes: '%PDF-1.7' },
    [file('3', 'jpg')]: { type: 'image/jpeg', bytes: 'formula' },
  };
  const saved = {
    ...built, buildId, assetBase, fullText: {
      abstract: [], references: [], notes: [], conversionErrors: 0,
      body: [
        { t: 'p', children: [{ t: 'text', text: 'Measurements ' }, { t: 'formula-image', src: `papertok-asset:${file('3', 'jpg')}` }] },
        { t: 'equation', image: `papertok-asset:${file('1', 'png')}` },
        { t: 'figure', images: [
          { src: `papertok-asset:${file('1', 'png')}`, width: 640, height: 480 },
          { src: `papertok-asset:${file('2', 'pdf')}`, mimeType: 'application/pdf' },
        ], caption: [] },
      ],
    },
  };
  let served = files;
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    requested.push(input);
    const found = served[input.slice(input.lastIndexOf('/') + 1)];
    return found ? new Response(found.bytes, { headers: { 'content-type': found.type } }) : new Response(null, { status: 404 });
  });

  const shown = parseReaderBuild(saved, []);
  const { content } = serializeReaderNativeSnapshot(shown, '');
  const expectedRevision = await sha256Hex(content);
  // The turn began with this text on screen. Its figures are read again from the saved build.
  rememberReaderNativeBase(scope.uid, scope.paperKey, expectedRevision, shown, '', content.length);
  const version: ReaderVersion = {
    kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH, readerBase: { buildId, title: '' },
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: 'Measurements', newText: 'Observations' }],
  };
  const calls: EditorReaderNativePublication[] = [];
  let reads = 0;
  const editor = {
    readerSelected: async () => saved, readerLatest: async () => saved,
    readerDocument: async () => { reads += 1; return saved; },
    publishReaderNative: async (_: EditorScope, publication: EditorReaderNativePublication) => { calls.push(publication); return built; },
  };
  await publishReaderNativeVersion(editor, scope, version, options);
  assert.equal(reads, 1);
  assert.ok(requested.every(url => url.startsWith(`tauri://localhost${assetBase}`)));
  const [paragraph, equation, figure] = calls[0].document.body;
  assert.ok(paragraph.t === 'p' && equation.t === 'equation' && figure.t === 'figure');
  assert.deepEqual(paragraph.children[1], { t: 'formula-image', src: `data:image/jpeg;base64,${btoa('formula')}` });
  assert.equal(equation.image, `data:image/png;base64,${btoa('plot')}`);
  assert.deepEqual(figure.images, [
    { src: `data:image/png;base64,${btoa('plot')}`, width: 640, height: 480 },
    { src: `data:application/pdf;base64,${btoa('%PDF-1.7')}`, mimeType: 'application/pdf' },
  ]);

  // A figure that is gone, is not what it says or is over the converter's limit stops the save.
  for (const broken of [
    { ...files, [file('2', 'pdf')]: { type: 'text/html', bytes: '<p>' } },
    { ...files, [file('1', 'png')]: { type: 'image/png', bytes: 'x'.repeat(16 * 1024 * 1024 + 1) } },
    { ...files, [file('3', 'jpg')]: { type: 'image/jpeg', bytes: '' } },
    {},
  ]) {
    served = broken;
    await assert.rejects(publishReaderNativeVersion(editor, scope, version, options), { code: 'other' });
  }
  assert.equal(calls.length, 1);
});

test('replaying an edit to a converted My version after restart uses its original LaTeX revision', async t => {
  t.after(() => clearReaderNativeBases());
  const buildId = 'c'.repeat(64);
  const old = {
    ...built, buildId, source: 'reader' as const, rootFile: 'my-version.tex',
    sourceRevision: 'b'.repeat(64), currentSourceRevision: 'b'.repeat(64),
    html: '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Manual edit here.</p></body></html>', assets: [],
  };
  const expectedRevision = await sha256Hex('<<<b:0>>>\nManual edit here.\n');
  const version: ReaderVersion = {
    kind: 'rewrite', title: 'Rephrase', expectedRootFile: READER_NATIVE_PATH, readerBase: { buildId, title: '' },
    edits: [{ path: READER_NATIVE_PATH, expectedRevision, oldText: 'Manual edit here.', newText: 'Revised again.' }],
  };
  const calls: EditorReaderNativePublication[] = [];
  let selected: EditorReaderPublished = old;
  const editor = {
    readerLatest: async () => selected, readerSelected: async () => selected,
    readerDocument: async (_: EditorScope, id?: string) => id === buildId ? old : null,
    publishReaderNative: async (_: EditorScope, publication: EditorReaderNativePublication) => {
      calls.push(publication);
      selected = { ...old, buildId: 'd'.repeat(64), sourceRevision: publication.nextRevision };
      return selected;
    },
  };
  await publishReaderNativeVersion(editor, scope, version, options);
  clearReaderNativeBases();
  await publishReaderNativeVersion(editor, scope, version, options);
  assert.deepEqual(calls.map(call => call.expectedSourceRevision), [old.sourceRevision, old.sourceRevision]);
  assert.equal(calls[0].nextRevision, calls[1].nextRevision);
});
