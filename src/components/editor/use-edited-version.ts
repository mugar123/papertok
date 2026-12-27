import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { isPdfOnlyBuild, isUnreadableBuild, type EditorReaderBuild, type EditorReaderDocument, type EditorScope } from '../../models/latex-editor.ts';
import { thisComputer } from '../../services/desktop.ts';
import { latexEditor } from '../../services/latex-editor.ts';
import { startBackgroundLatexPdfSync } from '../../services/reader-latex-sync.ts';
import { recoverReaderPassages } from '../../services/reader-passages-plan.ts';
import { base64Blob } from './editor-bytes.ts';
import { parseReaderBuild, UncomposedBuildError } from './editor-reader-document.ts';
import type { FullText } from '../../utils/full-text.ts';
import { enrichEditorDocumentLanguages } from '../../utils/editor-document-language.ts';

/** A text document built from the paper's source project, as the reader shows it. */
export type EditedVersion = {
  buildId: string;
  builtAt: string | null;
  /** The source changed after this document was built. */
  stale: boolean;
  /** A later build than this one exists. */
  newer: boolean;
  /** The structured document, once read; null while it is, and for a version without Reader text. */
  doc: FullText | null;
  /**
   * The version has a PDF and no Reader text: its template could not be converted, or it is composed
   * and its stored record cannot be read or does not compose.
   */
  pdfOnly: boolean;
  /** Whether this build also has a compiled PDF attached (false for Reader-native builds until optional LaTeX sync finishes). */
  hasPdf: boolean;
  recovery?: 'pending' | 'recovered';
  sourceRevision: string | null;
  publication?: EditorReaderBuild['publication'];
  annotationsRevision?: string;
};

/** `doc` is null for a build without Reader text, which is loaded once its PDF is. */
type Loaded = { passageBuilds?: readonly string[]; buildId: string; rootFile: string; source: EditorReaderBuild['source']; hasPdf: boolean; builtAt: string | null; sourceRevision: string; doc: FullText | null; publication?: EditorReaderBuild['publication']; annotationsRevision?: string };

type State = {
  /** The account and paper the rest belongs to. */
  scope: string;
  /** The newest build. Undefined while the first lookup is pending, null once it found no version. */
  latest: EditorReaderBuild | null | undefined;
  /** The build the reader shows, while they show theirs; null while they show the original. */
  selected: string | null | undefined;
  /** The committed choice stays visible while another target is being prepared. */
  displayed: string | null;
  /** The last document read, kept so going back and forth does not read it again. */
  loaded: Loaded | null;
  recoveryBuild?: string;
  error: string | null;
  eventsError: string | null;
  failedBuild: string | null;
  failureAttempt?: number;
  retryOriginal?: boolean;
  retrying?: boolean;
};

/** A build the Mac app still keeps (its newest or the selected one), or null once a newer build pruned it. */
async function findBuild(target: EditorScope, buildId: string) {
  const [latest, selected] = await Promise.all([latexEditor.readerLatest(target), latexEditor.readerSelected(target)]);
  const saved = [latest, selected].find(build => build?.buildId === buildId);
  if (saved) return saved;
  // A PDF-only preview is not selected until its bytes have been read.
  const preview = await latexEditor.readerLatest(target, true);
  return preview?.buildId === buildId ? preview : null;
}

