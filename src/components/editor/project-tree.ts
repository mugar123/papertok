/** A folder or file of a source project, nested from the project's flat list of paths. */
export type ProjectTreeNode =
  | { kind: 'folder'; name: string; path: string; children: ProjectTreeNode[] }
  | { kind: 'file'; name: string; path: string };

/**
 * Nests a project's file paths (`sections/intro.tex`) into folders, folders before files and each
 * level in name order, as a file browser lists them. Empty segments from doubled or edge slashes
 * are dropped, and a path listed twice appears once.
 */
export function projectTree(paths: readonly string[]): ProjectTreeNode[] {
  const root: ProjectTreeNode[] = [];
  const folders = new Map<string, ProjectTreeNode[]>([['', root]]);
  const files = new Set<string>();
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    if (!parts.length) continue;
    let parent = '';
    for (const name of parts.slice(0, -1)) {
      const folder = parent ? `${parent}/${name}` : name;
      if (!folders.has(folder)) {
        const children: ProjectTreeNode[] = [];
        folders.set(folder, children);
        folders.get(parent)!.push({ kind: 'folder', name, path: folder, children });
      }
      parent = folder;
    }
    const file = parts.join('/');
    if (files.has(file)) continue;
    files.add(file);
    folders.get(parent)!.push({ kind: 'file', name: parts.at(-1)!, path: file });
  }
  const order = (nodes: ProjectTreeNode[]) => {
    nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'en', { numeric: true }) : a.kind === 'folder' ? -1 : 1));
    for (const node of nodes) if (node.kind === 'folder') order(node.children);
  };
  order(root);
  return root;
}

/** The folders that hold `path`, outermost first, so opening a file can show where it sits. */
export function ancestorFolders(path: string): string[] {
  const parts = path.split('/').filter(Boolean).slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}
