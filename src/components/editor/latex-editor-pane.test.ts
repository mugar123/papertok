import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useMemo, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { toast, Toaster } from 'sonner';
import type { EditorAsset, EditorBuild, EditorProject, EditorReaderBuild, EditorReaderPdf, EditorReaderPublicationEvent } from '../../models/latex-editor.ts';
import type { SavedReaderAnnotations } from '../../services/user-highlight-service.ts';
import { readerAnnotationsAvailability } from '../../services/editor-reader-annotations.ts';
import { loadLatexEditorPane } from '../../../tests/dom/component-modules.ts';
import { readEditorDrafts, writeEditorDrafts } from './editor-drafts.ts';

type Disk = { content: string; revision: string };
type Write = { path: string; content: string; expectedRevision: string };

/**
 * The editor in the Mac app, against a stand-in for its native commands: one project with one file,
 * `disk`, and `write` answering each save as native code would.
 */
type Sync = { project: null; annotations: { id: string; quote: string; note?: string; color: string; status: string; path?: string; reason?: string }[]; revision: string; hasVerifiedSnapshot?: boolean; reconciliationError?: string; reconciliationErrorKind?: 'source' | 'timeLimit' | 'liveCollaboration' };
/**
 * The reader's highlights as the Mac app reports them in this source, how it answers a placement, and
 * how it answers the reader's send of its saved highlights (`sync`), which announces nothing.
 */
type Highlights = { read: () => Promise<Sync>; place?: (request: Record<string, unknown>) => Promise<Sync>; sync?: (snapshot: unknown) => Promise<Sync> };
const noHighlights: Highlights = { read: async () => ({ project: null, annotations: [], revision: 'ar0', hasVerifiedSnapshot: true }) };
/** The account's answer for the paper (`watchDesktopHighlights`), with its saved highlights. */
const saved = (status: SavedReaderAnnotations['status'], annotations: SavedReaderAnnotations['annotations'] = []): SavedReaderAnnotations => ({ uid: 'reader', paperId: 'W1', status, annotations });
const savedHighlight = { id: 'h1', paperId: 'W1', paperTitle: 'A paper', quote: 'in the limit', color: 'yellow', kind: 'user', level: 'full-text', language: 'en', sectionId: 's1', paragraphIndex: 0 } as const;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 10)); });
/** An element named for an assertion message; comparing DOM nodes with `assert.equal` would diff their whole trees. */
const named = (node: Element | null) => node ? `${node.tagName.toLowerCase()} “${(node.textContent ?? '').slice(0, 40)}”` : 'nothing';

/**
 * More files than main.tex (`disk`), and reads the test answers when it chooses: `read` returns the
 * file's answer, a promise the test settles later, or a refusal.
 */
type Project = {
  sourceId?: string;
  assets?: EditorProject['files']; asset?: (path: string) => Promise<EditorAsset>;
  more: Record<string, Disk>; read?: (path: string) => Promise<Disk> | undefined;
  export?: () => Promise<{ filename: string; bytes: number } | null>; build?: () => Promise<EditorBuild>;
  latest?: (compiled: boolean) => Promise<EditorReaderBuild | null>; pdf?: (id: string | undefined) => Promise<EditorReaderPdf | null>;
  /** What the Mac app answers when a build is shown in the Reader; by default it shows it. */
  show?: (id: string) => Promise<EditorReaderBuild>;
  /** Holds the project's opening until the test lets it answer. */
  opening?: Promise<void>;
  /** The version's images the Mac app could not download, and the errors its first openings end with. */
  missingFigures?: string[]; refusals?: string[];
  /** The paper has no source on this Mac or on arXiv: the project comes from an import. */
  absent?: boolean;
  /** The project was rebuilt by the reader's agent, from the paper's PDF or from its text. */
  rebuiltFrom?: 'pdf' | 'text';
  /** Signed in to Overleaf, with this paper linked to a project or to none; without it nobody is signed in. */
  overleaf?: { projectId: string | null; unlisted?: true; sync?: () => Promise<{ message: string; conflicts: string[] }> };
};

const savedPdf = (buildId = 'saved-build', stale = false): EditorReaderPdf => ({
  buildId, builtAt: '2026-12-01T10:00:00Z', sourceRevision: 's0', currentSourceRevision: stale ? 's1' : 's0', stale,
  rootFile: 'main.tex', source: 'import', textAvailable: true, pdfBase64: 'JVBERi0=',
});
const nativeText = (buildId: string, hasPdf = false): EditorReaderBuild => ({
  buildId, builtAt: '2026-12-14T10:00:00Z', sourceRevision: buildId, currentSourceRevision: buildId, stale: false,
  rootFile: 'papertok-reader-text', source: 'reader', textAvailable: true, hasPdf,
});

async function macEditor(t: TestContext, disk: Disk, write: (request: Write) => Promise<Disk>, highlights: Highlights = noHighlights, readerAnnotationsStatus: 'ready' | 'checking' | 'unavailable' = 'ready', project: Project = { more: {} }) {
  const builds: string[] = [];
  // Native calls the tests count: reads of the highlights' state and project opens.
  const calls = { highlightReads: 0, highlightSends: 0, opens: 0, reconnects: 0, projectLists: 0 };
  const writes: Write[] = [];
  const readerChoices: string[] = [];
  const main = project.sourceId ? 'my-version.tex' : 'main.tex';
  const opened = () => ({ id: project.sourceId ?? 'p1', rootFile: main, files: [...[[main, disk] as const, ...Object.entries(project.more)].map(([path, file]) => ({ path, size: file.content.length, kind: 'text' })), ...(project.assets ?? [])], source: project.sourceId ? 'version' : project.rebuiltFrom ? 'reconstruction' : 'import', ...(project.rebuiltFrom === 'pdf' && { reconstructionKind: 'pdf' }), ...(project.missingFigures && { missingFigures: project.missingFigures }) });
  // CodeMirror checks `instanceof Window` while it measures; the DOM environment does not install it.
  Object.assign(globalThis, { Window: window.Window });
  const desktop = mockDesktop(async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_open': calls.opens++; if (project.opening) await project.opening; return project.absent ? null : opened();
      case 'editor_prepare_reader_source':
        assert.equal(args.buildId, project.sourceId);
        calls.opens++;
        if (project.refusals?.length) throw project.refusals.shift();
        return opened();
      case 'editor_import': return opened();
      case 'editor_read': {
        const path = String(args.path);
        const answer = await (project.read?.(path) ?? (path === main ? disk : project.more[path]));
        return { path, ...answer };
      }
      case 'editor_asset': return project.asset?.(String(args.path));
      case 'editor_annotations_read': return { annotations: [], revision: 'a0' };
      case 'editor_overleaf_status': return project.overleaf
        ? { connected: true, name: null, email: null, projectId: project.overleaf.projectId, projectName: project.overleaf.projectId && 'Thesis', readOnly: false }
        : { connected: false, readOnly: false };
      case 'editor_overleaf_account': return { connected: Boolean(project.overleaf), name: null, email: null };
      case 'editor_overleaf_projects': calls.projectLists++; if (project.overleaf?.unlisted) throw 'Overleaf did not return your projects.'; return [{ id: 'o1', name: 'Thesis', accessLevel: 'owner' }];
      case 'editor_overleaf_link':
        if (!project.overleaf) throw 'You are signed out.';
        project.overleaf.projectId = String(args.projectId);
        return opened();
      case 'editor_overleaf_comments': return [];
      case 'editor_overleaf_sync': return { project: opened(), ...await project.overleaf?.sync?.() };
      case 'editor_overleaf_live_status': return { connected: false, pending: false, error: null, documents: 0 };
      // The Mac app has a confirmed set unless a test says otherwise.
      case 'editor_reader_annotations_read': calls.highlightReads++; return highlights.read().then(sync => ({ hasVerifiedSnapshot: true, ...sync }));
      case 'editor_reader_annotations_sync': calls.highlightSends++; return highlights.sync ? highlights.sync(args.snapshot).then(sync => ({ hasVerifiedSnapshot: true, ...sync })) : Promise.reject('No send expected');
      case 'editor_build': builds.push(String(args.rootFile ?? 'main.tex')); return project.build ? project.build() : { success: true, log: '' };
      case 'editor_reader_latest': return project.latest ? project.latest(args.compiled === true) : null;
      case 'editor_reader_pdf': return project.pdf ? project.pdf(args.buildId as string | undefined) : null;
      case 'editor_show_in_reader': readerChoices.push(String(args.buildId)); return project.show ? project.show(String(args.buildId)) : savedPdf(String(args.buildId));
      case 'editor_export': return project.export ? project.export() : Promise.reject('No export expected');
      // The placement travels as its own argument, beside the account and paper.
      case 'editor_place_reader_annotation': return highlights.place ? highlights.place(args.placement as Record<string, unknown>).then(sync => ({ hasVerifiedSnapshot: true, ...sync })) : Promise.reject('No placement expected');
      case 'editor_write': {
        const request = args as Write;
        writes.push(request);
        const next = await write(request);
        Object.assign(disk, next);
        return { path: request.path, ...next };
      }
      default: throw `No stand-in for ${command}`;
    }
  });
  /** What the Mac app announces after another writer (the agent, a collaborator) changed the project. */
  const projectChanged = () => {
    desktop.emit('editor-project-changed', { uid: 'reader', paperKey: 'arxiv:2401.00001', sourceId: project.sourceId });
  };
  const readerOpened = (buildId: string) => {
    desktop.emit('editor-reader-opened', { uid: 'reader', paperKey: 'arxiv:2401.00001', buildId });
  };
  const readerPdfAttached = (buildId: string) => {
    desktop.emit('editor-reader-pdf-attached', { uid: 'reader', paperKey: 'arxiv:2401.00001', buildId });
  };
  const readerPublication = (publication: EditorReaderPublicationEvent) => {
    desktop.emit('editor-reader-publication-changed', { uid: 'reader', paperKey: 'arxiv:2401.00001', ...publication });
  };
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new window.DOMRect() });
  const { Pane, latexEditor, useEditorReaderAnnotations, editorReaderAnnotationSnapshot, readOverleafAccount, close } = await loadLatexEditorPane();
  await latexEditor.setAccount('reader');
  t.after(async () => {
    toast.dismiss();
    cleanup();
    await close();
    localStorage.clear();
    for (const key of ['paperTokDesktop', 'Window']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
  });
  type Agent = { id: string; open: boolean; instant: boolean; onToggle: (withPointer: boolean) => void };
  const scope = { uid: 'reader', paperKey: 'arxiv:2401.00001', sourceId: project.sourceId };
  /**
   * The pane as PDFViewer mounts it: beside the reader's sync of its saved highlights. `saved` is the
   * account's answer; without one the reader only reads what the Mac app has, as it does while the
   * account has not answered, and the availability is `readerAnnotationsStatus`.
   */
  function Reader({ hidden, beside, saved: answered, instant, reviewHighlights }: { reviewHighlights: boolean; hidden: boolean; beside: Agent | null; saved: SavedReaderAnnotations | null; instant: boolean }) {
    // Asking the account again turns its answer to checking until the test answers again, as the
    // reader's `resubscribe` does.
    const [asked, setAsked] = useState<SavedReaderAnnotations | null>(null);
    const saved = useMemo(() => (answered && asked === answered ? { ...answered, status: 'checking' as const } : answered), [answered, asked]);
    const snapshot = useMemo(() => editorReaderAnnotationSnapshot(saved, scope.uid, 'W1'), [saved]);
    const status = saved ? readerAnnotationsAvailability(saved, snapshot) : readerAnnotationsStatus;
    const sync = useEditorReaderAnnotations(scope, { snapshot, error: null, savedSnapshot: saved });
    const reconnect = () => { calls.reconnects++; setAsked(answered); };
    return createElement(Pane, { scope, title: 'A paper', hidden, instant, reviewHighlights, agent: beside, readerAnnotations: snapshot, readerAnnotationsStatus: status, readerAnnotationsProblem: saved?.problem ?? null, readerAnnotationSync: sync, readerAnnotationsReconnect: reconnect });
  }
  const open = async (agent: Agent | null = null, saved: SavedReaderAnnotations | null = null, instant = false, reviewHighlights = false, hidden = false) => {
    let props = { hidden, beside: agent, saved, instant, reviewHighlights };
    const view = render(createElement(Reader, props));
    const show = (next: Partial<typeof props>) => { props = { ...props, ...next }; view.rerender(createElement(Reader, props)); };
    const editor = await waitFor(() => {
      const found = EditorView.findFromDOM(view.container.querySelector('.cm-editor') as HTMLElement);
      assert.ok(found);
      return found;
    });
    return {
      view, editor,
      setHidden: (hidden: boolean, reviewHighlights = false) => show({ hidden, reviewHighlights }),
      setAgent: (beside: Agent, hidden = false) => show({ beside, hidden }),
      /** The account answers again: its saved highlights, or that it could not be reached. */
      setSaved: (next: SavedReaderAnnotations) => show({ saved: next }),
    };
  };
  const type = (editor: EditorView, text: string) => act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: text } }); });
  return { open, type, writes, projectChanged, readerOpened, readerPdfAttached, readerPublication, builds, readerChoices, calls, readOverleafAccount: () => readOverleafAccount('reader') };
}

test('a source edit marks the preview stale and the agent can refresh it without opening Reader', async t => {
  const disk = { content: 'My draft', revision: 'r0' };
  let latest = nativeText('version-a', true);
  const mac = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r2' }), noHighlights, 'ready', {
    more: {}, sourceId: 'version-a', latest: async () => latest,
    pdf: async id => ({ ...savedPdf(id), source: 'reader', pdfBase64: btoa(`%PDF-${id}`) }),
  });
  const { editor } = await mac.open();
  const open = () => screen.getByRole('button', { name: 'Open in Reader' });
  await waitFor(open);
  Object.assign(disk, { content: 'An agent edit', revision: 'r1' });
  latest = { ...latest, stale: true };
  await act(async () => mac.projectChanged());
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'An agent edit'));
  await screen.findByText(/source has changed since this PDF was built/);
  await act(async () => fireEvent.click(open()));
  assert.deepEqual(mac.readerChoices, []);
  latest = nativeText('version-b', true);
  await act(async () => mac.readerPdfAttached('version-b'));
  await waitFor(() => assert.equal(screen.queryByText(/source has changed since this PDF was built/), null));
  assert.deepEqual(mac.readerChoices, []);
  await act(async () => fireEvent.click(open()));
  assert.deepEqual(mac.readerChoices, ['version-b']);
  mac.type(editor, ' typed before autosave');
  await act(async () => fireEvent.click(open()));
  assert.deepEqual(mac.readerChoices, ['version-b'], 'A pending edit prevents promotion of the older preview.');
  assert.ok(editor.state.doc.toString().endsWith(' typed before autosave'));
});

