import { readerContent } from './reader-content.ts';
import { desktopShortcut, externalLinkDestination, isDesktop, platformKeys } from '../../services/desktop.ts';
import type { ComponentProps, ReactNode } from 'react';
import type { Paper } from '../../models/paper.ts';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { CircleNotch } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { Headphones } from '@phosphor-icons/react/dist/csr/Headphones';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import { toast } from 'sonner';
import { useAuth } from '../../context/auth-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { saveFile } from '../../utils/save-file.ts';
import { ReadAloudError, fetchVoiceUsage, markPaperVoiced } from '../../services/read-aloud-service.ts';
import { Button } from '../ui/button.tsx';
import { Toggle } from '../ui/toggle.ts';
import { DockOptions, PaperDock } from './paper-info.tsx';
import type { ReadAloudChapter, ReadAloudDocument, SpokenPassage } from './read-aloud.ts';
import { readAloudStart } from './read-aloud.ts';
import { boxNear } from './article-groups.ts';
import { useReadAloud } from './use-read-aloud.ts';
import { useZoteroAction, type ZoteroAction } from './use-zotero-action.ts';
import { ZoteroMark } from './zotero-mark.tsx';
import ReadAloudListen from './read-aloud-listen.tsx';
import { PdfZoomControls } from './pdf-zoom-controls.tsx';
import type { PdfZoom } from '../../hooks/use-pdf-zoom.ts';
import UsesCount from '../reader/uses-count.tsx';
import '../ui/tag.css';

const NO_PASSAGES: SpokenPassage[] = [];
const NO_CHAPTERS: ReadAloudChapter[] = [];

type ReadingDockProps = Pick<ComponentProps<typeof PaperDock>, 'scroll' | 'contents' | 'menu'> & {
  title: string;
  paper?: Paper;
  spoken: { queue: SpokenPassage[]; chapters: ReadAloudChapter[] } | null;
  document?: ReadAloudDocument;
  canListen: boolean;
  /** Whether the viewer's Listen tab is chosen: the podcast covers the text. */
  listening?: boolean;
  arrivalFrom?: number;
  /** The top bar of the viewer around the text, where the podcast's download goes. */
  topbar?: HTMLElement | null;
  notes: { id: string; open: boolean; count: number; onOpenChange: (open: boolean) => void } | null;
  /** The reader's own agent, in the Mac app: its panel's id, whether it is open, and the press that toggles it. */
  agent?: { id: string; open: boolean; onToggle: (withPointer: boolean) => void } | null;
  originalUrl: string;
  /** The zoom of the drawn PDF on screen, whose control leads the paper's tools; none while the text or no drawn PDF is shown. */
  zoom?: PdfZoom | null;
  /** Where the focus goes when the zoom control goes with the focus in it. */
  zoomFocusAfter?: () => HTMLElement | null;
  children?: ReactNode;
};

