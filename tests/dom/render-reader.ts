import { mockDesktop } from './desktop.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { loadPaperViewer } from './component-modules.ts';
import { stubWorker } from './worker-stub.ts';
import { DesktopNavigation } from '../../src/utils/desktop-navigation.ts';
import { MemoryRouter } from 'react-router-dom';
import { paperLegacyAdapter } from '../../src/models/paper.ts';
import type { AgentSessionValue } from '../../src/context/agent-session-context.ts';
import type { Paper } from '../../src/models/paper.ts';
import type { UserHighlight } from '../../src/services/user-highlight-service.ts';
import type { EditorReaderAnnotations, EditorReaderChange } from '../../src/models/latex-editor.ts';

export function readerAgentSession(chat: AgentSessionValue['chat'] = { id: 'c1', title: 'Paper discussion', messages: [] }): AgentSessionValue {
  return {
    agents: { status: 'ready', list: [{ id: 'claude', state: 'ready' }] },
    settings: { panelWidth: 400, defaultAgent: null, enabledAgents: { claude: true, codex: true, antigravity: true }, models: {}, permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true }, binaryOverrides: {}, lastProjectId: 'none' },
    agent: 'claude',
    projects: [{ id: 'none', name: 'No project', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', editable: false }],
    projectId: 'none',
    threads: [],
    chat,
    running: false,
    editingPaperKey: null,
    runningElsewhere: null,
    announcement: { text: '', n: 0 },
    readerOffer: null, answerReaderOffer() {}, askAgentAboutOffer() {}, cancelReaderOffer() {},
    readerChanges: [], reportReaderSelection() {}, reportReaderChange() {}, reportReaderShowFailure() {}, updateReaderChange() {}, attachReaderChanges: () => () => {}, readerOfferShown() {}, goToReaderChange() {}, undoReaderChange() {},
    send() {}, stop() {}, newChat() {}, showBeside() {}, chooseProject() {}, chooseAgent() {}, chooseModel() {}, checkAgents() {}, markUndone() {}, markHighlightsUndone() {}, setPanelWidth() {},
    openChat: () => Promise.resolve(), openChatIn: () => Promise.resolve(), readThreads: () => Promise.resolve([]), readChat: () => Promise.resolve(null), renameChat: () => Promise.resolve(),
    createProject: () => Promise.reject(new Error('unused')), renameProject: () => Promise.resolve(), deleteProject: () => Promise.resolve(),
    readProjectNotes: () => Promise.resolve(''), saveProjectNotes: () => Promise.resolve(), revealProject: () => Promise.resolve(),
    listProjectDocuments: () => Promise.reject(new Error('unused')), addProjectDocuments: () => Promise.reject(new Error('unused')), removeProjectDocument: () => Promise.reject(new Error('unused')),
    removeList: () => Promise.resolve({}), markRestored: () => {}, redoAnnotations: () => Promise.resolve(null), restoreList: () => Promise.resolve(), attachReader: () => () => {}, undoAnnotations: () => Promise.resolve({ removed: [] }), revealAnnotation: () => null,
  };
}

type Transition = { direction: number; lateral: boolean; historyDirection: number };
type Mounting = { readerToolbar?: HTMLElement; fromProject?: boolean; desktopMenu?: boolean; onReturnToFeed?: () => void; pdf?: 'ready' | 'failed'; annotationUndo?: 'superseded' | 'rebuild'; deferText?: boolean; deferWorkLookup?: boolean; deferInstitutionLogo?: boolean; deferPortrait?: boolean; direction?: number; onPark?: (unpark: () => void, discard: () => void) => boolean; paper?: Paper; initialView?: 'paper' | 'editor'; editorAccount?: string; agentSession?: AgentSessionValue; fullText?: string };

/** Returns `transition`, which renders the viewer again under another page transition (Back). */
export async function renderOriginalPaper(t: TestContext, onClose = () => {}, releaseRef?: { current: (() => void) | null }, { readerToolbar, direction = 0, onPark, onReturnToFeed, fullText, deferText = false, deferWorkLookup = false, deferInstitutionLogo = false, deferPortrait = false, paper: inputPaper, initialView, editorAccount, agentSession, pdf, annotationUndo, desktopMenu, fromProject }: Mounting = {}) {
  const parser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  const worker = stubWorker();
  const institutions = worker.hold('/openalex/works');
  // The text waits for this lookup when it can still give an author an identity: it finds nothing unless a test holds it.
  if (!deferWorkLookup) institutions.answer({ results: [] });
  const institutionLogo = worker.hold('/openalex/institutions/I99001');
  if (!deferInstitutionLogo) institutionLogo.answer({ id: 'https://openalex.org/I99001' });
  worker.hold('/openalex/authors/A99002').answer({ id: 'https://openalex.org/A99002', display_name: 'Ada Researcher', ids: {} });
  const authorPortrait = worker.hold('/author-portrait');
  if (!deferPortrait) authorPortrait.answer({ status: 'not-found', portrait: null });
  let institutionRequests = 0;
  const workerFetch = globalThis.fetch;
  globalThis.fetch = (input, options) => {
    if (String(input).includes('/openalex/works?')) institutionRequests++;
    return workerFetch(input, options);
  };
  const textRequest = worker.hold('/resources/full-text');
  const textAnswer = {
    source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001',
    document: fullText ?? '<html lang="en"><body><article class="ltx_document"><h1>A paper</h1><section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2><p class="ltx_p">A passage for listening and reading.</p><p class="ltx_p">An unrelated second paragraph.</p></section></article></body></html>',
  };
  if (!deferText) textRequest.answer(textAnswer);
  worker.hold('/ai/usage');
  const { Viewer, DesktopPageMenu, DesktopNavigationContext, AuthContext, AnalyticsContext, FeedContext, FollowingContext, LanguageContext, AgentSessionContext, CustomFeedsContext, PageTransitionCustomProvider, firebase, latexEditor, annotationUndoGiven, close } = await loadPaperViewer({ pdf, annotationUndo });
  // The Mac app activates the editor for the signed-in account before the reader asks it anything.
  if (editorAccount) await latexEditor.setAccount(editorAccount);
  const card = { about: null, links: null, isRead: false, shareUrl: '', notInterested() {}, toggleRead() {} };
  const menu = { snapshot: () => fromProject ? null : card, subscribe: () => () => {} };
  t.after(async () => {
    cleanup();
    worker.stop();
    if (parser) Object.defineProperty(globalThis, 'DOMParser', parser);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
    await close();
  });
  const signIn = (uid: string | null) => { firebase.auth.currentUser = uid === null ? null : { uid, getIdToken: async () => 'test-token' }; };
  let account: string | null = 'reader';
  signIn(account);
  let paper = inputPaper ?? paperLegacyAdapter({ id: '2611.00001', title: 'A paper', abstract: 'An abstract.', authors: [{ name: 'A. Reader', affiliation: 'Fixture institute' }], pdfUrl: 'https://arxiv.org/pdf/2611.00001' });
  // The viewer navigates (an answer's list or feed opens its page), so it renders inside a router.
  const closeRef: { current: (() => void) | null } = { current: null };
  const navigation = desktopMenu && new DesktopNavigation(history);
  const viewer = () => {
    const content = createElement(Viewer, { paper, menu, readerToolbar, onClose, onReturnToFeed, closeRef, releaseRef, onPark, initialView });
    return navigation
      ? createElement(DesktopNavigationContext, { value: navigation }, createElement(DesktopPageMenu, null, content))
      : content;
  };
  const tree = (transition: Transition) => createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(AuthContext.Provider, { value: { user: account === null ? null : { uid: account }, readingPreferences: { aiExplanationLevel: 'university' } } },
    createElement(AnalyticsContext.Provider, { value: { consent: 'anonymous', trackEvent: async () => true } },
      createElement(FeedContext.Provider, { value: { trackPdfBounce: async () => {} } },
        createElement(PageTransitionCustomProvider, { value: transition },
          createElement(CustomFeedsContext.Provider, { value: { feeds: [], deleteFeed: () => Promise.resolve() } },
            createElement(AgentSessionContext.Provider, { value: agentSession ?? null },
              createElement(FollowingContext.Provider, { value: { isFollowing: () => false, isFollowPending: () => false } }, viewer())))))))));
  const view = render(tree({ direction, lateral: false, historyDirection: direction }));
  return {
    worker,
    annotationUndoGiven,
    closeReader: () => { act(() => closeRef.current?.()); },
    loadText: () => textRequest.answer(textAnswer),
    institutions,
    institutionLogo,
    authorPortrait,
    institutionRequests: () => institutionRequests,
    changePaper: (next: Paper) => { paper = next; view.rerender(tree({ direction, lateral: false, historyDirection: direction })); },
    /** Null signs the reader out. */
    changeAccount: (next: string | null) => { account = next; signIn(next); view.rerender(tree({ direction, lateral: false, historyDirection: direction })); },
    transition: (transition: Transition) => view.rerender(tree(transition)),
    reopen: () => { view.unmount(); return render(tree({ direction, lateral: false, historyDirection: direction })); },
  };
}

