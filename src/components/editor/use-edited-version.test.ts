import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { loadEditedVersion } from '../../../tests/dom/component-modules.ts';
import type { FullText } from '../../utils/full-text.ts';
import { plainText } from '../../utils/full-text.ts';
import type { EditorBuild, EditorReaderBuild, EditorReaderPdfBuild } from '../../models/latex-editor.ts';
import type { PassageBase, PassageChange, ReaderPassages } from '../../utils/reader-passages.ts';

type Build = Pick<EditorReaderBuild, 'buildId' | 'builtAt' | 'sourceRevision' | 'publication' | 'annotationsRevision'> & Partial<Pick<EditorReaderBuild, 'textAvailable' | 'pdfOnly' | 'readerError' | 'source' | 'hasPdf'>>;

// Synthetic TeX4ht XHTML and a valid one-pixel PNG exercise the production parser and asset owner.
const documentPayload = (buildId: string) => ({
  html: `<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><title>Edited paper</title></head><body>
    <h3 class="sectionHead"><span class="titlemark">1</span> Introduction</h3>
    <p class="noindent">Text from ${buildId} with <span class="ecbx-1000">native formatting</span>.</p>
    <div class="figure"><img src="figures/chart.png" alt="A plotted result"/><div class="caption">A result from ${buildId}.</div></div>
  </body></html>`,
  assets: [{ path: 'figures/chart.png', mimeType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0Z8AAAAASUVORK5CYII=' }],
});

function figureUrl(doc: FullText | null | undefined) {
  const image = doc?.body.find(block => block.t === 'figure')?.images[0];
  assert.ok(image, 'the native figure is in the parsed document');
  return image.src;
}

/**
 * A stand-in for the Mac app's reader commands: builds kept for one paper, the one the reader
 * chose (or none, for the original), and the source's current revision. It emits the events the
 * Mac app does: `editor-reader-opened` when a build is shown, `editor-project-changed` on demand.
 */
async function macReader(t: TestContext, { builds, selected, hold = false, listenError }: { builds: Build[]; selected: string | null; hold?: boolean; listenError?: string }) {
  // `gates` hold a command for one paper until the test opens them: `latest:<paperKey>`, `document:<paperKey>`.
  const native = {
    builds, selected, revision: builds.at(-1)?.sourceRevision ?? 's0', documentReads: [] as string[], pdfReads: [] as string[], pdfErrors: new Map<string, Error>(), pdfBuildIds: new Map<string, string>(), kept: [] as (string | null)[],
    gates: new Map<string, Promise<void>>(), documents: new Map<string, ReturnType<typeof documentPayload> | { passages: ReaderPassages } | { native: unknown }>(), documentErrors: new Map<string, Error>(),
    compile: (): Promise<Pick<EditorBuild, 'success' | 'buildId'>> => Promise.reject(new Error('Unexpected build')),
    // The PDFs asked of the compiler, answered in order by `pdfAnswers`; one with none waits for good.
    pdfBuilds: [] as { buildId: string; requestId: string }[], pdfAnswers: [] as Promise<EditorReaderPdfBuild>[], cancelled: [] as string[],
    guardedSelections: [] as string[], publicationOnSelect: undefined as EditorReaderBuild['publication'],
    languageReads: [] as string[][], language: null as string | null, languageError: null as Error | null,
  };
  // With `hold`, the first look at the paper's builds waits for `release`, so an event can come first.
  let release = () => {};
  const held = hold ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
  const meta = (build: Build) => ({ ...build, currentSourceRevision: native.revision, stale: build.sourceRevision !== native.revision, rootFile: 'main.tex', source: build.source ?? 'arxiv' });
  const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  const desktop = mockDesktop(async (command: string, args: Record<string, unknown>) => {
    const build = (id: unknown) => native.builds.find(item => item.buildId === id);
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_detect_languages': {
        const texts = args.texts as string[];
        const language = native.language;
        native.languageReads.push(texts);
        await native.gates.get('languages');
        if (native.languageError) throw native.languageError;
        return texts.map(() => language);
      }
      case 'editor_source_state': return { rootFile: 'main.tex', revision: native.revision };
      case 'editor_build': return native.compile();
      case 'editor_reader_latest': {
        await held;
        await native.gates.get(`latest:${String(args.paperKey)}`);
        const captured = native.builds.length ? meta(native.builds.at(-1)!) : null;
        await native.gates.get(`latest-answer:${String(args.paperKey)}`);
        return captured;
      }
      case 'editor_reader_document': {
        if (args.buildId === undefined) await held;
        await native.gates.get(`document:${String(args.uid)}:${String(args.paperKey)}`);
        await native.gates.get(`document:${String(args.paperKey)}`);
        const found = build(args.buildId ?? native.selected);
        // A build whose template could not convert has a PDF and no Reader text; an old record without
        // text cannot be read at all.
        if (!found || found.pdfOnly) return null;
        if (found.textAvailable === false) throw new Error(found.readerError ?? 'Rebuild this source to create native reader text.');
        native.documentReads.push(found.buildId);
        const error = native.documentErrors.get(found.buildId);
        if (error) throw error;
        return { ...meta(found), ...(native.documents.get(found.buildId) ?? documentPayload(found.buildId)) };
      }
      case 'editor_reader_selected': {
        const found = build(native.selected);
        return found ? meta(found) : null;
      }
      case 'editor_reader_pdf': {
        native.pdfReads.push(String(args.buildId));
        const found = build(args.buildId);
        await native.gates.get(`pdf:${String(args.buildId)}`);
        const error = native.pdfErrors.get(String(args.buildId));
        if (error) throw error;
        return found ? { ...meta(found), buildId: native.pdfBuildIds.get(found.buildId) ?? found.buildId, pdfBase64: btoa(`%PDF-1.7 ${found.buildId}`) } : null;
      }
      case 'editor_build_reader_pdf': {
        native.pdfBuilds.push({ buildId: String(args.buildId), requestId: String(args.requestId) });
        return native.pdfAnswers.shift() ?? new Promise(() => {});
      }
      case 'editor_cancel_reader_publication': native.cancelled.push(String(args.requestId)); return undefined;
      case 'editor_show_in_reader': {
        await native.gates.get(`select:${String(args.buildId)}`);
        if (args.latestOnly && args.buildId !== native.builds.at(-1)?.buildId) throw new Error('The saved paper changed.');
        if (typeof args.expectedSourceRevision === 'string') {
          native.guardedSelections.push(args.expectedSourceRevision);
          if (args.expectedSourceRevision !== native.revision) throw new Error('The saved source has changed.');
        }
        native.selected = args.buildId as string;
        native.kept.push(native.selected);
        emit('editor-reader-opened', { buildId: native.selected });
        return { ...meta(build(native.selected)!), publication: native.publicationOnSelect };
      }
      case 'editor_reader_original': native.selected = null; native.kept.push(null); return undefined;
      default: throw `No stand-in for ${command}`;
    }
  }, async () => {
    if (listenError) throw new Error(listenError);
    await native.gates.get('listen');
  });
  function emit(event: string, payload: Record<string, unknown>) {
    desktop.emit(event, { uid: 'reader', paperKey: 'arxiv:1', ...payload });
  }
  let urls = 0;
  const revoked: string[] = [];
  const created: string[] = [];
  t.mock.method(URL, 'createObjectURL', () => { created.push(`blob:figure-${++urls}`); return created.at(-1)!; });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => { revoked.push(url); });
  const { useEditedVersion, latexEditor, prepareReaderPdf, close } = await loadEditedVersion();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  });
  const scope = { uid: 'reader', paperKey: 'arxiv:1' };
  let opened = 0;
  const openedWith: Array<boolean | undefined> = [];
  const openedTabs: string[] = [];
  const open = (paperKey = scope.paperKey, prepare?: Parameters<typeof useEditedVersion>[3], pdfCancelled?: () => void) => {
    const seen: { current: ReturnType<typeof useEditedVersion> | null } = { current: null };
    // One scope object per paper, as PdfViewer memoizes it: a new one each render would read again.
    const scopes = new Map([[JSON.stringify([scope.uid, scope.paperKey]), scope]]);
    function Reader({ paper, uid, revision = 0, pdf = false, tab = 'source' }: { paper: string; uid: string; revision?: number; pdf?: boolean; tab?: string }) {
      const owner = JSON.stringify([uid, paper, revision]);
      if (!scopes.has(owner)) scopes.set(owner, { uid, paperKey: paper });
      const shown = scopes.get(owner)!;
      seen.current = useEditedVersion(shown, withPointer => { opened++; openedWith.push(withPointer); openedTabs.push(tab === 'listen' ? 'listen' : 'paper'); }, pdf, prepare, 'Edited paper', pdfCancelled);
      return null;
    }
    const view = render(createElement(Reader, { paper: paperKey, uid: scope.uid }));
    let revision = 0;
    return {
      view, seen: () => seen.current!, showPdf: (pdf: boolean) => view.rerender(createElement(Reader, { paper: paperKey, uid: scope.uid, pdf })), turnTo: (paper: string, uid = scope.uid) => view.rerender(createElement(Reader, { paper, uid })),
      chooseTab: (tab: string) => view.rerender(createElement(Reader, { paper: paperKey, uid: scope.uid, tab })),
      refreshScope: () => view.rerender(createElement(Reader, { paper: paperKey, uid: scope.uid, revision: ++revision })),
    };
  };
  return { native, emit, open, opened: () => opened, openedWith, openedTabs, release: () => release(), revoked, created, setAccount: latexEditor.setAccount, latexEditor, prepareReaderPdf };
}


