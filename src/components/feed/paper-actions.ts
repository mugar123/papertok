import type { MouseEvent } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { PaperMenuAction } from './paper-menu.tsx';
import { CheckCircle } from '@phosphor-icons/react/dist/csr/CheckCircle';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { Eye } from '@phosphor-icons/react/dist/csr/Eye';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { Prohibit } from '@phosphor-icons/react/dist/csr/Prohibit';
import { toast } from 'sonner';
import { confirmCopy, toastError } from '../ui/toast.ts';
import { copyText } from '../../utils/clipboard.ts';
import { getPublicPaperUrl } from '../../utils/public-navigation.ts';
import { safeDoiUrl, safeExternalUrl } from '../../utils/external-url.ts';
import type { findOpenAccessCopy } from '../../services/unpaywall-service.ts';
import { ACCOUNT_DISMISSAL_HINT } from '../../utils/feed-dismissal.ts';
import { downloadCitationFile, papersToBibTeX } from '../../utils/reading-library.ts';

export function paperShareUrl(paper: Paper, resolvedOpenCopy?: Awaited<ReturnType<typeof findOpenAccessCopy>>) {
  // Never the library link: it only opens for readers at that institution.
  const bestAvailableUrl = safeExternalUrl(resolvedOpenCopy?.pdfUrl)
    || safeExternalUrl(resolvedOpenCopy?.landingPageUrl)
    || safeExternalUrl(paper.openAccessPdfUrl)
    || safeExternalUrl(paper.pdfUrl)
    || safeExternalUrl(paper.landingPageUrl)
    || safeDoiUrl(paper.doi);
  return getPublicPaperUrl(paper)
    || bestAvailableUrl
    || (paper.arxivId ? `https://arxiv.org/abs/${encodeURIComponent(paper.arxivId)}` : '');
}

export const shareMethod = (method: string) => (method === 'clipboard' || method === 'instagram' ? 'clipboard' : 'other');

export const paperShortcuts: Record<string, string> = {
  open: 'Meta+O', map: 'Meta+G', save: 'Meta+S', organize: 'Shift+Meta+S', about: 'Meta+I', read: 'Shift+Meta+M', link: 'Shift+Meta+C',
  like: 'Meta+L', pdf: 'Shift+Meta+P', text: 'Shift+Meta+T',
  'cite-copy': 'Meta+C', doi: 'Alt+Meta+C', bibtex: 'Alt+Meta+B', ris: 'Alt+Meta+R', zotero: 'Alt+Meta+Z',
};

export function doiCommand(doi: Paper['doi']) {
  return doi ? () => {
    copyText(doi).then(() => confirmCopy('DOI copied'), () => toastError('Could not copy the DOI'));
  } : undefined;
}

export function citationCommands(paper: Paper) {
  return {
    doi: doiCommand(paper.doi),
    bibtex: () => downloadCitationFile([paper], 'bibtex', 'papertok-paper'),
    ris: () => downloadCitationFile([paper], 'ris', 'papertok-paper'),
  };
}

/** `copy` leads with the entry on the clipboard, which the Mac app's Cite menu offers beside the two files. */
export function citationActions(paper: Paper, { copy = false } = {}): PaperMenuAction[] {
  const { doi, bibtex, ris } = citationCommands(paper);
  const copyBibTeX = () => copyText(papersToBibTeX([paper])).then(
    () => { toast.success('BibTeX copied'); },
    () => { toastError('Could not copy the citation'); },
  );
  return [
    ...(copy ? [{ id: 'cite-copy', label: 'Copy BibTeX', hint: 'The entry, ready to paste into a .bib file', Icon: Copy, onSelect: () => { void copyBibTeX(); } }] : []),
    ...(copy && doi ? [{ id: 'doi', label: 'Copy DOI', hint: paper.doi!, Icon: Copy, onSelect: doi }] : []),
    { id: 'bibtex', label: 'Export BibTeX', hint: 'For LaTeX and BibTeX managers', Icon: DownloadSimple, onSelect: bibtex },
    { id: 'ris', label: 'Export RIS', hint: 'For Zotero, EndNote and Mendeley', Icon: DownloadSimple, onSelect: ris },
  ];
}

export function aboutAction(onSelect: (event: MouseEvent) => void): PaperMenuAction {
  return { id: 'about', label: 'About this paper', hint: 'Status, topics, funding and links', Icon: Info, onSelect };
}

/**
 * `notInterestedHint` is the feed's (feed-dismissal.ts); without one, the account's.
 * `zotero` is the signed-in reader's Send to Zotero (use-zotero-action.ts), beside the citation exports.
 * `isRead` is null while the account's reads are unknown: neither Mark as read nor Mark as unread is true then.
 */
export function paperActions({ paper, isRead, onAbout, onToggleRead, onNotInterested, notInterestedHint = ACCOUNT_DISMISSAL_HINT, zotero = null, copyCitation = false }: {
  paper: Paper; isRead: boolean | null; onAbout: (event: MouseEvent) => void; onToggleRead: () => void; onNotInterested: (event: MouseEvent) => void; notInterestedHint?: string;
  zotero?: PaperMenuAction | null; copyCitation?: boolean;
}): PaperMenuAction[] {
  return [
    aboutAction(onAbout),
    ...(isRead === null ? [] : [{
      id: 'read',
      label: isRead ? 'Mark as unread' : 'Mark as read',
      hint: isRead ? 'Take it out of your reading history' : 'Add it to your reading history',
      Icon: isRead ? CheckCircle : Eye,
      onSelect: onToggleRead,
    }]),
    { id: 'skip', label: 'Not interested', hint: notInterestedHint, Icon: Prohibit, onSelect: onNotInterested },
    ...(zotero ? [zotero] : []),
    ...citationActions(paper, { copy: copyCitation }),
  ];
}
