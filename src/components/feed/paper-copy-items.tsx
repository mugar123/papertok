import type { Paper } from '../../models/paper.ts';
import { getPublicPaperUrl } from '../../utils/public-navigation.ts';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { paperShortcuts } from './paper-actions.ts';

export function PaperCopyItems({ paper }: { paper: Partial<Paper> }) {
  const url = getPublicPaperUrl(paper);
  return (
    <>
      {paper.title && <ContextMenuCopy value={paper.title}>Copy title</ContextMenuCopy>}
      {paper.doi && <ContextMenuCopy value={paper.doi} shortcut={paperShortcuts.doi}>Copy DOI</ContextMenuCopy>}
      {url && <ContextMenuCopy value={url} link>Copy paper link</ContextMenuCopy>}
    </>
  );
}
