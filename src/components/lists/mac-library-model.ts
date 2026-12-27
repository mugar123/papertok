import type { Paper } from '../../models/paper.ts';
import type { OwnList } from '../../utils/own-lists.ts';
import { getPaperFieldClassification } from '../../utils/paper-topic-tags.ts';

export const PRIVATE_LIST_IDS: ReadonlySet<string> = new Set(['__favorites__', '__read__', '__read_later__']);

export const LIST_ROW_BATCH = 12;
const DESKTOP_LIST_ROW_MIN_HEIGHT_PX = 76;

/**
 * How many rows a desktop list mounts on first paint so every visible row plus
 * scroll buffer is present immediately while long lists still defer the tail.
 */
export function initialListRowBatch(viewportHeight?: number) {
  if (!viewportHeight || viewportHeight <= 0) return LIST_ROW_BATCH;
  return Math.max(LIST_ROW_BATCH, Math.ceil(viewportHeight / DESKTOP_LIST_ROW_MIN_HEIGHT_PX) + 6);
}

export type DropPosition = { target: string; after: boolean };

export function dropItems(order: string[], selected: Set<string>, { target, after }: DropPosition) {
  const rest = order.filter(id => !selected.has(id));
  const index = rest.indexOf(target);
  if (index < 0) return order;
  rest.splice(index + Number(after), 0, ...order.filter(id => selected.has(id)));
  return rest;
}

export function inSavedOrder<T>(items: T[], order: string[], id: (item: T) => string) {
  if (!order.length) return items;
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...items].sort((a, b) => (rank.get(id(a)) ?? Infinity) - (rank.get(id(b)) ?? Infinity));
}

export function moveItems(order: string[], selected: Set<string>, by: 1 | -1) {
  const result = [...order];
  for (let i = by === 1 ? order.length - 2 : 1; i >= 0 && i < order.length; i -= by) {
    if (selected.has(result[i]) && !selected.has(result[i + by])) {
      [result[i], result[i + by]] = [result[i + by], result[i]];
    }
  }
  return result;
}

export function filterFolders(lists: OwnList[], query: string) {
  const term = query.trim().toLowerCase();
  return term ? lists.filter(list => (list.name || 'Untitled list').toLowerCase().includes(term)) : lists;
}

export type PaperFilter = { query: string; tag: string; notes: boolean; sort: string };
export const initialFilter: PaperFilter = { query: '', tag: '', notes: false, sort: 'List order' };

export function filterPapers(ids: string[], paperFor: (id: string) => Partial<Paper> | undefined,
  recordFor: (id: string) => { note?: string; tags?: string[] } | undefined, filter: PaperFilter) {
  const tags = new Map<string, number>();
  let notes = 0;
  const query = filter.query.trim().toLowerCase();
  const visible = ids.filter(id => {
    const record = recordFor(id);
    const annotated = Boolean(record?.note?.trim());
    if (annotated) notes++;
    for (const tag of new Set(record?.tags)) tags.set(tag, (tags.get(tag) ?? 0) + 1);
    if ((filter.notes && !annotated) || (filter.tag && !record?.tags?.includes(filter.tag))) return false;
    if (!query) return true;
    const paper = paperFor(id);
    return [paper?.title, paper?.journal, paper?.year, paper && getPaperFieldClassification(paper)?.label,
      paper?.authors?.map(author => typeof author === 'string' ? author : author.name).join(' '),
      record?.note, record?.tags?.join(' ')].join(' ').toLowerCase().includes(query);
  });
  if (filter.sort !== 'List order') visible.sort((a, b) => {
    const first = paperFor(a);
    const second = paperFor(b);
    if (filter.sort === 'Title') return first?.title && second?.title
      ? first.title.localeCompare(second.title, 'en') : Number(Boolean(second?.title)) - Number(Boolean(first?.title));
    if (!first?.year || !second?.year) return Number(Boolean(second?.year)) - Number(Boolean(first?.year));
    return (Number(first.year) - Number(second.year)) * (filter.sort === 'Newest first' ? -1 : 1);
  });
  return { visible, notes, tags };
}

// Hit-test the original slots. A neighbour sliding under the pointer must not
// change the destination again while the pointer is still.
export function dropAtSlot(order: string[], selected: Set<string>, source: string, slot: number): DropPosition | null {
  const start = order.indexOf(source);
  if (slot === start || start < 0) return null;
  const after = slot > start;
  for (let i = slot; i !== start; i += after ? -1 : 1) {
    if (!selected.has(order[i])) return { target: order[i], after };
  }
  return null;
}
