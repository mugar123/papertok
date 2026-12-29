import type { ReactNode } from 'react';
import type { Paper } from '../../models/paper.ts';
import type { FullText } from '../../utils/full-text.ts';
import type { ReaderMenu } from '../feed/paper-menu.tsx';
import type { ZoteroAction } from './use-zotero-action.ts';
import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PopoverChangeDetails } from '../ui/popover.tsx';
import { Popover, PopoverPopup, PopoverPortal, PopoverPositioner, PopoverTitle, PopoverTrigger } from '../ui/popover.tsx';
import { isDesktop } from '../../services/desktop.ts';
import { DotsThree } from '@phosphor-icons/react/dist/csr/DotsThree';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { Button } from '../ui/button.tsx';
import { useScrollFrame } from './use-scroll-frame.ts';
import { EASE_IN_OUT, EASE_OUT, MOTION_BASE_S } from '../../utils/motion-curves.ts';
import { readingMinutes } from '../../utils/full-text.ts';
import { PaperMenuBody, PaperOptionsMenu } from '../feed/paper-menu.tsx';
import { PaperRecordDetails, PaperRecordLinks } from '../feed/paper-record.tsx';
import { AboutPaperDialog, type PaperDialogState } from '../feed/about-paper-dialog.tsx';
import { ReaderActiveContext } from '../../context/reader-close-context.ts';
import { useReadingMinutes } from '../../hooks/use-reading-minutes.ts';
import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';
import { aboutAction, citationActions, citationCommands, paperActions, paperShareUrl, shareMethod } from '../feed/paper-actions.ts';
import { paperDialogShortcuts, paperLinkShortcut, usePaperShortcuts } from '../feed/paper-shortcuts.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import './paper-dock.css';

type DockView = 'closed' | 'contents' | 'actions' | 'about';

type DockMenuSource = { crossing?: boolean; paper: Paper; doc?: FullText | null; fromCard: ReaderMenu; onLeave: (then: () => void) => void };

