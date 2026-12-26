import { useMemo, useState, type KeyboardEvent } from 'react';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { File } from '@phosphor-icons/react/dist/csr/File';
import { FileImage } from '@phosphor-icons/react/dist/csr/FileImage';
import { FilePdf } from '@phosphor-icons/react/dist/csr/FilePdf';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { Folder } from '@phosphor-icons/react/dist/csr/Folder';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import type { EditorProject, EditorScope } from '../../models/latex-editor.ts';
import { ContextMenuReveal } from '../editor-projects/context-menu-reveal.tsx';
import { ContextMenuCopy, ContextMenuItem } from '../ui/context-menu.tsx';
import { ancestorFolders, projectTree, type ProjectTreeNode } from './project-tree.ts';

type ProjectFile = EditorProject['files'][number];

const ICONS = { text: FileText, image: FileImage, pdf: FilePdf, binary: File } as const;

function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Leave Tab and activation to the buttons. The arrows let a reader inspect
 * the file list without replacing the open document on each move. */
function navigateFiles(event: KeyboardEvent<HTMLElement>) {
  const { target, key } = event;
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !(target instanceof HTMLButtonElement) || !event.currentTarget.contains(target)) return;
  const expanded = target.getAttribute('aria-expanded');
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    event.preventDefault();
    if (expanded === (key === 'ArrowLeft' ? 'true' : 'false')) {
      target.click();
    } else if (key === 'ArrowLeft') {
      target.closest('.le-folder-fold')?.parentElement?.querySelector<HTMLButtonElement>(':scope > button')?.focus();
    } else if (expanded === 'true') {
      target.nextElementSibling?.querySelector<HTMLButtonElement>('button')?.focus();
    }
    return;
  }
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return;
  event.preventDefault();
  const visible = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button.le-file')].filter(row => !row.closest('[inert]'));
  const index = key === 'Home' ? 0 : key === 'End' ? visible.length - 1 : visible.indexOf(target) + (key === 'ArrowDown' ? 1 : -1);
  visible[index]?.focus();
}

/**
 * The project's files as nested lists of buttons. Folders are disclosure buttons, so the whole tree
 * works with Tab, Enter and Space and reads as lists to a screen reader. The open file is marked
 * `aria-current`; a file with unsaved edits says so in its name as well as by its dot.
 */
export function ProjectFiles({ scope, project, open, unsaved, onOpen }: {
  scope: EditorScope;
  project: EditorProject;
  open: string | null;
  unsaved: ReadonlySet<string>;
  onOpen: (file: ProjectFile) => void;
}) {
  const menu = useDesktopMenu();
  const tree = useMemo(() => projectTree(project.files.map(file => file.path)), [project.files]);
  const byPath = useMemo(() => new Map(project.files.map(file => [file.path, file])), [project.files]);
  // Folders start open down to the root file, so the first thing shown is the document itself.
  const [folders, setFolders] = useState(() => ({ selected: open, expanded: new Set(ancestorFolders(open ?? project.rootFile ?? '')), instant: true }));
  // Reveal a newly selected file once. Its ancestor can then be folded without closing the file.
  if (folders.selected !== open) {
    setFolders({ selected: open, expanded: new Set([...folders.expanded, ...ancestorFolders(open ?? '')]), instant: true });
  }
  const toggle = (path: string, button: HTMLElement, instant: boolean) => setFolders(current => {
    const next = new Set(current.expanded);
    if (next.has(path)) next.delete(path); else next.add(path);
    if (!next.has(path) && button.parentElement?.contains(document.activeElement)) button.focus({ preventScroll: true });
    return { ...current, expanded: next, instant };
  });

  // A nested list indents its rows' contents, not the rows, so every row spans the column and the
  // open file's yellow rule sits on the column's edge at any depth.
  const render = (nodes: ProjectTreeNode[], depth = 0) => (
    <ul className="le-files-list" style={depth ? { '--le-depth': depth } : undefined}>
      {nodes.map(node => {
        if (node.kind === 'folder') {
          const isOpen = folders.expanded.has(node.path);
          return (
            <li key={node.path} data-folder-instant={folders.instant || undefined}>
              <button
                type="button"
                className="le-file"
                aria-expanded={isOpen}
                title={node.path}
                onClick={event => toggle(node.path, event.currentTarget, event.detail === 0)}
                {...menu('Folder actions', trigger => <>
                  <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={event => {
                    trigger.focus({ preventScroll: true });
                    toggle(node.path, trigger, event.detail === 0);
                  }}><Folder size={15} />{isOpen ? 'Collapse folder' : 'Expand folder'}</ContextMenuItem>
                  <ContextMenuCopy value={node.name}>Copy folder name</ContextMenuCopy>
                  {depth > 0 && <ContextMenuCopy value={node.path} shortcut="Alt+Meta+C">Copy relative path</ContextMenuCopy>}
                  <ContextMenuReveal scope={scope} />
                </>)}
              >
                <CaretRight size={12} weight="bold" className="le-file-caret" aria-hidden="true" />
                <Folder size={15} aria-hidden="true" />
                <span className="le-file-name">{node.name}</span>
              </button>
              <div className="le-folder-fold" data-open={isOpen || undefined} inert={!isOpen}>
                <div className="le-folder-content">{render(node.children, depth + 1)}</div>
              </div>
            </li>
          );
        }
        const file = byPath.get(node.path);
        if (!file) return null;
        const Icon = ICONS[file.kind];
        const dirty = unsaved.has(file.path);
        const root = file.path === project.rootFile;
        return (
          <li key={node.path}>
            <button
              type="button"
              className="le-file"
              data-kind={file.kind}
              aria-current={open === file.path ? 'true' : undefined}
              title={`${file.path} (${sizeLabel(file.size)})`}
              onClick={() => onOpen(file)}
              {...menu('File actions', () => <>
                {file.path !== open && file.kind !== 'binary' && <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => onOpen(file)}><Icon size={15} />Open file</ContextMenuItem>}
                <ContextMenuCopy value={node.name}>Copy file name</ContextMenuCopy>
                {depth > 0 && <ContextMenuCopy value={file.path} shortcut="Alt+Meta+C">Copy relative path</ContextMenuCopy>}
                <ContextMenuReveal scope={scope} />
              </>)}
            >
              <span className="le-file-caret" aria-hidden="true" />
              <Icon size={15} aria-hidden="true" />
              <span className="le-file-name">{node.name}</span>
              {root && <span className="le-file-tag">main</span>}
              {dirty && <span className="le-file-dirty" aria-hidden="true" />}
              {dirty && <span className="visually-hidden">, unsaved changes</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <nav className="le-files" aria-label="Project files" onKeyDown={navigateFiles}>
      {render(tree)}
    </nav>
  );
}
