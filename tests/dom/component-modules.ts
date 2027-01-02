import './dom-environment.ts';
import { fileURLToPath } from 'node:url';
import type { Context, ReactNode, RefObject, Ref } from 'react';
import type { Paper } from '../../src/models/paper.ts';
import type { ReadAloudChapter, ReadAloudTimeline, SpokenPassage } from '../../src/components/pdf/read-aloud.ts';
import { startAppModules } from './app-modules.ts';

/**
 * Single components, loaded through `app-modules.ts` the way the build loads
 * them, for tests that render one component instead of the whole app. Each
 * loader starts its own module runner; `close` releases it.
 *
 * Components are typed by what the tests pass them, not imported as types (see
 * `render-feed.ts`).
 */
type Component<Props> = (props: Props) => ReactNode;

export async function loadAgentProse() {
  const { modules: [answer], close } = await loadModules<[{
    default: Component<{ text: string; streaming: boolean; opening: null; accents: Map<string, string>; removed: Set<string>; onOpen: () => void }>;
  }]>('/src/components/agent/agent-prose.tsx');
  return { Prose: answer.default, close };
}

export async function loadAgentLog() {
  const { modules: [log, menu, navigation, session], close } = await loadModules<[{
    default: Component<{ chat: import('../../src/context/agent-session-context.ts').AgentChat; running: boolean;
      answerNotes?: {
        paperKey: string; buildId: string | null; passages: readonly import('../../src/hooks/use-passage-annotations.ts').PassageAnnotation[];
        readStatus: string; reconnect: () => void;
        save: (passage: import('../../src/models/reader-passage.ts').AgentPassage, note: string) => Promise<void>;
        show: () => void;
      };
      arrive?: boolean; readerChanges?: readonly import('../../src/services/agent-session.ts').ReaderChange[] }>;
  }, { default: Component<{ children?: ReactNode }> }, typeof import('../../src/context/desktop-navigation-context.ts'),
  { AgentSessionContext: Context<Partial<import('../../src/context/agent-session-context.ts').AgentSessionValue> | null> }]>(
    '/src/components/agent/agent-log.tsx', '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
    '/src/context/agent-session-context.ts',
  );
  return { Log: log.default, DesktopPageMenu: menu.default, ...navigation, AgentSessionContext: session.AgentSessionContext, close };
}

export async function loadViewerNotes() {
  type Passage = import('../../src/hooks/use-passage-annotations.ts').PassageAnnotation;
  const { modules: [editor, notices, notes, firebase, menu, navigation], close } = await loadModules<[{
    HighlightActions: Component<{
      passage: { color: string }; anchor: HTMLElement; returnFocus: HTMLElement;
      onColor: (color: string) => Promise<void>; onCopy: () => Promise<void>; onDelete: () => HTMLElement; onClose: () => void;
    }>;
    PassageEditor: Component<{
      quote: string; clipboardText: string; anchor: import('../../src/utils/passage-editor-anchor.ts').PassageEditorAnchor;
      busy: boolean; error: boolean; sheet: boolean; initialNote: string; returnFocus: HTMLElement | null;
      askAgent?: { onAsk: (question: string, withPointer: boolean) => boolean; disabled?: boolean };
      selectionTooLong?: boolean; ask?: { disabled: boolean; price: ReactNode; onAsk: (question: string) => void };
      onSave: (note: string) => void; onCancel: () => void;
    }>;
    NotesSidebar: Component<{
      id: string; open: boolean; passages: readonly Passage[]; readStatus?: string | null; onReconnect?: () => void;
      onGoTo?: (passage: Passage) => void; highlightText?: (passage: Passage) => string | null;
      onActions?: (passage: Passage, button: HTMLButtonElement, afterDelete: HTMLElement | null) => void;
      aiOnly: boolean; onAiOnlyChange: (only: boolean) => void; onRemove: (passage: Passage) => void; onClose: () => void;
    }>;
  }, typeof import('../../src/components/ui/toast.ts'), typeof import('../../src/components/pdf/use-viewer-notes.ts'),
    import('./firebase-stub.ts').FirebaseStub, { default: Component<{ children?: ReactNode }> }, typeof import('../../src/context/desktop-navigation-context.ts')]>(
    '/src/components/pdf/viewer-notes.tsx', '/src/components/ui/toast.ts', '/src/components/pdf/use-viewer-notes.ts', '/src/services/firebase.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
  );
  return { ...editor, DesktopPageMenu: menu.default, ...navigation, forgetAccountToasts: notices.forgetAccountToasts, trackModalOverlay: notices.trackModalOverlay, useViewerNotes: notes.useViewerNotes, firebase, close };
}

export async function loadAboutPaperDialog() {
  const { modules: [dialog, menu, navigation], close } = await loadModules<[{
    AboutPaperDialog: Component<{
      open: boolean; instant: boolean; onOpenChange: (open: boolean, byPointer: boolean) => void;
      paper: Paper; accent: string; links: ReactNode; about: ReactNode; finalFocus: { current: null };
      zotero: { label: string; hint: string; disabled: boolean; Icon: Component<object>; onSelect: () => void } | null;
    }>;
  }, { default: Component<{ children?: ReactNode }> }, typeof import('../../src/context/desktop-navigation-context.ts')]>(
    '/src/components/feed/about-paper-dialog.tsx', '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
  );
  return { ...dialog, DesktopPageMenu: menu.default, ...navigation, close };
}

export async function loadSharePanel() {
  const { modules: [share], close } = await loadModules<[{
    default: Component<{ title: string; url: string; trigger: ReactNode; onShared: (method: string) => void }>;
  }]>('/src/components/feed/share-panel.tsx');
  return { SharePanel: share.default, close };
}

const AGENT_WRITES_STUB = fileURLToPath(new URL('./agent-highlight-writes-stub.ts', import.meta.url)).replaceAll('\\', '/');

/**
 * `use-passage-annotations.ts` over the Firebase stub, where every write of the reader's is
 * refused, and the agent's writes wait for the test to answer them (`agent`).
 */
export async function loadPassageAnnotations() {
  type Passage = { sectionId: string; paragraphIndex: number; quote: string; occurrence: number };
  type Outcome = { saved: object | null; failed?: 'reopened' | 'elsewhere' };
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/services\/user-highlight-service\.ts$/, replacement: AGENT_WRITES_STUB }] });
  const { modules: [hook, agent], close } = await loadModulesFrom<[{
    usePassageAnnotations: (options: { uid: string; paperId: string; paper: { title: string }; level: string; language: string }) => {
      annotations: readonly import('../../src/hooks/use-passage-annotations.ts').PassageAnnotation[];
      savedSnapshot: import('../../src/services/user-highlight-service.ts').SavedReaderAnnotations | null;
      pending: Passage | null;
      begin: (passage: Passage) => void;
      highlight: (color?: string, onShown?: () => void, edit?: { existingId?: string }) => Promise<Outcome>;
      saveNote: (text: string, color?: string, onShown?: () => void, edit?: { existingId?: string }) => Promise<Outcome>;
      remove: (passage: import('../../src/hooks/use-passage-annotations.ts').PassageAnnotation) => Promise<boolean | 'changed'>;
      place: (passage: Passage, fields: { note?: string; color?: string }) => { id: string; saved: Promise<'saved' | 'failed' | 'refused'>; replaced: boolean } | { id: string; existing: true; own: boolean } | null;
      takeBack: (id: string) => Promise<'removed' | 'kept' | 'failed'>;
      resubscribe: () => void;
    };
  }, typeof import('./agent-highlight-writes-stub.ts')]>(app, '/src/hooks/use-passage-annotations.ts', '/tests/dom/agent-highlight-writes-stub.ts');
  return { ...hook, agent, close };
}

export async function loadAgentFollow() {
  const { modules: [follow], close } = await loadModules<[
    { AgentFollow: Component<{ visible: boolean; agent: string; made: number; onFollow: () => void; returnFocus: () => HTMLElement | null }> },
  ]>('/src/components/pdf/agent-follow.tsx');
  return { ...follow, close };
}

export async function loadPaperByline() {
  const { modules: [byline, contexts], close } = await loadModules<[
    { PaperByline: Component<{ paper: Paper; sourceAffiliations?: string[]; sourceLanguage?: string }> },
    Record<'AuthContext' | 'FollowingContext', Context<unknown>>,
  ]>('/src/components/pdf/paper-byline.tsx', '/src/context/contexts.ts');
  return { ...byline, ...contexts, close };
}