const b1 = { buildId: 'b1', builtAt: '2026-12-02T10:00:00Z', sourceRevision: 's1' };
const b2 = { buildId: 'b2', builtAt: '2026-12-02T11:00:00Z', sourceRevision: 's2' };

const gate = () => {
  let open = () => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
};

const readerBuild = (build: Build) => ({ ...build, currentSourceRevision: build.sourceRevision,
  stale: false, rootFile: 'main.tex', source: 'arxiv' as const, textAvailable: true });

test('Update Reader builds the saved source and keeps the existing text while compilation runs', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.revision = 's2';
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.stale));
  const held = gate();
  native.compile = async () => { await held.promise; native.builds.push(b2); return { success: true, buildId: 'b2' }; };
  const update = reader.seen().updateFromSource(new AbortController().signal);
  assert.equal(reader.seen().kept?.buildId, 'b1');
  await act(async () => { held.open(); await update; });
  assert.equal(reader.seen().kept?.buildId, 'b2');
  assert.equal(reader.seen().kept?.stale, false);
  assert.deepEqual(native.guardedSelections, ['s2']);
});

test('Update Reader uses a ready build with no extra compile and refuses an outdated result', async t => {
  const { native, open, emit } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().kept?.newer, true));
  await act(async () => reader.seen().updateFromSource(new AbortController().signal));
  assert.equal(reader.seen().kept?.buildId, 'b2');
  native.revision = 's3';
  act(() => emit('editor-project-changed', {}));
  await waitFor(() => assert.equal(reader.seen().kept?.stale, true));
  native.compile = async () => {
    native.revision = 's4';
    native.builds.push({ ...b2, buildId: 'b3', sourceRevision: 's3' });
    return { success: true, buildId: 'b3' };
  };
  await act(async () => assert.rejects(reader.seen().updateFromSource(new AbortController().signal), /source changed/));
  assert.equal(native.selected, 'b2');
  assert.deepEqual(native.guardedSelections, ['s2']);
});

test('Update Reader keeps the previous native selection when a build cannot be read', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.newer));
  native.documentErrors.set('b2', new Error('The saved document is incomplete.'));
  await act(async () => assert.rejects(reader.seen().updateFromSource(new AbortController().signal), /incomplete/));
  assert.equal(native.selected, 'b1');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.deepEqual(native.kept, []);
  native.documentErrors.delete('b2');
  native.publicationOnSelect = { kind: 'source', changeId: 'published', previousBuildId: 'b1', canUndo: true };
  await act(async () => reader.seen().updateFromSource(new AbortController().signal));
  assert.equal(native.selected, 'b2');
  assert.deepEqual(native.kept, ['b2']);
  assert.deepEqual(reader.seen().kept?.publication, native.publicationOnSelect);
});

test('leaving during Update Reader does not select or display the background build', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.revision = 's2';
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.stale));
  const started = gate();
  const finish = gate();
  native.compile = async () => { started.open(); await finish.promise; native.builds.push(b2); return { success: true, buildId: 'b2' }; };
  const controller = new AbortController();
  const update = reader.seen().updateFromSource(controller.signal);
  await started.promise;
  controller.abort();
  await act(async () => { finish.open(); await update; });
  assert.equal(native.selected, 'b1');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.deepEqual(native.guardedSelections, []);
});

test('Undo acknowledges the restored document only after its text is parsed, without publishing it again', async t => {
  const { native, open, opened } = await macReader(t, { builds: [b1, b2], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const held = gate();
  native.gates.set('document:arxiv:1', held.promise);
  let restored = false;
  let pending: Promise<boolean>;
  act(() => { pending = reader.seen().restore({ selected: readerBuild(b1), latest: readerBuild(b1) }).then(ready => { restored = ready; return ready; }); });
  assert.equal(restored, false);
  assert.equal(reader.seen().kept?.buildId, 'b2', 'the already readable revision stays while its replacement loads');
  await act(async () => { held.open(); assert.equal(await pending, true); });
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.match(reader.seen().version?.doc?.body.map(block => block.t === 'p' ? plainText(block.children) : '').join('') ?? '', /Text from b1/);
  assert.deepEqual(native.kept, [], 'native Undo already restored selection; the frontend does not republish');
  assert.equal(opened(), 0, 'restoration does not trigger a second navigation');
});

test('Undo to Original removes a discarded latest version and its PDF choice', async t => {
  const { open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  await act(async () => { assert.equal(await reader.seen().restore({ selected: null, latest: null }), true); });
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().available, false);
  assert.equal(reader.seen().version, null);
});

test('a late Undo document cannot report success after a different paper opens', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const held = gate();
  native.gates.set('document:arxiv:1', held.promise);
  let pending: Promise<boolean>;
  act(() => { pending = reader.seen().restore({ selected: readerBuild(b1), latest: readerBuild(b1) }); });
  act(() => { native.selected = null; reader.turnTo('arxiv:other'); });
  await act(async () => { held.open(); assert.equal(await pending, false); });
  assert.equal(reader.seen().showing, false);
});

test('annotation Undo can persist Original without opening the rebuilt My version or navigating away from Listen', async t => {
  const { native, open, opened } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.chooseTab('listen'));
  const reads = native.documentReads.length;
  await act(async () => { assert.equal(await reader.seen().openInReader(null, false, false), true); });
  assert.equal(native.selected, null);
  assert.equal(reader.seen().showing, false);
  assert.equal(opened(), 0);
  assert.equal(native.documentReads.length, reads);
});

test('a refused native listener remains an explicit error after the initial document state loads', async t => {
  const { open, release, opened } = await macReader(t, { builds: [b1], selected: null, hold: true, listenError: 'event.listen not allowed' });
  const reader = open();
  await waitFor(() => assert.match(reader.seen().error ?? '', /could not receive editor updates/));
  await act(async () => { release(); });
  await waitFor(() => assert.equal(reader.seen().available, true));
  assert.match(reader.seen().error ?? '', /could not receive editor updates/);
  assert.equal(opened(), 0, 'a persisted build alone is not an Open in Reader event');
  assert.equal(reader.seen().showing, false);
});

test('a late listener rejection from the paper left behind does not mark the next paper as disconnected', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: null });
  let reject: (error: Error) => void = () => {};
  native.gates.set('listen', new Promise<void>((_resolve, refuse) => { reject = refuse; }));
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  native.gates.delete('listen');
  reader.turnTo('arxiv:2');
  await waitFor(() => assert.equal(reader.seen().available, true));
  await act(async () => { reject(new Error('The previous listener was refused.')); });
  assert.equal(reader.seen().error, null);
});

test('an annotation-only build cannot cancel a pending request to show Original', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const held = gate();
  const reader = open(undefined, doc => doc ? undefined : held.promise);
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  act(() => reader.seen().showOriginal());
  assert.equal(reader.seen().showing, true, 'the previous version stays painted during preparation');
  act(() => { assert.equal(reader.seen().refreshAnnotations('b2'), false); });
  await act(async () => { held.open(); await held.promise; });
  await waitFor(() => assert.equal(reader.seen().showing, false));
  assert.equal(reader.seen().passageEdition, undefined);
  assert.equal(reader.seen().passageBuilds, undefined);
  assert.deepEqual(native.kept, [null]);
  assert.deepEqual(native.documentReads, ['b1']);
});

test('a live update waits for the next note even when the new document is already being read', async t => {
  const { open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const held = gate();
  let preparing = false;
  const reader = open(undefined, doc => {
    if (doc?.sourceUrl !== 'papertok-editor://b2') return undefined;
    preparing = true;
    return held.promise;
  });
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  act(() => { assert.equal(reader.seen().refreshAnnotations('b2'), true); });
  await waitFor(() => assert.equal(preparing, true));
  const finish = reader.seen().holdLiveUpdates();
  await act(async () => { held.open(); await held.promise; });
  assert.equal(reader.seen().kept?.buildId, 'b1');
  await act(async () => { finish(); });
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  assert.deepEqual(reader.seen().passageBuilds, ['b1']);
  assert.equal(reader.seen().passageEdition, 'b1', 'the prose and unsent question still match');
});

test('an external Add to Reader waits for an annotation and still respects newer choices', async t => {
  const { open, emit, opened, native } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  const finish = reader.seen().holdLiveUpdates();
  await act(async () => { emit('editor-reader-opened', { buildId: 'b2' }); });
  assert.equal(opened(), 0);
  assert.equal(reader.seen().kept?.buildId, 'b1');
  await act(async () => { finish(); });
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  assert.equal(opened(), 1);
  assert.equal(reader.seen().passageBuilds, undefined);
  assert.equal(reader.seen().passageEdition, 'b2', 'a text change starts a separate draft');

  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.equal(native.kept.at(-1), null));
  const next = reader.seen().holdLiveUpdates();
  await act(async () => { emit('editor-reader-opened', { buildId: 'b2' }); });
  assert.equal(opened(), 1, 'a cached version also waits for the note');
  assert.equal(reader.seen().showing, false);
  act(() => reader.seen().showOriginal());
  await act(async () => { next(); });
  assert.equal(reader.seen().showing, false);
  assert.equal(opened(), 1);
});

