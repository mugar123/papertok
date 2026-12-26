import type { ReactNode, RefObject, SyntheticEvent } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { PaperMenuAction } from './paper-menu.tsx';

import { useId, useRef, useState } from 'react';
import { Books } from '@phosphor-icons/react/dist/csr/Books';
import { CalendarBlank } from '@phosphor-icons/react/dist/csr/CalendarBlank';
import { Clock } from '@phosphor-icons/react/dist/csr/Clock';
import { Copy } from '@phosphor-icons/react/dist/csr/Copy';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { Info } from '@phosphor-icons/react/dist/csr/Info';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { Button } from '../ui/button.tsx';
import { ContextMenuItem } from '../ui/context-menu.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.tsx';
import { useCopyNotice } from '../ui/use-copy-notice.ts';
import ScientificText from '../scientific-text.ts';
import { copyText } from '../../utils/clipboard.ts';
import { downloadCitationFile, papersToBibTeX, papersToRIS } from '../../utils/reading-library.ts';
import { paperShortcuts } from './paper-actions.ts';
import './about-paper-dialog.css';

// A scroller with a link inside needs its own tab stop while the title overflows.
function trackHeader(header: HTMLDivElement | null) {
  if (!header) return;
  const observer = new ResizeObserver(() => {
    if (header.scrollHeight > header.clientHeight) header.tabIndex = 0;
    else header.removeAttribute('tabindex');
  });
  observer.observe(header);
  for (const child of header.children) observer.observe(child);
  return () => observer.disconnect();
}

const FORMATS = { bibtex: { name: 'BibTeX', file: '.bib' }, ris: { name: 'RIS', file: '.ris' } } as const;
type Format = keyof typeof FORMATS;

/** Style only the syntax added by the exporter. Every other character,
 *  including line endings, is the original selectable text. */
