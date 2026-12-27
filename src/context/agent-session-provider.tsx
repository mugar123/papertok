import type { PropsWithChildren } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { readAccountLists } from '../services/account-warmup.ts';
import { db } from '../services/firebase.ts';
import { latexEditor } from '../services/latex-editor.ts';
import { readOverleafAccount } from '../services/overleaf-account.ts';
import { editorLibrary } from '../services/editor-library.ts';
import { agentBridge } from '../services/agent-bridge.ts';
import { createAgentSession, resolveAgent } from '../services/agent-session.ts';
import { requestAgentMcpAccess } from '../services/agent-token.ts';
import { canAddReaderVersion, clearReaderNativeBases, pdfPassages, publishPlannedVersion, publishReaderNativeVersion } from '../services/reader-version-publish.ts';
import { clearReaderPlans, planReaderPassages, prefetchPassagesBase } from '../services/reader-passages-plan.ts';
import { cancelReaderLatexSyncs } from '../services/reader-latex-sync.ts';
import { isReaderNativeVersion } from '../utils/reader-native-version.ts';
import { requestWindowAttention } from '../services/window-attention.ts';
import { clampAgentPanelWidth, readAgentSettings, saveAgentSettings, subscribeAgentSettings } from '../utils/agent-settings.ts';
import { forgetOwnLists } from '../utils/profile-session-caches.ts';
import { useAgentWritePrefetch } from '../hooks/use-agent-write-prefetch.ts';
import type { AgentWrite } from '../utils/agent-tools.ts';
import { AgentSessionContext, type AgentSessionValue } from './agent-session-context.ts';

const noSession = () => null;
const never = () => () => {};

// The lists page and the list picker read the session's copy first: drop it and read again.
function refreshLists(uid: string) {
  forgetOwnLists(uid);
  void readAccountLists(uid).catch(() => undefined);
}

/**
 * The signed-in account's conversation with its own agent, for the Mac app
 * (app.tsx mounts it only there). The session belongs to one account: another
 * account gets a new one, and the old one stops its turn and keeps nothing
 * that answers afterwards. It outlives the paper viewer, so a turn keeps
 * running while no paper is open.
 */
