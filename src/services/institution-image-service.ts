import type { Paper } from '../models/paper.ts';
import type { OpenAlexInstitution } from './adapters/open-alex-types.ts';
import { aboutFollowTargets } from '../components/feed/about-follow-targets.ts';
import { wikimediaImage } from '../utils/external-url.ts';
import { institutionIconUrl } from '../utils/institution-icon.ts';
import { isDesktop } from './desktop.ts';
import { getEntityById, peekEntity } from './open-alex-service.ts';
import { fetchWikidataLogo, wikidataIdFromOpenAlexIds } from './wiki-service.ts';

export type InstitutionImageEntity = {
  homepage_url?: string | null;
  image_thumbnail_url?: string | null;
  ids?: { wikidata?: string | null };
};
export type InstitutionImage = { url: string; icon: boolean; sourceUrl?: string; ready?: boolean; width?: number; height?: number; incomplete?: boolean };
export const INSTITUTION_IMAGE_LIMIT = 5;
export const READER_INSTITUTION_IMAGE_SIZE = 88;
/** Desktop reader chips render logos in a 26px square rather than widening to 88px. */
export const DESKTOP_READER_INSTITUTION_IMAGE_SIZE = 26;
/** How many institutions a reader's byline shows before it is expanded. */
export const READER_INSTITUTIONS_SHOWN = 2;

type LoadedImage = {
  image: InstitutionImage;
  compact?: InstitutionImage;
  wide?: InstitutionImage;
  checkedPixels: number;
  cachedOnly: boolean;
  expires: number;
  retryAt: number;
};
const loaded = new Map<string, LoadedImage>();
const logos = new Map<string, Promise<InstitutionImage | null>>();
// Confirmed empty Wikidata logo lookups (HTTP 200 with no P154/P94/P158) stay cached briefly.
const missedLogos = new Map<string, number>();
const pending = new Map<string, { cachedOnly: boolean; pixels: number; attempted: Set<string>; promise: Promise<LoadedImage | null> }>();
// What gave no image in this session, by source key, or by id for an institution whose record could
// not be read: an opening does not wait for it again.
const missed = new Set<string>();

function rememberMissed(key: string) {
  missed.add(key);
  const oldest = missed.values().next().value;
  if (missed.size > 128 && oldest !== undefined) missed.delete(oldest);
}

function cachedImage(key: string) {
  const cached = loaded.get(key);
  if (cached && cached.expires <= Date.now()) loaded.delete(key);
  else return cached;
}

const DESKTOP_MIN_LOGO_PIXELS = 48;
const DESKTOP_MAX_UPSCALE = 1.75;
const DESKTOP_WIDE_LOGO_ASPECT = 2.5;
// Drawn larger than this against the display's own pixels, a small icon shows its source pixels.
const DESKTOP_MAX_DRAWN_ENLARGEMENT = 1.25;
const SHORT_RETRY_MS = 300_000;

// A smaller image than asked for is looked for again after five minutes.
function retryDue(cached: LoadedImage) {
  return cached.retryAt > 0 && cached.retryAt <= Date.now();
}

function minimumDesktopPixels(pixels: number) {
  return Math.max(DESKTOP_MIN_LOGO_PIXELS, Math.min(128, Math.ceil(pixels / DESKTOP_MAX_UPSCALE)));
}

function desktopImageMeetsFloor(image: InstitutionImage | null | undefined, pixels: number) {
  return Boolean(image?.ready && Math.max(image.width ?? 0, image.height ?? 0) >= minimumDesktopPixels(pixels));
}

/** The longest side, in CSS pixels, at which a decoded logo stays sharp on this display. Undefined on the web. */
export function sharpLogoSize(image: InstitutionImage | null | undefined) {
  const longest = Math.max(image?.width ?? 0, image?.height ?? 0);
  if (!isDesktop() || !longest) return undefined;
  return longest * DESKTOP_MAX_DRAWN_ENLARGEMENT / (globalThis.devicePixelRatio || 1);
}

function isWideLogo(image: InstitutionImage | null | undefined) {
  if (!image?.width || !image?.height) return false;
  return Math.max(image.width / image.height, image.height / image.width) > DESKTOP_WIDE_LOGO_ASPECT;
}

function pickLarger(candidate: InstitutionImage, current: InstitutionImage | undefined) {
  if (!current) return candidate;
  const candidateMax = Math.max(candidate.width ?? 0, candidate.height ?? 0);
  const currentMax = Math.max(current.width ?? 0, current.height ?? 0);
  if (candidateMax !== currentMax) return candidateMax > currentMax ? candidate : current;
  return current.incomplete && !candidate.incomplete ? candidate : current;
}

