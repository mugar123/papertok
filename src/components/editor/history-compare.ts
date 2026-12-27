import type { EditorHistory } from '../../models/latex-editor.ts';

type ProjectVersion = EditorHistory['versions'][number];

/** What a version holds that the source as it is now does not, by each file's path and content. */
export type VersionComparison = {
  /** Files of the version whose content is not the one the source has now. */
  differs: ReadonlySet<string>;
  /** Files of the version the source no longer has. */
  onlyHere: ReadonlySet<string>;
  /** Files the source has now and the version does not: restoring it removes them. */
  addedSince: string[];
};

export function compareWithCurrent(version: ProjectVersion, current: ProjectVersion | undefined): VersionComparison | null {
  if (!current || current.id === version.id) return null;
  const now = new Map(current.files.map(file => [file.path, file.hash]));
  const then = new Set(version.files.map(file => file.path));
  return {
    differs: new Set(version.files.filter(file => now.has(file.path) && now.get(file.path) !== file.hash).map(file => file.path)),
    onlyHere: new Set(version.files.filter(file => !now.has(file.path)).map(file => file.path)),
    addedSince: current.files.filter(file => !then.has(file.path)).map(file => file.path),
  };
}