test('a Reader publication updates the retained Editor PDF alongside its source', async t => {
  const disk = { content: 'English paragraph', revision: 'r0' };
  let latest = savedPdf('english');
  const reads: (string | undefined)[] = [];
  const urls = t.mock.method(URL, 'createObjectURL');
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest,
    pdf: async id => { reads.push(id); return { ...savedPdf(id), pdfBase64: btoa(`%PDF-${id}`) }; },
  });
  const { editor, setHidden } = await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  const originalUrl = urls.mock.calls[0].result;
  act(() => setHidden(true));
  Object.assign(disk, { content: 'Párrafo traducido', revision: 'r1' });
  latest = savedPdf('translated');
  await act(async () => { mac.projectChanged(); mac.readerOpened('translated'); });
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'Párrafo traducido'));
  await waitFor(() => assert.equal(urls.mock.callCount(), 2));
  const blob = urls.mock.calls[1].arguments[0];
  assert.ok(blob instanceof Blob);
  assert.equal(await blob.text(), '%PDF-translated');
  assert.deepEqual(reads, ['english', 'translated']);
  assert.deepEqual(revoked.mock.calls.map(call => call.arguments[0]), [originalUrl]);
  assert.deepEqual(mac.builds, [], 'The already published PDF does not need another compilation.');
  assert.deepEqual(mac.readerChoices, [], 'Refreshing Editor does not choose a Reader version.');
  // Selecting an older Reader build must not downgrade the editor's latest PDF.
  await act(async () => mac.readerOpened('english'));
  assert.deepEqual(reads, ['english', 'translated']);
  act(() => setHidden(false));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })));
  assert.deepEqual(mac.readerChoices, ['translated']);
});

test('returning to Editor picks up a PDF completed while the reader was active', async t => {
  let latest = savedPdf('first');
  const reads: (string | undefined)[] = [];
  const mac = await macEditor(t, { content: 'Paper', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest,
    pdf: async id => { reads.push(id); return savedPdf(id); },
  });
  const { setHidden } = await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  act(() => setHidden(true));
  latest = savedPdf('next');
  act(() => setHidden(false));
  await waitFor(() => assert.deepEqual(reads, ['first', 'next']));
  assert.deepEqual(mac.readerChoices, []);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })));
  assert.deepEqual(mac.readerChoices, ['next']);
});

test('a native publication clears the old preview and only its current PDF attachment can restore it', async t => {
  let latest: EditorReaderBuild = savedPdf('old');
  let finish: (pdf: EditorReaderPdf) => void = () => { throw new Error('No pending attachment'); };
  const reads: (string | undefined)[] = [];
  const urls = t.mock.method(URL, 'createObjectURL');
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest,
    pdf: async id => {
      reads.push(id);
      if (id === 'first') return new Promise(resolve => { finish = resolve; });
      return { ...latest, pdfBase64: btoa(`%PDF-${id}`) };
    },
  });
  await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  latest = nativeText('first');
  await act(async () => mac.readerOpened('first'));
  await screen.findByRole('heading', { name: 'No PDF built yet' });
  assert.equal(screen.queryByRole('button', { name: 'Open in Reader' }), null);
  assert.deepEqual(revoked.mock.calls.map(call => call.arguments[0]), [urls.mock.calls[0].result]);
  latest = nativeText('first', true);
  await act(async () => mac.readerPdfAttached('first'));
  assert.deepEqual(reads, ['old', 'first']);

  latest = nativeText('second');
  await act(async () => mac.readerOpened('second'));
  await act(async () => finish({ ...nativeText('first', true), pdfBase64: savedPdf().pdfBase64 }));
  latest = nativeText('second', true);
  await act(async () => mac.readerPdfAttached('first'));
  assert.equal(urls.mock.callCount(), 1);
  assert.deepEqual(reads, ['old', 'first']);
  await act(async () => mac.readerPdfAttached('second'));
  const show = await screen.findByRole('button', { name: 'Open in Reader' });
  assert.deepEqual(reads, ['old', 'first', 'second']);
  const blob = urls.mock.calls[1].arguments[0];
  assert.ok(blob instanceof Blob);
  assert.equal(await blob.text(), '%PDF-second');
  assert.deepEqual(mac.readerChoices, []);
  await act(async () => fireEvent.click(show));
  assert.deepEqual(mac.readerChoices, ['second']);
});

test('Editor restores an unselected TeX preview beside native text without selecting it in Reader', async t => {
  const reads: (string | undefined)[] = [];
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async compiled => compiled ? savedPdf('preview') : nativeText('selected'),
    pdf: async id => { reads.push(id); return savedPdf(id); },
  });
  await mac.open();
  const show = await screen.findByRole('button', { name: 'Open in Reader' });
  assert.deepEqual(reads, ['preview']);
  assert.deepEqual(mac.readerChoices, []);
  assert.deepEqual(mac.builds, []);
  await act(async () => fireEvent.click(show));
  assert.deepEqual(mac.readerChoices, ['preview']);
});

test('a mismatched PDF for native text cannot keep or install an unrelated preview', async t => {
  let latest: EditorReaderBuild = savedPdf('old');
  let wrongId = true;
  const urls = t.mock.method(URL, 'createObjectURL');
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest,
    pdf: async id => wrongId ? savedPdf('old') : savedPdf(id),
  });
  await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  latest = nativeText('replacement', true);
  await act(async () => mac.readerOpened('replacement'));
  await screen.findByRole('heading', { name: 'The saved PDF could not be opened' });
  assert.equal(screen.queryByRole('button', { name: 'Open in Reader' }), null);
  assert.equal(urls.mock.callCount(), 1);
  wrongId = false;
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
  const show = await screen.findByRole('button', { name: 'Open in Reader' });
  await act(async () => fireEvent.click(show));
  assert.deepEqual(mac.readerChoices, ['replacement']);
});

test('Undo to Original with no saved build clears the retained Editor PDF and ignores an older pending read', async t => {
  const disk = { content: 'Translated paragraph', revision: 'r1' };
  let latest: EditorReaderBuild | null = savedPdf('translated');
  let finish: (pdf: EditorReaderPdf) => void = () => { throw new Error('No pending PDF read'); };
  const urls = t.mock.method(URL, 'createObjectURL');
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r2' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest,
    pdf: async id => id === 'pending' ? new Promise(resolve => { finish = resolve; }) : savedPdf(id),
  });
  const { editor, setHidden } = await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  const previousUrl = urls.mock.calls[0].result;
  act(() => setHidden(true));
  latest = savedPdf('pending');
  await act(async () => mac.readerOpened('pending'));
  latest = null;
  Object.assign(disk, { content: 'Original paragraph', revision: 'r0' });
  await act(async () => {
    mac.projectChanged();
    mac.readerPublication({ publication: { changeId: 'change-1', kind: 'source', canUndo: false }, buildId: null, sourceRevision: 's0', selected: null, latest: null, undone: true });
  });
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'Original paragraph'));
  act(() => setHidden(false));
  await screen.findByRole('heading', { name: 'No PDF built yet' });
  assert.equal(screen.queryByRole('button', { name: 'Open in Reader' }), null);
  assert.deepEqual(revoked.mock.calls.map(call => call.arguments[0]), [previousUrl]);
  await act(async () => finish(savedPdf('pending')));
  assert.equal(urls.mock.callCount(), 1, 'The pre-Undo read cannot bring the discarded PDF back');
  assert.ok(screen.getByRole('heading', { name: 'No PDF built yet' }));
  assert.deepEqual(mac.builds, []);
  assert.deepEqual(mac.readerChoices, []);
});

test('retrying a failed Undo refresh still removes the discarded PDF when no saved build remains', async t => {
  const disk = { content: 'Translated paragraph', revision: 'r1' };
  let undone = false;
  let failed = false;
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r2' }), noHighlights, 'ready', {
    more: {}, latest: async () => {
      if (!undone) return savedPdf('translated');
      if (!failed) { failed = true; throw new Error('Undo PDF refresh failed'); }
      return null;
    }, pdf: async id => savedPdf(id),
  });
  await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  undone = true;
  await act(async () => mac.readerPublication({ publication: { changeId: 'change-1', kind: 'source', canUndo: false }, buildId: null, sourceRevision: 's0', selected: null, latest: null, undone: true }));
  await screen.findByText('Undo PDF refresh failed');
  assert.ok(screen.getByRole('button', { name: 'Open in Reader' }), 'The earlier PDF is retained while its refresh failed');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
  await screen.findByRole('heading', { name: 'No PDF built yet' });
  assert.equal(screen.queryByRole('button', { name: 'Open in Reader' }), null);
  assert.equal(screen.queryByText('Undo PDF refresh failed'), null);
  assert.equal(revoked.mock.callCount(), 1);
});

for (const failingRead of ['metadata', 'PDF'] as const) {
  test(`a failed publication ${failingRead} read keeps the previous PDF visible and retries the latest`, async t => {
    let published = false;
    let unavailable = true;
    const urls = t.mock.method(URL, 'createObjectURL');
    const revoked = t.mock.method(URL, 'revokeObjectURL');
    const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
      more: {},
      latest: async () => {
        if (published && unavailable && failingRead === 'metadata') throw new Error('Published PDF unreadable');
        return savedPdf(published ? 'published' : 'english');
      },
      pdf: async id => {
        if (id === 'published' && unavailable) throw new Error('Published PDF unreadable');
        return { ...savedPdf(id), pdfBase64: btoa(`%PDF-${id}`) };
      },
    });
    await mac.open();
    await screen.findByRole('button', { name: 'Open in Reader' });
    const originalUrl = urls.mock.calls[0].result;
    published = true;
    await act(async () => mac.readerOpened('published'));
    await screen.findByText('Published PDF unreadable');
    assert.match(screen.getByRole('alert').textContent ?? '', /Showing the previous PDF/);
    assert.match(screen.getByRole('button', { name: 'Open in Reader' }).title, /earlier compiled version/);
    assert.equal(urls.mock.callCount(), 1);
    assert.equal(revoked.mock.callCount(), 0, 'The previous PDF remains usable after a refresh failure.');
    unavailable = false;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    await waitFor(() => assert.equal(urls.mock.callCount(), 2));
    const blob = urls.mock.calls[1].arguments[0];
    assert.ok(blob instanceof Blob);
    assert.equal(await blob.text(), '%PDF-published');
    assert.equal(screen.queryByText('Published PDF unreadable'), null);
    assert.deepEqual(revoked.mock.calls.map(call => call.arguments[0]), [originalUrl]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })));
    assert.deepEqual(mac.readerChoices, ['published']);
    assert.deepEqual(mac.builds, []);
  });
}

for (const fails of [false, true]) {
  test(`a late Reader publication PDF ${fails ? 'failure' : 'response'} cannot replace a newer manual build`, async t => {
    let latest = savedPdf('english');
    let finish: (pdf: EditorReaderPdf) => void = () => {};
    let reject: (cause: Error) => void = () => {};
    const pending = new Promise<EditorReaderPdf>((resolve, fail) => { finish = resolve; reject = fail; });
    const reads: (string | undefined)[] = [];
    const urls = t.mock.method(URL, 'createObjectURL');
    const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
      more: {}, latest: async () => latest,
      pdf: async id => { reads.push(id); return id === 'published' ? pending : savedPdf(id); },
      build: async () => ({ success: true, log: 'Newest manual build', pdfBase64: savedPdf().pdfBase64, buildId: 'manual' }),
    });
    await mac.open();
    await screen.findByRole('button', { name: 'Open in Reader' });
    latest = savedPdf('published');
    await act(async () => mac.readerOpened('published'));
    await waitFor(() => assert.deepEqual(reads, ['english', 'published']));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })));
    await act(async () => {
      if (fails) reject(new Error('Obsolete publication failure')); else finish(savedPdf('published'));
      await pending.catch(() => undefined);
    });
    assert.equal(urls.mock.callCount(), 2, 'The late read does not allocate or install an obsolete PDF.');
    assert.equal(screen.queryByText('Obsolete publication failure'), null);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })));
    assert.deepEqual(mac.readerChoices, ['manual']);
  });
}

for (const success of [true, false]) {
  test(`a manual build ${success ? 'supersedes a publication read failure' : 'keeps its failure log when the publication read is retried'}`, async t => {
    let published = false;
    let unavailable = true;
    const log = success ? 'New manual PDF' : '! Undefined control sequence.\nl.2 \\badcommand';
    const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
      more: {}, latest: async () => savedPdf(published ? 'published' : 'english'),
      pdf: async id => {
        if (id === 'published' && unavailable) throw new Error('Published PDF unreadable');
        return savedPdf(id);
      },
      build: async () => ({ success, log, ...(success ? { pdfBase64: savedPdf().pdfBase64, buildId: 'manual' } : {}) }),
    });
    await mac.open();
    await screen.findByRole('button', { name: 'Open in Reader' });
    published = true;
    await act(async () => mac.readerOpened('published'));
    await screen.findByText('Published PDF unreadable');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })));
    if (!success) {
      assert.equal(screen.getByRole('region', { name: 'TeX log' }).textContent, log);
      await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'PDF' })));
      unavailable = false;
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
      await waitFor(() => assert.equal(screen.queryByText('Published PDF unreadable'), null));
      await act(async () => fireEvent.click(screen.getByRole('tab', { name: /^Errors/ })));
      assert.equal(screen.getByRole('region', { name: 'TeX log' }).textContent, log);
      assert.ok(within(screen.getByRole('tabpanel')).getByText('The build failed with 1 error.'));
      await act(async () => fireEvent.click(screen.getByRole('tab', { name: 'PDF' })));
    }
    assert.equal(screen.queryByText('Published PDF unreadable'), null);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })));
    assert.deepEqual(mac.readerChoices, [success ? 'manual' : 'published']);
  });
}

test('reopening Editor restores its last PDF without compiling or changing the Reader selection', async t => {
  const reads: (string | undefined)[] = [];
  const mac = await macEditor(t, { content: 'Previously saved work', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => savedPdf(), pdf: async id => { reads.push(id); return savedPdf(id); },
  });
  const first = await mac.open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  first.view.unmount();
  const second = await mac.open();
  const openInReader = await screen.findByRole('button', { name: 'Open in Reader' });
  assert.equal(second.editor.state.doc.toString(), 'Previously saved work');
  assert.deepEqual(reads, ['saved-build', 'saved-build'], 'preview reads an explicit latest id, never the selected Reader version');
  assert.deepEqual(mac.builds, []);
  assert.deepEqual(mac.readerChoices, []);
  fireEvent.click(openInReader);
  await waitFor(() => assert.deepEqual(mac.readerChoices, ['saved-build']));
});

test('opening Editor waits for saved-build metadata before saying that no PDF exists', async t => {
  let finish: (value: EditorReaderBuild | null) => void = () => {};
  const pending = new Promise<EditorReaderBuild | null>(resolve => { finish = resolve; });
  const { open, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: () => pending,
  });
  await open();
  assert.ok(screen.getAllByRole('status').some(status => status.textContent === 'Opening the saved PDF…'));
  assert.equal(screen.queryByRole('heading', { name: 'No PDF built yet' }), null);
  await act(async () => { finish(null); await pending; });
  assert.ok(screen.getByRole('heading', { name: 'No PDF built yet' }));
  assert.deepEqual(builds, []);
});

for (const failingRead of ['metadata', 'PDF', 'missing PDF'] as const) {
  test(`a failed saved ${failingRead} read offers a retry without building or changing Reader`, async t => {
    let failed = true;
    const { open, builds, readerChoices } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
      more: {},
      latest: async () => { if (failed && failingRead === 'metadata') throw 'The disk is unavailable.'; return savedPdf(); },
      pdf: async () => {
        if (failed && failingRead === 'PDF') throw 'The PDF cannot be read.';
        return failed && failingRead === 'missing PDF' ? null : savedPdf();
      },
    });
    await open();
    await screen.findByRole('heading', { name: 'The saved PDF could not be opened' });
    assert.match(screen.getByRole('alert').textContent ?? '', /The saved PDF could not be opened.*Try again/);
    assert.equal(screen.queryByRole('heading', { name: 'No PDF built yet' }), null);
    failed = false;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    await screen.findByRole('button', { name: 'Open in Reader' });
    assert.deepEqual(builds, []);
    assert.deepEqual(readerChoices, []);
  });
}

