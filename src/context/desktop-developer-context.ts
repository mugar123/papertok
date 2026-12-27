import { createContext, useContext } from 'react';
import type { UpdateStep, VerifiedDeveloper } from '../services/developer-releases-service.ts';
import type { DesktopAppInfo, DesktopUpdaterState } from '../types/desktop.d.ts';

/** PaperTok Preview as a confirmed maintainer or beta tester has it open (preview-access-gate.tsx). */
export interface DesktopDeveloper {
  appInfo: DesktopAppInfo;
  developer: VerifiedDeveloper;
  updaterState: DesktopUpdaterState | null;
  /** Checks for, downloads or installs a Preview update. Rejects when the app could not try. */
  updatePreview: (step: UpdateStep) => Promise<void>;
  /** Asks the Worker again whether this account may stay in Preview. */
  verifyAccess: () => void;
}

export const DesktopDeveloperContext = createContext<DesktopDeveloper | null>(null);

/** Null on the web, in the public app, and in Preview until the Worker has confirmed the account. */
export function useDesktopDeveloper() {
  return useContext(DesktopDeveloperContext);
}