function selectCachedImage(cached: LoadedImage, pixels: number): InstitutionImage | null {
  if (!isDesktop()) return cached.image;
  if (cached.compact && desktopImageMeetsFloor(cached.compact, pixels)) return cached.compact;
  if (cached.wide && desktopImageMeetsFloor(cached.wide, pixels)) return cached.wide;
  // Any verified logo accepted for compact rows (>= 48 px) stays available in
  // larger or zoomed slots when no higher-resolution logo exists. The hero draws it no
  // larger than sharpLogoSize allows.
  if (cached.compact && desktopImageMeetsFloor(cached.compact, 0)) return cached.compact;
  if (cached.wide && desktopImageMeetsFloor(cached.wide, 0)) return cached.wide;
  return null;
}

function isEntryAdequate(cached: LoadedImage, pixels: number) {
  if (!isDesktop()) return Boolean(cached.image.ready && Math.max(cached.image.width ?? 0, cached.image.height ?? 0) >= pixels);
  return Boolean(cached.compact && !cached.compact.incomplete && desktopImageMeetsFloor(cached.compact, pixels));
}

function institutionImageIsAdequate(image: InstitutionImage | null | undefined, pixels: number) {
  if (!image?.ready || image.incomplete) return false;
  if (isDesktop()) return desktopImageMeetsFloor(image, pixels) && !isWideLogo(image);
  return Math.max(image.width ?? 0, image.height ?? 0) >= pixels;
}

export function institutionImageSources(entity: InstitutionImageEntity | null | undefined, pixels = 28 * (globalThis.devicePixelRatio || 1),
  { stale = false }: { stale?: boolean } = {},
) {
  const icon = institutionIconUrl(entity?.homepage_url);
  // OpenAlex exposes the article illustration here. It can be a campus,
  // a portrait, or the brand of an organisation that no longer exists.
  const linked = isDesktop() ? '' : wikimediaImage(entity?.image_thumbnail_url);
  const qid = wikidataIdFromOpenAlexIds(entity?.ids);
  const key = `${icon}\n${linked}\n${qid}`;
  const cached = cachedImage(key);
  const visibleCached = cached ? selectCachedImage(cached, pixels) : null;
  const image: InstitutionImage | null = cached ? visibleCached : (isDesktop() ? null : icon ? { url: icon, icon: true } : linked ? { url: linked, icon: false } : null);
  const adequate = cached !== undefined && isEntryAdequate(cached, pixels);
  const due = cached !== undefined && !adequate && retryDue(cached);
  // An image due for another look is settled only for a caller that shows it while that look happens.
  const settled = Boolean(cached && (adequate || (stale || !due) && cached.checkedPixels >= pixels && !cached.cachedOnly));
  const settledImage = settled ? visibleCached : null;
  return { key, icon, linked, qid, image, settledImage, settled, due };
}

function sameSlot(a: InstitutionImage | undefined, b: InstitutionImage | undefined) {
  return a?.url === b?.url && a?.width === b?.width && a?.height === b?.height && a?.incomplete === b?.incomplete;
}

function rememberInstitutionImages(key: string, compact: InstitutionImage | undefined, wide: InstitutionImage | undefined, primary: InstitutionImage) {
  const previous = cachedImage(key);
  const mergedCompact = compact ? pickLarger(compact, previous?.compact) : previous?.compact;
  const mergedWide = wide ? pickLarger(wide, previous?.wide) : previous?.wide;
  const mergedImage = pickLarger(primary, previous?.image);
  const kept = previous
    && sameSlot(previous.image, mergedImage)
    && sameSlot(previous.compact, mergedCompact)
    && sameSlot(previous.wide, mergedWide)
    ? previous : undefined;
  loaded.delete(key);
  loaded.set(key, {
    image: mergedImage,
    ...(mergedCompact ? { compact: mergedCompact } : {}),
    ...(mergedWide ? { wide: mergedWide } : {}),
    checkedPixels: kept ? kept.checkedPixels : 0,
    cachedOnly: kept ? kept.cachedOnly : true,
    expires: kept ? kept.expires : Date.now() + 86_400_000,
    retryAt: kept ? kept.retryAt : 0,
  });
  const oldest = loaded.keys().next().value;
  if (loaded.size > 128 && oldest !== undefined) loaded.delete(oldest);
  return loaded.get(key)!;
}

export function forgetInstitutionImage(key: string, url: string) {
  const cached = loaded.get(key);
  if (!cached) return;
  if (cached.image.url === url || cached.compact?.url === url || cached.wide?.url === url) loaded.delete(key);
}

