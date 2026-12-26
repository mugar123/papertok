import { FolderOpen } from '@phosphor-icons/react/dist/csr/FolderOpen';
import type { EditorScope } from '../../models/latex-editor.ts';
import { showInFileManagerLabel } from '../../services/desktop.ts';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { revealEditorProject } from './use-editor-projects.ts';

export function ContextMenuReveal({ scope }: { scope: EditorScope }) {
  return (
    <ContextMenuItem aria-keyshortcuts="Shift+Meta+R" onClick={() => revealEditorProject(scope)}>
      <FolderOpen size={15} />{showInFileManagerLabel()}
    </ContextMenuItem>
  );
}