for (const success of [true, false]) {
  test(`a late saved PDF preserves the ${success ? 'newly compiled PDF' : 'new failed build and its log'}`, async t => {
    let finish: (value: EditorReaderPdf) => void = () => {};
    const pending = new Promise<EditorReaderPdf>(resolve => { finish = resolve; });
    const urls = t.mock.method(URL, 'createObjectURL');
    const revoked = t.mock.method(URL, 'revokeObjectURL');
    const log = success ? 'Output written on main.pdf.' : '! Undefined control sequence.\nl.2 \\badcommand';
    const { open, readerChoices } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
      more: {}, latest: async () => savedPdf(), pdf: () => pending,
      build: async () => ({ success, log, ...(success ? { pdfBase64: savedPdf().pdfBase64, buildId: 'new-build' } : {}) }),
    });
    const { view } = await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
    await act(async () => { finish(savedPdf()); await pending; });
    assert.equal(urls.mock.callCount(), 1, 'only the displayed PDF needs a blob URL');
    if (!success) {
      assert.equal(screen.getByRole('region', { name: 'TeX log' }).textContent, log);
      assert.ok(within(screen.getByRole('tabpanel')).getByText('The build failed with 1 error.'));
      await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'PDF' })); });
      assert.ok(screen.getByText('The last build failed. This is the PDF from the build before it.'));
    }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })); });
    assert.deepEqual(readerChoices, [success ? 'new-build' : 'saved-build']);
    view.unmount();
    assert.equal(revoked.mock.callCount(), 1, 'the workspace releases its retained PDF on close');
  });
}

test('Open in Reader shows a build without Reader text as its PDF, and an old one still fails with its message', async t => {
  // As the Mac app describes them: a PDF-only build has a recorded conversion error; an old record has neither text nor that mark.
  const pdfOnly = { ...savedPdf('pdf-only'), textAvailable: false, pdfOnly: true, readerError: 'This template could not be converted to Reader text.' };
  const old = { ...savedPdf('old-build'), textAvailable: false, readerError: 'Rebuild this source to create native reader text.' };
  let latest: EditorReaderPdf = pdfOnly;
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => latest, pdf: async () => latest,
    show: async id => {
      if (id === 'old-build') throw 'Rebuild this source to create native reader text.';
      return pdfOnly;
    },
  });
  const first = await mac.open();
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open in Reader' })); });
  assert.deepEqual(mac.readerChoices, ['pdf-only']);
  assert.equal(screen.queryByText(/could not be shown in the Reader/), null);
  first.view.unmount();

  latest = old;
  await mac.open();
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open in Reader' })); });
  assert.deepEqual(mac.readerChoices, ['pdf-only', 'old-build']);
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && notice.title === 'This version could not be shown in the Reader. Rebuild this source to create native reader text.'));
  assert.equal(screen.queryByText(/could not be shown in the Reader/), null);
});

test('a failed build keeps the restored PDF available beside its new error log', async t => {
  const { open, readerChoices } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => savedPdf(), pdf: async () => savedPdf(),
    build: async () => ({ success: false, log: '! Undefined control sequence.\nl.2 \\badcommand' }),
  });
  await open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  assert.ok(within(screen.getByRole('tabpanel')).getByText('The build failed with 1 error.'));
  await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'PDF' })); });
  assert.ok(screen.getByText('The last build failed. This is the PDF from the build before it.'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })); });
  assert.deepEqual(readerChoices, ['saved-build']);
});

test('a saved PDF arriving after close cannot allocate a blob or replace the next workspace', async t => {
  let finish: (value: EditorReaderPdf) => void = () => {};
  const pending = new Promise<EditorReaderPdf>(resolve => { finish = resolve; });
  let old = true;
  const urls = t.mock.method(URL, 'createObjectURL');
  const { open, readerChoices } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, latest: async () => savedPdf(old ? 'old-build' : 'new-build'),
    pdf: id => id === 'old-build' ? pending : Promise.resolve(savedPdf(id)),
  });
  const first = await open();
  first.view.unmount();
  old = false;
  await open();
  await screen.findByRole('button', { name: 'Open in Reader' });
  await act(async () => { finish(savedPdf('old-build')); await pending; });
  assert.equal(urls.mock.callCount(), 1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open in Reader' })); });
  assert.deepEqual(readerChoices, ['new-build']);
});

test('reaching for Overleaf lists the account’s projects before the press, only where the dialog would offer them', async t => {
  const unlinked = await macEditor(t, { content: 'a', revision: 'r0' }, async () => ({ content: 'a', revision: 'r1' }), noHighlights, 'ready', { more: {}, overleaf: { projectId: null } });
  await unlinked.open();
  await settle();
  assert.equal(unlinked.calls.projectLists, 0, 'nothing asks Overleaf until the reader reaches for it');
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Overleaf' }));
  await waitFor(() => assert.equal(unlinked.calls.projectLists, 1));
  await act(async () => { screen.getByRole('button', { name: 'Overleaf' }).focus(); });
  await settle();
  assert.equal(unlinked.calls.projectLists, 1, 'a list this window has is not asked for again');
  cleanup();

  const linked = await macEditor(t, { content: 'a', revision: 'r0' }, async () => ({ content: 'a', revision: 'r1' }), noHighlights, 'ready', { more: {}, overleaf: { projectId: 'o1' } });
  await linked.open();
  await settle();
  await act(async () => { screen.getByRole('button', { name: 'Overleaf' }).focus(); });
  await settle();
  assert.equal(linked.calls.projectLists, 0, 'a linked paper lists nothing');
  cleanup();

  const signedOut = await macEditor(t, { content: 'a', revision: 'r0' }, async () => ({ content: 'a', revision: 'r1' }));
  await signedOut.open();
  await settle();
  await act(async () => { screen.getByRole('button', { name: 'Overleaf' }).focus(); });
  await settle();
  assert.equal(signedOut.calls.projectLists, 0, 'nor does an account that is not signed in to Overleaf');
});

test('a listing that failed is not asked for again each time the pointer crosses the Overleaf button', async t => {
  const { open, calls } = await macEditor(t, { content: 'a', revision: 'r0' }, async () => ({ content: 'a', revision: 'r1' }), noHighlights, 'ready', { more: {}, overleaf: { projectId: null, unlisted: true } });
  await open();
  await settle();
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Overleaf' }));
  await waitFor(() => assert.equal(calls.projectLists, 1));
  await settle();
  fireEvent.pointerEnter(screen.getByRole('button', { name: 'Overleaf' }));
  await act(async () => { screen.getByRole('button', { name: 'Overleaf' }).focus(); });
  await settle();
  assert.equal(calls.projectLists, 1, 'the next request waits for the dialog');
});

test('a paper with no source lists the signed-in account’s Overleaf projects as the reader reaches for Link Overleaf', async t => {
  const mac = await macEditor(t, { content: 'a', revision: 'r0' }, async () => ({ content: 'a', revision: 'r1' }), noHighlights, 'ready', { more: {}, absent: true, overleaf: { projectId: null } });
  await mac.readOverleafAccount();
  // No project opens, so the helper's wait for CodeMirror gives up.
  const shown = mac.open();
  const link = await screen.findByRole('button', { name: 'Link Overleaf' });
  await settle();
  assert.equal(mac.calls.projectLists, 0, 'nothing asks Overleaf until the reader reaches for it');
  await act(async () => { link.focus(); });
  await waitFor(() => assert.equal(mac.calls.projectLists, 1));
  await assert.rejects(shown);
});

test('linking and syncing with Overleaf use notifications while conflicts stay in the dialog', async t => {
  let conflicts: string[] = [];
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {}, overleaf: { projectId: null, sync: async () => ({ message: conflicts.length ? 'Conflicting changes.' : 'Files synced.', conflicts }) },
  });
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Overleaf' }));
  fireEvent.click(await screen.findByRole('radio', { name: /Thesis/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Link project' }));
  const sync = await screen.findByRole('button', { name: 'Sync now' });
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Overleaf project linked'));
  assert.ok(screen.getByText(/Sync once before live editing/));
  await act(async () => { fireEvent.click(sync); });
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Files synced.'));
  assert.equal(screen.queryByText('Files synced.'), null);
  assert.equal(screen.queryByText(/Sync once before live editing/), null);
  conflicts = ['main.tex'];
  await act(async () => { fireEvent.click(sync); });
  assert.ok(screen.getByText(/These files changed on both sides.*main.tex/));
  assert.equal(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Conflicting changes.'), false);
});

test('saving from the keyboard confirms the file once and keeps the editor save indicator', async t => {
  const { open, type } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  const { editor } = await open();
  type(editor, ' local');
  await act(async () => { fireEvent.keyDown(screen.getByRole('region', { name: 'Editor' }), { key: 's', metaKey: true }); });
  assert.ok(screen.getByText('Saved'));
  assert.equal(toast.getToasts().filter(notice => 'title' in notice && notice.title === 'Saved main.tex').length, 1);
  assert.equal(screen.queryByText(/^Saved main\.tex/), null);
});

test('Control finds, saves and builds in the Windows editor, and AltGr does not', async t => {
  const { open, type, writes, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform: 'windows' });
  const { editor, view } = await open();
  type(editor, ' local');
  const pane = screen.getByRole('region', { name: 'Editor' });
  const press = (key: string, init: KeyboardEventInit) => act(async () => { fireEvent.keyDown(pane, { key, ...init }); });
  await press('s', { metaKey: true });
  await press('s', { ctrlKey: true, altKey: true, modifierAltGraph: true });
  assert.equal(writes.length, 0);
  await press('s', { ctrlKey: true });
  assert.equal(writes.length, 1);
  await press('Enter', { ctrlKey: true });
  await waitFor(() => assert.equal(builds.length, 1));
  await press('f', { ctrlKey: true });
  assert.ok(view.container.querySelector('.le-find-bar'));
});

test('edits are saved on their own a moment after typing stops', async t => {
  const { open, type, writes } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  const { editor } = await open();
  type(editor, ' local');
  assert.ok(screen.getByText('Edited'), 'the bar says the edit is waiting, at once');
  await waitFor(() => assert.deepEqual(writes.map(write => [write.content, write.expectedRevision]), [['base local', 'r0']]), { timeout: 6000 });
  await waitFor(() => assert.ok(screen.getByText('Saved')));
  assert.equal(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Saved main.tex'), false);
});

test('an external edit marks its changed lines without moving a selection in unchanged source or saving it back', async t => {
  const disk = { content: 'First line\nSelected passage\nLast line', revision: 'r0' };
  const { open, writes, projectChanged } = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r2' }));
  const { editor } = await open();
  act(() => { editor.dispatch({ selection: { anchor: 11, head: 27 } }); });
  Object.assign(disk, { content: 'Translated first line\nSelected passage\nTranslated last line', revision: 'r1' });
  await act(async () => { projectChanged(); });
  await waitFor(() => assert.equal(editor.state.doc.toString(), disk.content));
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'Selected passage');
  assert.deepEqual([...editor.dom.querySelectorAll('.cm-source-updated')].map(line => line.textContent), ['Translated first line', 'Translated last line']);
  assert.equal(writes.length, 0);
  assert.equal(screen.queryByText('Edited'), null);
});

test('repeated build presses during a save start only one compilation', async t => {
  let finishSave: (value: Disk) => void = () => {};
  const saving = new Promise<Disk>(resolve => { finishSave = resolve; });
  const { open, type, writes, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, () => saving);
  const { editor } = await open();
  type(editor, ' local');
  const button = screen.getByRole('button', { name: 'Build PDF' });
  const pane = screen.getByRole('region', { name: 'Editor' });
  await act(async () => {
    fireEvent.click(button);
    fireEvent.keyDown(pane, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(pane, { key: 'Enter', metaKey: true, repeat: true });
  });
  assert.equal(writes.length, 1);
  assert.equal(builds.length, 0);
  assert.equal(button.hasAttribute('disabled'), true, 'the save is part of the pending build');
  assert.equal(screen.getByRole('button', { name: 'Building…' }), button, 'the button says what it is doing');
  await act(async () => { finishSave({ content: 'base local', revision: 'r1' }); await saving; });
  await waitFor(() => assert.equal(builds.length, 1, 'one saved revision starts one build'));
  assert.equal(button.hasAttribute('disabled'), false);
  assert.equal(screen.getByRole('button', { name: 'Build PDF' }), button);
  await act(async () => { fireEvent.click(button); });
  assert.equal(builds.length, 2, 'a completed build allows another intentional build');
});

test('a build waiting for save does not start after closing its paper', async t => {
  let finishSave: (value: Disk) => void = () => {};
  const saving = new Promise<Disk>(resolve => { finishSave = resolve; });
  const { open, type, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, () => saving);
  const { view, editor } = await open();
  type(editor, ' local');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  view.unmount();
  await act(async () => { finishSave({ content: 'base local', revision: 'r1' }); await saving; });
  assert.equal(builds.length, 0);
  assert.equal(toast.getToasts().some(notice => 'title' in notice && notice.title === 'PDF built'), false);
});

test('build confirmations stay visible when repeated, covered, or already leaving', async t => {
  const { open, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  const { view } = await open();
  render(createElement(Toaster, { duration: 500 }));
  const button = screen.getByRole('button', { name: 'Build PDF' });
  const notices = () => screen.queryAllByText('PDF built').map(node => node.closest('li')).filter(node => node?.dataset.removed === 'false');
  const front = () => notices().find(node => node?.dataset.front === 'true');
  const build = async () => {
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => {
      assert.ok(front(), 'the latest completion is visible at the front');
      assert.equal(notices().length, 1, 'completed builds do not pile up');
    });
  };
  await build();
  await build();
  let other: string | number = '';
  act(() => { other = toast('Another notification', { duration: Infinity }); });
  await waitFor(() => assert.equal(screen.getByText('Another notification').closest('li')?.dataset.front, 'true'));
  await build();
  assert.equal(toast.getToasts().some(notice => notice.id === other), true, 'building preserves unrelated notifications');
  const previous = front();
  await waitFor(() => assert.equal(previous?.dataset.removed, 'true'));
  await build();
  assert.equal(builds.length, 4);
  view.unmount();
  await waitFor(() => assert.equal(notices().length, 0, 'a paper does not leave its build confirmation on the next paper'));
});

test('a failed save or build releases the build action without leaving a success notification', async t => {
  let canSave = false;
  let finishBuild: (result: EditorBuild) => void = () => {};
  let pending: Promise<EditorBuild> | undefined;
  const { open, type, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => {
    if (!canSave) throw 'The disk is full.';
    return { content: request.content, revision: 'r1' };
  }, noHighlights, 'ready', { more: {}, build: () => pending ?? Promise.resolve({ success: true, log: '' }) });
  const { editor, view } = await open();
  const button = screen.getByRole('button', { name: 'Build PDF' });
  const notices = () => toast.getToasts().filter(notice => 'title' in notice && notice.title === 'PDF built');
  type(editor, ' local');
  await act(async () => { fireEvent.click(button); });
  assert.equal(builds.length, 0);
  assert.equal(button.hasAttribute('disabled'), false);
  assert.equal(notices().length, 0);
  canSave = true;
  await act(async () => { fireEvent.click(button); });
  assert.equal(builds.length, 1);
  assert.equal(notices().length, 1);

  pending = new Promise(resolve => { finishBuild = resolve; });
  await act(async () => { fireEvent.click(button); });
  assert.equal(button.hasAttribute('disabled'), true);
  assert.equal(notices().length, 0, 'starting another build retires the previous success');
  await act(async () => { finishBuild({ success: false, log: '! Undefined control sequence.\nl.2 \\badcommand' }); await pending; });
  assert.equal(notices().length, 0);
  assert.equal(button.hasAttribute('disabled'), false);
  assert.ok(screen.getByRole('tab', { name: /Errors/, selected: true }));

  pending = new Promise(resolve => { finishBuild = resolve; });
  await act(async () => { fireEvent.click(button); });
  view.unmount();
  await act(async () => { finishBuild({ success: true, log: '' }); await pending; });
  assert.equal(notices().length, 0, 'a build completing after close never announces success on another paper');
});

test('the busy build button keeps keyboard focus and refuses a second activation', async t => {
  let finish: (result: EditorBuild) => void = () => {};
  const pending = new Promise<EditorBuild>(resolve => { finish = resolve; });
  const { open, builds } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({
    content: request.content, revision: 'r1',
  }), noHighlights, 'ready', { more: {}, build: () => pending });
  await open();
  const build = screen.getByRole('button', { name: 'Build PDF' });
  act(() => { build.focus(); });
  await act(async () => { fireEvent.click(build); });
  assert.equal(document.activeElement, build);
  assert.equal(build.getAttribute('aria-busy'), 'true');
  assert.equal(build.getAttribute('aria-disabled'), 'true');
  await act(async () => { fireEvent.click(build); });
  assert.equal(builds.length, 1);
  await act(async () => { finish({ success: false, log: '! Missing $ inserted.' }); await pending; });
  assert.equal(document.activeElement, build);
  assert.equal(build.hasAttribute('aria-busy'), false);
});

test('ZIP export waits for the native save dialog and reports only a completed write', async t => {
  let finish: (result: { filename: string; bytes: number } | null) => void = () => {};
  let outcome: 'save' | 'cancel' | 'error' = 'save';
  let exports = 0;
  const pending = new Promise<{ filename: string; bytes: number } | null>(resolve => { finish = resolve; });
  const anchors = t.mock.method(window.HTMLAnchorElement.prototype, 'click', () => {});
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {},
    export: () => {
      exports++;
      return outcome === 'save' ? pending : outcome === 'cancel' ? Promise.resolve(null) : Promise.reject('The disk is full.');
    },
  });
  await open();
  const button = screen.getByRole('button', { name: 'Export project as .zip' });
  const confirmations = () => toast.getToasts().filter(notice => 'title' in notice && notice.title === 'Exported translation.zip with its figures and other files.');
  await act(async () => { fireEvent.click(button); });
  assert.equal(exports, 1);
  assert.equal(button.hasAttribute('disabled'), true);
  assert.equal(confirmations().length, 0);
  await act(async () => { finish({ filename: 'translation.zip', bytes: 2048 }); await pending; });
  assert.equal(confirmations().length, 1);
  assert.equal(screen.queryByText(/^Exported /), null);
  assert.equal(anchors.mock.callCount(), 0, 'native export never enters WebKit’s blob download path');
  assert.equal(button.hasAttribute('disabled'), false);

  outcome = 'cancel';
  await act(async () => { fireEvent.click(button); });
  assert.equal(confirmations().length, 0, 'Cancel does not leave a previous export announcement');
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(button.hasAttribute('disabled'), false);

  outcome = 'error';
  await act(async () => { fireEvent.click(button); });
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.type === 'error' && /could not be exported.*disk is full/.test(String(notice.title))));
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(confirmations().length, 0);
  assert.equal(button.hasAttribute('disabled'), false);
});

