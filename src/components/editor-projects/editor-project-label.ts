import type { Paper } from '../../models/paper.ts';

/** How many edited papers the sidebar lists under Editor before View all. */
export const SIDEBAR_RECENT_LIMIT = 5;

/** A paper's line in the sidebar and the Editor page; a paper stored without a title says so. */
export function editorPaperTitle(paper: Pick<Paper, 'title'>) {
  const title = typeof paper.title === 'string' ? paper.title.trim() : '';
  return title || 'Untitled paper';
}
