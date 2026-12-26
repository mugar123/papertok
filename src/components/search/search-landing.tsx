import type { SearchScope } from '../../services/entity-search-service.ts';
import { useState } from 'react';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/csr/ClockCounterClockwise';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { Button } from '../ui/button.tsx';
import { QueryMenuItems } from './query-menu-items.tsx';
import { readRecentSearches, updateRecentSearches } from './recent-searches.ts';
import { SUGGESTIONS } from './search-examples.ts';

export function SearchLanding({ uid, run, focusField }: {
  uid?: string;
  run: (query: string, scope?: SearchScope) => void;
  focusField: () => void;
}) {
  const menu = useDesktopMenu();
  const [recents, setRecents] = useState(() => readRecentSearches(uid));
  const remove = (term: string) => {
    setRecents(updateRecentSearches(uid, term, true));
    focusField();
  };
  return (
    <div className="search-landing">
      {recents.length > 0 && <section className="search-section">
        <h2 className="search-section-title">Recent</h2>
        {recents.map(term => (
          <div className="search-recent" key={term}>
            <Button variant="ghost" className="search-choice" onClick={() => run(term)}
              {...menu('Recent search actions', (_, afterClose) => (
                <QueryMenuItems query={term} search={() => afterClose(() => run(term))}
                  remove={() => afterClose(() => remove(term))} />
              ))}>
              <span className="search-visual" aria-hidden><ClockCounterClockwise /></span>
              <span dir="auto">{term}</span>
            </Button>
            <Button variant="ghost" size="icon-sm" className="search-remove"
              aria-label={`Remove from recent: ${term}`} onClick={() => remove(term)}><X aria-hidden /></Button>
          </div>
        ))}
      </section>}
      <section className="search-section">
        <h2 className="search-section-title">Try a search</h2>
        {SUGGESTIONS.map(({ label, query, Icon, description, section }) => (
          <Button key={label} variant="ghost" className="search-choice" onClick={() => run(query, section)}
            {...menu('Search actions', (_, afterClose) => (
              <QueryMenuItems query={query} search={() => afterClose(() => run(query, section))} />
            ))}>
            <span className="search-visual" aria-hidden><Icon /></span>
            <span>{label} <small>{description}</small></span>
          </Button>
        ))}
      </section>
    </div>
  );
}