export async function loadReaderProfileMenus() {
  const { modules: [article, contexts, menu, navigation], close } = await loadModules<[
    { default: Component<{ paper: Paper; doc: import('../../src/utils/full-text.ts').FullText }> },
    Record<'AuthContext' | 'FollowingContext' | 'LanguageContext', Context<unknown>>,
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>('/src/components/pdf/full-text-article.tsx', '/src/context/contexts.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { Article: article.default, ...contexts, DesktopPageMenu: menu.default, ...navigation, close };
}

export async function loadAuthorPortraitEditor() {
  const app = await startAppModules();
  const { modules: [editor, contexts], close } = await loadModulesFrom<[
    { AuthorPortraitEditor: Component<{ identity: import('../../src/models/author-portrait.ts').AuthorPortraitIdentity; name: string }> },
    { AuthContext: Context<unknown> },
  ]>(app, '/src/components/explorer/author-portrait-editor.tsx', '/src/context/contexts.ts');
  return { ...editor, ...contexts, firebase: app.firebase, close };
}

export async function loadReadingTabs() {
  type ReadingView = 'paper' | 'summary' | 'listen' | 'source';
  const { modules: [tabs], close } = await loadModules<[
    { ReadingTabs: Component<{ current: ReadingView; views: readonly ReadingView[]; onChange?: (view: ReadingView, by: { keyboard: boolean }) => void }> },
  ]>('/src/components/pdf/reading-tabs.tsx');
  return { ...tabs, close };
}

export async function loadVersionSwitch() {
  type Version = 'original' | 'edited';
  const { modules: [versionSwitch], close } = await loadModules<[
    { VersionSwitch: Component<{ shown: Version; pending?: Version | null; instant: boolean; hidden: boolean; onChoose: (version: Version, by: { keyboard: boolean }) => void }> },
  ]>('/src/components/pdf/version-switch.tsx');
  return { ...versionSwitch, close };
}

async function loadModules<Modules extends unknown[]>(...paths: string[]) {
  return loadModulesFrom<Modules>(await startAppModules(), ...paths);
}

async function loadModulesFrom<Modules extends unknown[]>(app: Awaited<ReturnType<typeof startAppModules>>, ...paths: string[]) {
  try {
    const modules = await Promise.all(paths.map(path => app.load(path))) as Modules;
    return { modules, close: () => app.close() };
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function loadAgentIntro() {
  const { modules: [intro, auth, agent, settings, notices], close } = await loadModules<[
    { default: Component<{ open: boolean; onClose: () => void; onPresented: () => void }> },
    { AuthContext: Context<unknown> },
    { AgentSessionContext: Context<unknown> },
    typeof import('../../src/utils/agent-settings.ts'),
    typeof import('../../src/components/ui/toast.ts'),
  ]>('/src/components/nudges/agent-intro.tsx', '/src/context/contexts.ts', '/src/context/agent-session-context.ts',
    '/src/utils/agent-settings.ts', '/src/components/ui/toast.ts');
  return { AgentIntro: intro.default, ...auth, ...agent, ...settings, forgetAccountToasts: notices.forgetAccountToasts, close };
}

export async function loadNudgeHost() {
  const replacement = fileURLToPath(new URL('./agent-intro-stub.ts', import.meta.url)).replaceAll('\\', '/');
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/\.\.\/services\/agent-intro-service\.ts$/, replacement }] });
  const { modules: [host, sonner, contexts, notices, intro], close } = await loadModulesFrom<[
    { default: Component<object> },
    { Toaster: Component<object> },
    Record<'AuthContext' | 'FeedContext' | 'EmailNotificationsContext' | 'AnalyticsContext' | 'ThemeContext', Context<unknown>>,
    typeof import('../../src/components/ui/toast.ts'),
    typeof import('./agent-intro-stub.ts'),
  ]>(app, '/src/components/nudges/nudge-host.tsx', '/src/components/ui/sonner.tsx', '/src/context/contexts.ts',
    '/src/components/ui/toast.ts', '/tests/dom/agent-intro-stub.ts');
  const loadIntro = () => app.load('/src/components/nudges/agent-intro.tsx');
  return { NudgeHost: host.default, Toaster: sonner.Toaster, ...contexts, forgetAccountToasts: notices.forgetAccountToasts, introRecords: intro.introRecords, loadIntro, close };
}

export async function loadEmailNotificationService() {
  const { modules: [emailService, firebase], close } = await loadModules<[
    typeof import('../../src/services/email-notification-service.ts'),
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/services/email-notification-service.ts', '/src/services/firebase.ts');
  return { emailService, auth: firebase.auth, close };
}

export async function loadEmailNotifications() {
  type Preferences = import('../../src/services/email-notification-service.ts').NotificationPreferences;
  const { modules: [notifications, contexts, firebase], close } = await loadModules<[
    {
      EmailNotificationsProvider: Component<{ children?: ReactNode }>;
      useEmailNotifications: () => {
        preferences: Preferences; loading: boolean; saving: boolean; testing: boolean; error: unknown;
        savePreferences: (next: Preferences) => Promise<unknown>;
        sendTest: (next?: Preferences) => Promise<unknown>;
      };
    },
    Record<'AuthContext' | 'AnalyticsContext' | 'LanguageContext' | 'FollowingContext' | 'FollowingUpdatesContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/context/email-notifications-context.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts');
  return { ...notifications, ...contexts, auth: firebase.auth, close };
}

export async function loadEmailNotificationModal() {
  const { modules: [email, contexts, notices, firebase, emailService], close } = await loadModules<[
    { default: Component<{ isOpen: boolean; onClose: () => void }> },
    Record<'AuthContext' | 'LanguageContext' | 'FollowingContext' | 'EmailNotificationsContext', Context<unknown>>,
    typeof import('../../src/components/ui/toast.ts'),
    import('./firebase-stub.ts').FirebaseStub,
    typeof import('../../src/services/email-notification-service.ts'),
  ]>('/src/components/following/email-notification-modal.tsx', '/src/context/contexts.ts', '/src/components/ui/toast.ts',
    '/src/services/firebase.ts', '/src/services/email-notification-service.ts');
  return { EmailNotificationModal: email.default, ...contexts, forgetAccountToasts: notices.forgetAccountToasts, auth: firebase.auth, emailService, close };
}

export async function loadInstitutionLink() {
  const { modules: [institution, contexts, notices, firebase], close } = await loadModules<[
    { default: Component<object> },
    { AuthContext: Context<unknown> },
    typeof import('../../src/components/ui/toast.ts'),
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/components/institution/institution-link.tsx', '/src/context/contexts.ts', '/src/components/ui/toast.ts', '/src/services/firebase.ts');
  return { InstitutionLink: institution.default, ...contexts, forgetAccountToasts: notices.forgetAccountToasts, auth: firebase.auth, close };
}

export async function loadSettingsPage() {
  const { modules: [settings, contexts, notices, caches], close } = await loadModules<[
    { default: Component<{ page: string }> },
    Record<'AuthContext' | 'AnalyticsContext', Context<unknown>>,
    typeof import('../../src/components/ui/toast.ts'),
    typeof import('../../src/utils/profile-session-caches.ts'),
  ]>('/src/components/settings/settings-page.tsx', '/src/context/contexts.ts', '/src/components/ui/toast.ts', '/src/utils/profile-session-caches.ts');
  return { SettingsPage: settings.default, ...contexts, forgetAccountToasts: notices.forgetAccountToasts, authorMetricsAnswer: caches.authorMetricsAnswer, close };
}

export async function loadFollowSurfaces() {
  const { modules: [list, search, sonner, contexts, notices], close } = await loadModules<[
    { FollowingDialog: Component<{ open: boolean }> },
    { default: Component<{ open: boolean; onOpenChange: (open: boolean) => void }> },
    { Toaster: Component<object> },
    Record<'AuthContext' | 'AnalyticsContext' | 'FeedContext' | 'FollowingContext' | 'LanguageContext' | 'ThemeContext', Context<unknown>>,
    typeof import('../../src/components/ui/toast.ts'),
  ]>('/src/components/settings/following-settings-page.tsx', '/src/components/search/search-command.tsx',
    '/src/components/ui/sonner.tsx', '/src/context/contexts.ts', '/src/components/ui/toast.ts');
  return {
    FollowingDialog: list.FollowingDialog, SearchCommand: search.default, Toaster: sonner.Toaster,
    ...contexts, forgetAccountToasts: notices.forgetAccountToasts, close,
  };
}

export async function loadDesktopEntityMenus() {
  const replacement = fileURLToPath(new URL('./orcid-decisions-stub.ts', import.meta.url)).replaceAll('\\', '/');
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/\.\.\/services\/orcid-work-decisions-service\.ts$/, replacement }] });
  const { modules: [menu, navigation, list, palette, search, explorer, contexts, feeds, dialog, history, summaries, profile, decisions, editor, gate], close } = await loadModulesFrom<[
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
    { FollowingDialog: Component<{ open: boolean }> },
    { default: Component<{ open: boolean; onOpenChange: (open: boolean) => void }> },
    { default: Component<{ searchSlot: null; visits?: import('../../src/utils/session-cache.ts').SessionCache<unknown> }> },
    { default: Component<{ visits: import('../../src/utils/session-cache.ts').SessionCache<unknown>; publicMode?: boolean }> },
    Record<'AuthContext' | 'AnalyticsContext' | 'FeedContext' | 'FollowingContext' | 'LanguageContext' | 'SimilarFeedContext', Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
    { default: Component<{ open: boolean; onOpenChange: (open: boolean) => void }> },
    { default: Component<{ uid: string }> },
    typeof import('../../src/services/saved-summary-service.ts'),
    { default: Component<object> },
    typeof import('./orcid-decisions-stub.ts'),
    { default: Component<{ feedId?: string; onClosed: () => void }> },
    { default: Component<{ children?: ReactNode }> },
  ]>(app, '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
    '/src/components/settings/following-settings-page.tsx', '/src/components/search/search-command.tsx',
    '/src/components/search/search-page.tsx', '/src/components/explorer/entity-explorer.tsx',
    '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts', '/src/components/settings/feeds-dialog.tsx',
    '/src/components/settings/summary-history.tsx', '/src/services/saved-summary-service.ts',
    '/src/components/profile/profile-page.tsx', '/tests/dom/orcid-decisions-stub.ts', '/src/components/custom-feeds/feed-dialog.tsx',
    '/src/components/auth/protected-route.tsx');
  return {
    firebase: app.firebase, DesktopPageMenu: menu.default, ...navigation, FollowingDialog: list.FollowingDialog, SearchCommand: palette.default,
    SearchPage: search.default, Explorer: explorer.default, contexts, CustomFeedsContext: feeds.CustomFeedsContext,
    FeedsDialog: dialog.default, SummaryHistory: history.default, rememberSummaryHistory: summaries.rememberSummaryHistory,
    ProfilePage: profile.default, decisions: decisions.decisions, FeedDialog: editor.default, ProtectedRoute: gate.default, close,
  };
}

type PopupReadinessState = 'preparing' | 'ready' | 'failed';

/** `provider-sign-in.tsx`: the notes under the GitHub and Google buttons. */
export async function loadProviderSignIn() {
  const { modules: [signIn], close } = await loadModules<[{
    PreparingNote: Component<{ id: string; state: PopupReadinessState; onRetry: () => void; keepLine?: boolean }>;
    CollisionNote: Component<{ email?: string }>;
  }]>('/src/components/public/provider-sign-in.tsx');
  return { ...signIn, close };
}

