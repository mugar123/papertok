import type { RefObject, MouseEvent as ReactMouseEvent, HTMLAttributes } from 'react';
import { memo, useId, useLayoutEffect, useRef } from 'react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { Crosshair } from '@phosphor-icons/react/dist/csr/Crosshair';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { authorsLine, relationInk } from './citation-index.ts';
import { IndexSkeleton } from './connection-skeleton.tsx';
import { LoadConnections } from './load-connections.tsx';
import { getCitationGraphDoi } from '../../services/citation-graph-service.ts';
import { desktopShortcut, platformKeys } from '../../services/desktop.ts';
import { doubleClickInterval } from '../../utils/double-click.ts';
import { STAR_PATH } from '../../utils/star-path.ts';
import ScientificText from '../scientific-text.ts';
import { Button } from '../ui/button.tsx';
import { Input } from '../ui/input.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { Tabs, TabsList, TabsTrigger } from '../ui/tabs.tsx';
import type { ConnectionEntry, ConnectionFilter, filterConnections } from './citation-index.ts';
import './citation-index.css';

type Results = ReturnType<typeof filterConnections>;

type IndexProps = {
  rows: Results['rows'];
  /** `null` until the first papers are in, when nothing has been counted. */
  counts: Results['counts'] | null;
  /** Each row's place in the cascade while the skeleton gives way to it. */
  arriving: ReadonlyMap<string, number> | null;
  filter: ConnectionFilter;
  selection?: ConnectionEntry;
  onOpen: (entry: ConnectionEntry, origin: HTMLElement) => void;
  onCentre: (entry: ConnectionEntry) => void;
  centreDisabled: boolean;
  count: number;
  offMap: number;
  busy: boolean;
  canLoad: boolean;
  /** The last page did not load, so the button asks for it again. */
  retry: boolean;
  /** Why the rest is missing, or an empty string. */
  notice: string;
  search: RefObject<HTMLInputElement | null>;
  locale: string;
  onLoad: () => void;
  onChange: (filter: ConnectionFilter, animate?: boolean) => void;
  onSelect: (entry: ConnectionEntry, event: ReactMouseEvent<HTMLButtonElement>) => void;
  rowProps: (entry: ConnectionEntry) => HTMLAttributes<HTMLButtonElement>;
};

type Controls = Pick<IndexProps, 'filter' | 'counts' | 'search' | 'locale' | 'onChange' | 'count'> & {
  variant: 'map' | 'list';
  shown: number;
  openFirst: () => void;
};