test('releasing a note cannot bring a superseded live update back over Original', async t => {
  const { open, native } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  const finish = reader.seen().holdLiveUpdates();
  act(() => { reader.seen().showEdited('b2', true); });
  await waitFor(() => assert.deepEqual(native.documentReads, ['b1', 'b2']));
  act(() => reader.seen().showOriginal());
  await act(async () => { finish(); });
  await waitFor(() => assert.equal(native.kept.at(-1), null));
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().kept?.buildId, 'b1');
});

test('after Original, reopening the paper shows the original and keeps the way back to the reader’s version', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const first = open();
  await waitFor(() => assert.ok(first.seen().version?.doc, 'the chosen version opens with native text'));
  act(() => first.seen().showOriginal());
  assert.equal(first.seen().showing, false);
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  first.view.unmount();

  const again = open();
  await waitFor(() => assert.equal(again.seen().available, true, 'My version is still offered'));
  assert.equal(again.seen().showing, false, 'the paper opens as it was left');
  assert.deepEqual(native.documentReads, ['b1'], 'no document is read for a version not shown');
  act(() => again.seen().showEdited());
  await waitFor(() => assert.ok(again.seen().version?.doc));
  assert.equal(again.seen().version?.buildId, 'b1');
  assert.deepEqual(native.documentReads, ['b1', 'b1']);
});

test('switching fast ends on the last choice, here and in what the Mac app keeps, and the reader’s own choices are not taken for new requests', async t => {
  const { native, open, opened } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  act(() => {
    reader.seen().showEdited();
    reader.seen().showOriginal();
    reader.seen().showEdited();
    reader.seen().showOriginal();
  });
  assert.equal(reader.seen().showing, false);
  await waitFor(() => assert.deepEqual(native.kept, ['b1', null, 'b1', null]));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(reader.seen().showing, false, 'no echo of an earlier choice brings the version back');
  assert.equal(native.selected, null);
  assert.equal(opened(), 0);
});

test('a build the agent shows opens in the reader, and a change to the source marks it out of date', async t => {
  const { native, emit, open, opened } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  native.builds.push(b2);
  native.revision = 's2';
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().version?.sourceRevision, 's2');
  const paragraph = reader.seen().version?.doc?.body.find(block => block.t === 'p');
  assert.equal(paragraph && plainText(paragraph.children), 'Text from b2 with native formatting.');
  assert.equal(reader.seen().version?.stale, false);
  assert.equal(opened(), 1, 'the reader is brought to the paper tab');

  native.revision = 's3';
  act(() => emit('editor-project-changed', {}));
  await waitFor(() => assert.equal(reader.seen().version?.stale, true));
});

test('a build shown before the paper’s first answer still opens with native text', async t => {
  const { native, emit, open, release } = await macReader(t, { builds: [b1], selected: null, hold: true });
  const reader = open();
  await waitFor(() => assert.ok(native.kept.length === 0));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await act(async () => { release(); });
  await waitFor(() => assert.ok(reader.seen().version?.doc, 'the native text of the build shown is read'));
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.equal(reader.seen().showing, true);
});

test('My version after Original asks for the newest build, not one the Mac app has since dropped', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  // A newer build is made, and clearing the choice lets the Mac app drop the old one.
  native.builds = [b2];
  native.revision = 's2';
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  act(() => reader.seen().showEdited());
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().error, null);
});

test('choosing a newer My version from Original never displays the cached older version while text loads', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const cached = reader.seen().kept?.doc;
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  native.builds.push(b2);
  native.revision = 's2';
  act(() => reader.seen().showEdited());
  assert.equal(reader.seen().showing, false, 'the remembered version is not displayed while finding the newest');
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  assert.equal(reader.seen().loading, true);
  assert.equal(reader.seen().version?.doc, null);
  assert.equal(reader.seen().showing, false, 'Original stays displayed until the requested document commits');
  assert.equal(reader.seen().kept?.doc, cached, 'the cache is retained without becoming the selected display');
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.equal(reader.seen().loading, false));
  assert.equal(reader.seen().showing, true);
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().kept?.buildId, 'b2');
});

test('a failed My version load from Original does not reveal the cached older document', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  native.builds.push(b2);
  native.documentErrors.set('b2', new Error('The new document could not be read.'));
  act(() => reader.seen().showEdited());
  await waitFor(() => assert.equal(reader.seen().error, 'The new document could not be read.'));
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().loading, false);
  assert.equal(reader.seen().version, null);
  assert.equal(reader.seen().kept?.buildId, 'b1');
});

test('a newer My version the Mac app could not keep from Original is no longer the one asked for', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  native.builds.push(b2);
  act(() => {
    native.gates.set('select:b2', Promise.reject(new Error('Choice write failed.')));
    reader.seen().showEdited();
  });
  await waitFor(() => assert.match(reader.seen().error ?? '', /choice could not be kept/));
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().loading, false);
  assert.equal(reader.seen().version, null);
});

test('the first requested native version opens Paper only when its readable document commits', async t => {
  const { native, emit, open, opened } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.equal(reader.seen().loading, true);
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().kept, null);
  assert.equal(opened(), 0, 'Editor stays visible while the replacement is still being prepared');
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.equal(reader.seen().showing, true));
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.ok(reader.seen().version?.doc);
  assert.equal(opened(), 1);
});

