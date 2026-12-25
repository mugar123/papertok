import { STAR_PATH } from '../../utils/star-path.ts';
import type { ConnectionKind } from './citation-index.ts';
import './skeleton-card.css';

/** Two title lines and a byline per paper, as shares of the row, so the wait does not read as a ruled form. */
const INDEX_ROWS = [[94, 58, 46], [88, 34, 62], [97, 71, 38], [82, 45, 54], [92, 26, 48], [86, 63, 58], [95, 40, 42], [90, 55, 64], [84, 30, 50], [96, 66, 44], [89, 48, 56], [93, 37, 60]];
const TABLE_ROWS = { reference: 5, citation: 8 };
/** Where the map's placeholders stand, as shares of the plot. */
const STARS = [[.06, .36], [.14, .7], [.24, .16], [.34, .5], [.45, .84], [.5, .28], [.62, .62], [.74, .14], [.8, .4]];

/** The index before its papers. With `leaving` they are already underneath, and it dissolves over them in reading order. */
export function IndexSkeleton({ leaving }: { leaving: boolean }) {
  return (
    <ul className="graph-index-rows graph-index-skeleton" aria-hidden="true" data-leaving={leaving ? '' : undefined}>
      {INDEX_ROWS.map(([first, second, byline], index) => (
        <li key={index} style={{ '--line': index }}>
          <span className="graph-index-entry">
            <svg className="graph-card-star" viewBox="0 0 24 24"><path d={STAR_PATH} /></svg>
            <span className="graph-index-meta"><span className="sk-block" /><span className="sk-block" /></span>
            <span className="graph-index-title">
              <span><span className="sk-block" style={{ width: `${first}%` }} /></span>
              <span><span className="sk-block" style={{ width: `${second}%` }} /></span>
            </span>
            <span className="graph-index-authors"><span className="sk-block" style={{ width: `${byline}%` }} /></span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function PlaceholderRow({ line }: { line?: number }) {
  return (
    <div className="graph-placeholder-row" style={line === undefined ? undefined : { '--line': line }}>
      <span className="sk-block" />
      <span className="graph-row-description"><span className="sk-block" /><span className="sk-block" /></span>
      <span className="sk-block graph-row-journal" />
      <span className="sk-block graph-row-year" /><span className="sk-block" />
    </div>
  );
}

export function TableColumns() {
  return (
    <>
      <span className="graph-row-journal" aria-hidden="true">Journal</span>
      <span className="graph-row-year" aria-hidden="true">Year</span>
      <span className="graph-row-count" aria-hidden="true">Citations</span>
    </>
  );
}

/** The list before its papers: its own sections, headings and rows, laid over the place they take. */
export function TableSkeleton({ sections, leaving }: { sections: { relation: ConnectionKind; label: string }[]; leaving: boolean }) {
  let line = 0;
  return (
    <div className="graph-table-wait" aria-hidden="true" data-leaving={leaving ? '' : undefined}>
      {sections.map(({ relation, label }) => (
        <div key={relation}>
          <div className="graph-table-head" style={{ '--line': line }}>
            <span className="graph-table-section">{label}</span>
            <TableColumns />
          </div>
          {Array.from({ length: TABLE_ROWS[relation] }, (_, index) => <PlaceholderRow key={index} line={line++} />)}
        </div>
      ))}
    </div>
  );
}

/** The map before its papers: stars with the two lines of their labels. */
export function MapSkeleton({ leaving }: { leaving: boolean }) {
  return (
    <div className="graph-map-skeleton" aria-hidden="true" data-leaving={leaving ? '' : undefined}>
      {STARS.map(([x, y], index) => (
        <span key={index} style={{ left: `${100 * x}%`, top: `${100 * y}%`, '--line': index }}>
          <svg className="graph-card-star" viewBox="0 0 24 24"><path d={STAR_PATH} /></svg>
          <span><span className="sk-block" /><span className="sk-block" /></span>
        </span>
      ))}
    </div>
  );
}