function institutionLogo(qid: string) {
  const missedUntil = missedLogos.get(qid);
  if (missedUntil !== undefined) {
    if (missedUntil > Date.now()) return Promise.resolve(null);
    missedLogos.delete(qid);
  }
  const asking = logos.get(qid);
  if (asking) return asking;
  const request = fetchWikidataLogo(qid).then(image => {
    if (!image) {
      missedLogos.set(qid, Date.now() + SHORT_RETRY_MS);
      const oldest = missedLogos.keys().next().value;
      if (missedLogos.size > 200 && oldest !== undefined) missedLogos.delete(oldest);
      return null;
    }
    return {
      url: image.thumbnail,
      sourceUrl: image.imageSourceUrl,
      icon: false,
      ...(image.incomplete ? { incomplete: true } : {}),
    };
  }, () => null).finally(() => { logos.delete(qid); });
  logos.set(qid, request);
  return request;
}

function decodeImage(candidate: InstitutionImage): Promise<InstitutionImage | null> {
  return new Promise(resolve => {
    const image = new Image();
    let settled = false;
    const timeout = setTimeout(() => finish(false), 10_000);
    function finish(ready: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      image.onload = null;
      image.onerror = null;
      if (!ready) image.src = '';
      resolve(ready && image.naturalWidth > 0 && image.naturalHeight > 0
        ? { ...candidate, ready: true, width: image.naturalWidth, height: image.naturalHeight } : null);
    }
    image.decoding = 'async';
    image.fetchPriority = 'low';
    image.referrerPolicy = 'no-referrer';
    if (candidate.icon) image.crossOrigin = 'anonymous';
    image.onload = () => { void image.decode().then(() => finish(true), () => finish(false)); };
    image.onerror = () => finish(false);
    image.src = candidate.url;
  });
}

function isSameIconSource(cachedUrl: string, candidateUrl: string) {
  return cachedUrl === candidateUrl
    || cachedUrl.startsWith(`${candidateUrl}&retry=`)
    || cachedUrl.startsWith(`${candidateUrl}?retry=`);
}