function message(cause: unknown, fallback: string) {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/**
 * Whether the paper open in the Mac app's reader has a version the reader built in the editor, and
 * which of the two it shows: the original, always one press away, or theirs. The choice is kept by
 * the Mac app, so the paper opens next time as it was left, and Original never hides the way back:
 * the newest build is known without selecting it (`readerLatest`). A document is read only when it is
 * shown. The editor's Open in Reader, and the agent's tool of the same name, arrive through
 * `editor-reader-opened`; the echo of the reader's own choice is not taken for a new request.
 */
export function useEditedVersion(scope: EditorScope | null, onOpened: (withPointer?: boolean) => void, pdfRequested = false,
  prepare?: (doc: FullText | null, current: () => boolean) => Promise<void> | undefined, arxivId?: string, title?: string, published?: () => Promise<FullText | null>) {
  const key = scope ? `${scope.uid}\n${scope.paperKey}` : '';
  const [state, setState] = useState<State | null>(null);
  const current = state?.scope === key ? state : null;
  // Every answer is checked against the request that asked for it: a newer choice, another
  // paper or another account makes an older answer moot.
  const request = useRef(0);
  const originalRequest = useRef(-1);
  // A background build can finish while the next selection is being
  // annotated. Keep its anchor, caret and input mounted until dismissal.
  // Never block a deliberate switch or the compiler itself.
  const annotating = useRef<Promise<void> | null>(null);
  const holdLiveUpdates = useCallback(() => {
    let finish = () => {};
    annotating.current = new Promise<void>(resolve => { finish = resolve; });
    return () => {
      annotating.current = null;
      finish();
    };
  }, []);
  const latestAsked = useRef(0);
  const live = useRef<string | null>(key);
  useLayoutEffect(() => {
    const asking = request;
    const metadata = latestAsked;
    live.current = key;
    return () => { live.current = null; asking.current++; metadata.current++; };
  }, [key]);
  const layout = useRef(prepare);
  useLayoutEffect(() => { layout.current = prepare; }, [prepare]);
  const prepareLayout = useCallback((doc: FullText | null, owner: string, asked: number) => {
    if (!doc && asked === request.current && owner === live.current) originalRequest.current = asked;
    return layout.current?.(doc, () => owner === live.current && asked === request.current);
  }, []);
  const publishedText = useRef(published);
  useLayoutEffect(() => { publishedText.current = published; }, [published]);
  const readyCallback = useRef(onOpened);
  useLayoutEffect(() => { readyCallback.current = onOpened; }, [onOpened]);
  const echoes = useRef(new Map<string, number>());
  // The Mac app keeps choices in the order they were made.
  const keeping = useRef<Promise<unknown>>(Promise.resolve());
  // Figures belong to the immutable build, and remain usable until the next document commits.
  const resources = useRef(new Map<string, { owner: string; urls: string[]; loaded: Loaded; pdfUrl?: string }>());
  const onScreen = useRef<string | null>(null);
  useLayoutEffect(() => {
    onScreen.current = null;
    for (const [id, resource] of resources.current) {
      if (resource.owner === key) continue;
      resource.urls.forEach(url => URL.revokeObjectURL(url));
      resources.current.delete(id);
    }
  }, [key]);
  // A build without Reader text is shown as its PDF, so it is ready once the PDF is, whatever view is chosen.
  const loadPdfOnly = useCallback(async (buildId: string, target: EditorScope, owner: string, asked: number): Promise<Loaded | null> => {
    const isCurrent = () => asked === request.current && owner === live.current;
    if (!isCurrent()) return null;
    const cached = resources.current.get(buildId);
    if (cached?.owner === owner && cached.pdfUrl) return cached.loaded;
    const answer = await latexEditor.readerPdf(target, buildId);
    if (!isCurrent()) return null;
    if (!answer || answer.buildId !== buildId) throw new Error(`The PDF for this version is no longer on ${thisComputer()}. Choose My version for the newest.`);
    const url = URL.createObjectURL(base64Blob(answer.pdfBase64, 'application/pdf'));
    const loaded = { buildId, rootFile: answer.rootFile, source: answer.source, hasPdf: true, builtAt: answer.builtAt, sourceRevision: answer.sourceRevision, doc: null, publication: answer.publication, annotationsRevision: answer.annotationsRevision };
    resources.current.get(buildId)?.urls.forEach(old => URL.revokeObjectURL(old));
    resources.current.set(buildId, { owner, urls: [url], loaded, pdfUrl: url });
    return loaded;
  }, []);
  const loadDocument = useCallback(async (answer: EditorReaderDocument, target: EditorScope, owner: string, asked: number): Promise<Loaded | null> => {
    if (owner !== live.current || asked !== request.current) return null;
    const cached = resources.current.get(answer.buildId);
    if (cached?.owner === owner && cached.loaded.doc) {
      const preparing = prepareLayout(cached.loaded.doc, owner, asked);
      if (preparing) await preparing;
      return asked === request.current && owner === live.current ? cached.loaded : null;
    }
    const urls: string[] = [];
    try {
      let doc: FullText;
      try {
        doc = parseReaderBuild(answer, urls);
      } catch (cause) {
        // A composed build that does not compose has no Reader text: it is shown as its PDF.
        if (cause instanceof UncomposedBuildError) return await loadPdfOnly(answer.buildId, target, owner, asked);
        throw cause;
      }
      const isCurrent = () => asked === request.current && owner === live.current;
      await enrichEditorDocumentLanguages(doc, texts => latexEditor.detectLanguages(target, texts), isCurrent);
      const preparing = isCurrent() && prepareLayout(doc, owner, asked);
      if (preparing) await preparing;
      if (!isCurrent()) {
        urls.forEach(url => URL.revokeObjectURL(url));
        return null;
      }
      const loaded = { buildId: answer.buildId, rootFile: answer.rootFile, source: answer.source, hasPdf: answer.hasPdf !== false, builtAt: answer.builtAt, sourceRevision: answer.sourceRevision, doc, publication: answer.publication, annotationsRevision: answer.annotationsRevision };
      // A recovered build keeps the same PDF, including while its text is being prepared.
      const pdfUrl = cached?.owner === owner ? cached.pdfUrl : undefined;
      if (pdfUrl) urls.push(pdfUrl);
      resources.current.set(answer.buildId, { owner, urls, loaded, pdfUrl });
      return loaded;
    } catch (cause) {
      urls.forEach(url => URL.revokeObjectURL(url));
      throw cause;
    }
  }, [prepareLayout, loadPdfOnly]);
  const release = (keep: string | undefined) => {
    for (const [id, { urls }] of resources.current) {
      if (id === keep || id === onScreen.current) continue;
      urls.forEach(url => URL.revokeObjectURL(url));
      resources.current.delete(id);
    }
  };
  useEffect(() => {
    const owned = resources.current;
    const asking = request;
    return () => {
      asking.current += 1;
      owned.forEach(({ urls }) => urls.forEach(url => URL.revokeObjectURL(url)));
      owned.clear();
    };
  }, []);

  // A change applies to the paper's state, starting it when an answer or an event comes first.
  const update = useCallback((owner: string, change: (previous: State) => State) => setState(previous => (owner !== live.current ? previous : change(
    previous?.scope === owner ? previous : { scope: owner, latest: undefined, selected: undefined, displayed: null, loaded: null, error: null, failedBuild: null, eventsError: null },
  ))), []);

  // The newest build's facts change with the project (a build, a save that makes it stale). Only
  // the last answer asked for counts: an earlier one may describe a build since replaced.
  const refreshLatest = useCallback(() => {
    if (!scope || key !== live.current) return;
    const owner = key;
    const asked = ++latestAsked.current;
    latexEditor.readerLatest(scope).then(
      latest => { if (asked === latestAsked.current) update(owner, previous => ({ ...previous, latest })); },
      () => undefined,
    );
  }, [scope, key, update]);


  /**
   * Reads a build's document, or its PDF when it has no Reader text. `known` is the build's metadata when
   * the caller has it; without it, a build with no document is looked up among the ones the Mac app keeps.
   */
  const readDocument = useCallback(async (target: EditorScope, owner: string, buildId: string, asked: number,
    selectPrepared?: () => Promise<EditorReaderBuild | null>, known?: EditorReaderBuild | null,
    background?: { passageBuilds?: readonly string[] }) => {
    try {
      const metadata = known?.buildId === buildId ? known : null;
      if (asked !== request.current || owner !== live.current) return;
      const answer = metadata && isPdfOnlyBuild(metadata) ? null : await latexEditor.readerDocument(target, buildId);
      if (asked !== request.current) return;
      // No document: the build has no Reader text, or a newer build pruned it.
      const build = answer ?? metadata ?? await findBuild(target, buildId);
      if (asked !== request.current) return;
      if (!answer && !(build && isPdfOnlyBuild(build))) {
        if (selectPrepared) throw new Error('The saved build is no longer available. Update Reader again.');
        // Pruned by a newer build: say so, and learn which build there is now.
        update(owner, previous => ({ ...previous, selected: previous.displayed, failureAttempt: asked, failedBuild: buildId, error: `That version is no longer on ${thisComputer()}. Choose My version for the newest.` }));
        refreshLatest();
        return;
      }
      const loaded = answer ? await loadDocument(answer, target, owner, asked) : await loadPdfOnly(buildId, target, owner, asked);
      if (!loaded || asked !== request.current || owner !== live.current) return;
      // A note may have been started *after* the document read began.
      while (background && annotating.current) {
        await annotating.current;
        if (asked !== request.current || owner !== live.current) return;
      }
      const selection = selectPrepared ? await selectPrepared() : null;
      if (asked !== request.current || owner !== live.current || (selectPrepared && !selection)) return;
      // The Mac creates the Undo checkpoint when it selects the readable build.
      const committed = selection ? { ...loaded, hasPdf: selection.hasPdf !== false, publication: selection.publication }
        : background?.passageBuilds ? { ...loaded, passageBuilds: background.passageBuilds } : loaded;
      const resource = resources.current.get(loaded.buildId);
      if (resource) resource.loaded = committed;
      release(loaded.buildId);
      update(owner, previous => ({
        ...previous,
        loaded: committed,
        selected: loaded.buildId,
        displayed: loaded.buildId,
        // The answer knows the source's revision now, which may be newer than the build list's.
        latest: previous.latest && build && (previous.latest.source === 'reader') === (build.source === 'reader')
          ? { ...previous.latest, currentSourceRevision: build.currentSourceRevision }
          : previous.latest,
        error: null, failedBuild: null,
      }));
      return true;
    } catch (cause) {
      if (selectPrepared) throw cause;
      if (asked === request.current) update(owner, previous => ({ ...previous, selected: previous.displayed, failureAttempt: asked, failedBuild: buildId, error: message(cause, 'Your version could not be read.') }));
    }
  }, [update, refreshLatest, loadDocument, loadPdfOnly]);

  // What the Mac app has for this paper: the newest build, and the one the reader last chose.
  const refresh = useCallback(async () => {
    if (!scope || key !== live.current) return;
    const asked = ++request.current;
    const lookup = ++latestAsked.current;
    let buildId: string | null = null;
    try {
      const [metadata, document] = await Promise.allSettled([latexEditor.readerLatest(scope), latexEditor.readerDocument(scope)]);
      if (asked !== request.current) return;
      if (metadata.status === 'fulfilled') {
        const superseded = lookup !== latestAsked.current;
        update(key, previous => superseded && previous.latest !== undefined ? previous : { ...previous, latest: metadata.value });
      }
      if (document.status === 'rejected') throw document.reason;
      if (metadata.status === 'rejected') throw metadata.reason;
      // A selected PDF-only build has no document. Remember either kind before parsing or loading.
      const chosen = document.value ? null : await latexEditor.readerSelected(scope);
      if (asked !== request.current) return;
      const selected = document.value ?? (chosen && isPdfOnlyBuild(chosen) ? chosen : null);
      buildId = selected?.buildId ?? null;
      const loaded = document.value ? await loadDocument(document.value, scope, key, asked)
        : buildId ? await loadPdfOnly(buildId, scope, key, asked) : null;
      if (asked !== request.current || key !== live.current || (selected && !loaded)) return;
      const preparing = !loaded && prepareLayout(null, key, asked);
      if (preparing) await preparing;
      if (asked !== request.current || key !== live.current) return;
      if (loaded) release(loaded.buildId);
      update(key, previous => ({
        scope: key,
        latest: previous.latest,
        selected: selected?.buildId ?? null,
        displayed: selected?.buildId ?? null,
        loaded: loaded ?? previous.loaded,
        error: null, failedBuild: null,
        eventsError: previous.eventsError,
      }));
    } catch (cause) {
      if (asked === request.current) update(key, previous => ({ ...previous, selected: previous.displayed, failureAttempt: asked, failedBuild: buildId, retryOriginal: false, error: message(cause, 'Your version could not be read.') }));
    }
  }, [scope, key, update, loadDocument, loadPdfOnly, prepareLayout]);

  useEffect(() => { void refresh(); }, [refresh]);

  const opened = useEffectEvent(async (buildId: string) => {
    if (!scope) return;
    const pending = echoes.current.get(buildId) ?? 0;
    if (pending > 0) {
      echoes.current.set(buildId, pending - 1);
      return;
    }
    const asked = ++request.current;
    const owner = key;
    // The publication may arrive after the user has started a new note,
    // even for a document we can switch to immediately from the cache.
    while (annotating.current) {
      await annotating.current;
      if (asked !== request.current || owner !== live.current) return;
    }
    update(owner, previous => ({ ...previous, selected: buildId, displayed: previous.loaded?.buildId === buildId ? buildId : previous.displayed, error: null, failedBuild: null }));
    refreshLatest();
    // Keep Editor on screen until the parsed replacement and the tab can commit together.
    if (current?.loaded?.buildId === buildId) readyCallback.current();
    else void readDocument(scope, owner, buildId, asked, undefined, undefined, {}).then(ready => {
      if (ready && asked === request.current && owner === live.current) readyCallback.current();
    });
  });

  const [eventsAttempt, setEventsAttempt] = useState(0);
  useEffect(() => {
    if (!scope) return undefined;
    let live = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => { if (live) stops.push(stop); else stop(); };
    // An event can arrive before its listener is confirmed, after this effect has ended: it is
    // dropped then, so a closed reader neither reads a document nor asks for the paper tab.
    Promise.all([
      latexEditor.onReaderOpened(scope, (buildId) => { if (live) void opened(buildId); }).then(keep),
      latexEditor.onChanged(scope, () => { if (live) refreshLatest(); }).then(keep),
      latexEditor.onReaderPdfAttached(scope, (buildId) => {
        if (!live) return;
        const resource = resources.current.get(buildId);
        if (resource && resource.owner === key) {
          resource.loaded = { ...resource.loaded, hasPdf: true };
        }
        update(key, previous => ({
          ...previous,
          loaded: previous.loaded?.buildId === buildId ? { ...previous.loaded, hasPdf: true } : previous.loaded,
          latest: previous.latest?.buildId === buildId ? { ...previous.latest, hasPdf: true } : previous.latest,
        }));
        refreshLatest();
      }).then(keep),
    ]).then(() => {
      if (live) update(key, previous => ({ ...previous, eventsError: null, retrying: false }));
    }, () => {
      if (live) update(key, previous => ({ ...previous, eventsError: 'The Reader could not receive editor updates.', retrying: false }));
    });
    return () => { live = false; stops.forEach(stop => stop()); };
  }, [scope, key, refreshLatest, update, eventsAttempt]);

  /**
   * Keeps a choice with the Mac app, in the order choices were made. A choice can be worked out
   * when its turn comes (the newest build at that moment); the promise says which build it was.
   */
  const keepChoice = (target: EditorScope, owner: string, choice: string | null | (() => Promise<string>),
    refresh?: { revision?: string; begin: () => boolean }, latestOnly = false) => {
    const asked = request.current;
    let buildId: string | null = null;
    const keep = async () => {
      if (refresh && !refresh.begin()) return null;
      buildId = typeof choice === 'function' ? await choice() : choice;
      if (buildId) {
        echoes.current.set(buildId, (echoes.current.get(buildId) ?? 0) + 1);
        return latexEditor.showInReader(target, buildId, refresh?.revision, latestOnly);
      }
      await latexEditor.readerOriginal(target);
      return null;
    };
    const run = keeping.current.then(keep);
    keeping.current = run.catch(() => undefined);
    run.then(() => {
      // The Mac app announces a choice while it keeps it; one that has not echoed by now will not.
      const id = buildId;
      if (id) window.setTimeout(() => { if ((echoes.current.get(id) ?? 0) > 0) echoes.current.set(id, (echoes.current.get(id) ?? 1) - 1); }, 500);
    }, () => {
      const id = buildId;
      if (id) echoes.current.set(id, Math.max(0, (echoes.current.get(id) ?? 1) - 1));
      if (!refresh && !latestOnly && asked === request.current) update(owner, previous => ({ ...previous, failureAttempt: asked, failedBuild: id, retryOriginal: !id, error: 'This choice could not be kept for the next time you open the paper.' }));
    });
    return run;
  };

  const choose = (target: EditorScope, owner: string, buildId: string, asked: number, loadedId: string | undefined, latestOnly: boolean, passageBuilds?: readonly string[]) => {
    update(owner, previous => ({ ...previous, selected: buildId, displayed: loadedId === buildId ? buildId : previous.displayed, error: null, failedBuild: null }));
    void keepChoice(target, owner, buildId, undefined, latestOnly).then(kept => {
      if (asked !== request.current || owner !== live.current) return;
      update(owner, previous => ({ ...previous, latest: previous.latest?.buildId === buildId ? previous.latest : null }));
      refreshLatest();
      if (loadedId !== buildId) void readDocument(target, owner, buildId, asked, undefined, kept, latestOnly ? { passageBuilds } : undefined);
    }, cause => {
      if (asked !== request.current || owner !== live.current) return;
      if (latestOnly) {
        refreshLatest();
        update(owner, previous => ({ ...previous, selected: previous.displayed, failureAttempt: asked,
          error: message(cause, 'The paper changed while Reader was updating. Try again.') }));
      } else {
        update(owner, previous => ({ ...previous, selected: previous.displayed }));
      }
    });
  };

  /**
   * Shows the build asked for, or else the newest build the Mac app has now: asked for at the
   * moment of the choice, since the one known from earlier may have been pruned by a later build.
   * The document is read unless that very one is loaded.
   */
  const showEdited = (buildId?: string, latestOnly = false) => {
    if (!scope) return;
    const asked = ++request.current;
    const loadedId = current?.loaded?.buildId;
    if (buildId) {
      choose(scope, key, buildId, asked, loadedId, latestOnly);
      return;
    }
    if (!current) return;
    const known = current.latest?.buildId ?? loadedId;
    if (!known) return;
    // The switch answers at once with the build known; the Mac app's newest, asked when this
    // choice's turn comes, settles which build is kept and read.
    update(key, previous => ({ ...previous, selected: known, error: null, failedBuild: null }));
    const owner = key;
    keepChoice(scope, owner, async () => {
      const latest = await latexEditor.readerLatest(scope).catch(() => null);
      if (latest && asked === request.current) update(owner, previous => ({
        ...previous, latest, selected: latest.buildId,
        // A confirmed cached document can be read while native choice persistence finishes.
        displayed: loadedId === latest.buildId ? latest.buildId : previous.displayed,
      }));
      return latest?.buildId ?? known;
    }).then(kept => {
      if (!kept || asked !== request.current) return;
      const { buildId } = kept;
      update(owner, previous => ({ ...previous, selected: buildId, displayed: loadedId === buildId ? buildId : previous.displayed }));
      if (loadedId !== buildId) void readDocument(scope, owner, buildId, asked, undefined, kept);
    }, () => {
      // As in `choose`: a build the Mac app could not keep is no longer the one asked for.
      if (asked === request.current) update(owner, previous => ({ ...previous, selected: previous.displayed }));
    });
  };

  // An annotation-only PDF may refresh My version, but cannot select it
  // while a requested Original is still laying out a large paper. Its
  // unchanged prose keeps the scope for unfinished questions and read
  // links to saved passages. Writes always require the actual build ID.
  const refreshAnnotations = (buildId: string) => {
    if (!scope || !current?.displayed || originalRequest.current === request.current) return false;
    choose(scope, key, buildId, ++request.current, current.loaded?.buildId, true,
      [...(current.loaded?.passageBuilds ?? []), current.displayed]);
    return true;
  };

  const showOriginal = () => {
    if (!scope || !current) return;
    const asked = ++request.current;
    const show = () => {
      if (asked === request.current && key === live.current) update(key, previous => ({ ...previous, selected: null, displayed: null, recoveryBuild: undefined, error: null, failedBuild: null }));
    };
    const preparing = prepareLayout(null, key, asked);
    if (preparing) void preparing.then(show, cause => {
      if (asked === request.current && key === live.current) update(key, previous => ({ ...previous, failedBuild: null, retryOriginal: true, error: message(cause, 'The original could not be opened.') }));
    });
    else show();
    void keepChoice(scope, key, null);
    // Clearing the choice can let the Mac app drop the build that was shown; ask which is newest now.
    void keeping.current.then(() => refreshLatest());
  };

  const openInReader = async (buildId: string | null, withPointer: boolean, navigate = true, sourceId?: string) => {
    if (!scope || key !== live.current) return false;
    const target = sourceId ? { ...scope, sourceId } : scope;
    const owner = key;
    const asked = ++request.current;
    const isCurrent = () => asked === request.current && owner === live.current;
    if (buildId) {
      // Promotion can remove the previous text and its source. Prepare the preview
      // before asking the Mac to replace that last readable version.
      // A retry keeps its focused notice until the prepared version is on screen.
      update(owner, previous => ({ ...previous, selected: buildId,
        error: previous.retrying && previous.failedBuild === buildId ? previous.error : null }));
      try {
        const shown = await readDocument(target, owner, buildId, asked,
          () => keepChoice(target, owner, buildId, { begin: isCurrent }));
        if (!shown || !isCurrent()) return false;
      } catch (cause) {
        if (!isCurrent()) return false;
        release(current?.loaded?.buildId);
        update(owner, previous => ({ ...previous, selected: previous.displayed, failureAttempt: asked, failedBuild: buildId,
          error: message(cause, 'This version could not be opened in the Reader.') }));
        throw cause;
      }
    } else {
      await keepChoice(target, owner, null);
      if (isCurrent()) await prepareLayout(null, owner, asked);
      if (!isCurrent()) return false;
      update(owner, previous => ({ ...previous, selected: null, displayed: null, error: null, failedBuild: null }));
    }
    update(owner, previous => ({
      ...previous, latest: !buildId || previous.latest?.buildId === buildId ? previous.latest : null,
    }));
    refreshLatest();
    if (navigate) readyCallback.current(withPointer);
    return true;
  };

  const openForChange = async (buildId: string, signal: AbortSignal) => {
    if (!scope || live.current !== key || signal.aborted) return false;
    if (current?.displayed === buildId && current.selected === buildId) return true;
    const asked = ++request.current;
    let selecting = false;
    const cancel = () => { if (!selecting && request.current === asked) request.current++; };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const shown = await readDocument(scope, key, buildId, asked, () => keepChoice(scope, key, buildId, {
        begin: () => {
          // Once sent, the native choice can finish. Interrupting the trip still cancels its scroll and focus.
          selecting = !signal.aborted && live.current === key && request.current === asked;
          return selecting;
        },
      }));
      if (shown) refreshLatest();
      return Boolean(shown && !signal.aborted);
    } finally { signal.removeEventListener('abort', cancel); }
  };

  const updateFromSource = async (signal: AbortSignal) => {
    if (!scope || live.current !== key || signal.aborted) return;
    const asked = ++request.current;
    const isCurrent = () => !signal.aborted && live.current === key && request.current === asked;
    const cancel = () => { if (request.current === asked) request.current++; };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const [source, latest] = await Promise.all([latexEditor.sourceState(scope), latexEditor.readerLatest(scope)]);
      if (!isCurrent()) return;
      if (latest?.source === 'reader' && !isUnreadableBuild(latest)) {
        const shown = await readDocument(scope, key, latest.buildId, asked,
          () => keepChoice(scope, key, latest.buildId, { begin: isCurrent }), latest);
        if (shown && isCurrent()) {
          refreshLatest();
          return true;
        }
        return;
      }
      if (!source) throw new Error('Open the source project in Editor to update this paper.');
      let ready = latest;
      if (!ready || isUnreadableBuild(ready) || ready.sourceRevision !== source.revision || ready.rootFile !== source.rootFile) {
        const built = await latexEditor.build(scope, source.rootFile);
        if (!isCurrent()) return;
        if (!built.success || !built.buildId) throw new Error('The source could not be compiled. Open Errors in Editor to see the build log.');
        ready = await latexEditor.readerLatest(scope);
      }
      if (!isCurrent()) return;
      if (!ready || ready.stale || ready.sourceRevision !== source.revision || ready.rootFile !== source.rootFile) {
        throw new Error('The source changed during the update. Update Reader again.');
      }
      if (isUnreadableBuild(ready)) throw new Error(ready.readerError ?? 'Your version could not be read.');
      const buildId = ready.buildId;
      const shown = await readDocument(scope, key, buildId, asked,
        () => keepChoice(scope, key, buildId, { revision: source.revision, begin: isCurrent }), ready);
      if (shown && isCurrent()) {
        refreshLatest();
        return true;
      }
    } catch (cause) {
      if (isCurrent()) release(current?.loaded?.buildId);
      throw cause;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };

  const restore = async (result: { selected: EditorReaderBuild | null; latest: EditorReaderBuild | null }) => {
    if (!scope || key !== live.current) return false;
    const asked = ++request.current;
    ++latestAsked.current;
    const build = result.selected;
    if (!build) {
      const preparing = prepareLayout(null, key, asked);
      if (preparing) await preparing;
      if (asked !== request.current || key !== live.current) return false;
    }
    update(key, previous => ({ ...previous, latest: result.latest, selected: build?.buildId ?? null,
      displayed: build ? previous.displayed : null, error: null, failedBuild: null }));
    if (build && !await readDocument(scope, key, build.buildId, asked, undefined, build) && asked === request.current && key === live.current) {
      throw new Error('The previous version could not be opened. Try again.');
    }
    return asked === request.current && key === live.current;
  };

  const latest = current?.latest ?? null;
  const selected = current?.selected ?? null;
  // The PDF can attach while Reader is preparing this build's text.
  const pdfAvailable = (loaded: Loaded | null) => loaded?.hasPdf !== false
    || (latest?.buildId === loaded.buildId && latest.hasPdf === true);
  const describe = (buildId: string, loaded: Loaded | null): EditedVersion => ({
    buildId,
    builtAt: loaded?.builtAt ?? null,
    stale: Boolean(loaded && latest && loaded.source !== 'reader' && latest.source !== 'reader' && loaded.sourceRevision !== latest.currentSourceRevision),
    newer: Boolean(latest && !latest.stale && !isUnreadableBuild(latest) && latest.buildId !== buildId),
    doc: loaded?.doc ?? null,
    pdfOnly: loaded?.doc === null,
    hasPdf: pdfAvailable(loaded),
    recovery: current?.recoveryBuild === buildId
      ? loaded?.doc ? 'recovered' : undefined
      : loaded?.doc === null && arxivId ? 'pending' : undefined,
    sourceRevision: loaded?.sourceRevision ?? null,
    publication: loaded?.publication,
    annotationsRevision: loaded?.annotationsRevision,
  });
  const cached = current?.loaded ?? null;
  const textBuild = cached?.source === 'reader' && cached.buildId === selected ? cached
    : latest?.source === 'reader' ? latest : null;
  const version = selected ? describe(selected, cached?.buildId === selected ? cached : null) : null;

  // The PDF and the displayed document share the same build ID and resource lifetime.
  const pdfBuild = cached?.buildId ?? null;
  const [pdfResult, setPdfResult] = useState<{ owner: string; buildId: string; error: string | null } | null>(null);
  const [pdfAttempt, setPdfAttempt] = useState(0);
  const displayed = current?.displayed ?? null;
  const pdfUrl = pdfBuild ? resources.current.get(pdfBuild)?.pdfUrl ?? null : null;
  const pdfError = pdfResult?.owner === key && pdfResult.buildId === pdfBuild ? pdfResult.error : null;
  // A version without Reader text is its PDF: it is read whatever view is chosen, and there is no text to fall back on.
  const pdfOnly = cached?.doc === null;
  const recover = pdfOnly && displayed === selected && selected === pdfBuild ? cached : null;
  useEffect(() => {
    if (!scope || !recover || !arxivId) return;
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && key === live.current;
    const { buildId } = recover;
    const read = async () => {
      if (!await recoverReaderPassages(latexEditor, scope, recover, arxivId, controller.signal)) return null;
      // Opening the same build can advance the request during attachment or layout.
      // Only a different displayed build or scope ends this recovery.
      while (active()) {
        const asked = request.current;
        const answer = await latexEditor.readerDocument(scope, buildId);
        if (!active() || !answer || answer.buildId !== buildId || answer.sourceRevision !== recover.sourceRevision) return null;
        const loaded = await loadDocument(answer, scope, key, asked);
        if (asked === request.current) return loaded;
      }
      return null;
    };
    void read().catch(() => null).then(loaded => {
      if (!active()) return;
      update(key, previous => previous.loaded === recover
        ? { ...previous, loaded: loaded ?? recover, recoveryBuild: buildId }
        : previous);
      if (loaded?.doc) refreshLatest();
    });
    return () => controller.abort();
  }, [scope, key, recover, arxivId, loadDocument, update, refreshLatest]);

  const hasPdf = pdfAvailable(cached);
  // Prepare the PDF as soon as the saved text is available. Opening it only reads
  // the bytes when requested. An interrupted job resumes when the paper reopens.
  const pendingPdf = textBuild?.hasPdf === false && !(latest?.buildId === textBuild.buildId && latest.hasPdf)
    ? textBuild.buildId : null;
  useEffect(() => {
    if (!scope || !pendingPdf || title === undefined) return;
    let active = true;
    const template = arxivId && publishedText.current
      ? { editor: latexEditor, paper: { arxivId, title, text: () => publishedText.current?.() ?? Promise.resolve(null) } } : undefined;
    startBackgroundLatexPdfSync(latexEditor, scope, pendingPdf, title, undefined, template).then(() => {
      if (active && key === live.current) refreshLatest();
    }, (cause: unknown) => {
      if (active && key === live.current) {
        setPdfResult({ owner: key, buildId: pendingPdf, error: message(cause, 'The PDF could not be prepared. You can still read the text.') });
      }
    });
    return () => { active = false; };
  }, [scope, pendingPdf, title, arxivId, key, refreshLatest, pdfAttempt]);
  const textFallback = pdfOnly ? '' : ' You can still read its text.';
  useEffect(() => {
    if (!scope || !hasPdf || !(pdfRequested || pdfOnly) || !pdfBuild || displayed !== pdfBuild || pdfUrl) return;
    let active = true;
    void latexEditor.readerPdf(scope, pdfBuild).then(answer => {
      if (!active || key !== live.current) return;
      if (!answer || answer.buildId !== pdfBuild) throw new Error(`The PDF for this version is no longer available.${textFallback}`);
      const resource = resources.current.get(pdfBuild);
      if (!resource || resource.owner !== key) return;
      const url = URL.createObjectURL(base64Blob(answer.pdfBase64, 'application/pdf'));
      resource.pdfUrl = url;
      resource.urls.push(url);
      setPdfResult({ owner: key, buildId: pdfBuild, error: null });
    }).catch((cause: unknown) => {
      if (active && key === live.current) setPdfResult({ owner: key, buildId: pdfBuild, error: message(cause, 'The PDF for this version could not be opened.') });
    });
    return () => { active = false; };
  }, [scope, key, hasPdf, pdfRequested, pdfOnly, textFallback, pdfBuild, displayed, pdfUrl, pdfAttempt]);
  const pdfUnavailable = useCallback(() => {
    if (pdfBuild && key === live.current) setPdfResult({ owner: key, buildId: pdfBuild, error: `The PDF for this version could not be drawn.${textFallback}` });
  }, [key, pdfBuild, textFallback]);
  const retryPdf = () => {
    const resource = pdfBuild ? resources.current.get(pdfBuild) : null;
    if (resource?.pdfUrl) {
      URL.revokeObjectURL(resource.pdfUrl);
      resource.urls = resource.urls.filter(url => url !== resource.pdfUrl);
      delete resource.pdfUrl;
    }
    setPdfResult(null);
    setPdfAttempt(attempt => attempt + 1);
  };

  return {
    /** Whether there is a version to switch to: the reader's choice, or the newest build. */
    available: Boolean(latest || selected),
    latestBuildId: latest?.buildId,
    selectionReady: !scope || current?.selected !== undefined,
    editorReady: !scope || current?.selected !== undefined && (current.latest !== undefined || Boolean(current.loaded || current.error)),
    editorSourceId: current?.displayed && cached?.source === 'reader' ? cached.buildId : undefined,
    version,
    /**
     * The version whose document is read, shown or not: the reader keeps its pages, and their place,
     * under Original and the other tabs until another build replaces it.
     */
    kept: cached ? describe(cached.buildId, cached) : null,
    loading: Boolean(selected && cached?.buildId !== selected),
    showing: current?.displayed != null,
    error: current?.error ?? current?.eventsError ?? null,
    /** The build the reader asked to see that could not be shown, `error` says why; null otherwise. */
    failedBuild: current?.failedBuild ?? null,
    failureAttempt: current?.failureAttempt ?? 0,
    dismissError: () => update(key, previous => previous.error
      ? { ...previous, error: null, failedBuild: null }
      : { ...previous, eventsError: null }),
    pdf: { url: pdfUrl, error: pdfError },
    retryPdf,
    pdfUnavailable,
    showOriginal,
    showEdited,
    holdLiveUpdates,
    refreshAnnotations,
    passageEdition: displayed ? cached?.passageBuilds?.[0] ?? displayed : undefined,
    passageBuilds: displayed ? cached?.passageBuilds : undefined,
    openInReader,
    openForChange,
    updateFromSource,
    restore,
    retrying: Boolean(current?.retrying),
    retryOpen: current && (current.error || current.eventsError) ? (withPointer: boolean) => {
      if (current.retrying) return;
      update(key, previous => ({ ...previous, retrying: true }));
      if (!current.error) {
        setEventsAttempt(attempt => attempt + 1);
        return;
      }
      const retry = current.failedBuild || current.retryOriginal
        ? openInReader(current.failedBuild, withPointer)
        : refresh();
      const finish = () => update(key, previous => ({ ...previous, retrying: false }));
      void retry.then(finish, finish);
    } : null,
    showNewest: () => { if (latest) showEdited(latest.buildId); },
    /** The reader has this document on screen now: the ones before it can go, the newest read stays. */
    markShown: (buildId: string) => {
      onScreen.current = buildId;
      release(cached?.buildId);
    },
  };
}