test('edits whose save never finished come back when the reader reopens the paper', async t => {
  // The app quits while the write is under way: native code never answers it.
  const { open, type, writes } = await macEditor(t, { content: 'base', revision: 'r0' }, () => new Promise<Disk>(() => {}));
  const first = await open();
  type(first.editor, ' local');
  first.view.unmount();
  await waitFor(() => assert.equal(writes.length, 1, 'closing the paper saves what was edited'));

  const again = await open();
  await waitFor(() => assert.equal(again.editor.state.doc.toString(), 'base local'));
  assert.ok(toast.getToasts().some(notice => 'title' in notice && /Your unsaved edits to main\.tex are back/.test(String(notice.title))), 'the return is announced');
});

test('typing during a save that came back with a collaborator’s edits keeps both and saves nothing until the reader chooses', async t => {
  let typeDuringWrite = () => {};
  const { open, type, writes } = await macEditor(t, { content: 'base', revision: 'r0' }, async () => {
    typeDuringWrite();
    return { content: 'remote base local', revision: 'r1' };
  });
  const { editor } = await open();
  type(editor, ' local');
  typeDuringWrite = () => type(editor, ' more');
  await act(async () => { fireEvent.keyDown(screen.getByRole('region', { name: 'Editor' }), { key: 's', metaKey: true }); });

  await waitFor(() => assert.ok(screen.getByRole('alert').textContent?.includes('changed outside the editor')));
  assert.equal(editor.state.doc.toString(), 'base local more', 'the reader’s typing stays in the editor');
  assert.deepEqual(writes.map(write => write.content), ['base local']);
  await act(async () => { fireEvent.keyDown(screen.getByRole('region', { name: 'Editor' }), { key: 's', metaKey: true }); });
  assert.equal(writes.length, 1, 'their merged edits are not overwritten by a later save');
  assert.equal(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Saved main.tex'), false, 'a conflict does not announce a completed save');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep my version' })); });
  assert.ok(screen.getByRole('button', { name: 'Keep my version' }), 'another merge during the write still needs a choice');
  assert.equal(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Saved your version of main.tex'), false);
});

test('a draft set aside for a newer version and the text typed after it both come back after closing before a save', async t => {
  const disk = { content: 'base', revision: 'r0' };
  // The app quits with the last save under way: native code never answers it.
  const { open, type, writes, projectChanged } = await macEditor(t, disk, () => new Promise<Disk>(() => {}));
  const first = await open();
  type(first.editor, ' mine');
  // Before the edit saves, the agent rewrites the file.
  Object.assign(disk, { content: 'agent base', revision: 'r1' });
  act(() => projectChanged());
  await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Load the new version' })));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load the new version' })); });
  await waitFor(() => assert.equal(first.editor.state.doc.toString(), 'agent base'));
  type(first.editor, ' more');
  first.view.unmount();
  await waitFor(() => assert.equal(writes.length, 1, 'closing tries to save the new typing'));

  const again = await open();
  await waitFor(() => assert.equal(again.editor.state.doc.toString(), 'agent base more', 'the typing after loading is the editor’s text again'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore my draft' })); });
  assert.equal(again.editor.state.doc.toString(), 'base mine', 'the set-aside draft is kept too');
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Your draft of main.tex is back' && notice.description === 'It saves over the newer version as you edit.'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore my draft' })); });
  assert.equal(again.editor.state.doc.toString(), 'agent base more', 'restoring swaps, so neither text is lost');
});

test('edits too large to keep on this Mac say so in the bar, and never read as saved', async t => {
  // Past the 2 MB kept for an account's drafts: 1.1 million characters are 2.2 MB as stored.
  const { open, type } = await macEditor(t, { content: 'x'.repeat(1_100_000), revision: 'r0' }, () => new Promise<Disk>(() => {}));
  const { editor } = await open();
  type(editor, ' more');
  await waitFor(() => assert.ok(screen.getByText('Not kept on this Mac')));
  assert.ok(screen.getAllByRole('alert').some(node => /too large to keep on this Mac/.test(node.textContent ?? '')));
  assert.equal(screen.queryByText('Saved'), null);
});

/**
 * The editor's width as a ResizeObserver reports it, the agent's column already taken from it.
 * The DOM environment's observer never calls back; this one does when `resize` is called.
 */
function editorWidth(t: TestContext) {
  const observed: { observer: ResizeObserver; callback: ResizeObserverCallback; target: Element }[] = [];
  const original = globalThis.ResizeObserver;
  class Observer implements ResizeObserver {
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) { this.callback = callback; }
    observe(target: Element) { observed.push({ observer: this, callback: this.callback, target }); }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = Observer;
  t.after(() => { globalThis.ResizeObserver = original; });
  return (width: number) => act(() => {
    for (const { observer, callback, target } of observed) {
      if (!target.classList.contains('le-body')) continue;
      const entry: ResizeObserverEntry = { target, contentRect: new window.DOMRect(0, 0, width, 700), borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] };
      callback([entry], observer);
    }
  });
}

/** The grid's drawn tracks, in pixels, and the separators' announced widths, read from the page. */
function drawn() {
  const body = document.querySelector<HTMLElement>('.le-body')!;
  const value = (name: string) => screen.queryByRole('separator', { name })?.getAttribute('aria-valuenow') ?? null;
  return { layout: body.dataset.layout, columns: body.style.gridTemplateColumns, files: value('Width of the files'), preview: value('Width of the preview') };
}

test('the columns fit the editor’s own width: beside the agent, as the window changes, and stacked when narrow', async t => {
  const resize = editorWidth(t);
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  await open();
  resize(1400);
  assert.deepEqual(drawn(), { layout: 'columns', columns: '232px 24px minmax(0px, 1fr) 24px 440px', files: '232', preview: '440' });

  // The preview's widest leaves the source 320px beside the files and both edges; it is drawn as announced.
  fireEvent.keyDown(screen.getByRole('separator', { name: 'Width of the preview' }), { key: 'End' });
  assert.deepEqual(drawn(), { layout: 'columns', columns: '232px 24px minmax(0px, 1fr) 24px 800px', files: '232', preview: '800' });

  // The window narrows with the agent open beside the editor: 1400 less the 400px agent.
  resize(1000);
  assert.deepEqual(drawn(), { layout: 'columns', columns: '232px 24px minmax(0px, 1fr) 24px 400px', files: '232', preview: '400' });

  // At 800px (a 1200px window beside the agent) the preview stacks under the source.
  resize(800);
  assert.deepEqual(drawn(), { layout: 'stacked', columns: '232px 24px minmax(0px, 1fr)', files: '232', preview: null });
  fireEvent.keyDown(screen.getByRole('separator', { name: 'Width of the files' }), { key: 'ArrowRight' });
  assert.equal(drawn().files, '248', 'a step to the right widens the files, stacked too');

  // Wide again, the widths asked for come back.
  resize(1600);
  assert.deepEqual(drawn(), { layout: 'columns', columns: '248px 24px minmax(0px, 1fr) 24px 800px', files: '248', preview: '800' });

  const fold = screen.getByRole('button', { name: 'Files' });
  fireEvent.click(fold);
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(screen.queryByRole('navigation', { name: 'Project files' }), null, 'folded away, the files are out of reach');
  assert.deepEqual(drawn(), { layout: 'columns', columns: 'minmax(0px, 1fr) 24px 800px', files: null, preview: '800' });
});

test('a separator follows one pointer at a time, and a click steps it as the pointer’s alternative to a drag', async t => {
  const resize = editorWidth(t);
  Object.assign(window, { __PAPERTOK_DOUBLE_CLICK_MS__: 0 });
  t.after(() => Reflect.deleteProperty(window, '__PAPERTOK_DOUBLE_CLICK_MS__'));
  // The DOM environment has no pointer capture; the separator only needs the call to succeed.
  Object.defineProperty(window.Element.prototype, 'setPointerCapture', { configurable: true, value() {} });
  t.after(() => Reflect.deleteProperty(window.Element.prototype, 'setPointerCapture'));
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  await open();
  resize(1400);
  let files = screen.getByRole('separator', { name: 'Width of the files' });

  fireEvent.pointerDown(files, { pointerId: 1, isPrimary: true, button: 0, clientX: 300 });
  // A second finger or pen: ignored while the first drags.
  fireEvent.pointerDown(files, { pointerId: 2, isPrimary: false, button: 0, clientX: 300 });
  fireEvent.pointerMove(files, { pointerId: 2, clientX: 600 });
  fireEvent.pointerUp(files, { pointerId: 2, clientX: 600 });
  assert.equal(drawn().files, '232', 'the other pointer’s release commits nothing');
  fireEvent.pointerMove(files, { pointerId: 1, clientX: 340 });
  await waitFor(() => assert.equal(drawn().columns, '272px 24px minmax(0px, 1fr) 24px 440px', 'the columns follow the edge while it is dragged'));
  assert.equal(drawn().files, '232', 'the width is kept only when the edge is let go');
  fireEvent.pointerUp(files, { pointerId: 1, clientX: 340 });
  assert.deepEqual(drawn(), { layout: 'columns', columns: '272px 24px minmax(0px, 1fr) 24px 440px', files: '272', preview: '440' }, 'the first pointer’s drag is what lands');

  // A drag the system takes away keeps nothing: the columns go back to the widths the editor holds.
  const preview = screen.getByRole('separator', { name: 'Width of the preview' });
  fireEvent.pointerDown(preview, { pointerId: 4, isPrimary: true, button: 0, clientX: 900 });
  fireEvent.pointerMove(preview, { pointerId: 4, clientX: 800 });
  await waitFor(() => assert.equal(drawn().columns, '272px 24px minmax(0px, 1fr) 24px 540px'));
  fireEvent.pointerCancel(preview, { pointerId: 4, clientX: 800 });
  assert.deepEqual(drawn(), { layout: 'columns', columns: '272px 24px minmax(0px, 1fr) 24px 440px', files: '272', preview: '440' });

  // The files folded away while their edge is dragged: the grid is the folded one, not the drag's.
  fireEvent.pointerDown(files, { pointerId: 5, isPrimary: true, button: 0, clientX: 300 });
  fireEvent.pointerMove(files, { pointerId: 5, clientX: 330 });
  await waitFor(() => assert.equal(drawn().columns, '302px 24px minmax(0px, 1fr) 24px 440px'));
  const fold = screen.getByRole('button', { name: 'Files' });
  fireEvent.click(fold);
  assert.equal(drawn().columns, 'minmax(0px, 1fr) 24px 440px');
  fireEvent.click(fold);
  assert.equal(drawn().columns, '272px 24px minmax(0px, 1fr) 24px 440px');
  files = screen.getByRole('separator', { name: 'Width of the files' });

  // A click without a drag steps the width.
  fireEvent.pointerDown(files, { pointerId: 3, isPrimary: true, button: 0, clientX: 400 });
  fireEvent.pointerUp(files, { pointerId: 3, clientX: 400 });
  await waitFor(() => assert.equal(drawn().files, '336'));
});

test('Review highlights opens the pending passages on a fresh and a retained editor, once per request', async t => {
  const { open } = await macEditor(t, { content: 'We study sparse graphs.', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', color: 'teal', status: 'unmatched' }], revision: 'ar1' }),
  });
  const { setHidden, editor } = await open(null, null, true, true);
  const review = () => screen.findByRole('dialog', { name: 'Highlights to place' });
  const first = await review();
  assert.ok(within(first).getByText('sparse graphs'));
  assert.ok(first.hasAttribute('data-instant'));
  fireEvent.keyDown(first, { key: 'Escape' });
  await waitFor(() => assert.equal(document.activeElement?.textContent?.trim(), '1 highlight to place'));
  setHidden(true);
  setHidden(false);
  assert.equal(screen.queryByRole('dialog'), null, 'opening Editor normally keeps the review closed');
  setHidden(true);
  setHidden(false, true);
  fireEvent.click(within(await review()).getByRole('button', { name: 'Choose a place for “sparse graphs”' }));
  await waitFor(() => assert.ok(document.activeElement === editor.contentDOM));
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }));
});