test('the figure on screen stays readable until the reader shows the next one', async t => {
  const { native, emit, open, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const first = figureUrl(reader.seen().version?.doc);
  act(() => reader.seen().markShown('b1'));
  native.builds.push(b2);
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const second = figureUrl(reader.seen().version?.doc);
  assert.equal(revoked.includes(first), false, 'the new document has not committed yet');
  act(() => reader.seen().markShown('b2'));
  assert.ok(revoked.includes(first), 'once the new build is on screen, the old one goes');
  assert.equal(revoked.includes(second), false);
});

test('a late answer about the paper left behind does not replace the paper turned to', async t => {
  const { native, emit, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  const late = gate();
  native.gates.set('latest:arxiv:1', late.promise);
  act(() => emit('editor-project-changed', {}));
  reader.turnTo('arxiv:2');
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b1'));
  await act(async () => { late.open(); await late.promise; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reader.seen().available, true, 'the second paper keeps its own state');
  assert.equal(reader.seen().version?.buildId, 'b1');
});

test('a document still being read when the reader closes leaves no URL behind', async t => {
  const { native, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const slow = gate();
  native.gates.set('document:arxiv:1', slow.promise);
  const reader = open();
  reader.view.unmount();
  await act(async () => { slow.open(); await slow.promise; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(created.filter(url => !revoked.includes(url)), []);
});

test('My version after a build pruned the one known asks the Mac app for the newest instead', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.equal(reader.seen().showing, false));
  await new Promise(resolve => setTimeout(resolve, 20));
  // A build made since replaced b1 and dropped it, with no event the reader heard.
  native.builds = [b2];
  act(() => reader.seen().showEdited());
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(reader.seen().error, null);
  assert.equal(native.documentReads.at(-1), 'b2');
});

test('an event that reaches a reader closed before its listener was confirmed reads nothing and opens nothing', async t => {
  const { native, emit, open, opened, created, revoked } = await macReader(t, { builds: [b1], selected: null });
  const confirm = gate();
  native.gates.set('listen', confirm.promise);
  const reader = open();
  reader.view.unmount();
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await act(async () => { confirm.open(); await confirm.promise; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(created.filter(url => !revoked.includes(url)), []);
  assert.equal(opened(), 0);
});

test('a pending native document keeps the last readable version and its figure until the replacement commits', async t => {
  const { native, emit, open, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const first = reader.seen().version!.doc!;
  const image = figureUrl(first);
  act(() => reader.seen().markShown('b1'));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  native.builds.push(b2);
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  assert.equal(reader.seen().showing, true);
  assert.equal(reader.seen().loading, true);
  assert.equal(reader.seen().version?.doc, null);
  assert.equal(reader.seen().kept?.doc, first);
  assert.equal(revoked.includes(image), false);
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.equal(reader.seen().loading, false));
  assert.equal(reader.seen().kept?.buildId, 'b2');
  act(() => reader.seen().markShown('b2'));
  assert.equal(revoked.includes(image), true);
});

test('a selected Reader-native document that fails to parse on launch retries that build and reports each failure', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  native.documents.set('b1', { native: { body: [] } });
  const reader = open();
  await waitFor(() => assert.match(reader.seen().error ?? '', /could not be read/));
  const first = reader.seen();
  assert.equal(first.failedBuild, 'b1');
  act(() => first.retryOpen?.(false));
  await waitFor(() => assert.ok(reader.seen().failureAttempt > first.failureAttempt));
  assert.equal(reader.seen().error, first.error);
  assert.deepEqual(native.documentReads, ['b1', 'b1']);
  native.documents.set('b1', { native: {
    abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Recovered paragraph.' }] }], references: [], notes: [],
  } });
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  assert.deepEqual(reader.seen().kept?.doc?.body[0]?.t, 'p');
  assert.equal(reader.seen().error, null);
});

test('failed conversion releases new figure URLs and preserves the readable version for retry', async t => {
  const { native, emit, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const first = reader.seen().version!.doc!;
  act(() => reader.seen().markShown('b1'));
  native.builds.push(b2);
  native.documents.set('b2', { ...documentPayload('b2'), html: '<html><body><p>Unclosed source' });
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.match(reader.seen().error ?? '', /converted document could not be read/));
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.equal(reader.seen().version?.doc, first);
  assert.equal(reader.seen().loading, false);
  assert.equal(revoked.includes(figureUrl(first)), false);
  assert.equal(created.length, 2);
  assert.equal(revoked.includes(created[1]), true);
  native.documents.delete('b2');
  act(() => reader.seen().showNewest());
  await waitFor(() => assert.ok(reader.seen().version?.doc && reader.seen().version?.buildId === 'b2'));
  assert.equal(reader.seen().error, null);
});

test('a malformed asset releases assets already decoded and reports an error without invented document content', async t => {
  const { native, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const payload = documentPayload('b1');
  native.documents.set('b1', { ...payload, assets: [...payload.assets, { path: 'broken.png', mimeType: 'image/png', base64: 'not valid base64!' }] });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().error));
  assert.equal(reader.seen().version, null);
  assert.equal(reader.seen().kept, null);
  assert.equal(created.length, 1);
  assert.deepEqual(revoked, created);
});

test('choosing Original while a new document is being read prevents its late answer from creating resources', async t => {
  const { native, emit, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  native.builds.push(b2);
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  assert.equal(reader.seen().loading, true);
  act(() => reader.seen().showOriginal());
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.equal(native.selected, null));
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().version, null);
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.equal(created.length, 1);
  reader.view.unmount();
  assert.deepEqual(revoked, created);
});

test('an account change discards an in-flight document before creating its figure URLs', async t => {
  const { native, open, setAccount, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const pending = gate();
  native.gates.set('document:reader:arxiv:1', pending.promise);
  const reader = open();
  await act(async () => {
    await setAccount('another-reader');
    native.builds = [b2];
    native.selected = 'b2';
    native.revision = 's2';
    reader.turnTo('arxiv:1', 'another-reader');
  });
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(reader.seen().version?.buildId, 'b2');
  await act(async () => { pending.open(); await pending.promise; });
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(created.length, 1);
  reader.view.unmount();
  assert.deepEqual(revoked, created);
});

test('reading the same immutable build again preserves its live figure URLs', async t => {
  const { native, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const image = figureUrl(reader.seen().version?.doc);
  act(() => reader.seen().markShown('b1'));
  reader.refreshScope();
  await waitFor(() => assert.equal(native.documentReads.length, 2));
  assert.equal(figureUrl(reader.seen().version?.doc), image);
  assert.deepEqual(created, [image], 'an immutable build does not allocate replacement assets');
  assert.equal(revoked.includes(image), false);
  reader.view.unmount();
  assert.deepEqual(revoked, created);
});

test('switching from a loaded account to one without a document releases the first account’s figures', async t => {
  const { native, open, setAccount, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.seen().markShown('b1'));
  const image = figureUrl(reader.seen().version?.doc);
  await act(async () => {
    await setAccount('another-reader');
    native.builds = [];
    native.selected = null;
    reader.turnTo('arxiv:1', 'another-reader');
  });
  assert.equal(reader.seen().kept, null);
  assert.equal(reader.seen().version, null);
  assert.equal(reader.seen().available, false);
  assert.deepEqual(revoked, [image], 'the previously shown private document is released on account change');
  reader.view.unmount();
  assert.deepEqual(revoked, created, 'account cleanup and unmount do not revoke the same URL twice');
});

test('a saved legacy version without native text leaves the newer readable version available', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  native.documentErrors.set('b1', new Error('This saved build has only a PDF. Build the source again for native text.'));
  const reader = open();
  await waitFor(() => assert.match(reader.seen().error ?? '', /only a PDF/));
  assert.equal(reader.seen().available, true, 'the successfully read newest build remains selectable');
  assert.equal(reader.seen().showing, false);
  act(() => reader.seen().showEdited());
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().error, null);
});

test('a late local language result cannot replace a newer document or retain the older figure', async t => {
  const { native, emit, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const unknownLanguage = (id: string) => {
    const payload = documentPayload(id);
    return { ...payload, html: payload.html.replace(' lang="en"', '') };
  };
  native.documents.set('b1', unknownLanguage('b1'));
  native.documents.set('b2', unknownLanguage('b2'));
  native.language = 'es';
  const pending = gate();
  native.gates.set('languages', pending.promise);
  const reader = open();
  await waitFor(() => assert.equal(native.languageReads.length, 1));
  assert.equal(created.length, 1);
  native.builds.push(b2);
  native.language = 'fr';
  native.gates.delete('languages');
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.ok(reader.seen().version?.doc && reader.seen().version?.buildId === 'b2'));
  assert.equal(reader.seen().version?.doc?.body.find(block => block.t === 'p')?.lang, 'fr');
  await act(async () => { pending.open(); await pending.promise; });
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().error, null);
  await waitFor(() => assert.equal(revoked.includes(created[0]), true));
  assert.equal(revoked.includes(figureUrl(reader.seen().version?.doc)), false);
});

test('an unavailable local language detector preserves readable text with its language unknown', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const payload = documentPayload('b1');
  native.documents.set('b1', { ...payload, html: payload.html.replace(' lang="en"', '') });
  native.languageError = new Error('The system language recognizer is unavailable.');
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.equal(native.languageReads.length, 1);
  assert.equal(reader.seen().error, null);
  const paragraph = reader.seen().version?.doc?.body.find(block => block.t === 'p');
  assert.equal(paragraph && plainText(paragraph.children), 'Text from b1 with native formatting.');
  assert.equal(paragraph?.lang, undefined);
});

test('closing during local language recognition releases the pending document’s figure', async t => {
  const { native, open, created, revoked } = await macReader(t, { builds: [b1], selected: 'b1' });
  const payload = documentPayload('b1');
  native.documents.set('b1', { ...payload, html: payload.html.replace(' lang="en"', '') });
  const pending = gate();
  native.gates.set('languages', pending.promise);
  const reader = open();
  await waitFor(() => assert.equal(native.languageReads.length, 1));
  assert.equal(created.length, 1);
  reader.view.unmount();
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.deepEqual(revoked, created));
});


test('a PDF attached while Reader prepares the text stays available on that build', async t => {
  for (const opening of ['publication', 'reopen', 'pending lookup'] as const) await t.test(opening, async t => {
    const saved: Build = { ...b1, source: 'reader', hasPdf: false };
    const { native, open, emit } = await macReader(t, { builds: [saved], selected: opening === 'publication' ? null : 'b1' });
    native.documents.set('b1', { native: {
      abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Saved paragraph.' }] }], references: [], notes: [],
    } });
    const pending = gate();
    native.gates.set(opening === 'pending lookup' ? 'latest-answer:arxiv:1' : 'languages', pending.promise);
    const reader = open();
    if (opening === 'publication') {
      await waitFor(() => assert.ok(reader.seen().editorReady));
      native.selected = 'b1';
      act(() => emit('editor-reader-opened', { buildId: 'b1' }));
    }
    if (opening === 'pending lookup') {
      await waitFor(() => assert.deepEqual(native.documentReads, ['b1']));
      native.gates.delete('latest-answer:arxiv:1');
    } else {
      await waitFor(() => assert.deepEqual(native.languageReads, [['Saved paragraph.']]));
    }
    saved.hasPdf = true;
    await act(async () => emit('editor-reader-pdf-attached', { buildId: 'b1' }));
    await act(async () => { pending.open(); await pending.promise; });
    assert.ok(reader.seen().kept?.doc);
    assert.equal(reader.seen().kept?.hasPdf, true);
    assert.deepEqual(native.pdfReads, []);
    act(() => reader.showPdf(true));
    await waitFor(() => assert.ok(reader.seen().pdf.url));
    assert.deepEqual(native.pdfReads, ['b1']);
  });
});

test('a PDF attached to a newer build stays out of the selected Reader text', async t => {
  const { native, open, emit } = await macReader(t, {
    builds: [{ ...b1, source: 'reader', hasPdf: false }, { ...b2, source: 'reader', hasPdf: false }], selected: 'b1',
  });
  native.documents.set('b1', { native: {
    abstract: [], body: [{ t: 'p', children: [{ t: 'text', text: 'Selected paragraph.' }] }], references: [], notes: [],
  } });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  native.builds[1].hasPdf = true;
  await act(async () => emit('editor-reader-pdf-attached', { buildId: 'b2' }));
  await act(async () => reader.showPdf(true));
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.equal(reader.seen().kept?.hasPdf, false);
  assert.deepEqual(native.pdfReads, []);
});

/** Two saved versions with Reader text and no PDF, `b1` on screen. */
async function withoutPdf(t: TestContext) {
  const saved: Build[] = [{ ...b1, source: 'reader', hasPdf: false }, { ...b2, source: 'reader', hasPdf: false }];
  const mac = await macReader(t, { builds: saved, selected: 'b1' });
  let cancellations = 0;
  const reader = mac.open(undefined, undefined, () => { cancellations++; reader.showPdf(false); });
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  /** What the Mac app does when a compile succeeds: the build has its PDF, and says so. */
  const attach = (buildId: string) => {
    saved.find(build => build.buildId === buildId)!.hasPdf = true;
    mac.emit('editor-reader-pdf-attached', { buildId });
  };
  return { ...mac, saved, reader, attach, cancellations: () => cancellations };
}
const flush = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });

test('a version without a PDF has it prepared only when its PDF is chosen, once however often the view changes', async t => {
  const { native, reader, attach } = await withoutPdf(t);
  await flush();
  assert.deepEqual(native.pdfBuilds, [], 'reading the text prepares nothing');
  const compiling = gate();
  native.pdfAnswers.push(compiling.promise.then(() => ({ status: 'attached' })));
  act(() => reader.showPdf(true));
  assert.deepEqual(reader.seen().pdf.build, { error: null });
  act(() => reader.showPdf(false));
  act(() => reader.showPdf(true));
  act(() => reader.refreshScope());
  await waitFor(() => assert.equal(native.pdfBuilds.length, 1));
  await flush();
  assert.equal(native.pdfBuilds.length, 1);
  assert.deepEqual(native.cancelled, [], 'going back to the text does not stop it');
  await act(async () => { attach('b1'); compiling.open(); await compiling.promise; });
  assert.equal(reader.seen().pdf.build, null);
  assert.deepEqual(native.pdfReads, [], 'attached while the text is read, it waits for the PDF view');
  act(() => reader.showPdf(true));
  await waitFor(() => assert.ok(reader.seen().pdf.url));
  assert.equal(native.pdfBuilds.length, 1);
});

test('an answer without its event attaches the PDF, and a version with a PDF is never compiled', async t => {
  const { native, saved, reader } = await withoutPdf(t);
  native.pdfAnswers.push(Promise.resolve({ status: 'attached' }));
  act(() => reader.showPdf(true));
  await waitFor(() => assert.ok(reader.seen().pdf.url));
  assert.equal(native.pdfBuilds.length, 1);
  saved[1].hasPdf = true;
  await act(async () => { reader.seen().showEdited('b2'); });
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  await waitFor(() => assert.ok(native.pdfReads.includes('b2')));
  assert.equal(native.pdfBuilds.length, 1);
});

test('a PDF that cannot be prepared says why, stays failed until Try again, and then is prepared', async t => {
  const { native, reader } = await withoutPdf(t);
  // The saved text can no longer be read, so nothing is left to print.
  native.documentErrors.set('b1', new Error('The saved document is incomplete.'));
  native.pdfAnswers.push(Promise.resolve({ status: 'failed', reason: 'no_tex' }));
  act(() => reader.showPdf(true));
  await waitFor(() => assert.match(reader.seen().pdf.build?.error ?? '', /No LaTeX installation was found/));
  act(() => reader.showPdf(false));
  act(() => reader.showPdf(true));
  await flush();
  assert.equal(native.pdfBuilds.length, 1, 'opening the PDF again does not try by itself');
  assert.match(reader.seen().pdf.build?.error ?? '', /No LaTeX installation was found/);
  native.pdfAnswers.push(Promise.resolve({ status: 'attached' }));
  act(() => reader.seen().retryPdf());
  assert.deepEqual(reader.seen().pdf.build, { error: null });
  await waitFor(() => assert.ok(reader.seen().pdf.url));
  assert.equal(native.pdfBuilds.length, 2);
});

test('Cancel stops the compile and choosing PDF again starts another', async t => {
  const { native, reader, cancellations } = await withoutPdf(t);
  act(() => reader.showPdf(true));
  await waitFor(() => assert.equal(native.pdfBuilds.length, 1));
  await act(async () => { reader.seen().cancelPdf(); });
  await waitFor(() => assert.equal(cancellations(), 1));
  assert.deepEqual(native.cancelled, [native.pdfBuilds[0].requestId]);
  await flush();
  assert.equal(native.pdfBuilds.length, 1);
  act(() => reader.showPdf(true));
  await waitFor(() => assert.equal(native.pdfBuilds.length, 2));
  assert.deepEqual(reader.seen().pdf.build, { error: null });
});

test('a PDF that gives way to another version’s is not taken for a cancel: it waits its turn, and Cancel still works', async t => {
  for (const then of ['resumes', 'cancelled'] as const) await t.test(then, async t => {
    const { native, reader, attach, cancellations, prepareReaderPdf, latexEditor } = await withoutPdf(t);
    act(() => reader.showPdf(true));
    await waitFor(() => assert.equal(native.pdfBuilds.length, 1));
    const other = gate();
    native.pdfAnswers.push(other.promise.then(() => ({ status: 'attached' })), Promise.resolve({ status: 'attached' }));
    // What the Editor's Build does for the version it has open.
    let editor!: ReturnType<typeof prepareReaderPdf>;
    await act(async () => { editor = prepareReaderPdf(latexEditor, { uid: 'reader', paperKey: 'arxiv:1' }, 'b2', 'Edited paper'); });
    await flush();
    assert.deepEqual(native.pdfBuilds.map(({ buildId }) => buildId), ['b1', 'b2']);
    assert.equal(cancellations(), 0, 'nobody pressed Cancel, so the PDF view stays');
    assert.deepEqual(reader.seen().pdf.build, { error: null });
    if (then === 'cancelled') {
      await act(async () => { reader.seen().cancelPdf(); });
      assert.equal(cancellations(), 1);
      assert.deepEqual(native.cancelled, [native.pdfBuilds[0].requestId], 'the other version’s compile goes on');
    }
    await act(async () => { other.open(); await editor; });
    await flush();
    if (then === 'resumes') {
      assert.deepEqual(native.pdfBuilds.map(({ buildId }) => buildId), ['b1', 'b2', 'b1']);
      await act(async () => attach('b1'));
      await waitFor(() => assert.ok(reader.seen().pdf.url));
    } else assert.equal(native.pdfBuilds.length, 2);
  });
});

test('a compile that ends after the reader has left its version says nothing about the one on screen', async t => {
  for (const leave of ['version', 'original', 'paper'] as const) await t.test(leave, async t => {
    const { native, reader, attach, cancellations } = await withoutPdf(t);
    const compiling = gate();
    native.documentErrors.set('b1', new Error('Nothing to print.'));
    native.pdfAnswers.push(compiling.promise.then(() => ({ status: 'failed', reason: 'no_tex' })));
    act(() => reader.showPdf(true));
    await waitFor(() => assert.equal(native.pdfBuilds.length, 1));
    act(() => reader.showPdf(false));
    if (leave === 'version') {
      await act(async () => { reader.seen().showEdited('b2'); });
      await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
    }
    if (leave === 'original') await act(async () => { reader.seen().showOriginal(); });
    if (leave === 'paper') await act(async () => { reader.turnTo('arxiv:2'); });
    await act(async () => { compiling.open(); await compiling.promise; });
    await flush();
    assert.equal(reader.seen().pdf.build?.error ?? null, null);
    assert.equal(cancellations(), 0);
    await act(async () => { attach('b1'); });
    if (leave === 'version') assert.equal(reader.seen().kept?.hasPdf, false, 'the PDF belongs to the other version');
    assert.equal(native.pdfBuilds.length, 1, 'nothing compiles while the text is read');
    assert.deepEqual(native.pdfReads, []);
  });
});

test('optional PDF reads only the displayed build and releases its URL with the document', async t => {
  const { native, open, created, revoked } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.deepEqual(native.pdfReads, []);
  act(() => reader.showPdf(true));
  await waitFor(() => assert.ok(reader.seen().pdf?.url));
  const pdf = reader.seen().pdf.url!;
  assert.deepEqual(native.pdfReads, ['b1']);
  assert.equal(reader.seen().version?.buildId, 'b1');
  act(() => reader.showPdf(false));
  act(() => reader.showPdf(true));
  assert.equal(reader.seen().pdf.url, pdf);
  assert.deepEqual(native.pdfReads, ['b1'], 'returning to PDF reuses the same immutable build');
  assert.ok(!revoked.includes(pdf));
  reader.view.unmount();
  assert.equal(revoked.filter(url => url === pdf).length, 1);
  assert.deepEqual(new Set(created), new Set(revoked));
});

test('a newer document wins over an older pending PDF response', async t => {
  const { native, emit, open, created, revoked } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const pending = gate();
  native.gates.set('pdf:b1', pending.promise);
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.showPdf(true));
  await waitFor(() => assert.deepEqual(native.pdfReads, ['b1']));
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.ok(reader.seen().pdf?.url && reader.seen().version?.buildId === 'b2'));
  const latest = reader.seen().pdf.url;
  const count = created.length;
  await act(async () => { pending.open(); await pending.promise; });
  assert.equal(created.length, count, 'a stale response cannot create a blob URL');
  assert.equal(reader.seen().pdf.url, latest);
  assert.ok(!revoked.includes(latest!));
});

test('pending PDF reads are discarded after account changes, Original, or unmount', async t => {
  for (const leave of ['account', 'original', 'unmount'] as const) await t.test(leave, async t => {
    const { native, open, created, setAccount } = await macReader(t, { builds: [b1], selected: 'b1' });
    const pending = gate();
    native.gates.set('pdf:b1', pending.promise);
    const reader = open();
    await waitFor(() => assert.ok(reader.seen().version?.doc));
    act(() => reader.showPdf(true));
    await waitFor(() => assert.equal(native.pdfReads.length, 1));
    if (leave === 'account') { await setAccount('other'); act(() => reader.turnTo('arxiv:2', 'other')); }
    if (leave === 'original') act(() => reader.seen().showOriginal());
    if (leave === 'unmount') reader.view.unmount();
    await act(async () => { await Promise.resolve(); });
    const count = created.length;
    await act(async () => { pending.open(); await pending.promise; });
    assert.equal(created.length, count);
    if (leave !== 'unmount') assert.equal(reader.seen().pdf?.url, null);
  });
});

