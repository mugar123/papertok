import { createContext } from 'react';
import type { DesktopNavigation } from '../utils/desktop-navigation.ts';

export const DesktopNavigationContext = createContext<DesktopNavigation | null>(null);
