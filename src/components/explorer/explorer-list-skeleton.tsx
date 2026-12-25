import { useState, type Ref } from 'react';

/** A row of the papers list before it has any words in it (entity-explorer.css, "Skeleton loading"). */
function ExplorerSkeletonRow({ opening }: { opening?: boolean }) {
  return (
    <div className="list-row ex-skel-row" data-opening={opening || undefined} aria-hidden="true">
      <div className="ex-skel ex-skel-kicker"></div>
      <div className="ex-skel ex-skel-title"></div>
      <div className="ex-skel ex-skel-title"></div>
      <div className="ex-skel ex-skel-dots"></div>
    </div>
  );
}

/**
 * The papers list while its first page loads. Rows drawn with the page's own skeleton (`opening`)
 * stay when the header lands, and keep their turn in its shimmer.
 */
export function ExplorerSkeletonRows({ opening }: { opening?: boolean }) {
  const [drawnWithPage] = useState(opening);
  return [1, 2, 3, 4, 5].map(n => <ExplorerSkeletonRow key={n} opening={drawnWithPage} />);
}

/** A card of the authors list before it has any words in it. */
export function ExplorerAuthorSkeletonCard() {
  return (
    <div className="ee-author-card ex-skel-row" aria-hidden="true">
      <div className="ee-author-icon ex-skel ex-skel-avatar"></div>
      <div className="ee-author-info">
        <div className="ex-skel ex-skel-name-line"></div>
        <div className="ex-skel ex-skel-sub ex-skel-sub--short"></div>
      </div>
    </div>
  );
}

const FOOT_ROWS = [1, 2, 3];

/**
 * The foot of an Explorer list while it has more pages: a few skeleton rows
 * shaped like the list's own, where the next page's rows will mount and arrive
 * (entity-explorer.css, "The rows arriving"). It is also the sentinel whose
 * coming into view asks for that page (explorer-list-foot.ts). The skeleton's
 * light runs only while a page loads (`loading`).
 */
export function ExplorerListFoot({ list, loading, ref }: { list: 'papers' | 'authors'; loading: boolean; ref: Ref<HTMLDivElement> }) {
  const Row = list === 'papers' ? ExplorerSkeletonRow : ExplorerAuthorSkeletonCard;
  return (
    <div ref={ref} className="explorer-list-foot" data-loading={loading ? '' : undefined}>
      {FOOT_ROWS.map(n => <Row key={n} />)}
    </div>
  );
}