test('a highlight the Mac app could not place is placed on the selected passage, against the file’s and the highlights’ revisions', async t => {
  const disk = { content: 'We study sparse graphs.', revision: 'r0' };
  const placed: Record<string, unknown>[] = [];
  let state: Sync = { project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', note: 'Define sparse.', color: 'teal', status: 'needs-placement' }], revision: 'ar1' };
  const { open, calls } = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => state,
    async place(request) {
      placed.push(request);
      // The Mac app wraps the passage in the source and answers with the new state.
      Object.assign(disk, { content: 'We study \\PaperTokPassage{h1}{sparse graphs}.', revision: 'r2' });
      state = { project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', note: 'Define sparse.', color: 'teal', status: 'applied' }], revision: 'ar2' };
      return state;
    },
  });
  const { editor } = await open();
  fireEvent.click(await screen.findByRole('button', { name: '1 highlight to place' }));
  // The list names the highlight by the reader's words and note, and says why it waits.
  assert.ok(await screen.findByText('Define sparse.'));
  assert.ok(screen.getByText(/Needs a place in the source/));
  fireEvent.click(screen.getByRole('button', { name: 'Choose a place for “sparse graphs”' }));
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }));
  act(() => { editor.dispatch({ selection: { anchor: 9, head: 22 } }); });
  const reads = calls.highlightReads;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place here' })); });

  assert.deepEqual(placed.map(({ id, path, startUtf16, endUtf16, expectedRevision, expectedAnnotationsRevision }) => ({ id, path, startUtf16, endUtf16, expectedRevision, expectedAnnotationsRevision })), [
    { id: 'h1', path: 'main.tex', startUtf16: 9, endUtf16: 22, expectedRevision: 'r0', expectedAnnotationsRevision: 'ar1' },
  ]);
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'We study \\PaperTokPassage{h1}{sparse graphs}.', 'the clean file shows the placed mark'));
  assert.equal(screen.queryByRole('region', { name: 'Placing a highlight' }), null);
  assert.ok(screen.getByText('1 highlight in the source'));
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'Highlight placed in main.tex'));
  await settle();
  assert.equal(calls.highlightReads, reads, 'the placement’s own answer updates the bar, with no second read');
});

test('from the bar to Place here and back by keyboard: the source takes focus, the banner is said, Escape returns to the bar', async t => {
  let state: Sync = { project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', color: 'teal', status: 'needs-placement' }], revision: 'ar1' };
  const { open } = await macEditor(t, { content: 'We study sparse graphs.', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => state,
    place: async () => {
      state = { ...state, revision: 'ar2', annotations: [{ ...state.annotations[0], status: 'applied' }] };
      return state;
    },
  });
  const { view, editor } = await open();
  const indicator = await screen.findByRole('button', { name: '1 highlight to place' });
  // A click with no pointer detail is what Enter or Space sends.
  const choose = async () => {
    act(() => { indicator.focus(); });
    fireEvent.click(indicator);
    fireEvent.click(await screen.findByRole('button', { name: 'Choose a place for “sparse graphs”' }));
    await waitFor(() => assert.ok(document.activeElement === editor.contentDOM, `the source takes focus, not ${named(document.activeElement)}`));
  };

  await choose();
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }));
  assert.ok([...view.container.querySelectorAll('[role="status"]')].some(node => node.textContent === 'Select where “sparse graphs” belongs in the source, then choose Place here.'), 'the banner is said');
  // The Reader is a dialog that closes on any Escape reaching the document.
  const reachedDocument: string[] = [];
  const listen = (event: KeyboardEvent) => reachedDocument.push(event.key);
  document.addEventListener('keydown', listen);
  t.after(() => document.removeEventListener('keydown', listen));
  fireEvent.keyDown(editor.contentDOM, { key: 'Escape', isComposing: true });
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }), 'an Escape that ends a composition leaves the placement');
  reachedDocument.length = 0;
  fireEvent.keyDown(editor.contentDOM, { key: 'Escape' });
  assert.ok(screen.queryByRole('region', { name: 'Placing a highlight' }) === null, 'Escape cancels the placement');
  assert.deepEqual(reachedDocument, [], 'and goes no further: the Reader stays open');
  assert.ok(document.activeElement === indicator, `focus returns where it started, not ${named(document.activeElement)}`);

  await choose();
  // The list opened again from the bar during the placement, and closed, gives focus back to the bar.
  act(() => { indicator.focus(); });
  fireEvent.click(indicator);
  fireEvent.keyDown(await screen.findByRole('dialog', { name: 'Highlights to place' }), { key: 'Escape' });
  await waitFor(() => assert.ok(screen.queryByRole('dialog') === null));
  await waitFor(() => assert.ok(document.activeElement === indicator, `a list merely closed returns focus to the bar, not ${named(document.activeElement)}`));
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }), 'the placement goes on');
  const order = [...view.container.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]')];
  // Place here first, as in the column's other banners: two Shift-Tabs from the source.
  assert.deepEqual(order.slice(order.indexOf(editor.contentDOM) - 2, order.indexOf(editor.contentDOM)).map(node => node.textContent), ['Place here', 'Cancel']);
  act(() => { editor.dispatch({ selection: { anchor: 9, head: 22 } }); });
  const place = screen.getByRole('button', { name: 'Place here' });
  act(() => { place.focus(); });
  await act(async () => { fireEvent.click(place); });
  await waitFor(() => assert.ok(screen.queryByRole('region', { name: 'Placing a highlight' }) === null));
  assert.ok(document.activeElement === editor.contentDOM, `focus stays in the source once the banner goes, not ${named(document.activeElement)}`);
});

test('a merged save requires selecting the passage again before a highlight can be placed', async t => {
  const disk = { content: 'We study sparse graphs.', revision: 'r0' };
  const prefix = 'A collaborator writes. ';
  const placed: Record<string, unknown>[] = [];
  let state: Sync = { project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', color: 'teal', status: 'needs-placement' }], revision: 'ar1' };
  const { open, type, writes } = await macEditor(t, disk, async request => ({ content: prefix + request.content, revision: 'r1' }), {
    read: async () => state,
    place: async request => {
      placed.push(request);
      state = { ...state, revision: 'ar2', annotations: [{ ...state.annotations[0], status: 'applied' }] };
      return state;
    },
  });
  const { editor } = await open();
  fireEvent.click(await screen.findByRole('button', { name: '1 highlight to place' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Choose a place for/ }));
  type(editor, ' Our local addition.');
  act(() => { editor.dispatch({ selection: { anchor: 9, head: 22 } }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place here' })); });

  assert.equal(writes.length, 1);
  assert.equal(editor.state.doc.toString(), 'A collaborator writes. We study sparse graphs. Our local addition.');
  assert.equal(placed.length, 0, 'old selection offsets must not be sent with the merged revision');
  assert.ok(screen.getByRole('alert').textContent?.includes('Select the passage again'));
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }));

  act(() => { editor.dispatch({ selection: { anchor: prefix.length + 9, head: prefix.length + 22 } }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place here' })); });
  assert.deepEqual(placed, [{ id: 'h1', path: 'main.tex', startUtf16: 32, endUtf16: 45, expectedRevision: 'r1', expectedAnnotationsRevision: 'ar1' }]);
  assert.equal(screen.queryByRole('region', { name: 'Placing a highlight' }), null);
});

test('placing a highlight saves unchanged selected source against the returned revision', async t => {
  const placed: Record<string, unknown>[] = [];
  const state: Sync = { project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', color: 'teal', status: 'needs-placement' }], revision: 'ar1' };
  const { open, type } = await macEditor(t, { content: 'We study sparse graphs.', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => state,
    place: async request => { placed.push(request); return { ...state, annotations: [] }; },
  });
  const { editor } = await open();
  fireEvent.click(await screen.findByRole('button', { name: '1 highlight to place' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Choose a place for/ }));
  type(editor, ' Our local addition.');
  act(() => { editor.dispatch({ selection: { anchor: 9, head: 22 } }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place here' })); });
  assert.deepEqual(placed, [{ id: 'h1', path: 'main.tex', startUtf16: 9, endUtf16: 22, expectedRevision: 'r1', expectedAnnotationsRevision: 'ar1' }]);
});

test('a refused placement says why and keeps the selection and the file as they were', async t => {
  const { open } = await macEditor(t, { content: 'We study sparse graphs.', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [{ id: 'h1', quote: 'sparse graphs', color: 'yellow', status: 'unmatched', reason: 'The words are not in the source.' }], revision: 'ar1' }),
    place: async () => { throw 'The selection crosses a math environment.'; },
  });
  const { editor } = await open();
  fireEvent.click(await screen.findByRole('button', { name: '1 highlight to place' }));
  fireEvent.click(await screen.findByRole('button', { name: /^Choose a place for/ }));
  act(() => { editor.dispatch({ selection: { anchor: 9, head: 22 } }); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Place here' })); });
  await waitFor(() => assert.ok(screen.getByText('The selection crosses a math environment.')));
  assert.deepEqual([editor.state.selection.main.from, editor.state.selection.main.to], [9, 22]);
  assert.equal(editor.state.doc.toString(), 'We study sparse graphs.');
  assert.ok(screen.getByRole('region', { name: 'Placing a highlight' }), 'the reader can try again');
});

test('highlights that could not be read say so in the bar, and the list offers to read them again', async t => {
  let attempts = 0;
  const { open } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => { attempts++; throw 'The reader’s highlights are not synced yet.'; },
  });
  const { view } = await open();
  const bar = view.container.querySelector<HTMLElement>('.le-bar');
  assert.ok(bar);
  const fromBar = attempts;
  await act(async () => { fireEvent.click(await within(bar).findByRole('button', { name: 'Try again' })); });
  assert.equal(attempts, fromBar + 1, 'Try again is in the bar itself');
  fireEvent.click(await screen.findByRole('button', { name: 'Highlights could not be loaded' }));
  assert.ok(await screen.findByRole('dialog', { name: 'Highlights could not be loaded' }), 'the list is titled by what it shows');
  assert.ok(await screen.findByText('The reader’s highlights are not synced yet.'));
  const before = attempts;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  assert.equal(attempts, before + 1);
});

test('the bar says each change of the highlights once, in one live region, and offers Try again once the account cannot be reached', async t => {
  const { open, type, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: 'empty', hasVerifiedSnapshot: false }),
  });
  const { view, editor, setSaved } = await open(null, saved('checking'));
  const bar = view.container.querySelector<HTMLElement>('.le-bar');
  assert.ok(bar);
  const region = within(bar).getByRole('status');
  await waitFor(() => assert.equal(region.textContent, 'Waiting for your account…'));
  assert.equal(region.querySelector('.working-dots')?.getAttribute('aria-hidden'), 'true', 'the dots that move are not read twice');
  assert.ok(within(bar).queryByRole('button', { name: 'Try again' }) === null, 'nothing to try while the account has not answered');
  const said: string[] = [];
  const observer = new MutationObserver(() => said.push(region.textContent ?? ''));
  observer.observe(region, { subtree: true, childList: true, characterData: true });
  t.after(() => observer.disconnect());

  type(editor, ' more');
  await settle();
  assert.deepEqual(said, [], 'a render that keeps the state does not touch the region');
  // The reader's watcher gives up on the account: the wait has a way out.
  setSaved(saved('unavailable'));
  await waitFor(() => assert.equal(region.textContent, 'Highlights could not be loaded'));
  await settle();
  assert.deepEqual(said, ['Highlights could not be loaded'], 'said once');
  assert.ok(within(bar).getByRole('status') === region, 'the same node through every state');

  // Try again asks the account again: the wait shows, and the button stays, busy, where focus is.
  const again = within(bar).getByRole('button', { name: 'Try again' });
  act(() => { again.focus(); });
  await act(async () => { fireEvent.click(again); });
  assert.equal(calls.reconnects, 1);
  assert.equal(region.textContent, 'Waiting for your account…');
  assert.ok(document.activeElement === again, `focus stays on the button, not ${named(document.activeElement)}`);
  assert.match(again.textContent ?? '', /^Trying…$/);
  assert.equal(again.getAttribute('aria-busy'), 'true');
  // No answer again: back to could not be loaded, said again, with the same button.
  said.length = 0;
  setSaved({ ...saved('unavailable'), problem: { kind: 'no-answer' } });
  await waitFor(() => assert.equal(region.textContent, 'Highlights could not be loaded'));
  assert.deepEqual(said, ['Highlights could not be loaded']);
  assert.ok(document.activeElement === again && again.textContent === 'Try again', 'the same button offers another try');
  // The list says why, and its Try again asks the account too.
  fireEvent.click(within(bar).getByRole('button', { name: 'Highlights could not be loaded' }));
  const dialog = await screen.findByRole('dialog', { name: 'Highlights could not be loaded' });
  assert.match(within(dialog).getByRole('status').textContent ?? '', /^Your account did not answer after several tries, so Editor does not have your highlights yet\./);
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' })); });
  assert.equal(calls.reconnects, 2);
  assert.ok(within(dialog).getByRole('button', { name: 'Trying…' }));
});

test('Try again after the account answers settles the bar: its highlights are sent and the button gives focus on', async t => {
  const native = { verified: false };
  const { open, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: native.verified ? [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }] : [], revision: 'ar1', hasVerifiedSnapshot: native.verified }),
    sync: async () => { native.verified = true; return { project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }], revision: 'ar1' }; },
  });
  const { view, setSaved } = await open(null, saved('unavailable'));
  const bar = view.container.querySelector<HTMLElement>('.le-bar');
  assert.ok(bar);
  const again = await within(bar).findByRole('button', { name: 'Try again' });
  act(() => { again.focus(); });
  await act(async () => { fireEvent.click(again); });
  assert.equal(calls.reconnects, 1);
  setSaved(saved('ready', [savedHighlight]));
  await waitFor(() => assert.equal(within(bar).getByRole('status').textContent, '1 highlight in the source'));
  assert.equal(calls.highlightSends, 1, 'the account’s answer is sent to the Mac app');
  assert.ok(within(bar).queryByRole('button', { name: /^Try/ }) === null, 'Try again goes once the highlights are in');
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Overleaf' }), `focus moves on to Overleaf, not ${named(document.activeElement)}`);
});

test('with no highlight to list, the highlights’ dialog is a status: the reason and Try again, then Done once every highlight has its place', async t => {
  let answer: { resolve: (sync: Sync) => void; reject: (cause: string) => void } | null = null;
  let hold = false;
  const placed: Sync = { project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }], revision: 'ar1' };
  const { open, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: () => (hold ? new Promise<Sync>((resolve, reject) => { answer = { resolve, reject }; }) : Promise.resolve(placed)),
  });
  const { view } = await open();
  const bar = view.container.querySelector<HTMLElement>('.le-bar');
  assert.ok(bar);
  await within(bar).findByText('1 highlight in the source');
  await settle();
  hold = true;
  await act(async () => { projectChanged(); });
  await act(async () => { answer?.reject('The highlights could not be read.'); });
  fireEvent.click(await within(bar).findByRole('button', { name: 'Highlights could not be loaded' }));
  const dialog = await screen.findByRole('dialog', { name: 'Highlights could not be loaded' });
  const reason = within(dialog).getByRole('alert');
  assert.equal(reason.textContent, 'The highlights could not be read.', 'the Mac app’s reason is its one sentence');
  assert.equal(dialog.getAttribute('aria-describedby'), reason.id, 'and the dialog’s description');
  assert.equal(within(dialog).queryByRole('list'), null);

  // While the try runs on the last answer, nothing is said to be placed yet.
  const again = within(dialog).getByRole('button', { name: 'Try again' });
  act(() => { again.focus(); });
  await act(async () => { fireEvent.click(again); });
  assert.ok(within(dialog).getByRole('button', { name: 'Trying…' }) === again);
  assert.equal(within(dialog).queryByText('Every highlight has its place in the source.'), null);
  await act(async () => { answer?.resolve(placed); });
  await waitFor(() => assert.equal(within(dialog).getByRole('status').textContent, 'Every highlight has its place in the source.'));
  assert.ok(screen.getByRole('dialog', { name: 'Highlights in the source' }) === dialog);
  const done = within(dialog).getByRole('button', { name: 'Done' });
  assert.ok(document.activeElement === done, `focus stays on the button as it turns to Done, not ${named(document.activeElement)}`);
  // The bar's button went with the question, so Done closes onto the source.
  fireEvent.click(done);
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  await waitFor(() => assert.ok(view.container.querySelector('.le-source-column .cm-content') === document.activeElement, `focus goes to the source, not ${named(document.activeElement)}`));
});