test('a failed optional PDF keeps readable text and retries that same build', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  native.pdfErrors.set('b1', new Error('The saved PDF could not be read.'));
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const doc = reader.seen().version?.doc;
  act(() => reader.showPdf(true));
  await waitFor(() => assert.equal(reader.seen().pdf?.error, 'The saved PDF could not be read.'));
  assert.equal(reader.seen().version?.doc, doc);
  assert.equal(reader.seen().error, null);
  native.pdfErrors.clear();
  act(() => reader.seen().retryPdf());
  await waitFor(() => assert.ok(reader.seen().pdf?.url));
  assert.equal(reader.seen().pdf.error, null);
  assert.deepEqual(native.pdfReads, ['b1', 'b1']);
});


test('returning to the known cached version displays text before native persistence finishes', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const doc = reader.seen().version?.doc;
  act(() => reader.seen().showOriginal());
  await waitFor(() => assert.deepEqual(native.kept, [null]));
  const pending = gate();
  native.gates.set('select:b1', pending.promise);
  act(() => reader.seen().showEdited());
  await waitFor(() => assert.equal(reader.seen().showing, true, 'confirmed cached text is visible without waiting for selection persistence'));
  assert.equal(reader.seen().version?.doc, doc);
  assert.deepEqual(native.kept, [null]);
  await act(async () => { pending.open(); await pending.promise; });
  await waitFor(() => assert.deepEqual(native.kept, [null, 'b1']));
  assert.deepEqual(native.documentReads, ['b1']);
});


test('an optional PDF response for a different build cannot appear beneath My version', async t => {
  const { native, open, created } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  native.pdfBuildIds.set('b1', 'b2');
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const count = created.length;
  act(() => reader.showPdf(true));
  await waitFor(() => assert.match(reader.seen().pdf?.error ?? '', /PDF for this version is no longer available/));
  assert.equal(created.length, count);
  assert.equal(reader.seen().pdf.url, null);
  assert.equal(reader.seen().version?.buildId, 'b1');
});

test('interrupting Go after native selection starts keeps the displayed and persisted versions together', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  const pending = gate();
  native.gates.set('select:b1', pending.promise);
  const gates = t.mock.method(native.gates, 'get');
  const controller = new AbortController();
  const go = reader.seen().openForChange('b1', controller.signal);
  await waitFor(() => assert.ok(gates.mock.calls.some(call => call.arguments[0] === 'select:b1')));
  controller.abort();
  await act(async () => { pending.open(); assert.equal(await go, false); });
  assert.equal(native.selected, 'b1');
  assert.equal(reader.seen().showing, true);
  assert.equal(reader.seen().version?.buildId, native.selected);
});

test('Open in Reader waits for text readiness and preserves keyboard intent without an event echo', async t => {
  const { native, open, openedWith } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  let opening: Promise<boolean>;
  act(() => { opening = reader.seen().openInReader('b1', false); });
  await waitFor(() => assert.equal(reader.seen().loading, true));
  assert.deepEqual(openedWith, []);
  assert.equal(reader.seen().showing, false);
  await act(async () => { pending.open(); await opening!; });
  assert.ok(reader.seen().version?.doc);
  assert.deepEqual(openedWith, [false]);
  assert.deepEqual(native.kept, ['b1']);
});

test('opening a new Editor build refreshes latest metadata despite suppressing its own event echo', async t => {
  const { native, open, openedWith } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  native.builds.push(b2);
  native.revision = b2.sourceRevision;
  await act(async () => { assert.equal(await reader.seen().openInReader('b2', false), true); });
  const newer = reader.seen().kept?.newer;
  act(() => reader.seen().showNewest());
  await waitFor(() => assert.equal(native.kept.length, 2));
  assert.deepEqual({ newer, selected: native.selected, choices: native.kept }, {
    newer: false, selected: 'b2', choices: ['b2', 'b2'],
  }, 'the previous build cannot appear newer or become the Show newest destination');
  assert.match(reader.seen().kept?.doc?.body.map(block => block.t === 'p' ? plainText(block.children) : '').join('') ?? '', /Text from b2/);
  assert.equal(reader.seen().error, null);
  assert.deepEqual(openedWith, [false], 'the suppressed echo must not navigate twice');
});

test('a delayed metadata refresh cannot label the previous build newer or select it', async t => {
  for (const trigger of ['editor', 'live'] as const) await t.test(trigger, async t => {
    const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
    const reader = open();
    await waitFor(() => assert.ok(reader.seen().version?.doc));
    native.builds.push(b2);
    native.revision = b2.sourceRevision;
    const held = gate();
    t.after(() => held.open());
    native.gates.set('latest-answer:arxiv:1', held.promise);
    let opening = Promise.resolve(true);
    act(() => {
      if (trigger === 'editor') opening = reader.seen().openInReader('b2', false);
      else reader.seen().showEdited('b2');
    });
    await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
    assert.equal(reader.seen().kept?.newer, false);
    assert.equal(reader.seen().available, true);
    await act(async () => { reader.seen().showNewest(); });
    assert.deepEqual(native.kept, ['b2'], 'an unconfirmed latest pointer cannot select the obsolete build');
    await act(async () => { held.open(); assert.equal(await opening, true); });
    act(() => reader.seen().showNewest());
    await waitFor(() => assert.deepEqual(native.kept, ['b2', 'b2']));
    assert.equal(reader.seen().kept?.newer, false);
  });
});

test('fresh metadata restores the newer build after an intentional older comparison', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const held = gate();
  t.after(() => held.open());
  native.gates.set('latest-answer:arxiv:1', held.promise);
  await act(async () => { assert.equal(await reader.seen().openInReader('b1', false), true); });
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.equal(reader.seen().kept?.newer, false, 'a successful choice invalidates the previously cached latest pointer');
  await act(async () => { held.open(); });
  await waitFor(() => assert.equal(reader.seen().kept?.newer, true));
  act(() => reader.seen().showNewest());
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  assert.deepEqual(native.kept, ['b1', 'b2']);
});

test('a live annotation build reads its publication only after native selection commits', async t => {
  const { native, open, openedWith } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const next: Build = { ...b2, annotationsRevision: 'annotations-2' };
  native.builds.push(next);
  native.revision = b2.sourceRevision;
  const selecting = gate();
  native.gates.set('select:b2', selecting.promise);
  await act(async () => { reader.seen().showEdited('b2'); });
  assert.deepEqual(native.documentReads, ['b1'], 'reading before selection would cache a document without its publication');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.equal(reader.seen().loading, true);
  // Native selection attaches the new publication before announcing and returning the choice.
  next.publication = { changeId: 'notes-2', kind: 'annotations', canUndo: false, previousBuildId: 'b1' };
  await act(async () => { selecting.open(); });
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  assert.equal(reader.seen().kept?.publication?.changeId, 'notes-2');
  assert.equal(reader.seen().kept?.annotationsRevision, 'annotations-2');
  assert.equal(reader.seen().kept?.newer, false);
  assert.match(reader.seen().kept?.doc?.body.map(block => block.t === 'p' ? plainText(block.children) : '').join('') ?? '', /Text from b2/);
  assert.deepEqual(native.kept, ['b2']);
  assert.deepEqual(openedWith, [], 'automatic updates retain the current Reader tab');
});

test('a refused explicit build choice keeps the readable document without a pending load', async t => {
  const { native, open } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => {
    native.gates.set('select:b2', Promise.reject(new Error('Choice write failed.')));
    reader.seen().showEdited('b2');
  });
  await waitFor(() => assert.match(reader.seen().error ?? '', /choice could not be kept/));
  assert.equal(reader.seen().loading, false);
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.deepEqual(native.documentReads, ['b1']);
  assert.deepEqual(native.kept, []);
});

test('returning to Original cancels a late Open in Reader arrival', async t => {
  const { native, open, openedWith } = await macReader(t, { builds: [b1], selected: null });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  const pending = gate();
  native.gates.set('document:arxiv:1', pending.promise);
  let opening: Promise<boolean>;
  act(() => { opening = reader.seen().openInReader('b1', true); });
  await waitFor(() => assert.equal(reader.seen().loading, true));
  act(() => reader.seen().showOriginal());
  await act(async () => { pending.open(); await opening!; });
  assert.deepEqual(openedWith, []);
  assert.equal(reader.seen().showing, false);
});


test('a ready document respects a newer Listen choice for native and button publication', async t => {
  for (const trigger of ['native', 'button'] as const) await t.test(trigger, async t => {
    const { native, emit, open, openedTabs } = await macReader(t, { builds: [b1], selected: null });
    const reader = open();
    await waitFor(() => assert.equal(reader.seen().available, true));
    const pending = gate();
    native.gates.set('document:arxiv:1', pending.promise);
    let opening: Promise<boolean> = Promise.resolve(false);
    act(() => {
      if (trigger === 'native') emit('editor-reader-opened', { buildId: 'b1' });
      else opening = reader.seen().openInReader('b1', true);
    });
    await waitFor(() => assert.equal(reader.seen().loading, true));
    act(() => reader.chooseTab('listen'));
    await act(async () => { pending.open(); await opening; });
    await waitFor(() => assert.equal(openedTabs.length, 1));
    assert.deepEqual(openedTabs, ['listen']);
  });
});

