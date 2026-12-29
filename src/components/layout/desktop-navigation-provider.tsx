import { useLayoutEffect, useState, type PropsWithChildren } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import { DesktopNavigationContext } from '../../context/desktop-navigation-context.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { useAuth } from '../../context/auth-context.tsx';

export default function DesktopNavigationProvider({ children }: PropsWithChildren) {
  const [navigation] = useState(() => new DesktopNavigation(window.history));
  const location = useLocation();
  const action = useNavigationType();
  const { user, loading, onboardingComplete } = useAuth();
  useLayoutEffect(() => {
    const disconnect = navigation.connect();
    const confirmOnActivation = (event: MouseEvent) => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('a[href], button, [role="link"], [role="tab"]')) {
        // A control can navigate before the wheel's idle callback, including the PaperTok home button.
        navigation.confirmCard();
      }
    };
    document.addEventListener('click', confirmOnActivation, true);
    window.addEventListener('popstate', navigation.pop, true);
    return () => {
      document.removeEventListener('click', confirmOnActivation, true);
      window.removeEventListener('popstate', navigation.pop, true);
      disconnect();
    };
  }, [navigation]);
  useLayoutEffect(() => {
    if (loading) return;
    const eligible = location.pathname !== '/' && location.pathname !== '/onboarding' &&
      location.pathname !== '/login' && (!user || onboardingComplete);
    navigation.route(location.key, location.pathname + location.search + location.hash, action, Boolean(eligible));
  }, [action, location, navigation, user, loading, onboardingComplete]);
  return <DesktopNavigationContext.Provider value={navigation}>{children}</DesktopNavigationContext.Provider>;
}
