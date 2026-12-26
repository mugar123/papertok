import { useContext, useEffect, useState, type MouseEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { Bank } from '@phosphor-icons/react/dist/csr/Bank';
import { Brain } from '@phosphor-icons/react/dist/csr/Brain';
import { Briefcase } from '@phosphor-icons/react/dist/csr/Briefcase';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { Code } from '@phosphor-icons/react/dist/csr/Code';
import { Database } from '@phosphor-icons/react/dist/csr/Database';
import { Files } from '@phosphor-icons/react/dist/csr/Files';
import { Lightbulb } from '@phosphor-icons/react/dist/csr/Lightbulb';
import { LockKey } from '@phosphor-icons/react/dist/csr/LockKey';
import { LockKeyOpen } from '@phosphor-icons/react/dist/csr/LockKeyOpen';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { Package } from '@phosphor-icons/react/dist/csr/Package';
import { SealCheck } from '@phosphor-icons/react/dist/csr/SealCheck';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import type { Icon } from '@phosphor-icons/react/lib';
import { ExternalLinkIcon } from '../ui/external-link-icon.tsx';
import type { EditorProjectEntry } from '../../models/latex-editor.ts';
import type { Paper, PaperResearchResource } from '../../models/paper.ts';
import type { Project } from '../../services/open-aire-service.ts';
import type { findOpenAccessCopy } from '../../services/unpaywall-service.ts';
import { useAuth } from '../../context/auth-context.tsx';
import { findInstitutionAccess } from '../../services/institution-access-service.ts';
import { institutionLabel } from '../../services/institution-service.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { ReaderCloseContext } from '../../context/reader-close-context.ts';
import { useStableNavigate } from '../../hooks/use-stable-navigate.ts';
import useMediaQuery from '../../hooks/use-media-query.ts';
import { isDesktop } from '../../services/desktop.ts';
import { areaLabelForPaper } from '../../utils/area-accent.ts';
import { ProfileMark } from '../explorer/profile-mark.tsx';
import { journalExplorerLink, projectExplorerPath } from '../../utils/explorer-paths.ts';
import { safeDoiUrl, safeExternalUrl } from '../../utils/external-url.ts';
import { getFollowedEntityPath } from '../../utils/following-navigation.ts';
import { EASE_OUT_EXPO } from '../../utils/motion-curves.ts';
import { acceptedConferenceText, accessTagForPaper, desktopRecordAccess, reviewTagForPaper, type StatusTagKey } from '../../utils/paper-status.ts';
import { buildPaperTopicTags, getPaperClassification } from '../../utils/paper-topic-tags.ts';
import { getPublicEntityPath } from '../../utils/public-navigation.ts';
import { resolvePaperTopic, topicExplorerPath } from '../../utils/topic-navigation.ts';
import { OpenEntityItems } from '../explorer/entity-menu-items.tsx';
import { followName } from '../following/follow-refused-toast.ts';
import { navigateFromReader } from '../pdf/cited-paper-route.ts';
import { saveReaderPlace } from '../pdf/reader-place.ts';
import { ContextMenuCopy } from '../ui/context-menu.tsx';
import { AboutFollows } from './about-follows.tsx';
import { PaperEntityMenu } from './paper-entity-menu.tsx';

type Source = {
  paper: EditorProjectEntry['paper'];
  analyticsSurface: string;
  position?: number;
  publicMode?: boolean;
  onAuthRequired?: (reason: string) => void;
  onLeave?: () => void;
};

const statusIcons: Record<StatusTagKey, Icon> = {
  retracted: Warning, preprint: NotePencil, workingPaper: Files,
  open: LockKeyOpen, openCopy: LockKeyOpen, subscription: LockKey,
};

function StatusIcon({ status }: { status: StatusTagKey | 'university' }) {
  if (status === 'university') return <Bank size={16} aria-hidden="true" />;
  if (isDesktop() && (status === 'open' || status === 'subscription')) {
    // At badge size a cut in a centred shackle all but disappears. Swing
    // the open end outside the lock and keep both states in the same box.
    const open = status === 'open';
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor"
        strokeWidth={1.5} strokeLinecap="round">
        <rect x={open ? 1 : 3} y="7.5" width="10" height="7.25" rx="1.5" />
        <path d={open ? 'M8.25 7.5V4.5a3.25 3.25 0 0 1 6.5 0V7.5' : 'M4.75 7.5V4.5a3.25 3.25 0 0 1 6.5 0V7.5'} />
        <circle cx={open ? 6 : 8} cy="11" r="1.15" stroke="none" fill="currentColor" />
      </svg>
    );
  }
  const Glyph = statusIcons[status];
  return <Glyph size={12} weight="bold" />;
}