export async function resolveInstitutionImage(entity: InstitutionImageEntity | null | undefined, pixels: number,
  { cachedOnly = false, attempted = new Set<string>() }: { cachedOnly?: boolean; attempted?: Set<string> } = {},
): Promise<InstitutionImage | null> {
  const sources = institutionImageSources(entity, pixels);
  const cached = cachedImage(sources.key);
  if (cached && (isEntryAdequate(cached, pixels)
    || (cachedOnly || !retryDue(cached)) && cached.checkedPixels >= pixels && (cachedOnly || !cached.cachedOnly))) return selectCachedImage(cached, pixels);
  // A speculative byline warmup cannot ask for P154. Don't publish the
  // favicon as final while the primary source is still unknown.
  if (isDesktop() && cachedOnly && sources.qid) return null;
  const existing = pending.get(sources.key);
  if (existing) {
    for (const url of attempted) existing.attempted.add(url);
    const entry = await existing.promise;
    if (entry && ((existing.pixels >= pixels && (cachedOnly || !existing.cachedOnly)) || isEntryAdequate(entry, pixels))) {
      return selectCachedImage(entry, pixels);
    }
    if (!entry && existing.pixels >= pixels && (cachedOnly || !existing.cachedOnly)) return null;
    return resolveInstitutionImage(entity, pixels, { cachedOnly, attempted: existing.attempted });
  }
  const retryToken = cached && retryDue(cached) ? cached.retryAt : 0;
  const request = (async (): Promise<LoadedImage | null> => {
    let best: InstitutionImage | null = cached?.image ?? null;
    let compact: InstitutionImage | undefined = cached?.compact;
    let wide: InstitutionImage | undefined = cached?.wide;
    const wikiCandidate = [best, compact, wide].find(item => item?.sourceUrl);
    if (wikiCandidate && !wikiCandidate.incomplete && sources.qid) attempted.add(`qid:${sources.qid}`);
    const candidates: InstitutionImage[] = [];
    if (sources.icon) candidates.push({ url: sources.icon, icon: true });
    if (sources.linked) candidates.push({ url: sources.linked, icon: false });
    const hasAdequate = () => isDesktop()
      ? institutionImageIsAdequate(compact, pixels)
      : institutionImageIsAdequate(best, pixels);
    async function consider(candidate: InstitutionImage | null, { refresh = false }: { refresh?: boolean } = {}) {
      if (!candidate || attempted.has(candidate.url)) return;
      // An already-decoded image that returned complete needs no second decode, but keep its updated incomplete state.
      if (!refresh) {
        const matches = (entry: InstitutionImage | undefined) => Boolean(entry
          && (candidate.icon ? isSameIconSource(entry.url, candidate.url) : entry.url === candidate.url));
        if (wide && matches(wide)) {
          if (!candidate.incomplete && wide.incomplete) {
            wide = { ...wide, incomplete: undefined };
            if (best?.url === wide.url) best = wide;
          }
          return;
        }
        if (compact && matches(compact)) {
          if (!candidate.incomplete && compact.incomplete) {
            compact = { ...compact, incomplete: undefined };
            if (best?.url === compact.url) best = compact;
          }
          return;
        }
        if (best && matches(best)) {
          if (!candidate.incomplete && best.incomplete) best = { ...best, incomplete: undefined };
          return;
        }
      }
      attempted.add(candidate.url);
      const decoded = await decodeImage(candidate);
      if (!decoded) return;
      best = pickLarger(decoded, best ?? undefined);
      if (isWideLogo(decoded)) wide = pickLarger(decoded, wide);
      else compact = pickLarger(decoded, compact);
    }
    async function considerLogo() {
      if (cachedOnly || !sources.qid || attempted.has(`qid:${sources.qid}`)) return;
      attempted.add(`qid:${sources.qid}`);
      await consider(await institutionLogo(sources.qid));
    }
    if (isDesktop()) await considerLogo();
    for (const candidate of candidates) {
      if (hasAdequate()) break;
      await consider(candidate);
    }
    if (!hasAdequate()) await considerLogo();
    // On a due retry, request the site icon with a fresh query parameter so Chromium's
    // in-document image cache cannot reuse an expired 48px bitmap already on screen.
    if (retryToken && !hasAdequate() && sources.icon && !attempted.has(sources.icon)) {
      const refreshUrl = `${sources.icon}${sources.icon.includes('?') ? '&' : '?'}retry=${retryToken}`;
      await consider({ url: refreshUrl, icon: true }, { refresh: true });
    }
    if (!best) {
      if (!cachedOnly) rememberMissed(sources.key);
      return null;
    }
    const entry = rememberInstitutionImages(sources.key, compact, wide, best);
    entry.checkedPixels = Math.max(entry.checkedPixels, pixels);
    entry.cachedOnly = cachedOnly;
    entry.expires = Date.now() + 86_400_000;
    const retryNeeded = !hasAdequate() || (entry.checkedPixels > pixels && !isEntryAdequate(entry, entry.checkedPixels));
    entry.retryAt = retryNeeded ? Date.now() + SHORT_RETRY_MS : 0;
    return entry;
  })().finally(() => { pending.delete(sources.key); });
  pending.set(sources.key, { cachedOnly, pixels, attempted, promise: request });
  const entry = await request;
  return entry ? selectCachedImage(entry, pixels) : null;
}

/** Whether the byline can show its logos at once: each has been chosen in this session, or found missing. */
export function institutionImagesPrepared(paper: Partial<Paper>, { limit = INSTITUTION_IMAGE_LIMIT }: { limit?: number } = {}) {
  const size = isDesktop() ? DESKTOP_READER_INSTITUTION_IMAGE_SIZE : READER_INSTITUTION_IMAGE_SIZE;
  const pixels = size * (globalThis.devicePixelRatio || 1);
  return aboutFollowTargets(paper).slice(0, limit).every(({ id }) => {
    if (!id || !/^I\d+$/.test(id)) return true;
    const entity: OpenAlexInstitution | null = peekEntity('institution', id);
    if (!entity) return missed.has(id);
    const { key, settled } = institutionImageSources(entity, pixels, { stale: true });
    return settled || missed.has(key);
  });
}

/** Prepare only the institutions the reader will show; card warming never looks up missing metadata. */
export async function warmInstitutionImages(paper: Partial<Paper>, { cachedOnly = false, limit = INSTITUTION_IMAGE_LIMIT }: { cachedOnly?: boolean; limit?: number } = {}) {
  const size = isDesktop() ? DESKTOP_READER_INSTITUTION_IMAGE_SIZE : READER_INSTITUTION_IMAGE_SIZE;
  await Promise.allSettled(aboutFollowTargets(paper).slice(0, limit).map(async ({ id }) => {
    if (!id || !/^I\d+$/.test(id)) return;
    const entity: OpenAlexInstitution | null = peekEntity('institution', id) ?? (!cachedOnly ? await getEntityById('institution', id).catch(() => null) : null);
    // Read from the cache again: a record served stale is one the byline will not have at its first render either.
    if (!cachedOnly && !peekEntity('institution', id)) rememberMissed(id);
    if (entity) await resolveInstitutionImage(entity, size * (globalThis.devicePixelRatio || 1), { cachedOnly });
  }));
}
