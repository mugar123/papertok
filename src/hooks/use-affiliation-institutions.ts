import { useEffect, useMemo, useState } from 'react';
import type { PaperInstitution } from '../models/paper.ts';
import { cachedAffiliationInstitutions, resolveAffiliationInstitutions } from '../services/affiliation-institution-service.ts';

// Make the full affiliation available while a slow registry request is still in flight.
const ANSWER_DEADLINE_MS = 4000;

export function useAffiliationInstitutions(affiliation: string, enabled: boolean) {
  const cached = useMemo(() => enabled ? cachedAffiliationInstitutions(affiliation) : undefined, [affiliation, enabled]);
  const [resolution, setResolution] = useState<{ affiliation: string; institutions: PaperInstitution[] } | null>(null);
  useEffect(() => {
    if (!enabled || cached !== undefined) return;
    let active = true;
    const settle = (institutions: PaperInstitution[]) => {
      if (active) setResolution({ affiliation, institutions });
    };
    const deadline = window.setTimeout(() => settle([]), ANSWER_DEADLINE_MS);
    // The original affiliation remains usable when its registry cannot be reached.
    void resolveAffiliationInstitutions(affiliation).then(settle, () => settle([])).finally(() => window.clearTimeout(deadline));
    return () => { active = false; window.clearTimeout(deadline); };
  }, [affiliation, enabled, cached]);
  return enabled ? cached ?? (resolution?.affiliation === affiliation ? resolution.institutions : undefined) : undefined;
}