test('a native publication read failure exposes retry for the failed build before navigating', async t => {
  const { native, emit, open, openedWith } = await macReader(t, { builds: [b1, b2], selected: null });
  native.documentErrors.set('b1', new Error('The saved document cannot be read.'));
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().available, true));
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await waitFor(() => assert.equal(reader.seen().error, 'The saved document cannot be read.'));
  assert.deepEqual(openedWith, []);
  assert.ok(reader.seen().retryOpen);
  native.documentErrors.clear();
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.deepEqual(openedWith, [false]));
  assert.equal(reader.seen().kept?.buildId, 'b1', 'retry opens the requested build, not a newer one');
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().retryOpen, null);
});

test('a later choice-persistence failure cannot reuse an older failed build retry', async t => {
  const { native, emit, open } = await macReader(t, { builds: [b1, b2], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  native.documentErrors.set('b1', new Error('Older build read failed.'));
  act(() => emit('editor-reader-opened', { buildId: 'b1' }));
  await waitFor(() => assert.equal(reader.seen().error, 'Older build read failed.'));
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.equal(reader.seen().error, null));
  act(() => {
    native.gates.set('select:b2', Promise.reject(new Error('Choice write failed.')));
    reader.seen().showEdited('b2');
  });
  await waitFor(() => assert.match(reader.seen().error ?? '', /choice could not be kept/));
  native.gates.delete('select:b2');
  native.documentErrors.clear();
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.deepEqual(native.kept, ['b2']));
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().version?.buildId, 'b2', 'retry must not switch to unrelated failed b1');
});

test('Undo invalidates a metadata response captured before restoration', async t => {
  const { native, open, emit } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const held = gate();
  native.gates.set('latest-answer:arxiv:1', held.promise);
  await act(async () => { emit('editor-project-changed', {}); await Promise.resolve(); });
  native.builds = [];
  native.selected = null;
  await act(async () => { assert.equal(await reader.seen().restore({ selected: null, latest: null }), true); });
  assert.equal(reader.seen().available, false);
  await act(async () => { held.open(); await Promise.resolve(); });
  assert.equal(reader.seen().available, false, 'An obsolete metadata reply cannot resurrect the build discarded by Undo');
});

test('a stale restore callback cannot cancel the next paper initial read', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const oldRestore = reader.seen().restore;
  const held = gate();
  native.gates.set('document:arxiv:other', held.promise);
  act(() => reader.turnTo('arxiv:other'));
  await act(async () => { assert.equal(await oldRestore({ selected: null, latest: null }), false); });
  await act(async () => { held.open(); });
  await waitFor(() => assert.equal(Boolean(reader.seen().version?.doc), true, 'An obsolete callback cannot invalidate the active paper read'));
});

test('a restore callback after unmount cannot allocate a document or report success', async t => {
  const { open, created } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const oldRestore = reader.seen().restore;
  const allocated = created.length;
  reader.view.unmount();
  const restored = await oldRestore({ selected: readerBuild(b1), latest: readerBuild(b1) });
  assert.equal(restored, false, 'An unmounted Reader cannot acknowledge a restored document');
  assert.equal(created.length, allocated, 'No new object URLs may outlive the unmounted owner');
});


test('a stale Open in Reader callback cannot publish or cancel the current paper load', async t => {
  const { native, open, created } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const oldOpen = reader.seen().openInReader;
  const held = gate();
  native.gates.set('document:arxiv:other', held.promise);
  act(() => reader.turnTo('arxiv:other'));
  await act(async () => { assert.equal(await oldOpen('b1', false), false); });
  await act(async () => { held.open(); });
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  assert.deepEqual(native.kept, []);
  const afterClose = reader.seen().openInReader;
  reader.view.unmount();
  const allocated = created.length;
  assert.equal(await afterClose('b1', false), false);
  assert.equal(created.length, allocated);
  assert.deepEqual(native.kept, []);
});


test('canceling an incoming layout keeps Original selected and releases the unshown build’s figures', async t => {
  const { open, revoked } = await macReader(t, { builds: [b1, b2], selected: 'b1' });
  const held = gate();
  let incoming = '';
  const reader = open(undefined, doc => {
    if (doc?.sourceUrl !== 'papertok-editor://b2') return undefined;
    incoming = figureUrl(doc);
    return held.promise;
  });
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, b1.buildId));
  let opening!: Promise<boolean>;
  act(() => { opening = reader.seen().openInReader('b2', true); });
  await waitFor(() => assert.ok(incoming));
  assert.equal(reader.seen().kept?.buildId, b1.buildId);
  assert.equal(reader.seen().showing, true);
  act(() => { reader.seen().showOriginal(); });
  await act(async () => { held.open(); assert.equal(await opening, false); });
  assert.equal(reader.seen().showing, false);
  assert.ok(revoked.includes(incoming));
});

const pdfOnly = (build: Build): Build => ({ ...build, textAvailable: false, pdfOnly: true, readerError: 'This template could not be converted to Reader text.' });
// A record from before PDF-only versions, or a damaged one: no Reader text and no conversion error, so
// the Mac app describes it with its rebuild hint and does not call it PDF only.
const oldRecord = (build: Build): Build => ({ ...build, textAvailable: false, readerError: 'Rebuild this source to create native reader text.' });

test('a version without Reader text loads as PDF only', async t => {
  const { native, open } = await macReader(t, { builds: [pdfOnly(b1)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().showing, true));
  const version = reader.seen().version;
  assert.equal(version?.buildId, 'b1');
  assert.equal(version?.pdfOnly, true);
  assert.equal(version?.doc, null, 'the original text is never presented as My version');
  assert.ok(reader.seen().pdf.url, 'the PDF is read without the PDF view being chosen');
  assert.equal(reader.seen().loading, false);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().failedBuild, null);
  assert.deepEqual(native.pdfReads, ['b1']);
  assert.deepEqual(native.documentReads, []);
});

test('a version that stops converting after an edit becomes PDF only, not unreadable', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.revision = 's2';
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  native.compile = async () => { native.builds.push(pdfOnly(b2)); return { success: true, buildId: 'b2' }; };
  let shown: boolean | undefined;
  await act(async () => { shown = await reader.seen().updateFromSource(new AbortController().signal); });
  assert.equal(shown, true);
  assert.equal(native.selected, 'b2');
  assert.deepEqual(native.guardedSelections, ['s2']);
  assert.equal(reader.seen().kept?.buildId, 'b2');
  assert.equal(reader.seen().kept?.pdfOnly, true);
  assert.equal(reader.seen().kept?.doc, null);
  assert.equal(reader.seen().kept?.stale, false);
  assert.ok(reader.seen().pdf.url);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().failedBuild, null);
});

test('a PDF that cannot be read still reports the build as failed', async t => {
  const { native, open } = await macReader(t, { builds: [pdfOnly(b1)], selected: 'b1' });
  native.pdfErrors.set('b1', new Error('The saved PDF is incomplete or changed. Build the source again.'));
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().failedBuild, 'b1'));
  assert.equal(reader.seen().error, 'The saved PDF is incomplete or changed. Build the source again.');
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().pdf.url, null);
  assert.ok(reader.seen().retryOpen);
  native.pdfErrors.clear();
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.equal(reader.seen().version?.pdfOnly, true));
  assert.equal(reader.seen().showing, true);
  assert.ok(reader.seen().pdf.url);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().failedBuild, null);
});

