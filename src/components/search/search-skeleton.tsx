import type { SearchScope } from '../../services/entity-search-service.ts';
import '../feed/skeleton-card.css';

/** Title and byline lengths, as a share of the row, so the wait does not read as a ruled form. */
const PAPER_ROWS = [[62, 34], [78, 26], [54, 38], [70, 30], [46, 24], [82, 36], [58, 28], [74, 32], [50, 26], [66, 36], [80, 24], [56, 30]];
const ENTITY_ROWS = [[44, 62], [58, 40], [36, 54]];

function SkeletonGroup({ rows, papers = false }: { rows: number[][]; papers?: boolean }) {
  return (
    <div className="search-section">
      <span className="search-section-title"><span className="sk-block" /></span>
      {rows.map(([title, byline], index) => (
        <span key={index} className="list-row">
          {!papers && <span className="search-visual sk-block" />}
          <span className="list-row-content">
            <span className="search-skeleton-line"><span className="sk-block" style={{ width: `${title}%` }} /></span>
            <span className="search-skeleton-line"><span className="sk-block" style={{ width: `${byline}%` }} /></span>
          </span>
        </span>
      ))}
    </div>
  );
}

/**
 * The Mac app's results before they have any words in them: the results' own
 * columns, groups and rows. With `onGone` the answer is already underneath, and
 * the rows dissolve in reading order over the ones that replace them
 * (search-page.css, "The answer arriving"), then report when they are gone.
 */
export function SearchSkeleton({ scope, onGone }: { scope: SearchScope; onGone?: () => void }) {
  return (
    <div
      className="search-skeleton"
      aria-hidden="true"
      data-leaving={onGone ? '' : undefined}
      onAnimationEnd={onGone && (event => { if (event.target === event.currentTarget) onGone(); })}
    >
      <div className="search-filtered-results">
        {scope === 'all' ? <>
          <div className="search-column"><SkeletonGroup papers rows={PAPER_ROWS} /></div>
          <div className="search-column">{[0, 1, 2].map(group => <SkeletonGroup key={group} rows={ENTITY_ROWS} />)}</div>
        </> : <SkeletonGroup papers={scope === 'papers'} rows={PAPER_ROWS} />}
      </div>
    </div>
  );
}
