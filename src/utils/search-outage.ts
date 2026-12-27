/**
 * Who actually failed when a search comes back incomplete, and how long the
 * outage is expected to last.
 *
 * The search page fans out to three different providers, and the banner used to
 * blame the wrong one: `institutions` comes from ROR and `projects` from
 * OpenAIRE, yet both could produce a sentence about OpenAlex — or, worse, the
 * page would announce that "the search is unavailable" while a list of results
 * sat right underneath it.
 *
 * This module holds the part of that decision that is pure: the section →
 * provider map, the summary of what went down, which filters it is true for,
 * and the wording of the wait. The component keeps the i18n and the rendering;
 * the caller supplies the rate-limit verdict, so nothing here has to import the
 * OpenAlex client.
 */

/** Which provider actually serves each search section. */
export const SECTION_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  papers: 'openalex',
  authors: 'openalex',
  topics: 'openalex',
  journals: 'openalex',
  institutions: 'ror',
  projects: 'openaire',
});

export const SOURCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  openalex: 'OpenAlex',
  arxiv: 'arXiv',
  openreview: 'OpenReview',
  ror: 'ROR',
  openaire: 'OpenAIRE',
});

/** Stable order, so a banner naming two providers never reshuffles them. */
const SOURCE_ORDER = ['openalex', 'arxiv', 'openreview', 'ror', 'openaire'];

/**
 * What the banner has to say, as facts rather than sentences. Returns null when
 * there is nothing to report.
 *
 * `involvesOpenAlex` and `rateLimited` are deliberately separate: a plain
 * timeout on papers involves OpenAlex without OpenAlex having limited anything,
 * and the two deserve different sentences — only one of them can promise a
 * time.
 *
 * `rateLimited` comes from the caller's live verdict, not from counting failed
 * sections. That matters because `topics` falls back to local concepts in
 * silence, so a section count underreports an outage; it is why the old
 * `>= 2` heuristic needed papers *and* authors to agree before naming anyone.
 *
 * The wait is returned as `retryAtMs`, an absolute instant. A duration frozen
 * at render time stops being true a second later; an instant lets the caller
 * recompute what is left whenever it repaints.
 *
 * `budgetPaused` is the Worker holding back OpenAlex searches for the day's
 * budget (`isOpenAlexBudgetRefusal`), not OpenAlex down. It promises no time,
 * because a new budget reading can reopen them at any moment, and it gives way
 * to `rateLimited`: once OpenAlex refuses the key, that is what the page says.
 *
 * `sectionSources` is who served each section in this answer, when it was not
 * the usual provider: a pasted OpenReview link is answered by OpenReview alone
 * in the papers section.
 */
export function describeSearchOutage({
  sections = [],
  sectionSources = SECTION_SOURCES,
  rateLimited = false,
  budgetPaused = false,
  retryAfterMs = 0,
  now = Date.now(),
}: { sections?: string[]; sectionSources?: Readonly<Record<string, string>>; rateLimited?: boolean; budgetPaused?: boolean; retryAfterMs?: number; now?: number } = {}) {
  const failedSections = sections.filter(section => section in sectionSources);
  const affected = new Set(failedSections.map(section => sectionSources[section]));
  if (rateLimited) affected.add('openalex');

  const sources = SOURCE_ORDER.filter(source => affected.has(source));
  if (sources.length === 0) return null;

  const sectionsBySource: Record<string, string[]> = {};
  for (const source of sources) {
    sectionsBySource[source] = failedSections
      .filter(section => sectionSources[section] === source);
  }

  const usableRetry = Number.isFinite(retryAfterMs) && retryAfterMs > 0;
  return {
    sources,
    sectionsBySource,
    sections: failedSections,
    involvesOpenAlex: affected.has('openalex'),
    rateLimited: Boolean(rateLimited),
    budgetPaused: Boolean(budgetPaused) && !rateLimited,
    retryAtMs: rateLimited && usableRetry ? now + retryAfterMs : null,
  };
}

/**
 * Whether the outage is still true for the view being looked at. Switching to
 * the Papers scope during an OpenAlex outage must keep the notice — it is
 * exactly the scope it describes.
 */
export function outageAffectsFilter(outage: ReturnType<typeof describeSearchOutage>, filter: string) {
  if (!outage) return false;
  if (filter === 'all') return true;
  // The section itself, for the answer another provider gave it.
  if (outage.sections.includes(filter)) return true;
  const source = SECTION_SOURCES[filter];
  return Boolean(source) && outage.sources.includes(source);
}

/**
 * The wait, in the coarsest unit that still tells the truth ("~45 s", "~15 min",
 * "~8 h"). The units read the same in both languages, so this needs no locale.
 *
 * Returns null when there is no figure to show — the banner then omits the
 * sentence rather than inventing an estimate.
 */
export function formatRetryDelay(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return null;

  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `~${Math.max(1, seconds)} s`;

  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `~${minutes} min`;

  return `~${Math.round(minutes / 60)} h`;
}

/**
 * "OpenAIRE", "ROR and OpenAIRE", "papers, authors and institutions".
 */
export function joinNames(words: (string | null | undefined)[]) {
  const list = (words || []).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}