test('a PDF-only version is not reported as pruned', async t => {
  const { native, emit, open } = await macReader(t, { builds: [b1, pdfOnly(b2)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  // The agent selects the PDF-only build; the reader learns only its id.
  native.selected = 'b2';
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b2'));
  assert.equal(reader.seen().version?.pdfOnly, true);
  assert.equal(reader.seen().version?.doc, null);
  assert.ok(reader.seen().pdf.url);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().failedBuild, null);
});

test('a newer PDF-only build counts as newer', async t => {
  const { open } = await macReader(t, { builds: [b1, pdfOnly(b2)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  await waitFor(() => assert.equal(reader.seen().kept?.newer, true));
  assert.equal(reader.seen().kept?.pdfOnly, false);
});

test('switching back to a version with text loads its document', async t => {
  const { native, open } = await macReader(t, { builds: [b1, pdfOnly(b2)], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().version?.pdfOnly, true));
  act(() => reader.seen().showEdited('b1'));
  await waitFor(() => assert.equal(reader.seen().kept?.buildId, 'b1'));
  assert.equal(reader.seen().version?.pdfOnly, false);
  assert.match(reader.seen().version?.doc?.body.map(block => block.t === 'p' ? plainText(block.children) : '').join('') ?? '', /Text from b1/);
  assert.equal(reader.seen().pdf.url, null, 'the PDF of a version with text waits for the PDF view');
  assert.equal(native.selected, 'b1');
  assert.deepEqual(native.documentReads, ['b1']);
  assert.equal(reader.seen().error, null);
});

test('a PDF that cannot be read when chosen keeps the version on screen and reports the build as failed', async t => {
  const { native, open } = await macReader(t, { builds: [b1, pdfOnly(b2)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  native.pdfErrors.set('b2', new Error('The saved PDF is incomplete or changed. Build the source again.'));
  act(() => reader.seen().showEdited('b2'));
  await waitFor(() => assert.equal(reader.seen().failedBuild, 'b2'));
  assert.equal(reader.seen().error, 'The saved PDF is incomplete or changed. Build the source again.');
  assert.equal(reader.seen().version?.buildId, 'b1');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.ok(reader.seen().kept?.doc, 'the previous version stays displayed');
  assert.equal(reader.seen().showing, true);
  assert.deepEqual(native.pdfReads, ['b2']);
});

test('an old build without Reader text is not newer', async t => {
  const { open } = await macReader(t, { builds: [b1, oldRecord(b2)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  assert.equal(reader.seen().kept?.newer, false);
});

test('Update Reader rebuilds an old build without Reader text instead of showing it', async t => {
  const { native, open } = await macReader(t, { builds: [b1, oldRecord(b2)], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().kept?.doc));
  const b3 = { buildId: 'b3', builtAt: '2026-12-02T12:00:00Z', sourceRevision: 's2' };
  let compiles = 0;
  native.compile = async () => { compiles++; native.builds.push(b3); return { success: true, buildId: 'b3' }; };
  let shown: boolean | undefined;
  await act(async () => { shown = await reader.seen().updateFromSource(new AbortController().signal); });
  assert.equal(compiles, 1);
  assert.equal(shown, true);
  assert.equal(native.selected, 'b3');
  assert.equal(reader.seen().kept?.buildId, 'b3');
  assert.equal(reader.seen().kept?.pdfOnly, false);
  assert.ok(reader.seen().kept?.doc);
  assert.deepEqual(native.pdfReads, []);
});

// The published paper My version is composed over (synthetic LaTeXML, not captured). Its language is
// not marked, so this Mac's recognizer is asked for it.
const publishedBase: PassageBase = {
  format: 'latexml', source: 'arxiv', url: 'https://arxiv.org/html/2612.00003v1',
  document: `<html><body><article class="ltx_document">
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Results</h2>
<div id="S1.p1" class="ltx_para"><p class="ltx_p">The first test passed without trouble.</p></div>
<div id="S1.p2" class="ltx_para"><p class="ltx_p">The second test failed twice before passing.</p></div>
</section></article></body></html>`,
};

/** An accepted translation of the first paragraph, as the Mac app stored it. */
const ACCEPTED_TRANSLATION: PassageChange = { id: '0123456789abcdef', operations: [{
  from: 1, to: 1, head: 0, tail: 0, latex: 'La primera prueba pasó sin problemas.', citations: {}, labels: {},
  was: { letters: 32, start: 'thefirsttestpassedwithou', end: 'testpassedwithouttrouble' },
  shown: { letters: 31, start: 'laprimerapruebapasósinpr', end: 'rapruebapasósinproblemas' },
}] };

test('a composed version loads as Reader text, not PDF only', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.documents.set('b1', { passages: { base: publishedBase, changes: [ACCEPTED_TRANSLATION] } });
  native.language = 'es';
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  const version = reader.seen().version;
  const doc = version?.doc;
  assert.ok(doc);
  assert.equal(version?.pdfOnly, false);
  assert.equal(doc.source, 'editor');
  assert.equal(doc.sourceUrl, 'papertok-editor://b1');
  const paragraphs = doc.body.flatMap(block => (block.t === 'p' ? [block] : []));
  assert.deepEqual(paragraphs.map(block => plainText(block.children)), ['La primera prueba pasó sin problemas.', 'The second test failed twice before passing.']);
  assert.equal(native.languageReads.length, 1, 'its languages are recognized on this Mac');
  assert.equal(paragraphs[0].lang, 'es');
  assert.equal(doc.passages?.body.length, doc.body.length, 'recognizing languages keeps the names of its passages');
  assert.equal(reader.seen().error, null);
  assert.deepEqual(native.pdfReads, []);
});

/** The accepted translation, with its place recorded as reading otherwise than the published text does. */
function misplacedTranslation() {
  const change = ACCEPTED_TRANSLATION;
  const [operation] = change.operations;
  return { ...change, operations: [{ ...operation, was: { ...operation.was, start: 'somethingelse' } }] };
}

test('a composed version whose record does not apply opens as a PDF, never the Original', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.documents.set('b1', { passages: { base: publishedBase, changes: [misplacedTranslation()] } });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().showing, true));
  const version = reader.seen().version;
  assert.equal(version?.buildId, 'b1');
  assert.equal(version?.pdfOnly, true);
  assert.equal(version?.doc, null, 'the published text is not shown as My version');
  assert.ok(reader.seen().pdf.url);
  assert.deepEqual(native.documentReads, ['b1']);
  assert.deepEqual(native.pdfReads, ['b1'], 'the build’s own PDF is asked for');
  assert.equal(reader.seen().error, null);
});

test('a composed version whose stored record cannot be read opens as its PDF, with nothing to retry', async t => {
  // The Mac app describes such a build as PDF only, with a reason not meant for display, and has no document for it.
  const unreadableRecord = (build: Build): Build => ({ ...build, textAvailable: false, pdfOnly: true, readerError: 'The saved Reader passages are damaged. Build the source again.' });
  const { native, emit, open } = await macReader(t, { builds: [b1, unreadableRecord(b2)], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().showing, true));
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().version?.pdfOnly, true);
  assert.equal(reader.seen().version?.doc, null, 'the published text is not shown as My version');
  assert.ok(reader.seen().pdf.url);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().retryOpen, null);
  // Chosen again from a version with text, by the agent, whose event names only the build.
  act(() => reader.seen().showEdited('b1'));
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b1'));
  native.selected = 'b2';
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  assert.equal(reader.seen().version?.pdfOnly, true);
  assert.equal(reader.seen().version?.doc, null);
  assert.equal(reader.seen().error, null);
  assert.equal(reader.seen().failedBuild, null);
  assert.equal(reader.seen().retryOpen, null);
  assert.deepEqual(native.documentReads, ['b1']);
});

test('a composed version that does not apply, chosen later, opens as its PDF, and one whose PDF cannot be read can be retried', async t => {
  const { native, emit, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => reader.seen().markShown('b1'));
  native.builds.push(b2);
  native.documents.set('b2', { passages: { base: publishedBase, changes: [misplacedTranslation()] } });
  native.pdfErrors.set('b2', new Error('The saved PDF is incomplete or changed. Build the source again.'));
  act(() => emit('editor-reader-opened', { buildId: 'b2' }));
  await waitFor(() => assert.equal(reader.seen().failedBuild, 'b2'));
  assert.equal(reader.seen().error, 'The saved PDF is incomplete or changed. Build the source again.');
  assert.equal(reader.seen().version?.buildId, 'b1', 'the version already shown stays');
  assert.ok(reader.seen().retryOpen);
  native.pdfErrors.clear();
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.equal(reader.seen().version?.buildId, 'b2'));
  assert.equal(reader.seen().version?.pdfOnly, true);
  assert.equal(reader.seen().version?.doc, null);
  assert.equal(reader.seen().error, null);
});

test('a composed version whose PDF cannot be read when the paper opens can be retried', async t => {
  const { native, open } = await macReader(t, { builds: [b1], selected: 'b1' });
  native.documents.set('b1', { passages: { base: publishedBase, changes: [misplacedTranslation()] } });
  native.pdfErrors.set('b1', new Error('The saved PDF is incomplete or changed. Build the source again.'));
  const reader = open();
  await waitFor(() => assert.equal(reader.seen().failedBuild, 'b1'));
  assert.equal(reader.seen().showing, false);
  assert.equal(reader.seen().version, null, 'nor is the Original’s text shown in its place');
  native.pdfErrors.clear();
  act(() => reader.seen().retryOpen?.(false));
  await waitFor(() => assert.equal(reader.seen().version?.pdfOnly, true));
  assert.equal(reader.seen().version?.doc, null);
});

test('a late automatic selection leaves a newer version in Reader and refreshes the available build', async t => {
  const { native, open } = await macReader(t, { builds: [b2], selected: 'b2' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  act(() => { reader.seen().showEdited('b1', true); });
  await waitFor(() => assert.equal(reader.seen().error, 'The saved paper changed.'));
  assert.equal(reader.seen().version?.buildId, 'b2');
  assert.equal(reader.seen().failedBuild, null);
  assert.deepEqual(native.kept, []);
  assert.deepEqual(native.documentReads, ['b2']);
});

test('opening Editor waits for saved Reader text even when the event listeners connect first', async t => {
  const { open, release } = await macReader(t, { builds: [{ ...b1, source: 'reader' }], selected: null, hold: true });
  const reader = open();
  await act(async () => {});
  assert.equal(reader.seen().editorReady, false, 'opening a LaTeX project now could download an unrelated source archive');
  await act(async () => { release(); });
  await waitFor(() => assert.equal(reader.seen().editorReady, true));
  assert.equal(reader.seen().editorSourceId, undefined, 'Original keeps its own LaTeX source');
  assert.equal(reader.seen().showing, false);
});

test('an unreadable LaTeX preview never replaces the last readable My version', async t => {
  const { native, open, openedWith } = await macReader(t, { builds: [{ ...b1, source: 'reader' }], selected: 'b1' });
  const reader = open();
  await waitFor(() => assert.ok(reader.seen().version?.doc));
  native.builds.push({ ...b2, source: 'reader' });
  native.documents.set('b2', {
    html: '<html xmlns="http://www.w3.org/1999/xhtml"><body><div class="maketitle"><h2 class="titleHead">Title</h2></div></body></html>',
    assets: [],
  });
  await act(async () => {
    await assert.rejects(reader.seen().openInReader('b2', false, true, 'b1'), /could not be read|could not be opened/);
  });
  assert.equal(native.selected, 'b1');
  assert.deepEqual(native.kept, []);
  assert.equal(reader.seen().editorSourceId, 'b1');
  assert.equal(reader.seen().kept?.buildId, 'b1');
  assert.equal(reader.seen().loading, false);
  assert.deepEqual(openedWith, []);
});