/** The reader's `HighlightedScientificText`, and the KaTeX loader it draws formulas with. */
export async function loadReaderText() {
  const { modules: [text, katex], close } = await loadModules<[
    { default: Component<{ children: string }> },
    { getKatex: () => unknown; loadKatex: () => Promise<unknown> },
  ]>('/src/components/reader/highlighted-scientific-text.tsx', '/src/utils/katex-loader.ts');
  return { HighlightedScientificText: text.default, ...katex, close };
}

export async function loadReadAloudForms() {
  const { modules: [forms], close } = await loadModules<[
    { default: Component<{ playing: boolean; loading: boolean }> },
  ]>('/src/components/pdf/read-aloud-forms.tsx');
  return { Forms: forms.default, close };
}

export async function loadReadAloud() {
  const { modules: [hook, firebase], close } = await loadModules<[
    { useReadAloud: (queue: SpokenPassage[], chapters: ReadAloudChapter[], callbacks: {
      title: string;
      document?: import('../../src/components/pdf/read-aloud.ts').ReadAloudDocument;
      onFallback: (error: unknown) => void;
      onError: () => void;
      onBlocked: () => void;
    }) => {
      playing: boolean;
      speechError: string | null;
      buffering: boolean;
      startup: { start: number; ready: number; total: number; failed: boolean };
      prepare: (start: number) => void;
      prepared: { ready: number; total: number; failed: boolean };
      timeline: ReadAloudTimeline;
      paragraph: number | null;
      position: number;
      play: (start: number) => void;
      pause: () => void;
      seek: (seconds: number) => void;
      live: () => { seconds: number | null; fraction: number };
      setSpeed: (speed: number) => void;
    } },
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/components/pdf/use-read-aloud.ts', '/src/services/firebase.ts');
  return { ...hook, firebase, close };
}

interface WelcomeAction { label: string; onClick?: () => void }

/**
 * `welcome-shell.tsx`: the welcome's page, with its dots and buttons, and its
 * topic picker; and the `ThemeProvider` the page's theme switch needs around it.
 */
export async function loadWelcomeShell() {
  const { modules: [shell, theme], close } = await loadModules<[{
    WelcomeShell: Component<{
      stepKey: string;
      direction: number;
      still?: boolean;
      dots: { count: number; index: number; ariaLabel: string; label: (index: number, count: number) => string };
      primary: WelcomeAction & { busy?: boolean };
      children?: ReactNode;
    }>;
    SubtopicsPicker: Component<{
      selectedAreas: Set<string>;
      selectedTopics: Set<string>;
      onToggleTopic: (id: string) => void;
      expandedAreas: Set<string>;
      onToggleExpanded: (key: string) => void;
    }>;
  }, { ThemeProvider: Component<{ children?: ReactNode }> }]>('/src/components/public/welcome-shell.tsx', '/src/context/theme-context.tsx');
  return { ...shell, ThemeProvider: theme.ThemeProvider, close };
}

/** The podcast tab alone, handed a player the test drives. */
export async function loadReadAloudListen() {
  const { modules: [listen], close } = await loadModules<[
    { default: Component<{ title: string; queue: SpokenPassage[]; player: Record<string, unknown>; onPlayPause: () => void }> },
  ]>('/src/components/pdf/read-aloud-listen.tsx');
  return { ReadAloudListen: listen.default, close };
}

export async function loadReadingDock() {
  const { modules: [dock, contexts, firebase], close } = await loadModules<[
    { ReadingDock: Component<{
      title: string; paper?: Paper; scroll: HTMLElement | null; contents: null;
      spoken: { queue: SpokenPassage[]; chapters: ReadAloudChapter[] } | null;
      document?: import('../../src/components/pdf/read-aloud.ts').ReadAloudDocument;
      canListen: boolean; listening?: boolean; topbar?: HTMLElement | null; originalUrl: string;
      notes: { id: string; open: boolean; count: number; onOpenChange: (open: boolean) => void } | null;
      children?: ReactNode;
    }> },
    Record<'AuthContext' | 'AnalyticsContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/components/pdf/reading-dock.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts');
  return { ...dock, ...contexts, firebase, close };
}

const pdfPagesStub = fileURLToPath(new URL('./pdf-pages-stub.ts', import.meta.url));
const pdfPagesAlias = { find: /^pdfjs-dist\/legacy\/build\/pdf\.min\.mjs$/, replacement: pdfPagesStub };

export async function loadPaperViewer({ pdf: pdfMode, annotationUndo }: { pdf?: 'ready' | 'failed'; annotationUndo?: 'superseded' | 'rebuild' } = {}) {
  const aliases = pdfMode ? [pdfPagesAlias] : [];
  const undoStub = annotationUndo && fileURLToPath(annotationUndo === 'superseded' ? new URL('./superseded-annotation-undo-stub.ts', import.meta.url)
    : new URL('./rebuild-annotation-undo-stub.ts', import.meta.url));
  if (undoStub) aliases.push({ find: /^\.\.\/\.\.\/hooks\/use-reader-annotation-undo\.ts$/, replacement: undoStub });
  const app = await startAppModules({ aliases });
  const { modules: [viewer, contexts, firebase, agent, feeds, transition, editor, parts, pdf, menu, navigation], close } = await loadModulesFrom<[
    { default: Component<{ paper: Paper; readerToolbar?: HTMLElement; menu: { snapshot: () => { about: null; links: null; isRead: boolean; shareUrl: string; notInterested: () => void; toggleRead: () => void } | null; subscribe: () => () => void }; onClose: () => void; onReturnToFeed?: () => void; closeRef?: Ref<() => void>; releaseRef?: { current: (() => void) | null }; onPark?: (unpark: () => void, discard: () => void) => boolean; initialView?: 'paper' | 'editor' }> },
    Record<'AuthContext' | 'AnalyticsContext' | 'FeedContext' | 'LanguageContext' | 'FollowingContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
    { AgentSessionContext: Context<import('../../src/context/agent-session-context.ts').AgentSessionValue | null> },
    { CustomFeedsContext: Context<unknown> },
    { PageTransitionCustomProvider: Context<{ direction: number; lateral: boolean; historyDirection: number }>['Provider'] },
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
    Record<'LatexEditorPane' | 'AgentPanel' | 'EditedReader', { preload: () => Promise<unknown> }>,
    typeof import('./pdf-pages-stub.ts'),
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>(app, '/src/components/pdf/pdf-viewer.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts', '/src/context/agent-session-context.ts', '/src/context/custom-feeds-context.ts', '/src/hooks/use-page-transition-custom.ts', '/src/services/latex-editor.ts', '/src/components/pdf/desktop-reader-parts.ts', pdfPagesStub, '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  pdf.settings.failLoading = pdfMode === 'failed';
  let annotationUndoGiven: typeof import('./rebuild-annotation-undo-stub.ts')['given'] | undefined;
  try {
    await Promise.all([parts.LatexEditorPane.preload(), parts.AgentPanel.preload(), parts.EditedReader.preload()]);
    if (annotationUndo === 'rebuild' && undoStub) annotationUndoGiven = (await app.load<typeof import('./rebuild-annotation-undo-stub.ts')>(undoStub)).given;
  } catch (cause) {
    await close();
    throw cause;
  }
  // The agent session and custom feeds are for a test that opens the Mac app's agent chat beside the
  // paper; the page transition's direction, for one that closes the viewer under a page opened from it.
  // The editor's service, for a test of the Mac app's editor and of the reader's own version.
  // `annotationUndoGiven`, with `annotationUndo: 'rebuild'`: what the viewer gave its notes' Undo.
  return { Viewer: viewer.default, DesktopPageMenu: menu.default, ...navigation, ...contexts, firebase, ...agent, ...feeds, ...transition, latexEditor: editor.latexEditor, annotationUndoGiven, close };
}

/**
 * `full-text-service.ts` with the Worker's origin set, so its requests reach `stubWorker`. Typed by
 * shape: its own type would bring its `import.meta.env` into the Node project (tsconfig.node.json).
 */
export async function loadFullTextService() {
  type FullText = import('../../src/utils/full-text.ts').FullText;
  const { modules: [service], close } = await loadModules<[{
    getFullText: (paper: Partial<Paper>, signal?: AbortSignal) => Promise<{ doc: FullText | null; failed: boolean }>;
    recentFullText: (paper: Partial<Paper>) => FullText | null | undefined;
  }]>('/src/services/full-text-service.ts');
  return { ...service, close };
}

export async function loadFullTextArticle() {
  type FullText = import('../../src/utils/full-text.ts').FullText;
  type ArticleProps = { doc: FullText; paper: Paper; showAbstract?: boolean; passageHint?: string; onViewPdf?: () => void; held?: boolean; parked?: boolean; uncovered?: number };
  type ReaderHandle = { prepare: (doc: FullText, current: () => boolean) => Promise<void> | undefined; complete: () => void };
  const { modules: [article, contexts, katex, revision, reader], close } = await loadModules<[
    { default: Component<ArticleProps> },
    Record<'LanguageContext', Context<unknown>>,
    { loadKatex: () => Promise<unknown> },
    { default: Component<ArticleProps & { scroller: HTMLElement | null; readerActive: boolean; nativeLayout?: boolean;
      fillsInFrames?: () => boolean; onFilled?: (doc: FullText | null) => void;
      transition: 'instant' | 'switch' | 'revision' | 'revert'; ref?: Ref<ReaderHandle> }> },
    { ReaderActiveContext: Context<boolean> },
  ]>('/src/components/pdf/full-text-article.tsx', '/src/context/contexts.ts', '/src/utils/katex-loader.ts', '/src/components/pdf/reader-document.tsx', '/src/context/reader-close-context.ts');
  return { Article: article.default, ReaderActiveContext: reader.ReaderActiveContext, ReaderDocument: revision.default, ...contexts, ...katex, close };
}

export async function loadAuthorYearChart() {
  const { modules: [chart], close } = await loadModules<[{
    default: Component<{
      counts: Array<{ year: number; works_count: number }>; selectedYear: number | null;
      onSelectYear: (year: number | null, byKeyboard: boolean) => void; instant?: boolean;
    }>;
  }]>('/src/components/explorer/author-year-chart.tsx');
  return { AuthorYearChart: chart.default, close };
}

export async function loadReaderRouteOwner(kind: 'search' | 'explorer' | 'app') {
  const path = kind === 'search' ? '/src/components/search/search-page.tsx'
    : kind === 'explorer' ? '/src/components/explorer/entity-explorer.tsx' : '/src/app.tsx';
  const { modules: [page, contexts, feeds], close } = await loadModules<[
    { default: Component<Record<string, unknown>> },
    Record<string, Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
  ]>(path, '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts');
  return { Page: page.default, contexts, CustomFeedsContext: feeds.CustomFeedsContext, close };
}

export async function loadEntityExplorer() {
  const { modules: [explorer, contexts, feeds, navigation, arrival], close } = await loadModules<[
    { default: Component<{ visits: import('../../src/utils/session-cache.ts').SessionCache<unknown>; publicMode: boolean }> },
    Record<'AuthContext' | 'AnalyticsContext' | 'LanguageContext' | 'FollowingContext' | 'FeedContext' | 'SimilarFeedContext', Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
    { PageTransitionCustomProvider: Context<{ direction: number; lateral: boolean; historyDirection: number; still?: boolean }>['Provider'] },
    { PageArrivalProvider: Context<() => boolean>['Provider'] },
  ]>('/src/components/explorer/entity-explorer.tsx', '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts',
    '/src/hooks/use-page-transition-custom.ts', '/src/hooks/use-page-arrival.ts');
  return { Explorer: explorer.default, contexts, CustomFeedsContext: feeds.CustomFeedsContext, ...navigation, ...arrival, close };
}

export async function loadRouteAnnouncer() {
  const { modules: [announcer, feeds], close } = await loadModules<[
    { default: Component<object> },
    { CustomFeedsContext: Context<unknown> },
  ]>('/src/components/layout/route-announcer.tsx', '/src/context/custom-feeds-context.ts');
  return { RouteAnnouncer: announcer.default, CustomFeedsContext: feeds.CustomFeedsContext, close };
}

export async function loadPageTransition() {
  const { modules: [page, navigation, arrival], close } = await loadModules<[
    { default: Component<{ children?: ReactNode; overReader?: boolean }> },
    { PageTransitionCustomProvider: Context<{ direction: number; lateral: boolean; historyDirection: number; still?: boolean; exploration?: boolean }>['Provider'] },
    { useAfterPageArrival: () => () => Promise<void> | null },
  ]>('/src/components/layout/page-transition.tsx', '/src/hooks/use-page-transition-custom.ts', '/src/hooks/use-page-arrival.ts');
  return { PageTransition: page.default, ...navigation, ...arrival, close };
}

export async function loadPaperOverlay() {
  const { modules: [overlay, contexts], close } = await loadModules<[
    { default: Component<{ open: boolean; onClose: () => void }> },
    { KeepPageContext: Context<((holder: string, open: boolean) => void) | null>; ToolbarSlotContext: Context<HTMLElement | null> },
  ]>('/src/components/feed/paper-overlay.tsx', '/src/context/contexts.ts');
  return { PaperOverlay: overlay.default, KeepPageContext: contexts.KeepPageContext, ToolbarSlotContext: contexts.ToolbarSlotContext, close };
}

export async function loadDesktopSidebar() {
  const { modules: [sidebar, contexts, feeds, menu, navigation], close } = await loadModules<[
    { default: Component<{ onOpenSearch?: () => void }> },
    Record<'AuthContext' | 'FeedContext' | 'ThemeContext', Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>('/src/components/layout/desktop-sidebar.tsx', '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { Sidebar: sidebar.default, contexts, ...feeds, DesktopPageMenu: menu.default, ...navigation, close };
}

export async function loadDesktopPageMenu() {
  const { modules: [menu, navigation, rows, desktop, items], close } = await loadModules<[
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
    { PaperListRow: Component<{ paper: Partial<Paper>; onOpen: () => void; children?: ReactNode }> },
    typeof import('../../src/context/desktop-menu-context.ts'),
    { ContextMenuItem: Component<{ onClick: () => void; children?: ReactNode }> },
  ]>('/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts', '/src/components/lists/list-row.tsx',
    '/src/context/desktop-menu-context.ts', '/src/components/ui/context-menu.tsx');
  return { DesktopPageMenu: menu.default, ...navigation, ...rows, useDesktopMenu: desktop.useDesktopMenu, ContextMenuItem: items.ContextMenuItem, close };
}

export async function loadMenus() {
  type Part = Component<{ children?: ReactNode }>;
  type Item = Component<{ 'aria-keyshortcuts'?: string; onClick: () => void; children?: ReactNode }>;
  const { modules: [context, dropdown], close } = await loadModules<[
    { ContextMenu: Part; ContextMenuTrigger: Part; ContextMenuContent: Part; ContextMenuItem: Item },
    { DropdownMenu: Part; DropdownMenuTrigger: Part; DropdownMenuContent: Part; DropdownMenuItem: Item },
  ]>('/src/components/ui/context-menu.tsx', '/src/components/ui/dropdown-menu.tsx');
  return { ...context, ...dropdown, close };
}

export async function loadRelatedPapersSheet() {
  const { modules: [sheet, contexts, firebase, menu, navigation, card], close } = await loadModules<[
    { default: Component<{
      paper: Paper; onClose: () => void; onSelectPaper: (paper: Paper, origin?: HTMLElement | null) => void;
      pointerOpen?: boolean; returnFocus?: RefObject<HTMLButtonElement | null>;
      detail?: (covered: boolean, instant: boolean, graphOpen: boolean) => ReactNode; detailOpen?: boolean;
    }> },
    Record<'LanguageContext' | 'AnalyticsContext' | 'ShellReaderContext' | 'TitlebarSlotContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
    { default: Component<{
      open: boolean; covered: boolean; instant: boolean; returnFocus: RefObject<HTMLElement | null>;
      onClose: () => void; onClosed: () => void; children?: ReactNode;
    }> },
  ]>('/src/components/feed/related-papers-sheet.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts', '/src/components/feed/related-card-layer.tsx');
  return { Sheet: sheet.default, RelatedCardLayer: card.default, contexts, auth: firebase.auth, DesktopPageMenu: menu.default, ...navigation, close };
}

/** The Mac shell's pages and the layers a page keeps open, with the stylesheets that stack and move them. */
export async function loadShellLayers() {
  const { modules: [pages, page, overlay, sheet, card, navigation, routes, contexts, firebase, ...styles], close } = await loadModules<[
    { default: Component<{ route: string; kept: string[]; keep: import('../../src/hooks/use-kept-routes.ts').KeepRoute; custom: unknown; children?: ReactNode }> },
    { default: Component<{ children?: ReactNode }> },
    { default: Component<{ open: boolean; onClose: () => void; children?: ReactNode }> },
    { default: Awaited<ReturnType<typeof loadRelatedPapersSheet>>['Sheet'] },
    { default: Awaited<ReturnType<typeof loadRelatedPapersSheet>>['RelatedCardLayer'] },
    { PageTransitionCustomProvider: Context<{ direction: number; lateral: boolean; historyDirection: number; exploration: boolean }>['Provider'] },
    typeof import('../../src/hooks/use-kept-routes.ts'),
    Record<'LanguageContext' | 'AnalyticsContext' | 'TitlebarSlotContext' | 'ToolbarSlotContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
    ...Array<{ default: string }>,
  ]>('/src/components/layout/route-pages.tsx', '/src/components/layout/page-transition.tsx', '/src/components/feed/paper-overlay.tsx',
    '/src/components/feed/related-papers-sheet.tsx', '/src/components/feed/related-card-layer.tsx', '/src/hooks/use-page-transition-custom.ts',
    '/src/hooks/use-kept-routes.ts', '/src/context/contexts.ts', '/src/services/firebase.ts',
    '/src/styles/variables.css?inline', '/src/components/feed/paper-overlay.css?inline', '/src/components/feed/desktop-feed.css?inline',
    '/src/components/layout/page-transition.css?inline');
  return {
    RoutePages: pages.default, PageTransition: page.default, PaperOverlay: overlay.default, Sheet: sheet.default, RelatedCardLayer: card.default,
    ...navigation, ...routes, contexts, auth: firebase.auth, styles: styles.map(style => style.default), close,
  };
}

const SAVE_STORES_STUB = fileURLToPath(new URL('./quick-save-stores-stub.ts', import.meta.url)).replaceAll('\\', '/');

type UseQuickSave = (pickList: (paper: Paper) => void, surface: string) =>
  (paper: Paper, surface?: string, destination?: { uid: string; listId: string; listName: string }) => Promise<void>;

export async function loadSaveToListModal() {
  const app = await startAppModules({ aliases: [{ find: /^(?:\.\.\/){1,2}services\/(?:saved-paper-store|paper-list-membership)\.ts$/, replacement: SAVE_STORES_STUB }] });
  const { modules: [picker, contexts, warmup, device, firebase, stores, quickSave, caches], close } = await loadModulesFrom<[
    { default: Component<{ paper: Pick<Paper, 'id' | 'title'>; onClose: () => void; notesOnly?: boolean }> },
    Record<'AuthContext' | 'FeedContext' | 'LanguageContext' | 'AnalyticsContext', Context<unknown>>,
    typeof import('../../src/services/account-warmup.ts'),
    typeof import('../../src/utils/user-scoped-storage.ts'),
    import('./firebase-stub.ts').FirebaseStub,
    typeof import('./quick-save-stores-stub.ts'),
    { default: UseQuickSave },
    typeof import('../../src/utils/profile-session-caches.ts'),
  ]>(app, '/src/components/lists/save-to-list-modal.tsx', '/src/context/contexts.ts', '/src/services/account-warmup.ts',
    '/src/utils/user-scoped-storage.ts', '/src/services/firebase.ts', SAVE_STORES_STUB, '/src/hooks/use-quick-save.ts', '/src/utils/profile-session-caches.ts');
  return { Picker: picker.default, useQuickSave: quickSave.default, contexts, warmup, device, auth: firebase.auth, saveStores: stores.saveStores, caches, close };
}

export async function loadPassageHandles() {
  const { modules: [handles], close } = await loadModules<[{
    PassageHandles: Component<{
      root: HTMLElement; acrossPassages: boolean; range: () => Range;
      onMove: (range: Range) => void; onEnd: (range: Range | null) => void; onCancel: () => void;
    }>;
  }]>('/src/components/pdf/passage-handles.tsx');
  return { ...handles, close };
}

export async function loadPaperReader() {
  const { modules: [reader, contexts, firebase, menu, navigation, agent, feeds, parts], close } = await loadModules<[
    { default: Component<{ paper: Partial<Paper>; card?: { paper: Paper; menu: { snapshot: () => { about: ReactNode; links: ReactNode; shareUrl: string }; subscribe: () => () => void } }; embedded?: boolean; onClose: () => void }> },
    Record<'AuthContext' | 'AnalyticsContext' | 'FeedContext' | 'LanguageContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
    { default: Component<{ children?: ReactNode }> }, typeof import('../../src/context/desktop-navigation-context.ts'),
    { AgentSessionContext: Context<unknown> }, { CustomFeedsContext: Context<unknown> },
    { AgentPanel: { preload: () => Promise<unknown> } },
  ]>('/src/components/reader/paper-reader.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
    '/src/context/agent-session-context.ts', '/src/context/custom-feeds-context.ts', '/src/components/pdf/desktop-reader-parts.ts');
  return { Reader: reader.default, ...contexts, ...agent, ...feeds, DesktopPageMenu: menu.default, ...navigation,
    firebase, AgentPanel: parts.AgentPanel, close };
}

export async function loadReaderInstitutions() {
  const { modules: [hook, service], close } = await loadModules<[{
    useReaderInstitutions: <T extends Partial<Paper>>(paper: T, enabled?: boolean) => { paper: T; settled: boolean; identified: boolean };
  }, {
    enrichPapersBatch: (ids: string[]) => Promise<Record<string, Partial<Paper>>>;
  }]>('/src/hooks/use-reader-institutions.ts', '/src/services/open-alex-service.ts');
  return { ...hook, enrichPapersBatch: service.enrichPapersBatch, close };
}

export async function loadBylineImages() {
  const { modules: [hook, byline, portraits], close } = await loadModules<[
    typeof import('../../src/hooks/use-byline-images.ts'),
    { PaperByline: Component<{ paper: Paper }> },
    typeof import('../../src/services/author-portrait-service.ts'),
  ]>('/src/hooks/use-byline-images.ts', '/src/components/pdf/paper-byline.tsx', '/src/services/author-portrait-service.ts');
  return { ...hook, ...byline, warmAuthorPortraits: portraits.warmAuthorPortraits, close };
}

export async function loadAgentModelMenu() {
  type AgentStatus = import('../../src/models/agent-bridge.ts').AgentStatus;
  const { modules: [menu], close } = await loadModules<[{
    AgentModelMenu: Component<{
      enabled: AgentStatus[]; current: AgentStatus['id'] | null; pickedModels: Partial<Record<AgentStatus['id'], string>>;
      label: string; disabled: boolean; title: string; onChoose: (agent: AgentStatus['id'], model: string) => void;
    }>;
  }]>('/src/components/agent/agent-model-menu.tsx');
  return { ...menu, close };
}

export async function loadAgentTitleField() {
  const { modules: [field], close } = await loadModules<[{
    default: Component<{
      value: string; label: string; maxLength: number; onSave: (next: string) => Promise<void>;
      editing?: boolean; onEditingChange?: (editing: boolean, keyboard: boolean) => void;
    }>;
  }]>('/src/components/agent/agent-title-field.tsx');
  return { TitleField: field.default, close };
}

/** What a finished version of the paper asks in the chat when its answer ends, and the change it confirms once added (`ReaderVersionCard`). */
export async function loadReaderVersionCard() {
  const { modules: [card], close } = await loadModules<[{
    default: Component<{
      offer: import('../../src/services/agent-session.ts').ReaderOffer | null;
      change?: Pick<import('../../src/services/agent-session.ts').ReaderChange, 'changeId' | 'title' | 'kind' | 'author' | 'status' | 'canUndo' | 'reason' | 'includesEarlierEdits' | 'error' | 'pdfOnly' | 'unplacedHighlights' | 'inChat'>
        & Partial<Pick<import('../../src/services/agent-session.ts').ReaderChange, 'replyId' | 'canReveal'>> | null;
      onAnswer: (replyId: string, choice: 'reader' | 'chat', withPointer?: boolean) => void;
      onCancel?: (replyId: string) => void;
      waiting?: boolean;
      onAskAgent?: (replyId: string) => void;
      askUnavailable?: string | null;
      onLeave: () => void;
      onGoTo?: (changeId: string, withPointer: boolean) => void;
      onUndo?: (changeId: string, withPointer: boolean) => void;
    }>;
  }]>('/src/components/agent/reader-version-card.tsx');
  return { Card: card.default, close };
}

/** The Projects window, handed a session the test fakes. */
export async function loadAgentProjectsWindow() {
  const { modules: [projects, settings, session, contexts, menu, navigation], close } = await loadModules<[{
    default: Component<{
      session: import('../../src/context/agent-session-context.ts').AgentSessionValue;
      locale: string; finalFocus: { current: HTMLElement | null }; onClosed: () => void;
      initialProjectId?: string; onLeaveTo?: (path: string, state?: Record<string, unknown>) => void;
    }>;
  }, { default: Component<object> }, typeof import('../../src/context/agent-session-context.ts'),
  Record<'AuthContext' | 'LanguageContext', Context<unknown>>,
  { default: Component<{ children?: ReactNode }> }, typeof import('../../src/context/desktop-navigation-context.ts')]>(
    '/src/components/agent/agent-projects-window.tsx', '/src/components/settings/agents-settings-page.tsx',
    '/src/context/agent-session-context.ts', '/src/context/contexts.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts',
  );
  return { ProjectsWindow: projects.default, AgentsSettingsPage: settings.default, AgentSessionContext: session.AgentSessionContext,
    ...contexts, DesktopPageMenu: menu.default, ...navigation, close };
}

/** The agent's panel beside a paper, handed a session the test fakes, and the contexts it reads. */
export async function loadAgentPanel() {
  const { modules: [panel, contexts, feeds, language, customFeeds], close } = await loadModules<[
    { default: Component<{
      id: string; open: boolean; instant: boolean; arrive: boolean;
      session: import('../../src/context/agent-session-context.ts').AgentSessionValue;
      paper: Paper; doc: import('../../src/utils/full-text.ts').FullText | null; abstractShown: boolean;
      onClose: () => void; onLeaveTo: () => void; onOpenCard: () => void; onMoved?: () => void; uncovered?: number; readerVisible?: boolean;
    }> },
    Record<'AuthContext' | 'FeedContext', Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
    { LanguageProvider: Component<{ children?: ReactNode }> },
    Pick<typeof import('../../src/utils/custom-feeds.ts'), 'CustomFeedError'>,
  ]>('/src/components/agent/agent-panel.tsx', '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts', '/src/context/language-context.tsx', '/src/utils/custom-feeds.ts');
  // The panel tells a feed error by its class: one made by the test must be the panel's own.
  return { Panel: panel.default, ...contexts, ...feeds, LanguageProvider: language.LanguageProvider, CustomFeedError: customFeeds.CustomFeedError, close };
}

/** The reader's link out to another page of the app (`ReaderLink`). */
export async function loadReaderLink() {
  const { modules: [link, readerClose], close } = await loadModules<[
    { ReaderLink: Component<{ href: string; children?: ReactNode }> },
    typeof import('../../src/context/reader-close-context.ts'),
  ]>('/src/components/pdf/reader-link.tsx', '/src/context/reader-close-context.ts');
  return { ReaderLink: link.ReaderLink, ReaderCloseContext: readerClose.ReaderCloseContext, close };
}

export async function loadListsPage({ controlSaves = false } = {}) {
  const app = await startAppModules({ aliases: controlSaves
    ? [{ find: /^(?:\.\.\/){1,2}services\/(?:saved-paper-store|paper-list-membership)\.ts$/, replacement: SAVE_STORES_STUB }] : [] });
  const { modules: [page, contexts, library, caches, stores, quickSave, notices, menu, navigation], close } = await loadModulesFrom<[
    { default: Component<{ visits?: import('../../src/utils/session-cache.ts').SessionCache<unknown>;
      onOpenPdf: () => void; onEditPaper: (paper: Paper, finalFocus?: (overlay: HTMLElement | null) => HTMLElement | boolean, organize?: boolean) => void }> },
    Record<'AuthContext' | 'FeedContext' | 'LanguageContext' | 'AnalyticsContext' | 'FollowingContext' | 'SimilarFeedContext', Context<unknown>>,
    { LibraryIndex: Component<Record<string, unknown>> },
    typeof import('../../src/utils/profile-session-caches.ts'),
    typeof import('./quick-save-stores-stub.ts'),
    { default: UseQuickSave },
    typeof import('../../src/components/ui/toast.ts'),
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>(app, '/src/components/lists/lists-page.tsx', '/src/context/contexts.ts', '/src/components/lists/mac-library.tsx',
    '/src/utils/profile-session-caches.ts', SAVE_STORES_STUB, '/src/hooks/use-quick-save.ts', '/src/components/ui/toast.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { ListsPage: page.default, contexts, LibraryIndex: library.LibraryIndex, close, firebase: app.firebase,
    DesktopPageMenu: menu.default, ...navigation,
    caches, saveStores: stores.saveStores, useQuickSave: quickSave.default, forgetAccountToasts: notices.forgetAccountToasts };
}

export async function loadPublicListPage() {
  const { modules: [page, contexts, rest, notices, menu, navigation], close } = await loadModules<[
    { default: Component<{ shareId: string }> },
    Record<'AuthContext' | 'LanguageContext' | 'AnalyticsContext', Context<unknown>>,
    typeof import('../../src/services/firestore-rest-client.ts'),
    typeof import('../../src/components/ui/toast.ts'),
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>('/src/components/lists/public-list-page.tsx', '/src/context/contexts.ts',
    '/src/services/firestore-rest-client.ts', '/src/components/ui/toast.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { PublicListPage: page.default, ...contexts, firestoreRest: rest.firestoreRest, forgetAccountToasts: notices.forgetAccountToasts,
    DesktopPageMenu: menu.default, ...navigation, close };
}

/** A list row's authors (`ListRowAuthors`), which unfold into every name. */
export async function loadListRowAuthors() {
  const { modules: [row], close } = await loadModules<[
    { ListRowAuthors: Component<{ paper: Partial<Paper>; byline?: boolean }> },
  ]>('/src/components/lists/list-row.tsx');
  return { ListRowAuthors: row.ListRowAuthors, close };
}

/** "About this paper"'s institutions with their Follow controls, and the contexts they read. */
export async function loadAboutFollows() {
  const { modules: [follows, contexts], close } = await loadModules<[
    { AboutFollows: Component<{ paper: Pick<Paper, 'id' | 'title' | 'institutions'>; onAuthRequired: () => void; onOpen: () => void }> },
    Record<'AuthContext' | 'FollowingContext', Context<unknown>>,
  ]>('/src/components/feed/about-follows.tsx', '/src/context/contexts.ts');
  return { AboutFollows: follows.AboutFollows, ...contexts, close };
}

/** A paper card, and the contexts a test renders it in. */
export async function loadPaperCard() {
  const { modules: [card, contexts, language, menu, navigation, caches, notices, firebase], close } = await loadModules<[
    { default: Component<{ paper: Paper; analyticsSurface: string; titleAs?: 'h1' | 'h2'; isLiked?: boolean; isSaved?: boolean; isRead?: boolean; marksUnknown?: boolean;
      publicMode?: boolean; onAuthRequired?: (reason: string) => void; onOpenPdf?: (paper: Paper) => void;
      onLike?: (paper: Paper, surface?: string, options?: import('../../src/context/write-mark.ts').MarkWriteOptions) => void | Promise<void>;
      onSaveToList?: (paper: Paper) => void; onPickList?: (paper: Paper) => void }> },
    Record<'AuthContext' | 'FeedContext' | 'FollowingContext' | 'AnalyticsContext' | 'SimilarFeedContext', Context<unknown>>,
    { LanguageProvider: Component<{ children?: ReactNode }> },
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
    typeof import('../../src/utils/profile-session-caches.ts'),
    typeof import('../../src/components/ui/toast.ts'),
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/components/feed/paper-card.tsx', '/src/context/contexts.ts', '/src/context/language-context.tsx',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts', '/src/utils/profile-session-caches.ts',
    '/src/components/ui/toast.ts', '/src/services/firebase.ts');
  return { PaperCard: card.default, ...contexts, LanguageProvider: language.LanguageProvider, DesktopPageMenu: menu.default, ...navigation,
    caches, forgetAccountToasts: notices.forgetAccountToasts, auth: firebase.auth, close };
}

/** The foot of an Explorer list while it has more pages, and the rows its first page is waited for with. */
export async function loadExplorerListFoot() {
  const { modules: [foot], close } = await loadModules<[
    {
      ExplorerListFoot: Component<{ list: 'papers' | 'authors'; loading: boolean; ref: Ref<HTMLDivElement> }>;
      ExplorerSkeletonRows: Component<{ opening?: boolean; leaving?: boolean; count?: number }>;
    },
  ]>('/src/components/explorer/explorer-list-skeleton.tsx');
  return { ...foot, close };
}

/**
 * A card's Save handler (`use-quick-save.ts`), the contexts it reads, and the
 * stores its writes go through, which wait for the test (`saveStores`).
 */
export async function loadQuickSave() {
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/services\/(?:saved-paper-store|paper-list-membership)\.ts$/, replacement: SAVE_STORES_STUB }] });
  const { modules: [quickSave, contexts, firebase, stores, notices], close } = await loadModulesFrom<[
    {
      default: UseQuickSave;
      useRequestedSave: (uid: string | undefined, paperId: string | null | undefined) => boolean | undefined;
    },
    Record<'AuthContext' | 'FeedContext' | 'LanguageContext' | 'AnalyticsContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
    typeof import('./quick-save-stores-stub.ts'),
    typeof import('../../src/components/ui/toast.ts'),
  ]>(app, '/src/hooks/use-quick-save.ts', '/src/context/contexts.ts', '/src/services/firebase.ts', SAVE_STORES_STUB, '/src/components/ui/toast.ts');
  return { useQuickSave: quickSave.default, useRequestedSave: quickSave.useRequestedSave, ...contexts, auth: firebase.auth,
    saveStores: stores.saveStores, forgetAccountToasts: notices.forgetAccountToasts,
    trackModalOverlay: notices.trackModalOverlay, listenForToastEscape: notices.listenForToastEscape, close };
}

/** Custom-feed startup and account lifetime, with controlled Firestore answers. */
export async function loadCustomFeedsProvider() {
  const stub = fileURLToPath(new URL('./custom-feeds-store-stub.ts', import.meta.url));
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/services\/custom-feeds-store\.ts$/, replacement: stub }] });
  const { modules: [provider, contexts, feeds, store, storage], close } = await loadModulesFrom<[
    { CustomFeedsProvider: Component<{ children?: ReactNode }> },
    Record<'AuthContext' | 'AnalyticsContext', Context<unknown>>,
    { CustomFeedsContext: Context<import('../../src/context/custom-feeds-context.ts').CustomFeedsValue | null> },
    typeof import('./custom-feeds-store-stub.ts'),
    typeof import('../../src/utils/user-scoped-storage.ts'),
  ]>(app, '/src/context/custom-feeds-provider.tsx', '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts', stub, '/src/utils/user-scoped-storage.ts');
  return { ...provider, ...contexts, ...feeds, store, storage, firebase: await app.firebase(), close };
}