// The card is clipped to the bar's outline when closed (`--dock-w`, `--dock-h`, measured here).
export function PaperDock({ scroll, contents, menu, pinned = false, leading = null, children }: {
  scroll: HTMLElement | null;
  /** Kept on screen while scrolling, for controls that are in use, such as the read-aloud player. */
  pinned?: boolean;
  contents: ((close: () => void) => ReactNode) | null;
  menu?: DockMenuSource;
  /** The first control of the bar, before Contents, such as the Mac app's agent chat. */
  leading?: ReactNode;
  children: ReactNode;
}) {
  const [view, setView] = useState<DockView>('closed');
  const open = view !== 'closed';
  const desktop = isDesktop();
  const [shows, setShows] = useState<'contents' | 'menu'>('menu');
  const [stowed, setStowed] = useState(false);
  const lastTop = useRef(0);
  useScrollFrame(scroll, () => {
    const top = scroll?.scrollTop ?? 0;
    if (top < 48) setStowed(false);
    else if (top - lastTop.current > 8) setStowed(true);
    else if (lastTop.current - top > 8) setStowed(false);
    else return;
    lastTop.current = top;
  });
  // State, not a ref: the portal needs the element on its first render.
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const dock = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const bar = dock.current;
    if (!bar) return;
    const measure = () => {
      panel.current?.style.setProperty('--dock-w', `${bar.offsetWidth}px`);
      panel.current?.style.setProperty('--dock-h', `${bar.offsetHeight}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (view !== 'contents') return;
    const frame = requestAnimationFrame(() => {
      const card = panel.current?.querySelector<HTMLElement>('.pdf-info-body');
      const link = card?.querySelector<HTMLElement>('[aria-current="location"]');
      if (card && link) card.scrollTop = link.offsetTop - card.clientHeight / 2 + link.offsetHeight / 2;
    });
    return () => cancelAnimationFrame(frame);
  }, [view]);
  // A swap resizes the card from the height measured at the press; a swap during a swap starts from where it is.
  const swapFrom = useRef(0);
  const resize = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const card = panel.current;
    const from = swapFrom.current;
    swapFrom.current = 0;
    if (!card || !from) return;
    resize.current?.cancel();
    const to = card.offsetHeight;
    if (Math.abs(from - to) < 1) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!still) resize.current = card.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: MOTION_BASE_S * 1000, easing: `cubic-bezier(${EASE_IN_OUT.join(', ')})` });
    card.querySelector('.pdf-info-body')?.animate(
      still ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
      { duration: MOTION_BASE_S * 1000, easing: `cubic-bezier(${EASE_OUT.join(', ')})` },
    );
  }, [shows]);
  // A press on the bar's other tools is not a press outside the card.
  const onOpenChange = (next: boolean, details: PopoverChangeDetails) => {
    if (!next && details.reason === 'outside-press' && dock.current?.contains(details.event.target as Node)) return;
    const what = details.trigger?.getAttribute('data-shows');
    if (next && (what === 'contents' || what === 'menu')) {
      if (open && what !== shows && panel.current) swapFrom.current = panel.current.getBoundingClientRect().height;
      setShows(what);
      setView(what === 'contents' ? 'contents' : 'actions');
      return;
    }
    if (!next) setView('closed');
  };
  const close = () => setView('closed');
  return (
    <div className="pdf-dock-root" ref={setRoot} data-stowed={(stowed && !open && !pinned) || undefined}>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverPortal keepMounted container={root}>
          <PopoverPositioner
            anchor={dock}
            side="top"
            align="center"
            sideOffset={({ anchor }) => -anchor.height}
            collisionAvoidance={{ side: 'none', align: 'none' }}
            className="pdf-info-positioner"
          >
            <PopoverPopup ref={panel} className="pdf-info" data-shows={shows} aria-label={shows === 'contents' ? 'Contents' : undefined}>
              <div className="pdf-info-body">
                {shows === 'contents' && contents ? contents(close) : menu && !desktop && <DockMenu {...menu} view={view} setView={setView} />}
              </div>
            </PopoverPopup>
          </PopoverPositioner>
        </PopoverPortal>
        <div className="pdf-dock" role="group" aria-label="Paper tools" ref={dock} data-info-open={open || undefined}>
          {leading}
          {contents && (
            <PopoverTrigger data-shows="contents" render={<Button variant="ghost" size="icon" className="ft-outline-button" aria-label="Contents" title="Contents" />}>
              <ListBullets size={18} aria-hidden="true" />
            </PopoverTrigger>
          )}
          {children}
          {menu && !desktop && (
            <PopoverTrigger data-shows="menu" render={<Button variant="ghost" size="icon" aria-label="More actions" title="More actions" />}>
              <DotsThree size={18} weight="bold" aria-hidden="true" />
            </PopoverTrigger>
          )}
        </div>
      </Popover>
    </div>
  );
}

function useDockOptions(fromCard: ReaderMenu) {
  const record = useSyncExternalStore(fromCard.subscribe, fromCard.snapshot);
  const { trackEvent } = useAnalyticsConsent();
  const onShared = (method: string) => { void trackEvent('share', { method: shareMethod(method), content_type: 'paper', surface: 'reader' }); };
  return { record, onShared };
}

export function DockOptions({ zotero, ...source }: DockMenuSource & { zotero: ZoteroAction | null }) {
  const { paper, doc } = source;
  const [open, setOpen] = useState(false);
  const [about, setAbout] = useState<PaperDialogState>({ open: false, instant: false });
  const { record, onShared } = useDockOptions(source.fromCard);
  const actions = [
    aboutAction(event => setAbout({ open: true, instant: event.detail === 0 })),
    ...(zotero ? [zotero] : []),
    ...citationActions(paper, { copy: true }),
  ];
  const active = useContext(ReaderActiveContext);
  // Back resumes the same dialog, even if its original opening was animated.
  if (!active && about.open && !about.instant) setAbout({ ...about, instant: true });
  const minutes = useReadingMinutes(paper, open || (about.open && !about.focusZotero), doc);
  const more = useRef<HTMLButtonElement | null>(null);
  const url = record?.shareUrl ?? paperShareUrl(paper);
  usePaperShortcuts(more, active, {
    ...citationCommands(paper),
    ...paperDialogShortcuts(setAbout, zotero),
    link: paperLinkShortcut(url, onShared),
  });
  return (
    <>
      <PaperOptionsMenu
        url={url}
        onShared={onShared}
        actions={actions}
        open={open}
        onOpenChange={setOpen}
        side="top"
        positionerClassName="pdf-menu-positioner"
        trigger={(
          <Button ref={more} variant="ghost" size="icon" aria-label="More actions" title="More actions">
            <DotsThree size={18} weight="bold" aria-hidden="true" />
          </Button>
        )}
      />
      <AboutPaperDialog
        {...about}
        onOpenChange={(next, byPointer) => setAbout({ open: next, instant: !byPointer })}
        readerActive={active}
        crossing={source.crossing}
        paper={paper}
        accent={areaAccentForPaper(paper)}
        field={getPaperFieldClassification(paper)?.label}
        minutes={minutes}
        links={record ? record.links : <PaperRecordLinks paper={paper} />}
        about={record ? record.about : <PaperRecordDetails paper={paper} analyticsSurface="reader" />}
        zotero={zotero}
        finalFocus={more}
      />
    </>
  );
}

function DockMenu({ view, setView, ...source }: DockMenuSource & { view: DockView; setView: (view: DockView) => void }) {
  const { paper, doc, onLeave } = source;
  const { record, onShared } = useDockOptions(source.fromCard);
  const card = record && 'isRead' in record ? record : null;
  const signedIn = Boolean(useAuth().user);
  const actions = card ? paperActions({
    paper,
    isRead: card.isRead,
    onAbout: () => setView('about'),
    onToggleRead: () => { if (signedIn && card.isRead) card.toggleRead(); else onLeave(card.toggleRead); },
    onNotInterested: () => onLeave(card.notInterested),
    notInterestedHint: card.notInterestedHint,
  }) : citationActions(paper);
  const close = () => setView('closed');
  return (
    <PaperMenuBody
      title={paper.title}
      url={card?.shareUrl}
      onShared={onShared}
      actions={actions}
      open={view === 'actions' || view === 'about'}
      onClose={close}
      ShareHeading="h3"
      panel={view === 'about' && card ? {
        id: 'about',
        title: 'About this paper',
        subtitle: doc && `${readingMinutes(doc)} min read`,
        aside: card.links,
        content: card.about,
        className: 'pc-about pc-about--reader',
        style: { '--area-accent': areaAccentForPaper(paper) },
        onBack: () => setView('actions'),
      } : null}
      renderTitle={heading => <PopoverTitle className="pc-share-sheet-title pdf-menu-title">{heading}</PopoverTitle>}
    />
  );
}