function CitationPreview({ entry }: { entry: string }) {
  return entry.split(/(?<=\n)/).map((line, index) => {
    const start = /^(@article)\{([^,]+),/.exec(line);
    if (start) {
      return (
        <span key={index}>
          <span className="pc-record-kind">{start[1]}</span>{'{'}<span className="pc-record-id">{start[2]}</span>,{line.slice(start[0].length)}
        </span>
      );
    }
    const field = /^( *)([a-zA-Z]+)( = | {2}-)/.exec(line);
    if (!field) return line;
    return (
      <span key={index}>
        {field[1]}<span className="pc-record-key">{field[2]}</span>
        <span className="pc-record-delimiter">{field[3]}</span>{line.slice(field[0].length)}
      </span>
    );
  });
}

/** The paper's citation as the file would hold it, to read, copy or download, and Zotero when the reader has it. */
function PaperCitation({ paper, zotero, zoteroButton }: { paper: Paper; zotero: PaperMenuAction | null; zoteroButton: RefObject<HTMLButtonElement | null> }) {
  const hint = useId();
  const [{ format, pointer }, setChoice] = useState<{ format: Format; pointer: boolean }>({ format: 'bibtex', pointer: false });
  const { name, file } = FORMATS[format];
  const menu = useDesktopMenu();
  const citation = (target: Format) => target === 'bibtex' ? papersToBibTeX([paper]) : papersToRIS([paper]);
  const entry = citation(format);
  const copy = useCopyNotice(entry);
  const copyCitation = (target: Format) => {
    void copy(() => copyText(target === format ? entry : citation(target)), 'Could not copy the citation.', `${FORMATS[target].name} copied`);
  };
  const download = (target: Format) => downloadCitationFile([paper], target, 'papertok-paper');
  const menuFor = (target: Format) => menu(`${FORMATS[target].name} citation`, () => (
    <>
      <ContextMenuItem aria-keyshortcuts={paperShortcuts['cite-copy']} onClick={() => copyCitation(target)}>
        <Copy size={15} aria-hidden="true" />{`Copy ${FORMATS[target].name}`}
      </ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+D" onClick={() => download(target)}>
        <DownloadSimple size={15} aria-hidden="true" />{`Download ${FORMATS[target].file}`}
      </ContextMenuItem>
      {zotero && (
        <ContextMenuItem aria-keyshortcuts={paperShortcuts.zotero} disabled={zotero.disabled} title={zotero.hint} onClick={zotero.onSelect}>
          <zotero.Icon size={15} aria-hidden="true" />{zotero.label}
        </ContextMenuItem>
      )}
    </>
  ));
  const entryMenu = menuFor(format);
  return (
    <>
      <div className="pc-record-code" data-switch={pointer ? format : undefined}>
        <div className="pc-record-cite">
          <ToggleGroup
            aria-label="Citation format"
            value={[format]}
            onValueChange={([next], { event }) => {
              if (next !== 'bibtex' && next !== 'ris') return;
              setChoice({ format: next, pointer: 'detail' in event && typeof event.detail === 'number' && event.detail > 0 });
            }}
          >
            <ToggleGroupItem value="bibtex" {...menuFor('bibtex')}>{FORMATS.bibtex.name}</ToggleGroupItem>
            <ToggleGroupItem value="ris" {...menuFor('ris')}>{FORMATS.ris.name}</ToggleGroupItem>
          </ToggleGroup>
          <div className="pc-record-actions" {...entryMenu}>
            <Button variant="ghost" size="sm" data-reserve={`Download ${FORMATS.bibtex.file}`} aria-label={`Download ${file}`} title={`Download ${file}`} onClick={() => download(format)}>
              <DownloadSimple size={16} aria-hidden="true" />
              <span>{`Download ${file}`}</span>
            </Button>
            <Button size="sm" data-reserve={`Copy ${FORMATS.bibtex.name}`} onClick={() => copyCitation(format)}>
              <Copy size={16} aria-hidden="true" />
              <span>{`Copy ${name}`}</span>
            </Button>
          </div>
        </div>
        <pre key={format} className="pc-record-entry" role="group" tabIndex={0} aria-label={`${name} entry`} {...entryMenu}>
          <span className="pc-record-source"><CitationPreview entry={entry} /></span>
        </pre>
      </div>
      {zotero && (
        <div className="pc-record-zotero" {...entryMenu}>
          <span className="pc-record-books"><Books size={16} aria-hidden="true" /></span>
          <span>
            <span className="pc-record-zotero-name">Zotero</span>
            <span className="pc-record-zotero-hint" id={hint} role="status">{zotero.hint}</span>
          </span>
          <Button ref={zoteroButton} variant="outline" size="sm" disabled={zotero.disabled} focusableWhenDisabled
            aria-describedby={hint} onClick={zotero.onSelect}>{zotero.label}</Button>
        </div>
      )}
    </>
  );
}

export type PaperDialogState = { open: boolean; instant: boolean; focusZotero?: boolean; cite?: boolean };

/**
 * About this paper in the Mac app's feed and reader. About and Cite keep
 * the same frame and tab positions. Keyboard invocations are instantaneous.
 *
 * `onOpenChange` says whether the pointer closed it, for the same reason.
 */
export function AboutPaperDialog({ open, instant, focusZotero, cite, onOpenChange, paper, accent, field, minutes, links, about, zotero, finalFocus, readerActive, crossing }: PaperDialogState & {
  onOpenChange: (open: boolean, byPointer: boolean) => void;
  paper: Paper; accent: string; field?: string; minutes?: number; links: ReactNode; about: ReactNode;
  zotero: PaperMenuAction | null; finalFocus: RefObject<HTMLElement | null>;
  /** A page opened from the reader suspends its dialog until Back uncovers the paper. */
  readerActive?: boolean;
  crossing?: boolean;
}) {
  const covered = readerActive === false;
  const zoteroButton = useRef<HTMLButtonElement>(null);
  const aboutTab = useRef<HTMLButtonElement>(null);
  const citeTab = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<string | null>(null);
  if (!open && tab) setTab(null);
  const selectedTab = tab ?? (focusZotero || cite ? 'cite' : 'about');
  // The dialog is portaled out of the card, but React still bubbles its clicks to the card,
  // whose double tap is a like.
  const stop = (event: SyntheticEvent) => event.stopPropagation();
  return (
    <Dialog
      open={open && !covered}
      onOpenChange={(next, details) => {
        const { event } = details;
        onOpenChange(next, 'detail' in event && typeof event.detail === 'number' && event.detail > 0);
      }}
    >
      <DialogContent
        className={readerActive === undefined ? 'pc-record' : 'pc-record pc-about--reader'}
        overlayClassName="pc-record-scrim"
        closeLabel="Close About this paper"
        data-instant={instant || covered || undefined}
        style={{ '--area-accent': accent }}
        keepMounted={readerActive !== undefined && open}
        data-held={open && crossing || undefined}
        inert={covered}
        asleep={covered}
        aria-modal={covered ? undefined : true}
        initialFocus={focusZotero ? zoteroButton : undefined}
        desktopInitialFocus={selectedTab === 'cite' ? citeTab : aboutTab}
        finalFocus={covered ? false : finalFocus}
        onClick={stop}
      >
        <Tabs value={selectedTab} onValueChange={(next) => { if (typeof next === 'string') setTab(next); }} className="pc-record-tabs">
          <TabsList aria-label="Paper details">
            <TabsTrigger ref={aboutTab} value="about"><Info size={16} aria-hidden="true" />About</TabsTrigger>
            <TabsTrigger ref={citeTab} value="cite"><Quotes size={16} aria-hidden="true" />Cite</TabsTrigger>
          </TabsList>
          <div ref={trackHeader} className="pc-record-head" role="group" aria-label="Paper title and links">
            <DialogTitle className="pc-record-title" lang="en">
              <span className="visually-hidden">About this paper: </span>
              <span lang={paper.language}><ScientificText>{paper.title}</ScientificText></span>
            </DialogTitle>
            <div className="pc-record-meta">
              {selectedTab === 'about' ? (
                <p className="pc-record-byline">
                  {paper.year && <span><CalendarBlank size={15} aria-hidden="true" />{paper.year}</span>}
                  {minutes !== undefined && <span><Clock size={15} aria-hidden="true" />{minutes} min read</span>}
                </p>
              ) : (
                <p className="pc-record-kicker">
                  {field && <span className="pc-record-field" title={field}>{field}</span>}
                  {paper.year && <span className="pc-record-fact">{paper.year}</span>}
                </p>
              )}
              {links}
            </div>
          </div>
          <TabsContent value="about" className="pc-record-panel pc-about">
            {about}
          </TabsContent>
          <TabsContent value="cite" className="pc-record-panel pc-record-panel--cite"><PaperCitation paper={paper} zotero={zotero} zoteroButton={zoteroButton} /></TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