export function ReadingDock({ title, paper, scroll, contents, menu, spoken, document, canListen, listening = false, arrivalFrom = 0, topbar = null, notes, agent = null, originalUrl, zoom = null, zoomFocusAfter, children }: ReadingDockProps) {
  const { readingPreferences, user } = useAuth();
  const localOnly = document?.localOnly ?? false;
  const speechKey = JSON.stringify([user?.uid, paper?.id, document?.key, document?.lang, localOnly]);
  // How many new papers the account may still hear in PaperTok's voice today, read again when a
  // paragraph is refused for them; kept with the account it was read for.
  const [voiceRead, setVoiceRead] = useState(0);
  const [voiceUsage, setVoiceUsage] = useState<{ uid: string; usage: Awaited<ReturnType<typeof fetchVoiceUsage>> } | null>(null);
  const voiceLeft = voiceUsage && voiceUsage.uid === user?.uid ? voiceUsage.usage : null;
  const { trackEvent } = useAnalyticsConsent();
  const readAloud = useReadAloud(spoken?.queue ?? NO_PASSAGES, spoken?.chapters ?? NO_CHAPTERS, {
    title,
    paperId: paper?.id,
    document: { key: speechKey, lang: document?.lang, localOnly },
    onFallback: (cause) => {
      const voice = isDesktop() ? 'this device’s voice' : 'this browser’s voice';
      const code = cause instanceof ReadAloudError ? cause.code : '';
      if (code === 'AI_QUOTA_EXHAUSTED' && (cause as ReadAloudError).scope === 'user') {
        setVoiceRead(read => read + 1);
        toast(`You have used today’s papers with PaperTok’s voice, so ${voice} reads the parts without it. More tomorrow.`);
      } else if (code === 'AI_QUOTA_EXHAUSTED' || code === 'AI_AUDIO_NOT_STORED') {
        toast(`Parts of this paper have no PaperTok audio yet, so ${voice} reads them.`);
      } else {
        toast(`PaperTok’s voice is not available right now, so ${voice} reads instead.`);
      }
    },
    onError: () => toast.error(isDesktop()
      ? 'Reading aloud stopped. This device could not play the voice.'
      : 'Reading aloud stopped. This browser could not play the voice.'),
    onBlocked: () => toast('The audio is ready. Press play to listen.'),
  });
  const { paragraph: speaking, reset: resetReadAloud } = readAloud;
  useEffect(() => () => resetReadAloud(), [spoken, canListen, resetReadAloud]);
  const savingAudio = useRef(false);
  const downloadAudio = () => {
    if (localOnly || savingAudio.current) return;
    savingAudio.current = true;
    readAloud.audioFile()
      .then(file => saveFile(file, title, 'mp3'), () => toast.error('Could not save the audio.'))
      .finally(() => { savingAudio.current = false; });
  };
  const startAt = () => {
    let visible = null;
    if (readingPreferences.readAloudFromPosition && scroll && spoken) {
      const { top, bottom } = scroll.getBoundingClientRect();
      const onScreen = new Set([...readerContent(scroll).querySelectorAll<HTMLElement>('[data-passage]')]
        .filter((block) => {
          const rect = boxNear(block, top, bottom);
          return rect.bottom > top && rect.top < bottom;
        })
        .map(block => block.dataset.passage));
      const first = spoken.queue.findIndex(item => onScreen.has(item.passage));
      if (first !== -1) visible = { first, last: spoken.queue.findLastIndex(item => onScreen.has(item.passage)) };
    }
    return readAloudStart(speaking, visible);
  };
  const playPause = () => {
    if (readAloud.playing) readAloud.pause();
    else {
      readAloud.play(startAt());
    }
  };

  // The viewer's Listen tab. Opening it prepares the first passages, and playback starts with the
  // player's Play button; leaving it stops the voice. The text under it is left out of the
  // keyboard's way while the tab covers it.
  const podcast = listening && canListen;
  // Past the day's papers, a paper not counted today and without all its audio stored prepares
  // nothing: the tab says so and offers the browser's voice instead.
  const [voiceCheck, setVoiceCheck] = useState<{ key: string; state: 'checking' | 'blocked'; dailyPapers?: number } | null>(null);
  const paperId = paper?.id;
  const voiceState = !localOnly && voiceCheck?.key === speechKey ? voiceCheck : null;
  // The answer can come after the tab was left, which then prepares nothing.
  const receiveUsage = useEffectEvent((key: string, start: number, usage: Awaited<ReturnType<typeof fetchVoiceUsage>>) => {
    if (!podcast || localOnly || key !== speechKey) return;
    if (usage?.papersLeft === 0 && usage.paperOpen === false) {
      setVoiceCheck({ key, state: 'blocked', dailyPapers: usage.dailyPapers });
      return;
    }
    setVoiceCheck(null);
    readAloud.prepare(start);
  });
  const listen = useEffectEvent((open: boolean) => {
    if (open && speaking === null && voiceState?.state !== 'checking') {
      void trackEvent('read_aloud_start', { surface: 'reader' });
      const start = startAt();
      if (localOnly || !paperId) {
        readAloud.prepare(start);
        return;
      }
      setVoiceCheck({ key: speechKey, state: 'checking' });
      void fetchVoiceUsage({ paperId }).catch(() => null).then(usage => receiveUsage(speechKey, start, usage));
    }
    if (!open) readAloud.pause();
  });
  const browserVoice = () => {
    setVoiceCheck(null);
    readAloud.prepare(startAt(), { storedOnly: true });
  };
  const opened = useRef<string | null>(null);
  useEffect(() => {
    const key = podcast ? speechKey : null;
    if (key === opened.current) return;
    opened.current = key;
    listen(podcast);
  }, [podcast, speechKey]);
  // Read once the first passages are ready, so the count already holds this paper.
  const startupDone = readAloud.startup.failed || readAloud.startup.ready >= readAloud.startup.total;
  const uid = user?.uid;
  useEffect(() => {
    if (localOnly || !podcast || !startupDone || !uid) return undefined;
    const controller = new AbortController();
    void fetchVoiceUsage({ signal: controller.signal }).then((usage) => { if (!controller.signal.aborted) setVoiceUsage({ uid, usage }); });
    return () => controller.abort();
  }, [podcast, startupDone, uid, voiceRead, localOnly]);
  const unsaved = readAloud.prepared.ready < readAloud.prepared.total;
  const downloadNoteId = useId();
  const downloadNote = `${readAloud.prepared.ready} of ${readAloud.prepared.total} parts ready. The download needs PaperTok’s voice for all of them.`;
  // Every passage has stored audio: the Worker checks it and the feed shows the paper as voiced.
  const voiced = !localOnly && Boolean(paperId) && readAloud.prepared.total > 0 && !unsaved;
  const { audioKeys } = readAloud;
  useEffect(() => {
    const audio = voiced && paperId ? audioKeys() : null;
    if (audio && paperId) void markPaperVoiced(paperId, audio);
  }, [voiced, paperId, audioKeys]);

  const openOriginalLabel = `Open ${externalLinkDestination()}`;
  const original = originalUrl && <Button role="link" variant="ghost" size="icon" aria-label={openOriginalLabel} title={openOriginalLabel} render={<a href={originalUrl} target="_blank" rel="noopener noreferrer" />}><ExternalLinkIcon size={18} aria-hidden="true" /></Button>;
  return <>
    {podcast && !localOnly && topbar && createPortal(
      <div className="rd-listen-corner">
        {/* The day's new papers with PaperTok's voice, as the reader shows its AI uses, then the
            podcast's download, in the bar's corner while the Listen tab is open; the download waits
            for every paragraph's audio. */}
        {voiceLeft && (
          <span className="rd-tag rd-tag--ai rd-uses" role="status">
            <Headphones size={12} aria-hidden="true" />
            <UsesCount left={voiceLeft.papersLeft} limit={voiceLeft.dailyPapers} what="new papers with PaperTok’s voice" />
          </span>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={downloadAudio}
          disabled={unsaved}
          focusableWhenDisabled
          aria-label="Download the audio"
          aria-describedby={unsaved ? downloadNoteId : undefined}
          title={unsaved ? downloadNote : 'Download the audio'}
        >
          <DownloadSimple size={18} aria-hidden="true" />
        </Button>
        {unsaved && <span id={downloadNoteId} className="visually-hidden">{downloadNote}</span>}
      </div>,
      topbar,
    )}
    {/* Hidden rather than unmounted while the podcast tab covers it, so a Zotero send in flight finishes. */}
    {/* The agent chat leads the bar. A click made with the keyboard has no detail: only the pointer plays the empty chat's arrival. */}
    <div hidden={podcast}><PaperDock scroll={scroll} menu={menu} contents={contents} leading={agent && (
      <Button variant="ghost" size="icon" className="pdf-dock-agent" aria-pressed={agent.open} aria-controls={agent.id} aria-keyshortcuts={platformKeys('Meta+J')} aria-label="Agent chat" title={`${agent.open ? 'Hide agent chat' : 'Agent chat'} (${desktopShortcut('⌘J')})`} onClick={event => agent.onToggle(event.detail > 0)}>
        <ChatCircle size={18} weight={agent.open ? 'fill' : 'regular'} aria-hidden="true" />
      </Button>
    )}>
      {zoom && <PdfZoomControls zoom={zoom} focusAfter={zoomFocusAfter} />}
      {children}
      {notes && <Toggle className="pdf-dock-toggle pdf-dock-notes" pressed={notes.open} onPressedChange={notes.onOpenChange} onKeyDown={event => {
        if (!isDesktop() || !notes.open || event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        notes.onOpenChange(false);
      }} aria-label={notes.count > 0 ? `Notes ${notes.count}` : 'Notes'} aria-controls={notes.id} title={notes.open ? 'Hide notes' : 'Show notes'}>
        <NotePencil size={18} aria-hidden="true" />
        <span><span className="pdf-dock-label">Notes </span>{notes.count > 0 && <span className="pdf-dock-count">{notes.count}</span>}</span>
      </Toggle>}
      {paper ? <PaperTools paper={paper} menu={menu}>{original}</PaperTools> : original}
    </PaperDock></div>
    {podcast && spoken && <ReadAloudListen
      key={speechKey}
      arrivalFrom={arrivalFrom}
      title={paper?.title ?? title}
      queue={spoken.queue}
      player={readAloud}
      onPlayPause={playPause}
      voice={voiceState}
      onBrowserVoice={browserVoice}
      speechError={readAloud.speechError}
      lang={document?.lang}
    />}
  </>;
}

// The dock button and Cite share the same connection check and send in progress.
function PaperTools({ paper, menu, children }: { paper: Paper; menu: ReadingDockProps['menu']; children: ReactNode }) {
  const { user } = useAuth();
  const zotero = useZoteroAction(paper, user?.uid, true);
  return <>
    {zotero && <ZoteroControl zotero={zotero} />}
    {children}
    {isDesktop() && menu && <DockOptions key={paper.id} {...menu} zotero={zotero} />}
  </>;
}

function ZoteroControl({ zotero }: { zotero: ZoteroAction }) {
  const name = zotero.sent ? `${zotero.label} (${zotero.hint.charAt(0).toLowerCase()}${zotero.hint.slice(1)})` : zotero.label;
  return <Button variant="ghost" className="pdf-dock-toggle pdf-dock-zotero" onClick={zotero.onSelect}
    disabled={zotero.busy || zotero.disabled} focusableWhenDisabled aria-busy={zotero.busy || undefined}
    aria-label={name} title={name} data-sent={zotero.sent ? '' : undefined}>
    {zotero.busy ? <CircleNotch size={18} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <ZoteroMark size={18} />}
    <span className="pdf-dock-label">Zotero</span>
  </Button>;
}