/** What the desktop app reads as it opens, with the real corpus client and page caches. */
export async function loadDesktopStartupReads() {
  const { modules: [hook, contexts, feeds, pages, firebase], close } = await loadModules<[
    { useDesktopStartupReads: () => void },
    Record<'AuthContext' | 'FeedContext', Context<unknown>>,
    { CustomFeedsContext: Context<unknown> },
    {
      forgetCustomFeedPages: () => void;
      feedPagesKey: (uid: string, feed: import('../../src/utils/custom-feeds.ts').CustomFeed) => string;
      customFeedPagesCache: { get: (key: string) => { papers: Array<{ id: string }> } | undefined };
    },
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/hooks/use-desktop-startup-reads.ts', '/src/context/contexts.ts', '/src/context/custom-feeds-context.ts',
    '/src/utils/custom-feed-pages.ts', '/src/services/firebase.ts');
  return { ...hook, ...contexts, ...feeds, pages, auth: firebase.auth, close };
}

/** The feed provider with its real corpus client, for deferred-source and account races. */
export async function loadFeedProvider() {
  const { modules: [feed, contexts, firebase], close } = await loadModules<[
    {
      FeedProvider: Component<{ feedRouteActive: boolean; children?: ReactNode }>;
      useFeed: () => {
        papers: Paper[];
        loading: boolean;
        loadPapers: (reset: boolean) => Promise<void>;
        reportVisiblePaper: (id: string) => void;
        desktopNotes: import('../../src/services/desktop-paper-notes.ts').DesktopNotes;
        savedMarksPending: boolean;
        interactionProfileLoaded: boolean;
        ensureReadLater: () => Promise<void>;
        readLaterStatus: 'idle' | 'loading' | 'ready' | 'failed';
        personalLibrary: Record<string, import('../../src/context/library-entry.ts').LibraryEntry>;
      };
    },
    Record<'AuthContext' | 'FollowingContext' | 'AnalyticsContext', Context<unknown>>,
    import('./firebase-stub.ts').FirebaseStub,
  ]>('/src/context/feed-context.tsx', '/src/context/contexts.ts', '/src/services/firebase.ts');
  return { ...feed, contexts, firebase, close };
}

