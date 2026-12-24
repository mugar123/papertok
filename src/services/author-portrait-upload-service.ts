import type { AuthorPortraitIdentity } from '../models/author-portrait.ts';
import { authenticatedWorkerFetch, workerSourceUrl } from './worker-api-client.ts';
import { invalidateAuthorPortrait, parseAuthorPortrait } from './author-portrait-service.ts';

export async function saveAuthorPortrait(identity: AuthorPortraitIdentity, orcid: string, photo: Blob | null) {
  const url = workerSourceUrl('/author-portrait/photo', {
    orcid, ...(photo ? { authorId: identity.id, permission: 'author-permission' } : {}),
  });
  if (!url) throw new Error('Photo uploads are not available.');
  const response = await authenticatedWorkerFetch(url, photo ? {
    method: 'POST', headers: { 'content-type': photo.type }, body: photo,
  } : { method: 'DELETE' }, 20_000);
  const data: unknown = await response.json();
  if (!response.ok) {
    if (response.status === 403) throw new Error('Connect the ORCID for this author before changing their photo.');
    if (response.status === 409) throw new Error('This author profile is already claimed, or your connection changed. Refresh and try again.');
    if (response.status === 503) throw new Error('Photo uploads are not available yet. Try again later.');
    throw new Error('Could not save your photo. Please try again.');
  }
  if (!data || typeof data !== 'object' || !('portrait' in data)
    || (photo && !parseAuthorPortrait(data.portrait)) || (!photo && data.portrait !== null)) throw new Error('The photo service returned an invalid response.');
  invalidateAuthorPortrait({ ...identity, orcid });
}