/**
 * The original paper in the Mac app, with a separate server row and listener for delayed saves. Closed with
 * `transaction.unanswered` set, it opens again on the rows it had, until `publish` gives the account's answer.
 */
export function setupMacReader(t: TestContext, highlights: UserHighlight[] = []) {
  const sdk = import.meta.resolve('firebase/firestore');
  const emptyHighlights = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const collection = () => ({}), query = value => value, doc = (_, id) => id;
    export let transaction;
    export const setDoc = async (id, value) => transaction.saved.push([id, value]);
    export const runTransaction = async (_, update) => update({
      get: async id => {
        await transaction.read;
        const row = transaction.remote?.[0] === id ? transaction.remote[1] : undefined;
        return { exists: () => !!row, data: () => row };
      },
      set: setDoc,
      delete: id => transaction.removed.push(id),
    });
    export const onSnapshot = (_, options, receive) => {
      const fromCache = transaction?.unanswered;
      transaction = {
        saved: [], removed: [],
        publish(id, value) {
          this.remote = [id, value];
          receive({ metadata: {}, docs: [{ id, data: () => value }] });
        },
      };
      receive({ metadata: { fromCache }, docs: ${JSON.stringify(highlights)}.map(({ id, ...value }) => ({ id, data: () => value })) });
      return () => {};
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: emptyHighlights, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  Object.assign(globalThis, { paperTokDesktop: {}, CSS: window.CSS, DOMRect: window.DOMRect, Range: window.Range, NodeFilter: window.NodeFilter, Text: window.Text, HTMLAnchorElement: window.HTMLAnchorElement });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const writes: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { writes.push(text); } } });
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value(this: Range) {
    return [new window.DOMRect(10 + 5 * this.startOffset, 20, 5 * this.toString().length, 16)];
  } });
  t.after(() => {
    cleanup();
    for (const key of ['paperTokDesktop', 'CSS', 'DOMRect', 'Range', 'NodeFilter', 'Text', 'HTMLAnchorElement']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
  });
  return { writes, firestore: emptyHighlights };
}