/** The shared institution image cache, reader byline and existing entity lookup owner. */
export async function loadInstitutionImages() {
  const { modules: [images, entities, byline, hook], close } = await loadModules<[
    typeof import('../../src/services/institution-image-service.ts'),
    {
      getEntityById: (type: 'institution', id: string) => Promise<import('../../src/services/adapters/open-alex-types.ts').OpenAlexInstitution | null>;
      peekEntity: (type: 'institution', id: string) => import('../../src/services/adapters/open-alex-types.ts').OpenAlexInstitution | null;
    },
    { PaperByline: Component<{ paper: Paper }> },
    typeof import('../../src/hooks/use-institution-image.ts'),
  ]>('/src/services/institution-image-service.ts', '/src/services/open-alex-service.ts', '/src/components/pdf/paper-byline.tsx', '/src/hooks/use-institution-image.ts');
  return { ...images, ...entities, ...byline, ...hook, close };
}

/** The reader institution preview and the account contexts its Follow control reads. */
export async function loadReaderInstitution() {
  const { modules: [institution, contexts], close } = await loadModules<[
    { ReaderInstitution: Component<{ institution: { id: string; displayName: string }; loadLogo: boolean }> },
    Record<'AuthContext' | 'FollowingContext', Context<unknown>>,
  ]>('/src/components/pdf/reader-institution.tsx', '/src/context/contexts.ts');
  return { ...institution, ...contexts, close };
}