test('Try again after a refused read keeps its place and focus while the read runs, and offers another try if it fails again', async t => {
  let answer: { resolve: (sync: Sync) => void; reject: (cause: string) => void } | null = null;
  let hold = false;
  const placed: Sync = { project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }], revision: 'ar1' };
  const { open, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: () => (hold ? new Promise<Sync>((resolve, reject) => { answer = { resolve, reject }; }) : Promise.resolve(placed)),
  });
  const { view } = await open();
  const bar = view.container.querySelector<HTMLElement>('.le-bar');
  assert.ok(bar);
  await within(bar).findByText('1 highlight in the source');
  await settle();
  hold = true;
  // Another writer changes the project, and the Mac app refuses the read that follows.
  await act(async () => { projectChanged(); });
  await act(async () => { answer?.reject('The highlights could not be read.'); });
  const again = await within(bar).findByRole('button', { name: 'Try again' });
  act(() => { again.focus(); });
  await act(async () => { fireEvent.click(again); });
  assert.ok(document.activeElement === again, `focus stays on the button while the read runs, not ${named(document.activeElement)}`);
  assert.match(again.textContent ?? '', /^Trying…$/);
  await act(async () => { answer?.reject('The highlights could not be read.'); });
  await waitFor(() => assert.equal(within(bar).getByRole('status').textContent, 'Highlights could not be loaded'));
  assert.ok(document.activeElement === again && again.textContent === 'Try again', `the same button, focused, offers another try, not ${named(document.activeElement)}`);
  await act(async () => { fireEvent.click(again); });
  await act(async () => { answer?.resolve(placed); });
  await waitFor(() => assert.equal(within(bar).getByRole('status').textContent, '1 highlight in the source'));
});

test('when the bar’s button goes while it has focus, focus moves to the next control in the bar', async t => {
  let rows: Sync['annotations'] = [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'needs-placement' }];
  const { open, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: rows, revision: rows[0].status }),
  });
  await open();
  const button = await screen.findByRole('button', { name: '1 highlight to place' });
  act(() => { button.focus(); });
  // Another writer (the agent, History) places the last highlight.
  rows = [{ ...rows[0], status: 'applied' }];
  await act(async () => { projectChanged(); });
  await waitFor(() => assert.ok(screen.getByText('1 highlight in the source')));
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Overleaf' }), `focus is on Overleaf, not ${named(document.activeElement)}`);
});

test('matching that ran out of time asks for highlights placed by hand, not a repair, and can be checked again; live editing is named, its message says what to do', async t => {
  const slow = 'Finding your highlights in the source took too long, so none were placed. Place each one by selecting its passage in the source.';
  const live = 'Your highlights cannot be added while live Overleaf editing is on. Pause it, sync the project, then reconnect.';
  let state: Sync = { project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'needs-placement', reason: slow }], revision: 'ar1', reconciliationError: slow, reconciliationErrorKind: 'timeLimit' };
  const { open, builds, projectChanged, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), { read: async () => state });
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Highlights to place by hand' }));
  const dialog = await screen.findByRole('dialog', { name: 'Finding highlights took too long' });
  assert.ok(within(dialog).getAllByText(slow, { exact: false }).length > 0, 'the Mac app’s words, as they come');
  assert.ok(within(dialog).getByRole('button', { name: 'Choose a place for “in the limit”' }));
  // With rows or without, the list has a way on: the Mac app is asked again.
  const reads = calls.highlightReads;
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Check again' })); });
  assert.equal(calls.highlightReads, reads + 1);
  assert.doesNotMatch(dialog.textContent ?? '', /repair|History/);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  assert.deepEqual(builds, []);
  assert.ok(screen.getAllByRole('alert').some(node => node.textContent === `The PDF was not built. ${slow}`));

  state = { ...state, annotations: [{ ...state.annotations[0], reason: live }], reconciliationError: live, reconciliationErrorKind: 'liveCollaboration' };
  await act(async () => { projectChanged(); });
  fireEvent.click(await screen.findByRole('button', { name: 'Highlights wait on live editing' }));
  const paused = await screen.findByRole('dialog', { name: 'Highlights wait on live Overleaf editing' });
  assert.ok(within(paused).getAllByRole('alert').some(node => node.textContent?.includes(live)));
  assert.ok(within(paused).getByRole('button', { name: 'Check again' }));
});

test('the PDF waits for the reader’s highlights only before the Mac app ever had them, and offline builds with the last saved ones', async t => {
  const native = { verified: false };
  const rows: Sync['annotations'] = [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }];
  const { open, builds } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: rows, revision: 'ar1', hasVerifiedSnapshot: native.verified }),
    // The reader's send gives the Mac app a confirmed set. Its mark is already in the source, so nothing is announced.
    sync: async () => { native.verified = true; return { project: null, annotations: rows, revision: 'ar1' }; },
  });
  const { editor, setSaved } = await open(null, saved('unavailable'));
  assert.ok(await screen.findByText('Highlights could not be loaded'), 'no confirmed set yet, and none could be loaded');
  act(() => { editor.focus(); });
  assert.equal(editor.state.readOnly, false, 'editing never waits for the highlights');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  assert.deepEqual(builds, []);
  assert.ok(screen.getAllByRole('alert').some(node => /have not reached the editor yet/.test(node.textContent ?? '')));

  // The account answers and the reader sends its highlights: the build that was refused runs. Then
  // the connection drops again.
  setSaved(saved('ready', [savedHighlight]));
  assert.ok(await screen.findByText('1 highlight in the source'));
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
  setSaved(saved('unavailable', [savedHighlight]));
  assert.ok(await screen.findByText('Highlights as last saved'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex', 'main.tex']));
  assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'PDF built' && /Built with your highlights as last saved/.test(String(notice.description ?? ''))));
  assert.equal(screen.queryByText('The PDF is built.'), null);
});

/** An animation on the element ends: the test DOM runs none, and React listens for the prefixed name there. */
const animationEnds = (element: Element) => {
  fireEvent(element, new window.Event('animationend', { bubbles: true }));
  fireEvent(element, new window.Event('webkitAnimationEnd', { bubbles: true }));
};
/** Long enough on screen for a wait to count as one: the end of a shorter one is not drawn. */
const waitLasts = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });

test('what follows a wait arrives in its place once', async t => {
  const { open } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: 'empty', hasVerifiedSnapshot: false }),
  });
  const { view, setSaved } = await open(null, saved('checking'));
  await waitFor(() => assert.ok([...document.querySelectorAll('[role="status"]')].some(region => region.textContent === 'Waiting for your account…')));
  await waitLasts();
  setSaved(saved('unavailable'));
  const failed = await screen.findByRole('button', { name: 'Highlights could not be loaded' });
  assert.equal(failed.hasAttribute('data-arrived'), true);
  assert.ok(view.container.querySelector('.le-placement[data-leaving]') === null, 'the words it replaces do not linger beside it');
  animationEnds(failed);
  assert.equal(failed.hasAttribute('data-arrived'), false, 'its arrival plays once');
});

test('a wait that ends while the editor is out of sight leaves nothing to play when it is shown again', async t => {
  const native = { verified: false };
  const { open, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: native.verified ? 'verified' : 'empty', hasVerifiedSnapshot: native.verified }),
    sync: async () => { native.verified = true; return { project: null, annotations: [], revision: 'verified' }; },
  });
  const { view, setSaved, setHidden } = await open(null, saved('checking'));
  await waitFor(() => assert.ok(view.container.querySelector('.le-placement[data-state="checking"]')));
  await waitLasts();
  // Another tab comes in front, and the account answers behind it.
  act(() => setHidden(true));
  let left = false;
  const observer = new MutationObserver(() => { left ||= view.container.querySelector('.le-placement[data-leaving]') !== null; });
  observer.observe(view.container, { subtree: true, childList: true, attributes: true });
  t.after(() => observer.disconnect());
  setSaved(saved('ready'));
  await waitFor(() => assert.equal(calls.highlightSends, 1));
  await waitFor(() => assert.ok(view.container.querySelector('.le-placement') === null));
  act(() => setHidden(false));
  await settle();
  assert.equal(left, false, 'no words were kept to leave');
  assert.ok(view.container.querySelector('.le-placement') === null);
});

test('the editor opened before the account answered settles once the reader’s send confirms the highlights, and builds', async t => {
  const native = { verified: false };
  const { open, builds, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: native.verified ? 'verified' : 'empty', hasVerifiedSnapshot: native.verified }),
    // Zero highlights change nothing in the source: the Mac app announces nothing.
    sync: async () => { native.verified = true; return { project: null, annotations: [], revision: 'verified' }; },
  });
  const { view, setSaved } = await open(null, saved('checking'));
  // The waiting words draw their ellipsis as moving dots, so the line is read whole from its region.
  await waitFor(() => assert.ok([...document.querySelectorAll('[role="status"]')].some(region => region.textContent === 'Waiting for your account…')));
  await waitLasts();
  setSaved(saved('ready'));
  await waitFor(() => assert.equal(calls.highlightSends, 1));
  // A paper with no highlights says nothing: the wait's words leave, and the bar closes up after them.
  const leaving = await waitFor(() => {
    const found = view.container.querySelector('.le-placement[data-leaving]');
    assert.ok(found);
    return found;
  });
  assert.ok(view.container.querySelector('.le-placement:not([data-leaving])') === null);
  assert.equal(leaving.getAttribute('aria-hidden'), 'true');
  assert.ok(leaving.closest('[role="status"]') === null, 'the words that leave are not said again');
  assert.match(leaving.textContent ?? '', /^(Waiting for your account|Loading highlights)…$/, 'the wait’s own words, whichever stood');
  const dots = leaving.querySelector('.working-dots');
  assert.ok(dots);
  animationEnds(dots);
  assert.equal(leaving.isConnected, true, 'the dots’ own animation is not the end of the leave');
  animationEnds(leaving);
  assert.ok(view.container.querySelector('.le-placement') === null);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
  assert.equal(screen.queryAllByRole('alert').some(node => /have not reached the editor yet/.test(node.textContent ?? '')), false);
});

test('a build asked for while the account was still answering runs once when the highlights arrive, and its refusal is taken down', async t => {
  const native = { verified: false };
  const { open, builds, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: native.verified ? 'verified' : 'empty', hasVerifiedSnapshot: native.verified }),
    sync: async () => { native.verified = true; return { project: null, annotations: [], revision: 'verified' }; },
  });
  const { setSaved } = await open(null, saved('checking'));
  const refused = () => screen.queryAllByRole('alert').some(node => /have not reached the editor yet/.test(node.textContent ?? ''));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  assert.deepEqual(builds, []);
  assert.equal(refused(), true);
  setSaved(saved('ready'));
  await waitFor(() => assert.deepEqual(builds, ['main.tex'], 'built without another press'));
  assert.equal(refused(), false);
  await act(async () => { projectChanged(); });
  await settle();
  assert.deepEqual(builds, ['main.tex'], 'once');
});

test('a build nobody asked for does not start when the highlights arrive', async t => {
  const native = { verified: false };
  const { open, builds, calls } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: native.verified ? 'verified' : 'empty', hasVerifiedSnapshot: native.verified }),
    sync: async () => { native.verified = true; return { project: null, annotations: [], revision: 'verified' }; },
  });
  const { setSaved } = await open(null, saved('checking'));
  setSaved(saved('ready'));
  await waitFor(() => assert.equal(calls.highlightSends, 1));
  await settle();
  assert.deepEqual(builds, []);
});

test('a send the Mac app refused is sent again when it announces the project, and the bar settles', async t => {
  let refuse = true;
  const { open, builds, calls, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [], revision: 'empty', hasVerifiedSnapshot: false }),
    sync: async () => {
      if (refuse) throw 'The Mac app could not keep these highlights.';
      return { project: null, annotations: [], revision: 'verified' };
    },
  });
  const { view } = await open(null, saved('ready'));
  assert.ok(await screen.findByRole('button', { name: 'Highlights could not be loaded' }));
  refuse = false;
  await act(async () => { projectChanged(); });
  await waitFor(() => assert.ok(view.container.querySelector('.le-placement') === null));
  assert.equal(calls.highlightSends, 2);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
});

test('a project event reads the highlights once, beside the editor’s own reopening of the project', async t => {
  const { open, calls, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  await open();
  await settle();
  const before = { ...calls };
  await act(async () => { projectChanged(); });
  await settle();
  assert.deepEqual({ reads: calls.highlightReads - before.highlightReads, opens: calls.opens - before.opens }, { reads: 1, opens: 1 });
});

test('a highlight waiting for a place does not hold Build PDF back: a refusal is shown, a PDF built without it says so', async t => {
  let refuse = true;
  const { open, builds } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'needs-placement' }], revision: 'ar1' }),
  }, 'ready', {
    more: {},
    build: async () => {
      // A Mac app from before builds left such highlights out refuses; a newer one counts them.
      if (refuse) throw 'Highlights need a place before the PDF can be built.';
      return { success: true, log: '', unplacedAnnotations: 1 };
    },
  });
  await open();
  assert.ok(await screen.findByRole('button', { name: '1 highlight to place' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
  const refusal = () => toast.getToasts().find(notice => 'title' in notice && notice.type === 'error'
    && notice.title === 'The PDF could not be built.' && notice.description === 'Highlights need a place before the PDF can be built.');
  await waitFor(() => assert.ok(refusal()));
  assert.equal(screen.queryByText(/Highlights need a place before the PDF can be built/), null);
  refuse = false;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex', 'main.tex']));
  await waitFor(() => assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'PDF built' && notice.description === 'Built without 1 highlight that still needs a place.')));
  assert.equal(refusal(), undefined, 'the successful build replaces the refusal');
  // The notice opens the list the bar's button opens.
  render(createElement(Toaster));
  fireEvent.click(await screen.findByRole('button', { name: 'Place highlight' }));
  assert.ok(await screen.findByRole('dialog', { name: 'Highlights to place' }));
});

test('a PDF built after a read of the highlights failed says it used them as last saved', async t => {
  let refuse = false;
  const { open, builds, projectChanged } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => {
      if (refuse) throw 'The highlights could not be read.';
      return { project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'applied' }], revision: 'ar1' };
    },
  });
  await open();
  await screen.findByText('1 highlight in the source');
  await settle();
  refuse = true;
  await act(async () => { projectChanged(); });
  await screen.findByRole('button', { name: 'Highlights could not be loaded' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
  await waitFor(() => assert.ok(toast.getToasts().some(notice => 'title' in notice && notice.title === 'PDF built'
    && notice.description === 'Built with your highlights as last saved. Newer ones from the reader were not checked.')));
});