const resourceKinds = {
  dataset: { label: 'Data', Icon: Database },
  model: { label: 'AI model', Icon: Brain },
  software: { label: 'Code', Icon: Code },
  material: { label: 'Material', Icon: Package },
  version: { label: 'Version', Icon: ClockCounterClockwise },
};

// The feed follows a link directly. In the Mac reader, Explorer opens over the paper and Back returns to it.
function useRecordNavigation({ paper, publicMode, position, analyticsSurface, onLeave }: Source) {
  const close = useContext(ReaderCloseContext);
  const navigate = useStableNavigate();
  const { trackEvent } = useAnalyticsConsent();
  const desktop = isDesktop();
  const reader = (event: MouseEvent) => Boolean(event.currentTarget.closest('.pc-about--reader'));
  const publicRoute = (event: MouseEvent) => Boolean(publicMode && !(desktop && reader(event)));
  function open(event: MouseEvent, type: string, path: string | null | undefined) {
    event.stopPropagation();
    const inReader = reader(event);
    onLeave?.();
    void trackEvent('select_content', { content_type: type, surface: inReader ? 'reader' : analyticsSurface, position });
    if (!path) return;
    if (!inReader) {
      navigate(path);
    } else if (desktop) {
      const scroll = event.currentTarget.closest('[data-slot="dialog-portal"]:has(> .pdf-overlay)')?.querySelector('.pdf-stage > .ft-scroll');
      if (scroll) saveReaderPlace(scroll, paper.id, -1);
      navigateFromReader(path, navigate, close?.current);
    } else {
      window.open(path, '_blank', 'noopener');
    }
  }
  return { publicRoute, open, desktop };
}

