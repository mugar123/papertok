import { useRef } from 'react';
import { Link } from 'react-router-dom';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { PencilSimpleLine } from '@phosphor-icons/react/dist/csr/PencilSimpleLine';
import type { Paper } from '../../models/paper.ts';
import { useSidebarFold } from '../layout/use-sidebar-fold.ts';
import { editorPaperTitle, SIDEBAR_RECENT_LIMIT } from './editor-project-label.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { PaperCopyItems } from '../feed/paper-copy-items.tsx';
import { ContextMenuReveal } from './context-menu-reveal.tsx';
import { useEditorProjects } from './use-editor-projects.ts';
import './editor-sidebar-group.css';

/**
 * The sidebar's Editor place (desktop-sidebar.tsx): a link to the Editor page and, once the
 * account has edited papers, a fold under it with the most recent ones and View all. A paper
 * opens in the reader on its Editor tab. The fold paints from the library's cache, so it has
 * the papers on its first frame or nothing at all, never empty rows that fill in. Mounted
 * per account (`key`), so another account starts from its own fold.
 */
export function EditorSidebarGroup({ uid, active, onOpenEditor }: { uid: string; active: boolean; onOpenEditor: (paper: Paper) => void }) {
  const menu = useDesktopMenu();
  const { projects } = useEditorProjects(uid);
  const { open, disclosure: toggle, fold } = useSidebarFold(uid, 'Editor');
  const recent = projects.slice(0, SIDEBAR_RECENT_LIMIT);
  const folds = recent.length > 0;
  const editor = useRef<HTMLAnchorElement>(null);
  const disclosure = useRef<HTMLButtonElement>(null);
  const foldLabel = open ? 'Hide edited papers' : 'Show edited papers';
  const actions = menu('Editor actions', (_trigger, afterClose) => <>
    <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => editor.current?.click())}>
      <PencilSimpleLine size={15} />Open Editor
    </ContextMenuItem>
    {folds && <ContextMenuItem aria-keyshortcuts={open ? 'Meta+ArrowLeft' : 'Meta+ArrowRight'} onClick={() => afterClose(() => {
      disclosure.current?.focus({ preventScroll: true });
      disclosure.current?.click();
    })}>
      <CaretRight size={15} />{foldLabel}
    </ContextMenuItem>}
  </>);

  return (
    <li className="ds-place-group">
      <Link ref={editor} {...actions} to="/editor" className="ds-place" aria-current={active ? 'page' : undefined} draggable={false}>
        <PencilSimpleLine size={18} weight={active ? 'fill' : 'regular'} aria-hidden="true" />
        <span>Editor</span>
      </Link>
      {folds && (
        <>
          <button
            ref={disclosure}
            {...actions}
            type="button"
            className="ds-disclosure"
            aria-label={foldLabel}
            {...toggle}
          >
            <CaretRight size={12} weight="bold" aria-hidden="true" />
          </button>
          <div {...fold}>
            <ul className="esg-recent" aria-label="Recently edited">
              {recent.map(({ paperKey, paper }) => (
                <li key={paperKey}>
                  <button type="button" className="esg-paper" title={editorPaperTitle(paper)} onClick={() => onOpenEditor(paper)}
                    {...menu('Project actions', (trigger, afterClose) => (
                      <>
                        <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => trigger.click())}><PencilSimpleLine size={15} />Open in Editor</ContextMenuItem>
                        <ContextMenuReveal scope={{ uid, paperKey }} />
                        <PaperCopyItems paper={paper} />
                      </>
                    ))}>
                    {editorPaperTitle(paper)}
                  </button>
                </li>
              ))}
              <li>
                <Link {...actions} to="/editor" className="esg-paper esg-paper--all" draggable={false}>View all</Link>
              </li>
            </ul>
          </div>
        </>
      )}
    </li>
  );
}