test('the build notice’s Place highlight opens nothing over another tab, and only closes the notice', async t => {
  const { open, builds } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'needs-placement' }], revision: 'ar1' }),
  }, 'ready', { more: {}, build: async () => ({ success: true, log: '', unplacedAnnotations: 1 }) });
  const { setHidden } = await open();
  await screen.findByRole('button', { name: '1 highlight to place' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  await waitFor(() => assert.deepEqual(builds, ['main.tex']));
  render(createElement(Toaster));
  const action = await screen.findByRole('button', { name: 'Place highlight' });
  // The reader switches to the paper before pressing it.
  setHidden(true);
  await act(async () => { fireEvent.click(action); });
  await settle();
  assert.ok(screen.queryByRole('dialog') === null, 'no list opens over the Reader');
});

test('an unmatched highlight is listed by its words, with why it waits', async t => {
  const { open } = await macEditor(t, { content: 'x', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => ({ project: null, annotations: [{ id: 'h1', quote: 'in the limit', color: 'yellow', status: 'unmatched', reason: 'The words are not in the source.' }], revision: 'ar1' }),
  });
  await open();
  fireEvent.click(await screen.findByRole('button', { name: '1 highlight to place' }));
  assert.ok(await screen.findByText('in the limit'));
  assert.ok(screen.getByText(/Not found in the source\. The words are not in the source\./));
});

test('a key pressed while a click’s step waits out the double-click wins, and a drag does too', async t => {
  const resize = editorWidth(t);
  // A real double-click interval: the click's step is still waiting when the key comes.
  Object.assign(window, { __PAPERTOK_DOUBLE_CLICK_MS__: 40 });
  t.after(() => Reflect.deleteProperty(window, '__PAPERTOK_DOUBLE_CLICK_MS__'));
  Object.defineProperty(window.Element.prototype, 'setPointerCapture', { configurable: true, value() {} });
  t.after(() => Reflect.deleteProperty(window.Element.prototype, 'setPointerCapture'));
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  await open();
  resize(1400);
  const files = screen.getByRole('separator', { name: 'Width of the files' });
  const later = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });

  fireEvent.pointerDown(files, { pointerId: 1, isPrimary: true, button: 0, clientX: 300 });
  fireEvent.pointerUp(files, { pointerId: 1, clientX: 300 });
  fireEvent.keyDown(files, { key: 'Home' });
  assert.equal(drawn().files, '160');
  await later();
  assert.equal(drawn().files, '160', 'the click’s step does not land after the key');

  fireEvent.pointerDown(files, { pointerId: 2, isPrimary: true, button: 0, clientX: 300 });
  fireEvent.pointerUp(files, { pointerId: 2, clientX: 300 });
  fireEvent.pointerDown(files, { pointerId: 3, isPrimary: true, button: 0, clientX: 300 });
  fireEvent.pointerMove(files, { pointerId: 3, clientX: 320 });
  fireEvent.pointerUp(files, { pointerId: 3, clientX: 320 });
  await later();
  assert.equal(drawn().files, '180', 'the drag lands, and the earlier click’s step does not');
});

test('highlight marks that need repair keep the source editable, block the build and say why, with no rows to list', async t => {
  let reads = 0;
  const { open, builds } = await macEditor(t, { content: 'We study graphs.', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), {
    read: async () => { reads++; return { project: null, annotations: [], revision: 'ar3', hasVerifiedSnapshot: true, reconciliationError: 'A note’s mark was removed from main.tex.' }; },
  });
  const { editor } = await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Highlights need repair' }));
  assert.ok((await screen.findByRole('dialog', { name: 'Highlights need repair' })).textContent?.includes('A note’s mark was removed from main.tex.'));
  assert.equal(screen.queryByText('Every highlight has its place in the source.'), null, 'an empty list is not shown as done');
  const before = reads;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check again' })); });
  assert.equal(reads, before + 1);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

  assert.equal(editor.state.readOnly, false, 'the source stays editable to repair it');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Build PDF' })); });
  assert.deepEqual(builds, []);
  assert.ok(screen.getAllByRole('alert').some(node => /need repair before the PDF can be built/.test(node.textContent ?? '')));
});

/** A read the test answers later. */
function held() {
  let settle: (disk: Disk) => void = () => {};
  const promise = new Promise<Disk>((resolve) => { settle = resolve; });
  return { promise, settle: (disk: Disk) => act(async () => { settle(disk); await promise; }) };
}
const KEY = { uid: 'reader', paperKey: 'arxiv:2401.00001', project: 'p1' };
const kept = () => readEditorDrafts(KEY.uid, KEY.paperKey, KEY.project);

test('a kept draft of a file that cannot be read now stays kept while other files are edited and saved', async t => {
  writeEditorDrafts(KEY.uid, KEY.paperKey, KEY.project, {
    'b.tex': { revision: 'rb', text: 'b draft', asides: [] },
  });
  const { open, type } = await macEditor(t, { content: 'base', revision: 'r0' }, () => new Promise<Disk>(() => {}), noHighlights, 'ready', {
    more: { 'b.tex': { content: 'b disk', revision: 'rb' } },
    read: path => (path === 'b.tex' ? Promise.reject('b.tex is locked') : undefined),
  });
  const { editor } = await open();
  type(editor, ' local');
  await waitFor(() => assert.equal(kept()['main.tex']?.text, 'base local'));
  assert.deepEqual(kept()['b.tex'], { revision: 'rb', text: 'b draft', asides: [] }, 'the unread file’s draft is not dropped');
});

test('a file opened before the kept drafts are read comes back with its draft', async t => {
  writeEditorDrafts(KEY.uid, KEY.paperKey, KEY.project, {
    'b.tex': { revision: 'rb', text: 'b draft', asides: [] },
  });
  const first = held();
  const firstB = held();
  let bReads = 0;
  const { open } = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: { 'b.tex': { content: 'b disk', revision: 'rb' } },
    read: path => (path === 'main.tex' ? first.promise : path === 'b.tex' && bReads++ === 0 ? firstB.promise : undefined),
  });
  const opening = open();
  fireEvent.click(await screen.findByRole('button', { name: /^b\.tex/ }));
  const { editor } = await opening;
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'b draft', 'the draft, not the file on disk'));
  await first.settle({ content: 'base', revision: 'r0' });
  await firstB.settle({ content: 'b disk', revision: 'rb' });
  assert.equal(editor.state.doc.toString(), 'b draft');
  assert.equal(kept()['b.tex']?.text, 'b draft');
});

test('a reload asked for before a save does not bring the older text back over it', async t => {
  let hold: ReturnType<typeof held> | null = null;
  const disk = { content: 'base', revision: 'r0' };
  const { open, type, projectChanged } = await macEditor(t, disk, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {},
    read: () => hold?.promise,
  });
  const { editor } = await open();
  type(editor, ' local');
  // Another writer's change is announced; its read of main.tex answers late, with the text before the save.
  hold = held();
  const late = hold;
  act(() => projectChanged());
  await act(async () => { fireEvent.keyDown(screen.getByRole('region', { name: 'Editor' }), { key: 's', metaKey: true }); });
  await waitFor(() => assert.ok(screen.getByText('Saved')));
  hold = null;
  await late.settle({ content: 'base', revision: 'r0' });
  assert.equal(editor.state.doc.toString(), 'base local');
  assert.equal(screen.queryByRole('button', { name: 'Load the new version' }), null);
});

test('the file chosen last stays open when an earlier file’s read answers after it', async t => {
  const first = held();
  const { open } = await macEditor(t, { content: 'main text', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: { 'b.tex': { content: 'b text', revision: 'rb' } },
    read: path => (path === 'main.tex' ? first.promise : undefined),
  });
  const opening = open();
  fireEvent.click(await screen.findByRole('button', { name: /^b\.tex/ }));
  const { editor } = await opening;
  await waitFor(() => assert.equal(editor.state.doc.toString(), 'b text'));
  await first.settle({ content: 'main text', revision: 'r0' });
  assert.equal(editor.state.doc.toString(), 'b text', 'main.tex answered late and does not take its place');
  assert.equal(screen.getByRole('button', { name: /^b\.tex/ }).getAttribute('aria-current'), 'true');
});

function deferredAsset() {
  let resolve: (asset: EditorAsset) => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<EditorAsset>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const imageAsset: EditorAsset = { mime: 'image/png', dataBase64: 'aW1hZ2U=' };
const assetFiles: EditorProject['files'] = [{ path: 'a.png', kind: 'image', size: 5 }, { path: 'b.png', kind: 'image', size: 5 }];

async function assetEditor(t: TestContext, asset: (path: string) => Promise<EditorAsset>) {
  return macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', { more: {}, assets: assetFiles, asset });
}

test('selecting the same pending or ready asset reuses its native read, URL and preview', async t => {
  const read = deferredAsset();
  const reads: string[] = [];
  const urls = t.mock.method(URL, 'createObjectURL');
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await assetEditor(t, path => { reads.push(path); return read.promise; });
  const { view } = await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await waitFor(() => assert.deepEqual(reads, ['a.png']));
  assert.ok(screen.getByRole('tabpanel').querySelector('.petri-loader'));
  await act(async () => { read.resolve(imageAsset); await read.promise; });
  const image = await screen.findByAltText('Project file a.png');
  fireEvent.load(image);
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  assert.deepEqual(reads, ['a.png']);
  assert.equal(screen.getByAltText('Project file a.png'), image);
  assert.equal(urls.mock.callCount(), 1);
  assert.equal(revoked.mock.callCount(), 0);
  view.unmount();
  assert.equal(revoked.mock.callCount(), 1);
});

test('an older asset failure cannot replace the file selected afterward', async t => {
  const a = deferredAsset();
  const b = deferredAsset();
  const mac = await assetEditor(t, path => path === 'a.png' ? a.promise : b.promise);
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'b.png' }));
  await act(async () => { b.resolve(imageAsset); await b.promise; });
  const image = await screen.findByAltText('Project file b.png');
  fireEvent.load(image);
  await act(async () => { a.reject(new Error('Old read failed')); await a.promise.catch(() => {}); });
  assert.equal(screen.getByAltText('Project file b.png'), image);
  assert.equal(screen.queryByText('Old read failed'), null);
});

test('selecting A, B, then A discards the first A response before allocating a URL', async t => {
  const first = deferredAsset();
  const b = deferredAsset();
  const last = deferredAsset();
  let aReads = 0;
  const urls = t.mock.method(URL, 'createObjectURL');
  const mac = await assetEditor(t, path => path === 'b.png' ? b.promise : ++aReads === 1 ? first.promise : last.promise);
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'b.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await act(async () => { first.resolve(imageAsset); await first.promise; });
  assert.equal(urls.mock.callCount(), 0);
  await act(async () => { last.resolve(imageAsset); await last.promise; });
  const image = await screen.findByAltText('Project file a.png');
  fireEvent.load(image);
  await act(async () => { b.reject(new Error('Old B failed')); await b.promise.catch(() => {}); });
  assert.equal(screen.getByAltText('Project file a.png'), image);
  assert.equal(urls.mock.callCount(), 1);
});

function imageDecodes(t: TestContext) {
  const decodes: { url: string; finish: () => void; fail: () => void }[] = [];
  const prototype = window.HTMLImageElement.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, 'decode');
  Object.defineProperty(prototype, 'decode', { configurable: true, value: function (this: HTMLImageElement) {
    return new Promise<void>((resolve, reject) => decodes.push({ url: this.src, finish: resolve, fail: () => reject(new Error('Invalid image')) }));
  } });
  t.after(() => {
    if (original) Object.defineProperty(prototype, 'decode', original);
    else Reflect.deleteProperty(prototype, 'decode');
  });
  return decodes;
}

test('an image stays busy until decoded and the last usable image remains until its replacement is decoded', async t => {
  const decodes = imageDecodes(t);
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const b = deferredAsset();
  const mac = await assetEditor(t, path => path === 'a.png' ? Promise.resolve(imageAsset) : b.promise);
  const { view } = await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  const a = await screen.findByAltText('Project file a.png');
  await waitFor(() => assert.equal(decodes.length, 1));
  const panel = a.closest('[role="tabpanel"]')!;
  assert.equal(panel.getAttribute('aria-busy'), 'true');
  fireEvent.load(a);
  assert.equal(a.closest('.le-file-asset')?.getAttribute('aria-hidden'), 'true', 'the load event does not outrun decoding');
  await act(async () => { decodes[0].finish(); await Promise.resolve(); });
  assert.equal(panel.getAttribute('aria-busy'), 'false');
  assert.equal(a.closest('.le-file-asset')?.hasAttribute('aria-hidden'), false);
  fireEvent.click(screen.getByRole('button', { name: 'b.png' }));
  assert.equal(screen.getByAltText('Project file a.png'), a, 'the current preview survives the native read');
  assert.ok(screen.getByText('Opening b.png...').classList.contains('visually-hidden'));
  assert.ok(screen.getByRole('tabpanel').querySelector('.petri-loader'));
  await act(async () => { b.resolve(imageAsset); await b.promise; });
  const next = await screen.findByAltText('Project file b.png');
  assert.equal(screen.getByAltText('Project file a.png'), a);
  assert.equal(next.closest('.le-file-asset')?.getAttribute('aria-hidden'), 'true');
  assert.equal(revoked.mock.callCount(), 0);
  await act(async () => { decodes[1].finish(); await Promise.resolve(); });
  assert.equal(screen.queryByAltText('Project file a.png'), null);
  assert.equal(screen.getByAltText('Project file b.png'), next, 'promotion does not remount the decoded image');
  assert.equal(panel.getAttribute('aria-busy'), 'false');
  assert.equal(revoked.mock.callCount(), 1);
  view.unmount();
  assert.equal(revoked.mock.callCount(), 2);
});

test('a decode failure announces the affected image and offers a fresh read on retry', async t => {
  const decodes = imageDecodes(t);
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  let reads = 0;
  const mac = await assetEditor(t, async () => { reads++; return imageAsset; });
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await waitFor(() => assert.equal(decodes.length, 1));
  await act(async () => { decodes[0].fail(); await Promise.resolve(); });
  assert.match(screen.getByRole('alert').textContent ?? '', /a.png: The image could not be decoded/);
  assert.equal(screen.getByRole('tabpanel').getAttribute('aria-busy'), 'false');
  assert.equal(screen.queryByAltText('Project file a.png'), null);
  assert.equal(screen.getByRole('tabpanel').querySelector('.petri-loader'), null);
  assert.equal(revoked.mock.callCount(), 1);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => assert.equal(decodes.length, 2));
  await act(async () => { decodes[1].finish(); await Promise.resolve(); });
  assert.equal(reads, 2);
  assert.equal(screen.getByRole('tabpanel').getAttribute('aria-busy'), 'false');
  assert.ok(screen.getByRole('img', { name: 'Project file a.png' }));
});

test('a late decode failure cannot replace a newer image and unused pending URLs are released', async t => {
  const decodes = imageDecodes(t);
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await assetEditor(t, async () => imageAsset);
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await waitFor(() => assert.equal(decodes.length, 1));
  fireEvent.click(screen.getByRole('button', { name: 'b.png' }));
  await waitFor(() => assert.equal(decodes.length, 2));
  assert.equal(revoked.mock.callCount(), 1);
  await act(async () => { decodes[1].finish(); decodes[0].fail(); await Promise.resolve(); });
  assert.ok(screen.getByRole('img', { name: 'Project file b.png' }));
  assert.equal(screen.queryByRole('alert'), null);
});