export async function loadAuthorPortraits() {
  const { modules: [service, hook, byline], close } = await loadModules<[
    typeof import('../../src/services/author-portrait-service.ts'),
    typeof import('../../src/hooks/use-author-portrait.ts'),
    { PaperByline: Component<{ paper: Paper }> },
  ]>('/src/services/author-portrait-service.ts', '/src/hooks/use-author-portrait.ts', '/src/components/pdf/paper-byline.tsx');
  return { ...service, ...hook, ...byline, close };
}

/** The print fallback with every PDF figure drawn as one blank page. */
export async function loadReaderPrint() {
  const stub = fileURLToPath(new URL('./print-pdf-stub.ts', import.meta.url));
  const app = await startAppModules({ aliases: [{ find: /^pdfjs-dist\/legacy\/build\/pdf\.min\.mjs$/, replacement: stub }] });
  const { modules: [print, pdf], close } = await loadModulesFrom<[
    typeof import('../../src/services/reader-print.ts'),
    typeof import('./print-pdf-stub.ts'),
  ]>(app, '/src/services/reader-print.ts', stub);
  return { ...print, opened: pdf.opened, close };
}

/** The figure preview with PDF.js loading and drawing controlled by the test. */
export async function loadFigurePdfPage() {
  const stub = fileURLToPath(new URL('./figure-pdf-stub.ts', import.meta.url));
  const app = await startAppModules({ aliases: [{ find: /^pdfjs-dist\/legacy\/build\/pdf\.min\.mjs$/, replacement: stub }] });
  const { modules: [page, pdf], close } = await loadModulesFrom<[
    { default: Component<{ sourceUrl: string; caption: string; label: string; width?: number; height?: number; localAsset?: boolean; onRecovered?: () => void }> },
    typeof import('./figure-pdf-stub.ts'),
  ]>(app, '/src/components/pdf/figure-pdf-page.tsx', stub);
  async function loadArticle() {
    const { modules: [article, contexts] } = await loadModulesFrom<[
      { default: Component<{ doc: import('../../src/utils/full-text.ts').FullText; paper: Paper }> },
      Record<'LanguageContext', Context<unknown>>,
    ]>(app, '/src/components/pdf/full-text-article.tsx', '/src/context/contexts.ts');
    return { Article: article.default, ...contexts };
  }
  return { Page: page.default, pdf, loadArticle, close };
}

