import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { AuthorPortraitIdentity } from '../models/author-portrait.ts';
import { authorPortraitKey, loadAuthorPortrait, portraitImageStatus, portraitSnapshot, subscribePortrait } from '../services/author-portrait-service.ts';

export function useAuthorPortrait(identity: AuthorPortraitIdentity, enabled = true, pixels?: number) {
  const key = authorPortraitKey(identity);
  const subscribe = useCallback((listener: () => void) => subscribePortrait(key, listener), [key]);
  const snapshot = useCallback(() => portraitSnapshot(key), [key]);
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const id = identity.id;
  const orcid = identity.orcid;
  const linkedOrcid = identity.ids?.orcid;
  const wikidata = identity.ids?.wikidata;
  const displayName = identity.display_name;
  const rorSignature = [
    ...(identity.last_known_institutions || []).map(inst => inst?.ror || ''),
    ...(identity.affiliations || []).map(aff => aff?.institution?.ror || ''),
  ].filter(Boolean).sort().join(',');
  const buildIdentity = useCallback((): AuthorPortraitIdentity => ({
    id,
    display_name: displayName,
    orcid,
    ids: { wikidata, orcid: linkedOrcid },
    ...(rorSignature ? { last_known_institutions: rorSignature.split(',').map(ror => ({ ror })) } : {}),
  }), [id, displayName, orcid, wikidata, linkedOrcid, rorSignature]);
  useEffect(() => {
    if (enabled && key) void loadAuthorPortrait(buildIdentity(), { pixels });
  }, [enabled, key, buildIdentity, pixels]);
  useEffect(() => {
    if (!enabled || !key || state.refreshAt === undefined) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void loadAuthorPortrait(buildIdentity(), { pixels });
    };
    const timer = setTimeout(refresh, Math.max(0, state.refreshAt - Date.now()));
    document.addEventListener('visibilitychange', refresh);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [enabled, key, buildIdentity, pixels, state.refreshAt]);
  const portrait = state.portrait;
  useEffect(() => {
    if (!key || pixels === undefined || state.status !== 'ready' || !portrait || portraitImageStatus(portrait.imageUrl, true) === 'ready') return;
    void loadAuthorPortrait(buildIdentity(), { pixels, cachedOnly: true });
  }, [key, buildIdentity, pixels, portrait, state.status]);
  // A portrait already decoded stays while its entry is checked again: only an undecoded one is held back.
  return pixels !== undefined && portrait && portraitImageStatus(portrait.imageUrl, true) !== 'ready'
    ? { ...state, portrait: null } : state;
}