test('project refresh invalidates same-size asset reuse without rereading until reselect', async t => {
  let reads = 0;
  const refreshed = deferredAsset();
  const revoked = t.mock.method(URL, 'revokeObjectURL');
  const mac = await assetEditor(t, () => ++reads === 1 ? Promise.resolve(imageAsset) : refreshed.promise);
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  const old = await screen.findByAltText('Project file a.png');
  fireEvent.load(old);
  fireEvent.click(screen.getByRole('tab', { name: 'PDF' }));
  await act(async () => { mac.projectChanged(); await Promise.resolve(); });
  assert.equal(reads, 1, 'source refresh does not reread the selected asset');
  assert.equal(screen.getByRole('tab', { name: 'PDF' }).getAttribute('aria-selected'), 'true', 'background refresh does not take the selected preview tab');
  assert.equal(screen.getByAltText('Project file a.png'), old);
  assert.equal(revoked.mock.callCount(), 0);
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await waitFor(() => assert.equal(reads, 2));
  assert.equal(screen.getByAltText('Project file a.png'), old);
  await act(async () => { refreshed.resolve({ ...imageAsset, dataBase64: 'bmV3ZXI=' }); await refreshed.promise; });
  const images = await screen.findAllByAltText('Project file a.png');
  assert.equal(images.length, 2);
  const next = images.find(image => image !== old)!;
  assert.notEqual(next.getAttribute('src'), old.getAttribute('src'));
  fireEvent.load(next);
  assert.equal(screen.getByAltText('Project file a.png'), next);
  assert.equal(revoked.mock.callCount(), 1);
});

test('a refresh invalidates an in-flight asset read before that old read can allocate a URL', async t => {
  const old = deferredAsset();
  const fresh = deferredAsset();
  let reads = 0;
  const urls = t.mock.method(URL, 'createObjectURL');
  const mac = await assetEditor(t, () => ++reads === 1 ? old.promise : fresh.promise);
  await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  await waitFor(() => assert.equal(reads, 1));
  await act(async () => { mac.projectChanged(); await Promise.resolve(); });
  assert.equal(reads, 1);
  assert.match(screen.getByRole('alert').textContent ?? '', /The project changed while this file was opening/);
  assert.equal(screen.getByRole('tabpanel').getAttribute('aria-busy'), 'false');
  await act(async () => { old.resolve(imageAsset); await old.promise; });
  assert.equal(urls.mock.callCount(), 0);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => assert.equal(reads, 2));
  await act(async () => { fresh.resolve(imageAsset); await fresh.promise; });
  assert.ok(await screen.findByAltText('Project file a.png'));
  assert.equal(urls.mock.callCount(), 1);
});

test('closing the workspace discards a pending asset result without allocating a URL', async t => {
  const pending = deferredAsset();
  const urls = t.mock.method(URL, 'createObjectURL');
  const mac = await assetEditor(t, () => pending.promise);
  const { view } = await mac.open();
  fireEvent.click(screen.getByRole('button', { name: 'a.png' }));
  view.unmount();
  await act(async () => { pending.resolve(imageAsset); await pending.promise; });
  assert.equal(urls.mock.callCount(), 0);
});

test('the editor travels with the agent’s panel when the pointer moves it: not from the keyboard, under another tab or with reduced motion', async t => {
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  const agent = (open: boolean, instant: boolean) => ({ id: 'agent', open, instant, onToggle() {} });
  const { setAgent } = await mac.open(agent(false, false));
  // The reader now opens chat at the right edge. The test DOM has no
  // layout, so subtract the panel from the available editor width.
  let panelWidth = 0;
  let reduced = false;
  const carried: string[] = [];
  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('le-pane') ? 1400 - panelWidth : 0; } });
  Object.defineProperty(window.HTMLElement.prototype, 'animate', { configurable: true, value(this: HTMLElement, keyframes: Keyframe[]) {
    carried.push(`${this.classList[this.classList.length - 1]} ${String(keyframes[0].transform)}`);
    return { playState: 'running', pause() {}, play() {}, cancel() {}, finished: new Promise<void>(() => {}) };
  } });
  const media = window.matchMedia;
  window.matchMedia = query => ({ ...media.call(window, query), matches: query.includes('prefers-reduced-motion') ? reduced : media.call(window, query).matches });
  t.after(() => {
    Reflect.deleteProperty(window.HTMLElement.prototype, 'offsetWidth');
    Reflect.deleteProperty(window.HTMLElement.prototype, 'animate');
    window.matchMedia = media;
  });
  const move = (to: number, next: ReturnType<typeof agent>, hidden = false) => {
    carried.length = 0;
    panelWidth = to;
    act(() => setAgent(next, hidden));
    return [...carried];
  };

  assert.deepEqual(move(400, agent(true, true)), [], 'the shortcut opened it: the editor is at its new width at once');
  const departing = move(0, agent(false, false));
  assert.deepEqual(departing.filter(part => part.startsWith('le-preview-col')), ['le-preview-col translateX(-400px)'], 'closing brings the preview from the panel edge');
  assert.ok(departing.includes('le-bar-end translateX(-400px)'));
  assert.ok(!departing.some(part => part.startsWith('le-source-column') || part.startsWith('le-files-col')));
  assert.equal(document.querySelector<HTMLElement>('.le-pane')?.dataset.agentTravel, 'out');
  assert.deepEqual(move(400, agent(true, false), true), [], 'under another tab nothing travels');
  assert.equal(document.querySelector<HTMLElement>('.le-pane')?.dataset.agentTravel, undefined, 'and the travel under way is over');
  move(0, agent(false, true));
  assert.ok(move(400, agent(true, false)).includes('le-preview-col translateX(400px)'));
  assert.equal(document.querySelector<HTMLElement>('.le-pane')?.dataset.agentTravel, 'in');
  move(400, agent(true, false), true);
  assert.equal(document.querySelector<HTMLElement>('.le-pane')?.dataset.agentTravel, undefined, 'another tab chosen mid-travel ends it, though the panel has not moved');
  move(400, agent(true, false));
  move(0, agent(false, true));
  reduced = true;
  assert.deepEqual(move(400, agent(true, false)), [], 'with reduced motion the editor does not travel');
});

test('while the project opens, the bar holds the open editor’s controls in their places, named and disabled, and the agent’s chat works and keeps focus', async t => {
  let answer: () => void = () => {};
  const opening = new Promise<void>((resolve) => { answer = resolve; });
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', { more: {}, opening });
  const toggles: boolean[] = [];
  const shown = mac.open({ id: 'agent', open: false, instant: false, onToggle: withPointer => { toggles.push(withPointer); } });
  const names = ['Agent chat', 'Files', 'Overleaf', 'Version history', 'Export project as .zip', 'Build PDF'];
  /** The bar's buttons, found by name, after checking they are all it has and in this order. */
  const bar = () => {
    const header = document.querySelector<HTMLElement>('.le-bar');
    assert.ok(header);
    const buttons = names.map(name => within(header).getByRole<HTMLButtonElement>('button', { name }));
    assert.deepEqual(within(header).getAllByRole('button').map(button => buttons.indexOf(button as HTMLButtonElement)), names.map((_, index) => index));
    return buttons;
  };
  const waiting = bar();
  assert.deepEqual(waiting.map(button => button.disabled), [false, true, true, true, true, true]);
  fireEvent.click(waiting[0], { detail: 1 });
  assert.deepEqual(toggles, [true], 'the agent’s chat opens before the project has');
  act(() => { waiting[0].focus(); });
  answer();
  await shown;
  const open = bar();
  assert.deepEqual(open.map(button => button.disabled), [false, false, false, false, false, false]);
  assert.ok(document.activeElement === open[0], `focus stays on the agent’s chat as the project arrives, not on ${named(document.activeElement)}`);
  assert.equal(screen.getByRole('button', { name: 'Files' }).getAttribute('aria-expanded'), 'true');
});

test('the source column keeps its placeholder lines until the first file is read, and the source takes their place', async t => {
  const first = held();
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {},
    read: path => (path === 'main.tex' ? first.promise : undefined),
  });
  const shown = mac.open();
  const column = await waitFor(() => {
    const found = document.querySelector('.le-source-column');
    assert.ok(found);
    return found;
  });
  assert.equal(column.getAttribute('aria-busy'), 'true');
  assert.equal(screen.queryByText('Choose a file to edit.'), null, 'the column is not left empty while the file is read');
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Build PDF' }).disabled, false);
  await first.settle({ content: 'base', revision: 'r0' });
  const { editor } = await shown;
  assert.equal(editor.state.doc.toString(), 'base');
  assert.equal(column.hasAttribute('aria-busy'), false);
});

test('the opening’s placeholders dissolve over the project once, saying nothing', async t => {
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }));
  const { view, setHidden } = await mac.open();
  const leaving = view.container.querySelector<HTMLElement>('.le-body > .le-loading');
  assert.ok(leaving, 'opened with the pointer, the placeholders are still over the project');
  assert.equal(leaving.getAttribute('aria-hidden'), 'true');
  assert.equal(within(leaving).queryByRole('status', { hidden: true }), null, 'they are not announced a second time');
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Build PDF' }).disabled, false, 'the project under them is already in use');
  animationEnds(leaving.querySelector('.le-loading-rail') as Element);
  assert.equal(leaving.isConnected, true, 'a placeholder’s own animation is not the dissolve’s end');
  animationEnds(leaving);
  assert.equal(view.container.querySelector('.le-loading'), null);
  act(() => setHidden(true));
  act(() => setHidden(false));
  assert.equal(view.container.querySelector('.le-loading'), null, 'shown again under its tab, the project does not arrive again');
});

test('a project opened from the keyboard, or imported where there was no source, has no placeholders over it', async t => {
  const base = { content: 'base', revision: 'r0' };
  const keyboard = await macEditor(t, base, async request => ({ content: request.content, revision: 'r1' }));
  const first = await keyboard.open(null, null, true);
  assert.equal(first.editor.state.doc.toString(), 'base');
  assert.equal(first.view.container.querySelector('.le-loading'), null, 'from the keyboard the project is there at once');
  first.view.unmount();

  const imported = await macEditor(t, base, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', { more: {}, absent: true });
  const shown = imported.open();
  fireEvent.click(await screen.findByRole('button', { name: /Import a \.zip/ }));
  const { editor, view } = await shown;
  assert.equal(editor.state.doc.toString(), 'base');
  assert.equal(view.container.querySelector('.le-loading'), null, 'no opening stood where the imported project arrives');
});

test('a first file that cannot be read gives its placeholder lines back to the column’s note', async t => {
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {},
    read: path => (path === 'main.tex' ? Promise.reject('main.tex is locked') : undefined),
  });
  // No file opens, so the helper's wait for CodeMirror gives up.
  const shown = mac.open();
  await screen.findByText('Choose a file to edit.');
  assert.equal(document.querySelector('.le-source-column')?.hasAttribute('aria-busy'), false);
  assert.ok(screen.getByText(/main\.tex could not be read/));
  await assert.rejects(shown);
});

test('a Reader-native build without a compiled PDF does not request editor_reader_pdf or show a PDF error', async t => {
  let pdfReads = 0;
  const nativeOnly: EditorReaderBuild = {
    buildId: 'native-no-pdf',
    builtAt: '2026-12-14T10:00:00Z',
    sourceRevision: 'rev-1',
    currentSourceRevision: 'rev-1',
    stale: false,
    rootFile: 'papertok-reader-text',
    source: 'reader',
    textAvailable: true,
    hasPdf: false,
  };
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, async request => ({ content: request.content, revision: 'r1' }), noHighlights, 'ready', {
    more: {},
    latest: async () => nativeOnly,
    pdf: async () => { pdfReads += 1; throw new Error('PDF should not be requested for hasPdf: false'); },
  });
  await mac.open();
  await screen.findByRole('heading', { name: 'No PDF built yet' });
  assert.equal(pdfReads, 0);
  assert.equal(screen.queryByRole('heading', { name: 'The saved PDF could not be opened' }), null);
});

const versionId = 'c'.repeat(64);
const keeps = async (request: Write) => ({ content: request.content, revision: 'r1' });
/** What the editor's foot shows, and what its live region says, which is the same. */
const footSays = (container: HTMLElement) => {
  const said = container.querySelector('section > [role="status"]')?.textContent;
  assert.equal(container.querySelector('.le-foot-line[aria-hidden]')?.textContent, said);
  return said;
};

test('a version whose figures could not be downloaded says how many as it opens, once', async t => {
  const project = { more: {}, sourceId: versionId, missingFigures: ['figure-2', 'figure-5'] };
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, keeps, noHighlights, 'ready', project);
  const first = await mac.open();
  const notice = '2 figure images could not be downloaded. The LaTeX and PDF of this version show a placeholder in place of each one.';
  assert.equal(footSays(first.view.container), notice);
  act(() => first.setHidden(true));
  act(() => first.setHidden(false));
  assert.equal(footSays(first.view.container), notice, 'it stays while the editor is under another tab');
  first.view.unmount();
  const again = await mac.open();
  assert.equal(footSays(again.view.container), '', 'going back to the version does not say it again');
});

test('one missing figure is said in the singular, and a version with all of them says nothing', async t => {
  for (const [missingFigures, notice] of [
    [['figure-3'], '1 figure image could not be downloaded. The LaTeX and PDF of this version show a placeholder in its place.'],
    [[], ''],
    [undefined, ''],
  ] as const) {
    const mac = await macEditor(t, { content: 'base', revision: 'r0' }, keeps, noHighlights, 'ready', { more: {}, sourceId: versionId, ...(missingFigures && { missingFigures: [...missingFigures] }) });
    const { view } = await mac.open();
    assert.equal(footSays(view.container), notice);
    view.unmount();
  }
});

test('missing figures found while the editor is under another tab are still said when the version is opened again', async t => {
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, keeps, noHighlights, 'ready', { more: {}, sourceId: versionId, missingFigures: ['figure-1'] });
  const unseen = await mac.open(null, null, false, false, true);
  unseen.view.unmount();
  const { view } = await mac.open();
  assert.match(footSays(view.container) ?? '', /^1 figure image could not be downloaded/);
});

test('a version whose figures could not be downloaded for now offers Try again, which opens it', async t => {
  const offline = 'The image host could not be resolved. The LaTeX of this version needs its figures. Check your connection and try again.';
  const mac = await macEditor(t, { content: 'base', revision: 'r0' }, keeps, noHighlights, 'ready', { more: {}, sourceId: versionId, refusals: [offline] });
  const shown = mac.open();
  const alert = await screen.findByRole('alert');
  assert.ok(within(alert).getByText(offline));
  assert.equal(mac.calls.opens, 1, 'nothing is retried on its own');
  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  const { editor, view } = await shown;
  assert.equal(editor.state.doc.toString(), 'base');
  assert.equal(footSays(view.container), '');
  assert.equal(mac.calls.opens, 2);
});

test('a source rebuilt from the PDF says so over the source, and no other source does', async t => {
  for (const [rebuiltFrom, notes] of [['pdf', 1], ['text', 0], [undefined, 0]] as const) {
    const mac = await macEditor(t, { content: 'base', revision: 'r0' }, keeps, noHighlights, 'ready', { more: {}, rebuiltFrom });
    const { view } = await mac.open();
    assert.equal(within(view.container).queryAllByText(/^Rebuilt from the PDF/).length, notes, rebuiltFrom ?? 'imported');
    view.unmount();
  }
});
