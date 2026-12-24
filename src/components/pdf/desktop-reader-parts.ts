import { lazyWithPreload } from '../../utils/lazy-preload.ts';

// The desktop shell and the Editor tab preload the same components that the reader mounts.
export const LatexEditorPane = lazyWithPreload(() => import('../editor/latex-editor-pane.tsx'));
export const AgentPanel = lazyWithPreload(() => import('../agent/agent-panel.tsx'));
export const EditedReader = lazyWithPreload(() => import('../editor/edited-reader.tsx'));
export const PdfPages = lazyWithPreload(() => import('./pdf-pages.tsx'));
