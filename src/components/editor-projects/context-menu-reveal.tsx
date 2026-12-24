import { FolderOpen } from '@phosphor-icons/react';
import type { EditorScope } from '../../models/latex-editor.ts';
import { desktopPlatform, showInFileManagerLabel } from '../../services/desktop.ts';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { revealEditorProject } from './use-editor-projects.ts';

export function ContextMenuReveal({ scope }: { scope: EditorScope }) {
  const shortcut = desktopPlatform() === 'macos' ? 'Shift+Meta+R' : 'Control+Shift+R';
  return (
    <ContextMenuItem aria-keyshortcuts={shortcut} onClick={() => revealEditorProject(scope)}>
      <FolderOpen size={15} />{showInFileManagerLabel()}
    </ContextMenuItem>
  );
}
