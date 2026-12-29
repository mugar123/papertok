import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from 'react';
import type { Paper } from '../models/paper.ts';
import { enrichmentStore, enrichPapersBatch } from '../services/open-alex-service.ts';
import { resolveWithin } from '../utils/async-timing.ts';
import { paperReferenceFor } from '../utils/explorer-paths.ts';
import { getOpenAlexEnrichmentId } from '../utils/feed-enrichment.ts';
import { authorIdentity, mergeAuthorIdentities } from '../utils/paper-author-identities.ts';
import { mergeWorkInstitutions } from '../utils/paper-institutions.ts';
import { aboutFollowTargets } from '../components/feed/about-follow-targets.ts';
import { isDesktop } from '../services/desktop.ts';
import { INSTITUTION_IMAGE_LIMIT, READER_INSTITUTIONS_SHOWN, warmInstitutionImages } from '../services/institution-image-service.ts';
import { AUTHOR_PORTRAIT_LIMIT, authorPortraitKey, warmAuthorPortraits } from '../services/author-portrait-service.ts';
import { visibleBylineAuthors } from './use-byline-images.ts';

// A retry on reopening runs without holding the document for a second time.
const ended = new Set<string>();

/** `settled` releases the text. `identified` also accounts for authors who may still gain a portrait. */
export function useReaderInstitutions<T extends Partial<Paper>>(paper: T, enabled = true) {
  const hasEvidence = paper.institutions?.some(institution => institution.displayName?.trim() || institution.display_name?.trim())
    || paper.authors?.some(author => typeof author !== 'string' && author.affiliation?.trim());
  const hasInstitutionIdentities = aboutFollowTargets(paper).length > 0;
  const missingIdentities = paper.authors?.some(author => {
    const identity = authorIdentity(author);
    return !identity.id && !identity.orcid;
  });
  const work = paperReferenceFor(paper.openAlexId || paper.id);
  // A complete header still follows a feed batch in flight, without starting another lookup.
  const needsLookup = !hasInstitutionIdentities || missingIdentities;
  const enrichmentId = enabled
    ? getOpenAlexEnrichmentId(work?.type === 'openalex' ? work.value : paper) : '';
  const key = enrichmentId ? `${paper.id ?? ''}\n${enrichmentId}` : '';
  const doiFallback = enrichmentId && !enrichmentId.startsWith('openalex:') && !enrichmentId.startsWith('doi:')
    ? getOpenAlexEnrichmentId({ doi: paper.doi }) : '';
  const store = useMemo(() => enrichmentStore(enrichmentId, doiFallback), [enrichmentId, doiFallback]);
  const enrichment = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const opening = useMemo(() => ({ key, retry: ended.has(key) }), [key]);
  // Once the author links can receive focus, only the institutions continue to follow the cache.
  const [byline, setByline] = useState<{ opening: typeof opening; authors?: Paper['authors'] } | null>(null);
  let prepared = byline?.opening === opening ? byline : null;
  if (key && !prepared && (opening.retry || enrichment || (hasEvidence && !missingIdentities))) {
    prepared = { opening, authors: enrichment?.authors };
    setByline(prepared);
  }
  const authorData = prepared?.authors;

  useEffect(() => {
    if (!key || !needsLookup || enrichment) return;
    let active = true;
    // The deadline releases the document. The cache keeps accepting verified institutions.
    void resolveWithin(enrichPapersBatch([enrichmentId], { timeoutMs: 4000, retries: 0 }), 1500, undefined).then(result => {
      ended.add(key);
      const oldest = ended.values().next().value;
      if (ended.size > 200 && oldest !== undefined) ended.delete(oldest);
      if (active && !result?.[enrichmentId]) {
        setByline(current => current?.opening === opening ? current : { opening });
      }
    });
    return () => { active = false; };
  }, [key, enrichmentId, enrichment, opening, needsLookup]);

  const readerPaper = useMemo(() => {
    if (!enrichment) return paper;
    let institutions = paper.institutions;
    if (enrichment.institutions?.length) {
      const known = aboutFollowTargets(paper);
      const incoming = aboutFollowTargets(enrichment);
      if (!hasInstitutionIdentities && (!hasEvidence || incoming.length)) {
        institutions = [...institutions ?? [], ...enrichment.institutions];
      } else if (institutions && incoming.length) {
        const merged = mergeWorkInstitutions(institutions, enrichment.institutions);
        const targets = aboutFollowTargets({ institutions: merged });
        if (targets.length !== known.length || targets.some((place, i) =>
          place.id !== known[i].id || place.externalIds?.ror !== known[i].externalIds?.ror)) {
          const unverified = institutions.filter(place => !aboutFollowTargets({ institutions: [place] }).length);
          institutions = [...merged, ...unverified];
        }
      }
    }
    const authors = paper.authors && authorData
      ? mergeAuthorIdentities(paper.authors, authorData, { affiliations: !hasEvidence })
      : paper.authors;
    return institutions === paper.institutions && authors === paper.authors
      ? paper
      : { ...paper, ...(institutions && { institutions }), ...(authors && { authors }) };
  }, [paper, enrichment, hasEvidence, hasInstitutionIdentities, authorData]);

  // Hidden institutions would queue ahead of visible authors in the shared OpenAlex client.
  const limit = isDesktop() ? READER_INSTITUTIONS_SHOWN : INSTITUTION_IMAGE_LIMIT;
  const imageKey = aboutFollowTargets(readerPaper).slice(0, limit).map(({ id }) => id).join('|');
  const warmImages = useEffectEvent(() => { void warmInstitutionImages(readerPaper, { limit }); });
  useEffect(() => {
    if (enabled && imageKey) warmImages();
  }, [enabled, imageKey]);

  const visible = visibleBylineAuthors(readerPaper);
  const portraitKey = visible.authors?.slice(0, AUTHOR_PORTRAIT_LIMIT).map(author => authorPortraitKey(authorIdentity(author))).filter(Boolean).join('|');
  const warmPortraits = useEffectEvent(() => { void warmAuthorPortraits(visible); });
  useEffect(() => {
    if (enabled && portraitKey) warmPortraits();
  }, [enabled, portraitKey]);

  const identified = !key || Boolean(prepared);
  return { paper: readerPaper, settled: Boolean(hasEvidence) || identified, identified };
}