/**
 * The Mac app's LaTeX editor (`latex-editor-pane.tsx`) and the service it calls, with the reader's
 * highlight sync PDFViewer gives it, from one module runner.
 */
export async function loadLatexEditorPane() {
  // The pane tests use marker bytes to identify builds. A warm PDF.js import
  // can reject them and show a second retry button during a publication retry.
  const app = await startAppModules({ aliases: [pdfPagesAlias] });
  const { modules: [pane, service, sync, snapshots, overleaf], close } = await loadModulesFrom<[
    { default: Component<{
      scope: { uid: string; paperKey: string }; arxivId?: string; title: string; hidden: boolean; instant?: boolean; reviewHighlights?: boolean;
      agent: { id: string; open: boolean; instant: boolean; onToggle: (withPointer: boolean) => void } | null;
      readerAnnotations?: import('../../src/models/latex-editor.ts').EditorReaderAnnotationSnapshot | null;
      readerAnnotationsStatus?: import('../../src/models/latex-editor.ts').ReaderAnnotationsAvailability;
      readerAnnotationsProblem?: import('../../src/services/user-highlight-service.ts').HighlightReadProblem | null;
      readerAnnotationSync: import('../../src/hooks/use-editor-reader-annotations.ts').EditorReaderAnnotationSync;
      readerAnnotationsReconnect?: () => void;
    }> },
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
    typeof import('../../src/hooks/use-editor-reader-annotations.ts'),
    typeof import('../../src/services/editor-reader-annotations.ts'),
    typeof import('../../src/services/overleaf-account.ts'),
  ]>(app, '/src/components/editor/latex-editor-pane.tsx', '/src/services/latex-editor.ts', '/src/hooks/use-editor-reader-annotations.ts', '/src/services/editor-reader-annotations.ts', '/src/services/overleaf-account.ts');
  return { Pane: pane.default, latexEditor: service.latexEditor, useEditorReaderAnnotations: sync.useEditorReaderAnnotations, editorReaderAnnotationSnapshot: snapshots.editorReaderAnnotationSnapshot, readOverleafAccount: overleaf.readOverleafAccount, close };
}

