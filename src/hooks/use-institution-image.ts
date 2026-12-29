import { useLayoutEffect, useEffectEvent, useRef, useState } from 'react';
import {
  institutionImageSources, forgetInstitutionImage, resolveInstitutionImage,
  type InstitutionImageEntity, type InstitutionImage,
} from '../services/institution-image-service.ts';

type Resolution = { identity: string; key: string; image: InstitutionImage | null };

/**
 * A settled consumer keeps the selected image until it leaves or the image fails. It also opens with
 * the image last chosen when that one is due for another look: it looks behind the image it shows,
 * and what it finds serves the next opening.
 */
export function useInstitutionImage(entity: InstitutionImageEntity | null | undefined, pixels = 28 * (globalThis.devicePixelRatio || 1),
  { settledFor }: { settledFor?: string } = {},
) {
  const { key, settledImage, due } = institutionImageSources(entity, pixels, { stale: settledFor !== undefined });
  const identity = settledFor ?? key;
  const [resolution, setResolution] = useState<Resolution>(() => ({ identity, key, image: settledImage }));
  const live = useRef<{ key: string } | null>(null);
  if (resolution.identity !== identity) setResolution({ identity, key, image: settledImage });
  const image = resolution.identity === identity ? resolution.image : settledImage;

  const prepare = useEffectEvent(() => {
    const resolving = !image || due ? resolveInstitutionImage(entity, pixels) : undefined;
    return image ? undefined : resolving;
  });
  useLayoutEffect(() => {
    const request = { key };
    live.current = request;
    const preparing = prepare();
    if (preparing) void preparing.then(image => {
      if (image && live.current === request) setResolution({ identity, key, image });
    });
    return () => { live.current = null; };
  }, [identity, key, pixels]);
  const onError = () => {
    if (!image || live.current?.key !== key) return;
    forgetInstitutionImage(resolution.key, image.url);
    forgetInstitutionImage(key, image.url);
    const request = live.current;
    setResolution({ identity, key, image: null });
    void resolveInstitutionImage(entity, pixels, { attempted: new Set([image.url]) }).then(image => {
      if (live.current === request) setResolution({ identity, key, image });
    });
  };
  return { image, onError };
}
