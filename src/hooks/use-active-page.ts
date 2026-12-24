import { useContext } from 'react';
import { useIsPresent } from 'framer-motion';
import { PausedRouteContext } from '../context/contexts.ts';

// Activity hides a route's own DOM. Its toolbar buttons are portals
// outside that DOM, shared with the next page.
export function useActivePage() {
  const paused = useContext(PausedRouteContext);
  return useIsPresent() && !paused;
}
