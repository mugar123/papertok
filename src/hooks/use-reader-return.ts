import { useCallback, useContext, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { DesktopNavigationContext } from '../context/desktop-navigation-context.ts';
import { readerEntry } from '../components/pdf/reader-place.ts';

const never = () => () => {};

/**
 * The way back to the paper, for a page a link in the Mac app's reader opened (a list or a feed
 * named in the agent's chat): a function that returns to the reader's own history entry, where
 * the paper reopens as it was left (components/pdf/reader-place.ts), or null when there is no
 * paper to return to. It goes straight to that entry, however many entries the page has added
 * over itself since: a feed adds one for each card the reader stops on.
 */
export function useReaderReturn(): (() => void) | null {
  const navigation = useContext(DesktopNavigationContext);
  const navigate = useNavigate();
  const entry = readerEntry(useLocation().state);
  const waiting = useSyncExternalStore(navigation?.subscribe ?? never, () => entry !== null && navigation !== null && navigation.holds(entry, 'pdf'));
  const back = useCallback(() => {
    const here: unknown = window.history.state?.idx;
    if (entry !== null && typeof here === 'number' && here > entry) void navigate(entry - here);
  }, [entry, navigate]);
  return waiting ? back : null;
}