export async function renderMacReader(t: TestContext, onClose?: () => void, releaseRef?: { current: (() => void) | null }, mounting?: Mounting) {
  const { writes, firestore } = setupMacReader(t);
  if (mounting?.desktopMenu) mockDesktop(() => null);
  const { transition, reopen, closeReader, changeAccount } = await renderOriginalPaper(t, onClose, releaseRef, mounting);
  const first = await screen.findByText('A passage for listening and reading.');
  const second = screen.getByText('An unrelated second paragraph.');
  // Kept mounted (`onPark`), the text is there a frame before the dialog opens around it.
  const region = await screen.findByRole('region', { name: 'Paper text' });
  t.mock.method(region, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 400, 300));
  return { first, second, writes, transition, reopen, closeReader, changeAccount, firestore };
}

export function setupNativeReader(t: TestContext, withEditor = false) {
  const native = { buildId: 'b1', abstract: '', text: 'Un párrafo traducido para escuchar y leer.', ready: true, textAvailable: true, headings: ['Introduction'], pdfReads: [] as string[], pdfGate: null as Promise<void> | null, pdfError: null as Error | null, documentGate: null as Promise<void> | null, documentError: null as Error | null, sourceToken: null as string | null, publication: undefined as EditorReaderChange | undefined, annotations: [] as EditorReaderAnnotations['annotations'] };
  let recovery: Promise<void> | undefined;
  let passages: unknown;
  const project = withEditor ? { id: 'p1', rootFile: 'main.tex', files: [{ path: 'main.tex', size: 37, kind: 'text' }], source: 'arxiv' } : null;
  const source: { revision?: string; compile?: () => Promise<void>; inspections: number } = { inspections: 0 };
  const revision = () => source.revision ?? `source:${native.buildId}`;
  const build = () => ({ publication: native.publication, buildId: native.buildId, builtAt: '2026-12-02T10:00:00Z', sourceRevision: `source:${native.buildId}`, currentSourceRevision: revision(), stale: revision() !== `source:${native.buildId}`, rootFile: 'main.tex', source: 'arxiv', textAvailable: native.textAvailable, ...(native.textAvailable ? {} : { pdfOnly: true, readerError: 'This template has no Reader text.' }) });
  const desktop = mockDesktop(async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case 'editor_set_account': case 'editor_reader_original': return undefined;
      case 'editor_reader_undo': {
        native.ready = false;
        return { publication: native.publication, selected: null, latest: null, project: { id: 'p1', rootFile: 'main.tex', files: [], source: 'arxiv' } };
      }
      case 'editor_open': {
        if (!project) throw 'No source project in this fixture';
        return project;
      }
      case 'editor_read': return { path: args.path, content: '\\section{Introduction} Source text.', revision: 'r1' };
      case 'editor_annotations_read': return { annotations: [], revision: 'a0' };
      case 'editor_history': return { versions: [], retention: { recentLimit: 20, byteLimit: 1000000 } };
      case 'editor_overleaf_status': return { connected: false, readOnly: false };
      case 'editor_reader_annotations_sync': case 'editor_reader_annotations_read': return { project, hasVerifiedSnapshot: true, revision: native.buildId, annotations: native.annotations };
      case 'editor_reader_latest': case 'editor_show_in_reader': case 'editor_reader_selected': return native.ready ? build() : null;
      case 'editor_source_state': source.inspections++; return { rootFile: 'main.tex', revision: revision() };
      case 'editor_build': {
        if (!source.compile) throw new Error('No compilation expected');
        await source.compile();
        return { success: true, buildId: native.buildId };
      }
      case 'editor_reader_original_units':
        if (!recovery) return null;
        await recovery;
        return { sourceRevision: revision(), complete: true, units: [{
          path: 'main.tex', kind: 'prose', oldText: 'A passage for listening and reading.', newText: native.text,
        }] };
      case 'editor_reader_preamble_macros': return { complete: true, macros: {}, opaque: [] };
      case 'editor_reader_attach_passages':
        passages = args.passages;
        native.textAvailable = true;
        return build();
      case 'editor_reader_document': {
        if (passages) return { ...build(), passages };
        // A build without Reader text has no document: only its PDF.
        if (!native.ready || !native.textAvailable) return null;
        if (native.documentError) throw native.documentError;
        const result = {
          ...build(),
          html: `<html xmlns="http://www.w3.org/1999/xhtml" lang="en"><head><title>A paper</title></head><body>${native.abstract ? `<div class="abstract"><p>${native.abstract}</p></div>` : ''}${native.headings.map((heading, index) => `<h3 class="sectionHead" id="section-${index}">${heading}</h3>`).join('')}<p class="noindent" lang="es">${native.sourceToken ? `<span data-papertok-passage="${native.sourceToken}" data-papertok-color="yellow">${native.text}</span>` : native.text}</p><p class="noindent">An unchanged English paragraph with <span class="ecbx-1000">native formatting</span>.</p></body></html>`,
          assets: [],
        };
        await native.documentGate;
        return result;
      }
      case 'editor_reader_pdf': {
        native.pdfReads.push(String(args.buildId));
        await native.pdfGate;
        if (native.pdfError) throw native.pdfError;
        return { ...build(), buildId: String(args.buildId), pdfBase64: btoa('%PDF-1.7 selected build') };
      }
      case 'editor_detect_languages': return (args.texts as string[]).map(() => null);
      default: throw `No stand-in for ${command}`;
    }
  });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  return {
    native, source,
    recoverAfter(gate: Promise<void>) { recovery = gate; },
    emit(event: string, payload: Record<string, unknown>) {
      const delivered = desktop.emit(event, { uid: 'reader', paperKey: 'YXJ4aXY6MjYxMS4wMDAwMQ', ...payload });
      assert.ok(delivered > 0, `the viewer must be listening for ${event}`);
    },
  };
}
