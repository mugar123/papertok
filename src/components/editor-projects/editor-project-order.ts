import type { EditorProjectEntry } from '../../models/latex-editor.ts';
import type { Paper } from '../../models/paper.ts';

export type EditorProjectOrder = 'recent' | 'oldest';

export function authorNames(paper: Pick<Paper, 'authors'>) {
  return (paper.authors || []).map(author => (typeof author === 'string' ? author : author.name)).filter(Boolean);
}

// Case and accents do not decide a match: "schrodinger" finds "Schrödinger".
const fold = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase();

/**
 * The Editor page's rows: the papers whose title or an author's name holds every word of the
 * query, newest or oldest edit first. Papers edited at the same moment keep the library's order.
 */
export function visibleEditorProjects(projects: readonly EditorProjectEntry[], query: string, order: EditorProjectOrder) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const matching = words.length === 0 ? [...projects] : projects.filter(({ paper }) => {
    const text = fold([paper.title ?? '', ...authorNames(paper)].join(' '));
    return words.every(word => text.includes(word));
  });
  const direction = order === 'recent' ? -1 : 1;
  return matching.sort((a, b) => direction * (Date.parse(a.updatedAt) - Date.parse(b.updatedAt)));
}
