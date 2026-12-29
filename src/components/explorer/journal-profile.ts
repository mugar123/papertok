import type { Paper } from '../../models/paper.ts';
import { journalFollowId } from '../../utils/following.ts';

// These fields arrive with the existing OpenAlex source response. Neither an
// ISSN nor a publisher's name identifies the source for follows or navigation.
export interface JournalPublication {
  host_organization_name?: string | null;
  issn_l?: string | null;
  issn?: string[] | null;
}

function issn(value: unknown) {
  const parsed = typeof value === 'string' && /^(\d{4})-?(\d{3}[\dX])$/i.exec(value.trim());
  return parsed ? parsed[1] + '-' + parsed[2].toUpperCase() : '';
}

export function journalPublication({ host_organization_name, issn_l, issn: identifiers }: JournalPublication) {
  const publisher = typeof host_organization_name === 'string' ? host_organization_name.trim() : '';
  const linking = issn(issn_l);
  const others = Array.isArray(identifiers) ? [...new Set(identifiers.map(issn))].filter(id => id && id !== linking) : [];
  return { publisher, linking, others };
}

// Don't present unreported years as years with no papers.
export function journalYears(counts: { year: number; works_count: number }[] | undefined, currentYear: number) {
  return Array.isArray(counts) ? counts.filter(entry => entry && Number.isInteger(entry.year)
    && entry.year >= currentYear - 10 && entry.year <= currentYear
    && Number.isSafeInteger(entry.works_count) && entry.works_count >= 0) : [];
}

// A source query can also return papers merely hosted there, or a pinned
// paper from the previous view. Summarize only this journal's listed papers.
export function journalTopics(id: string, papers: Pick<Paper, 'venueId' | 'primaryTopic'>[]) {
  const topics = new Map<string, { id: string; display_name: string; count: number }>();
  for (const paper of papers) {
    const topic = paper.primaryTopic;
    if (!topic || typeof topic.display_name !== 'string' || typeof topic.id !== 'string') continue;
    const key = topic.id.trim().replace(/^https?:\/\/(?:api\.)?openalex\.org\/(?:topics\/)?/i, '').toUpperCase();
    const name = topic.display_name.trim();
    if (!name || !/^T\d+$/.test(key) || journalFollowId(paper.venueId) !== id) continue;
    const entry = topics.get(key);
    if (entry) entry.count++;
    else topics.set(key, { id: key, display_name: name, count: 1 });
  }
  return [...topics.values()].sort((a, b) => b.count - a.count).slice(0, 4);
}