export function AgentSessionProvider({ uid, children }: PropsWithChildren<{ uid: string | null }>) {
  // A list or feed the agent just wrote is read ahead, so opening it from the chat paints at once.
  const prefetchWrite = useAgentWritePrefetch();
  // The session is made once per account, so it reaches the current prefetch through
  // this set rather than a ref, which the session's `useMemo` may not read.
  const [writeListeners] = useState(() => new Set<(write: AgentWrite) => void>());
  useEffect(() => {
    const listener = (write: AgentWrite) => prefetchWrite(write, { fresh: true });
    writeListeners.add(listener);
    return () => { writeListeners.delete(listener); };
  }, [writeListeners, prefetchWrite]);
  const session = useMemo(() => (uid ? createAgentSession(uid, {
    bridge: agentBridge,
    requestAccess: requestAgentMcpAccess,
    flushReaderAnnotations: latexEditor.flushReaderAnnotations,
    readSettings: () => readAgentSettings(uid),
    saveSettings: patch => saveAgentSettings(uid, patch),
    onListsWritten: () => refreshLists(uid),
    onWritten: write => writeListeners.forEach(listener => listener(write)),
    notify: message => toast.error(message),
    readerVersion: {
      selected: latexEditor.readerSelected,
      show: latexEditor.showInReader,
      available: (scope, arxivId, cachedOnly, version) => canAddReaderVersion(latexEditor, scope, arxivId, cachedOnly, version),
      // Planned again as it is added: My version may have changed since the offer was asked.
      add: async (scope, version, by) => {
        if (isReaderNativeVersion(version)) {
          return publishReaderNativeVersion(latexEditor, scope, version, by);
        }
        const plan = await planReaderPassages(latexEditor, scope, version, by);
        return publishPlannedVersion(latexEditor, scope, version, by, plan);
      },
      previewPdfPassages: async (scope, version, by) => (
        isReaderNativeVersion(version) ? 0 : pdfPassages(await planReaderPassages(latexEditor, scope, version, by))
      ),
      warm: (scope, arxivId) => prefetchPassagesBase(latexEditor, scope, arxivId),
      onProgress: (scope, progressed) => latexEditor.onReaderPublicationProgress(scope, progressed),
      cancel: (scope, requestId) => latexEditor.cancelReaderPublication(scope, requestId),
    },
    attention: requestWindowAttention,
  }) : null), [uid, writeListeners]);
  useLayoutEffect(() => {
    let closed = false;
    void latexEditor.setAccount(uid).then(() => {
      if (closed) return;
      session?.start();
      // Read with the account, so Settings and the editor's Overleaf dialog draw who is signed in at once.
      if (uid) void readOverleafAccount(uid).catch(() => undefined);
    }, () => { if (!closed) toast.error('The editor could not open this account. Reopen PaperTok to try again.'); });
    const stopLibrary = editorLibrary.start(uid);
    return () => {
      closed = true;
      session?.dispose();
      stopLibrary();
      clearReaderPlans();
      clearReaderNativeBases();
      cancelReaderLatexSyncs();
      void latexEditor.setAccount(null, session?.flushSaves()).catch(() => { toast.error('The editor could not close its connection. Quit PaperTok to disconnect.'); });
    };
  }, [uid, session]);

  const state = useSyncExternalStore(session?.subscribe ?? never, session?.getState ?? noSession);
  const settings = useSyncExternalStore(subscribeAgentSettings, () => readAgentSettings(uid));
  const setPanelWidth = useCallback((width: number) => { saveAgentSettings(uid, { panelWidth: clampAgentPanelWidth(width) }); }, [uid]);
  // The delete of My lists (lists-page.tsx, handleDeleteList) for a private list. The rules refuse
  // a published list, which has to be unpublished first, so Undo fails for one shared since.
  const removeList = useCallback(async (listId: string) => {
    if (!uid) throw new Error('No account is signed in.');
    const ref = doc(db, 'users', uid, 'lists', listId);
    const removed = await runTransaction(db, async (tx) => {
      const snapshot = await tx.get(ref);
      if (!snapshot.exists()) throw new Error('List unavailable');
      tx.delete(ref);
      // The chat keeps it as JSON, which has no timestamps: `updatedAt` is written again on the way back.
      const { name, emoji, color, paperIds, createdAt } = snapshot.data();
      return { name, emoji, ...(color ? { color } : {}), paperIds, ...(typeof createdAt === 'string' ? { createdAt } : {}) };
    });
    refreshLists(uid);
    return removed;
  }, [uid]);
  // The rules check every field of a list as it is written, so a damaged chat file cannot make one.
  const restoreList = useCallback(async (listId: string, removed: Record<string, unknown>) => {
    if (!uid) throw new Error('No account is signed in.');
    const ref = doc(db, 'users', uid, 'lists', listId);
    await runTransaction(db, async (tx) => {
      if ((await tx.get(ref)).exists()) return;
      tx.set(ref, { ...removed, id: listId, updatedAt: serverTimestamp() });
    });
    refreshLists(uid);
  }, [uid]);

  const value = useMemo<AgentSessionValue | null>(() => (session && state ? {
    agents: state.agents,
    settings,
    agent: resolveAgent(state.agents.list, settings, state.chosenAgent),
    projects: state.projects,
    projectId: state.projectId,
    threads: state.threads,
    chat: state.chat,
    running: state.running,
    editingPaperKey: state.editingPaperKey,
    editingSourceId: state.editingSourceId,
    runningElsewhere: state.runningElsewhere,
    announcement: state.announcement,
    readerOffer: state.readerOffer,
    answerReaderOffer: session.answerReaderOffer,
    cancelReaderOffer: session.cancelReaderOffer,
    askAgentAboutOffer: session.askAgentAboutOffer,
    readerChanges: state.readerChanges,
    reportReaderSelection: session.reportReaderSelection,
    reportReaderChange: session.reportReaderChange,
    reportReaderShowFailure: session.reportReaderShowFailure,
    updateReaderChange: session.updateReaderChange,
    attachReaderChanges: session.attachReaderChanges,
    readerOfferShown: session.readerOfferShown,
    goToReaderChange: session.goToReaderChange,
    undoReaderChange: session.undoReaderChange,
    send: session.send,
    stop: session.stop,
    newChat: session.newChat,
    showBeside: session.showBeside,
    openChat: session.openChat,
    openChatIn: session.openChatIn,
    readThreads: session.readThreads,
    readChat: session.readChat,
    renameChat: session.renameChat,
    chooseProject: session.chooseProject,
    createProject: session.createProject,
    renameProject: session.renameProject,
    deleteProject: session.deleteProject,
    readProjectNotes: session.readProjectNotes,
    saveProjectNotes: session.saveProjectNotes,
    revealProject: session.revealProject,
    listProjectDocuments: session.listProjectDocuments,
    addProjectDocuments: session.addProjectDocuments,
    removeProjectDocument: session.removeProjectDocument,
    chooseAgent: session.chooseAgent,
    chooseModel: session.chooseModel,
    checkAgents: session.checkAgents,
    markUndone: session.markUndone,
    markRestored: session.markRestored,
    markHighlightsUndone: session.markHighlightsUndone,
    removeList,
    restoreList,
    setPanelWidth,
    attachReader: session.attachReader,
    undoAnnotations: session.undoAnnotations,
    redoAnnotations: session.redoAnnotations,
    revealAnnotation: session.revealAnnotation,
  } : null), [session, state, settings, removeList, restoreList, setPanelWidth]);

  return <AgentSessionContext.Provider value={value}>{children}</AgentSessionContext.Provider>;
}