/** The editor's rail (`project-rail.tsx`), the session and language it reads and the service it calls. */
export async function loadProjectRail() {
  type Project = import('../../src/models/latex-editor.ts').EditorProject;
  const { modules: [rail, session, language, service, menu, navigation], close } = await loadModules<[
    { ProjectRail: Component<{
      scope: { uid: string; paperKey: string }; project: Project; open: string | null; unsaved: ReadonlySet<string>;
      onOpen: (file: Project['files'][number]) => void;
      agent: { id: string; open: boolean; instant: boolean; onToggle: (withPointer: boolean) => void } | null;
    }> },
    { AgentSessionContext: Context<import('../../src/context/agent-session-context.ts').AgentSessionValue | null> },
    { LanguageProvider: Component<{ children?: ReactNode }> },
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>('/src/components/editor/project-rail.tsx', '/src/context/agent-session-context.ts', '/src/context/language-context.tsx', '/src/services/latex-editor.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { ProjectRail: rail.ProjectRail, AgentSessionContext: session.AgentSessionContext, LanguageProvider: language.LanguageProvider, latexEditor: service.latexEditor,
    DesktopPageMenu: menu.default, ...navigation, close };
}

/** CodeMirror itself, so snapshot tests exercise selection and view lifetimes. */
export async function loadLatexSourceEditor() {
  type Handle = {
    receive: (path: string, text: string) => void; reload: (path: string, text: string) => void;
    selectionRange: () => { from: number; to: number } | null; goToLine: (line: number) => void; focus: () => void;
  };
  const { modules: [source], close } = await loadModules<[{ LatexSourceEditor: Component<{
    path: string; text: string; readOnly: boolean; onChange: (path: string, text: string) => void;
    onSave: () => void; onBuild: () => void; handle: Ref<Handle>;
  }> }]>('/src/components/editor/latex-source-editor.tsx');
  return { ...source, close };
}

/** The editor's preview column (`latex-preview.tsx`). */
export async function loadLatexPreview() {
  type View = 'pdf' | 'file' | 'log';
  type File = { path: string; state: 'loading' | 'unsupported' } | { path: string; state: 'image' | 'pdf'; url: string } | { path: string; state: 'failed'; message: string };
  const { modules: [preview], close } = await loadModules<[{ LatexPreview: Component<{
    view: View; onViewChange: (view: View) => void; building: boolean; file: File | null; errorsAt: () => void;
    shownFile?: Extract<File, { url: string }> | null;
    onFileReady?: (url: string) => void; onFileFailed?: (url: string, message: string) => void; onRetryFile?: () => void;
    build: { pdfUrl: string | null; success: boolean; log: string | null; errors: { message: string; path?: string; line?: number }[]; stale: boolean; sourceChanged?: boolean; buildId: string | null } | null;
    onOpenInReader?: (buildId: string, withPointer: boolean) => void; openingInReader?: boolean;
    restore?: { state: 'loading' } | { state: 'failed'; message: string; retry: () => void } | null;
  }> }]>('/src/components/editor/latex-preview.tsx');
  return { LatexPreview: preview.LatexPreview, close };
}

/** The editor's version history (`history-dialog.tsx`). */
export async function loadHistoryDialog() {
  type History = import('../../src/models/latex-editor.ts').EditorHistory;
  const { modules: [dialog], close } = await loadModules<[{ HistoryDialog: Component<{
    open: boolean; instant?: boolean; onOpenChange: (open: boolean, byPointer: boolean) => void; load: () => Promise<History>;
    restore: (version: History['versions'][number]) => Promise<void>; blocked: string | null;
  }> }]>('/src/components/editor/history-dialog.tsx');
  return { HistoryDialog: dialog.HistoryDialog, close };
}

/** The reader's own version of a paper (`use-edited-version.ts`) and the service it calls, from one module runner. */
export async function loadEditedVersion() {
  const { modules: [hook, service, pdfs], close } = await loadModules<[
    { useEditedVersion: typeof import('../../src/components/editor/use-edited-version.ts').useEditedVersion },
    { latexEditor: typeof import('../../src/services/latex-editor.ts').latexEditor },
    typeof import('../../src/services/reader-latex-sync.ts'),
  ]>('/src/components/editor/use-edited-version.ts', '/src/services/latex-editor.ts', '/src/services/reader-latex-sync.ts');
  return { useEditedVersion: hook.useEditedVersion, latexEditor: service.latexEditor, prepareReaderPdf: pdfs.prepareReaderPdf, close };
}

/** The Editor page and the sidebar's Editor group, over a library the test fills (editor-library-stub.ts). */
export async function loadEditorProjects() {
  const stub = fileURLToPath(new URL('./editor-library-stub.ts', import.meta.url));
  const app = await startAppModules({ aliases: [{ find: /^(?:.*\/)?services\/editor-library\.ts$/, replacement: stub }] });
  const { modules: [page, group, contexts, library, service, menu, navigation], close } = await loadModulesFrom<[
    { default: Component<{ onOpenEditor: (paper: Paper) => void }> },
    { EditorSidebarGroup: Component<{ uid: string; active: boolean; onOpenEditor: (paper: Paper) => void }> },
    Record<'AuthContext' | 'LanguageContext', Context<unknown>>,
    typeof import('./editor-library-stub.ts'),
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
    { default: Component<{ children?: ReactNode }> },
    typeof import('../../src/context/desktop-navigation-context.ts'),
  ]>(app, '/src/components/editor-projects/editor-projects-page.tsx', '/src/components/editor-projects/editor-sidebar-group.tsx', '/src/context/contexts.ts', stub, '/src/services/latex-editor.ts',
    '/src/components/layout/desktop-page-menu.tsx', '/src/context/desktop-navigation-context.ts');
  return { Page: page.default, Group: group.EditorSidebarGroup, contexts, library, latexEditor: service.latexEditor, DesktopPageMenu: menu.default, ...navigation, close };
}

/** The bar's word on the reader's highlights (`reader-placement-ui.tsx`). */
export async function loadPlacementIndicator() {
  const { modules: [ui], close } = await loadModules<[
    { PlacementIndicator: Component<{
      summary: import('../../src/components/editor/reader-placement.ts').PlacementSummary | null;
      trying?: boolean; still?: boolean; onOpen: (byPointer: boolean) => void; onRetry: () => void;
    }> },
  ]>('/src/components/editor/reader-placement-ui.tsx');
  return { PlacementIndicator: ui.PlacementIndicator, close };
}

/** The Overleaf comment threads (`overleaf-comments.tsx`) and the service they call, from one module runner. */
export async function loadOverleafComments() {
  const { modules: [comments, service], close } = await loadModules<[
    { OverleafComments: Component<{ scope: { uid: string; paperKey: string }; readOnly: boolean }> },
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
  ]>('/src/components/editor/overleaf-comments.tsx', '/src/services/latex-editor.ts');
  return { OverleafComments: comments.OverleafComments, latexEditor: service.latexEditor, close };
}

/**
 * The Overleaf account in the Mac app: the editor's dialog (`overleaf-dialog.tsx`), the Settings
 * section (`overleaf-section.tsx`) and the read the app makes when it opens an account
 * (`overleaf-account.ts`), from one module runner, so they share the session's answer.
 */
export async function loadOverleafAccount() {
  const { modules: [dialog, section, account, service, caches], close } = await loadModules<[
    { OverleafDialog: Component<{
      open: boolean; onOpenChange: (open: boolean) => void; scope: { uid: string; paperKey: string };
      project: null; onProject: (project: unknown) => void;
    }> },
    { OverleafSection: Component<{ uid: string }> },
    typeof import('../../src/services/overleaf-account.ts'),
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
    typeof import('../../src/utils/profile-session-caches.ts'),
  ]>('/src/components/editor/overleaf-dialog.tsx', '/src/components/settings/overleaf-section.tsx', '/src/services/overleaf-account.ts', '/src/services/latex-editor.ts', '/src/utils/profile-session-caches.ts');
  return {
    OverleafDialog: dialog.OverleafDialog, OverleafSection: section.OverleafSection, readOverleafAccount: account.readOverleafAccount,
    signOutOfOverleaf: account.signOutOfOverleaf, latexEditor: service.latexEditor, forgetSettingsAnswers: caches.forgetSettingsAnswers, close,
  };
}

/** The editor's offer to rebuild a paper with the reader's agent (`reconstruct-action.tsx`) and its service, from one module runner. */
export async function loadReconstructAction() {
  type Source = {
    title: string; abstract?: string | null; doc: import('../../src/utils/full-text.ts').FullText | null | undefined; license?: string | null; textFailed: boolean;
    pdf?: { existingDoc?: import('../../src/components/editor/pdf-reconstruction.ts').PdfDocumentLike | null; pdfUrl?: string | null; sourceUrl?: string | null; pageCount?: number | null } | null;
    blocked: string | null; agentName: string; send: (prompt: string) => void; onRetryText: () => void; onReadPaper: () => void;
  };
  const { modules: [action, service], close } = await loadModules<[
    { ReconstructAction: Component<{ scope: { uid: string; paperKey: string }; source: Source; onPrepared: (result: unknown, notAsked: string | null) => void }> },
    { latexEditor: { setAccount: (uid: string | null) => Promise<void> } },
  ]>('/src/components/editor/reconstruct-action.tsx', '/src/services/latex-editor.ts');
  return { ReconstructAction: action.ReconstructAction, latexEditor: service.latexEditor, close };
}

/** The reader's own version of a paper (`edited-reader.tsx`). */
export async function loadEditedReader() {
  type Version = { buildId: string; builtAt: string | null; stale: boolean; newer: boolean; doc: import('../../src/utils/full-text.ts').FullText | null; sourceRevision: string | null };
  const { modules: [reader], close } = await loadModules<[{ default: Component<{
    version: Version | null; parked?: boolean; loading?: boolean; onShowNewest: (withPointer: boolean) => void;
    onShown?: (buildId: string) => void; annotationWarning?: import('../../src/components/editor/use-placement-notice.ts').HighlightsNotice | null; onOpenEditor?: (withPointer: boolean) => void;
    liveBuild?: import('../../src/services/editor-live-build.ts').EditorLiveBuildState | null;
    onUpdateReader?: (withPointer: boolean, signal: AbortSignal) => Promise<void>; editing?: boolean; updateKey?: string;
    returnFocus?: () => HTMLElement | null; pdfOnlySaid?: boolean; onPdfOnlySaid?: () => void;
    readerError?: { message: string; retrying: boolean; onRetry(withPointer: boolean): void; onDismiss(): void };
    offer?: { agent: string; kind: 'translation' | 'explanation' | 'rewrite'; status: 'asking' | 'adding' | 'failed'; inChat: boolean; label?: string; canCancel?: boolean; failure?: import('../../src/models/latex-editor.ts').EditorPublicationCode; restored?: boolean; onAdd(withPointer: boolean): void; onKeep(): void; onCancel?(): void; onShowChat(): void };
  }> }]>('/src/components/editor/edited-reader.tsx');
  return { EditedReader: reader.default, close };
}

/** A drawn PDF's zoom control (`pdf-zoom-controls.tsx`). */
export async function loadPdfZoomControls() {
  const { modules: [controls], close } = await loadModules<[{
    PdfZoomControls: Component<{ zoom: import('../../src/hooks/use-pdf-zoom.ts').PdfZoom; compact?: boolean; focusAfter?: () => HTMLElement | null }>;
  }]>('/src/components/pdf/pdf-zoom-controls.tsx');
  return { PdfZoomControls: controls.PdfZoomControls, close };
}

/** The PDF pages (`pdf-pages.tsx`) with each page's drawing and text layer controlled by the test (pdf-pages-stub.ts). */
export async function loadPdfPages() {
  const app = await startAppModules({ aliases: [pdfPagesAlias] });
  const { modules: [pages, pdf, worker], close } = await loadModulesFrom<[
    { default: Component<{
      src: string; title: string; onDrawn?: () => void; loading?: import('react').ReactNode; paused?: boolean;
      zoom?: import('../../src/hooks/use-pdf-zoom.ts').PdfZoom | null;
    }> },
    typeof import('./pdf-pages-stub.ts'),
    typeof import('../../src/components/pdf/pdf-worker.ts'),
  ]>(app, '/src/components/pdf/pdf-pages.tsx', pdfPagesStub, '/src/components/pdf/pdf-worker.ts');
  return { PdfPages: pages.default, preparePdfWorker: worker.preparePdfWorker, pdf, close };
}

export async function loadLiveEditorBuild() {
  const { modules: [hook, service], close } = await loadModules<[
    typeof import('../../src/components/editor/use-live-editor-build.ts'),
    typeof import('../../src/services/latex-editor.ts'),
  ]>('/src/components/editor/use-live-editor-build.ts', '/src/services/latex-editor.ts');
  return { ...hook, ...service, close };
}

export async function loadProjectFiles() {
  type Project = import('../../src/models/latex-editor.ts').EditorProject;
  const { modules: [files], close } = await loadModules<[{ ProjectFiles: Component<{
    scope: import('../../src/models/latex-editor.ts').EditorScope; project: Project; open: string | null; unsaved: ReadonlySet<string>;
    onOpen: (file: Project['files'][number]) => void;
  }> }]>('/src/components/editor/project-files.tsx');
  return { ProjectFiles: files.ProjectFiles, close };
}

export async function loadLatexPreviewPages() {
  const app = await startAppModules({ aliases: [pdfPagesAlias] });
  const { modules: [preview, pdf], close } = await loadModulesFrom<[
    Pick<Awaited<ReturnType<typeof loadLatexPreview>>, 'LatexPreview'>, typeof import('./pdf-pages-stub.ts'), unknown,
  ]>(app, '/src/components/editor/latex-preview.tsx', pdfPagesStub, '/src/components/pdf/pdf-pages.tsx');
  return { LatexPreview: preview.LatexPreview, pdf, close };
}

export async function loadEditorReaderAnnotations() {
  const { modules: [hook, service], close } = await loadModules<[
    typeof import('../../src/hooks/use-editor-reader-annotations.ts'),
    typeof import('../../src/services/latex-editor.ts'),
  ]>('/src/hooks/use-editor-reader-annotations.ts', '/src/services/latex-editor.ts');
  return { ...hook, ...service, close };
}

export async function loadReaderAnnotationUndo() {
  const stub = fileURLToPath(new URL('./reader-annotation-undo-stub.ts', import.meta.url));
  const app = await startAppModules({ aliases: [{ find: /^\.\.\/services\/user-highlight-service\.ts$/, replacement: stub }] });
  try {
    const hook = await app.load<typeof import('../../src/hooks/use-reader-annotation-undo.ts')>('/src/hooks/use-reader-annotation-undo.ts');
    const service = await app.load<typeof import('./reader-annotation-undo-stub.ts')>(stub);
    return { ...hook, ...service, close: app.close };
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function loadReaderChangeMessages() {
  const { modules: [hook, service], close } = await loadModules<[
    typeof import('../../src/components/pdf/use-reader-change-messages.ts'),
    typeof import('../../src/services/latex-editor.ts'),
  ]>('/src/components/pdf/use-reader-change-messages.ts', '/src/services/latex-editor.ts');
  return { ...hook, ...service, close };
}

export async function loadNotificationDialog() {
  const { modules: [dialog, sonner, contexts, notices], close } = await loadModules<[
    {
      Dialog: Component<{ open: boolean; onOpenChange: (open: boolean) => void; children?: ReactNode }>;
      DialogContent: Component<{ children?: ReactNode }>;
      DialogTitle: Component<{ children?: ReactNode }>;
    },
    { Toaster: Component<object> },
    { ThemeContext: Context<unknown> },
    typeof import('../../src/components/ui/toast.ts'),
  ]>('/src/components/ui/dialog.tsx', '/src/components/ui/sonner.tsx', '/src/context/contexts.ts', '/src/components/ui/toast.ts');
  return { ...dialog, ...sonner, ...contexts, ...notices, close };
}