export function PaperTopics({ masthead, ...source }: Source & { masthead?: boolean }) {
  const { paper, publicMode, onAuthRequired } = source;
  const { publicRoute, open, desktop } = useRecordNavigation(source);
  const menu = useDesktopMenu();
  const classification = getPaperClassification(paper, { fieldOnly: desktop });
  const { label, topic, sourceLabel } = classification;
  const fieldMenu = !topic && areaLabelForPaper(paper) ? menu(label, () => (
    <ContextMenuCopy value={label}>Copy name</ContextMenuCopy>
  )) : undefined;
  const actions = (name: string, item: NonNullable<typeof topic>) => ({
    ...menu(name, trigger => (
      <PaperEntityMenu name={name} topic={item} publicMode={publicMode} onAuthRequired={onAuthRequired} open={() => trigger.click()} />
    )),
    onClick: (event: MouseEvent) => open(event, item.type === 'concept' ? 'topic' : item.type, topicExplorerPath(item, publicRoute(event))),
  });
  if (masthead) {
    return topic ? (
      <button type="button" className="pc-masthead-field pc-topic-link" {...actions(label, topic)} title={`Explore ${label}`}>
        {label}
      </button>
    ) : label && (
      <span className="pc-masthead-field" {...fieldMenu} tabIndex={fieldMenu ? 0 : undefined}>{label}</span>
    );
  }
  const topics = [
    ...(label ? [{ key: 'primary', label, topic, lang: undefined }] : []),
    ...buildPaperTopicTags(paper, 4, classification).flatMap(tag => {
      const target = resolvePaperTopic(tag.value);
      return target ? [{ key: tag.key, label: tag.label, topic: target, lang: tag.lang }] : [];
    }),
  ];
  if (!topics.length) return null;
  return (
    <section className="pc-about-section">
      <h3 className="pc-about-heading">Topics</h3>
      <ul className="pc-topics-pop-list">
        {topics.map(item => {
          const field = item.key === 'primary';
          const copy = (
            <>
              {desktop && <span className="pc-about-icon"><Lightbulb size={19} aria-hidden="true" /></span>}
              <span className="pc-topics-pop-copy">
                <span className="pc-topics-pop-name">{item.label}</span>{desktop && ' '}
                <span className="pc-topics-pop-kind">{field ? sourceLabel || 'Field' : 'Topic'}</span>
              </span>
            </>
          );
          return (
            <li key={item.key}>
              {item.topic ? (
                <button type="button" className="pc-topics-pop-item" lang={item.lang} data-kind={field ? 'field' : 'topic'} {...actions(item.label, item.topic)}>
                  {copy}
                  {desktop ? <CaretRight size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
                </button>
              ) : (
                <span className="pc-topics-pop-item" data-kind="field" {...fieldMenu} tabIndex={fieldMenu ? 0 : undefined}>{copy}</span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function AcceptedConference({ label }: { label: string }) {
  return (
    <span className="pc-chip pc-accepted" data-tone="blue">
      <SealCheck size={12} weight="bold" aria-hidden="true" />
      {label}
    </span>
  );
}

export function PaperRecordLinks({ paper, resources = paper.researchResources ?? [] }: { paper: Paper; resources?: PaperResearchResource[] }) {
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  if (!paper.doi && !resources.length) return null;
  return (
    <div className="pc-chips">
      {paper.doi && (
        <a className="pc-chip pc-chip--link external-action" href={safeDoiUrl(paper.doi)} target="_blank" rel="noopener noreferrer"
          onClick={event => event.stopPropagation()} title="Open the DOI record">
          <ExternalLinkIcon size={12} /> DOI
        </a>
      )}
      <AnimatePresence initial={false}>
        {resources.map(resource => {
          const { Icon: ResourceIcon, label } = resourceKinds[resource.kind as keyof typeof resourceKinds] || resourceKinds.material;
          return (
            <motion.a
              key={resource.id || `${resource.kind}:${resource.url || resource.title}`}
              className={`pc-chip pc-chip--link pc-linked-resource--${resource.kind}`}
              href={safeExternalUrl(resource.url) || undefined}
              target="_blank"
              rel="noopener noreferrer"
              onClick={event => event.stopPropagation()}
              title={resource.title}
              aria-label={`${label}: ${resource.title}`}
              initial={reduced ? { opacity: 0 } : { opacity: 0, transform: 'scale(0.92)' }}
              animate={{ opacity: 1, transform: 'scale(1)' }}
              exit={{ opacity: 0 }}
              transition={{ duration: reduced ? 0.1 : 0.24, ease: EASE_OUT_EXPO }}
            >
              <ResourceIcon size={12} /> {label}
            </motion.a>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

export type LibraryAccess = NonNullable<Awaited<ReturnType<typeof findInstitutionAccess>>>;
type Details = Source & {
  project?: Project | null;
  openCopy?: Awaited<ReturnType<typeof findOpenAccessCopy>>;
  onLibraryAccess?: (domain: string, access: LibraryAccess) => void;
};

/** The feed and a Reader opened directly share the existing per-DOI lookup
 * and its in-flight request. Do not retain the previous account's answer. */
function useRecordAccess({ paper, openCopy, onLibraryAccess }: Pick<Details, 'paper' | 'openCopy' | 'onLibraryAccess'>, desktop: boolean) {
  const { institution, user } = useAuth();
  // Older editor projects kept the PDF link without recording which version it opened.
  const record = accessTagForPaper(paper.openCopy === null ? { ...paper, pdfUrl: undefined } : paper, {
    openCopy: openCopy ?? paper.openCopy,
  });
  const doi = desktop && user && institution?.domain && record?.key !== 'open' && record?.key !== 'openCopy'
    ? paper.doi : null;
  const key = doi ? JSON.stringify([user?.uid, institution?.domain, doi]) : null;
  const [checked, setChecked] = useState<{ key: string; entitled: boolean } | null>(null);
  useEffect(() => {
    if (!key || !doi || !institution) return;
    let active = true;
    void findInstitutionAccess(doi, institution).then(answer => {
      if (!active) return;
      const entitled = answer?.status === 'entitled' && Boolean(answer.url);
      setChecked({ key, entitled });
      if (answer) onLibraryAccess?.(institution.domain, answer);
    });
    return () => { active = false; };
  }, [key, doi, institution, onLibraryAccess]);
  if (!desktop) return { access: record, checking: false };
  // A known paywall always resolves to a chip. Keep the line occupied while
  // checking coverage so neither the journal nor the next row moves.
  if (key && checked?.key !== key) return { access: null, checking: Boolean(record) };
  const library = key && checked?.entitled ? institutionLabel(institution) : null;
  return { access: desktopRecordAccess(record, library), checking: false };
}

export function PaperRecordDetails({ project, openCopy, onLibraryAccess, ...source }: Details) {
  const { paper, onAuthRequired } = source;
  const { publicRoute, open, desktop } = useRecordNavigation(source);
  const menu = useDesktopMenu();
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const review = reviewTagForPaper(paper);
  const { access, checking } = useRecordAccess({ paper, openCopy, onLibraryAccess }, desktop);
  const accepted = acceptedConferenceText(paper);
  const journalLink = desktop ? journalExplorerLink(paper) : null;
  const journal = desktop && (journalLink?.name || paper.journal?.trim());
  const projectId = project?.id || project?.code;
  function openProject(event: MouseEvent) {
    if (!project || !projectId) return;
    const paperId = paper.id.startsWith('arxiv:') ? paper.id.split(':')[1] : paper.id;
    const path = publicRoute(event)
      ? getPublicEntityPath('project', projectId, { includeName: true, name: project.acronym })
      : projectExplorerPath({ id: projectId, name: project.acronym!, funder: project.funder }, paperId);
    open(event, 'project', path);
  }

  // The previous account's access must disappear on the same render as an
  // account, institution or DOI change. Only the public chip waits for exit.
  const accessChip = access && (
    <motion.span
      key={access.key}
      className="pc-chip"
      data-access={desktop ? access.key : undefined}
      data-tone={access.tone}
      title={access.hint}
      initial={desktop ? false : reduced ? { opacity: 0 } : { opacity: 0, transform: 'scale(0.92)' }}
      animate={{ opacity: 1, transform: 'scale(1)' }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, transform: 'scale(0.92)' }}
      transition={{ duration: reduced ? 0.1 : 0.24, ease: EASE_OUT_EXPO }}
    >
      <StatusIcon status={access.key} /> {access.label}
    </motion.span>
  );
  const hasStatus = review || access || checking || accepted;
  const chips = (
    <>
      {review && (
        <span className="pc-chip" data-tone={review.tone} title={review.hint}>
          <StatusIcon status={review.key} /> {review.label}
        </span>
      )}{' '}
      {checking && <span className="pc-chip pc-access-pending" aria-hidden="true" />}
      {desktop ? accessChip : (
        <AnimatePresence mode="wait" initial={false}>{accessChip}</AnimatePresence>
      )}
    </>
  );
  const publication = (
    <>
      <span className="pc-about-icon"><ProfileMark type="journal" id={paper.venueId} size={36} iconSize={19} /></span>
      <span className="pc-topics-pop-copy">
        <span className="pc-topics-pop-kind">Published in</span>{' '}
        <span className="pc-topics-pop-name">{journal}</span>
      </span>{' '}
      {hasStatus && <span className="pc-chips">{chips}{accepted && <AcceptedConference label={accepted} />}</span>}
    </>
  );
  return (
    <>
      {journal ? (
        <section className="pc-about-section">
          <h3 className="visually-hidden">Published in</h3>
          {/* Only a journal with a page of its own is a control: the DOI has its link above. */}
          {journalLink ? (
            <button type="button" className="pc-topics-pop-item pc-publication" onClick={event => open(event, 'source', publicRoute(event)
              ? getPublicEntityPath('source', paper.venueId)
              : journalLink.path)}>
              {publication}
              <CaretRight size={14} aria-hidden="true" />
            </button>
          ) : <div className="pc-topics-pop-item pc-publication">{publication}</div>}
          {/* A button's own text is not a live region, so a late access answer is announced here. */}
          <p className="visually-hidden" aria-live="polite">{access?.hint}</p>
        </section>
      ) : hasStatus && (
        <section className="pc-about-section">
          <h3 className="pc-about-heading">Status</h3>
          <div className="pc-chips" aria-live={desktop ? 'polite' : undefined} aria-busy={checking || undefined}>{chips}</div>
          {accepted && <p className="pc-about-accepted"><AcceptedConference label={accepted} /></p>}
        </section>
      )}
      <PaperTopics {...source} />
      {project && (
        <section className="pc-about-section">
          <h3 className="pc-about-heading">Funding</h3>
          <ul className="pc-topics-pop-list">
            <li>
              <button
                type="button"
                className="pc-topics-pop-item"
                disabled={!projectId}
                {...menu('Project actions', trigger => (
                  <OpenEntityItems name={project.acronym} type="project" open={() => trigger.click()} disabled={!projectId} />
                ))}
                onClick={openProject}
              >
                {desktop && <span className="pc-about-icon"><Briefcase size={19} aria-hidden="true" /></span>}
                <span className="pc-topics-pop-copy">
                  <span className="pc-topics-pop-name">{project.acronym}</span>
                  <span className="pc-topics-pop-kind">{project.funderLevel || project.funder || 'Project'}</span>
                </span>
                {desktop ? <CaretRight size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
              </button>
            </li>
          </ul>
        </section>
      )}
      <AboutFollows
        paper={paper}
        onAuthRequired={() => onAuthRequired?.('follow')}
        onOpen={(event, institution) => {
          const name = followName(institution);
          const path = publicRoute(event)
            ? getPublicEntityPath('institution', institution.id, { includeName: true, name })
            : getFollowedEntityPath({ type: 'institution', canonicalId: institution.id, displayName: name });
          open(event, 'institution', path);
        }}
      />
    </>
  );
}