export function ConnectionControls({ variant, filter, counts, count, shown, search, locale, onChange, openFirst }: Controls) {
  const { group, scope, query, order } = filter;
  const unmapped = scope === 'unmapped';
  const reset = (event: ReactMouseEvent) => {
    onChange({ order, scope: 'all', query: '' }, event.detail > 0);
    search.current?.focus();
  };
  const sort = (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" variant="ghost" aria-label={`Sort connections: ${order}`}>{order}<CaretDown size={13} /></Button>} />
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={order} onValueChange={(value: ConnectionFilter['order']) => onChange({ ...filter, order: value })}>
          {(['Most cited', 'Newest first', 'Oldest first'] as const).map(name =>
            <DropdownMenuRadioItem value={name} key={name} closeOnClick>{name}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const field = (
    <div className="graph-index-search">
      <MagnifyingGlass size={16} aria-hidden="true" />
      <Input type="search" ref={search} aria-label="Find connections" aria-keyshortcuts={platformKeys('Meta+F')} placeholder="Find a paper or author" value={query}
        onChange={event => onChange({ ...filter, query: event.target.value })}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && shown) {
            event.preventDefault();
            openFirst();
          }
        }} />
      {query ? <Button size="icon-sm" variant="ghost" aria-label="Clear search" onClick={() => {
        onChange({ ...filter, query: '' });
        search.current?.focus();
      }}><X size={14} /></Button> : <kbd aria-hidden="true">{desktopShortcut('⌘F')}</kbd>}
    </div>
  );
  const tabs = !unmapped && (
    <Tabs value={scope} onValueChange={(value, details) => {
      if (value === 'all' || value === 'references' || value === 'citations') {
        onChange({ ...filter, scope: value }, details.event instanceof MouseEvent && details.event.detail > 0);
      }
    }}>
      <TabsList aria-label="Filter connections">
        {(['all', 'references', 'citations'] as const).map(name => (
          <TabsTrigger key={name} value={name}>
            {name === 'all' ? 'All' : name === 'references' ? 'References' : 'Citations'}
            {counts && <span>{counts[name].toLocaleString(locale)}</span>}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
  const subset = group || unmapped;
  const back = (
    <Button variant="ghost" size="sm" onClick={reset}><ArrowLeft size={15} />All connections</Button>
  );
  const description = subset && (
    <p className="graph-index-subset">
      {group ? `${group.size} ${group.size === 1 ? 'paper' : 'papers'} at this point` : 'Missing a year or citation count'}
    </p>
  );

  if (variant === 'list') return (
    <div className="graph-table-controls">
      {subset && <div className="graph-table-subset">{back}{description}</div>}
      {tabs}
      {field}
      {sort}
    </div>
  );
  return (
    <>
      <div className="graph-index-heading">
        {subset ? back : <h3>Connections {counts && <span>{count.toLocaleString(locale)}</span>}</h3>}
        {sort}
      </div>
      {description}
      {field}
      {tabs}
    </>
  );
}

function describeConnection({ paper, relation }: ConnectionEntry, locale: string) {
  const cited = paper.citationCountKnown && paper.citationCount != null
    ? `${paper.citationCount.toLocaleString(locale)} ${paper.citationCount === 1 ? 'citation' : 'citations'}` : 'Citations unknown';
  const direction = relation === 'reference' ? 'Cited by this paper' : 'Cites this paper';
  return { direction, cited };
}

const IndexEntryBody = memo(function IndexEntryBody({ entry, locale, titleId }: { titleId: string; entry: ConnectionEntry; locale: string }) {
  const { paper, relation } = entry;
  const { direction, cited } = describeConnection(entry, locale);
  const authors = authorsLine(paper);
  return (
    <>
      <svg className="graph-card-star" data-relation={relation} viewBox="0 0 24 24" aria-hidden="true"><path d={STAR_PATH} /></svg>
      <span className="graph-index-meta">
        <span className="sr-only">{direction}, </span>
        <span className="graph-index-year">{paper.year || 'Year unknown'}</span>
        <span>{cited}</span>
      </span>
      <span id={titleId} className="graph-index-title" lang={paper.language}><ScientificText>{paper.title}</ScientificText></span>
      {authors && <span className="graph-index-authors">{authors}</span>}
    </>
  );
});

export function CitationIndexPanel({ rows, counts, arriving, count, offMap, filter, busy, canLoad, retry, notice, search, locale, onChange, onLoad, onSelect, rowProps, selection, onOpen, onCentre, centreDisabled }: IndexProps) {
  const scroller = useRef<HTMLUListElement>(null);
  const pressed = useRef<{ entry: ConnectionEntry; at: number }>(null);
  const { group, scope, query, order } = filter;
  const unmapped = scope === 'unmapped';
  const selectedKey = selection?.key;
  const id = useId();
  useLayoutEffect(() => {
    if (!scroller.current) return;
    scroller.current.scrollTop = 0;
    scroller.current.querySelector('.graph-picked')?.scrollIntoView({ block: 'nearest' });
  }, [scope, query, order, group]);
  useLayoutEffect(() => {
    const row = scroller.current?.querySelector<HTMLElement>('.graph-picked');
    if (!row) return;
    row.querySelector<HTMLButtonElement>('.graph-index-entry')?.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }, [selectedKey]);

  return (
    <aside className="graph-index" aria-label="Connected papers">
      <ConnectionControls variant="map" filter={filter} counts={counts} count={count} shown={rows.length}
        search={search} locale={locale} onChange={onChange}
        openFirst={() => {
          const first = scroller.current?.querySelector<HTMLButtonElement>(`[data-open-key="${CSS.escape(rows[0].key)}"]`);
          if (first) onOpen(rows[0], first);
        }} />
      <span className="sr-only" role="status">{busy ? 'Loading connections…'
        : `${rows.length} ${rows.length === 1 ? 'connection' : 'connections'} shown.`}</span>
      <span className="sr-only" aria-live="polite">{notice}</span>
      <div className="graph-index-results">
        <ul className="graph-index-rows" aria-label="Connection results" ref={scroller} aria-busy={busy}
          onClickCapture={event => {
            // Selecting moves the rows, so the second half of a double click can land
            // on another control. It opens the row that the first half pressed.
            const first = pressed.current;
            pressed.current = null;
            if (event.detail < 2 || !first || event.timeStamp - first.at > doubleClickInterval()) return;
            event.stopPropagation();
            onOpen(first.entry, event.currentTarget);
          }}>
          {rows.map(entry => {
            const titleId = id + encodeURIComponent(entry.key);
            const selected = entry.key === selectedKey;
            const line = arriving?.get(entry.key);
            return (
              <li key={entry.key} className={selected ? 'graph-picked' : undefined}
                data-arriving={line === undefined ? undefined : ''} style={line === undefined ? undefined : { '--line': line }}
                onTransitionEnd={event => {
                  if (selected && event.propertyName === 'grid-template-rows') event.currentTarget.scrollIntoView({ block: 'nearest' });
                }}>
                <button type="button" className="graph-index-entry" data-open-key={entry.key} data-centre={entry.key}
                  aria-current={selected || undefined} aria-expanded={selected}
                  style={{ '--node-accent': relationInk(entry.relation) }}
                  {...rowProps(entry)}
                  onKeyDownCapture={event => {
                    // A held key repeats. The repeat must not count as the second press.
                    if (event.repeat && event.key === 'Enter') event.preventDefault();
                  }}
                  onClick={event => {
                    if (selected) {
                      onOpen(entry, event.currentTarget);
                      return;
                    }
                    pressed.current = { entry, at: event.timeStamp };
                    onSelect(entry, event);
                  }}>
                  <IndexEntryBody titleId={titleId} entry={entry} locale={locale} />
                </button>
                <div className="graph-index-fold" inert={!selected} aria-hidden={!selected}>
                  <div>
                    <div className="graph-picked-actions">
                      <Button size="sm" className="graph-picked-open" aria-describedby={titleId} onClick={event => onOpen(entry, event.currentTarget)}>
                        Open paper
                      </Button>
                      {getCitationGraphDoi(entry.paper) && (
                        <Button size="sm" variant="ghost" disabled={centreDisabled} onClick={() => onCentre(entry)}>
                          <Crosshair size={15} aria-hidden="true" />Centre here
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
          {!rows.length && !busy && <li className="graph-index-empty">
            <p>{count ? 'No matching papers in the loaded connections.' : 'No linked papers on this page.'}</p>
            {count > 0 && <Button variant="outline" size="sm" onClick={event => {
              onChange({ order, scope: 'all', query: '' }, event.detail > 0);
              search.current?.focus();
            }}>Clear filters</Button>}
          </li>}
        </ul>
        {(!counts || arriving) && <IndexSkeleton leaving={Boolean(counts)} />}
      </div>
      {((offMap > 0 && !group && !unmapped) || canLoad || notice) && <div className="graph-index-foot">
        {notice && <p className="graph-index-notice" aria-hidden="true">{notice}</p>}
        {offMap > 0 && !group && !unmapped && <Button size="sm" variant="ghost" title="Missing a year or citation count" onClick={event => {
          onChange({ ...filter, query: '', scope: 'unmapped' }, event.detail > 0);
          search.current?.focus();
        }}>{offMap} off map</Button>}
        {canLoad && <LoadConnections busy={busy} retry={retry} focusAfter={search} onLoad={onLoad} />}
      </div>}
    </aside>
  );
}
